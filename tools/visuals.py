#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""
Regenerate everything made from the example photos, at the current defaults:

    examples/*_ZZ.png         the outputs
    assets/examples/*.jpg     the web app's thumbnails: the photo, and its background removed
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

THUMB = (360, 400)
HERO = ("04_form", "05_study", "06_poster")
FAINT = "03_manual"                      # its toner is too pale for color: shown in black and white

LINE = ((.62, 0), (.42, 1))              # slanted as in index.html


def split(photo, result):
    """photo left of the line, result right of it."""
    h, w = photo.shape[:2]
    line = np.array([(x * w, y * h) for x, y in LINE], np.int32)
    left = cv2.fillPoly(np.zeros((h, w), np.uint8), [np.vstack([line, [[0, h], [0, 0]]])], 1)
    out = np.where(left[..., None] > 0, photo, result).astype(np.uint8)
    cv2.polylines(out, [line], False, (0, 83, 147), max(3, w // 90), cv2.LINE_AA)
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
        shown = cv2.cvtColor(result, cv2.COLOR_GRAY2RGB) if stem == FAINT else process(photo, mode="color")[0]
        k = shown.shape[0] // photo.shape[0]              # 2 in binary

        side = min(photo.shape[:2])
        part = int(side * 0.62)             # its top left, large enough to read
        inset = int(side * 0.06)
        crop = lambda a, k: cv2.resize(a[k * inset:k * (inset + part * THUMB[1] // THUMB[0]), k * inset:k * (inset + part)],
                                       THUMB, interpolation=cv2.INTER_AREA)
        save_jpg(f"examples/{stem}.jpg", split(crop(photo, 1), crop(shown, k)), 74)

        if stem in HERO:
            w, h = 380, 590
            wide = photo.shape[0] * w // h                # the whole height, its sides trimmed
            x0 = (photo.shape[1] - wide) // 2
            crop = lambda a: cv2.resize(a[:, x0:x0 + wide], (w, h), interpolation=cv2.INTER_AREA)
            x = 15 + HERO.index(stem) * (w + 15)
            hero[20:20 + h, x:x + w] = split(crop(photo), crop(shown))
    save_jpg("before-after.jpg", hero, 88)


if __name__ == "__main__":
    main()
