// SPDX-License-Identifier: AGPL-3.0-only
/*
 * landing.js — the live demo of the landing page.
 *
 * A printed page is drawn, lit unevenly, and the shadow of a hand taking
 * its photo is laid over it where the pointer is. That "photo" goes through ZigZag
 * for every frame, on the graphics card where there is WebGPU, else through the CPU
 * port in its worker: nothing is prepared in advance. The page is as sharp as the
 * screen when the machine keeps up, coarser when it does not. The photo shows on the left of the line, the output on the
 * right (its background removed, its colors kept), both painted from the same frame.
 */

import { ZigZag, autoSize } from './zigzag.js';
import { ZigZagGPU } from './zigzag-gpu.js';

const BUDGETS = [0.42e6, 0.7e6, 1.1e6, 1.7e6, 2.6e6, 3.8e6];     // pixels per frame
const SMOOTH = 60, SLOW = 90;    // ms a frame: more pixels while they fit in the first, fewer past the second
const FACE = 'Besley, Georgia, serif';
const PAPER = '#f1eee7', INK = '#56555b';           // a photo's ink is a gray, never black
const LOOK = { mode: 'color', gamma: 1.6, thresholdOffset: -40 };    // the gray ink of a photo, brought back to dark; the hand's hard shadow kept out
const PEN = '#4660b8', STAMP = '#c4524c';

/** Deterministic noise: the page has the same grain on every visit. */
function random(seed) {
    return () => (seed = (seed * 16807) % 2147483647) / 2147483647;
}

const canvas = (w, h) => Object.assign(document.createElement('canvas'), { width: w, height: h });

/** Whether any of an element shows in the window. */
function onScreen(el) {
    const box = el.getBoundingClientRect();
    return box.bottom > 0 && box.top < innerHeight;
}

/** Break text into lines no wider than max, with the context's current font. */
function wrap(ctx, text, max) {
    const lines = [];
    let line = '';
    for (const word of text.split(' ')) {
        const longer = line ? line + ' ' + word : word;
        if (line && ctx.measureText(longer).width > max) { lines.push(line); line = word; } else line = longer;
    }
    return [...lines, line];
}

/** Smooth noise in about [-1, 1]: random values on a grid of cells, blended. */
function clouds(rnd, cells) {
    const n = cells + 2, grid = Float32Array.from({ length: n * n }, () => rnd() * 2 - 1);
    const ease = t => t * t * (3 - 2 * t);
    return (x, y) => {                                    // x, y in [0, 1]
        const gx = x * cells, gy = y * cells, i = Math.floor(gx), j = Math.floor(gy);
        const u = ease(gx - i), v = ease(gy - j), o = j * n + i;
        return (grid[o] * (1 - u) + grid[o + 1] * u) * (1 - v) + (grid[o + n] * (1 - u) + grid[o + n + 1] * u) * v;
    };
}

/** The light of a room on a sheet that does not lie flat: a warm lamp at the top
 *  left, daylight in a slanted strip from the right, a fold, gentle waves.
 *  A small canvas, to be stretched and multiplied over the page. */
