/**
 * Shared constants. Loaded first in every context (background, content, UI pages).
 * Uses a plain global namespace because Firefox content scripts cannot use ES modules.
 */
globalThis.LTT = globalThis.LTT || {};

LTT.C = {
  SCHEMA_VERSION: 1,

  /* ---- storage.local keys ---- */
  K_SETTINGS: 'settings',
  K_DEVICE_ID: 'deviceId',
  K_ACTIVE: 'activeSession',
  K_SESSIONS: 'sessions',       // legacy single-array log, migrated on startup
  K_LOG_INDEX: 'logIndex',      // [{ m: 'YYYY-MM', n: count }], newest month first
  K_LOG_PREFIX: 'log|',         // one key per month: log|YYYY-MM
  K_TOTALS: 'localTotals',
  K_MERGED: 'mergedTotals',
  K_SYNC_STATUS: 'syncStatus',

  /* ---- message types ---- */
  MSG: {
    // content -> background
    ACTIVE: 'ltt:active',
    INACTIVE: 'ltt:inactive',
    HEARTBEAT: 'ltt:heartbeat',
    // ui -> background
    GET_STATE: 'ltt:getState',
    GET_STATS: 'ltt:getStats',
    GET_SESSIONS: 'ltt:getSessions',
    FORCE_SYNC: 'ltt:forceSync',
    SET_SETTINGS: 'ltt:setSettings',
    DISCARD_ACTIVE: 'ltt:discardActive',
    STOP_ACTIVE: 'ltt:stopActive',
    DELETE_DEVICE: 'ltt:deleteDevice',
    ADD_MANUAL: 'ltt:addManual',
    DELETE_SESSION: 'ltt:deleteSession',
    EXPORT: 'ltt:export',
    IMPORT: 'ltt:import',
    RESET_ALL: 'ltt:resetAll'
  },

  /* ---- reasons a session stops or pauses ---- */
  REASON: {
    HIDDEN: 'tab-hidden',
    BLURRED: 'window-blurred',
    NAVIGATED: 'navigated-away',
    SWITCHED: 'switched-problem',
    UNLOADED: 'page-closed',
    TAB_CLOSED: 'tab-closed',
    IDLE: 'user-idle',
    LOCKED: 'screen-locked',
    WATCHDOG: 'watchdog-timeout',
    MANUAL: 'stopped-manually',
    SHUTDOWN: 'browser-closed'
  },

  /* ---- timing ---- */
  HEARTBEAT_MS: 15000,          // content script pings background this often
  WATCHDOG_ALARM_MIN: 1,        // background alarm period (minutes)
  STALE_HEARTBEAT_MS: 75000,    // no ping for this long => session is dead
  MAX_UNCONFIRMED_MS: 25000,    // time credited past the last ping, at most
  PAUSED_EXPIRY_MS: 1800000,    // a session parked >30 min is closed out
  ACTIVITY_THROTTLE_MS: 2000,   // throttle for mousemove/scroll activity pings

  /* ---- defaults ---- */
  DEFAULT_SETTINGS: {
    idleTimeoutSec: 300,        // no input for 5 min => stop counting
    minSessionSec: 15,          // shorter visits are discarded as noise
    requireWindowFocus: true,   // pause when the browser window loses focus
    countOnlyWhenEditorFocused: false, // strict mode: only count while typing in the editor
    syncEnabled: true,
    goalHours: 10000,
    deviceName: ''
    // The raw session log is never trimmed. Every session is kept forever so
    // the history can be re-aggregated any way you like later.
  },

  /* ---- sync layout / budget ---- */
  SYNC: {
    PREFIX: 'v1',
    CHUNK_BYTES: 6800,          // stay under QUOTA_BYTES_PER_ITEM (8192)
    TOTAL_BUDGET: 102400,       // QUOTA_BYTES
    BUDGET_SAFETY: 0.8,         // only use 80% of the quota
    DAY_DETAIL_DAYS: 400,       // keep per-day detail this long, then roll into months
    MIN_PUSH_INTERVAL_MS: 60000,// rate-limit writes to storage.sync
    OTHER_BUCKET: '*other'      // overflow bucket for trimmed problem entries
  },

  PROBLEM_URL_RE: /^\/problems\/([^/?#]+)/
};
