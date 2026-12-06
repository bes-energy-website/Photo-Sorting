// Small shared helpers: yielding, concurrency pools, formatting.

/** Let the browser paint / handle input between chunks of work. */
export function yieldToUI() {
  if (typeof scheduler !== "undefined" && scheduler.yield) return scheduler.yield();
  return new Promise((r) => setTimeout(r, 0));
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Run `worker(item, index)` over `items` with at most `limit` in flight.
 * `onProgress(done, total)` is called after each item. Honors an AbortSignal.
 */
export async function runPool(items, limit, worker, { onProgress, signal } = {}) {
  let next = 0;
  let done = 0;
  const total = items.length;
  const results = new Array(total);
  async function lane() {
    while (next < total) {
      if (signal?.aborted) throw new DOMException("Cancelled", "AbortError");
      const i = next++;
      results[i] = await worker(items[i], i);
      done++;
      onProgress?.(done, total);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, total) }, lane));
  return results;
}

/** Split an array into chunks of `size`. */
export function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/** Retry an async fn with exponential backoff. */
export async function withRetry(fn, { tries = 3, baseMs = 1500, signal } = {}) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    if (signal?.aborted) throw new DOMException("Cancelled", "AbortError");
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (err?.status && err.status < 500 && err.status !== 429) throw err; // not retryable
      if (i < tries - 1) await sleep(baseMs * 2 ** i);
    }
  }
  throw lastErr;
}

export const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

/** "2024-07" for a Date (local time), or "unsorted". */
export function groupKeyFor(date) {
  if (!date) return "unsorted";
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

export function groupLabel(key) {
  if (key === "unsorted") return "Unsorted";
  const [y, m] = key.split("-");
  return `${MONTHS[Number(m) - 1]} ${y}`;
}

/** Folder path used for downloads, e.g. "2024/07 - July" or "Unsorted". */
export function groupFolder(key) {
  if (key === "unsorted") return "Unsorted";
  const [y, m] = key.split("-");
  return `${y}/${m} - ${MONTHS[Number(m) - 1]}`;
}

export function fmtDate(d) {
  if (!d) return "No date";
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

export function isoDay(d) {
  if (!d) return "undated";
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function baseName(name) {
  const leaf = String(name || "photo").split(/[\\/]/).pop();
  return leaf.replace(/\.[^.]+$/, "").replace(/[^\w\- ]+/g, "_").slice(0, 60) || "photo";
}

export function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",")[1]);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k === "dataset") Object.assign(node.dataset, v);
    else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
    else if (k === "html") node.innerHTML = v;
    else node.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

export function isIOS() {
  return /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}
