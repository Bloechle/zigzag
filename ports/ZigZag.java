/*
 * ZigZag - adaptive document image binarization and background removal.
 *
 * Implementation of the original algorithm published at ACM DocEng 2024:
 * Bloechle, Hennebert, Gisler - "ZigZag: A Robust Adaptive Approach to
 * Non-Uniformly Illuminated Document Image Binarization"
 * (DOI 10.1145/3685650.3685661).
 *
 * Two-pass local mean filtering: Pass A classifies likely background pixels
 * against the weighted local mean; Pass B normalizes each pixel against the
 * local mean of background-only pixels, equalizing illumination before a
 * single global Otsu threshold. On request, ink specks below an area that
 * scales with the window are then removed (despeckle, off by default).
 *
 * Single file, no dependencies, separable rolling sums (O(n)) on integers,
 * parallel across rows. Runs directly with Java (no compilation step):
 *
 *     java ZigZag.java photo.jpg --mode=binary
 *
 * Copyright (c) Jean-Luc Bloechle
 * SPDX-License-Identifier: AGPL-3.0-only
 */


import javax.imageio.ImageIO;
import java.awt.color.ColorSpace;
import java.awt.image.BufferedImage;
import java.io.File;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.Arrays;
import java.util.Locale;
import java.util.stream.IntStream;

public class ZigZag {

    public static final String VERSION = "1.9.2";
    public static final int OTSU_CAP = 250;
    /** Options.size / Options.despeckle value that selects the automatic rule. */
    public static final int AUTO = -1;
    /** Largest window: keeps 255 * (size + 1)^2 inside the integer box sums
     *  (the automatic size stops at 250). */
    public static final int MAX_SIZE = 2048;
    /** The gray output's default gamma: its ink a shade deeper; color and binary keep 1. */
    public static final double GRAY_GAMMA = 1.5;

    /** The automatic despeckle keeps a speck with a pixel under FAINT * threshold. */
    static final double FAINT = 0.7;

    static final java.util.List<String> MODES = java.util.List.of("binary", "gray", "color");

    /** Pipeline options. */
    public static class Options {
        public String mode = "binary";     // binary | gray | color
        public int size = AUTO;            // window in px, or AUTO (from the image diagonal)
        public int weight = 90;
        public boolean upsample = true;
        public int thresholdOffset = 0;    // manual shift of the auto Otsu threshold
        public int despeckle = 0;          // smallest ink component kept (px), 0 = keep all, or AUTO (removes faint, isolated ones only)
        public double gamma = Double.NaN;  // gray and color: the output's gamma (gammaCurve); NaN: GRAY_GAMMA in gray, 1 in color
    }

    /** Parameters used, auto Otsu and applied threshold. */
    public static class Info {
        public int size, weight, otsu, threshold, despeckle;
        public double gamma;
        public boolean autoSize;
    }

    /** Automatic window size: one window per 45 px of image diagonal, clamped
     *  to [20, 250]. sqrt (correctly rounded, unlike hypot) and an explicit
     *  floor(x + 0.5) keep the three ports in agreement on every input. */
    public static int autoSize(int w, int h) {
        double diag = Math.sqrt((double) w * w + (double) h * h);
        return (int) Math.min(250, Math.max(20, Math.floor(diag / 45 + 0.5)));
    }

    /** Automatic despeckle area: faint, isolated ink specks smaller than
     *  round(size^2 / 225) pixels are removed (an area, so it scales as the square of the window:
     *  2 px at size 20, 4 at 30, 26 at 77). Integer arithmetic, identical in
     *  every port. */
    public static int autoDespeckle(int size) {
        return (int) ((2L * size * size + 225) / 450);
    }

    public static class Result {
        public BufferedImage image;
        public Info info;
    }

    // -- reading --------------------------------------------------------------

    /** The image in a file, upright: ImageIO ignores the EXIF orientation that
     *  phones write, which OpenCV and browsers apply. Null when the format is
     *  unknown or the pixels are neither RGB nor gray (a CMYK JPEG). */
    public static BufferedImage read(File file) throws IOException {
        byte[] bytes = java.nio.file.Files.readAllBytes(file.toPath());
        BufferedImage img = ImageIO.read(new java.io.ByteArrayInputStream(bytes));
        if (img == null) return null;
        int space = img.getColorModel().getColorSpace().getType();
        if (space != ColorSpace.TYPE_RGB && space != ColorSpace.TYPE_GRAY) return null;
        return upright(img, exifOrientation(bytes));
    }

    /** The orientation tag (1..8) in a JPEG's EXIF segment, 1 when there is none. */
    static int exifOrientation(byte[] jpeg) {
        ByteBuffer b = ByteBuffer.wrap(jpeg);
        try {
            if (b.getShort(0) != (short) 0xFFD8) return 1;
            for (int p = 2; jpeg[p] == (byte) 0xFF && jpeg[p + 1] != (byte) 0xDA; p += 2 + (b.getShort(p + 2) & 0xFFFF)) {
                if (jpeg[p + 1] != (byte) 0xE1 || b.getInt(p + 4) != 0x45786966) continue;    // APP1 "Exif"
                int tiff = p + 10;
                b.order(b.getShort(tiff) == 0x4949 ? ByteOrder.LITTLE_ENDIAN : ByteOrder.BIG_ENDIAN);
                int ifd = tiff + b.getInt(tiff + 4);
                for (int e = ifd + 2, end = e + 12 * b.getShort(ifd); e < end; e += 12) {
                    if (b.getShort(e) == 0x0112) {
                        int o = b.getShort(e + 8);
                        return o >= 1 && o <= 8 ? o : 1;
                    }
                }
                return 1;
            }
        } catch (IndexOutOfBoundsException e) { /* a malformed segment: as if there were none */ }
        return 1;
    }

