/* Reading-position sync between devices through the book folder.
 * Each library folder holds "biblio-sync.json" (carried between devices by Google Drive / a sync app).
 * Books are matched by the EPUB's own identifier (or file name + size for PDFs), not by path,
 * so the folder can live in different places on each device. The most recent reading wins. */
(function () {
  'use strict';
  const { toast, settings, DB } = UI;
  const NAME = 'biblio-sync.json';

  const Sync = {
    device: '',
    get on() { return settings.sync !== false; },

    async init() { try { this.device = await Native.call('deviceName'); } catch (e) { this.device = 'Another device'; } },

    // EPUBs: their own identifier. PDFs (and EPUBs without one): a fingerprint of the file's content.
    hasId(b) { return b.kind === 'epub' && b.uid && b.uid.length > 6; },
    keyOf(b) {
      if (this.hasId(b)) return 'id:' + b.uid.trim().toLowerCase();
      if (b.fp) return 'fp:' + b.fp;
      return this.legacyKey(b);
    },
    legacyKey(b) { return 'file:' + Core.baseName(b.p).toLowerCase() + ':' + (b.size || 0); },
    rootOf(p) { return settings.folders.find(f => p.startsWith(f + '/')) || ''; },
    file(root) { return root + '/' + NAME; },

    async read(root) {
      try { const j = JSON.parse(await Native.call('readText', { path: this.file(root) })); return j && j.books ? j : { v: 1, books: {} }; }
      catch (e) { return { v: 1, books: {} }; }
    },

    // newer positions from other devices -> this device. Returns [{p, rec}] that changed.
    async pull(onlyPath) {
      if (!this.on) return [];
      const changed = [];
      for (const root of settings.folders) {
        if (onlyPath && !onlyPath.startsWith(root + '/')) continue;
        const data = await this.read(root);
        for (const b of Library.books.values()) {
          if (!b.p.startsWith(root + '/') || (onlyPath && b.p !== onlyPath)) continue;
          const rec = data.books[this.keyOf(b)] || data.books[this.legacyKey(b)];
          if (!rec || !rec.t) continue;
          const local = Library.pos.get(b.p);
          if (rec.reset) {   // progress was reset (here or elsewhere): forget any older position
            if (local && (local.t || 0) < rec.t) { await DB.del('pos', b.p); Library.pos.delete(b.p); changed.push({ p: b.p, rec: null }); }
            continue;
          }
          if (local && local.t >= rec.t - 500) continue;
          const merged = Object.assign({}, local || {}, { pos: rec.pos, pct: rec.pct, t: rec.t, chapter: rec.chapter || '', marks: rec.marks || [], finished: rec.finished || null, from: rec.dev || '' });
          await DB.put('pos', merged, b.p);
          Library.pos.set(b.p, merged);
          changed.push({ p: b.p, rec: merged });
        }
      }
      return changed;
    },

    // this device's position for one book -> the sync file (only if it is newer than what is there)
    async push(p) {
      if (!this.on) return;
      const b = Library.books.get(p), rec = Library.pos.get(p), root = this.rootOf(p);
      if (!b || !rec || !root) return;
      const key = this.keyOf(b);
      const data = await this.read(root);
      const cur = data.books[key];
      if (cur && cur.t >= rec.t) return;
      if (key !== this.legacyKey(b)) delete data.books[this.legacyKey(b)];
      data.books[key] = { title: b.title, pos: rec.pos || null, pct: rec.pct || 0, t: rec.t || Date.now(), chapter: rec.chapter || '', marks: rec.marks || [], finished: rec.finished || null, dev: this.device };
      data.v = 1; data.updated = Date.now();
      try { await Native.call('writeText', { path: this.file(root), text: JSON.stringify(data) }); } catch (e) { /* folder not writable: ignore */ }
    },
    // record a reset so other devices (and this one, after a restart) don't bring the old place back
    async reset(p) {
      clearTimeout(this._t);
      if (!this.on) return;
      const b = Library.books.get(p), root = this.rootOf(p);
      if (!b || !root) return;
      const data = await this.read(root);
      data.books[this.keyOf(b)] = { title: b.title, reset: true, pos: null, pct: 0, t: Date.now(), marks: [], dev: this.device };
      if (this.keyOf(b) !== this.legacyKey(b)) delete data.books[this.legacyKey(b)];
      data.v = 1; data.updated = Date.now();
      try { await Native.call('writeText', { path: this.file(root), text: JSON.stringify(data) }); } catch (e) { /* folder not writable */ }
    },
    pushSoon(p) { clearTimeout(this._t); this._t = setTimeout(() => this.push(p), 4000); },
    async flush(p) { clearTimeout(this._t); if (p) await this.push(p); },

    // after a library scan: fill in identifiers for books scanned before sync existed, then pull
    async afterScan() {
      if (!this.on) return;
      const need = [...Library.books.values()].filter(b => b.kind === 'epub' && b.uid == null && !b.err);
      for (const b of need) { try { b.uid = (await Epub.meta(b.p)).uid || ''; await DB.put('books', b); } catch (e) { b.uid = ''; } }
      // fingerprints for PDFs and identifier-less EPUBs (recomputed when a file changes)
      for (const b of Library.books.values()) {
        if (this.hasId(b) || (b.fp && b.fpFor === `${b.size}:${b.mtime}`)) continue;
        try { b.fp = await Native.call('fingerprint', { path: b.p }); b.fpFor = `${b.size}:${b.mtime}`; await DB.put('books', b); } catch (e) { /* unreadable: keep old key */ }
      }
      const ch = await this.pull();
      if (ch.length) {
        Library.render();
        const got = ch.filter(c => c.rec);
        if (got.length) toast(`Reading positions updated from ${got[0].rec.from || 'your other device'}${got.length > 1 ? ` (${got.length} books)` : ''}`, 'ok', 3500);
      }
    }
  };

  window.Sync = Sync;
})();
