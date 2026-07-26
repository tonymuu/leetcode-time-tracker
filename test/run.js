/**
 * Behavioural tests for the session state machine and the sync merge.
 *
 * These drive the real background.js against a fake WebExtension API and a
 * controllable clock, so the timing rules are verified rather than assumed.
 *
 * Run with:  node test/run.js
 */
const assert = require('assert');
const { createEnv, makeStorageArea } = require('./harness');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const MIN = 60000;
const SEC = 1000;

/** Boots an environment with settings applied and sync off unless asked for. */
async function boot(settings) {
  const env = createEnv();
  await env.flush();
  const C = env.LTT.C;
  await env.send({
    type: C.MSG.SET_SETTINGS,
    patch: Object.assign({ syncEnabled: false, deviceName: 'Test', minSessionSec: 15 }, settings || {})
  });
  await env.flush();
  return env;
}

const active = (env, slug, extra) =>
  env.send(Object.assign({ type: env.LTT.C.MSG.ACTIVE, slug, title: env.LTT.util.titleFromSlug(slug) }, extra),
    { tab: { id: 1 } });

const beat = (env, slug, extra) =>
  env.send(Object.assign({
    type: env.LTT.C.MSG.HEARTBEAT,
    slug,
    visible: true,
    focused: true,
    editorFocused: true,
    lastActivityAt: env.state.now
  }, extra), { tab: { id: 1 } });

/**
 * Simulates the page being open for `ms`, with the heartbeat the content script
 * really sends every 15 seconds. Tests must not jump the clock without
 * heartbeats unless the silent gap is itself the thing under test.
 */
async function work(env, slug, ms, extra) {
  const step = 15 * SEC;
  let left = ms;
  while (left > 0) {
    const d = Math.min(step, left);
    env.advance(d);
    left -= d;
    await beat(env, slug, extra);
  }
}

const stats = (env) => env.send({ type: env.LTT.C.MSG.GET_STATS });
const inactive = (env, slug, reason, tabId) =>
  env.send({ type: env.LTT.C.MSG.INACTIVE, slug, reason }, { tab: { id: tabId == null ? 1 : tabId } });

/* ------------------------------------------------------------------ *
 * Timing
 * ------------------------------------------------------------------ */

test('counts time while a problem page is active and heartbeating', async () => {
  const env = await boot();
  await active(env, 'two-sum');
  await work(env, 'two-sum', 2 * MIN);

  const s = await stats(env);
  assert.strictEqual(s.active.state, 'running');
  assert.strictEqual(s.active.elapsedMs, 2 * MIN, 'should have counted exactly 2 minutes');
});

test('commits the session when navigating to another problem', async () => {
  const env = await boot();
  await active(env, 'two-sum');
  await work(env, 'two-sum', 5 * MIN);
  await inactive(env, 'two-sum', env.LTT.C.REASON.NAVIGATED);
  await env.flush();

  const s = await stats(env);
  assert.strictEqual(s.active, null, 'no session should remain active');
  assert.strictEqual(s.totalMs, 5 * MIN);
  assert.strictEqual(s.sessionCount, 1);
  assert.strictEqual(s.byProblem['two-sum'].ms, 5 * MIN);
});

test('switching problems without an explicit stop closes the previous one', async () => {
  const env = await boot();
  await active(env, 'two-sum');
  await work(env, 'two-sum', 3 * MIN);

  await active(env, 'add-two-numbers');
  await env.flush();

  const s = await stats(env);
  assert.strictEqual(s.byProblem['two-sum'].ms, 3 * MIN);
  assert.strictEqual(s.active.slug, 'add-two-numbers');
  assert.strictEqual(s.active.elapsedMs, 0);
});

test('pauses when the tab is hidden and resumes without counting the gap', async () => {
  const env = await boot();
  await active(env, 'two-sum');
  await work(env, 'two-sum', 2 * MIN);

  await inactive(env, 'two-sum', env.LTT.C.REASON.HIDDEN);
  let s = await stats(env);
  assert.strictEqual(s.active.state, 'paused');

  // 20 minutes spent in another tab.
  env.advance(20 * MIN);
  await active(env, 'two-sum');
  await work(env, 'two-sum', 1 * MIN);

  s = await stats(env);
  assert.strictEqual(s.active.state, 'running');
  assert.strictEqual(s.active.elapsedMs, 3 * MIN, 'the 20 minute gap must not be counted');
});

test('idle time is rewound to the last real interaction', async () => {
  const env = await boot({ idleTimeoutSec: 300 });
  await active(env, 'two-sum');
  await work(env, 'two-sum', 2 * MIN);

  // The page keeps heartbeating, but the user has stopped touching anything.
  const lastInput = env.state.now;
  await work(env, 'two-sum', 6 * MIN, { lastActivityAt: lastInput });

  const s = await stats(env);
  assert.strictEqual(s.active.state, 'paused');
  assert.strictEqual(s.active.pauseReason, env.LTT.C.REASON.IDLE);
  assert.strictEqual(s.active.elapsedMs, 2 * MIN, 'only time up to the last interaction counts');
});

