'use strict';
/**
 * Lookups on Google Antigravity: the app's own read-only file server (cskh/lookup.js), one turn with its limits
 * (cskh/agyAgent.js against test/helpers/fake-agy.js), and a bound chat that runs on it, from the message to the task.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
const { startLookup, globSource, RESULT_BYTES } = require('../backend/lib/cskh/lookup');
const { runAgyAgent } = require('../backend/lib/cskh/agyAgent');
const { AgentInbox } = require('../backend/lib/cskh/agent');
const { agyEnv, conversationOf } = require('../backend/lib/antigravity/cli');
const { createAntigravity } = require('../backend/lib/providers/antigravity');
const { Engine } = require('../backend/lib/engine');
const { CskhRuntime } = require('../backend/lib/cskh/runtime');
const { until, tempDir, rmDir, fakeDeplao, scriptedProvider } = require('./helpers/fakes');

const FAKE = path.join(__dirname, 'helpers', 'fake-agy.js');
const spawnFake = (file, args, opts) => childProcess.spawn(process.execPath, [FAKE, ...args], opts);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('jpeg')]);
const CONVERSATION = '11111111-1111-4111-8111-111111111111';

/** A project copy and an attachments folder, with a file outside both. */
function project() {
  const root = tempDir('agy-copy');
  const write = (rel, data) => {
    const file = path.join(root, ...rel.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
  };
  write('mirror/app/src/pos/sync.ts', 'export function syncOrders() {\n  return retry(orders); // đồng bộ lại\n}\n');
  write('mirror/app/src/pos/List.tsx', 'import { syncOrders } from "./sync";\n\nexport const List = () => syncOrders();\n');
  write('mirror/app/docs/huong-dan.md', '# Đồng bộ\nBấm Đồng bộ lại.\n');
  write('mirror/app/.env', 'KEY=1');
  write('input/01-loi.jpg', JPEG);
  write('input/02-log.txt', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Lỗi 500 khi đồng bộ', 'utf16le')]));
  write('outside.txt', 'bên ngoài');
  return { root, write, mirrorRoot: path.join(root, 'mirror'), inputDir: path.join(root, 'input'), done: () => rmDir(root) };
}

async function lookupOn(p, opts = {}) {
  const lookup = await startLookup({ mirrorRoot: p.mirrorRoot, inputDir: p.inputDir, ...opts });
  const ask = async (name, args) => {
    const out = await lookup.call(name, args);
    return { error: !!out.isError, text: out.content.map(c => c.text || '').join('\n'), content: out.content };
  };
  return { lookup, ask };
}

test('the file server answers only its own run: this machine, its key, the three read tools', async () => {
  const p = project();
  const { lookup } = await lookupOn(p);
  try {
    assert.match(lookup.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    const post = (body, key = lookup.token) => fetch(lookup.url, { method: 'POST', headers: { authorization: `Bearer ${key}` }, body: typeof body === 'string' ? body : JSON.stringify(body) });
    const rpc = async (method, params) => (await (await post({ jsonrpc: '2.0', id: 1, method, params })).json());
    assert.equal((await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'other')).status, 401);
    assert.equal((await fetch(lookup.url, { headers: { authorization: `Bearer ${lookup.token}` } })).status, 405);
    assert.equal((await post('not json')).status, 400);
    assert.equal((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
    assert.equal((await rpc('initialize', { protocolVersion: '2025-11-25' })).result.protocolVersion, '2025-11-25');
    assert.deepEqual((await rpc('tools/list')).result.tools.map(x => x.name), ['Read', 'Grep', 'Glob']);
    assert.equal((await rpc('resources/list')).error.code, -32601);
    const read = await rpc('tools/call', { name: 'Read', arguments: { file_path: 'app/docs/huong-dan.md' } });
    assert.equal(read.result.content[0].text, '1\t# Đồng bộ\n2\tBấm Đồng bộ lại.\n3\t');
    assert.equal((await rpc('tools/call', { name: 'Write', arguments: {} })).result.isError, true);
  } finally { lookup.close(); p.done(); }
});

test('Read: numbered lines, a part of a long file and how to read on, pictures and logs as they are', async () => {
  const p = project();
  const seen = [];
  const { lookup, ask } = await lookupOn(p, { onTool: ev => seen.push(ev) });
  try {
    p.write('mirror/app/long.md', Array.from({ length: 3000 }, (_, i) => `Dòng số ${i + 1}: đồng bộ đơn hàng`).join('\n'));
    const first = await ask('Read', { file_path: '/app/long.md' });
    assert.ok(Buffer.byteLength(first.text) <= RESULT_BYTES, `${Buffer.byteLength(first.text)} bytes`);
    const [, to] = /\(lines 1-(\d+) of 3000; read on with offset \d+\)$/.exec(first.text);
    const next = await ask('Read', { file_path: 'app\\long.md', offset: Number(to) + 1, limit: 2 });
    assert.equal(next.text.split('\n')[0], `${Number(to) + 1}\tDòng số ${Number(to) + 1}: đồng bộ đơn hàng`);
    assert.equal(next.text.split('\n').length, 3, 'two lines and where it goes on');
    assert.match((await ask('Read', { file_path: 'app/long.md', offset: 9000 })).text, /has 3000 lines/);

    const picture = await ask('Read', { file_path: '_dinh-kem/01-loi.jpg' });
    assert.deepEqual(picture.content, [{ type: 'image', mimeType: 'image/jpeg', data: JPEG.toString('base64') }]);
    assert.equal((await ask('Read', { file_path: '_dinh-kem/02-log.txt' })).text, '1\tLỗi 500 khi đồng bộ', 'UTF-16 as PowerShell writes it');
    p.write('input/03-don.pdf', '%PDF-1.7 x');
    assert.equal((await ask('Read', { file_path: '_dinh-kem/03-don.pdf' })).content[0].resource.mimeType, 'application/pdf');
    p.write('input/04-x.bin', Buffer.from([1, 0, 2, 0]));
    assert.equal((await ask('Read', { file_path: '_dinh-kem/04-x.bin' })).error, true);

    assert.match((await ask('Read', { file_path: 'app/khong-co.ts' })).text, /There is no file app\/khong-co\.ts/);
    assert.match((await ask('Read', { file_path: 'app/src' })).text, /is a folder/);
    assert.deepEqual([...lookup.filesRead], ['app/long.md'], 'attachments are not files of the project');
    assert.deepEqual(seen[0], { tool: 'Read', rel: 'app/long.md' });
    assert.equal(lookup.counts().denied, 0);
  } finally { lookup.close(); p.done(); }
});

test('nothing outside the project copy and the attachments is read or listed, however the path is written', async () => {
  const p = project();
  const { lookup, ask } = await lookupOn(p);
  try {
    // A link inside the copy that leads out of it.
    fs.symlinkSync(p.root, path.join(p.mirrorRoot, 'app', 'loi-tat'), 'junction');
    const tries = [
      path.join(p.root, 'outside.txt'), '../outside.txt', 'app/../../outside.txt', 'app\\..\\..\\outside.txt', '_dinh-kem/../../outside.txt', '~/outside.txt',
      `file:///${p.root.replace(/\\/g, '/')}/outside.txt`, '\\\\localhost\\c$\\outside.txt', 'app/loi-tat/outside.txt', 'app/.env', 'app\0', '', undefined,
    ];
    for (const file_path of tries) {
      const out = await ask('Read', { file_path });
      assert.ok(out.error && !out.text.includes('bên ngoài') && !out.text.includes('KEY=1'), String(file_path));
    }
    assert.ok(lookup.counts().denied >= 10);
    for (const where of ['..', p.root, 'app/loi-tat']) {
      assert.equal((await ask('Grep', { pattern: 'ngoài|KEY', path: where })).error, true, where);
      assert.equal((await ask('Glob', { pattern: '**', path: where })).error, true, where);
    }
    const all = await ask('Glob', { pattern: '**' });
    assert.deepEqual(all.text.split('\n'), ['3 files', 'app/docs/huong-dan.md', 'app/src/pos/List.tsx', 'app/src/pos/sync.ts']);
    assert.equal((await ask('Grep', { pattern: 'KEY=1' })).text, 'No matches.');
    // Without attachments that folder does not exist.
    const bare = await lookupOn(p, { inputDir: null });
    try { assert.equal((await bare.ask('Read', { file_path: '_dinh-kem/01-loi.jpg' })).error, true); } finally { bare.lookup.close(); }
  } finally { lookup.close(); p.done(); }
});

test('Grep: places as file:line, modes, context, name filters, a pattern that is no regular expression', async () => {
  const p = project();
  const { lookup, ask } = await lookupOn(p);
  try {
    assert.equal((await ask('Grep', { pattern: 'syncOrders' })).text, [
      '3 matching lines in 2 files',
      'app/src/pos/List.tsx:1: import { syncOrders } from "./sync";',
      'app/src/pos/List.tsx:3: export const List = () => syncOrders();',
      'app/src/pos/sync.ts:1: export function syncOrders() {',
    ].join('\n'));
    assert.equal((await ask('Grep', { pattern: 'SYNCORDERS', output_mode: 'files', ignore_case: true })).text, '3 matching lines in 2 files\napp/src/pos/List.tsx\napp/src/pos/sync.ts');
    assert.match((await ask('Grep', { pattern: '(?i)SYNCorders', output_mode: 'count' })).text, /List\.tsx \(2\)\napp\/src\/pos\/sync\.ts \(1\)$/);
    assert.equal((await ask('Grep', { pattern: 'retry', context: 1 })).text, '1 matching lines in 1 files\napp/src/pos/sync.ts-1- export function syncOrders() {\napp/src/pos/sync.ts:2:   return retry(orders); // đồng bộ lại\napp/src/pos/sync.ts-3- }');
    assert.match((await ask('Grep', { pattern: 'syncOrders', glob: '*.ts' })).text, /^1 matching lines in 1 files/);
    assert.match((await ask('Grep', { pattern: 'syncOrders', path: 'app/src', glob: 'pos/*.{ts,tsx}' })).text, /in 2 files/);
    assert.match((await ask('Grep', { pattern: 'syncOrders', path: 'app/src/pos/sync.ts' })).text, /in 1 files/);
    assert.match((await ask('Grep', { pattern: 'Lỗi', path: '_dinh-kem' })).text, /_dinh-kem\/02-log\.txt:1: Lỗi 500/);
    assert.match((await ask('Grep', { pattern: 'retry(' })).text, /sync\.ts:2:[\s\S]*searched as plain text/);
    assert.equal((await ask('Grep', { pattern: 'x', path: 'app/khong-co' })).error, true);
    assert.deepEqual(lookup.searches.slice(0, 2), ['syncOrders', 'SYNCORDERS']);

    // More than fits: what is left out is named, with room for the next search.
    for (let i = 0; i < 40; i++) p.write(`mirror/app/many/file-${i}.txt`, Array.from({ length: 20 }, () => `needle ${'đ'.repeat(60)}`).join('\n'));
    const fresh = await lookupOn(p);
    try {
      const many = await fresh.ask('Grep', { pattern: 'needle' });
      assert.match(many.text, /^800 matching lines in 40 files\n/);
      assert.match(many.text, /matches also in: app\/many\/file-\d+\.txt \(20\), .*Narrow the search/);
      assert.ok(Buffer.byteLength(many.text) <= RESULT_BYTES, `${Buffer.byteLength(many.text)} bytes`);
    } finally { fresh.lookup.close(); }
  } finally { lookup.close(); p.done(); }
});

test('Glob patterns; a pattern that would never end is stopped; after finish() every call gets the note', async () => {
  const p = project();
  let refused = 0;
  const { lookup, ask } = await lookupOn(p, { onRefused: () => { refused += 1; } });
  try {
    const re = glob => new RegExp(globSource(glob));
    assert.ok(re('*.ts').test('app/src/a.ts') && !re('*.ts').test('app/src/a.tsx'));
    assert.ok(re('app/**/*.ts').test('app/a.ts') && re('app/**/*.ts').test('app/x/y/a.ts') && !re('app/*.ts').test('app/x/a.ts'));
    assert.ok(re('./src/*.{ts,js}').test('src/a.js') && re('a?.md').test('x/ab.md') && !re('a.md').test('aXmd'));
    assert.equal((await ask('Glob', { pattern: 'LIST*' })).text, '1 files\napp/src/pos/List.tsx');
    assert.equal((await ask('Glob', { pattern: '*.py' })).text, 'No files match.');

    p.write('mirror/app/slow.txt', `${'a'.repeat(40)}!`);
    const fresh = await lookupOn(p);
    try { assert.match((await fresh.ask('Grep', { pattern: '^(a+)+$' })).text, /takes too long/); } finally { fresh.lookup.close(); }

    lookup.finish('Trả lời ngay.');
    lookup.finish('khác');
    assert.equal((await ask('Read', { file_path: 'app/docs/huong-dan.md' })).text, 'Trả lời ngay.');
    assert.deepEqual([refused, lookup.counts().refused, lookup.filesRead.size], [1, 1, 0]);
  } finally { lookup.close(); p.done(); }
});

function runner(fakeEnv = {}) {
  const p = project();
  const logFile = path.join(p.root, 'calls.jsonl');
  const run = opts => runAgyAgent({
    agyPath: 'agy-test', env: agyEnv({ ...process.env, FAKE_AGY_LOG: logFile, ...fakeEnv }), spawn: spawnFake,
    mirrorRoot: p.mirrorRoot, inputDir: p.inputDir, systemPrompt: 'Bạn là trợ lý hỗ trợ.', prompt: 'Khách báo đơn không đồng bộ',
    model: 'gemini-x', steps: 10, timeoutMs: 20_000, ...opts,
  });
  const calls = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
  return { ...p, run, calls };
}
const after = (args, flag) => args[args.indexOf(flag) + 1];

test('one turn: the question, lookups through the app, the answer with what was read, the session to go on with', async () => {
  const s = runner({ FAKE_AGY_CALLS: JSON.stringify([['Grep', { pattern: 'syncOrders' }], ['Read', { file_path: 'app/src/pos/sync.ts' }], ['Read', { file_path: '_dinh-kem/01-loi.jpg' }], ['Read', { file_path: 'C:/Windows/win.ini' }]]) });
  try {
    const tools = [];
    const kept = [];
    const out = await s.run({ onTool: ev => tools.push(ev), onConversation: id => kept.push(id) });
    const [call] = s.calls();
    assert.match(out.text, /^Bạn vào Cài đặt → POS/);
    assert.deepEqual([out.sessionId, kept], [`agy:${call.conversation}`, [call.conversation]]);
    assert.deepEqual([out.filesRead, out.searches, out.deniedReads, out.limited, out.shortened], [['app/src/pos/sync.ts'], ['syncOrders'], 1, false, false]);
    assert.deepEqual([out.usage, out.model, out.exitCode], [{ input: 900, output: 90 }, 'gemini-x', 0], 'four rounds of lookups and the answer');
    assert.deepEqual(tools.map(x => [x.tool, x.rel]), [['Grep', ''], ['Read', 'app/src/pos/sync.ts'], ['Read', ''], ['Read', '']]);
    assert.match(call.heard[2], /\[image image\/jpeg\]/);

    assert.deepEqual(call.input, ['Khách báo đơn không đồng bộ']);
    assert.equal(call.agent, 'deplao-lookup');
    assert.match(call.agentFile, /\n---\n\nBạn là trợ lý hỗ trợ\.\n$/);
    assert.match(call.agentFile, /\ntools: \[\]\n/);
    assert.deepEqual(call.cwdFiles, ['.agents'], 'the project copy is not where it runs');
    assert.ok(!call.agentFile.includes(s.root), 'no path of this machine');
    assert.ok(!call.args.includes('--conversation'));
    assert.equal(fs.existsSync(call.cwd), false);
  } finally { s.done(); }
});

test('it goes on with its own conversation, never with a session of Claude Code', async () => {
  const s = runner();
  try {
    assert.equal((await s.run({ resumeSessionId: `agy:${CONVERSATION}` })).sessionId, `agy:${CONVERSATION}`);
    await s.run({ resumeSessionId: CONVERSATION });
    const [own, foreign] = s.calls();
    assert.equal(after(own.args, '--conversation'), CONVERSATION);
    assert.ok(!foreign.args.includes('--conversation'));
  } finally { s.done(); }
});

test('out of steps: the tools say so and the AI ends by itself; one that goes on is stopped and asked once more without tools', async () => {
  const obey = runner({ FAKE_AGY_ENDLESS: 'obey' });
  try {
    let wraps = 0;
    const out = await obey.run({ steps: 3, onWrapUp: () => { wraps += 1; } });
    assert.match(out.text, /^Bạn vào Cài đặt/);
    assert.deepEqual([out.limited, wraps, obey.calls().length], [true, 1, 1], 'one run');
    assert.equal(out.searches.length, 2, 'the third round got the limit');
  } finally { obey.done(); }

  const never = runner({ FAKE_AGY_ENDLESS: 'never' });
  try {
    const inbox = new AgentInbox();
    const out = await never.run({ steps: 3, inbox });
    assert.match(out.text, /^Bạn vào Cài đặt/);
    assert.equal(out.limited, true);
    const [wrap] = never.calls();
    assert.equal(wrap.agent, 'deplao-answer');
    assert.equal(after(wrap.args, '--conversation'), conversationOf(out.sessionId), 'in the same conversation');
    assert.ok(!wrap.agentFile.includes('mcpServers'));
    assert.match(wrap.input[0], /^Đã hết số bước tra cứu/);
    assert.equal(inbox.send('muộn'), false, 'a message that comes now is the next turn');
  } finally { never.done(); }
});

test('out of time: stopped, then answered from what was read; when even that fails the turn says it took too long', async () => {
  const s = runner({ FAKE_AGY_WORK_MS: '30000' });
  try {
    const started = Date.now();
    const out = await s.run({ timeoutMs: 1500 });
    assert.deepEqual([out.limited, out.filesRead], [true, ['app/src/pos/sync.ts']]);
    assert.ok(Date.now() - started < 12_000);
  } finally { s.done(); }
  const fails = runner({ FAKE_AGY_WORK_MS: '30000', FAKE_AGY_WRAP_FAIL: '1' });
  try {
    await assert.rejects(fails.run({ timeoutMs: 1500 }), err => err.code === 'AI_TIMEOUT' && /quá lâu/.test(err.message) && err.filesRead.length === 1 && /^agy:/.test(err.sessionId));
  } finally { fails.done(); }
});

test('an answer does not wait for a CLI that takes long to end', async () => {
  const s = runner({ FAKE_AGY_LINGER_MS: '30000' });
  try {
    const started = Date.now();
    const out = await s.run();
    assert.match(out.text, /^Bạn vào Cài đặt/);
    assert.deepEqual([out.limited, out.filesRead], [false, ['app/src/pos/sync.ts']]);
    assert.ok(Date.now() - started < 8000);
    assert.equal(s.calls().length, 0, 'stopped, and not asked again');
  } finally { s.done(); }
});

test('a message added while it works is answered in the same run, by the last answer', async () => {
  const s = runner({ FAKE_AGY_WORK_MS: '600' });
  try {
    const inbox = new AgentInbox();
    let read = 0;
    const run = s.run({ inbox, onInboxRead: () => { read += 1; }, onTool: () => { if (!inbox.unread.length && !read) inbox.send('Thêm: chỉ bị ở máy phụ'); } });
    const out = await run;
    const [call] = s.calls();
    assert.deepEqual([s.calls().length, call.input], [1, ['Khách báo đơn không đồng bộ', 'Thêm: chỉ bị ở máy phụ']]);
    assert.deepEqual([read, inbox.leftovers()], [1, []]);
    assert.match(out.text, /^Bạn vào Cài đặt/);
    assert.equal(out.usage.output, 60, 'two rounds of lookups and two answers');
  } finally { s.done(); }
});

test('an answer that is too long is asked for again, shorter, in the same run; one that is no shorter is not taken', async () => {
  const shortenPrompt = text => (text.length > 40 ? 'Câu trả lời vừa rồi dài hơn mức người hỏi cần.' : null);
  const s = runner();
  try {
    let told = 0;
    const out = await s.run({ inbox: new AgentInbox(), shortenPrompt, mergeShort: (text, shorter) => `${shorter}|${text.length}`, onShorten: () => { told += 1; } });
    assert.match(out.text, /^Bản ngắn\.\|\d+$/);
    assert.deepEqual([out.shortened, out.limited, told, s.calls().length], [true, false, 1, 1]);
  } finally { s.done(); }
  const longer = runner({ FAKE_AGY_SHORT: 'dài '.repeat(200) });
  try {
    const out = await longer.run({ shortenPrompt });
    assert.match(out.text, /^Bạn vào Cài đặt/);
    assert.equal(out.shortened, false);
  } finally { longer.done(); }
});

test('"Dừng" ends the turn at once, without another run', async () => {
  const s = runner({ FAKE_AGY_ENDLESS: 'never' });
  try {
    const controller = new AbortController();
    const run = s.run({ steps: 200, signal: controller.signal, onTool: () => { setTimeout(() => controller.abort(), 50); } });
    await assert.rejects(run, err => err.code === 'AI_TIMEOUT' && err.message === 'Đã dừng');
    assert.equal(s.calls().length, 0, 'killed before it could end by itself, nothing started after it');
  } finally { s.done(); }
});

/** A bound chat whose assistant uses the Antigravity connection: real provider and runtime, fake Deplao and CLI. */
async function chat(fakeEnv = {}, { photo = JPEG } = {}) {
  const root = tempDir('agy-chat');
  const code = tempDir('agy-code');
  fs.mkdirSync(path.join(code, 'src', 'pos'), { recursive: true });
  fs.writeFileSync(path.join(code, 'src', 'pos', 'sync.ts'), 'export function syncOrders() {}');
  const deplao = fakeDeplao();
  const listeners = {};
  deplao.events = { on: (type, cb) => { listeners[type] = cb; return () => {}; } };
  const sent = [];
  const tasks = [];
  const answersById = new Map();
  const baseCall = deplao.call;
  deplao.call = async (op, p) => {
    if (op === 'sendMessage') { const id = String(900 + sent.length); sent.push({ ...p, id }); answersById.set(id, p.text); return { sent: [{ type: 'text', msg_id: id }] }; }
    if (op === 'editMessage') { answersById.set(String(p.msgId), p.text); return { ok: true }; }
    if (op === 'createErpTask') { tasks.push(p); return { id: `task-${tasks.length}` }; }
    if (op === 'downloadMessageMedia') return { name: 'photo.jpg', mime: 'image/jpeg', size: photo.length, base64: photo.toString('base64') };
    if (op === 'listMessages') return [];
    if (['sendTyping', 'markConversationUnread', 'addErpChecklistItem', 'addErpTaskComment'].includes(op)) return { ok: true };
    if (op === 'listGroupMembers') throw new Error('no list');
    return baseCall(op, p);
  };
  const logFile = path.join(root, 'cli.jsonl');
  const google = createAntigravity({
    settings: () => engine.settings, log() {}, dataDir: root, home: root, sweepDelayMs: 20, retryDelays: [],
    env: { ...process.env, FAKE_AGY_LOG: logFile, FAKE_AGY_LOGIN: 'chu@shop.vn', ...fakeEnv },
    find: () => ({ path: 'agy-test', configured: false }), spawn: spawnFake,
  });
  const engine = new Engine({ dataDir: root, deplao, timers: false, providers: { chatgpt: scriptedProvider('chatgpt'), claude: scriptedProvider('claude'), antigravity: google, 'gia-lap': scriptedProvider('gia-lap') } });
  await engine.init();
  const runtime = new CskhRuntime({ engine, deplao, dataDir: root, timers: false, findCli: () => ({ path: null }) });
  engine.cskh = runtime;
  await runtime.init();
  const assistant = await runtime.saveAssistant({
    name: 'Hỗ trợ Shop', connection: 'antigravity', rules: '# Trợ lý Hỗ trợ Shop',
    folders: [{ shortName: 'app', path: code, description: 'Web', modules: ['src'], moduleNames: { src: 'POS' } }],
    limits: { turnsPerDay: 30, stepsPerTurn: 10, minutesPerTurn: 2 }, task: { notesDir: path.join(root, 'notes') },
  });
  assert.equal((await runtime.selfTest(assistant.id)).passed, true);
  const group = await runtime.saveGroup({ channel: 'telegram_user', accountId: 'tg', threadId: '-100', name: 'Shop', assistantId: assistant.id, groupType: 'internal', roles: { boss: 'owner', dev: 'it' }, progress: 'short', trigger: 'all', batchSeconds: 0, replyAccountId: 'bot', mentionName: '@bot' });
  let seq = 100;
  const say = async (text, extra = {}) => {
    const message = { msg_id: String(++seq), thread_id: '-100', sender_id: 'dev', sender_name: 'Dev', text, msg_type: 'text', is_self: false, topic_id: null, timestamp: Date.now(), ...extra };
    await listeners['message.*']({ type: 'message.received', account_id: 'tg', data: { message } });
    await runtime.flushBatches();
  };
  const calls = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
  return {
    root, code, runtime, engine, assistant, group, say, sent, tasks, calls,
    lookups: () => calls().filter(c => c.agent === 'deplao-lookup'),
    answers: () => [...answersById.values()].filter(text => /^🤖 [^\n]*\n/.test(String(text || ''))),
    done: async () => { runtime.close(); await engine.close(); rmDir(root); rmDir(code); },
  };
}

test('a bound chat on Antigravity: picture and code are read through the app, the chat goes on with one conversation, the task names it', async () => {
  const answer = ['Anh vào Cài đặt → POS, bấm Đồng bộ lại.', '[NỘI BỘ]', 'LOẠI: nghi lỗi', 'ĐỘ CHẮC: 80', 'TÓM TẮT: Đơn POS không đồng bộ khi mất mạng.', 'KỸ THUẬT:', 'Lỗi ở app/src/pos/sync.ts:1', 'TASK: có: Đồng bộ POS lỗi khi mất mạng'].join('\n');
  const s = await chat({ FAKE_AGY_ANSWER: answer, FAKE_AGY_CALLS: JSON.stringify([['Read', { file_path: '_dinh-kem/01-photo.jpg' }], ['Read', { file_path: 'app/src/pos/sync.ts' }]]) });
  try {
    await s.say('Đơn POS không đồng bộ, ảnh đây', { msg_type: 'photo' });
    const plain = s.calls().filter(c => c.agent === 'deplao-answer');
    const [first] = s.lookups();
    assert.equal(after(plain[0].args, '--model'), 'gemini-4-hydrogen-low', 'the question is checked by a small model');
    assert.equal(after(first.args, '--model'), 'gemini-helium-medium');
    assert.match(first.input[0], /1 ảnh: _dinh-kem\/01-photo\.jpg/);
    for (const text of [first.input[0], first.agentFile]) assert.ok(!text.includes(s.root) && !text.includes(s.code), 'no path of this machine');
    assert.match(first.heard[0], /\[image image\/jpeg\]/);
    assert.match(first.heard[1], /1\texport function syncOrders/);
    assert.match(s.answers()[0], /^🤖 Hỗ trợ Shop\nAnh vào Cài đặt → POS, bấm Đồng bộ lại\./);
    const rec = s.engine.activity({}).items[0];
    assert.deepEqual([rec.providerId, rec.status], ['antigravity', 'done']);
    assert.equal(s.engine.turnDetail(rec.id).sessionId, `agy:${first.conversation}`);
    assert.equal(s.tasks.length, 1);
    assert.ok(s.tasks[0].description.includes(`agy --conversation ${first.conversation}`), 'how to go on with it on this machine');

    await s.say('Còn khi có mạng thì sao?');
    await s.say('/sau');
    const [, second, third] = s.lookups();
    assert.deepEqual([after(second.args, '--conversation'), after(third.args, '--conversation')], [first.conversation, first.conversation]);
    assert.equal(after(third.args, '--model'), 'gemini-4-neon-high', '/sau: the strongest the plan offers');

    // Only the checks of the questions are deleted: the chat may go on with its conversation.
    const ledger = JSON.parse(fs.readFileSync(path.join(s.root, 'antigravity-conversations.json'), 'utf8'));
    assert.ok(ledger[first.conversation].after > Date.now() + 7 * 24 * 3600_000);

    // Moved to another connection, the assistant starts a session of its own there.
    const binding = s.runtime.groups.find(g => g.id === s.group.id);
    assert.equal(s.runtime.sessionFor(binding, null, 'antigravity'), `agy:${first.conversation}`);
    assert.equal(s.runtime.sessionFor(binding, `agy:${first.conversation}`, 'claude'), null);
    assert.equal(s.runtime.sessionFor(binding, 'a-claude-session', 'antigravity'), `agy:${first.conversation}`);
  } finally { await s.done(); }
});

test('a photo of normal size: a small model looks at it and tells the AI; only that session is deleted when the turn is over', async () => {
  const photo = Buffer.concat([JPEG, Buffer.alloc(40_000)]);
  const s = await chat({ FAKE_AGY_CALLS: JSON.stringify([['Read', { file_path: '_dinh-kem/01-photo.jpg' }]]) }, { photo });
  try {
    await s.say('Màn hình báo gì đây?', { msg_type: 'photo' });
    const [lookup] = s.lookups();
    assert.match(lookup.heard[0], /told by an AI that looked at it[\s\S]*THẤY image\/jpeg 40008$/);
    assert.match(s.answers()[0], /Bạn vào Cài đặt/);
    assert.ok(await until(() => s.calls().some(c => c.agent === 'deplao-view')));
    const { sessions } = s.calls().find(c => c.agent === 'deplao-view');
    const [id] = Object.keys(sessions);
    assert.deepEqual([Object.keys(sessions).length, sessions[id].model], [1, 'gemini-helium-low']);
    const cleaned = conversation => s.calls().some(c => c.args[0] === 'conversations' && c.args.includes(conversation));
    assert.ok(await until(() => cleaned(id)));
    assert.ok(!cleaned(lookup.conversation), 'the chat may go on with its own');
  } finally { await s.done(); }
});

test('a lookup without a chosen model takes the next one the plan offers; the group is told in one message when the quota is used up', async () => {
  const s = await chat({ FAKE_AGY_MODELS: 'gemini-helium-medium,gemini-4-hydrogen-high,gemini-4-hydrogen-low', FAKE_AGY_REFUSE: 'gemini-helium-medium' });
  try {
    await s.say('Đơn POS không đồng bộ');
    assert.deepEqual(s.lookups().map(c => after(c.args, '--model')), ['gemini-helium-medium', 'gemini-4-hydrogen-high']);
    assert.match(s.answers()[0], /Bạn vào Cài đặt/);
  } finally { await s.done(); }
});
