'use strict';
/**
 * Commands the app's own page calls with deplao.backend.call(name, params). Every input is checked here; a refused input
 * throws an Error whose message the page shows as is. Shapes are documented in docs/CONTRACTS.md.
 */
const { t } = require('./t');
const { isDayKey } = require('./util');
const { PROVIDER_IDS } = require('./settings');
const fs = require('node:fs');
const path = require('node:path');
const { usage: diskUsage } = require('./store');
const { DEFAULT_EXCLUDE_DIRS } = require('./cskh/mirror');
const { EFFORTS } = require('./providers/claude');

class CommandError extends Error {
  constructor(message) {
    super(message);
    this.code = 'BAD_INPUT';
  }
}

const FEATURES = ['suggestions', 'chat', 'workflow', 'plugin', 'employee', 'api', 'test', 'local'];
const STATUSES = ['queued', 'running', 'done', 'error'];
const ACTIONS = ['check', 'login', 'logout', 'pause', 'resume', 'welcomed'];
const LEVELS = ['debug', 'info', 'warn', 'error'];

function provider(value) {
  if (!PROVIDER_IDS.includes(value)) throw new CommandError(t('Không có kết nối này'));
  return value;
}

function optional(value, check) {
  return value === undefined || value === null || value === '' ? undefined : check(value);
}

function oneOf(list, message) {
  return value => {
    if (!list.includes(value)) throw new CommandError(message);
    return value;
  };
}

function day(value) {
  if (!isDayKey(value)) throw new CommandError(t('Ngày không hợp lệ'));
  return value;
}

function text(value, max, message) {
  if (typeof value !== 'string' || value.length > max) throw new CommandError(message);
  return value;
}

function isObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new CommandError(t('Dữ liệu không hợp lệ'));
  return value;
}

function cursor(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}:\d+$/.test(value)) throw new CommandError(t('Trang không hợp lệ'));
  return value;
}

function limitOf(value, max) {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value < 1 || value > max) throw new CommandError(t('Số dòng mỗi trang không hợp lệ'));
  return value;
}

const MEMBER_ID = /^[\w.:@-]{1,64}$/;
const AVATARS_PER_CALL = 40;
const AVATAR_MAX_BASE64 = 1_500_000;

/**
 * One member of a group as the page shows it, from Deplao's Telegram shape ({ id, firstName, lastName, username, isBot,
 * hasPhoto }) or Zalo shape ({ member_id, display_name, avatar }). `avatar` is kept only as a web address; a photo Deplao
 * keeps on the machine is `hasAvatarFile` (read with groupMemberAvatars).
 */
/** One group of an account as the picker shows it (Deplao's conversation shape); `avatar` only as an https address. */
function groupOf(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.thread_id ?? raw.id ?? '');
  if (!MEMBER_ID.test(id)) return null;
  const avatar = typeof raw.avatar_url === 'string' && /^https:\/\//i.test(raw.avatar_url) ? raw.avatar_url : '';
  return {
    id, name: String(raw.alias || raw.display_name || '').trim() || id, type: raw.type === 'user' ? 'user' : 'group', channel: String(raw.channel || ''),
    avatar, hasAvatarFile: !avatar && !!raw.has_avatar_file, lastAt: Number(raw.last_message_time) || 0,
  };
}

/**
 * Pictures read through a Deplao file operation (`opOf(id)` → [operation, params]) as data: URLs, a few at a time (each
 * is a file Deplao reads from disk); one that is missing, too big or not an image is left out (the page shows initials).
 */
async function avatarsOf(ctx, ids, opOf) {
  if (!Array.isArray(ids)) throw new CommandError(t('Dữ liệu không hợp lệ'));
  const wanted = [...new Set(ids.filter(id => typeof id === 'string' && MEMBER_ID.test(id)))].slice(0, AVATARS_PER_CALL);
  const avatars = {};
  for (let i = 0; i < wanted.length; i += 4) {
    await Promise.all(wanted.slice(i, i + 4).map(async id => {
      try {
        const [op, params] = opOf(id);
        const file = await ctx.deplao.call(op, params);
        if (file && typeof file.base64 === 'string' && /^image\/(?:jpeg|png|webp|gif)$/.test(file.mime || '') && file.base64.length <= AVATAR_MAX_BASE64) {
          avatars[id] = `data:${file.mime};base64,${file.base64}`;
        }
      } catch { /* no picture (or an older Deplao) */ }
    }));
  }
  return avatars;
}