    /** img turned as its EXIF orientation asks: 2-4 mirror or half-turn, 5-8
     *  also swap width and height. */
    static BufferedImage upright(BufferedImage img, int orientation) {
        if (orientation == 1) return img;
        int sw = img.getWidth(), sh = img.getHeight();
        boolean swap = orientation >= 5;
        boolean flipX = orientation == 2 || orientation == 3 || orientation == 7 || orientation == 8;
        boolean flipY = orientation == 3 || orientation == 4 || orientation == 6 || orientation == 7;
        int w = swap ? sh : sw, h = swap ? sw : sh;
        int[] src = readRgb(img), dst = new int[w * h];
        IntStream.range(0, h).parallel().forEach(y -> {
            for (int x = 0; x < w; x++) {
                int sx = swap ? y : x, sy = swap ? x : y;
                dst[y * w + x] = src[(flipY ? sh - 1 - sy : sy) * sw + (flipX ? sw - 1 - sx : sx)];
            }
        });
        BufferedImage out = new BufferedImage(w, h, BufferedImage.TYPE_INT_RGB);
        out.getRaster().setDataElements(0, 0, w, h, dst);
        return out;
    }

    // -- helpers --------------------------------------------------------------

    /** Rec. 601 luma, round-half-up, one byte per pixel (read back with
     *  {@code & 0xFF}). Straight from the raster bytes in the common packed-BGR
     *  case (every JPEG), otherwise from readRgb. */
    static byte[] grayImage(BufferedImage img) {
        byte[] bgr = bgrBytesOrNull(img);
        if (bgr == null) return grayImage(readRgb(img));
        byte[] gray = new byte[img.getWidth() * img.getHeight()];
        IntStream.range(0, gray.length).parallel().forEach(i -> {
            int o = i * 3;
            gray[i] = luma(bgr[o + 2] & 0xFF, bgr[o + 1] & 0xFF, bgr[o] & 0xFF);
        });
        return gray;
    }

    /** Same, from 0xRRGGBB pixels. */
    static byte[] grayImage(int[] rgb) {
        byte[] gray = new byte[rgb.length];
        IntStream.range(0, rgb.length).parallel().forEach(i -> {
            int p = rgb[i];
            gray[i] = luma((p >> 16) & 0xFF, (p >> 8) & 0xFF, p & 0xFF);
        });
        return gray;
    }

    static byte luma(int r, int g, int b) {
        return (byte) Math.floor(r * 0.299 + g * 0.587 + b * 0.114 + 0.5);
    }

    /** Raw BGR bytes when the raster is the standard packed layout, else null. */
    static byte[] bgrBytesOrNull(BufferedImage img) {
        if (img.getType() != BufferedImage.TYPE_3BYTE_BGR) return null;
        java.awt.image.SampleModel sm = img.getRaster().getSampleModel();
        if (!(sm instanceof java.awt.image.ComponentSampleModel)) return null;
        java.awt.image.ComponentSampleModel csm = (java.awt.image.ComponentSampleModel) sm;
        if (csm.getPixelStride() != 3 || csm.getScanlineStride() != img.getWidth() * 3) return null;
        byte[] data = ((java.awt.image.DataBufferByte) img.getRaster().getDataBuffer()).getData();
        return data.length == img.getWidth() * img.getHeight() * 3 ? data : null;   // else a sub-image
    }

    /** RGB pixels packed as 0xRRGGBB, read as sRGB samples.
     *
     *  Java models TYPE_BYTE_GRAY and TYPE_USHORT_GRAY in a *linear* gray colour
     *  space, so getRGB() silently applies a linear->sRGB gamma conversion
     *  (sample 1 becomes 13, 128 becomes 186). OpenCV and the browser canvas
     *  take the stored samples as sRGB, so grayscale scans would binarize
     *  differently in Java. We therefore read the raster directly, and only fall
     *  back to getRGB() for palette images, where the colour model *is* the
     *  pixel data. A transparent image is laid on white paper, as the web app
     *  does. */
    static int[] readRgb(BufferedImage img) {
        int w = img.getWidth(), h = img.getHeight(), n = w * h;
        byte[] bgr = bgrBytesOrNull(img);
        if (bgr != null) {
            int[] px = new int[n];
            IntStream.range(0, n).parallel().forEach(i -> {
                int o = i * 3;
                px[i] = ((bgr[o + 2] & 0xFF) << 16) | ((bgr[o + 1] & 0xFF) << 8) | (bgr[o] & 0xFF);
            });
            return px;
        }
        if (img.getColorModel() instanceof java.awt.image.IndexColorModel) {
            int[] px = img.getRGB(0, 0, w, h, null, 0, w);
            IntStream.range(0, n).parallel().forEach(i -> px[i] = onWhite(px[i], px[i] >>> 24));
            return px;
        }
        java.awt.image.Raster ras = img.getRaster();
        boolean rgbBands = ras.getNumBands() >= 3;              // else gray (+ alpha)
        int shift = Math.max(0, ras.getSampleModel().getSampleSize(0) - 8);   // 16-bit -> 8
        int[] s0 = ras.getSamples(0, 0, w, h, 0, (int[]) null);
        int[] s1 = rgbBands ? ras.getSamples(0, 0, w, h, 1, (int[]) null) : s0;
        int[] s2 = rgbBands ? ras.getSamples(0, 0, w, h, 2, (int[]) null) : s0;
        int[] sa = img.getColorModel().hasAlpha()
                ? ras.getSamples(0, 0, w, h, ras.getNumBands() - 1, (int[]) null) : null;
        int[] px = new int[n];
        IntStream.range(0, n).parallel().forEach(i -> {
            int r = Math.min(255, s0[i] >> shift);
            int g = Math.min(255, s1[i] >> shift);
            int b = Math.min(255, s2[i] >> shift);
            px[i] = onWhite((r << 16) | (g << 8) | b, sa == null ? 255 : Math.min(255, sa[i] >> shift));
        });
        return px;
    }

