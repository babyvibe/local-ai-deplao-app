'use strict';
/** Test doubles: a manual clock, a temp data folder, a fake Deplao SDK object and scripted providers. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/** Clock whose timers only fire when advance() moves time past them. */
function manualClock(start = new Date(2026, 10, 30, 10, 0, 0).getTime()) {
  let now = start;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const id = nextId++;
      timers.set(id, { at: now + Math.max(0, ms), fn });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    /** Moves time forward, firing due timers in time order (timers set while firing are honoured). */
    async advance(ms) {
      const target = now + ms;
      for (;;) {
        let due = null;
        for (const [id, tm] of timers) if (tm.at <= target && (!due || tm.at < due[1].at)) due = [id, tm];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
        await flush();
      }
      now = target;
      await flush();
    },
    pending: () => timers.size,
  };
}

/** Lets queued promise callbacks run. */
async function flush(rounds = 5) {
  for (let i = 0; i < rounds; i++) await new Promise(resolve => setImmediate(resolve));
}

/** Waits (polling) for something another process does; whether it came. */
async function until(check, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (check()) return true;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  return !!check();
}

function tempDir(name = 'aitrenmay') {
  return fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
}

function rmDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

/** The parts of ctx.deplao the backend uses, kept in memory. */
function fakeDeplao(opts = {}) {
  const storage = new Map(Object.entries(opts.storage || {}));
  const secrets = new Map();
  const notifications = [];
  const calls = [];
  const assistants = [...(opts.assistants || [])];
  return {
    notifications,
    calls,
    assistants,
    storage: {
      get: async key => (storage.has(key) ? JSON.parse(JSON.stringify(storage.get(key))) : null),
      set: async (key, value) => { storage.set(key, JSON.parse(JSON.stringify(value))); },
      delete: async key => storage.delete(key),
      raw: storage,
    },
    secrets: {
      get: async key => (secrets.has(key) ? secrets.get(key) : null),
      set: async (key, value) => { secrets.set(key, value); },
      delete: async key => secrets.delete(key),
      raw: secrets,
    },
    ui: { notify: async n => { notifications.push(n); return { sent: true }; } },
    system: { info: async () => ({ appVersion: '26.11.4', language: opts.language || 'vi', locale: 'vi-VN' }) },
    async call(operationId, params) {
      calls.push({ operationId, params });
      if (opts.failCalls) throw new Error('Deplao API unavailable');
      if (operationId === 'listAiAssistants') return assistants.map(a => ({ ...a }));
      if (operationId === 'createAiAssistant') {
        const a = { id: `a${assistants.length + 1}`, name: params.name, platform: params.platform, baseUrl: params.base_url, enabled: true };
        assistants.push(a);
        return a;
      }
      throw new Error(`unexpected call ${operationId}`);
    },
  };
}

/**
 * A provider whose answers are scripted: each run takes the next step from `script` ({ text } | { error } | { hang: true })
 * and resolves when `release()` is called, or at once with `{ auto: true }`.
 */
function scriptedProvider(id, { auto = true, needsLogin = false } = {}) {
  const pending = [];
  const runs = [];
  const script = [];
  return {
    id,
    label: id,
    needsLogin,
    runs,
    script,
    pending,
    async status() { return { ready: true, account: 'test', plan: 'test' }; },
    async models() { return [{ value: `${id}-1`, label: `${id} 1` }]; },
    async login() { return { done: true }; },
    async logout() { return { done: true }; },
    run({ request, signal, onEvent }) {
      runs.push({ request, signal });
      const step = script.shift() || { text: `answer from ${id}` };
      return new Promise((resolve, reject) => {
        const finish = () => {
          if (step.error) { reject(step.error); return; }
          onEvent({ type: 'first-token' });
          resolve({ text: step.text, model: `${id}-1`, usage: { input: 10, output: 5 } });
        };
        if (signal) signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'AI_TIMEOUT' })), { once: true });
        if (step.hang) return;
        if (auto) setImmediate(finish);
        else pending.push(finish);
      });
    },
    release() {
      const fn = pending.shift();
      if (fn) fn();
    },
  };
}

module.exports = { manualClock, flush, until, tempDir, rmDir, fakeDeplao, scriptedProvider };
