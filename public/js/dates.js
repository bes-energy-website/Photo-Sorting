// Date-taken and camera metadata.
// Order of trust: EXIF DateTimeOriginal > EXIF CreateDate > source metadata
// (Takeout JSON / Google createTime) > file date > none ("Unsorted").

import exifr from "../vendor/exifr.esm.mjs";

const EXIF_TAGS = ["DateTimeOriginal", "CreateDate", "DateTimeDigitized", "Make", "Model", "ExifImageWidth", "ExifImageHeight", "GPSLatitude", "GPSLatitudeRef", "GPSLongitude", "GPSLongitudeRef"];

/**
 * Read date and camera info from an image blob. Only the metadata segments are read.
 * @returns {{date: Date|null, make: string, model: string, hasExif: boolean, gps: {lat, lon}|null}}
 */
export async function readExif(blob) {
  try {
    const t = await exifr.parse(blob, EXIF_TAGS);
    if (!t) return { date: null, make: "", model: "", hasExif: false, gps: null };
    const date = validDate(t.DateTimeOriginal) || validDate(t.CreateDate) || validDate(t.DateTimeDigitized);
    return {
      date,
      make: String(t.Make || "").trim(),
      model: String(t.Model || "").trim(),
      hasExif: true,
      gps: gpsFrom(t),
    };
  } catch {
    return { date: null, make: "", model: "", hasExif: false, gps: null };
  }
}

function dms(v) {
  if (typeof v === "number") return v;
  if (Array.isArray(v) && v.length) return Number(v[0]) + Number(v[1] || 0) / 60 + Number(v[2] || 0) / 3600;
  return NaN;
}

/** Latitude/longitude in degrees from EXIF GPS tags, or null. */
function gpsFrom(t) {
  let lat = typeof t.latitude === "number" ? t.latitude : dms(t.GPSLatitude);
  let lon = typeof t.longitude === "number" ? t.longitude : dms(t.GPSLongitude);
  if (typeof t.latitude !== "number" && /S/i.test(t.GPSLatitudeRef || "")) lat = -lat;
  if (typeof t.longitude !== "number" && /W/i.test(t.GPSLongitudeRef || "")) lon = -lon;
  return validGps(lat, lon);
}

export function validGps(lat, lon) {
  lat = Number(lat);
  lon = Number(lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  if (lat === 0 && lon === 0) return null; // "no location" in Takeout and some phones
  return { lat: +lat.toFixed(5), lon: +lon.toFixed(5) };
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
