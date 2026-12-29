#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""
Cross-port parity check — proves that zigzag.py, ZigZag.java and zigzag.js
produce bit-identical output.

The three ports share the same float64 arithmetic, so any divergence is a bug.
This harness generates synthetic documents (non-uniform lighting, several pixel
formats, degenerate sizes), runs every port over a matrix of parameters and
compares the results pixel by pixel. It also checks that the automatic window
size rule gives the same integer in all three ports over a large sample of
image dimensions, that files a phone or a scanner may hand over are read alike
(orientation, transparency, damage), and that the default output of the example
photos is the one committed: a change made to the three ports at once shows there.

The JS port is fed pixels decoded by OpenCV: in the browser the canvas does the
decoding, so what is proven here for JS is the computation, not the decoder.

    python tools/parity.py              # all ports available on this machine
    python tools/parity.py --keep       # keep the working directory

Requires numpy + opencv (always), a JDK 11+ and node 18+ (optional — a missing
runtime is reported as skipped, not as a failure).
"""

import argparse
import glob
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "ports"))
import zigzag  # noqa: E402  (the reference port)
from zigzag import auto_size, gamma_curve, read_rgb  # noqa: E402

import cv2
import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PY = os.path.join(ROOT, "ports", "zigzag.py")
JAVA = os.path.join(ROOT, "ports", "ZigZag.java")
JS = os.path.join(ROOT, "js", "zigzag.js")

MODES = ["binary", "gray", "color"]
# (size, weight, threshold offset, 2x upsample, despeckle, gamma) — ("auto", 90, 0, True, 0, None)
# is the default output since 1.6 (gamma None: the mode's own, 1.5 in gray), the same with
# gamma 1 that of 1.4–1.5, (30, 90, 0, True, 0, 1) the 1.0 one
PARAMS = [("auto", 90, 0, True, 0, None), ("auto", 90, 0, True, 0, 1), (30, 90, 0, True, 0, 1), ("auto", 90, 0, True, "auto", 1),
          (45, 60, -15, True, "auto", 1), (12, 100, 25, True, "auto", 1), (100, 75, 0, True, 50, 1), (30, 90, 0, False, "auto", 1),
          ("auto", 90, 0, True, 0, 2), ("auto", 90, 0, True, 0, 0.8), (30, 90, 0, True, "auto", 2.2)]


# ── test corpus ──────────────────────────────────────────────────────────────

def corpus(d):
    """Write the test images; returns [(name, path)]."""
    rng = np.random.default_rng(7)
    h, w = 431, 613
    yy, xx = np.mgrid[0:h, 0:w]
    bg = (235 - 90 * (xx / w) - 55 * ((yy / h) ** 1.6)
          + 40 * np.exp(-(((xx - 120) ** 2 + (yy - 90) ** 2) / 9000)))
    ink = np.zeros((h, w))
    for i in range(28):
        y0 = 14 + i * 15
        ink[y0:y0 + 6, 20 + (i % 3) * 7: w - 25] = 120
    ink[:, ::9] *= 0.3
    img = np.clip(bg - ink, 0, 255)
    rgb = np.clip(np.stack([img, img * .94, img * .88], -1)
                  + rng.normal(0, 2.5, (h, w, 3)), 0, 255).astype(np.uint8)
    bgr = cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)
    gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)

    out = []
    def put(name, data, ext="png", *a):
        p = os.path.join(d, f"{name}.{ext}")
        cv2.imwrite(p, data, *a)
        out.append((name, p))

    put("color_png", bgr)
    put("color_jpg", bgr, "jpg", [cv2.IMWRITE_JPEG_QUALITY, 95])
    put("gray_png", gray)                                    # linear-gray trap in Java
    put("gray_jpg", gray, "jpg", [cv2.IMWRITE_JPEG_QUALITY, 95])
    put("rgba_png", cv2.cvtColor(bgr, cv2.COLOR_BGR2BGRA))
    # 16-bit samples: every reader must map them to 8-bit the same way (>> 8)
    to16 = lambda a: np.minimum(65535, a.astype(np.uint32) * 257 + 200).astype(np.uint16)
    put("gray16_png", to16(gray))
    put("color16_png", to16(bgr))
    put("tiny", np.array([[10, 200], [250, 5]], dtype=np.uint8))
    put("row", np.arange(60, dtype=np.uint8).reshape(1, 60))  # window wider than image
    put("column", np.arange(60, dtype=np.uint8).reshape(60, 1))
    put("flat", np.full((40, 40), 128, np.uint8))
    # specks of 1 to 60 px (diagonal pairs, blobs, some on the borders) on the
    # lit page: component areas straddle every despeckle threshold used below
    sp = gray.copy()
    for k in range(400):
        y, x = int(rng.integers(0, h)), int(rng.integers(0, w))
        if k % 50 == 0:
            y = 0 if k % 100 == 0 else h - 2               # touch the borders
        if k % 4 == 0:                                     # diagonal pair: one 8-component
            sp[y, x] = 20
            sp[min(y + 1, h - 1), min(x + 1, w - 1)] = 20
        else:
            bh, bw = int(rng.integers(1, 7)), int(rng.integers(1, 11))
            sp[y:y + bh, x:x + bw] = 25
    put("specks_png", sp)
    # A4 proportions, large enough that the automatic size is not clamped (35)
    put("a4_jpg", cv2.resize(bgr, (900, 1273), interpolation=cv2.INTER_LINEAR), "jpg",
        [cv2.IMWRITE_JPEG_QUALITY, 92])
    # clean pages: pure black on pure white (a 1-bit scan, ZigZag's own output), and
    # a near-white one whose threshold reaches the cap
    two = np.where(ink > 60, 0, 255).astype(np.uint8)
    put("two_level", two)
    put("near_white", np.where(ink > 60, 252, 255).astype(np.uint8))
    # black ink on a transparent page: the ink is in the alpha channel alone
    put("transparent_png", np.dstack([np.zeros((h, w, 3), np.uint8), 255 - two]))
    # a phone held upright: the pixels lie on their side, EXIF orientation 6
    ok, jpg = cv2.imencode(".jpg", bgr)
    put_bytes = os.path.join(d, "exif_jpg.jpg")
    with open(put_bytes, "wb") as f:
        f.write(with_orientation(jpg.tobytes(), 6))
    out.append(("exif_jpg", put_bytes))
    return out


def with_orientation(jpg, value):
    """A JPEG with an EXIF segment that holds the orientation tag alone."""
    tiff = b"MM\0*" + struct.pack(">IHHHIHHI", 8, 1, 0x0112, 3, 1, value, 0, 0)
    exif = b"Exif\0\0" + tiff
    return jpg[:2] + b"\xff\xe1" + struct.pack(">H", len(exif) + 2) + exif + jpg[2:]


# ── runners: each returns a HxW or HxWx3 uint8 array in RGB order ────────────

def run_python(src, mode, size, weight, off, up, ds, g, d):
    dst = os.path.join(d, "py.png")
    subprocess.run([sys.executable, PY, src, "-m", mode, "-s", str(size),
                    "-w", str(weight), "-T", str(off), "-d", str(ds), "-o", dst]
                   + ([] if g is None else ["-g", str(g)])
                   + ([] if up else ["--no-upsample"]),
                   check=True, capture_output=True)
    return read(dst)


JAVA_CP = None   # compiled once by main(); `java ZigZag.java` recompiles every call


def run_java(src, mode, size, weight, off, up, ds, g, d):
    dst = os.path.join(d, "java.png")
    subprocess.run(["java", "-cp", JAVA_CP, "ZigZag", src, f"--mode={mode}", f"--size={size}",
                    f"--weight={weight}", f"--threshold-offset={off}", f"--despeckle={ds}",
                    f"--output={dst}"] + ([] if up else ["--no-upsample"]) + ([] if g is None else [f"--gamma={g}"]),
                   check=True, capture_output=True)
    return read(dst)


JS_DRIVER = r"""
import { ZigZag } from '%s';
import fs from 'fs';
const buf = fs.readFileSync(process.argv[2]);
const hdr = new Int32Array(buf.buffer, buf.byteOffset, 2);
const img = { width: hdr[0], height: hdr[1],
    data: new Uint8ClampedArray(buf.buffer, buf.byteOffset + 8, hdr[0] * hdr[1] * 4) };