function roomLight() {
    const n = 192, c = canvas(n, n), ctx = c.getContext('2d'), img = ctx.createImageData(n, n);
    const rnd = random(23), waves = clouds(rnd, 3), ripples = clouds(rnd, 8);
    const spot = (x, y, cx, cy, r) => Math.exp(-((x - cx) ** 2 + (y - cy) ** 2) / (2 * r * r));
    for (let j = 0, o = 0; j < n; j++) for (let i = 0; i < n; i++, o += 4) {
        const x = i / n, y = j / n;
        const sheet = 1 + 0.13 * waves(x, y) + 0.05 * ripples(x, y)
            + 0.11 * Math.tanh((x + 0.06 * y - 0.36) * 26) * Math.exp(-(((x + 0.06 * y - 0.36) * 9) ** 2));
        const lamp = 0.62 * spot(x, y, 0.13, 0.12, 0.30) + 0.10 * spot(x, y, 0.45, 0.62, 0.16);
        const across = x + 0.55 * y;                      // the strip of daylight, its edges soft
        const day = 0.24 / (1 + Math.exp(-(across - 0.78) * 22)) / (1 + Math.exp((across - 1.12) * 16));
        const room = 0.50 - 0.12 * spot(x, y, 0.98, 1, 0.4);
        const f = 255 * sheet;
        img.data[o] = f * (room + lamp + day * 0.90);
        img.data[o + 1] = f * (room + lamp * 0.95 + day * 0.97);
        img.data[o + 2] = f * (room * 1.01 + lamp * 0.82 + day * 1.06);
        img.data[o + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
    return c;
}

/** A word circled in blue ink, by hand: the loop does not close on itself. */
function penLoop(ctx, x, y, rx, ry, width) {
    ctx.beginPath();
    for (let a = -2.3; a < 4.5; a += 0.08) {
        const grow = 1 + 0.018 * (a - 1);
        ctx.lineTo(x + rx * grow * Math.cos(a), y + ry * grow * Math.sin(a + 0.12));
    }
    ctx.strokeStyle = PEN;
    ctx.lineWidth = width;
    ctx.lineCap = ctx.lineJoin = 'round';
    ctx.stroke();
}

/** A red rubber stamp of a few lines, width wide, set down askew. */
function rubberStamp(ctx, lines, x, y, width) {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(-0.13);
    ctx.fillStyle = ctx.strokeStyle = STAMP;
    ctx.textAlign = 'center';
    ctx.font = '700 100px Outfit, sans-serif';
    const size = 82 * width / Math.max(...lines.map(l => ctx.measureText(l).width));
    const height = size * (lines.length + 0.42);
    ctx.lineWidth = size * 0.11;
    ctx.beginPath();
    ctx.roundRect(-width / 2, -height / 2, width, height, size * 0.22);
    ctx.stroke();
    ctx.font = `700 ${size}px Outfit, sans-serif`;
    lines.forEach((l, i) => ctx.fillText(l, 0, size * (i - (lines.length - 1) / 2 + 0.35)));
    ctx.restore();
}

/** The page as photographed without the shadow: headline and text in uneven
 *  toner, a slightly soft focus, the room's light and grain; w x h CSS pixels at
 *  scale s. */
function printPage(w, h, s, { headline, lead, print, stamp }) {
    const c = canvas(Math.round(w * s), Math.round(h * s));
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = PAPER;
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.scale(s, s);
    ctx.fillStyle = INK;
    ctx.textBaseline = 'alphabetic';

    const m = Math.max(20, w * 0.045);
    const fit = size => { ctx.font = `700 ${size}px ${FACE}`; return Math.max(...headline.map(l => ctx.measureText(l).width)); };
    const big = Math.min(100 * (w - 2 * m) / fit(100), h * 0.29);
    ctx.font = `700 ${big}px ${FACE}`;
    let y = m * 0.6 + big * 0.86;
    for (const line of headline) { ctx.fillText(line, m, y); y += big * 0.98; }
    const cut = headline[0].lastIndexOf(' ') + 1;         // the pen's loop, around the first line's last word
    const from = m + ctx.measureText(headline[0].slice(0, cut)).width, wordWidth = ctx.measureText(headline[0].slice(cut)).width;
    const under = m + ctx.measureText(headline[1]).width;

    const wide = w > 800;
    const text = wide ? Math.min(30, w / 50, h / 19) : Math.max(19, w / 19);
    y += text * 0.6 - big * 0.35;
    const column = (str, x, top, width, size, weight) => {
        ctx.font = `${weight} ${size}px ${FACE}`;
        for (const line of wrap(ctx, str, width)) {
            if (top < h - size * 0.4) ctx.fillText(line, x, top);          // no line cut by the edge
            top += size * 1.5;
        }
        return top;
    };
    const below = column(lead, m, y, wide ? w * 0.4 : w - 2 * m, text, 600);
    // the small print: the hard part for a binarizer
    const small = text * (wide ? 0.68 : 0.8);
    const end = wide ? column(print, w * 0.56, y, w * 0.44 - m, small, 700)
        : column(print, m, below + small, w - 2 * m, small, 700);

    penLoop(ctx, from + wordWidth / 2, m * 0.6 + big * 0.54, wordWidth * 0.56, big * 0.53, big * 0.035);
    if (wide && h - end > big * 0.5) rubberStamp(ctx, stamp, w * 0.83, (end + h) / 2 - small * 0.7, Math.min(w * 0.2, (h - end) * 1.5));
    else if (wide) rubberStamp(ctx, stamp, (under + w - m * 0.5) / 2, m * 0.6 + big * 1.56, Math.min(w - under - m * 1.6, big * 1.7));
    else rubberStamp(ctx, stamp, w * 0.68, h - m - w * 0.12, w * 0.4);

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 0.25;                               // soft focus: the page over itself, half a pixel off
    ctx.drawImage(c, 0.6 * Math.max(1, s), 0.6 * Math.max(1, s));
    ctx.globalAlpha = 1;

    const W = c.width, H = c.height, rnd = random(7), toner = clouds(rnd, 40), fibres = clouds(rnd, 150);
    const tint = img => {
        for (let y = 0, o = 0; y < H; y++) for (let x = 0; x < W; x++, o += 4) {
            const ink = (240 - img.data[o]) / 150;        // 0 on paper, 1 on ink
            const n = 3.5 * fibres(x / W, y / H) + ink * (9 + 15 * toner(x / W, y / H));
            for (let k = 0; k < 3; k++) img.data[o + k] += n;
        }
        return img;
    };
    ctx.putImageData(tint(ctx.getImageData(0, 0, W, H)), 0, 0);
    ctx.globalCompositeOperation = 'multiply';
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(roomLight(), 0, 0, W, H);
    const img = ctx.getImageData(0, 0, W, H);             // the sensor's grain, last
    for (let i = 0; i < img.data.length; i += 4) {
        const n = (rnd() + rnd() + rnd() - 1.5) * 6;
        img.data[i] += n; img.data[i + 1] += n; img.data[i + 2] += n;
    }
    ctx.putImageData(img, 0, 0);
    return c;
}

/** The outline of a right hand holding a phone, in millimetres from the phone's
 *  centre: a rigged 3D hand posed around a 75 x 155 mm phone, projected, its arm
 *  sleeved. The hand is the generic hand of WebXR Input Profiles (MIT License,
 *  Copyright (c) 2019 Amazon). */
const HAND = `-16.9,-80.1 -18.6,-78.1 -20.1,-74.2 -41.6,11.8 -42.6,12.9 -48.2,11.8 -50.6,12.5 -55.1,15.8
    -56.8,19.8 -56.8,22.2 -53.6,30 -50.4,34.9 -50.2,36 -51.1,36.6 -55.6,36.6 -58.9,39 -60.8,41.5
    -62.1,46.4 -62.1,49.2 -61.4,52.1 -56,62 -57.1,66.8 -57.1,68.6 -55.8,75.1 -53.6,80.2 -49.9,86.4
    -47.6,88.4 -45.1,88.9 -42.6,87.9 -41,86.1 -39.9,84 -38.8,83.6 -17.8,99 -11.4,103.1 5,111.6
    12.4,114.4 18.9,116 24.5,118.4 31.6,123.2 36.8,127.6 39.1,130.1 39.2,132.6 39.9,133.9 62.6,155.1
    63.1,156.6 61.4,159.5 61.4,160.6 63.2,162.9 569.5,636 570.1,637.4 637.4,637.4 637.4,533.4 636,533
    106.1,114.5 103,112.4 101.6,112.5 99,114.6 97.5,114.2 80,99.1 78.4,97.4 77.1,93.6 67.8,85.4 60.2,77
    54.9,69.4 53.1,65.2 52.8,42.2 51.4,28.2 50,20.8 49.5,12 50.2,7 52.5,0.6 54.5,-9.4 57.6,-16.6
    58.5,-19.9 58.5,-21.6 57.6,-23.6 55.2,-25.1 49.9,-24.5 45.9,-22.4 44.8,-22.9 45,-25.5 53,-57.4
    53.1,-60.4 51.9,-64.1 49.4,-66.9 46,-68.4 -7.8,-81.9 -12.6,-82.1`;
const PHONE_HEIGHT = 155;
const SPRITE = 512, UNIT = 0.68;             // the shadow's canvas, and its pixels per millimetre
const ORIGIN = 130;                          // the phone's centre in it, in millimetres, both ways

/** That outline filled, as 0/255 per pixel. */
function handShape() {
    const c = canvas(SPRITE, SPRITE), ctx = c.getContext('2d');
    ctx.scale(UNIT, UNIT);
    ctx.translate(ORIGIN, ORIGIN);
    ctx.fill(new Path2D(`M${HAND}Z`));
    const px = ctx.getImageData(0, 0, SPRITE, SPRITE).data;
    return new Uint8Array(SPRITE * SPRITE).map((_, i) => px[i * 4 + 3]);
}

/** Two box blurs of radius r: a soft edge. */
function blur(a, r) {
    const side = (2 * r + 1) ** 2;
    for (let k = 0; k < 2; k++) a = Uint8Array.from(ZigZag.boxSum(a, SPRITE, SPRITE, r), v => v / side);
    return a;
}

/** The shadow one light casts: white where there is none, to be multiplied over
 *  the page. The arm is higher above the page than the phone, so its edge is
 *  softer. keep: the light left in the full shadow, per channel. */
function castShadow(shape, near, far, keep) {
    const c = canvas(SPRITE, SPRITE), ctx = c.getContext('2d'), img = ctx.createImageData(SPRITE, SPRITE);
    const sharp = blur(shape, near), soft = blur(shape, far);
    for (let y = 0, i = 0; y < SPRITE; y++) for (let x = 0; x < SPRITE; x++, i++) {
        const up = Math.max(0, Math.min(1, (x + y - 290) / 200));
        const v = (sharp[i] * (1 - up) + soft[i] * up) / 255;
        for (let k = 0; k < 3; k++) img.data[i * 4 + k] = 255 * (1 - (1 - keep[k]) * v);
        img.data[i * 4 + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
    return c;
}

/**
 * Runs the demo in root (an element holding canvases .photo and .clean).
 * steps: { photo, paper, light, result } canvases explaining the method on a
 * crop of the current frame. onFrame(ms) reports each frame.
 * Returns { play(on) }.
 */
export function startLanding({ root, text, steps, onFrame }) {
    const photo = root.querySelector('.photo'), clean = root.querySelector('.clean');
    const photoCtx = photo.getContext('2d', { willReadFrequently: true });
    const cleanCtx = clean.getContext('2d');
    const still = matchMedia('(prefers-reduced-motion: reduce)');
    const hand = handShape();
    const lampShadow = castShadow(hand, 2, 6, [0.57, 0.585, 0.62]);      // the lamp's, bluish
    const dayShadow = castShadow(hand, 6, 10, [0.78, 0.77, 0.75]);      // the window's, wider and faint
    let page = null, w = 0, h = 0;                        // the hero, in CSS pixels
    let target = null, at = null, touched = -1e9;         // the shadow: wanted, current (0-1), last moved by hand
    let playing = false, busy = false, frame = null, turn = 0, drawn = '', last = 0;
    let level = still.matches ? 3 : 0, top = BUDGETS.length - 1;       // in BUDGETS; the highest this machine keeps up with
    let scale = 1, frames = 0, spent = 0;                 // canvas pixels per CSS pixel; the frames timed at this level
    let size = 0;                                         // the window

    let gpu = null;
    const gpuReady = (async () => {
        if (!ZigZagGPU.isSupported()) return;
        const g = new ZigZagGPU();
        await g.init();
        gpu = g;
    })().catch(() => {});
    function dropGpu() {
        gpu?.destroy();
        gpu = null;
    }

    let worker = null, answer = null;
    try {
        worker = new Worker(new URL('./zigzag-worker.js', import.meta.url), { type: 'module' });
        worker.onmessage = ({ data }) => answer(data.data ? data : null);
        worker.onerror = () => { worker = null; answer?.(null); };
    } catch { /* inline below */ }

    /** ZigZag's output for a photo: the graphics card first, the worker next, inline last. */
    async function zigzag(image) {
        const opts = { ...LOOK, size };
        if (gpu) {
            try {
                await gpu.uploadImage(image);
                return await gpu.process(opts);
            } catch { dropGpu(); }
        }
        if (worker) {
            const data = image.data.slice();
            const res = await new Promise(resolve => {
                answer = resolve;
                worker.postMessage({ image: { data, width: image.width, height: image.height } }, [data.buffer]);
                worker.postMessage({ id: turn, opts });
            });
            if (res) return res;
        }
        return ZigZag.process(image, opts);
    }

    const sharpest = () => Math.min(2, Math.max(1, devicePixelRatio));       // the screen's own pixels

    function layout() {
        w = root.clientWidth; h = root.clientHeight;
        if (!w || !h) return;
        scale = Math.min(sharpest(), Math.sqrt(BUDGETS[level] / (w * h)));
        page = printPage(w, h, scale, text);
        // letters this large have strokes wider than a page's: the window follows
        size = Math.min(255, Math.round(1.2 * autoSize(page.width, page.height)));
        drawn = '';
        turn++;                                           // a frame of the former size is dropped
        frames = spent = 0;
    }

    /** The photo: the lit page under the hand's two shadows. */
    function expose() {
        const W = page.width, H = page.height, ctx = photoCtx;
        if (photo.width !== W || photo.height !== H) { photo.width = W; photo.height = H; }
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.globalCompositeOperation = 'source-over';
        ctx.drawImage(page, 0, 0);
        ctx.globalCompositeOperation = 'multiply';
        ctx.imageSmoothingQuality = 'high';
        const k = Math.max(H * 0.58, W * 0.28) / PHONE_HEIGHT;
        const turn = 0.45 * (at.x - 0.4) - 0.2 * (at.y - 0.45);    // the arm pivots at the elbow
        const lay = (shadow, dx, dy, grow) => {
            const u = k * grow;
            ctx.setTransform(1, 0, 0, 1, at.x * W + dx * k, at.y * H + dy * k);
            ctx.rotate(turn);
            ctx.drawImage(shadow, -ORIGIN * u, -ORIGIN * u, SPRITE / UNIT * u, SPRITE / UNIT * u);
        };
        lay(dayShadow, -24, 12, 1.06);
        lay(lampShadow, 0, 0, 1);
        return ctx.getImageData(0, 0, W, H);
    }

    function tick(now) {
        if (!playing) return;
        requestAnimationFrame(tick);
        if (busy || !page) return;
        const explaining = onScreen(steps.photo);
        if ((now - touched > 4000 || !onScreen(root)) && !still.matches) {     // nobody at the pointer: drift
            const t = now / 1000;
            target = { x: 0.40 + 0.24 * Math.sin(t * 0.25), y: 0.44 + 0.16 * Math.sin(t * 0.37 + 1) };
        }
        target ??= { x: 0.36, y: 0.46 };
        const ease = 1 - Math.exp(-Math.min(100, now - last) / 110);           // the same pace at any frame rate
        last = now;
        at = at ? { x: at.x + (target.x - at.x) * ease, y: at.y + (target.y - at.y) * ease } : { ...target };
        const key = `${(at.x * w).toFixed(0)} ${(at.y * h).toFixed(0)} ${explaining}`;
        if (key === drawn) return;                        // nothing moved
        drawn = key;

        busy = true;
        clear().finally(() => {
            busy = false;
            if (!playing) release();
        });
    }

    /** One frame: exposed, cleaned, painted. */
    async function clear() {
        const mine = turn, start = performance.now();
        frame = expose();
        const sent = performance.now();
        const res = await zigzag(frame);
        if (mine !== turn) return;
        const ms = performance.now() - sent;
        if (clean.width !== res.width || clean.height !== res.height) { clean.width = res.width; clean.height = res.height; }
        cleanCtx.putImageData(new ImageData(res.data, res.width, res.height), 0, 0);
        photo.style.visibility = 'visible';
        explain(res.data);
        onFrame?.(ms);
        pace(performance.now() - start);
    }

    /** After a few frames: as many pixels as this machine keeps up with. */
    function pace(ms) {
        if (still.matches) return;                        // nothing moves by itself: sharp from the start
        if (++frames > 2) spent += ms;                    // the first ones set things up
        if (frames < 10) return;
        const each = spent / (frames - 2), now = level;
        frames = spent = 0;
        if (each > SLOW) {
            if (level > 0) top = --level;
            else if (gpu) dropGpu();                      // a software one: the processor does better
        } else if (scale < sharpest()) {
            while (level < top && each * BUDGETS[level + 1] / BUDGETS[now] < SMOOTH) level++;
        }
        if (level !== now) layout();
    }

    function release() {
        gpu?.destroy();                                   // its buffers; they come back with the next frame
        worker?.postMessage({ image: null });
    }

    /** The method's steps on a crop of the frame around the headline's end. */
    function explain(output) {
        if (!onScreen(steps.photo)) return;
        const W = frame.width, H = frame.height;
        const k = Math.max(1, Math.min(1.5, scale));
        const cw = Math.min(W, Math.round(400 * k)), ch = Math.min(H, Math.round(300 * k));
        const x0 = Math.round(Math.max(0, Math.min(W - cw, at.x * W - cw * 0.5)));
        const y0 = Math.round(Math.max(0, Math.min(H - ch, at.y * H - ch * 0.6)));
        const crop = photoCtx.getImageData(x0, y0, cw, ch), n = cw * ch;
        const r = Math.floor(size / 2);
        const gray = ZigZag.grayImage(crop.data, cw, ch);
        const ones = new Uint8Array(n).fill(1);
        const sum = ZigZag.boxSum(gray, cw, ch, r), area = ZigZag.boxSum(ones, cw, ch, r);
        const paper = Uint8Array.from(gray, (v, i) => v >= 0.9 * sum[i] / area[i] ? 1 : 0);
        const count = ZigZag.boxSum(paper, cw, ch, r);
        const light = ZigZag.boxSum(gray.map((v, i) => v * paper[i]), cw, ch, r);
        const show = (c, rgb) => {
            c.width = cw; c.height = ch;
            const out = new ImageData(cw, ch), px = out.data;
            for (let i = 0, o = 0; i < n; i++, o += 4) {
                const v = rgb(i);
                px[o] = v[0]; px[o + 1] = v[1]; px[o + 2] = v[2]; px[o + 3] = 255;
            }
            c.getContext('2d').putImageData(out, 0, 0);
        };
        const same = v => [v, v, v];
        show(steps.photo, i => same(gray[i]));
        show(steps.paper, i => paper[i] ? same(gray[i]) : [0, 83, 147]);
        show(steps.light, i => same(count[i] ? light[i] / count[i] : 0));
        show(steps.result, i => {
            const o = ((y0 + Math.floor(i / cw)) * W + x0 + i % cw) * 4;
            return [output[o], output[o + 1], output[o + 2]];
        });
    }

    root.addEventListener('pointermove', e => {
        const b = root.getBoundingClientRect();
        target = { x: (e.clientX - b.left) / b.width, y: (e.clientY - b.top) / b.height };
        touched = performance.now();
    });
    new ResizeObserver(layout).observe(root);
    Promise.all([gpuReady, ...['Besley', 'Outfit'].map(f => document.fonts.load(`700 40px ${f}`))]).catch(() => {}).then(layout);

    return {
        /** Only while the landing page is on screen. */
        play(on) {
            if (on === playing) return;
            playing = on;
            drawn = '';
            if (on) requestAnimationFrame(tick);
            else if (!busy) release();
        },
    };
}
