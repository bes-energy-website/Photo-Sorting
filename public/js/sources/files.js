// Source 2: iPhone / device photos through a multi-select file input.
// On iOS Safari, <input type="file" accept="image/*" multiple> opens the Photos picker.

import { readExif, fileDateFallback } from "../dates.js";
import { runPool } from "../util.js";

const IMAGE_RE = /\.(jpe?g|png|heic|heif|webp|tiff?|gif|avif)$/i;

export function isImageFile(file) {
  return (file.type && file.type.startsWith("image/")) || IMAGE_RE.test(file.name || "");
}

/**
 * Turn selected File objects into photo records (metadata only, no decoding yet).
 */
export async function importFiles(fileList, { onProgress, signal } = {}) {
  const started = Date.now();
  const files = [...fileList].filter(isImageFile);
  const photos = await runPool(
    files,
    6,
    async (file) => {
      const ex = await readExif(file);
      const fileDate = fileDateFallback(file.lastModified, started);
      return {
        source: "device",
        name: file.name,
        type: file.type,
        size: file.size,
        date: ex.date || fileDate,
        dateSource: ex.date ? "exif" : fileDate ? "file" : null,
        camera: ex.make || ex.model ? { make: ex.make, model: ex.model } : null,
        metaChecked: true,
        hasExifDate: Boolean(ex.date),
        exifHour: ex.date ? ex.date.getHours() : null,
        gps: ex.gps,
        getBlob: async () => file,
        getAnalysisBlob: async () => file,
      };
    },
    { onProgress, signal }
  );
  return { photos, skipped: fileList.length - files.length };
}