test('resumes counting after idle once the user types again', async () => {
  const env = await boot({ idleTimeoutSec: 60 });
  await active(env, 'two-sum');
  const lastInput = env.state.now;

  await work(env, 'two-sum', 3 * MIN, { lastActivityAt: lastInput });
  let s = await stats(env);
  assert.strictEqual(s.active.state, 'paused');

  await work(env, 'two-sum', 1 * MIN);
  s = await stats(env);
  assert.strictEqual(s.active.state, 'running');
  // The clock restarts at the interaction that ended the idle stretch, so the
  // result lands within one heartbeat of the minute actually worked.
  assert.ok(s.active.elapsedMs >= 45 * SEC && s.active.elapsedMs <= 60 * SEC,
    'idle stretch excluded, new work counted, got ' + s.active.elapsedMs);
});

test('window focus requirement can be turned off', async () => {
  const env = await boot({ requireWindowFocus: false });
  await active(env, 'two-sum');
  await work(env, 'two-sum', 2 * MIN, { focused: false });

  const s = await stats(env);
  assert.strictEqual(s.active.state, 'running', 'unfocused window should still count when configured');
  assert.strictEqual(s.active.elapsedMs, 2 * MIN);
});

test('window blur pauses the clock by default', async () => {
  const env = await boot({ requireWindowFocus: true });
  await active(env, 'two-sum');
  await work(env, 'two-sum', 2 * MIN);
  await work(env, 'two-sum', 15 * SEC, { focused: false });

  const s = await stats(env);
  assert.strictEqual(s.active.state, 'paused');
  assert.strictEqual(s.active.pauseReason, env.LTT.C.REASON.BLURRED);
});

test('strict mode counts only while the editor is focused', async () => {
  const env = await boot({ countOnlyWhenEditorFocused: true });
  await active(env, 'two-sum');
  // Five minutes reading the problem statement.
  await work(env, 'two-sum', 5 * MIN, { editorFocused: false });

  let s = await stats(env);
  assert.strictEqual(s.active.state, 'paused');

  // Two minutes actually writing code.
  await work(env, 'two-sum', 2 * MIN, { editorFocused: true });
  s = await stats(env);
  assert.strictEqual(s.active.state, 'running');
  assert.ok(s.active.elapsedMs <= 2.5 * MIN,
    'reading time must be excluded, got ' + s.active.elapsedMs);
  assert.ok(s.active.elapsedMs >= 1.5 * MIN, 'coding time must be counted');
});

test('closing the tab commits the session', async () => {
  const env = await boot();
  await active(env, 'two-sum');
  await work(env, 'two-sum', 4 * MIN);

  await env.fireTabRemoved(1);
  await env.flush();

  const s = await stats(env);
  assert.strictEqual(s.active, null);
  assert.strictEqual(s.totalMs, 4 * MIN);
});

test('closing an unrelated tab does not touch the session', async () => {
  const env = await boot();
  await active(env, 'two-sum');
  await work(env, 'two-sum', 4 * MIN);

  await env.fireTabRemoved(99);
  await env.flush();

  const s = await stats(env);
  assert.ok(s.active, 'session should survive an unrelated tab closing');
  assert.strictEqual(s.totalMs, 0);
});

test('page unload commits the session', async () => {
  const env = await boot();
  await active(env, 'two-sum');
  await work(env, 'two-sum', 90 * SEC);
  await inactive(env, 'two-sum', env.LTT.C.REASON.UNLOADED);
  await env.flush();

  const s = await stats(env);
  assert.strictEqual(s.active, null);
  assert.strictEqual(s.totalMs, 90 * SEC);
});

test('a crashed tab is closed out by the watchdog at the last heartbeat', async () => {
  const env = await boot();
  await active(env, 'two-sum');
  await work(env, 'two-sum', 10 * MIN);

  // Nothing more is ever heard from the page.
  env.advance(30 * MIN);
  await env.fireAlarm('ltt-watchdog');
  await env.flush();

  const s = await stats(env);
  assert.strictEqual(s.active, null);
  assert.strictEqual(s.totalMs, 10 * MIN, 'the silent 30 minutes must not be credited');
  const sessions = await env.send({ type: env.LTT.C.MSG.GET_SESSIONS, limit: 10 });
  assert.strictEqual(sessions.sessions[0].reason, env.LTT.C.REASON.WATCHDOG);
});

