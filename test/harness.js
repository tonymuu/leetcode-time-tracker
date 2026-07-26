/**
 * A minimal in-memory stand-in for the WebExtension APIs this extension uses,
 * plus a controllable clock. Enough to drive background.js for real.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');

function makeStorageArea(limits) {
  const data = new Map();
  const listeners = [];
  const area = {
    async get(keys) {
      if (keys === null || keys === undefined) return Object.fromEntries(data);
      if (typeof keys === 'string') {
        return data.has(keys) ? { [keys]: clone(data.get(keys)) } : {};
      }
      if (Array.isArray(keys)) {
        const out = {};
        keys.forEach((k) => { if (data.has(k)) out[k] = clone(data.get(k)); });
        return out;
      }
      const out = {};
      for (const k of Object.keys(keys)) out[k] = data.has(k) ? clone(data.get(k)) : keys[k];
      return out;
    },
    async set(obj) {
      const changes = {};
      for (const [k, v] of Object.entries(obj)) {
        if (limits) {
          const size = Buffer.byteLength(k) + Buffer.byteLength(JSON.stringify(v));
          if (size > limits.perItem) {
            throw new Error(`QuotaExceededError: item "${k}" is ${size} bytes (max ${limits.perItem})`);
          }
        }
        changes[k] = { oldValue: clone(data.get(k)), newValue: clone(v) };
        data.set(k, clone(v));
      }
      if (limits) {
        let total = 0;
        for (const [k, v] of data) total += Buffer.byteLength(k) + Buffer.byteLength(JSON.stringify(v));
        if (total > limits.total) throw new Error(`QuotaExceededError: ${total} bytes exceeds ${limits.total}`);
        if (limits.maxItems && data.size > limits.maxItems) {
          throw new Error(`QuotaExceededError: ${data.size} items exceeds ${limits.maxItems}`);
        }
      }
      listeners.forEach((fn) => fn(changes, area._name));
    },
    async remove(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      const changes = {};
      list.forEach((k) => {
        if (data.has(k)) {
          changes[k] = { oldValue: clone(data.get(k)), newValue: undefined };
          data.delete(k);
        }
      });
      if (Object.keys(changes).length) listeners.forEach((fn) => fn(changes, area._name));
    },
    async clear() { data.clear(); },
    _data: data,
    _listeners: listeners,
    _bytes() {
      let total = 0;
      for (const [k, v] of data) total += Buffer.byteLength(k) + Buffer.byteLength(JSON.stringify(v));
      return total;
    }
  };
  return area;
}

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

// Must be global, not per-sandbox: two simulated devices have to get distinct
// device ids, exactly as real crypto.randomUUID() would give them.
let uuidCounter = 0;

function createEnv(opts = {}) {
  const state = {
    now: opts.startTime || Date.parse('2026-03-02T09:00:00Z'),
    badge: '',
    messages: [],
    alarms: new Map()
  };

  const local = makeStorageArea(null);
  const sync = opts.sharedSync || makeStorageArea({ perItem: 8192, total: 102400, maxItems: 512 });
  local._name = 'local';
  sync._name = 'sync';

  const runtimeListeners = [];
  const connectListeners = [];
  const tabRemovedListeners = [];
  const idleListeners = [];
  const alarmListeners = [];
  const storageListeners = [];
  const startupListeners = [];
  const installedListeners = [];

  sync._listeners.push((changes) => storageListeners.forEach((fn) => fn(changes, 'sync')));

  const browser = {
    storage: {
      local,
      sync,
      onChanged: { addListener: (fn) => storageListeners.push(fn) }
    },
    runtime: {
      onMessage: { addListener: (fn) => runtimeListeners.push(fn) },
      onConnect: { addListener: (fn) => connectListeners.push(fn) },
      onStartup: { addListener: (fn) => startupListeners.push(fn) },
      onInstalled: { addListener: (fn) => installedListeners.push(fn) },
      sendMessage: async (msg) => { state.messages.push(msg); return undefined; },
      getURL: (p) => 'moz-extension://test/' + p,
      openOptionsPage: async () => {}
    },
    tabs: {
      onRemoved: { addListener: (fn) => tabRemovedListeners.push(fn) },
      create: async () => {}
    },
    idle: {
      onStateChanged: { addListener: (fn) => idleListeners.push(fn) },
      setDetectionInterval: () => {}
    },
    alarms: {
      onAlarm: { addListener: (fn) => alarmListeners.push(fn) },
      get: async (name) => state.alarms.get(name),
      create: async (name, info) => { state.alarms.set(name, { name, ...info }); }
    },
    action: {
      setBadgeText: async ({ text }) => { state.badge = text; },
      setBadgeBackgroundColor: async () => {},
      setBadgeTextColor: async () => {}
    }
  };

  const sandbox = {
    browser,
    console,
    TextEncoder,
    TextDecoder,
    navigator: { platform: 'TestPlatform' },
    setTimeout, clearTimeout, setInterval, clearInterval,
    crypto: { randomUUID: () => 'dev' + (++uuidCounter) + '-0000-4000-8000-000000000000' },
    Date: new Proxy(Date, {
      construct: (T, args) => (args.length ? new T(...args) : new T(state.now)),
      get: (T, prop) => (prop === 'now' ? () => state.now : T[prop])
    })
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);

  for (const rel of [
    'src/common/constants.js',
    'src/common/util.js',
    'src/common/store.js',
    'src/common/sync.js',
    'src/common/stats.js',
    'src/background/background.js'
  ]) {
    const code = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    new vm.Script(code, { filename: rel }).runInContext(sandbox);
  }

  /** Delivers a message the way Firefox does and awaits the handler's promise. */
  async function send(msg, sender) {
    for (const fn of runtimeListeners) {
      const res = fn(msg, sender || {});
      if (res && typeof res.then === 'function') return res;
    }
    return undefined;
  }

  const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };

  /** Simulates the toolbar popup opening, which connects a port. */
  function connectPopup(name) {
    const disconnectFns = [];
    const port = {
      name: name || 'ltt-popup',
      onDisconnect: { addListener: (fn) => disconnectFns.push(fn) },
      disconnect: () => disconnectFns.forEach((fn) => fn())
    };
    connectListeners.forEach((fn) => fn(port));
    return port;
  }

  return {
    state,
    browser,
    sandbox,
    LTT: sandbox.LTT,
    local,
    sync,
    send,
    flush,
    connectPopup,
    advance(ms) { state.now += ms; },
    setTime(t) { state.now = t; },
    fireTabRemoved: (id) => Promise.all(tabRemovedListeners.map((fn) => fn(id))),
    fireIdle: (s) => Promise.all(idleListeners.map((fn) => fn(s))),
    fireAlarm: (name) => Promise.all(alarmListeners.map((fn) => fn({ name }))),
    fireStartup: () => Promise.all(startupListeners.map((fn) => fn())),
    fireInstalled: () => Promise.all(installedListeners.map((fn) => fn({})))
  };
}

module.exports = { createEnv, makeStorageArea, ROOT };
