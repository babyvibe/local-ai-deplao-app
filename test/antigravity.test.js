'use strict';
/** Google Antigravity connection against a fake CLI (test/helpers/fake-agy.js): agent file, clean environment, sign-in, quota, models, cleaning up. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const { createAntigravity } = require('../backend/lib/providers/antigravity');
const agy = require('../backend/lib/antigravity/cli');
const { mapAgyError } = require('../backend/lib/antigravity/errors');
const { AgyConversations } = require('../backend/lib/antigravity/conversations');
const { Engine } = require('../backend/lib/engine');
const { normalize } = require('../backend/lib/settings');
const { until, tempDir, rmDir, fakeDeplao, scriptedProvider } = require('./helpers/fakes');

const FAKE = path.join(__dirname, 'helpers', 'fake-agy.js');
const IDS = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333'];
const HOUR = 3600_000;

function usage({ gemini5h = 0.96, geminiWeek = 0.44, resetAt = Date.now() + 2 * HOUR } = {}) {
  const reset_time = new Date(resetAt).toISOString();
  return JSON.stringify({ command: { data: { groups: [
    { name: 'Gemini Models', buckets: [{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: geminiWeek, reset_time }, { id: 'gemini-5h', window: '5h', remaining_fraction: gemini5h, reset_time }] },
    { name: 'Claude and GPT', buckets: [{ id: '3p-weekly', window: 'weekly', remaining_fraction: 1, reset_time }] },
  ] } } });
}

function setup({ login = 'chu@shop.vn', extraEnv = {}, settings = {} } = {}) {
  const dir = tempDir('fake-agy');
  const logFile = path.join(dir, 'calls.jsonl');
  const env = {
    ...process.env,
    FAKE_AGY_LOG: logFile, FAKE_AGY_LOGIN: login, FAKE_AGY_USAGE: usage(),
    FAKE_AGY_STATE: path.join(dir, 'state'), FAKE_AGY_PIDS: path.join(dir, 'pids.json'),
    GEMINI_API_KEY: 'should-not-pass', GOOGLE_API_KEY: 'should-not-pass', GOOGLE_CLOUD_PROJECT: 'other', AGY_ADC_AUTH: 'true',
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1', ANTHROPIC_API_KEY: 'x', CLAUDE_CODE_SIMPLE: '1',
    ...extraEnv,
  };
  const all = normalize(settings);
  const seen = { quota: 0, change: 0 };
  let clock = Date.now();
  const provider = createAntigravity({
    settings: () => all, log() {}, env, dataDir: dir, home: dir, now: () => clock,
    find: () => ({ path: 'agy-test', configured: false }),
    spawn: (file, args, opts) => childProcess.spawn(process.execPath, [FAKE, ...args], opts),
    retryDelays: [5], sweepDelayMs: 20,
    onQuota: () => { seen.quota += 1; }, onChange: () => { seen.change += 1; },
  });
  const calls = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
  const runs = () => calls().filter(c => c.args[0] === '-p=');
  return { provider, calls, runs, dir, env, seen, later: ms => { clock += ms; }, done: async () => { provider.close(); await until(() => true); rmDir(dir); } };
}

const ask = (provider, text, extra = {}) => provider.run({
  request: { messages: [{ role: 'system', content: 'Bạn là trợ lý.' }, { role: 'user', content: text }], maxTokens: 100, ...extra },
  signal: extra.signal || new AbortController().signal,
  onEvent: extra.onEvent || (() => {}),
});

test('the environment of a run: the plan sign-in only, no API key, no other project, no self-update', () => {
  const out = agy.agyEnv({ PATH: 'p', GEMINI_API_KEY: 'k', google_api_key: 'k', GOOGLE_GENAI_USE_VERTEXAI: '1', AGY_LLM_GATEWAY_MODELS: 'x', ANTIGRAVITY_X: '1', CLAUDECODE: '1', AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1', HTTPS_PROXY: 'h' });
  assert.deepEqual(out, { PATH: 'p', AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1', HTTPS_PROXY: 'h', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });
});

test('the agent file leaves out every tool, rule and MCP server of the user; a lookup gets one server of the app', () => {
  const plain = agy.agentFile({ name: agy.ANSWER_AGENT, systemPrompt: 'Bạn là trợ lý.\n---\nHết.' });
  for (const l of ['tools: []', 'excludeDefaultComponents: true', 'inheritCustomizations: false', 'inheritMcp: false', 'commandExecutionPolicy: "off"']) assert.ok(plain.split('\n').includes(l), l);
  assert.ok(!plain.includes('mcpServers'));
  assert.ok(plain.endsWith('---\n\nBạn là trợ lý.\n---\nHết.\n'));
  const lookup = agy.agentFile({ name: agy.LOOKUP_AGENT, systemPrompt: 'x', webSearch: true, server: { url: 'http://127.0.0.1:5/mcp', token: 't', tools: ['Read', 'Grep'] } });
  assert.match(lookup, /tools: \["search_web"\]/);
  assert.match(lookup, /mcpServers:\n {2}- name: deplaofiles\n {4}serverUrl: "http:\/\/127\.0\.0\.1:5\/mcp"\n {4}headers: \{"Authorization":"Bearer t"\}\n {4}tools: \{"Read":\{"eager":true\},"Grep":\{"eager":true\}\}/);

  const settings = args => JSON.parse(args[args.indexOf('--settings') + 1]);
  const a = agy.agyArgs({ agent: agy.ANSWER_AGENT, model: 'm' });
  assert.deepEqual(settings(a).permissions, { deny: ['command(*)', 'write_file(*)', 'read_file(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)'] });
  assert.equal(settings(a).useG1Credits, false, 'never spends bought credits');
  const b = agy.agyArgs({ agent: agy.LOOKUP_AGENT, conversationId: IDS[0] });
  assert.deepEqual(settings(b).permissions.allow, ['mcp(deplaofiles/*)']);
  assert.ok(!b.includes('--model') && b[b.indexOf('--conversation') + 1] === IDS[0]);
});

test('what the CLI prints is read: sign-in, models, quota', () => {
  assert.deepEqual(agy.parseLogin({ code: 0, stdout: 'Signed in as a.b@shop.vn (Google OAuth).\n' }), { signedIn: true, email: 'a.b@shop.vn' });
  assert.deepEqual(agy.parseLogin({ code: 1, stdout: 'Not signed in' }), { signedIn: false, email: null });
  assert.equal(agy.parseLogin(null), null);
  assert.deepEqual(agy.parseModels('Fetching available models...\ngemini-helium-low\tGemini Helium (Low)\r\nclaude-opus-5-5-low\tClaude Opus 5.5 (Low)\n\n'), [
    { value: 'gemini-helium-low', label: 'Gemini Helium (Low)' }, { value: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low)' },
  ]);
  const at = Date.UTC(2026, 11, 27, 16, 20);
  assert.deepEqual(agy.parseQuota(usage({ resetAt: at })), [
    { id: 'gemini-weekly', group: 'gemini', window: 'weekly', used: 56, resetAt: at },
    { id: 'gemini-5h', group: 'gemini', window: '5h', used: 4, resetAt: at },
    { id: '3p-weekly', group: '3p', window: 'weekly', used: 0, resetAt: at },
  ]);
  assert.deepEqual(agy.parseQuota('Error: nope'), []);
  assert.equal(agy.atLeast('1.10.0', '1.6.0'), true);
  assert.equal(agy.atLeast('1.5.28', '1.6.0'), false);
});

test('the tokens of a run are added up step by step, not read from the conversation total', () => {
  const events = agy.readEvents();
  for (const ev of [
    { event: 'init', conversation_id: IDS[0], init: { model: 'gemini-x' } },
    { event: 'step_update', step_update: { step_index: 1, state: 'DONE', step_type: 'agent_response', usage: { input_tokens: 700, output_tokens: 20 } } },
    { event: 'step_update', step_update: { step_index: 3, state: 'DONE', step_type: 'agent_response', usage: { input_tokens: 900, output_tokens: 30 } } },
    { event: 'result', result: { conversation_id: IDS[0], status: 'SUCCESS', response: 'a', usage: { input_tokens: 99_000, output_tokens: 5000 } } },
  ]) events.line(JSON.stringify(ev));
  events.line('not json');
  assert.deepEqual(events.state.usage, { input: 1600, output: 50 });
  assert.deepEqual([events.state.conversationId, events.state.model], [IDS[0], 'gemini-x']);
});

test('failures land on the right codes', () => {
  const code = text => mapAgyError({ text }).code;
  assert.equal(code('RESOURCE_EXHAUSTED: You have exhausted your quota on this model'), 'AI_LIMIT');
  assert.equal(mapAgyError({ text: '429 Too Many Requests' }).retryAfterMs, 15 * 60_000);
  assert.equal(code('failed to retrieve token: secret keyring is locked'), 'AI_AUTH');
  assert.equal(mapAgyError({ needsSignIn: true }).code, 'AI_AUTH');
  const model = mapAgyError({ text: 'invalid model selection (--model "x" --effort ""): model x is not recognized as a known model', exitCode: 1 });
  assert.deepEqual([model.code, model.modelRefused], ['AI_BAD_REQUEST', true]);
  assert.match(model.original, /^exit 1 · invalid model selection/);
  assert.equal(code('Antigravity is not available in your country'), 'AI_NOT_ELIGIBLE');
  assert.equal(code('UNAVAILABLE: The model is overloaded'), 'AI_UNAVAILABLE');
  assert.equal(code('INVALID_ARGUMENT: request too large'), 'AI_BAD_REQUEST');
  assert.equal(code('something new'), 'AI_UNAVAILABLE');
});

test('a turn: own empty folder, agent without tools, clean environment, answer with this run\'s tokens; its conversation is deleted', async () => {
  const s = setup();
  try {
    const events = [];
    const out = await ask(s.provider, 'ok bạn ơi', { onEvent: e => events.push(e.type) });
    assert.deepEqual(out, { text: 'Xin chào từ Antigravity', model: 'gemini-helium-low', usage: { input: 100, output: 10 }, sessionId: null, exitCode: 0 });
    assert.deepEqual(events, ['step', 'first-token']);
    await until(() => s.runs().length === 1);
    const [run] = s.runs();
    assert.deepEqual(run.cwdFiles, ['.agents'], 'nothing else in the folder it runs in');
    assert.deepEqual(run.input, ['ok bạn ơi']);
    assert.match(run.agentFile, /\n---\n\nBạn là trợ lý\.\n\nTrả lời tối đa khoảng 70 từ\.\n$/);
    assert.deepEqual(run.env.sort(), ['AGY_CLI_DISABLE_AUTO_UPDATE', 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE']);
    // The CLI leaves the transcript folder behind: the app removes it with the conversation.
    const brain = path.join(s.dir, '.gemini', 'antigravity-cli', 'brain');
    const other = path.join(brain, IDS[1]);
    fs.mkdirSync(path.join(brain, run.conversation), { recursive: true });
    fs.mkdirSync(other, { recursive: true });
    assert.ok(await until(() => s.calls().some(c => c.args[0] === 'conversations') && !fs.existsSync(path.join(brain, run.conversation))));
    assert.deepEqual(s.calls().find(c => c.args[0] === 'conversations').args, ['conversations', 'clean', '--yes', run.conversation], 'only its own conversation');
    assert.ok(fs.existsSync(other), 'the user\'s own conversations stay');
    assert.equal(fs.existsSync(run.cwd), false, 'the run folder is removed');
  } finally { await s.done(); }
});

test('the answer does not wait for a process that will not end', async () => {
  const s = setup();
  try {
    const started = Date.now();
    assert.equal((await ask(s.provider, 'stay')).text, 'echo: stay');
    assert.ok(Date.now() - started < 8000);
    const controller = new AbortController();
    const again = ask(s.provider, 'stay', { signal: controller.signal });
    await again;
    controller.abort();
  } finally { await s.done(); }
});

test('without a chosen model: a small one for side jobs, the next one when the plan refuses it; a chosen one is not replaced', async () => {
  const s = setup({ extraEnv: { FAKE_AGY_REFUSE: 'gemini-helium-low', FAKE_AGY_MODELS: 'gemini-helium-low,gemini-4-hydrogen-medium,gemini-4-hydrogen-low' } });
  try {
    assert.equal((await ask(s.provider, 'ok', { work: 'quick' })).model, 'gemini-4-hydrogen-low');
    assert.equal((await ask(s.provider, 'ok')).model, 'gemini-4-hydrogen-medium');
    assert.equal((await ask(s.provider, 'ok')).model, 'gemini-4-hydrogen-medium', 'the refused one is not tried again');
    assert.equal(s.runs().filter(r => r.args.includes('gemini-helium-low')).length, 1);
    await assert.rejects(ask(s.provider, 'ok', { model: 'gemini-helium-low' }), err => err.code === 'AI_BAD_REQUEST' && /đổi model/.test(err.message));
    await s.provider.check();
    assert.deepEqual((await s.provider.models()).map(m => m.value), ['gemini-helium-low', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-low']);
  } finally { await s.done(); }
});

test('a used-up quota says when it fills again; an overloaded model is tried once more', async () => {
  const resetAt = Date.now() + 3 * HOUR;
  const s = setup({ extraEnv: { FAKE_AGY_USAGE: usage({ gemini5h: 0, resetAt }) } });
  try {
    await assert.rejects(ask(s.provider, 'limit'), err => err.code === 'AI_LIMIT' && Math.abs(err.retryAfterMs - 3 * HOUR) < 60_000 && /exhausted your quota/.test(err.original));
    assert.equal((await ask(s.provider, 'overloaded')).text, 'Lần hai được');
    await assert.rejects(ask(s.provider, 'silent'), err => err.code === 'AI_UNAVAILABLE');
  } finally { await s.done(); }
});

test('signed out: known before a run, so no browser opens; a run that asks for a sign-in is stopped at once', async () => {
  const out = setup({ login: '' });
  try {
    await assert.rejects(ask(out.provider, 'ok'), err => err.code === 'AI_AUTH');
    assert.equal(out.runs().length, 0, 'the CLI was only asked for its status');
    const st = await out.provider.status();
    assert.deepEqual([st.ready, st.message], [false, 'Google Antigravity chưa đăng nhập']);
  } finally { await out.done(); }
  const s = setup();
  try {
    const started = Date.now();
    await assert.rejects(ask(s.provider, 'login'), err => err.code === 'AI_AUTH');
    assert.ok(Date.now() - started < 15_000, 'it does not wait for the browser');
    // The sign-in was asked for a moment ago and proved wrong: the next turn asks again first.
    const asked = () => s.calls().filter(c => c.args[0] === 'login').length;
    const before = asked();
    await ask(s.provider, 'ok');
    assert.equal(asked(), before + 1);
    await ask(s.provider, 'ok');
    assert.equal(asked(), before + 1, 'a turn that worked is proof enough for a while');
    s.later(11 * 60_000);
    await ask(s.provider, 'ok');
    assert.equal(asked(), before + 2);
  } finally { await s.done(); }
});

test('stopping a turn ends the whole process tree', async () => {
  const s = setup();
  try {
    const controller = new AbortController();
    const run = ask(s.provider, 'hang', { signal: controller.signal });
    const pidsFile = path.join(s.dir, 'pids.json');
    assert.ok(await until(() => fs.existsSync(pidsFile) && fs.readFileSync(pidsFile, 'utf8')));
    const pids = JSON.parse(fs.readFileSync(pidsFile, 'utf8'));
    controller.abort();
    await assert.rejects(run, err => err.code === 'AI_TIMEOUT');
    const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
    assert.ok(await until(() => !pids.some(alive)), 'no process left behind');
  } finally { await s.done(); }
});

test('status: account, version, quota read in the background; an old version and a missing CLI are explained', async () => {
  const s = setup();
  try {
    const st = await s.provider.status();
    assert.deepEqual([st.ready, st.account, st.message], [true, 'chu@shop.vn', 'Sẵn sàng']);
    assert.match(st.detail, /1\.6\.2/);
    assert.ok(await until(() => s.seen.quota === 1));
    assert.deepEqual(s.provider.quota().map(q => [q.window, q.used]), [['5h', 4], ['weekly', 56]]);
    await s.provider.status();
    assert.equal(s.calls().filter(c => c.args[0] === 'usage').length, 1, 'not read again within minutes');
  } finally { await s.done(); }
  const claude = setup({ settings: { connections: { antigravity: { model: 'claude-opus-5-5-low' } } } });
  try {
    await claude.provider.status();
    await until(() => claude.seen.quota === 1);
    assert.deepEqual(claude.provider.quota().map(q => [q.window, q.used]), [['weekly', 0]], 'the quota of the chosen model');
  } finally { await claude.done(); }
  const old = setup({ extraEnv: { FAKE_AGY_VERSION: '1.5.30' } });
  try {
    const st = await old.provider.status();
    assert.deepEqual([st.ready, st.state], [false, 'unavailable']);
    assert.match(st.message, /1\.5\.30 đã cũ, cần bản 1\.6\.0 trở lên/);
    await assert.rejects(ask(old.provider, 'ok'), err => err.code === 'AI_UNAVAILABLE' && /đã cũ/.test(err.message));
  } finally { await old.done(); }
  const none = createAntigravity({ settings: () => normalize({}), log() {}, find: () => ({ path: null, configured: false }) });
  try {
    assert.deepEqual([(await none.status()).ready, (await none.status()).state], [false, 'unavailable']);
    await assert.rejects(ask(none, 'ok'), err => err.code === 'AI_UNAVAILABLE');
    assert.ok((await none.models()).length > 2, 'model names to choose from before the CLI is there');
  } finally { none.close(); }
});

test('signing in opens a console window on the CLI; signing out is left to the user', async () => {
  const spawned = [];
  const provider = createAntigravity({
    settings: () => normalize({}), log() {}, env: { GEMINI_API_KEY: 'k', PATH: '' }, find: () => ({ path: 'C:\\Program Files\\agy\\agy.exe', configured: false }),
    spawn: (file, args, opts) => { spawned.push({ file, args, opts }); return { unref() {}, on() { return this; } }; },
  });
  try {
    const res = await provider.login();
    assert.match(res.message, /cửa sổ dòng lệnh/);
    assert.equal(spawned.length, 1);
    if (process.platform === 'win32') {
      assert.equal(spawned[0].args.at(-1), '"start "Google Antigravity" "C:\\Program Files\\agy\\agy.exe" login"');
      assert.equal(spawned[0].opts.env.GEMINI_API_KEY, undefined);
    }
    assert.equal((await provider.logout()).done, false);
    assert.equal(provider.canLogout, false);
  } finally { provider.close(); }
});

test('conversations to delete survive a restart; one the CLI does not know does not hold up the others', async () => {
  const dir = tempDir('agy-ledger');
  let now = 1_000_000;
  const brain = id => path.join(dir, '.gemini', 'antigravity-cli', 'brain', id);
  const cleaned = [];
  const make = clean => new AgyConversations({ dataDir: dir, home: dir, now: () => now, delayMs: 5, clean });
  try {
    IDS.forEach(id => fs.mkdirSync(brain(id), { recursive: true }));
    const first = make(async () => { throw new Error('not yet'); });
    first.keep(IDS[0], HOUR);
    first.drop(IDS[1]);
    first.drop('../../etc');
    first.close();
    const second = make(async ids => { if (ids.length > 1 || ids[0] === IDS[1]) return false; cleaned.push(...ids); return true; });
    second.drop(IDS[2]);
    assert.ok(await until(() => cleaned.length === 1));
    await second.sweep();
    assert.deepEqual(cleaned, [IDS[2]]);
    assert.ok(fs.existsSync(brain(IDS[0])), 'a session someone may go on with stays');
    assert.ok(fs.existsSync(brain(IDS[1])), 'tried again later');
    assert.ok(!fs.existsSync(brain(IDS[2])));
    for (let i = 0; i < 5; i++) await second.sweep();
    assert.ok(!fs.existsSync(brain(IDS[1])), 'given up: the leftovers go anyway');
    now += HOUR;
    await second.sweep();
    assert.deepEqual(cleaned, [IDS[2], IDS[0]]);
    second.close();
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'antigravity-conversations.json'), 'utf8')), {});
    rmDir(dir);
    second.keep(IDS[0], HOUR);
    assert.ok(!fs.existsSync(dir), 'the data folder of a removed app does not come back');
  } finally { rmDir(dir); }
});

test('employees and outside software never reach the Google plan, whatever the sharing setting says; the card shows the quota', async () => {
  const dir = tempDir('agy-engine');
  const google = { ...scriptedProvider('antigravity'), sharedUse: false, quota: () => [{ window: '5h', used: 12, resetAt: 5 }] };
  const chatgpt = scriptedProvider('chatgpt');
  const engine = new Engine({ dataDir: dir, deplao: fakeDeplao({ storage: { settings: { shareWithOthers: true } } }), timers: false, providers: { chatgpt, antigravity: google } });
  try {
    await engine.init();
    const request = feature => ({ messages: [{ role: 'user', content: 'x' }], origin: { feature } });
    for (const feature of ['employee', 'api']) {
      await assert.rejects(engine.complete('antigravity', request(feature)), err => err.code === 'AI_NOT_ELIGIBLE' && /chỉ cho chủ gói dùng/.test(err.message));
      await engine.complete('chatgpt', request(feature));
    }
    assert.equal(google.runs.length, 0);
    assert.equal((await engine.complete('antigravity', request('chat'))).text, 'answer from antigravity');
    const card = await engine.card('antigravity');
    assert.deepEqual([card.name, card.quota], ['Google Antigravity', [{ window: '5h', used: 12, resetAt: 5 }]]);
    assert.deepEqual((await engine.card('chatgpt')).quota, []);
  } finally { await engine.close(); rmDir(dir); }
});
