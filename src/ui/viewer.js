// Full-screen viewer: browse left/right, zoom & pan, like, slideshow, filmstrip, info.
import { h, fill, icon, formatBytes, formatDateTime, formatExposure, formatDuration } from './util.js';
import { getFull, getThumb, peekThumb } from '../lib/media.js';

const STRIP_RADIUS = 30;
const SLIDE_MS = 3500;

export class Viewer {
  constructor(opts) {
    this.opts = opts;
    this.list = [];
    this.index = -1;
    this.full = new Map(); // item id -> { url, release } (current ± 1)
    this.zoom = { s: 1, x: 0, y: 0 };
    this.infoOpen = localStorageGet('keepers.info') === '1';
    this.#build();
  }

  get item() {
    return this.list[this.index];
  }
  get isOpen() {
    return this.el.classList.contains('open');
  }

  open(list, index) {
    this.list = list;
    this.el.classList.add('open');
    document.body.classList.add('viewer-open');
    this.el.classList.toggle('info-open', this.infoOpen);
    this.#show(index, 0);
    this.el.focus();
  }

  close() {
    if (!this.isOpen) return;
    const item = this.item;
    this.#stopSlideshow();
    this.#teardownMedia();
    for (const f of this.full.values()) f.release?.();
    this.full.clear();
    this.el.classList.remove('open');
    document.body.classList.remove('viewer-open');
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    this.opts.onClose(item);
  }

  /** Called by the app when likes change elsewhere (e.g. undo toast). */
  refresh() {
    if (!this.isOpen || !this.item) return;
    const liked = this.opts.isLiked(this.item);
    this.likeBtn.classList.toggle('on', liked);
    this.likeBtn.querySelector('.label').textContent = liked ? 'Liked' : 'Like';
    this.likeBtn.setAttribute('aria-pressed', String(liked));
    for (const t of this.strip.children) t.classList.toggle('liked', !!t._item && this.opts.isLiked(t._item));
  }

  // ------------------------------------------------------------------ DOM

  #build() {
    const btn = (cls, ic, title, onClick, label) =>
      h('button', { class: `vbtn ${cls}`, title, 'aria-label': title, onclick: onClick }, icon(ic), label ? h('span', { class: 'label' }, label) : null);

    this.titleEl = h('div', { class: 'v-name' });
    this.subEl = h('div', { class: 'v-sub' });
    this.counter = h('div', { class: 'v-counter' });
    this.stage = h('div', { class: 'v-stage' });
    this.mediaWrap = h('div', { class: 'v-media' });
    this.burst = h('div', { class: 'v-burst' }, icon('heart'));
    this.spinner = h('div', { class: 'v-spinner' });
    this.zoomLabel = h('div', { class: 'v-zoom-label' });
    this.errorEl = h('div', { class: 'v-error' });
    this.stage.append(
      this.mediaWrap,
      btn('v-nav prev', 'left', 'Previous  (←)', () => this.prev()),
      btn('v-nav next', 'right', 'Next  (→)', () => this.next()),
      this.burst,
      this.spinner,
      this.zoomLabel,
      this.errorEl,
    );
    this.info = h('aside', { class: 'v-info', 'aria-label': 'Photo details' });
    this.strip = h('div', { class: 'v-strip' });

