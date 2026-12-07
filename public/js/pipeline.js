// The processing pipeline and the app's photo state. Everything runs on this device.
//
//   addPhotos()  ->  organize()        ->  sortCandidates()  ->  assignFormats()
//   import          dates, range,          classify + score      grid batches of 9 (posts),
//                   analysis, quality      0-100 (sorter.js)     stories / reels per month
//                   filters, dedupe

import { analyze } from "./imaging/analyzer.js";
import { readExif } from "./dates.js";
import { freeFilterReason, markDuplicates, cameraRuleSources } from "./filters.js";
import { dateRange, effectiveCounts } from "./settings.js";
import { runPool, groupKeyFor, isoDay } from "./util.js";
import { sortPhotos, fillGrid, buildTrips } from "./sorter.js";

export const state = {
  photos: [], // all imported photo records
  byKey: new Map(),
  reels: new Map(), // reelId -> { id, group }
  // Instagram grid: batches of 9 (3 carousels of 3). order = photo keys in display order.
  grid: { order: [], batches: 4, pinned: new Set() },
  trips: [],
  tripScope: "all",
  sources: { device: 0, takeout: 0, google: 0 },
  organized: false,
  scored: false,
  // People (on-device face matching)
  facesScanned: false,
  faceClusters: [],
  meDescriptors: [],
};

/** Is this photo in the people categories the user chose? Unscanned photos always count. */
export function inScope(p, s) {
  if (!p.people) return true;
  if (p.people === "me") return s.useMe;
  if (p.people === "none") return s.useNoPeople;
  // Her face has not been picked: every photo with people counts as "with me" until she does.
  if (!state.meDescriptors.length) return s.useMe || s.useOthers;
  return s.useOthers;
}

let keySeq = 0;

export function addPhotos(list) {
  let added = 0;
  for (const p of list) {
    p.key = `k${++keySeq}`;
    p.status = "new";
    state.photos.push(p);
    state.byKey.set(p.key, p);
    state.sources[p.source] = (state.sources[p.source] || 0) + 1;
    added++;
  }
  state.organized = false;
  return added;
}

export function clearAll() {
  for (const p of state.photos) if (p.thumbUrl) URL.revokeObjectURL(p.thumbUrl);
  state.photos = [];
  state.byKey.clear();
  state.reels.clear();
  state.grid = { order: [], batches: state.grid.batches, pinned: new Set() };
  state.trips = [];
  state.tripScope = "all";
  state.sources = { device: 0, takeout: 0, google: 0 };
  state.organized = false;
  state.scored = false;
  state.facesScanned = false;
  state.faceClusters = [];
}

/* ------------------------------------------------------------------ */
/* Step: dates, range, analysis, free filters, duplicates             */
/* ------------------------------------------------------------------ */

export async function organize(settings, { onPhase, onProgress, signal } = {}) {
  const { from, to } = dateRange(settings);

  onPhase?.("dates", "Sorting by date");
  for (const p of state.photos) {
    p.group = groupKeyFor(p.date);
    const inRange = p.date ? p.date >= from && p.date <= to : settings.includeUnsorted;
    if (!inRange) {
      p.status = "out-of-range";
    } else if (p.status === "out-of-range" || p.status === "new") {
      p.status = p.metrics ? "analysed" : "pending";
    }
  }

  // Analyse photos that have not been analysed yet.
  const todo = state.photos.filter((p) => p.status === "pending");
  onPhase?.("analyse", `Checking ${todo.length} photos (sharpness, exposure, duplicates)`);
  await runPool(
    todo,
    4,
    async (p) => {
      try {
        const blob = await p.getAnalysisBlob();
        if (!p.metaChecked) {
          const ex = await readExif(blob);
          p.camera = ex.make || ex.model ? { make: ex.make, model: ex.model } : null;
          p.hasExifDate = Boolean(ex.date);
          p.exifHour = ex.date ? ex.date.getHours() : null;
          if (!p.gps) p.gps = ex.gps;
          p.metaChecked = true;
        }
        const res = await analyze(blob, { name: p.name, type: p.type });
        if (!res.ok) {
          p.status = "rejected";
          p.rejectReason = "unsupported";
          return;
        }
        if (res.converted) {
          const converted = res.converted;
          p.getBlob = async () => converted; // HEIC converted once, reused for export
        }
        p.metrics = res.metrics;
        p.previewBlob = res.preview;
        p.thumbUrl = URL.createObjectURL(res.preview);
        p.displayWidth = orientedWidth(p);
        p.status = "analysed";
      } catch (err) {
        console.warn("analysis failed", p.name, err);
        p.status = "rejected";
        p.rejectReason = "unsupported";
      }
    },
    { onProgress, signal }
  );

  // Free filters (re-evaluated every run so threshold changes apply).
  onPhase?.("filters", "Removing screenshots, blurry, dark and small photos");
  const analysed = state.photos.filter((p) => p.metrics && p.status !== "out-of-range");
  const cameraSources = cameraRuleSources(analysed);
  const groups = new Map();
  for (const p of analysed) {
    if (p.rejectReason === "unsupported") continue;
    const reason = freeFilterReason(p, settings, cameraSources);
    p.duplicateOf = undefined;
    if (reason) {
      p.status = "rejected";
      p.rejectReason = reason;
    } else {
      p.status = "candidate";
      p.rejectReason = undefined;
      if (!groups.has(p.group)) groups.set(p.group, []);
      groups.get(p.group).push(p);
    }
  }
  onPhase?.("dedupe", "Removing duplicates and near-duplicates");
  markDuplicates(groups, settings.dupDistance);

  state.trips = buildTrips(state.photos.filter((p) => p.status === "candidate"));
  if (state.tripScope !== "all" && !state.trips.some((t) => t.id === state.tripScope)) state.tripScope = "all";
  state.organized = true;
  return summary();
}

