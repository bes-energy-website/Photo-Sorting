// Pure pixel functions shared by the analysis Web Worker and the main-thread fallback.
// All functions take RGBA pixel arrays ({data, width, height}) and never touch the DOM.

export const ANALYSIS_EDGE = 640; // long edge used for blur / exposure / focal analysis
export const THUMB_EDGE = 512; // long edge of the corrected preview, also sent to Claude

/* ---------------- canvas helpers (OffscreenCanvas or HTMLCanvasElement) ---------------- */

export function makeCanvas(w, h) {
  if (typeof OffscreenCanvas !== "undefined") return new OffscreenCanvas(w, h);
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
}

export async function canvasToBlob(canvas, type = "image/jpeg", quality = 0.9) {
  if (canvas.convertToBlob) return canvas.convertToBlob({ type, quality });
  return new Promise((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error("encode failed"))), type, quality));
}

/**
 * Draw `src` (ImageBitmap or canvas), region (sx,sy,sw,sh), into a new canvas of (dw,dh).
 * Large reductions are done in halving steps for quality.
 */
export function drawScaled(src, sx, sy, sw, sh, dw, dh) {
  let cur = src;
  let cx = sx, cy = sy, cw = sw, ch = sh;
  while (cw / 2 >= dw && ch / 2 >= dh) {
    const nw = Math.round(cw / 2), nh = Math.round(ch / 2);
    const c = makeCanvas(nw, nh);
    const g = c.getContext("2d");
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = "high";
    g.drawImage(cur, cx, cy, cw, ch, 0, 0, nw, nh);
    cur = c;
    cx = 0; cy = 0; cw = nw; ch = nh;
  }
  const out = makeCanvas(dw, dh);
  const g = out.getContext("2d");
  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = "high";
  g.drawImage(cur, cx, cy, cw, ch, 0, 0, dw, dh);
  return out;
}

export function fitLongEdge(w, h, edge) {
  const s = Math.min(1, edge / Math.max(w, h));
  return [Math.max(1, Math.round(w * s)), Math.max(1, Math.round(h * s))];
}

/* ---------------- grayscale ---------------- */

export function toGray({ data, width, height }) {
  const g = new Float32Array(width * height);
  for (let i = 0, p = 0; i < g.length; i++, p += 4) {
    g[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
  }
  return g;
}

/* ---------------- sharpness (blur detection) ---------------- */

/**
 * Variance of the 4-neighbour Laplacian, computed per tile on a 4x4 grid.
 * Returns the second-highest tile variance: a photo with a sharp subject and a soft
 * (bokeh) background still scores high, while a single noisy tile cannot dominate.
 */
export function sharpness(gray, width, height, grid = 4) {
  const tw = Math.floor(width / grid), th = Math.floor(height / grid);
  if (tw < 8 || th < 8) return 0;
  const vars = [];
  for (let ty = 0; ty < grid; ty++) {
    for (let tx = 0; tx < grid; tx++) {
      let sum = 0, sum2 = 0, n = 0;
      const x0 = Math.max(1, tx * tw), x1 = Math.min(width - 1, (tx + 1) * tw);
      const y0 = Math.max(1, ty * th), y1 = Math.min(height - 1, (ty + 1) * th);
      for (let y = y0; y < y1; y++) {
        const row = y * width;
        for (let x = x0; x < x1; x++) {
          const i = row + x;
          const lap = gray[i - 1] + gray[i + 1] + gray[i - width] + gray[i + width] - 4 * gray[i];
          sum += lap;
          sum2 += lap * lap;
          n++;
        }
      }
      if (n) {
        const mean = sum / n;
        vars.push(sum2 / n - mean * mean);
      }
    }
  }
  vars.sort((a, b) => b - a);
  return vars.length > 1 ? vars[1] : vars[0] || 0;
}

/* ---------------- exposure ---------------- */

export function exposure(gray) {
  const hist = new Uint32Array(256);
  let sum = 0;
  for (let i = 0; i < gray.length; i++) {
    const v = gray[i] | 0;
    hist[v > 255 ? 255 : v]++;
    sum += gray[i];
  }
  const n = gray.length;
  let dark = 0, bright = 0;
  for (let v = 0; v < 30; v++) dark += hist[v];
  for (let v = 246; v < 256; v++) bright += hist[v];
  return { mean: sum / n, darkFrac: dark / n, brightFrac: bright / n, hist };
}

export function percentile(hist, total, p) {
  const target = total * p;
  let acc = 0;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= target) return v;
  }
  return 255;
}

/* ---------------- perceptual hash (pHash, 64 bit) ---------------- */

const N = 32;
const COS = (() => {
  const t = new Float64Array(N * N);
  for (let k = 0; k < N; k++) for (let n = 0; n < N; n++) t[k * N + n] = Math.cos(((2 * n + 1) * k * Math.PI) / (2 * N));
  return t;
})();