    this.likeBtn = h(
      'button',
      { class: 'like-btn', title: 'Like  (L) — Shift+L to like and go to next', onclick: () => this.#like() },
      icon('heart'),
      h('span', { class: 'label' }, 'Like'),
    );
    this.playBtn = btn('', 'slideshow', 'Slideshow  (S)', () => this.#toggleSlideshow());

    this.el = h(
      'div',
      { class: 'viewer', tabindex: '-1', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Photo viewer' },
      h(
        'header',
        { class: 'v-top' },
        btn('back', 'back', 'Back to library  (Esc)', () => this.close(), 'Back to library'),
        h('div', { class: 'v-title' }, this.titleEl, this.subEl),
        this.counter,
        btn('', 'info', 'Details  (I)', () => this.#toggleInfo()),
        btn('', 'fullscreen', 'Full screen  (F)', () => this.#fullscreen()),
      ),
      h('div', { class: 'v-body' }, this.stage, this.info),
      h(
        'footer',
        { class: 'v-bottom' },
        this.strip,
        h(
          'div',
          { class: 'v-controls' },
          h('div', { class: 'v-ctl-group' }, btn('', 'zoomIn', 'Actual size  (Z)', () => this.#toggleZoom()), btn('', 'fit', 'Fit to screen  (0)', () => this.#resetZoom(true))),
          h(
            'div',
            { class: 'v-ctl-main' },
            btn('round', 'left', 'Previous  (←)', () => this.prev()),
            this.likeBtn,
            btn('round', 'right', 'Next  (→)', () => this.next()),
          ),
          h('div', { class: 'v-ctl-group right' },
            h('button', { class: 'btn', type: 'button', onclick: () => {
              this.#stopSlideshow();
              this.opts.onFriends(this.item);
            } }, 'Friend lists…'),
            this.playBtn,
          ),
        ),
      ),
    );
    document.body.append(this.el);

    this.el.addEventListener('keydown', (e) => this.#onKey(e));
    this.#wireGestures();
    document.addEventListener('fullscreenchange', () => this.el.classList.toggle('is-fullscreen', !!document.fullscreenElement));
    window.addEventListener('resize', () => this.isOpen && this.#applyZoom());
  }

  // ------------------------------------------------------------ navigation

  next() {
    if (this.index < this.list.length - 1) this.#show(this.index + 1, 1);
    else this.#bump(1);
  }
  prev() {
    if (this.index > 0) this.#show(this.index - 1, -1);
    else this.#bump(-1);
  }
  #bump(dir) {
    this.#stopSlideshow();
    this.stage.classList.remove('bump-l', 'bump-r');
    void this.stage.offsetWidth;
    this.stage.classList.add(dir > 0 ? 'bump-r' : 'bump-l');
  }

  async #show(index, dir) {
    this.index = index;
    const item = this.item;
    const token = (this.token = Symbol());
    this.#teardownMedia();
    this.#resetZoom(false);
    this.errorEl.textContent = '';
    this.el.classList.toggle('is-video', item.kind === 'video');
    this.stage.dataset.dir = dir > 0 ? 'next' : dir < 0 ? 'prev' : '';

    // header
    this.titleEl.textContent = item.name;
    const bits = [formatDateTime(item.date)];
    if (item.width) bits.push(`${item.width} × ${item.height}`);
    if (item.raw) bits.push(item.isRawOnly ? 'RAW preview' : 'RAW + JPG');
    if (item.kind === 'video' && item.meta?.duration) bits.push(formatDuration(item.meta.duration));
    this.subEl.textContent = bits.join('   ·   ');
    this.counter.textContent = `${(index + 1).toLocaleString()} of ${this.list.length.toLocaleString()}`;
    this.refresh();
    this.#renderInfo();
    this.#renderStrip();

    if (item.kind === 'video') {
      const { url, release } = await getFull(item);
      if (token !== this.token) return URL.revokeObjectURL(url);
      const v = h('video', { src: url, controls: true, autoplay: true, playsInline: true, class: 'media' });
      v._release = () => URL.revokeObjectURL(url);
      v.onerror = () => (this.errorEl.textContent = 'This browser can’t play this video’s codec. It will still be exported.');
      this.mediaWrap.append(v);
      this.#animateIn(v);
      void release;
      return;
    }

    // Photo: show the cached thumbnail instantly, then swap in the full-resolution image.
    const img = h('img', { class: 'media', alt: item.name, draggable: 'false' });
    const thumb = peekThumb(item);
    if (thumb) {
      img.src = thumb;
      img.classList.add('is-preview');
    }
    this.mediaWrap.append(img);
    this.img = img;
    this.#animateIn(img);
    this.spinner.classList.add('on');
    try {
      const full = await this.#loadFull(item);
      if (token !== this.token) return;
      const hi = new Image();
      hi.src = full.url;
      await hi.decode();
      if (token !== this.token) return;
      img.src = full.url;
      img.classList.remove('is-preview');
      this.#applyZoom();
    } catch (err) {
      if (token === this.token) this.errorEl.textContent = err.message || 'Could not open this photo.';
    } finally {
      if (token === this.token) this.spinner.classList.remove('on');
    }
    this.#preloadNeighbours(token);
  }

  #animateIn(el) {
    const d = this.stage.dataset.dir;
    if (!d) return;
    el.animate(
      [
        { opacity: 0.2, transform: `translateX(${d === 'next' ? 40 : -40}px)` },
        { opacity: 1, transform: 'none' },
      ],
      { duration: 180, easing: 'cubic-bezier(.2,.7,.3,1)' },
    );
  }

  async #loadFull(item) {
    if (this.full.has(item.id)) return this.full.get(item.id);
    const p = getFull(item);
    this.full.set(item.id, p);
    try {
      const f = await p;
      this.full.set(item.id, f);
      return f;
    } catch (e) {
      this.full.delete(item.id);
      throw e;
    }
  }

  #preloadNeighbours(token) {
    const keep = new Set();
    for (const d of [0, 1, -1]) {
      const it = this.list[this.index + d];
      if (it && it.kind === 'photo') keep.add(it.id);
    }
    for (const [id, f] of this.full) {
      if (!keep.has(id)) {
        Promise.resolve(f).then((x) => x.release?.());
        this.full.delete(id);
      }
    }
    for (const d of [1, -1]) {
      const it = this.list[this.index + d];
      if (!it || it.kind !== 'photo' || token !== this.token) continue;
      this.#loadFull(it)
        .then((f) => {
          const i = new Image();
          i.src = f.url;
          return i.decode();
        })
        .catch(() => {});
    }
  }

  #teardownMedia() {
    for (const el of this.mediaWrap.children) {
      if (el.tagName === 'VIDEO') {
        el.onerror = null;
        el.pause();
        el._release?.();
      }
    }
    this.mediaWrap.replaceChildren();
    this.img = null;
  }

  // ----------------------------------------------------------------- like

  #like(advance = false) {
    const item = this.item;
    // Shift+L is the fast culling path: always *like* (never unlike), then advance.
    const nowLiked = advance && this.opts.isLiked(item) ? true : this.opts.onLike(item);
    this.refresh();
    if (nowLiked) {
      this.burst.classList.remove('go');
      void this.burst.offsetWidth;
      this.burst.classList.add('go');
    }
    if (advance && nowLiked) setTimeout(() => this.next(), 220);
  }

  // ---------------------------------------------------------------- strip

  #renderStrip() {
    const a = Math.max(0, this.index - STRIP_RADIUS);
    const b = Math.min(this.list.length, this.index + STRIP_RADIUS + 1);
    const frag = [];
    for (let i = a; i < b; i++) {
      const it = this.list[i];
      const img = h('img', { alt: '', draggable: false });
      const t = h(
        'button',
        { class: `strip-thumb${i === this.index ? ' current' : ''}`, 'aria-label': it.name, onclick: () => this.#show(i, i > this.index ? 1 : -1) },
        img,
        it.kind === 'video' ? h('span', { class: 'strip-play' }, icon('play', 'tiny')) : null,
        h('span', { class: 'strip-heart' }, icon('heart', 'tiny')),
      );
      t._item = it;
      t.classList.toggle('liked', this.opts.isLiked(it));
      const u = peekThumb(it);
      if (u) img.src = u;
      else getThumb(it).then((url) => (img.src = url), () => {});
      frag.push(t);
    }
    fill(this.strip, ...frag);
    const cur = this.strip.querySelector('.current');
    if (cur) {
      const left = cur.offsetLeft - this.strip.clientWidth / 2 + cur.offsetWidth / 2;
      this.strip.scrollTo({ left, behavior: 'instant' });
    }
  }

  // ----------------------------------------------------------------- info

  #toggleInfo() {
    this.infoOpen = !this.infoOpen;
    localStorageSet('keepers.info', this.infoOpen ? '1' : '0');
    this.el.classList.toggle('info-open', this.infoOpen);
    setTimeout(() => this.#applyZoom(), 220);
  }

  #renderInfo() {
    const it = this.item;
    const m = it.meta || {};
    const row = (k, v) => (v ? h('div', { class: 'i-row' }, h('div', { class: 'i-k' }, k), h('div', { class: 'i-v' }, v)) : null);
    const camera = [m.make && !String(m.model || '').startsWith(m.make) ? m.make : null, m.model].filter(Boolean).join(' ');
    fill(this.info,
      h('h3', {}, 'Details'),
      row('Taken', formatDateTime(it.date) + (it.dateSource === 'file' ? ' (file date)' : '')),
      row('Camera', camera),
      row('Lens', m.lens),
      row('Exposure', formatExposure(m)),
      row('Size', it.width ? `${it.width} × ${it.height}  ·  ${((it.width * it.height) / 1e6).toFixed(1)} MP` : ''),
      row('Length', it.kind === 'video' ? formatDuration(m.duration) : ''),
      row('Folder', it.dir || '(top level)'),
      h('h3', {}, it.files.length > 1 ? 'Files (exported together)' : 'File'),
      ...it.files.map((f) => h('div', { class: 'i-file' }, h('span', { class: 'i-ext' }, f.ext.toUpperCase()), h('span', { class: 'i-fname' }, f.name), h('span', { class: 'i-size' }, formatBytes(f.size)))),
      it.isRawOnly ? h('p', { class: 'i-note' }, 'Showing the JPEG preview embedded in the RAW file. The original .ARW is what gets exported.') : null,
    );
  }

