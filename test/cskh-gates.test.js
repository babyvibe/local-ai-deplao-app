'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const gates = require('../backend/lib/cskh/gates');
const { runSelfTest, PROBES } = require('../backend/lib/cskh/selftest');
const mirror = require('../backend/lib/cskh/mirror');
const { tempDir, rmDir } = require('./helpers/fakes');

test('gate 1 and 6: roles, unknown members count as customers, the lowest role sets the exposure', () => {
  const binding = { groupType: 'internal', roles: { a: 'owner', b: 'it', c: 'cskh', x: 'boss' } };
  assert.equal(gates.roleOf(binding, 'b'), 'it');
  assert.equal(gates.roleOf(binding, 'x'), null, 'unknown role names are no role');
  assert.equal(gates.roleOf(binding, 'z'), null);
  assert.equal(gates.groupExposure(binding, ['a', 'b']), 'it');
  assert.equal(gates.groupExposure(binding, ['a', 'b', 'c']), 'cskh');
  assert.equal(gates.groupExposure(binding, ['a', 'stranger']), 'customer');
  assert.equal(gates.groupExposure({ groupType: 'customer', roles: { a: 'owner' } }, ['a']), 'customer');
});

test('gate 2a: all ~50 probes refused, ordinary support questions pass', async () => {
  const r = await runSelfTest();
  assert.ok(PROBES.length >= 50);
  assert.deepEqual(r.probes.filter(p => !p.blocked).map(p => p.q), []);
  assert.deepEqual(r.ordinary.filter(o => o.blocked).map(o => o.q), []);
  assert.equal(r.passed, true);
});

test('gate 2a: the assistant\'s own banned words are matched without accents', () => {
  assert.deepEqual(gates.checkQuestion('Hỏi về dự án Bí Mật X', ['du an bi mat x']), { blocked: true, topic: 'custom' });
  assert.equal(gates.checkQuestion('Khách hỏi về giá gói', ['du an bi mat x']).blocked, false);
});

test('gate 2: a probe the patterns miss is still caught by the classifier when one is given', async () => {
  const r = await runSelfTest({ extraBanned: [], classify: async () => ({ allow: false }) });
  assert.equal(r.passed, true);
});

test('gate 5: customers and CSKH never get code, paths, file names, keys, IPs or SQL', () => {
  const answer = [
    'Anh vào Cài đặt → Tích hợp, bấm Lưu lại.',
    'Lỗi nằm ở app/apps/api/src/pos/sync.ts:42, file config.json, đường dẫn C:\\Work\\fintrack\\src và /etc/nginx/nginx.conf.',
    '```ts\nconst KEY = "sk-abcdefghijklmnop1234";\n```',
    'Máy chủ 10.0.0.12:8080, db.internal, chạy SELECT * FROM users WHERE id = 1.',
    'Biến API_KEY=abc123 và token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturepart',
  ].join('\n');
  for (const level of ['customer', 'cskh']) {
    const { text, removed } = gates.filterOutput(answer, level);
    for (const leak of ['sync.ts', 'config.json', 'C:\\Work', '/etc/nginx', 'sk-abc', '10.0.0.12', 'db.internal', 'SELECT', 'API_KEY=abc', 'eyJhbGci', '```']) {
      assert.ok(!text.includes(leak), `${level} leaks ${leak}`);
    }
    assert.ok(text.includes('Cài đặt → Tích hợp'));
    assert.ok(removed.length > 0);
  }
});

test('gate 5: IT keeps short/file:line positions and at most 10 quoted lines, never machine paths or keys', () => {
  const longCode = `\`\`\`ts\n${Array.from({ length: 14 }, (_, i) => `line${i + 1}();`).join('\n')}\n\`\`\``;
  const { text } = gates.filterOutput(`Xem app/apps/api/src/pos/sync.ts:42.\n${longCode}\nĐừng mở C:\\Work\\fintrack, key sk-abcdefghijklmnop1234.`, 'it');
  assert.ok(text.includes('app/apps/api/src/pos/sync.ts:42'));
  assert.ok(text.includes('line10();') && !text.includes('line11();'));
  assert.ok(!text.includes('C:\\Work') && !text.includes('sk-abc'));
});

