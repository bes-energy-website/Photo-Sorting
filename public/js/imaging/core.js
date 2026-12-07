// Pure pixel functions shared by the analysis Web Worker and the main-thread fallback.
// All functions take RGBA pixel arrays ({data, width, height}) and never touch the DOM.

export const ANALYSIS_EDGE = 640; // long edge used for blur / exposure / focal analysis
export const THUMB_EDGE = 512; // long edge of the unedited preview used on screen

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
 * Variance of the 4-neighbour Laplacian per tile on a grid x grid layout (row-major).
 */
export function tileSharpness(gray, width, height, grid = 4) {
  const tw = Math.floor(width / grid), th = Math.floor(height / grid);
  if (tw < 8 || th < 8) return new Array(grid * grid).fill(0);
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
      const mean = n ? sum / n : 0;
      vars.push(n ? Math.round(sum2 / n - mean * mean) : 0);
    }
  }
  return vars;
}

/**
 * Photo sharpness: the second-highest tile variance. A photo with a sharp subject and a
 * soft (bokeh) background still scores high, while a single noisy tile cannot dominate.
 */
export function sharpness(gray, width, height, grid = 4, tiles = null) {
  const vars = [...(tiles || tileSharpness(gray, width, height, grid))].sort((a, b) => b - a);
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

/* ---------------- colour statistics (sorting + theme fit) ---------------- */

/**
 * Hue/saturation/value of 0-255 RGB. Hue in degrees (0-360), s and v 0-1.
 */
export function hsv(r, g, b) {
  const max = r > g ? (r > b ? r : b) : g > b ? g : b;
  const min = r < g ? (r < b ? r : b) : g < b ? g : b;
  const d = max - min;
  let h = 0;
  if (d) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return [h, max ? d / max : 0, max / 255];
}

// Bright Travel Diary palette, as hue ranges [from, to, weight]. Weight 1 = on-theme.
// sky / sea blue, leaf green, warm sand + mustard + sunset gold, pop pink / red / deep maroon.
const PALETTE_HUES = [
  [165, 230, 1], // sky and sea blue
  [70, 155, 1], // leaf green
  [25, 62, 1], // sand, mustard yellow, sunset gold
  [330, 360, 1], // pop pink, red, deep maroon
  [0, 14, 1],
  [14, 25, 0.6], // orange: next to gold and red, partly on theme
  [155, 165, 0.6],
  [230, 255, 0.4], // deep blue / indigo
  [255, 330, 0], // purple / magenta: clashes with the palette
];

function paletteWeight(h) {
  for (const [a, b, w] of PALETTE_HUES) if (h >= a && h < b) return w;
  return 0.5;
}

/**
 * Colour and layout statistics of the analysis image, used for classification,
 * the diversity pass, the theme-fit check and the per-photo filter auto-adjust.
 * Fractions are of all (sampled) pixels.
 */
export function colorStats({ data, width, height }) {
  let n = 0, blue = 0, skyTop = 0, green = 0, gold = 0, red = 0, sand = 0, skin = 0, purple = 0, grey = 0;
  let rgS = 0, rgS2 = 0, ybS = 0, ybS2 = 0;
  let palW = 0, palHit = 0, satSum = 0;
  const lumGrid = new Float64Array(16), lumCnt = new Float64Array(16);
  const topLimit = height / 3;
  for (let y = 0; y < height; y += 2) {
    const gy = Math.min(3, (y * 4 / height) | 0);
    for (let x = 0; x < width; x += 2) {
      const p = (y * width + x) * 4;
      const r = data[p], g = data[p + 1], b = data[p + 2];
      const [h, s, v] = hsv(r, g, b);
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const gi = gy * 4 + Math.min(3, (x * 4 / width) | 0);
      lumGrid[gi] += lum;
      lumCnt[gi]++;
      n++;
      satSum += s;
      if (s < 0.12) grey++;
      if (h >= 185 && h < 250 && s > 0.22 && v > 0.35) {
        blue++;
        if (y < topLimit) skyTop++;
      }
      if (h >= 70 && h < 160 && s > 0.22 && v > 0.12) green++;
      if (h >= 28 && h < 58 && s > 0.45 && v > 0.45) gold++;
      if ((h < 28 || h >= 340) && s > 0.5 && v > 0.4) red++;
      if (h >= 22 && h < 52 && s >= 0.12 && s < 0.45 && v > 0.6) sand++;
      if (h >= 255 && h < 330 && s > 0.3 && v > 0.2) purple++;
      // Skin (YCbCr box), used to protect skin tones from saturation boosts.
      const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
      const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
      if (cb > 77 && cb < 127 && cr > 135 && cr < 173 && lum > 50) skin++;
      // Colourfulness (Hasler & Suesstrunk).
      const rg = r - g, yb = 0.5 * (r + g) - b;
      rgS += rg; rgS2 += rg * rg; ybS += yb; ybS2 += yb * yb;
      if (s > 0.2 && v > 0.2) {
        palW += s;
        palHit += s * paletteWeight(h);
      }
    }
  }
  const f = (k) => +(k / n).toFixed(3);
  const mrg = rgS / n, myb = ybS / n;
  const colorful = Math.sqrt(Math.max(0, rgS2 / n - mrg * mrg) + Math.max(0, ybS2 / n - myb * myb)) + 0.3 * Math.sqrt(mrg * mrg + myb * myb);
  const grid = Array.from(lumGrid, (v, i) => Math.round(v / (lumCnt[i] || 1)));
  const rowMean = (r) => (grid[r * 4] + grid[r * 4 + 1] + grid[r * 4 + 2] + grid[r * 4 + 3]) / 4;
  const centre = (grid[5] + grid[6] + grid[9] + grid[10]) / 4;
  const border = (grid.reduce((a, b) => a + b, 0) - centre * 4) / 12;
  return {
    blue: f(blue),
    skyTop: f(skyTop),
    green: f(green),
    gold: f(gold),
    red: f(red),
    sand: f(sand),
    skin: f(skin),
    purple: f(purple),
    grey: f(grey),
    sat: +(satSum / n).toFixed(3),
    colorful: Math.round(colorful),
    // Share of colourful pixels whose hue is on the theme palette (saturation-weighted). -1 = almost no colour.
    palette: palW > n * 0.03 ? +(palHit / palW).toFixed(3) : -1,
    lumGrid: grid,
    lumTop: Math.round(rowMean(0)),
    lumBottom: Math.round(rowMean(3)),
    lumCentre: Math.round(centre),
    lumBorder: Math.round(border),
  };
}

/**
 * Main subject from edge energy: box around the strongest gradients (10th-90th
 * percentile of their positions) and its centre. Normalised 0-1, no centre pull.
 */
export function subjectBox(gray, width, height) {
  const step = 2;
  const pts = [];
  for (let y = 1; y < height - 1; y += step) {
    for (let x = 1; x < width - 1; x += step) {
      const i = y * width + x;
      const gx = gray[i + 1] - gray[i - 1];
      const gy = gray[i + width] - gray[i - width];
      pts.push([gx * gx + gy * gy, x, y]);
    }
  }
  if (pts.length < 10) return { x0: 0.2, y0: 0.2, x1: 0.8, y1: 0.8, cx: 0.5, cy: 0.5 };
  pts.sort((a, b) => b[0] - a[0]);
  // Strongest 8% of edges, but never weaker than 15% of the peak edge strength, so faint
  // texture (sky noise, JPEG grain) does not stretch the box over the whole frame.
  const peak = pts[Math.floor(pts.length * 0.002)][0];
  let count = Math.floor(pts.length * 0.08);
  while (count > 10 && pts[count - 1][0] < peak * 0.15) count = Math.floor(count * 0.8);
  const top = pts.slice(0, Math.max(10, count));
  const xs = top.map((p) => p[1]).sort((a, b) => a - b);
  const ys = top.map((p) => p[2]).sort((a, b) => a - b);
  const q = (arr, t) => arr[Math.min(arr.length - 1, Math.floor(arr.length * t))];
  return {
    x0: +(q(xs, 0.1) / width).toFixed(3),
    x1: +(q(xs, 0.9) / width).toFixed(3),
    y0: +(q(ys, 0.1) / height).toFixed(3),
    y1: +(q(ys, 0.9) / height).toFixed(3),
    cx: +(q(xs, 0.5) / width).toFixed(3),
    cy: +(q(ys, 0.5) / height).toFixed(3),
  };
}

/**
 * Detail region from the 4x4 tile sharpness: the tiles clearly sharper than the rest
 * (>= 2.5x the median). Finds a small subject on a smooth background (a parachute in the
 * sky, a flower against bokeh) better than raw edges. null when detail is spread out.
 */
export function detailRegion(tiles) {
  const sorted = [...tiles].sort((a, b) => a - b);
  const med = sorted[Math.floor(sorted.length / 2)];
  const thr = Math.max(30, med * 2.5);
  const sel = [];
  tiles.forEach((v, i) => v >= thr && sel.push(i));
  if (!sel.length || sel.length > 6) return null;
  let x0 = 4, y0 = 4, x1 = 0, y1 = 0, sx = 0, sy = 0, sw = 0;
  for (const i of sel) {
    const tx = i % 4, ty = Math.floor(i / 4), w = tiles[i] - med;
    x0 = Math.min(x0, tx);
    y0 = Math.min(y0, ty);
    x1 = Math.max(x1, tx + 1);
    y1 = Math.max(y1, ty + 1);
    sx += (tx + 0.5) * w;
    sy += (ty + 0.5) * w;
    sw += w;
  }
  return { x0: x0 / 4, y0: y0 / 4, x1: x1 / 4, y1: y1 / 4, cx: +(sx / sw / 4).toFixed(3), cy: +(sy / sw / 4).toFixed(3), tiles: sel.length };
}

/** Kept for the feed/diversity colour comparison: mean brightness and average colour. */
export function correctionParams({ data, width, height }, gray) {
  const n = width * height;
  let r = 0, g = 0, b = 0, sum = 0;
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    sum += gray[i];
    r += data[p];
    g += data[p + 1];
    b += data[p + 2];
  }
  return { mean: +(sum / n).toFixed(1), color: [Math.round(r / n), Math.round(g / n), Math.round(b / n)] };
}

