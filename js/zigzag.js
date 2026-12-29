/*
 * ZigZag - adaptive document image binarization and background removal.
 *
 * Implementation of the original algorithm published at ACM DocEng 2024:
 * Bloechle, Hennebert, Gisler - "ZigZag: A Robust Adaptive Approach to
 * Non-Uniformly Illuminated Document Image Binarization"
 * (DOI 10.1145/3685650.3685661).
 *
 * Two-pass local mean filtering: Pass A classifies likely background pixels
 * against the weighted local mean; Pass B normalizes each pixel against the
 * local mean of background-only pixels, equalizing illumination before a
 * single global Otsu threshold. On request, ink specks below an area that
 * scales with the window are then removed (despeckle, off by default).
 *
 * Dependency-free ES module, separable rolling sums (O(n)), float64.
 *
 * Copyright (c) Jean-Luc Bloechle
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * Usage (browser or Node):
 *   import { ZigZag } from './zigzag.js';
 *   const { data, width, height, info } = ZigZag.process(imageData, { mode: 'binary' });
 */

const VERSION = '1.9.1';
// Opaque white / black as one 32-bit word each, built from bytes so the
// value is right whatever the platform's endianness.
const WHITE = new Uint32Array(new Uint8ClampedArray([255, 255, 255, 255]).buffer)[0];
const BLACK = new Uint32Array(new Uint8ClampedArray([0, 0, 0, 255]).buffer)[0];
const OTSU_CAP = 250;
/** Largest window: keeps 255 * (size + 1)^2 inside the Int32 box sums
 *  (the automatic size stops at 250). */
const MAX_SIZE = 2048;
const MODES = ['binary', 'gray', 'color'];
/** size: null (or 'auto') = the automatic rule below; despeckle: 0 (off), or 'auto'. */
const DEFAULTS = Object.freeze({
    mode: 'binary', size: null, weight: 90, upsample: true, thresholdOffset: 0, despeckle: 0, gamma: null,
});
/** The gray output's default gamma (null asks for it): its ink a shade deeper; color and binary keep 1. */
const GRAY_GAMMA = 1.5;

/** The automatic despeckle keeps a speck with a pixel under FAINT * threshold. */
const FAINT = 0.7;

/**
 * Automatic window size: one window per 45 px of image diagonal, clamped to
 * [20, 250]. Keeps the window proportional to the page whatever the camera
 * resolution. Written with sqrt (correctly rounded in IEEE 754, unlike hypot)
 * and an explicit floor(x + 0.5), so the three ports agree on every input.
 * 250 also keeps the GPU's float32 box sums exact: (251^2) * 255 < 2^24.
 */
function autoSize(w, h) {
    return Math.min(250, Math.max(20, Math.floor(Math.sqrt(w * w + h * h) / 45 + 0.5)));
}

/**
 * Automatic despeckle area: faint, isolated ink specks smaller than
 * round(size^2 / 225) pixels are removed (an area, so it scales as the square of the window: 2 px at
 * size 20, 4 at 30, 26 at 77). Integer arithmetic, identical in every port.
 */
function autoDespeckle(size) {
    return Math.floor((2 * size * size + 225) / 450);
}

/**
 * The gamma curve of the gray and color outputs: level v becomes
 * floor(255 * (v / 255)^gamma + 0.5) — 1 leaves the output as it is, above 1
 * the ink is darker (2: 100 -> 39) and the paper's 255 stays white. A table of
 * 256 levels, the same in every port.
 */
function gammaCurve(gamma) {
    const c = new Uint8Array(256);
    for (let v = 0; v < 256; v++) c[v] = Math.floor(255 * Math.pow(v / 255, gamma) + 0.5);
    return c;
}