test('a sleeping machine does not accrue time', async () => {
  const env = await boot();
  await active(env, 'two-sum');
  await work(env, 'two-sum', 5 * MIN);

  // Laptop lid closes for eight hours, then the same page reports back in.
  env.advance(8 * 60 * MIN);
  await beat(env, 'two-sum');
  await env.flush();

  const s = await stats(env);
  assert.strictEqual(s.totalMs, 5 * MIN, 'sleep time must not be counted');
  assert.ok(s.active, 'a fresh session should have started on wake');
  assert.strictEqual(s.active.elapsedMs, 0);
});

test('browser restart closes a dangling session at its last heartbeat', async () => {
  const env = await boot();
  await active(env, 'two-sum');
  await work(env, 'two-sum', 7 * MIN);

  env.advance(6 * 60 * MIN); // machine was off
  await env.fireStartup();
  await env.flush();

  const s = await stats(env);
  assert.strictEqual(s.active, null);
  assert.strictEqual(s.totalMs, 7 * MIN);
  const sessions = await env.send({ type: env.LTT.C.MSG.GET_SESSIONS, limit: 10 });
  assert.strictEqual(sessions.sessions[0].reason, env.LTT.C.REASON.SHUTDOWN);
});

test('OS idle notification rewinds to the last interaction', async () => {
  const env = await boot();
  await active(env, 'two-sum');
  await work(env, 'two-sum', 60 * SEC);

  env.advance(4 * MIN);
  await env.fireIdle('idle');
  await env.flush();

  const s = await stats(env);
  assert.strictEqual(s.active.state, 'paused');
  assert.strictEqual(s.active.elapsedMs, 60 * SEC);
});

test('sessions below the minimum are discarded', async () => {
  const env = await boot({ minSessionSec: 30 });
  await active(env, 'two-sum');
  env.advance(9 * SEC);
  await inactive(env, 'two-sum', env.LTT.C.REASON.NAVIGATED);
  await env.flush();

  const s = await stats(env);
  assert.strictEqual(s.totalMs, 0, 'a 9 second glance should not be logged');
  assert.strictEqual(s.sessionCount, 0);
});

test('revisiting a problem accumulates across sessions', async () => {
  const env = await boot();
  for (const mins of [4, 6, 5]) {
    await active(env, 'two-sum');
    await work(env, 'two-sum', mins * MIN);
    await inactive(env, 'two-sum', env.LTT.C.REASON.NAVIGATED);
    await env.flush();
  }
  const s = await stats(env);
  assert.strictEqual(s.byProblem['two-sum'].ms, 15 * MIN);
  assert.strictEqual(s.byProblem['two-sum'].count, 3);
  assert.strictEqual(s.sessionCount, 3);
});

test('a stale INACTIVE from an old tab cannot kill the current session', async () => {
  const env = await boot();
  await active(env, 'two-sum');
  await work(env, 'two-sum', 2 * MIN);

  // A different tab, showing a different problem, reports it went away.
  await inactive(env, 'valid-parentheses', env.LTT.C.REASON.UNLOADED, 7);
  await env.flush();

  const s = await stats(env);
  assert.ok(s.active, 'the live session should be untouched');
  assert.strictEqual(s.active.slug, 'two-sum');
  assert.strictEqual(s.totalMs, 0);
});

test('concurrent messages do not lose time (serialized writes)', async () => {
  const env = await boot();
  await active(env, 'two-sum');
  env.advance(1 * MIN);
  await Promise.all([
    beat(env, 'two-sum'),
    beat(env, 'two-sum'),
    beat(env, 'two-sum'),
    beat(env, 'two-sum')
  ]);
  const s = await stats(env);
  assert.strictEqual(s.active.elapsedMs, 1 * MIN);
  assert.strictEqual(s.active.state, 'running');
});

test('manual stop banks the time', async () => {
  const env = await boot();
  await active(env, 'two-sum');
  await work(env, 'two-sum', 12 * MIN);
  await env.send({ type: env.LTT.C.MSG.STOP_ACTIVE });
  await env.flush();

  const s = await stats(env);
  assert.strictEqual(s.active, null);
  assert.strictEqual(s.totalMs, 12 * MIN);
});

test('an unclean ending credits at most one grace window of unseen time', async () => {
  const env = await boot();
  const C = env.LTT.C;
  await active(env, 'two-sum');
  await work(env, 'two-sum', 3 * MIN);

  // The page dies silently, then the tab is closed ten minutes later.
  env.advance(10 * MIN);
  await env.fireTabRemoved(1);
  await env.flush();

  const s = await stats(env);
  assert.ok(s.totalMs >= 3 * MIN, 'real work must be kept');
  assert.ok(s.totalMs <= 3 * MIN + C.MAX_UNCONFIRMED_MS,
    'unobserved time must be bounded, got ' + s.totalMs);
});

