// App controller: screens, import, settings, review actions and download.

import { loadSettings, saveSettings, defaults, setYearsBack } from "./settings.js";
import { getServerConfig } from "./api.js";
import { importFiles } from "./sources/files.js";
import { importTakeout } from "./sources/takeout.js";
import { prepareGoogle, signIn, hasValidToken, pickPhotos } from "./sources/gphotos.js";
import {
  state, addPhotos, clearAll, organize, sortCandidates, assignFormats, buildGrid, gridSwap, gridToNextBatch, gridRemove,
  gridAddBatch, gridPool, removeFromSelection, swap, placeInto, changeFormat, swapCandidates, summary, photosInGroup, inScope,
} from "./pipeline.js";
import { CATEGORIES, tripLabel, autoCrop, sortPhotos, sceneLabel } from "./sorter.js";
import { editedThumb, ensureEdit, validatePhoto } from "./feed.js";
import { editReport, GRID_SAFE } from "./imaging/core.js";
import { REASONS } from "./filters.js";
import { createReview } from "./review.js";
import { planExport, exportToFolder, exportToZip, triggerDownload, canSaveToFolder, setFilterStrength } from "./download.js";
import { clearStore } from "./store.js";
import { loadModels, scanFaces, tagPeople, descriptorsFromSelfies, loadSavedMe, saveMe, forgetMe, releaseFaces } from "./faces.js";
import { el, groupLabel } from "./util.js";
import { saveToLibrary, renderLibrary, zipFiles } from "./library.js";
import { api } from "./api.js";

const $ = (id) => document.getElementById(id);
let settings = loadSettings();
let busy = null; // AbortController of the running job
let libraryEnabled = false;
let returnScreen = "import";

/* ------------------------------------------------------------------ */
/* UI helpers                                                          */
/* ------------------------------------------------------------------ */

function show(screen) {
  for (const s of document.querySelectorAll(".screen")) s.hidden = s.id !== `screen-${screen}`;
  window.scrollTo({ top: 0 });
}

function toast(msg, type = "", ms = 5000) {
  const t = el("div", { class: `toast ${type}` }, msg);
  $("toasts").append(t);
  setTimeout(() => t.remove(), ms);
}

function errorToast(err) {
  if (err?.name === "AbortError") return toast("Cancelled.");
  console.error(err);
  toast(err?.message || String(err), "error", 9000);
}

function banner(html) {
  const b = $("banner");
  b.innerHTML = html;
  b.hidden = !html;
}

const progress = {
  phases: [],
  start(title, phases) {
    $("progress-title").textContent = title;
    this.phases = phases;
    $("phases").replaceChildren(...phases.map(([id, label]) => el("li", { dataset: { id } }, label)));
    this.set(0, 0, "");
    show("progress");
  },
  phase(id, label) {
    let seen = false;
    for (const li of $("phases").children) {
      if (li.dataset.id === id) {
        li.className = "active";
        if (label) li.textContent = label;
        seen = true;
      } else li.className = seen ? "" : "done";
    }
    this.set(0, 0, "");
  },
  set(done, total, text) {
    $("progress-bar").style.width = total ? `${Math.round((done / total) * 100)}%` : "0%";
    $("progress-text").textContent = text ?? (total ? `${done} of ${total}` : "");
  },
};

function startJob() {
  busy = new AbortController();
  return busy.signal;
}
function endJob() {
  busy = null;
}

/* ------------------------------------------------------------------ */
/* Startup checks                                                      */
/* ------------------------------------------------------------------ */

async function checkBackend() {
  try {
    const me = await api("/api/me").catch(() => null);
    if (me?.mustChange) {
      location.href = "/login/?change=1";
      return;
    }
    if (me?.email) {
      $("admin-users").hidden = me.role !== "admin";
      $("user-chip").textContent = me.email;
      $("user-chip").hidden = false;
      $("account-email").textContent = `Logged in as ${me.email}`;
      $("account-fieldset").hidden = false;
      libraryEnabled = Boolean(me.library);
      $("btn-library").hidden = !libraryEnabled;
    } else {
      $("btn-library").hidden = true;
    }
    const cfg = await getServerConfig();
    const notes = [];
    if (!cfg.googleClientId) notes.push("Google Photos is not configured (<code>GOOGLE_CLIENT_ID</code>)");
    if (cfg.requiresAccessCode && !settings.accessCode) notes.push("this Worker needs an access code: enter it in Settings");
    banner(notes.length ? `Note: ${notes.join("; ")}.` : "");
    if (cfg.googleClientId) prepareGoogle().catch(() => {});
  } catch (err) {
    banner(`Cannot reach the backend: ${err.message}`);
  }
}

/* ------------------------------------------------------------------ */
/* Import                                                              */
/* ------------------------------------------------------------------ */

function refreshImportSummary() {
  const s = state.sources;
  const total = state.photos.length;
  $("import-summary").hidden = total === 0;
  $("import-counts").textContent = `${total.toLocaleString()} photos imported — Google Photos: ${s.google || 0}, device: ${s.device || 0}, Takeout: ${s.takeout || 0}.`;
}

async function onFilesChosen(input, statusId) {
  const files = input.files;
  if (!files?.length) return;
  const status = $(statusId);
  const signal = startJob();
  try {
    status.textContent = `Reading ${files.length} files…`;
    const { photos, skipped } = await importFiles(files, {
      signal,
      onProgress: (d, t) => (status.textContent = `Reading dates… ${d} / ${t}`),
    });
    addPhotos(photos);
    const undated = photos.filter((p) => !p.date).length;
    status.textContent = `Added ${photos.length} photos${skipped ? `, skipped ${skipped} non-image files` : ""}${undated ? ` (${undated} without a date → Unsorted)` : ""}.`;
    refreshImportSummary();
  } catch (err) {
    status.textContent = "";
    errorToast(err);
  } finally {
    endJob();
    input.value = "";
  }
}

