#!/usr/bin/env node
/* Desktop test harness for Biblio: serves the web UI and emulates the Android bridge.
 * EPUB entries are read with a small zip reader; PDFs are rendered with poppler (pdftoppm / pdftotext / pdfinfo).
 *   node tools/dev-server.js <books folder> [port]
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(process.argv[2] || '.');
const PORT = +(process.argv[3] || 8780);
const WWW = path.join(__dirname, '..', 'app', 'src', 'main', 'assets', 'www');
let launch = process.env.LAUNCH || '';

// ---------------------------------------------------------------- zip
const zipCache = new Map();
function zipIndex(file) {
  const st = fs.statSync(file);
  const c = zipCache.get(file);
  if (c && c.mtime === st.mtimeMs) return c;
  const buf = fs.readFileSync(file);
  let eocd = buf.length - 22;
  while (eocd >= 0 && buf.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  if (eocd < 0) throw new Error('not a zip');
  const n = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let i = 0; i < n; i++) {
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24);
    const nl = buf.readUInt16LE(p + 28), xl = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32), off = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nl).toString('utf8');
    entries.set(name, { method, csize, usize, off });
    p += 46 + nl + xl + cl;
  }
  const z = { mtime: st.mtimeMs, buf, entries };
  zipCache.set(file, z);
  return z;
}
function zipRead(file, name) {
  const z = zipIndex(file);
  let e = z.entries.get(name);
  if (!e) for (const [k, v] of z.entries) if (k.toLowerCase() === name.toLowerCase()) e = v;
  if (!e) return null;
  const b = z.buf, o = e.off;
  const start = o + 30 + b.readUInt16LE(o + 26) + b.readUInt16LE(o + 28);
  const data = b.slice(start, start + e.csize);
  return e.method === 0 ? data : zlib.inflateRawSync(data);
}
const MIME = { xhtml: 'application/xhtml+xml', html: 'text/html', htm: 'text/html', css: 'text/css', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', svg: 'image/svg+xml', xml: 'application/xml', opf: 'application/xml', ncx: 'application/xml', js: 'text/javascript', ttf: 'font/ttf', otf: 'font/otf', woff: 'font/woff', woff2: 'font/woff2', json: 'application/json', pdf: 'application/pdf', epub: 'application/epub+zip' };
const mimeOf = n => MIME[(n.split('.').pop() || '').toLowerCase()] || 'application/octet-stream';

const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = b => { let c = 0xFFFFFFFF; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
// write a zip: entries [{name, data, stored}]
function zipWrite(file, entries) {
  const parts = [], central = []; let off = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8'), data = e.stored ? e.data : zlib.deflateRawSync(e.data), crc = crc32(e.data);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(e.stored ? 0 : 8, 8); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(e.data.length, 22); lh.writeUInt16LE(name.length, 26);
    parts.push(lh, name, data);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(e.stored ? 0 : 8, 10); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(e.data.length, 24); ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(off, 42);
    central.push(ch, name);
    off += 30 + name.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  fs.writeFileSync(file, Buffer.concat([...parts, cd, end]));
}
// a tiny solid-colour PNG for fake cover downloads
function png(w, h, rgb) {
  const raw = Buffer.alloc((w * 3 + 1) * h); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = y * (w * 3 + 1) + 1 + x * 3; raw[o] = rgb[0]; raw[o + 1] = rgb[1]; raw[o + 2] = rgb[2]; }
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc32(td)); return Buffer.concat([l, td, c]); };
  const ih = Buffer.alloc(13); ih.writeUInt32BE(w, 0); ih.writeUInt32BE(h, 4); ih[8] = 8; ih[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ih), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// ---------------------------------------------------------------- pdf (poppler)
const pdfCache = new Map();
function pdfInfo(file) {
  if (pdfCache.has(file)) return pdfCache.get(file);
  const out = execFileSync('pdfinfo', ['-f', '1', '-l', '100000', file]).toString();
  const pages = +(/Pages:\s+(\d+)/.exec(out) || [0, 0])[1];
  const sizes = [];
  for (const m of out.matchAll(/Page\s+\d+ size:\s+([\d.]+) x ([\d.]+)/g)) sizes.push([Math.round(+m[1]), Math.round(+m[2])]);
  const title = ((/Title:\s+(.*)/.exec(out) || [0, ''])[1] || '').trim();
  const r = { pages, sizes, title, text: true };
  pdfCache.set(file, r);
  return r;
}
const pageText = (file, i) => execFileSync('pdftotext', ['-f', String(i + 1), '-l', String(i + 1), '-layout', file, '-']).toString();

// ---------------------------------------------------------------- bridge
const methods = {
  hasAccess: () => true,
  requestAccess: () => true,
  roots: () => [{ name: 'Test books', path: ROOT }],
  listDir: ({ path: d }) => {
    const ents = fs.readdirSync(d, { withFileTypes: true });
    return { dirs: ents.filter(e => e.isDirectory()).map(e => e.name), books: ents.filter(e => e.isFile() && /\.(epub|pdf)$/i.test(e.name)).map(e => { const s = fs.statSync(path.join(d, e.name)); return [e.name, s.size, Math.floor(s.mtimeMs)]; }) };
  },
  scanBooks: ({ folders, skipHidden }) => {
    const out = [], seen = new Set();
    const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (skipHidden && e.name.startsWith('.')) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (e.name !== '.BiblioBin') walk(p); } else if (/\.(epub|pdf)$/i.test(e.name) && !seen.has(p)) { seen.add(p); const s = fs.statSync(p); out.push([p, s.size, Math.floor(s.mtimeMs)]); }
    } };
    folders.forEach(f => { try { walk(f); } catch (e) { /* missing */ } });
    return out;
  },
  exists: ({ paths }) => paths.map(p => fs.existsSync(p)),
  launchPath: () => { const p = launch; launch = ''; return p; },
  http: ({ url, binary }) => {
    // offline stand-ins for the online services
    if (binary) return { status: 200, type: 'image/png', b64: png(400, 600, /openlibrary/.test(url) ? [200, 120, 40] : [40, 120, 200]).toString('base64') };
    if (/googleapis\.com\/books/.test(url)) return { status: 200, text: JSON.stringify({ items: [{ volumeInfo: { title: 'The River Fox', subtitle: 'A Novel', authors: ['Anna Whitfield'], publisher: 'Riverside Books', publishedDate: '2018-03-02', language: 'en', description: '<p>A fox, a <b>river</b> and a long summer.</p>', categories: ['Fiction', 'Nature'], industryIdentifiers: [{ type: 'ISBN_13', identifier: '9780000000017' }], imageLinks: { thumbnail: 'http://books.google.com/books/content?id=x&printsec=frontcover&img=1&zoom=1&edge=curl' } } }] }) };
    if (/openlibrary\.org\/search/.test(url)) return { status: 200, text: JSON.stringify({ docs: [{ title: 'The River Fox', author_name: ['Anna Whitfield'], publisher: ['Old Press'], first_publish_year: 2017, isbn: ['9780000000024'], cover_i: 12345, subject: ['Foxes', 'Rivers'] }] }) };
    const m = /entries\/en\/([^/?]+)/.exec(url);
    if (m) return { status: 200, text: JSON.stringify([{ word: decodeURIComponent(m[1]), phonetic: '/ˈtɛst/', meanings: [{ partOfSpeech: 'noun', definitions: [{ definition: `A test definition for “${decodeURIComponent(m[1])}”.`, example: 'This is an example sentence.' }], synonyms: ['trial', 'check'] }] }]) };
    return { status: 404, text: '' };
  },
  openUrl: ({ url }) => { console.log('[openUrl]', url); return true; },
  processText: ({ text }) => { console.log('[processText]', text); return true; },
  share: ({ text }) => { console.log('[share]', text); return true; },
  immersive: () => true, keepAwake: () => true, volumeKeys: () => true, brightness: () => true,
  pdfInfo: ({ path: p }) => pdfInfo(p),
  delete: ({ path: p }) => { if (fs.existsSync(p)) fs.unlinkSync(p); return true; },
  fingerprint: ({ path: p }) => {
    const crypto = require('crypto'), fd = fs.openSync(p, 'r'), len = fs.fstatSync(fd).size, n = 65536, h = crypto.createHash('sha1');
    h.update(String(len));
    for (const start of [0, Math.max(0, Math.floor(len / 2) - n / 2), Math.max(0, len - n)]) { const size = Math.min(n, len - start); if (size <= 0) continue; const b = Buffer.alloc(size); fs.readSync(fd, b, 0, size, start); h.update(b); }
    fs.closeSync(fd); return h.digest('hex').slice(0, 24);
  },
  deviceName: () => process.env.DEVICE || 'Test device',
  readText: ({ path: p }) => fs.readFileSync(p, 'utf8'),
  writeText: ({ path: p, text }) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return true; },
  move: ({ from, to }) => { if (fs.existsSync(to) && from.toLowerCase() !== to.toLowerCase()) throw new Error(path.basename(to) + ' already exists'); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.renameSync(from, to); const st = fs.statSync(to); return { size: st.size, mtime: Math.floor(st.mtimeMs) }; },
  mkdirs: ({ path: d }) => { if (fs.existsSync(d) && !fs.statSync(d).isDirectory()) throw new Error(`A file called “${path.basename(d)}” is already there`); fs.mkdirSync(d, { recursive: true }); return true; },
  rmdirIfEmpty: ({ path: d, stopAt }) => { while (d && d !== stopAt && d.startsWith(stopAt) && fs.existsSync(d) && !fs.readdirSync(d).length) { fs.rmdirSync(d); d = path.dirname(d); } return true; },
  epubWrite: ({ path: p, files }) => {
    const repl = new Map(files.map(f => [f.name, f.b64 != null ? Buffer.from(f.b64, 'base64') : Buffer.from(f.text, 'utf8')]));
    const z = zipIndex(p);
    const out = [{ name: 'mimetype', data: zipRead(p, 'mimetype') || Buffer.from('application/epub+zip'), stored: true }];
    for (const name of z.entries.keys()) { if (name === 'mimetype' || name.endsWith('/')) continue; out.push({ name, data: repl.has(name) ? repl.get(name) : zipRead(p, name) }); repl.delete(name); }
    for (const [name, data] of repl) out.push({ name, data });
    fs.copyFileSync(p, p + '.bak');
    zipWrite(p, out);
    zipCache.delete(p);
    const st = fs.statSync(p); return { size: st.size, mtime: Math.floor(st.mtimeMs) };
  },
  pdfText: ({ path: p, page }) => pageText(p, page),
  pdfSearch: ({ path: p, q, max }) => {
    const info = pdfInfo(p), out = [], needle = q.toLowerCase();
    for (let i = 0; i < info.pages && out.length < (max || 500); i++) {
      const t = pageText(p, i).replace(/\s+/g, ' ');
      let k = t.toLowerCase().indexOf(needle);
      while (k >= 0 && out.length < (max || 500)) { out.push({ page: i, rects: [], before: t.slice(Math.max(0, k - 60), k), match: t.substr(k, q.length), after: t.slice(k + q.length, k + q.length + 60) }); k = t.toLowerCase().indexOf(needle, k + 1); }
    }
    return out;
  },
  ttsInit: () => ({ voices: [{ name: 'en-gb-x-test-local', lang: 'en-GB', label: 'English (United Kingdom)', quality: 400, network: false, installed: true }], voice: '' }),
  ttsStop: () => true, ttsIdle: () => true
};