/* ------------------------------------------------------------------ *
 * Stats
 * ------------------------------------------------------------------ */

test('manual entries backfill history and count toward the goal', async () => {
  const env = await boot();
  const res = await env.send({
    type: env.LTT.C.MSG.ADD_MANUAL,
    slug: 'past-grinding', minutes: 6000, at: '2025-01-15', difficulty: 'Hard'
  });
  assert.ok(res.ok);
  const s = await stats(env);
  assert.strictEqual(s.totalMs, 6000 * MIN);
  assert.strictEqual(s.goal.hours, 100);
  assert.strictEqual(s.difficulty.Hard, 6000 * MIN);
});

test('deleting a session subtracts its time everywhere', async () => {
  const env = await boot();
  const C = env.LTT.C;
  await active(env, 'two-sum');
  await work(env, 'two-sum', 10 * MIN);
  await inactive(env, 'two-sum', C.REASON.NAVIGATED);
  await env.flush();

  let s = await stats(env);
  assert.strictEqual(s.totalMs, 10 * MIN);
  const list = await env.send({ type: C.MSG.GET_SESSIONS, limit: 5 });

  await env.send({ type: C.MSG.DELETE_SESSION, id: list.sessions[0].id });
  await env.flush();

  s = await stats(env);
  assert.strictEqual(s.totalMs, 0);
  assert.strictEqual(s.sessionCount, 0);
  assert.strictEqual(s.byProblem['two-sum'], undefined);
  assert.strictEqual(s.todayMs, 0);
});

test('goal projection reflects the recent pace', async () => {
  const env = await boot({ goalHours: 100 });
  const C = env.LTT.C;
  // One hour a day for the last 10 days.
  for (let d = 10; d >= 1; d--) {
    const day = new Date(env.state.now - d * 86400000).toISOString().slice(0, 10);
    await env.send({ type: C.MSG.ADD_MANUAL, slug: 'daily', minutes: 60, at: day });
  }
  const s = await stats(env);
  assert.strictEqual(s.totalMs, 10 * 60 * MIN);
  assert.ok(s.goal.pct > 9.9 && s.goal.pct < 10.1, 'expected ~10% of 100 hours');
  assert.ok(s.goal.etaDays > 0, 'should project a completion date');
  assert.strictEqual(s.streak, 10, 'ten consecutive days');
});

test('streak survives a day that has not started yet', async () => {
  const env = await boot();
  const C = env.LTT.C;
  for (let d = 3; d >= 1; d--) {
    const day = new Date(env.state.now - d * 86400000).toISOString().slice(0, 10);
    await env.send({ type: C.MSG.ADD_MANUAL, slug: 'daily', minutes: 30, at: day });
  }
  const s = await stats(env);
  assert.strictEqual(s.streak, 3, 'nothing logged today should not break yesterday\'s streak');
});

/* ------------------------------------------------------------------ *
 * Sync
 * ------------------------------------------------------------------ */

async function bootSynced(sharedSync, name) {
  const env = createEnv({ sharedSync });
  await env.flush();
  await env.send({
    type: env.LTT.C.MSG.SET_SETTINGS,
    patch: { syncEnabled: true, deviceName: name, minSessionSec: 15 }
  });
  await env.flush();
  return env;
}

async function logTime(env, slug, minutes, difficulty) {
  await env.send({
    type: env.LTT.C.MSG.ADD_MANUAL,
    slug, minutes, difficulty: difficulty || '',
    at: new Date(env.state.now).toISOString().slice(0, 10)
  });
  await env.flush();
}

const newSync = () => makeStorageArea({ perItem: 8192, total: 102400, maxItems: 512 });

test('two devices combine their hours instead of overwriting', async () => {
  const shared = newSync();
  const laptop = await bootSynced(shared, 'Laptop');
  const desktop = await bootSynced(shared, 'Desktop');

  await logTime(laptop, 'two-sum', 120);
  await laptop.send({ type: laptop.LTT.C.MSG.FORCE_SYNC });

  await logTime(desktop, 'add-two-numbers', 60);
  await desktop.send({ type: desktop.LTT.C.MSG.FORCE_SYNC });

  await laptop.send({ type: laptop.LTT.C.MSG.FORCE_SYNC });

  const l = await stats(laptop);
  const d = await stats(desktop);
  assert.strictEqual(l.totalMs, 180 * MIN, 'laptop should see the combined total');
  assert.strictEqual(d.totalMs, 180 * MIN, 'desktop should see the combined total');
  assert.strictEqual(l.problemCount, 2);
  assert.strictEqual(l.devices.length, 2);
});