async function onTakeoutChosen(input) {
  const files = [...(input.files || [])];
  if (!files.length) return;
  const status = $("status-takeout");
  const signal = startJob();
  try {
    const { photos, stats } = await importTakeout(files, {
      signal,
      onStatus: (t) => (status.textContent = t),
      onProgress: (d, t) => (status.textContent = `Matching photos to metadata… ${d} / ${t}`),
    });
    addPhotos(photos);
    status.textContent = `Added ${photos.length} photos (${stats.withJson} dated from JSON, ${photos.filter((p) => !p.date).length} undated).`;
    refreshImportSummary();
  } catch (err) {
    status.textContent = "";
    errorToast(err);
  } finally {
    endJob();
    input.value = "";
  }
}

async function onGoogle() {
  const status = $("status-google");
  // Pop-ups (sign-in, picker) are only allowed directly inside a click, so this
  // takes two clicks the first time: one to sign in, one to open the picker.
  if (!hasValidToken()) {
    try {
      await prepareGoogle();
      await signIn();
      $("btn-google").textContent = "Pick photos";
      status.textContent = "Signed in. Tap “Pick photos” to choose from Google Photos.";
    } catch (err) {
      errorToast(err);
    }
    return;
  }
  const pickerWin = window.open("", "_blank");
  const signal = startJob();
  try {
    status.textContent = "Opening Google Photos…";
    const photos = await pickPhotos(pickerWin, {
      signal,
      onStatus: (t, url) => {
        status.replaceChildren(t);
        if (url) status.append(" ", el("a", { href: url, target: "_blank", rel: "noopener" }, "Open picker"));
      },
    });
    addPhotos(photos);
    status.textContent = `Added ${photos.length} photos from Google Photos. Tap again to pick more.`;
    refreshImportSummary();
  } catch (err) {
    if (pickerWin && !pickerWin.closed) pickerWin.close();
    status.textContent = "";
    errorToast(err);
  } finally {
    endJob();
  }
}

/* ------------------------------------------------------------------ */
/* Organize → score → review                                           */
/* ------------------------------------------------------------------ */

async function runOrganize() {
  if (!state.photos.length) return;
  if (busy) return toast("Please wait for the current task to finish.");
  const signal = startJob();
  progress.start("Organizing your photos", [
    ["dates", "Sorting by date"],
    ["analyse", "Checking photos"],
    ["filters", "Applying free filters"],
    ["dedupe", "Removing duplicates"],
  ]);
  try {
    await organize(settings, {
      signal,
      onPhase: (id, label) => progress.phase(id, label),
      onProgress: (d, t) => progress.set(d, t),
    });
    showPlan();
  } catch (err) {
    errorToast(err);
    show("import");
  } finally {
    endJob();
  }
}

/* ------------------------------------------------------------------ */
/* Plan screen: who is in the photos + what to make                   */
/* ------------------------------------------------------------------ */

const meClusterIds = new Set();
let selfieDescriptors = [];

function candidatesList() {
  return state.photos.filter((p) => p.status === "candidate");
}

function meDescriptors() {
  const fromClusters = state.faceClusters.filter((c) => meClusterIds.has(c.id)).map((c) => c.centroid);
  return [...fromClusters, ...selfieDescriptors, ...(settings.rememberMe ? loadSavedMe() : [])];
}

function retag() {
  const me = meDescriptors();
  state.meDescriptors = me;
  const counts = tagPeople(state.photos.filter((p) => p.faces), me);
  if (settings.rememberMe && (meClusterIds.size || selfieDescriptors.length)) {
    saveMe([...state.faceClusters.filter((c) => meClusterIds.has(c.id)).map((c) => c.centroid), ...selfieDescriptors]);
  }
  return counts;
}

function showPlan() {
  const s = summary();
  const rejectedChips = Object.entries(s.rejected)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => el("span", { class: "chip" }, `${REASONS[k] || k}: ${v}`));
  const months = new Set(candidatesList().map((p) => p.group));
  const camWarn = (s.rejected["saved-image"] || 0) > s.analysed * 0.5;
  $("plan-summary").replaceChildren(...[
    el(
      "div",
      { class: "stats" },
      el("div", { class: "stat" }, el("b", {}, s.total.toLocaleString()), el("span", {}, "imported")),
      el("div", { class: "stat" }, el("b", {}, s.analysed.toLocaleString()), el("span", {}, "in date range")),
      el("div", { class: "stat" }, el("b", {}, s.candidates.toLocaleString()), el("span", {}, `good photos in ${months.size} months`))
    ),
    rejectedChips.length ? el("p", { class: "muted" }, "Removed by free filters:") : null,
    el("div", { class: "chips" }, rejectedChips),
    camWarn
      ? el("p", { class: "chip warn" }, "Over half of your photos were removed for having no camera data. If your source strips metadata, turn off that filter in Settings > Advanced and organize again.")
      : null,
  ].filter(Boolean));

  $("use-me").checked = settings.useMe;
  $("use-none").checked = settings.useNoPeople;
  $("use-others").checked = settings.useOthers;
  $("make-posts").checked = settings.makePosts;
  $("make-stories").checked = settings.makeStories;
  $("make-reels").checked = settings.makeReels;
  $("n-batches").value = settings.gridBatches || 4;
  const tripSel = $("plan-trip");
  tripSel.replaceChildren(
    el("option", { value: "all" }, "All trips"),
    ...state.trips
      .map((t) => [t, t.keys.filter((k) => state.byKey.get(k)?.status === "candidate").length])
      .filter(([, n]) => n)
      .map(([t, n]) => el("option", { value: t.id, selected: state.tripScope === t.id }, `${tripLabel(t)} (${n})`))
  );
  $("n-stories").value = settings.storiesPerMonth || 3;
  $("n-reels").value = settings.reelsPerMonth || 1;
  $("n-frames").value = settings.reelFrames;
  renderPeople();
  show("plan");
}

