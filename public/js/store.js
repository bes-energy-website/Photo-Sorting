// IndexedDB cache: AI scores and captions keyed by the photo's perceptual hash,
// so the same picture is never scored twice even if it is imported again
// (from a different source or after a reload).

const DB_NAME = "photo-organizer";
const DB_VERSION = 1;
const STORES = ["scores", "captions", "blobs"];

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const s of STORES) if (!db.objectStoreNames.contains(s)) db.createObjectStore(s);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }).catch((err) => {
    console.warn("IndexedDB unavailable, caching disabled", err);
    return null;
  });
  return dbPromise;
}

async function tx(store, mode, fn) {
  const db = await openDb();
  if (!db) return undefined;
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const s = t.objectStore(store);
    let result;
    Promise.resolve(fn(s)).then((r) => (result = r));
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

function reqP(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function getMany(store, keys) {
  const out = new Map();
  if (!keys.length) return out;
  try {
    await tx(store, "readonly", async (s) => {
      await Promise.all(
        keys.map(async (k) => {
          const v = await reqP(s.get(k));
          if (v !== undefined) out.set(k, v);
        })
      );
    });
  } catch (err) {
    console.warn("cache read failed", err);
  }
  return out;
}

export async function put(store, key, value) {
  try {
    await tx(store, "readwrite", (s) => reqP(s.put(value, key)));
  } catch (err) {
    console.warn("cache write failed", err);
  }
}

export async function del(store, key) {
  try {
    await tx(store, "readwrite", (s) => reqP(s.delete(key)));
  } catch {
    /* ignore */
  }
}

export async function clearStore(store) {
  try {
    await tx(store, "readwrite", (s) => reqP(s.clear()));
  } catch {
    /* ignore */
  }
}
