// Client for the Cloudflare Worker backend.

import { loadSettings } from "./settings.js";

function apiBase() {
  const base = (window.APP_CONFIG && window.APP_CONFIG.apiBase) || "";
  return base.replace(/\/+$/, "");
}

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export async function api(path, { method = "GET", body, headers = {}, signal, raw = false } = {}) {
  const s = loadSettings();
  const h = { ...headers };
  if (s.accessCode) h["x-access-code"] = s.accessCode;
  if (body !== undefined) h["content-type"] = "application/json";
  let res;
  try {
    res = await fetch(`${apiBase()}${path}`, {
      method,
      headers: h,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal,
    });
  } catch (err) {
    if (err.name === "AbortError") throw err;
    throw new ApiError(0, `Cannot reach the backend (${apiBase() || "same origin"}). Check config.js and ALLOWED_ORIGINS.`);
  }
  if (res.status === 401) {
    const d = await res.clone().json().catch(() => ({}));
    if (d.error === "Not logged in") {
      location.href = `/login/?next=${encodeURIComponent(location.pathname)}`;
      throw new ApiError(401, "Signed out. Please sign in again.");
    }
  }
  if (raw) {
    if (!res.ok) throw new ApiError(res.status, `Request failed (${res.status})`);
    return res;
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data.error?.message || data.error || `Request failed (${res.status})`;
    throw new ApiError(res.status, typeof msg === "string" ? msg : JSON.stringify(msg));
  }
  return data;
}

let configPromise = null;
export function getServerConfig() {
  if (!configPromise) {
    configPromise = api("/api/config").catch((err) => {
      configPromise = null;
      throw err;
    });
  }
  return configPromise;
}