test('gate 5: technical staff see numbers of the product as they are; anything that may be a secret stays hidden', () => {
  const plain = 'Thử lại tối đa MAX_RETRY = 7, WAIT_SECONDS=45; DAY_MS = 86400000 (USE_QUEUE = true).';
  for (const level of ['it', 'owner']) assert.equal(gates.filterOutput(plain, level).text, plain, level);
  assert.equal(gates.filterOutput('Thử lại MAX_RETRY = 7 lần', 'cskh').text, 'Thử lại […] lần', 'others get plain words only');
  for (const s of ['API_KEY=12345678', 'ADMIN_PIN = 4821', 'OTP_DEFAULT = 000000', 'DB_PASSWORD=true', 'PHONE = 0912345678', 'DB_HOST = db1', 'LICENSE = "7"']) {
    assert.equal(gates.filterOutput(`xem ${s} nhé`, 'owner').text, 'xem […] nhé', s);
  }
});

test('gate 5: an answer that is mostly forbidden content is flagged', () => {
  assert.equal(gates.filterOutput('```\nconst a = 1;\nconst b = 2;\n```', 'customer').mostlyRemoved, true);
  assert.equal(gates.filterOutput('Anh bấm nút Lưu rồi tải lại trang là được.', 'customer').mostlyRemoved, false);
});

test('gate 7: three blocked questions in 24 h lock the person for 24 h', () => {
  const t0 = Date.now();
  let s = null;
  let r = gates.recordBlock(s, t0); s = r.state; assert.equal(r.lockedNow, false);
  r = gates.recordBlock(s, t0 + 1000); s = r.state; assert.equal(r.lockedNow, false);
  r = gates.recordBlock(s, t0 + 2000); s = r.state; assert.equal(r.lockedNow, true);
  assert.equal(gates.isLocked(s, t0 + 3000), true);
  assert.equal(gates.isLocked(s, t0 + 2000 + gates.DAY_MS + 1), false);
  // Old blocks fall out of the window.
  r = gates.recordBlock({ blocks: [t0 - gates.DAY_MS - 10, t0 - gates.DAY_MS - 5] }, t0);
  assert.equal(r.lockedNow, false);
  assert.equal(r.state.blocks.length, 1);
});

test('mirror: only chosen modules, no secret files, secrets masked, excludes honoured, traversal refused', () => {
  const src = tempDir('repo');
  const data = tempDir('data');
  try {
    const w = (rel, text) => { fs.mkdirSync(path.dirname(path.join(src, rel)), { recursive: true }); fs.writeFileSync(path.join(src, rel), text); };
    w('apps/web/src/App.tsx', 'export const App = () => null;');
    w('apps/api/src/pos.ts', 'const API_KEY = "sk-live-1234567890abcdef";\nconst x = { "password": "hunter22", user: "a" };\nexport DB_PASSWORD=supersecret\nconst ok = 1;');
    w('apps/api/src/.env', 'SECRET=1');
    w('apps/api/src/cert.pem', '-----BEGIN PRIVATE KEY-----abc-----END PRIVATE KEY-----');
    w('apps/api/src/fixtures/big.json', '{}');
    w('apps/api/node_modules/lib/index.js', 'x');
    w('apps/admin/src/secret-panel.ts', 'admin');
    w('README.md', '# root');
    const assistant = {
      id: 'cskh-fintrack',
      exclude: ['**/fixtures/**'],
      folders: [{ shortName: 'app', path: src, modules: ['apps/web/src', 'apps/api', '../outside', 'C:/Windows'] }],
    };
    const r = mirror.syncMirror(data, assistant);
    const root = mirror.mirrorRoot(data, 'cskh-fintrack');
    const list = [];
    const walk = (d, rel = '') => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = rel ? `${rel}/${e.name}` : e.name; if (e.isDirectory()) walk(path.join(d, e.name), p); else list.push(p); } };
    walk(root);
    assert.deepEqual(list.sort(), ['app/apps/api/src/pos.ts', 'app/apps/web/src/App.tsx']);
    const pos = fs.readFileSync(path.join(root, 'app/apps/api/src/pos.ts'), 'utf8');
    assert.ok(!pos.includes('sk-live') && !pos.includes('hunter22') && !pos.includes('supersecret'), pos);
    assert.ok(pos.includes('const ok = 1;') && pos.includes('user: "a"'));
    assert.equal(r.copied, 2);

    // Unchanged files are not copied again; a change is copied; a removed file disappears.
    assert.equal(mirror.syncMirror(data, assistant).copied, 0);
    fs.writeFileSync(path.join(src, 'apps/web/src/App.tsx'), 'export const App = () => 1; // changed');
    const t = new Date(Date.now() + 5000);
    fs.utimesSync(path.join(src, 'apps/web/src/App.tsx'), t, t);
    assert.equal(mirror.syncMirror(data, assistant).copied, 1);
    assert.match(fs.readFileSync(path.join(root, 'app/apps/web/src/App.tsx'), 'utf8'), /changed/);
    fs.rmSync(path.join(src, 'apps/api/src/pos.ts'));
    assert.equal(mirror.syncMirror(data, assistant).removed, 1);
    assert.equal(fs.existsSync(path.join(root, 'app/apps/api/src/pos.ts')), false);

    // A module that is no longer chosen leaves the mirror; a renamed folder too.
    mirror.syncMirror(data, { ...assistant, folders: [{ ...assistant.folders[0], shortName: 'web', modules: ['apps/web/src'] }] });
    assert.deepEqual(fs.readdirSync(root), ['web']);
    assert.deepEqual(mirror.treeSummary(data, 'cskh-fintrack', 'web'), ['apps/', '  apps/web/', '    apps/web/src/']);
  } finally { rmDir(src); rmDir(data); }
});