/* ---------------- Bright Travel Diary filter (one recipe for every photo) ---------------- */

// Locked base recipe (Lightroom-style slider values). Every photo gets exactly this.
export const THEME = {
  name: "Bright Travel Diary",
  recipe: { temp: 4, exposure: 0.2, contrast: 10, highlights: -18, shadows: 25, whites: 10, vibrance: 15, saturation: 5, clarity: 8 },
};

/**
 * Per-photo auto-adjust. Only the four corrections the theme allows; the style itself
 * never changes:
 *  - dark photo: lift shadows / exposure toward the set's brightness
 *  - very bright or blue photo: pull highlights down, and blue saturation slightly down
 *  - sunset: no extra warmth, gold/orange are not boosted
 *  - skin tones: orange/red are never saturated (applies to every photo, see applyTheme)
 * @param m photo metrics from analyzeBitmap
 */
export function themeAdjust(m) {
  const c = m.colors || {};
  const mean = m.mean ?? 128;
  const adj = { exposure: 0, shadows: 0, highlights: 0, blueSat: 1, tempOff: false, notes: [] };
  if (mean < 105) {
    adj.exposure = +Math.min(1, Math.max(0, Math.log2(115 / Math.max(mean, 20)) * 0.7)).toFixed(2);
    adj.shadows = Math.round(Math.min(45, (105 - mean) * 0.75));
    adj.notes.push("dark photo: shadows and exposure lifted");
  }
  const bright = mean > 160 || (m.brightFrac || 0) > 0.06;
  if (bright) {
    adj.highlights = -Math.round(Math.min(30, Math.max(8, (mean - 150) * 0.4 + (m.brightFrac || 0) * 120)));
    adj.notes.push("bright photo: highlights pulled down");
  }
  if ((c.blue || 0) > 0.22) {
    adj.blueSat = c.blue > 0.45 ? 0.86 : 0.92;
    if (!bright) adj.highlights = Math.min(adj.highlights, -8);
    adj.notes.push("blue sky/sea: blue saturation down slightly");
  }
  if ((c.gold || 0) + (c.red || 0) > 0.16) {
    adj.tempOff = true;
    adj.notes.push("sunset: gold kept, no extra warmth");
  }
  return adj;
}