const o = JSON.parse(process.argv[3]);
const r = ZigZag.process(img, o);
fs.writeFileSync(process.argv[4], Buffer.concat([
    Buffer.from(new Int32Array([r.width, r.height]).buffer), Buffer.from(r.data.buffer)]));
"""


def run_js(src, mode, size, weight, off, up, ds, g, d):
    raw = os.path.join(d, "in.rgba")
    if not os.path.exists(raw):
        rgba = cv2.cvtColor(read_rgb(src), cv2.COLOR_RGB2RGBA)
        with open(raw, "wb") as f:
            f.write(np.array([rgba.shape[1], rgba.shape[0]], np.int32).tobytes())
            f.write(rgba.tobytes())
    drv = os.path.join(d, "drv.mjs")
    with open(drv, "w") as f:
        f.write(JS_DRIVER % JS.replace("\\", "/"))
    dst = os.path.join(d, "js.raw")
    opts = json.dumps({"mode": mode, "size": size, "weight": weight,
                       "thresholdOffset": off, "upsample": up, "despeckle": ds, "gamma": g})
    subprocess.run(["node", drv, raw, opts, dst], check=True, capture_output=True)
    blob = open(dst, "rb").read()
    w, h = np.frombuffer(blob[:8], np.int32)
    a = np.frombuffer(blob[8:], np.uint8).reshape(h, w, 4)
    return a[:, :, :3] if mode == "color" else a[:, :, 0]


def read(path):
    a = cv2.imread(path, cv2.IMREAD_UNCHANGED)
    return cv2.cvtColor(a, cv2.COLOR_BGR2RGB) if a.ndim == 3 else a


def have(cmd):
    return shutil.which(cmd) is not None


# ── automatic size rule: same integer in every port ──────────────────────────

AUTO_JS = r"""
import { autoSize } from '%s';
import fs from 'fs';
const pairs = fs.readFileSync(process.argv[2], 'utf8').trim().split('\n');
fs.writeFileSync(process.argv[3], pairs.map(l => { const [w, h] = l.split(' ').map(Number);
    return autoSize(w, h); }).join('\n'));
