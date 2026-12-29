---
name: zigzag
description: "Develop Jean-Luc Bloechle's ZigZag repository (Bloechle/zigzag, public, AGPL): the document binarization algorithm of DocEng 2024 in three bit-identical ports (ports/zigzag.py, ports/ZigZag.java on Java 11+, js/zigzag.js), the WebGPU accelerator (js/zigzag-gpu.js), the PWA web app (index.html, sw.js) published by GitHub Pages, and its two gates (tools/parity.py, tools/app_check.py). Use it for any change to a port, the app, the gates, the defaults (automatic size, despeckle, weight), a release or the docs of this repo. Comparing ZigZag with other methods is NOT here: that evaluation is kept outside this repository."
---

# ZigZag — working on the repository

Read `AGENTS.md` first (map, rules, gates). This skill carries what the card does not:
how the ports stay identical, the defaults and why, the pitfalls already paid for,
and the release procedure. It lives in the repo and is updated by commit, in the same
commit as the change it records.

**What is public**: what anyone can check from this repository alone — the algorithm, the
defaults and their rules, a one-line reason for each, speed, parity. **What is not**:
comparisons with other methods, scores, sweeps, competition remarks, and where they are
kept. Moving a fact across that line is Jean-Luc's decision, never a side effect of a commit.

## The pipeline, in the order the code runs it

1. Rec. 601 luma, round-half-up: `floor(0.299 R + 0.587 G + 0.114 B + 0.5)`.
2. Pass A: background where `gray >= weight% × local mean` over a `size`×`size` window
   (zero-padded sums divided by the true clamped pixel count).
3. Pass B: `fg = 255` where `gray >= mean of background pixels` (or no background in the
   window), else `min(255, gray × 256 / max(1, mean_bg))`.
4. Otsu on the `fg` histogram with a 10 % margin crop, first maximum — or the middle of
   the empty levels that follow it — capped at 250; plus `threshold_offset`, clamped to 0–255.
   Gray and color (since 1.8): `soft_threshold` raises it from Otsu's (`core`) to where the paper's
   grain begins: 5-level sums of the histogram, while they stay ≤ the higher of 2 × their median over
   `[otsu // 2, otsu]` (at least 5) and a tenth of the sum at 250 (since 1.9: the median alone stopped at
   small bumps, and is all there is on a page without grain), capped at 250; the offset is added to both. Then
   `pale_mask` / `dropPale` turns to paper the components of `fg < thr` without a pixel under
   `core`. Integers only, so parity costs nothing; both share the despeckle's run labelling
   (`clean`). A fixed offset is NOT the answer: it brings the grain of dark photos back. Nor is the
   raised threshold alone: the edge of a hard shadow came out as gray smudges (the live demo showed
   it, its own hand shadow being the hardest case: hence its `thresholdOffset: -40`).
5. Despeckle (off by default since 1.4): 8-connected components of `fg < thr` smaller
   than the area become 255; with `auto`, only those that are faint and isolated.