/** The effective slider values for a photo (recipe + its auto-adjust). */
export function effectiveRecipe(adj) {
  const r = THEME.recipe;
  return {
    temp: adj?.tempOff ? 0 : r.temp,
    exposure: +(r.exposure + (adj?.exposure || 0)).toFixed(2),
    contrast: r.contrast,
    highlights: r.highlights + (adj?.highlights || 0),
    shadows: r.shadows + (adj?.shadows || 0),
    whites: r.whites,
    vibrance: r.vibrance,
    saturation: r.saturation,
    clarity: r.clarity,
    blueSaturation: adj?.blueSat ?? 1,
  };
}

const srgbToLin = (x) => (x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4));
const linToSrgb = (x) => (x <= 0.0031308 ? x * 12.92 : 1.055 * Math.pow(x, 1 / 2.4) - 0.055);
// Bell-shaped tone weights, peak 1: shadows at 0.25, highlights at 0.75, whites near 0.86.
const wShadow = (x) => x * (1 - x) ** 3 * (256 / 27);
const wHigh = (x) => x ** 3 * (1 - x) * (256 / 27);
const wWhite = (x) => (x ** 6 * (1 - x)) / 0.0567;

/** Tone LUT (0-255 -> 0-255) for the effective recipe. */
function toneLut(e) {
  const lut = new Float32Array(256);
  const gain = Math.pow(2, e.exposure);
  const k = (e.contrast / 100) * 3;
  for (let v = 0; v < 256; v++) {
    // Exposure in linear light with a soft shoulder so highlights roll off instead of clipping.
    let lin = srgbToLin(v / 255) * gain;
    if (lin > 0.8) lin = 0.8 + 0.2 * (1 - Math.exp(-(lin - 0.8) / 0.2));
    let x = linToSrgb(Math.min(1, lin));
    x = x + k * x * (1 - x) * (2 * x - 1); // contrast S-curve, end points fixed
    x = x + (e.shadows / 100) * 0.25 * wShadow(x);
    x = x + (e.highlights / 100) * 0.25 * wHigh(x);
    x = x + (e.whites / 100) * 0.25 * wWhite(x);
    lut[v] = Math.min(255, Math.max(0, x * 255));
  }
  return lut;
}

