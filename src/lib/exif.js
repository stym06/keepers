// Tiny, dependency-free metadata reader for JPEG and Sony ARW (TIFF-based RAW).
//
// Works on any Blob (File in the browser, or a Blob built from a Buffer in Node),
// reading only small slices so that multi-gigabyte folders index quickly.
//
// For ARW we locate the largest embedded JPEG preview, which is what we show in
// the UI: browsers cannot decode the raw sensor data itself.

const TIFF_TYPES = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4 };

const TAG = {
  ImageWidth: 0x0100,
  ImageLength: 0x0101,
  Compression: 0x0103,
  Make: 0x010f,
  Model: 0x0110,
  StripOffsets: 0x0111,
  Orientation: 0x0112,
  StripByteCounts: 0x0117,
  DateTime: 0x0132,
  SubIFDs: 0x014a,
  JpegOffset: 0x0201,
  JpegLength: 0x0202,
  ExposureTime: 0x829a,
  FNumber: 0x829d,
  ExifIFD: 0x8769,
  ISO: 0x8827,
  DateTimeOriginal: 0x9003,
  FocalLength: 0x920a,
  PixelXDimension: 0xa002,
  PixelYDimension: 0xa003,
  FocalLength35: 0xa405,
  LensModel: 0xa434,
};

class OutOfRange extends Error {
  constructor(need) {
    super('need more bytes');
    this.need = need;
  }
}

async function readBytes(blob, start, length) {
  const end = Math.min(blob.size, start + length);
  return new DataView(await blob.slice(start, end).arrayBuffer());
}

/** Parse a TIFF structure that begins at `base` inside `view`. */
function parseTiff(view, base) {
  const le = view.getUint16(base) === 0x4949;
  const len = view.byteLength;
  const chk = (o, n) => {
    if (base + o + n > len) throw new OutOfRange(base + o + n);
  };
  const u16 = (o) => (chk(o, 2), view.getUint16(base + o, le));
  const u32 = (o) => (chk(o, 4), view.getUint32(base + o, le));
  const s32 = (o) => (chk(o, 4), view.getInt32(base + o, le));
  if (u16(2) !== 42) throw new Error('not a TIFF');

  const out = { jpegs: [], ifd0: {} };
  const seen = new Set();

  const readValue = (entry) => {
    const type = u16(entry + 2);
    const count = u32(entry + 4);
    const size = TIFF_TYPES[type] || 1;
    const total = size * count;
    const at = total <= 4 ? entry + 8 : u32(entry + 8);
    if (count > 4096 && type !== 2 && type !== 7) return null; // avoid giant arrays
    switch (type) {
      case 2: {
        // ASCII
        chk(at, Math.min(count, 256));
        let s = '';
        for (let i = 0; i < Math.min(count, 256); i++) {
          const c = view.getUint8(base + at + i);
          if (c === 0) break;
          s += String.fromCharCode(c);
        }
        return s.trim();
      }
      case 3: {
        const a = [];
        for (let i = 0; i < count; i++) a.push(u16(at + i * 2));
        return count === 1 ? a[0] : a;
      }
      case 4:
      case 13: {
        const a = [];
        for (let i = 0; i < count; i++) a.push(u32(at + i * 4));
        return count === 1 ? a[0] : a;
      }
      case 5:
      case 10: {
        const a = [];
        for (let i = 0; i < count; i++) {
          const n = type === 5 ? u32(at + i * 8) : s32(at + i * 8);
          const d = type === 5 ? u32(at + i * 8 + 4) : s32(at + i * 8 + 4);
          a.push(d ? n / d : 0);
        }
        return count === 1 ? a[0] : a;
      }
      default:
        return null;
    }
  };

  const readIfd = (offset, kind, depth) => {
    if (!offset || seen.has(offset) || depth > 4) return;
    seen.add(offset);
    const n = u16(offset);
    if (n > 1000) return;
    const tags = {};
    for (let i = 0; i < n; i++) {
      const e = offset + 2 + i * 12;
      const tag = u16(e);
      try {
        tags[tag] = readValue(e);
      } catch (err) {
        if (err instanceof OutOfRange && (tag === TAG.ExifIFD || tag === TAG.SubIFDs)) throw err;
        // Ignore unreadable individual values (e.g. maker notes far into the file).
      }
    }
    if (kind === 'ifd0') out.ifd0 = tags;
    if (kind === 'exif') out.exif = tags;

    // Embedded JPEG previews: JPEGInterchangeFormat pair, or JPEG-compressed strips.
    if (tags[TAG.JpegOffset] && tags[TAG.JpegLength]) {
      out.jpegs.push({ offset: base + tags[TAG.JpegOffset], length: tags[TAG.JpegLength] });
    } else if ((tags[TAG.Compression] === 6 || tags[TAG.Compression] === 7) && tags[TAG.StripOffsets] != null) {
      const offs = [].concat(tags[TAG.StripOffsets]);
      const lens = [].concat(tags[TAG.StripByteCounts] || []);
      if (offs.length === 1 && lens.length === 1) out.jpegs.push({ offset: base + offs[0], length: lens[0] });
    }

    if (tags[TAG.ExifIFD]) readIfd(tags[TAG.ExifIFD], 'exif', depth + 1);
    if (tags[TAG.SubIFDs] != null) for (const s of [].concat(tags[TAG.SubIFDs])) readIfd(s, 'sub', depth + 1);

    if (kind === 'ifd0' || kind === 'ifd1') {
      const next = u32(offset + 2 + n * 12);
      if (next) readIfd(next, 'ifd1', depth + 1);
    }
  };

  readIfd(u32(4), 'ifd0', 0);
  return out;
}

