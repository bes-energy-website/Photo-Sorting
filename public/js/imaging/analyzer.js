// Main-thread wrapper: a small pool of analysis Web Workers, with a main-thread
// fallback for browsers without OffscreenCanvas in workers. Also handles HEIC
// files that the browser cannot decode (converted with heic2any, loaded on demand).

import { analyzeBitmap, renderOutputs } from "./core.js";
import { isIOS, yieldToUI } from "../util.js";

let pool = null; // { workers: Worker[], busy: Set, queue: [] } | false (fallback)
let nextId = 1;
const pending = new Map();

async function initPool() {
  if (pool !== null) return pool;
  try {
    const size = Math.max(1, Math.min(isIOS() ? 2 : 4, (navigator.hardwareConcurrency || 4) - 1));
    const probe = new Worker(new URL("./analyze-worker.js", import.meta.url), { type: "module" });
    const ok = await new Promise((resolve) => {
      const t = setTimeout(() => resolve(false), 4000);
      probe.onmessage = (e) => {
        clearTimeout(t);
        resolve(Boolean(e.data.ok));
      };
      probe.onerror = () => {
        clearTimeout(t);
        resolve(false);
      };
      probe.postMessage({ id: 0, type: "ping" });
    });
    if (!ok) {
      probe.terminate();
      pool = false;
      return pool;
    }
    const workers = [probe];
    for (let i = 1; i < size; i++) workers.push(new Worker(new URL("./analyze-worker.js", import.meta.url), { type: "module" }));
    pool = { workers, idle: [...workers], queue: [] };
    for (const w of workers) {
      w.onmessage = (e) => {
        const job = pending.get(e.data.id);
        pending.delete(e.data.id);
        pool.idle.push(w);
        pump();
        job?.resolve(e.data);
      };
      w.onerror = (e) => console.error("analysis worker error", e);
    }
  } catch (err) {
    console.warn("Web Workers unavailable, analysing on the main thread", err);
    pool = false;
  }
  return pool;
}

function pump() {
  while (pool && pool.idle.length && pool.queue.length) {
    const w = pool.idle.pop();
    const { msg } = pool.queue.shift();
    w.postMessage(msg);
  }
}

function runInWorker(msg) {
  return new Promise((resolve) => {
    const id = nextId++;
    msg.id = id;
    pending.set(id, { resolve });
    pool.queue.push({ msg });
    pump();
  });
}

async function decodeMain(blob) {
  try {
    return await createImageBitmap(blob, { imageOrientation: "from-image" });
  } catch {
    // Fallback through <img> (Safari decodes HEIC this way on macOS/iOS).
    const url = URL.createObjectURL(blob);
    try {
      const img = new Image();
      img.decoding = "async";
      img.src = url;
      await img.decode();
      return await createImageBitmap(img);
    } finally {
      URL.revokeObjectURL(url);
    }
  }
}

async function runOnMain(msg) {
  await yieldToUI();
  try {
    const bitmap = await decodeMain(msg.blob);
    try {
      if (msg.type === "analyze") return { ok: true, ...(await analyzeBitmap(bitmap)) };
      return { ok: true, blobs: await renderOutputs(bitmap, msg.job) };
    } finally {
      bitmap.close?.();
    }
  } catch (err) {
    return { ok: false, error: String(err?.message || err), decodeFailed: true };
  }
}

async function run(msg) {
  await initPool();
  return pool ? runInWorker(msg) : runOnMain(msg);
}

/* ---------------- HEIC support ---------------- */

let heicLoader = null;
function loadHeic2any() {
  if (window.heic2any) return Promise.resolve(window.heic2any);
  if (!heicLoader) {
    heicLoader = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = new URL("../../vendor/heic2any.min.js", import.meta.url).href;
      s.onload = () => resolve(window.heic2any);
      s.onerror = () => reject(new Error("Could not load HEIC converter"));
      document.head.append(s);
    });
  }
  return heicLoader;
}

export function looksHeic(name, type) {
  return /\.(heic|heif)$/i.test(name || "") || /image\/hei[cf]/i.test(type || "");
}

export async function heicToJpeg(blob) {
  const heic2any = await loadHeic2any();
  const out = await heic2any({ blob, toType: "image/jpeg", quality: 0.95 });
  return Array.isArray(out) ? out[0] : out;
}

/**
 * Analyse a photo blob. If the browser cannot decode it and it is HEIC, convert
 * it first and return the converted JPEG as `converted` so callers can reuse it.
 */
export async function analyze(blob, { name, type } = {}) {
  let res = await run({ type: "analyze", blob });
  if (!res.ok && res.decodeFailed && looksHeic(name, type || blob.type)) {
    const converted = await heicToJpeg(blob);
    res = await run({ type: "analyze", blob: converted });
    if (res.ok) res.converted = converted;
  }
  return res;
}

/** Render edited outputs. job = { outputs, crop, focal, adj, strength } (see core.js renderOutputs). */
export async function render(blob, job) {
  const res = await run({ type: "render", blob, job });
  if (!res.ok) throw new Error(res.error || "Render failed");
  return res.blobs;
}