/** Area-average a grayscale image down to 32x32. */
function shrinkGray(gray, width, height) {
  const out = new Float64Array(N * N);
  const cnt = new Float64Array(N * N);
  for (let y = 0; y < height; y++) {
    const oy = Math.min(N - 1, Math.floor((y * N) / height));
    for (let x = 0; x < width; x++) {
      const ox = Math.min(N - 1, Math.floor((x * N) / width));
      out[oy * N + ox] += gray[y * width + x];
      cnt[oy * N + ox]++;
    }
  }
  for (let i = 0; i < out.length; i++) out[i] /= cnt[i] || 1;
  return out;
}

/** Returns the 64-bit pHash as a 16-char hex string. */
export function phash(gray, width, height) {
  const px = shrinkGray(gray, width, height);
  // 2D DCT-II, only the top-left 8x8 coefficients are needed.
  const rows = new Float64Array(8 * N); // DCT along x for each row, first 8 freqs
  for (let y = 0; y < N; y++) {
    for (let u = 0; u < 8; u++) {
      let s = 0;
      for (let x = 0; x < N; x++) s += px[y * N + x] * COS[u * N + x];
      rows[u * N + y] = s;
    }
  }
  const coef = new Float64Array(64);
  for (let v = 0; v < 8; v++) {
    for (let u = 0; u < 8; u++) {
      let s = 0;
      for (let y = 0; y < N; y++) s += rows[u * N + y] * COS[v * N + y];
      coef[v * 8 + u] = s;
    }
  }
  const ac = Array.from(coef).slice(1).sort((a, b) => a - b);
  const median = (ac[31] + ac[32]) / 2;
  let hi = 0, lo = 0;
  for (let i = 0; i < 64; i++) {
    const bit = coef[i] > median ? 1 : 0;
    if (i < 32) hi = (hi << 1) | bit;
    else lo = (lo << 1) | bit;
  }
  return (hi >>> 0).toString(16).padStart(8, "0") + (lo >>> 0).toString(16).padStart(8, "0");
}

function popcount32(x) {
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

export function hamming(a, b) {
  return (
    popcount32(parseInt(a.slice(0, 8), 16) ^ parseInt(b.slice(0, 8), 16)) +
    popcount32(parseInt(a.slice(8), 16) ^ parseInt(b.slice(8), 16))
  );
}

/* ---------------- focal point (for smart cropping) ---------------- */

/**
 * Weighted centroid of edge energy (where the detail is), pulled 40% toward the
 * centre so crops never swing to an extreme on noisy backgrounds. Normalised 0-1.
 */
export function focalPoint(gray, width, height) {
  let sx = 0, sy = 0, sw = 0;
  const step = 2;
  const mags = [];
  for (let y = 1; y < height - 1; y += step) {
    for (let x = 1; x < width - 1; x += step) {
      const i = y * width + x;
      const gx = gray[i + 1] - gray[i - 1];
      const gy = gray[i + width] - gray[i - width];
      mags.push(gx * gx + gy * gy);
    }
  }
  if (!mags.length) return { x: 0.5, y: 0.5 };
  const sorted = Float64Array.from(mags).sort();
  const thr = sorted[Math.floor(sorted.length * 0.8)];
  let k = 0;
  for (let y = 1; y < height - 1; y += step) {
    for (let x = 1; x < width - 1; x += step) {
      const m = mags[k++];
      if (m >= thr && m > 0) {
        sx += x * m;
        sy += y * m;
        sw += m;
      }
    }
  }
  if (!sw) return { x: 0.5, y: 0.5 };
  const fx = sx / sw / width, fy = sy / sw / height;
  return { x: 0.5 + (fx - 0.5) * 0.6, y: 0.5 + (fy - 0.5) * 0.6 };
}

/* ---------------- colour correction ---------------- */

// One fixed "house look" applied identically to every photo, so the feed is consistent.
export const LOOK = {
  levelsStrength: 0.7, // how much of the black/white-point stretch to apply
  levelsMaxClip: 35, // never move a point by more than this (0-255)
  wbStrength: 0.6, // fraction of gray-world white balance correction
  wbMaxGain: 0.06, // max ±6% per channel
  contrast: 0.25, // mild S-curve
  saturation: 1.08, // +8% saturation
};

/** Derive per-photo correction parameters from the analysis-size image. */
export function correctionParams({ data, width, height }, gray, hist) {
  const n = width * height;
  const lo = percentile(hist, n, 0.005);
  const hi = percentile(hist, n, 0.995);
  const black = Math.min(lo, LOOK.levelsMaxClip) * LOOK.levelsStrength;
  const white = 255 - Math.min(255 - hi, LOOK.levelsMaxClip) * LOOK.levelsStrength;

  // Gray-world white balance over mid-tones only.
  let r = 0, g = 0, b = 0, m = 0;
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const y = gray[i];
    if (y > 30 && y < 225) {
      r += data[p];
      g += data[p + 1];
      b += data[p + 2];
      m++;
    }
  }
  let gains = [1, 1, 1];
  if (m > n * 0.05) {
    const means = [r / m, g / m, b / m];
    const avg = (means[0] + means[1] + means[2]) / 3;
    gains = means.map((c) => {
      const raw = avg / (c || 1) - 1;
      return 1 + Math.max(-LOOK.wbMaxGain, Math.min(LOOK.wbMaxGain, raw)) * LOOK.wbStrength;
    });
  }
  return { black: +black.toFixed(2), white: +white.toFixed(2), gains: gains.map((x) => +x.toFixed(4)) };
}

