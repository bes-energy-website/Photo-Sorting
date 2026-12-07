// Quality check (on this device): screenshots, low resolution, too dark / overexposed, blurry, duplicates.

import { hamming } from "./imaging/core.js";

// Common phone, tablet and desktop screen resolutions (portrait; landscape is checked too).
const SCREEN_SIZES = [
  [640, 1136], [750, 1334], [828, 1792], [1080, 1920], [1125, 2436], [1170, 2532], [1179, 2556],
  [1206, 2622], [1242, 2208], [1242, 2688], [1284, 2778], [1290, 2796], [1320, 2868],
  [720, 1280], [720, 1520], [720, 1600], [1080, 2160], [1080, 2220], [1080, 2280], [1080, 2340],
  [1080, 2400], [1080, 2412], [1008, 2244], [1220, 2712], [1260, 2800], [1280, 2856], [1344, 2992],
  [1440, 2560], [1440, 2960], [1440, 3040], [1440, 3088], [1440, 3120], [1440, 3200],
  [1536, 2048], [1488, 2266], [1620, 2160], [1640, 2360], [1668, 2224], [1668, 2388], [2048, 2732],
  [768, 1366], [900, 1440], [864, 1536], [900, 1600], [1050, 1680], [1200, 1920], [1440, 2560],
  [1600, 2560], [1800, 2880], [1964, 3024], [2234, 3456], [2160, 3840], [1824, 2736], [1504, 2256],
];
const SCREEN_SET = new Set(SCREEN_SIZES.flatMap(([a, b]) => [`${a}x${b}`, `${b}x${a}`]));

export const REASONS = {
  screenshot: "Screenshot",
  "saved-image": "Saved from another app",
  blurry: "Blurry",
  dark: "Too dark",
  overexposed: "Overexposed",
  small: "Under minimum width",
  duplicate: "Duplicate",
  unsupported: "Could not read",
  "ai-receipt": "Receipt (AI)",
  "ai-document": "Document (AI)",
  "ai-screenshot": "Screenshot (AI)",
  "ai-private": "Private (AI)",
  "ai-other": "Not postable (AI)",
};

export function isScreenSized(w, h) {
  return SCREEN_SET.has(`${w}x${h}`);
}

/**
 * Decide whether the "no camera EXIF" rules can be applied to a source.
 * Some sources strip all metadata; if not a single photo from a source has camera
 * data, those rules cannot tell photos apart and are skipped for that source.
 */
export function cameraRuleSources(photos) {
  const ok = new Set();
  for (const p of photos) if (p.camera) ok.add(p.source);
  return ok;
}

/**
 * Evaluate the free filters for one analysed photo.
 * @returns reason key or null if the photo passes.
 */
export function freeFilterReason(p, s, cameraSources) {
  const m = p.metrics;
  const camera = Boolean(p.camera);
  const useCameraRule = s.requireCameraExif && cameraSources.has(p.source);

  // Screenshots and saved images
  if (/screen ?shot|screen_shot|scrnli|^img_\d+_\d+\.png$/i.test(p.name || "")) return "screenshot";
  if (!camera && (/png/i.test(p.type || "") || /\.png$/i.test(p.name || ""))) return "screenshot";
  if (!camera && isScreenSized(m.width, m.height)) return "screenshot";
  if (useCameraRule && !camera) return "saved-image";

  // Size
  if (p.displayWidth < s.minWidth) return "small";

  // Exposure first: very dark or blown-out frames also have little detail, so they
  // would otherwise be reported as "blurry". Both the average brightness and the
  // share of crushed / clipped pixels must agree.
  if (m.mean < s.darkMean && m.darkFrac > 0.55) return "dark";
  if (m.mean > s.brightMean && m.brightFrac > 0.35) return "overexposed";

  // Blur
  if (m.sharpness < s.blurThreshold) return "blurry";

  return null;
}

/**
 * Mark near-duplicates within each group; the sharpest photo of each cluster is kept.
 * @param groups Map<groupKey, photo[]> (only photos that passed the other filters)
 */
export function markDuplicates(groups, maxDistance) {
  let removed = 0;
  for (const list of groups.values()) {
    const n = list.length;
    const parent = Array.from({ length: n }, (_, i) => i);
    const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        if (hamming(list[i].metrics.phash, list[j].metrics.phash) <= maxDistance) {
          parent[find(i)] = find(j);
        }
      }
    }
    const clusters = new Map();
    list.forEach((p, i) => {
      const r = find(i);
      if (!clusters.has(r)) clusters.set(r, []);
      clusters.get(r).push(p);
    });
    for (const members of clusters.values()) {
      if (members.length < 2) continue;
      members.sort((a, b) => b.metrics.sharpness - a.metrics.sharpness);
      for (const dup of members.slice(1)) {
        dup.status = "rejected";
        dup.rejectReason = "duplicate";
        dup.duplicateOf = members[0].key;
        removed++;
      }
    }
  }
  return removed;
}
