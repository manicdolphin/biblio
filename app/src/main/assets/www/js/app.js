/* Biblio startup and the hooks the Android host calls. */
(function () {
  'use strict';
  const { $, toast } = UI;

  async function checkAccess() {
    if (!Native.isAndroid) return true;
    let ok = false;
    try { ok = await Native.call('hasAccess'); } catch (e) { ok = false; }
    $('#grant').hidden = ok;
    return ok;
  }

  async function init() {
    $('#grantBtn').onclick = () => Native.call('requestAccess');
    const ok = await checkAccess();
    await Library.init();
    let launch = '';
    try { launch = await Native.call('launchPath'); } catch (e) { launch = ''; }
    if (launch) Library.openPath(launch);
    if (!ok) Library.render();
  }

  window.App = {
    openPath: p => Library.openPath(p),
    key: dir => Reader.key(dir),
    onBack() {
      const top = UI.topSheet();
      if (top) { top.close(); return true; }
      if (document.querySelector('.progress')) return true;
      if (Reader.entry) {
        if (Reader.sel) { Reader.clearSel(); return true; }
        if (Reader.chrome) { Reader.setChrome(false); return true; }
        Reader.close();
        return true;
      }
      return false;
    },
    onPause() { if (Reader.entry) Reader.savePos().then(() => Sync.flush(Reader.entry && Reader.entry.p)); },
    async onResume() {
      const was = !$('#grant').hidden;
      const ok = await checkAccess();
      if (was && ok && UI.settings.folders.length) Library.scan(true);
      else if (!Reader.entry && UI.settings.folders.length) Library.scan(true);
      else if (Reader.entry) Reader.checkSync();
    }
  };
  document.addEventListener('DOMContentLoaded', init);
})();
