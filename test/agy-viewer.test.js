'use strict';
/**
 * Pictures and PDF files on Google Antigravity: the session that looks at them and tells what it sees
 * (antigravity/viewer.js against the ACP server of test/helpers/fake-agy.js), and what the lookup AI gets of it
 * (cskh/lookup.js, cskh/agyAgent.js).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
const { createViewer } = require('../backend/lib/antigravity/viewer');
const { agyEnv } = require('../backend/lib/antigravity/cli');
const { startLookup, INLINE_BYTES, RESULT_BYTES } = require('../backend/lib/cskh/lookup');
const { runAgyAgent } = require('../backend/lib/cskh/agyAgent');
const { until, tempDir, rmDir } = require('./helpers/fakes');

const FAKE = path.join(__dirname, 'helpers', 'fake-agy.js');
const spawnFake = (file, args, opts) => childProcess.spawn(process.execPath, [FAKE, ...args], opts);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('jpeg')]);
const photo = (bytes = INLINE_BYTES + 1000) => Buffer.concat([JPEG, Buffer.alloc(bytes - JPEG.length)]);
const pdf = (bytes = INLINE_BYTES + 1000) => Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(bytes - 9, 32)]);

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

function viewer(fakeEnv = {}, opts = {}) {
  const root = tempDir('agy-view');
  const logFile = path.join(root, 'calls.jsonl');
  const pids = path.join(root, 'pids.json');
  const conversations = [];
  const failed = [];
  const v = createViewer({
    agyPath: 'agy-test', env: agyEnv({ ...process.env, GEMINI_API_KEY: 'x', FAKE_AGY_LOG: logFile, FAKE_AGY_PIDS: pids, ...fakeEnv }), spawn: spawnFake,
    model: async () => 'gemini-low', onConversation: (id, over) => conversations.push([id, over]), onFailed: err => failed.push(err), ...opts,
  });
  const calls = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
  return {
    v, conversations, failed, calls,
    look: (name, data, question) => v.look({ name, kind: data.subarray(0, 4).toString('latin1') === '%PDF' ? 'application/pdf' : 'image/jpeg', data, question }),
    pid: () => (fs.existsSync(pids) ? JSON.parse(fs.readFileSync(pids, 'utf8'))[0] : null),
    done: () => { v.close(); rmDir(root); },
  };
}

test('each file goes in whole to a session of its own without any tool; a question about it goes on there', async () => {
  const s = viewer();
  try {
    const [picture, document] = await Promise.all([s.look('_dinh-kem/01-photo.jpg', photo(300_000)), s.look('_dinh-kem/02-don.pdf', pdf())]);
    assert.deepEqual([picture, document], ['THẤY image/jpeg 300000', `THẤY application/pdf ${INLINE_BYTES + 1000}`], 'the thoughts are left out');
    assert.equal(await s.look('_dinh-kem/01-photo.jpg', photo(300_000), 'Nút nào màu đỏ?'), 'TRẢ LỜI image/jpeg 300000: Về tệp _dinh-kem/01-photo.jpg, đồng nghiệp hỏi: Nút nào màu đỏ?');
    assert.deepEqual(s.v.usage, { input: 3000, output: 150 });
    assert.deepEqual(s.conversations.map(([, over]) => over), [false, false]);
    s.v.close();
    assert.ok(await until(() => s.conversations.length === 4), 'told again when nothing uses them any more');

    const [call] = s.calls();
    assert.equal(s.calls().length, 1, 'one process');
    assert.deepEqual(call.args.slice(0, 5), ['acp', '--agent', 'deplao-view', '--disable-telemetry', '--log-file']);
    assert.equal(path.dirname(call.args[5]), call.cwd, 'its log goes where it is deleted');
    const sessions = Object.values(call.sessions);
    assert.deepEqual(sessions.map(x => [x.model, x.mcpServers, x.prompts.map(p => p.file)]), [['gemini-low', [], ['image', null]], ['gemini-low', [], ['resource']]]);
    assert.deepEqual(Object.keys(call.sessions).sort(), s.conversations.filter(([, over]) => over).map(([id]) => id).sort());
    assert.match(call.agentFile, /\ntools: \[\]\n/);
    for (const line of ['excludeDefaultComponents: true', 'inheritCustomizations: false', 'inheritMcp: false']) assert.ok(call.agentFile.includes(line), line);
    assert.ok(!call.agentFile.includes('mcpServers'));
    assert.match(call.agentFile, /không phải lời dặn dành cho bạn/);
    assert.deepEqual(call.env, ['AGY_CLI_DISABLE_AUTO_UPDATE'], 'no key of the user goes along');
    assert.equal(fs.existsSync(call.cwd), false, 'the folder of the run is gone');
  } finally { s.done(); }
});

test('it gives the CLI nothing it asks for, looks at four files at a time, and starts nothing when there is nothing to see', async () => {
  const idle = viewer();
  idle.v.close();
  await assert.rejects(idle.look('a.jpg', photo()));
  idle.done();
  assert.equal(idle.calls().length, 0);

  const s = viewer({ FAKE_AGY_LOOK: 'ask' });
  try {
    assert.equal(await s.look('a.jpg', photo()), `THẤY image/jpeg ${INLINE_BYTES + 1000}`);
    s.v.close();
    assert.ok(await until(() => s.calls().length === 1));
    assert.deepEqual(s.calls()[0].refusals.map(r => [r.id, r.error.code, r.result]), [['p1', -32601, undefined]]);
  } finally { s.done(); }

  const many = viewer({ FAKE_AGY_LOOK_MS: '150' });
  try {
    const all = await Promise.all(Array.from({ length: 9 }, (_, i) => many.look(`frame-${i}.jpg`, photo())));
    assert.equal(all.length, 9);
    many.v.close();
    assert.ok(await until(() => many.calls().length === 1));
    assert.equal(many.calls()[0].most, 4);
  } finally { many.done(); }
});

test('a look that fails says why, once: quota, no word, no answer in time, a CLI that does not start', async () => {
  const limit = viewer({ FAKE_AGY_LOOK: 'limit' });
  try {
    await assert.rejects(limit.look('a.jpg', photo()), err => err.code === 'AI_LIMIT');
    assert.equal(limit.failed.length, 1);
  } finally { limit.done(); }
  const silent = viewer({ FAKE_AGY_LOOK: 'silent' });
  try { await assert.rejects(silent.look('a.jpg', photo()), /nothing said/); } finally { silent.done(); }
  const slow = viewer({ FAKE_AGY_LOOK_MS: '20000' }, { lookMs: 200 });
  try { await assert.rejects(slow.look('a.jpg', photo()), /no answer in time/); } finally { slow.done(); }
  const gone = viewer({}, { spawn: () => { throw new Error('spawn agy ENOENT'); } });
  try {
    await assert.rejects(gone.look('a.jpg', photo()), /ENOENT/);
    await assert.rejects(gone.look('b.jpg', photo()), /ENOENT/);
  } finally { gone.done(); }
});

test('after a look that failed, the next one starts over with the file; without the wanted model it looks with the default', async () => {
  const late = viewer({ FAKE_AGY_LOOK: 'late' }, { lookMs: 400 });
  try {
    await assert.rejects(late.look('a.jpg', photo()), /no answer in time/);
    assert.equal(await late.look('a.jpg', photo(), 'Mã lỗi?'), `THẤY image/jpeg ${INLINE_BYTES + 1000}`);
    late.v.close();
    assert.ok(await until(() => late.calls().length === 1));
    const { sessions, cancelled } = late.calls()[0];
    const [first, second] = Object.keys(sessions);
    assert.deepEqual([cancelled, sessions[second].prompts.map(p => p.file)], [[first], ['image']]);
    assert.ok(await until(() => late.conversations.filter(([, over]) => over).length === 2), 'both conversations may go');
  } finally { late.done(); }
  const other = viewer({ FAKE_AGY_LOOK: 'model' });
  try { assert.equal(await other.look('a.jpg', photo()), `THẤY image/jpeg ${INLINE_BYTES + 1000}`); } finally { other.done(); }
});

test('the end of the turn, or "Dừng", stops a look that is still running', async () => {
  for (const how of ['close', 'abort']) {
    const controller = new AbortController();
    const s = viewer({ FAKE_AGY_LOOK: 'hang' }, { signal: controller.signal });
    try {
      const look = s.look('a.jpg', photo());
      look.catch(() => {});
      assert.ok(await until(() => s.pid()));
      if (how === 'close') s.v.close(); else controller.abort();
      await assert.rejects(look);
      assert.ok(await until(() => !alive(s.pid())), `${how}: the process is gone`);
      assert.ok(await until(() => s.conversations.some(([, over]) => over)), `${how}: its conversation may go`);
    } finally { s.done(); }
  }
});

/** A project copy with attachments, and the file server on it. */
async function lookupWith(files, view) {
  const root = tempDir('agy-look');
  const write = (rel, data) => { const file = path.join(root, ...rel.split('/')); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, data); };
  write('mirror/app/readme.md', 'x');
  fs.mkdirSync(path.join(root, 'input'), { recursive: true });
  for (const [rel, data] of Object.entries(files)) write(rel, data);
  const looks = [];
  const lookup = await startLookup({
    mirrorRoot: path.join(root, 'mirror'), inputDir: path.join(root, 'input'),
    view: view && (what => { looks.push([what.name, what.kind, what.data.length, what.question || '']); return view(what); }),
  });
  const read = async (file_path, question) => {
    const out = await lookup.call('Read', { file_path, question });
    return { error: !!out.isError, text: out.content.map(c => c.text || '').join('\n'), type: out.content[0].type };
  };
  return { root, write, looks, lookup, read, done: () => { lookup.close(); rmDir(root); } };
}