function buildLuts(params) {
  const { black, white, gains } = params;
  const span = Math.max(1, white - black);
  const k = LOOK.contrast;
  return gains.map((gain) => {
    const lut = new Float32Array(256);
    for (let v = 0; v < 256; v++) {
      let x = (v * gain - black) / span;
      x = Math.min(1, Math.max(0, x));
      x = x + k * x * (1 - x) * (2 * x - 1); // gentle S-curve, fixed end points
      lut[v] = x * 255;
    }
    return lut;
  });
}

/** Apply correction in place to RGBA pixel data. */
export function applyCorrection(imageData, params) {
  const [lr, lg, lb] = buildLuts(params);
  const d = imageData.data;
  const sat = LOOK.saturation;
  for (let p = 0; p < d.length; p += 4) {
    const r = lr[d[p]], g = lg[d[p + 1]], b = lb[d[p + 2]];
    const y = 0.299 * r + 0.587 * g + 0.114 * b;
    d[p] = clamp255(y + (r - y) * sat);
    d[p + 1] = clamp255(y + (g - y) * sat);
    d[p + 2] = clamp255(y + (b - y) * sat);
  }
  return imageData;
}

function clamp255(v) {
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

/* ---------------- cropping ---------------- */

/**
 * Largest crop of aspect `aw:ah` from a (w x h) image, centred on the focal point
 * and clamped to the image.
 */
export function cropRect(w, h, aw, ah, focal = { x: 0.5, y: 0.5 }) {
  const target = aw / ah;
  let cw, ch;
  if (w / h > target) {
    ch = h;
    cw = Math.round(h * target);
  } else {
    cw = w;
    ch = Math.round(w / target);
  }
  let cx = Math.round(focal.x * w - cw / 2);
  let cy = Math.round(focal.y * h - ch / 2);
  cx = Math.max(0, Math.min(w - cw, cx));
  cy = Math.max(0, Math.min(h - ch, cy));
  return { x: cx, y: cy, w: cw, h: ch };
}

/** Instagram output sizes. */
export const OUTPUTS = {
  post45: { label: "4x5", w: 1080, h: 1350 },
  post11: { label: "1x1", w: 1080, h: 1080 },
  story: { label: "9x16", w: 1080, h: 1920 },
};

/* ---------------- full analysis of one decoded bitmap ---------------- */

/**
 * @param bitmap ImageBitmap (already EXIF-oriented)
 * @returns metrics + corrected preview blob (THUMB_EDGE long edge, JPEG)
 */
export async function analyzeBitmap(bitmap) {
  const W = bitmap.width, H = bitmap.height;
  const [aw, ah] = fitLongEdge(W, H, ANALYSIS_EDGE);
  const ac = drawScaled(bitmap, 0, 0, W, H, aw, ah);
  const img = ac.getContext("2d").getImageData(0, 0, aw, ah);
  const gray = toGray(img);
  const exp = exposure(gray);
  const metrics = {
    width: W,
    height: H,
    sharpness: Math.round(sharpness(gray, aw, ah)),
    mean: Math.round(exp.mean),
    darkFrac: +exp.darkFrac.toFixed(3),
    brightFrac: +exp.brightFrac.toFixed(3),
    phash: phash(gray, aw, ah),
    focal: focalPoint(gray, aw, ah),
    corr: correctionParams(img, gray, exp.hist),
  };
  const [tw, th] = fitLongEdge(W, H, THUMB_EDGE);
  const tc = drawScaled(ac, 0, 0, aw, ah, tw, th);
  const tctx = tc.getContext("2d");
  const timg = tctx.getImageData(0, 0, tw, th);
  applyCorrection(timg, metrics.corr);
  tctx.putImageData(timg, 0, 0);
  const preview = await canvasToBlob(tc, "image/jpeg", 0.8);
  return { metrics, preview };
}

/** Render edited Instagram outputs from a full-resolution bitmap. */
export async function renderOutputs(bitmap, focal, corr, outputs, quality = 0.92) {
  const W = bitmap.width, H = bitmap.height;
  const blobs = {};
  for (const key of outputs) {
    const o = OUTPUTS[key];
    const r = cropRect(W, H, o.w, o.h, focal);
    const c = drawScaled(bitmap, r.x, r.y, r.w, r.h, o.w, o.h);
    const ctx = c.getContext("2d");
    const img = ctx.getImageData(0, 0, o.w, o.h);
    applyCorrection(img, corr);
    ctx.putImageData(img, 0, 0);
    blobs[key] = await canvasToBlob(c, "image/jpeg", quality);
  }
  return blobs;
}