test('simultaneous writes from both devices lose nothing', async () => {
  const shared = newSync();
  const a = await bootSynced(shared, 'A');
  const b = await bootSynced(shared, 'B');

  await logTime(a, 'p1', 30);
  await logTime(b, 'p2', 45);
  // Both push at the same instant.
  await Promise.all([
    a.send({ type: a.LTT.C.MSG.FORCE_SYNC }),
    b.send({ type: b.LTT.C.MSG.FORCE_SYNC })
  ]);
  await Promise.all([
    a.send({ type: a.LTT.C.MSG.FORCE_SYNC }),
    b.send({ type: b.LTT.C.MSG.FORCE_SYNC })
  ]);

  const sa = await stats(a);
  const sb = await stats(b);
  assert.strictEqual(sa.totalMs, 75 * MIN);
  assert.strictEqual(sb.totalMs, 75 * MIN);
});

test('the same problem solved on both devices sums its time', async () => {
  const shared = newSync();
  const a = await bootSynced(shared, 'A');
  const b = await bootSynced(shared, 'B');

  await logTime(a, 'two-sum', 25, 'Easy');
  await logTime(b, 'two-sum', 35, 'Easy');
  await a.send({ type: a.LTT.C.MSG.FORCE_SYNC });
  await b.send({ type: b.LTT.C.MSG.FORCE_SYNC });
  await a.send({ type: a.LTT.C.MSG.FORCE_SYNC });

  const s = await stats(a);
  assert.strictEqual(s.byProblem['two-sum'].ms, 60 * MIN);
  assert.strictEqual(s.byProblem['two-sum'].count, 2);
  assert.strictEqual(s.difficulty.Easy, 60 * MIN);
});

test('a device never counts its own synced shard twice', async () => {
  const shared = newSync();
  const a = await bootSynced(shared, 'Solo');
  await logTime(a, 'two-sum', 50);
  for (let i = 0; i < 5; i++) await a.send({ type: a.LTT.C.MSG.FORCE_SYNC });

  const s = await stats(a);
  assert.strictEqual(s.totalMs, 50 * MIN, 'repeated syncs must not inflate the total');
  assert.strictEqual(s.byProblem['two-sum'].ms, 50 * MIN);
});

test('local time is visible immediately, before any push', async () => {
  const shared = newSync();
  const a = await bootSynced(shared, 'A');
  await logTime(a, 'two-sum', 15);
  const s = await stats(a);
  assert.strictEqual(s.totalMs, 15 * MIN, 'unpushed local time still counts locally');
});

test('an unchanged push writes nothing', async () => {
  const shared = newSync();
  const a = await bootSynced(shared, 'A');
  await logTime(a, 'two-sum', 15);
  await a.send({ type: a.LTT.C.MSG.FORCE_SYNC });
  const res = await a.send({ type: a.LTT.C.MSG.FORCE_SYNC });
  assert.strictEqual(res.pushed.written, 0, 'a no-op sync should not burn write quota');
});

test('a large history stays within the sync quota', async () => {
  const shared = newSync();
  const a = await bootSynced(shared, 'Heavy');

  // 3,000 problems spread over roughly three years.
  for (let i = 0; i < 3000; i++) {
    await a.send({
      type: a.LTT.C.MSG.ADD_MANUAL,
      slug: 'problem-number-' + i,
      minutes: 20 + (i % 40),
      at: new Date(a.state.now - (i % 1000) * 86400000).toISOString().slice(0, 10)
    });
  }
  await a.flush();
  const before = await stats(a);

  const res = await a.send({ type: a.LTT.C.MSG.FORCE_SYNC });
  assert.ok(!res.pushed || !res.pushed.error, 'push should not exceed quota: ' + JSON.stringify(res.pushed));
  assert.ok(shared._bytes() < 102400, 'sync payload must stay under 100KB, got ' + shared._bytes());

  const after = await stats(a);
  assert.strictEqual(after.totalMs, before.totalMs, 'trimming must never change the local total');

  // A second device sees the same grand total, even though detail is summarised.
  const b = await bootSynced(shared, 'Observer');
  await b.send({ type: b.LTT.C.MSG.FORCE_SYNC });
  const sb = await stats(b);
  assert.strictEqual(sb.totalMs, before.totalMs, 'the synced total must be exact despite trimming');
});

