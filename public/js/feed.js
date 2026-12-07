// On-screen previews: each photo's 4:5 crop (or border) with the Bright Travel Diary
// filter at the chosen strength, rendered from the small unedited preview. Cached.

import { composeFrame, canvasToBlob } from "./imaging/core.js";

const PREVIEW_W = 432, PREVIEW_H = 540; // 4:5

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

async function renderThumb(p, { strength, before }) {
  const bmp = await createImageBitmap(p.previewBlob);
  try {
    const c = composeFrame(bmp, PREVIEW_W, PREVIEW_H, { crop: p.crop, adj: p.adjust, strength, filter: !before });
    return URL.createObjectURL(await canvasToBlob(c, "image/jpeg", 0.85));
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
 * @param opts { strength: 0.7-1, before: true = no filter (crop only) }
 */
export function editedThumb(p, { strength = 1, before = false } = {}) {
  if (!p.previewBlob) return Promise.resolve(p.thumbUrl);
  const id = `${p.key}|${cropId(p.crop)}|${before ? "before" : strength.toFixed(2)}`;
  if (!thumbCache.has(id)) {
    thumbCache.set(
      id,
      new Promise((resolve) => {
        queue.push(() =>
          renderThumb(p, { strength, before })
            .then(resolve)
            .catch((err) => {
              console.warn("preview failed", err);
              resolve(p.thumbUrl);
            })
        );
        pump();
      })
    );
  }
  return thumbCache.get(id);
}
