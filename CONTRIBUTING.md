# Contributing

Issues and pull requests are welcome, under the [code of conduct](CODE_OF_CONDUCT.md). For a photo ZigZag gets wrong, attach it (or a crop) if you may share it, with the command or settings you used.

## The one rule

**The three ports give the same output, bit for bit.** A change to `ports/zigzag.py`, `ports/ZigZag.java` or `js/zigzag.js` is a change to the three, in the same pull request: the same float64 operations in the same order, rounding written out as `floor(x + 0.5)`, integer box sums.

## Checks

```sh
pip install numpy opencv-python-headless playwright && python -m playwright install chromium firefox webkit
python tools/parity.py         # the ports: needs a JDK 11+ and Node 18+, about four minutes
python tools/app_check.py      # the web app, in headless Chromium, WebKit and Firefox
```

Both run on every pull request. A change of speed comes with `python tools/speed.py` before and after; a change of the default output with `python tools/visuals.py`, and a changelog entry saying how to get the previous output.

## Scope

Small on purpose: one file per port, no dependency beyond NumPy and OpenCV in Python, no preview API in Java, no build step for the web app. By contributing you agree that your work is released under the repository's licence, AGPL-3.0-only.