/** Box blur of a Float32 luminance plane (two box passes ~ gaussian). */
function blurPlane(src, w, h, r) {
  const a = Float32Array.from(src);
  const b = new Float32Array(src.length);
  const k = 2 * r + 1;
  for (let pass = 0; pass < 2; pass++) {
    for (let y = 0; y < h; y++) {
      const row = y * w;
      let acc = 0;
      for (let x = -r; x <= r; x++) acc += a[row + Math.min(w - 1, Math.max(0, x))];
      for (let x = 0; x < w; x++) {
        b[row + x] = acc / k;
        acc += a[row + Math.min(w - 1, x + r + 1)] - a[row + Math.max(0, x - r)];
      }
    }
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let y = -r; y <= r; y++) acc += b[Math.min(h - 1, Math.max(0, y)) * w + x];
      for (let y = 0; y < h; y++) {
        a[y * w + x] = acc / k;
        acc += b[Math.min(h - 1, y + r + 1) * w + x] - b[Math.max(0, y - r) * w + x];
      }
    }
  }
  return a;
}

/** Weight 0-1 of hues the theme never saturates: orange / red / skin. */
function warmProtect(h) {
  if (h <= 45 || h >= 345) return 1;
  if (h < 60) return (60 - h) / 15;
  if (h > 330) return (h - 330) / 15;
  return 0;
}
function blueWeight(h) {
  if (h >= 185 && h <= 245) return 1;
  if (h > 165 && h < 185) return (h - 165) / 20;
  if (h > 245 && h < 265) return (265 - h) / 20;
  return 0;
}

/**
 * Apply the Bright Travel Diary recipe (+ the photo's auto-adjust) in place.
 * @param strength 0-1 blend with the original (the UI allows 0.7-1.0)
 */