test('two heavy devices both fit in the shared quota', async () => {
  const shared = newSync();
  const a = await bootSynced(shared, 'A');
  const b = await bootSynced(shared, 'B');

  for (const [env, tag] of [[a, 'a'], [b, 'b']]) {
    for (let i = 0; i < 1500; i++) {
      await env.send({
        type: env.LTT.C.MSG.ADD_MANUAL,
        slug: 'problem-' + tag + '-' + i,
        minutes: 25,
        at: new Date(env.state.now - (i % 700) * 86400000).toISOString().slice(0, 10)
      });
    }
    await env.flush();
  }

  const ra = await a.send({ type: a.LTT.C.MSG.FORCE_SYNC });
  const rb = await b.send({ type: b.LTT.C.MSG.FORCE_SYNC });
  assert.ok(!ra.pushed.error, 'device A push failed: ' + ra.pushed.error);
  assert.ok(!rb.pushed.error, 'device B push failed: ' + rb.pushed.error);
  assert.ok(shared._bytes() < 102400, 'combined payload must fit, got ' + shared._bytes());
  assert.ok(shared._data.size <= 512,
    'must stay under the 512 item limit, got ' + shared._data.size);

  await a.send({ type: a.LTT.C.MSG.FORCE_SYNC });
  const sa = await stats(a);
  assert.strictEqual(sa.totalMs, 3000 * 25 * MIN, 'both devices\' totals must be exact');
});

test('six heavy devices stay inside every sync quota', async () => {
  const shared = newSync();
  const envs = [];
  for (let d = 0; d < 6; d++) envs.push(await bootSynced(shared, 'Device ' + d));

  for (let d = 0; d < envs.length; d++) {
    const env = envs[d];
    for (let i = 0; i < 900; i++) {
      await env.send({
        type: env.LTT.C.MSG.ADD_MANUAL,
        slug: 'dev' + d + '-problem-' + i,
        minutes: 30,
        at: new Date(env.state.now - (i % 900) * 86400000).toISOString().slice(0, 10)
      });
    }
    await env.flush();
  }

  for (const env of envs) {
    const res = await env.send({ type: env.LTT.C.MSG.FORCE_SYNC });
    assert.ok(!res.pushed.error, 'push failed: ' + res.pushed.error);
  }

  assert.ok(shared._bytes() <= 102400, 'bytes: ' + shared._bytes());
  assert.ok(shared._data.size <= 512, 'items: ' + shared._data.size);

  await envs[0].send({ type: envs[0].LTT.C.MSG.FORCE_SYNC });
  const s = await stats(envs[0]);
  assert.strictEqual(s.totalMs, 6 * 900 * 30 * MIN,
    'the grand total must survive six devices sharing a 100KB budget');
});

test('removing a device drops its hours from the total', async () => {
  const shared = newSync();
  const a = await bootSynced(shared, 'Keep');
  const b = await bootSynced(shared, 'Retire');

  await logTime(a, 'p1', 40);
  await logTime(b, 'p2', 60);
  await a.send({ type: a.LTT.C.MSG.FORCE_SYNC });
  await b.send({ type: b.LTT.C.MSG.FORCE_SYNC });
  await a.send({ type: a.LTT.C.MSG.FORCE_SYNC });

  let sa = await stats(a);
  assert.strictEqual(sa.totalMs, 100 * MIN);

  const retired = sa.devices.find((d) => d.name === 'Retire');
  await a.send({ type: a.LTT.C.MSG.DELETE_DEVICE, deviceId: retired.id });
  await a.flush();

  sa = await stats(a);
  assert.strictEqual(sa.totalMs, 40 * MIN, 'only the remaining device\'s hours should count');
});

test('turning sync off hides other devices but keeps local time', async () => {
  const shared = newSync();
  const a = await bootSynced(shared, 'A');
  const b = await bootSynced(shared, 'B');
  await logTime(a, 'p1', 30);
  await logTime(b, 'p2', 30);
  await b.send({ type: b.LTT.C.MSG.FORCE_SYNC });
  await a.send({ type: a.LTT.C.MSG.FORCE_SYNC });

  let sa = await stats(a);
  assert.strictEqual(sa.totalMs, 60 * MIN);

  await a.send({ type: a.LTT.C.MSG.SET_SETTINGS, patch: { syncEnabled: false } });
  await a.flush();
  sa = await stats(a);
  assert.strictEqual(sa.totalMs, 30 * MIN, 'with sync off only local time shows');
});

test('export and import round-trips the history', async () => {
  const env = await boot();
  const C = env.LTT.C;
  await logTime(env, 'two-sum', 45, 'Easy');
  await logTime(env, 'lru-cache', 90, 'Medium');
  const dump = await env.send({ type: C.MSG.EXPORT });
  assert.strictEqual(dump.format, 'leetcode-time-tracker');

  await env.send({ type: C.MSG.RESET_ALL, includeSync: false });
  await env.flush();
  assert.strictEqual((await stats(env)).totalMs, 0);

  const res = await env.send({ type: C.MSG.IMPORT, data: dump });
  assert.ok(res.ok, JSON.stringify(res));
  const s = await stats(env);
  assert.strictEqual(s.totalMs, 135 * MIN);
  assert.strictEqual(s.byProblem['lru-cache'].ms, 90 * MIN);
});

