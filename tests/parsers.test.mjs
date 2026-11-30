// Unit tests for the pure parsers. Fixtures are synthesized in-memory, so no
// personal media ever needs to live in the repo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readJpegMeta, readArwMeta, parseExifDate } from '../src/lib/exif.js';
import { readMp4Meta } from '../src/lib/mp4.js';
import { buildItems } from '../src/lib/scan.js';
import { planExport } from '../src/lib/exporter.js';

/** Little-endian TIFF with IFD0 {Make, Orientation, ExifIFD, [JPEG preview]} + Exif {DateTimeOriginal}. */
function tiff({ orientation = 1, date = '2024:09:14 17:03:22', preview = null } = {}) {
  const entries0 = preview ? 5 : 3;
  const ifd0 = 8;
  const exif = ifd0 + 2 + entries0 * 12 + 4;
  const data = exif + 2 + 12 + 4;
  const make = Buffer.from('SONY\0');
  const dt = Buffer.from(`${date}\0`);
  const makeOff = data;
  const dtOff = data + make.length + 1;
  const prevOff = dtOff + dt.length + 1;
  const b = Buffer.alloc(prevOff + (preview?.length || 0));
  b.write('II', 0);
  b.writeUInt16LE(42, 2);
  b.writeUInt32LE(ifd0, 4);
  let p = ifd0;
  b.writeUInt16LE(entries0, p);
  p += 2;
  const entry = (tag, type, count, val) => {
    b.writeUInt16LE(tag, p);
    b.writeUInt16LE(type, p + 2);
    b.writeUInt32LE(count, p + 4);
    b.writeUInt32LE(val, p + 8);
    p += 12;
  };
  entry(0x010f, 2, make.length, makeOff);
  entry(0x0112, 3, 1, orientation);
  entry(0x8769, 4, 1, exif);
  if (preview) {
    entry(0x0201, 4, 1, prevOff);
    entry(0x0202, 4, 1, preview.length);
  }
  b.writeUInt32LE(0, p);
  p = exif;
  b.writeUInt16LE(1, p);
  p += 2;
  entry(0x9003, 2, dt.length, dtOff);
  b.writeUInt32LE(0, p);
  make.copy(b, makeOff);
  dt.copy(b, dtOff);
  if (preview) preview.copy(b, prevOff);
  return b;
}

/** Minimal JPEG: SOI, APP1 Exif, SOF0 (w×h), EOI. */
function jpeg(w, h, exifTiff) {
  const app1 = exifTiff ? Buffer.concat([Buffer.from([0xff, 0xe1, 0, 0]), Buffer.from('Exif\0\0'), exifTiff]) : Buffer.alloc(0);
  if (exifTiff) app1.writeUInt16BE(app1.length - 2, 2);
  const sof = Buffer.from([0xff, 0xc0, 0, 11, 8, h >> 8, h & 255, w >> 8, w & 255, 1, 1, 0x11, 0]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app1, sof, Buffer.from([0xff, 0xd9])]);
}

const blob = (buf) => new Blob([buf]);

test('JPEG: dimensions, EXIF date, orientation swaps width/height', async () => {
  const m = await readJpegMeta(blob(jpeg(1800, 1200, tiff({ orientation: 6 }))));
  assert.equal(m.make, 'SONY');
  assert.equal(m.orientation, 6);
  assert.deepEqual([m.width, m.height], [1200, 1800]);
  assert.equal(m.date, new Date(2024, 8, 14, 17, 3, 22).getTime());
});

test('JPEG without EXIF still yields dimensions', async () => {
  const m = await readJpegMeta(blob(jpeg(640, 480)));
  assert.deepEqual([m.width, m.height, m.date], [640, 480, null]);
});

test('ARW: finds the embedded JPEG preview and its size', async () => {
  const preview = Buffer.concat([jpeg(1616, 1080), Buffer.alloc(2000)]);
  const raw = tiff({ preview });
  const m = await readArwMeta(blob(raw));
  assert.ok(m.preview);
  assert.equal(raw.readUInt16BE(m.preview.offset), 0xffd8);
  assert.deepEqual([m.width, m.height], [1616, 1080]);
});

test('parseExifDate rejects junk', () => {
  assert.equal(parseExifDate('0000:00:00 00:00:00'), null);
  assert.equal(parseExifDate(''), null);
});

function box(type, ...payload) {
  const body = Buffer.concat(payload);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + body.length);
  head.write(type, 4);
  return Buffer.concat([head, body]);
}

test('MP4: date, duration and rotated display size, moov at end of file', async () => {
  const created = Math.floor(Date.UTC(2024, 8, 14, 10, 20) / 1000) + 2082844800;
  const mvhd = Buffer.alloc(100);
  mvhd.writeUInt32BE(created, 4);
  mvhd.writeUInt32BE(1000, 12);
  mvhd.writeUInt32BE(6000, 16);
  const tkhd = Buffer.alloc(84);
  // 90° rotation matrix: a=0 b=1 c=-1 d=0
  tkhd.writeInt32BE(0, 40);
  tkhd.writeInt32BE(0x10000, 44);
  tkhd.writeInt32BE(-0x10000, 52);
  tkhd.writeUInt32BE(1920 * 65536, 76);
  tkhd.writeUInt32BE(1080 * 65536, 80);
  const hdlr = Buffer.alloc(24);
  hdlr.write('vide', 8);
  const file = Buffer.concat([
    box('ftyp', Buffer.from('isom0000')),
    box('mdat', Buffer.alloc(5000)),
    box('moov', box('mvhd', mvhd), box('trak', box('tkhd', tkhd), box('mdia', box('hdlr', hdlr)))),
  ]);
  const m = await readMp4Meta(blob(file));
  assert.equal(m.date, Date.UTC(2024, 8, 14, 10, 20));
  assert.equal(m.duration, 6);
  assert.equal(m.rotation, 90);
  assert.deepEqual([m.width, m.height], [1080, 1920]);
});

test('RAW+JPG with the same name become one item; export modes', () => {
  const f = (path, size) => ({ path, file: { size, lastModified: 0 } });
  const items = buildItems([f('A/DSC1.ARW', 100), f('A/DSC1.JPG', 10), f('B/DSC1.JPG', 20), f('V/C1.MP4', 50)], 'root');
  assert.equal(items.length, 3);
  const pair = items.find((i) => i.files.length === 2);
  assert.equal(pair.primary.ext, 'jpg');
  assert.equal(planExport(items).files.length, 4);
  assert.deepEqual(planExport(items, { pairMode: 'raw' }).files.map((x) => x.dest).sort(), ['A/DSC1.ARW', 'B/DSC1.JPG', 'V/C1.MP4']);
  const flat = planExport(items, { pairMode: 'jpg', keepFolders: false }).files.map((x) => x.dest).sort();
  assert.deepEqual(flat, ['C1.MP4', 'DSC1 (2).JPG', 'DSC1.JPG']);
});