6. Output: binary (2× by default), gray or color, all three from the cleaned `fg`.
7. Gamma (1.5; default since 1.6: `GRAY_GAMMA` 1.5 in gray, 1 in color): gray and color levels through a 256-entry table,
   `floor(255 × (v/255)^gamma + 0.5)` — on the 8-bit output, never on `fg`, so the
   threshold, the binary output and the 1.4 defaults are untouched (Jean-Luc's call,
   2026-11-22: a darker ink, asked for by WebForge's document scanner). A table, not a pow per
   pixel: `pow` may differ by an ulp between languages, and parity checks the table of 108
   gammas level by level (all equal). WebGPU applies the CPU port's table on the host.

The despeckle sits on the 1× foreground on purpose: a removed speck's 8-neighbours are
all paper, so every bilinear 2× sample around it is paper too — one pass serves the
three modes and both resolutions.

## Defaults and why

- **size: automatic**, `clamp(floor(sqrt(w² + h²) / 45 + 0.5), 20, 250)`. A window in
  pixels is right at one resolution only; the rule follows the image. A size computed
  from the content (the stroke width) is ruled out: the output would depend on the
  content, and parity and reproducibility with it.
- **weight: 90.** 85–90 suits clean and degraded pages alike; 100 is too strict. The old
  advice to lower it to ~60 for degraded documents is withdrawn — do not reintroduce it.
- **despeckle: 0 (off) since 1.4.** `auto` takes the area `round(size² / 225)`, written
  `(2·size² + 225) div 450` in integers (2 px at size 20, 4 at 30, 12 at 52, 26 at 77), and
  since 1.7 spares two kinds of speck: dark ones (a pixel under `FAINT` = 0.7 × the
  threshold; grain stays close to it) and those with a pixel within `size // 6` of a
  component that is kept (box sum of the kept mask > 0). Both are needed: dot leaders are
  dark but isolated, the i-dots of a blurred photo faint but close to their stem. The size
  alone (the default of 1.2–1.3) ate i-dots, which is why the default went off (Jean-Luc's
  call, 2026-10-18), low-resolution photos included. Reviewed for 1.7 and kept off (2026-12-29):
  the new rule spares nearly every dot, not every one, and ordinary photos gain nothing from it.
  Given as a number, the area removes every smaller component.
  Conventions: Python `None`/`'auto'`, Java `AUTO`, JS `'auto'` (JS `null` = default 0).

## How the ports stay identical

`tools/parity.py` is the proof (17 images × 3 modes × 11 parameter sets × 2 ports = 1122
comparisons, plus the size rule on ~10 000 dimensions and the gamma curve of 108 gammas;
CI runs it on JDK 11, 21 and 25). Parity cannot see the three ports drifting together: the
gate also compares the default output with the committed `examples/*_ZZ.png`.
What it relies on:

- **Same float64 operations, same order** wherever the values are not integers:
  `a*(1-f) + b*f` with the vertical pass before the horizontal one; the 2× upsampling at
  fixed weights 0.25 / 0.75 (two output rows per source row in Java/JS, gathered around
  the ink in Python) keeps exactly those products; never a fused multiply-add.
- **Box sums are integers.** Inputs are bytes (gray levels, 0/1 flags, masked gray),
  sums int32 (OpenCV `CV_32S` in Python, `int[]` / `Int32Array` elsewhere): exact in any
  order, so the summation order is free — optimise it at will. `255 × (2r+1)²` must fit
  an int32, hence `MAX_SIZE = 2048` in the three ports. They convert to exactly the
  doubles the old float64 sums gave.
- **Rounding written out.** `floor(x + 0.5)`, never a language's `round` (they differ
  on .5); `sqrt(w*w + h*h)`, never `hypot` (not correctly rounded everywhere); the
  despeckle area in integers (Java in `long`).
- **Integers exact in float64.** Box sums of integer samples stay exact, so OpenCV's
  separable filter, CuPy's integral image and the Java/JS running sums agree.
- **The GPU is float32**: box sums exact up to a 255 px window (`(2r+1)² × 255 < 2²⁴`);
  divisions differ, so a handful of gray/color pixels may be off by one level.
  `tools/app_check.py` measures it (binary identical on the example; gray/color ~10⁻⁶ by one level, a pixel or so by more: a point
  exactly on the threshold falls on the other side).
  The GPU imports `resolveOptions`, Otsu and `despeckle` from `zigzag.js`: one copy.
- Connected components are unique whatever the algorithm: OpenCV in Python (on the
  host even for CuPy); in Java/JS a union-find over horizontal runs of ink (a run per
  node, joined to the touching runs of the row above), the size stored negative at the
  root — 1.7× faster than a node per pixel on a text page.

## Speed: what is done, and where it is

`python tools/speed.py` (best of N per mode, the three ports): the README's figures come from it.