    /** An RGB pixel of opacity alpha (0-255) over white. */
    static int onWhite(int rgb, int alpha) {
        if (alpha == 255) return rgb & 0xFFFFFF;
        int v = 0;
        for (int shift = 0; shift <= 16; shift += 8) {
            v |= (((rgb >> shift) & 0xFF) * alpha + 255 * (255 - alpha) + 127) / 255 << shift;
        }
        return v;
    }

    /** 2D box sum over [x-r..x+r]^2, zero-padded (truncated window), O(n).
     *  The inputs are bytes (gray levels, 0/1 flags) and the sums integers:
     *  exact in any order, a quarter of the memory traffic of doubles, and they
     *  convert to exactly the doubles a floating-point sum would give. Bounded
     *  by 255 * (2r + 1)^2, which MAX_SIZE keeps inside an int. */
    static int[] boxSum(byte[] src, int w, int h, int r, int[] tmp, int[] dst) {
        // horizontal pass, into tmp: the x loop is split where the window enters
        // and leaves the row, so the inner loops carry no bounds tests
        int initR = Math.min(r, w - 1);
        int addEnd = Math.max(1, w - r);      // x < addEnd  <=>  x + r < w
        int remBeg = r + 1;                   // x >= remBeg <=>  x - r - 1 >= 0
        IntStream.range(0, h).parallel().forEach(y -> {
            int base = y * w;
            int sum = 0;
            for (int x = 0; x <= initR; x++) sum += src[base + x] & 0xFF;
            tmp[base] = sum;
            int x = 1;
            for (int end = Math.min(addEnd, remBeg); x < end; x++) {        // add only
                sum += src[base + x + r] & 0xFF;
                tmp[base + x] = sum;
            }
            for (; x < addEnd; x++) {                                       // add and remove
                sum += (src[base + x + r] & 0xFF) - (src[base + x - r - 1] & 0xFF);
                tmp[base + x] = sum;
            }
            for (; x < remBeg && x < w; x++) tmp[base + x] = sum;           // neither
            for (; x < w; x++) {                                            // remove only
                sum -= src[base + x - r - 1] & 0xFF;
                tmp[base + x] = sum;
            }
        });
        // vertical pass, into dst: row y is row y-1 plus the row entering the
        // window minus the row leaving it, over strips of columns (one strip per
        // task) - memory read row by row, and loops simple enough for C2 to
        // vectorize on its own
        int strip = 256, strips = (w + strip - 1) / strip;
        int initB = Math.min(r, h - 1);
        IntStream.range(0, strips).parallel().forEach(s -> {
            int x0 = s * strip, x1 = Math.min(w, x0 + strip);
            System.arraycopy(tmp, x0, dst, x0, x1 - x0);
            for (int y = 1; y <= initB; y++) {
                for (int x = x0, b = y * w; x < x1; x++) dst[x] += tmp[b + x];
            }
            for (int y = 1; y < h; y++) {
                int o = y * w, p = o - w, add = (y + r) * w, rem = (y - r - 1) * w;
                if (y + r < h && y - r - 1 >= 0) {
                    for (int x = x0; x < x1; x++) dst[o + x] = dst[p + x] + tmp[add + x] - tmp[rem + x];
                } else if (y + r < h) {
                    for (int x = x0; x < x1; x++) dst[o + x] = dst[p + x] + tmp[add + x];
                } else if (y - r - 1 >= 0) {
                    for (int x = x0; x < x1; x++) dst[o + x] = dst[p + x] - tmp[rem + x];
                } else {
                    System.arraycopy(dst, p + x0, dst, o + x0, x1 - x0);
                }
            }
        });
        return dst;
    }

    static int[] histogram(double[] values, int w, int h, int marginPercent) {
        int[] hist = new int[256];
        int mw = w * marginPercent / 100, mh = h * marginPercent / 100;
        for (int y = mh; y < h - mh; y++) {
            for (int i = y * w + mw, end = (y + 1) * w - mw; i < end; i++) hist[(int) values[i]]++;   // truncated
        }
        return hist;
    }

    /** Standard Otsu, first maximum, capped at OTSU_CAP. Empty levels after the
     *  maximum give the same variance: the threshold is the middle of that gap,
     *  so a clean two-level page (pure black on pure white) is cut between its
     *  levels. */
    static int otsu(int[] hist) {
        long total = 0;
        double sum = 0;
        for (int i = 0; i < 256; i++) { total += hist[i]; sum += (double) i * hist[i]; }
        if (total == 0) return 127;
        double sumB = 0, maxVar = -1;
        long wB = 0;
        int thr = 127, end = 127;
        for (int t = 0; t < 256; t++) {
            wB += hist[t];
            if (wB == 0) continue;
            long wF = total - wB;
            if (wF == 0) break;
            sumB += (double) t * hist[t];
            double mB = sumB / wB;
            double mF = (sum - sumB) / wF;
            double v = (double) wB * wF * (mB - mF) * (mB - mF);
            if (v > maxVar) { maxVar = v; thr = end = t; }
            else if (hist[t] == 0 && end == t - 1) end = t;
        }
        return Math.min(OTSU_CAP, (thr + end) / 2);
    }

