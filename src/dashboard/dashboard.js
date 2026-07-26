(function () {
  'use strict';

  const C = LTT.C;
  const U = LTT.util;
  const $ = (id) => document.getElementById(id);

  let stats = null;
  let rangeDays = 30;
  let problemFilter = '';

  const send = (type, payload) =>
    browser.runtime.sendMessage(Object.assign({ type }, payload)).catch(() => null);

  const REASON_LABEL = {
    [C.REASON.NAVIGATED]: 'moved on',
    [C.REASON.SWITCHED]: 'switched problem',
    [C.REASON.UNLOADED]: 'page closed',
    [C.REASON.TAB_CLOSED]: 'tab closed',
    [C.REASON.IDLE]: 'went idle',
    [C.REASON.LOCKED]: 'screen locked',
    [C.REASON.WATCHDOG]: 'timed out',
    [C.REASON.MANUAL]: 'stopped manually',
    [C.REASON.SHUTDOWN]: 'browser closed',
    [C.REASON.HIDDEN]: 'tab hidden',
    [C.REASON.BLURRED]: 'window unfocused',
    manual: 'manual entry'
  };

  /* ------------------------------------------------------------------ *
   * Tiny SVG chart helpers (no dependencies)
   * ------------------------------------------------------------------ */

  const NS = 'http://www.w3.org/2000/svg';
  function el(name, attrs, text) {
    const node = document.createElementNS(NS, name);
    for (const k in attrs) node.setAttribute(k, attrs[k]);
    if (text != null) node.textContent = text;
    return node;
  }

  function niceHourTicks(maxMs) {
    const maxH = maxMs / 3600000;
    const steps = [0.25, 0.5, 1, 2, 3, 4, 6, 8, 12, 24];
    const step = steps.find((s) => maxH / s <= 4) || 24;
    const top = Math.max(step, Math.ceil(maxH / step) * step);
    const ticks = [];
    for (let v = 0; v <= top + 1e-9; v += step) ticks.push(v);
    return { top: top * 3600000, ticks };
  }

  function renderBarChart(container, series) {
    const W = 900;
    const H = 190;
    const padL = 42;
    const padR = 6;
    const padT = 8;
    const padB = 20;
    const innerW = W - padL - padR;
    const innerH = H - padT - padB;

    const maxMs = Math.max(1, ...series.map((d) => d.ms));
    const { top, ticks } = niceHourTicks(maxMs);
    const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none' });

    ticks.forEach((h) => {
      const y = padT + innerH - (h * 3600000 / top) * innerH;
      svg.appendChild(el('line', { class: 'grid', x1: padL, x2: W - padR, y1: y, y2: y }));
      svg.appendChild(el('text', { class: 'axis', x: padL - 6, y: y + 3, 'text-anchor': 'end' },
        h >= 1 ? h + 'h' : Math.round(h * 60) + 'm'));
    });

    const slot = innerW / series.length;
    const barW = Math.max(1, Math.min(slot - 1.5, 26));
    series.forEach((d, i) => {
      const h = (d.ms / top) * innerH;
      const x = padL + i * slot + (slot - barW) / 2;
      const y = padT + innerH - h;
      const rect = el('rect', {
        class: 'b', x, y: d.ms > 0 ? y : padT + innerH - 1,
        width: barW, height: d.ms > 0 ? Math.max(h, 1.5) : 0, rx: Math.min(2, barW / 2)
      });
      rect.appendChild(el('title', {}, `${d.key}: ${U.formatDuration(d.ms)}`));
      svg.appendChild(rect);
    });

    // Label roughly six evenly spaced dates.
    const every = Math.max(1, Math.round(series.length / 6));
    series.forEach((d, i) => {
      if (i % every !== 0 && i !== series.length - 1) return;
      svg.appendChild(el('text', {
        class: 'axis', x: padL + i * slot + slot / 2, y: H - 6, 'text-anchor': 'middle'
      }, d.key.slice(5)));
    });

    container.innerHTML = '';
    container.appendChild(svg);
  }

  function renderCumulative(container, byDay, goalMs) {
    const keys = Object.keys(byDay).filter((k) => byDay[k] > 0).sort();
    if (!keys.length) {
      container.innerHTML = '<div class="tiny muted">Nothing logged yet.</div>';
      return;
    }

    let running = 0;
    const points = keys.map((k) => {
      running += byDay[k];
      return { key: k, ms: running };
    });

    const W = 900;
    const H = 190;
    const padL = 46;
    const padR = 6;
    const padT = 8;
    const padB = 20;
    const innerW = W - padL - padR;
    const innerH = H - padT - padB;

    const maxMs = points[points.length - 1].ms;
    const showGoal = goalMs <= maxMs * 1.35;
    const top = Math.max(maxMs, showGoal ? goalMs : 0) * 1.05 || 1;

    const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none' });
    const x = (i) => padL + (points.length === 1 ? innerW / 2 : (i / (points.length - 1)) * innerW);
    const y = (ms) => padT + innerH - (ms / top) * innerH;

    for (let i = 0; i <= 4; i++) {
      const ms = (top / 4) * i;
      svg.appendChild(el('line', { class: 'grid', x1: padL, x2: W - padR, y1: y(ms), y2: y(ms) }));
      svg.appendChild(el('text', { class: 'axis', x: padL - 6, y: y(ms) + 3, 'text-anchor': 'end' },
        U.formatHours(ms) + 'h'));
    }

    const d = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(p.ms).toFixed(1)}`).join(' ');
    svg.appendChild(el('path', {
      class: 'area',
      d: `${d} L${x(points.length - 1).toFixed(1)},${y(0)} L${x(0).toFixed(1)},${y(0)} Z`
    }));
    svg.appendChild(el('path', { class: 'line', d }));

    if (showGoal) {
      svg.appendChild(el('line', { class: 'goal', x1: padL, x2: W - padR, y1: y(goalMs), y2: y(goalMs) }));
    }

    [0, Math.floor(points.length / 2), points.length - 1].forEach((i, n, arr) => {
      if (arr.indexOf(i) !== n) return;
      svg.appendChild(el('text', {
        class: 'axis', x: x(i), y: H - 6,
        'text-anchor': i === 0 ? 'start' : (i === points.length - 1 ? 'end' : 'middle')
      }, points[i].key));
    });

    container.innerHTML = '';
    container.appendChild(svg);
  }

  /* ------------------------------------------------------------------ *
   * Sections
   * ------------------------------------------------------------------ */

  function renderDifficulty(split) {
    const box = $('diffSplit');
    const colors = { Easy: 'var(--easy)', Medium: 'var(--medium)', Hard: 'var(--hard)', Unknown: 'var(--border)' };
    const total = Object.values(split).reduce((a, b) => a + b, 0);
    box.innerHTML = '';
    if (!total) {
      box.innerHTML = '<div class="tiny muted">Nothing logged yet.</div>';
      return;
    }
    const bar = document.createElement('div');
    bar.className = 'dbar';
    Object.keys(colors).forEach((k) => {
      if (!split[k]) return;
      const i = document.createElement('i');
      i.style.width = (split[k] / total * 100) + '%';
      i.style.background = colors[k];
      i.title = `${k}: ${U.formatDuration(split[k])}`;
      bar.appendChild(i);
    });
    box.appendChild(bar);

    Object.keys(colors).forEach((k) => {
      if (!split[k]) return;
      const row = document.createElement('div');
      row.className = 'row between small';
      row.style.padding = '3px 0';
      row.innerHTML = `<span class="row" style="gap:6px"><span class="dot" style="background:${colors[k]}"></span>${k}</span>` +
        `<span class="mono muted">${U.formatDuration(split[k])} · ${(split[k] / total * 100).toFixed(0)}%</span>`;
      box.appendChild(row);
    });
  }

  function renderDevices() {
    const box = $('deviceList');
    box.innerHTML = '';
    const devices = stats.devices || [];
    if (!stats.settings.syncEnabled) {
      box.innerHTML = '<div class="tiny muted">Sync is turned off. Enable it in Settings to combine hours across machines.</div>';
      return;
    }
    if (!devices.length) {
      box.innerHTML = '<div class="tiny muted">No synced devices yet. Sign in to Firefox Sync and click “Sync now”.</div>';
      return;
    }
    devices.forEach((d) => {
      const row = document.createElement('div');
      row.className = 'device';
      const isSelf = d.id === stats.deviceId;
      const info = document.createElement('div');
      info.className = 'grow';
      info.innerHTML = `<div class="truncate">${escapeHtml(d.name)} ${isSelf ? '<span class="badge">this device</span>' : ''}</div>` +
        `<div class="tiny muted">${U.formatHours(d.totalMs)}h · ${d.sessions} sessions · updated ${d.updatedAt ? new Date(d.updatedAt).toLocaleDateString() : 'never'}</div>`;
      row.appendChild(info);
      if (!isSelf) {
        const del = document.createElement('button');
        del.className = 'icon danger';
        del.textContent = 'Remove';
        del.title = 'Remove this device and its hours from the synced total';
        del.addEventListener('click', async () => {
          if (!confirm(`Remove "${d.name}" and its ${U.formatHours(d.totalMs)}h from your synced total?`)) return;
          await send(C.MSG.DELETE_DEVICE, { deviceId: d.id });
          refresh();
        });
        row.appendChild(del);
      }
      box.appendChild(row);
    });

    const pct = (stats.syncBytes / C.SYNC.TOTAL_BUDGET * 100).toFixed(0);
    const trimmed = devices.some((d) => d.trimmed);
    $('syncUsage').textContent = `Sync storage: ${(stats.syncBytes / 1024).toFixed(1)} KB of 100 KB (${pct}%)` +
      (trimmed ? ' — older per-problem detail is summarised to stay within the quota. Totals remain exact.' : '');
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function renderProblems() {
    const body = $('problemRows');
    body.innerHTML = '';
    const rows = Object.entries(stats.byProblem)
      .map(([slug, v]) => ({
        slug,
        title: v.title || U.titleFromSlug(slug),
        difficulty: v.difficulty || '',
        ms: v.ms,
        count: v.count
      }))
      .filter((r) => !problemFilter || r.title.toLowerCase().includes(problemFilter) || r.slug.includes(problemFilter))
      .sort((a, b) => b.ms - a.ms)
      .slice(0, 300);

    if (!rows.length) {
      body.innerHTML = '<tr><td colspan="4" class="tiny muted">No problems match.</td></tr>';
      return;
    }
    rows.forEach((r) => {
      const tr = document.createElement('tr');
      const isOther = r.slug === C.SYNC.OTHER_BUCKET;
      tr.innerHTML =
        `<td>${isOther
          ? '<span class="muted">Other problems (summarised from another device)</span>'
          : `<a href="https://leetcode.com/problems/${encodeURIComponent(r.slug)}/" target="_blank">${escapeHtml(r.title)}</a>`}</td>` +
        `<td>${r.difficulty ? `<span class="diff ${r.difficulty}">${r.difficulty}</span>` : '<span class="muted tiny">—</span>'}</td>` +
        `<td class="num">${r.count}</td>` +
        `<td class="num">${U.formatDuration(r.ms)}</td>`;
      body.appendChild(tr);
    });
  }

  async function renderSessions() {
    const res = await send(C.MSG.GET_SESSIONS, { limit: 200 });
    const body = $('sessionRows');
    body.innerHTML = '';
    if (!res || !res.sessions || !res.sessions.length) {
      body.innerHTML = '<tr><td colspan="5" class="tiny muted">No sessions recorded on this device yet.</td></tr>';
      $('sessionNote').textContent = '';
      return;
    }
    $('sessionNote').textContent = `showing ${res.sessions.length} of ${res.total} on this device`;
    res.sessions.forEach((s) => {
      const tr = document.createElement('tr');
      const when = new Date(s.start);
      tr.innerHTML =
        `<td class="tiny">${when.toLocaleDateString()} ${when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</td>` +
        `<td class="truncate"><a href="https://leetcode.com/problems/${encodeURIComponent(s.slug)}/" target="_blank">${escapeHtml(s.title || U.titleFromSlug(s.slug))}</a></td>` +
        `<td class="num">${U.formatDuration(s.ms)}</td>` +
        `<td class="tiny muted">${escapeHtml(REASON_LABEL[s.reason] || s.reason || '')}</td>`;
      const td = document.createElement('td');
      const btn = document.createElement('button');
      btn.className = 'icon danger';
      btn.textContent = '×';
      btn.title = 'Delete this session and subtract its time';
      btn.addEventListener('click', async () => {
        await send(C.MSG.DELETE_SESSION, { id: s.id, start: s.start });
        refresh();
      });
      td.appendChild(btn);
      tr.appendChild(td);
      body.appendChild(tr);
    });
  }

  function renderSyncBadge() {
    const badge = $('syncBadge');
    const st = stats.syncStatus || {};
    if (!stats.settings.syncEnabled) {
      badge.textContent = 'sync off';
      badge.className = 'badge';
    } else if (st.ok === false) {
      badge.textContent = 'sync error';
      badge.className = 'badge err';
      badge.title = st.error || '';
    } else {
      badge.textContent = st.lastPull ? 'synced ' + new Date(st.lastPull).toLocaleTimeString() : 'sync ready';
      badge.className = 'badge ok';
    }
  }

  async function refresh() {
    stats = await send(C.MSG.GET_STATS);
    if (!stats || stats.error) return;

    $('totalHours').textContent = U.formatHours(stats.totalMs);
    $('goalCaption').textContent = 'of ' + stats.goal.goalHours.toLocaleString() + ' hours';
    $('goalBar').style.width = Math.max(stats.goal.pct, stats.goal.pct > 0 ? 0.5 : 0) + '%';
    $('goalPct').textContent = stats.goal.pct.toFixed(stats.goal.pct < 1 ? 3 : 2) + '% complete';
    $('goalRemaining').textContent = U.formatHours(stats.goal.remainingMs) + 'h to go';
    $('goalPace').textContent = stats.goal.paceMsPerDay > 0
      ? `Averaging ${U.formatDuration(stats.goal.paceMsPerDay)}/day over the last 30 days` +
        (stats.goal.etaDate ? ` — on pace to finish around ${stats.goal.etaDate}.` : '.')
      : 'Log some time to see your pace.';
    $('sinceLine').textContent = stats.firstSeen
      ? 'Tracking since ' + new Date(stats.firstSeen).toLocaleDateString()
      : 'No time tracked yet';

    $('todayVal').textContent = U.formatDuration(stats.todayMs);
    $('weekVal').textContent = U.formatDuration(stats.weekMs);
    $('monthVal').textContent = U.formatDuration(stats.monthMs);
    $('streakVal').textContent = stats.streak + 'd';
    $('problemsVal').textContent = stats.problemCount;
    $('sessionsVal').textContent = stats.sessionCount;

    renderBarChart($('dailyChart'), LTT_series(stats.byDay, rangeDays));
    renderCumulative($('cumChart'), stats.byDay, stats.goal.targetMs);
    renderDifficulty(stats.difficulty);
    renderDevices();
    renderProblems();
    renderSyncBadge();
    await renderSessions();
  }

  // Local copy of stats.dailySeries so the dashboard doesn't need the stats module.
  function LTT_series(byDay, days) {
    const out = [];
    for (let i = days - 1; i >= 0; i--) {
      const key = U.daysAgoKey(i);
      out.push({ key, ms: byDay[key] || 0 });
    }
    return out;
  }

  document.querySelectorAll('button.range').forEach((btn) => {
    btn.addEventListener('click', () => {
      rangeDays = Number(btn.dataset.days);
      document.querySelectorAll('button.range').forEach((b) => b.classList.toggle('on', b === btn));
      if (stats) renderBarChart($('dailyChart'), LTT_series(stats.byDay, rangeDays));
    });
    if (Number(btn.dataset.days) === rangeDays) btn.classList.add('on');
  });

  $('problemFilter').addEventListener('input', (e) => {
    problemFilter = e.target.value.trim().toLowerCase();
    if (stats) renderProblems();
  });

  $('syncBtn').addEventListener('click', async () => {
    const b = $('syncBtn');
    b.disabled = true;
    b.textContent = 'Syncing…';
    await send(C.MSG.FORCE_SYNC);
    b.textContent = 'Sync now';
    b.disabled = false;
    refresh();
  });

  $('optBtn').addEventListener('click', () => browser.runtime.openOptionsPage());

  browser.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === 'ltt:changed') refresh();
  });

  setInterval(refresh, 30000);
  refresh();
})();
