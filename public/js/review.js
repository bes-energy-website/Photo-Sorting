// Review screen.
//  Grid:   the Instagram profile grid preview, batch by batch (3:4 tiles; each row is a carousel of 3).
//          Drag (or tap one, then another) to swap, move to the next batch, remove, crop.
//  Trips:  photos grouped by trip (date gaps and GPS), to build the grid from one trip at a time.
//  All / Posts / Stories / Reels: the Year > Month view.

import { state, groupsInOrder, selected, reelFrames, photosInGroup, gridPhotos } from "./pipeline.js";
import { CATEGORIES, gridWarnings, tripLabel, slotType, sceneLabel } from "./sorter.js";
import { REASONS } from "./filters.js";
import { el, groupLabel, fmtDate } from "./util.js";
import { editedThumb } from "./feed.js";
import { editReport } from "./imaging/core.js";

const FORMAT_LABEL = { post: "Posts", story: "Stories", reel: "Reels" };
const SLOT_HINT = { P: "Her", L: "Landscape", D: "Close-up / action" };

export function createReview(root, handlers) {
  const view = { filter: "grid", strength: 1, before: false, selected: -1 };

  function thumbInto(img, p, reportEl = null) {
    editedThumb(p, { strength: view.strength, before: view.before }).then((u) => {
      if (u) img.src = u;
      if (reportEl) reportEl.textContent = view.before ? "Before: original, no edits" : p.adjust ? editReport(p.adjust).join(" · ") : "";
    });
  }

  const label = (p) => `${CATEGORIES[p.sort?.category]?.short || ""}${p.sort?.scene ? ` · ${sceneLabel(p.sort.scene)}` : ""}`;

  function badges(f, p) {
    if (p.sort) {
      f.append(el("span", { class: "badge" }, label(p)));
      f.append(el("span", { class: "badge right" }, String(p.sort.score)));
    }
    if (p.status === "rejected") f.append(el("span", { class: "badge right warn" }, REASONS[p.rejectReason] || "Filtered"));
  }

  function frame(p, ratioClass = "", { lowBadge = true, reportEl = null } = {}) {
    const img = el("img", { src: p.thumbUrl, alt: p.name, loading: "lazy", decoding: "async" });
    thumbInto(img, p, reportEl);
    const f = el("div", { class: `frame ${ratioClass}` }, img);
    badges(f, p);
    if (lowBadge && p.sort?.lowFit) f.append(el("span", { class: "badge low" }, "Low theme fit"));
    return f;
  }

  /* ---------------- Grid ---------------- */

  function gridTile(p, i, warnings) {
    const r = Math.floor((i % 9) / 3) + 1;
    const slide = (i % 3) + 1;
    if (!p) {
      return el(
        "div",
        { class: "grid-tile empty", dataset: { i }, ondragover: (e) => e.preventDefault(), ondrop: (e) => drop(e, i) },
        el("div", { class: "frame r34" }, el("span", { class: "slot-hint" }, `Empty · wants ${SLOT_HINT[slotType(i)]}`))
      );
    }
    const report = el("p", { class: "edit-report" }, "Editing…");
    const f = frame(p, "r34", { lowBadge: false, reportEl: report });
    f.append(el("span", { class: "badge pos" }, `C${r}·${String(slide).padStart(2, "0")}`));
    const notes = [];
    if (p.sort?.lowFit) notes.push("Low theme fit");
    if (p.crop?.mode && p.crop.mode !== "crop") notes.push("Border");
    if (warnings.has(p.key)) notes.push("Similar");
    if (p.favorite) notes.push("♥");
    if (notes.length) f.append(el("span", { class: "badge note" }, notes.join(" · ")));
    const tile = el(
      "div",
      {
        class: `grid-tile${view.selected === i ? " selected" : ""}`,
        draggable: "true",
        dataset: { i, key: p.key },
        title: [
          `${CATEGORIES[p.sort?.category]?.label || ""} · score ${p.sort?.score ?? "–"} · ${fmtDate(p.date)}`,
          p.crop?.mode && p.crop.mode !== "crop" ? `${p.crop.mode === "white" ? "White" : "Blur"} border${p.crop.reason ? `: ${p.crop.reason}` : ""}` : "",
          warnings.get(p.key) || "",
          p.sort?.lowFit ? "Low theme fit: colours clash with the Bright Travel Diary palette" : "",
          p.sort?.scene ? `Scene: ${sceneLabel(p.sort.scene)}${p.sort.scene.confident ? "" : " (not certain: no scene-specific adjustment)"}` : "",
        ].filter(Boolean).join("\n"),
        ondragstart: (e) => {
          e.dataTransfer.setData("text/plain", String(i));
          e.dataTransfer.effectAllowed = "move";
        },
        ondragover: (e) => e.preventDefault(),
        ondrop: (e) => drop(e, i),
      },
      el("div", { class: "tile-hit", role: "button", tabindex: "0", "aria-label": "Select to swap", onclick: () => tap(i), onkeydown: (e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), tap(i)) }, f),
      el(
        "div",
        { class: "tile-actions" },
        el("button", { type: "button", class: `btn ghost small${p.favorite ? " on" : ""}`, title: "Favourite (adds to the score)", onclick: () => handlers.onFavorite(p) }, "♥"),
        el("button", { type: "button", class: "btn ghost small", title: "Before/After, crop and category", onclick: () => handlers.onCrop(p) }, "Edit"),
        el("button", { type: "button", class: "btn ghost small", title: "Move to the next batch", onclick: () => handlers.onGridNext(i) }, "Next ⤵"),
        el("button", { type: "button", class: "btn ghost small danger", title: "Remove (the slot is refilled)", onclick: () => handlers.onGridRemove(i) }, "✕")
      ),
      report
    );
    return tile;
  }

  function drop(e, i) {
    e.preventDefault();
    const from = Number(e.dataTransfer.getData("text/plain"));
    if (Number.isFinite(from) && from !== i) handlers.onGridSwap(from, i);
  }

  // Touch-friendly: tap one photo, then another to swap them.
  function tap(i) {
    if (view.selected < 0) {
      view.selected = i;
      render();
    } else {
      const from = view.selected;
      view.selected = -1;
      if (from !== i) handlers.onGridSwap(from, i);
      else render();
    }
  }

  function gridView() {
    const tiles = gridPhotos();
    const warnings = gridWarnings(state.grid.order, state.byKey);
    const trip = state.tripScope === "all" ? null : state.trips.find((t) => t.id === state.tripScope);
    const wrap = el("section", { class: "feed" });
    wrap.append(
      el(
        "div",
        { class: "month-head" },
        el(
          "p",
          { class: "muted" },
          tiles.length
            ? `${tiles.filter(Boolean).length} photos in ${state.grid.batches} batches of 9${trip ? ` from ${tripLabel(trip)}` : ""}. Each row is a carousel of 3 (her · landscape · close-up/action). Tiles show the 3:4 grid crop of the 4:5 export. Drag to swap, or tap one photo then another.`
            : "Grid posts are switched off on the plan screen."
        ),
        el(
          "div",
          { class: "month-actions" },
          trip ? el("button", { class: "btn ghost small", onclick: () => handlers.onTrip("all") }, "Use all trips") : null,
          el("button", { class: "btn ghost small", title: "Re-run the auto-sort (drops your manual placements)", onclick: () => handlers.onResort() }, "Re-sort"),
          el("button", { class: "btn ghost small", onclick: () => handlers.onAddBatch() }, "+ Batch")
        )
      )
    );
    const sel = view.selected >= 0 ? tiles[view.selected] : null;
    if (sel) {
      const i = view.selected;
      const clear = (fn) => () => {
        view.selected = -1;
        fn();
      };
      wrap.append(
        el(
          "div",
          { class: "select-bar" },
          el("span", {}, `${CATEGORIES[sel.sort?.category]?.short || "Photo"} · ${sel.sort?.score ?? ""} — tap another photo to swap, or:`),
          el(
            "div",
            { class: "month-actions" },
            el("button", { type: "button", class: `btn ghost small${sel.favorite ? " on" : ""}`, onclick: clear(() => handlers.onFavorite(sel)) }, "♥ Favourite"),
            el("button", { type: "button", class: "btn ghost small", onclick: clear(() => handlers.onCrop(sel)) }, "Edit / crop"),
            el("button", { type: "button", class: "btn ghost small", onclick: clear(() => handlers.onGridNext(i)) }, "Next batch"),
            el("button", { type: "button", class: "btn ghost small danger", onclick: clear(() => handlers.onGridRemove(i)) }, "Remove"),
            el("button", { type: "button", class: "btn ghost small", onclick: clear(render) }, "Cancel")
          )
        )
      );
    }
    for (let b = 0; b * 9 < tiles.length; b++) {
      const batch = tiles.slice(b * 9, b * 9 + 9);
      wrap.append(
        el(
          "div",
          { class: "batch" },
          el("h3", {}, `Batch ${b + 1}`, el("span", { class: "counts" }, `${batch.filter(Boolean).length} of 9 · carousels C1–C3`)),
          el("div", { class: "feed-grid" }, batch.map((p, k) => gridTile(p, b * 9 + k, warnings)))
        )
      );
    }
    return wrap;
  }

  /* ---------------- Trips ---------------- */

  function tripsView() {
    const wrap = el("section", { class: "feed" });
    const good = (t) => t.keys.map((k) => state.byKey.get(k)).filter((p) => p && p.status === "candidate");
    wrap.append(
      el(
        "div",
        { class: "month-head" },
        el("p", { class: "muted" }, "Photos grouped by trip: a new trip starts after 36 hours without photos or when the location jumps more than 150 km (when GPS is in the photo). Build the grid from one trip at a time."),
        el("div", { class: "month-actions" }, el("button", { class: `btn small ${state.tripScope === "all" ? "primary" : "ghost"}`, onclick: () => handlers.onTrip("all") }, "All trips"))
      )
    );
    const trips = state.trips.filter((t) => good(t).length);
    if (!trips.length) wrap.append(el("p", { class: "empty" }, "No trips yet."));
    for (const t of trips) {
      const photos = good(t).sort((a, b) => (b.sort?.score ?? 0) - (a.sort?.score ?? 0));
      const active = state.tripScope === t.id;
      wrap.append(
        el(
          "div",
          { class: `trip${active ? " active" : ""}` },
          el(
            "div",
            { class: "month-head" },
            el("strong", {}, tripLabel(t), el("span", { class: "counts" }, `${photos.length} good photos`)),
            el("button", { class: `btn small ${active ? "primary" : "ghost"}`, onclick: () => handlers.onTrip(t.id) }, active ? "In the grid" : "Build grid from this trip")
          ),
          el("div", { class: "trip-strip" }, photos.slice(0, 10).map((p) => el("img", { src: p.thumbUrl, alt: "", loading: "lazy" })))
        )
      );
    }
    return wrap;
  }

  /* ---------------- Year > Month ---------------- */

  function formatSelect(p) {
    return el(
      "select",
      { "aria-label": "Format", onchange: (e) => handlers.onFormat(p, e.target.value) },
      ...["post", "story", "reel"].map((f) => el("option", { value: f, selected: p.format === f }, FORMAT_LABEL[f].replace(/s$/, "")))
    );
  }

  function photoCard(p, { compact = false } = {}) {
    const ratio = p.format === "post" ? "" : "r916";
    const body = el(
      "div",
      { class: "card-body" },
      el("div", { class: "card-meta" }, el("span", {}, fmtDate(p.date)), formatSelect(p)),
      el(
        "div",
        { class: "card-actions" },
        p.format === "post" ? el("button", { class: "btn ghost small", onclick: () => handlers.onCrop(p) }, "Crop") : null,
        el("button", { class: "btn ghost small", onclick: () => handlers.onSwap(p) }, "Swap"),
        el("button", { class: "btn ghost small danger", onclick: () => handlers.onRemove(p) }, compact ? "✕" : "Remove")
      )
    );
    return el("div", { class: "card", dataset: { key: p.key } }, frame(p, ratio), body);
  }

  function reelBlock(reel, index) {
    const frames = reelFrames(reel.id);
    return el(
      "div",
      { class: "reel" },
      el(
        "div",
        { class: "month-head" },
        el("strong", {}, `Reel ${index + 1}`, el("span", { class: "counts" }, `${frames.length} frames`)),
        el("div", { class: "month-actions" }, el("button", { class: "btn ghost small", onclick: () => handlers.onAdd(reel.group, "reel", reel.id) }, "+ Frame"))
      ),
      el("div", { class: "reel-strip" }, frames.map((p) => photoCard(p, { compact: true })))
    );
  }

  function monthSection(group) {
    const posts = selected(group, "post");
    const stories = selected(group, "story");
    const reels = [...state.reels.values()].filter((r) => r.group === group && reelFrames(r.id).length);
    const counts = `${posts.length} grid posts · ${stories.length} stories · ${reels.length} reel${reels.length === 1 ? "" : "s"}`;
    const sec = el(
      "section",
      { class: "month", id: `month-${group}` },
      el(
        "div",
        { class: "month-head" },
        el("h3", {}, groupLabel(group), el("span", { class: "counts" }, counts)),
        el("div", { class: "month-actions" }, el("button", { class: "btn ghost small", onclick: () => handlers.onAdd(group, view.filter === "all" ? "post" : view.filter) }, "+ Add photo"))
      )
    );
    const show = (f) => view.filter === "all" || view.filter === f;
    if (show("post")) {
      sec.append(el("div", { class: "fmt-title" }, "Grid posts (4:5)"));
      sec.append(posts.length ? el("div", { class: "cards" }, posts.map((p) => photoCard(p))) : el("p", { class: "empty" }, "No grid posts from this month."));
    }
    if (show("story")) {
      sec.append(el("div", { class: "fmt-title" }, "Stories"));
      sec.append(stories.length ? el("div", { class: "cards vertical" }, stories.map((p) => photoCard(p))) : el("p", { class: "empty" }, "No stories this month."));
    }
    if (show("reel")) {
      sec.append(el("div", { class: "fmt-title" }, "Reels"));
      if (reels.length) reels.forEach((r, i) => sec.append(reelBlock(r, i)));
      else sec.append(el("p", { class: "empty" }, "No reel this month (needs at least 3 good photos)."));
    }
    return sec;
  }

  function hasContent(group) {
    return photosInGroup(group).some((p) => p.format);
  }

  function render() {
    root.replaceChildren();
    if (view.filter === "grid") return root.append(gridView());
    if (view.filter === "trips") return root.append(tripsView());
    const groups = groupsInOrder().filter((g) => hasContent(g));
    if (!groups.length) {
      root.append(el("p", { class: "empty" }, "Nothing selected here. Adjust the plan or import more photos."));
      return;
    }
    const years = new Map();
    for (const g of groups) {
      const y = g === "unsorted" ? "Unsorted" : g.slice(0, 4);
      if (!years.has(y)) years.set(y, []);
      years.get(y).push(g);
    }
    for (const [year, gs] of years) {
      const det = el("details", { class: "year", open: true }, el("summary", {}, el("span", {}, year)));
      gs.forEach((g) => det.append(monthSection(g)));
      root.append(det);
    }
  }

  function renderMonth(group) {
    if (view.filter === "grid" || view.filter === "trips") return render();
    const old = root.querySelector(`#month-${CSS.escape(group)}`);
    if (old) old.replaceWith(monthSection(group));
    else render();
  }

  return { view, render, renderMonth };
}
