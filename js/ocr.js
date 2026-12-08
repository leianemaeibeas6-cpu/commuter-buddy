/* =========================================================
   ocr.js - Machine Learning: read the vehicle number from a photo

   Used by the Feedback "photo captcha". The commuter takes a
   photo of the number painted on the tricycle (body number)
   and an AI model reads the digits. The commuter then TYPES
   the number, and the feedback is accepted only when the typed
   number matches what the AI read: proof that the commuter
   really was beside that vehicle.

   HOW IT WORKS
   - Model: Tesseract (LSTM neural-network OCR) running through
     Tesseract.js, which compiles it to WebAssembly. It runs
     INSIDE the browser: the photo never leaves the phone and
     is never saved or uploaded.
   - The library (about 3 MB) and the English model are loaded
     only the first time a commuter opens the captcha, then kept
     by the browser for offline use.
   - Before reading, the photo is shrunk, turned to grey and its
     contrast is stretched. It is read twice (normal and
     inverted) so both dark-on-light and light-on-dark numbers
     work. Only the digits 0-9 are allowed.

   If the AI cannot be loaded (for example no internet the very
   first time), read() returns { ok: false, reason: 'engine' }
   and the Feedback page falls back to a manual confirmation.
   ========================================================= */
(function (CB) {
    'use strict';

    var LIB_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';
    var LOAD_TIMEOUT_MS = 40000;
    var MAX_SIDE = 1400;            // longest side of the photo given to the AI (pixels)
    var MIN_CONFIDENCE = 35;        // ignore words the AI is not sure about (0-100)
    var MIN_DIGITS = 2;
    var MAX_DIGITS = 8;

    var libPromise = null;
    var workerPromise = null;

    function withTimeout(promise, ms, label) {
        return new Promise(function (resolve, reject) {
            var timer = setTimeout(function () { reject(new Error(label + ' timed out')); }, ms);
            promise.then(function (v) { clearTimeout(timer); resolve(v); },
                function (e) { clearTimeout(timer); reject(e); });
        });
    }

    function loadLibrary() {
        if (window.Tesseract) return Promise.resolve(window.Tesseract);
        if (!libPromise) {
            libPromise = new Promise(function (resolve, reject) {
                var script = document.createElement('script');
                script.src = LIB_URL;
                script.async = true;
                script.crossOrigin = 'anonymous';
                script.onload = function () { window.Tesseract ? resolve(window.Tesseract) : reject(new Error('Tesseract missing')); };
                script.onerror = function () { reject(new Error('Could not load Tesseract.js')); };
                document.head.appendChild(script);
            }).catch(function (err) { libPromise = null; throw err; });
        }
        return libPromise;
    }

    function getWorker() {
        if (!workerPromise) {
            workerPromise = loadLibrary().then(function (T) {
                return T.createWorker('eng').then(function (worker) {
                    return worker.setParameters({
                        tessedit_char_whitelist: '0123456789',
                        tessedit_pageseg_mode: (T.PSM && T.PSM.SPARSE_TEXT) || '11',
                        user_defined_dpi: '300'
                    }).then(function () { return worker; });
                });
            }).catch(function (err) { workerPromise = null; throw err; });
        }
        return workerPromise;
    }

    /* ---------- Photo to canvas ---------- */
    function loadBitmap(file) {
        if (window.createImageBitmap) {
            return createImageBitmap(file, { imageOrientation: 'from-image' }).catch(function () {
                return createImageBitmap(file);
            }).catch(function () { return loadImageElement(file); });
        }
        return loadImageElement(file);
    }

    function loadImageElement(file) {
        return new Promise(function (resolve, reject) {
            var url = URL.createObjectURL(file);
            var img = new Image();
            img.onload = function () { URL.revokeObjectURL(url); resolve(img); };
            img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('Not an image')); };
            img.src = url;
        });
    }

    /** Otsu threshold (0-255) of a grey image: splits paint from background automatically. */
    function otsu(channel) {
        var hist = new Uint32Array(256), n = channel.length, i;
        for (i = 0; i < n; i++) hist[channel[i]]++;
        var sum = 0, sumB = 0, wB = 0, best = 0, thr = 127;
        for (i = 0; i < 256; i++) sum += i * hist[i];
        for (i = 0; i < 256; i++) {
            wB += hist[i];
            if (!wB) continue;
            var wF = n - wB;
            if (!wF) break;
            sumB += i * hist[i];
            var mB = sumB / wB, mF = (sum - sumB) / wF;
            var between = wB * wF * (mB - mF) * (mB - mF);
            if (between > best) { best = between; thr = i; }
        }
        return thr;
    }

    /** Several cleaned-up copies of the photo, so at least one suits the paint colour and lighting.
     *  Two grey versions (normal brightness, and the GREEN channel, where red digits on yellow paint
     *  become very dark on very bright), each as: contrast-stretched, black-and-white, and inverted B&W. */
    function makeVariants(source, opts) {
        opts = opts || {};
        var crop = opts.crop;           // { sx, sy, sw, sh } in source pixels (the box the commuter drew)
        var w = crop ? crop.sw : (source.width || source.naturalWidth);
        var h = crop ? crop.sh : (source.height || source.naturalHeight);
        if (!w || !h) throw new Error('Empty image');
        var scale = opts.scale || Math.min(1, MAX_SIDE / Math.max(w, h));
        var cw = Math.max(1, Math.round(w * scale));
        var ch = Math.max(1, Math.round(h * scale));

        var base = document.createElement('canvas');
        base.width = cw;
        base.height = ch;
        var ctx = base.getContext('2d', { willReadFrequently: true });
        ctx.imageSmoothingQuality = 'high';
        if (crop) ctx.drawImage(source, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, cw, ch);
        else ctx.drawImage(source, 0, 0, cw, ch);
        var d = ctx.getImageData(0, 0, cw, ch).data;

        var lum = new Uint8Array(cw * ch);
        var green = new Uint8Array(cw * ch);
        for (var i = 0, p = 0; i < d.length; i += 4, p++) {
            lum[p] = (d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000 | 0;
            green[p] = d[i + 1];
        }

        // Stretch between the 2nd and 98th percentile so faded paint becomes clear
        function stretchRange(grey) {
            var hist = new Uint32Array(256), total = grey.length, acc = 0, lo = 0, hi = 255, k;
            for (k = 0; k < total; k++) hist[grey[k]]++;
            for (var a = 0; a < 256; a++) { acc += hist[a]; if (acc >= total * 0.02) { lo = a; break; } }
            acc = 0;
            for (var b = 255; b >= 0; b--) { acc += hist[b]; if (acc >= total * 0.02) { hi = b; break; } }
            if (hi - lo < 20) { lo = 0; hi = 255; }
            return [lo, hi - lo];
        }

        // mode: 'stretch' | 'bw' | 'bwInv'
        function paint(grey, mode) {
            var canvas = document.createElement('canvas');
            canvas.width = cw;
            canvas.height = ch;
            var c = canvas.getContext('2d');
            var out = c.createImageData(cw, ch);
            var r = stretchRange(grey), thr = mode === 'stretch' ? 0 : otsu(grey);
            for (var q = 0, o = 0; q < grey.length; q++, o += 4) {
                var v;
                if (mode === 'stretch') v = Math.max(0, Math.min(255, (grey[q] - r[0]) * 255 / r[1]));
                else v = grey[q] > thr ? 255 : 0;
                if (mode === 'bwInv') v = 255 - v;
                out.data[o] = out.data[o + 1] = out.data[o + 2] = v;
                out.data[o + 3] = 255;
            }
            c.putImageData(out, 0, 0);
            return canvas;
        }
        if (opts.set === 'crop') {
            // a small area: a few quick, different looks at it
            return [paint(lum, 'stretch'), paint(green, 'stretch'), paint(lum, 'bw'), paint(lum, 'bwInv')];
        }
        var list = [];
        [lum, green].forEach(function (g) {
            list.push(paint(g, 'stretch'), paint(g, 'bw'), paint(g, 'bwInv'));
        });
        return list;
    }

    /* ---------- Reading the digits ---------- */

    /** Every group of MIN_DIGITS..MAX_DIGITS digits in a piece of text. Pure function. */
    function extractNumbers(text) {
        return String(text || '').split(/\D+/).filter(function (t) {
            return t.length >= MIN_DIGITS && t.length <= MAX_DIGITS;
        });
    }

    function numbersFromResult(data) {
        var found = [];
        var words = (data && data.words) || [];
        if (words.length) {
            var lines = {};   // digits of the confident words, joined per line ("25" + "74" -> "2574")
            words.forEach(function (w) {
                if (w.confidence < MIN_CONFIDENCE) return;
                found = found.concat(extractNumbers(w.text));
                var key = w.line && w.line.bbox ? w.line.bbox.y0 + ':' + w.line.bbox.x0 : 'all';
                lines[key] = (lines[key] || '') + String(w.text || '').replace(/\D/g, '');
            });
            Object.keys(lines).forEach(function (k) { found = found.concat(extractNumbers(lines[k])); });
        } else {
            found = extractNumbers(data && data.text);
        }
        return found;
    }

    /** Runs the AI on every prepared canvas. Resolves { ok, numbers } or { ok: false, reason }. */
    function recognizeAll(prepare) {
        var variants;
        return loadBitmap(prepare.file).then(function (bitmap) {
            variants = prepare.build(bitmap);
            if (bitmap.close) bitmap.close();
        }).catch(function () {
            throw { reason: 'image' };
        }).then(function () {
            return withTimeout(getWorker(), LOAD_TIMEOUT_MS, 'AI engine').catch(function () {
                throw { reason: 'engine' };
            });
        }).then(function (worker) {
            var numbers = [];
            return variants.reduce(function (chain, canvas) {
                return chain.then(function () {
                    return worker.recognize(canvas).then(function (res) {
                        numbers = numbers.concat(numbersFromResult(res.data));
                    });
                });
            }, Promise.resolve()).then(function () {
                return { ok: true, numbers: numbers.filter(function (n, i) { return numbers.indexOf(n) === i; }) };
            });
        }).catch(function (err) {
            return { ok: false, reason: (err && err.reason) || 'engine' };
        });
    }

    /**
     * Reads the numbers in a whole photo (a File or Blob).
     * Resolves { ok: true, numbers: ['123', ...] }  (numbers may be empty: nothing readable), or
     *          { ok: false, reason: 'engine' | 'image' }.
     */
    function read(file) {
        return recognizeAll({ file: file, build: function (bitmap) { return makeVariants(bitmap); } });
    }

    /**
     * Reads only the box the commuter drew around the number. A vehicle number is small in a street
     * photo, so the AI looks at that area at its real size and enlarged 2x and 3x.
     * rect = { x, y, w, h } as fractions (0-1) of the photo. Same result as read().
     */
    function readRegion(file, rect) {
        return recognizeAll({
            file: file,
            build: function (bitmap) {
                var W = bitmap.width || bitmap.naturalWidth, H = bitmap.height || bitmap.naturalHeight;
                var padX = rect.w * 0.08, padY = rect.h * 0.08;           // do not clip digits at the edge
                var x0 = Math.max(0, rect.x - padX), y0 = Math.max(0, rect.y - padY);
                var x1 = Math.min(1, rect.x + rect.w + padX), y1 = Math.min(1, rect.y + rect.h + padY);
                var crop = {
                    sx: Math.floor(x0 * W), sy: Math.floor(y0 * H),
                    sw: Math.max(8, Math.round((x1 - x0) * W)), sh: Math.max(8, Math.round((y1 - y0) * H))
                };
                var cap = 1600 / Math.max(crop.sw, crop.sh), seen = {}, out = [];
                [1, 2, 3].forEach(function (factor) {
                    var sc = Math.min(factor, cap), key = sc.toFixed(2);
                    if (seen[key]) return;
                    seen[key] = true;
                    out = out.concat(makeVariants(bitmap, { crop: crop, scale: sc, set: 'crop' }));
                });
                return out;
            }
        });
    }

    /** Edit distance (insert / delete / change one digit). */
    function distance(x, y) {
        var prev = [], cur, i, j;
        for (j = 0; j <= y.length; j++) prev[j] = j;
        for (i = 1; i <= x.length; i++) {
            cur = [i];
            for (j = 1; j <= y.length; j++) {
                cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1));
            }
            prev = cur;
        }
        return prev[y.length];
    }

    /**
     * The typed number (digits only) is accepted when it agrees with something the AI read.
     * Painted body numbers are stylised, so OCR often drops, adds or confuses a digit; an exact
     * match is therefore not required:
     *  - same digits, or the typed number sits inside a longer read ("2574" in "257474");
     *  - the AI read most of it (3+ digits, e.g. "574" for "2574", at most one digit missing);
     *  - typed number of 4+ digits is one digit away from a read number ("2514" vs "2574").
     */
    function matches(typed, numbers) {
        var t = String(typed || '').replace(/\D/g, '');
        if (t.length < MIN_DIGITS) return false;
        return (numbers || []).some(function (n) {
            if (n === t) return true;
            if (n.length > t.length && n.indexOf(t) !== -1) return true;
            if (n.length >= 3 && t.length <= n.length + 1 && t.indexOf(n) !== -1) return true;
            if (t.length >= 4 && n.length >= 3 && distance(t, n) <= 1) return true;
            return false;
        });
    }

    CB.ocr = {
        MIN_DIGITS: MIN_DIGITS,
        MAX_DIGITS: MAX_DIGITS,
        read: read,
        readRegion: readRegion,
        matches: matches,
        extractNumbers: extractNumbers
    };
})(window.CB = window.CB || {});
