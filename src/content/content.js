/**
 * Content script: decides whether the user is *actually* working on a problem
 * right now, and reports that to the background page.
 *
 * It runs on all of leetcode.com (not just /problems/*) because Firefox injects
 * content scripts based on the URL at load time - if we only matched problem
 * pages, navigating client-side from the problem set into a problem would never
 * inject anything and the visit would go untracked.
 *
 * The script itself keeps no timing state. It only reports observations
 * (visible / focused / last input / which problem); all accounting happens in
 * the background page, which survives this page being torn down.
 */
(function () {
  'use strict';

  const C = LTT.C;
  const U = LTT.util;

  let currentSlug = null;
  let lastActivityAt = U.now();
  let lastHref = location.href;
  let heartbeatTimer = null;
  let navTimer = null;
  let disconnected = false;

  /* ------------------------------------------------------------------ *
   * Page inspection
   * ------------------------------------------------------------------ */

  function slugOf(pathname) {
    const m = C.PROBLEM_URL_RE.exec(pathname);
    return m ? m[1] : null;
  }

  function readTitle() {
    // "(3) Two Sum - LeetCode" -> "Two Sum"
    let t = (document.title || '')
      .replace(/^\(\d+\)\s*/, '')
      .replace(/\s*[-–|]\s*LeetCode.*$/i, '')
      .trim();
    if (!t || /^leetcode$/i.test(t)) t = currentSlug ? U.titleFromSlug(currentSlug) : '';
    return t;
  }

  function readDifficulty() {
    const tagged = document.querySelector('[class*="text-difficulty-"]');
    if (tagged) {
      const cls = tagged.getAttribute('class') || '';
      const m = /text-difficulty-(easy|medium|hard)/i.exec(cls);
      if (m) return m[1].charAt(0).toUpperCase() + m[1].slice(1).toLowerCase();
    }
    // Fallback for older/alternate layouts: a small standalone Easy/Medium/Hard chip.
    const candidates = document.querySelectorAll('div,span,p,a');
    for (let i = 0; i < candidates.length && i < 2000; i++) {
      const el = candidates[i];
      if (el.children.length) continue;
      const text = (el.textContent || '').trim();
      if (text === 'Easy' || text === 'Medium' || text === 'Hard') return text;
    }
    return '';
  }

  /** Is the caret inside the code editor? Monaco is current; CodeMirror is legacy. */
  function isEditorFocused() {
    const el = document.activeElement;
    if (!el) return false;
    if (el.closest && (el.closest('.monaco-editor') || el.closest('.cm-editor') || el.closest('.CodeMirror'))) {
      return true;
    }
    const tag = (el.tagName || '').toLowerCase();
    return tag === 'textarea' || el.isContentEditable === true;
  }

  const isVisible = () => document.visibilityState === 'visible';
  const isFocused = () => document.hasFocus();
  const isAttentive = () => isVisible() && isFocused();

  /* ------------------------------------------------------------------ *
   * Messaging
   * ------------------------------------------------------------------ */

  function send(type, payload) {
    if (disconnected) return Promise.resolve(null);
    try {
      return browser.runtime.sendMessage(Object.assign({ type }, payload)).catch(() => {
        // The extension was reloaded/updated out from under this page.
        teardown();
        return null;
      });
    } catch (e) {
      teardown();
      return Promise.resolve(null);
    }
  }

  function teardown() {
    disconnected = true;
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (navTimer) clearInterval(navTimer);
    heartbeatTimer = null;
    navTimer = null;
  }

  function announceActive() {
    if (!currentSlug) return Promise.resolve(null);
    return send(C.MSG.ACTIVE, {
      slug: currentSlug,
      title: readTitle(),
      difficulty: readDifficulty(),
      url: location.href
    });
  }

  function announceInactive(reason, slug) {
    const s = slug || currentSlug;
    if (!s) return Promise.resolve(null);
    return send(C.MSG.INACTIVE, { slug: s, reason, at: U.now() });
  }

  function heartbeat() {
    if (!currentSlug) return;
    send(C.MSG.HEARTBEAT, {
      slug: currentSlug,
      lastActivityAt,
      editorFocused: isEditorFocused(),
      visible: isVisible(),
      focused: isFocused(),
      title: readTitle(),
      difficulty: readDifficulty()
    }).then((res) => {
      // The background forgot about us (restart, watchdog, or it closed the
      // session as stale). Re-announce instead of silently stopping the clock.
      if (res && res.tracking === false && isAttentive()) announceActive();
    });
  }

  /* ------------------------------------------------------------------ *
   * Navigation
   * ------------------------------------------------------------------ */

  /**
   * LeetCode is a single-page app. History patching does not work reliably from
   * a Firefox content script (the page's `history` object lives behind Xrays),
   * so we poll the URL - cheap, and it catches every kind of client-side nav.
   */
  async function checkNavigation() {
    if (location.href === lastHref) return;
    lastHref = location.href;
    const next = slugOf(location.pathname);
    if (next === currentSlug) return;

    const previous = currentSlug;
    currentSlug = next;

    if (previous) {
      // Ends the previous session explicitly rather than letting it time out.
      await announceInactive(C.REASON.NAVIGATED, previous);
    }
    if (currentSlug && isAttentive()) await announceActive();
  }

  /* ------------------------------------------------------------------ *
   * Attention + activity
   * ------------------------------------------------------------------ */

  function onAttentionChange() {
    if (!currentSlug) return;
    if (isAttentive()) {
      lastActivityAt = U.now();
      announceActive();
    } else {
      announceInactive(isVisible() ? C.REASON.BLURRED : C.REASON.HIDDEN);
    }
  }

  const markActivity = () => { lastActivityAt = U.now(); };
  const markActivityThrottled = U.throttle(markActivity, C.ACTIVITY_THROTTLE_MS);

  function bindActivity() {
    const passive = { passive: true, capture: true };
    // Discrete, intentional input counts immediately.
    ['keydown', 'mousedown', 'click', 'touchstart', 'input', 'paste'].forEach((ev) => {
      window.addEventListener(ev, markActivity, passive);
    });
    // Continuous signals are throttled so they cost nothing.
    ['mousemove', 'wheel', 'scroll'].forEach((ev) => {
      window.addEventListener(ev, markActivityThrottled, passive);
    });
    // Focusing the editor is the strongest "I am working" signal there is.
    window.addEventListener('focusin', () => {
      if (isEditorFocused()) {
        markActivity();
        if (currentSlug && isAttentive()) announceActive();
      }
    }, passive);
  }

  /* ------------------------------------------------------------------ *
   * Startup
   * ------------------------------------------------------------------ */

  function start() {
    currentSlug = slugOf(location.pathname);
    bindActivity();

    document.addEventListener('visibilitychange', onAttentionChange);
    window.addEventListener('focus', onAttentionChange);
    window.addEventListener('blur', onAttentionChange);
    window.addEventListener('popstate', () => { checkNavigation(); });

    // pagehide covers tab close, reload and real navigations. Delivery is
    // best-effort during unload, which is why the background also watches
    // tabs.onRemoved and runs a staleness watchdog.
    window.addEventListener('pagehide', () => {
      if (currentSlug) announceInactive(C.REASON.UNLOADED);
    });

    navTimer = setInterval(checkNavigation, 500);
    heartbeatTimer = setInterval(heartbeat, C.HEARTBEAT_MS);

    if (currentSlug && isAttentive()) announceActive();
  }

  start();
})();