function renderPeople() {
  const area = $("people-area");
  const cands = candidatesList();
  const unscanned = cands.filter((p) => !p.faces).length;
  const saved = settings.rememberMe ? loadSavedMe().length : 0;

  if (!state.facesScanned || unscanned) {
    area.replaceChildren(
      el("p", {}, `${unscanned.toLocaleString()} photos to scan for faces.${saved ? " Your saved face will be used to find you." : ""}`),
      el("button", { class: "btn primary", type: "button", onclick: runFaceScan }, "Find the photos I'm in"),
      el("p", { class: "hint" }, "Optional. Skip it to use every good photo regardless of who is in it.")
    );
  } else {
    const clusters = state.faceClusters.filter((c) => c.count >= 2).slice(0, 18);
    const shown = clusters.length ? clusters : state.faceClusters.slice(0, 12);
    const grid = el(
      "div",
      { class: "people-grid" },
      shown.map((c) =>
        el(
          "button",
          {
            type: "button",
            class: `person${meClusterIds.has(c.id) ? " me" : ""}`,
            onclick: () => {
              meClusterIds.has(c.id) ? meClusterIds.delete(c.id) : meClusterIds.add(c.id);
              renderPeople();
            },
          },
          el("img", { src: c.crop, alt: "" }),
          el("small", {}, meClusterIds.has(c.id) ? "That's me ✓" : `${c.count} photos`)
        )
      )
    );
    const selfie = el("input", { type: "file", accept: "image/*", multiple: true, onchange: (e) => onSelfies(e.target) });
    area.replaceChildren(...[
      el("p", {}, shown.length ? "Tap your face (tap more than one if you appear differently, e.g. with sunglasses):" : "No repeated faces found."),
      grid,
      el("label", { class: "btn ghost file-btn" }, "Or upload a selfie", selfie),
      selfieDescriptors.length ? el("p", { class: "hint" }, `${selfieDescriptors.length} selfie face(s) added.`) : null,
    ].filter(Boolean));
  }
  updateScope();
}

function updateScope() {
  const scanned = state.facesScanned && candidatesList().every((p) => p.faces);
  const counts = scanned ? retag() : null;
  for (const [id, k] of [["me", "me"], ["none", "none"], ["others", "others"]]) {
    $(`use-${id}`).disabled = !scanned;
    $(`cnt-${id}`).textContent = counts ? `(${counts[k]})` : "";
  }
  if (scanned && !state.meDescriptors.length) $("cnt-me").textContent = "(pick your face above)";
  $("scope-hint").textContent = scanned ? "" : "Scan for faces above to choose by people. Until then every good photo is used.";
  const trip = state.tripScope === "all" ? null : state.trips.find((t) => t.id === state.tripScope);
  const tripKeys = trip ? new Set(trip.keys) : null;
  const inUse = candidatesList().filter((p) => inScope(p, settings) && (!tripKeys || tripKeys.has(p.key))).length;
  $("plan-cost").textContent = `${inUse} photos will be sorted on this device${trip ? ` (trip: ${tripLabel(trip)})` : ""}. Nothing is uploaded.`;
}

async function runFaceScan() {
  const signal = startJob();
  progress.start("Finding people in your photos", [["models", "Loading face models"], ["scan", "Scanning faces (on this device)"]]);
  try {
    progress.phase("models");
    await loadModels();
    progress.phase("scan");
    const cands = candidatesList();
    state.faceClusters = await scanFaces(cands, { signal, onProgress: (d, t) => progress.set(d, t, `${d} of ${t} photos`) });
    state.facesScanned = true;
    // Pre-select clusters matching a saved face.
    const saved = settings.rememberMe ? loadSavedMe() : [];
    if (saved.length) {
      for (const c of state.faceClusters) if (saved.some((m) => euclid(m, c.centroid) < 0.5)) meClusterIds.add(c.id);
    }
  } catch (err) {
    errorToast(err);
  } finally {
    endJob();
    showPlan();
  }
}

function euclid(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += (a[i] - b[i]) ** 2;
  return Math.sqrt(s);
}

async function onSelfies(input) {
  const files = [...(input.files || [])];
  if (!files.length) return;
  try {
    toast("Reading your selfie…", "", 2500);
    const descs = await descriptorsFromSelfies(files);
    if (!descs.length) toast("No clear face found in that photo. Try a well-lit, front-facing selfie.", "error");
    selfieDescriptors.push(...descs);
  } catch (err) {
    errorToast(err);
  }
  renderPeople();
}

function readPlan() {
  const num = (id, lo, hi, d) => {
    const n = Math.round(Number($(id).value));
    return Number.isFinite(n) && n >= lo ? Math.min(hi, n) : d;
  };
  settings.useMe = $("use-me").checked;
  settings.useNoPeople = $("use-none").checked;
  settings.useOthers = $("use-others").checked;
  settings.makePosts = $("make-posts").checked;
  settings.makeStories = $("make-stories").checked;
  settings.makeReels = $("make-reels").checked;
  settings.gridBatches = num("n-batches", 1, 40, 4);
  state.grid.batches = settings.gridBatches;
  state.tripScope = $("plan-trip").value || "all";
  settings.storiesPerMonth = num("n-stories", 1, 30, 3);
  settings.reelsPerMonth = num("n-reels", 1, 5, 1);
  settings.reelFrames = num("n-frames", 3, 10, 6);
  saveSettings(settings);
}