function send(res, code, type, body, extra) { res.writeHead(code, Object.assign({ 'content-type': type, 'cache-control': 'no-store' }, extra || {})); res.end(body); }

http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  try {
    if (u.pathname === '/dev/invoke' && req.method === 'POST') {
      let body = '';
      req.on('data', c => (body += c));
      req.on('end', () => {
        try { const { method, args } = JSON.parse(body); if (!methods[method]) throw new Error('Unknown method ' + method); send(res, 200, 'application/json', JSON.stringify({ ok: true, r: methods[method](args || {}) })); }
        catch (e) { send(res, 200, 'application/json', JSON.stringify({ ok: false, err: e.message })); }
      });
      return;
    }
    if (u.pathname.startsWith('/fs/book/')) {
      const rest = u.pathname.slice(9), i = rest.indexOf('/');
      const book = Buffer.from(rest.slice(0, i).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
      const name = decodeURIComponent(rest.slice(i + 1));
      const data = zipRead(book, name);
      return data ? send(res, 200, mimeOf(name), data) : send(res, 404, 'text/plain', 'not in book: ' + name);
    }
    if (u.pathname === '/fs/zipinfo') {
      const zf = u.searchParams.get('p');
      if (!fs.existsSync(zf)) return send(res, 404, 'text/plain', 'missing');
      if (!fs.statSync(zf).size) return send(res, 422, 'text/plain', 'empty');
      let z; try { z = zipIndex(zf); } catch (e) { return send(res, 415, 'text/plain', 'damaged'); }
      return send(res, 200, 'text/plain', [...z.entries].map(([k, v]) => `${k}\t${v.usize}`).join('\n'));
    }
    if (u.pathname === '/fs/pdfpage') {
      const p = u.searchParams.get('p'), i = +u.searchParams.get('i'), w = Math.min(3600, +(u.searchParams.get('w') || 1000));
      const jpg = execFileSync('pdftoppm', ['-f', String(i + 1), '-l', String(i + 1), '-scale-to-x', String(Math.round(w)), '-scale-to-y', '-1', '-jpeg', '-jpegopt', 'quality=88', p], { maxBuffer: 1 << 28 });
      return send(res, 200, 'image/jpeg', jpg, { 'cache-control': 'max-age=600' });
    }
    if (u.pathname === '/fs/raw') { const p = u.searchParams.get('p'); return send(res, 200, mimeOf(p), fs.readFileSync(p)); }
    if (u.pathname === '/' || u.pathname === '/index.html') { res.writeHead(302, { location: '/assets/www/index.html' }); return res.end(); }
    if (u.pathname.startsWith('/assets/www/')) {
      const f = path.join(WWW, decodeURIComponent(u.pathname.slice(12)));
      if (!f.startsWith(WWW) || !fs.existsSync(f)) return send(res, 404, 'text/plain', 'not found');
      return send(res, 200, mimeOf(f), fs.readFileSync(f));
    }
    send(res, 404, 'text/plain', 'not found');
  } catch (e) { send(res, 500, 'text/plain', String(e && e.stack || e)); }
}).listen(PORT, () => console.log(`Biblio dev: http://localhost:${PORT}/assets/www/index.html  (books: ${ROOT})`));
