(function () {
  'use strict';

  const C = LTT.C;
  const U = LTT.util;
  const $ = (id) => document.getElementById(id);

  const send = (type, payload) =>
    browser.runtime.sendMessage(Object.assign({ type }, payload)).catch(() => null);

  const BOOLS = ['requireWindowFocus', 'countOnlyWhenEditorFocused', 'syncEnabled'];
  const NUMS = ['idleTimeoutSec', 'minSessionSec', 'goalHours'];
  const TEXTS = ['deviceName'];

  let toastTimer = null;
  function toast(text) {
    const el = $('saved');
    el.textContent = text || 'Saved';
    el.classList.remove('hidden');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 1400);
  }

  function setMsg(id, text, cls) {
    const el = $(id);
    el.textContent = text;
    el.className = 'tiny ' + (cls || 'muted');
  }

  async function load() {
    const state = await send(C.MSG.GET_STATE);
    if (!state) return;
    const s = state.settings;
    BOOLS.forEach((k) => { $(k).checked = !!s[k]; });
    NUMS.forEach((k) => { $(k).value = String(s[k]); });
    TEXTS.forEach((k) => { $(k).value = s[k] || ''; });
    await loadSyncInfo();
  }

  async function loadSyncInfo() {
    const stats = await send(C.MSG.GET_STATS);
    if (!stats || stats.error) return;
    const st = stats.syncStatus || {};
    const others = (stats.devices || []).filter((d) => d.id !== stats.deviceId).length;
    if (!stats.settings.syncEnabled) {
      setMsg('syncInfo', 'Sync is turned off.');
      return;
    }
    if (st.ok === false) {
      setMsg('syncInfo', 'Last sync failed: ' + (st.error || 'unknown error'), 'err');
      return;
    }
    const when = st.lastPull ? new Date(st.lastPull).toLocaleString() : 'never';
    setMsg('syncInfo', `${others} other device${others === 1 ? '' : 's'} · ${(stats.syncBytes / 1024).toFixed(1)} KB used · last synced ${when}`);
  }

  async function save(patch) {
    await send(C.MSG.SET_SETTINGS, { patch });
    toast();
    loadSyncInfo();
  }

  BOOLS.forEach((k) => $(k).addEventListener('change', () => save({ [k]: $(k).checked })));
  NUMS.forEach((k) => $(k).addEventListener('change', () => {
    const v = Number($(k).value);
    if (!Number.isFinite(v) || v < 0) return;
    save({ [k]: v });
  }));
  TEXTS.forEach((k) => $(k).addEventListener('change', () => save({ [k]: $(k).value.trim() })));

  $('syncNow').addEventListener('click', async () => {
    const b = $('syncNow');
    b.disabled = true;
    b.textContent = 'Syncing…';
    const res = await send(C.MSG.FORCE_SYNC);
    b.textContent = 'Sync now';
    b.disabled = false;
    if (res && res.pushed && res.pushed.error) setMsg('syncInfo', 'Sync failed: ' + res.pushed.error, 'err');
    else await loadSyncInfo();
  });

  /* ---- manual entry ---- */
  $('mDate').value = U.dayKey(U.now());
  $('mAdd').addEventListener('click', async () => {
    const slug = $('mSlug').value.trim();
    const minutes = Number($('mMinutes').value);
    if (!slug) return setMsg('mMsg', 'Enter a problem name or slug.', 'err');
    if (!Number.isFinite(minutes) || minutes <= 0) return setMsg('mMsg', 'Enter a duration in minutes.', 'err');

    const res = await send(C.MSG.ADD_MANUAL, {
      slug,
      title: /\s/.test(slug) ? slug : U.titleFromSlug(slug),
      minutes,
      at: $('mDate').value,
      difficulty: $('mDiff').value
    });
    if (!res || !res.ok) return setMsg('mMsg', (res && res.error) || 'Could not add the entry.', 'err');
    setMsg('mMsg', `Added ${U.formatDuration(res.ms)} to ${slug}.`, 'ok');
    $('mSlug').value = '';
    $('mMinutes').value = '';
  });

  /* ---- data ---- */
  function download(text, filename, mime) {
    const blob = new Blob([text], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  $('exportBtn').addEventListener('click', async () => {
    const data = await send(C.MSG.EXPORT);
    if (!data || data.error) return setMsg('dataMsg', 'Export failed.', 'err');
    download(JSON.stringify(data, null, 2),
      `leetcode-time-tracker-${U.dayKey(U.now())}.json`, 'application/json');
    setMsg('dataMsg', `Backup downloaded (${data.sessions.length} sessions).`, 'ok');
  });

  $('exportCsvBtn').addEventListener('click', async () => {
    const data = await send(C.MSG.EXPORT);
    if (!data || data.error) return setMsg('dataMsg', 'Export failed.', 'err');
    const esc = (v) => {
      const s = String(v == null ? '' : v);
      return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const rows = [['slug', 'title', 'difficulty', 'start_iso', 'end_iso', 'seconds', 'minutes', 'ended_by', 'device', 'session_id']];
    data.sessions
      .slice()
      .sort((a, b) => a.start - b.start)
      .forEach((s) => rows.push([
        s.slug,
        s.title || '',
        s.difficulty || '',
        new Date(s.start).toISOString(),
        new Date(s.end).toISOString(),
        Math.round(s.ms / 1000),
        (s.ms / 60000).toFixed(2),
        s.reason || '',
        s.device || '',
        s.id
      ].map(esc).join(',')));
    download(rows.join('\n'), `leetcode-sessions-${U.dayKey(U.now())}.csv`, 'text/csv');
    setMsg('dataMsg', `Exported ${data.sessions.length} sessions to CSV.`, 'ok');
  });

  $('importBtn').addEventListener('click', () => $('importFile').click());
  $('importFile').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    if (!confirm('Importing replaces this device\'s totals and session history. Continue?')) {
      e.target.value = '';
      return;
    }
    try {
      const data = JSON.parse(await file.text());
      const res = await send(C.MSG.IMPORT, { data });
      if (!res || !res.ok) throw new Error((res && res.error) || 'Import failed.');
      setMsg('dataMsg', 'Backup imported.', 'ok');
    } catch (err) {
      setMsg('dataMsg', String((err && err.message) || err), 'err');
    }
    e.target.value = '';
  });

  $('resetBtn').addEventListener('click', async () => {
    if (!confirm('Delete all tracked time on this device? Other devices keep their hours.')) return;
    await send(C.MSG.RESET_ALL, { includeSync: false });
    setMsg('dataMsg', 'This device has been reset.', 'ok');
    loadSyncInfo();
  });

  $('resetAllBtn').addEventListener('click', async () => {
    if (!confirm('Delete all tracked time on every synced device? This cannot be undone.')) return;
    if (!confirm('Really erase your entire history, including the synced totals from your other machines?')) return;
    await send(C.MSG.RESET_ALL, { includeSync: true });
    setMsg('dataMsg', 'Everything has been reset.', 'ok');
    loadSyncInfo();
  });

  browser.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === 'ltt:changed') loadSyncInfo();
  });

  load();
})();
