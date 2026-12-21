/* Read aloud: Android text-to-speech, sentence by sentence, with the sentence and current word highlighted.
 * Sentences are queued in small batches; events come back through TTS._ev(type, id, start, end). */
(function () {
  'use strict';
  const { h, icon, btn, toast, sheet, settings, saveSettings } = UI;
  const BATCH = 10;

  const T = {
    active: false, playing: false, gen: 0, items: [], idx: 0, queuedTo: 0,
    reader: null, view: null, voices: null, sleepAt: 0, sleepChapter: false, bar: null, pdfPage: 0,

    async start(reader, fromRange) {
      this.reader = reader; this.view = reader.view;
      if (Native.isAndroid && !this.voices) {
        try { const r = await Native.call('ttsInit'); this.voices = r.voices || []; if (!settings.ttsVoice) settings.ttsVoice = ''; }
        catch (e) { toast(e.message, 'err', 6000); return; }
      }
      this.active = true;
      this.bar = reader.ttsBar;
      if (this.view.highlight) this.view.highlight('bib-search', null);
      this.render();
      await this.load(fromRange);
      this.play(0);
    },

    async load(fromRange) {
      if (this.view.book.kind === 'pdf') {
        this.pdfPage = this.view.page;
        let text = '';
        try { text = await this.view.pageText(this.pdfPage); } catch (e) { toast(e.message, 'err', 6000); this.stop(); return; }
        this.items = split(text, this.view.book.lang).map(t => ({ text: t }));
        if (!this.items.length) this.items = [{ text: `Page ${this.pdfPage + 1}.` }];
      } else {
        this.items = this.view.sentences(fromRange || this.view.pageStartRange());
      }
      this.gen++;
      this.idx = 0; this.queuedTo = 0;
    },

    ids(k) { return `${this.gen}:${k}`; },

    play(k) {
      if (!this.items.length) return this.chapterEnd();
      this.idx = Math.max(0, Math.min(this.items.length - 1, k));
      this.playing = true;
      this.queue(this.idx, true);
      this.render();
      Native.call('keepAwake', { on: false }).catch(() => {});
    },

    queue(from, flush) {
      const to = Math.min(this.items.length, from + BATCH);
      const items = [];
      for (let k = from; k < to; k++) items.push({ id: this.ids(k), text: this.items[k].text });
      this.queuedTo = to;
      if (!items.length) return;
      if (Native.isAndroid) Native.call('ttsSpeak', { items, flush, rate: settings.ttsRate, pitch: settings.ttsPitch, voice: settings.ttsVoice }).catch(e => toast(e.message, 'err'));
      else fake.speak(items, flush);
    },

    pause() {
      this.playing = false;
      this.gen++;
      if (Native.isAndroid) Native.call('ttsStop').catch(() => {}); else fake.stop();
      this.view.highlight && this.view.highlight('bib-word', null);
      this.render();
    },
    resume() { this.gen++; this.items = this.items; this.play(this.idx); },
    toggle() { if (this.playing) this.pause(); else this.resume(); },
    skip(d) { const k = this.idx + d; this.gen++; if (k >= this.items.length) return this.chapterEnd(); this.play(Math.max(0, k)); },

    stop() {
      this.active = false; this.playing = false; this.gen++;
      if (Native.isAndroid) Native.call('ttsStop').catch(() => {}); else fake.stop();
      if (this.view && this.view.highlight) { this.view.highlight('bib-tts', null); this.view.highlight('bib-word', null); }
      this.sleepAt = 0; this.sleepChapter = false; clearTimeout(this._sleepT);
      if (this.bar) this.bar.hidden = true;
      if (this.reader) this.reader.ttsStopped();
    },

    async chapterEnd() {
      if (this.sleepChapter) { this.stop(); toast('Sleep timer: stopped at the end of the chapter'); return; }
      const v = this.view;
      if (v.book.kind === 'pdf') {
        if (this.pdfPage >= v.n - 1) return this.stop();
        v.goPage(this.pdfPage + 1);
      } else {
        if (v.s >= v.book.spine.length - 1) { this.stop(); toast('End of the book'); return; }
        await v.show(v.s + 1, { page: 0 });
        v.emit();
      }
      await this.load(null);
      if (this.active) this.play(0);
    },

    // events from the speech engine
    _ev(type, id, a, b) {
      const [g, ks] = String(id).split(':');
      if (+g !== this.gen) return;
      const k = +ks, it = this.items[k];
      if (!it) return;
      if (type === 'start') {
        this.idx = k;
        if (it.range && this.view.highlight) {
          this.view.highlight('bib-tts', it.range);
          this.view.highlight('bib-word', null);
          if (settings.ttsFollow) { if (this.view.reveal(it.range, false)) { /* page turned */ } }
        }
        if (this.queuedTo - k < 4 && this.queuedTo < this.items.length) this.queue(this.queuedTo, false);
        this.renderPos();
      } else if (type === 'range') {
        if (it.range && this.view.highlight) { const r = subRange(it.range, a, b); if (r) this.view.highlight('bib-word', r); }
      } else if (type === 'done') {
        if (k >= this.items.length - 1 && this.playing) this.chapterEnd();
      } else if (type === 'error') {
        toast('Speech stopped: the voice engine reported an error', 'err');
        this.pause();
      }
      if (this.sleepAt && Date.now() >= this.sleepAt) { this.stop(); toast('Sleep timer: reading stopped'); }
    },

    // ---------------------------------------------------------------- control bar
    render() {
      const b = this.bar;
      if (!b) return;
      b.hidden = !this.active;
      if (!this.active) return;
      const rate = settings.ttsRate;
      b.replaceChildren(
        h('button.icon-btn', { type: 'button', title: 'Stop reading aloud', onclick: () => this.stop() }, icon('x')),
        h('button.icon-btn', { type: 'button', title: 'Previous sentence', onclick: () => this.skip(-1) }, icon('prev')),
        h('button.ttsplay', { type: 'button', title: this.playing ? 'Pause' : 'Play', onclick: () => this.toggle() }, icon(this.playing ? 'pausef' : 'playf')),
        h('button.icon-btn', { type: 'button', title: 'Next sentence', onclick: () => this.skip(1) }, icon('next')),
        h('button.chip', { type: 'button', title: 'Reading speed', onclick: () => this.speedSheet() }, `${+rate.toFixed(2)}×`),
        h('button.icon-btn', { type: 'button', title: 'Voice', onclick: () => this.voiceSheet() }, icon('user')),
        h('button.icon-btn' + (this.sleepAt || this.sleepChapter ? '.on' : ''), { type: 'button', title: 'Sleep timer', onclick: () => this.sleepSheet() }, icon('moon')),
        h('span.ttspos', null));
      this.renderPos();
    },
    renderPos() {
      const p = this.bar && this.bar.querySelector('.ttspos');
      if (p) p.textContent = this.items.length ? `${this.idx + 1} / ${this.items.length}` : '';
    },

    speedSheet() {
      const rates = [0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
      const pitchL = h('span.val');
      const s = sheet('Reading speed', [
        h('div.chips', null, rates.map(r => h('button.chip' + (settings.ttsRate === r ? '.on' : ''), { type: 'button', onclick: () => { settings.ttsRate = r; saveSettings(); s.close(); this.restart(); } }, r + '×'))),
        h('div.sect', null, 'Pitch ', pitchL),
        h('input.range', { type: 'range', min: '0.6', max: '1.6', step: '0.05', value: String(settings.ttsPitch), oninput: ev => { settings.ttsPitch = +ev.target.value; pitchL.textContent = settings.ttsPitch.toFixed(2); saveSettings(); }, onchange: () => this.restart() }),
        h('label.ck', null, h('input', { type: 'checkbox', checked: settings.ttsFollow, onchange: ev => { settings.ttsFollow = ev.target.checked; saveSettings(); } }), ' Turn pages to follow the voice')
      ], null, { small: true });
      pitchL.textContent = settings.ttsPitch.toFixed(2);
    },
    restart() { if (this.playing) { this.gen++; this.play(this.idx); } this.render(); },

    voiceSheet() {
      const vs = this.voices || [];
      if (!vs.length) { toast(Native.isAndroid ? 'No voices found. Check Android settings → Text-to-speech.' : 'Voices are available on the phone'); return; }
      const lang = (this.view.book.lang || 'en').slice(0, 2).toLowerCase();
      const mine = vs.filter(v => v.lang.toLowerCase().startsWith(lang));
      const list = (mine.length ? mine : vs).slice().sort((a, b) => (b.quality - a.quality) || a.lang.localeCompare(b.lang));
      const row = v => h('button.menu-item' + (settings.ttsVoice === v.name ? '.on' : ''), { type: 'button', onclick: () => { settings.ttsVoice = v.name; saveSettings(); s.close(); this.restart(); } },
        icon('user'), h('span', null, `${v.label} · ${v.name.replace(/^[a-z]{2}-[a-z]{2}-x-/i, '').replace(/-(local|network)$/, '')}`, h('small', null, [v.quality >= 400 ? 'High quality' : v.quality >= 300 ? 'Normal' : 'Basic', v.network ? 'needs internet' : 'offline', v.installed ? '' : 'not downloaded'].filter(Boolean).join(' · '))));
      const s = sheet('Voice', [
        h('button.menu-item' + (!settings.ttsVoice ? '.on' : ''), { type: 'button', onclick: () => { settings.ttsVoice = ''; saveSettings(); s.close(); this.restart(); } }, icon('user'), h('span', null, 'System default voice')),
        ...list.map(row),
        mine.length && mine.length < vs.length ? h('p.muted.small', null, `Showing voices for this book’s language. More voices can be installed in Android Settings → Text-to-speech.`) : null
      ], null, {});
    },

    sleepSheet() {
      const set = (min, chap) => {
        clearTimeout(this._sleepT);
        this.sleepChapter = !!chap; this.sleepAt = min ? Date.now() + min * 60000 : 0;
        if (min) this._sleepT = setTimeout(() => { if (this.active) { this.stop(); toast('Sleep timer: reading stopped'); } }, min * 60000);
        s.close(); this.render();
        toast(min ? `Reading stops in ${min} minutes` : chap ? 'Reading stops at the end of this chapter' : 'Sleep timer off');
      };
      const s = sheet('Sleep timer', [
        h('div.chips', null, [[0, 'Off'], [10, '10 min'], [15, '15 min'], [30, '30 min'], [45, '45 min'], [60, '1 hour']].map(([m, l]) => h('button.chip' + ((m === 0 && !this.sleepAt && !this.sleepChapter) ? '.on' : ''), { type: 'button', onclick: () => set(m) }, l)),
          h('button.chip' + (this.sleepChapter ? '.on' : ''), { type: 'button', onclick: () => set(0, true) }, 'End of chapter'))
      ], null, { small: true });
    }
  };

  // sentence split for plain text (PDF)
  function split(text, lang) {
    const clean = text.replace(/-\n(?=[a-z])/g, '').replace(/\s*\n\s*/g, ' ').replace(/\s+/g, ' ').trim();
    if (!clean) return [];
    if (Intl.Segmenter) return Array.from(new Intl.Segmenter(lang || undefined, { granularity: 'sentence' }).segment(clean)).map(x => x.segment.trim()).filter(Boolean);
    return clean.split(/(?<=[.!?…])\s+/).filter(Boolean);
  }

  // a sub-range of a sentence range, by character offsets in the sentence text
  function subRange(range, a, b) {
    const d = range.startContainer.ownerDocument;
    const w = d.createTreeWalker(range.commonAncestorContainer.nodeType === 3 ? range.commonAncestorContainer.parentNode : range.commonAncestorContainer, NodeFilter.SHOW_TEXT);
    let pos = 0, sN = null, sO = 0, eN = null, eO = 0, started = false;
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      let from = 0, to = n.length;
      if (n === range.startContainer) { from = range.startOffset; started = true; }
      if (!started) continue;
      if (n === range.endContainer) to = range.endOffset;
      const len = to - from;
      if (!sN && a < pos + len) { sN = n; sO = from + (a - pos); }
      if (sN && b <= pos + len) { eN = n; eO = from + (b - pos); break; }
      pos += len;
      if (n === range.endContainer) break;
    }
    if (!sN || !eN) return null;
    const r = d.createRange();
    try { r.setStart(sN, sO); r.setEnd(eN, eO); } catch (e) { return null; }
    return r;
  }

  // desktop stand-in for the phone's speech engine (for testing in a browser)
  const fake = {
    q: [], t: null,
    speak(items, flush) { if (flush) this.stop(); this.q.push(...items); if (!this.t) this.next(); },
    stop() { clearTimeout(this.t); this.t = null; this.q = []; },
    next() {
      const it = this.q.shift();
      if (!it) { this.t = null; return; }
      T._ev('start', it.id);
      const words = [...it.text.matchAll(/\S+/g)];
      const per = 90 / (settings.ttsRate || 1);
      words.forEach((m, i) => setTimeout(() => T._ev('range', it.id, m.index, m.index + m[0].length), i * per));
      this.t = setTimeout(() => { T._ev('done', it.id); this.next(); }, Math.max(150, words.length * per));
    }
  };

  window.TTS = T;
})();
