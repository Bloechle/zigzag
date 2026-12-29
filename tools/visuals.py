#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""
Regenerate everything made from the example photos, at the current defaults:

    examples/*_ZZ.png         the outputs
    assets/examples/*.jpg     the web app's thumbnails, photo above the diagonal, output below
    assets/before-after.jpg   the picture of the README and of link previews (1200 x 630)

    python tools/visuals.py
"""

import glob
import os
import sys

import cv2
import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "ports"))
from zigzag import process, read_rgb, write_png  # noqa: E402

THUMB = 144         # shown at 48 CSS px, sharp on a 3x phone
HERO = ("01_letter", "04_form", "06_poster")


def split(photo, result):
    """photo where it lies left of the top-right to bottom-left diagonal, result elsewhere."""
    h, w = photo.shape[:2]
    y, x = np.mgrid[0:h, 0:w]
    out = np.where((x / w + y / h < 1)[..., None], photo, result).astype(np.uint8)
    cv2.line(out, (w, 0), (0, h), (0, 83, 147), max(2, w // 120), cv2.LINE_AA)
    return out


def save_jpg(name, rgb, quality=82):
    cv2.imwrite(os.path.join(ROOT, "assets", name), cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR),
                [cv2.IMWRITE_JPEG_QUALITY, quality])


def main():
    os.makedirs(os.path.join(ROOT, "assets", "examples"), exist_ok=True)
    hero = np.full((630, 1200, 3), 24, np.uint8)
    for path in sorted(glob.glob(os.path.join(ROOT, "examples", "*.jpg"))):
        stem = os.path.splitext(os.path.basename(path))[0]
        photo = read_rgb(path)
        result = process(photo)[0]
        write_png(os.path.join(ROOT, "examples", stem + "_ZZ.png"), result)
        result = cv2.cvtColor(result, cv2.COLOR_GRAY2RGB)

        side = min(photo.shape[:2])         # the top square of the page
        shrink = lambda a, k, size: cv2.resize(a[:k * side, :k * side], size, interpolation=cv2.INTER_AREA)
        save_jpg(f"examples/{stem}.jpg", split(shrink(photo, 1, (THUMB, THUMB)), shrink(result, 2, (THUMB, THUMB))))

        if stem in HERO:
            w, h = 380, 590
            crop = lambda a, k: cv2.resize(a[:k * side * h // w, :k * side], (w, h), interpolation=cv2.INTER_AREA)
            x = 15 + HERO.index(stem) * (w + 15)
            hero[20:20 + h, x:x + w] = split(crop(photo, 1), crop(result, 2))
    save_jpg("before-after.jpg", hero, 88)


if __name__ == "__main__":
    main()