    /** The threshold of the gray and color outputs, whose ink keeps its soft edge:
     *  Otsu's (thr), raised to where the grain of the paper begins. Between the ink
     *  and the paper the histogram is flat and low; the grain begins past twice that
     *  level (the median from thr / 2 to thr), or past a tenth of the paper's own
     *  (near white, at OTSU_CAP), whichever is higher, over 5 levels at a time. On a
     *  dark, noisy photo it begins at once, and the threshold stays where it is. */
    static int softThreshold(int[] hist, int thr) {
        int[] near = new int[256];
        for (int t = 0; t < 256; t++)
            for (int i = Math.max(0, t - 2); i <= Math.min(255, t + 2); i++) near[t] += hist[i];
        int[] flat = Arrays.copyOfRange(near, thr / 2, thr + 1);
        Arrays.sort(flat);
        long limit = Math.max(2L * Math.max(5, flat[(flat.length - 1) / 2]), near[OTSU_CAP] / 10);
        while (thr < OTSU_CAP && near[thr + 1] <= limit) thr++;
        return thr;
    }

    /** Center-aligned 2x bilinear upsampling fused with thresholding. At
     *  exactly 2x every output sample sits at -0.25 / +0.25 of a source pixel,
     *  so each source row yields two output rows from constant 0.25 / 0.75
     *  weights - the same samples as coverage(), written as pixels instead of
     *  being counted. */
    static byte[] upsampleBinarize(double[] src, int w, int h, int thr) {
        int W = w * 2;
        byte[] out = new byte[W * h * 2];
        IntStream.range(0, h).parallel().forEach(y -> {
            double[] rowA = new double[w], rowB = new double[w];
            verticalRows(src, w, h, y, rowA, rowB);
            binarizeRow(rowA, w, thr, out, 2 * y * W);
            binarizeRow(rowB, w, thr, out, (2 * y + 1) * W);
        });
        return out;
    }

    /** The two horizontal 2x samples of each row pixel, thresholded into
     *  out[o + 2x] and out[o + 2x + 1]; x = 0 and x = w-1 clamp their neighbour. */
    static void binarizeRow(double[] row, int w, int thr, byte[] out, int o) {
        for (int x = 0; x < w; x++) {
            int xa = Math.max(0, x - 1), xb = Math.min(w - 1, x + 1);
            out[o + 2 * x]     = (row[xa] * 0.25 + row[x] * 0.75) >= thr ? (byte) 255 : 0;
            out[o + 2 * x + 1] = (row[x] * 0.75 + row[xb] * 0.25) >= thr ? (byte) 255 : 0;
        }
    }

    /** Antialiased cleanup coverage: threshold the 2x-upsampled foreground and
     *  average each 2x2 block back to 1x -> white coverage in {0,.25,.5,.75,1}.
     *  Same center-aligned bilinear samples as upsampleBinarize, never
     *  materializing the 2x image. */
    static double[] coverage(double[] src, int w, int h, int thr) {
        double[] cov = new double[w * h];
        IntStream.range(0, h).parallel().forEach(y -> {
            double[] rowA = new double[w], rowB = new double[w];
            verticalRows(src, w, h, y, rowA, rowB);
            coverageRow(rowA, rowB, w, thr, cov, y * w);
        });
        return cov;
    }

    /** White coverage of each row pixel (its four 2x samples, counted). */
    static void coverageRow(double[] rowA, double[] rowB, int w, int thr, double[] cov, int o) {
        for (int x = 0; x < w; x++) {
            int xa = Math.max(0, x - 1), xb = Math.min(w - 1, x + 1);
            int tl = (rowA[xa] * 0.25 + rowA[x] * 0.75) >= thr ? 1 : 0;
            int tr = (rowA[x] * 0.75 + rowA[xb] * 0.25) >= thr ? 1 : 0;
            int bl = (rowB[xa] * 0.25 + rowB[x] * 0.75) >= thr ? 1 : 0;
            int br = (rowB[x] * 0.75 + rowB[xb] * 0.25) >= thr ? 1 : 0;
            cov[o + x] = (tl + tr + bl + br) * 0.25;
        }
    }

    /** The vertical pass of the 2x upsampling for source row y: rowA holds
     *  output row 2y (sy = y - 0.25), rowB output row 2y+1 (sy = y + 0.25). */
    static void verticalRows(double[] src, int w, int h, int y, double[] rowA, double[] rowB) {
        int ya = Math.max(0, y - 1) * w, yc = y * w, yb = Math.min(h - 1, y + 1) * w;
        for (int x = 0; x < w; x++) {
            rowA[x] = src[ya + x] * 0.25 + src[yc + x] * 0.75;
            rowB[x] = src[yc + x] * 0.75 + src[yb + x] * 0.25;
        }
    }

    // -- core pipeline (Algorithm 1 of the paper) -----------------------------