for (const id of ["use-me", "use-none", "use-others", "make-posts", "make-stories", "make-reels", "n-batches", "plan-trip", "n-stories", "n-reels", "n-frames"]) {
  $(id).addEventListener("change", () => {
    readPlan();
    updateScope();
  });
}

async function runBuild() {
  readPlan();
  if (!settings.makePosts && !settings.makeStories && !settings.makeReels) {
    return toast("Choose at least one: posts, stories or reels.", "error");
  }
  if (state.facesScanned && !settings.useMe && !settings.useNoPeople && !settings.useOthers) {
    return toast("Choose which photos to use.", "error");
  }
  if (state.facesScanned && settings.useMe && !state.meDescriptors.length && !settings.useNoPeople && !settings.useOthers) {
    return toast("Tap your face (or upload a selfie) so I can find the photos you're in.", "error");
  }
  // Faces are needed to tell portraits of her from landscapes: scan on this device if not done yet.
  const unscanned = candidatesList().filter((p) => !p.faces);
  if (unscanned.length) {
    const signal = startJob();
    progress.start("Sorting your photos", [["models", "Loading face models"], ["scan", "Finding faces (on this device)"]]);
    try {
      progress.phase("models");
      await loadModels();
      progress.phase("scan");
      state.faceClusters = await scanFaces(candidatesList(), { signal, onProgress: (d, t) => progress.set(d, t, `${d} of ${t} photos`) });
      state.facesScanned = true;
      retag();
    } catch (err) {
      errorToast(err);
      if (err?.name === "AbortError") return showPlan();
      toast("Face finding failed; photos are sorted without it (portraits may be classed as landscapes).", "error", 9000);
    } finally {
      endJob();
    }
  }
  sortCandidates();
  assignFormats(settings, { resort: true });
  review.view.filter = settings.makePosts ? "grid" : "all";
  showReview();
}

/* ------------------------------------------------------------------ */
/* Review                                                              */
/* ------------------------------------------------------------------ */

const review = createReview($("review"), {
  onGridSwap(i, j) {
    gridSwap(i, j);
    refreshReview();
  },
  onGridNext(i) {
    gridToNextBatch(i, settings);
    refreshReview();
  },
  onGridRemove(i) {
    gridRemove(i, settings);
    refreshReview();
    toast("Removed from the grid; the slot was refilled. Use Swap in “By month” or “+ Batch” to bring photos back.", "", 4000);
  },
  onResort() {
    sortCandidates();
    assignFormats(settings, { resort: true });
    refreshReview();
    toast("Re-sorted. Your manual placements were reset.");
  },
  onAddBatch() {
    gridAddBatch(settings);
    settings.gridBatches = state.grid.batches;
    saveSettings(settings);
    refreshReview();
  },
  onTrip(id) {
    state.tripScope = id;
    assignFormats(settings, { resort: true });
    review.view.filter = "grid";
    syncTabs();
    refreshReview();
  },
  onFavorite(p) {
    p.favorite = !p.favorite;
    // Re-score this photo (favourite is 10% of the score); its grid place stays.
    sortPhotos([p], { hasMe: state.meDescriptors.length > 0, compareWith: candidatesList() });
    refreshReview();
  },
  onCrop(p) {
    openCrop(p);
  },
  onRemove(p) {
    removeFromSelection(p, settings);
    refreshReview(p.group);
  },
  onSwap(p) {
    openSwap(p.format === "post" ? null : p.group, { replacing: p });
  },
  onAdd(group, format, reelId) {
    openSwap(format === "post" ? null : group, { format: format || "post", reelId });
  },
  onFormat(p, format) {
    changeFormat(p, format, settings);
    refreshReview(p.group);
  },
});

function refreshReview(group) {
  if (group) review.renderMonth(group);
  else review.render();
  updateReviewStats();
}

function syncTabs() {
  for (const x of $("format-tabs").children) x.classList.toggle("active", x.dataset.format === review.view.filter);
}

function showReview() {
  syncTabs();
  review.render();
  updateReviewStats();
  show("review");
}

function updateReviewStats() {
  const c = { post: 0, story: 0, reel: 0 };
  for (const p of state.photos) if (p.format) c[p.format]++;
  const low = state.photos.filter((p) => p.format === "post" && p.sort?.lowFit).length;
  const borders = state.photos.filter((p) => p.format === "post" && p.crop?.mode && p.crop.mode !== "crop").length;
  $("review-stats").textContent = `${c.post} grid posts in ${state.grid.batches} batches · ${c.story} stories · ${state.reels.size} reels (${c.reel} frames)${low ? ` · ${low} low theme fit` : ""}${borders ? ` · ${borders} with a border` : ""}`;
}

$("format-tabs").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-format]");
  if (!b) return;
  review.view.filter = b.dataset.format;
  review.view.selected = -1;
  syncTabs();
  review.render();
});

function setBefore(before) {
  review.view.before = before;
  $("btn-before").classList.toggle("active", before);
  $("btn-after").classList.toggle("active", !before);
  review.render();
}
$("btn-before").addEventListener("click", () => setBefore(true));
$("btn-after").addEventListener("click", () => setBefore(false));
$("strength").addEventListener("input", (e) => ($("strength-val").textContent = `${e.target.value}%`));
$("strength").addEventListener("change", (e) => {
  const v = Number(e.target.value) / 100;
  review.view.strength = v;
  setFilterStrength(v);
  settings.filterStrength = v;
  saveSettings(settings);
  review.render();
});

/* ---------------- crop check dialog ---------------- */

let cropCtx = null;