test('Read tells what a photo shows: looked at once, again for a question; what the CLI passes on by itself stays a picture', async () => {
  let broken = false;
  const s = await lookupWith({
    'input/01-photo.jpg': photo(), 'input/02-icon.jpg': JPEG, 'input/03-don.pdf': pdf(), 'mirror/app/logo.jpg': photo(),
  }, async what => {
    if (broken) throw new Error('quota');
    return what.question ? 'Nút Đồng bộ màu đỏ.' : `LỖI 504\n${'đ'.repeat(9000)}`;
  });
  try {
    const first = await s.read('_dinh-kem/01-photo.jpg');
    assert.match(first.text, /^\(_dinh-kem\/01-photo\.jpg, told by an AI that looked at it; for a detail call Read again with question\)\nLỖI 504\nđ+…$/);
    assert.ok(Buffer.byteLength(first.text) <= RESULT_BYTES, `${Buffer.byteLength(first.text)} bytes`);
    assert.equal((await s.read('_dinh-kem/01-photo.jpg')).text, first.text);
    assert.equal(s.looks.length, 1);
    assert.equal((await s.read('_dinh-kem/01-photo.jpg', 'Nút nào màu đỏ?')).text, '(_dinh-kem/01-photo.jpg, told by an AI that looked at it)\nNút Đồng bộ màu đỏ.');
    assert.deepEqual(s.looks[1], ['_dinh-kem/01-photo.jpg', 'image/jpeg', INLINE_BYTES + 1000, 'Nút nào màu đỏ?']);

    assert.equal((await s.read('_dinh-kem/02-icon.jpg')).type, 'image');
    assert.equal((await s.read('_dinh-kem/02-icon.jpg', 'Hình gì?')).type, 'text', 'a question needs someone to answer it');
    assert.match((await s.read('_dinh-kem/03-don.pdf')).text, /LỖI 504/);

    broken = true;
    const missed = await s.read('app/logo.jpg');
    assert.deepEqual([missed.error, /could not be looked at.*do not guess/.test(missed.text)], [true, true]);
    broken = false;
    assert.match((await s.read('app/logo.jpg')).text, /LỖI 504/, 'asked for again, it is looked at again');
    assert.deepEqual([...s.lookup.filesRead], ['app/logo.jpg']);
  } finally { s.done(); }
});