    public static Result process(BufferedImage img, Options opts) {
        if (!MODES.contains(opts.mode)) {
            throw new IllegalArgumentException(
                    "invalid mode: " + opts.mode + " (expected binary, gray or color)");
        }
        int w = img.getWidth(), h = img.getHeight(), n = w * h;
        boolean auto = opts.size == AUTO;
        int size = auto ? autoSize(w, h) : opts.size;
        if (size < 2 || size > MAX_SIZE) {
            throw new IllegalArgumentException(
                    "invalid size: " + opts.size + " (expected 2.." + MAX_SIZE + ", or AUTO)");
        }
        if (opts.weight <= 0) {
            throw new IllegalArgumentException("invalid weight: " + opts.weight + " (expected > 0)");
        }
        int minArea = opts.despeckle == AUTO ? autoDespeckle(size) : opts.despeckle;
        if (minArea < 0) {
            throw new IllegalArgumentException("invalid despeckle: " + opts.despeckle + " (expected >= 0, or AUTO)");
        }
        double gamma = Double.isNaN(opts.gamma) ? (opts.mode.equals("gray") ? GRAY_GAMMA : 1.0) : opts.gamma;
        if (!(gamma > 0 && gamma <= 10)) {
            throw new IllegalArgumentException("invalid gamma: " + opts.gamma + " (expected a number in (0, 10])");
        }
        int r = size / 2;
        double wf = opts.weight / 100.0;
        byte[] gray = grayImage(img);
        int[] tmp = new int[n];             // the box sums' scratch, shared

        // Pass A - background classification against the weighted local mean
        int[] sumAll = boxSum(gray, w, h, r, tmp, new int[n]);
        byte[] maskVal = new byte[n];       // gray value where background, else 0
        byte[] maskCnt = new byte[n];       // 1 where background, else 0
        IntStream.range(0, h).parallel().forEach(y -> {
            int cy = Math.min(h - 1, y + r) - Math.max(0, y - r) + 1;
            background(gray, sumAll, wf, w, r, cy, maskVal, maskCnt, y * w);
        });

        // Pass B - normalization against the local mean of background-only pixels
        int[] cntBg = boxSum(maskCnt, w, h, r, tmp, new int[n]);

        Info info = new Info();
        info.size = size;
        info.autoSize = auto;
        info.weight = opts.weight;
        Result res = new Result();
        res.info = info;

        double[] fg = normalize(gray, boxSum(maskVal, w, h, r, tmp, sumAll), cntBg, w, h);

        // Otsu threshold on the foreground histogram (10% margin crop),
        // optionally shifted by the manual offset
        int[] hist = histogram(fg, w, h, 10);
        int otsuThr = otsu(hist);
        int base = opts.mode.equals("binary") ? otsuThr : softThreshold(hist, otsuThr);
        int thr = (int) Math.min(255, Math.max(0, (long) base + opts.thresholdOffset));
        int core = (int) Math.min(255, Math.max(0, (long) otsuThr + opts.thresholdOffset));
        info.otsu = otsuThr;
        info.threshold = thr;
        info.despeckle = minArea;
        info.gamma = gamma;
        byte[] curve = gammaCurve(gamma);

        // What the raised threshold lets in must hang on ink that Otsu's sees too.
        if (core < thr) dropPale(fg, w, h, thr, core);

        // Despeckle: ink components smaller than the area become paper. Done on
        // the 1x foreground, before any output: a removed speck's neighbours are
        // all paper, so every 2x sample around it is paper too, in every mode.
        if (minArea > 1) despeckle(fg, w, h, thr, minArea, opts.despeckle == AUTO ? size : 0);

        if (opts.mode.equals("gray")) {
            // antialiased background cleanup: blend toward white with the 2x2
            // coverage of the thresholded 2x foreground - sharp text, soft cutoff
            double[] cov = coverage(fg, w, h, thr);
            byte[] px = new byte[n];
            IntStream.range(0, n).parallel().forEach(i ->
                px[i] = curve[(int) Math.min(255, Math.max(0,
                        cov[i] * 255.0 + (1.0 - cov[i]) * fg[i]))]);
            BufferedImage out = new BufferedImage(w, h, BufferedImage.TYPE_BYTE_GRAY);
            out.getRaster().setDataElements(0, 0, w, h, px);
            res.image = out;
            return res;
        }

        if (opts.mode.equals("color")) {
            // luminance-guided: normalize once on luma, re-apply the original
            // colors, then the same antialiased white blend as gray mode
            double[] cov = coverage(fg, w, h, thr);
            int[] rgb = readRgb(img);
            int[] px = new int[n];
            IntStream.range(0, n).parallel().forEach(i -> {
                double ratio = fg[i] / Math.max(1, gray[i] & 0xFF);
                double c = cov[i], k = 1.0 - c;
                int p = rgb[i], v = 0;
                for (int ch = 0; ch < 3; ch++) {
                    int shift = 16 - 8 * ch;
                    double tc = Math.min(255, ((p >> shift) & 0xFF) * ratio);
                    v |= (curve[(int) Math.min(255, Math.max(0, c * 255.0 + k * tc))] & 0xFF) << shift;
                }
                px[i] = v;
            });
            BufferedImage out = new BufferedImage(w, h, BufferedImage.TYPE_INT_RGB);
            out.getRaster().setDataElements(0, 0, w, h, px);   // packed RGB, no colour conversion
            res.image = out;
            return res;
        }

        // binary - threshold, 2x upsample by default for detail preservation
        int W = opts.upsample ? w * 2 : w, H = opts.upsample ? h * 2 : h;
        byte[] px;
        if (opts.upsample) {
            px = upsampleBinarize(fg, w, h, thr);
        } else {
            px = new byte[n];
            IntStream.range(0, n).parallel().forEach(i -> px[i] = (byte) (fg[i] >= thr ? 255 : 0));
        }
        BufferedImage out = new BufferedImage(W, H, BufferedImage.TYPE_BYTE_GRAY);
        out.getRaster().setDataElements(0, 0, W, H, px);
        res.image = out;
        return res;
    }

    /** The gamma curve of the gray and color outputs: level v becomes
     *  floor(255 * (v / 255)^gamma + 0.5) - 1 leaves the output as it is, above 1
     *  the ink is darker (2: 100 -> 39) and the paper's 255 stays white. A table
     *  of 256 levels, the same in every port. */
    static byte[] gammaCurve(double gamma) {
        byte[] c = new byte[256];
        for (int v = 0; v < 256; v++) c[v] = (byte) (int) Math.floor(255.0 * Math.pow(v / 255.0, gamma) + 0.5);
        return c;
    }

    /** Turn 8-connected ink components (fg < thr) smaller than minArea into
     *  paper (255). The automatic rule, given the window size (else 0), spares
     *  those that look printed: dark ones (a pixel under FAINT * thr - sensor
     *  grain stays close to the threshold), then those within size / 6 of a kept
     *  component (the dot of an i, a comma, an accent). */
    static void despeckle(double[] fg, int w, int h, int thr, int minArea, int autoWindow) {
        clean(fg, w, h, thr, minArea, autoWindow > 0 ? FAINT * thr : 0, autoWindow / 6);
    }

