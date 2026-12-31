/* Reader screen: chrome, page info, text & theme panel, contents & bookmarks, search, dictionary, read aloud. */
(function () {
  'use strict';
  const { h, $, icon, btn, toast, sheet, settings, saveSettings, DB, seg } = UI;

  const R = {
    entry: null, book: null, view: null, chrome: false, saved: null, sel: null, back: null,

    async open(entry) {
      this.entry = entry;
      const root = $('#readerView');
      root.hidden = false;
      document.body.classList.add('reading');
      this.build(root);
      this.applyChromeTheme();
      let synced = [];
      try { synced = await Sync.pull(entry.p); } catch (e) { synced = []; }
      const saved = (await DB.get('pos', entry.p)) || {};
      if (synced.length && saved.from) setTimeout(() => toast(`Continuing from ${saved.from} · ${Math.round((saved.pct || 0) * 100)}%`, 'ok', 3500), 600);
      this.saved = saved;
      try {
        if (entry.kind === 'pdf') {
          const info = await Native.call('pdfInfo', { path: entry.p });
          this.book = { kind: 'pdf', path: entry.p, pages: info.pages, sizes: info.sizes, title: entry.title || info.title, text: info.text, lang: entry.lang };
          this.view = new PdfView(this.stage, this.book, this.events());
          await this.view.show(saved.pos || { page: 0 });
        } else {
          this.book = await Epub.open(entry.p);
          this.view = new EpubView(this.stage, this.book, this.events());
          const pos = saved.pos || { s: Math.max(0, this.book.spine.findIndex(x => x.linear)), page: 0 };
          await this.view.show(pos.s || 0, pos);
          this.view.emit();
        }
      } catch (e) {
        const gone = await Epub.isGone(entry.p);
        await this.close();
        // drop the old entry and pick up a new name; the message goes last so the scan's own ones don't cover it
        const again = gone && settings.folders.length > 0;
        if (again) await Library.scan(true);
        toast('Could not open this book: ' + (gone ? Epub.WHY[404] : e.message) + '.' + (again ? ' The library is now up to date.' : ''), 'err', 7000);
        return;
      }
      this.titleEl.textContent = this.book.title || entry.title || Core.baseName(entry.p);
      this.setChrome(false);
      if (settings.keepAwake) Native.call('keepAwake', { on: true }).catch(() => {});
      if (settings.volumeKeys) Native.call('volumeKeys', { on: true }).catch(() => {});
      if (settings.brightness >= 0) Native.call('brightness', { value: settings.brightness }).catch(() => {});
      if (!saved.opened) toast(entry.kind === 'pdf' ? 'Tap the sides or swipe to turn pages · pinch to zoom · tap the middle for menus' : 'Tap the sides or swipe to turn pages · tap the middle for menus', '', 4000);
      saved.opened = (saved.opened || 0) + 1;
    },

    events() {
      return {
        change: p => this.onChange(p),
        tap: z => { if (this.sel) { this.clearSel(); return; } if (z === 'corner') { this.toggleBookmark(); return; } if (z === 'menu') this.setChrome(!this.chrome); else if (this.chrome) this.setChrome(false); else if (z === 'next') this.view.next(); else this.view.prev(); },
        select: (text, range) => this.onSelect(text, range),
        note: (text, target) => this.note(text, target),
        jump: pos => { this.back = pos; this.renderBack(); },
        key: e => this.onKey(e),
        end: () => this.finished()
      };
    },

    build(root) {
      this.stage = h('div.stage');
      this.titleEl = h('div.rt-title');
      this.chapEl = h('div.rt-chap');
      this.infoTop = h('div.rinfo-top');
      this.infoBot = h('div.rinfo-bot');
      this.slider = h('input.rslider', { type: 'range', min: '0', max: '1000', step: '1', 'aria-label': 'Position in book', oninput: ev => this.previewSlider(+ev.target.value), onchange: ev => this.view.goPct(+ev.target.value / 1000) });
      this.sliderLbl = h('div.rslider-lbl');
      this.bmBtn = h('button.icon-btn', { type: 'button', title: 'Bookmark this page', onclick: () => this.toggleBookmark() }, icon('bookmark'));
      this.top = h('div.rtop', null,
        h('button.icon-btn', { type: 'button', title: 'Library', onclick: () => this.close() }, icon('back')),
        h('div.rt-text', null, this.titleEl, this.chapEl),
        h('button.icon-btn', { type: 'button', title: 'Search in book', onclick: () => this.searchSheet() }, icon('search')),
        h('button.icon-btn', { type: 'button', title: 'Contents & bookmarks', onclick: () => this.tocSheet() }, icon('toc')),
        h('button.icon-btn', { type: 'button', title: 'Read aloud', onclick: () => this.readAloud() }, icon('speak')),
        h('button.icon-btn.hide-xs', { type: 'button', title: 'Edit book details', onclick: () => { const b = Library.books.get(this.entry.p); if (b) { const p = this.entry.p; this.close().then(() => Meta.edit(Library.books.get(p) || b)); } } }, icon('edit')),
        this.bmBtn,
        h('button.icon-btn', { type: 'button', title: 'Text & theme', onclick: () => this.textSheet() }, icon('type')));
      this.bottom = h('div.rbottom', null,
        h('div.rb-row', null,
          h('button.icon-btn', { type: 'button', title: 'Previous chapter', onclick: () => this.chapterJump(-1) }, icon('prev')),
          h('div.rb-slider', null, this.slider, this.sliderLbl),
          h('button.icon-btn', { type: 'button', title: 'Next chapter', onclick: () => this.chapterJump(1) }, icon('next'))));
      this.selBar = h('div.selbar', { hidden: true });
      this.ttsBar = h('div.ttsbar', { hidden: true });
      this.backChip = h('button.backchip', { type: 'button', hidden: true, onclick: () => this.goBack() }, icon('back'), h('span', null, 'Back'));
      this.ribbon = h('div.ribbon', { hidden: true, title: 'Bookmarked' });
      root.replaceChildren(this.stage, h('div.rinfo', null, this.infoTop, this.infoBot), this.ribbon, this.top, this.bottom, this.backChip, this.selBar, this.ttsBar);
    },

    applyChromeTheme() {
      const th = Themes.theme();
      const r = $('#readerView');
      r.style.setProperty('--rbg', th.bg); r.style.setProperty('--rfg', th.fg);
      r.classList.toggle('dark', !!th.dark);
    },

    setChrome(on) {
      this.chrome = on;
      $('#readerView').classList.toggle('chrome', on);
      if (settings.immersive) Native.call('immersive', { on: !on }).catch(() => {});
      if (on) this.syncSlider();
    },

    onChange(p) {
      this.prog = p;
      const pct = Math.round(p.pct * 1000) / 10;
      if (p.pdf) {
        this.infoTop.textContent = '';
        this.infoBot.textContent = `${p.pageEnd > p.page ? `${p.page}–${p.pageEnd}` : p.page} / ${p.pages}`;
        this.chapEl.textContent = `Page ${p.page} of ${p.pages}`;
      } else {
        this.infoTop.textContent = p.chapter || '';
        this.infoBot.textContent = (p.paged ? (p.left > 0 ? `${p.left} page${p.left > 1 ? 's' : ''} left in chapter` : 'Last page of chapter') + ' · ' : '') + `${pct.toFixed(pct < 10 ? 1 : 0)}%`;
        this.chapEl.textContent = p.chapter || '';
      }
      this.syncSlider();
      this.updateBookmarkIcon();
      clearTimeout(this._saveT);
      this._saveT = setTimeout(() => this.savePos(), 600);
    },
    syncSlider() { if (this.prog && document.activeElement !== this.slider) { this.slider.value = String(Math.round(this.prog.pct * 1000)); this.sliderLbl.textContent = this.labelFor(this.prog.pct); } },
    labelFor(pct) {
      if (this.book.kind === 'pdf') return `Page ${Math.round(pct * (this.book.pages - 1)) + 1} of ${this.book.pages}`;
      const target = pct * this.book.total;
      const s = Math.max(0, this.book.spine.findIndex(x => x.start + x.size > target));
      return `${this.view.titleFor ? this.view.titleFor(s) : ''} · ${Math.round(pct * 100)}%`;
    },
    previewSlider(v) { this.sliderLbl.textContent = this.labelFor(v / 1000); },

    async savePos() {
      if (!this.view || !this.entry) return;
      const pos = this.view.getPos();
      const pct = this.prog ? this.prog.pct : 0;
      const rec = Object.assign({}, this.saved, { pos, pct, t: Date.now(), chapter: this.prog ? this.prog.chapter : '' });
      if (pct > 0.995 && !rec.finished) rec.finished = Date.now();
      this.saved = rec;
      delete rec.from;
      await DB.put('pos', rec, this.entry.p);
      if (window.Library) Library.posChanged(this.entry.p, rec);
      Sync.pushSoon(this.entry.p);
    },

    async close() {
      if (window.TTS && TTS.active) TTS.stop();
      await this.savePos();
      if (this.entry) await Sync.flush(this.entry.p);
      if (this.view) this.view.destroy();
      this.view = null; this.book = null;
      Native.call('immersive', { on: false }).catch(() => {});
      Native.call('keepAwake', { on: false }).catch(() => {});
      Native.call('volumeKeys', { on: false }).catch(() => {});
      Native.call('brightness', { value: -1 }).catch(() => {});
      $('#readerView').hidden = true;
      $('#readerView').replaceChildren();
      document.body.classList.remove('reading');
      this.entry = null;
      if (window.Library) Library.refresh();
    },

    onKey(e) {
      if (e.key === 'ArrowRight' || e.key === 'PageDown' || e.key === ' ') { e.preventDefault(); this.view.next(); }
      else if (e.key === 'ArrowLeft' || e.key === 'PageUp') { e.preventDefault(); this.view.prev(); }
      else if (e.key === 'Escape') this.setChrome(!this.chrome);
    },
    key(dir) { if (!this.view || UI.topSheet()) return; if (dir === 'next') this.view.next(); else this.view.prev(); },

    async chapterJump(d) {
      if (this.book.kind === 'pdf') { this.view.goPage(this.view.page + d * 10); return; }
      const s = this.view.s + d;
      if (s < 0 || s >= this.book.spine.length) return;
      await this.view.show(s, { page: 0 });
      this.view.emit();
    },

    finished() { toast('You’ve reached the end of the book', 'ok', 3000); },

    // ---------------------------------------------------------------- another device moved ahead while this book was open
    async checkSync() {
      if (!this.entry || !Sync.on) return;
      const p = this.entry.p;
      const local = this.saved && this.saved.t || 0;
      const ch = await Sync.pull(p);
      const rec = ch.length ? ch[0].rec : null;
      if (!rec || rec.t <= local) return;
      this.saved = Object.assign({}, this.saved, { marks: rec.marks || [], finished: rec.finished });
      this.backChip.replaceChildren(icon('next'), h('span', null, `Go to ${Math.round(rec.pct * 100)}% · read on ${rec.from || 'another device'}`));
      this.backChip.hidden = false;
      this.backChip.onclick = async () => {
        this.backChip.hidden = true; this.backChip.onclick = () => this.goBack(); this.backChip.replaceChildren(icon('back'), h('span', null, 'Back'));
        this.back = this.view.getPos();
        if (this.book.kind === 'pdf') this.view.goPage(rec.pos.page || 0); else { await this.view.show(rec.pos.s, rec.pos); this.view.emit(); }
        this.back = this.back; this.renderBack();
      };
    },

    // ---------------------------------------------------------------- link back
    renderBack() { this.backChip.hidden = !this.back; clearTimeout(this._bt); this._bt = setTimeout(() => { this.back = null; this.backChip.hidden = true; }, 20000); },
    async goBack() {
      const p = this.back; this.back = null; this.backChip.hidden = true;
      if (!p) return;
      await this.view.show(p.s, p); this.view.emit();
    },

    // ---------------------------------------------------------------- bookmarks
    marks() { return (this.saved && this.saved.marks) || []; },
    currentMark() {
      if (!this.prog) return -1;
      const p = this.prog;
      return this.marks().findIndex(m => (this.book.kind === 'pdf' ? m.pos.page === this.view.page : m.pos.s === this.view.s && Math.abs(m.pct - p.pct) < (1 / Math.max(1, this.book.total)) * (this.book.spine[this.view.s].size / Math.max(1, p.pages)) + 0.0005));
    },
    updateBookmarkIcon() { const on = this.currentMark() >= 0; if (this.bmBtn) this.bmBtn.replaceChildren(icon(on ? 'bookmarkf' : 'bookmark')); if (this.ribbon) this.ribbon.hidden = !on; },
    toggleBookmark() {
      const i = this.currentMark();
      const marks = this.marks().slice();
      if (i >= 0) { marks.splice(i, 1); toast('Bookmark removed'); }
      else {
        const pos = this.view.getPos();
        let snippet = '';
        if (this.book.kind !== 'pdf') { const r = this.view.pageStartRange(); if (r) { const rr = r.cloneRange(); try { rr.setEnd(r.startContainer.ownerDocument.body, r.startContainer.ownerDocument.body.childNodes.length); snippet = rr.toString().replace(/\s+/g, ' ').trim().slice(0, 90); } catch (e) { /* */ } } }
        marks.push({ pos, pct: this.prog.pct, chapter: this.prog.chapter || '', snippet, t: Date.now() });
        marks.sort((a, b) => a.pct - b.pct);
        toast('Bookmarked · tap the top-right corner to remove', 'ok');
      }
      this.saved = Object.assign({}, this.saved, { marks });
      this.savePos();
      this.updateBookmarkIcon();
    },

    // ---------------------------------------------------------------- contents & bookmarks sheet
    tocSheet(tab) {
      tab = tab || 'toc';
      const body = h('div');
      const draw = () => {
        if (tab === 'toc') {
          if (this.book.kind === 'pdf') return body.replaceChildren(this.pdfPages(() => s.close()));
          const cur = this.view.s;
          let curEl = null;
          const list = h('div.toc', null, this.book.toc.length ? this.book.toc.map(t => {
            const on = t.s === cur && (!curEl);
            const el = h('button.toc-item' + (t.s === cur ? '.on' : ''), { type: 'button', style: `padding-left:${12 + t.depth * 18}px`, onclick: async () => { s.close(); this.back = this.view.getPos(); this.renderBack(); await this.view.goHref(t.href + (t.frag ? '#' + t.frag : '')); } }, t.label);
            if (on) curEl = el;
            return el;
          }) : this.book.spine.map((sp, i) => h('button.toc-item' + (i === cur ? '.on' : ''), { type: 'button', onclick: async () => { s.close(); await this.view.show(i, { page: 0 }); this.view.emit(); } }, `Section ${i + 1}`)));
          body.replaceChildren(list);
          if (curEl) requestAnimationFrame(() => curEl.scrollIntoView({ block: 'center' }));
        } else {
          const marks = this.marks();
          body.replaceChildren(marks.length ? h('div.toc', null, marks.map((m, i) => h('div.mark-row', null,
            h('button.toc-item', { type: 'button', onclick: async () => { s.close(); if (this.book.kind === 'pdf') this.view.goPage(m.pos.page); else { await this.view.show(m.pos.s, m.pos); this.view.emit(); } } },
              h('div', null, m.chapter || (this.book.kind === 'pdf' ? `Page ${m.pos.page + 1}` : 'Bookmark')), h('small', null, `${Math.round(m.pct * 100)}%${m.snippet ? ' · ' + m.snippet + '…' : ''}`)),
            h('button.icon-btn', { type: 'button', title: 'Delete bookmark', onclick: () => { const mk = this.marks().slice(); mk.splice(i, 1); this.saved = Object.assign({}, this.saved, { marks: mk }); this.savePos(); this.updateBookmarkIcon(); draw(); } }, icon('trash'))))) :
            h('p.muted.pad', null, 'No bookmarks yet. Tap the bookmark icon at the top while reading to mark a page.'));
        }
      };
      const s = sheet(this.book.title || 'Contents', [seg([['toc', this.book.kind === 'pdf' ? 'Pages' : 'Contents'], ['marks', `Bookmarks${this.marks().length ? ' (' + this.marks().length + ')' : ''}`]], tab, v => { tab = v; draw(); }), body], null, {});
      draw();
    },

    pdfPages(onGo) {
      const n = this.book.pages;
      const go = i => { onGo(); this.view.goPage(i); };
      const input = h('input', { type: 'number', min: '1', max: String(n), value: String(this.view.page + 1), inputmode: 'numeric' });
      const grid = h('div.thumbs');
      const io = new IntersectionObserver(es => es.forEach(e => { if (e.isIntersecting && !e.target.firstChild) { const i = +e.target.dataset.i; const img = new Image(); img.src = this.view.src(i, 220); img.style.filter = Themes.pdfFilter(); e.target.appendChild(img); io.unobserve(e.target); } }), { rootMargin: '300px' });
      for (let i = 0; i < n; i++) {
        const sz = this.view.size(i);
        const cell = h('button.thumb' + (i === this.view.page ? '.on' : ''), { type: 'button', onclick: () => go(i) }, h('div.thumbimg', { 'data-i': i, style: `aspect-ratio:${sz.w}/${sz.h}` }), h('span', null, String(i + 1)));
        grid.appendChild(cell); io.observe(cell.firstChild);
      }
      requestAnimationFrame(() => { const on = grid.querySelector('.on'); if (on) on.scrollIntoView({ block: 'center' }); });
      return h('div', null, h('div.gorow', null, h('span', null, 'Go to page'), input, btn('Go', () => { const v = +input.value; if (v >= 1 && v <= n) go(v - 1); }, { cls: 'small primary' })), grid);
    },

    // ---------------------------------------------------------------- search
    searchSheet(initial) {
      if (this.book.kind === 'pdf' && !this.book.text) { toast('Searching inside PDFs needs Android 15 or newer', 'err', 5000); return; }
      const input = h('input', { type: 'search', placeholder: 'Search this book', value: initial || this.lastQ || '', enterkeyhint: 'search', onkeydown: ev => { if (ev.key === 'Enter') run(); } });
      const status = h('div.muted.small');
      const list = h('div.hits');
      let token = 0;
      const run = async () => {
        const q = input.value.trim();
        if (q.length < 2) return;
        this.lastQ = q;
        const my = ++token;
        list.replaceChildren(); status.textContent = 'Searching…';
        try {
          const hits = await this.view.search(q, (f, n) => { if (my === token) status.textContent = `Searching… ${Math.round(f * 100)}% · ${n} found`; }, () => my !== token);
          if (my !== token) return;
          status.textContent = hits.length ? `${hits.length}${hits.length >= 500 ? '+' : ''} result${hits.length > 1 ? 's' : ''}` : 'No matches';
          let lastCh = null;
          const rows = [];
          for (const x of hits) {
            if (x.chapter !== lastCh) { rows.push(h('div.hit-ch', null, x.chapter)); lastCh = x.chapter; }
            rows.push(h('button.hit', { type: 'button', onclick: async () => { s.close(); this.back = this.view.getPos(); this.renderBack(); await this.view.showHit(x, q); } }, '…' + x.before, h('mark', null, x.match), x.after + '…'));
          }
          list.replaceChildren(...rows);
        } catch (e) { status.textContent = e.message; }
      };
      const s = sheet('Search', [h('div.searchrow', null, input, btn('Search', run, { cls: 'primary', icon: 'search' })), status, list], null, { onClose: () => { token++; } });
      setTimeout(() => input.focus(), 200);
      if (initial) run();
    },

    // ---------------------------------------------------------------- selection: define, search, read from here
    onSelect(text, range) {
      this.sel = text ? { text, range } : null;
      if (!text) { this.selBar.hidden = true; return; }
      const word = text.split(/\s+/).length <= 3;
      this.selBar.replaceChildren(
        word ? h('button', { type: 'button', onclick: () => this.define(text) }, icon('dict'), h('span', null, 'Define')) : null,
        h('button', { type: 'button', onclick: () => { const t = text; this.clearSel(); this.searchSheet(t); } }, icon('search'), h('span', null, 'Search')),
        h('button', { type: 'button', onclick: () => { const r = range; this.clearSel(); this.readAloud(r); } }, icon('speak'), h('span', null, 'Read')),
        h('button', { type: 'button', onclick: () => { navigator.clipboard && navigator.clipboard.writeText(text).then(() => toast('Copied'), () => {}); this.clearSel(); } }, icon('copy'), h('span', null, 'Copy')),
        h('button', { type: 'button', onclick: () => { Native.call('share', { text: `“${text}” — ${this.book.title}${this.book.author ? ', ' + this.book.author : ''}` }); this.clearSel(); } }, icon('share'), h('span', null, 'Share')));
      this.selBar.hidden = false;
    },
    clearSel() {
      this.sel = null; this.selBar.hidden = true;
      const d = this.view && this.view.doc;
      if (d) { const s = d.defaultView.getSelection(); if (s) s.removeAllRanges(); }
    },

    async define(raw) {
      const word = raw.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
      this.clearSel();
      if (!word) return;
      const body = h('div.dict', null, h('p.muted', null, 'Looking up…'));
      const lang = (this.book.lang || 'en').slice(0, 2).toLowerCase();
      const s = sheet(word, [body], [
        btn('Other apps', async () => { const ok = await Native.call('processText', { text: word }).catch(() => false); if (!ok) toast('No dictionary or translate apps found'); }, { icon: 'dict' }),
        btn('Wikipedia', () => Native.call('openUrl', { url: `https://${lang}.wikipedia.org/wiki/Special:Search?search=${encodeURIComponent(word)}` }), { icon: 'globe' }),
        btn('Search book', () => { s.close(); this.searchSheet(word); }, { icon: 'search' })
      ], { small: true });
      try {
        let entries = null;
        if (lang === 'en') {
          const r = await Native.call('http', { url: 'https://api.dictionaryapi.dev/api/v2/entries/en/' + encodeURIComponent(word.toLowerCase()) });
          if (r.status === 200) entries = JSON.parse(r.text);
        }
        if (entries && entries.length) {
          const e0 = entries[0];
          const phon = e0.phonetic || (e0.phonetics || []).map(p => p.text).find(Boolean) || '';
          const parts = [];
          entries.forEach(en => (en.meanings || []).forEach(m => parts.push(m)));
          body.replaceChildren(phon ? h('div.phon', null, phon) : null, ...parts.slice(0, 6).map(m => h('div.meaning', null, h('div.pos', null, m.partOfSpeech),
            h('ol', null, m.definitions.slice(0, 4).map(d => h('li', null, d.definition, d.example ? h('div.ex', null, `“${d.example}”`) : null))),
            m.synonyms && m.synonyms.length ? h('div.syn', null, 'Similar: ' + m.synonyms.slice(0, 6).join(', ')) : null)),
            h('div.src.muted.small', null, 'Free Dictionary API · Wiktionary'));
          return;
        }
        // other languages, or not found: Wiktionary
        const r2 = await Native.call('http', { url: `https://${lang}.wiktionary.org/api/rest_v1/page/definition/${encodeURIComponent(word)}` });
        if (r2.status === 200) {
          const j = JSON.parse(r2.text);
          const strip = s => String(s || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
          const secs = (j[lang] || j.en || Object.values(j)[0] || []);
          if (secs.length) {
            body.replaceChildren(...secs.slice(0, 5).map(sec => h('div.meaning', null, h('div.pos', null, sec.partOfSpeech), h('ol', null, (sec.definitions || []).filter(d => strip(d.definition)).slice(0, 4).map(d => h('li', null, strip(d.definition)))))), h('div.src.muted.small', null, 'Wiktionary'));
            return;
          }
        }
        body.replaceChildren(h('p.muted', null, `No definition found for “${word}”. Try “Other apps” to use a dictionary app on your phone.`));
      } catch (e) {
        body.replaceChildren(h('p.muted', null, 'Could not reach the online dictionary. Check your connection, or use “Other apps”.'));
      }
    },

    note(text, target) {
      sheet('Note', [h('p.note', null, text)], [btn('Go to note', async () => { UI.topSheet().close(); this.back = this.view.getPos(); this.renderBack(); await this.view.goHref(target); }, { icon: 'next' })], { small: true });
    },

    // ---------------------------------------------------------------- read aloud
    async readAloud(range) {
      if (TTS.active && !range) { TTS.toggle(); return; }
      if (TTS.active) TTS.stop();
      if (this.book.kind === 'pdf' && !this.book.text) { toast('Reading PDFs aloud needs Android 15 or newer', 'err', 5000); return; }
      this.setChrome(false);
      $('#readerView').classList.add('tts');
      await TTS.start(this, range || null);
    },
    ttsStopped() { $('#readerView').classList.remove('tts'); },

    // ---------------------------------------------------------------- text & theme panel
    textSheet() {
      const pdf = this.book.kind === 'pdf';
      const apply = (all) => { saveSettings(); this.applyChromeTheme(); if (all !== false) this.view.restyle(); draw(); };
      const body = h('div.textpanel');
      const draw = () => {
        const sw = Object.entries(Themes.THEMES).map(([k, t]) => {
          const th = Themes.theme(k);
          return h('button.swatch' + (settings.theme === k ? '.on' : ''), { type: 'button', title: t.label, style: `background:${th.bg};color:${th.fg}`, onclick: () => { settings.theme = k; apply(); } }, h('b', null, 'Aa'), h('span', null, t.label));
        });
        const sizeL = h('span.val', null, settings.size + '%');
        const custom = settings.theme === 'custom' ? h('div.colors', null,
          h('label', null, 'Background ', h('input', { type: 'color', value: settings.customBg, oninput: ev => { settings.customBg = ev.target.value; saveSettings(); this.applyChromeTheme(); this.view.restyle(); } })),
          h('label', null, 'Text ', h('input', { type: 'color', value: settings.customFg, oninput: ev => { settings.customFg = ev.target.value; saveSettings(); this.applyChromeTheme(); this.view.restyle(); } }))) : null;
        const bright = h('input.range', { type: 'range', min: '0.02', max: '1', step: '0.01', value: String(settings.brightness >= 0 ? settings.brightness : 0.6), disabled: settings.brightness < 0, oninput: ev => { settings.brightness = +ev.target.value; saveSettings(); Native.call('brightness', { value: settings.brightness }).catch(() => {}); } });
        body.replaceChildren(
          h('div.sect', null, 'Theme'), h('div.swatches', null, sw), custom,
          pdf ? h('label.ck', null, h('input', { type: 'checkbox', checked: settings.pdfTint, onchange: ev => { settings.pdfTint = ev.target.checked; apply(); } }), ' Tint PDF pages to match the theme') : null,
          !pdf ? h('div.sect', null, 'Font') : null,
          !pdf ? h('div.chips', null, Object.entries(Themes.FONTS).map(([k, f]) => h('button.chip' + (settings.font === k ? '.on' : ''), { type: 'button', style: f.css ? `font-family:${f.css}` : '', onclick: () => { settings.font = k; apply(); } }, f.label))) : null,
          !pdf ? h('div.sect', null, 'Size ', sizeL) : null,
          !pdf ? h('div.sizerow', null,
            h('button.btn.small', { type: 'button', onclick: () => { settings.size = Math.max(50, settings.size - 5); apply(); } }, 'A−'),
            h('input.range', { type: 'range', min: '50', max: '250', step: '5', value: String(settings.size), oninput: ev => { sizeL.textContent = ev.target.value + '%'; }, onchange: ev => { settings.size = +ev.target.value; apply(); } }),
            h('button.btn.small', { type: 'button', onclick: () => { settings.size = Math.min(250, settings.size + 5); apply(); } }, 'A+')) : null,
          !pdf ? h('div.sect', null, 'Line spacing') : null,
          !pdf ? h('div.chips', null, [1.2, 1.35, 1.5, 1.7, 1.9, 2.2].map(v => h('button.chip' + (settings.line === v ? '.on' : ''), { type: 'button', onclick: () => { settings.line = v; apply(); } }, String(v)))) : null,
          !pdf ? h('div.sect', null, 'Margins') : null,
          !pdf ? h('div.chips', null, [['Narrow', 0], ['Normal', 1], ['Wide', 2], ['Extra wide', 3]].map(([l, v]) => h('button.chip' + (settings.margin === v ? '.on' : ''), { type: 'button', onclick: () => { settings.margin = v; apply(); } }, l))) : null,
          !pdf ? h('label.ck', null, h('input', { type: 'checkbox', checked: settings.justify, onchange: ev => { settings.justify = ev.target.checked; apply(); } }), ' Justify text') : null,
          !pdf ? h('label.ck', null, h('input', { type: 'checkbox', checked: settings.hyphen, onchange: ev => { settings.hyphen = ev.target.checked; apply(); } }), ' Hyphenate long words') : null,
          !pdf ? h('label.ck', null, h('input', { type: 'checkbox', checked: settings.publisherStyles, onchange: ev => { settings.publisherStyles = ev.target.checked; apply(); } }), ' Use the book’s own fonts and colours') : null,
          h('div.sect', null, 'Layout'),
          seg([['page', 'Pages'], ['scroll', 'Scroll']], pdf ? settings.pdfMode : settings.mode, v => { if (pdf) settings.pdfMode = v; else settings.mode = v; saveSettings(); this.reopenView(); }),
          h('label.ck', null, h('input', { type: 'checkbox', checked: settings.spread !== 'off', onchange: ev => { settings.spread = ev.target.checked ? 'auto' : 'off'; apply(); } }), ' Two pages side by side when the screen is wide'),
          h('div.sect', null, 'Brightness'),
          h('div.sizerow', null, icon('sun'), bright, h('label.ck', null, h('input', { type: 'checkbox', checked: settings.brightness < 0, onchange: ev => { settings.brightness = ev.target.checked ? -1 : 0.6; saveSettings(); Native.call('brightness', { value: settings.brightness }).catch(() => {}); draw(); } }), ' System')),
          h('div.sect', null, 'While reading'),
          h('label.ck', null, h('input', { type: 'checkbox', checked: settings.volumeKeys, onchange: ev => { settings.volumeKeys = ev.target.checked; saveSettings(); Native.call('volumeKeys', { on: settings.volumeKeys }).catch(() => {}); } }), ' Volume buttons turn pages'),
          h('label.ck', null, h('input', { type: 'checkbox', checked: settings.keepAwake, onchange: ev => { settings.keepAwake = ev.target.checked; saveSettings(); Native.call('keepAwake', { on: settings.keepAwake }).catch(() => {}); } }), ' Keep the screen on'),
          h('label.ck', null, h('input', { type: 'checkbox', checked: settings.immersive, onchange: ev => { settings.immersive = ev.target.checked; saveSettings(); Native.call('immersive', { on: settings.immersive && !this.chrome }).catch(() => {}); } }), ' Full screen (hide the status bar)'));
      };
      draw();
      sheet('Text & theme', [body], null, { small: true, light: true });
    },

    // switching pages <-> scroll needs a fresh view
    async reopenView() {
      const pos = this.view.getPos();
      this.view.destroy();
      if (this.book.kind === 'pdf') { this.view = new PdfView(this.stage, this.book, this.events()); await this.view.show(pos); }
      else { this.view = new EpubView(this.stage, this.book, this.events()); await this.view.show(pos.s, pos); this.view.emit(); }
      if (TTS.active) { TTS.view = this.view; }
    }
  };

  window.Reader = R;
})();
