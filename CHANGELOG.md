# Changelog

Versions are shared by the three ports (Python, Java, JavaScript), which stay bit-identical. A minor version may change the default output; each entry says how to reproduce the previous one.

## 1.9.2 — 2026-12-29

The outputs do not change.

- The app and the README say first what ZigZag is: background removal and binarization, without AI, in 9 KB.

## 1.9.1 — 2026-12-29

The outputs do not change.

- The logo and the app's icons in the blue of the page.

## 1.9.0 — 2026-12-29

**Gray and color outputs change; binary does not, bit for bit.** The rule of 1.8.0, steadier and closer to the page.

- The grain of the paper now begins past twice the flat level of the histogram *or* a tenth of the paper's own, whichever is higher. With the first alone, a small bump could stop the threshold too low, as on the timetable's hairlines; it also moved more when the same page was photographed a little differently.
- No option brings the outputs of 1.8.0 back: stay on that commit for them.
- Two examples have new texts (`01_letter`, `04_form`).
- For contributors: issue forms, a pull request template, a code of conduct.

## 1.8.0 — 2026-12-29

**Gray and color outputs change; binary does not, bit for bit.** Their ink keeps its soft edge.

- The threshold was Otsu's, chosen to cut black from white: in gray and color it also cut the soft edge of every stroke, which came out thin, and broke pale lines. It now rises to where the grain of the paper begins, read in the histogram. Dark and noisy photos, where the grain begins at once, come out as before.
- What the raised threshold lets in must be connected to ink that Otsu's sees too: the edge of a shadow is not, and stays out.
- `info` tells both: `otsu`, and the `threshold` used. `threshold-offset` shifts both.
- No option brings the former gray and color outputs back: stay on v1.7.5 for them.
- Web app: the automatic settings now suit the examples; only two keep their own.

## 1.7.5 — 2026-12-29

**Same output as 1.7.4, bit for bit.**

- Fixed: a visitor coming back after an update could find the demo empty and the buttons dead until the next reload, with the new page running on files of an older version. Each version is now cached and served whole, and a page that did not start reloads itself once the new version is in.

## 1.7.4 — 2026-12-29

**Same output as 1.7.3, bit for bit.** A sharper demo.

- The live demo runs on the graphics card where there is WebGPU, at the screen's own resolution. Elsewhere it takes as many pixels as the processor keeps up with. The hand moves at the same pace on every machine.
- The examples' settings are chosen for color, now what they open in: more ink, so thin strokes, hairlines and boxes come out whole.

## 1.7.3 — 2026-12-29

**Same output as 1.7.2, bit for bit.** Background removal comes first.

- The app offers Color again, and opens in it: the background goes, ink, pen and stamps keep their colors. Gray and B&W are one click away. The ports still default to `binary`.
- The live demo shows it: a page with a blue pen and a red stamp, cleaned in color. A straight slanted line parts the photo from the output, and the hand moves more slowly.
- A new logo: a Z whose colors swap across its own diagonal, the photo on one side, the clean page on the other.

## 1.7.2 — 2026-12-29

**Same output as 1.7.1, bit for bit.** The web app, one piece.

