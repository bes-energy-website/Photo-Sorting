// Export: render the edited Instagram files (originals are never changed) and save them
//  - Grid batches (for Muse):  Batch 01 / Carousel 1 / 01-…jpg, 02-…, 03-…  + theme.json
//  - By month:                 <Year>/<MM - Month>/Posts | Stories | Reels/<Reel n>/
// either straight into a folder (File System Access API, desktop Chrome/Edge)
// or as a single .zip (every browser, including iOS Safari).

import { ZipWriter, BlobWriter, BlobReader, TextReader, configure } from "../vendor/zip.min.js";
import { render } from "./imaging/analyzer.js";
import { THEME, effectiveRecipe } from "./imaging/core.js";
import { state, groupsInOrder, selected, reelFrames, fileStem, gridPhotos } from "./pipeline.js";
import { CATEGORIES, WEIGHTS, sceneLabel } from "./sorter.js";
import { ensureEdit } from "./feed.js";
import { groupFolder, groupLabel, runPool, isoDay } from "./util.js";

configure({ useWebWorkers: false });

export const canSaveToFolder = () => typeof window.showDirectoryPicker === "function";

// Filter strength chosen on the review screen (0.7-1.0).
let filterStrength = 1;
export function setFilterStrength(v) {
  filterStrength = Math.min(1, Math.max(0.7, Number(v) || 1));
}
export const getFilterStrength = () => filterStrength;

const pad2 = (n) => String(n).padStart(2, "0");

function jobFor(p, outputs) {
  return { outputs, crop: p.crop, focal: p.metrics.focal, adj: p.adjust, strength: filterStrength };
}

// Render the edited outputs for one photo from its full-resolution source.
async function renderPhoto(p, outputs) {
  await ensureEdit(p); // same Step 2 numbers as the preview
  return render(await p.getBlob(), jobFor(p, outputs));
}

/** Theme file for Muse: the locked recipe, the per-photo auto-adjusts and crops actually used. */
function themeJson(entries) {
  return JSON.stringify(
    {
      theme: THEME.name,
      created: new Date().toISOString(),
      recipe: THEME.recipe,
      filterStrength,
      pipeline: [
        "1. Classify scene (indoor / outdoor daylight / outdoor sunset / night) and subject. The label never picks a different filter.",
        "2. Normalise: white balance to neutral daylight (sunset kept warm only when confidently a sunset), exposure so the face (or the scene) reaches a common target, shadows up to +25 / highlights up to -18, local shadow lift for faces in shadow and silhouettes",
        "3. Locked recipe on every photo, with skin protection (no saturation on orange/red), blue control on very blue photos, green control on neon-green foliage",
        "4. Crop 4:5 (1080x1350) or 9:16 (1080x1920), faces and bodies kept, border if they cannot fit",
        "5. Export sRGB JPEG quality 92; preview and export use the same code",
      ],
      targets: { faceLuminance: 140, sceneLuminance: 118, note: "0-255 sRGB, before the recipe's own +0.20 exposure" },
      export: { size: "1080x1350 (4:5)", format: "JPEG, sRGB, quality 92", carousel: "every slide 4:5", grid: "profile grid shows the centre 3:4" },
      scoring: { weights: WEIGHTS },
      photos: entries,
    },
    null,
    2
  ) + "\n";
}

async function themeFile(entries) {
  await Promise.all(entries.map(([p]) => ensureEdit(p)));
  return themeJson(entries.map(([p, file, extra]) => photoEntry(p, file, extra)));
}

function photoEntry(p, file, extra = {}) {
  const e = effectiveRecipe(p.adjust);
  return {
    file,
    original: p.name,
    dateTaken: p.date ? isoDay(p.date) : null,
    category: CATEGORIES[p.sort?.category]?.label || null,
    score: p.sort?.score ?? null,
    lowThemeFit: Boolean(p.sort?.lowFit),
    crop: p.crop ? { mode: p.crop.mode, rect: p.crop.mode === "crop" ? roundRect(p.crop.rect) : null, manual: Boolean(p.crop.manual) } : null,
    scene: sceneLabel(p.sort?.scene),
    editReport: p.adjust?.report || [],
    settingsUsed: e,
    ...extra,
  };
}

const roundRect = (r) => (r ? { x: +r.x.toFixed(4), y: +r.y.toFixed(4), w: +r.w.toFixed(4), h: +r.h.toFixed(4) } : null);