test('import rejects a file from another tool', async () => {
  const env = await boot();
  const res = await env.send({ type: env.LTT.C.MSG.IMPORT, data: { format: 'something-else' } });
  assert.strictEqual(res.ok, false);
});

/* ------------------------------------------------------------------ *
 * Raw session log
 * ------------------------------------------------------------------ */

test('the raw log keeps every session, sharded by month', async () => {
  const env = await boot();
  const C = env.LTT.C;
  const day = 86400000;

  // 400 sessions spread across roughly 13 months.
  for (let i = 0; i < 400; i++) {
    await env.send({
      type: C.MSG.ADD_MANUAL,
      slug: 'p-' + i,
      minutes: 30,
      at: new Date(env.state.now - i * day).toISOString().slice(0, 10)
    });
  }
  await env.flush();

  const page = await env.send({ type: C.MSG.GET_SESSIONS, limit: 50 });
  assert.strictEqual(page.total, 400, 'nothing may be dropped from the raw log');
  assert.strictEqual(page.sessions.length, 50);

  const index = await env.LTT.store.getLogIndex();
  assert.ok(index.length >= 13, 'expected one shard per month, got ' + index.length);
  assert.strictEqual(index.reduce((n, e) => n + e.n, 0), 400);

  // A commit must only rewrite the current month, not the whole history.
  const biggest = Math.max(...index.map((e) => e.n));
  assert.ok(biggest < 400, 'a single shard should not hold the entire log');
});

test('paging the raw log walks month shards without gaps or repeats', async () => {
  const env = await boot();
  const C = env.LTT.C;
  const day = 86400000;
  for (let i = 0; i < 150; i++) {
    await env.send({
      type: C.MSG.ADD_MANUAL,
      slug: 'p-' + i,
      minutes: 10,
      at: new Date(env.state.now - i * day).toISOString().slice(0, 10)
    });
  }
  await env.flush();

  const seen = [];
  for (let off = 0; off < 200; off += 25) {
    const page = await env.send({ type: C.MSG.GET_SESSIONS, offset: off, limit: 25 });
    seen.push(...page.sessions.map((s) => s.id));
  }
  assert.strictEqual(seen.length, 150, 'paging should reach every session exactly once');
  assert.strictEqual(new Set(seen).size, 150, 'no session should appear on two pages');

  // Newest first, without gaps.
  const all = await env.LTT.store.getAllSessions();
  assert.strictEqual(all.length, 150);
  for (let i = 1; i < all.length; i++) {
    assert.ok(all[i - 1].start >= all[i].start, 'log must be ordered newest first');
  }
});

test('deleting a session from an old month updates that shard', async () => {
  const env = await boot();
  const C = env.LTT.C;
  const day = 86400000;
  for (let i = 0; i < 90; i++) {
    await env.send({
      type: C.MSG.ADD_MANUAL,
      slug: 'p-' + i,
      minutes: 20,
      at: new Date(env.state.now - i * day).toISOString().slice(0, 10)
    });
  }
  await env.flush();

  const page = await env.send({ type: C.MSG.GET_SESSIONS, offset: 80, limit: 5 });
  const victim = page.sessions[0];
  const before = await stats(env);

  await env.send({ type: C.MSG.DELETE_SESSION, id: victim.id, start: victim.start });
  await env.flush();

  const after = await stats(env);
  assert.strictEqual(after.totalMs, before.totalMs - victim.ms);
  assert.strictEqual((await env.send({ type: C.MSG.GET_SESSIONS, limit: 1 })).total, 89);
});

test('a legacy single-array log is migrated into month shards', async () => {
  const env = await boot();
  const C = env.LTT.C;
  const day = 86400000;
  const legacy = [];
  for (let i = 0; i < 120; i++) {
    const start = env.state.now - i * day;
    legacy.push({
      id: 'legacy-' + i, slug: 'p-' + i, title: 'P ' + i, difficulty: 'Easy',
      start, end: start + 600000, ms: 600000, reason: 'navigated-away'
    });
  }
  await env.local.set({ [C.K_SESSIONS]: legacy });

  const moved = await env.LTT.store.migrateLegacyLog();
  assert.strictEqual(moved, 120);

  const page = await env.send({ type: C.MSG.GET_SESSIONS, limit: 500 });
  assert.strictEqual(page.total, 120, 'every legacy session should survive');
  assert.strictEqual((await env.local.get(C.K_SESSIONS))[C.K_SESSIONS], undefined,
    'the legacy key should be cleaned up');

  // Running it twice must not duplicate anything.
  await env.local.set({ [C.K_SESSIONS]: legacy });
  await env.LTT.store.migrateLegacyLog();
  assert.strictEqual((await env.send({ type: C.MSG.GET_SESSIONS, limit: 500 })).total, 120);
});

