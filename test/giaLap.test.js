'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createGiaLap } = require('../backend/lib/providers/giaLap');
const { normalize } = require('../backend/lib/settings');

function provider(patch = {}) {
  const settings = normalize({ connections: { 'gia-lap': { enabled: true } }, ...patch });
  return createGiaLap({ settings: () => settings, random: () => 0 });
}

const request = { model: 'gia-lap-nhanh', messages: [{ role: 'user', content: 'Còn hàng không?' }] };

test('answers with the last user message and token estimates, reporting its steps', async () => {
  const events = [];
  const out = await provider().run({ request, signal: new AbortController().signal, onEvent: e => events.push(e.type) });
  assert.equal(out.text, 'Giả lập: Còn hàng không?');
  assert.equal(out.model, 'gia-lap-nhanh');
  assert.ok(out.usage.input > 0 && out.usage.output > 0);
  assert.deepEqual(events, ['step', 'first-token', 'step']);
});

test('off by default: status not ready and runs refused', async () => {
  const off = createGiaLap({ settings: () => normalize({}) });
  assert.equal((await off.status()).ready, false);
  await assert.rejects(off.run({ request, signal: null, onEvent() {} }), err => err.code === 'AI_UNAVAILABLE');
});

test('"Giả lập lỗi" fails the matching way', async () => {
  const cases = { limit: 'AI_LIMIT', auth: 'AI_AUTH', unavailable: 'AI_UNAVAILABLE' };
  for (const [mode, code] of Object.entries(cases)) {
    await assert.rejects(
      provider({ advanced: { giaLapError: mode } }).run({ request, signal: null, onEvent() {} }),
      err => err.code === code && (mode !== 'limit' || err.retryAfterMs === 15 * 60_000),
      mode,
    );
  }
});

test('timeout mode never answers until aborted', async () => {
  const controller = new AbortController();
  const run = provider({ advanced: { giaLapError: 'timeout' } }).run({ request, signal: controller.signal, onEvent() {} });
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(run, err => err.code === 'AI_TIMEOUT');
});
