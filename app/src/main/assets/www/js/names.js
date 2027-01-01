/* Lists of the author and series names already in the library: the filters above the books, and the drop-downs in the details editors. */
(function () {
  'use strict';
  const { h, icon, sheet } = UI;
  const coll = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  const NONE = '\u0000'; // "no author" / "not in a series"
  // Scanned books list their authors as "Stephen King, Peter Straub", edited ones with "&". A comma can also be
  // "Le Guin, Ursula K." or "King, Jr.", so it only separates people when every part looks like a whole name.
  function split(s) {
    return String(s || '').split(/\s*&\s*|\s*;\s*/).flatMap(x => {
      const c = x.split(/\s*,\s*/).map(y => y.trim()).filter(Boolean);
      return c.length > 1 && c.every(y => /\s/.test(y) && !/\s\p{L}\.?$/u.test(y)) ? c : [x.trim()];
    }).filter(Boolean);
  }
  const surnameFirst = n => { const p = String(n || '').trim().split(/\s+/); return p.length > 1 ? `${p[p.length - 1]}, ${p.slice(0, -1).join(' ')}` : (p[0] || ''); };
  const bare = s => String(s).replace(/^(the|a|an)\s+/i, '');
  const of = (b, kind) => (kind === 'author' ? (b.author && b.author === b.authorSort ? [b.author.trim()] : split(b.author)) : [String(b.series || '').trim()].filter(Boolean));
  const plainText = s => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

  // [{name, n, near}] in name order (surname for authors); near(book) marks the ones to put first
  function list(kind, books, near) {
    const m = new Map();
    for (const b of books) for (const name of of(b, kind)) {
      const x = m.get(name) || { name, n: 0, near: false };
      x.n++; if (near && !x.near && near(b)) x.near = true;
      m.set(name, x);
    }
    const key = kind === 'author' ? surnameFirst : bare;
    return [...m.values()].sort((a, b) => (b.near - a.near) || coll.compare(key(a.name), key(b.name)));
  }
  const has = (b, kind, name) => (name === NONE ? !of(b, kind).length : of(b, kind).includes(name));

  // how this author is filed elsewhere in the library, or surname first
  function sortName(author, books) {
    const m = new Map();
    for (const b of books) if (b.authorSort && split(b.author)[0] === author) m.set(b.authorSort, (m.get(b.authorSort) || 0) + 1);
    return m.size ? [...m].sort((a, b) => b[1] - a[1])[0][0] : surnameFirst(author);
  }
  function nextNumber(series, books, skip) {
    const n = books.filter(b => b.p !== skip && b.series === series && b.seriesIndex != null && b.seriesIndex !== '' && !isNaN(b.seriesIndex)).map(b => Number(b.seriesIndex));
    return n.length ? Math.floor(Math.max(...n)) + 1 : null;
  }

  // filter: a sheet with a search box and every name
  function choose(kind, items, none, current, done) {
    const many = kind === 'author' ? 'authors' : 'series';
    const q = h('input', { type: 'search', placeholder: `Find ${kind === 'author' ? 'an author' : 'a series'}`, 'aria-label': `Find ${kind === 'author' ? 'an author' : 'a series'}` });
    const box = h('div.namelist');
    const row = (label, n, val) => h('button.namerow' + (val === current ? '.on' : ''), { type: 'button', onclick: () => { s.close(); done(val); } }, h('span', null, label), n == null ? null : h('span.n', null, String(n)));
    const draw = () => {
      const t = plainText(q.value.trim()), hit = items.filter(x => !t || plainText(x.name).includes(t));
      box.replaceChildren(t ? null : row(`All ${many}`, null, ''), hit.map(x => row(x.name, x.n, x.name)),
        !t && none ? row(kind === 'author' ? 'No author given' : 'Not in a series', none, NONE) : null,
        t && !hit.length ? h('p.muted', null, `Nothing matches “${q.value.trim()}”.`) : null);
    };
    q.addEventListener('input', draw); draw();
    const s = sheet(kind === 'author' ? 'Author' : 'Series', [items.length > 8 ? q : null, box], null, { small: true });
  }

  // details editors: a text box with a drop-down of known names. Typing narrows it; anything can still be typed.
  function combo(input, kind, getItems, picked) {
    const box = h('div.combo-list', { hidden: true });
    const arrow = h('button.combo-arrow', { type: 'button', title: kind === 'author' ? 'Authors in your library' : 'Series in your library', 'aria-expanded': 'false' }, icon('down'));
    const wrap = h('div.combo', null, input, arrow, box);
    input.setAttribute('autocomplete', 'off');
    // with several authors, only the one being typed (after the last &)
    const parts = () => { const v = input.value, i = kind === 'author' ? Math.max(v.lastIndexOf('&'), v.lastIndexOf(';')) + 1 : 0; return [v.slice(0, i), v.slice(i).trim()]; };
    const outside = e => { if (!document.contains(wrap) || !wrap.contains(e.target)) show(false); };
    function show(on) {
      box.hidden = !on; arrow.setAttribute('aria-expanded', String(on));
      document.removeEventListener('pointerdown', outside, true);
      if (on) document.addEventListener('pointerdown', outside, true);
    }
    function pick(name) {
      const [before] = parts();
      input.value = before ? before.trimEnd() + ' ' + name : name;
      show(false);
      input.dispatchEvent(new Event('input', { bubbles: true })); show(false);
      input.dispatchEvent(new Event('change', { bubbles: true }));
      if (picked) picked(name);
    }
    function fill(text) {
      const t = plainText(text), items = getItems().filter(x => !t || plainText(x.name).includes(t));
      if (t && (!items.length || (items.length === 1 && items[0].name === text))) return show(false);
      const some = items.some(x => x.near) && items.some(x => !x.near);
      let last = null;
      box.replaceChildren(items.length ? items.map(x => {
        const head = some && x.near !== last ? h('div.combo-h', null, x.near ? 'Most likely' : 'Everything else') : null; last = x.near;
        return [head, h('button.namerow', { type: 'button', onclick: () => pick(x.name) }, h('span', null, x.name), h('span.n', null, String(x.n)))];
      }) : h('p.muted.small', null, 'None in your library yet'));
      box.scrollTop = 0; show(true);
    }
    box.addEventListener('pointerdown', e => { if (e.pointerType === 'mouse') e.preventDefault(); });
    arrow.addEventListener('click', () => (box.hidden ? fill('') : show(false)));
    input.addEventListener('input', e => { if (e.isTrusted) { const t = parts()[1]; if (t) fill(t); else show(false); } });
    input.addEventListener('keydown', e => { if (e.key === 'Tab' || e.key === 'Enter') show(false); else if (e.key === 'Escape' && !box.hidden) { e.stopPropagation(); show(false); } });
    return wrap;
  }

  // Goodreads in the browser, searching for the title and first author. Not the ISBN: an e-book's own often isn't listed there.
  function goodreads(title, author) {
    const t = String(title || '').replace(/\s*[(\[][^)\]]*[)\]]/g, ' ').replace(/\s+/g, ' ').trim() || String(title || '').trim();
    const q = [t, split(author)[0]].filter(Boolean).join(' ');
    if (!q) { UI.toast('Fill in a title or author first'); return; }
    Native.call('openUrl', { url: 'https://www.goodreads.com/search?q=' + encodeURIComponent(q) });
  }

  window.Names = { goodreads, NONE, split, list, has, sortName, nextNumber, choose, combo };
})();
