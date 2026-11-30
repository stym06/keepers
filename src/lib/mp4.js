// Minimal ISO-BMFF (MP4 / MOV) reader: creation date, duration, display size.
// Only the `moov` box is read, wherever it lives in the file (cameras often
// write it at the end).

const MAC_EPOCH_OFFSET = 2082844800; // seconds between 1904-01-01 and 1970-01-01

async function view(blob, start, len) {
  return new DataView(await blob.slice(start, Math.min(blob.size, start + len)).arrayBuffer());
}

const fourcc = (v, o) =>
  String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));

function u64(v, o) {
  return v.getUint32(o) * 2 ** 32 + v.getUint32(o + 4);
}

function* children(v, start, end) {
  let p = start;
  while (p + 8 <= end) {
    let size = v.getUint32(p);
    const type = fourcc(v, p + 4);
    let header = 8;
    if (size === 1) {
      size = u64(v, p + 8);
      header = 16;
    } else if (size === 0) size = end - p;
    if (size < header || p + size > end) return;
    yield { type, start: p + header, end: p + size };
    p += size;
  }
}

export async function readMp4Meta(blob) {
  // Walk top-level boxes using tiny reads until we find moov.
  let pos = 0;
  let moov = null;
  for (let guard = 0; guard < 64 && pos + 8 <= blob.size; guard++) {
    const h = await view(blob, pos, 16);
    let size = h.getUint32(0);
    const type = fourcc(h, 4);
    let header = 8;
    if (size === 1) {
      size = u64(h, 8);
      header = 16;
    } else if (size === 0) size = blob.size - pos;
    if (size < header) break;
    if (type === 'moov') {
      if (size > 64 * 1024 * 1024) throw new Error('moov too large');
      moov = await view(blob, pos, size);
      moov._hdr = header;
      break;
    }
    pos += size;
  }
  if (!moov) throw new Error('no moov box');

  const meta = { date: null, duration: null, width: null, height: null, rotation: 0 };
  for (const box of children(moov, moov._hdr, moov.byteLength)) {
    if (box.type === 'mvhd') {
      const ver = moov.getUint8(box.start);
      const b = box.start + 4;
      const created = ver === 1 ? u64(moov, b) : moov.getUint32(b);
      const timescale = ver === 1 ? moov.getUint32(b + 16) : moov.getUint32(b + 8);
      const dur = ver === 1 ? u64(moov, b + 20) : moov.getUint32(b + 12);
      if (created > MAC_EPOCH_OFFSET) meta.date = (created - MAC_EPOCH_OFFSET) * 1000;
      if (timescale) meta.duration = dur / timescale;
    } else if (box.type === 'trak') {
      let tkhd = null;
      let handler = null;
      for (const c of children(moov, box.start, box.end)) {
        if (c.type === 'tkhd') tkhd = c;
        if (c.type === 'mdia') {
          for (const m of children(moov, c.start, c.end)) {
            if (m.type === 'hdlr') handler = fourcc(moov, m.start + 8);
          }
        }
      }
      if (handler === 'vide' && tkhd && !meta.width) {
        const ver = moov.getUint8(tkhd.start);
        const b = tkhd.start + 4 + (ver === 1 ? 32 : 20) + 8 + 8; // -> matrix
        const a = moov.getInt32(b) / 65536;
        const bb = moov.getInt32(b + 4) / 65536;
        const w = moov.getUint32(b + 36) / 65536;
        const hgt = moov.getUint32(b + 40) / 65536;
        const rot = Math.round((Math.atan2(bb, a) * 180) / Math.PI);
        meta.rotation = ((rot % 360) + 360) % 360;
        const swap = meta.rotation === 90 || meta.rotation === 270;
        meta.width = Math.round(swap ? hgt : w);
        meta.height = Math.round(swap ? w : hgt);
      }
    }
  }
  return meta;
}
