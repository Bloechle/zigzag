#!/usr/bin/env python3
"""
ZigZag — adaptive document image binarization and background removal.

Implementation of the original algorithm published at ACM DocEng 2024:
Bloechle, Hennebert, Gisler — "ZigZag: A Robust Adaptive Approach to
Non-Uniformly Illuminated Document Image Binarization"
(DOI 10.1145/3685650.3685661).

Two-pass local mean filtering: Pass A classifies likely background pixels
against the weighted local mean; Pass B normalizes each pixel against the
local mean of background-only pixels, equalizing illumination before a
single global Otsu threshold. On request, ink specks below an area that
scales with the window are then removed (despeckle, off by default).

Backends (auto-detected): CuPy (NVIDIA GPU, optional `pip install cupy-cuda12x`)
or OpenCV (CPU). Box sums are exact integers (int32 on OpenCV, a float64
integral image on CuPy), so outputs are identical across backends and across
the Java/JS ports.

Copyright (c) Jean-Luc Bloechle
SPDX-License-Identifier: AGPL-3.0-only

CLI:
  python zigzag.py photo.jpg                     # binary, automatic size
  python zigzag.py -m color photo.jpg            # color foreground
  python zigzag.py -d auto noisy.jpg             # remove specks (dark, noisy photos)
  python zigzag.py -s 30 photo.jpg               # the 1.0 defaults
"""

import argparse
import csv
import glob
import math
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor

import cv2
import numpy as np

try:
    import cupy as cp
    HAS_GPU = cp.cuda.runtime.getDeviceCount() > 0
except Exception:
    cp = None
    HAS_GPU = False

__version__ = '1.9.1'
OTSU_CAP = 250
MODES = ('binary', 'gray', 'color')
MAX_SIZE = 2048     # keeps 255 * (size + 1)² inside the int32 box sums of the other ports


def auto_size(w, h):
    """Automatic window size: one window per 45 px of image diagonal, clamped
    to [20, 250]. sqrt (correctly rounded, unlike hypot) and an explicit
    floor(x + 0.5) keep the three ports in agreement on every input."""
    return min(250, max(20, math.floor(math.sqrt(w * w + h * h) / 45 + 0.5)))


def auto_despeckle(size):
    """Automatic despeckle area: faint, isolated ink specks smaller than
    round(size² / 225) pixels are removed (an area, so it scales as the square of the window:
    2 px at size 20, 4 at 30, 26 at 77). Integer arithmetic, identical in
    every port."""
    return (2 * size * size + 225) // 450


# ── helpers ──────────────────────────────────────────────────────────────────

def to_gray(rgb, xp=np):
    """Rec. 601 luma, round-half-up — identical across the three ports."""
    g = rgb[..., 0] * 0.299 + rgb[..., 1] * 0.587 + rgb[..., 2] * 0.114
    return xp.floor(g + 0.5).clip(0, 255)


def box_sum_cv(src, r):
    """CPU: windowed sum over [x-r..x+r]^2, zero-padded (OpenCV separable filter).
    src is uint8 (gray levels, 0/1 flags): integer sums, exact, half the time of
    float64 ones and equal to them."""
    side = 2 * r + 1
    return cv2.boxFilter(src, cv2.CV_32S, (side, side), normalize=False,
                         borderType=cv2.BORDER_CONSTANT)


def box_sum_integral(src, r, xp=np):
    """GPU/generic: same zero-padded windowed sum via an integral image.
    Integer values summed in float64 stay exact, so results match box_sum_cv
    bit for bit."""
    h, w = src.shape
    ii = xp.zeros((h + 1, w + 1), dtype=xp.float64)
    ii[1:, 1:] = src.astype(xp.float64).cumsum(axis=0).cumsum(axis=1)
    ys = xp.arange(h)
    xs = xp.arange(w)
    y1 = xp.maximum(ys - r, 0)
    y2 = xp.minimum(ys + r + 1, h)
    x1 = xp.maximum(xs - r, 0)
    x2 = xp.minimum(xs + r + 1, w)
    return (ii[y2][:, x2] - ii[y1][:, x2] - ii[y2][:, x1] + ii[y1][:, x1])


