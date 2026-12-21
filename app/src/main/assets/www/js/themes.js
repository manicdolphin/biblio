/* Reading themes and fonts shared by the EPUB and PDF views. */
(function () {
  'use strict';
  const THEMES = {
    day:    { label: 'Day', bg: '#ffffff', fg: '#1b1b1b', link: '#1a5fb4', dark: false },
    paper:  { label: 'Paper', bg: '#faf6ee', fg: '#262320', link: '#7a4f1f', dark: false },
    sepia:  { label: 'Sepia', bg: '#f4ecd8', fg: '#5b4636', link: '#8a5a2b', dark: false },
    grey:   { label: 'Dark grey', bg: '#2a2a2c', fg: '#d6d6d6', link: '#8ab4f8', dark: true },
    night:  { label: 'Night', bg: '#000000', fg: '#e8e8e8', link: '#8ab4f8', dark: true },
    amber:  { label: 'Amber', bg: '#000000', fg: '#d9a35b', link: '#f0c27b', dark: true },
    custom: { label: 'Custom' }
  };
  const FONTS = {
    publisher: { label: 'Book', css: '' },
    serif: { label: 'Serif', css: '"Noto Serif", Georgia, "Droid Serif", "Times New Roman", serif' },
    sans: { label: 'Sans', css: 'Roboto, "Noto Sans", "Helvetica Neue", Arial, sans-serif' },
    condensed: { label: 'Condensed', css: '"sans-serif-condensed", "Roboto Condensed", "Arial Narrow", sans-serif' },
    light: { label: 'Light', css: '"sans-serif-light", "Roboto Light", Roboto, sans-serif' },
    mono: { label: 'Mono', css: '"Roboto Mono", "Droid Sans Mono", ui-monospace, monospace' }
  };
  function lum(hex) {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
    if (!m) return 1;
    const n = parseInt(m[1], 16);
    return (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
  }
  function theme(name) {
    const s = UI.settings;
    const t = THEMES[name || s.theme] || THEMES.sepia;
    if ((name || s.theme) !== 'custom') return t;
    const dark = lum(s.customBg) < 0.5;
    return { label: 'Custom', bg: s.customBg, fg: s.customFg, link: dark ? '#8ab4f8' : '#1a5fb4', dark };
  }
  // CSS filter that makes rendered PDF pages match the theme
  function pdfFilter(name) {
    const n = name || UI.settings.theme;
    if (!UI.settings.pdfTint) return 'none';
    if (n === 'sepia') return 'sepia(.35) saturate(1.1) brightness(.96)';
    if (n === 'paper') return 'sepia(.12) brightness(.99)';
    if (n === 'grey') return 'invert(.86) hue-rotate(180deg) brightness(.95)';
    if (n === 'night') return 'invert(.92) hue-rotate(180deg)';
    if (n === 'amber') return 'invert(1) hue-rotate(180deg) sepia(1) saturate(2.2) brightness(.75)';
    if (n === 'custom') return theme('custom').dark ? 'invert(.9) hue-rotate(180deg)' : 'none';
    return 'none';
  }
  window.Themes = { THEMES, FONTS, theme, pdfFilter, lum };
})();