/**
 * "2024:09:14 17:03:22" -> epoch ms, interpreted as local wall-clock time.
 * We deliberately ignore OffsetTimeOriginal: like Google Photos, we show the
 * time on the camera's clock where the photo was taken, not shifted to the
 * viewer's timezone.
 */
export function parseExifDate(s) {
  if (!s || typeof s !== 'string') return null;
  const m = s.match(/^(\d{4})[:-](\d{2})[:-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (!m) return null;
  const [y, mo, d, h, mi, se] = m.slice(1).map(Number);
  if (y < 1971 || mo < 1 || mo > 12) return null;
  return new Date(y, mo - 1, d, h, mi, se).getTime();
}

function summarize(t, extra = {}) {
  const i0 = t.ifd0 || {};
  const ex = t.exif || {};
  const date =
    parseExifDate(ex[TAG.DateTimeOriginal]) ?? parseExifDate(i0[TAG.DateTime]) ?? null;
  return {
    date,
    orientation: i0[TAG.Orientation] || 1,
    make: i0[TAG.Make] || null,
    model: i0[TAG.Model] || null,
    lens: ex[TAG.LensModel] || null,
    exposure: ex[TAG.ExposureTime] || null,
    fnumber: ex[TAG.FNumber] || null,
    iso: Array.isArray(ex[TAG.ISO]) ? ex[TAG.ISO][0] : ex[TAG.ISO] || null,
    focal: ex[TAG.FocalLength] || null,
    focal35: ex[TAG.FocalLength35] || null,
    width: ex[TAG.PixelXDimension] || null,
    height: ex[TAG.PixelYDimension] || null,
    ...extra,
  };
}

/** Read the SOF dimensions from the start of a JPEG stream. Returns {width,height} or null. */
function jpegDims(view, start = 0) {
  let p = start + 2;
  while (p + 9 < view.byteLength) {
    if (view.getUint8(p) !== 0xff) return null;
    const marker = view.getUint8(p + 1);
    if (marker === 0xff) {
      p++;
      continue;
    }
    const segLen = view.getUint16(p + 2);
    const isSOF = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSOF) return { height: view.getUint16(p + 5), width: view.getUint16(p + 7) };
    if (marker === 0xda) return null;
    p += 2 + segLen;
  }
  return null;
}

/** Apply EXIF orientation to raw pixel dimensions. */
export function orientedSize(w, h, orientation) {
  return orientation >= 5 && orientation <= 8 ? { width: h, height: w } : { width: w, height: h };
}

export async function readJpegMeta(blob) {
  const view = await readBytes(blob, 0, 192 * 1024);
  if (view.byteLength < 4 || view.getUint16(0) !== 0xffd8) throw new Error('not a JPEG');
  let tiff = null;
  let dims = null;
  let p = 2;
  while (p + 4 <= view.byteLength) {
    if (view.getUint8(p) !== 0xff) break;
    const marker = view.getUint8(p + 1);
    if (marker === 0xff) {
      p++;
      continue;
    }
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) {
      p += 2;
      continue;
    }
    const segLen = view.getUint16(p + 2);
    if (marker === 0xe1 && !tiff && p + 10 < view.byteLength && view.getUint32(p + 4) === 0x45786966) {
      try {
        tiff = parseTiff(view, p + 10);
      } catch {
        /* corrupt / truncated EXIF — ignore */
      }
    }
    const isSOF = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSOF && p + 9 <= view.byteLength) {
      dims = { height: view.getUint16(p + 5), width: view.getUint16(p + 7) };
      break;
    }
    if (marker === 0xda) break;
    p += 2 + segLen;
  }
  const meta = summarize(tiff || {});
  if (dims) {
    meta.width = dims.width;
    meta.height = dims.height;
  }
  if (meta.width && meta.height) Object.assign(meta, orientedSize(meta.width, meta.height, meta.orientation));
  return meta;
}

export async function readArwMeta(blob) {
  let size = 256 * 1024;
  let tiff;
  for (let attempt = 0; attempt < 3; attempt++) {
    const view = await readBytes(blob, 0, size);
    try {
      tiff = parseTiff(view, 0);
      break;
    } catch (err) {
      if (!(err instanceof OutOfRange) || size >= blob.size) throw err;
      size = Math.min(blob.size, Math.max(err.need + 64 * 1024, size * 4));
    }
  }
  if (!tiff) throw new Error('could not parse ARW');
  // Choose the largest valid embedded JPEG.
  const candidates = tiff.jpegs
    .filter((j) => j.length > 1024 && j.offset + j.length <= blob.size)
    .sort((a, b) => b.length - a.length);
  let preview = null;
  for (const c of candidates) {
    const head = await readBytes(blob, c.offset, 64 * 1024);
    if (head.byteLength > 4 && head.getUint16(0) === 0xffd8) {
      preview = { offset: c.offset, length: c.length, ...(jpegDims(head) || {}) };
      break;
    }
  }
  const meta = summarize(tiff, { preview });
  // Prefer preview dimensions for aspect ratio (the sensor size tags in ARW vary by model).
  const w = preview?.width || meta.width;
  const h = preview?.height || meta.height;
  if (w && h) Object.assign(meta, orientedSize(w, h, meta.orientation));
  return meta;
}
