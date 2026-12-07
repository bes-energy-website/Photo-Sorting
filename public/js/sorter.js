// Sorting engine (all on this device): classify, score 0-100, diversity, batches of 9,
// carousels of 3, and trips. Pure functions over photo records; no network.

import { hamming, themeFit, themeAdjust, planCrop } from "./imaging/core.js";

export const CATEGORIES = {
  portrait: { label: "Portrait of her", short: "Her" },
  friends: { label: "Portrait with friends", short: "Friends" },
  landscape: { label: "Wide landscape", short: "Landscape" },
  action: { label: "Action", short: "Action" },
  closeup: { label: "Close-up / detail", short: "Close-up" },
  sunset: { label: "Sunset / silhouette", short: "Sunset" },
};

export const WEIGHTS = { sharpness: 25, focus: 20, exposure: 15, theme: 15, resolution: 10, favourite: 10, uniqueness: 5 };
export const LOW_THEME_FIT = 0.4;

const clamp01 = (v) => Math.max(0, Math.min(1, v));
const area = (b) => b.w * b.h;

/* ---------------- scene cues ---------------- */

function isSilhouette(m) {
  const c = m.colors;
  if (!c) return false;
  // Dark subject against a brighter sky/background: a dark centre or dark lower half under a bright top.
  const backlit = c.lumBorder - c.lumCentre > 45 || c.lumTop - c.lumBottom > 70;
  return m.darkFrac >= 0.22 && backlit;
}

function isSunset(m) {
  const c = m.colors;
  return Boolean(c) && c.gold + c.red >= 0.16 && c.blue < 0.25;
}

/**
 * Scene tags for the diversity pass. Two neighbours sharing any of these are "similar".
 * (blue sky, beach, dark forest, back-view silhouette, sunset, green, indoor/grey)
 */
export function sceneTags(p) {
  const m = p.metrics;
  const c = m?.colors;
  const tags = new Set();
  if (!c) return tags;
  if (isSilhouette(m)) tags.add("silhouette");
  if (isSunset(m)) tags.add("sunset");
  if (m.mean < 95 && c.green >= 0.12) tags.add("dark-forest");
  else if (m.mean < 80) tags.add("dark");
  if (c.sand >= 0.1 && c.blue >= 0.1) tags.add("beach");
  if (c.blue >= 0.25 || c.skyTop >= 0.15) tags.add("blue-sky");
  if (c.green >= 0.3) tags.add("green");
  if (c.grey >= 0.6) tags.add("grey");
  return tags;
}

/* ---------------- faces ---------------- */

function significantFaces(p) {
  const faces = (p.faces || []).filter((f) => area(f.box) >= 0.0015);
  if (!faces.length) return [];
  const biggest = Math.max(...faces.map((f) => area(f.box)));
  return faces.filter((f) => area(f.box) >= biggest * 0.25);
}

/* ---------------- classification ---------------- */

/**
 * One of: portrait | friends | landscape | action | closeup | sunset.
 * @param hasMe true when the user's own face is known (then "her" = a matched face;
 *              otherwise any clear face photo is treated as hers).
 */
export function classify(p, hasMe) {
  if (p.categoryOverride) return p.categoryOverride;
  const m = p.metrics;
  const c = m.colors || {};
  const faces = significantFaces(p);
  const largest = faces.length ? Math.max(...faces.map((f) => area(f.box))) : 0;
  const her = faces.length && (!hasMe || p.people === "me");
  const sky = Math.max(c.blue || 0, c.skyTop || 0);

  if ((isSunset(m) || isSilhouette(m)) && largest < 0.02) return "sunset";
  if (her && largest >= 0.006) return faces.length >= 2 ? "friends" : "portrait";
  if (faces.length >= 2 && largest >= 0.006) return "friends";

  const s = m.subject || { x0: 0.2, x1: 0.8, y0: 0.2, y1: 0.8 };
  const subjArea = (s.x1 - s.x0) * (s.y1 - s.y0);
  // Action: a small, compact subject against open sky or water (skydiving, parachute, boat, gondola cabin).
  if (sky >= 0.3 && subjArea < 0.2) return "action";
  // Close-up: shallow depth of field (one region far sharper than the rest) or a small subject with no sky.
  const tiles = [...(m.tiles || [])].sort((a, b) => b - a);
  const median = tiles.length ? tiles[Math.floor(tiles.length / 2)] : 0;
  const dof = median > 0 ? tiles[0] / median : 1;
  if ((dof > 8 && subjArea < 0.35) || (sky < 0.05 && subjArea < 0.12)) return "closeup";
  if (her) return "portrait"; // her face, but small: still a photo of her
  return "landscape";
}