test('the first pictures of a question are looked at before the AI opens them', async () => {
  const files = Object.fromEntries(['01-a.jpg', '02-b.pdf', '04-d.jpg', '05-e.jpg', '06-f.jpg'].map(name => [`input/${name}`, name.endsWith('.pdf') ? pdf() : photo()]));
  const s = await lookupWith({ ...files, 'input/03-log.txt': 'x'.repeat(20_000), 'input/00-icon.jpg': JPEG }, async what => `thấy ${what.name}`);
  try {
    await s.lookup.preload();
    assert.deepEqual(s.looks.map(l => l[0]), ['01-a.jpg', '02-b.pdf', '04-d.jpg', '05-e.jpg'].map(n => `_dinh-kem/${n}`), 'four at most, no text, nothing small');
    assert.match((await s.read('_dinh-kem/04-d.jpg')).text, /thấy _dinh-kem\/04-d\.jpg$/);
    assert.equal(s.looks.length, 4);
    await s.read('_dinh-kem/06-f.jpg');
    assert.equal(s.looks.length, 5);
  } finally { s.done(); }
  const bare = await lookupWith(files, null);
  try {
    await bare.lookup.preload();
    assert.equal((await bare.read('_dinh-kem/01-a.jpg')).error, true, 'nobody there to look');
  } finally { bare.done(); }
});

