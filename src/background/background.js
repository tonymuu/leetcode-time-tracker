/**
 * Background event page: owns the session state machine.
 *
 * Firefox MV3 background pages are non-persistent - this script can be torn
 * down between events and re-run from scratch at any time. Therefore:
 *   - No session state lives in memory; storage.local is the single source of truth.
 *   - Time is measured by comparing timestamps, never by a ticking interval,
 *     so a suspend/resume cycle cannot drift or double-count.
 *   - Every mutation goes through one serialized queue to avoid interleaved
 *     read-modify-write races between messages arriving from multiple tabs.
 */
(function () {
  'use strict';

  const C = LTT.C;
  const U = LTT.util;
  const store = LTT.store;

  const withSession = (fn) => store.queue('session', fn);

  /* ------------------------------------------------------------------ *
   * Elapsed-time accounting
   * ------------------------------------------------------------------ */

  /**
   * Time counted so far. The open span is capped shortly after the last ping we
   * received: if the machine slept, the tab froze, or the browser was killed, we
   * must never credit that silent gap as work. This bounds the error on any
   * unclean ending to MAX_UNCONFIRMED_MS.
   */
  function computeElapsed(sess, at) {
    let ms = sess.accumulatedMs || 0;
    if (sess.state === 'running' && sess.runningSince) {
      const cap = (sess.lastHeartbeat || sess.runningSince) + C.MAX_UNCONFIRMED_MS;
      const end = Math.max(sess.runningSince, Math.min(at, cap));
      ms += end - sess.runningSince;
    }
    return ms;
  }

  function newSession(info, tabId, at) {
    return {
      id: U.uuid(),
      slug: info.slug,
      title: info.title || U.titleFromSlug(info.slug),
      difficulty: info.difficulty || '',
      url: info.url || '',
      tabId: tabId != null ? tabId : null,
      start: at,
      runningSince: at,
      accumulatedMs: 0,
      lastHeartbeat: at,
      lastActivityAt: at,
      pausedAt: null,
      pauseReason: null,
      state: 'running'
    };
  }

  /** Closes the open span and marks the session paused at `at`. */
  function pauseAt(sess, reason, at) {
    if (sess.state !== 'running') return sess;
    sess.accumulatedMs = computeElapsed(sess, at);
    sess.state = 'paused';
    sess.runningSince = null;
    sess.pausedAt = at;
    sess.pauseReason = reason;
    return sess;
  }

  function resumeAt(sess, at) {
    if (sess.state === 'running') return sess;
    sess.state = 'running';
    sess.runningSince = at;
    sess.pausedAt = null;
    sess.pauseReason = null;
    return sess;
  }

  /** Finalizes a session: commits it to the log if it is long enough to matter. */
  async function finish(sess, reason, at) {
    const settings = await store.getSettings();
    const ms = computeElapsed(sess, at);
    await store.clearActive();

    if (ms < settings.minSessionSec * 1000) {
      await setBadge(null);
      return { committed: false, ms, reason };
    }

    const record = {
      id: sess.id,
      slug: sess.slug,
      title: sess.title || U.titleFromSlug(sess.slug),
      difficulty: sess.difficulty || '',
      start: sess.start,
      end: Math.max(sess.start, at),
      ms,
      reason,
      device: await store.getDeviceId()
    };
    await store.commitSession(record);
    await setBadge(null);
    schedulePush();
    notifyUi();
    return { committed: true, ms, reason };
  }

  /**
   * Guards every entry point that resumes an existing session.
   *
   * A session that has gone quiet for too long cannot be trusted to continue:
   * the machine may have slept for hours, the tab may have been discarded, or
   * the browser may have been force-quit. In all of those cases the correct
   * answer is to bank the time up to the last thing we actually observed and
   * treat anything after as a new sitting.
   *
   * Returns the session if it is still live, or null if it was closed out.
   */
  async function closeIfStale(sess, at) {
    if (sess.state === 'running') {
      const gap = at - (sess.lastHeartbeat || sess.start);
      if (gap > C.STALE_HEARTBEAT_MS) {
        await finish(sess, C.REASON.WATCHDOG, sess.lastHeartbeat || sess.start);
        return null;
      }
    } else if (sess.pausedAt && at - sess.pausedAt > C.PAUSED_EXPIRY_MS) {
      await finish(sess, sess.pauseReason || C.REASON.IDLE, sess.pausedAt);
      return null;
    }
    return sess;
  }

  async function begin(info, tabId, at) {
    const sess = newSession(info, tabId, at);
    await store.setActive(sess);
    await setBadge(0);
    notifyUi();
    return sess;
  }

  /* ------------------------------------------------------------------ *
   * Badge
   * ------------------------------------------------------------------ */

  /**
   * The toolbar badge is only a few characters wide before Firefox clips it, so
   * the text is kept to three: minutes up to an hour, then whole hours.
   */
  async function setBadge(ms) {
    try {
      if (ms == null) {
        await browser.action.setBadgeText({ text: '' });
        return;
      }
      const mins = Math.floor(ms / 60000);
      const text = mins < 60 ? mins + 'm' : Math.floor(mins / 60) + 'h';
      await browser.action.setBadgeText({ text });
      await browser.action.setBadgeBackgroundColor({ color: '#ffa116' });
      if (browser.action.setBadgeTextColor) {
        await browser.action.setBadgeTextColor({ color: '#1a1a1a' });
      }
    } catch (e) { /* action API unavailable in some contexts */ }
  }

  function notifyUi() {
    // Fire-and-forget: throws when no popup/dashboard is listening, which is normal.
    browser.runtime.sendMessage({ type: 'ltt:changed' }).catch(() => {});
  }

  /* ------------------------------------------------------------------ *
   * Popup focus
   * ------------------------------------------------------------------ */

  /**
   * Opening the toolbar popup moves focus off the page, so the content script
   * correctly reports document.hasFocus() === false. That is not the user
   * walking away though, and pausing the timer the moment you check it would be
   * absurd. So while a popup is connected the page is treated as focused.
   *
   * An in-memory count is safe here: a connected port keeps the event page
   * alive, and Firefox tears the popup down (disconnecting it) as soon as the
   * window genuinely loses focus.
   */
  let popupPorts = 0;
  const uiHoldsFocus = () => popupPorts > 0;

  browser.runtime.onConnect.addListener((port) => {
    if (!port || port.name !== 'ltt-popup') return;
    popupPorts++;
    port.onDisconnect.addListener(() => {
      popupPorts = Math.max(0, popupPorts - 1);
    });
  });

  /* ------------------------------------------------------------------ *
   * Sync scheduling
   * ------------------------------------------------------------------ */

  const schedulePush = U.debounce(() => {
    LTT.sync.push(false).catch(() => {});
  }, 5000);

  const schedulePull = U.debounce(() => {
    LTT.sync.pull().then(notifyUi).catch(() => {});
  }, 1500);

  /* ------------------------------------------------------------------ *
   * Watchdog - the safety net for everything we cannot observe directly
   * ------------------------------------------------------------------ */

  async function watchdog(force) {
    return withSession(async () => {
      const sess = await store.getActive();
      if (!sess) return;
      const now = U.now();

      if (force) {
        // Browser restart: the session ended whenever we last heard from it.
        await finish(sess, C.REASON.SHUTDOWN, sess.lastHeartbeat || sess.start);
        return;
      }

      // Handles a crashed tab, a discarded page, and a session parked so long
      // it cannot plausibly be the same sitting.
      const live = await closeIfStale(sess, now);
      if (live && live.state === 'running') await setBadge(computeElapsed(live, now));
    });
  }

  async function ensureAlarm() {
    try {
      const existing = await browser.alarms.get('ltt-watchdog');
      if (!existing) {
        await browser.alarms.create('ltt-watchdog', { periodInMinutes: C.WATCHDOG_ALARM_MIN });
      }
    } catch (e) { /* ignore */ }
  }

  async function applyIdleInterval() {
    try {
      const settings = await store.getSettings();
      browser.idle.setDetectionInterval(Math.max(15, Math.floor(settings.idleTimeoutSec)));
    } catch (e) { /* ignore */ }
  }

  /* ------------------------------------------------------------------ *
   * Message handlers
   * ------------------------------------------------------------------ */

  const handlers = {
    /** A problem page reports it is visible, focused and ready to be tracked. */
    async [C.MSG.ACTIVE](msg, sender) {
      const tabId = sender && sender.tab ? sender.tab.id : null;
      return withSession(async () => {
        const now = U.now();
        let sess = await store.getActive();
        if (sess) sess = await closeIfStale(sess, now);

        if (sess && sess.slug === msg.slug) {
          sess.tabId = tabId;
          if (msg.title) sess.title = msg.title;
          if (msg.difficulty) sess.difficulty = msg.difficulty;
          if (msg.url) sess.url = msg.url;
          sess.lastHeartbeat = now;
          sess.lastActivityAt = now;
          resumeAt(sess, now);
          await store.setActive(sess);
          await setBadge(computeElapsed(sess, now));
          return { tracking: true, elapsedMs: computeElapsed(sess, now) };
        }

        if (sess) await finish(sess, C.REASON.SWITCHED, now);
        const started = await begin(msg, tabId, now);
        return { tracking: true, elapsedMs: 0, id: started.id };
      });
    },

    /** The page went away or lost the user's attention. */
    async [C.MSG.INACTIVE](msg, sender) {
      const tabId = sender && sender.tab ? sender.tab.id : null;
      return withSession(async () => {
        const sess = await store.getActive();
        if (!sess) return { tracking: false };
        // Ignore stale reports from a tab we are no longer following.
        if (msg.slug && sess.slug !== msg.slug) return { tracking: false };
        if (tabId != null && sess.tabId != null && sess.tabId !== tabId) return { tracking: false };

        const now = U.now();
        const ending = msg.reason === C.REASON.NAVIGATED ||
                       msg.reason === C.REASON.UNLOADED ||
                       msg.reason === C.REASON.MANUAL;

        // The page lost focus only because the popup took it. Keep counting.
        if (!ending && msg.reason === C.REASON.BLURRED && uiHoldsFocus()) {
          return { tracking: true, state: sess.state, ignored: 'popup-open' };
        }

        if (ending) {
          const res = await finish(sess, msg.reason, now);
          return { tracking: false, committed: res.committed, ms: res.ms };
        }

        pauseAt(sess, msg.reason, msg.at && msg.at <= now ? msg.at : now);
        sess.lastHeartbeat = now;
        await store.setActive(sess);
        await setBadge(null);
        notifyUi();
        return { tracking: true, state: 'paused' };
      });
    },

    /**
     * Periodic ping while a problem page is open. Doubles as the idle detector
     * and the resume trigger, so the state machine has exactly one driver.
     */
    async [C.MSG.HEARTBEAT](msg, sender) {
      const tabId = sender && sender.tab ? sender.tab.id : null;
      return withSession(async () => {
        let sess = await store.getActive();
        const now = U.now();
        if (!sess || sess.slug !== msg.slug) {
          // Background lost the session (restart, watchdog); tell the content
          // script to re-announce itself rather than silently dropping time.
          return { tracking: false };
        }

        const settings = await store.getSettings();

        // Check staleness *before* refreshing lastHeartbeat. A ping arriving
        // after a long silence means the machine slept or the page froze; the
        // gap is not work and must not be credited to the open span.
        sess = await closeIfStale(sess, now);
        if (!sess) {
          const attentiveNow = !!msg.visible &&
            (!settings.requireWindowFocus || !!msg.focused || uiHoldsFocus());
          if (!attentiveNow) return { tracking: false };
          const started = await begin(msg, tabId, now);
          return { tracking: true, state: 'running', elapsedMs: 0, id: started.id };
        }

        if (tabId != null) sess.tabId = tabId;
        sess.lastHeartbeat = now;
        if (msg.lastActivityAt) {
          sess.lastActivityAt = Math.max(sess.lastActivityAt || 0, Math.min(msg.lastActivityAt, now));
        }
        if (msg.title) sess.title = msg.title;
        if (msg.difficulty) sess.difficulty = msg.difficulty;

        const idleFor = now - (sess.lastActivityAt || now);
        const idleLimit = settings.idleTimeoutSec * 1000;
        const strictBlocked = settings.countOnlyWhenEditorFocused &&
          !msg.editorFocused && !uiHoldsFocus();
        const hasFocus = !!msg.focused || uiHoldsFocus();
        const attentive = !!msg.visible && (!settings.requireWindowFocus || hasFocus);

        if (sess.state === 'running') {
          if (idleFor > idleLimit) {
            // Rewind to the last real interaction - do not credit idle minutes.
            pauseAt(sess, C.REASON.IDLE, sess.lastActivityAt);
          } else if (!attentive) {
            pauseAt(sess, msg.visible ? C.REASON.BLURRED : C.REASON.HIDDEN, now);
          } else if (strictBlocked) {
            pauseAt(sess, 'editor-unfocused', now);
          }
        } else if (attentive && idleFor <= idleLimit && !strictBlocked) {
          // Resume from when the user actually interacted, not from when this
          // heartbeat happened to notice. Clamped to the pause point so the
          // paused span can never be counted twice.
          const resumeFrom = Math.min(now, Math.max(sess.pausedAt || 0, sess.lastActivityAt || now));
          resumeAt(sess, resumeFrom);
        }

        await store.setActive(sess);
        const elapsed = computeElapsed(sess, now);
        await setBadge(sess.state === 'running' ? elapsed : null);
        return { tracking: true, state: sess.state, elapsedMs: elapsed };
      });
    },

    async [C.MSG.GET_STATE]() {
      const sess = await store.getActive();
      const settings = await store.getSettings();
      const now = U.now();
      return {
        active: sess ? {
          slug: sess.slug,
          title: sess.title,
          difficulty: sess.difficulty,
          state: sess.state,
          pauseReason: sess.pauseReason,
          start: sess.start,
          elapsedMs: computeElapsed(sess, now)
        } : null,
        settings
      };
    },

    async [C.MSG.GET_STATS]() {
      const summary = await LTT.stats.summary();
      const sess = await store.getActive();
      const status = await store.getSyncStatus();
      summary.active = sess ? {
        slug: sess.slug,
        title: sess.title,
        difficulty: sess.difficulty,
        state: sess.state,
        pauseReason: sess.pauseReason,
        elapsedMs: computeElapsed(sess, U.now())
      } : null;
      summary.syncStatus = status;
      summary.deviceId = await store.getDeviceId();
      return summary;
    },

    async [C.MSG.GET_SESSIONS](msg) {
      const offset = msg.offset || 0;
      const limit = msg.limit || 200;
      const [sessions, total] = await Promise.all([
        store.getSessions(offset, limit),
        store.countSessions()
      ]);
      return { total, sessions };
    },

    async [C.MSG.STOP_ACTIVE]() {
      return withSession(async () => {
        const sess = await store.getActive();
        if (!sess) return { stopped: false };
        const res = await finish(sess, C.REASON.MANUAL, U.now());
        return { stopped: true, committed: res.committed, ms: res.ms };
      });
    },

    async [C.MSG.DISCARD_ACTIVE]() {
      return withSession(async () => {
        await store.clearActive();
        await setBadge(null);
        notifyUi();
        return { discarded: true };
      });
    },

    async [C.MSG.SET_SETTINGS](msg) {
      const next = await store.setSettings(msg.patch || {});
      await applyIdleInterval();
      if (msg.patch && Object.prototype.hasOwnProperty.call(msg.patch, 'syncEnabled')) {
        if (next.syncEnabled) {
          await LTT.sync.push(true);
          await LTT.sync.pull();
        }
      } else {
        schedulePush();
      }
      notifyUi();
      return next;
    },

    async [C.MSG.FORCE_SYNC]() {
      const pushed = await LTT.sync.push(true);
      const merged = await LTT.sync.pull();
      notifyUi();
      return { pushed, devices: merged ? merged.devices : [] };
    },

    async [C.MSG.DELETE_DEVICE](msg) {
      await LTT.sync.deleteDevice(msg.deviceId);
      notifyUi();
      return { ok: true };
    },

    /** Backfill hours logged before the extension existed (or done off-browser). */
    async [C.MSG.ADD_MANUAL](msg) {
      const ms = Math.max(0, Math.round(Number(msg.minutes) * 60000));
      if (!ms) return { ok: false, error: 'Duration must be greater than zero.' };
      const slug = String(msg.slug || 'manual-entry').trim().toLowerCase().replace(/\s+/g, '-');
      const at = msg.at ? new Date(msg.at + 'T12:00:00').getTime() : U.now();
      if (Number.isNaN(at)) return { ok: false, error: 'Invalid date.' };
      await store.commitSession({
        id: U.uuid(),
        slug,
        title: msg.title || U.titleFromSlug(slug),
        difficulty: msg.difficulty || '',
        start: at,
        end: at + ms,
        ms,
        reason: 'manual',
        manual: true,
        device: await store.getDeviceId()
      });
      schedulePush();
      notifyUi();
      return { ok: true, ms };
    },

    async [C.MSG.DELETE_SESSION](msg) {
      const ok = await store.deleteSession(msg.id, msg.start);
      schedulePush();
      notifyUi();
      return { ok };
    },

    async [C.MSG.EXPORT]() {
      return {
        format: 'leetcode-time-tracker',
        version: C.SCHEMA_VERSION,
        exportedAt: new Date().toISOString(),
        deviceId: await store.getDeviceId(),
        settings: await store.getSettings(),
        totals: await store.getLocalTotals(),
        sessions: await store.getAllSessions()
      };
    },

    async [C.MSG.IMPORT](msg) {
      const data = msg.data;
      if (!data || data.format !== 'leetcode-time-tracker') {
        return { ok: false, error: 'Not a LeetCode Time Tracker export file.' };
      }
      await store.replaceAll({ totals: data.totals, sessions: data.sessions });
      await LTT.sync.push(true);
      await LTT.sync.pull();
      notifyUi();
      return { ok: true };
    },

    async [C.MSG.RESET_ALL](msg) {
      await store.clearAllLocal();
      if (msg.includeSync) await LTT.sync.clearAllSync();
      await setBadge(null);
      await LTT.sync.pull();
      notifyUi();
      return { ok: true };
    }
  };

  browser.runtime.onMessage.addListener((msg, sender) => {
    if (!msg || !msg.type) return undefined;
    const handler = handlers[msg.type];
    if (!handler) return undefined;
    // Returning a promise is how Firefox delivers an async response.
    return handler(msg, sender).catch((err) => ({ error: String((err && err.message) || err) }));
  });

  /* ------------------------------------------------------------------ *
   * Browser events
   * ------------------------------------------------------------------ */

  browser.tabs.onRemoved.addListener((tabId) => {
    withSession(async () => {
      const sess = await store.getActive();
      if (!sess || sess.tabId !== tabId) return;
      await finish(sess, C.REASON.TAB_CLOSED, U.now());
    });
  });

  browser.idle.onStateChanged.addListener((state) => {
    if (state === 'active') return; // the heartbeat handles resuming
    withSession(async () => {
      const sess = await store.getActive();
      if (!sess || sess.state !== 'running') return;
      const now = U.now();
      // The OS only tells us *now* that the user went away some time ago, so
      // stop the clock at their last observed interaction, not at this moment.
      const at = Math.min(now, Math.max(sess.lastActivityAt || 0, sess.runningSince || 0));
      pauseAt(sess, state === 'locked' ? C.REASON.LOCKED : C.REASON.IDLE, at || now);
      await store.setActive(sess);
      await setBadge(null);
      notifyUi();
    });
  });

  browser.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name !== 'ltt-watchdog') return;
    watchdog(false).catch(() => {});
    LTT.sync.push(false).catch(() => {});
  });

  browser.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    const relevant = Object.keys(changes).some((k) => LTT.sync.parseKey(k));
    if (relevant) schedulePull();
  });

  browser.runtime.onStartup.addListener(() => {
    // Any session still marked active died when the browser closed.
    watchdog(true).catch(() => {});
    init();
  });

  browser.runtime.onInstalled.addListener(() => {
    init();
    store.getSettings().then((s) => {
      if (!s.deviceName) {
        const guess = navigator.platform || 'This device';
        store.setSettings({ deviceName: guess });
      }
    });
  });

  async function init() {
    await ensureAlarm();
    await applyIdleInterval();
    await store.getDeviceId();
    await store.migrateLegacyLog().catch(() => {});
    LTT.sync.pull().catch(() => {});
  }

  // Runs on every event-page revival. watchdog(false) is safe here because it
  // only finalizes sessions that are genuinely stale.
  init().catch(() => {});
  watchdog(false).catch(() => {});
})();
