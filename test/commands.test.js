'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { commands } = require('../backend/lib/commands');
const { normalize, applyPatch, DEFAULTS } = require('../backend/lib/settings');

/** Engine stand-in that records what the commands pass on. */
function engineSpy() {
  const seen = [];
  const spy = new Proxy({}, {
    get(_target, name) {
      if (name === 'feed') return { since: c => ({ cursor: c, events: [] }) };
      if (name === 'settings') return normalize({});
      if (name === 'dataDir') return '.';
      return (...args) => { seen.push([name, ...args]); return { ok: true }; };
    },
  });
  return { spy, seen };
}

test('commands refuse unknown connections, actions and malformed filters before touching the engine', async () => {
  const { spy, seen } = engineSpy();
  const bad = [
    () => commands.connectionAction(spy, { id: 'gemini', action: 'check' }),
    () => commands.connectionAction(spy, { id: 'chatgpt', action: 'format-disk' }),
    () => commands.activity(spy, { status: 'weird' }),
    () => commands.activity(spy, { date: '30/11/2026' }),
    () => commands.activity(spy, { cursor: '../../etc' }),
    () => commands.activity(spy, { limit: 5000 }),
    () => commands.logs(spy, { level: 'trace' }),
    () => commands.exportLogs(spy, { kind: 'logs', from: '2026-11-30', to: '2026-11-01' }),
    () => commands.exportLogs(spy, { kind: 'secrets', from: '2026-11-01', to: '2026-11-30' }),
    () => commands.clearLogs(spy, { kind: 'everything' }),
    () => commands.tryNow(spy, { id: 'chatgpt', text: '   ' }),
    () => commands.tryNow(spy, { id: 'chatgpt', text: 'x'.repeat(4001) }),
    () => commands.turn(spy, { id: 42 }),
    () => commands.poll(spy, { cursor: -1 }),
    () => commands.saveSettings(spy, { patch: [] }),
  ];
  for (const call of bad) await assert.rejects(async () => call(), Error);
  assert.deepEqual(seen, []);
});

test('valid inputs reach the engine as checked values', async () => {
  const { spy, seen } = engineSpy();
  commands.activity(spy, { provider: 'claude', status: 'error', date: '2026-11-30', q: 'lỗi', limit: 20 });
  commands.tryNow(spy, { id: 'gia-lap', text: '  Xin chào  ' });
  commands.connectionAction(spy, { id: 'chatgpt', action: 'pause' });
  assert.deepEqual(seen, [
    ['activity', { provider: 'claude', feature: undefined, status: 'error', date: '2026-11-30', q: 'lỗi', cursor: undefined, limit: 20 }],
    ['tryNow', 'gia-lap', '', 'Xin chào'],
    ['providerAction', 'chatgpt', 'pause'],
  ]);
});

test('settings: normalize fills defaults and clamps, applyPatch validates', () => {
  assert.deepEqual(normalize(null), JSON.parse(JSON.stringify(DEFAULTS)));
  const n = normalize({ retentionDays: 500, contentLevel: 'all', caps: { chatgpt: { perDay: -5 } }, advanced: { concurrency: { claude: 99 } } });
  assert.equal(n.retentionDays, 90);
  assert.equal(n.contentLevel, 'short');
  assert.equal(n.caps.chatgpt.perDay, 0);
  assert.equal(n.advanced.concurrency.claude, 8);

  const next = applyPatch(DEFAULTS, { contentLevel: 'none', caps: { claude: { perHour: 30 } }, connections: { 'gia-lap': { enabled: true } } });
  assert.equal(next.contentLevel, 'none');
  assert.equal(next.caps.claude.perHour, 30);
  assert.equal(next.caps.claude.perDay, 200);
  assert.equal(next.connections['gia-lap'].enabled, true);
  const google = applyPatch(DEFAULTS, { connections: { antigravity: { model: 'gemini-helium-low' } }, caps: { antigravity: { perDay: 50 } }, advanced: { agyPath: ' C:\\agy\\agy.exe ', concurrency: { antigravity: 2 } } });
  assert.deepEqual([google.connections.antigravity, google.caps.antigravity], [{ enabled: true, model: 'gemini-helium-low' }, { perHour: 0, perDay: 50 }]);
  assert.deepEqual([google.advanced.agyPath, google.advanced.claudePath, google.advanced.concurrency.antigravity], ['C:\\agy\\agy.exe', '', 2]);
  assert.equal(normalize(google).advanced.agyPath, 'C:\\agy\\agy.exe');
  for (const patch of [
    { retentionDays: 0 }, { retentionDays: 1.5 }, { contentLevel: 'everything' }, { connections: { gemini: {} } },
    { caps: { chatgpt: { perDay: '10' } } }, { advanced: { concurrency: { chatgpt: 0 } } }, { advanced: { runTimeoutSec: 600 } },
    { shareWithOthers: 'yes' }, { advanced: { giaLapError: 'boom' } }, { advanced: { agyPath: 5 } },
  ]) {
    assert.throws(() => applyPatch(DEFAULTS, patch), err => err.code === 'VALIDATION', JSON.stringify(patch));
  }
});

