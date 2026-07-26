/**
 * Derives everything the UI displays from (live local totals) + (synced totals
 * from other devices). Kept separate from storage so both the popup and the
 * dashboard compute identical numbers.
 */
globalThis.LTT = globalThis.LTT || {};

LTT.stats = (function () {
  'use strict';

  const U = LTT.util;

  /** local (exact, live) + others (eventually consistent) = what the user sees. */
  async function effective() {
    const settings = await LTT.store.getSettings();
    const local = await LTT.store.getLocalTotals();
    const others = settings.syncEnabled ? await LTT.store.getMerged() : null;

    const out = {
      totalMs: local.totalMs,
      sessionCount: local.sessionCount,
      firstSeen: local.firstSeen,
      byDay: Object.assign({}, local.byDay),
      byProblem: {},
      devices: (others && others.devices) || [],
      syncBytes: (others && others.bytes) || 0,
      localMs: local.totalMs,
      remoteMs: (others && others.totalMs) || 0
    };

    for (const [slug, v] of Object.entries(local.byProblem)) {
      out.byProblem[slug] = { ms: v.ms, count: v.count, title: v.title, difficulty: v.difficulty, last: v.last };
    }

    if (others) {
      out.totalMs += others.totalMs || 0;
      out.sessionCount += others.sessionCount || 0;
      if (others.firstSeen) {
        out.firstSeen = out.firstSeen ? Math.min(out.firstSeen, others.firstSeen) : others.firstSeen;
      }
      for (const [k, ms] of Object.entries(others.byDay || {})) {
        out.byDay[k] = (out.byDay[k] || 0) + ms;
      }
      for (const [slug, v] of Object.entries(others.byProblem || {})) {
        const p = out.byProblem[slug] || { ms: 0, count: 0, title: '', difficulty: '', last: 0 };
        p.ms += v.ms;
        p.count += v.count;
        if (!p.difficulty && v.difficulty) p.difficulty = v.difficulty;
        out.byProblem[slug] = p;
      }
    }

    return out;
  }

  /** Sums a trailing window of days, honouring month-rolled keys where present. */
  function sumDays(byDay, days) {
    const cutoff = U.daysAgoKey(days - 1);
    let ms = 0;
    for (const [k, v] of Object.entries(byDay)) {
      if (U.isDayKey(k) && k >= cutoff) ms += v;
    }
    return ms;
  }

  function sumAll(byDay) {
    let ms = 0;
    for (const v of Object.values(byDay)) ms += v;
    return ms;
  }

  /** Consecutive days with any tracked time, counting back from today. */
  function streak(byDay) {
    const hasTime = (i) => (byDay[U.daysAgoKey(i)] || 0) > 0;
    // If today has no time logged yet, start from yesterday so a live streak
    // isn't reported as broken before the day's first session.
    let i = hasTime(0) ? 0 : 1;
    let n = 0;
    for (; i < 3650; i++) {
      if (!hasTime(i)) break;
      n++;
    }
    return n;
  }

  function topProblems(byProblem, limit) {
    return Object.entries(byProblem)
      .map(([slug, v]) => ({
        slug,
        title: v.title || U.titleFromSlug(slug),
        difficulty: v.difficulty || '',
        ms: v.ms,
        count: v.count
      }))
      .sort((a, b) => b.ms - a.ms)
      .slice(0, limit || 10);
  }

  function difficultySplit(byProblem) {
    const out = { Easy: 0, Medium: 0, Hard: 0, Unknown: 0 };
    for (const v of Object.values(byProblem)) {
      out[v.difficulty || 'Unknown'] = (out[v.difficulty || 'Unknown'] || 0) + v.ms;
    }
    return out;
  }

  /** Trailing series of {key, ms} for charts. */
  function dailySeries(byDay, days) {
    const out = [];
    for (let i = days - 1; i >= 0; i--) {
      const key = U.daysAgoKey(i);
      out.push({ key, ms: byDay[key] || 0 });
    }
    return out;
  }

  /** Progress toward the 10,000 hour goal, with a projected completion date. */
  function goal(totalMs, byDay, goalHours) {
    const targetMs = (goalHours || 10000) * 3600000;
    const pct = targetMs > 0 ? Math.min(100, (totalMs / targetMs) * 100) : 0;
    const last30 = sumDays(byDay, 30);
    const perDay = last30 / 30;
    const remaining = Math.max(0, targetMs - totalMs);
    let etaDays = null;
    let etaDate = null;
    if (perDay > 0) {
      etaDays = Math.ceil(remaining / perDay);
      if (etaDays < 365 * 200) etaDate = new Date(U.now() + etaDays * 86400000);
    }
    return {
      targetMs,
      pct,
      remainingMs: remaining,
      hours: totalMs / 3600000,
      goalHours: goalHours || 10000,
      paceMsPerDay: perDay,
      etaDays,
      etaDate: etaDate ? etaDate.toISOString().slice(0, 10) : null
    };
  }

  async function summary() {
    const settings = await LTT.store.getSettings();
    const eff = await effective();
    return {
      settings,
      totalMs: eff.totalMs,
      localMs: eff.localMs,
      remoteMs: eff.remoteMs,
      sessionCount: eff.sessionCount,
      firstSeen: eff.firstSeen,
      todayMs: eff.byDay[U.dayKey(U.now())] || 0,
      weekMs: sumDays(eff.byDay, 7),
      monthMs: sumDays(eff.byDay, 30),
      allDaysMs: sumAll(eff.byDay),
      streak: streak(eff.byDay),
      problemCount: Object.keys(eff.byProblem).length,
      top: topProblems(eff.byProblem, 10),
      difficulty: difficultySplit(eff.byProblem),
      series: dailySeries(eff.byDay, 30),
      goal: goal(eff.totalMs, eff.byDay, settings.goalHours),
      devices: eff.devices,
      syncBytes: eff.syncBytes,
      byDay: eff.byDay,
      byProblem: eff.byProblem
    };
  }

  return { effective, summary, sumDays, sumAll, streak, topProblems, difficultySplit, dailySeries, goal };
})();