function openCrop(p) {
  const m = p.metrics;
  cropCtx = { p, crop: JSON.parse(JSON.stringify(p.crop || autoCrop(p))), W: m.width, H: m.height };
  if (!cropCtx.crop.rect) cropCtx.crop.rect = autoCrop(p).rect;
  $("crop-img").src = p.thumbUrl;
  $("crop-category").replaceChildren(...Object.entries(CATEGORIES).map(([k, c]) => el("option", { value: k, selected: p.sort?.category === k }, c.label)));
  $("crop-notes").textContent = "Measuring…";
  ensureEdit(p).then((adj) => {
    $("crop-notes").textContent = [
      p.sort ? `Scene: ${sceneLabel(p.sort.scene)}${p.sort.scene?.confident ? "" : " (not certain, so no scene-specific adjustment)"} · score ${p.sort.score}/100 · theme fit ${Math.round(p.sort.themeFit * 100)}%${p.sort.lowFit ? " (low theme fit)" : ""}.` : "",
      `Applied: ${editReport(adj).join(" · ")}.`,
    ].filter(Boolean).join(" ");
  });
  $("crop-wipe").value = 100;
  $("crop-out").closest(".compare").style.setProperty("--wipe", "100%");
  const max = Math.min(1, (m.height * 0.8) / m.width);
  $("crop-zoom").value = Math.round(Math.min(100, (cropCtx.crop.rect.w / max) * 100));
  $("dlg-crop").showModal();
  requestAnimationFrame(drawCrop);
}

function maxCropW() {
  const { W, H } = cropCtx;
  return Math.min(1, (H * 0.8) / W);
}

function drawCrop() {
  if (!cropCtx) return;
  const { crop, W, H } = cropCtx;
  const r = crop.rect;
  const box = $("crop-box");
  box.style.left = `${r.x * 100}%`;
  box.style.top = `${r.y * 100}%`;
  box.style.width = `${r.w * 100}%`;
  box.style.height = `${r.h * 100}%`;
  box.hidden = crop.mode !== "crop";
  box.querySelector(".crop-safe").style.setProperty("--safe", `${((1 - GRID_SAFE) / 2) * 100}%`);
  $("crop-stage").style.aspectRatio = `${W} / ${H}`;
  $("crop-stage").style.width = `min(100%, calc(58vh * ${(W / H).toFixed(4)}))`;
  for (const b of $("dlg-crop").querySelectorAll("[data-mode]")) b.classList.toggle("active", b.dataset.mode === crop.mode);
  $("crop-reason").textContent = crop.reason && crop.mode !== "crop" ? `Border suggested: ${crop.reason}.` : crop.reason ? `Note: ${crop.reason}.` : "";
  updateCropPreview();
}

let cropPreviewTimer = 0;
function updateCropPreview() {
  clearTimeout(cropPreviewTimer);
  cropPreviewTimer = setTimeout(async () => {
    const { p, crop } = cropCtx || {};
    if (!p) return;
    const tmp = { ...p, crop, key: `${p.key}-crop` };
    const url = await editedThumb(tmp, { strength: review.view.strength });
    $("crop-out").src = url;
    $("crop-grid").src = url;
    $("crop-before").src = await editedThumb(tmp, { before: true });
  }, 120);
}

function setCropRect(cx, cy, w) {
  const { W, H, crop } = cropCtx;
  const h = (w * W) / (H * 0.8);
  const x = Math.max(0, Math.min(1 - w, cx - w / 2));
  const y = Math.max(0, Math.min(1 - h, cy - h / 2));
  crop.rect = { x, y, w, h };
  crop.manual = true;
  drawCrop();
}

(() => {
  const stage = $("crop-stage");
  let drag = null;
  stage.addEventListener("pointerdown", (e) => {
    if (!cropCtx || cropCtx.crop.mode !== "crop") return;
    const r = cropCtx.crop.rect;
    drag = { x: e.clientX, y: e.clientY, cx: r.x + r.w / 2, cy: r.y + r.h / 2 };
    stage.setPointerCapture(e.pointerId);
  });
  stage.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const b = stage.getBoundingClientRect();
    setCropRect(drag.cx + (e.clientX - drag.x) / b.width, drag.cy + (e.clientY - drag.y) / b.height, cropCtx.crop.rect.w);
  });
  const end = () => (drag = null);
  stage.addEventListener("pointerup", end);
  stage.addEventListener("pointercancel", end);
})();

$("crop-wipe").addEventListener("input", (e) => $("crop-out").closest(".compare").style.setProperty("--wipe", `${e.target.value}%`));

$("crop-zoom").addEventListener("input", (e) => {
  const r = cropCtx.crop.rect;
  setCropRect(r.x + r.w / 2, r.y + r.h / 2, (maxCropW() * Number(e.target.value)) / 100);
});

$("dlg-crop").addEventListener("click", (e) => {
  const b = e.target.closest("[data-mode]");
  if (!b || !cropCtx) return;
  cropCtx.crop.mode = b.dataset.mode;
  cropCtx.crop.manual = true;
  drawCrop();
});

$("btn-crop-auto").addEventListener("click", () => {
  if (!cropCtx) return;
  cropCtx.crop = autoCrop(cropCtx.p);
  $("crop-zoom").value = 100;
  drawCrop();
});

$("dlg-crop").addEventListener("close", () => {
  const ctx = cropCtx;
  cropCtx = null;
  if (!ctx || $("dlg-crop").returnValue !== "save") return;
  const { p, crop } = ctx;
  p.crop = crop;
  const cat = $("crop-category").value;
  if (cat && cat !== p.sort?.category) {
    p.categoryOverride = cat;
    sortPhotos([p], { hasMe: state.meDescriptors.length > 0, compareWith: candidatesList() });
    p.crop = crop; // keep her crop
  }
  refreshReview();
});

