// Review screen: Year > Month, with Posts, Stories and Reels per month.

import { state, groupsInOrder, selected, reelFrames, photosInGroup, saveCaption, saveReelCaption } from "./pipeline.js";
import { REASONS } from "./filters.js";
import { el, groupLabel, fmtDate } from "./util.js";

const FORMAT_LABEL = { post: "Posts", story: "Stories", reel: "Reels" };

export function createReview(root, handlers) {
  const view = { filter: "all", postCrop: "45" };

  function focalPos(p) {
    const f = p.metrics?.focal || { x: 0.5, y: 0.5 };
    return `${(f.x * 100).toFixed(1)}% ${(f.y * 100).toFixed(1)}%`;
  }

  function frame(p, ratioClass) {
    const img = el("img", { src: p.thumbUrl, alt: p.name, loading: "lazy", decoding: "async" });
    img.style.objectPosition = focalPos(p);
    const f = el("div", { class: `frame ${ratioClass}` }, img);
    if (p.ai) f.append(el("span", { class: "badge" }, `★ ${p.ai.score}`));
    if (p.status === "rejected") f.append(el("span", { class: "badge right warn" }, REASONS[p.rejectReason] || "Filtered"));
    if (p.people === "me") f.append(el("span", { class: "badge me" }, "You"));
    return f;
  }

  const debounce = (fn, ms = 600) => {
    let t;
    return (...a) => {
      clearTimeout(t);
      t = setTimeout(() => fn(...a), ms);
    };
  };

  function captionEditors(getCaption, setCaption, persist, placeholder) {
    const c = getCaption() || { caption: "", hashtags: [] };
    const save = debounce(persist);
    const text = el("textarea", { rows: 3, placeholder, "aria-label": "Caption" });
    text.value = c.caption || "";
    const tags = el("textarea", { rows: 2, class: "tags", placeholder: "#hashtags", "aria-label": "Hashtags" });
    tags.value = (c.hashtags || []).join(" ");
    const update = () => {
      setCaption({
        caption: text.value.trim(),
        hashtags: tags.value.split(/\s+/).filter(Boolean).map((h) => (h.startsWith("#") ? h : `#${h}`)),
      });
      save();
    };
    text.addEventListener("input", update);
    tags.addEventListener("input", update);
    return [text, tags];
  }

  function formatSelect(p) {
    const sel = el(
      "select",
      { "aria-label": "Format", onchange: (e) => handlers.onFormat(p, e.target.value) },
      ...["post", "story", "reel"].map((f) => el("option", { value: f, selected: p.format === f }, FORMAT_LABEL[f].replace(/s$/, "")))
    );
    return sel;
  }

  function photoCard(p, { withCaption = true, compact = false } = {}) {
    const ratio = p.format === "post" ? (view.postCrop === "11" ? "r11" : "") : "r916";
    const body = el(
      "div",
      { class: "card-body" },
      el("div", { class: "card-meta" }, el("span", {}, fmtDate(p.date)), formatSelect(p)),
      withCaption
        ? captionEditors(
            () => p.caption,
            (c) => (p.caption = c),
            () => saveCaption(p),
            p.format === "story" ? "Story text (optional)" : "Caption"
          )
        : null,
      el(
        "div",
        { class: "card-actions" },
        withCaption ? el("button", { class: "btn ghost small", title: "Regenerate caption", onclick: () => handlers.onRegen(p) }, "↻ Caption") : null,
        el("button", { class: "btn ghost small", onclick: () => handlers.onSwap(p) }, "Swap"),
        el("button", { class: "btn ghost small danger", onclick: () => handlers.onRemove(p) }, compact ? "✕" : "Remove")
      )
    );
    return el("div", { class: "card", dataset: { key: p.key } }, frame(p, ratio), body);
  }

  function reelBlock(reel, index) {
    const frames = reelFrames(reel.id);
    const strip = el("div", { class: "reel-strip" }, frames.map((p) => photoCard(p, { withCaption: false, compact: true })));
    const [text, tags] = captionEditors(
      () => reel.caption,
      (c) => (reel.caption = c),
      () => saveReelCaption(reel),
      "Reel caption"
    );
    return el(
      "div",
      { class: "reel" },
      el(
        "div",
        { class: "month-head" },
        el("strong", {}, `Reel ${index + 1}`, el("span", { class: "counts" }, `${frames.length} frames`)),
        el(
          "div",
          { class: "month-actions" },
          el("button", { class: "btn ghost small", onclick: () => handlers.onAdd(reel.group, "reel", reel.id) }, "+ Frame"),
          el("button", { class: "btn ghost small", onclick: () => handlers.onReelRegen(reel) }, "↻ Caption")
        )
      ),
      strip,
      el("div", { class: "reel-caption" }, text, tags)
    );
  }

  function monthSection(group) {
    const posts = selected(group, "post");
    const stories = selected(group, "story");
    const reels = [...state.reels.values()].filter((r) => r.group === group && reelFrames(r.id).length);
    const counts = `${posts.length} posts · ${stories.length} stories · ${reels.length} reel${reels.length === 1 ? "" : "s"}`;
    const sec = el(
      "section",
      { class: "month", id: `month-${group}` },
      el(
        "div",
        { class: "month-head" },
        el("h3", {}, groupLabel(group), el("span", { class: "counts" }, counts)),
        el(
          "div",
          { class: "month-actions" },
          el("button", { class: "btn ghost small", onclick: () => handlers.onAdd(group, view.filter === "all" ? "post" : view.filter) }, "+ Add photo"),
          el("button", { class: "btn ghost small", onclick: () => handlers.onGroupCaptions([group]) }, "Captions for month")
        )
      )
    );
    const show = (f) => view.filter === "all" || view.filter === f;
    if (show("post")) {
      sec.append(el("div", { class: "fmt-title" }, "Posts"));
      sec.append(posts.length ? el("div", { class: "cards" }, posts.map((p) => photoCard(p))) : el("p", { class: "empty" }, "No posts this month."));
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
    const groups = groupsInOrder().filter((g) => hasContent(g) || photosInGroup(g).some((p) => p.status === "candidate"));
    if (!groups.length) {
      root.append(el("p", { class: "empty" }, "No photos selected. Adjust the settings or import more photos."));
      return;
    }
    const years = new Map();
    for (const g of groups) {
      const y = g === "unsorted" ? "Unsorted" : g.slice(0, 4);
      if (!years.has(y)) years.set(y, []);
      years.get(y).push(g);
    }
    for (const [year, gs] of years) {
      const det = el(
        "details",
        { class: "year", open: true },
        el(
          "summary",
          {},
          el("span", {}, year),
          el(
            "button",
            {
              class: "btn ghost small",
              onclick: (e) => {
                e.preventDefault();
                handlers.onGroupCaptions(gs);
              },
            },
            "Captions for year"
          )
        )
      );
      gs.forEach((g) => det.append(monthSection(g)));
      root.append(det);
    }
  }

  function renderMonth(group) {
    const old = root.querySelector(`#month-${CSS.escape(group)}`);
    if (old) old.replaceWith(monthSection(group));
    else render();
  }

  return { view, render, renderMonth };
}