- The tool has the landing page's look and one bar: the logo goes home, GitHub is one click away, B&W and Gray, then Rotate, Adjust, Copy, New (another photo, straight from there) and Save. On a phone the tools stay under the thumb.
- Each example opens with settings chosen for it: the hairlines of the timetable and the boxes of the form come out whole. They do not touch the settings of your own photos.
- A new logo: a page, in the shadow left of the zigzag, clean right of it.
- The live demo fits a laptop's first screen, and its sheet now says what to do with it.
- Fixed: in Firefox, the values of the settings were cut off by the edge of their panel.
- `tools/app_check.py` also runs the app in WebKit (Safari's engine) and Firefox.
- README: examples first, and an options table that fits the page.

## 1.7.1 — 2026-12-29

**Same output as 1.7.0, bit for bit.** The demo.

- Web app: the landing page is a live demo. Its title is printed on a sheet in the uneven light of a room, the shadow of a hand taking the photo follows the pointer, and every frame goes through ZigZag; below, the steps of the method on the same frame. Night around the paper, always, with the glow of a lamp. Installed, the app opens straight on the buttons and the examples.
- The example `03_manual.jpg` is photographed again: weak toner still, without the grain its shadow left in the output.
- README: opens on the demo, filmed by `tools/clip.py`.
- Typefaces: Outfit for the landing page, Besley for the printed one, both under the SIL Open Font License (`assets/fonts/OFL-*.txt`). The hand's outline is projected from the generic hand of [WebXR Input Profiles](https://github.com/immersive-web/webxr-input-profiles) (MIT).

## 1.7.0 — 2026-12-29

**Default output changed on clean two-level pages only, which came out blank; no option brings that back. Photos are unchanged, bit for bit** (the six examples are the proof). After a full audit.

Quality
- Fixed: a page of pure black on pure white (a 1-bit scan, a fax, ZigZag's own output) lost all its ink. Otsu's first maximum was the ink level itself, and ink is what lies *below* the threshold. When the levels after the maximum are empty, the threshold is now the middle of that gap. An image small enough to have empty levels around its threshold may also change slightly.
- `despeckle auto` no longer removes dots, commas and accents: a small speck is kept when it is dark (a pixel under 0.7 × the threshold) or within size / 6 of a larger component. It removed every speck under `size² / 225` pixels before; that area given as a number still does.

Speed, same output
- Python: every pixel-wise step runs in strips, on all cores: 2 to 3 times as fast on two cores (binary 250 → 125 ms, color 550 → 165 ms on the 5.4 MP example), with much less memory traffic.
- Java and JavaScript: about 10 % faster (no division for paper pixels, a lighter histogram; in JavaScript the 2× samples are computed only near ink, as in Python).

Reading files
- Java: photos are turned upright (the EXIF orientation was ignored, so a phone's portrait photos came out sideways); a damaged file no longer stops a batch; a CMYK JPEG is refused rather than misread; a full-width sub-image given to the API reads its own rows. `ZigZag.read(File)` is public.
- Python: paths with accents work on Windows; samples that are not uint8 are refused. `read_rgb(path)` is public.
- Both: transparent images are laid on white paper, as in the web app (black ink on a transparent page came out blank); two inputs that would write the same output are reported instead of overwritten; patterns accept `[`, `{` and a leading `./`, and Java's work on Windows; output is always PNG; the CSV gains `gamma`.
- JavaScript: `process` refuses data that is not RGBA.

Web app
- Save and Copy always write the image and settings on screen: after a file that did not open, during a run or right after a slider or a rotation, they could write the previous picture, even under the new name.
- Six examples to try, each a before/after thumbnail. The browser's Back closes the image instead of leaving the app. Quick rotations all count.
- Keyboard and small screens: Space presses the focused button, sliders show their focus, the landing page and settings scroll on a phone held sideways, sliders and switches have a 3:1 contrast.

Repository
- `pip install git+https://github.com/Bloechle/zigzag` (command `zigzag`) and `npm install github:Bloechle/zigzag`; the module now also loads on Node 18.
- `tools/speed.py` measures the README's speed figures; `tools/visuals.py` regenerates everything made from the examples.
- `tools/parity.py` adds clean, near-white, transparent and rotated images (1122 comparisons), the committed examples as a reference, damaged files in a batch, and the version number. `tools/app_check.py` covers the fixes above.

## 1.6.0 — 2026-11-22

**Default output changed in gray: its gamma is 1.5.** Reproduce 1.5 with `-g 1` (Python), `--gamma=1` (Java), `{ gamma: 1 }` (JavaScript, WebGPU). Binary and color are unchanged.

- The gray output's ink comes out a shade deeper, as a scanner gives it (on `examples/01_letter.jpg`, the ink's median level 67 → 41), the paper's white kept. The option left unset (`None`, `NaN` in Java, `null` in JavaScript) takes the mode's own: `GRAY_GAMMA` (1.5) in gray, 1 in color.
- `tools/parity.py` adds the new default (858 comparisons). `examples/*_ZZ.png` are binary: unchanged.

## 1.5.0 — 2026-11-22

**Same default output as 1.4.0, bit for bit.** A gamma for the gray and color outputs.

- New option `gamma` (default 1): each output level `v` becomes `floor(255 × (v / 255)^gamma + 0.5)` — above 1 the ink comes out darker, the paper's white stays white (2: 100 → 39); below 1 lighter. Gray and color only: the threshold and the binary output are unchanged. `-g` (Python), `--gamma=X` (Java), `{ gamma }` (JavaScript, WebGPU — applied on the host by the CPU port's table, so both give the same levels); `gammaCurve` is exported, `info.gamma` reported.
- `tools/parity.py`: the curve of 108 gammas compared level by level in the three ports, and three parameter sets with a gamma (780 comparisons).

## 1.4.0 — 2026-10-18

**Default output changed: the despeckle is off.** Reproduce 1.2–1.3.8 with `-d auto` (Python), `--despeckle=auto` (Java), `{ despeckle: 'auto' }` (JavaScript, WebGPU), or Specks On in the app.

- The automatic area, `round(size² / 225)`, follows the image's size, not the print's: on small text photographed at a high resolution it removed the dots of i and j and fine punctuation (25 px at the example letter's 1968×2730, where i-dots are about that size). Losing text is worse than keeping grain, so it is now opt-in, for dark, noisy photos.
- The option is unchanged: an area in pixels, or `auto` for the rule above. In JavaScript, `null` now means the default (0); ask for the rule with `'auto'`.
- App: Specks starts Off; a saved On from an earlier version is reset once (`PREFS_VERSION` 3); the badge says when specks are removed, and the explanation behind `?` says what it costs.
- `examples/*_ZZ.png` regenerated. `tools/parity.py` adds the new default (546 comparisons); `tools/app_check.py` checks the switch, Reset and the migration.

## 1.3.8 — 2026-10-18

**Same output as 1.3.7, bit for bit.** Web app only: the toolbar and the settings.

- Save is the primary button (filled); Tune stays highlighted while the settings are open; actions and modes react to the mouse.
- Wide screens (720 px and more): one toolbar row, B&W / Gray on the left and the actions, labelled beside their icons, on the right.
- Desktop: the settings float as a card at the top right instead of a sheet over the bottom of the page; the page stays live behind it, so the comparison can be dragged while tuning. A close button joins the sheet's header (phones keep the swipe and the tap outside).
- The info badge shows a summary (size, 2×, backend and time) on one line; the run's parameters (automatic window, Otsu threshold, downscale) appear with the settings' explanations, behind the `?` button.

## 1.3.7 — 2026-10-18

**Same output as 1.3.6, bit for bit.** Web app only, after a full audit.

- Installed, the app receives images: shared from another app on Android (`share_target`), or opened with it on the desktop (`file_handlers`). Android shows a maskable icon instead of the round one in a white disc.
- Updates: a new version is installed past the HTTP cache (it could be filled with the previous version's files) and applies itself on the landing page, or at the next New — never while an image is open.
- Feedback: opening a large photo says so and holds the buttons; the spinner shows only when a run lasts past 200 ms, so moving a slider no longer blurs the preview; the info badge is shorter (one line less on a phone).
- Accessibility: the sliders announce their value (they announced their index), B&W and Gray are toggle buttons, the settings sheet is a region the Tune button reports open or closed, the page has landmarks, and secondary text meets 4.5:1 contrast.
- With a mouse, the landing page offers Choose an image as its main action (Take a photo only opened the file picker). `+` and `-` zoom. Dragging text over the page no longer shows the drop overlay.
- `tools/app_check.py`: an image shared to the installed app opens and its parked copy is released; sliders and mode buttons expose their state.

## 1.3.6 — 2026-10-18

**Same output as 1.3.5, bit for bit.** Web app only.

- The app offers B&W and Gray; Color stays in the three ports, their command lines and the WebGPU accelerator. A saved Color preference opens in B&W.
- On a landscape screen the preview opens on the whole page instead of its full width; phones are unchanged. The mode row, the actions and the settings sheet keep a phone-like width on wide screens instead of spanning the window.
- Fixed: the Copy label sat lower than the other actions.

## 1.3.5 — 2026-10-17

**Same output as 1.3.4, bit for bit.** New examples.

- `examples/`: six document photos of our own replace the two former ones, which came from a third-party dataset. The pages carry original text (a letter, a timetable, a manual, a filled-in form, a highlighted revision sheet, a notice) and are photographed in simulation under different lights: cast shadow, flash, weak toner, crumpled paper. Each comes with its default output.
- Web app: "try an example" opens `01_letter.jpg`. Fixed: without WebGPU, a photo whose downscaled size rounded up past the 4 MP CPU budget (1968×2730, for one) was shrunk again and again and froze the page; the size is now rounded down.
- README: speed quoted on that photo (5.4 MP): about 0.14 s in Java, 0.33 s in JavaScript, 0.47 s in Python on two cores.

## 1.3.4 — 2026-10-17

**Same output as 1.3.3, bit for bit.**

- Web app: the CPU worker's helpers no longer keep a copy of the image. Each run hands every helper only the rows its band reads (its own plus a margin of twice the half-window, `ZigZag.bandRows`), transferred rather than copied, and freed with the run; on an eight-core phone the helpers held seven full copies of the image before. Same speed on two cores in Chromium.
- JS: `ZigZag.foreground` accepts the rows of a band alone (`rgbaTop`), and `ZigZag.bandRows` says which rows those are; the parity gate checks bands built that way.
- README: the award links to ACM's list of 2024 best papers, and the 2024 competition is cited for what its report states.

## 1.3.3 — 2026-10-17

**Same output as 1.3.2, bit for bit.** Fixes from a full audit.

- Web app: loading an image, rotating or tapping New while a run is in flight no longer hangs the app (New during a CPU run left it spinning for good) or turns the GPU off for the session; a result for an image no longer shown is dropped. The CPU worker cancels its bands before stopping its helpers, and runs serial for good if a helper fails. Transparent images read as white paper instead of black ink. WebGPU accepts a window of 255 px (still exact in float32).
- All ports: the same validation everywhere — an integer threshold offset (Java no longer overflows on a huge one), `auto` only for size and despeckle (JS accepted it for every option), empty images rejected.
- Command lines: `--size` above 2048 is refused when parsed instead of failing mid-batch; an image that cannot be written is reported and the batch goes on (Java stopped; Python crashed with OpenCV 5); the Python CLI picks an output folder for a quoted pattern (`"scans/*.jpg" -o out`), and its output is plain ASCII, so a Windows console or a redirect no longer raises an encoding error.
- Gates: `tools/parity.py` checks that the worker's row bands (2, 3, 7) assemble into exactly the whole image; `tools/app_check.py` compares the app's CPU result with `ZigZag.process` pixel for pixel, checks that gray renders at 1×, and taps New during a run.
- Code: the JS 2× vertical pass is shared (`verticalRows`, as in Java); the Java helpers left over from the vector kernels work on whole rows; stale comments fixed.

## 1.3.2 — 2026-10-17

**Same output as 1.3.1, bit for bit. No incubator code: the Java port runs on Java 11+ again, with no flag** (`java ZigZag.java …`).

- Java: the Vector API kernels are removed. The API is still incubating (eleventh round in JDK 26, twelfth in JDK 27) and will stay so until parts of Project Valhalla reach preview; a reference port should not ask its users for an incubator module and print a warning on every run. They gained about 1.3× in the Java port on AVX2 / AVX-512 hardware, nothing on ARM, and they come back unchanged (commit `e0f6fa4`, 1.3.1) once the API is final. 5.6 MP photo, binary output, two cores: 0.12 → 0.14 s, still the fastest port.
- CI: parity on JDK 11, 21 and 25 again.

## 1.3.1 — 2026-10-17

**Same output as 1.3.0, bit for bit.** The web app's CPU path uses every core.

- JS: `ZigZag.process` is now three exported stages — `foreground` (gray levels, box sums, Pass A, Pass B) for a band of rows, `histogram`, and `finish` (Otsu, despeckle, output). A band computed from its own rows plus a 2r margin on each side has exactly the whole-image values.
- Web app: from 1 MP up, the CPU worker splits the foreground into one band per core (up to eight), computed by helper workers, and finishes alone; below 1 MP, or where a worker cannot start workers, it runs as before. 5.6 MP photo in Chromium on two cores: binary 913 → 598 ms, gray 511 → 413, color 587 → 510. Despeckle and output stay on one core (an ink component can span bands), which bounds the gain to about 1.8× on four cores.
- The service worker cache is renewed (`zigzag-v12`).

## 1.3.0 — 2026-10-17

**Same output as 1.2, bit for bit — faster.** The Java port now needs JDK 25+ and the Vector API (`java --add-modules jdk.incubator.vector ZigZag.java …`).

- All ports: the box sums run on bytes in, integers out (gray levels and 0/1 flags have integer sums, exact in any order), a fraction of the memory traffic of float64. A window is now at most 2048 px, which keeps them inside an int32.
- Java: Vector API kernels for Pass A, Pass B, the 2× binarization and the gray/color coverage, bit-identical (same operations lane by lane, no fused multiply-add); they switch on with 256-bit vectors or wider, the scalar loops run elsewhere. Gray computed straight from the JPEG raster bytes; the box sums share their scratch buffers; the color output is written to the raster directly.
- Java and JS: the despeckle unites runs of ink instead of pixels — the same components, about 1.7× faster on a text page.
- Python: the 2× samples are computed only around the ink: away from it every sample is provably paper (the threshold is an integer and the 0.25 / 0.75 weights keep it exact).
- 5.6 MP photo, binary output, two cores: Python 0.79 → 0.53 s, JS 0.60 → 0.35 s, Java 0.23 → 0.12 s (JDK 25 for both).
- CI: JDK 25; the parity gate runs a second time with AVX disabled, so the Java scalar fallback is proven identical too.

## 1.2.0 — 2026-10-17

**Default output changed.** A despeckle runs after thresholding: 8-connected ink components smaller than `round(size² / 225)` pixels become paper — 4 px at size 30, 26 at 77. It removes the salt-and-pepper grain of dark, noisy photos at no visible cost elsewhere. To reproduce 1.1 results exactly, turn it off (`-d 0`, `--despeckle=0`, `despeckle: 0`); 1.0 results need a fixed size of 30 as well.

- Python, Java, JS: `despeckle` option (`auto`, the default, or an area in source pixels, 0 to keep every speck), reported in the result info and the CSV. `auto_despeckle` / `ZigZag.autoDespeckle` / `autoDespeckle` expose the rule. Java: `ZigZag.AUTO` is now -1 and serves both `size` and `despeckle`.
- WebGPU accelerator: the despeckle runs on the CPU with the CPU port's own function and is cached per threshold.
- Web app: a Specks switch in the settings, on by default.
- Faster, same pixels: the 2× bilinear upsampling uses its constant 0.25 / 0.75 weights directly instead of generic interpolation (Python, Java and JS), and the JS and Java horizontal box sum loses its per-pixel bounds tests. Default binary output of a 5.6 MP photo, despeckle included, on two cores: Python 1.11 → 0.76 s, JS 0.98 → 0.66 s, Java 0.41 → 0.27 s. Gray and color are faster in Python and a few tens of milliseconds slower in JS and Java, the cost of the despeckle.
- `tools/app_check.py`, a new gate run in CI: in headless Chromium with a software WebGPU adapter, the GPU accelerator against the CPU port, the app's controls, and an offline reload. Pushing to `main` publishes the app, so it must pass first.
- Parity harness: despeckle cases (automatic, explicit, off) and a page sown with specks of every size (468 comparisons).

## 1.1.0 — 2026-10-17

**Default output changed.** The window size is now automatic by default: one window per 45 px of image diagonal, `size = clamp(floor(diagonal / 45 + 0.5), 20, 250)`. The former fixed default of 30 px suited one resolution and degraded at the others. To reproduce 1.0 results exactly, pass a fixed size of 30 (`-s 30`, `--size=30`, `size: 30`).

- Python, Java, JS: `size` accepts `auto` (the default) or an integer ≥ 2; the result info reports the size used and whether it was automatic. `auto_size` / `ZigZag.autoSize` / `autoSize` expose the rule.
- Invalid options (a size below 2, a weight ≤ 0, a non-RGB array in the Python API) are rejected instead of producing a blank image.
- Both command lines: `--version`; exit status 0 on success, 1 when an input could not be read or written, 2 for a bad command line; errors go to stderr.
- Java: wildcards in folder names (`"scans/*/page*.jpg"`) are expanded, and a leading `**/` also matches the top-level folder, as in Python.
- Java and JS: the vertical pass of the box sum walks memory row by row, about four times faster on that pass, with bit-identical results.
- WebGPU accelerator: same option resolution as the CPU port; windows above 254 px, where float32 sums stop being exact, are refused.
- Web app: the Window setting has an Auto stop, now the default (saved settings still on the old 30 px default move to Auto). The app no longer waits for the GPU before responding, shrinks the image when the GPU fails on upload as well as on processing, and recovers from a failed run instead of leaving the spinner up.
- Documentation: the advice to lower the weight to about 60 % for degraded documents is withdrawn — 85–90 suits clean and degraded pages alike.
- Parity harness: automatic size, 1× binary output and an A4-sized page added (432 comparisons), plus a check that the size rule agrees across ports on some ten thousand dimensions; Java is compiled once per run. CI: JDK 11, 21 and 25, Node 22.

## 1.0.0

The repository before version numbers were introduced, named 1.0 retroactively: fixed default window of 30 px, weight 90.