/* ---------------- swap / add dialog ---------------- */

let swapCtx = null;

function openSwap(group, ctx) {
  swapCtx = { group, ...ctx };
  const where = group ? groupLabel(group) : "best photos not in the grid";
  $("swap-title").textContent = ctx.replacing
    ? `Swap photo · ${where}`
    : `Add ${ctx.format === "reel" ? "reel frame" : ctx.format === "post" ? "grid post" : ctx.format} · ${where}`;
  $("swap-show-filtered").checked = false;
  renderSwapGrid();
  $("dlg-swap").showModal();
}

function renderSwapGrid() {
  const showFiltered = $("swap-show-filtered").checked;
  const list = swapCtx.group
    ? swapCandidates(swapCtx.group).filter((p) => showFiltered || p.status === "candidate")
    : state.photos
        .filter((p) => p.metrics && p.status !== "out-of-range" && p.format !== "post" && (showFiltered || (p.status === "candidate" && inScope(p, settings))))
        .sort((a, b) => (b.status === "candidate") - (a.status === "candidate") || (b.sort?.score ?? 0) - (a.sort?.score ?? 0));
  const grid = $("swap-grid");
  if (!list.length) {
    grid.replaceChildren(el("p", { class: "empty" }, showFiltered ? "No other photos." : "No other good photos. Tick the box above to see filtered ones."));
    return;
  }
  grid.replaceChildren(
    ...list.slice(0, 200).map((p) => {
      const img = el("img", { src: p.thumbUrl, alt: "", loading: "lazy" });
      const f = el("div", { class: "frame" }, img);
      if (p.sort) f.append(el("span", { class: "badge" }, `${p.sort.score}`));
      return el(
        "button",
        { type: "button", class: "swap-item", onclick: () => choose(p) },
        f,
        el("small", {}, p.status === "rejected" ? REASONS[p.rejectReason] || "Filtered" : CATEGORIES[p.sort?.category]?.label || "Not sorted")
      );
    })
  );
}

function choose(p) {
  const { group, replacing, format, reelId } = swapCtx;
  if (!p.sort && p.metrics) sortPhotos([p], { hasMe: state.meDescriptors.length > 0, compareWith: gridPool(settings) });
  if (replacing) swap(replacing, p, settings);
  else {
    let id = reelId;
    if (format === "reel" && !id) {
      id = [...state.reels.values()].find((r) => r.group === group)?.id || `${group}-reel1`;
    }
    placeInto(p, format, id, settings);
    if (format === "reel" && !state.reels.has(id)) state.reels.set(id, { id, group });
  }
  $("dlg-swap").close();
  refreshReview(format === "post" || replacing?.format === "post" ? null : group);
}

$("swap-show-filtered").addEventListener("change", renderSwapGrid);

/* ---------------- download ---------------- */

function openDownload() {
  const years = [...new Set(state.photos.filter((p) => p.format).map((p) => (p.group === "unsorted" ? "unsorted" : p.group.slice(0, 4))))].sort().reverse();
  const scope = $("download-scope");
  scope.replaceChildren(
    ...(state.grid.order.some(Boolean) ? [el("option", { value: "grid" }, "Grid batches, in order (for Muse)")] : []),
    el("option", { value: "all" }, "Everything, by month (incl. stories and reels)"),
    ...years.map((y) => el("option", { value: y }, y === "unsorted" ? "Unsorted, by month" : `${y}, by month`))
  );
  updatePlan();
  runValidation();
  $("btn-save-folder").hidden = !canSaveToFolder();
  $("btn-save-library").hidden = !libraryEnabled;
  $("download-progress").hidden = true;
  $("download-text").textContent = "";
  $("dlg-download").showModal();
}

function updatePlan() {
  const scope = $("download-scope").value;
  const plan = planExport(scope);
  $("download-plan").textContent = `${plan.photoCount} photos → ${plan.files.length} files, edited with Bright Travel Diary at ${Math.round(review.view.strength * 100)}%.`;
  $("download-hint").innerHTML =
    scope === "grid"
      ? "Saved as <code>Batch 01 / Carousel 1 / 01-…jpg, 02-…, 03-…</code> (each grid row is a carousel), 4:5 at 1080 × 1350, sRGB JPEG quality 92, plus <code>theme.json</code> with the filter recipe and every photo's adjustments. Originals are not changed."
      : "Saved as <code>Year / MM - Month / Posts · Stories · Reels</code> (posts 4:5, stories and reels 9:16), plus <code>theme.json</code>. Originals are not changed.";
  return plan;
}

/* Validation before download: every photo must have its edit applied, faces bright enough,
   highlights not blown. Download stays blocked until every photo passes. */
let validation = { token: 0, ok: false, failures: [] };

async function runValidation() {
  const token = ++validation.token;
  validation.ok = false;
  const buttons = ["btn-save-zip", "btn-save-folder", "btn-save-library"].map($);
  buttons.forEach((b) => (b.disabled = true));
  const box = $("download-check");
  box.replaceChildren(el("p", { class: "muted" }, "Checking every photo before download…"));
  const { photos } = planExport($("download-scope").value);
  const failures = [];
  let done = 0;
  for (const p of photos) {
    if (token !== validation.token) return;
    try {
      const r = await validatePhoto(p, review.view.strength);
      if (!r.ok) failures.push({ p, problems: r.problems });
    } catch (err) {
      failures.push({ p, problems: [`could not be checked (${err.message})`] });
    }
    box.firstChild.textContent = `Checking every photo before download… ${++done} of ${photos.length}`;
  }
  if (token !== validation.token) return;
  validation = { token, ok: !failures.length, failures };
  if (!failures.length) {
    box.replaceChildren(el("p", { class: "muted" }, `✓ All ${photos.length} photos checked: edit applied, faces visible, no blown highlights.`));
    buttons.forEach((b) => (b.disabled = false));
    return;
  }
  box.replaceChildren(
    el("p", {}, el("b", {}, `Download blocked: ${failures.length} photo${failures.length === 1 ? "" : "s"} failed the check.`), " Fix the crop or remove / swap these photos, then open Download again."),
    el(
      "ul",
      { class: "validate-list" },
      failures.map(({ p, problems }) =>
        el(
          "li",
          {},
          `${p.name}: ${problems.join("; ")} `,
          el("button", { type: "button", class: "btn ghost small", onclick: () => ($("dlg-download").close(), openCrop(p)) }, "Edit"),
          " ",
          p.format === "post"
            ? el("button", { type: "button", class: "btn ghost small danger", onclick: () => (removeFromSelection(p, settings), refreshReview(), updatePlan(), runValidation()) }, "Remove")
            : null
        )
      )
    )
  );
}

