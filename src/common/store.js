/**
 * storage.local access layer.
 *
 * Design note: the MV3 background is an *event page* and can be unloaded at any
 * moment, so nothing here caches mutable state in memory. Every mutation is a
 * queued read-modify-write against storage so a suspend/resume cycle cannot lose
 * or duplicate time.
 */
globalThis.LTT = globalThis.LTT || {};

LTT.store = (function () {
  'use strict';

  const C = LTT.C;
  const U = LTT.util;
  const area = browser.storage.local;
  const queue = U.makeQueue();

  async function get(key, fallback) {
    const res = await area.get(key);
    return Object.prototype.hasOwnProperty.call(res, key) ? res[key] : fallback;
  }

  async function set(key, value) {
    await area.set({ [key]: value });
  }

  function emptyTotals() {
    return {
      totalMs: 0,
      sessionCount: 0,
      firstSeen: null,
      byDay: {},
      byProblem: {}
    };
  }

  async function getSettings() {
    const stored = await get(C.K_SETTINGS, {});
    return Object.assign({}, C.DEFAULT_SETTINGS, stored);
  }

  async function setSettings(patch) {
    return queue(C.K_SETTINGS, async () => {
      const cur = await getSettings();
      const next = Object.assign({}, cur, patch);
      await set(C.K_SETTINGS, next);
      return next;
    });
  }

  /** Stable per-installation id — the unit of conflict-free sync sharding. */
  async function getDeviceId() {
    return queue(C.K_DEVICE_ID, async () => {
      let id = await get(C.K_DEVICE_ID, null);
      if (!id) {
        id = U.uuid().replace(/-/g, '').slice(0, 12);
        await set(C.K_DEVICE_ID, id);
      }
      return id;
    });
  }

  const getActive = () => get(C.K_ACTIVE, null);
  const setActive = (s) => set(C.K_ACTIVE, s);
  const clearActive = () => area.remove(C.K_ACTIVE);

  const getLocalTotals = async () => Object.assign(emptyTotals(), await get(C.K_TOTALS, null));

  /**
   * The raw session log is sharded one key per calendar month.
   *
   * A single growing array would have to be re-serialized on every commit, so
   * by the time a log reached tens of thousands of sessions each finished
   * problem would rewrite megabytes. Sharding bounds every write to the current
   * month, which keeps commits cheap no matter how long the history gets. The
   * log is never trimmed: raw sessions are the durable record, and everything
   * else (totals, per-day, per-problem) is a derived view that could be rebuilt
   * from them.
   */
  const logKey = (monthKey) => C.K_LOG_PREFIX + monthKey;

  const getLogIndex = () => get(C.K_LOG_INDEX, []);
  const countSessions = async () => (await getLogIndex()).reduce((n, e) => n + e.n, 0);

  function bumpIndex(index, monthKey, count) {
    const entry = index.find((e) => e.m === monthKey);
    if (entry) entry.n = count;
    else index.push({ m: monthKey, n: count });
    return index
      .filter((e) => e.n > 0)
      .sort((a, b) => (a.m < b.m ? 1 : a.m > b.m ? -1 : 0));
  }

  /**
   * Keeps a shard ordered newest first.
   *
   * A live session is nearly always the newest thing in its month, so the fast
   * path is a single comparison. Backdated manual entries and imports do arrive
   * out of order though, which is why this cannot just unshift.
   */
  function insertByStart(shard, session) {
    if (!shard.length || session.start >= shard[0].start) {
      shard.unshift(session);
      return shard;
    }
    const at = shard.findIndex((s) => s.start <= session.start);
    if (at === -1) shard.push(session);
    else shard.splice(at, 0, session);
    return shard;
  }

  /**
   * Folds a finished session into this device's running totals and appends it
   * to the raw log. Only ever called from the background page.
   */
  async function commitSession(session) {
    return queue('commit', async () => {
      const totals = Object.assign(emptyTotals(), await get(C.K_TOTALS, null));
      const day = U.dayKey(session.start);
      totals.totalMs += session.ms;
      totals.sessionCount += 1;
      totals.firstSeen = totals.firstSeen ? Math.min(totals.firstSeen, session.start) : session.start;
      totals.byDay[day] = (totals.byDay[day] || 0) + session.ms;

      const p = totals.byProblem[session.slug] || { ms: 0, count: 0, title: '', difficulty: '', last: 0 };
      p.ms += session.ms;
      p.count += 1;
      p.last = Math.max(p.last, session.end);
      if (session.title) p.title = session.title;
      if (session.difficulty) p.difficulty = session.difficulty;
      totals.byProblem[session.slug] = p;

      const mk = U.monthKey(session.start);
      const shard = await get(logKey(mk), []);
      insertByStart(shard, session);
      const index = bumpIndex(await getLogIndex(), mk, shard.length);

      await area.set({
        [C.K_TOTALS]: totals,
        [logKey(mk)]: shard,
        [C.K_LOG_INDEX]: index
      });
      return totals;
    });
  }

  /** Removes a logged session and subtracts it back out of the totals. */
  async function deleteSession(id, start) {
    return queue('commit', async () => {
      const index = await getLogIndex();
      // Try the month the session belongs to first, then fall back to a scan.
      const order = [...new Set([
        ...(start ? [U.monthKey(start)] : []),
        ...index.map((e) => e.m)
      ])];

      for (const mk of order) {
        const shard = await get(logKey(mk), []);
        const idx = shard.findIndex((s) => s.id === id);
        if (idx === -1) continue;
        const [s] = shard.splice(idx, 1);

        const totals = Object.assign(emptyTotals(), await get(C.K_TOTALS, null));
        const day = U.dayKey(s.start);
        totals.totalMs = Math.max(0, totals.totalMs - s.ms);
        totals.sessionCount = Math.max(0, totals.sessionCount - 1);
        if (totals.byDay[day] != null) {
          totals.byDay[day] = Math.max(0, totals.byDay[day] - s.ms);
          if (totals.byDay[day] === 0) delete totals.byDay[day];
        }
        const p = totals.byProblem[s.slug];
        if (p) {
          p.ms = Math.max(0, p.ms - s.ms);
          p.count = Math.max(0, p.count - 1);
          if (p.ms === 0 && p.count === 0) delete totals.byProblem[s.slug];
        }

        const nextIndex = bumpIndex(index, mk, shard.length);
        await area.set({ [C.K_TOTALS]: totals, [C.K_LOG_INDEX]: nextIndex });
        if (shard.length) await area.set({ [logKey(mk)]: shard });
        else await area.remove(logKey(mk));
        return true;
      }
      return false;
    });
  }

  /** A page of the raw log, newest first, walking month shards as needed. */
  async function getSessions(offset, limit) {
    const from = offset || 0;
    const max = limit || 200;
    const index = await getLogIndex();
    const out = [];
    let skipped = 0;

    for (const entry of index) {
      if (out.length >= max) break;
      if (skipped + entry.n <= from) {
        skipped += entry.n;
        continue;
      }
      const shard = await get(logKey(entry.m), []);
      for (const s of shard) {
        if (skipped < from) {
          skipped++;
          continue;
        }
        if (out.length >= max) break;
        out.push(s);
      }
    }
    return out;
  }

  /** The entire raw log. Used for export; can be large by design. */
  async function getAllSessions() {
    const index = await getLogIndex();
    const out = [];
    for (const entry of index) out.push(...await get(logKey(entry.m), []));
    return out;
  }

  /**
   * Moves a pre-sharding log into month shards. Safe to run repeatedly: it
   * merges by session id so a partially migrated log cannot double up.
   */
  async function migrateLegacyLog() {
    return queue('commit', async () => {
      const legacy = await get(C.K_SESSIONS, null);
      if (!Array.isArray(legacy) || !legacy.length) {
        if (legacy) await area.remove(C.K_SESSIONS);
        return 0;
      }

      const buckets = new Map();
      for (const s of legacy) {
        const mk = U.monthKey(s.start);
        if (!buckets.has(mk)) buckets.set(mk, []);
        buckets.get(mk).push(s);
      }

      let index = await getLogIndex();
      for (const [mk, arr] of buckets) {
        const existing = await get(logKey(mk), []);
        const seen = new Set(existing.map((s) => s.id));
        const merged = existing.concat(arr.filter((s) => !seen.has(s.id)));
        merged.sort((a, b) => b.start - a.start);
        await area.set({ [logKey(mk)]: merged });
        index = bumpIndex(index, mk, merged.length);
      }

      await area.set({ [C.K_LOG_INDEX]: index });
      await area.remove(C.K_SESSIONS);
      return legacy.length;
    });
  }
  const getMerged = () => get(C.K_MERGED, null);
  const setMerged = (m) => set(C.K_MERGED, m);
  const getSyncStatus = () => get(C.K_SYNC_STATUS, { lastPush: 0, lastPull: 0, ok: null, error: null, bytes: 0, devices: [] });
  const setSyncStatus = (s) => set(C.K_SYNC_STATUS, s);

  async function replaceAll(data) {
    return queue('commit', async () => {
      await removeAllLogs();
      const sessions = Array.isArray(data.sessions) ? data.sessions : [];
      const buckets = new Map();
      for (const s of sessions) {
        const mk = U.monthKey(s.start);
        if (!buckets.has(mk)) buckets.set(mk, []);
        buckets.get(mk).push(s);
      }
      let index = [];
      for (const [mk, arr] of buckets) {
        arr.sort((a, b) => b.start - a.start);
        await area.set({ [logKey(mk)]: arr });
        index = bumpIndex(index, mk, arr.length);
      }
      await area.set({
        [C.K_TOTALS]: Object.assign(emptyTotals(), data.totals || {}),
        [C.K_LOG_INDEX]: index
      });
    });
  }

  async function removeAllLogs() {
    const index = await getLogIndex();
    const keys = index.map((e) => logKey(e.m));
    if (keys.length) await area.remove(keys);
    await area.remove([C.K_LOG_INDEX, C.K_SESSIONS]);
  }

  async function clearAllLocal() {
    return queue('commit', async () => {
      await removeAllLogs();
      await area.remove([C.K_TOTALS, C.K_ACTIVE, C.K_MERGED]);
    });
  }

  return {
    get, set, queue, emptyTotals,
    getSettings, setSettings, getDeviceId,
    getActive, setActive, clearActive,
    getLocalTotals, commitSession, deleteSession,
    getSessions, getAllSessions, countSessions, getLogIndex, migrateLegacyLog,
    getMerged, setMerged, getSyncStatus, setSyncStatus,
    replaceAll, clearAllLocal
  };
})();
