'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Engine, PLUGIN_ID } = require('../backend/lib/engine');
const { AiError } = require('../backend/lib/errors');
const { dayKey } = require('../backend/lib/util');
const { tempDir, rmDir, fakeDeplao, scriptedProvider, flush } = require('./helpers/fakes');

const request = (extra = {}) => ({
  requestId: 'r1',
  messages: [{ role: 'system', content: 'S' }, { role: 'user', content: 'Gọi em số 0912345678 nhé' }],
  maxTokens: 300,
  origin: { feature: 'suggestions', assistantId: 'a1', assistantName: 'ChatGPT của tôi' },
  deadlineMs: Date.now() + 60_000,
  ...extra,
});

async function setup(opts = {}) {
  const root = tempDir();
  const deplao = fakeDeplao(opts);
  const providers = { chatgpt: scriptedProvider('chatgpt', { needsLogin: true }), claude: scriptedProvider('claude'), 'gia-lap': scriptedProvider('gia-lap') };
  const engine = new Engine({ dataDir: root, deplao, providers, timers: false });
  await engine.init();
  return { root, deplao, providers, engine, done: async () => { await engine.close(); rmDir(root); } };
}

test('a Deplao turn is answered, recorded with its timeline and counted', async () => {
  const s = await setup();
  try {
    const out = await s.engine.complete('chatgpt', request());
    assert.deepEqual(out, { text: 'answer from chatgpt', model: 'chatgpt-1', usage: { input: 10, output: 5 } });
    const [rec] = s.engine.requests.read(dayKey(Date.now()));
    assert.equal(rec.status, 'done');
    assert.equal(rec.source, 'Gợi ý trả lời');
    assert.equal(rec.priority, 'interactive');
    assert.equal(rec.origin.assistantName, 'ChatGPT của tôi');
    assert.ok(rec.times.started && rec.times.firstToken && rec.times.done);
    assert.equal(rec.content.sent.includes('0912345678'), false, 'phone number masked at the default level');
    assert.ok(rec.content.sent.includes('[số điện thoại]'));
    const ov = await s.engine.overview();
    assert.equal(ov.today.done, 1);
    assert.equal(ov.recent[0].id, rec.id);
    assert.equal(ov.connections.find(c => c.id === 'chatgpt').today.turns, 1);
  } finally { await s.done(); }
});

test('employees and API keys are refused until the owner allows sharing; the refusal is recorded', async () => {
  const s = await setup();
  try {
    await assert.rejects(s.engine.complete('chatgpt', request({ origin: { feature: 'employee' } })), err => err.code === 'AI_NOT_ELIGIBLE');
    await assert.rejects(s.engine.complete('chatgpt', request({ origin: { feature: 'api' } })), err => err.code === 'AI_NOT_ELIGIBLE');
    assert.equal(s.providers.chatgpt.runs.length, 0);
    await s.engine.saveSettings({ shareWithOthers: true });
    await s.engine.complete('chatgpt', request({ origin: { feature: 'employee' } }));
    assert.equal(s.providers.chatgpt.runs.length, 1);
    const recs = s.engine.requests.read(dayKey(Date.now()));
    assert.deepEqual(recs.map(r => r.errorCode), ['AI_NOT_ELIGIBLE', 'AI_NOT_ELIGIBLE', null]);
  } finally { await s.done(); }
});

test('a connection switched off in the app answers AI_UNAVAILABLE without running', async () => {
  const s = await setup();
  try {
    await s.engine.saveSettings({ connections: { claude: { enabled: false } } });
    await assert.rejects(s.engine.complete('claude', request()), err => err.code === 'AI_UNAVAILABLE');
    assert.equal(s.providers.claude.runs.length, 0);
    assert.equal((await s.engine.card('claude')).state, 'off');
  } finally { await s.done(); }
});

test('the connection default model is used when the assistant has none', async () => {
  const s = await setup();
  try {
    await s.engine.saveSettings({ connections: { chatgpt: { model: 'gpt-luna' } } });
    await s.engine.complete('chatgpt', request());
    await s.engine.complete('chatgpt', request({ model: 'gpt-sol' }));
    assert.deepEqual(s.providers.chatgpt.runs.map(r => r.request.model), ['gpt-luna', 'gpt-sol']);
  } finally { await s.done(); }
});

test('a limit turns the card to "limit", notifies Deplao once and marks the turn for the fallback', async () => {
  const s = await setup();
  try {
    await s.engine.card('chatgpt');
    s.engine.providerChanged('chatgpt');
    await flush();
    s.providers.chatgpt.script.push({ error: new AiError('AI_LIMIT', 'hết lượt', { retryAfterMs: 600_000 }) });
    await assert.rejects(s.engine.complete('chatgpt', request()), err => err.code === 'AI_LIMIT' && err.retryAfterMs === 600_000);
    await assert.rejects(s.engine.complete('chatgpt', request()), err => err.code === 'AI_LIMIT');
    await flush();
    assert.equal((await s.engine.card('chatgpt')).state, 'limit');
    assert.equal(s.deplao.notifications.length, 1);
    assert.match(s.deplao.notifications[0].title, /^ChatGPT: Hết lượt đến/);
    const recs = s.engine.requests.read(dayKey(Date.now()));
    assert.ok(recs.every(r => r.fallbackHint === true));
    assert.equal(s.providers.chatgpt.runs.length, 1);
  } finally { await s.done(); }
});