function orientedWidth(p) {
  const m = p.metrics;
  if (p.source === "google" && p.origWidth && p.origHeight) {
    // Google reports original dimensions; match them to the decoded orientation.
    const decodedPortrait = m.height > m.width;
    const metaPortrait = p.origHeight > p.origWidth;
    return decodedPortrait === metaPortrait ? p.origWidth : p.origHeight;
  }
  return m.width;
}

/* ------------------------------------------------------------------ */
/* Step: classify + score (on device, sorter.js)                       */
/* ------------------------------------------------------------------ */

/** Photos the grid may use: good, in the chosen people scope and trip, not removed by hand. */
export function gridPool(settings) {
  const trip = state.tripScope === "all" ? null : state.trips.find((t) => t.id === state.tripScope);
  const scope = trip ? new Set(trip.keys) : null;
  return state.photos.filter((p) => p.status === "candidate" && p.sort && !p.gridRemoved && inScope(p, settings) && (!scope || scope.has(p.key)));
}

/** Classify and score every good photo (cheap: metrics and faces are already known). */
export function sortCandidates() {
  const pool = state.photos.filter((p) => p.status === "candidate" && p.metrics);
  sortPhotos(pool, { hasMe: state.meDescriptors.length > 0 });
  state.scored = true;
}

/* ------------------------------------------------------------------ */
/* Grid: batches of 9, carousels of 3, manual edits always win         */
/* ------------------------------------------------------------------ */

function syncPostFormats() {
  const inGrid = new Set(state.grid.order.filter(Boolean));
  for (const p of state.photos) {
    if (inGrid.has(p.key)) {
      p.format = "post";
      p.reelId = null;
    } else if (p.format === "post") p.format = null;
  }
}

/** (Re)fill the grid. resort=true drops manual pins and re-sorts everything. */
export function buildGrid(settings, { resort = false } = {}) {
  const g = state.grid;
  const pool = gridPool(settings);
  if (resort) {
    g.pinned = new Set();
    // No empty batches: as many as planned, but not more than the photos can fill.
    g.batches = Math.max(1, Math.min(settings.gridBatches || g.batches, Math.ceil(pool.length / 9)));
  }
  const allowed = new Set(pool.map((p) => p.key));
  // Pinned photos that are no longer allowed (scope changed) are released.
  for (const k of [...g.pinned]) if (!allowed.has(k)) g.pinned.delete(k);
  g.order = settings.makePosts ? fillGrid(pool, { batches: g.batches, order: g.order, pinned: g.pinned, byKey: state.byKey }) : [];
  syncPostFormats();
}

export function gridPhotos() {
  return state.grid.order.map((k) => (k ? state.byKey.get(k) : null));
}

/** Swap two grid positions (drag and drop). Both photos are pinned where she put them. */
export function gridSwap(i, j) {
  const o = state.grid.order;
  if (i === j || i < 0 || j < 0 || i >= o.length || j >= o.length) return;
  [o[i], o[j]] = [o[j], o[i]];
  for (const k of [o[i], o[j]]) if (k) state.grid.pinned.add(k);
}

