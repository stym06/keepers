// Media services for the UI: a worker pool for metadata & thumbnails, a main-thread
// queue for video frames, and an in-memory + IndexedDB thumbnail cache.
import { thumbCache, metaCache } from './db.js';
import { fingerprint } from './scan.js';

export const THUMB_HEIGHT = 400; // px — sharp on retina at the largest grid size

class WorkerPool {
  constructor(size) {
    this.workers = Array.from({ length: size }, () => {
      const w = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
      w.busy = false;
      w.onmessage = ({ data }) => this.#done(w, data);
      w.onerror = (e) => console.error('worker error', e);
      return w;
    });
    this.seq = 0;
    this.pending = new Map();
    this.fifo = []; // metadata: in order
    this.lifo = []; // thumbnails: newest request first (what you're looking at now)
  }
  run(op, payload, { lane = 'fifo', signal } = {}) {
    return new Promise((resolve, reject) => {
      const task = { id: ++this.seq, op, payload, resolve, reject, signal };
      if (signal) {
        signal.addEventListener('abort', () => {
          const q = lane === 'lifo' ? this.lifo : this.fifo;
          const i = q.indexOf(task);
          if (i >= 0) {
            q.splice(i, 1);
            reject(new DOMException('aborted', 'AbortError'));
          }
        });
      }
      (lane === 'lifo' ? this.lifo : this.fifo).push(task);
      this.#pump();
    });
  }
  #pump() {
    for (const w of this.workers) {
      if (w.busy) continue;
      const task = this.lifo.pop() || this.fifo.shift();
      if (!task) return;
      w.busy = true;
      this.pending.set(task.id, task);
      w.postMessage({ id: task.id, op: task.op, ...task.payload });
    }
  }
  #done(w, data) {
    w.busy = false;
    const task = this.pending.get(data.id);
    this.pending.delete(data.id);
    if (task) data.ok ? task.resolve(data.result) : task.reject(new Error(data.error));
    this.#pump();
  }
}

const cores = navigator.hardwareConcurrency || 4;
export const pool = new WorkerPool(Math.max(2, Math.min(6, cores - 2)));

// ---------------------------------------------------------------- metadata

/** Fill in date/size/camera info for every item, using the cache where possible. */
export async function indexItems(items, onProgress) {
  const keys = items.map((it) => fingerprint(it.primary));
  const cached = await metaCache.getMany(keys);
  let done = 0;
  const fresh = [];
  const tick = () => onProgress?.(++done, items.length);
  await Promise.all(
    items.map(async (it, i) => {
      let m = cached[i];
      if (!m) {
        try {
          m = await pool.run('meta', { file: it.primary.file, ext: it.primary.ext });
        } catch (err) {
          m = { error: err.message };
        }
        fresh.push([keys[i], m]);
      }
      applyMeta(it, m);
      tick();
    }),
  );
  if (fresh.length) metaCache.putMany(fresh).catch(() => {});
}

function applyMeta(it, m) {
  it.meta = m || {};
  if (m?.date) {
    it.date = m.date;
    it.dateSource = it.kind === 'video' ? 'video' : 'exif';
  }
  if (m?.width && m?.height) {
    it.width = m.width;
    it.height = m.height;
  }
}

// ---------------------------------------------------------------- thumbnails

const memory = new Map(); // fingerprint -> object URL (kept for the session)

function remember(key, blob) {
  const url = URL.createObjectURL(blob);
  memory.set(key, url);
  return url;
}

/** Resolve an object URL for an item's thumbnail. Abortable, so fast scrolling skips work. */
export async function getThumb(item, signal) {
  const key = fingerprint(item.primary);
  if (memory.has(key)) return memory.get(key);
  const stored = await thumbCache.get(key);
  if (stored) return remember(key, stored);
  if (signal?.aborted) throw new DOMException('aborted', 'AbortError');

  let blob;
  if (item.kind === 'video') {
    blob = await videoQueue.run(() => videoFrame(item.primary.file, THUMB_HEIGHT), signal);
  } else {
    const res = await pool.run(
      'thumb',
      {
        file: item.primary.file,
        ext: item.primary.ext,
        preview: item.meta?.preview,
        orientation: item.meta?.orientation,
        height: THUMB_HEIGHT,
        displayHeight: item.height,
      },
      { lane: 'lifo', signal },
    );
    blob = res.blob;
    // If metadata didn't give us dimensions, learn them from the decoded image.
    if (!item.width) {
      item.width = res.width;
      item.height = res.height;
    }
  }
  thumbCache.put(key, blob);
  return remember(key, blob);
}

export const peekThumb = (item) => memory.get(fingerprint(item.primary)) || null;

class SerialQueue {
  constructor(concurrency) {
    this.c = concurrency;
    this.active = 0;
    this.q = [];
  }
  run(fn, signal) {
    return new Promise((resolve, reject) => {
      const job = { fn, resolve, reject, signal };
      signal?.addEventListener('abort', () => {
        const i = this.q.indexOf(job);
        if (i >= 0) {
          this.q.splice(i, 1);
          reject(new DOMException('aborted', 'AbortError'));
        }
      });
      this.q.push(job);
      this.#next();
    });
  }
  #next() {
    while (this.active < this.c && this.q.length) {
      const job = this.q.pop(); // newest first
      this.active++;
      job
        .fn()
        .then(job.resolve, job.reject)
        .finally(() => {
          this.active--;
          this.#next();
        });
    }
  }
}
const videoQueue = new SerialQueue(2);

/** Grab a representative frame from a video file. */
export function videoFrame(file, height) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const v = document.createElement('video');
    v.muted = true;
    v.preload = 'auto';
    v.playsInline = true;
    const cleanup = () => {
      v.removeAttribute('src');
      v.load();
      URL.revokeObjectURL(url);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('video thumbnail timed out'));
    }, 15000);
    v.onerror = () => {
      clearTimeout(timer);
      cleanup();
      reject(new Error('this browser cannot decode the video'));
    };
    v.onloadedmetadata = () => {
      v.currentTime = Math.min(1, (v.duration || 0) * 0.1);
    };
    v.onseeked = () => {
      clearTimeout(timer);
      const scale = Math.min(1, height / v.videoHeight);
      const c = document.createElement('canvas');
      c.width = Math.round(v.videoWidth * scale);
      c.height = Math.round(v.videoHeight * scale);
      c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
      c.toBlob(
        (b) => {
          cleanup();
          b ? resolve(b) : reject(new Error('could not encode frame'));
        },
        'image/jpeg',
        0.8,
      );
    };
    v.src = url;
  });
}

// ---------------------------------------------------------------- full-size

/** Object URL for full-screen viewing. Caller must call release(). */
export async function getFull(item) {
  if (item.kind === 'video') return { url: URL.createObjectURL(item.primary.file), release: revoke };
  const f = item.primary;
  if (f.ext !== 'arw') return { url: URL.createObjectURL(f.file), release: revoke };
  const { preview, orientation } = item.meta || {};
  if (!preview) throw new Error('This RAW file has no embedded preview to show.');
  let blob;
  if (!orientation || orientation === 1) {
    blob = f.file.slice(preview.offset, preview.offset + preview.length, 'image/jpeg');
  } else {
    blob = (await pool.run('oriented', { file: f.file, preview, orientation }, { lane: 'lifo' })).blob;
  }
  return { url: URL.createObjectURL(blob), release: revoke };
}
function revoke() {
  URL.revokeObjectURL(this.url);
}
