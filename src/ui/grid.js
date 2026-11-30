// Justified, virtualized photo grid (Google-Photos-style rows, grouped into sections).
// Only rows near the viewport exist in the DOM, so 20k-photo folders scroll smoothly.
import { h, icon, formatDuration } from './util.js';
import { getThumb, peekThumb } from '../lib/media.js';

const GAP = 4;
const PAD_X = 24;
const HEAD_H = 56;
const SECTION_GAP = 12;
const OVERSCAN = 1.2; // viewports above/below to keep rendered

export class Grid {
  constructor(scroller, opts) {
    this.scroller = scroller;
    this.opts = opts;
    this.canvas = h('div', { class: 'grid-canvas' });
    scroller.append(this.canvas);
    this.sections = [];
    this.blocks = [];
    this.rowHeight = 200;
    this.rendered = new Map(); // block index -> { els, aborts }
    this.tiles = new Map(); // item id -> tile element (rendered only)
    this.width = 0;

    scroller.addEventListener('scroll', () => this.#schedule(), { passive: true });
    new ResizeObserver(() => {
      const w = scroller.clientWidth;
      if (w !== this.width) this.relayout();
      else this.#schedule();
    }).observe(scroller);
    this.canvas.addEventListener('click', (e) => this.#onClick(e));
  }

  setSections(sections, { keepScroll = false } = {}) {
    this.sections = sections;
    const anchor = keepScroll ? this.#anchor() : null;
    this.relayout();
    if (anchor) this.scrollToItem(anchor.item, anchor.offset);
    else this.scroller.scrollTop = 0;
  }

  setRowHeight(px) {
    if (px === this.rowHeight) return;
    const anchor = this.#anchor();
    this.rowHeight = px;
    this.relayout();
    if (anchor) this.scrollToItem(anchor.item, anchor.offset);
  }

  /** Recompute positions for every row. Cheap: pure arithmetic. */
  relayout() {
    this.width = this.scroller.clientWidth;
    const avail = Math.max(200, this.width - PAD_X * 2);
    const target = this.rowHeight;
    const blocks = [];
    let y = 8;
    this.positions = new Map(); // item id -> { y, h }
    for (const sec of this.sections) {
      blocks.push({ type: 'head', y, h: HEAD_H, sec });
      y += HEAD_H;
      let row = [];
      let sum = 0;
      const flush = (last) => {
        if (!row.length) return;
        const gaps = GAP * (row.length - 1);
        let rh = (avail - gaps) / sum;
        if (last && rh > target * 1.25) rh = target; // don't blow up a short final row
        rh = Math.round(rh);
        let x = PAD_X;
        const cells = row.map(({ item, ar }, i) => {
          const isEnd = i === row.length - 1 && !(last && rh === target);
          const w = isEnd ? PAD_X + avail - x : Math.round(ar * rh);
          const c = { item, x, w };
          x += w + GAP;
          return c;
        });
        blocks.push({ type: 'row', y, h: rh, cells });
        for (const c of cells) this.positions.set(c.item.id, { y, h: rh });
        y += rh + GAP;
        row = [];
        sum = 0;
      };
      for (const item of sec.items) {
        const ar = aspect(item);
        row.push({ item, ar });
        sum += ar;
        if (sum * target + GAP * (row.length - 1) >= avail) flush(false);
      }
      flush(true);
      y += SECTION_GAP;
    }
    this.blocks = blocks;
    this.canvas.style.height = `${y + 40}px`;
    this.#clear();
    this.#render();
  }

  /** Update an item's liked/selected state without re-rendering. */
  refresh(ids) {
    for (const id of ids || this.tiles.keys()) {
      const el = this.tiles.get(id);
      if (el) this.#paintState(el, el._item);
    }
    for (const { els } of this.rendered.values())
      for (const el of els) if (el._sec) this.#paintHeadState(el);
  }

  scrollToItem(item, offset = null) {
    const p = this.positions?.get(item.id);
    if (!p) return;
    const vh = this.scroller.clientHeight;
    if (offset != null) this.scroller.scrollTop = p.y - offset;
    else if (p.y < this.scroller.scrollTop + HEAD_H || p.y + p.h > this.scroller.scrollTop + vh)
      this.scroller.scrollTop = p.y - vh / 2 + p.h / 2;
    this.#render();
  }

  tileRect(item) {
    return this.tiles.get(item.id)?.getBoundingClientRect() || null;
  }

  // -------------------------------------------------------------- internals

  #anchor() {
    const top = this.scroller.scrollTop;
    for (const b of this.blocks) {
      if (b.type === 'row' && b.y + b.h > top) return { item: b.cells[0].item, offset: b.y - top };
    }
    return null;
  }

  #schedule() {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.#render();
    });
  }

  #clear() {
    for (const [i] of this.rendered) this.#unmount(i);
  }

  #visibleRange() {
    const vh = this.scroller.clientHeight;
    const top = this.scroller.scrollTop - vh * OVERSCAN;
    const bottom = this.scroller.scrollTop + vh * (1 + OVERSCAN);
    // binary search first block whose bottom >= top
    let lo = 0;
    let hi = this.blocks.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const b = this.blocks[mid];
      if (b.y + b.h < top) lo = mid + 1;
      else hi = mid;
    }
    let end = lo;
    while (end < this.blocks.length && this.blocks[end].y <= bottom) end++;
    return [lo, end];
  }

  #render() {
    if (!this.blocks.length) return;
    const [a, b] = this.#visibleRange();
    for (const i of [...this.rendered.keys()]) if (i < a || i >= b) this.#unmount(i);
    for (let i = a; i < b; i++) if (!this.rendered.has(i)) this.#mount(i);
  }

  #mount(i) {
    const block = this.blocks[i];
    const els = [];
    const aborts = [];
    if (block.type === 'head') {
      const { sec } = block;
      const check = h('button', { class: 'head-check', title: 'Select all in this group', 'aria-label': 'Select group' }, icon('check'));
      const el = h(
        'div',
        { class: 'section-head', style: { top: `${block.y}px`, left: `${PAD_X}px`, right: `${PAD_X}px` } },
        check,
        h('div', { class: 'section-title' }, sec.title),
        h('div', { class: 'section-sub' }, sec.subtitle || ''),
      );
      el._sec = sec;
      check.addEventListener('click', (e) => {
        e.stopPropagation();
        this.opts.onSelectGroup(sec.items);
      });
      this.#paintHeadState(el);
      els.push(el);
    } else {
      for (const { item, x, w } of block.cells) {
        const el = this.#tile(item, x, block.y, w, block.h, aborts);
        els.push(el);
        this.tiles.set(item.id, el);
      }
    }
    this.canvas.append(...els);
    this.rendered.set(i, { els, aborts });
  }

  #unmount(i) {
    const r = this.rendered.get(i);
    if (!r) return;
    for (const ac of r.aborts) ac.abort();
    for (const el of r.els) {
      if (el._item && this.tiles.get(el._item.id) === el) this.tiles.delete(el._item.id);
      el.remove();
    }
    this.rendered.delete(i);
  }

  #tile(item, x, y, w, hgt, aborts) {
    const img = h('img', { alt: '', draggable: false, decoding: 'async' });
    const badges = h('div', { class: 'tile-badges' });
    if (item.kind === 'video') {
      badges.append(h('span', { class: 'badge' }, icon('play', 'tiny'), formatDuration(item.meta?.duration) || 'Video'));
    } else if (item.raw) {
      badges.append(h('span', { class: 'badge raw' }, item.isRawOnly ? 'RAW' : 'RAW+JPG'));
    }
    const el = h(
      'div',
      {
        class: `tile ${item.kind}`,
        role: 'button',
        'aria-label': item.name,
        style: { transform: `translate(${x}px, ${y}px)`, width: `${w}px`, height: `${hgt}px` },
      },
      h('div', { class: 'tile-ph' }),
      img,
      h('div', { class: 'tile-shade' }),
      h('button', { class: 'tile-check', 'aria-label': 'Select', title: 'Select (Shift-click for a range)' }, icon('check')),
      h('button', { class: 'tile-heart', 'aria-label': 'Like', title: 'Like  (L)' }, icon('heart')),
      h('div', { class: 'tile-liked' }, icon('heart')),
      badges,
    );
    el._item = item;
    this.#paintState(el, item);

    const show = (url) => {
      img.src = url;
      if (img.complete) el.classList.add('loaded');
      else img.onload = () => el.classList.add('loaded');
    };
    const cached = peekThumb(item);
    if (cached) {
      show(cached);
      el.classList.add('instant');
    } else {
      const ac = new AbortController();
      aborts.push(ac);
      getThumb(item, ac.signal).then(show, (err) => {
        if (err.name !== 'AbortError') {
          el.classList.add('failed');
          el.title = `${item.name} — ${err.message}`;
        }
      });
    }
    return el;
  }

  #paintState(el, item) {
    el.classList.toggle('is-liked', this.opts.isLiked(item));
    el.classList.toggle('is-selected', this.opts.isSelected(item));
    el.classList.toggle('select-mode', this.opts.selectionActive());
  }

  #paintHeadState(el) {
    const all = el._sec.items.length > 0 && el._sec.items.every((it) => this.opts.isSelected(it));
    el.classList.toggle('all-selected', all);
    el.classList.toggle('select-mode', this.opts.selectionActive());
  }

  #onClick(e) {
    const tile = e.target.closest('.tile');
    if (!tile) return;
    const item = tile._item;
    if (e.target.closest('.tile-heart')) return this.opts.onLike(item);
    if (e.target.closest('.tile-check') || e.shiftKey || e.metaKey || e.ctrlKey || this.opts.selectionActive())
      return this.opts.onSelect(item, { range: e.shiftKey });
    this.opts.onOpen(item);
  }
}

function aspect(item) {
  const ar = item.width && item.height ? item.width / item.height : 1.5;
  return Math.min(3, Math.max(0.4, ar));
}