    /** Turns to paper, in place, what lies under thr and belongs to no real ink:
     *  8-connected components of fg < thr without a pixel under core. The edge of a
     *  shadow is one; the soft edge of a letter, or the pale stretch of a line, is not. */
    static void dropPale(double[] fg, int w, int h, int thr, int core) {
        clean(fg, w, h, thr, 0x40000000, core, 0);
    }

    /** Turns to paper, in place, the components of fg < thr smaller than minArea, but
     *  those with a pixel under dark, and those within reach of a kept one (0: none).
     *
     *  Union-find over runs: each horizontal run of ink is one node, joined to the runs of the row above that touch it (8-connectivity:
     *  overlapping once widened by a pixel); a root holds its component's size
     *  as a negative number. Components are unique, so the result is the same
     *  as any other labelling - a run per node just makes far fewer unions. */
    private static void clean(double[] fg, int w, int h, int thr, int minArea, double dark, int reach) {
        int[] parent = new int[w * h];   // at a run's first pixel: parent run, or -size
        int[][] above = { new int[w], new int[w] }, row = { new int[w], new int[w] };
        int na = 0;
        for (int y = 0; y < h; y++) {
            int base = y * w, nr = 0;
            for (int x = 0, k = 0; x < w;) {
                if (fg[base + x] >= thr) { x++; continue; }
                int s = x, kept = 0;                        // a dark run counts for the whole area
                for (; x < w && fg[base + x] < thr; x++) if (fg[base + x] < dark) kept = minArea;
                parent[base + s] = -Math.max(x - s, kept);  // a run of x - s pixels
                row[0][nr] = s;
                row[1][nr++] = x;
                while (k < na && above[1][k] < s) k++;      // ends left of column s - 1
                for (int j = k; j < na && above[0][j] <= x; j++) union(parent, base + s, base - w + above[0][j]);
            }
            int[][] t = above; above = row; row = t;
            na = nr;
        }
        if (reach > 0) {
            byte[] kept = new byte[w * h];
            eachRun(fg, w, h, thr, (from, to) -> {
                if (-parent[find(parent, from)] >= minArea) java.util.Arrays.fill(kept, from, to, (byte) 1);
            });
            int[] near = boxSum(kept, w, h, reach, new int[w * h], new int[w * h]);
            eachRun(fg, w, h, thr, (from, to) -> {
                for (int i = from; i < to; i++) {
                    if (near[i] > 0) { parent[find(parent, from)] = -minArea; break; }
                }
            });
        }
        eachRun(fg, w, h, thr, (from, to) -> {
            if (-parent[find(parent, from)] < minArea) java.util.Arrays.fill(fg, from, to, 255);
        });
    }

    interface Run { void accept(int from, int to); }

    /** Calls fn with the first and past-the-end index of each horizontal run of
     *  ink (fg < thr), in index order. */
    static void eachRun(double[] fg, int w, int h, int thr, Run fn) {
        for (int y = 0; y < h; y++) {
            for (int i = y * w, end = i + w; i < end;) {
                if (fg[i] >= thr) { i++; continue; }
                int s = i;
                while (i < end && fg[i] < thr) i++;
                fn.accept(s, i);
            }
        }
    }

    static int find(int[] parent, int i) {
        while (parent[i] >= 0) {
            int p = parent[i];
            if (parent[p] >= 0) parent[i] = parent[p];   // path halving
            i = p;
        }
        return i;
    }

    static void union(int[] parent, int a, int b) {
        int ra = find(parent, a), rb = find(parent, b);
        if (ra == rb) return;
        if (parent[ra] > parent[rb]) { int t = ra; ra = rb; rb = t; }   // ra = larger
        parent[ra] = Math.max(-(1 << 30), parent[ra] + parent[rb]);     // capped: stays an int
        parent[rb] = ra;
    }

    /** Pass A for the row at base: background where the gray level reaches the
     *  weighted mean of its (clamped) window. */
    static void background(byte[] gray, int[] sumAll, double wf, int w, int r, int cy,
                           byte[] maskVal, byte[] maskCnt, int base) {
        for (int x = 0; x < w; x++) {
            int i = base + x;
            int cx = Math.min(w - 1, x + r) - Math.max(0, x - r) + 1;
            if ((gray[i] & 0xFF) >= wf * sumAll[i] / (cx * cy)) {
                maskVal[i] = gray[i];
                maskCnt[i] = 1;
            }
        }
    }

    /** Pass B: fg = 255 if v >= mean_bg else v*256/mean_bg; all-foreground
     *  windows -> 255. */
    static double[] normalize(byte[] gray, int[] sumBg, int[] cntBg, int w, int h) {
        double[] fg = new double[w * h];
        IntStream.range(0, h).parallel().forEach(y -> {
            foreground(gray, sumBg, cntBg, fg, y * w, (y + 1) * w);
        });
        return fg;
    }

    /** Pass B for pixels from..to-1. */
    static void foreground(byte[] gray, int[] sumBg, int[] cntBg, double[] fg, int from, int to) {
        for (int i = from; i < to; i++) {
            int cnt = cntBg[i], v = gray[i] & 0xFF;
            // v >= sum / cnt, in integers (cnt 0 included: 0 >= 0), so paper costs no division
            fg[i] = v * cnt >= sumBg[i] ? 255 : Math.min(255, v * 256.0 / Math.max(1, (double) sumBg[i] / cnt));
        }
    }

    // -- CLI ------------------------------------------------------------------

    static final String USAGE = "Usage: java ZigZag.java <inputs...> [--output=path|dir] "
            + "[--mode=binary|gray|color] [--size=N|auto] [--weight=N] [--threshold-offset=N] "
            + "[--despeckle=N|auto] [--gamma=X] "
            + "[--no-upsample] [--time] [--csv=path] [--version]";