/** Resolve and validate options; throws on values the pipeline cannot honour. */
function resolveOptions(opts, w, h) {
    if (!(w > 0 && h > 0)) throw new RangeError(`empty image: ${w}x${h}`);
    const o = { ...DEFAULTS };
    for (const k of Object.keys(DEFAULTS)) if (opts[k] != null) o[k] = opts[k];
    if (o.size === 'auto') o.size = null;
    if (!MODES.includes(o.mode)) {
        throw new Error(`invalid mode: ${o.mode} (expected binary, gray or color)`);
    }
    const auto = o.size == null;
    if (auto) o.size = autoSize(w, h);
    if (!Number.isInteger(o.size) || o.size < 2 || o.size > MAX_SIZE) {
        throw new RangeError(`invalid size: ${o.size} (expected an integer 2..${MAX_SIZE})`);
    }
    if (!(o.weight > 0)) throw new RangeError(`invalid weight: ${o.weight} (expected > 0)`);
    if (!Number.isInteger(o.thresholdOffset)) {
        throw new RangeError(`invalid threshold offset: ${o.thresholdOffset} (expected an integer)`);
    }
    if (o.gamma == null) o.gamma = o.mode === 'gray' ? GRAY_GAMMA : 1;
    if (!(typeof o.gamma === 'number' && o.gamma > 0 && o.gamma <= 10)) {
        throw new RangeError(`invalid gamma: ${o.gamma} (expected a number in (0, 10])`);
    }
    const autoSpecks = o.despeckle === 'auto';
    if (autoSpecks) o.despeckle = autoDespeckle(o.size);
    if (!Number.isInteger(o.despeckle) || o.despeckle < 0) {
        throw new RangeError(`invalid despeckle: ${o.despeckle} (expected an integer >= 0)`);
    }
    return { ...o, auto, autoSpecks };
}

/** The gray or color output's RGB levels through gammaCurve(gamma), in place (1: untouched). */
function applyGamma(rgba, gamma) {
    if (gamma === 1) return rgba;
    const c = gammaCurve(gamma);
    for (let i = 0; i < rgba.length; i += 4) { rgba[i] = c[rgba[i]]; rgba[i + 1] = c[rgba[i + 1]]; rgba[i + 2] = c[rgba[i + 2]]; }
    return rgba;
}

/**
 * Center-aligned 2x bilinear upsampling fused with thresholding, computed only
 * where a sample can fall below thr: calls emit(x, y, tl, tr, bl, br) with the
 * four 2x samples of source pixel (x, y), each true for ink, for every pixel
 * that has ink in its 3x3 neighbourhood. Everywhere else the four are paper.
 *
 * At exactly 2x every sample sits at -0.25 / +0.25 of a source pixel, so the
 * weights are the constants 0.25 / 0.75 (vertical pass first) and a sample only
 * reads those nine values. When all are >= thr (an integer) the sample is too:
 * thr/4 and 3thr/4 are exact, and rounding is monotonic.
 */
function upsampleNearInk(fg, w, h, thr, emit) {
    const near = new Uint8Array(w + 2);          // near[x + 1]: ink in column x of the three rows
    for (let y = 0; y < h; y++) {
        const a = Math.max(0, y - 1) * w, c = y * w, b = Math.min(h - 1, y + 1) * w;
        let any = 0;
        for (let x = 0; x < w; x++) {
            any |= near[x + 1] = fg[a + x] < thr | fg[c + x] < thr | fg[b + x] < thr;
        }
        if (!any) continue;
        for (let x = 0; x < w; x++) {
            if (!(near[x] | near[x + 1] | near[x + 2])) continue;
            const l = Math.max(0, x - 1), r = Math.min(w - 1, x + 1);
            const cl = fg[c + l] * 0.75, cx = fg[c + x] * 0.75, cr = fg[c + r] * 0.75;
            const al = fg[a + l] * 0.25 + cl, ax = fg[a + x] * 0.25 + cx, ar = fg[a + r] * 0.25 + cr;
            const bl = cl + fg[b + l] * 0.25, bx = cx + fg[b + x] * 0.25, br = cr + fg[b + r] * 0.25;
            emit(x, y, al * 0.25 + ax * 0.75 < thr, ax * 0.75 + ar * 0.25 < thr,
                bl * 0.25 + bx * 0.75 < thr, bx * 0.75 + br * 0.25 < thr);
        }
    }
}