/* ---------------- scoring ---------------- */

const log = Math.log10;

/** Normalised (0-1) parts of the score. */
export function scoreParts(p, { favourite = false, nearestHamming = 64 } = {}) {
  const m = p.metrics;
  const tiles = m.tiles || [];
  const maxTile = Math.max(1, ...tiles);
  const sharpness = clamp01((log(Math.max(1, m.sharpness)) - log(60)) / (log(1500) - log(60)));

  // Face / subject in focus: sharpness of the tile under the biggest face (or the subject centre).
  const faces = significantFaces(p);
  let fx, fy;
  if (faces.length) {
    const f = faces.reduce((a, b) => (area(a.box) >= area(b.box) ? a : b));
    fx = f.box.x + f.box.w / 2;
    fy = f.box.y + f.box.h / 2;
  } else {
    fx = m.subject?.cx ?? 0.5;
    fy = m.subject?.cy ?? 0.5;
  }
  const ti = Math.min(3, Math.floor(fy * 4)) * 4 + Math.min(3, Math.floor(fx * 4));
  const t = tiles[ti] || 0;
  const focus = tiles.length ? clamp01(0.5 * Math.min(1, t / (0.6 * maxTile)) + 0.5 * clamp01((log(Math.max(1, t)) - log(40)) / (log(1200) - log(40)))) : sharpness;

  const exposure = clamp01(1 - Math.abs(m.mean - 128) / 110 - Math.max(0, m.darkFrac - 0.15) * 1.5 - Math.max(0, m.brightFrac - 0.05) * 3);
  const theme = themeFit(m);
  const W = p.displayWidth || m.width;
  const H = W === m.width ? m.height : Math.round((W * m.height) / m.width);
  const resolution = clamp01(Math.min(W, H * 0.8) / 1080);
  const uniqueness = clamp01((nearestHamming - 8) / 16);
  return { sharpness, focus, exposure, theme, resolution, favourite: favourite ? 1 : 0, uniqueness };
}

export function totalScore(parts) {
  let s = 0;
  for (const [k, w] of Object.entries(WEIGHTS)) s += w * (parts[k] || 0);
  return Math.round(s);
}

/**
 * Classify and score every photo in `pool` (sets p.sort). Uniqueness compares each
 * photo with the others in the pool. Also prepares the filter auto-adjust and crop plan.
 */
export function sortPhotos(pool, { hasMe = false, compareWith = pool } = {}) {
  const others = compareWith.filter((q) => q.metrics);
  pool.forEach((p) => {
    let nearest = 64;
    for (const q of others) {
      if (q === p) continue;
      const d = hamming(p.metrics.phash, q.metrics.phash);
      if (d < nearest) nearest = d;
      if (nearest <= 8) break;
    }
    const category = classify(p, hasMe);
    const parts = scoreParts(p, { favourite: Boolean(p.favorite), nearestHamming: nearest });
    p.sort = {
      category,
      score: totalScore(parts),
      parts,
      tags: [...sceneTags(p)],
      themeFit: parts.theme,
      lowFit: parts.theme < LOW_THEME_FIT,
    };
    p.adjust = themeAdjust(p.metrics);
    if (!p.crop?.manual) p.crop = autoCrop(p);
  });
}