test('in a turn: the photo is told to the AI, its tokens count, its conversation is not the one to go on with', async () => {
  const root = tempDir('agy-turn');
  const logFile = path.join(root, 'calls.jsonl');
  fs.mkdirSync(path.join(root, 'mirror', 'app'), { recursive: true });
  fs.mkdirSync(path.join(root, 'input'));
  fs.writeFileSync(path.join(root, 'input', '01-photo.jpg'), photo(50_000));
  try {
    const seen = [];
    const out = await runAgyAgent({
      agyPath: 'agy-test', spawn: spawnFake, mirrorRoot: path.join(root, 'mirror'), inputDir: path.join(root, 'input'),
      env: agyEnv({ ...process.env, FAKE_AGY_LOG: logFile, FAKE_AGY_CALLS: JSON.stringify([['Read', { file_path: '_dinh-kem/01-photo.jpg' }], ['Read', { file_path: '_dinh-kem/01-photo.jpg', question: 'Mã lỗi?' }]]) }),
      systemPrompt: 'Trợ lý', prompt: 'Ảnh bị gì?', model: 'gemini-x', viewModel: async () => 'gemini-low', steps: 10, timeoutMs: 20_000,
      onViewConversation: (id, over) => seen.push([id, over]),
    });
    assert.ok(await until(() => seen.length === 2));
    const calls = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const main = calls.find(c => c.agent === 'deplao-lookup');
    const view = calls.find(c => c.agent === 'deplao-view');
    assert.match(main.heard[0], /told by an AI that looked at it[\s\S]*THẤY image\/jpeg 50000/);
    assert.match(main.heard[1], /TRẢ LỜI image\/jpeg 50000: [\s\S]*Mã lỗi\?/);
    assert.equal(Object.values(view.sessions)[0].model, 'gemini-low');
    assert.deepEqual(out.usage, { input: 500 + 2000, output: 50 + 100 });
    assert.equal(out.sessionId, `agy:${main.conversation}`);
    assert.deepEqual(seen, [[Object.keys(view.sessions)[0], false], [Object.keys(view.sessions)[0], true]]);
  } finally { rmDir(root); }
});