/**
 * Turn 8-connected ink components (fg < thr) smaller than o.despeckle into paper
 * (255), in place. The automatic rule (o.autoSpecks) spares those that look
 * printed: dark ones (a pixel under FAINT * thr — sensor grain stays close to
 * the threshold), then those within o.size / 6 of a kept component (the dot of
 * an i, a comma, an accent).
 */
function despeckle(fg, w, h, thr, o) {
    clean(fg, w, h, thr, o.despeckle, o.autoSpecks ? FAINT * thr : 0, o.autoSpecks ? Math.floor(o.size / 6) : 0);
}

/**
 * Turns to paper, in place, what lies under thr and belongs to no real ink:
 * 8-connected components of fg < thr without a pixel under core. The edge of a
 * shadow is one; the soft edge of a letter, or the pale stretch of a line, is not.
 */
function dropPale(fg, w, h, thr, core) {
    clean(fg, w, h, thr, 0x40000000, core, 0);
}

/**
 * Turns to paper, in place, the components of fg < thr smaller than minArea, but
 * those with a pixel under dark, and those within reach of a kept one (0: none).
 *
 * Union-find over runs: each horizontal run of ink is one node, joined to the runs of the row above that touch it (8-connectivity:
 * overlapping once widened by a pixel); a root holds its component's size as
 * a negative number. Components are unique, so the result is the same as any
 * other labelling — a run per node just makes far fewer unions than a pixel
 * per node. Works on any numeric array (the CPU's Float64Array, the GPU's
 * Float32Array).
 */
function clean(fg, w, h, thr, minArea, dark, reach) {
    const parent = new Int32Array(w * h);   // at a run's first pixel: parent run, or -size
    const find = i => {
        while (parent[i] >= 0) {
            const p = parent[i];
            if (parent[p] >= 0) parent[i] = parent[p];   // path halving
            i = p;
        }
        return i;
    };
    const union = (a, b) => {
        let ra = find(a), rb = find(b);
        if (ra === rb) return;
        if (parent[ra] > parent[rb]) [ra, rb] = [rb, ra];   // ra = larger
        parent[ra] = Math.max(-0x40000000, parent[ra] + parent[rb]);   // capped: stays an int32
        parent[rb] = ra;
    };
    let above = { start: new Int32Array(w), end: new Int32Array(w), n: 0 };
    let row = { start: new Int32Array(w), end: new Int32Array(w), n: 0 };
    for (let y = 0; y < h; y++) {
        const base = y * w;
        row.n = 0;
        for (let x = 0, k = 0; x < w;) {
            if (fg[base + x] >= thr) { x++; continue; }
            const s = x;
            let kept = 0;                                   // a dark run counts for the whole area
            for (; x < w && fg[base + x] < thr; x++) if (fg[base + x] < dark) kept = minArea;
            parent[base + s] = -Math.max(x - s, kept);      // a run of x - s pixels
            row.start[row.n] = s;
            row.end[row.n++] = x;
            while (k < above.n && above.end[k] < s) k++;    // ends left of column s - 1
            for (let j = k; j < above.n && above.start[j] <= x; j++) {
                union(base + s, base - w + above.start[j]);
            }
        }
        [above, row] = [row, above];
    }
    const isSpeck = i => -parent[find(i)] < minArea;
    /** Calls fn(from, to) for each ink run, in index order. */
    const eachRun = fn => {
        for (let y = 0; y < h; y++) {
            for (let i = y * w, end = i + w; i < end;) {
                if (fg[i] >= thr) { i++; continue; }
                const s = i;
                while (i < end && fg[i] < thr) i++;
                fn(s, i);
            }
        }
    };
    if (reach > 0) {
        const kept = new Uint8Array(w * h);
        eachRun((s, e) => { if (!isSpeck(s)) kept.fill(1, s, e); });
        const near = ZigZag.boxSum(kept, w, h, reach);
        eachRun((s, e) => {
            for (let i = s; i < e; i++) if (near[i] > 0) { parent[find(s)] = -minArea; break; }
        });
    }
    eachRun((s, e) => { if (isSpeck(s)) fg.fill(255, s, e); });
}