/** Move a photo to the start of the next batch (adds a batch if needed). */
export function gridToNextBatch(i, settings) {
  const g = state.grid;
  const key = g.order[i];
  if (!key) return;
  const nextStart = (Math.floor(i / 9) + 1) * 9;
  if (nextStart >= g.order.length) {
    g.batches++;
    g.order.push(...new Array(9).fill(null));
  }
  g.order.splice(i, 1);
  g.order.splice(nextStart, 0, key); // after the removal this index is the first slot of the next batch
  g.order.length = g.batches * 9;
  g.pinned.add(key);
  // Everything she has placed so far stays; the gap is refilled.
  for (const k of g.order) if (k) g.pinned.add(k);
  buildGrid(settings);
}

/** Remove a photo from the grid; its slot is refilled with the next best photo that fits. */
export function gridRemove(i, settings) {
  const g = state.grid;
  const key = g.order[i];
  if (!key) return;
  const p = state.byKey.get(key);
  p.gridRemoved = true;
  g.pinned.delete(key);
  for (const k of g.order) if (k && k !== key) g.pinned.add(k);
  g.order[i] = null;
  buildGrid(settings);
}

/** Put a photo into the grid: first empty slot, or a new batch. */
export function gridInsert(p, settings, at = -1) {
  const g = state.grid;
  p.gridRemoved = false;
  let i = at >= 0 ? at : g.order.indexOf(null);
  if (i < 0) {
    i = g.order.length;
    g.batches++;
    g.order.push(...new Array(9).fill(null));
  }
  const out = g.order[i];
  if (out) {
    state.byKey.get(out).gridRemoved = true;
    g.pinned.delete(out);
  }
  g.order[i] = p.key;
  for (const k of g.order) if (k) g.pinned.add(k);
  buildGrid(settings);
}

export function gridAddBatch(settings) {
  state.grid.batches++;
  for (const k of state.grid.order) if (k) state.grid.pinned.add(k);
  buildGrid(settings);
}

/* ------------------------------------------------------------------ */
/* Step: posts / stories / reels per month                            */
/* ------------------------------------------------------------------ */

const isPortrait = (p) => p.metrics.height / p.metrics.width >= 1.15;
const isLandscape = (p) => p.metrics.width / p.metrics.height >= 1.15;
const rank = (p) => (p.sort?.score ?? 0) + Math.min(p.metrics.sharpness, 3000) / 100000;
// Stories and reels are 9:16: vertical photos lose far less in the crop.
const verticalRank = (p) => rank(p) + (isPortrait(p) ? 1.5 : 0) - (isLandscape(p) ? 1.5 : 0);

export function groupsInOrder() {
  const keys = new Set();
  for (const p of state.photos) if (p.status !== "out-of-range" && p.group && p.metrics) keys.add(p.group);
  return [...keys].sort((a, b) => (a === "unsorted" ? 1 : b === "unsorted" ? -1 : b.localeCompare(a)));
}

export function photosInGroup(group) {
  return state.photos.filter((p) => p.group === group && p.status !== "out-of-range" && p.metrics);
}

/**
 * Feed posts come from the grid (batches of 9). Stories and reels are then picked per
 * month from what is left. Photos placed or removed by hand keep their choice.
 */
export function assignFormats(settings, { resort = false } = {}) {
  buildGrid(settings, { resort });
  const previousReels = state.reels;
  state.reels = new Map();
  for (const group of groupsInOrder()) assignGroup(group, settings, previousReels);
}

function assignGroup(group, settings, previousReels) {
  const c = effectiveCounts(settings);
  const s = { postsPerMonth: c.posts, storiesPerMonth: c.stories, reelsPerMonth: c.reels, reelFrames: c.reelFrames };
  const all = photosInGroup(group);
  for (const p of all) {
    if (!p.locked && p.format !== "post") {
      p.format = null;
      p.reelId = null;
    }
  }
  const locked = all.filter((p) => p.locked && p.format && p.format !== "post");
  const pool = all
    .filter((p) => !p.format && !p.locked && !p.userRemoved && p.status === "candidate" && p.sort && inScope(p, settings))
    .sort((a, b) => rank(b) - rank(a));
  const take = (list, n) => {
    const picked = list.slice(0, Math.max(0, n));
    for (const p of picked) pool.splice(pool.indexOf(p), 1);
    return picked;
  };

  // Stories: best remaining, vertical preferred.
  pool.sort((a, b) => verticalRank(b) - verticalRank(a));
  const storySlots = s.storiesPerMonth - locked.filter((p) => p.format === "story").length;
  for (const p of take(pool, storySlots)) p.format = "story";

  // Reels: keep reels the user built by hand, then fill new ones (min 3 frames each).
  const reelIds = [];
  for (const p of locked.filter((x) => x.format === "reel")) {
    if (!reelIds.includes(p.reelId)) reelIds.push(p.reelId);
  }
  for (const id of reelIds) {
    const existing = all.filter((p) => p.reelId === id).length;
    for (const p of take(pool, s.reelFrames - existing)) {
      p.format = "reel";
      p.reelId = id;
    }
  }
  let n = 1;
  while (reelIds.length < s.reelsPerMonth && pool.length >= 3) {
    let id;
    do id = `${group}-reel${n++}`;
    while (reelIds.includes(id));
    reelIds.push(id);
    for (const p of take(pool, s.reelFrames)) {
      p.format = "reel";
      p.reelId = id;
    }
  }
  for (const id of reelIds) {
    const prev = previousReels.get(id);
    state.reels.set(id, { id, group });
  }
}

