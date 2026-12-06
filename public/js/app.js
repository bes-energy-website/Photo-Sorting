// App controller: screens, import, settings, review actions and download.

import { loadSettings, saveSettings, defaults, setYearsBack } from "./settings.js";
import { getServerConfig } from "./api.js";
import { importFiles } from "./sources/files.js";
import { importTakeout } from "./sources/takeout.js";
import { prepareGoogle, signIn, hasValidToken, pickPhotos } from "./sources/gphotos.js";
import {
  state, addPhotos, clearAll, organize, applyCachedScores, score, assignFormats, restoreCaptions,
  generateCaptions, removeFromSelection, swap, placeInto, changeFormat, swapCandidates, summary, photosInGroup, inScope,
} from "./pipeline.js";
import { REASONS } from "./filters.js";
import { createReview } from "./review.js";
import { planExport, exportToFolder, exportToZip, triggerDownload, canSaveToFolder } from "./download.js";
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
    if (!cfg.aiConfigured) notes.push("the Worker has no <code>ANTHROPIC_API_KEY</code>, so AI scoring and captions are unavailable");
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
    await applyCachedScores(settings);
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
  $("n-posts").value = settings.postsPerMonth || 5;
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
  const need = state.photos.filter((p) => p.status === "candidate" && !p.ai && inScope(p, settings)).length;
  const inUse = candidatesList().filter((p) => inScope(p, settings)).length;
  $("plan-cost").textContent = `${inUse} photos will be considered. ${need ? `${need} need AI scoring (small previews are sent to your Worker; each photo is scored once).` : "All are already scored."}`;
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
  settings.postsPerMonth = num("n-posts", 1, 30, 5);
  settings.storiesPerMonth = num("n-stories", 1, 30, 3);
  settings.reelsPerMonth = num("n-reels", 1, 5, 1);
  settings.reelFrames = num("n-frames", 3, 10, 6);
  saveSettings(settings);
}

for (const id of ["use-me", "use-none", "use-others", "make-posts", "make-stories", "make-reels", "n-posts", "n-stories", "n-reels", "n-frames"]) {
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
  const need = state.photos.filter((p) => p.status === "candidate" && !p.ai && inScope(p, settings)).length;
  if (need) {
    const signal = startJob();
    progress.start("Scoring with AI", [["score", "Scoring Instagram suitability"]]);
    progress.phase("score");
    try {
      const res = await score(settings, { signal, onProgress: (d, t) => progress.set(d, t, `${d} of ${t} photos scored`) });
      if (res.failed) toast(`${res.failed} photos could not be scored and were skipped. Build again later to retry them.`, "error", 9000);
    } catch (err) {
      errorToast(err);
      showPlan();
      return;
    } finally {
      endJob();
    }
  }
  assignFormats(settings);
  await restoreCaptions();
  showReview();
}

/* ------------------------------------------------------------------ */
/* Review                                                              */
/* ------------------------------------------------------------------ */

const review = createReview($("review"), {
  onRemove(p) {
    removeFromSelection(p);
    review.renderMonth(p.group);
    updateReviewStats();
  },
  onSwap(p) {
    openSwap(p.group, { replacing: p });
  },
  onAdd(group, format, reelId) {
    openSwap(group, { format: format || "post", reelId });
  },
  onFormat(p, format) {
    changeFormat(p, format);
    review.renderMonth(p.group);
    updateReviewStats();
  },
  async onRegen(p) {
    await captionJob({ photos: [p], regenerate: true }, [p.group]);
  },
  async onReelRegen(reel) {
    await captionJob({ reels: [reel], regenerate: true }, [reel.group]);
  },
  async onGroupCaptions(groups) {
    const set = new Set(groups);
    await captionJob(
      {
        photos: state.photos.filter((p) => set.has(p.group) && (p.format === "post" || p.format === "story")),
        reels: [...state.reels.values()].filter((r) => set.has(r.group)),
      },
      groups
    );
  },
});

function showReview() {
  review.render();
  updateReviewStats();
  show("review");
}

function updateReviewStats() {
  const c = { post: 0, story: 0, reel: 0 };
  for (const p of state.photos) if (p.format) c[p.format]++;
  const captioned = state.photos.filter((p) => p.format === "post" && p.caption?.caption).length;
  $("review-stats").textContent = `${c.post} posts (${captioned} captioned) · ${c.story} stories · ${state.reels.size} reels (${c.reel} frames)`;
}

async function captionJob(what, groups) {
  const photos = what.photos || [];
  const reels = what.reels || [];
  const total = photos.filter((p) => what.regenerate || !p.caption).length + reels.filter((r) => what.regenerate || !r.caption).length;
  if (!total) {
    toast("Those already have captions. Use ↻ on a photo to regenerate one.");
    return;
  }
  const signal = startJob();
  toast(`Writing captions for ${total} item${total === 1 ? "" : "s"}…`, "", 3000);
  try {
    await generateCaptions(what, settings, { signal, onProgress: () => {} });
    toast("Captions ready.");
  } catch (err) {
    errorToast(err);
  } finally {
    endJob();
    for (const g of groups) review.renderMonth(g);
    updateReviewStats();
  }
}

