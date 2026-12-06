// The processing pipeline and the app's photo state.
//
//   addPhotos()  ->  organize()  ->  score()  ->  assignFormats()  ->  captions
//   import          dates, range,     Claude        posts / stories /      Claude
//                   analysis, free    scoring       reels per month
//                   filters, dedupe

import { analyze } from "./imaging/analyzer.js";
import { readExif } from "./dates.js";
import { freeFilterReason, markDuplicates, cameraRuleSources } from "./filters.js";
import { dateRange, effectiveCounts } from "./settings.js";
import { api, getServerConfig } from "./api.js";
import { getMany, put } from "./store.js";
import { runPool, chunk, withRetry, blobToBase64, groupKeyFor, isoDay, MONTHS } from "./util.js";

export const state = {
  photos: [], // all imported photo records
  byKey: new Map(),
  reels: new Map(), // reelId -> { id, group, caption }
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

  // AI exclusions from an earlier run still apply.
  for (const p of analysed) {
    if (p.status === "candidate" && p.ai?.exclude) {
      p.status = "rejected";
      p.rejectReason = `ai-${p.ai.excludeReason}`;
    }
  }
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
/* Step: AI scoring                                                    */
/* ------------------------------------------------------------------ */

const SCORE_BATCH = 6;

export function photosNeedingScore(s) {
  return state.photos.filter((p) => p.status === "candidate" && !p.ai && (!s || inScope(p, s)));
}

/** Apply cached scores (IndexedDB) and return the photos that still need Claude. */
export async function applyCachedScores(s) {
  const need = photosNeedingScore();
  const cached = await getMany("scores", [...new Set(need.map((p) => p.metrics.phash))]);
  // Scores are only reused from the same AI provider (Cloudflare AI scores are redone once Claude is set up).
  const provider = (await getServerConfig().catch(() => ({}))).aiProvider || null;
  for (const p of need) {
    const hit = cached.get(p.metrics.phash);
    if (hit && (!provider || (hit.provider || "claude") === provider)) applyScore(p, hit);
  }
  return photosNeedingScore(s);
}

function applyScore(p, s) {
  p.ai = s;
  if (s.exclude) {
    p.status = "rejected";
    p.rejectReason = `ai-${s.excludeReason || "other"}`;
  }
}

export async function score(settings, { onProgress, signal } = {}) {
  const need = await applyCachedScores(settings);
  // One request per unique image hash.
  const byHash = new Map();
  for (const p of need) {
    const h = p.metrics.phash;
    if (!byHash.has(h)) byHash.set(h, []);
    byHash.get(h).push(p);
  }
  const hashes = [...byHash.keys()];
  const batches = chunk(hashes, SCORE_BATCH);
  let done = 0;
  const failures = [];

  await runPool(
    batches,
    3,
    async (batch) => {
      try {
        const photos = await Promise.all(
          batch.map(async (h) => ({ id: `p${h}`, image: await blobToBase64(byHash.get(h)[0].previewBlob) }))
        );
        const res = await withRetry(() => api("/api/score", { method: "POST", body: { photos }, signal }), { signal });
        for (const h of batch) {
          const s = res.results?.[`p${h}`];
          if (!s) {
            failures.push(h);
            continue;
          }
          const clean = { ...s };
          delete clean.cached;
          await put("scores", h, clean);
          for (const p of byHash.get(h)) applyScore(p, clean);
        }
      } catch (err) {
        if (err.name === "AbortError") throw err;
        console.warn("score batch failed", err);
        failures.push(...batch);
        if (err.status === 401 || err.status === 500) throw err; // configuration problem – stop
      } finally {
        done += batch.length;
        onProgress?.(done, hashes.length);
      }
    },
    { signal }
  );
  state.scored = true;
  return { scored: hashes.length - failures.length, failed: failures.length };
}

/* ------------------------------------------------------------------ */
/* Step: posts / stories / reels per month                            */
/* ------------------------------------------------------------------ */

const isPortrait = (p) => p.metrics.height / p.metrics.width >= 1.15;
const isLandscape = (p) => p.metrics.width / p.metrics.height >= 1.15;
const rank = (p) => (p.ai?.score ?? 0) + Math.min(p.metrics.sharpness, 3000) / 100000;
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
 * (Re)assign formats in every group. Photos the user placed or removed by hand keep
 * their choice; everything else is re-filled from the best remaining candidates.
 */
export function assignFormats(settings) {
  const previousReels = state.reels;
  state.reels = new Map();
  for (const group of groupsInOrder()) assignGroup(group, settings, previousReels);
}

function assignGroup(group, settings, previousReels) {
  const c = effectiveCounts(settings);
  const s = { postsPerMonth: c.posts, storiesPerMonth: c.stories, reelsPerMonth: c.reels, reelFrames: c.reelFrames };
  const all = photosInGroup(group);
  for (const p of all) {
    if (!p.locked) {
      p.format = null;
      p.reelId = null;
    }
  }
  const locked = all.filter((p) => p.locked && p.format);
  const pool = all
    .filter((p) => !p.locked && !p.userRemoved && p.status === "candidate" && p.ai && !p.ai.exclude && inScope(p, settings))
    .sort((a, b) => rank(b) - rank(a));
  const take = (list, n) => {
    const picked = list.slice(0, Math.max(0, n));
    for (const p of picked) pool.splice(pool.indexOf(p), 1);
    return picked;
  };

  // Posts: the best photos overall.
  const postSlots = s.postsPerMonth - locked.filter((p) => p.format === "post").length;
  for (const p of take(pool, postSlots)) p.format = "post";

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
    state.reels.set(id, { id, group, caption: prev?.caption || null });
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

export function removeFromSelection(p) {
  const reelId = p.reelId;
  p.format = null;
  p.reelId = null;
  p.locked = true;
  p.userRemoved = true;
  if (reelId && reelFrames(reelId).length === 0) state.reels.delete(reelId);
}

export function placeInto(p, format, reelId = null) {
  p.format = format;
  p.reelId = format === "reel" ? reelId : null;
  p.locked = true;
  p.userRemoved = false;
}

/** Replace `out` with `incoming`, keeping the slot (format / reel). */
export function swap(out, incoming) {
  const format = out.format;
  const reelId = out.reelId;
  removeFromSelection(out);
  placeInto(incoming, format, reelId);
  if (reelId && !state.reels.has(reelId)) state.reels.set(reelId, { id: reelId, group: out.group, caption: null });
}

export function changeFormat(p, format) {
  if (format === p.format) return;
  const oldReel = p.reelId;
  let reelId = null;
  if (format === "reel") {
    reelId = [...state.reels.values()].find((r) => r.group === p.group)?.id || `${p.group}-reel1`;
    if (!state.reels.has(reelId)) state.reels.set(reelId, { id: reelId, group: p.group, caption: null });
  }
  placeInto(p, format, reelId);
  if (oldReel && reelFrames(oldReel).length === 0) state.reels.delete(oldReel);
}

/* ------------------------------------------------------------------ */
/* Captions                                                            */
/* ------------------------------------------------------------------ */

function captionDate(p) {
  if (!p.date) return "";
  return `${MONTHS[p.date.getMonth()]} ${p.date.getFullYear()}`;
}

function styleFrom(s) {
  return {
    tone: s.tone,
    language: s.language,
    hashtagCount: s.hashtagCount,
    alwaysHashtags: s.alwaysHashtags,
    emoji: s.emoji,
    accountNote: s.accountNote,
  };
}

/** Load captions saved in earlier sessions for these photos. */
export async function restoreCaptions() {
  const need = state.photos.filter((p) => (p.format === "post" || p.format === "story") && !p.caption);
  const keys = need.map((p) => `${p.format}:${p.metrics.phash}`);
  const got = await getMany("captions", keys);
  for (const p of need) {
    const c = got.get(`${p.format}:${p.metrics.phash}`);
    if (c) p.caption = c;
  }
  for (const r of state.reels.values()) {
    if (r.caption) continue;
    const c = (await getMany("captions", [reelCacheKey(r.id)])).get(reelCacheKey(r.id));
    if (c) r.caption = c;
  }
}

function reelCacheKey(reelId) {
  return `reel:${reelFrames(reelId).map((p) => p.metrics.phash).join(".")}`;
}

export async function saveCaption(p) {
  if (p.caption && p.metrics) await put("captions", `${p.format}:${p.metrics.phash}`, p.caption);
}

export async function saveReelCaption(reel) {
  if (reel.caption) await put("captions", reelCacheKey(reel.id), reel.caption);
}

/**
 * Generate captions.
 * @param photos post/story photos to caption
 * @param reels reel records to caption
 */
export async function generateCaptions({ photos = [], reels = [], regenerate = false }, settings, { onProgress, signal } = {}) {
  const style = styleFrom(settings);
  const jobs = [];
  for (const kind of ["post", "story"]) {
    const list = photos.filter((p) => p.format === kind && (regenerate || !p.caption));
    for (const batch of chunk(list, 4)) jobs.push({ kind, batch });
  }
  for (const r of reels) if (regenerate || !r.caption) jobs.push({ kind: "reel", reel: r });
  let done = 0;
  const errors = [];

  await runPool(
    jobs,
    2,
    async (job) => {
      try {
        if (job.kind === "reel") {
          const frames = reelFrames(job.reel.id).slice(0, 10);
          if (!frames.length) return;
          const photosBody = await Promise.all(
            frames.map(async (p, i) => ({ id: `f${i + 1}`, image: await blobToBase64(p.previewBlob), date: captionDate(p) }))
          );
          const res = await withRetry(
            () =>
              api("/api/caption", {
                method: "POST",
                body: { kind: "reel", reelId: "reel", photos: photosBody, style, previous: regenerate ? job.reel.caption?.caption : undefined },
                signal,
              }),
            { signal }
          );
          const c = res.results?.reel;
          if (c) {
            job.reel.caption = c;
            await saveReelCaption(job.reel);
          }
        } else {
          const body = await Promise.all(
            job.batch.map(async (p) => ({
              id: p.key,
              image: await blobToBase64(p.previewBlob),
              date: captionDate(p),
              previous: regenerate ? p.caption?.caption : undefined,
            }))
          );
          const res = await withRetry(() => api("/api/caption", { method: "POST", body: { kind: job.kind, photos: body, style }, signal }), { signal });
          for (const p of job.batch) {
            const c = res.results?.[p.key];
            if (c) {
              p.caption = c;
              await saveCaption(p);
            }
          }
        }
      } catch (err) {
        if (err.name === "AbortError") throw err;
        errors.push(err);
      } finally {
        done++;
        onProgress?.(done, jobs.length);
      }
    },
    { signal }
  );
  if (errors.length) throw errors[0];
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
