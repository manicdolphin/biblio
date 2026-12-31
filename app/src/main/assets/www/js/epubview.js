/* EPUB view: one chapter at a time in an iframe. Paged mode lays the chapter out in CSS columns exactly one
 * screen wide and turns pages by scrolling sideways; scroll mode lets the chapter scroll vertically. */
(function () {
  'use strict';
  const S = () => UI.settings;
  const MARGINS = [0.025, 0.045, 0.07, 0.1];

  class EpubView {
    constructor(host, book, ev) {
      this.host = host; this.book = book; this.ev = ev || {};
      this.s = -1; this.page = 0; this.pages = 1; this.doc = null;
      this.frame = document.createElement('iframe');
      this.frame.className = 'bookframe';
      this.frame.setAttribute('title', 'Book page');
      host.replaceChildren(this.frame);
      this.ro = new ResizeObserver(() => { clearTimeout(this._rt); this._rt = setTimeout(() => this.relayout(), 120); });
      this.ro.observe(host);
      this._W = host.clientWidth; this._H = host.clientHeight;
    }
    destroy() { this.ro.disconnect(); this.host.replaceChildren(); this.doc = null; }
    get paged() { return S().mode !== 'scroll'; }
    get W() { return this.host.clientWidth; }
    get H() { return this.host.clientHeight; }
    get cols() { return this.paged && S().spread !== 'off' && this.W > this.H && this.W >= 720 ? 2 : 1; }
    get margin() {
      const base = Math.max(14, Math.round(this.W / this.cols * MARGINS[S().margin == null ? 1 : S().margin]));
      // keep lines to a comfortable book measure (~70 characters) on tablets and big screens
      const maxCol = Math.round(16 * (S().size || 100) / 100 * 33);
      const cols = this.cols;
      if (cols === 1 && this.W - 2 * base > maxCol) return Math.round((this.W - maxCol) / 2);
      if (cols === 2 && (this.W - 4 * base) / 2 > maxCol) return Math.round((this.W - 2 * maxCol) / 4);
      return base;
    }
    get se() { return this.doc && (this.doc.scrollingElement || this.doc.documentElement); }

    // ------------------------------------------------------------ loading
    load(s) {
      return new Promise((resolve, reject) => {
        const sp = this.book.spine[s];
        const src = this.book.url(sp.href);
        const done = async () => {
          this.frame.onload = null;
          let doc = this.frame.contentDocument;
          if (!doc || !doc.documentElement || doc.getElementsByTagName('parsererror').length) {
            // badly formed XHTML: parse leniently as HTML and keep relative links working with <base>
            try {
              const text = await (await fetch(src)).text();
              const html = text.replace(/<\?xml[^>]*>/, '')
                .replace(/<(title|script|style|a|b|i|em|strong|span|p|div|td|li)(\s[^<>]*)?\/>/gi, '<$1$2></$1>') // HTML ignores the "/" in <title/> and would swallow the page
                .replace(/<head([^>]*)>/i, `<head$1><base href="${src}">`);
              await new Promise(r => { this.frame.onload = r; this.frame.srcdoc = html; });
              this.frame.onload = null;
              doc = this.frame.contentDocument;
            } catch (e) { reject(e); return; }
          }
          this.doc = doc; this.s = s;
          this.softenInline(doc);
          this.wire(doc);
          resolve(doc);
        };
        this.frame.onload = done;
        this.frame.removeAttribute('srcdoc');
        this.frame.src = src;
      });
    }

    async show(s, where) {
      s = Math.max(0, Math.min(this.book.spine.length - 1, s));
      if (s !== this.s || !this.doc) {
        await this.load(s);
        this.style();
        await this.settle();
      }
      this.paginate();
      this.place(where || { page: 0 });
    }

    // wait for web fonts and images so the page count is right
    async settle() {
      const d = this.doc;
      const t = new Promise(r => setTimeout(r, 1500));
      const imgs = Array.from(d.images || []).filter(i => !i.complete).map(i => new Promise(r => { i.onload = i.onerror = r; }));
      await Promise.race([Promise.all([d.fonts ? d.fonts.ready : null, ...imgs]), t]);
    }

    // ------------------------------------------------------------ styling and layout
    style() {
      const d = this.doc; if (!d) return;
      const st = S(), th = Themes.theme(), W = this.W, H = this.H, cols = this.cols, m = this.margin;
      const v = this.paged ? 38 : 30;
      const gap = 2 * m;
      const colW = Math.floor((W - 2 * m - gap * (cols - 1)) / cols);
      const font = Themes.FONTS[st.font] || Themes.FONTS.serif;
      const own = !st.publisherStyles;
      const css = [];
      css.push(`html{margin:0!important;padding:0!important;background:${th.bg}!important;color:${th.fg}!important;-webkit-text-size-adjust:100%!important;}`);
      if (this.paged) {
        css.push(`html{height:${H}px!important;width:${W}px!important;overflow:hidden!important;}`);
        css.push(`body{margin:0!important;padding:${v}px ${m}px!important;box-sizing:border-box!important;height:${H}px!important;width:${W}px!important;max-width:none!important;column-width:${colW}px!important;column-count:auto!important;column-gap:${gap}px!important;column-fill:auto!important;overflow:visible!important;}`);
        css.push(`html::after{content:''!important;display:block!important;position:absolute!important;top:0!important;left:var(--bib-end,0px)!important;width:1px!important;height:1px!important;margin:0!important;padding:0!important;border:0!important;visibility:hidden!important;pointer-events:none!important;}`);
        css.push(`img,svg,video,figure{max-width:100%!important;max-height:${H - 2 * v - 4}px!important;break-inside:avoid!important;page-break-inside:avoid!important;}`);
        css.push(`img{height:auto;object-fit:contain;}`);
      } else {
        css.push(`html{height:auto!important;overflow-y:auto!important;overflow-x:hidden!important;}`);
        css.push(`body{margin:0 auto!important;padding:${v}px ${m}px ${v + 60}px!important;box-sizing:border-box!important;max-width:${Math.max(W, 0) > 900 ? '46em' : 'none'}!important;}`);
        css.push(`img,svg,video{max-width:100%!important;height:auto;}`);
      }
      css.push(`body{background:transparent!important;color:${th.fg}!important;font-size:${st.size}%!important;}`);
      if (own) {
        css.push(`body *{color:inherit!important;background-color:transparent!important;border-color:${th.fg}33!important;}`);
        css.push(`a,a *{color:${th.link}!important;}`);
        // the same colours in a cascade layer: layered !important beats the book's own !important rules
        css.push(`@layer bib{body *{color:inherit!important;background-color:transparent!important;}a,a *{color:${th.link}!important;}}`);
        if (font.css) css.push(`body,body *:not(code):not(pre):not(kbd):not(samp):not(tt){font-family:${font.css}!important;}`);
        css.push(`body p,body li,body dd,body blockquote,body div:not(:has(*:not(span,a,em,i,b,strong,small,sup,sub,br))),body td{line-height:${st.line}!important;}`);
        if (st.justify) css.push(`body p{text-align:justify!important;}`);
        css.push(`body p{hyphens:${st.hyphen ? 'auto' : 'manual'}!important;-webkit-hyphens:${st.hyphen ? 'auto' : 'manual'}!important;}`);
      }
      if (th.dark) css.push(`img:not([src$=".svg"]){filter:brightness(.88);} svg{color:${th.fg};}`);
      css.push(`::selection{background:${th.dark ? '#5a4a2a' : '#f3d58a'};}`);
      css.push(`::highlight(bib-search){background:#ffd54a;color:#000;}`);
      css.push(`::highlight(bib-tts){background:${th.dark ? 'rgba(217,163,91,.28)' : 'rgba(240,190,80,.32)'};}`);
      css.push(`::highlight(bib-word){background:${th.dark ? 'rgba(217,163,91,.6)' : 'rgba(240,170,40,.65)'};color:${th.dark ? '#000' : 'inherit'};}`);
      css.push(`.bib-next{display:block;margin:3em auto 1em;padding:.7em 1.4em;border:1px solid ${th.fg}55;border-radius:10px;background:transparent;color:${th.fg};font:15px system-ui,sans-serif;cursor:pointer;}`);
      if (!d.documentElement.getAttribute('lang') && this.book.lang) d.documentElement.setAttribute('lang', this.book.lang);
      let el = d.getElementById('bib-style');
      if (!el) { el = d.createElement('style'); el.id = 'bib-style'; (d.head || d.documentElement).appendChild(el); }
      if (!own) css.push(`@layer bib{[data-bib-c="text"]{color:${th.fg}!important;}[data-bib-c="link"]{color:${th.link}!important;}}`);
      d.querySelectorAll('[data-bib-c]').forEach(e => e.removeAttribute('data-bib-c'));
      el.textContent = css.join('\n');
      if (!own) this.keepReadable(th);
      // scroll mode: a "next chapter" button at the end of each chapter
      const old = d.querySelector('.bib-next'); if (old) old.remove();
      if (!this.paged && d.body && this.s < this.book.spine.length - 1) {
        const b = d.createElement('button'); b.className = 'bib-next'; b.textContent = 'Next chapter ›';
        b.addEventListener('click', e => { e.stopPropagation(); this.show(this.s + 1, { page: 0 }).then(() => this.emit()); });
        d.body.appendChild(b);
      }
      this.host.style.background = th.bg;
    }

    // inline style="color:... !important" can't be overruled by any stylesheet, so drop just its !important
    softenInline(d) {
      for (const e of d.querySelectorAll('[style*="important" i]')) {
        if (!e.style) continue;
        for (const p of ['color', 'background-color']) if (e.style.getPropertyPriority(p)) e.style.setProperty(p, e.style.getPropertyValue(p), '');
      }
    }

    // with the book's own colours on, text that would vanish into the page (black on Night) takes the theme's colour
    keepReadable(th) {
      const d = this.doc, win = d.defaultView;
      if (!d.body) return;
      const parse = c => { const m = /^rgba?\(([^)]+)\)/.exec(c); if (!m) return null; const v = m[1].split(/[\s,/]+/).map(Number); return { rgb: v.slice(0, 3), a: v.length > 3 ? v[3] : 1 }; };
      const hex = h => { const n = parseInt(h.slice(1), 16); return [n >> 16, (n >> 8) & 255, n & 255]; };
      const lum = c => { const [r, g, b] = c.map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
      const contrast = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
      const page = hex(th.bg), bgs = new Map();
      const bgOf = e => {
        if (!e || e === d.body || e === d.documentElement) return page;
        if (bgs.has(e)) return bgs.get(e);
        const c = parse(win.getComputedStyle(e).backgroundColor);
        const v = c && c.a > 0.5 ? c.rgb : bgOf(e.parentElement);
        bgs.set(e, v);
        return v;
      };
      const seen = new Set(), fix = [];
      for (const n of this.textNodes(d.body)) {
        const e = n.parentElement;
        if (!e || seen.has(e) || !n.data.trim()) continue;
        seen.add(e);
        const c = parse(win.getComputedStyle(e).color);
        if (!c) continue;
        const bg = bgOf(e), now = contrast(c.rgb, bg), link = !!e.closest('a[href]');
        if (now < 3 && contrast(hex(link ? th.link : th.fg), bg) > now) fix.push([e, link ? 'link' : 'text']);
      }
      for (const [e, k] of fix) e.setAttribute('data-bib-c', k);
    }

    paginate() {
      if (!this.doc) return;
      if (this.paged) {
        const W = this.W, root = this.doc.documentElement;
        // The columns stop where the text does, one margin (or an empty second column) short of a full last page, and the
        // browser won't scroll past that, so the last page sat too far right. An invisible marker at the true end makes room.
        root.style.removeProperty('--bib-end');
        this.pages = Math.max(1, Math.ceil((this.se.scrollWidth - 2) / W));
        root.style.setProperty('--bib-end', (this.pages * W - 1) + 'px');
      } else this.pages = 1;
    }

    async relayout() {
      if (!this.doc || (this._W === this.W && this._H === this.H && !this._force)) return;
      this._W = this.W; this._H = this.H; this._force = false;
      const pos = this.getPos();
      this.style();
      await new Promise(r => requestAnimationFrame(r));
      this.paginate();
      this.place(pos);
      this.emit();
    }
    restyle() { this._force = true; this._W = -1; return this.relayout(); }

    // ------------------------------------------------------------ positions
    place(where) {
      if (!this.doc) return;
      if (where.page === 'last') return this.goPage(this.pages - 1, true);
      if (typeof where.page === 'number' && where.path == null && where.frac == null) return this.goPage(where.page, true);
      if (where.path) {
        const r = this.rangeFromPath(where.path, where.off || 0);
        if (r) return this.reveal(r, true);
      }
      if (where.frag) {
        const el = this.doc.getElementById(where.frag) || this.doc.querySelector(`[name="${CSS.escape(where.frag)}"]`);
        if (el) { const r = this.doc.createRange(); r.selectNode(el); return this.reveal(r, true); }
      }
      if (where.frac != null) {
        if (this.paged) return this.goPage(Math.round(where.frac * (this.pages - 1)), true);
        this.se.scrollTop = where.frac * (this.se.scrollHeight - this.H);
        return;
      }
      this.goPage(0, true);
    }

    goPage(n, quiet) {
      n = Math.max(0, Math.min(this.pages - 1, n));
      this.page = n;
      if (this.paged) this.se.scrollLeft = n * this.W;
      if (!quiet) this.emit();
    }

    // bring a range into view; returns true if the page changed
    reveal(range, quiet) {
      const rect = this.rectOf(range);
      if (!rect) return false;
      if (this.paged) {
        const x = rect.left + this.se.scrollLeft + 1;
        const p = Math.max(0, Math.min(this.pages - 1, Math.floor(x / this.W)));
        // after a fold or a font change the page number can stay the same while its place has moved
        if (p !== this.page || Math.abs(this.se.scrollLeft - p * this.W) > 1) { this.goPage(p, quiet); return true; }
        return false;
      }
      const top = rect.top, bot = rect.bottom;
      if (top < 40 || bot > this.H - 40) { this.se.scrollTop += top - this.H * 0.3; if (!quiet) this.emit(); return true; }
      return false;
    }
    rectOf(range) {
      let rects = range.getClientRects();
      if (!rects.length) {
        const r2 = range.cloneRange();
        try { if (r2.startContainer.nodeType === 3 && r2.startOffset < r2.startContainer.length) r2.setEnd(r2.startContainer, r2.startOffset + 1); else r2.selectNode(r2.startContainer.nodeType === 3 ? r2.startContainer.parentNode : r2.startContainer); } catch (e) { return null; }
        rects = r2.getClientRects();
        if (!rects.length) { const b = r2.getBoundingClientRect(); return b.width || b.height ? b : null; }
      }
      return rects[0];
    }

    // position = chapter + DOM path to the first text visible on the page (survives font and size changes)
    getPos() {
      const out = { s: this.s, frac: this.frac() };
      const d = this.doc;
      if (!d || !d.body) return out;
      const m = this.margin, v = this.paged ? 38 : 30;
      let r = null;
      const tries = this.paged ? [[m + 2, v + 2], [m + 10, v + 14], [m + 30, v + 40], [this.W / 2, this.H / 3]] : [[this.W / 2, 50], [m + 10, 80], [this.W / 2, this.H / 3]];
      for (const [x, y] of tries) { r = d.caretRangeFromPoint ? d.caretRangeFromPoint(x, y) : null; if (r && d.body.contains(r.startContainer)) break; r = null; }
      // make sure the point really is on the page being shown (it can miss on a chapter's last page)
      if (r && !this.onScreen(r)) r = null;
      if (!r) r = this.firstVisibleText();
      if (r) { out.path = this.pathOf(r.startContainer); out.off = r.startOffset; }
      return out;
    }
    onScreen(r) {
      const rect = this.rectOf(r);
      if (!rect) return false;
      if (this.paged) return Math.floor((rect.left + this.se.scrollLeft + 1) / this.W) === this.page;
      return rect.bottom > 0 && rect.top < this.H;
    }
    firstVisibleText() {
      const d = this.doc, w = d.createTreeWalker(d.body, NodeFilter.SHOW_TEXT);
      for (let n = w.nextNode(); n; n = w.nextNode()) {
        if (!n.data.trim()) continue;
        const r = d.createRange(); r.setStart(n, 0); r.setEnd(n, Math.min(1, n.length));
        const b = r.getBoundingClientRect();
        if (this.paged ? (b.left >= -2 && b.left < this.W) : (b.bottom > 0)) { r.collapse(true); return r; }
      }
      return null;
    }
    pathOf(node) {
      const path = [];
      const body = this.doc.body;
      while (node && node !== body) { const p = node.parentNode; if (!p) break; path.unshift(Array.prototype.indexOf.call(p.childNodes, node)); node = p; }
      return path;
    }
    rangeFromPath(path, off) {
      let n = this.doc.body;
      for (const i of path) { if (!n || !n.childNodes[i]) return null; n = n.childNodes[i]; }
      const r = this.doc.createRange();
      try { r.setStart(n, Math.min(off, n.nodeType === 3 ? n.length : n.childNodes.length)); } catch (e) { return null; }
      r.collapse(true);
      return r;
    }
    frac() {
      if (!this.doc) return 0;
      if (this.paged) return this.pages > 1 ? this.page / (this.pages - 1) : 0;
      const max = this.se.scrollHeight - this.H;
      return max > 0 ? Math.min(1, this.se.scrollTop / max) : 0;
    }
    progress() {
      const sp = this.book.spine[this.s] || { start: 0, size: 1 };
      const pct = (sp.start + this.frac() * sp.size) / this.book.total;
      const t = this.chapterTitle();
      return { pct, chapter: t, page: this.page + 1, pages: this.pages, left: this.pages - this.page - 1, paged: this.paged };
    }
    chapterTitle() {
      // the last contents entry at or before this page: same-chapter entries with #anchors count once reached
      const here = this.book.toc.filter(t => t.s === this.s);
      let best = null;
      for (const t of here) {
        if (!t.frag || !this.doc) { if (!best) best = t; continue; }
        const el = this.doc.getElementById(t.frag);
        if (!el) continue;
        const r = el.getBoundingClientRect();
        const pg = Math.floor((r.left + this.se.scrollLeft + 1) / this.W);
        const reached = this.paged ? (pg < this.page || (pg === this.page && r.top < this.H * 0.3)) : r.top < this.H * 0.3;
        if (reached) best = t;
      }
      if (!best) best = here.find(t => !t.frag) || null;
      if (!best) for (const t of this.book.toc) if (t.s >= 0 && t.s < this.s && (!best || t.s >= best.s)) best = t;
      return best ? best.label : '';
    }

    // ------------------------------------------------------------ navigation
    async next() {
      if (!this.doc) return;
      if (this.paged) {
        if (this.page < this.pages - 1) return this.goPage(this.page + 1);
      } else {
        const max = this.se.scrollHeight - this.H;
        if (this.se.scrollTop < max - 4) { this.se.scrollBy({ top: this.H - 60 }); return setTimeout(() => this.emit(), 50); }
      }
      if (this.s < this.book.spine.length - 1) { await this.show(this.s + 1, { page: 0 }); this.emit(); }
      else if (this.ev.end) this.ev.end();
    }
    async prev() {
      if (!this.doc) return;
      if (this.paged) {
        if (this.page > 0) return this.goPage(this.page - 1);
      } else if (this.se.scrollTop > 4) { this.se.scrollBy({ top: -(this.H - 60) }); return setTimeout(() => this.emit(), 50); }
      if (this.s > 0) { await this.show(this.s - 1, this.paged ? { page: 'last' } : { frac: 1 }); this.emit(); }
    }
    async goHref(href) {
      const [file, fr] = href.split('#');
      const s = this.book.spine.findIndex(x => x.href === file);
      if (s < 0) return false;
      await this.show(s, fr ? { frag: fr } : { page: 0 });
      this.emit();
      return true;
    }
    async goPct(p) {
      const target = p * this.book.total;
      let s = this.book.spine.findIndex(x => x.start + x.size > target);
      if (s < 0) s = this.book.spine.length - 1;
      const sp = this.book.spine[s];
      await this.show(s, { frac: Math.max(0, Math.min(1, (target - sp.start) / sp.size)) });
      this.emit();
    }
    emit() { if (this.ev.change) this.ev.change(this.progress()); }

    // ------------------------------------------------------------ events inside the chapter
    wire(d) {
      const win = d.defaultView;
      let t0 = null, moved = false;
      d.addEventListener('touchstart', e => { const t = e.touches[0]; t0 = { x: t.clientX, y: t.clientY, t: Date.now() }; moved = false; }, { passive: true });
      d.addEventListener('touchend', e => {
        if (!t0) return;
        const t = e.changedTouches[0], dx = t.clientX - t0.x, dy = t.clientY - t0.y, dt = Date.now() - t0.t;
        t0 = null;
        const sel = win.getSelection();
        if (sel && !sel.isCollapsed) return;
        if (this.paged && Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.3 && dt < 700) {
          moved = true;
          if (dx < 0) this.next(); else this.prev();
        }
      }, { passive: true });
      d.addEventListener('click', e => {
        if (moved) { moved = false; return; }
        const sel = win.getSelection();
        if (sel && !sel.isCollapsed) return;
        const a = e.target.closest && e.target.closest('a[href]');
        if (a) { e.preventDefault(); this.link(a); return; }
        const x = e.clientX / this.W, y = e.clientY / this.H;
        const zone = x > 0.86 && y < 0.1 ? 'corner' : x < 0.28 ? 'prev' : x > 0.72 ? 'next' : 'menu';
        if (this.ev.tap) this.ev.tap(zone);
      });
      let st;
      d.addEventListener('selectionchange', () => {
        clearTimeout(st);
        st = setTimeout(() => {
          const sel = win.getSelection();
          const text = sel && !sel.isCollapsed ? sel.toString().trim() : '';
          if (this.ev.select) this.ev.select(text && text.length <= 400 ? text : null, text ? sel.getRangeAt(0).cloneRange() : null);
        }, 350);
      });
      d.addEventListener('keydown', e => { if (this.ev.key) this.ev.key(e); });
      if (!this.paged) d.addEventListener('scroll', () => { clearTimeout(this._sc); this._sc = setTimeout(() => this.emit(), 120); }, { passive: true });
      d.addEventListener('contextmenu', e => { if (!e.target.closest || !e.target.closest('img')) return; });
    }

    async link(a) {
      const raw = a.getAttribute('href');
      if (/^(https?|mailto):/i.test(raw)) { Native.call('openUrl', { url: raw }); return; }
      const here = this.book.spine[this.s].href;
      const target = raw.startsWith('#') ? here + raw : Epub.resolve(Epub.dirOf(here), raw) + (raw.includes('#') ? raw.slice(raw.indexOf('#')) : '');
      const type = (a.getAttribute('epub:type') || a.getAttributeNS('http://www.idpf.org/2007/ops', 'type') || a.getAttribute('role') || '');
      // footnotes open in a popup instead of jumping away
      if (/noteref|doc-noteref/.test(type) || /^\[?\d{1,3}\]?$|^[*†‡§]$/.test(a.textContent.trim())) {
        const note = await this.noteText(target);
        if (note && this.ev.note) { this.ev.note(note, target); return; }
      }
      if (this.ev.jump) this.ev.jump(this.getPos());
      this.goHref(target);
    }
    async noteText(target) {
      const [file, id] = target.split('#');
      if (!id) return '';
      let el = null;
      if (file === this.book.spine[this.s].href) el = this.doc.getElementById(id);
      else {
        try { const d = new DOMParser().parseFromString(await (await fetch(this.book.url(file))).text(), 'application/xhtml+xml'); el = d.getElementById(id); } catch (e) { el = null; }
      }
      if (!el) return '';
      if (/^(a|span|sup)$/i.test(el.localName) && el.parentElement) el = el.closest('aside,li,p,div') || el.parentElement;
      return el.textContent.replace(/\s+/g, ' ').trim();
    }

    // ------------------------------------------------------------ search
    textNodes(root) {
      const out = [], w = (root.ownerDocument || root).createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n = w.nextNode(); n; n = w.nextNode()) out.push(n);
      return out;
    }
    async search(q, onProgress, isCancelled) {
      const needle = q.toLowerCase(), hits = [];
      for (let s = 0; s < this.book.spine.length; s++) {
        if (isCancelled && isCancelled()) break;
        if (onProgress) onProgress(s / this.book.spine.length, hits.length);
        let d;
        try {
          const text = await (await fetch(this.book.url(this.book.spine[s].href))).text();
          d = new DOMParser().parseFromString(text, 'application/xhtml+xml');
          if (d.getElementsByTagName('parsererror').length) d = new DOMParser().parseFromString(text, 'text/html');
        } catch (e) { continue; }
        const body = d.body || d.documentElement;
        let n = 0;
        for (const node of this.textNodes(body)) {
          const lower = node.data.toLowerCase();
          let i = lower.indexOf(needle);
          while (i >= 0) {
            const before = node.data.slice(Math.max(0, i - 50), i), after = node.data.slice(i + q.length, i + q.length + 70);
            hits.push({ s, n, before, match: node.data.substr(i, q.length), after, chapter: this.titleFor(s) });
            n++;
            if (hits.length >= 500) return hits;
            i = lower.indexOf(needle, i + needle.length);
          }
        }
      }
      return hits;
    }
    titleFor(s) { let best = null; for (const t of this.book.toc) if (t.s >= 0 && t.s <= s && (!best || t.s >= best.s)) best = t; return best ? best.label : `Section ${s + 1}`; }
    findInDoc(q, n) {
      const needle = q.toLowerCase();
      let k = 0;
      for (const node of this.textNodes(this.doc.body)) {
        const lower = node.data.toLowerCase();
        let i = lower.indexOf(needle);
        while (i >= 0) {
          if (k === n) { const r = this.doc.createRange(); r.setStart(node, i); r.setEnd(node, i + q.length); return r; }
          k++;
          i = lower.indexOf(needle, i + needle.length);
        }
      }
      return null;
    }
    async showHit(hit, q) {
      await this.show(hit.s, { page: 0 });
      const r = this.findInDoc(q, hit.n);
      if (r) { this.reveal(r, true); this.highlight('bib-search', r); }
      this.emit();
    }
    highlight(name, range) {
      const w = this.doc && this.doc.defaultView;
      if (!w || !w.CSS || !w.CSS.highlights) return;
      if (range) w.CSS.highlights.set(name, new w.Highlight(range)); else w.CSS.highlights.delete(name);
    }

    // ------------------------------------------------------------ read aloud support
    // sentences of the current chapter from a starting range: [{text, range}]
    sentences(fromRange) {
      const d = this.doc;
      if (!d || !d.body) return [];
      const BLOCK = /^(p|h[1-6]|li|blockquote|dd|dt|td|th|figcaption|pre|div|section|article|aside)$/i;
      const blocks = [];
      const w = d.createTreeWalker(d.body, NodeFilter.SHOW_ELEMENT, { acceptNode: el => (BLOCK.test(el.localName) && !Array.from(el.children).some(c => BLOCK.test(c.localName)) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP) });
      for (let el = w.nextNode(); el; el = w.nextNode()) if (el.textContent.trim() && !el.closest('.bib-next')) blocks.push(el);
      const seg = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter(this.book.lang || undefined, { granularity: 'sentence' }) : null;
      const out = [];
      for (const el of blocks) {
        if (fromRange) {
          const cmp = fromRange.comparePoint ? (() => { try { const r = d.createRange(); r.selectNodeContents(el); return r.compareBoundaryPoints(Range.END_TO_START, fromRange); } catch (e) { return 1; } })() : 1;
          if (cmp < 0) continue; // block ends before the start point
        }
        const nodes = this.textNodes(el).filter(n => !(n.parentElement && n.parentElement.closest('rt,script,style')));
        let full = '';
        const map = [];
        for (const n of nodes) { map.push([full.length, n]); full += n.data; }
        const at = off => { let lo = 0; for (let i = 0; i < map.length; i++) if (map[i][0] <= off) lo = i; const [s0, n] = map[lo]; return [n, Math.min(n.length, off - s0)]; };
        const parts = seg ? Array.from(seg.segment(full)).map(x => [x.index, x.segment]) : full.split(/(?<=[.!?…])\s+/).reduce((a, p) => { a.push([a.length ? a[a.length - 1][0] + a[a.length - 1][1].length + 1 : 0, p]); return a; }, []);
        for (const [i, text] of parts) {
          if (!text.trim()) continue;
          const lead = text.length - text.trimStart().length;
          const t = text.trim();
          const [sn, so] = at(i + lead), [en, eo] = at(i + lead + t.length);
          const r = d.createRange();
          try { r.setStart(sn, so); r.setEnd(en, eo); } catch (e) { continue; }
          if (fromRange) { try { if (r.compareBoundaryPoints(Range.END_TO_START, fromRange) < 0) continue; } catch (e) { /* keep */ } }
          out.push({ text: t, range: r });
        }
      }
      return out;
    }
    // a range for the first text currently on screen
    pageStartRange() {
      const p = this.getPos();
      return p.path ? this.rangeFromPath(p.path, p.off) : this.firstVisibleText();
    }
  }

  window.EpubView = EpubView;
})();
