// Source 3: Google Takeout zip import.
// Reads the zip(s) in place (random access, nothing is fully unpacked into memory),
// takes the date from each photo's JSON sidecar, and falls back to EXIF.

import { ZipReader, BlobReader, BlobWriter, TextWriter, configure } from "../../vendor/zip.min.js";
import { readExif, validDate, validGps } from "../dates.js";
import { runPool } from "../util.js";

configure({ useWebWorkers: false });

const IMAGE_EXT = /\.(jpe?g|png|heic|heif|webp|gif|tiff?|avif)$/i;
const MIME = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", heic: "image/heic", heif: "image/heif", webp: "image/webp", gif: "image/gif", tif: "image/tiff", tiff: "image/tiff", avif: "image/avif" };
const SUPPL = "supplemental-metadata";
const EDITED_RE = /-(edited|bearbeitet|modifié|editado|modificato|bewerkt|redigerad|muokattu|編集済み)$/i;

function splitPath(path) {
  const i = path.lastIndexOf("/");
  return i < 0 ? ["", path] : [path.slice(0, i), path.slice(i + 1)];
}

/** Normalise a sidecar file name to the image name it was derived from (possibly truncated). */
function sidecarStem(jsonName) {
  let s = jsonName.replace(/\.json$/i, "");
  let dup = "";
  const m = s.match(/^(.*)\((\d+)\)$/);
  if (m) {
    s = m[1];
    dup = m[2];
  }
  // Strip a (possibly truncated) ".supplemental-metadata" suffix.
  const dot = s.lastIndexOf(".");
  if (dot > 0) {
    const tail = s.slice(dot + 1);
    if (tail.length >= 1 && SUPPL.startsWith(tail) && !IMAGE_EXT.test(s.slice(dot))) s = s.slice(0, dot);
  }
  return { stem: s, dup };
}

function parseDup(name) {
  const m = name.match(/^(.*)\((\d+)\)(\.[^.]+)$/);
  return m ? { base: m[1] + m[3], dup: m[2] } : { base: name, dup: "" };
}

function stripEdited(name) {
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  return EDITED_RE.test(stem) ? stem.replace(EDITED_RE, "") + ext : null;
}

/** Find the JSON sidecar for an image within its folder. */
function matchSidecar(name, dirJsons) {
  const tryName = (n) => {
    const { base, dup } = parseDup(n);
    // Exact forms first.
    for (const j of dirJsons) {
      if (j.stem === base && j.dup === dup) return j;
    }
    // Title field (original file name) when it is unique in the folder.
    const byTitle = dirJsons.filter((j) => j.title === base);
    if (byTitle.length === 1) return byTitle[0];
    if (byTitle.length > 1) {
      const d = byTitle.find((j) => j.dup === dup);
      if (d) return d;
    }
    // Truncated names: the sidecar stem is a prefix of the image name.
    let best = null;
    for (const j of dirJsons) {
      if (j.dup === dup && j.stem.length >= 10 && base.startsWith(j.stem) && (!best || j.stem.length > best.stem.length)) best = j;
    }
    return best;
  };
  return tryName(name) || (stripEdited(name) && tryName(stripEdited(name))) || null;
}

/**
 * Import one or more Takeout zip files.
 * @returns {{photos: object[], stats: {images:number, withJson:number, readers: ZipReader[]}}}
 */
export async function importTakeout(zipFiles, { onStatus, onProgress, signal } = {}) {
  const photos = [];
  let withJson = 0;
  const readers = [];

  for (const zipFile of zipFiles) {
    onStatus?.(`Reading ${zipFile.name}…`);
    const reader = new ZipReader(new BlobReader(zipFile));
    readers.push(reader);
    const entries = await reader.getEntries();
    const images = [];
    const jsonEntries = [];
    for (const e of entries) {
      if (e.directory) continue;
      if (IMAGE_EXT.test(e.filename)) images.push(e);
      else if (/\.json$/i.test(e.filename)) jsonEntries.push(e);
    }

    // Parse sidecars (small) and index them by folder.
    onStatus?.(`Reading ${jsonEntries.length} metadata files in ${zipFile.name}…`);
    const byDir = new Map();
    await runPool(
      jsonEntries,
      8,
      async (e) => {
        try {
          const text = await e.getData(new TextWriter());
          const j = JSON.parse(text);
          const ts = Number(j?.photoTakenTime?.timestamp);
          if (!Number.isFinite(ts) || ts <= 0) return; // album metadata etc.
          const [dir, file] = splitPath(e.filename);
          const { stem, dup } = sidecarStem(file);
          const geo = j.geoData || j.geoDataExif || {};
          const rec = {
            stem,
            dup,
            title: j.title || "",
            date: validDate(new Date(ts * 1000)),
            favorite: j.favorited === true,
            gps: validGps(geo.latitude, geo.longitude) || validGps(j.geoDataExif?.latitude, j.geoDataExif?.longitude),
          };
          if (!byDir.has(dir)) byDir.set(dir, []);
          byDir.get(dir).push(rec);
        } catch {
          /* unreadable json – ignore */
        }
      },
      { signal }
    );

    onStatus?.(`Matching ${images.length} photos in ${zipFile.name}…`);
    const recs = await runPool(
      images,
      4,
      async (e) => {
        const [dir, file] = splitPath(e.filename);
        const ext = (file.split(".").pop() || "").toLowerCase();
        const type = MIME[ext] || "image/jpeg";
        const getBlob = () => e.getData(new BlobWriter(type));
        const side = matchSidecar(file, byDir.get(dir) || []);
        let date = side?.date || null;
        let dateSource = date ? "takeout-json" : null;
        let gps = side?.gps || null;
        if (side) withJson++;
        if (!date) {
          const ex = await readExif(await getBlob());
          date = ex.date;
          dateSource = date ? "exif" : null;
          gps = gps || ex.gps;
        }
        return {
          source: "takeout",
          name: file,
          path: e.filename,
          type,
          size: e.uncompressedSize,
          date,
          dateSource,
          gps,
          favorite: Boolean(side?.favorite),
          camera: undefined, // read from EXIF during analysis
          metaChecked: false,
          hasExifDate: undefined,
          getBlob,
          getAnalysisBlob: getBlob,
        };
      },
      { onProgress, signal }
    );
    photos.push(...recs);
  }
  return { photos, stats: { images: photos.length, withJson, readers } };
}