- **No incubator or preview code, in any port** (Jean-Luc's rule). The Java port had
  Vector API kernels in 1.3.0–1.3.1 (Pass A, Pass B, the 2× binarization, the coverage):
  about 1.3× in Java on AVX2 / AVX-512, nothing on ARM. Removed in 1.3.2 while the API
  incubates (it waits for Valhalla to reach preview); they are in commit `e0f6fa4` (1.3.1), bit-identical
  to the scalar loops, and can return once the API is final. When they do: species as
  `static final` constants (built at run time, every operation leaves the intrinsic path
  and the loop runs 3–30× slower than scalar); kernels only with 4–8 double lanes
  (slower than plain loops below 256 bits); no fused multiply-add; measure each kernel
  against its scalar twin, and run parity with `-XX:UseAVX=0` too.
- **Java**: integer box sums sharing their scratch buffers, rows in parallel
  (`IntStream.parallel`), gray straight from the JPEG raster bytes, the color output
  written into the raster.
- **Python** (1.7): pixel-wise steps in strips of 64 rows on a thread pool (NumPy and OpenCV
  release the GIL). Half the gain comes from the strips alone, even on one core: whole-image
  float64 temporaries spend their time in page faults. The GPU backend takes one strip, the image.
- **Pass B in integers** (Java, JS): `v >= sum / cnt` is `v * cnt >= sum` exactly (the quotient
  is at least 1/cnt away from an integer it does not equal), so paper needs no division.
- **Python and JS**: the 2× samples only around the ink. A sample reads the 3×3 neighbourhood;
  when all nine values are ≥ the (integer) threshold the sample is too — T/4 and 3T/4 are
  exact and rounding is monotonic — so paper needs no arithmetic. The converse does not
  hold (values all below T can round up to T): never skip the ink side.
- **JS**: no SIMD (WebAssembly would be a rewrite); int32 sums with `| 0`, the vertical
  pass as "row y-1 plus the entering row minus the leaving row", per-column window
  counts. Its remaining time is the divisions of Pass A and of Pass B's darker pixels.
- **Web app, CPU path** (1.3.1): `zigzag-worker.js` coordinates helper workers (the same
  file) that each compute `ZigZag.foreground` for a band of rows `[y0, y1)` from the rows
  `ZigZag.bandRows` gives, `[y0-2r, y1+2r)` — Pass A needs r rows of mask around Pass B's
  window, which needs r more — plus its histogram; bands assemble into exactly the
  whole-image values. `finish` (Otsu, despeckle, output) stays serial: components cross
  bands. 1 MP minimum, eight cores at most. Helpers are stateless (1.3.4): each run slices
  a band's rows and transfers them, so no helper keeps a copy of the image (before, each
  kept a full one: 7 × 4 B/px on eight cores). Measured on two cores in Chromium, median
  of 9: serial 750–1080 ms, bands 600–790 ms in binary (the VM is noisy); worth keeping
  for browsers without WebGPU on multi-core phones. `parity.py` checks the bands, sliced
  rows included; `app_check.py` compares the worker's result with `ZigZag.process`.
- Measured and rejected: a full 16 MB RGB→gray lookup table; a
  WebAssembly Pass B (about 1.5× the JS loop, and WASM SIMD has no float64 division to
  gain on — not worth a fourth port).

## Pitfalls already paid for

- Java `TYPE_BYTE_GRAY` / `TYPE_USHORT_GRAY` + `getRGB()` applies a silent linear→sRGB
  conversion (1 → 13, 128 → 186). Read raster samples; `getRGB()` only for palettes.
- Reading files: `ImageIO.read` ignores EXIF orientation, throws on damaged files and hands over
  CMYK as three bands; `ZigZag.read` deals with the three. OpenCV's `IMREAD_COLOR` drops alpha:
  `read_rgb` lays the image on white, with the same integer formula as Java's `onWhite`.
