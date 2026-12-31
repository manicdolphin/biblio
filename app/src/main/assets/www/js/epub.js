/* EPUB package reading: container, OPF metadata, spine, manifest, table of contents. Files are fetched
 * from /fs/book/<id>/<path inside the zip>, so the reader can load chapters with working relative links. */
(function () {
  'use strict';

  function b64url(s) {
    const b = new TextEncoder().encode(s);
    let bin = '';
    for (let i = 0; i < b.length; i += 0x8000) bin += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  const encPath = p => p.split('/').map(encodeURIComponent).join('/');
  const url = (book, entry) => `/fs/book/${b64url(book)}/${encPath(entry)}`;

  // resolve href (may contain ../ and #frag) against a directory inside the zip
  function resolve(base, href) {
    let h = href.split('#')[0];
    try { h = decodeURIComponent(h); } catch (e) { /* keep */ }
    if (/^[a-z]+:/i.test(h)) return h;
    const parts = (h.startsWith('/') ? [] : base.split('/').filter(Boolean)).concat(h.split('/'));
    const out = [];
    for (const p of parts) { if (p === '..') out.pop(); else if (p && p !== '.') out.push(p); }
    return out.join('/');
  }
  const dirOf = p => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
  const frag = href => (href.includes('#') ? href.slice(href.indexOf('#') + 1) : '');

  async function fetchText(book, entry) {
    const r = await fetch(url(book, entry));
    if (!r.ok) throw new Error(`Missing ${entry} in book`);
    return r.text();
  }
  function parseXml(text, type) {
    let d = new DOMParser().parseFromString(text, type || 'application/xml');
    if (d.getElementsByTagName('parsererror').length) d = new DOMParser().parseFromString(text, 'text/html');
    return d;
  }
  // namespace-agnostic element lookup (dc:title, opf:meta ...)
  const all = (root, local) => Array.from(root.getElementsByTagName('*')).filter(e => (e.localName || e.nodeName).toLowerCase() === local.toLowerCase());
  const first = (root, local) => all(root, local)[0] || null;
  const txt = e => (e ? e.textContent.replace(/\s+/g, ' ').trim() : '');

  const CONTAINER = opfPath => `<?xml version="1.0" encoding="UTF-8"?>\n<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">\n  <rootfiles>\n    <rootfile full-path="${opfPath.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}" media-type="application/oebps-package+xml"/>\n  </rootfiles>\n</container>\n`;

  // where the package file is: container.xml says so; if it is missing or wrong, find the .opf ourselves
  async function opfOf(book) {
    let opfPath = '', problem = '';
    try {
      const cont = parseXml(await fetchText(book, 'META-INF/container.xml'));
      const rf = all(cont, 'rootfile').find(r => /\.opf$/i.test(r.getAttribute('full-path') || '')) || first(cont, 'rootfile');
      opfPath = rf ? rf.getAttribute('full-path') || '' : '';
      if (!opfPath) problem = 'container.xml does not name the package file';
    } catch (e) { problem = 'container.xml is missing'; }
    let opf = null;
    if (opfPath) { try { opf = parseXml(await fetchText(book, opfPath)); if (!first(opf, 'package') && !first(opf, 'metadata')) opf = null; } catch (e) { opf = null; } if (!opf) problem = problem || `container.xml points to ${opfPath}, which is missing`; }
    if (!opf) {
      const list = await entries(book);
      const cands = list.filter(n => /\.opf$/i.test(n)).sort((a, b) => a.split('/').length - b.split('/').length || a.length - b.length);
      if (!cands.length) throw new Error('Not a valid EPUB: no package (.opf) file inside');
      opfPath = cands[0];
      opf = parseXml(await fetchText(book, opfPath));
    }
    return { opf, opfPath, base: dirOf(opfPath), problem };
  }
  // why a book can't be opened, by the status the file server answers with
  const WHY = {
    404: 'it isn’t where Biblio last saw it. It may have been renamed, moved or deleted',
    422: 'the file is empty. It may not have finished copying or saving',
    415: 'the file is damaged, or isn’t really an EPUB'
  };
  const zipInfo = path => fetch('/fs/zipinfo?p=' + encodeURIComponent(path));
  async function isGone(path) { try { return (await zipInfo(path)).status === 404; } catch (e) { return false; } }
  async function entries(book) {
    const r = await zipInfo(book);
    if (!r.ok) throw new Error(WHY[r.status] || 'the file could not be read');
    const info = await r.text();
    return info.split('\n').map(l => l.slice(0, l.lastIndexOf('\t'))).filter(Boolean);
  }
  // write a correct container.xml (and mimetype) into the file so every reader can open it
  async function repair(book) {
    const { opfPath } = await opfOf(book);
    return Native.call('epubWrite', { path: book, files: [{ name: 'META-INF/container.xml', text: CONTAINER(opfPath) }] });
  }

  function metadata(opf, base) {
    const md = first(opf, 'metadata') || opf;
    const metas = all(md, 'meta');
    const byProp = (prop, refines) => metas.filter(m => m.getAttribute('property') === prop && (!refines || m.getAttribute('refines') === '#' + refines));
    const named = n => { const m = metas.find(x => x.getAttribute('name') === n); return m ? m.getAttribute('content') || '' : ''; };
    // authors: dc:creator with role aut (or no role)
    const creators = all(md, 'creator');
    const isAuthor = c => {
      const role = c.getAttribute('opf:role') || c.getAttribute('role') || (c.id && byProp('role', c.id)[0] ? txt(byProp('role', c.id)[0]) : '');
      return !role || role === 'aut';
    };
    const authors = creators.filter(isAuthor).map(txt).filter(Boolean);
    const sortOf = c => c.getAttribute('opf:file-as') || c.getAttribute('file-as') || (c.id && byProp('file-as', c.id)[0] ? txt(byProp('file-as', c.id)[0]) : '');
    const firstAuthor = creators.find(isAuthor);
    let series = named('calibre:series'), seriesIndex = named('calibre:series_index');
    if (!series) {
      const coll = byProp('belongs-to-collection')[0];
      if (coll) { series = txt(coll); const pos = coll.id && byProp('group-position', coll.id)[0]; if (pos) seriesIndex = txt(pos); }
    }
    const desc = txt(first(md, 'description'));
    const subjects = all(md, 'subject').map(txt).filter(Boolean);
    const ids = all(md, 'identifier');
    const isbnEl = ids.find(e => /isbn/i.test((e.getAttribute('opf:scheme') || e.getAttribute('scheme') || '') + ' ' + e.textContent)) || ids.find(e => /^(97[89])?\d{9}[\dX]$/i.test(txt(e).replace(/[-\s]/g, '')));
    const uidName = opf.documentElement && opf.documentElement.getAttribute('unique-identifier');
    const uidEl = ids.find(e => uidName && e.getAttribute('id') === uidName) || ids[0];
    const uid = uidEl ? txt(uidEl) : '';
    const isbn = isbnEl ? txt(isbnEl).replace(/^urn:isbn:/i, '').replace(/^isbn:?/i, '').trim() : '';
    return {
      title: txt(first(md, 'title')),
      authors, author: authors.join(', '),
      authorSort: firstAuthor ? sortOf(firstAuthor) : '',
      lang: txt(first(md, 'language')),
      publisher: txt(first(md, 'publisher')),
      date: txt(first(md, 'date')),
      description: desc.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
      series, seriesIndex: seriesIndex ? parseFloat(seriesIndex) : null,
      subjects, isbn, uid
    };
  }

  function manifest(opf, base) {
    const items = {};
    for (const it of all(opf, 'item')) {
      const href = it.getAttribute('href');
      if (!href) continue;
      items[it.getAttribute('id')] = { id: it.getAttribute('id'), href: resolve(base, href), type: it.getAttribute('media-type') || '', props: (it.getAttribute('properties') || '').split(/\s+/) };
    }
    return items;
  }

  function coverOf(opf, items) {
    const list = Object.values(items);
    let c = list.find(i => i.props.includes('cover-image'));
    if (!c) {
      const m = all(opf, 'meta').find(x => x.getAttribute('name') === 'cover');
      if (m && items[m.getAttribute('content')]) c = items[m.getAttribute('content')];
    }
    if (!c) c = list.find(i => /^image\//.test(i.type) && /cover/i.test(i.id + ' ' + i.href));
    return c && /^image\//.test(c.type) ? c.href : '';
  }

  // quick read for the library: metadata + cover path
  async function meta(book) {
    const { opf, base, opfPath, problem } = await opfOf(book);
    const md = metadata(opf, base);
    md.problem = problem;
    const items = manifest(opf, base);
    md.cover = coverOf(opf, items);
    md.opfPath = opfPath; md.base = base;
    return md;
  }

  // full open for reading
  async function open(book) {
    const { opf, opfPath, base } = await opfOf(book);
    const md = metadata(opf, base);
    const items = manifest(opf, base);
    const spineEl = first(opf, 'spine');
    const spine = [];
    for (const ref of all(opf, 'itemref')) {
      const it = items[ref.getAttribute('idref')];
      if (!it) continue;
      if (!/html|xml/i.test(it.type) && !/\.x?html?$/i.test(it.href)) continue;
      spine.push({ href: it.href, id: it.id, linear: ref.getAttribute('linear') !== 'no', size: 1 });
    }
    if (!spine.length) throw new Error('This EPUB has no readable chapters');
    // chapter sizes (for progress through the whole book)
    try {
      const info = await (await fetch('/fs/zipinfo?p=' + encodeURIComponent(book))).text();
      const sizes = {};
      info.split('\n').forEach(l => { const t = l.lastIndexOf('\t'); if (t > 0) sizes[l.slice(0, t)] = +l.slice(t + 1); });
      spine.forEach(s => (s.size = Math.max(1, sizes[s.href] || 1)));
    } catch (e) { /* equal weights */ }
    let cum = 0;
    spine.forEach(s => { s.start = cum; cum += s.size; });
    const total = cum;
    // table of contents: EPUB 3 nav, else NCX
    let toc = [];
    const nav = Object.values(items).find(i => i.props.includes('nav'));
    if (nav) {
      try {
        const d = parseXml(await fetchText(book, nav.href), 'application/xhtml+xml');
        const navs = all(d, 'nav');
        const tocNav = navs.find(n => (n.getAttribute('epub:type') || n.getAttributeNS('http://www.idpf.org/2007/ops', 'type') || '').includes('toc')) || navs[0];
        const walk = (ol, depth) => {
          for (const li of Array.from(ol.children).filter(e => e.localName === 'li')) {
            const a = Array.from(li.children).find(e => e.localName === 'a' || e.localName === 'span');
            if (a) toc.push({ label: txt(a), href: a.getAttribute('href') ? resolve(dirOf(nav.href), a.getAttribute('href')) : '', frag: frag(a.getAttribute('href') || ''), depth });
            const sub = Array.from(li.children).find(e => e.localName === 'ol');
            if (sub) walk(sub, depth + 1);
          }
        };
        const ol = tocNav && all(tocNav, 'ol')[0];
        if (ol) walk(ol, 0);
      } catch (e) { toc = []; }
    }
    if (!toc.length) {
      const ncxId = spineEl && spineEl.getAttribute('toc');
      const ncx = (ncxId && items[ncxId]) || Object.values(items).find(i => /ncx/.test(i.type));
      if (ncx) {
        try {
          const d = parseXml(await fetchText(book, ncx.href));
          const walk = (el, depth) => {
            for (const np of Array.from(el.children).filter(e => e.localName === 'navPoint')) {
              const lab = first(np, 'text'), c = Array.from(np.children).find(e => e.localName === 'content');
              const src = c ? c.getAttribute('src') : '';
              toc.push({ label: txt(lab), href: src ? resolve(dirOf(ncx.href), src) : '', frag: frag(src), depth });
              walk(np, depth + 1);
            }
          };
          const map = first(d, 'navMap');
          if (map) walk(map, 0);
        } catch (e) { toc = []; }
      }
    }
    toc.forEach(t => { t.s = spine.findIndex(s => s.href === t.href); });
    toc = toc.filter(t => t.label);
    return Object.assign(md, { path: book, kind: 'epub', opfPath, base, items, spine, total, toc, cover: coverOf(opf, items), url: entry => url(book, entry) });
  }

  window.Epub = { isGone, WHY, open, meta, url, resolve, dirOf, b64url, opfOf, all, first, fetchText, repair, CONTAINER };
})();
