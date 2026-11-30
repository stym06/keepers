// Walk a folder and turn its files into library items.
//
// A RAW and a JPG with the same name in the same folder (DSC01234.ARW +
// DSC01234.JPG, as Sony cameras write in RAW+JPEG mode) become a single item,
// so you like it once and both files are exported together.

export const PHOTO_EXT = new Set(['jpg', 'jpeg', 'arw']);
export const VIDEO_EXT = new Set(['mp4', 'm4v', 'mov']);
const SKIP_DIRS = new Set(['@eaDir', 'node_modules', '$RECYCLE.BIN', 'System Volume Information']);

export const extOf = (name) => {
  const i = name.lastIndexOf('.');
  return i < 0 ? '' : name.slice(i + 1).toLowerCase();
};
const baseOf = (name) => {
  const i = name.lastIndexOf('.');
  return i < 0 ? name : name.slice(0, i);
};
const isMedia = (name) => !name.startsWith('.') && (PHOTO_EXT.has(extOf(name)) || VIDEO_EXT.has(extOf(name)));

/** Recursively list media files under a FileSystemDirectoryHandle. */
export async function walkHandle(root, onProgress) {
  const out = [];
  let dirs = 0;
  async function walk(dir, prefix) {
    const subdirs = [];
    const files = [];
    for await (const [name, h] of dir.entries()) {
      if (name.startsWith('.')) continue;
      if (h.kind === 'directory') {
        if (!SKIP_DIRS.has(name)) subdirs.push([name, h]);
      } else if (isMedia(name)) files.push([name, h]);
    }
    // getFile() in parallel batches — much faster on big folders.
    for (let i = 0; i < files.length; i += 64) {
      const batch = await Promise.all(
        files.slice(i, i + 64).map(async ([name, h]) => {
          try {
            return { path: prefix ? `${prefix}/${name}` : name, file: await h.getFile(), handle: h };
          } catch {
            return null; // unreadable (permissions, cloud placeholder…)
          }
        }),
      );
      for (const f of batch) if (f) out.push(f);
      onProgress?.(out.length, dirs);
    }
    dirs++;
    for (const [name, h] of subdirs) await walk(h, prefix ? `${prefix}/${name}` : name);
  }
  await walk(root, '');
  return out;
}

/** Same as walkHandle, for an <input webkitdirectory> FileList (browsers without the File System Access API). */
export function walkFileList(fileList) {
  const out = [];
  for (const file of fileList) {
    const rel = file.webkitRelativePath || file.name;
    const parts = rel.split('/');
    parts.shift(); // drop the root folder name
    if (parts.some((p) => p.startsWith('.'))) continue;
    if (isMedia(file.name)) out.push({ path: parts.join('/') || file.name, file });
  }
  return out;
}

/** Group files into items. */
export function buildItems(files, rootName) {
  const groups = new Map();
  for (const f of files) {
    const ext = extOf(f.path);
    const kind = VIDEO_EXT.has(ext) ? 'video' : 'photo';
    const slash = f.path.lastIndexOf('/');
    const dir = slash < 0 ? '' : f.path.slice(0, slash);
    const name = slash < 0 ? f.path : f.path.slice(slash + 1);
    const id = `${kind}:${dir}/${baseOf(name).toLowerCase()}`;
    let g = groups.get(id);
    if (!g) groups.set(id, (g = { id, kind, dir, files: [] }));
    g.files.push({
      name,
      path: f.path,
      ext,
      file: f.file,
      handle: f.handle,
      size: f.file.size,
      lastModified: f.file.lastModified,
    });
  }
  const items = [];
  for (const g of groups.values()) {
    // Prefer the camera JPG for display (full resolution, already developed); fall back to the RAW preview.
    g.files.sort((a, b) => rank(a.ext) - rank(b.ext));
    const primary = g.files[0];
    const raw = g.files.find((f) => f.ext === 'arw') || null;
    items.push({
      id: g.id,
      key: `${rootName}/${g.id}`,
      kind: g.kind,
      dir: g.dir,
      name: primary.name,
      files: g.files,
      primary,
      raw,
      isRawOnly: primary.ext === 'arw',
      size: g.files.reduce((s, f) => s + f.size, 0),
      date: primary.lastModified, // replaced by EXIF/MP4 date once indexed
      dateSource: 'file',
      width: null,
      height: null,
      meta: null,
    });
  }
  return items;
}

const rank = (ext) => ({ jpg: 0, jpeg: 0, mp4: 0, m4v: 1, mov: 2, arw: 5 })[ext] ?? 9;

/** Stable cache key for a file's derived data (metadata, thumbnail). */
export const fingerprint = (f) => `${f.path}|${f.size}|${f.lastModified}`;