/** Grid batches: Batch NN / Carousel N / 01-…, 02-…, 03-… (rows of the grid are the carousels). */
function planGrid() {
  const files = [];
  const entries = [];
  const tiles = gridPhotos();
  let photoCount = 0;
  for (let b = 0; b * 9 < tiles.length; b++) {
    for (let r = 0; r < 3; r++) {
      const row = tiles.slice(b * 9 + r * 3, b * 9 + r * 3 + 3).filter(Boolean);
      row.forEach((p, i) => {
        const path = `Batch ${pad2(b + 1)}/Carousel ${r + 1}/${pad2(i + 1)}-${fileStem(p)}.jpg`;
        files.push({ path, make: async () => (await renderPhoto(p, ["post45"])).post45 });
        entries.push([p, path, { batch: b + 1, carousel: r + 1, slide: i + 1, gridPosition: r * 3 + i + 1 }]);
        photoCount++;
      });
    }
  }
  files.push({ path: "theme.json", make: () => themeFile(entries) });
  return { files, photoCount, groups: [], photos: entries.map(([p]) => p) };
}

/** By month (stories and reels too). */
function planMonths(scope) {
  const files = [];
  const entries = [];
  const groups = groupsInOrder().filter((g) => scope === "all" || g.startsWith(`${scope}-`) || (scope === "unsorted" && g === "unsorted"));
  let photoCount = 0;
  for (const g of groups) {
    const folder = groupFolder(g);
    for (const p of selected(g, "post")) {
      const path = `${folder}/Posts/${fileStem(p)}_4x5.jpg`;
      files.push({ path, make: async () => (await renderPhoto(p, ["post45"])).post45 });
      entries.push([p, path]);
      photoCount++;
    }
    for (const p of selected(g, "story")) {
      const path = `${folder}/Stories/${fileStem(p)}_9x16.jpg`;
      files.push({ path, make: async () => (await renderPhoto(p, ["story"])).story });
      entries.push([p, path]);
      photoCount++;
    }
    const reels = [...state.reels.values()].filter((r) => r.group === g && reelFrames(r.id).length);
    reels.forEach((r, ri) => {
      reelFrames(r.id).forEach((p, i) => {
        const path = `${folder}/Reels/Reel ${ri + 1}/${pad2(i + 1)}-${fileStem(p)}_9x16.jpg`;
        files.push({ path, make: async () => (await renderPhoto(p, ["story"])).story });
        entries.push([p, path]);
        photoCount++;
      });
    });
  }
  files.push({ path: "theme.json", make: () => themeFile(entries) });
  return { files, photoCount, groups: groups.map(groupLabel), photos: [...new Set(entries.map(([p]) => p))] };
}

/** Build the list of files to write (lazy blobs). scope: "grid" | "all" | "<year>" | "unsorted". */
export function planExport(scope = "grid") {
  return scope === "grid" ? planGrid() : planMonths(scope);
}

/** Save to a user-chosen folder. Must be called from a click (opens the folder picker). */
export async function exportToFolder(plan, { onProgress, signal } = {}) {
  const root = await window.showDirectoryPicker({ mode: "readwrite" });
  const dirCache = new Map();
  async function dirFor(path) {
    const parts = path.split("/").slice(0, -1);
    let key = "";
    let dir = root;
    for (const part of parts) {
      key += `/${part}`;
      if (!dirCache.has(key)) dirCache.set(key, await dir.getDirectoryHandle(part, { create: true }));
      dir = dirCache.get(key);
    }
    return dir;
  }
  // Directory creation is sequenced to avoid races; rendering runs two at a time.
  for (const f of plan.files) await dirFor(f.path);
  await runPool(
    plan.files,
    2,
    async (f) => {
      const data = await f.make();
      const dir = await dirFor(f.path);
      const fh = await dir.getFileHandle(f.path.split("/").pop(), { create: true });
      const w = await fh.createWritable();
      await w.write(data);
      await w.close();
    },
    { onProgress, signal }
  );
}

/** Build a zip (photos stored without recompression – JPEGs do not compress further). */
export async function exportToZip(plan, { onProgress, signal } = {}) {
  const writer = new ZipWriter(new BlobWriter("application/zip"), { bufferedWrite: true });
  let done = 0;
  // Render with limited parallelism, add to the zip in order.
  const queue = plan.files.map((f) => ({ f, data: null }));
  const renderAhead = 2;
  const promises = new Map();
  const start = (i) => {
    if (i < queue.length && !promises.has(i)) promises.set(i, queue[i].f.make());
  };
  for (let i = 0; i < renderAhead; i++) start(i);
  for (let i = 0; i < queue.length; i++) {
    if (signal?.aborted) throw new DOMException("Cancelled", "AbortError");
    start(i + renderAhead);
    const data = await promises.get(i);
    promises.delete(i);
    const reader = typeof data === "string" ? new TextReader(data) : new BlobReader(data);
    await writer.add(queue[i].f.path, reader, { level: typeof data === "string" ? 6 : 0 });
    onProgress?.(++done, queue.length);
  }
  return writer.close();
}

export function triggerDownload(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