async function doExport(kind) {
  if (busy) return toast("Please wait for the current task to finish.");
  if (!validation.ok) return toast("Download is blocked until every photo passes the check.", "error");
  const plan = updatePlan();
  const signal = startJob();
  const bar = $("download-bar");
  $("download-progress").hidden = false;
  const onProgress = (d, t) => {
    bar.style.width = `${Math.round((d / t) * 100)}%`;
    $("download-text").textContent = `Preparing ${d} of ${t} files…`;
  };
  try {
    if (kind === "folder") {
      await exportToFolder(plan, { signal, onProgress });
      $("download-text").textContent = "Saved to the folder you chose.";
    } else if (kind === "library") {
      // Grid saves go into their own dated folder so a later save does not overwrite "Batch 01".
      const scope = $("download-scope").value;
      const stamp = new Date().toISOString().slice(0, 16).replace("T", " ").replace(":", "-");
      const libPlan = scope === "grid" ? { ...plan, files: plan.files.map((f) => ({ ...f, path: `Grid ${stamp}/${f.path}` })) } : plan;
      const { failed } = await saveToLibrary(libPlan, {
        signal,
        onProgress: (d, t) => {
          bar.style.width = `${Math.round((d / t) * 100)}%`;
          $("download-text").textContent = `Saving ${d} of ${t} files to your library…`;
        },
      });
      $("download-text").textContent = failed
        ? `Saved, but ${failed} files failed. Try again to retry them (existing files are overwritten, not duplicated).`
        : "Saved to My library. Open it from the photo icon at the top.";
    } else {
      const blob = await exportToZip(plan, { signal, onProgress });
      const scope = $("download-scope").value;
      triggerDownload(blob, scope === "grid" ? "bright-travel-diary-grid.zip" : `instagram-photos-${scope}.zip`);
      $("download-text").textContent = `Zip ready (${(blob.size / 1048576).toFixed(1)} MB).`;
    }
  } catch (err) {
    if (err?.name !== "AbortError" || kind !== "folder") errorToast(err);
    $("download-text").textContent = "";
  } finally {
    endJob();
  }
}

$("download-scope").addEventListener("change", () => (updatePlan(), runValidation()));
$("btn-save-zip").addEventListener("click", () => doExport("zip"));
$("btn-save-folder").addEventListener("click", () => doExport("folder"));
$("btn-save-library").addEventListener("click", () => doExport("library"));

/* ---------------- library ---------------- */

async function openLibrary() {
  if (busy) return toast("Please wait for the current task to finish.");
  const current = [...document.querySelectorAll(".screen")].find((s) => !s.hidden);
  if (current && current.id !== "screen-library") returnScreen = current.id.replace("screen-", "");
  show("library");
  await renderLibrary($("library"), {
    toast,
    download: async (paths, name) => {
      const prog = $("library-progress");
      try {
        const blob = await zipFiles(paths, { onProgress: (d, t) => (prog.textContent = `Preparing ${d} of ${t} files…`) });
        triggerDownload(blob, name);
        prog.textContent = "";
      } catch (err) {
        prog.textContent = "";
        errorToast(err);
      }
    },
  });
}

$("btn-library").addEventListener("click", openLibrary);

/* ---------------- account ---------------- */

async function authPost(path, body) {
  const res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(out.error || `Request failed (${res.status})`);
  return out;
}

$("btn-signout").addEventListener("click", async () => {
  await fetch("/api/auth/logout", { method: "POST" }).catch(() => {});
  location.href = "/login/";
});

$("btn-change-pw").addEventListener("click", async () => {
  try {
    await authPost("/api/auth/password", { current: $("pw-current").value, password: $("pw-new").value });
    $("pw-current").value = $("pw-new").value = "";
    toast("Password changed.");
  } catch (err) {
    toast(err.message, "error");
  }
});

$("btn-add-user").addEventListener("click", async () => {
  try {
    await authPost("/api/auth/users", { email: $("nu-email").value, password: $("nu-pass").value });
    toast(`Added ${$("nu-email").value}. Give them the temporary password; they'll choose their own at first sign-in.`, "", 9000);
    $("nu-email").value = $("nu-pass").value = "";
  } catch (err) {
    toast(err.message, "error");
  }
});
$("btn-library-back").addEventListener("click", () => show(returnScreen));
$("btn-download").addEventListener("click", openDownload);

/* ------------------------------------------------------------------ */
/* Settings                                                            */
/* ------------------------------------------------------------------ */

const form = $("settings-form");
const FILTER_KEYS = ["fromDate", "toDate", "includeUnsorted", "minWidth", "blurThreshold", "darkMean", "brightMean", "dupDistance", "requireCameraExif"];