test('export carries the whole raw log across shards', async () => {
  const env = await boot();
  const C = env.LTT.C;
  const day = 86400000;
  for (let i = 0; i < 100; i++) {
    await env.send({
      type: C.MSG.ADD_MANUAL, slug: 'p-' + i, minutes: 12,
      at: new Date(env.state.now - i * day).toISOString().slice(0, 10)
    });
  }
  await env.flush();

  const dump = await env.send({ type: C.MSG.EXPORT });
  assert.strictEqual(dump.sessions.length, 100);
  assert.ok(dump.sessions[0].start && dump.sessions[0].end && dump.sessions[0].ms,
    'each row needs start, end and duration to be re-aggregated later');

  await env.send({ type: C.MSG.RESET_ALL, includeSync: false });
  await env.flush();
  assert.strictEqual((await env.send({ type: C.MSG.GET_SESSIONS, limit: 5 })).total, 0);

  await env.send({ type: C.MSG.IMPORT, data: dump });
  await env.flush();
  const page = await env.send({ type: C.MSG.GET_SESSIONS, limit: 500 });
  assert.strictEqual(page.total, 100, 'import should rebuild every shard');
  assert.strictEqual((await stats(env)).totalMs, 100 * 12 * MIN);
});

/* ------------------------------------------------------------------ *
 * Popup focus
 * ------------------------------------------------------------------ */

test('the timer keeps running while the popup is open', async () => {
  const env = await boot({ requireWindowFocus: true });
  await active(env, 'two-sum');
  await work(env, 'two-sum', 2 * MIN);

  // Opening the popup takes focus away from the page.
  const port = env.connectPopup();
  await inactive(env, 'two-sum', env.LTT.C.REASON.BLURRED);

  let s = await stats(env);
  assert.strictEqual(s.active.state, 'running', 'checking the timer must not stop the timer');

  // The page keeps reporting itself unfocused for as long as the popup is up.
  await work(env, 'two-sum', 1 * MIN, { focused: false });
  s = await stats(env);
  assert.strictEqual(s.active.state, 'running');
  assert.strictEqual(s.active.elapsedMs, 3 * MIN);

  // Closing the popup hands focus back; a genuine blur still pauses.
  port.disconnect();
  await work(env, 'two-sum', 15 * SEC, { focused: false });
  s = await stats(env);
  assert.strictEqual(s.active.state, 'paused');
  assert.strictEqual(s.active.pauseReason, env.LTT.C.REASON.BLURRED);
});

test('strict mode also keeps counting while the popup is open', async () => {
  const env = await boot({ countOnlyWhenEditorFocused: true });
  await active(env, 'two-sum');
  await work(env, 'two-sum', 1 * MIN, { editorFocused: true });

  const port = env.connectPopup();
  await work(env, 'two-sum', 30 * SEC, { editorFocused: false, focused: false });
  let s = await stats(env);
  assert.strictEqual(s.active.state, 'running', 'the popup steals editor focus too');

  port.disconnect();
  await work(env, 'two-sum', 15 * SEC, { editorFocused: false });
  s = await stats(env);
  assert.strictEqual(s.active.state, 'paused');
});

test('the badge text stays within three characters', async () => {
  const env = await boot();
  await active(env, 'two-sum');
  assert.ok(env.state.badge.length <= 3, 'got ' + JSON.stringify(env.state.badge));

  await work(env, 'two-sum', 45 * SEC);
  assert.strictEqual(env.state.badge, '0m', 'under a minute must still be short');

  await work(env, 'two-sum', 30 * MIN);
  assert.ok(/^\d+m$/.test(env.state.badge), 'got ' + env.state.badge);
  assert.ok(env.state.badge.length <= 3);

  await work(env, 'two-sum', 45 * MIN);
  assert.ok(/^\d+h$/.test(env.state.badge), 'over an hour should switch to hours, got ' + env.state.badge);
  assert.ok(env.state.badge.length <= 3);
});

/* ------------------------------------------------------------------ *
 * Runner
 * ------------------------------------------------------------------ */

(async () => {
  let passed = 0;
  const failed = [];
  for (const t of tests) {
    try {
      await t.fn();
      passed++;
      console.log('  \u2713 ' + t.name);
    } catch (err) {
      failed.push({ name: t.name, err });
      console.log('  \u2717 ' + t.name);
      console.log('      ' + (err && err.message));
    }
  }
  console.log(`\n${passed}/${tests.length} passed`);
  if (failed.length) {
    console.log('\nFailures:');
    failed.forEach((f) => console.log('  ' + f.name + '\n    ' +
      ((f.err && f.err.stack) || '').split('\n').slice(0, 4).join('\n    ')));
    process.exit(1);
  }
})();
