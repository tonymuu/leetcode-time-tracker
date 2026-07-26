(function () {
  'use strict';

  const C = LTT.C;
  const U = LTT.util;
  const $ = (id) => document.getElementById(id);

  /**
   * Tells the background page the popup is open. Opening it moves focus off the
   * problem page, which would otherwise look like the user walking away and
   * pause the very timer they are trying to look at. The port disconnects
   * automatically when the popup closes.
   */
  browser.runtime.connect({ name: 'ltt-popup' });

  const REASON_TEXT = {
    [C.REASON.HIDDEN]: 'Paused — tab is in the background',
    [C.REASON.BLURRED]: 'Paused — browser window is not focused',
    [C.REASON.IDLE]: 'Paused — no activity detected',
    [C.REASON.LOCKED]: 'Paused — screen locked',
    'editor-unfocused': 'Paused — editor not focused'
  };

  // Local extrapolation between background refreshes so the clock ticks smoothly.
  let anchor = { elapsedMs: 0, at: 0, running: false };

  const send = (type, payload) =>
    browser.runtime.sendMessage(Object.assign({ type }, payload)).catch(() => null);

  function liveElapsed() {
    if (!anchor.at) return 0;
    return anchor.elapsedMs + (anchor.running ? U.now() - anchor.at : 0);
  }

  function renderSession(active) {
    const dot = $('stateDot');
    const stopBtn = $('stopBtn');
    const diff = $('problemDiff');

    if (!active) {
      anchor = { elapsedMs: 0, at: 0, running: false };
      $('problemTitle').textContent = 'Not tracking';
      $('timer').textContent = '00:00';
      $('timer').classList.add('paused');
      $('stateNote').textContent = 'Open a LeetCode problem to start the clock.';
      dot.className = 'dot off';
      stopBtn.classList.add('hidden');
      diff.textContent = '';
      diff.className = 'diff';
      return;
    }

    const running = active.state === 'running';
    anchor = { elapsedMs: active.elapsedMs, at: U.now(), running };

    $('problemTitle').textContent = active.title || U.titleFromSlug(active.slug);
    $('timer').classList.toggle('paused', !running);
    $('stateNote').textContent = running
      ? 'Tracking — the clock stops when you leave or go idle.'
      : (REASON_TEXT[active.pauseReason] || 'Paused');
    dot.className = 'dot ' + (running ? 'running' : 'paused');
    stopBtn.classList.remove('hidden');

    diff.textContent = active.difficulty || '';
    diff.className = 'diff ' + (active.difficulty || '');
    tick();
  }

  function tick() {
    if (anchor.at) $('timer').textContent = U.formatClock(liveElapsed());
  }

  function renderTop(top) {
    const el = $('topList');
    el.innerHTML = '';
    if (!top.length) {
      el.innerHTML = '<div class="tiny muted">No sessions logged yet.</div>';
      return;
    }
    top.slice(0, 5).forEach((p) => {
      const row = document.createElement('div');
      row.className = 'item';
      const a = document.createElement('a');
      a.className = 't truncate';
      a.href = 'https://leetcode.com/problems/' + p.slug + '/';
      a.target = '_blank';
      a.textContent = p.title;
      const d = document.createElement('span');
      d.className = 'd';
      d.textContent = U.formatDuration(p.ms);
      row.appendChild(a);
      if (p.difficulty) {
        const badge = document.createElement('span');
        badge.className = 'diff ' + p.difficulty;
        badge.textContent = p.difficulty.charAt(0);
        row.appendChild(badge);
      }
      row.appendChild(d);
      el.appendChild(row);
    });
  }

  function renderSyncBadge(stats) {
    const el = $('syncBadge');
    if (!stats.settings.syncEnabled) {
      el.textContent = 'sync off';
      el.className = 'badge';
      return;
    }
    const st = stats.syncStatus || {};
    const others = (stats.devices || []).filter((d) => !d.self).length;
    if (st.ok === false) {
      el.textContent = 'sync error';
      el.className = 'badge err';
      el.title = st.error || '';
      return;
    }
    el.textContent = others > 0 ? `${others + 1} devices` : 'synced';
    el.className = 'badge ok';
    el.title = st.lastPull ? 'Last sync ' + new Date(st.lastPull).toLocaleString() : '';
  }

  async function refresh() {
    const stats = await send(C.MSG.GET_STATS);
    if (!stats || stats.error) return;

    renderSession(stats.active);
    $('todayVal').textContent = U.formatDuration(stats.todayMs);
    $('weekVal').textContent = U.formatDuration(stats.weekMs);
    $('streakVal').textContent = stats.streak + 'd';

    const g = stats.goal;
    $('goalLabel').textContent = g.goalHours.toLocaleString();
    $('goalPct').textContent = g.pct.toFixed(g.pct < 1 ? 3 : 1) + '%';
    $('goalBar').style.width = Math.max(g.pct, g.pct > 0 ? 0.6 : 0) + '%';
    $('totalHours').textContent = U.formatHours(stats.totalMs);
    $('problemCount').textContent = stats.problemCount;
    $('goalEta').textContent = g.etaDate ? 'on pace for ' + g.etaDate : '';

    renderTop(stats.top || []);
    renderSyncBadge(stats);
  }

  $('stopBtn').addEventListener('click', async () => {
    await send(C.MSG.STOP_ACTIVE);
    refresh();
  });

  $('dashBtn').addEventListener('click', () => {
    browser.tabs.create({ url: browser.runtime.getURL('src/dashboard/dashboard.html') });
    window.close();
  });

  $('optBtn').addEventListener('click', () => {
    browser.runtime.openOptionsPage();
    window.close();
  });

  $('syncBtn').addEventListener('click', async () => {
    const btn = $('syncBtn');
    btn.disabled = true;
    btn.textContent = '...';
    await send(C.MSG.FORCE_SYNC);
    btn.textContent = 'Sync';
    btn.disabled = false;
    refresh();
  });

  browser.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === 'ltt:changed') refresh();
  });

  setInterval(tick, 1000);
  setInterval(refresh, 10000);
  refresh();
})();
