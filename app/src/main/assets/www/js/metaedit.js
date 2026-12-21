/* Book details editing (written into EPUB files; PDFs keep their details in the library), cover changes,
 * online look-up (Google Books + Open Library), and file renaming / organising by a naming pattern. */
(function () {
  'use strict';
  const { h, $, icon, btn, toast, sheet, settings, saveSettings, DB, seg, field, confirmBox, progress } = UI;
  const DC = 'http://purl.org/dc/elements/1.1/', OPF = 'http://www.idpf.org/2007/opf';
  if (!settings.renamePattern) settings.renamePattern = '%author% - {%series% %index% - }%title%';

  // ---------------------------------------------------------------- naming pattern
  const TOKENS = ['author', 'authorsort', 'title', 'series', 'index', 'year', 'publisher', 'language', 'isbn'];
  function tokenValues(b) {
    const first = (b.author || '').split(/\s*(?:&|,| and )\s*/)[0] || '';
    const idx = b.seriesIndex != null && b.seriesIndex !== '' ? Number(b.seriesIndex) : null;
    return {
      author: b.author || 'Unknown author', authorsort: b.authorSort || surnameFirst(first) || 'Unknown author', title: b.title || Core.stripExt(Core.baseName(b.p)),
      series: b.series || '', index: idx == null || isNaN(idx) ? '' : (Number.isInteger(idx) ? String(idx).padStart(2, '0') : String(idx)),
      year: (String(b.date || '').match(/\d{4}/) || [''])[0], publisher: b.publisher || '', language: b.lang || '', isbn: b.isbn || ''
    };
  }
  const clean = s => String(s).replace(/\s*:\s*/g, ' - ').replace(/[\\/*?"<>|]+/g, '-').replace(/\s+/g, ' ').trim().replace(/^[.\s]+|[.\s]+$/g, '');
  function formatName(pattern, b) {
    const v = tokenValues(b);
    const fill = (str, strict) => {
      let empty = false;
      const out = str.replace(/%([a-z]+)%/g, (m, k) => { if (!(k in v)) return m; const x = clean(v[k]); if (!x) empty = true; return x; });
      return strict && empty ? '' : out;
    };
    // { } sections disappear when a field inside them is empty
    const withOpt = pattern.replace(/\{([^{}]*)\}/g, (m, inner) => fill(inner, true));
    const path = fill(withOpt, false).split('/').map(seg => clean(seg)).filter(Boolean).join('/');
    return path || clean(v.title);
  }
  function targetPath(b, pattern, base) {
    const ext = (Core.baseName(b.p).match(/\.[^.]+$/) || ['.epub'])[0].toLowerCase();
    const rel = formatName(pattern, b);
    const dir = base || Core.dirName(b.p);
    // without a base folder only the file name changes
    return base ? `${dir}/${rel}${ext}` : `${dir}/${rel.split('/').pop()}${ext}`;
  }
  function surnameFirst(name) { const p = String(name || '').trim().split(/\s+/); return p.length > 1 ? `${p[p.length - 1]}, ${p.slice(0, -1).join(' ')}` : (p[0] || ''); }

  // ---------------------------------------------------------------- writing an EPUB's package file
  async function writeEpub(b, f, cover) {
    const { opf, opfPath, base } = await Epub.opfOf(b.p);
    const pkg = opf.documentElement;
    const v3 = String(pkg.getAttribute('version') || '2').startsWith('3');
    const md = Epub.first(opf, 'metadata');
    if (!md) throw new Error('This EPUB has no metadata section');
    const dcName = el => (el.localName || el.nodeName).replace(/^dc:/, '').toLowerCase();
    const dcEls = local => Array.from(md.children).filter(e => e.namespaceURI === DC && dcName(e) === local);
    const metas = () => Array.from(md.children).filter(e => (e.localName || e.nodeName).replace(/^opf:/, '') === 'meta');
    const removeRefines = id => { if (id) metas().filter(m => m.getAttribute('refines') === '#' + id).forEach(m => m.remove()); };
    const nl = () => md.appendChild(opf.createTextNode('\n    '));
    const add = (local, text, attrs) => {
      const e = opf.createElementNS(DC, 'dc:' + local); e.textContent = text;
      for (const [k, v] of Object.entries(attrs || {})) { if (k.startsWith('opf:')) e.setAttributeNS(OPF, k, v); else e.setAttribute(k, v); }
      nl(); md.appendChild(e); return e;
    };
    const addMeta = attrs => { const m = opf.createElementNS(OPF, 'meta'); for (const [k, v] of Object.entries(attrs)) { if (k === '#text') m.textContent = v; else m.setAttribute(k, v); } nl(); md.appendChild(m); return m; };
    const setOne = (local, value) => { dcEls(local).forEach(e => { removeRefines(e.id); e.remove(); }); if (value) add(local, value); };

    // title (keep the first element and its id, drop other titles)
    const titles = dcEls('title');
    if (titles.length) { titles[0].textContent = f.title; titles.slice(1).forEach(e => { removeRefines(e.id); e.remove(); }); } else add('title', f.title);
    // authors: replace creators that are authors (or have no role); keep illustrators, editors ...
    const isAuthor = c => { const role = c.getAttributeNS(OPF, 'role') || c.getAttribute('opf:role') || c.getAttribute('role') || (c.id ? (metas().find(m => m.getAttribute('refines') === '#' + c.id && m.getAttribute('property') === 'role') || {}).textContent : '') || ''; return !role || role.trim() === 'aut'; };
    dcEls('creator').filter(isAuthor).forEach(c => { removeRefines(c.id); c.remove(); });
    f.authors.forEach((a, i) => {
      if (v3) {
        const id = 'biblio-creator' + (i + 1);
        add('creator', a, { id });
        addMeta({ refines: '#' + id, property: 'role', scheme: 'marc:relators', '#text': 'aut' });
        if (i === 0 && f.authorSort) addMeta({ refines: '#' + id, property: 'file-as', '#text': f.authorSort });
      } else add('creator', a, Object.assign({ 'opf:role': 'aut' }, i === 0 && f.authorSort ? { 'opf:file-as': f.authorSort } : {}));
    });
    setOne('publisher', f.publisher);
    setOne('date', f.date);
    setOne('language', f.lang || 'en');
    setOne('description', f.description);
    dcEls('subject').forEach(e => e.remove());
    f.subjects.forEach(s => add('subject', s));
    // ISBN: update an existing ISBN identifier, otherwise add one (the package's unique identifier is never touched)
    const uid = pkg.getAttribute('unique-identifier');
    const isbnEl = dcEls('identifier').find(e => e.id !== uid && /isbn/i.test((e.getAttributeNS(OPF, 'scheme') || e.getAttribute('opf:scheme') || '') + ' ' + e.textContent));
    if (f.isbn) { if (isbnEl) isbnEl.textContent = v3 ? 'urn:isbn:' + f.isbn : f.isbn; else add('identifier', v3 ? 'urn:isbn:' + f.isbn : f.isbn, v3 ? {} : { 'opf:scheme': 'ISBN' }); }
    else if (isbnEl) isbnEl.remove();
    // series: calibre's metas (read by almost every reader) plus EPUB 3 collections
    metas().filter(m => /^calibre:series(_index)?$/.test(m.getAttribute('name') || '')).forEach(m => m.remove());
    metas().filter(m => m.getAttribute('property') === 'belongs-to-collection').forEach(m => { removeRefines(m.id); m.remove(); });
    if (f.series) {
      addMeta({ name: 'calibre:series', content: f.series });
      if (f.seriesIndex !== '' && f.seriesIndex != null) addMeta({ name: 'calibre:series_index', content: String(f.seriesIndex) });
      if (v3) {
        addMeta({ property: 'belongs-to-collection', id: 'biblio-series', '#text': f.series });
        addMeta({ refines: '#biblio-series', property: 'collection-type', '#text': 'series' });
        if (f.seriesIndex !== '' && f.seriesIndex != null) addMeta({ refines: '#biblio-series', property: 'group-position', '#text': String(f.seriesIndex) });
      }
    }
    if (v3) {
      let mod = metas().find(m => m.getAttribute('property') === 'dcterms:modified');
      if (!mod) mod = addMeta({ property: 'dcterms:modified' });
      mod.textContent = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
    }
    const files = [];
    // cover: overwrite the existing cover image (so cover pages show it too), or add one
    if (cover) {
      const items = Epub.all(opf, 'item');
      const metaCover = metas().find(m => m.getAttribute('name') === 'cover');
      let item = items.find(i => /(^|\s)cover-image(\s|$)/.test(i.getAttribute('properties') || '')) || (metaCover && items.find(i => i.getAttribute('id') === metaCover.getAttribute('content')));
      if (item && !/^image\//.test(item.getAttribute('media-type') || '')) item = null;
      if (item) {
        // keep the existing file's format, so cover pages that point at it still work
        const png = /\.png$/i.test(item.getAttribute('href'));
        const data = png ? await reencode(cover.url, 'image/png') : cover.b64;
        item.setAttribute('media-type', png ? 'image/png' : 'image/jpeg');
        files.push({ name: Epub.resolve(base, item.getAttribute('href')), b64: data });
      } else {
        const href = 'biblio-cover.' + (cover.mime === 'image/png' ? 'png' : 'jpg');
        item = opf.createElementNS(OPF, 'item');
        item.setAttribute('id', 'biblio-cover'); item.setAttribute('href', href); item.setAttribute('media-type', cover.mime);
        if (v3) item.setAttribute('properties', 'cover-image');
        Epub.first(opf, 'manifest').appendChild(item);
        if (metaCover) metaCover.setAttribute('content', 'biblio-cover'); else addMeta({ name: 'cover', content: 'biblio-cover' });
        files.push({ name: (base ? base + '/' : '') + href, b64: cover.b64 });
      }
    }
    md.appendChild(opf.createTextNode('\n  '));
    let xml = new XMLSerializer().serializeToString(opf);
    if (!/^<\?xml/.test(xml)) xml = '<?xml version="1.0" encoding="UTF-8"?>\n' + xml;
    files.unshift({ name: opfPath, text: xml });
    return Native.call('epubWrite', { path: b.p, files });
  }

  async function reencode(url, mime) {
    const bmp = await createImageBitmap(await (await fetch(url)).blob());
    const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height;
    c.getContext('2d').drawImage(bmp, 0, 0);
    const b = new Uint8Array(await (await new Promise(r => c.toBlob(r, mime, 0.9))).arrayBuffer());
    let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
    return btoa(s);
  }

  // ---------------------------------------------------------------- online look-up
  async function getJson(url) { const r = await Native.call('http', { url }); if (r.status !== 200) throw new Error('HTTP ' + r.status); return JSON.parse(r.text); }
  async function lookup(q) {
    const out = [];
    const isbn = (q.isbn || '').replace(/[^\dX]/gi, '');
    const gq = isbn ? `isbn:${isbn}` : [q.title ? `intitle:${q.title}` : '', q.author ? `inauthor:${q.author.split(/\s*(?:&|,)\s*/)[0]}` : ''].filter(Boolean).join('+');
    const tasks = [
      getJson(`https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(gq)}&maxResults=15&printType=books`).then(j => (j.items || []).forEach(it => {
        const v = it.volumeInfo || {};
        const ids = v.industryIdentifiers || [];
        const img = v.imageLinks ? (v.imageLinks.thumbnail || v.imageLinks.smallThumbnail || '').replace(/^http:/, 'https:').replace('&edge=curl', '') : '';
        out.push({ src: 'Google Books', title: [v.title, v.subtitle].filter(Boolean).join(': '), authors: v.authors || [], publisher: v.publisher || '', date: v.publishedDate || '', lang: v.language || '', description: v.description || '', subjects: v.categories || [], isbn: ((ids.find(i => i.type === 'ISBN_13') || ids.find(i => i.type === 'ISBN_10')) || {}).identifier || '', thumb: img, cover: img ? img.replace(/&zoom=\d/, '') + '&fife=w800-h1200' : '' });
      })).catch(() => {}),
      getJson(isbn ? `https://openlibrary.org/search.json?isbn=${isbn}&limit=10` : `https://openlibrary.org/search.json?${q.title ? 'title=' + encodeURIComponent(q.title) : ''}${q.author ? '&author=' + encodeURIComponent(q.author.split(/\s*(?:&|,)\s*/)[0]) : ''}&limit=10&fields=title,subtitle,author_name,publisher,first_publish_year,language,isbn,cover_i,subject`).then(j => (j.docs || []).forEach(d => {
        out.push({ src: 'Open Library', title: [d.title, d.subtitle].filter(Boolean).join(': '), authors: d.author_name || [], publisher: (d.publisher || [])[0] || '', date: d.first_publish_year ? String(d.first_publish_year) : '', lang: '', description: '', subjects: (d.subject || []).slice(0, 6), isbn: (d.isbn || []).find(x => x.length === 13) || (d.isbn || [])[0] || '', thumb: d.cover_i ? `https://covers.openlibrary.org/b/id/${d.cover_i}-M.jpg` : '', cover: d.cover_i ? `https://covers.openlibrary.org/b/id/${d.cover_i}-L.jpg` : '' });
      })).catch(() => {})
    ];
    await Promise.all(tasks);
    return out;
  }
  async function fetchImage(url) {
    const r = await Native.call('http', { url, binary: true });
    if (r.status !== 200 || !r.b64) throw new Error('Could not download that image');
    const mime = /png/.test(r.type) ? 'image/png' : 'image/jpeg';
    return normaliseImage(Native.b64ToBytes ? Native.b64ToBytes(r.b64) : Uint8Array.from(atob(r.b64), c => c.charCodeAt(0)), mime);
  }
  // re-encode as JPEG, at most 1600 px tall (keeps EPUBs a sensible size); rejects tiny placeholder images
  async function normaliseImage(bytes, mime) {
    const blob = new Blob([bytes], { type: mime || 'image/jpeg' });
    const bmp = await createImageBitmap(blob);
    if (bmp.width < 60 || bmp.height < 80) throw new Error('That image is too small to use as a cover');
    const scale = Math.min(1, 1600 / bmp.height);
    const c = document.createElement('canvas'); c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    const out = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.9));
    const buf = new Uint8Array(await out.arrayBuffer());
    let s = ''; for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    return { b64: btoa(s), mime: 'image/jpeg', url: URL.createObjectURL(out), w: c.width, h: c.height };
  }

  // ---------------------------------------------------------------- edit sheet
  async function edit(b) {
    const epub = b.kind === 'epub';
    let cover = null; // new cover {b64, mime, url}
    const curCover = await Library.coverUrl(b.p);
    const coverImg = h('img.ecover', { src: curCover || '', alt: '', hidden: !curCover });
    const coverPh = h('div.ecover-ph', { hidden: !!curCover }, 'No cover');
    const inp = (v, attrs) => h('input', Object.assign({ type: 'text', value: v || '' }, attrs || {}));
    const F = {
      title: inp(b.title), author: inp(b.author, { placeholder: 'Several authors: separate with &' }), authorSort: inp(b.authorSort, { placeholder: 'Surname, First names' }),
      series: inp(b.series), seriesIndex: inp(b.seriesIndex != null ? b.seriesIndex : '', { inputmode: 'decimal' }), publisher: inp(b.publisher), date: inp(b.date, { placeholder: 'YYYY or YYYY-MM-DD' }),
      lang: inp(b.lang, { placeholder: 'en' }), isbn: inp(b.isbn, { inputmode: 'numeric' }), subjects: inp((b.subjects || []).join(', '), { placeholder: 'Comma separated' }),
      description: h('textarea', { rows: 5 }, b.description || '')
    };
    F.author.addEventListener('change', () => { if (!F.authorSort.value.trim() || F.authorSort.dataset.auto) { F.authorSort.value = surnameFirst(F.author.value.split(/\s*&\s*/)[0]); F.authorSort.dataset.auto = '1'; } preview(); });
    const renameCk = h('input', { type: 'checkbox', checked: !!settings.renameOnSave });
    const renameL = h('div.mono.small.muted');
    const values = () => ({
      title: F.title.value.trim(), authors: F.author.value.split(/\s*&\s*|\s*;\s*/).map(s => s.trim()).filter(Boolean), authorSort: F.authorSort.value.trim(),
      series: F.series.value.trim(), seriesIndex: F.seriesIndex.value.trim(), publisher: F.publisher.value.trim(), date: F.date.value.trim(), lang: F.lang.value.trim(),
      isbn: F.isbn.value.replace(/[^\dXx]/g, '').toUpperCase(), subjects: F.subjects.value.split(',').map(s => s.trim()).filter(Boolean), description: F.description.value.trim()
    });
    const asBook = v => Object.assign({}, b, { title: v.title, author: v.authors.join(' & '), authorSort: v.authorSort, series: v.series, seriesIndex: v.seriesIndex === '' ? null : parseFloat(v.seriesIndex), publisher: v.publisher, date: v.date, lang: v.lang, isbn: v.isbn });
    const preview = () => { renameL.textContent = '→ ' + Core.baseName(targetPath(asBook(values()), settings.renamePattern)); };
    Object.values(F).forEach(e => e.addEventListener('input', preview));
    const fileIn = h('input', { type: 'file', accept: 'image/*', hidden: true, onchange: async ev => {
      const file = ev.target.files[0]; if (!file) return;
      try { cover = await normaliseImage(new Uint8Array(await file.arrayBuffer()), file.type); showCover(); } catch (e) { toast(e.message, 'err'); }
    } });
    const showCover = () => { coverImg.src = cover ? cover.url : (curCover || ''); coverImg.hidden = !(cover || curCover); coverPh.hidden = !coverImg.hidden; };
    const fill = r => {
      const set = (k, v) => { if (v) F[k].value = v; };
      set('title', r.title); if (r.authors.length) { F.author.value = r.authors.join(' & '); F.authorSort.value = surnameFirst(r.authors[0]); }
      set('publisher', r.publisher); set('date', r.date); set('lang', r.lang); set('isbn', r.isbn);
      if (r.subjects.length) F.subjects.value = r.subjects.join(', ');
      if (r.description) F.description.value = r.description.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      preview();
    };
    const s = sheet('Edit book details', [
      h('div.editgrid', null,
        h('div.ecol', null, coverImg, coverPh, fileIn,
          btn('Gallery', () => fileIn.click(), { icon: 'image', cls: 'small' }),
          btn('Find cover', () => coverSearch(values(), c => { cover = c; showCover(); }), { icon: 'search', cls: 'small' })),
        h('div.efields', null,
          field('Title', F.title), field('Author', F.author), field('Sort author as', F.authorSort),
          h('div.row2', null, h('div.grow', null, field('Series', F.series)), h('div.idx', null, field('Number', F.seriesIndex))))),
      btn('Look up details online', () => lookupSheet(values(), r => { fill(r); if (r.cover && !cover) fetchImage(r.cover).then(c => { cover = c; showCover(); }).catch(() => {}); }), { icon: 'globe' }),
      h('div.row2', null, h('div.grow', null, field('Publisher', F.publisher)), h('div.grow', null, field('Published', F.date))),
      h('div.row2', null, h('div.grow', null, field('ISBN', F.isbn)), h('div.idx', null, field('Language', F.lang))),
      field('Subjects / tags', F.subjects),
      field('Description', F.description),
      h('label.ck', null, renameCk, ' Rename the file to match'), renameL,
      epub ? h('p.muted.small', null, 'Details and cover are saved into the EPUB file, so other apps and calibre see them too. A copy of the previous file is kept.') : h('p.muted.small', null, 'PDF details are kept in Biblio’s library; the PDF file itself is not changed.')
    ], [btn('Delete', async () => { if (await Library.deleteBook(b)) s.close(); }, { icon: 'trash', cls: 'danger-ghost left' }), btn('Cancel', () => s.close()), btn('Save', async () => {
      const v = values();
      if (!v.title) { toast('A title is needed', 'err'); return; }
      settings.renameOnSave = renameCk.checked; saveSettings();
      const pr = progress('Saving', 0);
      try {
        let nb = asBook(v);
        nb.subjects = v.subjects; nb.description = v.description;
        if (epub) {
          const r = await writeEpub(b, v, cover);
          nb.size = r.size; nb.mtime = r.mtime;
          if (cover) await Library.makeCover(b.p, cover.url);
        } else {
          nb.user = { title: nb.title, author: nb.author, authorSort: nb.authorSort, series: nb.series, seriesIndex: nb.seriesIndex, publisher: nb.publisher, date: nb.date, lang: nb.lang, isbn: nb.isbn, subjects: nb.subjects, description: nb.description, cover: !!cover };
          if (cover) await Library.makeCover(b.p, cover.url);
        }
        await Library.update(nb);
        if (renameCk.checked) {
          const to = targetPath(nb, settings.renamePattern);
          if (to !== b.p) await Library.moveBook(nb, to);
        }
        pr.done(); s.close(); toast('Saved', 'ok'); Library.render();
      } catch (e) { pr.done(); toast('Could not save: ' + e.message, 'err', 6000); }
    }, { cls: 'primary', icon: 'check' })], { wide: true });
    preview();
  }

  function lookupSheet(q, onPick) {
    const qT = h('input', { type: 'text', value: q.title || '' }), qA = h('input', { type: 'text', value: (q.authors || [])[0] || '' }), qI = h('input', { type: 'text', value: q.isbn || '', inputmode: 'numeric' });
    const list = h('div.results', null, h('p.muted', null, 'Searching…'));
    const run = async () => {
      list.replaceChildren(h('p.muted', null, 'Searching Google Books and Open Library…'));
      let res = [];
      try { res = await lookup({ title: qT.value.trim(), author: qA.value.trim(), isbn: qI.value.trim() }); } catch (e) { res = []; }
      if (!res.length) { list.replaceChildren(h('p.muted', null, 'Nothing found. Try fewer words in the title, or just the ISBN.')); return; }
      list.replaceChildren(...res.map(r => h('button.result', { type: 'button', onclick: () => { s.close(); onPick(r); toast('Filled in — check and Save', 'ok'); } },
        r.thumb ? h('img', { src: r.thumb, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' }) : h('div.noimg', null, icon('book')),
        h('div.rmeta', null, h('div.bt', null, r.title), h('div.ba', null, r.authors.join(', ')), h('div.small.muted', null, [r.date, r.publisher, r.isbn, r.src].filter(Boolean).join(' · '))))));
    };
    const s = sheet('Look up online', [h('div.row2', null, h('div.grow', null, field('Title', qT)), h('div.grow', null, field('Author', qA))), h('div.row2', null, h('div.grow', null, field('ISBN', qI)), btn('Search', run, { cls: 'primary', icon: 'search' })), list], null, {});
    run();
  }

  function coverSearch(q, onPick) {
    const grid = h('div.covergrid', null, h('p.muted', null, 'Searching…'));
    const s = sheet('Choose a cover', [h('p.muted.small', null, 'Covers from Google Books and Open Library. Tap one to use it.'), grid], null, {});
    lookup({ title: q.title, author: (q.authors || [])[0], isbn: q.isbn }).then(res => {
      const seen = new Set();
      const withCover = res.filter(r => r.cover && !seen.has(r.thumb) && seen.add(r.thumb));
      if (!withCover.length) { grid.replaceChildren(h('p.muted', null, 'No covers found. Try “Look up details online” with a simpler title, or pick one from your gallery.')); return; }
      grid.replaceChildren(...withCover.map(r => h('button.cv', { type: 'button', onclick: async ev => {
        const el = ev.currentTarget; el.classList.add('busy');
        try { const c = await fetchImage(r.cover).catch(() => fetchImage(r.thumb)); s.close(); onPick(c); } catch (e) { el.classList.remove('busy'); toast(e.message, 'err'); }
      } }, h('img', { src: r.thumb, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' }), h('span', null, r.src))));
    });
  }

  // ---------------------------------------------------------------- organise: rename / move many books
  function organise(books) {
    let pattern = settings.renamePattern, base = settings.organiseBase || settings.folders[0] || '', useBase = !!settings.organiseUseBase;
    const pin = h('input.mono', { type: 'text', value: pattern, spellcheck: false, autocapitalize: 'off', oninput: ev => { pattern = ev.target.value; draw(); } });
    const baseL = h('span.mono.grow');
    const list = h('div.preview');
    const summary = h('div.psum');
    let plan = [];
    const draw = () => {
      baseL.textContent = useBase ? (base || 'choose a folder') : 'each book stays in its own folder';
      const targets = new Map();
      plan = books.map(b => ({ b, to: targetPath(b, pattern, useBase ? base : '') })).filter(x => x.to !== x.b.p);
      plan.forEach(x => { const k = x.to.toLowerCase(); x.dup = targets.has(k); targets.set(k, 1); });
      summary.textContent = `${plan.length} of ${books.length} books change${plan.some(x => x.dup) ? ' · duplicates are skipped' : ''}`;
      list.replaceChildren(...plan.slice(0, 300).map(x => h('div.pv' + (x.dup ? '.dup' : ''), null, h('div.old.mono', null, Core.baseName(x.b.p)), h('div.new.mono', null, (useBase ? x.to.slice(base.length + 1) : Core.baseName(x.to)) + (x.dup ? '  (duplicate name — skipped)' : '')))));
      s.setFoot([btn('Cancel', () => s.close()), btn(`Rename ${plan.filter(x => !x.dup).length}`, apply, { cls: 'primary', icon: 'check', disabled: !plan.filter(x => !x.dup).length || (useBase && !base) })]);
    };
    const apply = async () => {
      settings.renamePattern = pattern; settings.organiseBase = base; settings.organiseUseBase = useBase; saveSettings();
      const go = plan.filter(x => !x.dup);
      if (!(await confirmBox('Rename files?', `${go.length} book file${go.length > 1 ? 's' : ''} will be renamed${useBase ? ' and moved into folders under ' + Core.baseName(base) : ''}. Your reading positions and bookmarks move with them.`, 'Rename'))) return;
      s.close();
      const pr = progress('Renaming', go.length);
      const fails = []; let n = 0;
      for (const x of go) {
        if (pr.cancelled) break;
        try { await Library.moveBook(x.b, x.to); } catch (e) { fails.push(`${Core.baseName(x.b.p)}: ${e.message}`); }
        pr.set(++n);
      }
      pr.done();
      Library.render();
      if (fails.length) sheet(`${fails.length} not renamed`, [h('div.errlist', null, fails.map(f => h('div.mono.small', null, f)))], [btn('OK', () => UI.topSheet().close(), { cls: 'primary' })], { small: true });
      else toast(`Renamed ${n} book${n === 1 ? '' : 's'}`, 'ok');
    };
    const tok = t => h('button.chip.tok', { type: 'button', onclick: () => { const i = pin.selectionStart ?? pin.value.length; pin.value = pin.value.slice(0, i) + `%${t}%` + pin.value.slice(pin.selectionEnd ?? i); pattern = pin.value; pin.focus(); draw(); } }, `%${t}%`);
    const s = sheet('Rename & organise files', [
      field('Name pattern', pin, 'Use / to make folders. { } hides a part when a field in it is empty, e.g. {%series% %index% - }%title%.'),
      h('div.chips', null, TOKENS.map(tok)),
      h('div.chips', null, ['%author% - %title%', '%author%/%title%', '%author%/{%series%/}{%index% - }%title%', '%title% - %author%'].map(p => h('button.chip', { type: 'button', onclick: () => { pin.value = pattern = p; draw(); } }, p))),
      seg([['keep', 'Rename in place'], ['base', 'Organise into a folder']], useBase ? 'base' : 'keep', v => { useBase = v === 'base'; draw(); }),
      h('div.baserow', null, h('span.lbl', null, 'Folder'), baseL, btn('Choose', async () => { const p = await UI.pickFolder('Organise books into', base || settings.folders[0]); if (p) { base = p; useBase = true; draw(); } }, { icon: 'folder', cls: 'small' })),
      h('div.sect', null, 'Preview ', summary), list
    ], [], { wide: true });
    draw();
  }

  window.Meta = { edit, organise, formatName, targetPath, lookup };
})();