class ZigZag {

    // ── helpers ──────────────────────────────────────────────────────────────

    /** Rec. 601 luma, round-half-up. RGBA bytes → one byte per pixel. */
    static grayImage(rgba, w, h) {
        const gray = new Uint8Array(w * h);
        for (let i = 0; i < w * h; i++) {
            const o = i * 4;
            gray[i] = Math.floor(rgba[o] * 0.299 + rgba[o + 1] * 0.587 + rgba[o + 2] * 0.114 + 0.5);
        }
        return gray;
    }

    /** Horizontal rolling sum over [x-r..x+r], zero-padded (truncated window).
     *  The x loop is split where the window enters and leaves the row, so the
     *  inner loops carry no bounds tests; `| 0` keeps the sum an int32. */
    static #hsum(src, dst, w, h, r) {
        const initR = Math.min(r, w - 1);
        const addEnd = Math.max(1, w - r);      // x < addEnd  <=>  x + r < w
        const remBeg = r + 1;                   // x >= remBeg <=>  x - r - 1 >= 0
        for (let y = 0; y < h; y++) {
            const base = y * w;
            let sum = 0;
            for (let x = 0; x <= initR; x++) sum = (sum + src[base + x]) | 0;
            dst[base] = sum;
            let x = 1;
            for (const end = Math.min(addEnd, remBeg); x < end; x++) {       // add only
                sum = (sum + src[base + x + r]) | 0;
                dst[base + x] = sum;
            }
            for (; x < addEnd; x++) {                                        // add and remove
                sum = (sum + src[base + x + r] - src[base + x - r - 1]) | 0;
                dst[base + x] = sum;
            }
            for (; x < remBeg && x < w; x++) dst[base + x] = sum;            // neither
            for (; x < w; x++) {                                             // remove only
                sum = (sum - src[base + x - r - 1]) | 0;
                dst[base + x] = sum;
            }
        }
    }

    /** Vertical rolling sum over [y-r..y+r], zero-padded (truncated window).
     *  Row y is row y-1 plus the row entering the window minus the row
     *  leaving it, so memory is read row by row, sequentially. */
    static #vsum(src, dst, w, h, r) {
        const initB = Math.min(r, h - 1);
        for (let y = 0; y <= initB; y++) {
            const b = y * w;
            for (let x = 0; x < w; x++) dst[x] += src[b + x];
        }
        for (let y = 1; y < h; y++) {
            const o = y * w, p = o - w;
            const add = y + r < h ? (y + r) * w : -1;
            const rem = y - r - 1 >= 0 ? (y - r - 1) * w : -1;
            if (add >= 0 && rem >= 0) for (let x = 0; x < w; x++) dst[o + x] = dst[p + x] + src[add + x] - src[rem + x];
            else if (add >= 0) for (let x = 0; x < w; x++) dst[o + x] = dst[p + x] + src[add + x];
            else if (rem >= 0) for (let x = 0; x < w; x++) dst[o + x] = dst[p + x] - src[rem + x];
            else dst.copyWithin(o, p, o);
        }
    }

    /** 2D box sum (horizontal then vertical pass). The inputs are bytes (gray
     *  levels, 0/1 flags) and the sums integers: exact in any order, half the
     *  memory of doubles, and equal to what a floating-point sum would give.
     *  Bounded by 255 * (2r + 1)^2, which MAX_SIZE keeps inside an Int32. */
    static boxSum(src, w, h, r) {
        const tmp = new Int32Array(w * h);
        const dst = new Int32Array(w * h);
        ZigZag.#hsum(src, tmp, w, h, r);
        ZigZag.#vsum(tmp, dst, w, h, r);
        return dst;
    }

    /** Histogram of the foreground inside a marginPercent crop of the w x h
     *  image. values holds rows y0..y1-1 (the whole image by default), so
     *  bands can be counted separately and their histograms added. */
    static histogram(values, w, h, marginPercent, y0 = 0, y1 = h) {
        const hist = new Uint32Array(256);
        const mw = Math.floor(w * marginPercent / 100);
        const mh = Math.floor(h * marginPercent / 100);
        for (let y = Math.max(mh, y0); y < Math.min(h - mh, y1); y++) {
            for (let x = mw, i = (y - y0) * w + mw; x < w - mw; x++, i++) {
                hist[values[i] | 0]++;                       // 0..255: truncated, never clamped
            }
        }
        return hist;
    }

    /** Standard Otsu, first maximum, capped at OTSU_CAP. Empty levels after the
     *  maximum give the same variance: the threshold is the middle of that gap,
     *  so a clean two-level page (pure black on pure white) is cut between its
     *  levels. */
    static otsu(hist) {
        let total = 0, sum = 0;
        for (let i = 0; i < 256; i++) { total += hist[i]; sum += i * hist[i]; }
        if (total === 0) return 127;
        let sumB = 0, wB = 0, maxVar = -1, thr = 127, end = 127;
        for (let t = 0; t < 256; t++) {
            wB += hist[t];
            if (wB === 0) continue;
            const wF = total - wB;
            if (wF === 0) break;
            sumB += t * hist[t];
            const mB = sumB / wB;
            const mF = (sum - sumB) / wF;
            const v = wB * wF * (mB - mF) * (mB - mF);
            if (v > maxVar) { maxVar = v; thr = end = t; }
            else if (hist[t] === 0 && end === t - 1) end = t;
        }
        return Math.min(OTSU_CAP, (thr + end) >> 1);
    }

    /** The threshold of the gray and color outputs, whose ink keeps its soft edge:
     *  Otsu's, raised to where the grain of the paper begins. Between the ink and the paper the histogram is flat and low; the
     *  grain begins past twice that level (the median from otsu / 2 to otsu), or past a
     *  tenth of the paper's own (near white, at OTSU_CAP), whichever is higher, over 5
     *  levels at a time. On a dark, noisy photo it begins at once, and the threshold
     *  stays where it is. */
    static softThreshold(hist, otsu) {
        const near = Array.from({ length: 256 }, (_, t) => {
            let sum = 0;
            for (let i = Math.max(0, t - 2); i <= Math.min(255, t + 2); i++) sum += hist[i];
            return sum;
        });
        const flat = near.slice(otsu >> 1, otsu + 1).sort((a, b) => a - b);
        const limit = Math.max(2 * Math.max(5, flat[(flat.length - 1) >> 1]), Math.floor(near[OTSU_CAP] / 10));
        let thr = otsu;
        while (thr < OTSU_CAP && near[thr + 1] <= limit) thr++;
        return thr;
    }

    /** [the output's threshold, the one real ink is under], the offset added. */
    static thresholds(hist, otsu, { mode, thresholdOffset }) {
        const base = mode === 'binary' ? otsu : ZigZag.softThreshold(hist, otsu);
        return [base, otsu].map(t => Math.min(255, Math.max(0, t + thresholdOffset)));
    }

    /** Binary output at 2x, stored as 32-bit words. */
    static #upsampleBinarize(fg, w, h, thr) {
        const W = w * 2;
        const px = new Uint32Array(W * h * 2).fill(WHITE);
        upsampleNearInk(fg, w, h, thr, (x, y, tl, tr, bl, br) => {
            const o = 2 * (y * W + x);
            if (tl) px[o] = BLACK;
            if (tr) px[o + 1] = BLACK;
            if (bl) px[o + W] = BLACK;
            if (br) px[o + W + 1] = BLACK;
        });
        return new Uint8ClampedArray(px.buffer);
    }

    /** Antialiased cleanup coverage: the 2x binary output averaged back to 1x,
     *  2x2 block by block -> white coverage in {0,.25,.5,.75,1}. */
    static #coverage(fg, w, h, thr) {
        const cov = new Float64Array(w * h).fill(1);
        upsampleNearInk(fg, w, h, thr, (x, y, tl, tr, bl, br) => {
            cov[y * w + x] = (4 - tl - tr - bl - br) * 0.25;
        });
        return cov;
    }

    // ── core pipeline (Algorithm 1 of the paper) ─────────────────────────────

    /**
     * imageData: { data: RGBA bytes, width, height }
     * opts: { mode: 'binary'|'gray'|'color', size, weight, upsample,
     *         thresholdOffset, despeckle, gamma }  — size null/'auto' (default) =
     *         automatic; offset shifts the auto Otsu threshold; despeckle 0
     *         (default) keeps every ink speck, 'auto' removes the faint, isolated ones; gamma
     *         null (default: 1.5 in gray, 1 in color) — above 1 the ink darker (gammaCurve)
     * Returns { data: Uint8ClampedArray (RGBA), width, height, info }.
     */
    static process(imageData, opts = {}) {
        const { width: w, height: h, data: rgba } = imageData;
        if (rgba.length !== w * h * 4) {
            throw new RangeError(`expected RGBA bytes (${w * h * 4} for ${w}x${h}), got ${rgba.length}`);
        }
        const o = resolveOptions(opts, w, h);
        const fg = ZigZag.foreground(rgba, w, h, o.size, o.weight);
        return ZigZag.finish(fg, ZigZag.histogram(fg, w, h, 10), rgba, w, h, o);
    }

    /**
     * Pass A and Pass B: the normalized foreground of rows y0..y1-1 (the whole
     * image by default). A band reads only the rows it needs — Pass B sums at
     * rows y0..y1-1 read the background mask of rows y0-r..y1+r-1, whose
     * Pass A sums read the gray levels of rows y0-2r..y1+2r-1 — so bands can
     * be computed apart (in parallel) and give exactly the whole-image values.
     * rgba may hold only some rows, starting at row rgbaTop: those rows are
     * ZigZag.bandRows(h, size, y0, y1).
     */
    static foreground(rgba, w, h, size, weight, y0 = 0, y1 = h, rgbaTop = 0) {
        const r = Math.floor(size / 2);
        const wf = weight / 100;
        const [top, bot] = ZigZag.bandRows(h, size, y0, y1), sh = bot - top;
        const n = w * sh;
        const gray = ZigZag.grayImage(rgba.subarray((top - rgbaTop) * w * 4, (bot - rgbaTop) * w * 4), w, sh);

        // Pass A — background classification against the weighted local mean
        let sumAll = ZigZag.boxSum(gray, w, sh, r);
        const maskVal = new Uint8Array(n);     // gray value where background, else 0
        const maskCnt = new Uint8Array(n);     // 1 where background, else 0
        const cols = new Int32Array(w);        // pixels of the clamped window, per column
        for (let x = 0; x < w; x++) cols[x] = Math.min(w - 1, x + r) - Math.max(0, x - r) + 1;
        for (let y = Math.max(top, y0 - r); y < Math.min(bot, y1 + r); y++) {
            const cy = Math.min(h - 1, y + r) - Math.max(0, y - r) + 1;
            for (let x = 0, i = (y - top) * w; x < w; x++, i++) {
                if (gray[i] >= wf * sumAll[i] / (cols[x] * cy)) {
                    maskVal[i] = gray[i];
                    maskCnt[i] = 1;
                }
            }
        }

        sumAll = null;   // released before Pass B allocates its own sums

        // Pass B — fg = 255 if v >= mean_bg else v*256/mean_bg; all-foreground windows → 255
        const cntBg = ZigZag.boxSum(maskCnt, w, sh, r);
        const sumBg = ZigZag.boxSum(maskVal, w, sh, r);
        const fg = new Float64Array((y1 - y0) * w);
        for (let i = (y0 - top) * w, j = 0; j < fg.length; i++, j++) {
            const cnt = cntBg[i], sum = sumBg[i], v = gray[i];
            // v >= sum / cnt, in integers (cnt 0 included: 0 >= 0), so paper costs no division
            fg[j] = v * cnt >= sum ? 255 : Math.min(255, v * 256 / Math.max(1, sum / cnt));
        }
        return fg;
    }

    /** The source rows [top, bot) that the foreground of rows y0..y1-1 reads. */
    static bandRows(h, size, y0, y1) {
        const r = Math.floor(size / 2);
        return [Math.max(0, y0 - 2 * r), Math.min(h, y1 + 2 * r)];
    }

    /**
     * Everything after the foreground: Otsu threshold from its histogram (10 %
     * margin crop) shifted by the offset, despeckle, then the output mode.
     * o: options from resolveOptions. fg is modified (despeckled) in place.
     */
    static finish(fg, hist, rgba, w, h, o) {
        const n = w * h;
        const otsu = ZigZag.otsu(hist);
        const [thr, core] = ZigZag.thresholds(hist, otsu, o);
        const info = { size: o.size, autoSize: o.auto, weight: o.weight, otsu, threshold: thr, despeckle: o.despeckle, gamma: o.gamma };

        // What the raised threshold lets in must hang on ink that Otsu's sees too.
        if (core < thr) dropPale(fg, w, h, thr, core);

        // Despeckle: ink components smaller than the area become paper. Done on
        // the 1x foreground, before any output: a removed speck's neighbours are
        // all paper, so every 2x sample around it is paper too, in every mode.
        if (o.despeckle > 1) despeckle(fg, w, h, thr, o);

        if (o.mode === 'gray' || o.mode === 'color') {
            // antialiased background cleanup: blend toward white with the 2x2
            // coverage of the thresholded 2x foreground - sharp text, soft cutoff
            const cov = ZigZag.#coverage(fg, w, h, thr);
            const out = new Uint8ClampedArray(n * 4);

            if (o.mode === 'gray') {
                for (let i = 0; i < n; i++) {
                    const v = Math.trunc(Math.min(255, Math.max(0,
                        cov[i] * 255.0 + (1.0 - cov[i]) * fg[i])));
                    out[i * 4] = out[i * 4 + 1] = out[i * 4 + 2] = v;
                    out[i * 4 + 3] = 255;
                }
            } else {
                // luminance-guided: normalize once on luma, re-apply the colors
                const gray = ZigZag.grayImage(rgba, w, h);
                for (let i = 0; i < n; i++) {
                    const p = i * 4;
                    const ratio = fg[i] / Math.max(1, gray[i]);
                    const c = cov[i], k = 1.0 - c;
                    for (let ch = 0; ch < 3; ch++) {
                        const tc = Math.min(255, rgba[p + ch] * ratio);
                        out[p + ch] = Math.trunc(Math.min(255, Math.max(0, c * 255.0 + k * tc)));
                    }
                    out[p + 3] = 255;
                }
            }
            return { data: applyGamma(out, o.gamma), width: w, height: h, info };
        }

        // binary — threshold, 2x upsample by default for detail preservation
        if (o.upsample) {
            const out = ZigZag.#upsampleBinarize(fg, w, h, thr);
            return { data: out, width: w * 2, height: h * 2, info };
        }
        const out = new Uint8ClampedArray(n * 4);
        const px = new Uint32Array(out.buffer);
        for (let i = 0; i < n; i++) px[i] = fg[i] >= thr ? WHITE : BLACK;
        return { data: out, width: w, height: h, info };
    }
}

export { ZigZag, MODES, DEFAULTS, GRAY_GAMMA, VERSION, autoSize, autoDespeckle, despeckle, dropPale, resolveOptions, gammaCurve, applyGamma };
