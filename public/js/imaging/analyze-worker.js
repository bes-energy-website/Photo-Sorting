// Dedicated Web Worker: decodes images and runs analysis / rendering off the main thread.
import { analyzeBitmap, renderOutputs } from "./core.js";

async function decode(blob) {
  try {
    return await createImageBitmap(blob, { imageOrientation: "from-image" });
  } catch {
    return await createImageBitmap(blob);
  }
}

self.onmessage = async (e) => {
  const { id, type, blob, focal, corr, outputs } = e.data;
  try {
    if (type === "ping") {
      self.postMessage({ id, ok: typeof OffscreenCanvas !== "undefined" && typeof createImageBitmap !== "undefined" });
      return;
    }
    const bitmap = await decode(blob);
    try {
      if (type === "analyze") {
        const res = await analyzeBitmap(bitmap);
        self.postMessage({ id, ok: true, ...res });
      } else if (type === "render") {
        const blobs = await renderOutputs(bitmap, focal, corr, outputs);
        self.postMessage({ id, ok: true, blobs });
      }
    } finally {
      bitmap.close?.();
    }
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err?.message || err), decodeFailed: true });
  }
};
