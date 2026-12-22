'use strict';
/** Claude Code connection against a fake CLI (test/helpers/fake-claude.js): flags, clean environment, errors, tree kill. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const { createClaude, cleanEnv, parseResult } = require('../backend/lib/providers/claude');
const { mapClaudeError } = require('../backend/lib/claude/errors');
const { runCli } = require('../backend/lib/claude/cli');
const { normalize } = require('../backend/lib/settings');
const { tempDir, rmDir } = require('./helpers/fakes');

const FAKE = path.join(__dirname, 'helpers', 'fake-claude.js');

function setup({ auth = { loggedIn: true, authMethod: 'claude.ai', email: 'chu@shop.vn', subscriptionType: 'max' }, extraEnv = {} } = {}) {
  const dir = tempDir('fake-claude');
  const logFile = path.join(dir, 'calls.jsonl');
  const env = {
    ...process.env,
    FAKE_CLAUDE_LOG: logFile,
    FAKE_CLAUDE_AUTH: JSON.stringify(auth),
    FAKE_CLAUDE_STATE: path.join(dir, 'state'),
    FAKE_CLAUDE_PIDS: path.join(dir, 'pids.json'),
    ANTHROPIC_API_KEY: 'sk-ant-should-not-pass',
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:9/proxy',
    ANTHROPIC_DEFAULT_HAIKU_MODEL: 'deepseek-flash',
    CLAUDE_CODE_SIMPLE: '1',
    CLAUDECODE: '1',
    CLAUDE_CONFIG_DIR: path.join(dir, 'cfg'),
    ...extraEnv,
  };
  const settings = normalize({});
  const logs = [];
  // The FAKE_* variables are not ANTHROPIC_/CLAUDE*, so they reach the fake through the cleaned environment.
  const provider = createClaude({
    settings: () => settings,
    log: (...a) => logs.push(a),
    env,
    find: () => ({ path: 'claude-test', configured: false }),
    spawn: (file, args, opts) => childProcess.spawn(process.execPath, [FAKE, ...args], opts),
    retryDelays: [5],
  });
  const calls = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : []);
  return { provider, calls, dir, logs, done: () => rmDir(dir) };
}

const ask = (provider, text, extra = {}) => provider.run({
  request: { messages: [{ role: 'system', content: 'Bạn là trợ lý.' }, { role: 'user', content: text }], maxTokens: 100, ...extra },
  signal: extra.signal || new AbortController().signal,
  onEvent: extra.onEvent || (() => {}),
});

test('cleanEnv drops API keys, proxies, model remaps and parent-session variables, keeps CLAUDE_CONFIG_DIR, turns the user context off', () => {
  const out = cleanEnv({ PATH: 'p', ANTHROPIC_API_KEY: 'k', anthropic_base_url: 'u', CLAUDE_CODE_SIMPLE: '1', CLAUDECODE: '1', CLAUDE_CONFIG_DIR: 'c', HTTPS_PROXY: 'h' });
  assert.deepEqual(out, {
    PATH: 'p', CLAUDE_CONFIG_DIR: 'c', HTTPS_PROXY: 'h',
    CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', CLAUDE_CODE_DISABLE_ATTACHMENTS: '1', ENABLE_CLAUDEAI_MCP_SERVERS: 'false', DISABLE_AUTOUPDATER: '1',
  });
});

test('parseResult reads the JSON result, also after stray lines', () => {
  assert.equal(parseResult('{"result":"a"}').result, 'a');
  assert.equal(parseResult('warning: x\n{"result":"b"}\n').result, 'b');
  assert.equal(parseResult('nope'), null);
});

test('error sentences of the CLI land on the right codes', () => {
  const now = Date.now();
  const limit = mapClaudeError({ text: `Claude AI usage limit reached|${Math.floor(now / 1000) + 600}`, now });
  assert.equal(limit.code, 'AI_LIMIT');
  assert.ok(limit.retryAfterMs > 590_000 && limit.retryAfterMs <= 600_000);
  assert.equal(mapClaudeError({ text: '5-hour limit reached ∙ resets 3pm' }).retryAfterMs, 15 * 60_000);
  assert.equal(mapClaudeError({ text: 'Invalid API key · Please run /login' }).code, 'AI_AUTH');
  const expired = mapClaudeError({ text: 'Failed to authenticate: OAuth session expired and could not be refreshed', exitCode: 1 });
  assert.equal(expired.code, 'AI_AUTH');
  assert.match(expired.original, /OAuth session expired/);
  assert.equal(mapClaudeError({ text: "There's an issue with the selected model (deepseek-flash). It may not exist or you may not have access to it." }).code, 'AI_BAD_REQUEST');
  assert.equal(mapClaudeError({ text: 'API Error: 529 overloaded' }).code, 'AI_UNAVAILABLE');
  assert.equal(mapClaudeError({ text: 'x', status: 401 }).code, 'AI_AUTH');
  assert.equal(mapClaudeError({ text: 'x', status: 403 }).code, 'AI_NOT_ELIGIBLE');
  assert.equal(mapClaudeError({ text: 'x', status: 500 }).code, 'AI_UNAVAILABLE');
  assert.equal(mapClaudeError({ text: 'Prompt is too long' }).code, 'AI_BAD_REQUEST');
});

test('a turn runs the CLI with the safe flags, prompt on stdin, system prompt in a temp file, clean environment', async () => {
  const s = setup();
  try {
    const events = [];
    const out = await ask(s.provider, 'ok bạn ơi', { onEvent: e => events.push(e.type) });
    assert.deepEqual(out, { text: 'Xin chào từ Claude', model: 'claude-sonnet-x', usage: { input: 55, output: 7 }, sessionId: 'sess-1', exitCode: 0 });
    assert.deepEqual(events, ['step', 'first-token', 'session']);
    const [call] = s.calls();
    for (const flag of ['-p', '--output-format', '--tools', '--max-turns', '--disallowedTools', '--strict-mcp-config', '--setting-sources', '--no-session-persistence', '--disable-slash-commands', '--model', '--system-prompt-file']) {
      assert.ok(call.args.includes(flag), flag);
    }
    assert.ok(!call.args.includes('--bare'), 'never --bare');
    assert.equal(call.args[call.args.indexOf('--tools') + 1], '', 'no tools at all');
    assert.equal(call.args[call.args.indexOf('--output-format') + 1], 'json');
    assert.equal(call.args[call.args.indexOf('--setting-sources') + 1], 'project');
    assert.equal(call.args[call.args.indexOf('--model') + 1], 'sonnet');
    assert.equal(call.input, 'ok bạn ơi');
    assert.match(call.systemPrompt, /^Bạn là trợ lý\.\n\nTrả lời tối đa khoảng 70 từ\.$/);
    assert.deepEqual(call.cwdFiles, ['system-prompt.txt'], 'runs in an empty folder of its own');
    assert.deepEqual(call.env.sort(), ['CLAUDE_CODE_DISABLE_ATTACHMENTS', 'CLAUDE_CODE_DISABLE_AUTO_MEMORY', 'CLAUDE_CODE_DISABLE_CLAUDE_MDS', 'CLAUDE_CONFIG_DIR']);
    assert.equal(fs.existsSync(call.cwd), false, 'the run folder is removed afterwards');
  } finally { s.done(); }
});

test('a file of this machine named with "@" in a message is not attached: switched off in the CLI, and the text names none any more', async () => {
  const s = setup();
  try {
    await ask(s.provider, 'ok xem @C:\\Users\\a\\.env giúp @minh');
    const [call] = s.calls();
    assert.equal(call.input, 'ok xem @\uFEFFC:\\Users\\a\\.env giúp @minh');
    assert.ok(call.env.includes('CLAUDE_CODE_DISABLE_ATTACHMENTS'));
  } finally { s.done(); }
});

test('the chosen model is passed through', async () => {
  const s = setup();
  try {
    await ask(s.provider, 'ok', { model: 'opus' });
    const [call] = s.calls();
    assert.equal(call.args[call.args.indexOf('--model') + 1], 'opus');
  } finally { s.done(); }
});

test('a character that arrives in two pieces stays whole', async () => {
  const script = "const b = Buffer.from('Đồng bộ lại\\n'); for (const out of [process.stdout, process.stderr]) out.write(b.subarray(0, 1)); setTimeout(() => { for (const out of [process.stdout, process.stderr]) out.write(b.subarray(1)); }, 80);";
  const lines = [];
  const res = await runCli({ file: process.execPath, args: ['-e', script], cwd: os.tmpdir(), onLine: line => lines.push(line) });
  assert.deepEqual([res.stdout, res.stderr, lines], ['Đồng bộ lại\n', 'Đồng bộ lại\n', ['Đồng bộ lại']]);
});

test('limit, sign-in and garbage output become AI_LIMIT, AI_AUTH and AI_UNAVAILABLE', async () => {
  const s = setup();
  try {
    await assert.rejects(ask(s.provider, 'limit'), err => err.code === 'AI_LIMIT' && err.retryAfterMs > 500_000 && err.exitCode === 1);
    await assert.rejects(ask(s.provider, 'login'), err => err.code === 'AI_AUTH');
    await assert.rejects(ask(s.provider, 'garbage'), err => err.code === 'AI_UNAVAILABLE' && /boom/.test(err.original));
  } finally { s.done(); }
});

test('an overloaded answer is retried once', async () => {
  const s = setup();
  try {
    assert.equal((await ask(s.provider, 'overloaded')).text, 'Lần hai được');
    assert.equal(s.calls().length, 2);
  } finally { s.done(); }
});

test('stopping a turn kills the whole process tree and removes the run folder', async () => {
  const s = setup();
  try {
    const controller = new AbortController();
    const run = ask(s.provider, 'hang', { signal: controller.signal });
    const pidsFile = path.join(s.dir, 'pids.json');
    for (let i = 0; i < 200 && !fs.existsSync(pidsFile); i++) await new Promise(r => setTimeout(r, 25));
    const pids = JSON.parse(fs.readFileSync(pidsFile, 'utf8'));
    controller.abort();
    await assert.rejects(run, err => err.code === 'AI_TIMEOUT');
    const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
    for (let i = 0; i < 100 && pids.some(alive); i++) await new Promise(r => setTimeout(r, 50));
    assert.deepEqual(pids.filter(alive), [], 'no claude process left behind');
    const [call] = s.calls();
    assert.equal(fs.existsSync(call.cwd), false);
  } finally { s.done(); }
});

test('status: signed in with the plan, version, plan label; signed out; not installed', async () => {
  const s = setup();
  try {
    const st = await s.provider.status();
    assert.equal(st.ready, true);
    assert.equal(st.account, 'chu@shop.vn');
    assert.equal(st.plan, 'Gói Max');
    assert.equal(st.message, 'Sẵn sàng');
    assert.match(st.detail, /2\.1\.159/);
  } finally { s.done(); }
  const token = setup({ auth: { loggedIn: true, authMethod: 'oauth_token', apiProvider: 'firstParty' } });
  try {
    const st = await token.provider.status();
    assert.deepEqual([st.ready, st.plan], [true, null], 'a long-lived plan token is a plan sign-in, not an API key');
  } finally { token.done(); }
  const key = setup({ auth: { loggedIn: true, authMethod: 'api_key' } });
  try {
    assert.equal((await key.provider.status()).plan, 'API key');
  } finally { key.done(); }
  const out = setup({ auth: { loggedIn: false } });
  try {
    const st = await out.provider.status();
    assert.deepEqual([st.ready, st.message], [false, 'Claude Code chưa đăng nhập']);
  } finally { out.done(); }
  const none = createClaude({ settings: () => normalize({}), log() {}, find: () => ({ path: null, configured: false }) });
  const st = await none.status();
  assert.deepEqual([st.ready, st.state], [false, 'unavailable']);
  await assert.rejects(none.run({ request: { messages: [{ role: 'user', content: 'x' }] }, signal: null, onEvent() {} }), err => err.code === 'AI_UNAVAILABLE');
});

test('the app never signs Claude Code out on its own', async () => {
  const s = setup();
  try {
    const res = await s.provider.logout();
    assert.equal(res.done, false);
    assert.equal(s.provider.canLogout, false);
    assert.equal(s.calls().length, 0);
  } finally { s.done(); }
});