test('t(): Vietnamese by default, the app language when a dictionary exists, placeholders filled', () => {
  const { t, setLanguage } = require('../backend/lib/t');
  try {
    assert.equal(t('Hết lượt đến {{time}}', { time: '14:30' }), 'Hết lượt đến 14:30');
    setLanguage('en');
    assert.equal(t('Hết lượt đến {{time}}', { time: '14:30' }), 'Out of turns until 14:30');
    setLanguage('zh-CN');
    assert.equal(t('Sẵn sàng'), '就绪');
    setLanguage('xx');
    assert.equal(t('Sẵn sàng'), 'Sẵn sàng', 'unknown language: Vietnamese');
    setLanguage('../../etc');
    assert.equal(t('Sẵn sàng'), 'Sẵn sàng', 'never a path');
  } finally { setLanguage('vi'); }
});

test('group members: names from the Telegram or Zalo shape, photos only as web addresses or as files to read', async () => {
  const calls = [];
  const deplao = {
    call: async (op, p) => {
      calls.push([op, p]);
      if (op === 'listGroupMembers') {
        return [
          { id: '17', firstName: 'Minh', lastName: 'Trần', username: 'minhtran', isBot: false, hasPhoto: true, avatar: '' },
          { id: '18', firstName: '', lastName: '', username: 'only_user', hasPhoto: false, avatar: 'local-media:///D:/data/a.jpg' },
          { member_id: 'z9', display_name: 'Lan', avatar: 'https://s120-ava-talk.zadn.vn/a.jpg', role: 0 },
          { member_id: 'z10', display_name: 'Hoa', avatar: '', has_avatar_file: true },
          { id: '../../x' },
        ];
      }
      if (op === 'getGroupMemberAvatar') {
        if (p.userId === '17') return { name: 'a.jpg', mime: 'image/jpeg', size: 4, base64: 'AAAA' };
        if (p.userId === 'z10') return { name: 'a.svg', mime: 'image/svg+xml', size: 4, base64: 'AAAA' };
        throw new Error('NOT_FOUND');
      }
      throw new Error(`unexpected ${op}`);
    },
  };
  const { members } = await commands.groupMembers(null, { accountId: 'a1', groupId: 'g1' }, { deplao });
  assert.deepEqual(members, [
    { id: '17', name: 'Minh Trần', username: 'minhtran', isBot: false, avatar: '', hasAvatarFile: true },
    { id: '18', name: '@only_user', username: 'only_user', isBot: false, avatar: '', hasAvatarFile: false },
    { id: 'z9', name: 'Lan', username: '', isBot: false, avatar: 'https://s120-ava-talk.zadn.vn/a.jpg', hasAvatarFile: false },
    { id: 'z10', name: 'Hoa', username: '', isBot: false, avatar: '', hasAvatarFile: true },
  ]);
  const { avatars } = await commands.groupMemberAvatars(null, { accountId: 'a1', groupId: 'g1', ids: ['17', 'z10', 'missing', '../etc', 17] }, { deplao });
  assert.deepEqual(avatars, { 17: 'data:image/jpeg;base64,AAAA' }, 'only real pictures; an svg or a missing one is left out');
  assert.deepEqual(calls.filter(c => c[0] === 'getGroupMemberAvatar').map(c => c[1].userId), ['17', 'z10', 'missing']);
  await assert.rejects(async () => commands.groupMemberAvatars(null, { accountId: 'a1', groupId: 'g1', ids: 'all' }, { deplao }), Error);
});