    /** Exit status: 0 success, 1 an input failed, 2 bad command line. */
    public static void main(String[] args) throws Exception {
        int status = run(args);
        if (status != 0) System.exit(status);
    }

    /** Integer option value in [min, max], or null after printing why it is not one. */
    static Integer intArg(String name, String v, int min, int max) {
        try {
            int n = Integer.parseInt(v);
            if (n >= min && n <= max) return n;
        } catch (NumberFormatException e) { /* reported below */ }
        String range = max == Integer.MAX_VALUE ? ">= " + min : min + ".." + max;
        System.err.println("Invalid " + name + "=" + v + " (expected an integer " + range + ")");
        return null;
    }

    static int run(String[] args) throws Exception {
        java.util.List<String[]> inputs = new java.util.ArrayList<>();
        String output = null, csvPath = null;
        boolean showTime = false;
        Options opts = new Options();
        for (String a : args) {
            Integer v = 0;
            if (a.startsWith("--mode=")) opts.mode = a.substring(7);
            else if (a.equals("--size=auto")) opts.size = AUTO;
            else if (a.startsWith("--size=")) { if ((v = intArg("--size", a.substring(7), 2, MAX_SIZE)) != null) opts.size = v; }
            else if (a.startsWith("--weight=")) { if ((v = intArg("--weight", a.substring(9), 1, Integer.MAX_VALUE)) != null) opts.weight = v; }
            else if (a.equals("--despeckle=auto")) opts.despeckle = AUTO;
            else if (a.startsWith("--despeckle=")) { if ((v = intArg("--despeckle", a.substring(12), 0, Integer.MAX_VALUE)) != null) opts.despeckle = v; }
            else if (a.startsWith("--gamma=")) {
                try { opts.gamma = Double.parseDouble(a.substring(8)); } catch (NumberFormatException e) { opts.gamma = Double.NaN; }
                if (!(opts.gamma > 0 && opts.gamma <= 10)) { System.err.println("Invalid --gamma=" + a.substring(8) + " (expected a number in (0, 10])"); v = null; }
            }
            else if (a.startsWith("--threshold-offset=")) {
                if ((v = intArg("--threshold-offset", a.substring(19), Integer.MIN_VALUE, Integer.MAX_VALUE)) != null) opts.thresholdOffset = v;
            }
            else if (a.startsWith("--output=")) output = a.substring(9);
            else if (a.equals("--no-upsample")) opts.upsample = false;
            else if (a.equals("--time")) showTime = true;
            else if (a.startsWith("--csv=")) csvPath = a.substring(6);
            else if (a.equals("--version")) {
                System.out.println("ZigZag " + VERSION);
                return 0;
            }
            else if (a.equals("--help") || a.equals("-h")) {
                System.out.println(USAGE);
                return 0;
            }
            else if (a.startsWith("--")) {
                System.err.println("Unknown option: " + a);
                return 2;
            }
            else inputs.addAll(expand(a));
            if (v == null) return 2;
        }
        if (!MODES.contains(opts.mode)) {
            System.err.println("Invalid --mode=" + opts.mode + " (expected binary, gray or color)");
            return 2;
        }
        if (inputs.isEmpty()) {
            boolean hadPatterns = java.util.Arrays.stream(args).anyMatch(a -> !a.startsWith("--"));
            System.err.println(hadPatterns ? "No input images found." : USAGE);
            return hadPatterns ? 1 : 2;
        }

        ImageIO.setUseCache(false);         // encode in memory, not through a temp file
        File outDir = null;
        if (output != null && (inputs.size() > 1 || new File(output).isDirectory()
                || output.endsWith(File.separator) || output.endsWith("/"))) {
            outDir = new File(output);
            if (outDir.isFile()) {
                System.err.println(output + " is a file, and several inputs need a directory");
                return 2;
            }
            outDir.mkdirs();
        }

        StringBuilder csv = new StringBuilder(
                "input,output,mode,size,weight,otsu,threshold,despeckle,gamma,backend,in_width,in_height,"
                + "out_width,out_height,load_ms,proc_ms,save_ms\n");
        double totLoad = 0, totProc = 0, totSave = 0;
        int count = 0, failed = 0;
        java.util.Set<File> written = new java.util.HashSet<>();
        for (String[] entry : inputs) {
            String input = entry[0], rel = entry[1];
            File in = new File(input);
            if (!in.exists()) {
                System.err.println("File not found: " + input);
                failed++;
                continue;
            }
            long t0 = System.nanoTime();
            BufferedImage img = null;
            try {
                img = read(in);
            } catch (IOException | RuntimeException e) { /* ImageIO throws either on a damaged file */ }
            if (img == null) {
                System.err.println("Cannot read image: " + input);
                failed++;
                continue;
            }
            double tLoad = (System.nanoTime() - t0) / 1e6;

            t0 = System.nanoTime();
            Result res = process(img, opts);
            double tProc = (System.nanoTime() - t0) / 1e6;

            File dst;
            if (outDir != null) {
                dst = new File(outDir, stem(rel) + "_ZZ.png");
                if (dst.getParentFile() != null) dst.getParentFile().mkdirs();
            } else {
                dst = output != null ? new File(output)
                        : new File(stem(input) + "_ZZ.png");
            }
            if (!written.add(dst.getCanonicalFile())) {
                System.err.println("Not written, another input gave the same output: " + input + " -> " + dst);
                failed++;
                continue;
            }
            t0 = System.nanoTime();
            // our own stream: ImageIO.write(img, fmt, File) prints a stack trace on a bad path
            try (java.io.OutputStream out = new java.io.BufferedOutputStream(new java.io.FileOutputStream(dst))) {
                ImageIO.write(res.image, "png", out);
            } catch (IOException e) {
                System.err.println("Cannot write image: " + dst);
                failed++;
                continue;
            }
            double tSave = (System.nanoTime() - t0) / 1e6;

            totLoad += tLoad;
            totProc += tProc;
            totSave += tSave;
            count++;
            Info f = res.info;
            csv.append(String.format(Locale.ROOT, "%s,%s,%s,%d,%d,%d,%d,%d,%s,cpu,%d,%d,%d,%d,%.1f,%.1f,%.1f\n",
                    csvField(input), csvField(dst.getPath()), opts.mode, f.size, f.weight,
                    f.otsu, f.threshold, f.despeckle, f.gamma, img.getWidth(), img.getHeight(),
                    res.image.getWidth(), res.image.getHeight(), tLoad, tProc, tSave));
            String sizeS = f.autoSize ? f.size + " (auto)" : String.valueOf(f.size);
            String otsuS = f.threshold != f.otsu
                    ? " thr=" + f.threshold + " (otsu=" + f.otsu + ")" : " otsu=" + f.otsu;
            String timing = showTime
                    ? String.format(Locale.ROOT, "load %.0f | proc %.0f | save %.0f ms", tLoad, tProc, tSave)
                    : String.format(Locale.ROOT, "%.0f ms", tProc);
            System.out.printf(Locale.ROOT, "%s -> %s  [size=%s weight=%d despeckle=%d%s | %s]%n",
                    input, dst, sizeS, f.weight, f.despeckle, otsuS, timing);
        }
        if (csvPath != null && count > 0) {
            try {
                java.nio.file.Files.writeString(java.nio.file.Paths.get(csvPath), csv.toString());
            } catch (IOException e) {
                System.err.println("Cannot write metrics: " + csvPath);
                return 1;
            }
            System.out.println("metrics -> " + csvPath);
        }
        if (showTime && count > 1) {
            System.out.printf(Locale.ROOT,
                    "-- %d images | load %.2f s | proc %.2f s (%.0f ms/image) | save %.2f s%n",
                    count, totLoad / 1000, totProc / 1000, totProc / count, totSave / 1000);
        }
        return failed > 0 ? 1 : 0;
    }

