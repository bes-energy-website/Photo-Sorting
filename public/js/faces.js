// On-device face detection and matching (face-api / TensorFlow.js).
// Used to find the photos YOU are in. Everything runs in the browser:
// face data is never sent to the Worker, Claude or anywhere else.
// Only your own reference descriptor can be kept on this device, and only if you opt in.

import * as faceapi from "../vendor/face-api.esm.js";
import { runPool, yieldToUI } from "./util.js";

const MODEL_URL = new URL("../vendor/face-models/", import.meta.url).href;
const SCAN_EDGE = 1280; // detection resolution (long edge)
const MIN_FACE_PX = 40; // faces smaller than this (at SCAN_EDGE) are too small to recognise reliably
const CLUSTER_DIST = 0.5; // euclidean distance between 128-d descriptors: same person
const MATCH_DIST = 0.55; // slightly looser when matching against your confirmed face(s)
const ME_KEY = "photo-organizer.me.v1";

let modelsReady = null;

export function loadModels() {
  if (!modelsReady) {
    modelsReady = (async () => {
      await faceapi.tf.ready();
      await Promise.all([
        faceapi.nets.ssdMobilenetv1.loadFromUri(MODEL_URL),
        faceapi.nets.faceLandmark68Net.loadFromUri(MODEL_URL),
        faceapi.nets.faceRecognitionNet.loadFromUri(MODEL_URL),
      ]);
    })().catch((err) => {
      modelsReady = null;
      throw new Error(`Could not load face models: ${err.message}`);
    });
  }
  return modelsReady;
}

async function toCanvas(blob) {
  let bmp;
  try {
    bmp = await createImageBitmap(blob, { imageOrientation: "from-image" });
  } catch {
    bmp = await createImageBitmap(blob);
  }
  const s = Math.min(1, SCAN_EDGE / Math.max(bmp.width, bmp.height));
  const c = document.createElement("canvas");
  c.width = Math.round(bmp.width * s);
  c.height = Math.round(bmp.height * s);
  const g = c.getContext("2d");
  g.imageSmoothingQuality = "high";
  g.drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close?.();
  return c;
}

function faceCrop(canvas, box) {
  const pad = box.width * 0.35;
  const x = Math.max(0, box.x - pad), y = Math.max(0, box.y - pad);
  const w = Math.min(canvas.width - x, box.width + pad * 2), h = Math.min(canvas.height - y, box.height + pad * 2);
  const c = document.createElement("canvas");
  c.width = c.height = 112;
  c.getContext("2d").drawImage(canvas, x, y, w, h, 0, 0, 112, 112);
  return c.toDataURL("image/jpeg", 0.8);
}

/** Detect faces in a blob. Returns recognisable faces (with descriptors). */
export async function detectFaces(blob, { withCrops = false } = {}) {
  await loadModels();
  const canvas = await toCanvas(blob);
  const res = await faceapi
    .detectAllFaces(canvas, new faceapi.SsdMobilenetv1Options({ minConfidence: 0.35 }))
    .withFaceLandmarks()
    .withFaceDescriptors();
  const faces = [];
  const people = []; // every detected face, incl. small / uncertain ones: used only to know a person is in the photo
  for (const r of res) {
    const b = r.detection.box;
    if (b.width >= 14 && b.height >= 14) people.push({ x: b.x / canvas.width, y: b.y / canvas.height, w: b.width / canvas.width, h: b.height / canvas.height, score: +r.detection.score.toFixed(2) });
    if (r.detection.score < 0.5 || b.width < MIN_FACE_PX || b.height < MIN_FACE_PX) continue;
    faces.push({
      descriptor: r.descriptor,
      box: { x: b.x / canvas.width, y: b.y / canvas.height, w: b.width / canvas.width, h: b.height / canvas.height },
      score: r.detection.score,
      crop: withCrops ? faceCrop(canvas, b) : null,
    });
  }
  return { faces, people, totalDetections: res.length };
}

const dist = (a, b) => faceapi.euclideanDistance(a, b);

function mean(descs) {
  const m = new Float32Array(128);
  for (const d of descs) for (let i = 0; i < 128; i++) m[i] += d[i];
  for (let i = 0; i < 128; i++) m[i] /= descs.length;
  return m;
}