/** Smart crop plan for a photo (normalised to its oriented image). */
export function autoCrop(p) {
  const m = p.metrics;
  const plan = planCrop(m.width, m.height, { faces: p.faces || [], subject: m.subject, category: p.sort?.category });
  return { ...plan, manual: false };
}

/* ---------------- diversity ---------------- */

const DIVERSITY_TAGS = new Set(["blue-sky", "beach", "dark-forest", "silhouette", "sunset", "dark", "grey"]);

/** How similar two photos are as grid neighbours: shared scene tags, +3 for near-identical frames. */
export function similarity(a, b) {
  if (!a || !b) return 0;
  const tb = new Set(b.sort?.tags || []);
  let n = (a.sort?.tags || []).filter((t) => DIVERSITY_TAGS.has(t) && tb.has(t)).length;
  if (hamming(a.metrics.phash, b.metrics.phash) < 16) n += 3;
  return n;
}

/** True when two photos are too similar to sit next to each other in the grid. */
export function tooSimilar(a, b) {
  return similarity(a, b) > 0;
}

/* ---------------- grid: batches of 9, carousels (rows) of 3 ---------------- */

// Slot types per row: P = portrait of her, L = wide landscape, D = close-up or action.
// Rows rotate the order so the same type never stacks in one column.
const ROW_PATTERNS = [
  ["P", "L", "D"],
  ["L", "D", "P"],
  ["D", "P", "L"],
];
const SLOT_TIERS = {
  P: [["portrait"], ["friends"]],
  L: [["landscape"], ["sunset"]],
  D: [["closeup", "action"], ["sunset"]],
};

export const slotType = (index) => ROW_PATTERNS[Math.floor(index / 3) % 3][index % 3];

/**
 * Fill a grid. `order` is the current grid (array of photo keys or null, display order:
 * batch by batch, each batch top-left to bottom-right); pinned keys stay where they are.
 * @returns new order (length batches * 9, may contain null if the pool runs out)
 */
export function fillGrid(pool, { batches, order = [], pinned = new Set(), byKey }) {
  const size = batches * 9;
  const grid = new Array(size).fill(null);
  const used = new Set();
  // Keep pinned photos (manual placement always wins).
  order.forEach((k, i) => {
    if (k && pinned.has(k) && i < size && byKey.get(k)) {
      grid[i] = k;
      used.add(k);
    }
  });
  const ranked = [...pool].sort((a, b) => b.sort.score - a.sort.score);
  const get = (i) => (i >= 0 && grid[i] ? byKey.get(grid[i]) : null);
  const neighbours = (i) => {
    const col = i % 3;
    const out = [];
    if (col > 0) out.push(get(i - 1));
    if (col < 2) out.push(get(i + 1));
    if (i % 9 >= 3) out.push(get(i - 3)); // above, same batch
    if (i % 9 < 6) out.push(get(i + 3)); // below, same batch
    if (col === 0) out.push(get(i - 1)); // previous photo in posting sequence
    return out.filter(Boolean);
  };
  const ok = (p, i) => neighbours(i).every((n) => !tooSimilar(p, n));

  for (let i = 0; i < size; i++) {
    if (grid[i]) continue;
    const tiers = SLOT_TIERS[slotType(i)];
    let pick = null;
    // 1) right type and different from neighbours, 2) any type but different, 3) fewest similar neighbours.
    for (const cats of tiers) {
      pick = ranked.find((p) => !used.has(p.key) && cats.includes(p.sort.category) && ok(p, i));
      if (pick) break;
    }
    if (!pick) pick = ranked.find((p) => !used.has(p.key) && ok(p, i));
    if (!pick) {
      // Nothing is different enough: take the photo with the fewest similar neighbours
      // (right type first, then score). The review screen flags it.
      const wanted = new Set(tiers.flat());
      let best = null, bestKey = null;
      for (const p of ranked) {
        if (used.has(p.key)) continue;
        const k = [neighbours(i).reduce((sum, n) => sum + similarity(p, n), 0), wanted.has(p.sort.category) ? 0 : 1, -p.sort.score];
        if (!bestKey || k[0] < bestKey[0] || (k[0] === bestKey[0] && (k[1] < bestKey[1] || (k[1] === bestKey[1] && k[2] < bestKey[2])))) {
          best = p;
          bestKey = k;
        }
      }
      pick = best;
    }
    if (!pick) break;
    grid[i] = pick.key;
    used.add(pick.key);
  }
  return grid;
}

