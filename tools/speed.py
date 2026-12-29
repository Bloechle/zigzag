#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Time the three ports on one image: best of N runs per output mode, reading and writing excluded.

    python tools/speed.py [image] [--runs N]       # default: examples/01_letter.jpg

The speed figures of the README come from here. Needs NumPy + OpenCV, a JDK 11+ and
Node 18+; a missing runtime is skipped. Shared machines are noisy: quote the best of
at least six runs, and compare ports within one run.
"""
import argparse
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import cv2

ROOT = Path(__file__).resolve().parents[1]
MODES = ("binary", "gray", "color")

JAVA = """
import java.io.File;
public class Speed {
    public static void main(String[] a) throws Exception {
        var img = javax.imageio.ImageIO.read(new File(a[0]));
        int runs = Integer.parseInt(a[1]);
        for (String mode : new String[]{"binary", "gray", "color"}) {
            ZigZag.Options o = new ZigZag.Options(); o.mode = mode;
            double best = 1e9;
            for (int k = 0; k < runs; k++) {
                long t = System.nanoTime(); ZigZag.process(img, o);
                best = Math.min(best, (System.nanoTime() - t) / 1e6);
            }
            System.out.printf("%s %.0f%n", mode, best);
        }
    }
}
"""

# Node has no image decoder: Python hands it the RGBA pixels as a raw file.
NODE = """
import fs from 'fs';
const { ZigZag } = await import(process.argv[1]);
const [w, h, runs] = process.argv.slice(3).map(Number);
const img = { width: w, height: h, data: new Uint8ClampedArray(fs.readFileSync(process.argv[2])) };
for (const mode of ['binary', 'gray', 'color']) {
    let best = 1e9;
    for (let k = 0; k < runs; k++) {
        const t = performance.now(); ZigZag.process(img, { mode });
        best = Math.min(best, performance.now() - t);
    }
    console.log(mode, best.toFixed(0));
}
"""


def python_times(rgb, runs):
    sys.path.insert(0, str(ROOT / "ports"))
    import zigzag
    times = {}
    for mode in MODES:
        best = float("inf")
        for _ in range(runs):
            t = time.perf_counter()
            zigzag.process(rgb, mode=mode)
            best = min(best, time.perf_counter() - t)
        times[mode] = best * 1000
    return times


def parse(out):
    return {m: float(v) for m, v in (line.split() for line in out.strip().splitlines())}


def java_times(image, runs, tmp):
    if not shutil.which("javac"):
        return None
    (tmp / "Speed.java").write_text(JAVA)
    subprocess.run(["javac", "-d", str(tmp), str(ROOT / "ports" / "ZigZag.java"),
                    str(tmp / "Speed.java")], check=True, capture_output=True)
    out = subprocess.run(["java", "-cp", str(tmp), "Speed", str(image), str(runs)],
                         check=True, capture_output=True, text=True).stdout
    return parse(out)


def node_times(rgb, runs, tmp):
    if not shutil.which("node"):
        return None
    h, w = rgb.shape[:2]
    raw = tmp / "rgba.raw"
    raw.write_bytes(cv2.cvtColor(rgb, cv2.COLOR_RGB2RGBA).tobytes())
    module = (ROOT / "js" / "zigzag.js").as_uri()
    out = subprocess.run(["node", "--input-type=module", "-e", NODE, module, str(raw),
                          str(w), str(h), str(runs)], check=True, capture_output=True,
                         text=True).stdout
    return parse(out)


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("image", nargs="?", default=str(ROOT / "examples" / "01_letter.jpg"))
    ap.add_argument("--runs", type=int, default=6)
    a = ap.parse_args()
    bgr = cv2.imread(a.image)
    if bgr is None:
        sys.exit(f"cannot read {a.image}")
    rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
    h, w = rgb.shape[:2]
    print(f"{Path(a.image).name}: {w}x{h} ({w * h / 1e6:.1f} MP), best of {a.runs}, "
          f"{os.cpu_count()} cores, ms")
    with tempfile.TemporaryDirectory() as d:
        tmp = Path(d)
        rows = {"Python": python_times(rgb, a.runs),
                "Java": java_times(a.image, a.runs, tmp),
                "JS": node_times(rgb, a.runs, tmp)}
    print(f"{'':8}" + "".join(f"{m:>8}" for m in MODES))
    for name, t in rows.items():
        cells = "".join(f"{t[m]:8.0f}" for m in MODES) if t else "  (runtime missing)"
        print(f"{name:8}{cells}")


if __name__ == "__main__":
    main()