function memberOf(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id ?? raw.member_id ?? raw.user_id ?? raw.uid ?? '');
  if (!MEMBER_ID.test(id)) return null;
  const username = String(raw.username || '').replace(/^@/, '');
  const name = String(raw.display_name || raw.name || [raw.firstName, raw.lastName].filter(Boolean).join(' ') || '').trim();
  const avatar = typeof raw.avatar === 'string' && /^https:\/\//i.test(raw.avatar) ? raw.avatar : '';
  return { id, name: name || (username ? `@${username}` : ''), username, isBot: !!raw.isBot, avatar, hasAvatarFile: !avatar && !!(raw.has_avatar_file || raw.hasPhoto) };
}

const commands = {
  overview: engine => engine.overview(),

  /** Live feed: events after `cursor` (0 or the cursor of the last call). */
  poll: (engine, p) => {
    if (p.cursor !== undefined && (!Number.isInteger(p.cursor) || p.cursor < 0)) throw new CommandError(t('Vị trí không hợp lệ'));
    return engine.feed.since(p.cursor === undefined ? 0 : p.cursor);
  },

  activity: (engine, p) => engine.activity({
    provider: optional(p.provider, provider),
    feature: optional(p.feature, oneOf(FEATURES, t('Nguồn không hợp lệ'))),
    status: optional(p.status, oneOf(STATUSES, t('Trạng thái không hợp lệ'))),
    date: optional(p.date, day),
    q: optional(p.q, v => text(v, 200, t('Chữ tìm quá dài'))),
    cursor: optional(p.cursor, cursor),
    limit: limitOf(p.limit, 200),
  }),

  turn: (engine, p) => {
    const id = text(p.id, 80, t('Mã lượt không hợp lệ'));
    const found = engine.turnDetail(id);
    if (!found) throw new CommandError(t('Không tìm thấy lượt này (có thể đã bị xoá theo số ngày giữ log)'));
    return found;
  },

  limits: engine => engine.limits(),

  saveLimits: async (engine, p) => {
    const id = provider(p.id);
    const cap = {};
    if (p.perHour !== undefined) cap.perHour = p.perHour;
    if (p.perDay !== undefined) cap.perDay = p.perDay;
    await engine.saveSettings({ caps: { [id]: cap } });
    return engine.limits();
  },

  logs: (engine, p) => engine.logs({
    level: optional(p.level, oneOf(LEVELS, t('Mức log không hợp lệ'))),
    q: optional(p.q, v => text(v, 200, t('Chữ tìm quá dài'))),
    cursor: optional(p.cursor, cursor),
    limit: limitOf(p.limit, 500),
  }),

  exportLogs: (engine, p) => {
    const kind = oneOf(['logs', 'requests'], t('Loại log không hợp lệ'))(p.kind);
    const from = day(p.from);
    const to = day(p.to);
    if (from > to) throw new CommandError(t('Ngày bắt đầu phải trước ngày kết thúc'));
    return engine.exportJsonl(kind, from, to);
  },

  clearLogs: (engine, p) => engine.clearLogs(oneOf(['logs', 'all'], t('Loại log không hợp lệ'))(p.kind)),

  settings: engine => ({ settings: engine.settings, diskBytes: diskUsage(engine.dataDir) }),

  saveSettings: async (engine, p) => {
    if (!p.patch || typeof p.patch !== 'object' || Array.isArray(p.patch)) throw new CommandError(t('Dữ liệu cài đặt không hợp lệ'));
    return { settings: await engine.saveSettings(p.patch) };
  },

  connectionAction: (engine, p) => engine.providerAction(provider(p.id), oneOf(ACTIONS, t('Thao tác không hợp lệ'))(p.action)),

  models: async (engine, p) => ({ models: await engine.models(provider(p.id)) }),

  // "Kiểm tra" next to a model of an assistant: one tiny run, to see whether the installed CLI and the plan take it.
  checkModel: (engine, p) => engine.checkModel(
    provider(p.id),
    text(p.model, 200, t('Tên model không hợp lệ')),
    optional(p.effort, oneOf(EFFORTS, t('Mức suy nghĩ không hợp lệ'))) || '',
    optional(p.work, oneOf(['lookup', 'deep'], t('Dữ liệu không hợp lệ'))),
  ),

  tryNow: (engine, p) => {
    const id = provider(p.id);
    const question = text(p.text, 4000, t('Câu hỏi tối đa 4000 ký tự'));
    if (!question.trim()) throw new CommandError(t('Nhập câu hỏi để thử'));
    const model = optional(p.model, v => text(v, 200, t('Tên model không hợp lệ'))) || '';
    return engine.tryNow(id, model, question.trim());
  },

  setup: engine => engine.setupState(),

  createAssistant: (engine, p) => engine.createAssistant(provider(p.id)),

  // ── Own assistants and support groups ──────────────────────────────────────
  cskhState: engine => ({ assistants: engine.cskh.listAssistants(), groups: engine.cskh.groups, approvals: engine.cskh.listApprovals(), blocks: engine.cskh.listBlocks(), memory: engine.cskh.memoryState(), knowledgePending: engine.cskh.knowledgePending }),
  // What a conversation remembers, and what an assistant knows for all of them (markdown the owner may edit).
  memory: (engine, p) => engine.cskh.memoryOf(text(p.groupId, 64, t('Mã hội thoại gắn không hợp lệ'))),
  saveMemory: (engine, p) => engine.cskh.saveMemory(text(p.groupId, 64, t('Mã hội thoại gắn không hợp lệ')), text(p.text, 20000, t('Ghi nhớ quá dài'))),
  knowledge: (engine, p) => engine.cskh.knowledgeOf(text(p.assistantId, 64, t('Mã trợ lý không hợp lệ'))),
  saveKnowledge: (engine, p) => engine.cskh.saveKnowledge(text(p.assistantId, 64, t('Mã trợ lý không hợp lệ')), text(p.text, 30000, t('Kiến thức quá dài'))),
  decideKnowledge: (engine, p) => engine.cskh.decideKnowledge(text(p.id, 64, t('Mã không hợp lệ')), p.accept === true, p.text === undefined ? undefined : text(p.text, 1000, t('Kiến thức quá dài'))),
  clearBlocks: (engine, p) => engine.cskh.clearBlocks(text(p.groupId, 64, t('Mã hội thoại gắn không hợp lệ')), text(p.senderId, 64, t('Mã người không hợp lệ'))),
  saveAssistant: (engine, p) => engine.cskh.saveAssistant(isObject(p.assistant)),
  deleteAssistant: (engine, p) => engine.cskh.deleteAssistant(text(p.id, 64, t('Mã trợ lý không hợp lệ'))),
  selfTest: (engine, p) => engine.cskh.selfTest(text(p.id, 64, t('Mã trợ lý không hợp lệ'))),
  previewAssistant: (engine, p) => engine.cskh.previewAssistant(text(p.id, 64, t('Mã trợ lý không hợp lệ'))),
  saveGroup: (engine, p) => engine.cskh.saveGroup(isObject(p.group)),
  saveGroups: (engine, p) => {
    if (!Array.isArray(p.groups)) throw new CommandError(t('Dữ liệu không hợp lệ'));
    return engine.cskh.saveGroups(p.groups.map(isObject));
  },
  deleteGroup: (engine, p) => engine.cskh.deleteGroup(text(p.id, 64, t('Mã hội thoại gắn không hợp lệ'))),
  decideApproval: (engine, p) => engine.cskh.decideApproval(text(p.id, 64, t('Mã không hợp lệ')), p.send === true, p.text === undefined ? undefined : text(p.text, 8000, t('Câu trả lời quá dài'))),
  flushGroups: async engine => { await engine.cskh.flushBatches(); return { ok: true }; },
  /** Sub-folders of a code folder, two levels deep, for choosing modules (the usual build / dependency folders left out). */
  listSubdirs: (_engine, p) => {
    const root = text(p.path, 1000, t('Đường dẫn không hợp lệ'));
    if (!path.isAbsolute(root) || !fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new CommandError(t('Không thấy thư mục này trên máy'));
    const out = [];
    const read = dir => { try { return fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory() && !e.isSymbolicLink() && !DEFAULT_EXCLUDE_DIRS.includes(e.name) && !e.name.startsWith('.')).map(e => e.name).sort(); } catch { return []; } };
    for (const a of read(root)) {
      out.push(a);
      for (const b of read(path.join(root, a)).slice(0, 40)) out.push(`${a}/${b}`);
      if (out.length > 400) break;
    }
    return { dirs: out };
  },
  // Pickers for the group form: accounts, their groups, the members of one group.
  accounts: async (_engine, _p, ctx) => ({ accounts: await ctx.deplao.call('listAccounts', {}) }),
  /** Groups of an account (never 1:1 chats), most recent first (200), or the ones whose name matches `q`. */
  groupList: async (_engine, p, ctx) => {
    const accountId = text(p.accountId, 64, t('Chọn tài khoản'));
    const search = p.q ? { search: text(p.q, 100, t('Chữ tìm quá dài')) } : {};
    // kind "user": 1:1 chats, from the conversation list (which mixes both kinds), never the account's own chat.
    if (p.kind === 'user') {
      const res = await ctx.deplao.call('listConversations', { accountId, limit: 200, ...search });
      const list = Array.isArray(res) ? res : (res && Array.isArray(res.data) ? res.data : []);
      return { groups: list.filter(x => x && x.type === 'user' && String(x.thread_id) !== accountId).map(groupOf).filter(Boolean) };
    }
    const res = await ctx.deplao.call('listGroups', { accountId, limit: 200, ...search });
    const list = Array.isArray(res) ? res : (res && Array.isArray(res.data) ? res.data : []);
    return { groups: list.map(groupOf).filter(Boolean) };
  },
  groupMembers: async (_engine, p, ctx) => {
    const res = await ctx.deplao.call('listGroupMembers', { accountId: text(p.accountId, 64, t('Chọn tài khoản')), groupId: text(p.groupId, 64, t('Chọn nhóm')), limit: 500 });
    const list = Array.isArray(res) ? res : (res && (Array.isArray(res.data) ? res.data : res.members)) || [];
    return { members: list.map(memberOf).filter(Boolean) };
  },
  /** Profile photos Deplao keeps on the machine (Telegram members), as data: URLs for the page; missing ones are left out. */
  groupMemberAvatars: async (_engine, p, ctx) => {
    const accountId = text(p.accountId, 64, t('Chọn tài khoản'));
    const groupId = text(p.groupId, 64, t('Chọn nhóm'));
    return { avatars: await avatarsOf(ctx, p.ids, userId => ['getGroupMemberAvatar', { accountId, groupId, userId }]) };
  },
  /**
   * Pictures of groups: the ones Deplao keeps on the machine (Telegram) as data: URLs; with `web: true` a group without
   * such a file gets its https picture (Zalo, Facebook) through getConversation.
   */
  groupAvatars: async (_engine, p, ctx) => {
    const accountId = text(p.accountId, 64, t('Chọn tài khoản'));
    const avatars = await avatarsOf(ctx, p.ids, threadId => ['getConversationAvatar', { accountId, threadId }]);
    if (p.web === true) {
      const rest = [...new Set(p.ids.filter(id => typeof id === 'string' && MEMBER_ID.test(id) && !avatars[id]))].slice(0, AVATARS_PER_CALL);
      await Promise.all(rest.map(async threadId => {
        try {
          const group = groupOf(await ctx.deplao.call('getConversation', { accountId, threadId }));
          if (group && group.avatar) avatars[threadId] = group.avatar;
        } catch { /* initials */ }
      }));
    }
    return { avatars };
  },

  diagnostics: async (engine, _p, ctx) => {
    let appVersion = null;
    try { appVersion = (await ctx.deplao.system.info()).appVersion; } catch { /* optional */ }
    return engine.diagnostics(appVersion);
  },
};

module.exports = { commands, CommandError };