    /** A path without its extension. */
    static String stem(String path) {
        return path.replaceFirst("\\.[^./\\\\]+$", "");
    }

    /** Quote a CSV field if it contains a comma or a quote. */
    static String csvField(String s) {
        return (s.contains(",") || s.contains("\"")) ? "\"" + s.replace("\"", "\"\"") + "\"" : s;
    }

    /** Minimal glob expansion (*, ?, and ** for recursion) for shells that do
     *  not expand wildcards. Returns {path, rel} pairs where rel is the path
     *  relative to the pattern's fixed prefix, so batch output mirrors the
     *  input folder tree. */
    static java.util.List<String[]> expand(String pattern) throws java.io.IOException {
        if (!pattern.contains("*") && !pattern.contains("?")) {
            return java.util.List.<String[]>of(new String[]{ pattern, new File(pattern).getName() });
        }
        if (File.separatorChar == '\\') pattern = pattern.replace('\\', '/');   // \ escapes in Java's globs
        if (pattern.startsWith("./")) pattern = pattern.substring(2);              // paths come out normalized
        java.util.List<String[]> out = new java.util.ArrayList<>();
        String glob = pattern.replaceAll("[\\[\\]{}]", "\\\\$0");               // these are plain characters here
        int wc = pattern.indexOf('*');
        int q = pattern.indexOf('?');
        if (wc < 0 || (q >= 0 && q < wc)) wc = q;
        int slash = pattern.lastIndexOf('/', wc);
        boolean wildDir = pattern.indexOf('/', wc) >= 0;
        if (wildDir) {     // ** or a wildcard in a directory name ("scans/*/p*.jpg")
            java.nio.file.Path root = java.nio.file.Paths.get(slash >= 0 ? pattern.substring(0, slash) : ".");
            // without **, the walk never needs to go deeper than the pattern
            int depth = Integer.MAX_VALUE;
            if (!pattern.contains("**")) {
                depth = 0;
                for (char c : pattern.substring(slash + 1).toCharArray()) if (c == '/') depth++;
                depth++;
            }
            // Java's glob requires ** to span at least one directory; Python's
            // recursive glob lets it span zero, so also try the collapsed form
            var deep = java.nio.file.FileSystems.getDefault().getPathMatcher("glob:" + glob);
            var flat = java.nio.file.FileSystems.getDefault()
                    .getPathMatcher("glob:" + glob.replace("/**/", "/").replaceFirst("^\\*\\*/", ""));   // leading **/ too
            if (!java.nio.file.Files.isDirectory(root)) return out;
            java.nio.file.Path base = root.normalize();     // "." -> "", so rel has no "../"
            try (var st = java.nio.file.Files.walk(root, depth)) {
                st.filter(java.nio.file.Files::isRegularFile)
                  .map(java.nio.file.Path::normalize)
                  .filter(f -> deep.matches(f) || flat.matches(f))
                  .forEach(f -> out.add(new String[]{ f.toString(), base.relativize(f).toString() }));
            }
        } else {
            // split as text: on Windows, Paths.get rejects a * or a ?
            java.nio.file.Path dir = java.nio.file.Paths.get(slash >= 0 ? pattern.substring(0, slash + 1) : "");
            if (!java.nio.file.Files.isDirectory(dir)) return out;
            try (var ds = java.nio.file.Files.newDirectoryStream(dir, glob.substring(glob.lastIndexOf('/') + 1))) {
                for (java.nio.file.Path f : ds) out.add(new String[]{ f.toString(), f.getFileName().toString() });
            }
        }
        out.sort(java.util.Comparator.comparing(e -> e[0]));
        return out;
    }
}
