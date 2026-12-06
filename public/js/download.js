// Export: render the edited Instagram files and save them into
//   <Year>/<MM - Month>/Posts | Stories | Reels/<Reel n>/
// either straight into a folder (File System Access API, desktop Chrome/Edge)
// or as a single .zip (every browser, including iOS Safari).

import { ZipWriter, BlobWriter, BlobReader, TextReader, configure } from "../vendor/zip.min.js";
import { render } from "./imaging/analyzer.js";
import { state, groupsInOrder, selected, reelFrames, fileStem } from "./pipeline.js";
import { groupFolder, groupLabel, isoDay, runPool } from "./util.js";

configure({ useWebWorkers: false });

export const canSaveToFolder = () => typeof window.showDirectoryPicker === "function";

function captionText(c) {
  if (!c) return "";
  return `${c.caption || ""}\n\n${(c.hashtags || []).join(" ")}`.trim() + "\n";
}

function csvCell(v) {
  const s = String(v ?? "");
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Build the list of files to write (lazy blobs). */
export function planExport(scope = "all") {
  const files = []; // { path, make: () => Promise<Blob|string> }
  const rows = [["year", "month", "format", "reel", "file", "caption", "hashtags", "ai_score", "date_taken"]];
  const groups = groupsInOrder().filter((g) => scope === "all" || g.startsWith(`${scope}-`) || (scope === "unsorted" && g === "unsorted"));
  let photoCount = 0;

  for (const g of groups) {
    const folder = groupFolder(g);
    const [year, month] = g === "unsorted" ? ["", ""] : g.split("-");

    for (const p of selected(g, "post")) {
      const stem = fileStem(p);
      const once = memo(() => renderPhoto(p, ["post45", "post11"]));
      files.push({ path: `${folder}/Posts/${stem}_4x5.jpg`, make: async () => (await once()).post45 });
      files.push({ path: `${folder}/Posts/${stem}_1x1.jpg`, make: async () => (await once()).post11 });
      files.push({ path: `${folder}/Posts/${stem}.txt`, make: async () => captionText(p.caption) });
      rows.push([year, month, "post", "", `${folder}/Posts/${stem}_4x5.jpg`, p.caption?.caption, (p.caption?.hashtags || []).join(" "), p.ai?.score, isoDay(p.date)]);
      photoCount++;
    }
    for (const p of selected(g, "story")) {
      const stem = fileStem(p);
      files.push({ path: `${folder}/Stories/${stem}_9x16.jpg`, make: async () => (await renderPhoto(p, ["story"])).story });
      if (p.caption) files.push({ path: `${folder}/Stories/${stem}.txt`, make: async () => captionText(p.caption) });
      rows.push([year, month, "story", "", `${folder}/Stories/${stem}_9x16.jpg`, p.caption?.caption, (p.caption?.hashtags || []).join(" "), p.ai?.score, isoDay(p.date)]);
      photoCount++;
    }
    const reels = [...state.reels.values()].filter((r) => r.group === g && reelFrames(r.id).length);
    reels.forEach((r, ri) => {
      const rf = `${folder}/Reels/Reel ${ri + 1}`;
      reelFrames(r.id).forEach((p, i) => {
        const name = `${String(i + 1).padStart(2, "0")}_${fileStem(p)}_9x16.jpg`;
        files.push({ path: `${rf}/${name}`, make: async () => (await renderPhoto(p, ["story"])).story });
        rows.push([year, month, "reel", `Reel ${ri + 1}`, `${rf}/${name}`, i === 0 ? r.caption?.caption : "", i === 0 ? (r.caption?.hashtags || []).join(" ") : "", p.ai?.score, isoDay(p.date)]);
        photoCount++;
      });
      files.push({ path: `${rf}/caption.txt`, make: async () => captionText(r.caption) });
    });
  }
  files.push({ path: "captions.csv", make: async () => rows.map((r) => r.map(csvCell).join(",")).join("\n") + "\n" });
  return { files, photoCount, groups: groups.map(groupLabel) };
}

// Share one render between the two post files, then release it to free memory.
function memo(fn, uses = 2) {
  let p = null;
  let left = uses;
  return () => {
    const cur = (p ||= fn());
    if (--left <= 0) p = null;
    return cur;
  };
}

// Render the edited outputs for one photo from its full-resolution source.
async function renderPhoto(p, outputs) {
  return render(await p.getBlob(), p.metrics.focal, p.metrics.corr, outputs);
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
