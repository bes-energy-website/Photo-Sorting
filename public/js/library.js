// "My library": the user's sorted photos saved in Cloudflare R2 (per login).
// Paths mirror the download layout: Year/MM - Month/Posts|Stories|Reels/...

import { ZipWriter, BlobWriter, BlobReader, configure } from "../vendor/zip.min.js";
import { api, ApiError } from "./api.js";
import { runPool, el } from "./util.js";

configure({ useWebWorkers: false });

const fileUrl = (path) => `/api/library/file?path=${encodeURIComponent(path)}`;

/** Upload every file of an export plan to the library. */
export async function saveToLibrary(plan, { onProgress, signal } = {}) {
  let failed = 0;
  await runPool(
    plan.files,
    3,
    async (f) => {
      const data = await f.make();
      const body = typeof data === "string" ? new Blob([data], { type: "text/plain" }) : data;
      try {
        const res = await fetch(fileUrl(f.path), { method: "PUT", body, signal });
        if (res.status === 401) {
          location.href = "/login/";
          throw new ApiError(401, "Signed out. Please sign in again.");
        }
        if (!res.ok) throw new ApiError(res.status, `Upload failed (${res.status})`);
      } catch (err) {
        if (err.name === "AbortError" || err.status === 401) throw err;
        failed++;
      }
    },
    { onProgress, signal }
  );
  return { failed };
}

export async function listLibrary() {
  const files = [];
  let cursor = "";
  do {
    const q = new URLSearchParams();
    if (cursor) q.set("cursor", cursor);
    const page = await api(`/api/library/list?${q}`);
    files.push(...page.files);
    cursor = page.cursor || "";
  } while (cursor);
  return files;
}

export async function deleteFiles(paths) {
  await runPool(paths, 4, (p) => api(`/api/library/file?path=${encodeURIComponent(p)}`, { method: "DELETE" }));
}

export async function zipFiles(paths, { onProgress } = {}) {
  const writer = new ZipWriter(new BlobWriter("application/zip"), { bufferedWrite: true });
  let done = 0;
  for (const p of paths) {
    const res = await fetch(fileUrl(p));
    if (!res.ok) throw new Error(`Could not read ${p}`);
    const blob = await res.blob();
    await writer.add(p, new BlobReader(blob), { level: p.endsWith(".jpg") ? 0 : 6 });
    onProgress?.(++done, paths.length);
  }
  return writer.close();
}

/** Group a flat file list into Year > Month > [{ section, items }]. */
function organise(files) {
  const years = new Map();
  for (const f of files) {
    const parts = f.path.split("/");
    if (parts.length < 2 || f.path === "captions.csv" || f.path.endsWith(".json")) continue;
    let year, month, rest;
    if (parts[0] === "Unsorted") {
      year = "Unsorted";
      month = "Unsorted";
      rest = parts.slice(1);
    } else {
      [year, month, ...rest] = parts;
    }
    if (!years.has(year)) years.set(year, new Map());
    const months = years.get(year);
    if (!months.has(month)) months.set(month, []);
    months.get(month).push({ ...f, rest });
  }
  return years;
}

/** Render the library screen into `root`. `toast` reports progress / errors. */
export async function renderLibrary(root, { toast, download }) {
  root.replaceChildren(el("p", { class: "muted" }, "Loading your library…"));
  let files;
  try {
    files = await listLibrary();
  } catch (err) {
    root.replaceChildren(el("p", { class: "empty" }, err.message));
    return;
  }
  if (!files.length) {
    root.replaceChildren(el("p", { class: "empty" }, "Nothing saved yet. Organize your photos, then use Download > Save to my library."));
    return;
  }

  const total = files.reduce((s, f) => s + f.size, 0);
  const images = files.filter((f) => f.path.endsWith(".jpg"));
  const head = el(
    "div",
    { class: "month-head" },
    el("p", { class: "muted" }, `${images.length} images · ${(total / 1048576).toFixed(1)} MB saved`),
    el(
      "div",
      { class: "month-actions" },
      el("button", { class: "btn ghost small", onclick: () => download(files.map((f) => f.path), "my-library-all.zip") }, "Download everything")
    )
  );
  root.replaceChildren(head);

  const years = [...organise(files)].sort((a, b) => (a[0] === "Unsorted" ? 1 : b[0] === "Unsorted" ? -1 : b[0].localeCompare(a[0])));
  for (const [year, months] of years) {
    const det = el("details", { class: "year", open: true }, el("summary", {}, el("span", {}, year)));
    for (const [month, items] of [...months].sort((a, b) => b[0].localeCompare(a[0]))) {
      const monthPaths = items.map((i) => i.path);
      const sec = el(
        "section",
        { class: "month" },
        el(
          "div",
          { class: "month-head" },
          el("h3", {}, month === "Unsorted" ? "Unsorted" : `${month.replace(/^\d+ - /, "")} ${year}`),
          el(
            "div",
            { class: "month-actions" },
            el("button", { class: "btn ghost small", onclick: () => download(monthPaths, `${year}-${month}.zip`.replace(/\s+/g, "")) }, "Download month"),
            el(
              "button",
              {
                class: "btn ghost small danger",
                onclick: async () => {
                  if (!confirm(`Delete ${items.length} saved files for ${month} ${year}? This cannot be undone.`)) return;
                  try {
                    await deleteFiles(monthPaths);
                    toast("Deleted.");
                    sec.remove();
                  } catch (err) {
                    toast(err.message, "error");
                  }
                },
              },
              "Delete month"
            )
          )
        )
      );
      for (const section of ["Posts", "Stories", "Reels"]) {
        // Posts: show the 4:5 version only; stories and reel frames: the 9:16 image.
        const imgs = items.filter((i) => i.rest[0] === section && i.path.endsWith(".jpg") && !i.path.endsWith("_1x1.jpg"));
        if (!imgs.length) continue;
        sec.append(el("div", { class: "fmt-title" }, section));
        sec.append(
          el(
            "div",
            { class: section === "Posts" ? "cards" : "cards vertical" },
            imgs.map((i) =>
              el(
                "a",
                { class: "card", href: fileUrl(i.path), target: "_blank", rel: "noopener", title: i.rest.join(" / ") },
                el(
                  "div",
                  { class: `frame ${section === "Posts" ? "" : "r916"}` },
                  el("img", { src: fileUrl(i.path), alt: "", loading: "lazy" }),
                  section === "Reels" ? el("span", { class: "badge" }, i.rest[1] || "Reel") : null
                )
              )
            )
          )
        );
      }
      det.append(sec);
    }
    root.append(det);
  }
}
