// Background worker: metadata extraction and thumbnail rendering, off the UI thread.
import { readArwMeta, readJpegMeta } from './exif.js';
import { readMp4Meta } from './mp4.js';

self.onmessage = async ({ data }) => {
  const { id, op } = data;
  try {
    let result;
    if (op === 'meta') result = await meta(data.file, data.ext);
    else if (op === 'thumb') result = await thumb(data);
    else if (op === 'oriented') result = await oriented(data);
    else throw new Error(`unknown op ${op}`);
    self.postMessage({ id, ok: true, result });
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err?.message || err) });
  }
};

async function meta(file, ext) {
  if (ext === 'arw') return readArwMeta(file);
  if (ext === 'jpg' || ext === 'jpeg') return readJpegMeta(file);
  return readMp4Meta(file);
}

/** The blob to decode for display: the file itself, or the embedded JPEG inside a RAW. */
function sourceBlob(file, ext, preview) {
  if (ext !== 'arw') return file;
  if (!preview) throw new Error('RAW file has no embedded preview');
  return file.slice(preview.offset, preview.offset + preview.length, 'image/jpeg');
}

function applyOrientation(ctx, o, w, h) {
  switch (o) {
    case 2: ctx.transform(-1, 0, 0, 1, w, 0); break;
    case 3: ctx.transform(-1, 0, 0, -1, w, h); break;
    case 4: ctx.transform(1, 0, 0, -1, 0, h); break;
    case 5: ctx.transform(0, 1, 1, 0, 0, 0); break;
    case 6: ctx.transform(0, 1, -1, 0, h, 0); break;
    case 7: ctx.transform(0, -1, -1, 0, h, w); break;
    case 8: ctx.transform(0, -1, 1, 0, 0, w); break;
  }
}

async function render(blob, { manualOrientation, targetHeight, displayHeight, quality }) {
  const o = manualOrientation || 1;
  const swap = o >= 5 && o <= 8;
  const opts = { resizeQuality: 'high' };
  // JPEGs carry their own EXIF orientation, which createImageBitmap honours by default.
  // RAW previews don't, so we rotate those by hand using the RAW's orientation tag.
  // Never upscale: only resize when we know (or must assume) the source is bigger.
  if (targetHeight && !(displayHeight && displayHeight <= targetHeight)) {
    opts[swap ? 'resizeWidth' : 'resizeHeight'] = targetHeight;
  }
  const bmp = await createImageBitmap(blob, opts);
  const w = bmp.width;
  const h = bmp.height;
  const canvas = new OffscreenCanvas(swap ? h : w, swap ? w : h);
  const ctx = canvas.getContext('2d');
  applyOrientation(ctx, o, w, h);
  ctx.drawImage(bmp, 0, 0);
  bmp.close();
  const out = await canvas.convertToBlob({ type: 'image/jpeg', quality });
  return { blob: out, width: canvas.width, height: canvas.height };
}

async function thumb({ file, ext, preview, orientation, height, displayHeight }) {
  const src = sourceBlob(file, ext, preview);
  return render(src, { manualOrientation: ext === 'arw' ? orientation : 1, targetHeight: height, displayHeight, quality: 0.8 });
}

/** Full-size, correctly rotated RAW preview (only needed when the camera was held sideways). */
async function oriented({ file, preview, orientation }) {
  return render(sourceBlob(file, 'arw', preview), { manualOrientation: orientation, quality: 0.92 });
}