/** Problems in a filled grid, for the review screen (similar neighbours, missing row types). */
export function gridWarnings(order, byKey) {
  const warn = new Map(); // key -> text
  for (let i = 0; i < order.length; i++) {
    const p = order[i] && byKey.get(order[i]);
    if (!p) continue;
    const right = i % 3 < 2 && order[i + 1] ? byKey.get(order[i + 1]) : null;
    const below = i % 9 < 6 && order[i + 3] ? byKey.get(order[i + 3]) : null;
    if (tooSimilar(p, right) || tooSimilar(p, below)) warn.set(p.key, "Similar to a neighbour");
  }
  return warn;
}

/* ---------------- trips ---------------- */

const TRIP_GAP_MS = 36 * 3600 * 1000;
const TRIP_KM = 150;

function km(a, b) {
  const R = 6371, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

/** Rough country from GPS, offline (no geocoding service). */
export function regionOf(gps) {
  if (!gps) return "";
  const { lat, lon } = gps;
  if (lat >= 20.5 && lat <= 26.8 && lon >= 88 && lon <= 92.8) return "Bangladesh";
  if (lat >= 41.6 && lat <= 83.2 && lon >= -141.1 && lon <= -52.5) {
    if (lat < 49 && lon > -95 && lon < -67 && !(lat > 45 && lon > -80)) return "USA";
    return "Canada";
  }
  if (lat >= 24.5 && lat <= 49.5 && lon >= -125 && lon <= -66.9) return "USA";
  return `${lat.toFixed(1)}, ${lon.toFixed(1)}`;
}

/**
 * Group photos into trips: a new trip starts after a gap of more than 36 hours, or when
 * consecutive photos with GPS are more than 150 km apart. Undated photos form one group.
 */
export function buildTrips(photos) {
  const dated = photos.filter((p) => p.date).sort((a, b) => a.date - b.date);
  const trips = [];
  let cur = null, lastGps = null;
  for (const p of dated) {
    const gapBreak = cur && p.date - cur.end > TRIP_GAP_MS;
    const gpsBreak = cur && p.gps && lastGps && km(p.gps, lastGps) > TRIP_KM;
    if (!cur || gapBreak || gpsBreak) {
      cur = { id: `t${p.date.getTime()}`, start: p.date, end: p.date, keys: [], regions: new Map() };
      trips.push(cur);
    }
    cur.end = p.date;
    cur.keys.push(p.key);
    if (p.gps) {
      lastGps = p.gps;
      const r = regionOf(p.gps);
      cur.regions.set(r, (cur.regions.get(r) || 0) + 1);
    }
  }
  const undated = photos.filter((p) => !p.date);
  if (undated.length) trips.push({ id: "undated", start: null, end: null, keys: undated.map((p) => p.key), regions: new Map() });
  for (const t of trips) {
    t.region = [...t.regions.entries()].sort((a, b) => b[1] - a[1]).map(([r]) => r).slice(0, 2).join(" · ");
  }
  return trips.reverse(); // newest first
}

export function tripLabel(t) {
  if (!t.start) return "Undated photos";
  const fmt = (d, opts) => d.toLocaleDateString(undefined, opts);
  const sameDay = t.start.toDateString() === t.end.toDateString();
  const sameYear = t.start.getFullYear() === t.end.getFullYear();
  const range = sameDay
    ? fmt(t.start, { day: "numeric", month: "short", year: "numeric" })
    : `${fmt(t.start, { day: "numeric", month: "short", ...(sameYear ? {} : { year: "numeric" }) })} – ${fmt(t.end, { day: "numeric", month: "short", year: "numeric" })}`;
  return t.region ? `${range} · ${t.region}` : range;
}
