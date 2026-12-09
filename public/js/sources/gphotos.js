// Source 1: Google Photos via the Google Photos Picker API.
// The user signs in with Google Identity Services (token in the browser only),
// picks photos in Google's own picker, and the app reads the picked items.
// API calls and media downloads are relayed through the Worker.

import { api, getServerConfig, ApiError } from "../api.js";
import { getMany, put } from "../store.js";
import { validDate } from "../dates.js";
import { sleep } from "../util.js";

const SCOPE = "https://www.googleapis.com/auth/photospicker.mediaitems.readonly";
const DOWNLOAD_SIZE = "w2560-h2560"; // enough for every Instagram output (1080 x 1920 max)

let tokenClient = null;
let token = null; // { access_token, expiresAt }

function loadGis() {
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://accounts.google.com/gsi/client";
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error("Could not load Google sign-in"));
    document.head.append(s);
  });
}

/** Preload Google's script so the sign-in popup can open directly from the click. */
export async function prepareGoogle() {
  const cfg = await getServerConfig();
  if (!cfg.googleClientId) throw new Error("Google Photos is not configured: set GOOGLE_CLIENT_ID on the Worker.");
  await loadGis();
  if (!tokenClient) {
    tokenClient = window.google.accounts.oauth2.initTokenClient({
      client_id: cfg.googleClientId,
      scope: SCOPE,
      callback: () => {}, // replaced per request
    });
  }
}

export function hasValidToken() {
  return token && token.expiresAt - Date.now() > 60_000;
}

/** Must be called from a user gesture (click). */
export function signIn() {
  return new Promise((resolve, reject) => {
    if (!tokenClient) return reject(new Error("Google sign-in not ready yet, try again"));
    tokenClient.callback = (resp) => {
      if (resp.error) return reject(new Error(`Google sign-in failed: ${resp.error}`));
      token = { access_token: resp.access_token, expiresAt: Date.now() + Number(resp.expires_in || 3600) * 1000 };
      resolve();
    };
    tokenClient.error_callback = (e) => reject(new Error(e?.message || "Google sign-in was closed"));
    tokenClient.requestAccessToken({ prompt: hasValidToken() ? "" : "consent" });
  });
}

function authHeaders() {
  if (!token) throw new Error("Not signed in to Google");
  return { authorization: `Bearer ${token.access_token}` };
}

function parseDuration(s, fallbackMs) {
  const m = /^([\d.]+)s$/.exec(String(s || ""));
  return m ? Math.max(1000, Number(m[1]) * 1000) : fallbackMs;
}

/**
 * Open Google's picker and wait until the user finishes.
 * `pickerWindow` must have been opened synchronously in the click handler
 * (window.open("", "_blank")) so pop-up blockers allow it.
 */
export async function pickPhotos(pickerWindow, { onStatus, signal } = {}) {
  const session = await api("/api/gphotos/sessions", { method: "POST", headers: authHeaders(), body: {}, signal });
  const url = `${session.pickerUri.replace(/\/$/, "")}/autoclose`;
  if (pickerWindow && !pickerWindow.closed) pickerWindow.location.href = url;
  else window.open(url, "_blank");
  const interval = parseDuration(session.pollingConfig?.pollInterval, 5000);
  // Google closes the picking session after a time limit; selections made after that are lost.
  const expireAt = session.expireTime ? Date.parse(session.expireTime) : NaN;
  const timeoutAt = Math.min(
    Date.now() + parseDuration(session.pollingConfig?.timeoutIn, 30 * 60 * 1000),
    Number.isFinite(expireAt) ? expireAt : Infinity
  );
  const deadline = new Date(timeoutAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  onStatus?.(`Choose up to 500 photos and press Done before ${deadline}. Tip: search your "Me" album name to see only your photos.`, url);

  let s = session;
  while (!s.mediaItemsSet) {
    if (signal?.aborted) throw new DOMException("Cancelled", "AbortError");
    if (Date.now() > timeoutAt) {
      throw new Error(
        "Google closed the picker before Done was pressed, so that selection was lost. Pick again with fewer photos (for example one year or one album at a time; up to 2,000 per pick) and press Done sooner. For a whole library, use Google Takeout instead."
      );
    }
    await sleep(interval);
    try {
      s = await api(`/api/gphotos/sessions/${session.id}`, { headers: authHeaders(), signal });
    } catch (err) {
      if (err.status === 401 || err.status === 403) throw new Error("Google sign-in expired. Tap Connect & pick photos to sign in again.");
      if (err.status === 404 || err.status === 400) throw new Error("Google closed the picker session. Please pick again, with fewer photos.");
      throw err;
    }
  }

  onStatus?.("Reading your selection…");
  const items = [];
  let pageToken = "";
  do {
    const q = new URLSearchParams({ sessionId: session.id });
    if (pageToken) q.set("pageToken", pageToken);
    const page = await api(`/api/gphotos/media-items?${q}`, { headers: authHeaders(), signal });
    items.push(...(page.mediaItems || []));
    pageToken = page.nextPageToken || "";
  } while (pageToken);

  return items.filter((it) => it.type === "PHOTO" && it.mediaFile?.baseUrl).map(toPhoto);
}

async function download(item) {
  const cacheKey = `g:${item.id}`;
  const cached = (await getMany("blobs", [cacheKey])).get(cacheKey);
  if (cached) return cached;
  const q = new URLSearchParams({ u: item.mediaFile.baseUrl, s: DOWNLOAD_SIZE });
  let res;
  try {
    res = await api(`/api/gphotos/file?${q}`, { headers: authHeaders(), raw: true });
  } catch (err) {
    if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
      throw new Error("Google access expired. Reconnect Google Photos and pick again.");
    }
    throw err;
  }
  const blob = await res.blob();
  // Keep a copy on disk (IndexedDB) so export still works after Google's links expire (~60 min).
  await put("blobs", cacheKey, blob);
  return blob;
}

function toPhoto(item) {
  const mf = item.mediaFile;
  const meta = mf.mediaFileMetadata || {};
  const make = meta.cameraMake || "";
  const model = meta.cameraModel || "";
  const date = validDate(item.createTime);
  const get = () => download(item);
  return {
    source: "google",
    name: mf.filename || `${item.id}.jpg`,
    type: mf.mimeType || "image/jpeg",
    size: 0,
    date,
    dateSource: date ? "google" : null,
    camera: make || model ? { make, model } : null,
    metaChecked: true,
    hasExifDate: undefined,
    origWidth: Number(meta.width) || 0,
    origHeight: Number(meta.height) || 0,
    getBlob: get,
    getAnalysisBlob: get,
  };
}
