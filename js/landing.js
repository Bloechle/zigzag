// SPDX-License-Identifier: AGPL-3.0-only
/*
 * landing.js — the live demo of the landing page.
 *
 * A printed page is drawn, lit unevenly, and the shadow of a hand taking
 * its photo is laid over it where the pointer is. That "photo" goes through ZigZag
 * (this repository's CPU port, in its worker) for every frame: nothing is
 * prepared in advance. The photo shows on the left of the zigzag, the output on
 * the right, and both are painted together, from the same frame.
 */

import { ZigZag, autoSize } from './zigzag.js';

const BUDGETS = [420_000, 700_000, 1_000_000];   // pixels per frame; the next one when frames come fast
const FAST = 26;                 // ms
const FACE = 'Besley, Georgia, serif';
const PAPER = '#f1eee7', INK = '#56555b';           // a photo's ink is a gray, never black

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

/** The page as photographed without the shadow: headline and text in uneven
 *  toner, a slightly soft focus, the room's light and grain; w x h CSS pixels at
 *  scale s. */
function printPage(w, h, s, { headline, lead, print }) {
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

    const wide = w > 800;
    const text = wide ? Math.min(30, w / 50) : Math.max(19, w / 19);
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
    if (wide) column(print, w * 0.56, y, w * 0.44 - m, small, 700);
    else column(print, m, below + small, w - 2 * m, small, 700);

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 0.25;                               // soft focus: the page over itself, half a pixel off
    ctx.drawImage(c, 0.6, 0.6);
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
const HAND = `-21.9,-79.2 -24.1,-76.5 -25.1,-73.5 -35.1,-16.9 -36,-15.8 -36.9,-15.6 -43.6,-18.6 -48.8,-18.9
    -53,-16.1 -55.2,-11.5 -55.1,-9.2 -54,-6.8 -50.2,-4.9 -40,4.4 -39.4,5.5 -39.8,8.1 -40.5,8.8 -41.8,8.4
    -50.2,0.6 -55.8,-3.4 -63.6,-7.8 -67.4,-8.9 -69.9,-8.9 -73.4,-6.9 -75.9,-4.4 -77.9,-0.5 -77.6,1.6
    -76.6,3.8 -75.5,4.6 -70.4,6.5 -59.2,15.8 -47.8,26.9 -45.8,30 -45.9,31.6 -46.6,32.2 -47.6,32.2
    -49.2,31.5 -64.4,21.4 -78.4,17 -80.9,17.6 -84.2,20 -86.9,25.6 -86.9,27.5 -85.2,31 -83.5,31.8
    -78.5,32.4 -70.2,36.1 -54,47.6 -52.6,49 -52.2,50.8 -53,51.5 -54.8,51 -64.6,44.4 -72.4,42.2
    -76.8,41.9 -80.1,44 -82.4,47.4 -83.6,51.4 -83.6,52.9 -82.9,54.4 -81,55.6 -78.8,56.1 -74.1,55.4
    -70.5,57.2 -59.8,67.2 -52.9,75.4 -46.6,81.8 -30.2,97 -15.4,107.9 3.8,117.8 8.1,121.5 15.6,129.5
    17.2,131.9 17.1,134.6 17.9,136.1 37,159.8 37.2,161.6 35.1,164.2 35.2,165.8 412.8,633.1 415,636
    415.4,637.4 574,637.4 573.6,636.1 86.5,126.5 82.9,123.1 81.8,123.1 79.2,124.8 77.6,124.5 61.4,106
    60.5,104.2 60,101.1 52.2,92 45.9,82.8 42.1,75.8 40.2,70 42.6,46.1 42.1,16.2 43.5,10.2 46.2,4.4
    49.1,-5.1 52.8,-12 54,-15.5 53.8,-18.4 53.2,-19.4 51.6,-20.6 47.4,-20.9 42.6,-19.9 42,-20.6 48.9,-61
    48.9,-63.6 48.2,-65.9 46.8,-68.4 45.1,-69.9 42.4,-71.1 -14.6,-81.2 -18.2,-81.1`;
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
 * crop of the current frame. onFrame(ms, w, h) reports each frame.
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
    let playing = false, busy = false, sent = 0, frame = null, id = 0, drawn = '';
    let level = 0, quick = 0;                             // in BUDGETS; fast frames in a row
    let size = 0;                                         // the window

    let worker = null;
    try {
        worker = new Worker(new URL('./zigzag-worker.js', import.meta.url), { type: 'module' });
        worker.onmessage = ({ data }) => data.id === id && data.data ? paint(data) : (busy = false);
        worker.onerror = () => { worker = null; busy = false; };
    } catch { /* inline below */ }

    function layout() {
        w = root.clientWidth; h = root.clientHeight;
        if (!w || !h) return;
        const s = Math.min(1.5, Math.sqrt(BUDGETS[level] / (w * h)));
        page = printPage(w, h, s, text);
        // letters this large have strokes wider than a page's: the window follows
        size = Math.min(255, Math.round(1.4 * autoSize(page.width, page.height)));
        drawn = '';
        id++;                                             // a frame of the former size is dropped
        busy = false;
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
            target = { x: 0.40 + 0.24 * Math.sin(t * 0.55), y: 0.44 + 0.16 * Math.sin(t * 0.83 + 1) };
        }
        target ??= { x: 0.36, y: 0.46 };
        at = at ? { x: at.x + (target.x - at.x) * 0.22, y: at.y + (target.y - at.y) * 0.22 } : { ...target };
        const key = `${(at.x * w).toFixed(0)} ${(at.y * h).toFixed(0)} ${explaining}`;
        if (key === drawn) return;                        // nothing moved
        drawn = key;

        frame = expose();
        busy = true;
        sent = performance.now();
        if (worker) {
            const data = frame.data.slice();
            worker.postMessage({ image: { data, width: frame.width, height: frame.height } }, [data.buffer]);
            worker.postMessage({ id: ++id, opts: { size } });
        } else {
            paint(ZigZag.process(frame, { size }));
        }
    }

    function paint(res) {
        const ms = performance.now() - sent;
        if (clean.width !== res.width || clean.height !== res.height) { clean.width = res.width; clean.height = res.height; }
        cleanCtx.putImageData(new ImageData(res.data, res.width, res.height), 0, 0);
        photo.style.visibility = 'visible';
        explain(res.info);
        onFrame?.(ms, frame.width, frame.height);
        busy = false;
        quick = ms < FAST ? quick + 1 : 0;
        if (quick > 12 && level < BUDGETS.length - 1 && page.width < 2 * w) { level++; quick = 0; layout(); }
    }

    /** The method's steps on a crop of the frame around the headline's end. */
    function explain(info) {
        if (!onScreen(steps.photo)) return;
        const W = frame.width, H = frame.height;
        const cw = Math.min(W, 400), ch = Math.min(H, 300);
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
        const even = i => count[i] ? Math.min(255, 256 * gray[i] / Math.max(1, light[i] / count[i])) : 255;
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
        show(steps.result, i => same(even(i) >= info.threshold ? 255 : 0));
    }

    root.addEventListener('pointermove', e => {
        const b = root.getBoundingClientRect();
        target = { x: (e.clientX - b.left) / b.width, y: (e.clientY - b.top) / b.height };
        touched = performance.now();
    });
    new ResizeObserver(layout).observe(root);
    document.fonts.load('700 40px Besley').catch(() => {}).then(layout);

    return {
        /** Only while the landing page is on screen. */
        play(on) {
            if (on === playing) return;
            playing = on;
            busy = false;
            drawn = '';
            if (on) requestAnimationFrame(tick);
            else worker?.postMessage({ image: null });
        },
    };
}