test('group picker: groups by name with their picture as an https address or a file to read', async () => {
  const deplao = {
    call: async (op, p) => {
      if (op === 'listGroups') {
        assert.equal(p.limit, 200);
        return [
          { thread_id: '-100', display_name: 'Nhóm hỗ trợ', alias: '', channel: 'telegram_user', avatar_url: '', has_avatar_file: true, last_message_time: 5 },
          { thread_id: 'z1', display_name: 'Shop', alias: 'Shop HN', channel: 'zalo', avatar_url: 'https://s120-ava-grp-talk.zadn.vn/a.jpg' },
          { thread_id: '-200', display_name: 'Cũ', channel: 'telegram_user', avatar_url: 'local-media:///D:/data/a.jpg' },
        ];
      }
      if (op === 'getConversationAvatar') {
        if (p.threadId === '-100') return { name: 'a.jpg', mime: 'image/jpeg', size: 4, base64: 'BBBB' };
        throw new Error('NOT_FOUND');
      }
      if (op === 'getConversation') return { thread_id: p.threadId, display_name: 'Shop', avatar_url: 'https://s120-ava-grp-talk.zadn.vn/a.jpg' };
      throw new Error(`unexpected ${op}`);
    },
  };
  const { groups } = await commands.groupList(null, { accountId: 'a1' }, { deplao });
  assert.deepEqual(groups, [
    { id: '-100', name: 'Nhóm hỗ trợ', type: 'group', channel: 'telegram_user', avatar: '', hasAvatarFile: true, lastAt: 5 },
    { id: 'z1', name: 'Shop HN', type: 'group', channel: 'zalo', avatar: 'https://s120-ava-grp-talk.zadn.vn/a.jpg', hasAvatarFile: false, lastAt: 0 },
    { id: '-200', name: 'Cũ', type: 'group', channel: 'telegram_user', avatar: '', hasAvatarFile: false, lastAt: 0 },
  ], 'a path on the machine never reaches the page');
  assert.deepEqual((await commands.groupAvatars(null, { accountId: 'a1', ids: ['-100', 'z1'] }, { deplao })).avatars, { '-100': 'data:image/jpeg;base64,BBBB' });
  assert.deepEqual((await commands.groupAvatars(null, { accountId: 'a1', ids: ['-100', 'z1'], web: true }, { deplao })).avatars, { '-100': 'data:image/jpeg;base64,BBBB', z1: 'https://s120-ava-grp-talk.zadn.vn/a.jpg' });
  await assert.rejects(async () => commands.saveGroups({ cskh: {} }, { groups: 'all' }), Error);
});

test('1:1 chats for the picker: people only, never the account itself', async () => {
  const deplao = {
    call: async (op, p) => {
      assert.equal(op, 'listConversations');
      assert.equal(p.search, 'lan');
      return [
        { thread_id: 'u1', display_name: 'Nhân viên kỹ thuật 01', type: 'user', channel: 'telegram_user', avatar_url: '', has_avatar_file: true },
        { thread_id: '-100', display_name: 'Nhóm Lan', type: 'group', channel: 'telegram_user' },
        { thread_id: 'a1', display_name: 'Saved Messages', type: 'user', channel: 'telegram_user' },
      ];
    },
  };
  const { groups } = await commands.groupList(null, { accountId: 'a1', q: 'lan', kind: 'user' }, { deplao });
  assert.deepEqual(groups.map(g => [g.id, g.type, g.hasAvatarFile]), [['u1', 'user', true]]);
});