  // ----------------------------------------------------------- zoom & pan

  #fitScale() {
    const img = this.img;
    if (!img || !img.naturalWidth || !img.offsetWidth) return null;
    // offsetWidth is the laid-out (fitted) size, unaffected by the zoom transform.
    return { natural: img.naturalWidth / img.offsetWidth, fittedW: img.offsetWidth, fittedH: img.offsetHeight };
  }

  #toggleZoom(px, py) {
    if (!this.img || this.img.classList.contains('is-preview')) return;
    if (this.zoom.s > 1.01) return this.#resetZoom(true);
    const f = this.#fitScale();
    if (!f) return;
    const target = Math.max(2, f.natural); // 100% pixels, or 2× for small images
    this.#zoomTo(target, px ?? 0, py ?? 0, true);
  }

  #zoomTo(s, px, py, animate) {
    const z = this.zoom;
    const f = this.#fitScale();
    const max = Math.max(4, (f?.natural || 1) * 2);
    s = Math.min(max, Math.max(1, s));
    // keep the point under the cursor fixed
    z.x = px - ((px - z.x) * s) / z.s;
    z.y = py - ((py - z.y) * s) / z.s;
    z.s = s;
    this.#applyZoom(animate);
  }

  #resetZoom(animate) {
    this.zoom = { s: 1, x: 0, y: 0 };
    this.#applyZoom(animate);
  }

  #applyZoom(animate) {
    const img = this.img;
    const z = this.zoom;
    this.el.classList.toggle('zoomed', z.s > 1.01);
    if (!img) return;
    if (z.s > 1.01) {
      // clamp pan so the image can't be dragged off-screen
      const f = this.#fitScale();
      if (f) {
        const sr = this.stage.getBoundingClientRect();
        const maxX = Math.max(0, (f.fittedW * z.s - sr.width) / 2);
        const maxY = Math.max(0, (f.fittedH * z.s - sr.height) / 2);
        z.x = Math.min(maxX, Math.max(-maxX, z.x));
        z.y = Math.min(maxY, Math.max(-maxY, z.y));
        this.zoomLabel.textContent = `${Math.round((z.s / f.natural) * 100)}%`;
      }
    } else {
      z.x = z.y = 0;
      this.zoomLabel.textContent = '';
    }
    img.style.transition = animate ? 'transform .22s cubic-bezier(.2,.7,.3,1)' : 'none';
    img.style.transform = `translate(${z.x}px, ${z.y}px) scale(${z.s})`;
  }

  #wireGestures() {
    const st = this.stage;
    const local = (e) => {
      const r = st.getBoundingClientRect();
      return [e.clientX - r.left - r.width / 2, e.clientY - r.top - r.height / 2];
    };
    let wheelAcc = 0;
    let wheelLock = 0;
    st.addEventListener(
      'wheel',
      (e) => {
        if (this.item?.kind !== 'photo') return;
        e.preventDefault();
        if (e.ctrlKey || e.metaKey) {
          // trackpad pinch or ctrl+wheel
          const [px, py] = local(e);
          this.#zoomTo(this.zoom.s * Math.exp(-e.deltaY * 0.01), px, py, false);
        } else if (this.zoom.s > 1.01) {
          this.zoom.x -= e.deltaX;
          this.zoom.y -= e.deltaY;
          this.#applyZoom(false);
        } else if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
          // horizontal two-finger swipe flips photos
          const now = performance.now();
          if (now < wheelLock) return;
          wheelAcc += e.deltaX;
          if (Math.abs(wheelAcc) > 60) {
            wheelAcc > 0 ? this.next() : this.prev();
            wheelAcc = 0;
            wheelLock = now + 450;
          }
        }
      },
      { passive: false },
    );

    let drag = null;
    st.addEventListener('pointerdown', (e) => {
      if (drag || e.button !== 0 || this.item?.kind !== 'photo' || e.target.closest('button')) return;
      drag = {
        pointerId: e.pointerId,
        x: e.clientX, y: e.clientY,
        zx: this.zoom.x, zy: this.zoom.y,
        onImage: e.target === this.img,
        moved: false,
      };
      st.setPointerCapture(e.pointerId);
    });
    st.addEventListener('pointermove', (e) => {
      if (drag?.pointerId !== e.pointerId) return;
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      if (Math.abs(dx) + Math.abs(dy) > 4) drag.moved = true;
      if (!drag.moved) return;
      if (this.zoom.s > 1.01) {
        this.zoom.x = drag.zx + dx;
        this.zoom.y = drag.zy + dy;
        this.#applyZoom(false);
        st.classList.add('grabbing');
      } else if (this.img) {
        this.img.style.transition = 'none';
        this.img.style.transform = `translateX(${dx * 0.6}px)`;
      }
    });
    st.addEventListener('pointerup', (e) => {
      if (drag?.pointerId !== e.pointerId) return;
      const d = drag;
      drag = null;
      st.classList.remove('grabbing');
      const dx = e.clientX - d.x;
      if (this.zoom.s <= 1.01 && d.moved) {
        if (dx < -60 && this.index < this.list.length - 1) return this.next();
        if (dx > 60 && this.index > 0) return this.prev();
        return this.#resetZoom(true);
      }
      if (!d.moved && d.onImage) {
        const [px, py] = local(e);
        this.#toggleZoom(px, py);
      }
    });
    st.addEventListener('lostpointercapture', (e) => {
      if (drag?.pointerId !== e.pointerId) return;
      drag = null;
      st.classList.remove('grabbing');
      if (this.zoom.s <= 1.01) this.#resetZoom(true);
    });
  }

  // -------------------------------------------------------------- slideshow

  #toggleSlideshow() {
    this.slideTimer ? this.#stopSlideshow() : this.#startSlideshow();
  }
  #startSlideshow() {
    this.el.classList.add('slideshow');
    fill(this.playBtn, icon('pause'));
    const tick = () => {
      if (this.index >= this.list.length - 1) return this.#stopSlideshow();
      this.next();
      this.slideTimer = setTimeout(tick, SLIDE_MS);
    };
    this.slideTimer = setTimeout(tick, SLIDE_MS);
  }
  #stopSlideshow() {
    clearTimeout(this.slideTimer);
    this.slideTimer = 0;
    this.el.classList.remove('slideshow');
    fill(this.playBtn, icon('slideshow'));
  }

  #fullscreen() {
    if (document.fullscreenElement) document.exitFullscreen();
    else this.el.requestFullscreen?.().catch(() => {});
  }

  // -------------------------------------------------------------- keyboard

  #onKey(e) {
    if (e.target.closest?.('input, textarea')) return;
    const video = this.mediaWrap.querySelector('video');
    const k = e.key;
    if (k !== 's' && k !== 'S' && this.slideTimer && !['ArrowRight', 'ArrowLeft', 'l', 'L'].includes(k)) this.#stopSlideshow();
    const handled = () => {
      e.preventDefault();
      e.stopPropagation();
    };
    if (k === 'ArrowRight') return handled(), this.next();
    if (k === 'ArrowLeft') return handled(), this.prev();
    if (k === 'Home') return handled(), this.#show(0, -1);
    if (k === 'End') return handled(), this.#show(this.list.length - 1, 1);
    if (k === 'Escape') {
      handled();
      if (document.fullscreenElement) return document.exitFullscreen();
      if (this.zoom.s > 1.01) return this.#resetZoom(true);
      return this.close();
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (k === 'l' || k === 'L') return handled(), this.#like(e.shiftKey);
    if (k === 'i' || k === 'I') return handled(), this.#toggleInfo();
    if (k === 'f' || k === 'F') return handled(), this.#fullscreen();
    if (k === 's' || k === 'S') return handled(), this.#toggleSlideshow();
    if (k === 'z' || k === 'Z' || k === '1') return handled(), this.#toggleZoom();
    if (k === '0') return handled(), this.#resetZoom(true);
    if (k === ' ') {
      handled();
      if (video) return video.paused ? video.play() : video.pause();
      return this.next();
    }
  }
}

function localStorageGet(k) {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
}
function localStorageSet(k, v) {
  try {
    localStorage.setItem(k, v);
  } catch {
    /* private mode */
  }
}
export { localStorageGet, localStorageSet };
