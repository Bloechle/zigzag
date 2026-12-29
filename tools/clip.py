#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""
Film the landing page's live demo for the README: assets/demo.webp, a seamless loop.

    pip install playwright pillow && python -m playwright install chromium
    python tools/clip.py
"""

import asyncio
import io
import math
import os

from PIL import Image
from playwright.async_api import async_playwright

from app_check import ROOT, serve

SIZE = (1200, 568)
FRAMES, MS = 96, 90                      # a slow hand: the eye reads the page


async def main():
    httpd, url = serve()
    async with async_playwright() as p:
        browser = await p.chromium.launch()
        page = await browser.new_page(viewport=dict(zip(("width", "height"), SIZE)), reduced_motion="reduce")      # at full sharpness
        await page.goto(url + "index.html")
        await page.evaluate("document.fonts.ready")
        await page.add_style_tag(content="#demo { position: fixed !important; inset: 0; z-index: 9; margin: 0; height: 100vh !important; border-radius: 0 !important; box-shadow: none !important; }")
        await page.wait_for_timeout(1500)
        box = await page.locator("#demo").bounding_box()
        shots = []
        for k in range(FRAMES + 12):                    # the first ones bring the shadow onto its path
            a = 2 * math.pi * k / FRAMES
            await page.mouse.move(box["width"] * (0.42 + 0.25 * math.sin(a)), box["height"] * (0.46 + 0.17 * math.sin(2 * a)))
            await page.wait_for_timeout(300)
            shots.append(Image.open(io.BytesIO(await page.screenshot(clip=box))).convert("RGB"))
        await browser.close()
    httpd.shutdown()
    shots = [s.resize((1000, round(1000 * s.height / s.width)), Image.LANCZOS) for s in shots[12:]]
    out = os.path.join(ROOT, "assets", "demo.webp")
    shots[0].save(out, save_all=True, append_images=shots[1:], duration=MS, loop=0, quality=76, method=6)
    print(f"{out}: {len(shots)} frames, {os.path.getsize(out) / 1e6:.1f} MB")


if __name__ == "__main__":
    asyncio.run(main())
