/* Library: scans the chosen folders for EPUB and PDF files, keeps metadata, covers and reading progress. */
(function () {
  'use strict';
  const { h, $, icon, btn, toast, sheet, settings, saveSettings, DB, seg, confirmBox, progress } = UI;

  window.Core = {
    baseName: p => String(p).split('/').pop(),
    dirName: p => String(p).slice(0, String(p).lastIndexOf('/')),
    stripExt: n => String(n).replace(/\.[^.\/]+$/, ''),
    fmtSize: b => b >= 1 << 30 ? (b / (1 << 30)).toFixed(1) + ' GB' : b >= 1 << 20 ? (b / (1 << 20)).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB'
  };
  const coll = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

  const L = {
    books: new Map(), pos: new Map(), urls: new Map(), q: '', byAuthor: '', bySeries: '',

    async init() {
      await Sync.init();
      if (!settings.libraryStart) {
        const all = await DB.getAll('books');
        settings.libraryStart = all.length ? Math.max(...all.map(b => b.added || 0)) : 0;
        saveSettings();
      }
      (await DB.getAll('books')).forEach(b => this.books.set(b.p, b));
      // positions are keyed by path; read them per book
      await Promise.all([...this.books.keys()].map(async p => { const r = await DB.get('pos', p); if (r) this.pos.set(p, r); }));
      this.render();
      if (settings.folders.length) this.scan(true);
    },

    // ---------------------------------------------------------------- scanning
    async scan(quiet) {
      if (!settings.folders.length) { this.render(); return; }
      let list;
      try { list = await Native.call('scanBooks', { folders: settings.folders, skipHidden: settings.skipHidden }); }
      catch (e) { toast(e.message, 'err', 5000); return; }
      const seen = new Set(list.map(x => x[0]));
      const gone = [...this.books.keys()].filter(p => !seen.has(p));
      if (gone.length) { gone.forEach(p => this.books.delete(p)); DB.delMany('books', gone); DB.delMany('covers', gone); }
      const todo = list.filter(([p, size, mtime]) => { const b = this.books.get(p); return !b || b.size !== size || b.mtime !== mtime; });
      if (!todo.length) { this.render(); if (!quiet) toast(`${this.books.size} book${this.books.size === 1 ? '' : 's'} · up to date`); await Sync.afterScan(); return; }
      if (!settings.libraryStart) { settings.libraryStart = Date.now() + 10 * 60e3; saveSettings(); }
      const pr = progress('Adding books', todo.length);
      let n = 0;
      const work = async ([p, size, mtime]) => {
        const kind = /\.pdf$/i.test(p) ? 'pdf' : 'epub';
        const old = this.books.get(p);
        // (a file renamed by Drive/another device shows up as a new path; its fingerprint is computed after the scan)
        const b = { p, size, mtime, kind, added: (old || {}).added || Date.now(), title: Core.stripExt(Core.baseName(p)), author: '', series: '', seriesIndex: null, lang: '', err: '' };
        try {
          if (kind === 'epub') {
            const m = await Epub.meta(p);
            Object.assign(b, { title: m.title || b.title, author: m.author, authorSort: m.authorSort, series: m.series, seriesIndex: m.seriesIndex, lang: m.lang, publisher: m.publisher, date: m.date, description: m.description, subjects: m.subjects, isbn: m.isbn, uid: m.uid || '', problem: m.problem || '' });
            await this.makeCover(p, m.cover ? Epub.url(p, m.cover) : null);
          } else {
            const info = await Native.call('pdfInfo', { path: p });
            b.pages = info.pages;
            if (info.title && info.title.length > 2 && !/^(untitled|microsoft word|document\d*)/i.test(info.title)) b.title = info.title;
            if (old && old.user) { const { cover, ...u } = old.user; Object.assign(b, u); b.user = old.user; }
            if (!(old && old.user && old.user.cover)) await this.makeCover(p, `/fs/pdfpage?p=${encodeURIComponent(p)}&i=0&w=360`);
          }
        } catch (e) { b.err = e.message; }
        this.books.set(p, b);
        await DB.put('books', b);
        pr.set(++n);
      };
      // a few at a time
      const queue = todo.slice();
      await Promise.all([0, 1, 2].map(async () => { while (queue.length && !pr.cancelled) await work(queue.shift()); }));
      pr.done();
      this.render();
      toast(`Added ${n} book${n === 1 ? '' : 's'}`, 'ok');
      await Sync.afterScan();
    },

    async makeCover(p, src) {
      this.urls.delete(p);
      if (!src) { await DB.del('covers', p); return; }
      try {
        const r = await fetch(src);
        if (!r.ok) throw new Error('no cover');
        const blob = await r.blob();
        const bmp = await createImageBitmap(blob);
        const W = 360, H = Math.round(W * bmp.height / bmp.width);
        const c = document.createElement('canvas'); c.width = W; c.height = Math.min(H, 720);
        c.getContext('2d').drawImage(bmp, 0, 0, W, H);
        const out = await new Promise(res => c.toBlob(res, 'image/jpeg', 0.85));
        await DB.put('covers', out, p);
      } catch (e) { await DB.del('covers', p); }
    },
    async coverUrl(p) {
      if (this.urls.has(p)) return this.urls.get(p);
      const blob = await DB.get('covers', p);
      const u = blob ? URL.createObjectURL(blob) : '';
      this.urls.set(p, u);
      return u;
    },

    posChanged(p, rec) { this.pos.set(p, rec); },

    async update(b) { this.books.set(b.p, b); await DB.put('books', b); },

    // ---------------------------------------------------------------- bin: deleted books wait here until emptied
    binDir(p) { const root = settings.folders.find(f => p.startsWith(f + '/')) || Core.dirName(p); return root + '/.BiblioBin'; },
    async binRead(dir) { try { return JSON.parse(await Native.call('readText', { path: dir + '/bin.json' })).items || []; } catch (e) { return []; } },
    async binWrite(dir, items) { await Native.call('writeText', { path: dir + '/bin.json', text: JSON.stringify({ items }, null, 1) }); await Native.call('writeText', { path: dir + '/.nomedia', text: '' }).catch(() => {}); },
    async deleteBook(b) {
      if (!(await confirmBox('Delete this book?', `“${b.title}” (${Core.baseName(b.p)}) goes to Biblio’s bin. You can restore it from Library settings → Bin until the bin is emptied.`, 'Delete', true))) return false;
      if (window.Reader && Reader.entry && Reader.entry.p === b.p) await Reader.close();
      const dir = this.binDir(b.p);
      const to = `${dir}/${Date.now().toString(36)}-${Core.baseName(b.p)}`;
      await Native.call('move', { from: b.p, to });
      const pos = await DB.get('pos', b.p);
      const items = await this.binRead(dir);
      items.unshift({ from: b.p, bin: to, t: Date.now(), title: b.title, author: b.author || '', size: b.size, kind: b.kind, pos: pos || null });
      await this.binWrite(dir, items);
      this.books.delete(b.p); this.pos.delete(b.p); this.urls.delete(b.p);
      await DB.del('books', b.p); await DB.del('covers', b.p); await DB.del('pos', b.p);
      const root = settings.folders.find(f => b.p.startsWith(f + '/')) || '';
      Native.call('rmdirIfEmpty', { path: Core.dirName(b.p), stopAt: root }).catch(() => {});
      this.render();
      toast('Moved to the bin', 'ok');
      return true;
    },
    async binSheet() {
      const dirs = settings.folders.map(f => f + '/.BiblioBin');
      const all = [];
      for (const d of dirs) (await this.binRead(d)).forEach(it => all.push(Object.assign({ dir: d }, it)));
      all.sort((a, b) => b.t - a.t);
      const total = all.reduce((a, x) => a + (x.size || 0), 0);
      const s = sheet('Bin', [
        all.length ? h('p.muted.small', null, `${all.length} book${all.length > 1 ? 's' : ''} · ${Core.fmtSize(total)}. Restore puts a book back where it was, with its reading position.`) : h('p.muted', null, 'The bin is empty.'),
        h('div.binlist', null, all.map(it => h('div.binrow', null,
          h('div.grow', null, h('div.bt', null, it.title), h('div.ba', null, [it.author, Core.baseName(it.from), new Date(it.t).toLocaleDateString()].filter(Boolean).join(' · '))),
          btn('Restore', async () => {
            try {
              await Native.call('move', { from: it.bin, to: it.from });
              if (it.pos) { await DB.put('pos', it.pos, it.from); this.pos.set(it.from, it.pos); }
              await this.binWrite(it.dir, (await this.binRead(it.dir)).filter(x => x.bin !== it.bin));
              s.close(); toast('Restored', 'ok'); await this.scan(true); this.binSheet();
            } catch (e) { toast('Could not restore: ' + e.message, 'err', 5000); }
          }, { cls: 'small', icon: 'undo' }))))
      ], all.length ? [btn('Empty bin', async () => {
        if (!(await confirmBox('Empty the bin?', `${all.length} book file${all.length > 1 ? 's' : ''} (${Core.fmtSize(total)}) will be deleted permanently. This cannot be undone.`, 'Delete for ever', true))) return;
        for (const it of all) await Native.call('delete', { path: it.bin }).catch(() => {});
        for (const d of dirs) await this.binWrite(d, []).catch(() => {});
        s.close(); toast('Bin emptied', 'ok');
      }, { cls: 'danger', icon: 'trash' })] : null, { small: true });
    },

    // rename / move a book file, carrying its cover, position and bookmarks to the new path
    async moveBook(b, to) {
      const from = b.p;
      const r = await Native.call('move', { from, to });
      const nb = Object.assign({}, b, { p: to, size: r.size, mtime: r.mtime });
      if (b.fp && b.fpFor === `${b.size}:${b.mtime}`) nb.fpFor = `${r.size}:${r.mtime}`;
      this.books.delete(from); this.books.set(to, nb);
      await DB.del('books', from); await DB.put('books', nb);
      const cov = await DB.get('covers', from); if (cov) { await DB.put('covers', cov, to); await DB.del('covers', from); }
      const pos = await DB.get('pos', from); if (pos) { await DB.put('pos', pos, to); await DB.del('pos', from); this.pos.delete(from); this.pos.set(to, pos); }
      if (this.urls.has(from)) { this.urls.set(to, this.urls.get(from)); this.urls.delete(from); }
      const root = settings.folders.find(f => from.startsWith(f + '/')) || '';
      if (Core.dirName(from) !== Core.dirName(to)) Native.call('rmdirIfEmpty', { path: Core.dirName(from), stopAt: root }).catch(() => {});
      return nb;
    },
    refresh() { this.render(); },

    // ---------------------------------------------------------------- filtering & grouping
    // opened at all counts as reading; "new" is an unopened book added in the last 14 days (not part of the first import)
    state(b) { const r = this.pos.get(b.p); if (!r) return 'unread'; if (r.finished) return 'finished'; return 'reading'; },
    isNew(b) { const start = settings.libraryStart || 0; return b.added > start + 3600e3 && Date.now() - b.added < 14 * 864e5; },
    visible() {
      const q = this.q.toLowerCase();
      let list = [...this.books.values()];
      if (q) list = list.filter(b => [b.title, b.author, b.series, Core.baseName(b.p)].join(' ').toLowerCase().includes(q));
      const f = settings.filter;
      if (f === 'epub' || f === 'pdf') list = list.filter(b => b.kind === f);
      else if (f !== 'all') list = list.filter(b => this.state(b) === f);
      // the author and series filters; a name that has left the library (edited away) clears itself
      const all = [...this.books.values()];
      if (this.byAuthor && !all.some(b => Names.has(b, 'author', this.byAuthor))) this.byAuthor = '';
      if (this.bySeries && !all.some(b => Names.has(b, 'series', this.bySeries) && (!this.byAuthor || Names.has(b, 'author', this.byAuthor)))) this.bySeries = '';
      this.pool = list;
      if (this.byAuthor) list = list.filter(b => Names.has(b, 'author', this.byAuthor));
      this.authorPool = list;
      if (this.bySeries) list = list.filter(b => Names.has(b, 'series', this.bySeries));
      const last = b => { const r = this.pos.get(b.p); return r ? r.t : 0; };
      const sorts = {
        recent: (a, b) => (last(b) - last(a)) || (b.added - a.added),
        title: (a, b) => coll.compare(a.title, b.title),
        author: (a, b) => coll.compare(a.authorSort || lastFirst(a.author), b.authorSort || lastFirst(b.author)) || coll.compare(a.series || '', b.series || '') || ((a.seriesIndex || 0) - (b.seriesIndex || 0)) || coll.compare(a.title, b.title),
        added: (a, b) => b.added - a.added,
        // by publishing date; books with no date go last either way
        // by series name (ignoring a leading "The"), then book number; books not in a series go last, by title
        series: (a, b) => { const sa = serKey(a), sb = serKey(b); if (!sa || !sb) return (!sa) - (!sb) || coll.compare(a.title, b.title); return coll.compare(sa, sb) || ((a.seriesIndex || 0) - (b.seriesIndex || 0)) || coll.compare(a.title, b.title); },
        published: (a, b) => pubCmp(a, b, 1),
        publishedNew: (a, b) => pubCmp(a, b, -1)
      };
      const serKey = b => String(b.series || '').trim().replace(/^(the|a|an)\s+/i, '');
      const pub = b => { const m = String(b.date || '').match(/^(\d{4})(?:-(\d{2}))?(?:-(\d{2}))?/) || String(b.date || '').match(/(\d{4})/); return m && +m[1] >= 1000 ? m.slice(1).map(x => x || '00').join('') : ''; };
      const pubCmp = (a, b, dir) => { const x = pub(a), y = pub(b); if (!x || !y) return (!x) - (!y) || coll.compare(a.title, b.title); return (x < y ? -dir : x > y ? dir : 0) || coll.compare(a.title, b.title); };
      return list.sort(this.bySeries && this.bySeries !== Names.NONE ? sorts.series : sorts[settings.sort] || sorts.recent); // one series: always in book order
    },
    groups(list) {
      const g = settings.group;
      if (g === 'all') return [[null, list]];
      const m = new Map();
      for (const b of list) {
        const k = g === 'authors' ? (b.author || 'Unknown author') : g === 'series' ? (b.series || '') : Core.dirName(b.p).split('/').slice(-2).join(' / ');
        if (!m.has(k)) m.set(k, []);
        m.get(k).push(b);
      }
      let out = [...m.entries()];
      if (g === 'series') {
        out.forEach(([, v]) => v.sort((a, b) => (a.seriesIndex || 0) - (b.seriesIndex || 0) || coll.compare(a.title, b.title)));
        out.sort((a, b) => (a[0] === '' ? 1 : b[0] === '' ? -1 : coll.compare(a[0], b[0])));
        out = out.map(([k, v]) => [k || 'Not in a series', v]);
      } else out.sort((a, b) => coll.compare(g === 'authors' ? lastFirst(a[0]) : a[0], g === 'authors' ? lastFirst(b[0]) : b[0]));
      return out;
    },

    // ---------------------------------------------------------------- rendering
    render(searching) {
      const root = $('#libView');
      const io = this.io || (this.io = new IntersectionObserver(es => es.forEach(async e => {
        if (!e.isIntersecting) return;
        const el = e.target; this.io.unobserve(el);
        const u = await this.coverUrl(el.dataset.p);
        if (u) { const img = new Image(); img.src = u; img.alt = ''; img.onload = () => el.classList.add('has'); el.prepend(img); }
      }), { rootMargin: '400px' }));
      if (!settings.folders.length && !this.books.size) {
        root.replaceChildren(h('div.welcome', null, h('div.logo-big', null, icon('book', 'big')), h('h1', null, 'Biblio'), h('p', null, 'Choose the folders that hold your EPUB and PDF books. Biblio finds them all, with covers, authors, series and where you left off.'), btn('Add a book folder', () => this.addFolder(), { cls: 'primary', icon: 'folder' })));
        return;
      }
      const list = this.visible();
      const nameBtn = kind => {
        const key = kind === 'author' ? 'byAuthor' : 'bySeries', v = this[key], pool = kind === 'author' ? this.pool : this.authorPool;
        const label = !v ? (kind === 'author' ? 'All authors' : 'All series') : v === Names.NONE ? (kind === 'author' ? 'No author given' : 'Not in a series') : v;
        return h('button.namebtn' + (v ? '.on' : ''), { type: 'button', 'aria-label': `${kind === 'author' ? 'Author' : 'Series'}: ${label}`, onclick: () =>
          Names.choose(kind, Names.list(kind, pool), pool.filter(b => Names.has(b, kind, Names.NONE)).length, v, x => { this[key] = x; this.render(); }) }, h('span', null, label), icon('down'));
      };
      const named = this.byAuthor || this.bySeries;
      const recent = !this.q && !named && settings.filter === 'all' ? [...this.books.values()].filter(b => { const r = this.pos.get(b.p); return r && !r.finished; }).sort((a, b) => this.pos.get(b.p).t - this.pos.get(a.p).t).slice(0, 12) : [];
      const counts = { reading: 0, unread: 0, finished: 0 };
      this.books.forEach(b => counts[this.state(b)]++);
      const filters = [['all', `All ${this.books.size}`], ['reading', `Reading ${counts.reading}`], ['unread', `Unread ${counts.unread}`], ['finished', `Finished ${counts.finished}`], ['epub', 'EPUB'], ['pdf', 'PDF']];
      const card = b => this.card(b, io);
      const shelf = ([title, items], cards) => h('section.shelf', null,
        title ? h('h2.shelf-t', null, title, h('span.n', null, String(items.length))) : null,
        h(settings.view === 'list' ? 'div.rows' : 'div.grid', null, cards.map(card)));
      // never replace the search box while it's being typed in: that loses letters
      const oldHead = root.querySelector('.libhead'), typing = oldHead && oldHead.contains(document.activeElement) && document.activeElement.matches('input');
      const shelves = h('div.shelves');
      if (this._more) { this._more.disconnect(); this._more = null; }
      if (searching) this.fillAsNeeded(shelves, this.groups(list), shelf, card); else shelves.append(...this.groups(list).map(g => shelf(g, g[1])));
      const parts = [
        typing ? oldHead : h('div.libhead', null,
          h('div.brand', null, icon('book'), h('span', null, 'Biblio')),
          h('div.search', null, icon('search'), h('input', { type: 'search', placeholder: 'Search title, author, series', value: this.q, oninput: ev => { this.q = ev.target.value; clearTimeout(this._qt); this._qt = setTimeout(() => this.renderSearch(), 200); } })),
          h('button.icon-btn', { type: 'button', title: settings.view === 'grid' ? 'List view' : 'Grid view', onclick: () => { settings.view = settings.view === 'grid' ? 'list' : 'grid'; saveSettings(); this.render(); } }, icon(settings.view === 'grid' ? 'list' : 'grid')),
          h('button.icon-btn', { type: 'button', title: 'Rescan folders', onclick: () => this.scan() }, icon('refresh')),
          h('button.icon-btn', { type: 'button', title: 'Library settings', onclick: () => this.settingsSheet() }, icon('gear'))),
        h('div.libtools', null,
          h('div.chips.filters', null, filters.map(([k, l]) => h('button.chip' + (settings.filter === k ? '.on' : ''), { type: 'button', onclick: () => { settings.filter = k; saveSettings(); this.render(); } }, l))),
          h('div.names', null, nameBtn('author'), nameBtn('series'), named ? h('button.icon-btn', { type: 'button', title: 'Show all authors and series', onclick: () => { this.byAuthor = this.bySeries = ''; this.render(); } }, icon('x')) : null),
          h('div.toolrow', null,
            seg([['all', 'All'], ['authors', 'Authors'], ['series', 'Series'], ['folders', 'Folders']], settings.group, v => { settings.group = v; saveSettings(); this.render(); }),
            h('select.sortsel', { onchange: ev => { settings.sort = ev.target.value; saveSettings(); this.render(); }, 'aria-label': 'Sort' }, [['recent', 'Recent'], ['title', 'Title'], ['author', 'Author'], ['series', 'Series'], ['added', 'Added'], ['published', 'Published (oldest)'], ['publishedNew', 'Published (newest)']].map(([v, l]) => h('option', { value: v, selected: settings.sort === v }, l))))),
        recent.length ? h('section.continue', null, h('h2.shelf-t', null, 'Continue reading'), h('div.strip', null, recent.map(b => this.continueCard(b, io)))) : null,
        list.length ? shelves : h('p.muted.pad', null, this.q ? `No books match “${this.q}”.` : 'No books here.')
      ].filter(Boolean);
      if (typing) { while (oldHead.nextSibling) oldHead.nextSibling.remove(); root.append(...parts.slice(1)); } else root.replaceChildren(...parts);
    },
    // while searching, draw a screenful or two and add more as the end comes near, so thousands of books don't hold up typing
    fillAsNeeded(el, groups, shelf, card) {
      const STEP = 60, end = h('div', { style: 'height:1px' });
      let g = 0, i = 0, box = null;
      const add = () => {
        let n = STEP;
        while (n > 0 && g < groups.length) {
          const items = groups[g][1], some = items.slice(i, i + n);
          if (!i) { const s = shelf(groups[g], some); box = s.lastElementChild; end.before(s); } else box.append(...some.map(card));
          n -= some.length; i += some.length;
          if (i >= items.length) { g++; i = 0; }
        }
        return g < groups.length;
      };
      el.append(end);
      if (!add()) { end.remove(); return; }
      this._more = new IntersectionObserver(es => {
        if (!es.some(e => e.isIntersecting)) return;
        this._more.unobserve(end);
        if (add()) this._more.observe(end); else { this._more.disconnect(); end.remove(); }
      }, { root: $('#libView'), rootMargin: '1500px' });
      this._more.observe(end);
    },
    renderSearch() { this.render(true); $('#libView').scrollTop = 0; },

    coverEl(b, io) {
      const el = h('div.cover', { 'data-p': b.p, style: `--c:${hue(b.title)}` }, h('div.ph', null, h('div.ph-t', null, b.title), h('div.ph-a', null, b.author || '')));
      if (b.kind === 'pdf') el.appendChild(h('span.kind', null, 'PDF'));
      io.observe(el);
      return el;
    },
    progressEl(b) {
      const r = this.pos.get(b.p), st = this.state(b);
      if (st === 'finished') return h('div.status.done', null, icon('check'), 'Finished');
      if (st === 'unread') return this.isNew(b) ? h('div.status.new', null, 'New') : h('div.status', null, 'Unread');
      return h('div.pbar2', null, h('div', { style: `width:${Math.round(r.pct * 100)}%` }), h('span', null, Math.round(r.pct * 100) + '%'));
    },
    card(b, io) {
      const meta = [b.author, b.series ? `${b.series}${b.seriesIndex ? ' #' + fmtIdx(b.seriesIndex) : ''}` : ''].filter(Boolean).join(' · ');
      const press = longPress(() => this.details(b));
      if (settings.view === 'list') {
        return h('button.bookrow', Object.assign({ type: 'button', onclick: () => press.fired || this.tap(b) }, press.attrs), this.coverEl(b, io),
          h('div.br-meta', null, h('div.bt', null, b.title), h('div.ba', null, meta || Core.baseName(b.p)), this.progressEl(b)));
      }
      return h('button.book', Object.assign({ type: 'button', onclick: () => press.fired || this.tap(b) }, press.attrs), this.coverEl(b, io), h('div.bt', null, b.title), h('div.ba', null, meta), this.progressEl(b));
    },
    continueCard(b, io) {
      const r = this.pos.get(b.p);
      const press = longPress(() => this.details(b));
      return h('button.cont', Object.assign({ type: 'button', onclick: () => press.fired || this.tap(b) }, press.attrs), this.coverEl(b, io),
        h('div.cm', null, h('div.bt', null, b.title), h('div.ba', null, r.chapter || b.author || ''), h('div.pbar2', null, h('div', { style: `width:${Math.round(r.pct * 100)}%` }), h('span', null, Math.round(r.pct * 100) + '%')), h('div.ago', null, ago(r.t))));
    },

    open(b) { if (b.err && b.kind === 'epub') toast('This book may be damaged: ' + b.err, 'err', 4000); Reader.open(b); },
    // tapping a book: open it, or (the default) show its details first so a stray tap doesn't open it
    tap(b) { if (settings.tapOpens) this.open(b); else this.details(b); },
    async openPath(p) {
      let b = this.books.get(p);
      if (!b) b = { p, kind: /\.pdf$/i.test(p) ? 'pdf' : 'epub', title: Core.stripExt(Core.baseName(p)) };
      if (Reader.entry) await Reader.close();
      Reader.open(b);
    },

    // ---------------------------------------------------------------- details
    async details(b) {
      const r = this.pos.get(b.p);
      const u = await this.coverUrl(b.p);
      const st = this.state(b);
      const s = sheet(b.title, [
        h('div.details', null,
          u ? h('img.dcover', { src: u, alt: '' }) : null,
          h('div.dmeta', null,
            h('div.dt', null, b.title),
            b.author ? h('div.da', null, b.author) : null,
            b.series ? h('div.ds', null, `${b.series}${b.seriesIndex ? ' · book ' + fmtIdx(b.seriesIndex) : ''}`) : null,
            h('div.dk', null, [b.kind.toUpperCase(), b.pages ? `${b.pages} pages` : '', Core.fmtSize(b.size || 0), b.publisher, (b.date || '').slice(0, 4), b.lang].filter(Boolean).join(' · ')),
            h('div.dk', null, st === 'finished' ? 'Finished' : st === 'reading' ? `${Math.round(r.pct * 100)}% read · ${ago(r.t)}` : 'Not started'),
            h('div.mono.small.muted', null, b.p),
            btn('Goodreads', () => Names.goodreads(b.title, b.author), { icon: 'globe', cls: 'small goodreads' }))),
        b.description ? h('p.desc', null, b.description) : null,
        b.err ? h('p.err', null, b.err) : null,
        b.problem ? h('div.fixbox', null, h('p', null, `This EPUB is damaged: ${b.problem}. Biblio can still read it, but other apps may not.`),
          btn('Repair file', async () => {
            try { const r = await Epub.repair(b.p); const nb = Object.assign({}, b, { size: r.size, mtime: r.mtime, problem: '' }); await this.update(nb); s.close(); toast('Repaired — a copy of the old file is kept', 'ok'); this.render(); }
            catch (e) { toast('Could not repair: ' + e.message, 'err', 5000); }
          }, { icon: 'check', cls: 'small' })) : null
      ], [
        btn('Delete', async () => { if (await this.deleteBook(b)) s.close(); }, { icon: 'trash', cls: 'danger-ghost' }),
        btn('Edit', () => { s.close(); Meta.edit(b); }, { icon: 'edit' }),
        st !== 'finished' ? btn('Mark as finished', async () => { const rec = Object.assign({}, r || {}, { pct: r ? r.pct : 1, finished: Date.now(), t: Date.now() }); await DB.put('pos', rec, b.p); this.pos.set(b.p, rec); s.close(); this.render(); }, { icon: 'check' }) : null,
        st !== 'unread' ? btn('Reset progress', async () => { if (!(await confirmBox('Reset progress?', 'Your place and bookmarks in this book will be cleared.', 'Reset', true))) return; await DB.del('pos', b.p); this.pos.delete(b.p); await Sync.reset(b.p); s.close(); this.render(); }, { icon: 'undo' }) : null,
        btn(st === 'reading' ? 'Continue' : 'Read', () => { s.close(); this.open(b); }, { cls: 'primary', icon: 'book' })
      ].filter(Boolean), { small: true });
    },

    // ---------------------------------------------------------------- settings
    async addFolder() {
      const p = await UI.pickFolder('Folder with books', settings.folders[0]);
      if (!p) return;
      if (settings.folders.some(f => p === f || p.startsWith(f + '/'))) { toast('That folder is already in your library'); return; }
      settings.folders = settings.folders.filter(f => !f.startsWith(p + '/')).concat([p]);
      saveSettings();
      if (UI.topSheet()) UI.topSheet().close();
      await this.scan();
      this.render();
    },
    settingsSheet() {
      const body = h('div');
      const draw = () => body.replaceChildren(
        h('div.fld', null, h('span.lbl', null, 'Tapping a book'),
          UI.seg([['details', 'Shows its details, then Read'], ['open', 'Opens it straight away']], settings.tapOpens ? 'open' : 'details', v => { settings.tapOpens = v === 'open'; saveSettings(); }),
          h('p.muted.small', null, 'Long-press always shows the details.')),
        h('div.sect', null, 'Book folders'),
        settings.folders.length ? h('div.folders', null, settings.folders.map(f => h('div.folder', null, icon('folder'), h('span.mono', null, f), h('button.icon-btn', { type: 'button', title: 'Remove folder', onclick: async () => { settings.folders = settings.folders.filter(x => x !== f); saveSettings(); draw(); await this.scan(true); } }, icon('x'))))) : h('p.muted', null, 'No folders yet.'),
        btn('Add folder', () => this.addFolder(), { icon: 'plus' }),
        h('label.ck', null, h('input', { type: 'checkbox', checked: settings.skipHidden, onchange: ev => { settings.skipHidden = ev.target.checked; saveSettings(); } }), ' Skip hidden folders (names starting with a dot)'),
        h('div.sect', null, 'Sync between devices'),
        h('label.ck', null, h('input', { type: 'checkbox', checked: settings.sync !== false, onchange: ev => { settings.sync = ev.target.checked; saveSettings(); if (settings.sync) Sync.afterScan(); } }), ' Share reading positions and bookmarks'),
        h('p.muted.small', null, 'Biblio keeps a small “biblio-sync.json” in each book folder. If that folder is kept in step between your devices (for example Google Drive with Autosync or FolderSync), every device picks up where you left off. The latest reading wins.'),
        h('div.sect', null, 'Library'),
        h('p.muted.small', null, `${this.books.size} books · ${[...this.books.values()].filter(b => b.kind === 'epub').length} EPUB · ${[...this.books.values()].filter(b => b.kind === 'pdf').length} PDF`),
        [...this.books.values()].some(b => b.problem) ? btn(`Repair ${[...this.books.values()].filter(b => b.problem).length} damaged EPUB(s)`, async () => {
          const bad = [...this.books.values()].filter(b => b.problem);
          UI.topSheet().close();
          const pr = progress('Repairing', bad.length); let n = 0, fails = 0;
          for (const b of bad) { try { const r = await Epub.repair(b.p); await this.update(Object.assign({}, b, { size: r.size, mtime: r.mtime, problem: '' })); } catch (e) { fails++; } pr.set(++n); }
          pr.done(); this.render(); toast(fails ? `Repaired ${n - fails}, ${fails} could not be repaired` : `Repaired ${n} book${n === 1 ? '' : 's'}`, fails ? 'err' : 'ok');
        }, { icon: 'check' }) : null,
        btn('Edit details of shown books…', () => { UI.topSheet().close(); Meta.batch(this.visible()); }, { icon: 'edit' }),
        h('div.fld', null, h('span.lbl', null, 'Publishing dates'),
          UI.seg([['ymd', 'Full date · 2019-05-01'], ['y', 'Year only · 2019']], settings.dateFmt || 'ymd', v => { settings.dateFmt = v; saveSettings(); draw(); }),
          h('p.muted.small', null, 'Used when you save or look up details. A date given only as a year stays a year.')),
        (() => { const n = this.visible().filter(b => b.date && Meta.normDate(b.date) !== b.date).length;
          return n ? btn(`Tidy ${n} publishing date${n === 1 ? '' : 's'} in shown books…`, () => { UI.topSheet().close(); Meta.batch(this.visible().filter(b => b.date && Meta.normDate(b.date) !== b.date), { tidy: true }); }, { icon: 'check' }) : null; })(),
        btn('Details from file names…', () => { UI.topSheet().close(); Meta.fromFilename(this.visible()); }, { icon: 'file2tag' }),
        btn('Rename & organise files…', () => { UI.topSheet().close(); Meta.organise(this.visible()); }, { icon: 'rename' }),
        h('p.muted.small', null, 'Renames the books currently shown (after any search or filter) using a naming pattern, optionally into Author / Series folders.'),
        btn('Bin…', () => { UI.topSheet().close(); this.binSheet(); }, { icon: 'trash' }),
        btn('Re-read all books', async () => { this.books.forEach(b => { b.mtime = -1; }); UI.topSheet().close(); await this.scan(); }, { icon: 'refresh' }),
        h('p.muted.small', null, 'Biblio 1.0 · reads EPUB 2/3 and PDF. Dictionary look-ups use the Free Dictionary API and Wiktionary; read-aloud uses your phone’s text-to-speech voices.'));
      draw();
      sheet('Library settings', [body], null, { small: true });
    }
  };

  function lastFirst(a) { const s = String(a || '').split(',')[0].trim(); const p = s.split(' '); return p.length > 1 ? p[p.length - 1] + ', ' + p.slice(0, -1).join(' ') : s; }
  function fmtIdx(i) { return Number.isInteger(i) ? String(i) : String(i).replace(/\.0+$/, ''); }
  function hue(s) { let x = 0; for (const c of String(s)) x = (x * 31 + c.charCodeAt(0)) % 360; return x; }
  function ago(t) {
    if (!t) return '';
    const m = Math.round((Date.now() - t) / 60000);
    if (m < 2) return 'just now'; if (m < 60) return `${m} min ago`;
    const hh = Math.round(m / 60); if (hh < 24) return `${hh} h ago`;
    const d = Math.round(hh / 24); if (d < 14) return `${d} day${d > 1 ? 's' : ''} ago`;
    return new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: d > 300 ? 'numeric' : undefined });
  }
  // long-press opens the details sheet; the click that follows is swallowed
  function longPress(fn) {
    const st = { fired: false };
    let t;
    st.attrs = {
      onpointerdown: () => { st.fired = false; clearTimeout(t); t = setTimeout(() => { st.fired = true; fn(); }, 520); },
      onpointerup: () => clearTimeout(t), onpointerleave: () => clearTimeout(t), onpointercancel: () => clearTimeout(t),
      oncontextmenu: e => e.preventDefault()
    };
    return st;
  }

  window.Library = L;
})();
