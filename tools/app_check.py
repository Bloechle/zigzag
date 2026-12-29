#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""
Web app check — the gate for index.html, the browser ports and the service worker.

Pushing to main publishes the app (GitHub Pages), so this runs in CI on every
change to them. It serves the repository, opens it in headless Chromium with a
software WebGPU adapter (SwiftShader), and checks:

  1. WebGPU accelerator vs CPU port on the example photo, every mode, despeckle
     on and off: binary output identical, gray/color within the documented
     float32 tolerance (a handful of pixels off by one gray level).
  2. The app itself: example photo processed, automatic window, the badge's
     parameters behind ?, mode switch, Specks switch, Reset, settings migrated from an
     older version, no errors; then the same photo in a browser without WebGPU (CPU port
     in its worker): Save, Rotate and Home during a run, a broken file, Space, Back.
  3. The same page in Safari's engine (WebKit) and in Firefox: the live demo runs and
     fits a laptop's first screen, the output is the port's, pixel for pixel, the settings
     fit their panel, Save saves.
  4. Installed: an image shared to the app (share_target) opens; then the page
     reloads with the server stopped (offline).

    pip install playwright && python -m playwright install chromium firefox webkit
    python tools/app_check.py
"""

import asyncio
import base64
import functools
import http.server
import os
import sys
import threading

from playwright.async_api import async_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEBGPU = ["--enable-unsafe-webgpu", "--use-webgpu-adapter=swiftshader"]
GRAY_TOLERANCE = 1e-4          # fraction of samples allowed to differ, by one level before gamma
EDGE_TOLERANCE = 1e-6          # and by more: float32 can put a point right on the threshold on its other side,
EDGE_STEP = 64                 # which moves its pixel by one of the four steps from ink to paper

GPU_VS_CPU = """async () => {
    const { ZigZag } = await import('./js/zigzag.js');
    const { ZigZagGPU } = await import('./js/zigzag-gpu.js');
    if (!ZigZagGPU.isSupported()) return null;
    const bmp = await createImageBitmap(await (await fetch('examples/01_letter.jpg')).blob());
    const ctx = new OffscreenCanvas(bmp.width, bmp.height).getContext('2d');
    ctx.drawImage(bmp, 0, 0);
    const img = ctx.getImageData(0, 0, bmp.width, bmp.height);
    const gpu = new ZigZagGPU();
    await gpu.init();
    await gpu.uploadImage(img);
    const rows = [];
    for (const mode of ['binary', 'gray', 'color']) for (const opts of [
        { despeckle: 'auto' }, {}, { gamma: 2 }, { weight: 70, thresholdOffset: -20, upsample: false, despeckle: 30 }]) {
        const a = ZigZag.process(img, { mode, ...opts });
        const b = await gpu.process({ mode, ...opts });
        let diff = 0, dmax = 0, edge = 0;
        // a level off by one stays off by one through the gamma's table, its slope at most
        // the gamma (2: a step of 1 near white becomes 2)
        const level = Math.ceil(Math.max(1, a.info.gamma));
        for (let i = 0; i < a.data.length; i++) {
            const d = Math.abs(a.data[i] - b.data[i]);
            if (d) { diff++; edge += d > level; dmax = Math.max(dmax, d); }
        }
        rows.push({ mode, opts: JSON.stringify(opts), shape: a.width === b.width && a.height === b.height,
                    frac: diff / a.data.length, edge: edge / a.data.length, dmax,
                    info: JSON.stringify(a.info) === JSON.stringify(b.info) });
    }
    return rows;
}"""


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def serve():
    handler = functools.partial(QuietHandler, directory=ROOT)
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd, f"http://127.0.0.1:{httpd.server_address[1]}/"


class Checks:
    def __init__(self):
        self.failures = 0

    def ok(self, cond, label):
        print(f"  {'OK  ' if cond else 'FAIL'} {label}")
        self.failures += not cond


# The binary result on screen against the CPU port run on the same source.
SAME_AS_PORT = """async settings => {
    const { ZigZag } = await import('./js/zigzag.js');
    const src = document.getElementById('canvasOriginal');
    const img = src.getContext('2d').getImageData(0, 0, src.width, src.height);
    const ref = ZigZag.process(img, { mode: 'binary', ...settings });
    const out = document.getElementById('canvasResult');
    if (out.width !== ref.width || out.height !== ref.height) return false;
    const got = out.getContext('2d').getImageData(0, 0, out.width, out.height).data;
    return got.every((v, i) => v === ref.data[i]);
}"""


# What index.html opens these two examples with
LETTER = {"mode": "color"}
FORM = {"mode": "color"}


# The share of black in the demo's output.
DEMO_INK = """() => {
    const c = document.querySelector('#demo .clean');
    const px = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 0; i < px.length; i += 4) n += px[i] < 128;
    return n / (px.length / 4);
}"""

SET_WEIGHT = """index => {
    const slider = document.getElementById('slWeight');
    slider.value = index;
    slider.dispatchEvent(new Event('input'));
}"""

PNG_IS_RESULT = """async base64 => {
    const bmp = await createImageBitmap(await (await fetch('data:image/png;base64,' + base64)).blob());
    const c = document.getElementById('canvasResult');
    if (bmp.width !== c.width || bmp.height !== c.height) return false;
    const ctx = new OffscreenCanvas(bmp.width, bmp.height).getContext('2d');
    ctx.drawImage(bmp, 0, 0);
    const a = ctx.getImageData(0, 0, c.width, c.height).data;
    const b = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    return a.every((v, i) => v === b[i]);
}"""


async def saved(page):
    """Click Save; the file's name and its PNG header's (width, height)."""
    async with page.expect_download() as d:
        await page.click("#btnSave")
    d = await d.value
    head = open(await d.path(), "rb").read(24)
    return d.suggested_filename, (int.from_bytes(head[16:20], "big"), int.from_bytes(head[20:24], "big"))


async def shape(page):
    return tuple(await page.evaluate(
        "(({ width, height }) => [width, height])(document.getElementById('canvasOriginal'))"))


SHARE_FORM = """() => {
    const form = Object.assign(document.createElement('form'), {
        id: 'shareForm', method: 'post', enctype: 'multipart/form-data', action: './?share' });
    form.append(Object.assign(document.createElement('input'), { type: 'file', name: 'image' }));
    document.body.append(form);
}"""


async def badge_with(page, text):
    await page.wait_for_function(
        f"document.getElementById('infoBadge').textContent.includes({text!r})", timeout=120000)
    return await page.evaluate("document.getElementById('infoBadge').textContent")


async def main():
    httpd, url = serve()
    c = Checks()
    async with async_playwright() as p:
        browser = await p.chromium.launch(args=WEBGPU)

        print("WebGPU accelerator vs CPU port:")
        page = await browser.new_page()
        await page.goto(url + "index.html")
        rows = await page.evaluate(GPU_VS_CPU)
        if rows is None:
            c.ok(False, "WebGPU available in headless Chromium")
        for r in rows or []:
            same = r["dmax"] == 0 if r["mode"] == "binary" else (
                r["frac"] <= GRAY_TOLERANCE and r["edge"] <= EDGE_TOLERANCE and r["dmax"] <= EDGE_STEP)
            c.ok(r["shape"] and r["info"] and same,
                 f"{r['mode']:6} {r['opts']}: "
                 f"{r['frac']:.2e} of samples differ, max delta {r['dmax']}")
        await page.close()

        print("App:")
        ctx = await browser.new_context(viewport={"width": 390, "height": 844})
        page = await ctx.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.on("console", lambda m: m.type == "error" and errors.append(m.text))
        await page.goto(url + "index.html")

        # the live demo: the output stays the same page while the shadow crosses it
        await page.wait_for_function("document.getElementById('liveStatus').textContent.includes('ms')")
        ink = []
        for x in (60, 330):
            await page.mouse.move(x, 200)
            await page.wait_for_timeout(1500)
            ink.append(await page.evaluate(DEMO_INK))
        c.ok(min(ink) > 0.02 and max(ink) / min(ink) < 1.1, f"live demo: ink {ink[0]:.3f}, {ink[1]:.3f} with the shadow elsewhere")
        c.ok(await page.evaluate("document.getElementById('landing').scrollWidth") <= 390, "the landing page fits a phone")

        # settings saved by 1.1 (Window still on the old 30 px default) move to Auto;
        # B&W saved while it was the default (before 1.7.3) opens in Color;
        # Specks saved On (the default before 1.4) starts Off
        await page.evaluate("localStorage.setItem('zigzag.prefs', JSON.stringify("
                            "{mode: 'binary', size: 30, weight: 90, thr: 0, specks: true}))")
        await page.reload()
        await page.wait_for_function("document.getElementById('gpuStatus').textContent !== ''")
        c.ok("WebGPU" in await page.inner_text("#gpuStatus"), "GPU backend detected")
        c.ok(await page.inner_text("#valSize") == "Auto", "old default Window migrated to Auto")
        c.ok(await page.get_attribute(".mode-btn.active", "data-mode") == "color", "old default B&W migrated to Color")
        c.ok(not await page.is_checked("#swSpecks"), "Specks saved On before 1.4 starts Off")
        c.ok(await page.get_attribute("#slWeight", "aria-valuetext") == "90 %"
             and await page.get_attribute("[data-mode=color]", "aria-pressed") == "true",
             "sliders and mode buttons tell assistive tech their state")

        await page.click("[data-example='01_letter']")
        badge = await badge_with(page, " ms")
        c.ok("(auto)" in badge and "gpu" in badge, f"example processed: {badge}")
        c.ok("otsu" not in await page.inner_text("#infoBadge"), "badge shows the summary only")

        await page.click("[data-mode=gray]")
        await page.wait_for_function(       # gray is never upsampled: 1x once it has run
            "document.getElementById('canvasResult').width === "
            "document.getElementById('canvasOriginal').width", timeout=120000)
        c.ok(True, "gray mode rendered at 1x")

        await page.click("#btnTune")
        await page.wait_for_timeout(400)
        await page.click("#btnHints")
        c.ok("otsu" in await page.inner_text("#infoBadge"), "the ? button shows the run's parameters")
        await page.click("#btnHints")
        await page.click("#swSpecks")
        badge = await badge_with(page, "specks <")
        c.ok(await page.inner_text("#valSpecks") == "On", "Specks switch turns the despeckle on")

        await page.evaluate("(s => { s.value = 0; s.dispatchEvent(new Event('input')); })(document.getElementById('slThr'))")
        await page.click("#btnReset")
        await page.wait_for_function(
            "!document.getElementById('infoBadge').textContent.includes('specks <')", timeout=120000)
        c.ok(not await page.is_checked("#swSpecks") and await page.inner_text("#valThr") == "0", "Reset restores the settings")

        await page.keyboard.press("Escape")

        # an example's settings are its own; the user's photo has theirs, and they are kept
        await page.click("#btnHome")
        await page.click("[data-example='03_manual']")
        await badge_with(page, "1334×")
        c.ok(await page.is_checked("#swSpecks")
             and await page.get_attribute(".mode-btn.active", "data-mode") == "binary", "an example opens with its own settings")
        await page.set_input_files("#fileGallery", os.path.join(ROOT, "examples", "06_poster.jpg"))
        await badge_with(page, "1390×")
        c.ok(await page.inner_text("#valThr") == "0"
             and await page.get_attribute(".mode-btn.active", "data-mode") == "color", "a photo opens with the user's settings, not the example's")
        await page.click("[data-mode=gray]")
        prefs = await page.evaluate("localStorage.getItem('zigzag.prefs')")
        c.ok('"v":4' in prefs and '"mode":"gray"' in prefs and '"thr":0' in prefs, f"settings saved: {prefs}")
        await page.click("#btnHome")
        c.ok(await page.is_visible("#landing"), "the logo goes home")
        c.ok(not errors, "no page errors" + (f": {errors}" if errors else ""))

        print("App without WebGPU (the CPU port in its worker):")
        plain = await p.chromium.launch()
        cpu_page = await plain.new_page()
        cpu_errors = []
        cpu_page.on("pageerror", lambda e: cpu_errors.append(str(e)))
        await cpu_page.goto(url + "index.html")
        await cpu_page.click("[data-example='01_letter']")
        badge = await badge_with(cpu_page, " ms")
        c.ok("(auto)" in badge and "cpu" in badge, f"example processed: {badge}")
        c.ok(await cpu_page.evaluate(SAME_AS_PORT, LETTER), "worker result = ZigZag.process, pixel for pixel")

        await cpu_page.evaluate(SET_WEIGHT, 2)
        await badge_with(cpu_page, "w 70")
        c.ok(await cpu_page.evaluate(SAME_AS_PORT, {**LETTER, "weight": 70}), "same with another Background, helpers included")

        # Save writes what the settings and the image on screen ask for, even mid-run
        w, h = await shape(cpu_page)
        await cpu_page.click("[data-mode=gray]")
        c.ok(await saved(cpu_page) == ("01_letter (example)_ZZ.png", (w, h)), "Save right after Gray saves the gray output")
        await cpu_page.click("#btnRotate")
        c.ok((await saved(cpu_page))[1] == (h, w), "Save right after Rotate saves the page turned")
        await cpu_page.click("[data-mode=binary]")
        await cpu_page.evaluate(SET_WEIGHT, 5)
        async with cpu_page.expect_download() as d:
            await cpu_page.evaluate("document.getElementById('btnSave').click()")
        png = open(await (await d.value).path(), "rb").read()
        c.ok(await cpu_page.evaluate(PNG_IS_RESULT, base64.b64encode(png).decode())
             and await cpu_page.evaluate(SAME_AS_PORT, {**LETTER, "mode": "binary", "weight": 100}), "Save right after a slider saves its result")
        await cpu_page.click("#btnRotate")
        await cpu_page.click("#btnRotate")
        await cpu_page.click("#btnRotate")
        await cpu_page.wait_for_function("w => document.getElementById('canvasOriginal').width === w", arg=w)
        await cpu_page.wait_for_timeout(300)
        await cpu_page.wait_for_function("!document.getElementById('btnSave').disabled")
        c.ok(await shape(cpu_page) == (w, h), "three quick rotations all count")
        await cpu_page.set_input_files("#fileGallery", {"name": "broken.jpg", "mimeType": "image/jpeg", "buffer": b"nope"})
        await badge_with(cpu_page, "Could not open")
        c.ok((await saved(cpu_page))[0] == "01_letter (example)_ZZ.png", "a file that does not open leaves the name alone")
        await cpu_page.focus("#btnTune")
        await cpu_page.keyboard.press("Space")
        c.ok(await cpu_page.get_attribute("#btnTune", "aria-expanded") == "true", "Space presses the focused button")
        await cpu_page.keyboard.press("Escape")
        await cpu_page.go_back()
        c.ok(await cpu_page.is_visible("#landing") and cpu_page.url == url + "index.html", "Back closes the image, not the app")
        await cpu_page.click("[data-example='02_timetable']")
        await badge_with(cpu_page, " ms")

        await cpu_page.click("#btnHome")     # home, then a new image, while a run is in flight
        await cpu_page.click("[data-example='01_letter']")
        await cpu_page.wait_for_function("document.getElementById('landing').classList.contains('hidden')", polling="raf")   # its run has just begun
        await cpu_page.click("#btnHome")
        await cpu_page.click("[data-example='01_letter']")
        badge = await badge_with(cpu_page, " ms")
        c.ok("cpu" in badge, "Home during a run: the next image still processes")
        c.ok(not cpu_errors, "no page errors" + (f": {cpu_errors}" if cpu_errors else ""))
        await plain.close()

        for name, engine in (("WebKit (Safari)", p.webkit), ("Firefox", p.firefox)):
            print(name + ":")
            other = await engine.launch()
            tab = await other.new_page(viewport={"width": 1366, "height": 633})      # a 768-line laptop, less the browser's bars
            tab_errors = []
            tab.on("pageerror", lambda e: tab_errors.append(str(e)))
            await tab.goto(url + "index.html")
            await tab.wait_for_function("document.getElementById('liveStatus').textContent.includes('ms')")
            c.ok(await tab.evaluate(DEMO_INK) > 0.02, "live demo runs")
            c.ok(await tab.evaluate("document.getElementById('liveStatus').getBoundingClientRect().bottom <= innerHeight"),
                 "the whole demo is in a laptop's first screen")
            await tab.click("[data-example='04_form']")
            badge = await badge_with(tab, " ms")
            c.ok(await tab.evaluate(SAME_AS_PORT, FORM), f"example processed as by the port: {badge}")
            await tab.click("#btnTune")
            c.ok(await tab.evaluate("(p => p.scrollWidth <= p.clientWidth)(document.getElementById('sheetPanel'))"),
                 "the settings fit their panel")
            await tab.click("[data-mode=gray]")
            name, size = await saved(tab)           # some WebKit builds write _ for the space
            c.ok(name.replace("_(", " (") == "04_form (example)_ZZ.png" and size == (1266, 1750), f"Save saves the gray output: {name}, {size}")
            c.ok(not tab_errors, "no page errors" + (f": {tab_errors}" if tab_errors else ""))
            await other.close()

        print("Installed:")
        await page.wait_for_function("navigator.serviceWorker.controller !== null || "
                                     "(location.reload(), false)", timeout=30000, polling=1000)
        await page.wait_for_timeout(1500)
        # what Android's share sheet does: a multipart POST to the share_target action
        await page.evaluate(SHARE_FORM)
        await page.set_input_files("#shareForm input", os.path.join(ROOT, "examples", "02_timetable.jpg"))
        await page.evaluate("document.getElementById('shareForm').submit()")
        badge = await badge_with(page, " ms")
        c.ok(badge.startswith("1318×1898") and page.url.endswith("/"), f"shared image opens: {badge}")
        c.ok(await page.evaluate(
            "caches.open('zigzag-shared').then(c => c.keys()).then(k => k.length)") == 0,
            "the parked image is released")
        # files of two versions do not start: the page must bring the new one by itself
        swap = """async ([from, to]) => {
            const cache = await caches.open((await caches.keys()).find(k => /^zigzag-v/.test(k)));
            const html = await (await cache.match('./')).text();
            await cache.put('./', new Response(html.replace(from, to), { headers: { 'Content-Type': 'text/html' } }));
        }"""
        await page.evaluate(swap, ["./js/landing.js", "./js/older.js"])
        await page.goto(url)
        dead = await page.evaluate("!window.applyUpdate")
        await page.evaluate(swap, ["./js/older.js", "./js/landing.js"])
        async with page.expect_navigation():
            await page.evaluate("navigator.serviceWorker.dispatchEvent(new Event('controllerchange'))")
        await page.wait_for_function("document.getElementById('gpuStatus').textContent !== ''")
        c.ok(dead, "a page that did not start reloads once the new version is in")

        httpd.shutdown()                  # a real outage: the server is gone
        httpd.server_close()
        await page.goto(url + "?source=pwa")
        c.ok(await page.title() == "ZigZag — Document background removal", "page reloads offline")
        await browser.close()

    print(f"\n{c.failures} failure(s)" if c.failures else "\nweb app OK")
    return 1 if c.failures else 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