test('the quota of a plan: the page hears of a change, nobody is notified', async () => {
  const s = await setup();
  try {
    let used = 10;
    s.providers.claude.quota = () => [{ window: '5h', used, resetAt: 1 }];
    const heard = async () => {
      s.engine.providerChanged('claude');
      await flush();
      return s.engine.feed.since(0).events.filter(e => e.type === 'provider').map(e => e.data.quota[0].used);
    };
    assert.deepEqual(await heard(), [10]);
    assert.deepEqual(await heard(), [10], 'nothing new');
    used = 95;
    assert.deepEqual(await heard(), [10, 95]);
    assert.equal(s.deplao.notifications.length, 0);
  } finally { await s.done(); }
});

test('activity pages newest first with filters; turn detail finds the record by id', async () => {
  const s = await setup();
  try {
    for (let i = 0; i < 5; i++) await s.engine.complete('chatgpt', request());
    await s.engine.complete('claude', request({ origin: { feature: 'workflow', workflowId: 'wf1' } }));
    const page1 = s.engine.activity({ limit: 4 });
    assert.equal(page1.items.length, 4);
    assert.equal(page1.items[0].providerId, 'claude');
    const page2 = s.engine.activity({ limit: 4, cursor: page1.nextCursor });
    assert.equal(page2.items.length, 2);
    assert.equal(page2.nextCursor, null);
    assert.equal(s.engine.activity({ provider: 'claude' }).items.length, 1);
    assert.equal(s.engine.activity({ feature: 'workflow' }).items[0].source, 'Workflow');
    assert.equal(s.engine.activity({ q: 'không có' }).items.length, 0);
    const detail = s.engine.turnDetail(page2.items[1].id);
    assert.equal(detail.id, page2.items[1].id);
    assert.equal(s.engine.dayOfId(detail.id), dayKey(Date.now()));
  } finally { await s.done(); }
});

test('"Đầy đủ" keeps the whole text in content/ only; "Không lưu" keeps no text', async () => {
  const s = await setup();
  try {
    await s.engine.saveSettings({ contentLevel: 'full' });
    await s.engine.complete('chatgpt', request());
    await s.engine.saveSettings({ contentLevel: 'none' });
    await s.engine.complete('chatgpt', request());
    const [full, none] = s.engine.requests.read(dayKey(Date.now()));
    assert.deepEqual(full.content, { sent: null, answer: null });
    assert.deepEqual(none.content, { sent: null, answer: null });
    const detail = s.engine.turnDetail(full.id);
    assert.ok(detail.content.full);
    assert.ok(detail.content.sent.includes('0912345678'));
    assert.equal(detail.content.answer, 'answer from chatgpt');
    const day = fs.readFileSync(path.join(s.root, 'requests', `${dayKey(Date.now())}.jsonl`), 'utf8');
    assert.equal(day.includes('0912345678'), false);
  } finally { await s.done(); }
});

test('Thử nhanh returns a turn id at once and records the turn as "Thử nhanh"', async () => {
  const s = await setup();
  try {
    const { turnId } = s.engine.tryNow('claude', '', 'Xin chào');
    assert.match(turnId, /^t_/);
    await flush(10);
    const detail = s.engine.turnDetail(turnId);
    assert.equal(detail.status, 'done');
    assert.equal(detail.source, 'Thử nhanh');
    assert.equal(detail.priority, 'interactive');
  } finally { await s.done(); }
});

test('Bắt đầu: lists the app\'s own Deplao assistants per connection and creates one', async () => {
  const s = await setup({ assistants: [{ id: 'x1', name: 'ChatGPT của tôi', baseUrl: `plugin://${PLUGIN_ID}/chatgpt`, enabled: true }] });
  try {
    let state = await s.engine.setupState();
    assert.equal(state.assistantsKnown, true);
    assert.deepEqual(state.connections.map(c => c.id), ['chatgpt', 'claude']);
    assert.equal(state.connections[0].assistants.length, 1);
    assert.equal(state.done, true);
    const created = await s.engine.createAssistant('claude');
    assert.equal(created.name, 'Claude Code của tôi');
    assert.deepEqual(s.deplao.calls.at(-1), { operationId: 'createAiAssistant', params: { name: 'Claude Code của tôi', platform: 'plugin', base_url: `plugin://${PLUGIN_ID}/claude`, enabled: true } });
    state = await s.engine.setupState();
    assert.equal(state.connections[1].assistants.length, 1);
  } finally { await s.done(); }
});

test('Bắt đầu still works when Deplao cannot list assistants', async () => {
  const s = await setup({ failCalls: true });
  try {
    const state = await s.engine.setupState();
    assert.equal(state.assistantsKnown, false);
    assert.equal(state.connections[0].assistants, null);
  } finally { await s.done(); }
});

test('the technical log never contains credentials', async () => {
  const s = await setup();
  try {
    s.engine.log('error', 'chatgpt', 'refresh failed', { refresh_token: 'rt-secret-value', status: 400, note: 'Bearer abc.def' });
    const text = fs.readFileSync(path.join(s.root, 'logs', `${dayKey(Date.now())}.jsonl`), 'utf8');
    assert.equal(text.includes('rt-secret-value'), false);
    assert.equal(text.includes('abc.def'), false);
    assert.ok(text.includes('"status":400'));
  } finally { await s.done(); }
});

test('clearing the log keeps the turns; clearing all removes both', async () => {
  const s = await setup();
  try {
    await s.engine.complete('chatgpt', request());
    s.engine.clearLogs('logs');
    assert.equal(s.engine.requests.days().length, 1);
    s.engine.clearLogs('all');
    assert.equal(s.engine.requests.days().length, 0);
    assert.equal((await s.engine.overview()).today.done, 0);
  } finally { await s.done(); }
});