$("btn-captions-all").addEventListener("click", () => {
  const groups = [...new Set(state.photos.filter((p) => p.format).map((p) => p.group))];
  captionJob(
    { photos: state.photos.filter((p) => p.format === "post" || p.format === "story"), reels: [...state.reels.values()] },
    groups
  );
});

$("format-tabs").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-format]");
  if (!b) return;
  for (const x of $("format-tabs").children) x.classList.toggle("active", x === b);
  review.view.filter = b.dataset.format;
  review.render();
});

$("post-crop").addEventListener("change", (e) => {
  review.view.postCrop = e.target.value;
  review.render();
});

/* ---------------- swap / add dialog ---------------- */

let swapCtx = null;

function openSwap(group, ctx) {
  swapCtx = { group, ...ctx };
  $("swap-title").textContent = ctx.replacing
    ? `Swap photo · ${groupLabel(group)}`
    : `Add ${ctx.format === "reel" ? "reel frame" : ctx.format} · ${groupLabel(group)}`;
  $("swap-show-filtered").checked = false;
  renderSwapGrid();
  $("dlg-swap").showModal();
}

function renderSwapGrid() {
  const showFiltered = $("swap-show-filtered").checked;
  let list = swapCandidates(swapCtx.group).filter((p) => showFiltered || p.status === "candidate");
  const grid = $("swap-grid");
  if (!list.length) {
    grid.replaceChildren(el("p", { class: "empty" }, showFiltered ? "No other photos from this month." : "No other good photos this month. Tick the box above to see filtered ones."));
    return;
  }
  grid.replaceChildren(
    ...list.slice(0, 200).map((p) => {
      const img = el("img", { src: p.thumbUrl, alt: "", loading: "lazy" });
      const f = el("div", { class: "frame" }, img);
      if (p.ai) f.append(el("span", { class: "badge" }, `★ ${p.ai.score}`));
      return el(
        "button",
        { type: "button", class: "swap-item", onclick: () => choose(p) },
        f,
        el("small", {}, p.status === "rejected" ? REASONS[p.rejectReason] || "Filtered" : p.ai ? p.ai.note || "Candidate" : "Not scored")
      );
    })
  );
}

function choose(p) {
  const { group, replacing, format, reelId } = swapCtx;
  if (replacing) swap(replacing, p);
  else {
    let id = reelId;
    if (format === "reel" && !id) {
      id = [...state.reels.values()].find((r) => r.group === group)?.id || `${group}-reel1`;
    }
    placeInto(p, format, id);
    if (format === "reel" && !state.reels.has(id)) state.reels.set(id, { id, group, caption: null });
  }
  $("dlg-swap").close();
  review.renderMonth(group);
  updateReviewStats();
}

$("swap-show-filtered").addEventListener("change", renderSwapGrid);

/* ---------------- download ---------------- */

function openDownload() {
  const years = [...new Set(state.photos.filter((p) => p.format).map((p) => (p.group === "unsorted" ? "unsorted" : p.group.slice(0, 4))))].sort().reverse();
  const scope = $("download-scope");
  scope.replaceChildren(
    el("option", { value: "all" }, "Everything"),
    ...years.map((y) => el("option", { value: y }, y === "unsorted" ? "Unsorted" : y))
  );
  updatePlan();
  $("btn-save-folder").hidden = !canSaveToFolder();
  $("btn-save-library").hidden = !libraryEnabled;
  $("download-progress").hidden = true;
  $("download-text").textContent = "";
  $("dlg-download").showModal();
}

function updatePlan() {
  const plan = planExport($("download-scope").value);
  const missing = state.photos.filter((p) => p.format === "post" && !p.caption?.caption).length;
  $("download-plan").textContent = `${plan.photoCount} photos → ${plan.files.length} files.${missing ? ` ${missing} posts have no caption yet.` : ""}`;
  return plan;
}

async function doExport(kind) {
  if (busy) return toast("Please wait for the current task to finish.");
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
      const { failed } = await saveToLibrary(plan, {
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
      triggerDownload(blob, `instagram-photos-${scope === "all" ? "all" : scope}.zip`);
      $("download-text").textContent = `Zip ready (${(blob.size / 1048576).toFixed(1)} MB).`;
    }
  } catch (err) {
    if (err?.name !== "AbortError" || kind !== "folder") errorToast(err);
    $("download-text").textContent = "";
  } finally {
    endJob();
  }
}

$("download-scope").addEventListener("change", updatePlan);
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

checkBackend();
refreshImportSummary();
show("import");

// Expose for debugging in the console.
window.__photoOrganizer = { state, summary, photosInGroup };