export function applyTheme(imageData, adj, strength = 1) {
  const e = effectiveRecipe(adj);
  const d = imageData.data;
  const w = imageData.width, h = imageData.height;
  const orig = strength < 1 ? new Uint8ClampedArray(d) : null;
  const lut = toneLut(e);
  const gr = 1 + e.temp * 0.003, gb = 1 - e.temp * 0.004;
  const sat = e.saturation / 100, vib = e.vibrance / 100;
  const n = w * h;
  const Y = new Float32Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    let r = lut[Math.min(255, Math.round(d[p] * gr))];
    let g = lut[d[p + 1]];
    let b = lut[Math.round(d[p + 2] * gb)];
    // Vibrance + saturation, never on orange/red (skin, sunset gold); blues get the blue factor only.
    const [hh, s] = hsv(r, g, b);
    const y = 0.299 * r + 0.587 * g + 0.114 * b;
    const protect = warmProtect(hh);
    const bw = blueWeight(hh);
    let boost = (sat + vib * (1 - s)) * (1 - protect) * (1 - bw);
    boost = 1 + boost;
    if (bw) boost *= 1 - bw * (1 - e.blueSaturation);
    d[p] = y + (r - y) * boost;
    d[p + 1] = y + (g - y) * boost;
    d[p + 2] = y + (b - y) * boost;
    Y[i] = 0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2];
  }
  // Clarity: mid-tone local contrast (large-radius unsharp mask on luminance).
  if (e.clarity) {
    const radius = Math.max(2, Math.round(Math.min(w, h) * 0.02));
    const blur = blurPlane(Y, w, h, radius);
    const amt = (e.clarity / 100) * 0.8;
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      const t = Y[i] / 255;
      const delta = amt * (Y[i] - blur[i]) * 4 * t * (1 - t);
      d[p] += delta;
      d[p + 1] += delta;
      d[p + 2] += delta;
    }
  }
  if (orig) for (let p = 0; p < d.length; p += 4) {
    d[p] = orig[p] + (d[p] - orig[p]) * strength;
    d[p + 1] = orig[p + 1] + (d[p + 1] - orig[p + 1]) * strength;
    d[p + 2] = orig[p + 2] + (d[p + 2] - orig[p + 2]) * strength;
  }
  return imageData;
}

/**
 * Theme fit 0-1: palette match of the colourful pixels (55%), colourfulness (25%)
 * and brightness near a bright, outdoor mid-tone (20%). Below 0.4 = "low theme fit".
 */