export function selected(group, format) {
  return photosInGroup(group)
    .filter((p) => p.format === format)
    .sort((a, b) => (format === "reel" ? (a.date || 0) - (b.date || 0) : rank(b) - rank(a)));
}

export function reelFrames(reelId) {
  return state.photos.filter((p) => p.reelId === reelId && p.format === "reel").sort((a, b) => (a.date || 0) - (b.date || 0));
}

/** Candidates the user can swap in: same month, not already used. Filter-passed first. */
export function swapCandidates(group) {
  return photosInGroup(group)
    .filter((p) => !p.format)
    .sort((a, b) => {
      const pa = a.status === "candidate" ? 1 : 0;
      const pb = b.status === "candidate" ? 1 : 0;
      return pb - pa || rank(b) - rank(a);
    });
}

export function removeFromSelection(p, settings) {
  if (p.format === "post") return gridRemove(state.grid.order.indexOf(p.key), settings);
  const reelId = p.reelId;
  p.format = null;
  p.reelId = null;
  p.locked = true;
  p.userRemoved = true;
  if (reelId && reelFrames(reelId).length === 0) state.reels.delete(reelId);
}

export function placeInto(p, format, reelId = null, settings = null) {
  if (format === "post") {
    p.locked = false;
    p.userRemoved = false;
    return gridInsert(p, settings);
  }
  p.format = format;
  p.reelId = format === "reel" ? reelId : null;
  p.locked = true;
  p.userRemoved = false;
}

/** Replace `out` with `incoming`, keeping the slot (format / reel). */
export function swap(out, incoming, settings) {
  const format = out.format;
  const reelId = out.reelId;
  if (format === "post") return gridInsert(incoming, settings, state.grid.order.indexOf(out.key));
  removeFromSelection(out, settings);
  placeInto(incoming, format, reelId, settings);
  if (reelId && !state.reels.has(reelId)) state.reels.set(reelId, { id: reelId, group: out.group });
}

export function changeFormat(p, format, settings) {
  if (format === p.format) return;
  if (p.format === "post") {
    const i = state.grid.order.indexOf(p.key);
    state.grid.order[i] = null;
    state.grid.pinned.delete(p.key);
    p.format = null;
    buildGrid(settings);
  }
  const oldReel = p.reelId;
  let reelId = null;
  if (format === "reel") {
    reelId = [...state.reels.values()].find((r) => r.group === p.group)?.id || `${p.group}-reel1`;
    if (!state.reels.has(reelId)) state.reels.set(reelId, { id: reelId, group: p.group });
  }
  placeInto(p, format, reelId, settings);
  if (oldReel && reelFrames(oldReel).length === 0) state.reels.delete(oldReel);
}

/* ------------------------------------------------------------------ */
/* Summary                                                             */
/* ------------------------------------------------------------------ */

export function summary() {
  const s = { total: state.photos.length, outOfRange: 0, analysed: 0, candidates: 0, rejected: {}, unsorted: 0 };
  for (const p of state.photos) {
    if (p.status === "out-of-range") s.outOfRange++;
    else {
      if (p.group === "unsorted") s.unsorted++;
      if (p.metrics) s.analysed++;
      if (p.status === "candidate") s.candidates++;
      if (p.status === "rejected") s.rejected[p.rejectReason] = (s.rejected[p.rejectReason] || 0) + 1;
    }
  }
  return s;
}

export function fileStem(p) {
  const stem = String(p.name || "photo").replace(/\.[^.]+$/, "").replace(/[^\w\-]+/g, "_").slice(0, 50);
  return `${isoDay(p.date)}_${stem}`;
}