function fillSettings(s) {
  for (const [k, v] of Object.entries(s)) {
    const f = form.elements[k];
    if (!f) continue;
    if (f.type === "checkbox") f.checked = Boolean(v);
    else f.value = v ?? "";
  }
}

function readSettings() {
  const s = { ...settings };
  for (const k of Object.keys(defaults())) {
    const f = form.elements[k];
    if (!f) continue;
    if (f.type === "checkbox") s[k] = f.checked;
    else if (f.type === "number") s[k] = f.value === "" ? defaults()[k] : Number(f.value);
    else s[k] = f.value.trim();
  }
  return s;
}

$("btn-settings").addEventListener("click", () => {
  fillSettings(settings);
  $("dlg-settings").showModal();
});

form.addEventListener("click", (e) => {
  const b = e.target.closest("button[data-years]");
  if (!b) return;
  const tmp = setYearsBack({}, Number(b.dataset.years));
  form.elements.fromDate.value = tmp.fromDate;
  form.elements.toDate.value = "";
});

$("btn-reset-settings").addEventListener("click", () => fillSettings({ ...defaults(), accessCode: settings.accessCode }));

$("dlg-settings").addEventListener("close", async () => {
  if ($("dlg-settings").returnValue !== "save") return;
  const before = settings;
  settings = readSettings();
  saveSettings(settings);
  // Reload to apply the validation/clamping in loadSettings.
  settings = loadSettings();
  checkBackend();
  if (!state.organized || busy) return;
  if (!settings.rememberMe && before.rememberMe) forgetMe();
  const filtersChanged = FILTER_KEYS.some((k) => before[k] !== settings[k]);
  if (filtersChanged) {
    toast("Settings saved. Re-organizing with the new filters…");
    await runOrganize();
  } else toast("Settings saved.");
});

/* ------------------------------------------------------------------ */
/* Wiring                                                              */
/* ------------------------------------------------------------------ */

$("input-files").addEventListener("change", (e) => onFilesChosen(e.target, "status-device"));
$("input-folder").addEventListener("change", (e) => onFilesChosen(e.target, "status-device"));
$("input-takeout").addEventListener("change", (e) => onTakeoutChosen(e.target));

/* ---------------- drag & drop upload (photos, folders, Takeout zips) ---------------- */

async function filesFromDrop(dt) {
  const items = [...(dt.items || [])].map((i) => i.webkitGetAsEntry?.()).filter(Boolean);
  if (!items.some((e) => e.isDirectory)) return [...dt.files];
  const out = [];
  const walk = async (entry) => {
    if (entry.isFile) out.push(await new Promise((res, rej) => entry.file(res, rej)));
    else if (entry.isDirectory) {
      const reader = entry.createReader();
      let batch;
      do {
        batch = await new Promise((res, rej) => reader.readEntries(res, rej));
        for (const e of batch) await walk(e);
      } while (batch.length);
    }
  };
  for (const e of items) await walk(e);
  return out;
}

(() => {
  const zone = $("dropzone");
  let depth = 0;
  const onImport = () => !$("screen-import").hidden;
  window.addEventListener("dragenter", (e) => {
    if (!onImport() || !e.dataTransfer?.types?.includes("Files")) return;
    depth++;
    zone.classList.add("over");
  });
  window.addEventListener("dragleave", () => {
    if (--depth <= 0) {
      depth = 0;
      zone.classList.remove("over");
    }
  });
  window.addEventListener("dragover", (e) => {
    if (onImport() && e.dataTransfer?.types?.includes("Files")) e.preventDefault();
  });
  window.addEventListener("drop", async (e) => {
    if (!onImport() || !e.dataTransfer?.files?.length) return;
    e.preventDefault();
    depth = 0;
    zone.classList.remove("over");
    if (busy) return toast("Please wait for the current task to finish.");
    const files = await filesFromDrop(e.dataTransfer);
    const zips = files.filter((f) => /\.zip$/i.test(f.name));
    const images = files.filter((f) => !/\.zip$/i.test(f.name));
    if (images.length) await onFilesChosen({ files: images, set value(_) {} }, "status-device");
    if (zips.length) await onTakeoutChosen({ files: zips, set value(_) {} });
  });
})();
$("btn-google").addEventListener("click", onGoogle);
$("btn-organize").addEventListener("click", runOrganize);
$("btn-build").addEventListener("click", runBuild);
$("btn-plan-back").addEventListener("click", () => show("import"));
$("btn-change-plan").addEventListener("click", showPlan);
$("btn-forget-me").addEventListener("click", () => {
  forgetMe();
  meClusterIds.clear();
  selfieDescriptors = [];
  toast("Your saved face was removed from this device.");
});
$("btn-cancel").addEventListener("click", () => busy?.abort());
$("btn-home").addEventListener("click", () => {
  if (!busy) show("import");
});
$("btn-clear").addEventListener("click", async () => {
  if (!confirm("Remove all imported photos from this session? Cached scores and captions are kept.")) return;
  releaseFaces(state.photos);
  clearAll();
  meClusterIds.clear();
  selfieDescriptors = [];
  await clearStore("blobs");
  for (const id of ["status-google", "status-device", "status-takeout"]) $(id).textContent = "";
  refreshImportSummary();
});

window.addEventListener("beforeunload", (e) => {
  if (state.photos.length) {
    e.preventDefault();
    e.returnValue = "";
  }
});

review.view.strength = settings.filterStrength || 1;
setFilterStrength(review.view.strength);
$("strength").value = Math.round(review.view.strength * 100);
$("strength-val").textContent = `${$("strength").value}%`;
state.grid.batches = settings.gridBatches || 4;

checkBackend();
refreshImportSummary();
show("import");

// Expose for debugging in the console.
window.__photoOrganizer = { state, summary, photosInGroup };