"""

AUTO_JAVA = r"""
import java.nio.file.*;
import java.util.stream.Collectors;
public class AutoCheck {
    public static void main(String[] a) throws Exception {
        Files.writeString(Path.of(a[1]), Files.readAllLines(Path.of(a[0])).stream().map(l -> {
            String[] p = l.split(" ");
            return String.valueOf(ZigZag.autoSize(Integer.parseInt(p[0]), Integer.parseInt(p[1])));
        }).collect(Collectors.joining("\n")));
    }
}
"""

# ── gamma curve: the same 256 levels in every port ───────────────────────────

GAMMA_JS = r"""
import { gammaCurve } from '%s';
import fs from 'fs';
const gs = fs.readFileSync(process.argv[2], 'utf8').trim().split('\n').map(Number);
fs.writeFileSync(process.argv[3], gs.map((g) => Array.from(gammaCurve(g)).join(' ')).join('\n'));
"""

GAMMA_JAVA = r"""
import java.nio.file.*;
import java.util.stream.*;
public class GammaCheck {
    public static void main(String[] a) throws Exception {
        Files.writeString(Path.of(a[1]), Files.readAllLines(Path.of(a[0])).stream().map(l -> {
            byte[] c = ZigZag.gammaCurve(Double.parseDouble(l));
            return IntStream.range(0, 256).mapToObj(v -> String.valueOf(c[v] & 0xFF)).collect(Collectors.joining(" "));
        }).collect(Collectors.joining("\n")));
    }
}
"""


def gamma_values():
    """Gammas a person would set (0.1 steps up to 10) and some odd ones."""
    return [round(0.1 * k, 1) for k in range(1, 101)] + [0.33, 0.45, 1.8, 2.2, 2.4, 2.55, 3.14159, 7.77]


def check_gamma(runners, d):
    gs = gamma_values()
    ref = [" ".join(str(int(v)) for v in gamma_curve(g)) for g in gs]
    src = os.path.join(d, "gammas.txt")
    with open(src, "w") as f:
        f.write("\n".join(repr(g) for g in gs))
    fails = 0
    for name in runners:
        if name == "python":
            continue
        dst = os.path.join(d, f"gamma_{name}.txt")
        if name == "js":
            drv = os.path.join(d, "gamma.mjs")
            with open(drv, "w") as f:
                f.write(GAMMA_JS % JS.replace("\\", "/"))
            subprocess.run(["node", drv, src, dst], check=True, capture_output=True)
        else:
            subprocess.run(["java", "-cp", JAVA_CP, "GammaCheck", src, dst], check=True, capture_output=True)
        got = open(dst).read().split("\n")
        bad = sum(a != b for a, b in zip(ref, got)) + abs(len(ref) - len(got))
        print(f"  {'OK  ' if not bad else 'FAIL'} gamma curve, {name}: {len(gs)} gammas x 256 levels, {bad} disagreements")
        fails += bad > 0
    return fails


def auto_pairs():
    """Dimensions around the clamps, plus the random sample whose diagonal/45
    lands closest to a .5 rounding boundary — where a sloppy port would slip."""
    rng = np.random.default_rng(11)
    pairs = {(w, h) for w in range(1, 120, 7) for h in range(1, 12000, 97)}
    wh = rng.integers(1, 20001, size=(400000, 2))
    x = np.sqrt(wh[:, 0].astype(float) ** 2 + wh[:, 1].astype(float) ** 2) / 45
    near = np.argsort(np.abs(x - np.floor(x) - 0.5))[:4000]
    pairs |= {(int(w), int(h)) for w, h in wh[near]}
    pairs |= {(int(w), int(h)) for w, h in wh[:4000]}
    return sorted(pairs)


def check_auto(runners, d):
    pairs = auto_pairs()
    ref = [auto_size(w, h) for w, h in pairs]
    src = os.path.join(d, "pairs.txt")
    with open(src, "w") as f:
        f.write("\n".join(f"{w} {h}" for w, h in pairs))
    fails = 0
    for name in runners:
        if name == "python":
            continue
        dst = os.path.join(d, f"auto_{name}.txt")
        if name == "js":
            drv = os.path.join(d, "auto.mjs")
            with open(drv, "w") as f:
                f.write(AUTO_JS % JS.replace("\\", "/"))
            subprocess.run(["node", drv, src, dst], check=True, capture_output=True)
        else:
            subprocess.run(["java", "-cp", JAVA_CP, "AutoCheck", src, dst],
                           check=True, capture_output=True)
        got = [int(v) for v in open(dst).read().split()]
        bad = sum(a != b for a, b in zip(ref, got)) + abs(len(ref) - len(got))
        print(f"  {'OK  ' if not bad else 'FAIL'} auto size rule, {name}: "
              f"{len(pairs)} dimensions, {bad} disagreements")
        fails += bad > 0
    return fails


# ── row bands (the web app's worker): bands assembled = the whole image ──────

BANDS_JS = r"""
import { ZigZag, autoSize } from '%s';
import fs from 'fs';
let bad = 0;
for (const path of process.argv.slice(2)) {
    const buf = fs.readFileSync(path);
    const [w, h] = new Int32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + 8));
    const rgba = new Uint8ClampedArray(buf.buffer, buf.byteOffset + 8, w * h * 4);
    for (const size of [autoSize(w, h), 12, 100]) {
        const whole = ZigZag.foreground(rgba, w, h, size, 90);
        const wholeHist = ZigZag.histogram(whole, w, h, 10);
        for (const k of [2, 3, 7]) {
            const fg = new Float64Array(w * h), hist = new Uint32Array(256);
            for (let b = 0; b < k; b++) {
                const y0 = Math.floor(h * b / k), y1 = Math.floor(h * (b + 1) / k);
                const [top, bot] = ZigZag.bandRows(h, size, y0, y1);   // only the rows it reads
                const rows = rgba.slice(top * w * 4, bot * w * 4);
                const part = ZigZag.foreground(rows, w, h, size, 90, y0, y1, top);
                fg.set(part, y0 * w);
                ZigZag.histogram(part, w, h, 10, y0, y1).forEach((n, i) => { hist[i] += n; });
            }
            if (fg.some((v, i) => v !== whole[i]) || hist.some((n, i) => n !== wholeHist[i])) {
                console.log(`${path} size ${size}, ${k} bands`);
                bad++;
            }
        }
    }
}
process.exitCode = bad ? 1 : 0;
"""


def check_bands(images, d):
    """The worker computes the foreground in row bands: assembled, they must
    equal the whole image, values and histogram, for any band count."""
    raws = []
    for name, src in images:
        rgba = cv2.cvtColor(read_rgb(src), cv2.COLOR_RGB2RGBA)
        raw = os.path.join(d, f"{name}.bands.rgba")
        with open(raw, "wb") as f:
            f.write(np.array([rgba.shape[1], rgba.shape[0]], np.int32).tobytes())
            f.write(rgba.tobytes())
        raws.append(raw)
    drv = os.path.join(d, "bands.mjs")
    with open(drv, "w") as f:
        f.write(BANDS_JS % JS.replace("\\", "/"))
    res = subprocess.run(["node", drv, *raws], capture_output=True, text=True)
    bad = res.returncode != 0
    print(f"  {'OK  ' if not bad else 'FAIL'} js row bands (2, 3, 7) = whole image, "
          f"{len(raws)} images x 3 sizes")
    for line in (res.stdout + res.stderr).splitlines()[:4]:
        print(f"         {line}")
    return int(bad)


# ── what the comparisons above cannot see ────────────────────────────────────

def check_defaults():
    """The default output of the example photos is the committed one: the ports
    agree with each other even when all three drift together."""
    bad = [os.path.basename(p) for p in sorted(glob.glob(os.path.join(ROOT, "examples", "*.jpg")))
           if not np.array_equal(zigzag.process(read_rgb(p))[0], read(p[:-4] + "_ZZ.png"))]
    print(f"  {'OK  ' if not bad else 'FAIL'} default output = examples/*_ZZ.png {bad or ''}")
    return bool(bad)


def check_versions():
    """One version number everywhere."""
    found = {}
    for path, pattern in {"ports/zigzag.py": r"__version__ = '(.+?)'", "ports/ZigZag.java": r'VERSION = "(.+?)"',
                          "js/zigzag.js": r"VERSION = '(.+?)'", "package.json": r'"version": "(.+?)"',
                          "CITATION.cff": r"(?m)^version: (\S+)", "CHANGELOG.md": r"(?m)^## (\S+)"}.items():
        with open(os.path.join(ROOT, path), encoding="utf-8") as f:
            found[path] = re.search(pattern, f.read()).group(1)
    ok = len(set(found.values())) == 1
    print(f"  {'OK  ' if ok else 'FAIL'} one version: {found['ports/zigzag.py'] if ok else found}")
    return not ok


def check_batch(runners, images, d):
    """A folder of real files: damaged ones and doubles are reported and counted,
    the others written, exit status 1."""
    src = os.path.join(d, "batch")
    os.makedirs(os.path.join(src, "folder.jpg"))
    good = open(dict(images)["color_jpg"], "rb").read()
    png = open(dict(images)["color_png"], "rb").read()
    for name, data in {"a.jpg": good, "b.jpg": b"not an image", "c.png": png[:len(png) // 2],
                       "e.jpg": good, "e.png": png}.items():
        with open(os.path.join(src, name), "wb") as f:
            f.write(data)
    fails = 0
    for name, cmd in {"python": [sys.executable, PY, "-o"],
                      "java": ["java", "-cp", JAVA_CP or "", "ZigZag", "--output="]}.items():
        if name not in runners:
            continue
        out = os.path.join(d, f"batch_{name}")
        cmd = cmd + [out] if name == "python" else cmd[:-1] + [cmd[-1] + out]
        res = subprocess.run(cmd + [os.path.join(src, "*.*")], capture_output=True, text=True)
        got = sorted(os.listdir(out))
        ok = res.returncode == 1 and {"a_ZZ.png", "e_ZZ.png"} <= set(got) <= {"a_ZZ.png", "c_ZZ.png", "e_ZZ.png"}
        print(f"  {'OK  ' if ok else 'FAIL'} batch with damaged files, {name}: exit {res.returncode}, {got}")
        fails += not ok
    return fails


def main():
    ap = argparse.ArgumentParser(description="ZigZag cross-port parity check")
    ap.add_argument("--keep", action="store_true", help="keep the working directory")
    args = ap.parse_args()

    runners = {"python": run_python}
    if have("java") and have("javac"):
        runners["java"] = run_java
    else:
        print("! java/javac not found — Java port skipped")
    if have("node"):
        runners["js"] = run_js
    else:
        print("! node not found — JS port skipped")

    d = tempfile.mkdtemp(prefix="zigzag-parity-")
    if "java" in runners:
        global JAVA_CP
        JAVA_CP = os.path.join(d, "classes")
        drv, gdrv = os.path.join(d, "AutoCheck.java"), os.path.join(d, "GammaCheck.java")
        with open(drv, "w") as f:
            f.write(AUTO_JAVA)
        with open(gdrv, "w") as f:
            f.write(GAMMA_JAVA)
        subprocess.run(["javac", "-d", JAVA_CP, JAVA, drv, gdrv], check=True,
                       capture_output=True)
    images = corpus(d)
    ref = "python"
    others = [k for k in runners if k != ref]
    fails = 0

    print(f"\nautomatic size rule and gamma curve vs {ref}, and the row bands:")
    auto_fails = check_auto(runners, d) + check_gamma(runners, d)
    if "js" in runners:
        auto_fails += check_bands(images, d)
    auto_fails += check_defaults() + check_versions() + check_batch(runners, images, d)

    print(f"\n{len(images)} images x {len(MODES)} modes x {len(PARAMS)} parameter sets "
          f"vs {ref}: {', '.join(others) or '(nothing to compare)'}\n")

    def compare(image):
        name, src = image
        sub = os.path.join(d, name)
        os.makedirs(sub, exist_ok=True)
        worst = []
        for mode in MODES:
            for size, weight, off, up, ds, g in PARAMS:
                tag = other_tag(mode, size, weight, off, up, ds, g)
                a = runners[ref](src, mode, size, weight, off, up, ds, g, sub)
                for other in others:
                    b = runners[other](src, mode, size, weight, off, up, ds, g, sub)
                    if a.shape != b.shape:
                        worst.append(f"{other} {tag}: shape {a.shape} vs {b.shape}")
                    elif not (a == b).all():
                        n = int((a != b).sum())
                        dmax = int(np.abs(a.astype(int) - b.astype(int)).max())
                        worst.append(f"{other} {tag}: {n} px differ, max delta {dmax}")
        return name, worst

    checks = len(images) * len(MODES) * len(PARAMS) * len(others)
    with ThreadPoolExecutor(os.cpu_count()) as pool:
        results = list(pool.map(compare, images))
    for name, worst in results:
        fails += len(worst)
        status = "OK  " if not worst else "FAIL"
        print(f"  {status} {name}")
        for line in worst[:4]:
            print(f"         {line}")

    if not args.keep:
        shutil.rmtree(d, ignore_errors=True)
    fails += auto_fails
    print(f"\n{checks} comparisons, {fails} failures — "
          f"{'ALL PORTS BIT-IDENTICAL' if not fails else 'DIVERGENCE'}")
    return 1 if fails else 0


def other_tag(mode, size, weight, off, up, ds, g=1):
    return f"{mode} {size}/{weight}/{off} despeckle {ds}{'' if up else ' 1x'}{'' if g == 1 else f' gamma {g or "default"}'}"


if __name__ == "__main__":
    sys.exit(main())
