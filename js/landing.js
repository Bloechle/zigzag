// SPDX-License-Identifier: AGPL-3.0-only
/*
 * landing.js — the live demo of the landing page.
 *
 * A printed page is drawn, lit unevenly, and the shadow of someone holding a
 * phone is laid over it where the pointer is. That "photo" goes through ZigZag
 * (this repository's CPU port, in its worker) for every frame: nothing is
 * prepared in advance. The photo shows on the left of the zigzag, the output on
 * the right, and both are painted together, from the same frame.
 */

import { ZigZag, autoSize } from './zigzag.js';

const BUDGETS = [420_000, 700_000, 1_000_000];   // pixels per frame; the next one when frames come fast
const FAST = 26;                 // ms
const FACE = 'Besley, Georgia, serif';
const PAPER = '#ece9e1', INK = '#202026';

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

/** The page as printed: headline, text and grain, w x h CSS pixels at scale s. */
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
    if (wide) column(print, w * 0.56, y, w * 0.44 - m, small, 600);
    else column(print, m, below + small, w - 2 * m, small, 600);

    const img = ctx.getImageData(0, 0, c.width, c.height);
    const rnd = random(7);
    for (let i = 0; i < img.data.length; i += 4) {
        const n = (rnd() + rnd() + rnd() - 1.5) * 9;
        img.data[i] += n; img.data[i + 1] += n; img.data[i + 2] += n;
    }
    ctx.putImageData(img, 0, 0);
    return c;
}

/** The shadow: a phone, the hand around it, the forearm. White where there is
 *  none, blurred, made to be multiplied over the page. */
function castShadow() {
    const n = 400, c = canvas(n, n), ctx = c.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, n, n);
    ctx.fillStyle = ctx.strokeStyle = '#000';
    ctx.lineCap = ctx.lineJoin = 'round';
    ctx.translate(160, 140);
    ctx.rotate(-0.22);
    ctx.beginPath();
    ctx.roundRect(-46, -98, 92, 188, 14);                 // the phone
    ctx.fill();
    ctx.lineWidth = 19;
    for (const [y, reach] of [[-22, 66], [4, 74], [30, 72], [55, 62]]) {   // fingers around its left edge
        ctx.beginPath(); ctx.moveTo(0, y + 16); ctx.lineTo(-reach, y); ctx.stroke();
    }
    ctx.lineWidth = 25;                                   // the thumb, along its right edge
    ctx.beginPath(); ctx.moveTo(62, 84); ctx.quadraticCurveTo(84, 30, 66, -34); ctx.stroke();
    ctx.beginPath();                                      // palm, wrist and forearm
    ctx.moveTo(-20, 66); ctx.lineTo(74, 60); ctx.quadraticCurveTo(96, 130, 210, 330);
    ctx.lineTo(110, 380); ctx.quadraticCurveTo(44, 190, -22, 108); ctx.closePath(); ctx.fill();

    // penumbra: three box blurs, near a Gaussian (canvas filters are not everywhere)
    const img = ctx.getImageData(0, 0, n, n), r = 5, side = (2 * r + 1) ** 2;
    let a = new Uint8Array(n * n).map((_, i) => 255 - img.data[i * 4]);
    for (let k = 0; k < 3; k++) a = Uint8Array.from(ZigZag.boxSum(a, n, n, r), v => v / side);
    for (let i = 0; i < n * n; i++) {
        const v = a[i] / 255;                             // full shadow keeps some two fifths of the light, bluer
        img.data[i * 4] = 255 * (1 - 0.60 * v);
        img.data[i * 4 + 1] = 255 * (1 - 0.58 * v);
        img.data[i * 4 + 2] = 255 * (1 - 0.53 * v);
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
    const shadow = castShadow();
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

    /** The light on the page: a lamp at the top left, then the shadow. */
    function expose() {
        const W = page.width, H = page.height;
        if (photo.width !== W || photo.height !== H) { photo.width = W; photo.height = H; }
        const ctx = photoCtx;
        ctx.globalCompositeOperation = 'source-over';
        ctx.drawImage(page, 0, 0);
        ctx.globalCompositeOperation = 'multiply';
        const lamp = ctx.createRadialGradient(W * 0.12, 0, 0, W * 0.12, 0, Math.hypot(W, H));
        lamp.addColorStop(0, '#fffdf6'); lamp.addColorStop(0.45, '#cfc9bd'); lamp.addColorStop(1, '#8b867d');
        ctx.fillStyle = lamp;
        ctx.fillRect(0, 0, W, H);
        // the phone's centre sits at the pointer; the arm leaves by the bottom right
        const size = Math.max(W * 0.6, H * 1.3);
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(shadow, at.x * W - size * 0.40, at.y * H - size * 0.35, size, size);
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