export function themeFit(m) {
  const c = m.colors;
  if (!c) return 0.5;
  const pal = c.palette < 0 ? 0.25 : c.palette;
  const colourful = Math.min(1, c.colorful / 60);
  const bright = Math.max(0, 1 - Math.abs((m.mean ?? 128) - 135) / 120);
  return +(0.55 * pal + 0.25 * colourful + 0.2 * bright).toFixed(3);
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

/** Instagram output sizes. Feed posts are 4:5 (1080 x 1350); stories and reels 9:16. */
export const OUTPUTS = {
  post45: { label: "4x5", w: 1080, h: 1350 },
  story: { label: "9x16", w: 1080, h: 1920 },
};

// The profile grid shows a 4:5 post cropped to 3:4: 6.25% of the width is hidden, half each side.
export const GRID_SAFE = 0.75 / 0.8;

/**
 * Smart 4:5 crop. Works in normalised image coordinates.
 * keep:  the region that must never be cut (heads with hair, every face's width, and for
 *        people an estimate of the body down to the feet), or the subject for photos without people.
 * Returns { mode: "crop" | "blur", rect: {x,y,w,h} (0-1), fits, reason }.
 *  - Faces and their estimated bodies fit: the crop is centred on them (inside the 3:4 safe zone when possible).
 *  - They do not fit (group too wide, full body in a tall photo): "blur" border is recommended instead.
 */
export function planCrop(W, H, { faces = [], subject = null, category = "" } = {}) {
  const A = 4 / 5;
  const imgA = W / H;
  // Maximum 4:5 rect in normalised units.
  const cw = imgA > A ? (H * A) / W : 1;
  const ch = imgA > A ? 1 : W / A / H;
  const big = faces.filter((f) => f.box.w * f.box.h >= 0.0015);
  let hard = null, soft = null, centre;
  if (big.length) {
    let x0 = 1, y0 = 1, x1 = 0, y1 = 0, fh = 0;
    for (const f of big) {
      // Shoulders are about three face-widths wide: keep one face-width either side.
      x0 = Math.min(x0, f.box.x - f.box.w);
      x1 = Math.max(x1, f.box.x + f.box.w * 2);
      y0 = Math.min(y0, f.box.y - f.box.h * 0.6);
      y1 = Math.max(y1, f.box.y + f.box.h * 1.4);
      fh = Math.max(fh, f.box.h);
    }
    hard = { x0: Math.max(0, x0), y0: Math.max(0, y0), x1: Math.min(1, x1), y1: Math.min(1, y1) };
    // Body estimate: about 7 face-heights from the top of the head to the feet. Shoulders only for close-ups.
    const bodyBottom = Math.min(1, hard.y1 + fh * (fh > 0.22 ? 0.8 : 5.6));
    soft = { ...hard, y1: bodyBottom };
    centre = { x: (hard.x0 + hard.x1) / 2, y: (soft.y0 + soft.y1) / 2 };
  } else if (subject) {
    centre = { x: subject.cx, y: subject.cy };
    if (category === "action") hard = { x0: subject.x0, y0: subject.y0, x1: subject.x1, y1: subject.y1 };
  } else centre = { x: 0.5, y: 0.5 };

  const place = (cx, cy) => {
    const x = Math.max(0, Math.min(1 - cw, cx - cw / 2));
    const y = Math.max(0, Math.min(1 - ch, cy - ch / 2));
    return { x, y, w: cw, h: ch };
  };
  const inside = (r, b) => b.x0 >= r.x - 1e-6 && b.x1 <= r.x + r.w + 1e-6 && b.y0 >= r.y - 1e-6 && b.y1 <= r.y + r.h + 1e-6;

  let rect = place(centre.x, centre.y);
  if (!hard) return { mode: "crop", rect, fits: true, reason: "" };

  // Prefer the whole body; otherwise keep heads (top of the hard box with a small margin).
  if (soft && !inside(rect, soft)) {
    if (soft.y1 - soft.y0 <= ch && soft.x1 - soft.x0 <= cw) rect = place((soft.x0 + soft.x1) / 2, (soft.y0 + soft.y1) / 2);
  }
  if (!inside(rect, hard)) rect = place((hard.x0 + hard.x1) / 2, hard.y0 - 0.04 + ch / 2);

  const hardFits = inside(rect, hard);
  // A body that runs past the crop while the photo itself still shows it = feet/hands would be cut.
  const bodyCut = soft && !inside(rect, soft) && soft.y1 < 0.995;
  if (!hardFits) return { mode: "blur", rect, fits: false, reason: big.length > 1 ? "group too wide for 4:5" : "subject too wide for 4:5" };
  if (bodyCut) return { mode: "blur", rect, fits: false, reason: "a 4:5 crop would cut the body" };
  return { mode: "crop", rect, fits: true, reason: "" };
}

/* ---------------- full analysis of one decoded bitmap ---------------- */

/**
 * @param bitmap ImageBitmap (already EXIF-oriented)
 * @returns metrics + preview blob (THUMB_EDGE long edge, JPEG, unedited: edits are applied when shown)
 */
export async function analyzeBitmap(bitmap) {
  const W = bitmap.width, H = bitmap.height;
  const [aw, ah] = fitLongEdge(W, H, ANALYSIS_EDGE);
  const ac = drawScaled(bitmap, 0, 0, W, H, aw, ah);
  const img = ac.getContext("2d").getImageData(0, 0, aw, ah);
  const gray = toGray(img);
  const exp = exposure(gray);
  const tiles = tileSharpness(gray, aw, ah);
  const metrics = {
    width: W,
    height: H,
    sharpness: Math.round(sharpness(gray, aw, ah, 4, tiles)),
    tiles,
    mean: Math.round(exp.mean),
    darkFrac: +exp.darkFrac.toFixed(3),
    brightFrac: +exp.brightFrac.toFixed(3),
    phash: phash(gray, aw, ah),
    focal: focalPoint(gray, aw, ah),
    subject: detailRegion(tiles) || subjectBox(gray, aw, ah),
    colors: colorStats(img),
    corr: correctionParams(img, gray),
  };
  const [tw, th] = fitLongEdge(W, H, THUMB_EDGE);
  const tc = drawScaled(ac, 0, 0, aw, ah, tw, th);
  const preview = await canvasToBlob(tc, "image/jpeg", 0.85);
  return { metrics, preview };
}

/**
 * Draw one 4:5 frame (crop or border) into a new canvas of ow x oh, with the theme applied.
 * @param src ImageBitmap or canvas; job = { crop: {mode, rect}, adj, strength }
 */
export function composeFrame(src, ow, oh, job) {
  const W = src.width, H = src.height;
  const crop = job.crop || { mode: "crop", rect: null };
  const strength = job.strength ?? 1;
  const filter = job.filter !== false;
  if (crop.mode === "blur" || crop.mode === "white") {
    const out = makeCanvas(ow, oh);
    const ctx = out.getContext("2d");
    if (crop.mode === "white") {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, ow, oh);
    } else {
      // Blurred background: cover-fit, shrunk to a few dozen pixels and scaled back up.
      const s = Math.max(ow / W, oh / H);
      const bw = Math.max(1, Math.round(W * s)), bh = Math.max(1, Math.round(H * s));
      const tiny = drawScaled(src, 0, 0, W, H, Math.max(2, Math.round(bw / 40)), Math.max(2, Math.round(bh / 40)));
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(tiny, 0, 0, tiny.width, tiny.height, Math.round((ow - bw) / 2), Math.round((oh - bh) / 2), bw, bh);
      ctx.fillStyle = "rgba(255,255,255,0.12)";
      ctx.fillRect(0, 0, ow, oh);
    }
    const margin = Math.round(ow * 0.04);
    const s = Math.min((ow - 2 * margin) / W, (oh - 2 * margin) / H);
    const dw = Math.round(W * s), dh = Math.round(H * s);
    const dx = Math.round((ow - dw) / 2), dy = Math.round((oh - dh) / 2);
    const photo = drawScaled(src, 0, 0, W, H, dw, dh);
    if (crop.mode === "blur" && filter) {
      // Background and photo get the same filter.
      const bg = ctx.getImageData(0, 0, ow, oh);
      applyTheme(bg, job.adj, strength);
      ctx.putImageData(bg, 0, 0);
    }
    if (filter) {
      const pctx = photo.getContext("2d");
      const pimg = pctx.getImageData(0, 0, dw, dh);
      applyTheme(pimg, job.adj, strength);
      pctx.putImageData(pimg, 0, 0);
    }
    ctx.drawImage(photo, dx, dy);
    return out;
  }
  const r = crop.rect || planCrop(W, H).rect;
  const sx = Math.round(r.x * W), sy = Math.round(r.y * H);
  const sw = Math.max(1, Math.min(W - sx, Math.round(r.w * W))), sh = Math.max(1, Math.min(H - sy, Math.round(r.h * H)));
  const c = drawScaled(src, sx, sy, sw, sh, ow, oh);
  if (filter) {
    const ctx = c.getContext("2d");
    const img = ctx.getImageData(0, 0, ow, oh);
    applyTheme(img, job.adj, strength);
    ctx.putImageData(img, 0, 0);
  }
  return c;
}

/**
 * Render Instagram outputs from a full-resolution bitmap. The original is never modified.
 * job = { outputs: ["post45" | "story"], crop, focal, adj, strength }
 */
export async function renderOutputs(bitmap, job, quality = 0.92) {
  const blobs = {};
  for (const key of job.outputs) {
    const o = OUTPUTS[key];
    let c;
    if (key === "post45") c = composeFrame(bitmap, o.w, o.h, job);
    else {
      const r = cropRect(bitmap.width, bitmap.height, o.w, o.h, job.focal || { x: 0.5, y: 0.5 });
      c = composeFrame(bitmap, o.w, o.h, { ...job, crop: { mode: "crop", rect: { x: r.x / bitmap.width, y: r.y / bitmap.height, w: r.w / bitmap.width, h: r.h / bitmap.height } } });
    }
    blobs[key] = await canvasToBlob(c, "image/jpeg", quality);
  }
  return blobs;
}
