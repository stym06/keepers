// Copy liked items into a destination folder chosen by the user.
// Originals are only read, never moved or modified.

export const MANIFEST_NAME = 'sorted-photos-and-videos.json';

/** Which files of each item to copy. pairMode: 'both' | 'jpg' | 'raw' (only affects RAW+JPG pairs). */
export function planExport(items, { pairMode = 'both', keepFolders = true } = {}) {
  const files = [];
  const used = new Set();
  for (const it of items) {
    let chosen = it.files;
    if (it.files.length > 1 && it.raw) {
      if (pairMode === 'jpg') chosen = it.files.filter((f) => f.ext !== 'arw');
      if (pairMode === 'raw') chosen = it.files.filter((f) => f.ext === 'arw');
      if (!chosen.length) chosen = it.files;
    }
    for (const f of chosen) {
      let dest = keepFolders ? f.path : f.name;
      if (!keepFolders) dest = uniqueName(dest, used);
      used.add(dest.toLowerCase());
      files.push({ item: it, src: f, dest });
    }
  }
  return { files, bytes: files.reduce((s, f) => s + f.src.size, 0) };
}

function uniqueName(name, used) {
  if (!used.has(name.toLowerCase())) return name;
  const dot = name.lastIndexOf('.');
  const base = dot < 0 ? name : name.slice(0, dot);
  const ext = dot < 0 ? '' : name.slice(dot);
  for (let i = 2; ; i++) {
    const n = `${base} (${i})${ext}`;
    if (!used.has(n.toLowerCase())) return n;
  }
}

async function dirFor(root, path, cache) {
  const parts = path.split('/').slice(0, -1);
  let dir = root;
  let key = '';
  for (const p of parts) {
    key += `/${p}`;
    if (!cache.has(key)) cache.set(key, dir.getDirectoryHandle(p, { create: true }));
    dir = await cache.get(key);
  }
  return dir;
}

async function existingSize(dir, name) {
  try {
    const fh = await dir.getFileHandle(name);
    return (await fh.getFile()).size;
  } catch {
    return -1;
  }
}

/**
 * Run the copy. onProgress({ done, total, bytes, totalBytes, current }).
 * Files that already exist at the destination with the same size are skipped,
 * so an interrupted export can simply be run again.
 */
export async function runExport(dest, plan, { onProgress, signal, manifest, manifestName = MANIFEST_NAME } = {}) {
  const cache = new Map();
  const result = { copied: 0, skipped: 0, failed: [], bytes: 0 };
  let bytesDone = 0;
  const report = (current) =>
    onProgress?.({
      done: result.copied + result.skipped + result.failed.length,
      total: plan.files.length,
      bytes: bytesDone,
      totalBytes: plan.bytes,
      current,
    });

  for (const job of plan.files) {
    if (signal?.aborted) throw new DOMException('Export cancelled', 'AbortError');
    let name = job.dest.split('/').pop();
    report(job.dest);
    try {
      const dir = await dirFor(dest, job.dest, cache);
      const have = await existingSize(dir, name);
      if (have === job.src.size) {
        result.skipped++;
        bytesDone += job.src.size;
        continue;
      }
      if (have >= 0) {
        // A different file already has this name: never overwrite, pick "name (2).ext".
        const original = name;
        const taken = new Set([name.toLowerCase()]);
        for (;;) {
          name = uniqueName(original, taken);
          const sz = await existingSize(dir, name);
          if (sz < 0) break;
          taken.add(name.toLowerCase());
        }
      }
      const file = job.src.handle ? await job.src.handle.getFile() : job.src.file;
      const fh = await dir.getFileHandle(name, { create: true });
      const writable = await fh.createWritable();
      let last = 0;
      const base = bytesDone;
      const counter = new TransformStream({
        transform(chunk, ctl) {
          bytesDone += chunk.byteLength;
          const now = performance.now();
          if (now - last > 80) {
            last = now;
            report(job.dest);
          }
          ctl.enqueue(chunk);
        },
      });
      try {
        await file.stream().pipeThrough(counter).pipeTo(writable, { signal });
      } catch (err) {
        bytesDone = base;
        throw err;
      }
      bytesDone = base + job.src.size;
      result.copied++;
      result.bytes += job.src.size;
    } catch (err) {
      if (err.name === 'AbortError') throw err;
      result.failed.push({ path: job.dest, error: err.message });
    }
  }
  report(null);

  if (manifest) {
    try {
      const fh = await dest.getFileHandle(manifestName, { create: true });
      const w = await fh.createWritable();
      await w.write(JSON.stringify(manifest, null, 2));
      await w.close();
    } catch (err) {
      result.failed.push({ path: manifestName, error: err.message });
    }
  }
  return result;
}