- Otsu's first maximum on two levels is the ink level itself, and ink is `fg < thr`: a clean
  black-on-white page came out blank until 1.7. Keep the gap rule and the `two_level` image.
- The app: Save, Copy and Rotate wait for `idle()`; the name and size of an image are set only
  once it is decoded. A new way to open or export goes through `openImage` / `exportBlob`.
- Glob: both CLIs expand `*`, `?`, `**` themselves (Windows shells don't). Java's `**`
  must span a directory, so the collapsed form (`/**/` → `/`, leading `**/` removed) is
  matched too; a wildcard in a folder name walks from the fixed prefix.
- WebGPU's default storage binding limit is 128 MiB (~8.4 MP at 16 B/px): `init()`
  requests the adapter's limits and exposes `maxPixels`. Every submit runs in a
  validation error scope, so a failed dispatch throws and the CPU fallback fires.
- Headless Chromium has WebGPU with `--enable-unsafe-webgpu --use-webgpu-adapter=swiftshader`.
  `context.set_offline()` does not stop a service worker's own fetches: stop the server
  to test offline.
- The app awaits nothing at load (GPU init in the background, loads await it); a failed
  run never leaves the spinner up. One run at a time (`running`); a new source, a rotation
  or going home waits for it (`idle()`) before touching the GPU buffers or the worker's copy, and
  a result for an image no longer shown is dropped — uploading mid-run destroyed the
  buffers of the job in flight, and going home mid-run left the worker's bands waiting forever
  (`app_check.py` goes home during a run). The worker fails its bands in flight before
  terminating helpers, and a helper error makes it serial for good; an image sized for the GPU is shrunk for the CPU if
  the GPU fails on upload or on processing; settings saved before 1.1 with the old 30 px
  default move to Auto (`PREFS_VERSION`).
- A browser that refuses the 2× canvas gets 1×, never a blank result.
- Two layouts for the settings, switched by CSS (`min-width: 900px` and `hover: hover`) and by
  the same media query in the script (`sheetFloats`): a bottom sheet with a backdrop on phones,
  which lifts the info badge above it; a floating card on desktop with no backdrop (the page
  stays draggable), no swipe, and no badge lift. Change both sides together.
- `toImageData` floors the downscaled size: rounded, 1968×2730 into 4 MP gave 1698×2356 =
  4 000 488 px, still over the CPU budget, so `setSource` shrank it again, forever (the page
  froze without WebGPU). `01_letter.jpg` has exactly those dimensions: `app_check.py` covers it.
- f-strings with a backslash inside `{}` need Python 3.12: keep them out of the port (CI
  runs 3.12 only, so nothing else checks it).
- CLI output stays ASCII (`->`, not `→`): a Windows console or a redirect in cp1252 raises
  `UnicodeEncodeError` mid-batch. OpenCV 5's `imwrite` raises instead of returning False;
  Java's `ImageIO.write(img, fmt, File)` prints a stack trace on a bad path, so the CLI
  writes through its own stream. A write error fails that image, never the batch.
- Options are validated alike in the three ports: an integer threshold offset (added in
  `long` in Java), `auto` only for size and despeckle, empty images rejected, the size
  bounded to 2048 when the CLI parses it.
- The browser canvas stores premultiplied alpha, so a transparent pixel reads back as
  black ink: `toImageData` paints white under the image.
- Java lambdas only capture effectively-final locals: do not null an array (to free it)
  that a lambda in the same method reads.
- The Java port must compile with `javac --release 11`: check it after any Java change
  (CI's JDK 11 job does too).
- Each version is one whole cache, never a file refreshed alone: a returning visitor once had the new
  `index.html` on an old `zigzag.js`, so nothing started, not even the reload meant to repair it. That
  reload now lives in a plain script apart from the app's module. After a deploy, open the page in a
  browser that knew the former version, not only in a fresh one. Locally, a file changed without a
  `CACHE` bump is not seen: a private window, or « update on reload » in the devtools.
- `sw.js` must stay at the root (Pages cannot set `Service-Worker-Allowed`). It installs
  the shell with `cache: 'reload'`: Pages serves `max-age=600`, and a plain `addAll` filled
  a new version's cache with the old files. Its `activate` keeps the `zigzag-shared` cache
  (the share target parks an image there until `index.html` takes it).
- A page loaded before the first install also sees a `controllerchange` (`clients.claim`):
  the first one is not an update. Updates apply on the idle landing page or on the way home (the logo, Back) only.
- The app's state for assistive tech: sliders carry an index, so `aria-valuetext` gives
  the value; the mode pair is `aria-pressed` buttons (a radiogroup owes arrow keys).
- Award wording: DocEng '24 Best Paper Award, linked to ACM's list
  (acm.org/conferences/best-paper-awards-2024); sigweb.org/awards is Hypertext's Engelbart
  page. The 2024 competition is cited for what its abstract states (23 new and 75 classical
  algorithms assessed); no ranking is claimed here.
- IntelliJ builds into `out/`; it stays in `.gitignore`.

## Releasing a version

1. Change the three ports together; `python tools/parity.py`.
2. Version in `ports/zigzag.py` (`__version__`), `ports/ZigZag.java` (`VERSION`),
   `js/zigzag.js` (`VERSION`), `package.json`, `CITATION.cff` (`parity.py` checks they agree);
   CHANGELOG entry saying how to reproduce
   the previous output when the default changes.
3. `python tools/visuals.py`: `examples/*_ZZ.png`, the app's thumbnails, the README's picture.
4. Touching the app: bump `CACHE` in `sw.js`; `python tools/app_check.py`.
5. Push to `main` (this publishes the app), then tag `vX.Y.Z` with a GitHub release.

## The examples

Six synthetic photos of original pages (text of our own, camera simulated). Never add
third-party images. An example must lose no text and leave no shadow black in its default
output (Jean-Luc's bar: ten were made, six kept).

## The live demo (`js/landing.js`)

The page is drawn at a few hundred thousand pixels, lit with canvas `multiply`, sent to its own
worker; photo and output are painted together from the same frame. More pixels once frames come
fast (`BUDGETS`). Balance found by eye, keep it when touching one of them: the window is 1.4 × the
automatic one (smaller, the headline's strokes hollow out; larger, the shadow's edge comes back
as ink), two shadows of one hand (`HAND`: a rigged 3D hand, MIT, posed around a phone and projected; two hands drawn by eye were rejected as odd, do not redraw it), the lamp's sharp and at half the light, the window's wide and faint, ink at a photo's gray. It runs
only while visible (IntersectionObserver), drifts when nobody moves it, stands still under
`prefers-reduced-motion`. After changing it: `python tools/clip.py`.

## The app's look

One night for the landing page and the tool: the tokens of `:root`, Outfit, pills, one filled blue
button a screen. `assets/logo.svg` is the logo's one source; the three icon PNGs are rendered from
it (the maskable one full-bleed, without the frame, the Z at 86 %). Background removal comes first: the app opens in
Color (the ports default to `binary`), the demo and the thumbnails show it; photo and output are
parted by one straight slanted line, everywhere. The demo (`js/landing.js`, `pace`) starts at 0.42 MP and climbs
to the screen's resolution while a frame stays under `SMOOTH`; a software WebGPU is dropped for the
worker. Its `thresholdOffset` is -40 and its window 1.2 × automatic: above, the shadow's edge
comes out as smudges. With reduced motion it is sharp at once and never adapts (the film uses that).
`EXAMPLE_SETTINGS` in `index.html`: the settings each
example opens with, chosen against the page as printed; an example photographed again needs its
own again. The committed `*_ZZ.png` stay the DEFAULT output (the parity gate compares them).

## Open

- Band-parallel output stage in the web app's worker (the serial remainder).
- A dark area much larger than the window (a black banner) turns white inside.