/**
 * Scan photos for faces and cluster them into people.
 * Sets p.faces (array) and p.faceCount; moves the crop focal point onto faces.
 * @returns clusters sorted by number of photos: [{ id, photoKeys:Set, centroid, crop, count }]
 */
export async function scanFaces(photos, { onProgress, signal } = {}) {
  await loadModels();
  await runPool(
    photos,
    1,
    async (p) => {
      if (p.faces) return; // already scanned
      try {
        const { faces, people } = await detectFaces(await p.getAnalysisBlob(), { withCrops: true });
        p.faces = faces;
        p.personBoxes = people;
        p.faceCount = faces.length;
        if (faces.length) refocus(p, faces);
      } catch (err) {
        console.warn("face scan failed", p.name, err);
        p.faces = [];
        p.faceCount = 0;
      }
      await yieldToUI();
    },
    { onProgress, signal }
  );
  return cluster(photos);
}

/** Centre crops on the people: focal point sits below the faces so heads land in the upper part of the frame. */
function refocus(p, faces) {
  let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
  for (const f of faces) {
    x0 = Math.min(x0, f.box.x);
    y0 = Math.min(y0, f.box.y);
    x1 = Math.max(x1, f.box.x + f.box.w);
    y1 = Math.max(y1, f.box.y + f.box.h);
  }
  p.metrics.focal = { x: (x0 + x1) / 2, y: Math.min(1, (y0 + y1) / 2 + (y1 - y0) * 0.6) };
}

export function cluster(photos) {
  const clusters = [];
  for (const p of photos) {
    for (const f of p.faces || []) {
      let best = null, bestD = Infinity;
      for (const c of clusters) {
        const d = dist(f.descriptor, c.centroid);
        if (d < bestD) {
          bestD = d;
          best = c;
        }
      }
      if (best && bestD < CLUSTER_DIST) {
        best.members.push(f.descriptor);
        best.photoKeys.add(p.key);
        if (best.members.length <= 50) best.centroid = mean(best.members);
        if (!best.crop || f.score > best.cropScore) {
          best.crop = f.crop;
          best.cropScore = f.score;
        }
      } else {
        clusters.push({ id: clusters.length + 1, members: [f.descriptor], centroid: f.descriptor, photoKeys: new Set([p.key]), crop: f.crop, cropScore: f.score });
      }
    }
  }
  for (const c of clusters) c.count = c.photoKeys.size;
  return clusters.sort((a, b) => b.count - a.count);
}

/**
 * Tag each scanned photo: p.people = "me" | "others" | "none".
 * @param meDescriptors Float32Array[] reference descriptors of the user
 */
export function tagPeople(photos, meDescriptors) {
  const counts = { me: 0, others: 0, none: 0 };
  for (const p of photos) {
    if (!p.faces) continue;
    if (!p.faces.length) p.people = "none";
    else if (meDescriptors.length && p.faces.some((f) => meDescriptors.some((m) => dist(f.descriptor, m) < MATCH_DIST))) p.people = "me";
    else p.people = "others";
    counts[p.people]++;
  }
  return counts;
}

/** Descriptor(s) from selfie files: the largest face in each. */
export async function descriptorsFromSelfies(files) {
  const out = [];
  for (const file of files) {
    const { faces } = await detectFaces(file);
    if (!faces.length) continue;
    faces.sort((a, b) => b.box.w * b.box.h - a.box.w * a.box.h);
    out.push(faces[0].descriptor);
  }
  return out;
}

/* ---------- optional: remember your own face on this device ---------- */

export function loadSavedMe() {
  try {
    const raw = JSON.parse(localStorage.getItem(ME_KEY) || "null");
    return Array.isArray(raw) ? raw.map((a) => Float32Array.from(a)) : [];
  } catch {
    return [];
  }
}

export function saveMe(descs) {
  try {
    localStorage.setItem(ME_KEY, JSON.stringify(descs.slice(0, 10).map((d) => Array.from(d))));
  } catch {
    /* ignore */
  }
}

export function forgetMe() {
  localStorage.removeItem(ME_KEY);
}

/** Drop face data (descriptors and crops) from memory, e.g. when clearing the session. */
export function releaseFaces(photos) {
  for (const p of photos) {
    p.faces = undefined;
    p.faceCount = undefined;
    p.people = undefined;
  }
}
