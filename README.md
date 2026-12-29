<h1 align="center"><img src="assets/logo.svg" width="64" alt=""><br>ZigZag</h1>

<p align="center"><a href="https://bloechle.github.io/zigzag/"><img src="assets/demo.webp" width="100%" alt="The live demo: the shadow of a hand holding a phone moves over a printed page. Left of a slanted line is the photo, right of it ZigZag's output: the background is gone, the ink, a blue pen and a red stamp stay."></a></p>

<p align="center">
<b>Removes the background of document photos, whatever the light: the ink and its colors stay.</b><br>
In color, in gray, or down to pure black and white (binarization).<br>
<b>No AI: a 9 KB algorithm</b>, one file per language.
</p>

<p align="center">
<a href="https://bloechle.github.io/zigzag/"><b>▶ Move the shadow yourself</b></a> ·
<a href="https://doi.org/10.1145/3685650.3685661">Paper</a> ·
<a href="CHANGELOG.md">Changelog</a> ·
<a href="#citation">Cite</a>
</p>

<p align="center">
<a href="https://github.com/Bloechle/zigzag/actions/workflows/parity.yml"><img src="https://github.com/Bloechle/zigzag/actions/workflows/parity.yml/badge.svg" alt="parity"></a>
<a href="https://github.com/Bloechle/zigzag/actions/workflows/app.yml"><img src="https://github.com/Bloechle/zigzag/actions/workflows/app.yml/badge.svg" alt="app"></a>
<a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue" alt="AGPL-3.0"></a>
</p>

