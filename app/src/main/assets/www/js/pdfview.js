/* PDF view: pages rendered by Android's PdfRenderer (/fs/pdfpage), shown one at a time, as a two-page
 * spread on a wide screen, or as one long scrolling column. Pinch to zoom, double-tap to zoom in/out. */
(function () {
  'use strict';
  const S = () => UI.settings;
  const DPR = () => Math.min(3, window.devicePixelRatio || 1);

  class PdfView {
    constructor(host, book, ev) {
      this.host = host; this.book = book; this.ev = ev || {};
      this.page = 0; this.zoom = 1; this.panX = 0; this.panY = 0;
      this.marks = null; // search highlight {page, rects}
      host.replaceChildren();
      host.classList.add('pdfhost');
      this.ro = new ResizeObserver(() => { clearTimeout(this._rt); this._rt = setTimeout(() => this.layout(), 120); });
      this.ro.observe(host);
      this.gestures();
    }
    destroy() { this.ro.disconnect(); if (this.io) this.io.disconnect(); this.host.classList.remove('pdfhost'); this.host.replaceChildren(); }
    get paged() { return S().pdfMode !== 'scroll'; }
    get W() { return this.host.clientWidth; }
    get H() { return this.host.clientHeight; }
    get n() { return this.book.pages; }
    size(i) { const s = this.book.sizes[i] || this.book.sizes[0] || [612, 792]; return { w: s[0], h: s[1] }; }
    src(i, px) { return `/fs/pdfpage?p=${encodeURIComponent(this.book.path)}&i=${i}&w=${Math.min(3600, Math.max(200, Math.round(px)))}`; }

    // two-page spreads on wide screens: cover alone, then 1-2, 3-4 ...
    get spread() { return this.paged && S().spread !== 'off' && this.W > this.H && this.W >= 720 && this.n > 1; }
    spreadOf(p) { if (!this.spread || p === 0) return [p]; const a = p % 2 === 1 ? p : p - 1; return a + 1 < this.n ? [a, a + 1] : [a]; }

    async show(where) {
      const p = where && where.page != null ? where.page : 0;
      this.page = Math.max(0, Math.min(this.n - 1, p));
      this.layout(where);
    }

    layout(where) {
      const f = Themes.pdfFilter();
      this.host.style.background = Themes.theme().dark ? '#111' : '#e9e6df';
      if (this.paged) {
        if (this.io) { this.io.disconnect(); this.io = null; }
        this.zoom = 1; this.panX = this.panY = 0;
        const pages = this.spreadOf(this.page);
        const gap = pages.length > 1 ? 0 : 0;
        // fit the spread inside the screen
        const sizes = pages.map(i => this.size(i));
        const totalW = sizes.reduce((a, s) => a + s.w / s.h, 0); // widths at height 1
        const pad = 6;
        const hFit = Math.min(this.H - 2 * pad, (this.W - 2 * pad - gap) / totalW);
        this.zl = document.createElement('div');
        this.zl.className = 'pdfzoom';
        const row = document.createElement('div');
        row.className = 'pdfrow';
        pages.forEach((i, k) => {
          const s = sizes[k], w = Math.floor(hFit * s.w / s.h), h = Math.floor(hFit);
          const box = document.createElement('div');
          box.className = 'pdfpage'; box.style.width = w + 'px'; box.style.height = h + 'px'; box.dataset.i = i;
          const img = new Image(); img.decoding = 'async'; img.style.filter = f; img.alt = `Page ${i + 1}`;
          img.src = this.src(i, w * DPR());
          box.appendChild(img);
          this.marksFor(box, i);
          row.appendChild(box);
        });
        this.zl.appendChild(row);
        this.host.replaceChildren(this.zl);
        this.applyZoom();
        // warm the cache for the next pages
        const nxt = this.spreadOf(Math.min(this.n - 1, pages[pages.length - 1] + 1));
        nxt.forEach(i => { const s = this.size(i); const im = new Image(); im.src = this.src(i, Math.floor(hFit * s.w / s.h) * DPR()); });
      } else {
        // continuous scroll
        const keep = where && where.page != null ? { page: where.page, frac: where.frac || 0 } : this.getPos();
        this.scrollZoom = this.scrollZoom || 1;
        const colW = Math.min(this.W - 12, 1100) * this.scrollZoom;
        const col = document.createElement('div');
        col.className = 'pdfcol';
        col.style.width = colW + 'px';
        this.boxes = [];
        for (let i = 0; i < this.n; i++) {
          const s = this.size(i);
          const box = document.createElement('div');
          box.className = 'pdfpage'; box.style.width = colW + 'px'; box.style.height = Math.round(colW * s.h / s.w) + 'px'; box.dataset.i = i;
          col.appendChild(box); this.boxes.push(box);
        }
        const sc = document.createElement('div');
        sc.className = 'pdfscroll';
        sc.appendChild(col);
        this.host.replaceChildren(sc);
        this.sc = sc;
        if (this.io) this.io.disconnect();
        this.io = new IntersectionObserver(es => {
          for (const e of es) {
            const box = e.target, i = +box.dataset.i;
            if (e.isIntersecting && !box.firstChild) {
              const img = new Image(); img.decoding = 'async'; img.style.filter = f; img.src = this.src(i, colW * DPR());
              box.appendChild(img); this.marksFor(box, i);
            } else if (!e.isIntersecting && box.firstChild && Math.abs(i - this.page) > 6) box.replaceChildren();
          }
        }, { root: sc, rootMargin: '150% 0px' });
        this.boxes.forEach(b => this.io.observe(b));
        sc.addEventListener('scroll', () => { this.trackScroll(); }, { passive: true });
        const b = this.boxes[keep.page] || this.boxes[0];
        sc.scrollTop = b.offsetTop + keep.frac * b.offsetHeight;
        this.trackScroll();
      }
      this.emit();
    }

    trackScroll() {
      if (!this.sc) return;
      const mid = this.sc.scrollTop + 10;
      let i = 0;
      for (let k = 0; k < this.boxes.length; k++) { if (this.boxes[k].offsetTop <= mid) i = k; else break; }
      if (i !== this.page) { this.page = i; }
      clearTimeout(this._st); this._st = setTimeout(() => this.emit(), 120);
    }

    marksFor(box, i) {
      if (!this.marks || this.marks.page !== i) return;
      for (const [l, t, r, b] of this.marks.rects) {
        const m = document.createElement('div');
        m.className = 'pdfmark';
        m.style.left = l * 100 + '%'; m.style.top = t * 100 + '%'; m.style.width = (r - l) * 100 + '%'; m.style.height = (b - t) * 100 + '%';
        box.appendChild(m);
      }
    }

    // ------------------------------------------------------------ zoom & gestures
    applyZoom() {
      if (!this.zl) return;
      const z = this.zoom;
      const maxX = (this.W * (z - 1)) / 2, maxY = (this.H * (z - 1)) / 2;
      this.panX = Math.max(-maxX, Math.min(maxX, this.panX));
      this.panY = Math.max(-maxY, Math.min(maxY, this.panY));
      this.zl.style.transform = `translate(${this.panX}px,${this.panY}px) scale(${z})`;
      clearTimeout(this._zt);
      if (z > 1.05) this._zt = setTimeout(() => {
        // sharper pages when zoomed in
        this.zl.querySelectorAll('.pdfpage').forEach(box => { const img = box.querySelector('img'); const want = this.src(+box.dataset.i, box.clientWidth * DPR() * Math.min(z, 3)); if (img && img.src.indexOf(want) < 0) { const n = new Image(); n.onload = () => { img.src = n.src; }; n.src = want; } });
      }, 250);
    }

    gestures() {
      const pts = new Map();
      let start = null, pinch = null, lastTap = 0, moved = false;
      const h = this.host;
      h.addEventListener('pointerdown', e => {
        pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
        moved = false;
        if (pts.size === 1) start = { x: e.clientX, y: e.clientY, t: Date.now(), px: this.panX, py: this.panY };
        if (pts.size === 2) {
          const [a, b] = [...pts.values()];
          pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), z: this.paged ? this.zoom : (this.scrollZoom || 1), cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 };
        }
      });
      h.addEventListener('pointermove', e => {
        if (!pts.has(e.pointerId)) return;
        pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 8) moved = true;
        if (pinch && pts.size >= 2) {
          const [a, b] = [...pts.values()];
          const z = Math.max(1, Math.min(5, pinch.z * Math.hypot(a.x - b.x, a.y - b.y) / pinch.d));
          if (this.paged) { this.zoom = z; this.applyZoom(); }
          else this.pendingScrollZoom = Math.min(3, z);
        } else if (start && this.paged && this.zoom > 1.02) {
          this.panX = start.px + (e.clientX - start.x); this.panY = start.py + (e.clientY - start.y); this.applyZoom();
        }
      });
      const end = e => {
        if (!pts.has(e.pointerId)) return;
        pts.delete(e.pointerId);
        if (pinch && pts.size < 2) {
          pinch = null; start = null;
          if (!this.paged && this.pendingScrollZoom) { this.scrollZoom = this.pendingScrollZoom; this.pendingScrollZoom = null; this.layout(); }
          if (this.paged && this.zoom < 1.05) { this.zoom = 1; this.panX = this.panY = 0; this.applyZoom(); }
          return;
        }
        if (!start || pts.size) return;
        const dx = e.clientX - start.x, dy = e.clientY - start.y, dt = Date.now() - start.t;
        start = null;
        if (this.paged && this.zoom <= 1.02 && Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.3 && dt < 700) { if (dx < 0) this.next(); else this.prev(); return; }
        if (moved) return;
        const now = Date.now();
        if (this.paged && now - lastTap < 300) {
          // double tap: zoom in on that spot, or back out
          lastTap = 0; clearTimeout(this._tapT);
          if (this.zoom > 1.05) { this.zoom = 1; this.panX = this.panY = 0; }
          else { this.zoom = 2.5; const r = h.getBoundingClientRect(); this.panX = (r.width / 2 - (e.clientX - r.left)) * 1.5; this.panY = (r.height / 2 - (e.clientY - r.top)) * 1.5; }
          this.applyZoom();
          return;
        }
        lastTap = now;
        const rr = h.getBoundingClientRect();
        const x = (e.clientX - rr.left) / this.W, y = (e.clientY - rr.top) / this.H;
        clearTimeout(this._tapT);
        this._tapT = setTimeout(() => {
          if (this.zoom > 1.02) { if (this.ev.tap) this.ev.tap('menu'); return; }
          const zone = x > 0.86 && y < 0.1 ? 'corner' : !this.paged ? 'menu' : x < 0.28 ? 'prev' : x > 0.72 ? 'next' : 'menu';
          if (this.ev.tap) this.ev.tap(zone);
        }, this.paged ? 260 : 0);
      };
      h.addEventListener('pointerup', end);
      h.addEventListener('pointercancel', e => { pts.delete(e.pointerId); pinch = null; start = null; });
      h.addEventListener('wheel', e => { if (!this.paged) return; e.preventDefault(); if (e.deltaY > 0) this.next(); else this.prev(); }, { passive: false });
    }

    // ------------------------------------------------------------ navigation & position
    next() {
      if (this.paged) {
        const cur = this.spreadOf(this.page);
        const nx = cur[cur.length - 1] + 1;
        if (nx < this.n) { this.page = nx; this.layout(); } else if (this.ev.end) this.ev.end();
      } else this.sc.scrollBy({ top: this.H - 60 });
    }
    prev() {
      if (this.paged) {
        const cur = this.spreadOf(this.page);
        const pv = cur[0] - 1;
        if (pv >= 0) { this.page = this.spreadOf(pv)[0]; this.layout(); }
      } else this.sc.scrollBy({ top: -(this.H - 60) });
    }
    goPage(i) {
      this.page = Math.max(0, Math.min(this.n - 1, i));
      if (this.paged) this.layout();
      else { const b = this.boxes[this.page]; this.sc.scrollTop = b.offsetTop; this.trackScroll(); }
    }
    goPct(p) { this.goPage(Math.round(p * (this.n - 1))); }
    getPos() {
      if (!this.paged && this.sc && this.boxes) {
        const b = this.boxes[this.page];
        return { page: this.page, frac: b ? Math.max(0, Math.min(1, (this.sc.scrollTop - b.offsetTop) / b.offsetHeight)) : 0 };
      }
      return { page: this.page };
    }
    progress() {
      const pages = this.spreadOf(this.page);
      const last = pages[pages.length - 1];
      return { pct: this.n > 1 ? this.page / (this.n - 1) : 0, chapter: this.book.title || '', page: this.page + 1, pageEnd: last + 1, pages: this.n, pdf: true, paged: this.paged };
    }
    emit() { if (this.ev.change) this.ev.change(this.progress()); }
    restyle() { this.layout(); }

    // ------------------------------------------------------------ search (Android 15+: PdfRenderer text)
    async search(q) {
      const hits = await Native.call('pdfSearch', { path: this.book.path, q, max: 500 });
      return hits.map(x => ({ page: x.page, rects: x.rects, before: x.before, match: x.match, after: x.after, chapter: `Page ${x.page + 1}` }));
    }
    showHit(hit) { this.marks = { page: hit.page, rects: hit.rects }; this.goPage(hit.page); }
    clearMarks() { this.marks = null; this.host.querySelectorAll('.pdfmark').forEach(m => m.remove()); }

    // ------------------------------------------------------------ read aloud: plain text per page
    async pageText(i) { return Native.call('pdfText', { path: this.book.path, page: i }); }
  }

  window.PdfView = PdfView;
})();
