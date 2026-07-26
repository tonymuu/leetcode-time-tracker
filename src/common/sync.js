/**
 * Cross-device sync over browser.storage.sync (Firefox Sync).
 *
 * The hard problem with syncing counters is conflict resolution: if the laptop
 * and the desktop both write a single "totals" object, the last writer wins and
 * the other machine's hours vanish. So this module models totals as a
 * grow-only counter (G-Counter CRDT):
 *
 *   - Every device owns an exclusive set of keys, namespaced by its device id.
 *   - A device ONLY ever writes its own keys. It never writes another's.
 *   - The true total is the sum of every device's shard, computed at read time.
 *
 * That makes concurrent writes from any number of devices commutative and
 * lossless, with no locking and no merge conflicts.
 *
 * storage.sync is also small (~100KB total, 8KB per item), so payloads are
 * compacted: seconds instead of milliseconds, per-day detail only for recent
 * days (older days roll up into months), difficulty as an enum, and titles
 * dropped entirely because they can be derived from the slug.
 */
globalThis.LTT = globalThis.LTT || {};

LTT.sync = (function () {
  'use strict';

  const C = LTT.C;
  const U = LTT.util;
  const S = C.SYNC;
  const DIFF_CODE = { Easy: 1, Medium: 2, Hard: 3 };
  const DIFF_NAME = { 1: 'Easy', 2: 'Medium', 3: 'Hard' };

  const metaKey = (id) => `${S.PREFIX}|${id}|meta`;
  const dayKeyN = (id, n) => `${S.PREFIX}|${id}|day|${n}`;
  const probKeyN = (id, n) => `${S.PREFIX}|${id}|prob|${n}`;

  function parseKey(key) {
    const parts = key.split('|');
    if (parts[0] !== S.PREFIX || parts.length < 3) return null;
    return { device: parts[1], kind: parts[2], index: parts[3] ? Number(parts[3]) : 0 };
  }

  /** Splits a flat object into chunks that each stay under the per-item limit. */
  function chunkObject(obj, maxBytes) {
    const chunks = [];
    let cur = {};
    let curBytes = 2; // "{}"
    for (const k of Object.keys(obj)) {
      const entry = JSON.stringify(k) + ':' + JSON.stringify(obj[k]) + ',';
      const size = U.byteLength(entry);
      if (curBytes + size > maxBytes && Object.keys(cur).length > 0) {
        chunks.push(cur);
        cur = {};
        curBytes = 2;
      }
      cur[k] = obj[k];
      curBytes += size;
    }
    if (Object.keys(cur).length > 0) chunks.push(cur);
    return chunks;
  }

  /** Recent days stay per-day; anything older collapses into a month bucket. */
  function buildDayMap(byDay, detailDays) {
    const cutoff = U.daysAgoKey(detailDays);
    const out = {};
    for (const [k, ms] of Object.entries(byDay)) {
      if (!ms) continue;
      const key = k >= cutoff ? k : k.slice(0, 7);
      out[key] = (out[key] || 0) + Math.round(ms / 1000);
    }
    return out;
  }

  /** {slug: [seconds, attempts, difficultyCode]}, largest first, capped to `limit`. */
  function buildProbMap(byProblem, limit) {
    const entries = Object.entries(byProblem)
      .filter(([, v]) => v && v.ms > 0)
      .sort((a, b) => b[1].ms - a[1].ms);

    const out = {};
    let overflowSec = 0;
    let overflowCount = 0;
    entries.forEach(([slug, v], i) => {
      const sec = Math.round(v.ms / 1000);
      if (limit != null && i >= limit) {
        overflowSec += sec;
        overflowCount += v.count || 0;
        return;
      }
      out[slug] = [sec, v.count || 0, DIFF_CODE[v.difficulty] || 0];
    });
    if (overflowSec > 0) out[S.OTHER_BUCKET] = [overflowSec, overflowCount, 0];
    return out;
  }

  function payloadBytes(dayMap, probMap) {
    return U.byteLength(JSON.stringify(dayMap)) + U.byteLength(JSON.stringify(probMap));
  }

  async function readAllRaw() {
    const all = await browser.storage.sync.get(null);
    const devices = new Map();
    for (const [key, value] of Object.entries(all)) {
      const p = parseKey(key);
      if (!p) continue;
      let d = devices.get(p.device);
      if (!d) {
        d = { id: p.device, meta: null, day: {}, prob: {}, bytes: 0 };
        devices.set(p.device, d);
      }
      d.bytes += U.byteLength(key) + U.byteLength(JSON.stringify(value));
      if (p.kind === 'meta') d.meta = value;
      else if (p.kind === 'day') Object.assign(d.day, value);
      else if (p.kind === 'prob') Object.assign(d.prob, value);
    }
    return devices;
  }

  /**
   * Writes this device's shard. Only chunks whose content actually changed are
   * written, and shards that are no longer needed are removed, so repeated
   * pushes with unchanged data cost zero write operations.
   */
  async function push(force) {
    const settings = await LTT.store.getSettings();
    if (!settings.syncEnabled) return { skipped: 'disabled' };

    const status = await LTT.store.getSyncStatus();
    if (!force && U.now() - (status.lastPush || 0) < S.MIN_PUSH_INTERVAL_MS) {
      return { skipped: 'throttled' };
    }

    const deviceId = await LTT.store.getDeviceId();
    const totals = await LTT.store.getLocalTotals();

    try {
      const existing = await readAllRaw();
      const deviceCount = Math.max(1, new Set([...existing.keys(), deviceId]).size);
      const budget = Math.floor((S.TOTAL_BUDGET * S.BUDGET_SAFETY) / deviceCount);

      // Fit the payload into this device's slice of the quota. Problem detail is
      // the elastic part, so it is trimmed first; day history is trimmed only if
      // that is still not enough. Trimming never loses time - it only reduces
      // granularity (overflow goes to the "*other" bucket / month buckets).
      let detailDays = S.DAY_DETAIL_DAYS;
      let limit = null;
      let dayMap = buildDayMap(totals.byDay, detailDays);
      let probMap = buildProbMap(totals.byProblem, limit);

      const problemCount = Object.keys(totals.byProblem).length;
      const trims = [null, 1500, 800, 400, 200, 100, 50];
      for (let i = 1; i < trims.length && payloadBytes(dayMap, probMap) > budget; i++) {
        limit = trims[i];
        probMap = buildProbMap(totals.byProblem, limit);
      }
      const dayTrims = [400, 180, 90, 30, 0];
      for (let i = 1; i < dayTrims.length && payloadBytes(dayMap, probMap) > budget; i++) {
        detailDays = dayTrims[i];
        dayMap = buildDayMap(totals.byDay, detailDays);
      }

      const dayChunks = chunkObject(dayMap, S.CHUNK_BYTES);
      const probChunks = chunkObject(probMap, S.CHUNK_BYTES);
      const meta = {
        v: C.SCHEMA_VERSION,
        name: settings.deviceName || 'Unnamed device',
        totalMs: totals.totalMs,
        sessions: totals.sessionCount,
        firstSeen: totals.firstSeen,
        updatedAt: U.now(),
        dayChunks: dayChunks.length,
        probChunks: probChunks.length,
        trimmed: limit != null || detailDays !== S.DAY_DETAIL_DAYS
      };

      // Diff against what is already stored for this device.
      const mine = existing.get(deviceId);
      const currentRaw = await browser.storage.sync.get(null);
      const toWrite = {};
      const writeIfChanged = (key, value) => {
        const prev = currentRaw[key];
        if (prev === undefined || JSON.stringify(prev) !== JSON.stringify(value)) toWrite[key] = value;
      };
      dayChunks.forEach((c, i) => writeIfChanged(dayKeyN(deviceId, i), c));
      probChunks.forEach((c, i) => writeIfChanged(probKeyN(deviceId, i), c));
      writeIfChanged(metaKey(deviceId), meta);

      const stale = [];
      const prevMeta = currentRaw[metaKey(deviceId)];
      const prevDayChunks = (prevMeta && prevMeta.dayChunks) || (mine ? 64 : 0);
      const prevProbChunks = (prevMeta && prevMeta.probChunks) || (mine ? 64 : 0);
      for (let i = dayChunks.length; i < prevDayChunks; i++) {
        if (currentRaw[dayKeyN(deviceId, i)] !== undefined) stale.push(dayKeyN(deviceId, i));
      }
      for (let i = probChunks.length; i < prevProbChunks; i++) {
        if (currentRaw[probKeyN(deviceId, i)] !== undefined) stale.push(probKeyN(deviceId, i));
      }

      if (stale.length) await browser.storage.sync.remove(stale);
      if (Object.keys(toWrite).length) await browser.storage.sync.set(toWrite);

      await LTT.store.setSyncStatus(Object.assign({}, status, {
        lastPush: U.now(),
        ok: true,
        error: null,
        trimmed: meta.trimmed,
        trimmedProblems: limit != null ? Math.max(0, problemCount - limit) : 0,
        writes: Object.keys(toWrite).length
      }));
      return { written: Object.keys(toWrite).length, removed: stale.length, trimmed: meta.trimmed };
    } catch (err) {
      await LTT.store.setSyncStatus(Object.assign({}, status, {
        lastPush: U.now(), ok: false, error: String((err && err.message) || err)
      }));
      return { error: String((err && err.message) || err) };
    }
  }

  /**
   * Reads every *other* device's shard and folds them into one view.
   *
   * This device's own shard is deliberately excluded: pushes are throttled, so
   * the copy of our data sitting in storage.sync is always slightly stale. The
   * UI layer adds live local totals on top of this (see stats.js), which keeps
   * the displayed numbers exact for this machine and eventually-consistent for
   * the others. Our own shard is still listed under `devices` for management.
   */
  async function pull() {
    const settings = await LTT.store.getSettings();
    if (!settings.syncEnabled) return null;

    try {
      const selfId = await LTT.store.getDeviceId();
      const devices = await readAllRaw();
      const merged = {
        totalMs: 0,
        sessionCount: 0,
        firstSeen: null,
        byDay: {},
        byProblem: {},
        devices: [],
        bytes: 0,
        selfId,
        updatedAt: U.now()
      };

      for (const d of devices.values()) {
        const meta = d.meta || {};
        const isSelf = d.id === selfId;
        merged.bytes += d.bytes;
        merged.devices.push({
          id: d.id,
          name: meta.name || 'Unknown device',
          totalMs: meta.totalMs || 0,
          sessions: meta.sessions || 0,
          updatedAt: meta.updatedAt || 0,
          bytes: d.bytes,
          trimmed: !!meta.trimmed,
          self: isSelf
        });
        if (isSelf) continue;

        merged.totalMs += meta.totalMs || 0;
        merged.sessionCount += meta.sessions || 0;
        if (meta.firstSeen) {
          merged.firstSeen = merged.firstSeen ? Math.min(merged.firstSeen, meta.firstSeen) : meta.firstSeen;
        }

        for (const [k, sec] of Object.entries(d.day)) {
          merged.byDay[k] = (merged.byDay[k] || 0) + sec * 1000;
        }
        for (const [slug, arr] of Object.entries(d.prob)) {
          const [sec, count, code] = Array.isArray(arr) ? arr : [arr, 0, 0];
          const p = merged.byProblem[slug] || { ms: 0, count: 0, title: '', difficulty: '' };
          p.ms += sec * 1000;
          p.count += count || 0;
          if (code && DIFF_NAME[code]) p.difficulty = DIFF_NAME[code];
          merged.byProblem[slug] = p;
        }
      }

      merged.devices.sort((a, b) => b.totalMs - a.totalMs);
      await LTT.store.setMerged(merged);

      const status = await LTT.store.getSyncStatus();
      await LTT.store.setSyncStatus(Object.assign({}, status, {
        lastPull: U.now(), ok: true, error: null,
        bytes: merged.bytes,
        devices: merged.devices.map((d) => ({ id: d.id, name: d.name }))
      }));
      return merged;
    } catch (err) {
      const status = await LTT.store.getSyncStatus();
      await LTT.store.setSyncStatus(Object.assign({}, status, {
        lastPull: U.now(), ok: false, error: String((err && err.message) || err)
      }));
      return null;
    }
  }

  /** Drops a retired device's shard so its quota (and its hours) can be reclaimed. */
  async function deleteDevice(deviceId) {
    const all = await browser.storage.sync.get(null);
    const keys = Object.keys(all).filter((k) => {
      const p = parseKey(k);
      return p && p.device === deviceId;
    });
    if (keys.length) await browser.storage.sync.remove(keys);
    return pull();
  }

  async function clearAllSync() {
    const all = await browser.storage.sync.get(null);
    const keys = Object.keys(all).filter((k) => parseKey(k));
    if (keys.length) await browser.storage.sync.remove(keys);
  }

  return { push, pull, deleteDevice, clearAllSync, parseKey, readAllRaw };
})();