def window_counts(w, h, r, xp=np):
    """True pixel count of the clamped window at each position (separable)."""
    cx = xp.minimum(xp.arange(w) + r, w - 1) - xp.maximum(xp.arange(w) - r, 0) + 1
    cy = xp.minimum(xp.arange(h) + r, h - 1) - xp.maximum(xp.arange(h) - r, 0) + 1
    return cy[:, None] * cx[None, :]


def otsu(hist):
    """Standard Otsu, first maximum, capped at OTSU_CAP. Empty levels after the
    maximum give the same variance: the threshold is the middle of that gap, so a
    clean two-level page (pure black on pure white) is cut between its levels."""
    total = int(hist.sum())
    if total == 0:
        return 127
    s = float(np.dot(np.arange(256), hist))
    sum_b, w_b, max_var, thr, end = 0.0, 0, -1.0, 127, 127
    for t in range(256):
        w_b += int(hist[t])
        if w_b == 0:
            continue
        w_f = total - w_b
        if w_f == 0:
            break
        sum_b += t * float(hist[t])
        m_b = sum_b / w_b
        m_f = (s - sum_b) / w_f
        v = w_b * w_f * (m_b - m_f) * (m_b - m_f)
        if v > max_var:
            max_var, thr, end = v, t, t
        elif hist[t] == 0 and end == t - 1:
            end = t
    return min(OTSU_CAP, (thr + end) // 2)


def soft_threshold(hist, thr):
    """The threshold of the gray and color outputs, whose ink keeps its soft edge:
    Otsu's (thr), raised to where the grain of the paper begins. Between the ink and
    the paper the histogram is flat and low; the grain begins past twice that level
    (the median from thr // 2 to thr), or past a tenth of the paper's own (near
    white, at OTSU_CAP), whichever is higher, over 5 levels at a time. On a dark,
    noisy photo it begins at once, and the threshold stays where it is."""
    n = [int(v) for v in hist]
    near = [sum(n[max(0, t - 2):t + 3]) for t in range(256)]
    flat = sorted(near[thr // 2:thr + 1])
    limit = max(2 * max(5, flat[(len(flat) - 1) // 2]), near[OTSU_CAP] // 10)
    while thr < OTSU_CAP and near[thr + 1] <= limit:
        thr += 1
    return thr


def _neighbor(a, axis, step, xp=np):
    """a shifted by one pixel along axis, edge-clamped: step -1 gives the
    previous row/column, +1 the next."""
    if axis == 0:
        return xp.concatenate([a[:1], a[:-1]] if step < 0 else [a[1:], a[-1:]], axis=0)
    return xp.concatenate([a[:, :1], a[:, :-1]] if step < 0 else [a[:, 1:], a[:, -1:]], axis=1)


def upsample_near_ink(fg, thr, y0, y1, xp=np):
    """Center-aligned 2x bilinear upsampling of rows y0..y1-1 of fg, computed only
    where it can fall below thr. Returns (ys, xs, tl, tr, bl, br): output pixel
    (2y+i, 2x+j) of source pixel (ys[k], xs[k]) is tl/tr/bl/br[k] for
    (i, j) = (0,0)/(0,1)/(1,0)/(1,1); every other 2x sample is >= thr.

    At exactly 2x every sample sits at -0.25 / +0.25 of a source pixel, so the
    weights are the constants 0.25 / 0.75 and a sample only reads the 3x3
    neighbourhood. When those nine values are all >= thr (an integer), the
    sample is too: T/4 and 3T/4 are exact, and rounding is monotonic. Paper
    therefore needs no arithmetic; around the ink the products are those of
    a*(1-f) + b*f, vertical pass first, as in the Java and JS ports.
    """
    h, w = fg.shape
    top = max(0, y0 - 1)                              # one more row on each side, where there is one
    near = fg[top:y1 + 1] < thr
    for axis in (0, 1):
        near = near | _neighbor(near, axis, -1, xp) | _neighbor(near, axis, 1, xp)
    ys, xs = xp.nonzero(near[y0 - top:y1 - top])
    ys = ys + y0
    ym, yp = xp.maximum(ys - 1, 0), xp.minimum(ys + 1, h - 1)
    xm, xq = xp.maximum(xs - 1, 0), xp.minimum(xs + 1, w - 1)

    def column(x):            # rows 2y and 2y+1 of the vertical pass, at column x
        c = fg[ys, x]
        return fg[ym, x] * 0.25 + c * 0.75, c * 0.75 + fg[yp, x] * 0.25

    (am, bm), (a0, b0), (ap, bp) = column(xm), column(xs), column(xq)
    return (ys, xs, am * 0.25 + a0 * 0.75, a0 * 0.75 + ap * 0.25,
            bm * 0.25 + b0 * 0.75, b0 * 0.75 + bp * 0.25)


def pale_mask(fg, thr, core):
    """Pixels under thr that belong to no real ink (bool array): 8-connected
    components of fg < thr without a pixel under core. The edge of a shadow is one;
    the soft edge of a letter, or the pale stretch of a line, is not."""
    ink = (fg < thr).astype(np.uint8)
    n, labels = cv2.connectedComponents(ink, connectivity=8)
    pale = np.ones(n, dtype=bool)
    pale[labels[fg < core]] = False
    pale[0] = False                                   # label 0 is the paper
    return pale[labels]


def despeckle_mask(fg, thr, min_area, auto_window=None):
    """Pixels of the ink specks to remove (bool array): 8-connected components of
    fg < thr smaller than min_area. The automatic rule, given the window size,
    spares those that look printed: dark ones (a pixel under FAINT * thr — sensor
    grain stays close to the threshold), then those within size // 6 of a kept
    component (the dot of an i, a comma, an accent).
    fg: a host (NumPy) array — labelled by OpenCV even for the GPU backend."""
    ink = fg < thr
    _, labels, stats, _ = cv2.connectedComponentsWithStats(ink.astype(np.uint8), connectivity=8)
    specks = stats[:, cv2.CC_STAT_AREA] < min_area
    specks[0] = False                                 # label 0 is the paper
    if auto_window:
        specks[labels[fg < FAINT * thr]] = False
        kept = ink & ~specks[labels]
        near = box_sum_cv(kept.astype(np.uint8), auto_window // 6) > 0
        specks[labels[near & ink]] = False
    return specks[labels]


# ── core pipeline (Algorithm 1 of the paper) ─────────────────────────────────

FAINT = 0.7        # the automatic despeckle keeps a speck with a pixel under FAINT * threshold
STRIP = 64         # rows per task on the CPU: small enough for NumPy's temporaries to stay in cache

GRAY_GAMMA = 1.5   # the gray output's default gamma: its ink a shade deeper; color and binary keep 1


def gamma_curve(gamma):
    """The gamma curve of the gray and color outputs: level v becomes
    floor(255 * (v / 255)^gamma + 0.5) — 1 leaves the output as it is, above 1
    the ink is darker (2: 100 -> 39) and the paper's 255 stays white. A table of
    256 levels, the same in every port."""
    return np.array([math.floor(255.0 * math.pow(v / 255.0, gamma) + 0.5) for v in range(256)], np.uint8)


def process(rgb, mode='binary', size=None, weight=90, upsample=True, backend=None,
            threshold_offset=0, despeckle=0, gamma=None):
    """
    rgb: HxWx3 uint8 (RGB). Returns (output_uint8, info_dict).
    size: window in px, or None / 'auto' (default) for auto_size(width, height)
    threshold_offset: manual shift of the auto Otsu threshold (0 = auto)
    despeckle: smallest ink component kept, in source pixels; 0 (default) keeps
      everything, None / 'auto' removes only faint, isolated ones, under auto_despeckle(size)
    gamma: None (default: GRAY_GAMMA in gray, 1 in color); above 1 the ink darker (gamma_curve)
    binary → HxW (2x if upsample) · gray → HxW · color → HxWx3
    backend: None (auto) | 'gpu' (CuPy) | 'cpu' (OpenCV)
    """
    if mode not in MODES:
        raise ValueError(f"invalid mode: {mode!r} (expected binary, gray or color)")
    if getattr(rgb, 'ndim', 0) != 3 or rgb.shape[2] != 3:
        raise ValueError(f"expected an HxWx3 RGB array, got shape {getattr(rgb, 'shape', None)}")
    if rgb.dtype != np.uint8:
        raise ValueError(f"expected uint8 samples, got {rgb.dtype}")
    if rgb.shape[0] == 0 or rgb.shape[1] == 0:
        raise ValueError(f"empty image: {rgb.shape[1]}x{rgb.shape[0]}")
    auto = size is None or size == 'auto'
    if auto:
        size = auto_size(rgb.shape[1], rgb.shape[0])
    if int(size) != size or not 2 <= size <= MAX_SIZE:
        raise ValueError(f"invalid size: {size!r} (expected an integer 2..{MAX_SIZE})")
    if not weight > 0:
        raise ValueError(f"invalid weight: {weight!r} (expected > 0)")
    if int(threshold_offset) != threshold_offset:
        raise ValueError(f"invalid threshold offset: {threshold_offset!r} (expected an integer)")
    threshold_offset = int(threshold_offset)
    size = int(size)
    auto_specks = despeckle is None or despeckle == 'auto'
    if auto_specks:
        despeckle = auto_despeckle(size)
    if int(despeckle) != despeckle or despeckle < 0:
        raise ValueError(f"invalid despeckle: {despeckle!r} (expected an integer >= 0)")
    despeckle = int(despeckle)
    if gamma is None:
        gamma = GRAY_GAMMA if mode == 'gray' else 1.0
    if not 0 < gamma <= 10:
        raise ValueError(f"invalid gamma: {gamma!r} (expected a number in (0, 10])")
    if backend is None or backend == 'auto':
        backend = 'gpu' if HAS_GPU else 'cpu'
    if backend == 'gpu' and not HAS_GPU:
        raise RuntimeError("GPU backend requested but CuPy/CUDA is not available")
    gpu = backend == 'gpu'
    xp = cp if gpu else np
    box = (lambda s, r: box_sum_integral(s, r, xp)) if gpu else box_sum_cv

    # Pixel-wise steps run strip by strip on every core (NumPy releases the GIL);
    # each strip writes its own rows, so the result does not depend on the order.
    # The GPU takes the image whole.
    h, w = rgb.shape[:2]
    rgb = cp.asarray(rgb) if gpu else rgb
    strip = h if gpu else STRIP
    strips = [slice(y, min(h, y + strip)) for y in range(0, h, strip)]
    with ThreadPoolExecutor(os.cpu_count()) as pool:
        def each(fn, items=strips):
            return list((map if gpu else pool.map)(fn, items))

        r = size // 2
        wf = weight / 100.0
        gray = xp.empty((h, w), dtype=xp.uint8)      # bytes in, exact integer box sums out

        def luma(s):
            gray[s] = to_gray(rgb[s], xp)
        each(luma)

        # Pass A — background classification against the weighted local mean
        sum_all, cnt_all = box(gray, r), window_counts(w, h, r, xp)
        mask, masked = xp.empty_like(gray), xp.empty_like(gray)    # 0/1, and gray where 1

        def pass_a(s):
            mask[s] = gray[s] >= wf * sum_all[s] / cnt_all[s]
            masked[s] = gray[s] * mask[s]
        each(pass_a)
        del sum_all, cnt_all         # released before Pass B allocates its own sums

        # Pass B — normalization against the local mean of background-only pixels:
        # fg = 255 if v >= mean_bg else v*256/mean_bg; all-foreground windows → 255
        cnt_bg, sum_bg = each(lambda a: box(a, r), (mask, masked))
        del mask, masked
        fg = xp.empty((h, w), dtype=xp.float64)
        mh, mw = h * 10 // 100, w * 10 // 100        # the histogram leaves a 10% margin out

        def pass_b(s):
            v, mean_bg = gray[s], sum_bg[s] / xp.maximum(cnt_bg[s], 1.0)
            fg[s] = xp.where((v >= mean_bg) | (cnt_bg[s] < 0.5), 255.0,
                             xp.minimum(255.0, v * 256.0 / xp.maximum(1.0, mean_bg)))
            region = fg[max(s.start, mh):min(s.stop, h - mh), mw:w - mw]
            return xp.bincount(region.astype(xp.uint8).ravel(), minlength=256)
        hist = sum(each(pass_b))
        del cnt_bg, sum_bg

        def host(a):
            return cp.asnumpy(a) if gpu else a

        hist = host(hist)
        otsu_thr = otsu(hist)
        base = otsu_thr if mode == 'binary' else soft_threshold(hist, otsu_thr)
        thr, core = (min(255, max(0, t + threshold_offset)) for t in (base, otsu_thr))
        info = {'size': size, 'auto_size': auto, 'weight': weight, 'otsu': otsu_thr,
                'threshold': thr, 'despeckle': despeckle, 'gamma': gamma, 'backend': backend}

        # What the raised threshold lets in must hang on ink that Otsu's sees too.
        if core < thr:
            pale = pale_mask(host(fg), thr, core)
            fg[xp.asarray(pale) if gpu else pale] = 255.0

        # Despeckle: ink components smaller than the area become paper. Done on the
        # 1x foreground, before any output: a removed speck's neighbours are all
        # paper, so every 2x sample around it is paper too, in every mode.
        if despeckle > 1:
            specks = despeckle_mask(host(fg), thr, despeckle, size if auto_specks else None)
            fg[xp.asarray(specks) if gpu else specks] = 255.0

        if mode == 'binary':
            # threshold, 2x upsample by default for detail preservation
            k = 2 if upsample else 1
            out = xp.full((k * h, k * w), 255, dtype=xp.uint8)

            def binary(s):
                if not upsample:
                    out[s][fg[s] < thr] = 0
                    return
                ys, xs, *phases = upsample_near_ink(fg, thr, s.start, s.stop, xp)
                for (i, j), phase in zip(((0, 0), (0, 1), (1, 0), (1, 1)), phases):
                    out[2 * ys + i, 2 * xs + j] = xp.where(phase >= thr, 255, 0)
            each(binary)
            return host(out), info

        # gray and color: antialiased background cleanup — threshold the 2x-upsampled
        # foreground, average each 2x2 block back to 1x (coverage in {0, .25, .5, .75, 1})
        # and blend toward white: free antialiasing at the cutoff, sharp text
        out = xp.empty((h, w) if mode == 'gray' else (h, w, 3), dtype=xp.uint8)

        def blend(s):
            ys, xs, *phases = upsample_near_ink(fg, thr, s.start, s.stop, xp)
            cov = xp.ones(fg[s].shape, dtype=xp.float64)
            cov[ys - s.start, xs] = sum((p >= thr).astype(xp.float64) for p in phases) * 0.25
            level = fg[s]
            if mode == 'color':
                # luminance-guided: normalize once on luma, re-apply the original colors
                ratio = level / xp.maximum(1.0, gray[s])
                level = xp.minimum(255.0, rgb[s] * ratio[..., None])
                cov = cov[..., None]
            out[s] = xp.clip(cov * 255.0 + (1.0 - cov) * level, 0, 255)
        each(blend)
    out = host(out)
    return (out if gamma == 1 else gamma_curve(gamma)[out]), info


# ── CLI ──────────────────────────────────────────────────────────────────────

def _int_arg(minimum, maximum=None, auto=False):
    """argparse type: an integer in [minimum, maximum], or 'auto' (-> None) when allowed."""
    def parse(v):
        if auto and v == "auto":
            return None
        try:
            n = int(v)
        except ValueError:
            n = None
        if n is None or n < minimum or (maximum is not None and n > maximum):
            rng = f">= {minimum}" if maximum is None else f"{minimum}..{maximum}"
            alt = " or 'auto'" if auto else ""
            raise argparse.ArgumentTypeError(f"expected an integer {rng}{alt}, got {v!r}")
        return n
    return parse


def read_rgb(path):
    """The image in a file as HxWx3 uint8 RGB, upright (EXIF orientation applied);
    None when it cannot be read. A transparent image is laid on white paper, as the
    web app does. Through bytes: on Windows cv2.imread and imwrite fail on a path
    with accents."""
    try:
        data = np.fromfile(path, np.uint8)
        bgr = cv2.imdecode(data, cv2.IMREAD_COLOR)
        if bgr is None:
            bgr = cv2.imread(path, cv2.IMREAD_COLOR)     # a truncated JPEG: what there is of it
    except (OSError, cv2.error):
        return None
    if bgr is None:
        return None
    if data[:2].tobytes() != b"\xff\xd8":                # not a JPEG: there may be an alpha channel
        raw = cv2.imdecode(data, cv2.IMREAD_UNCHANGED)
        if raw is not None and raw.ndim == 3 and raw.shape[2] == 4:
            raw = (raw >> (8 if raw.dtype == np.uint16 else 0)).astype(np.int32)
            alpha = raw[..., 3:]
            bgr = ((raw[..., :3] * alpha + 255 * (255 - alpha) + 127) // 255).astype(np.uint8)
    return cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)


def write_png(path, img):
    """Write a gray or RGB image as PNG; False when it cannot be written."""
    ok, png = cv2.imencode(".png", img if img.ndim == 2 else cv2.cvtColor(img, cv2.COLOR_RGB2BGR))
    try:
        with open(path, "wb") as f:
            f.write(png)
    except OSError:
        return False
    return ok


def main():
    parser = argparse.ArgumentParser(
        description="ZigZag - adaptive document image binarization (ACM DocEng 2024).")
    parser.add_argument("images", nargs="+", help="input image file(s)")
    parser.add_argument("-m", "--mode", choices=MODES,
                        default="binary", help="output mode (default: binary)")
    parser.add_argument("-s", "--size", type=_int_arg(2, MAX_SIZE, auto=True), default=None,
                        help="window size in px, or 'auto' (default: auto, "
                             "from the image diagonal; 30 was the 1.0 default)")
    parser.add_argument("-w", "--weight", type=_int_arg(1), default=90,
                        help="mean weight in percent, 85-90 suits most pages (default: 90)")
    parser.add_argument("-T", "--threshold-offset", type=int, default=0,
                        help="manual shift of the auto Otsu threshold (default: 0 = auto)")
    parser.add_argument("-d", "--despeckle", type=_int_arg(0, auto=True), default=0,
                        help="remove ink specks smaller than N source pixels, or auto "
                             "(faint, isolated ones only: text dots are kept); default: 0, keep them all")
    parser.add_argument("-g", "--gamma", type=float, default=None,
                        help="gray and color: the output's gamma, above 1 the ink darker "
                             f"(default: {GRAY_GAMMA} in gray, 1 in color)")
    parser.add_argument("-b", "--backend", choices=["auto", "gpu", "cpu"],
                        default="auto", help="processing backend (default: auto)")
    parser.add_argument("-o", "--output",
                        help="output file, or output directory when batching")
    parser.add_argument("-t", "--time", action="store_true",
                        help="show separate load / process / save timings and a batch summary")
    parser.add_argument("--csv", metavar="PATH",
                        help="write per-image metrics (parameters, otsu, timings) to a CSV file")
    parser.add_argument("--no-upsample", action="store_true",
                        help="binary mode: skip the 2x upsampling")
    parser.add_argument("--version", action="version", version=f"ZigZag {__version__}")
    args = parser.parse_args()

    if args.gamma is not None and not 0 < args.gamma <= 10:
        parser.error(f"invalid gamma: {args.gamma} (expected a number in (0, 10])")
    if args.backend == "gpu" and not HAS_GPU:
        parser.error("GPU backend requested but CuPy/CUDA is not available")

    # expand *, ? and ** patterns even where the shell does not (Windows);
    # each entry carries its path relative to the pattern's fixed prefix,
    # so batch output mirrors the input folder tree
    items = []
    for a in args.images:
        if ("*" in a or "?" in a) and not os.path.exists(a):
            wc = min(a.index(c) for c in "*?" if c in a)
            slash = max(a.rfind("/", 0, wc), a.rfind("\\", 0, wc))
            base = a[:slash + 1] or "."
            for p in sorted(glob.glob(a.replace("[", "[[]"), recursive=True)):
                items.append((p, os.path.relpath(p, base)))
        else:
            items.append((a, os.path.basename(a)))

    if not items:
        print("No input images found.", file=sys.stderr)
        return 1

    out_dir = None
    if args.output and (len(items) > 1 or os.path.isdir(args.output)
                        or args.output.endswith(("/", os.sep))):
        out_dir = args.output
        if os.path.isfile(out_dir):
            parser.error(f"{out_dir} is a file, and several inputs need a directory")
        os.makedirs(out_dir, exist_ok=True)

    rows, written = [], set()
    totals, count, failed = {"load": 0.0, "proc": 0.0, "save": 0.0}, 0, 0
    for path, rel in items:
        if not os.path.exists(path):
            print(f"File not found: {path}", file=sys.stderr)
            failed += 1
            continue
        t0 = time.perf_counter()
        rgb = read_rgb(path)
        if rgb is None:
            print(f"Cannot read image: {path}", file=sys.stderr)
            failed += 1
            continue
        t_load = (time.perf_counter() - t0) * 1000

        t0 = time.perf_counter()
        out, info = process(rgb, mode=args.mode, size=args.size,
                            weight=args.weight, upsample=not args.no_upsample,
                            backend=args.backend,
                            threshold_offset=args.threshold_offset,
                            despeckle=args.despeckle, gamma=args.gamma)
        t_proc = (time.perf_counter() - t0) * 1000

        if out_dir:
            dst = os.path.join(out_dir, os.path.splitext(rel)[0] + "_ZZ.png")
            os.makedirs(os.path.dirname(dst) or ".", exist_ok=True)
        else:
            dst = args.output or os.path.splitext(path)[0] + "_ZZ.png"
        key = os.path.normcase(os.path.realpath(dst))
        if key in written:
            print(f"Not written, another input gave the same output: {path} -> {dst}", file=sys.stderr)
            failed += 1
            continue
        written.add(key)
        t0 = time.perf_counter()
        if not write_png(dst, out):
            print(f"Cannot write image: {dst}", file=sys.stderr)
            failed += 1
            continue
        t_save = (time.perf_counter() - t0) * 1000

        totals["load"] += t_load
        totals["proc"] += t_proc
        totals["save"] += t_save
        count += 1
        oh, ow = out.shape[:2]
        rows.append([path, dst, args.mode, info['size'], info['weight'],
                     info['otsu'], info['threshold'], info['despeckle'], info['gamma'], info['backend'],
                     rgb.shape[1], rgb.shape[0], ow, oh,
                     round(t_load, 1), round(t_proc, 1), round(t_save, 1)])
        otsu_s = (f"thr={info['threshold']} (otsu={info['otsu']}) | "
                  if info['threshold'] != info['otsu'] else f"otsu={info['otsu']} | ")
        timing = (f"load {t_load:.0f} | proc {t_proc:.0f} | save {t_save:.0f} ms"
                  if args.time else f"{t_proc:.0f} ms")
        size_s = f"{info['size']} (auto)" if info['auto_size'] else str(info['size'])
        print(f"{path} -> {dst}  [size={size_s} weight={info['weight']} "
              f"despeckle={info['despeckle']}{'' if info['gamma'] == 1 else ' gamma=' + str(info['gamma'])} | {otsu_s}{info['backend']} | {timing}]")

    if args.csv and rows:
        try:
            f = open(args.csv, "w", newline="", encoding="utf-8")
        except OSError:
            print(f"Cannot write metrics: {args.csv}", file=sys.stderr)
            return 1
        with f:
            w = csv.writer(f, lineterminator="\n")
            w.writerow(["input", "output", "mode", "size", "weight", "otsu", "threshold",
                        "despeckle", "gamma", "backend",
                        "in_width", "in_height", "out_width", "out_height",
                        "load_ms", "proc_ms", "save_ms"])
            w.writerows(rows)
        print(f"metrics -> {args.csv}")

    if args.time and count > 1:
        print(f"-- {count} images | load {totals['load'] / 1000:.2f} s "
              f"| proc {totals['proc'] / 1000:.2f} s ({totals['proc'] / count:.0f} ms/image) "
              f"| save {totals['save'] / 1000:.2f} s")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
