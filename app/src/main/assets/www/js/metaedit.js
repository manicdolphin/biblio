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
    // anthologies can list dozens of authors: in a file name more than three becomes "First Author et al."
    const all = (b.author || '').split(/\s*&\s*|\s*;\s*/).map(x => x.trim()).filter(Boolean);
    const author = all.length > 3 ? `${all[0]} et al.` : (b.author || '');
    return {
      author: author || 'Unknown author', authorsort: b.authorSort || surnameFirst(first) || 'Unknown author', title: b.title || Core.stripExt(Core.baseName(b.p)),
      series: b.series || '', index: idx == null || isNaN(idx) ? '' : (Number.isInteger(idx) ? String(idx).padStart(2, '0') : String(idx)),
      year: (String(b.date || '').match(/\d{4}/) || [''])[0], publisher: b.publisher || '', language: b.lang || '', isbn: b.isbn || ''
    };
  }
  const clean = s => String(s).replace(/\s*:\s*/g, ' - ').replace(/[\\/*?"<>|]+/g, '-').replace(/\s+/g, ' ').trim().replace(/^[.\s]+|[.\s]+$/g, '');
  // Publishing dates come as 2019, 2019-05-01, 2019-05-01T00:00:00+00:00 (calibre), "May 1, 2019" (Open Library) and so on.
  // normDate stores them all one way: settings.dateFmt 'ymd' → 2019-05-01 (or as much of it as is known), 'y' → 2019
  const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  function normDate(s, fmt) {
    s = String(s || '').trim(); fmt = fmt || settings.dateFmt || 'ymd';
    if (!s) return '';
    let y, m, d, x;
    if ((x = s.match(/^(\d{4})(?:[-/.](\d{1,2})(?:[-/.](\d{1,2}))?)?/))) [, y, m, d] = x;                       // 2019, 2019-05, 2019-05-01T…
    else if ((x = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})/))) [, d, m, y] = x;                             // 01/05/2019 (day first, UK)
    else {
      const yr = s.match(/\b(\d{4})\b/); if (!yr) return s;                                                       // nothing we understand: leave it
      y = yr[1];
      const mi = MONTHS.findIndex(mn => new RegExp('\\b' + mn, 'i').test(s));
      if (mi >= 0) { m = String(mi + 1); const dd = s.replace(yr[1], '').match(/\b(\d{1,2})(?:st|nd|rd|th)?\b/); if (dd) d = dd[1]; }   // May 1, 2019 · 1st May 2019
    }
    if (+y < 1000) return '';   // calibre writes 0101-01-01 for "unknown"
    if (fmt === 'y') return y;
    const p2 = v => String(v).padStart(2, '0');
    if (m && (+m < 1 || +m > 12)) m = d = undefined;
    if (d && (+d < 1 || +d > 31)) d = undefined;
    return [y, m && p2(m), m && d && p2(d)].filter(Boolean).join('-');
  }

  // Android allows 255 bytes per file or folder name; cut at a word where possible
  const utf8 = s => new TextEncoder().encode(s).length;
  function fitName(s, max) {
    if (utf8(s) <= max) return s;
    let out = '';
    for (const ch of s) { if (utf8(out + ch + '…') > max) break; out += ch; }
    const sp = out.lastIndexOf(' ');
    if (sp > out.length * 0.6) out = out.slice(0, sp);
    return out.replace(/[\s.\-–,&]+$/, '') + '…';
  }
  function formatName(pattern, b) {
    const v = tokenValues(b);
    const fill = (str, strict) => {
      let empty = false;
      const out = str.replace(/%([a-z]+)%/g, (m, k) => { if (!(k in v)) return m; const x = clean(v[k]); if (!x) empty = true; return x; });
      return strict && empty ? '' : out;
    };
    // { } sections disappear when a field inside them is empty
    const withOpt = pattern.replace(/\{([^{}]*)\}/g, (m, inner) => fill(inner, true));
    const path = fill(withOpt, false).split('/').map(seg => fitName(clean(seg), 240)).filter(Boolean).join('/');
    return path || clean(v.title);
  }
  function targetPath(b, pattern, base) {
    const ext = (Core.baseName(b.p).match(/\.[^.]+$/) || ['.epub'])[0].toLowerCase();
    let rel = formatName(pattern, b);
    const segs = rel.split('/');
    segs[segs.length - 1] = fitName(segs[segs.length - 1], 250 - utf8(ext));
    rel = segs.join('/');
    const dir = base || Core.dirName(b.p);
    // without a base folder only the file name changes
    return base ? `${dir}/${rel}${ext}` : `${dir}/${rel.split('/').pop()}${ext}`;
  }
  function surnameFirst(name) { const p = String(name || '').trim().split(/\s+/); return p.length > 1 ? `${p[p.length - 1]}, ${p.slice(0, -1).join(' ')}` : (p[0] || ''); }

  // ---------------------------------------------------------------- writing an EPUB's package file
  async function writeEpub(b, f, cover) {
    const { opf, opfPath, base, problem } = await Epub.opfOf(b.p);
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
    const setOne = (local, value) => { if (value === undefined) return; dcEls(local).forEach(e => { removeRefines(e.id); e.remove(); }); if (value) add(local, value); };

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
    setOne('language', f.lang === undefined ? undefined : (f.lang || 'en'));
    setOne('description', f.description);
    if (Array.isArray(f.subjects)) { dcEls('subject').forEach(e => e.remove()); f.subjects.forEach(s => add('subject', s)); }
    // ISBN: update an existing ISBN identifier, otherwise add one (the package's unique identifier is never touched)
    const uid = pkg.getAttribute('unique-identifier');
    const isbnEl = dcEls('identifier').find(e => e.id !== uid && /isbn/i.test((e.getAttributeNS(OPF, 'scheme') || e.getAttribute('opf:scheme') || '') + ' ' + e.textContent));
    if (f.isbn === undefined) { /* unchanged */ }
    else if (f.isbn) { if (isbnEl) isbnEl.textContent = v3 ? 'urn:isbn:' + f.isbn : f.isbn; else add('identifier', v3 ? 'urn:isbn:' + f.isbn : f.isbn, v3 ? {} : { 'opf:scheme': 'ISBN' }); }
    else if (isbnEl) isbnEl.remove();
    // series: calibre's metas (read by almost every reader) plus EPUB 3 collections
    if (f.series !== undefined) {
    metas().filter(m => /^calibre:series(_index)?$/.test(m.getAttribute('name') || '')).forEach(m => m.remove());
    metas().filter(m => m.getAttribute('property') === 'belongs-to-collection').forEach(m => { removeRefines(m.id); m.remove(); });
    }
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
    if (problem) files.push({ name: 'META-INF/container.xml', text: Epub.CONTAINER(opfPath) });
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
  // A session steps through a list of books with ‹ ›. Changes are held until Save all writes them in one go.
  // reuse: the open edit sheet, so stepping swaps its contents instead of opening a new sheet
  function newSession(b) {
    let list = Library.visible().map(x => x.p);
    if (!list.includes(b.p)) list = [b.p];
    return { list, pending: new Map(), closing: false };
  }
  async function saveOne(b, v, cover, rename) {
    let nb = Object.assign({}, b, { title: v.title, author: v.authors.join(' & '), authorSort: v.authorSort, series: v.series, seriesIndex: v.seriesIndex === '' ? null : parseFloat(v.seriesIndex), publisher: v.publisher, date: v.date, lang: v.lang, isbn: v.isbn });
    nb.subjects = v.subjects; nb.description = v.description;
    if (b.kind === 'epub') {
      const r = await writeEpub(b, v, cover);
      nb.size = r.size; nb.mtime = r.mtime;
    } else {
      nb.user = { title: nb.title, author: nb.author, authorSort: nb.authorSort, series: nb.series, seriesIndex: nb.seriesIndex, publisher: nb.publisher, date: nb.date, lang: nb.lang, isbn: nb.isbn, subjects: nb.subjects, description: nb.description, cover: !!cover || !!(b.user && b.user.cover) };
    }
    if (cover) await Library.makeCover(b.p, cover.url);
    await Library.update(nb);
    if (rename) {
      const to = targetPath(nb, settings.renamePattern);
      if (to !== b.p) {
        try { await Library.moveBook(nb, to); }
        catch (e) { const err = new Error('details saved, but the file could not be renamed: ' + e.message); err.saved = true; throw err; }
      }
    }
  }
  async function saveAll(sess) {
    const items = [...sess.pending.entries()];
    const pr = progress('Saving', items.length);
    const fails = []; let n = 0;
    for (const [p, e] of items) {
      const b = Library.books.get(p);
      if (!b) { fails.push(`${Core.baseName(p)}: no longer in the library`); pr.set(++n); continue; }
      try { await saveOne(b, e.v, e.cover, settings.renameOnSave); sess.pending.delete(p); }
      catch (err) { if (err.saved) sess.pending.delete(p); fails.push(`${e.v.title || Core.baseName(p)}: ${err.message}`); }
      pr.set(++n);
    }
    pr.done(); Library.render();
    if (fails.length) sheet(`${fails.length} not saved`, [h('div.errlist', null, fails.map(f => h('div.mono.small', null, f)))], [btn('OK', () => UI.topSheet().close(), { cls: 'primary' })], { small: true });
    else toast(n === 1 ? 'Saved' : `Saved ${n} books`, 'ok');
    return !fails.length;
  }

  async function edit(b, sess, reuse) {
    sess = sess || newSession(b);
    const list = sess.list;
    const idx = list.indexOf(b.p);
    const epub = b.kind === 'epub';
    const held = sess.pending.get(b.p);
    let cover = held ? held.cover : null; // new cover {b64, mime, url}
    const curCover = await Library.coverUrl(b.p);
    const coverImg = h('img.ecover', { src: curCover || '', alt: '', hidden: !curCover });
    const coverPh = h('div.ecover-ph', { hidden: !!curCover }, 'No cover');
    const inp = (v, attrs) => h('input', Object.assign({ type: 'text', value: v || '' }, attrs || {}));
    const F = {
      title: inp(b.title), author: inp(b.author && b.author === b.authorSort ? b.author : Names.split(b.author).join(' & '), { placeholder: 'Several authors: separate with &' }), authorSort: inp(b.authorSort, { placeholder: 'Surname, First names' }),
      series: inp(b.series), seriesIndex: inp(b.seriesIndex != null ? b.seriesIndex : '', { inputmode: 'decimal' }), publisher: inp(b.publisher), date: inp(b.date, { placeholder: 'YYYY or YYYY-MM-DD' }),
      lang: inp(b.lang, { placeholder: 'en' }), isbn: inp(b.isbn, { inputmode: 'numeric' }), subjects: inp((b.subjects || []).join(', '), { placeholder: 'Comma separated' }),
      description: h('textarea', { rows: 5 }, b.description || '')
    };
    F.author.addEventListener('change', () => { if (!F.authorSort.value.trim() || F.authorSort.dataset.auto) { F.authorSort.value = surnameFirst(F.author.value.split(/\s*&\s*/)[0]); F.authorSort.dataset.auto = '1'; } changed(); });
    // drop-downs of names already in the library: the same folder (and for series, the same author) first
    const libBooks = () => [...Library.books.values()], dir = Core.dirName(b.p);
    const authorBox = Names.combo(F.author, 'author', () => Names.list('author', libBooks(), x => Core.dirName(x.p) === dir), () => {
      F.authorSort.value = Names.sortName(Names.split(F.author.value)[0], libBooks()); F.authorSort.dataset.auto = '1';
      F.authorSort.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const seriesBox = Names.combo(F.series, 'series', () => { const au = Names.split(F.author.value); return Names.list('series', libBooks(), x => (au.length ? Names.split(x.author).some(a => au.includes(a)) : Core.dirName(x.p) === dir)); }, name => {
      const n = F.seriesIndex.value.trim() ? null : Names.nextNumber(name, libBooks(), b.p);
      if (n == null) return;
      F.seriesIndex.value = n; F.seriesIndex.dispatchEvent(new Event('input', { bubbles: true }));
      toast(`Numbered ${n}, the next in the series. Change it if that’s wrong.`, '', 4000);
    });
    const renameCk = h('input', { type: 'checkbox', checked: !!settings.renameOnSave, onchange: () => { settings.renameOnSave = renameCk.checked; saveSettings(); } });
    const renameL = h('div.mono.small.muted');
    const values = () => ({
      title: F.title.value.trim(), authors: F.author.value.split(/\s*&\s*|\s*;\s*/).map(s => s.trim()).filter(Boolean), authorSort: F.authorSort.value.trim(),
      series: F.series.value.trim(), seriesIndex: F.seriesIndex.value.trim(), publisher: F.publisher.value.trim(), date: normDate(F.date.value), lang: F.lang.value.trim(),
      isbn: F.isbn.value.replace(/[^\dXx]/g, '').toUpperCase(), subjects: F.subjects.value.split(',').map(s => s.trim()).filter(Boolean), description: F.description.value.trim()
    });
    F.date.addEventListener('change', () => { F.date.value = normDate(F.date.value); });
    // the book as it is on disk (a date that only needs tidying doesn't count as a change on its own)
    const orig = JSON.stringify(values());
    F.date.value = normDate(F.date.value);
    if (held) {                               // changes made earlier in this session
      const v = held.v;
      Object.assign(F.title, { value: v.title }); F.author.value = v.authors.join(' & '); F.authorSort.value = v.authorSort; F.series.value = v.series; F.seriesIndex.value = v.seriesIndex;
      F.publisher.value = v.publisher; F.date.value = v.date; F.lang.value = v.lang; F.isbn.value = v.isbn; F.subjects.value = v.subjects.join(', '); F.description.value = v.description;
    }
    const asBook = v => Object.assign({}, b, { title: v.title, author: v.authors.join(' & '), authorSort: v.authorSort, series: v.series, seriesIndex: v.seriesIndex === '' ? null : parseFloat(v.seriesIndex), publisher: v.publisher, date: v.date, lang: v.lang, isbn: v.isbn });
    const preview = () => { renameL.textContent = '→ ' + Core.baseName(targetPath(asBook(values()), settings.renamePattern)); };
    // keep this book's changes in the session (or drop them if it's back to how it was)
    const capture = () => {
      if (cover || JSON.stringify(values()) !== orig) sess.pending.set(b.p, { v: values(), cover });
      else sess.pending.delete(b.p);
    };
    const showCover = () => { coverImg.src = cover ? cover.url : (curCover || ''); coverImg.hidden = !(cover || curCover); coverPh.hidden = !coverImg.hidden; changed(); };
    const fileIn = h('input', { type: 'file', accept: 'image/*', hidden: true, onchange: async ev => {
      const file = ev.target.files[0]; if (!file) return;
      try { cover = await normaliseImage(new Uint8Array(await file.arrayBuffer()), file.type); showCover(); } catch (e) { toast(e.message, 'err'); }
    } });
    const fill = r => {
      const set = (k, v) => { if (v) F[k].value = v; };
      set('title', r.title); if (r.authors.length) { F.author.value = r.authors.join(' & '); F.authorSort.value = surnameFirst(r.authors[0]); }
      set('publisher', r.publisher); set('date', normDate(r.date)); set('lang', r.lang); set('isbn', r.isbn);
      if (r.subjects.length) F.subjects.value = r.subjects.join(', ');
      if (r.description) F.description.value = r.description.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      changed();
    };
    const many = list.length > 1;
    const navBtn = (d, ic, title) => h('button.icon-btn.navb', { type: 'button', title, disabled: !list[idx + d], onclick: () => step(d) }, icon(ic));
    const navInfo = h('div.small');
    const nav = many ? h('div.enav', null,
      navBtn(-1, 'back', 'Previous book'),
      h('div.enav-mid', null, navInfo, h('div.mono.small.muted.enav-name', null, Core.baseName(b.p))),
      navBtn(1, 'chevron', 'Next book')) : null;
    const saveBtn = btn('Save', () => finish(), { cls: 'primary', icon: 'check' });
    // update the counts as you type
    function changed() {
      preview(); capture();
      const n = sess.pending.size;
      navInfo.replaceChildren(`${idx + 1} of ${list.length}`, sess.pending.has(b.p) ? h('span.edited', null, ' · edited') : '', n ? h('span.muted', null, ` · ${n} to save`) : '');
      saveBtn.lastChild.textContent = n > 1 ? `Save all ${n}` : 'Save';
      saveBtn.disabled = !n;
    }
    Object.values(F).forEach(e => e.addEventListener('input', changed));
    const bodyEls = [nav,
      h('div.editgrid', null,
        h('div.ecol', null, coverImg, coverPh, fileIn,
          btn('Gallery', () => fileIn.click(), { icon: 'image', cls: 'small' }),
          btn('Find cover', () => coverSearch(values(), c => { cover = c; showCover(); }), { icon: 'search', cls: 'small' })),
        h('div.efields', null,
          field('Title', F.title), field('Author', authorBox), field('Sort author as', F.authorSort),
          h('div.row2.top', null, h('div.grow', null, field('Series', seriesBox)), h('div.idx', null, field('Number', F.seriesIndex))))),
      btn('From file name', () => {
        const got = parseName(settings.parsePattern || '%author% - %title%', b.p);
        if (!got) { toast(`“${Core.baseName(b.p)}” doesn’t match the pattern ${settings.parsePattern || '%author% - %title%'}. Change it in Library settings → Details from file names.`, 'err', 6000); return; }
        if (got.title) F.title.value = got.title;
        if (got.author) { F.author.value = got.author; F.authorSort.value = got.authorsort || surnameFirst(got.author); }
        if (got.series) F.series.value = got.series; if (got.index) F.seriesIndex.value = got.index;
        if (got.year) F.date.value = got.year; if (got.publisher) F.publisher.value = got.publisher; if (got.isbn) F.isbn.value = got.isbn;
        changed(); toast('Filled in from the file name — check and Save', 'ok');
      }, { icon: 'file2tag' }),
      btn('Look up details online', () => lookupSheet(values(), r => { fill(r); if (r.cover && !cover) fetchImage(r.cover).then(c => { cover = c; showCover(); }).catch(() => {}); }), { icon: 'globe' }),
      btn('Goodreads', () => Names.goodreads(F.title.value, F.author.value), { icon: 'globe', cls: 'goodreads' }),
      h('div.row2', null, h('div.grow', null, field('Publisher', F.publisher)), h('div.grow', null, field('Published', F.date))),
      h('div.row2', null, h('div.grow', null, field('ISBN', F.isbn)), h('div.idx', null, field('Language', F.lang))),
      field('Subjects / tags', F.subjects),
      field('Description', F.description),
      h('label.ck', null, renameCk, ' Rename the files to match'), renameL,
      epub ? h('p.muted.small', null, 'Details and cover are saved into the EPUB file, so other apps and calibre see them too. A copy of the previous file is kept.') : h('p.muted.small', null, 'PDF details are kept in Biblio’s library; the PDF file itself is not changed.'),
      many ? h('p.muted.small', null, 'Use ‹ › to move between books. Nothing is written until you press Save.') : null,
      many ? btn(`Set details on all ${list.length} at once…`, async () => { capture(); if (sess.pending.size && !(await settle())) return; sess.closing = true; s.close(); batch(list.map(p => Library.books.get(p)).filter(Boolean)); }, { icon: 'edit', cls: 'small' }) : null
    ];
    const show = p => { const nb = Library.books.get(p); if (nb) edit(nb, sess, s); else toast('That book is no longer in the library', 'err'); };
    const step = d => { const j = idx + d; if (!list[j]) return; capture(); show(list[j]); };
    const finish = async () => { capture(); if (!sess.pending.size) { sess.closing = true; s.close(); return; } if (await saveAll(sess)) { sess.closing = true; s.close(); } else changed(); };
    // unsaved changes: save them, throw them away, or carry on editing. Resolves true when it's fine to go on.
    const settle = async () => {
      const n = sess.pending.size;
      const a = await ask3(n === 1 ? 'Save your changes?' : `Save changes to ${n} books?`, n === 1 ? 'You changed one book in this session.' : `You changed ${n} books in this session.`, n > 1 ? `Save all ${n}` : 'Save');
      if (a === 'cancel') return false;
      if (a === 'save') return saveAll(sess);
      sess.pending.clear(); return true;
    };
    const foot = [
      btn('Delete', async () => {
        if (!(await Library.deleteBook(b))) return;
        sess.pending.delete(b.p); list.splice(idx, 1);
        if (list.length) return show(list[Math.min(idx, list.length - 1)]);
        sess.closing = true; s.close();
      }, { icon: 'trash', cls: 'danger-ghost left' }),
      btn('Cancel', async () => { capture(); if (sess.pending.size && !(await settle())) return; sess.closing = true; s.close(); }),
      saveBtn
    ];
    let s = reuse;
    const onClose = async () => {
      // closed with × or a tap outside: don't lose held changes
      if (sess.closing || !sess.pending.size) return;
      const cur = Library.books.get(list[Math.max(0, list.indexOf(sess.at))]);
      if (!(await settle()) && cur) edit(cur, sess);
    };
    if (s) {
      s.el.querySelector('.sheet-head h2').textContent = 'Edit book details';
      s.body.replaceChildren(...bodyEls.filter(Boolean)); s.body.scrollTop = 0; s.setFoot(foot);
    } else s = sheet('Edit book details', bodyEls.filter(Boolean), foot, { wide: true, onClose: () => onClose() });
    sess.at = b.p;
    // the × button closes straight away, so remember this book's latest changes as they're typed
    changed();
  }


  function ask3(title, msg, saveLabel) {
    return new Promise(res => {
      let done = false;
      const end = v => { done = true; d.close(); res(v); };
      const d = sheet(title, h('p.muted', null, msg), [btn('Don’t save', () => end('discard'), { cls: 'left' }), btn('Keep editing', () => end('cancel')), btn(saveLabel || 'Save', () => end('save'), { cls: 'primary', icon: 'check' })],
        { small: true, onClose: () => { if (!done) res('cancel'); } });
    });
  }

  // ---------------------------------------------------------------- batch edit: the same details into many books
  const BATCH = [
    ['author', 'Author', 'Several authors: separate with &'], ['authorSort', 'Sort author as', 'Surname, First names'], ['series', 'Series', ''],
    ['publisher', 'Publisher', ''], ['date', 'Published', 'YYYY or YYYY-MM-DD'], ['lang', 'Language', 'en'], ['subjects', 'Subjects / tags', 'Comma separated']
  ];
  function batch(books, opts) {
    if (!books.length) { toast('No books to edit'); return; }
    opts = opts || {};
    const untidy = b => !!b.date && normDate(b.date) !== b.date;
    const picked = new Set(books.map(b => b.p));
    const same = k => { const vals = books.map(b => k === 'subjects' ? (b.subjects || []).join(', ') : (b[k] || '')); return vals.every(v => v === vals[0]) ? vals[0] : null; };
    const F = {}, on = {};
    const rows = BATCH.map(([k, label, ph]) => {
      const v = same(k);
      const ck = h('input', { type: 'checkbox' });
      const inp = h('input', { type: 'text', value: v || '', placeholder: v === null ? 'Different in each — leave unticked to keep' : ph, oninput: () => { ck.checked = true; on[k] = true; draw(); } });
      ck.onchange = () => { on[k] = ck.checked; draw(); };
      F[k] = inp;
      // drop-downs of names already in the library: the books being edited and their folders first
      const lib = () => [...Library.books.values()], dirs = new Set(books.map(x => Core.dirName(x.p)));
      const near = x => dirs.has(Core.dirName(x.p));
      const box = k === 'author' ? Names.combo(inp, 'author', () => Names.list('author', lib(), near), () => {
        F.authorSort.value = Names.sortName(Names.split(inp.value)[0], lib()); F.authorSort.dispatchEvent(new Event('input', { bubbles: true }));
      }) : k === 'series' ? Names.combo(inp, 'series', () => { const au = new Set(on.author ? Names.split(F.author.value) : books.flatMap(x => Names.split(x.author))); return Names.list('series', lib(), x => (au.size ? Names.split(x.author).some(a => au.has(a)) : near(x))); }) : inp;
      return h('div.brow' + (box === inp ? '' : '.top'), null, ck, h('label.fld.grow', null, h('span.lbl', null, label), box));
    });
    F.author.addEventListener('change', () => { if (on.author && !on.authorSort) { F.authorSort.value = surnameFirst(F.author.value.split(/\s*&\s*/)[0]); on.authorSort = true; rows[1].querySelector('input[type=checkbox]').checked = true; draw(); } });
    let numMode = 'keep', numFrom = 1;
    let subjMode = 'replace';
    const fromIn = h('input', { type: 'text', inputmode: 'decimal', value: '1', style: { width: '70px' }, oninput: e => { numFrom = parseFloat(e.target.value) || 1; draw(); } });
    const renameCk = h('input', { type: 'checkbox', checked: false, onchange: () => draw() });
    const tidyCk = h('input', { type: 'checkbox', checked: !!opts.tidy, onchange: () => draw() });
    const listEl = h('div.preview.blist');
    const summary = h('div.psum');
    const chosen = () => books.filter(b => picked.has(b.p));
    const plan = () => {
      let n = numFrom;
      return chosen().map(b => {
        const nb = Object.assign({}, b);
        for (const [k] of BATCH) {
          if (!on[k]) continue;
          const v = F[k].value.trim();
          if (k === 'subjects') { const add = v.split(',').map(x => x.trim()).filter(Boolean); nb.subjects = subjMode === 'add' ? [...new Set([...(b.subjects || []), ...add])] : add; }
          else nb[k] = v;
        }
        if (on.date) nb.date = normDate(nb.date);
        else if (tidyCk.checked) nb.date = normDate(b.date);
        if (numMode === 'order') { nb.seriesIndex = n; n += 1; }
        else if (numMode === 'clear') nb.seriesIndex = null;
        return nb;
      });
    };
    const anyChange = () => Object.values(on).some(Boolean) || numMode !== 'keep' || renameCk.checked || tidyCk.checked;
    const draw = () => {
      const pl = plan(), byP = new Map(pl.map(x => [x.p, x]));
      summary.textContent = `${picked.size} of ${books.length} ticked`;
      listEl.replaceChildren(...books.slice(0, 400).map(b => {
        const nb = byP.get(b.p);
        const ck = h('input', { type: 'checkbox', checked: picked.has(b.p), onchange: e => { e.target.checked ? picked.add(b.p) : picked.delete(b.p); draw(); } });
        const after = nb ? [nb.author, nb.series ? nb.series + (nb.seriesIndex != null && nb.seriesIndex !== '' ? ' #' + nb.seriesIndex : '') : '', (on.date || tidyCk.checked) && nb.date !== b.date ? (b.date || '—') + ' → ' + (nb.date || '—') : ''].filter(Boolean).join(' · ') : '';
        return h('label.bbook' + (nb ? '' : '.off'), null, ck, h('div.grow', null, h('div.bt', null, b.title || Core.baseName(b.p)),
          h('div.small.muted', null, nb && anyChange() ? '→ ' + (after || '—') + (renameCk.checked ? '  ·  ' + Core.baseName(targetPath(nb, settings.renamePattern)) : '') : [b.author, b.series ? b.series + (b.seriesIndex ? ' #' + b.seriesIndex : '') : ''].filter(Boolean).join(' · '))));
      }));
      s.setFoot([btn('Cancel', () => s.close()), btn(`Save ${picked.size} book${picked.size === 1 ? '' : 's'}`, apply, { cls: 'primary', icon: 'check', disabled: !picked.size || !anyChange() })]);
    };
    const apply = async () => {
      const pl = plan();
      if (!(await confirmBox('Save changes?', `${pl.length} book${pl.length === 1 ? '' : 's'} will be updated. EPUB details are written into the files (a copy of each previous file is kept); PDF details are kept in Biblio’s library.`, 'Save'))) return;
      s.close();
      const pr = progress('Saving details', pl.length);
      const fails = []; let n = 0;
      for (const nb of pl) {
        if (pr.cancelled) break;
        const b = Library.books.get(nb.p) || nb;
        try {
          if (b.kind === 'epub') {
            const f = {
              title: nb.title || Core.stripExt(Core.baseName(b.p)), authors: String(nb.author || '').split(/\s*&\s*|\s*;\s*/).map(x => x.trim()).filter(Boolean), authorSort: nb.authorSort || '',
              series: on.series || numMode !== 'keep' ? (nb.series || '') : undefined, seriesIndex: nb.seriesIndex != null ? String(nb.seriesIndex) : '',
              publisher: on.publisher ? nb.publisher : undefined, date: on.date || (tidyCk.checked && nb.date !== b.date) ? nb.date : undefined, lang: on.lang ? nb.lang : undefined,
              subjects: on.subjects ? nb.subjects : undefined, description: undefined, isbn: undefined
            };
            const r = await writeEpub(b, f, null);
            nb.size = r.size; nb.mtime = r.mtime;
          } else {
            nb.user = Object.assign({}, b.user || {}, { title: nb.title, author: nb.author, authorSort: nb.authorSort, series: nb.series, seriesIndex: nb.seriesIndex, publisher: nb.publisher, date: nb.date, lang: nb.lang, subjects: nb.subjects });
          }
          await Library.update(nb);
          if (renameCk.checked) { const to = targetPath(nb, settings.renamePattern); if (to !== nb.p) await Library.moveBook(nb, to); }
        } catch (e) { fails.push(`${Core.baseName(b.p)}: ${e.message}`); }
        pr.set(++n);
      }
      pr.done(); Library.render();
      if (fails.length) sheet(`${fails.length} not saved`, [h('div.errlist', null, fails.map(f => h('div.mono.small', null, f)))], [btn('OK', () => UI.topSheet().close(), { cls: 'primary' })], { small: true });
      else toast(`Saved ${n} book${n === 1 ? '' : 's'}`, 'ok');
    };
    const fromRow = h('div.brow.from', { hidden: true }, h('span.small', null, 'Start at'), fromIn, h('span.small.muted', null, 'in the order shown below'));
    const s = sheet(`Set details on ${books.length} books`, [
      h('p.muted.small', null, 'Tick a field to set it in every ticked book. Unticked fields stay as they are in each book. Titles, ISBNs, descriptions and covers are left alone.'),
      rows[0], rows[1], rows[2],
      h('div.fld', null, h('span.lbl', null, 'Number in series'),
        seg([['keep', 'Keep'], ['order', 'Number in order'], ['clear', 'Clear']], numMode, v => { numMode = v; fromRow.hidden = v !== 'order'; draw(); })),
      fromRow,
      rows[3], rows[4], rows[5], rows[6],
      seg([['replace', 'Replace subjects'], ['add', 'Add to existing']], subjMode, v => { subjMode = v; draw(); }),
      h('label.ck', null, tidyCk, ` Tidy publishing dates to ${settings.dateFmt === 'y' ? '2019' : '2019-05-01'} (${books.filter(untidy).length} need it)`),
      h('label.ck', null, renameCk, ' Rename the files to match (' + settings.renamePattern + ')'),
      h('div.sect', null, 'Books ', summary,
        h('span.bsel', null, h('button.chip', { type: 'button', onclick: () => { books.forEach(b => picked.add(b.p)); draw(); } }, 'All'), h('button.chip', { type: 'button', onclick: () => { picked.clear(); draw(); } }, 'None'))),
      listEl
    ], [], { wide: true });
    draw();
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

  // ---------------------------------------------------------------- details from file names
  const PARSE_TOKENS = { author: '(.+?)', authorsort: '(.+?)', title: '(.+?)', series: '(.+?)', index: '(\\d+(?:\\.\\d+)?)', year: '(\\d{4})', publisher: '(.+?)', isbn: '((?:97[89][- ]?)?(?:\\d[- ]?){9}[\\dXx])', ignore: '(?:.*?)' };
  function compile(pattern) {
    const names = [];
    let re = '';
    const parts = pattern.split(/(%[a-z]+%)/);
    parts.forEach(part => {
      const m = /^%([a-z]+)%$/.exec(part);
      if (m && PARSE_TOKENS[m[1]] != null) { if (m[1] !== 'ignore') names.push(m[1]); re += PARSE_TOKENS[m[1]]; }
      else re += part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s*');
    });
    return { re: new RegExp('^' + re + '$', 'i'), names, depth: pattern.split('/').length };
  }
  const tidy = s => String(s).replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
  function parseName(pattern, p) {
    const c = compile(pattern);
    const segs = Core.stripExt(p).split('/');
    const rel = segs.slice(-c.depth).join('/');
    const m = c.re.exec(rel);
    if (!m) return null;
    const out = {};
    c.names.forEach((n, i) => { const v = tidy(m[i + 1] || ''); if (v) out[n] = v; });
    // "Surname, First" in either token is the sort form; "First Surname" is the display form
    const sortForm = v => /^[^,]{1,40},\s*[^,]{1,40}$/.test(v);
    const name = out.author || out.authorsort;
    if (name) {
      if (/^[\d\s._-]+$/.test(name)) return null; // a number where a name should be: not this pattern
      if (sortForm(name)) { out.authorsort = name.replace(/\s*,\s*/, ', '); out.author = name.split(',').map(x => x.trim()).reverse().join(' '); }
      else { out.author = name; out.authorsort = out.authorsort && sortForm(out.authorsort) ? out.authorsort : surnameFirst(name.split(/\s*&\s*/)[0]); }
    }
    if (out.isbn) out.isbn = out.isbn.replace(/[^\dXx]/g, '').toUpperCase();
    return out;
  }

  function fromFilename(books) {
    let pattern = settings.parsePattern || '%author% - %title%';
    let mode = settings.parseMode || 'replace';
    const pin = h('input.mono', { type: 'text', value: pattern, spellcheck: false, autocapitalize: 'off', oninput: ev => { pattern = ev.target.value; draw(); } });
    const list = h('div.preview');
    const summary = h('div.psum');
    let plan = [];
    const label = { author: 'Author', authorsort: 'Sort as', title: 'Title', series: 'Series', index: '#', year: 'Year', publisher: 'Publisher', isbn: 'ISBN' };
    const draw = () => {
      plan = books.map(b => {
        const got = parseName(pattern, b.p);
        if (!got) return { b, got: null };
        const cur = { author: b.author, authorsort: b.authorSort, title: b.title, series: b.series, index: b.seriesIndex != null ? String(b.seriesIndex) : '', year: (String(b.date || '').match(/\d{4}/) || [''])[0], publisher: b.publisher, isbn: b.isbn };
        const ch = {};
        for (const [k, v] of Object.entries(got)) if (mode === 'replace' ? String(cur[k] || '') !== v : !cur[k]) ch[k] = v;
        return { b, got, ch };
      });
      const ok = plan.filter(x => x.got && Object.keys(x.ch).length), miss = plan.filter(x => !x.got);
      summary.textContent = `${ok.length} to update · ${miss.length} don’t match the pattern · ${plan.length - ok.length - miss.length} unchanged`;
      list.replaceChildren(...plan.slice(0, 300).map(x => h('div.pv' + (x.got ? '' : '.dup'), null,
        h('div.old.mono', null, Core.baseName(x.b.p)),
        h('div.new', null, !x.got ? 'Doesn’t match the pattern' : Object.keys(x.ch).length ? Object.entries(x.ch).map(([k, v]) => `${label[k]}: ${v}`).join(' · ') : 'Already matches'))));
      s.setFoot([btn('Cancel', () => s.close()), btn(`Update ${ok.length}`, apply, { cls: 'primary', icon: 'check', disabled: !ok.length })]);
    };
    const apply = async () => {
      settings.parsePattern = pattern; settings.parseMode = mode; saveSettings();
      const go = plan.filter(x => x.got && Object.keys(x.ch).length);
      s.close();
      const pr = progress('Updating details', go.length);
      const fails = []; let n = 0;
      for (const x of go) {
        if (pr.cancelled) break;
        try { await applyDetails(x.b, x.ch); } catch (e) { fails.push(`${Core.baseName(x.b.p)}: ${e.message}`); }
        pr.set(++n);
      }
      pr.done(); Library.render();
      if (fails.length) sheet(`${fails.length} not updated`, [h('div.errlist', null, fails.map(f => h('div.mono.small', null, f)))], [btn('OK', () => UI.topSheet().close(), { cls: 'primary' })], { small: true });
      else toast(`Updated ${n} book${n === 1 ? '' : 's'}`, 'ok');
    };
    const tok = t => h('button.chip.tok', { type: 'button', onclick: () => { const i = pin.selectionStart ?? pin.value.length; pin.value = pin.value.slice(0, i) + `%${t}%` + pin.value.slice(pin.selectionEnd ?? i); pattern = pin.value; pin.focus(); draw(); } }, `%${t}%`);
    const s = sheet('Details from file names', [
      field('File name pattern', pin, 'Match the way your files are named. Use / to read folder names too, and %ignore% to skip a part.'),
      h('div.chips', null, Object.keys(PARSE_TOKENS).map(tok)),
      h('div.chips', null, ['%author% - %title%', '%title% - %author%', '%authorsort% - %title%', '%author% - %series% %index% - %title%', '%author%/%title%', '%author%/%series%/%index% - %title%', '%title% (%year%)'].map(p => h('button.chip', { type: 'button', onclick: () => { pin.value = pattern = p; draw(); } }, p))),
      seg([['replace', 'Replace details'], ['empty', 'Only fill empty fields']], mode, v => { mode = v; draw(); }),
      h('div.sect', null, 'Preview ', summary), list,
      h('p.muted.small', null, 'EPUB details are written into the files (a copy of each previous file is kept); PDF details are kept in Biblio’s library.')
    ], [], { wide: true });
    draw();
  }

  // write a few changed fields into a book
  async function applyDetails(b, ch) {
    const nb = Object.assign({}, b);
    if (ch.title) nb.title = ch.title;
    if (ch.author) nb.author = ch.author;
    if (ch.authorsort) nb.authorSort = ch.authorsort;
    if (ch.series) nb.series = ch.series;
    if (ch.index) nb.seriesIndex = parseFloat(ch.index);
    if (ch.year) nb.date = /\d{4}/.test(String(b.date || '')) ? String(b.date).replace(/\d{4}/, ch.year) : ch.year;
    if (ch.publisher) nb.publisher = ch.publisher;
    if (ch.isbn) nb.isbn = ch.isbn;
    if (b.kind === 'epub') {
      const f = {
        title: nb.title, authors: String(nb.author || '').split(/\s*&\s*|\s*;\s*/).filter(Boolean), authorSort: nb.authorSort || '',
        series: ch.series !== undefined || ch.index !== undefined ? (nb.series || '') : undefined,
        seriesIndex: nb.seriesIndex != null ? String(nb.seriesIndex) : '',
        publisher: ch.publisher, date: ch.year ? nb.date : undefined, isbn: ch.isbn, lang: undefined, description: undefined, subjects: undefined
      };
      const r = await writeEpub(b, f, null);
      nb.size = r.size; nb.mtime = r.mtime;
    } else {
      nb.user = Object.assign({}, b.user || {}, { title: nb.title, author: nb.author, authorSort: nb.authorSort, series: nb.series, seriesIndex: nb.seriesIndex, publisher: nb.publisher, date: nb.date, isbn: nb.isbn });
    }
    await Library.update(nb);
    return nb;
  }

  window.Meta = { edit, batch, normDate, organise, fromFilename, parseName, formatName, targetPath, lookup };
})();
