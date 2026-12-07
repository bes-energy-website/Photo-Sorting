// On-screen previews and the pre-download check.
// Previews are drawn with composeFrame() — the exact function the download uses — so what
// is on screen is what gets exported (normalisation + locked recipe + crop), just smaller.

import { composeFrame, canvasToBlob, computeEdit, makeCanvas } from "./imaging/core.js";
import { personBoxes } from "./sorter.js";

const PREVIEW_W = 432, PREVIEW_H = 540; // 4:5

/**
 * Step 2 numbers for a photo (white balance, exposure, shadow lift, blue/green control),
 * measured once from its whole-frame preview and stored on the photo. Used by preview and export.
 */
export async function ensureEdit(p) {
  if (p.adjust) return p.adjust;
  if (!p._editing) {
    p._editing = (async () => {
      const bmp = await createImageBitmap(p.previewBlob);
      try {
        const c = makeCanvas(bmp.width, bmp.height);
        const ctx = c.getContext("2d");
        ctx.drawImage(bmp, 0, 0);
        const img = ctx.getImageData(0, 0, bmp.width, bmp.height);
        p.adjust = computeEdit(img, { faces: personBoxes(p), scene: p.sort?.scene });
        p.editVersion = (p.editVersion || 0) + 1;
        return p.adjust;
      } finally {
        bmp.close?.();
        p._editing = null;
      }
    })();
  }
  return p._editing;
}

const thumbCache = new Map(); // id -> Promise<objectURL>
let running = 0;
const queue = [];

function pump() {
  while (running < 3 && queue.length) {
    const job = queue.shift();
    running++;
    job().finally(() => {
      running--;
      pump();
    });
  }
}

async function renderCanvas(p, { strength, before }) {
  await ensureEdit(p);
  const bmp = await createImageBitmap(p.previewBlob);
  try {
    return composeFrame(bmp, PREVIEW_W, PREVIEW_H, { crop: p.crop, adj: p.adjust, strength, filter: !before });
  } finally {
    bmp.close?.();
  }
}

function cropId(c) {
  if (!c) return "auto";
  const r = c.rect || {};
  return `${c.mode}:${(r.x || 0).toFixed(3)},${(r.y || 0).toFixed(3)},${(r.w || 0).toFixed(3)}`;
}

/**
 * Object URL of the photo's 4:5 frame as it will be exported.
 * @param opts { strength: 0.7-1, before: true = no edits (crop only) }
 */
export function editedThumb(p, { strength = 1, before = false } = {}) {
  if (!p.previewBlob) return Promise.resolve(p.thumbUrl);
  const id = `${p.key}|${cropId(p.crop)}|${before ? "before" : `${strength.toFixed(2)}|v${p.editVersion || 0}`}`;
  if (!thumbCache.has(id)) {
    thumbCache.set(
      id,
      new Promise((resolve) => {
        queue.push(async () => {
          try {
            const c = await renderCanvas(p, { strength, before });
            resolve(URL.createObjectURL(await canvasToBlob(c, "image/jpeg", 0.85)));
          } catch (err) {
            console.warn("preview failed", err);
            resolve(p.thumbUrl);
          }
        });
        pump();
      })
    );
  }
  return thumbCache.get(id);
}

/* ---------------- validation before download ---------------- */

export const CHECK = { faceMin: 95, blownMax: 0.04, crushedMax: 0.3, minChange: 2 };

/**
 * Render the photo as it will be exported (preview size) and check it:
 *  - an edit was actually applied (pixels differ from the original crop)
 *  - faces are not too dark
 *  - highlights are not blown (near-white area)
 *  - the frame is not mostly black
 * @returns { ok, problems: [string], stats }
 */
export async function validatePhoto(p, strength) {
  const after = await renderCanvas(p, { strength, before: false });
  const before = await renderCanvas(p, { strength, before: true });
  const a = after.getContext("2d").getImageData(0, 0, PREVIEW_W, PREVIEW_H).data;
  const b = before.getContext("2d").getImageData(0, 0, PREVIEW_W, PREVIEW_H).data;
  let diff = 0, blown = 0, crushed = 0;
  const n = PREVIEW_W * PREVIEW_H;
  for (let i = 0; i < a.length; i += 4) {
    diff += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
    const hi = (a[i] >= 247) + (a[i + 1] >= 247) + (a[i + 2] >= 247);
    if (hi >= 2) blown++; // two channels at white = blown (white, or a burnt-out yellow / pink)
    if (0.299 * a[i] + 0.587 * a[i + 1] + 0.114 * a[i + 2] < 25) crushed++;
  }
  const change = diff / (n * 3);
  // Faces in frame coordinates (crop mode only; borders shrink the photo, faces stay proportional).
  let faceLum = null;
  const r = p.crop?.mode === "crop" ? p.crop.rect : null;
  const faces = personBoxes(p).filter((f) => f.w * f.h >= 0.0015);
  if (faces.length && r) {
    let s = 0, c = 0;
    for (const f of faces) {
      const x0 = Math.floor(((f.x + f.w * 0.25 - r.x) / r.w) * PREVIEW_W), x1 = Math.ceil(((f.x + f.w * 0.75 - r.x) / r.w) * PREVIEW_W);
      const y0 = Math.floor(((f.y + f.h * 0.3 - r.y) / r.h) * PREVIEW_H), y1 = Math.ceil(((f.y + f.h * 0.8 - r.y) / r.h) * PREVIEW_H);
      for (let y = Math.max(0, y0); y < Math.min(PREVIEW_H, y1); y++)
        for (let x = Math.max(0, x0); x < Math.min(PREVIEW_W, x1); x++) {
          const i = (y * PREVIEW_W + x) * 4;
          s += 0.299 * a[i] + 0.587 * a[i + 1] + 0.114 * a[i + 2];
          c++;
        }
    }
    if (c > 10) faceLum = Math.round(s / c);
  }
  const problems = [];
  if (change < CHECK.minChange) problems.push("no edit applied");
  if (faceLum != null && faceLum < CHECK.faceMin) problems.push(`face too dark (${faceLum}/255, needs ${CHECK.faceMin}+)`);
  if (blown / n > CHECK.blownMax) problems.push(`highlights blown (${Math.round((blown / n) * 100)}% near-white)`);
  if (crushed / n > CHECK.crushedMax) problems.push(`too dark (${Math.round((crushed / n) * 100)}% near-black)`);
  return { ok: !problems.length, problems, stats: { change: +change.toFixed(1), faceLum, blown: +(blown / n).toFixed(3), crushed: +(crushed / n).toFixed(3) } };
}
