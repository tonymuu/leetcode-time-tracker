/** Small helpers shared across contexts. No dependencies beyond constants.js. */
globalThis.LTT = globalThis.LTT || {};

LTT.util = (function () {
  'use strict';

  function uuid() {
    if (globalThis.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      const r = (Math.random() * 16) | 0;
      const v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  const now = () => Date.now();

  /** Local-time YYYY-MM-DD (deliberately not UTC: "today" should mean the user's today). */
  function dayKey(ts) {
    const d = new Date(ts);
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${d.getFullYear()}-${m}-${day}`;
  }

  function monthKey(ts) {
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  }

  /** A day key is 10 chars ("2026-07-25"); a rolled-up month key is 7 ("2026-07"). */
  const isDayKey = (k) => k.length === 10;

  function startOfDay(ts) {
    const d = new Date(ts);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }

  function daysAgoKey(n) {
    return dayKey(startOfDay(now()) - n * 86400000);
  }

  /** "1h 23m" / "23m 4s" / "45s" — compact, human readable. */
  function formatDuration(ms, opts) {
    const o = opts || {};
    const total = Math.max(0, Math.round(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h > 0) return o.long ? `${h}h ${m}m ${s}s` : `${h}h ${m}m`;
    if (m > 0) return `${m}m ${s}s`;
    return `${s}s`;
  }

  /** HH:MM:SS for the live session readout. */
  function formatClock(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const mm = String(m).padStart(2, '0');
    const ss = String(s).padStart(2, '0');
    return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  function formatHours(ms) {
    const h = ms / 3600000;
    if (h >= 100) return h.toFixed(0);
    if (h >= 10) return h.toFixed(1);
    return h.toFixed(2);
  }

  function titleFromSlug(slug) {
    return String(slug || '')
      .split('-')
      .filter(Boolean)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(' ');
  }

  function byteLength(str) {
    return new TextEncoder().encode(str).length;
  }

  /**
   * Serializes async mutations so concurrent read-modify-write cycles cannot
   * interleave and lose writes. One chain per key.
   */
  function makeQueue() {
    const chains = new Map();
    return function run(key, fn) {
      const prev = chains.get(key) || Promise.resolve();
      const next = prev.then(fn, fn);
      // Keep the chain alive but never let a rejection poison later work.
      chains.set(key, next.catch(() => {}));
      return next;
    };
  }

  function throttle(fn, wait) {
    let last = 0;
    return function (...args) {
      const t = now();
      if (t - last >= wait) {
        last = t;
        fn.apply(this, args);
      }
    };
  }

  function debounce(fn, wait) {
    let handle = null;
    return function (...args) {
      if (handle) clearTimeout(handle);
      handle = setTimeout(() => {
        handle = null;
        fn.apply(this, args);
      }, wait);
    };
  }

  return {
    uuid, now, dayKey, monthKey, isDayKey, startOfDay, daysAgoKey,
    formatDuration, formatClock, formatHours, titleFromSlug,
    byteLength, makeQueue, throttle, debounce
  };
})();