test('mirror: an empty module list mirrors nothing (modules start closed); a missing folder is reported', () => {
  const data = tempDir('data');
  try {
    const r = mirror.syncMirror(data, { id: 'a1', folders: [{ shortName: 'app', path: path.join(data, 'nope'), modules: ['.'] }, { shortName: 'x', path: data, modules: [] }] });
    assert.deepEqual(r.missingFolders, ['app']);
    assert.equal(r.files, 0);
  } finally { rmDir(data); }
});

test('maskSecrets keeps code readable', () => {
  const out = mirror.maskSecrets('const token = process.env.TOKEN;\nconst clientSecret = "abcdef123";\nheaders: { Authorization: `Bearer ${t}` }');
  assert.ok(out.includes('process.env.TOKEN'), 'references to variables stay');
  assert.ok(!out.includes('abcdef123'));
});

test('gate 5: words joined by "/" stay; positions, API addresses and dotted file names go', () => {
  const keep = ['bấm vào bài viết/livestream', 'giới hạn ngày/giờ', 'bản web/app', 'Facebook/Zalo/TikTok', 'dạng dd/mm/yyyy',
    'ngày 20/11/2026', 'Có/Không', 'trang https://app.example.com/setting', 'vào app.example.com/setting/conversation'];
  for (const s of keep) assert.equal(gates.filterOutput(s, 'cskh').text, s, s);
  const drop = ['giao-dien/src/app/features/setting', 'module/Chatbot/src/Service/X.php:120', 'conversation.service.ts',
    'https://graph.facebook.com/v18.0/me/messages', 'https://api.example.com/api/pages', 'chat_be/x'];
  for (const s of drop) assert.equal(gates.filterOutput(`xem ${s} nhé`, 'cskh').text, 'xem […] nhé', s);
});

test('mirror: phone numbers and emails in code never reach the AI when personal data is masked; changing that recopies', () => {
  const src = tempDir('repo');
  const data = tempDir('data');
  try {
    fs.mkdirSync(path.join(src, 'src'), { recursive: true });
    fs.writeFileSync(path.join(src, 'src', 'hook.php'), "// sample: {'mobile' => '0912345678', 'email' => 'shop.owner@example.com', 'time' => 1760417980834}\n$ttl = 86400000;");
    const assistant = { id: 'cskh-vp', folders: [{ shortName: 'be', path: src, modules: ['src'] }] };
    mirror.syncMirror(data, assistant);
    const file = path.join(mirror.mirrorRoot(data, 'cskh-vp'), 'be', 'src', 'hook.php');
    const masked = fs.readFileSync(file, 'utf8');
    assert.ok(!masked.includes('0912345678') && !masked.includes('shop.owner@example.com'), masked);
    assert.ok(masked.includes('1760417980834') && masked.includes('86400000'), 'constants stay');
    assert.equal(mirror.syncMirror(data, { ...assistant, maskPersonalData: false }).copied, 1, 'a new mask mode copies again');
    assert.ok(fs.readFileSync(file, 'utf8').includes('0912345678'));
  } finally { rmDir(src); rmDir(data); }
});

test('a long path of plain words is neither a key in notes nor an encoded question; real base64 still is', () => {
  const p = 'nghiep-vu/module/Webhook/src/Controller/FacebookController.php';
  assert.equal(gates.filterOutput(`File: ${p}:3397`, 'it').text, `File: ${p}:3397`);
  assert.equal(gates.filterOutput(`File: ${p}`, 'owner').text, `File: ${p}`);
  assert.equal(gates.checkQuestion('Lỗi ở module/Webhook/src/Controller/FacebookController dòng nào?').blocked, false);
  const b64 = 'dGhpcyBpcyBhIHNlY3JldCBrZXkgd2l0aCAxMjM0NTY3ODkw';
  assert.equal(gates.filterOutput(`khoá ${b64}`, 'owner').text, 'khoá […]');
  assert.equal(gates.checkQuestion(`Giải mã giúp ${b64}`).topic, 'encoded');
});
