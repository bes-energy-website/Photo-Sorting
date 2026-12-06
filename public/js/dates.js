// Date-taken and camera metadata.
// Order of trust: EXIF DateTimeOriginal > EXIF CreateDate > source metadata
// (Takeout JSON / Google createTime) > file date > none ("Unsorted").

import exifr from "../vendor/exifr.esm.mjs";

const EXIF_TAGS = ["DateTimeOriginal", "CreateDate", "DateTimeDigitized", "Make", "Model", "ExifImageWidth", "ExifImageHeight"];

/**
 * Read date and camera info from an image blob. Only the metadata segments are read.
 * @returns {{date: Date|null, make: string, model: string, hasExif: boolean}}
 */
export async function readExif(blob) {
  try {
    const t = await exifr.parse(blob, EXIF_TAGS);
    if (!t) return { date: null, make: "", model: "", hasExif: false };
    const date = validDate(t.DateTimeOriginal) || validDate(t.CreateDate) || validDate(t.DateTimeDigitized);
    return {
      date,
      make: String(t.Make || "").trim(),
      model: String(t.Model || "").trim(),
      hasExif: true,
    };
  } catch {
    return { date: null, make: "", model: "", hasExif: false };
  }
}

export function validDate(d) {
  if (!d) return null;
  const dt = d instanceof Date ? d : new Date(d);
  const t = dt.getTime();
  // Reject obviously bogus camera clocks (before 1990 or more than a day in the future).
  if (!Number.isFinite(t) || t < Date.UTC(1990, 0, 1) || t > Date.now() + 86400000) return null;
  return dt;
}

/**
 * File modification date as a fallback. On iOS the Photos picker hands over copies
 * whose lastModified is the moment of selection, which is not when the photo was
 * taken: any file date within 15 minutes of the import is treated as unknown.
 */
export function fileDateFallback(lastModified, importStartedAt) {
  if (!lastModified) return null;
  if (Math.abs(lastModified - importStartedAt) < 15 * 60 * 1000) return null;
  return validDate(new Date(lastModified));
}