ZigZag was published at ACM DocEng 2024, where it received the [Best Paper Award](https://www.acm.org/conferences/best-paper-awards-2024). This repository holds its three implementations, **Python, Java and JavaScript, which give the same output bit for bit**, a WebGPU accelerator, and a web app that works offline and never uploads anything.

## Examples

![Three photographed pages, in a shadow, on crumpled paper and under a flash: the photo left of the line, its background removed right of it](assets/before-after.jpg)

[`examples/`](examples/) holds six document photos and their default outputs (`*_ZZ.png`): a [letter](examples/01_letter.jpg) in a shadow, a [timetable](examples/02_timetable.jpg), a [manual](examples/03_manual.jpg) in weak toner, a [form](examples/04_form.jpg) on crumpled paper, a [revision sheet](examples/05_study.jpg) with highlighter and a stamp, a [notice](examples/06_poster.jpg) under a flash. The texts are our own and the photographs simulated, so they can be shared under the repository's licence.

## Quick start

**Python** 3.9+

```sh
pip install git+https://github.com/Bloechle/zigzag
zigzag photo.jpg               # black and white: writes photo_ZZ.png
zigzag -m color photo.jpg      # the background removed, the colors kept
```

```python
from zigzag import process, read_rgb
out, info = process(read_rgb("photo.jpg"))      # HxWx3 uint8 RGB in, uint8 out
```

[`ports/zigzag.py`](ports/zigzag.py) is a single file: copying it next to your code works too (it needs NumPy and OpenCV).

**Java** 11+, one file, no dependency, no compilation step

```sh
java ports/ZigZag.java photo.jpg
```

```java
ZigZag.Options opts = new ZigZag.Options();         // the defaults
ZigZag.Result res = ZigZag.process(ZigZag.read(new File("photo.jpg")), opts);
// res.image: BufferedImage · res.info: the parameters and threshold used
```

To call it from a project, copy the file and add your `package` line.

**JavaScript**, browser or Node 18+, one dependency-free ES module

```js
import { ZigZag } from './js/zigzag.js';
// or: npm install github:Bloechle/zigzag, then import from 'zigzag-binarization'
const { data, width, height, info } = ZigZag.process(imageData);    // canvas ImageData in, RGBA out
```

## Options

The defaults suit most photos. The three ports take the same options, under the same names.

| Option | Default | What it does |
|---|---|---|
| `mode` | `binary` | `binary`: black on white, at twice the resolution<br>`gray`: evened-out gray levels, paper pure white<br>`color`: the same with the original colors |
| `size` | auto | Side of the local window, in pixels, 2–2048 |
| `weight` | 90 | How bright a pixel must be to count as paper, in % of its surroundings; 85–90 suits nearly every page |
| `threshold-offset` | 0 | Shifts the automatic threshold: above 0 keeps more ink |
| `despeckle` | 0 (off) | Removes ink specks: `auto` for the grain of dark or noisy photos, or every speck under N pixels |
| `gamma` | 1.5 gray, 1 color | Above 1, darker ink (gray and color only) |
| `no-upsample` | | Binary at the photo's own resolution |

On the command line, Python and Java both read `--mode=gray`; Python also has the short forms `-m -s -w -T -d -g`. In code, names follow the language: `ZigZag.process(image, { thresholdOffset: 10, upsample: false })` in JavaScript, `process(rgb, threshold_offset=10, upsample=False)` in Python.

### Command lines

```sh
zigzag -m gray page.jpg -o clean.png            # java ports/ZigZag.java page.jpg --mode=gray --output=clean.png
zigzag "scans/**/*.jpg" -o cleaned/ -t          # a whole tree, mirrored under cleaned/, with timings
zigzag -d auto dark.jpg                         # a dark, noisy photo
```

Outputs are PNG files. Photos are read upright (EXIF orientation), transparent images on white paper. `*`, `?` and `**` are expanded even where the shell does not (Windows). In a batch, a file that cannot be read or would overwrite another's output is reported and skipped. `--csv` writes one line of parameters and timings per image. Exit status: 0 done, 1 an image failed, 2 bad command line.

### NVIDIA GPU (Python)

With [CuPy](https://cupy.dev) installed (`pip install cupy-cuda12x`), the Python port runs on the GPU by itself; `-b cpu` or `-b gpu` forces a backend.

### WebGPU (browser)

```js
import { ZigZagGPU } from './js/zigzag-gpu.js';
if (ZigZagGPU.isSupported()) {
    const gpu = new ZigZagGPU();
    await gpu.init();
    await gpu.uploadImage(imageData);                    // once per image, up to gpu.maxPixels
    const res = await gpu.process({ mode: 'binary' });   // same options, same result shape
}
```

WebGPU computes in float32, so a few gray or color pixels in ten million may differ from the CPU by one level before gamma, or, right on the ink's edge, by a quarter of the way to white. Windows above 255 px are refused. Errors throw, so falling back to `ZigZag.process` is safe.

## How it works

1. **Pass A — find the paper.** A pixel is paper when it reaches `weight` % of the mean of the window around it.
2. **Pass B — even out the light.** Each pixel is divided by the mean of the *paper* pixels around it. Shadows and gradients vanish; ink becomes the same darkness everywhere.
3. **Threshold.** One global Otsu threshold now suffices.

The means are running sums on integers, so the cost does not depend on the window size. By default the window follows the image, one per 45 pixels of diagonal: `clamp(round(diagonal / 45), 20, 250)`, that is 35 px for a 900×1273 page and 111 px for a 12 MP photo.

**Gray and color keep the soft edge of the ink.** Their threshold rises from Otsu's to where the grain of the paper begins, read in the histogram: thin strokes and hairlines come out whole. On a dark, noisy photo the grain begins at once and nothing changes. What only the raised threshold sees is kept when it hangs on ink that Otsu's sees too, so the edge of a shadow is not.

Two refinements come after the paper: the output is thresholded at twice the resolution (binary), or that finer mask is averaged back to antialias the edges (gray, color); and `despeckle auto` removes components smaller than `size² / 225` pixels unless they look printed, meaning dark, or close to a larger component like the dot of an i.

**Known limit.** The inside of a dark area much larger than the window, such as a black banner, has no paper around it and may turn white. A larger `size` helps.

## Why no neural network?

Because the page does not need one. ZigZag is two running means and one threshold:

- **Light.** The whole JavaScript port is 25 KB, 9 KB compressed. No model to download, no training, no GPU needed (WebGPU only makes it faster).
- **Faithful.** It never redraws a character: what you read was on the page. That matters on an invoice, a contract or an exam.
- **Predictable.** The same photo gives the same output, bit for bit in Python, Java and JavaScript, and every step can be explained.

## Speed

`examples/01_letter.jpg`, 5.4 megapixels, two CPU cores, milliseconds, reading and writing excluded ([`tools/speed.py`](tools/speed.py)):

| | binary | gray | color |
|---|---|---|---|
| Python | 125 | 150 | 190 |
| Java | 145 | 190 | 350 |
| JavaScript | 265 | 330 | 440 |

These are the best of ten runs in one process, as in a batch: a single command also pays for starting up, about half a second in Python and two in Java. Python and Java use every core. So does the web app, in workers; the JavaScript module alone runs on one.

## Web app

[bloechle.github.io/zigzag](https://bloechle.github.io/zigzag/) is this repository's `index.html`, published as is. Its first page is a live demo: the shadow follows your pointer and every frame goes through ZigZag. Then take, drop, paste or share a photo, compare before and after, tune, save. Everything runs on your device, with [WebGPU where your browser has it](https://github.com/gpuweb/gpuweb/wiki/Implementation-Status) and on every core otherwise; installed, it works offline. It is checked in Chromium, Firefox and WebKit, Safari's engine. To run it locally:

```sh
python -m http.server       # then open http://localhost:8000
```

## Same output everywhere, and over time

[`tools/parity.py`](tools/parity.py) runs the three ports over 17 images, 3 modes and 11 parameter sets and compares every pixel, on each change, with Java 11, 21 and 25. For JavaScript it proves the computation; the decoding is the browser's.

The ports share one version number. When a version changes the default output, the [changelog](CHANGELOG.md) says so, with the options that restore the previous one when there are any: `-s 30 -g 1` for the 1.0 defaults.

## Contributing

Issues and pull requests are welcome; [CONTRIBUTING.md](CONTRIBUTING.md) says how to run the checks. A photo ZigZag gets wrong is a useful issue in itself.

## Citation

```bibtex
@inproceedings{10.1145/3685650.3685661,
  author    = {Bloechle, Jean-Luc and Hennebert, Jean and Gisler, Christophe},
  title     = {ZigZag: A Robust Adaptive Approach to Non-Uniformly Illuminated Document Image Binarization},
  booktitle = {Proceedings of the ACM Symposium on Document Engineering 2024},
  series    = {DocEng '24},
  year      = {2024},
  publisher = {Association for Computing Machinery},
  address   = {New York, NY, USA},
  doi       = {10.1145/3685650.3685661},
  url       = {https://doi.org/10.1145/3685650.3685661},
  isbn      = {9798400711695},
  articleno = {3},
  numpages  = {10},
  location  = {San Jose, CA, USA}
}
```

ZigZag was also among the algorithms assessed by the DocEng 2024 [competition on binarizing photographed document images](https://doi.org/10.1145/3685650.3686793).

## License

[GNU AGPL v3](LICENSE), version 3 only. You may use, change and share ZigZag; if you distribute it, or let people use a modified version over a network, you must offer them the source of that work under the same licence.
