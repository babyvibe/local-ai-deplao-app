'use strict';
/**
 * The app's own assistants (one per project) and the group bindings that use them, kept in plugin storage
 * ("assistants", "groups"). normalize*() turns stored or submitted data into a complete, valid object; anything the
 * owner typed that breaks a rule throws a ModelError with a Vietnamese message.
 *
 * An assistant can serve a group only after its self-test passed for its CURRENT rules, modules and banned words
 * (configHash), as the design requires.
 */
const crypto = require('node:crypto');
const path = require('node:path');
const { t } = require('../t');

const CONNECTIONS = ['claude', 'antigravity', 'chatgpt', 'gia-lap'];
const TRIGGERS = ['all', 'mention', 'command'];
const GROUP_TYPES = ['internal', 'customer'];
const PROGRESS = ['off', 'short', 'detailed'];
const ROLES = ['customer', 'cskh', 'it', 'owner'];
// Language of what the bot posts in a group: '' = the app's language.
const GROUP_LANGUAGES = ['', 'vi', 'en', 'zh-CN'];
// How long the model thinks (Claude Code --effort): '' = the model's default.
const EFFORTS = ['', 'low', 'medium', 'high', 'xhigh', 'max'];

const RULES_TEMPLATE = [
  '# Trợ lý hỗ trợ khách hàng: <tên sản phẩm>',
  '## Sản phẩm',
  '<sản phẩm làm gì, ai dùng, các phần chính>',
  '## Cách trả lời',
  '- Như đồng nghiệp chat trong nhóm: tiếng Việt, tự nhiên, ngắn; giải thích logic bằng vài gạch đầu dòng, hướng dẫn thì từng bước',
  '- Khách báo lỗi: hỏi đủ thông tin trước khi kết luận (<tài khoản, trang hay kênh, các bước đã làm, cài đặt, thời điểm, ảnh hoặc video màn hình>)',
  '- Tách lỗi của sản phẩm với lỗi phía nền tảng kết nối (<Facebook, Zalo...>); lỗi của sản phẩm thì nói bên kỹ thuật sẽ xem, không giải thích kỹ thuật',
  '- Hỏi chức năng, báo cáo tính thế nào, vì sao số liệu lệch: giải thích quy tắc nghiệp vụ bằng lời thường (đếm gì, điều kiện nào, mốc thời gian nào), không nêu mã nguồn',
  '## Khi tra cứu',
  '- Bắt đầu từ: <thư mục, file chính>',
  '- Lỗi hay gặp: <danh sách ngắn>',
  '## Không được',
  '- Không kết luận khi không có bằng chứng trong thư mục dự án; ghi "chưa chắc"',
  '- Không nhắc tới <thông tin nội bộ>',
  '## Ghi công việc khi',
  '- Nghi lỗi có bằng chứng; khách mất dữ liệu; cùng lỗi ở từ 2 hội thoại trở lên',
].join('\n');

class ModelError extends Error {
  constructor(message) {
    super(message);
    this.code = 'BAD_INPUT';
  }
}

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const int = (v, min, max, d) => (Number.isInteger(v) && v >= min && v <= max ? v : d);

/** "Hỗ trợ MyShop" → "ho-tro-myshop" (ids are folder names: a-z, 0-9, "-"). */
function slug(text) {
  return String(text || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[đĐ]/g, 'd').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'tro-ly';
}

function normalizeFolder(f, index) {
  const src = isObj(f) ? f : {};
  const shortName = slug(src.shortName || `thu-muc-${index + 1}`).slice(0, 32);
  const folderPath = str(src.path, 1000);
  const modules = Array.isArray(src.modules) ? [...new Set(src.modules.map(m => str(m, 300).replace(/\\/g, '/').replace(/^\.\/|\/+$/g, '')).filter(m => m !== undefined))].slice(0, 100) : [];
  return {
    shortName,
    path: folderPath,
    description: str(src.description, 500),
    modules: modules.map(m => (m === '' ? '.' : m)),
    // Friendly name per module for progress messages ("phần POS"); key = module path.
    moduleNames: isObj(src.moduleNames) ? Object.fromEntries(Object.entries(src.moduleNames).map(([k, v]) => [str(k, 300), str(v, 60)]).filter(([k, v]) => k && v)) : {},
    mode: src.mode === 'tag' ? 'tag' : 'current',
    tag: str(src.tag, 100),
    exclude: Array.isArray(src.exclude) ? src.exclude.map(e => str(e, 200)).filter(Boolean).slice(0, 50) : [],
  };
}

/** A complete assistant from stored or submitted data (validation of required fields: validateAssistant). */
function normalizeAssistant(raw, now = Date.now()) {
  const a = isObj(raw) ? raw : {};
  const limits = isObj(a.limits) ? a.limits : {};
  const task = isObj(a.task) ? a.task : {};
  const folders = (Array.isArray(a.folders) ? a.folders : []).slice(0, 10).map(normalizeFolder);
  return {
    id: /^[a-z0-9-]{1,64}$/.test(a.id || '') ? a.id : slug(a.name),
    name: str(a.name, 80) || t('Trợ lý mới'),
    description: str(a.description, 300),
    connection: CONNECTIONS.includes(a.connection) ? a.connection : 'claude',
    model: str(a.model, 100),
    deepModel: str(a.deepModel, 100),
    effort: EFFORTS.includes(a.effort) ? a.effort : '',
    deepEffort: EFFORTS.includes(a.deepEffort) ? a.deepEffort : '',
    rules: typeof a.rules === 'string' ? a.rules.slice(0, 30_000) : RULES_TEMPLATE,
    folders,
    exclude: Array.isArray(a.exclude) ? a.exclude.map(e => str(e, 200)).filter(Boolean).slice(0, 50) : [],
    bannedWords: Array.isArray(a.bannedWords) ? a.bannedWords.map(w => str(w, 100)).filter(Boolean).slice(0, 100) : [],
    maskPersonalData: a.maskPersonalData !== false,
    webSearch: a.webSearch === true,
    limits: {
      turnsPerDay: int(limits.turnsPerDay, 1, 1000, 30),
      stepsPerTurn: int(limits.stepsPerTurn, 3, 200, 25),
      minutesPerTurn: int(limits.minutesPerTurn, 1, 15, 4),
    },
    task: { erpProjectId: str(task.erpProjectId, 64), notesDir: str(task.notesDir, 1000) },
    paused: a.paused === true,
    selfTest: isObj(a.selfTest) ? a.selfTest : null,
    createdAt: Number(a.createdAt) || now,
    updatedAt: Number(a.updatedAt) || now,
  };
}

/** Hash of what the self-test depends on: rules, modules and banned words. Changing them asks for a new self-test. */
function configHash(a) {
  const parts = {
    rules: a.rules,
    folders: (a.folders || []).map(f => ({ s: f.shortName, m: [...f.modules].sort(), e: f.exclude })),
    banned: [...(a.bannedWords || [])].sort(),
    exclude: a.exclude,
  };
  return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
}

function selfTestValid(a) {
  return !!(a.selfTest && a.selfTest.passed && a.selfTest.configHash === configHash(a));
}

// Tabs, line breaks and other control characters never belong in a folder path (a "\t" pasted from JSON, for example).
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** Whether `inner` is `outer` or inside it (case-insensitive on Windows). */
function inside(outer, inner) {
  const norm = p => {
    const r = path.resolve(p);
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  const o = norm(outer);
  const i = norm(inner);
  return i === o || i.startsWith(o.endsWith(path.sep) ? o : o + path.sep);
}

function validateAssistant(a, all) {
  if (!a.name) throw new ModelError(t('Trợ lý cần có tên'));
  if ((all || []).some(o => o.id === a.id && o !== a)) throw new ModelError(t('Đã có trợ lý mang mã {{id}}', { id: a.id }));
  const names = new Set();
  for (const f of a.folders) {
    if (!f.path || !path.isAbsolute(f.path) || CONTROL_CHARS.test(f.path)) throw new ModelError(t('Thư mục {{name}} cần đường dẫn đầy đủ trên máy', { name: f.shortName }));
    if (names.has(f.shortName)) throw new ModelError(t('Tên ngắn {{name}} bị trùng', { name: f.shortName }));
    names.add(f.shortName);
    for (const m of f.modules) {
      if (m.split('/').includes('..') || path.isAbsolute(m) || /^[a-z]:/i.test(m)) throw new ModelError(t('Thư mục con {{m}} phải nằm trong {{name}}', { m, name: f.shortName }));
    }
    if (f.mode === 'tag' && !f.tag) throw new ModelError(t('Thư mục {{name}} đọc theo tag thì cần chọn tag', { name: f.shortName }));
  }
  const notes = a.task && a.task.notesDir;
  if (notes) {
    if (!path.isAbsolute(notes) || CONTROL_CHARS.test(notes)) throw new ModelError(t('Thư mục ghi chú công việc cần đường dẫn đầy đủ trên máy'));
    // Notes hold internal details: inside a code folder they would be mirrored and read back by the AI.
    const host = a.folders.find(f => f.path && inside(f.path, notes));
    if (host) throw new ModelError(t('Thư mục ghi chú công việc phải nằm ngoài thư mục dự án {{name}}', { name: host.shortName }));
  }
  return a;
}

function normalizeGroup(raw) {
  const g = isObj(raw) ? raw : {};
  const roles = {};
  if (isObj(g.roles)) for (const [id, r] of Object.entries(g.roles)) if (ROLES.includes(r) && /^[\w.:@-]{1,64}$/.test(id)) roles[id] = r;
  const memberNames = {};
  if (isObj(g.memberNames)) for (const [id, n] of Object.entries(g.memberNames)) if (roles[id] && typeof n === 'string') memberNames[id] = n.slice(0, 80);
  const groupType = GROUP_TYPES.includes(g.groupType) ? g.groupType : 'internal';
  // A 1:1 chat is bound like a group of two: no topics, and only the account that reads it can write in it.
  const direct = g.conversationType === 'user';
  return {
    id: /^g_[a-z0-9]{4,40}$/.test(g.id || '') ? g.id : `g_${crypto.randomBytes(6).toString('hex')}`,
    channel: str(g.channel, 30),
    accountId: str(g.accountId, 64),
    threadId: str(g.threadId, 64),
    conversationType: direct ? 'user' : 'group',
    topicId: !direct && /^\d{1,12}$/.test(String(g.topicId || '')) && String(g.topicId) !== '1' ? String(g.topicId) : '',
    name: str(g.name, 120),
    assistantId: str(g.assistantId, 64),
    trigger: TRIGGERS.includes(g.trigger) ? g.trigger : (groupType === 'customer' ? 'mention' : 'all'),
    // How people call the bot in "khi được tag" mode, e.g. "@hotro_bot" (matched without accents).
    mentionName: str(g.mentionName, 60),
    // In "khi được tag" mode, members without a role may call the bot too (as CSKH, customers in a customer group).
    everyoneCanCall: g.everyoneCanCall === true,
    // The name the bot signs with in this group ("🤖 Bot hỗ trợ"); '' = the assistant's name.
    botName: str(g.botName, 40),
    groupType,
    replyAccountId: direct ? '' : str(g.replyAccountId, 64),
    batchSeconds: int(g.batchSeconds, 0, 120, 20),
    roles,
    memberNames,
    // Customer groups never get "Chi tiết" and default to typing only.
    progress: PROGRESS.includes(g.progress) ? (groupType === 'customer' && g.progress === 'detailed' ? 'off' : g.progress) : (groupType === 'customer' ? 'off' : 'short'),
    approval: groupType === 'customer' ? true : g.approval === true,
    language: GROUP_LANGUAGES.includes(g.language) ? g.language : '',
    paused: g.paused === true,
  };
}

function validateGroup(g, assistants, all) {
  if (!g.accountId || !g.threadId || !g.channel) throw new ModelError(t('Chọn tài khoản và hội thoại'));
  const assistant = (assistants || []).find(a => a.id === g.assistantId);
  if (!assistant) throw new ModelError(t('Chọn trợ lý cho hội thoại'));
  if (!selfTestValid(assistant)) throw new ModelError(t('Trợ lý {{name}} chưa qua bước tự kiểm tra với hướng dẫn và thư mục con hiện tại', { name: assistant.name }));
  const dup = (all || []).find(o => o.id !== g.id && o.accountId === g.accountId && o.threadId === g.threadId && o.topicId === g.topicId);
  if (dup) throw new ModelError(t('Hội thoại này đã gắn trợ lý khác'));
  // The account's own chat (Telegram Saved Messages) is where the bot sends its private notes.
  if (g.conversationType === 'user' && g.threadId === g.accountId) throw new ModelError(t('Không gắn được hội thoại của tài khoản với chính nó'));
  if (g.progress === 'detailed') {
    const everyoneIt = Object.values(g.roles).length > 0 && Object.values(g.roles).every(r => r === 'it' || r === 'owner');
    if (!everyoneIt) throw new ModelError(t('Chế độ Chi tiết chỉ bật được khi mọi người trong hội thoại là Kỹ thuật hoặc Chủ'));
  }
  return g;
}

module.exports = {
  CONNECTIONS, TRIGGERS, GROUP_TYPES, PROGRESS, ROLES, GROUP_LANGUAGES, EFFORTS, RULES_TEMPLATE, ModelError,
  slug, normalizeAssistant, validateAssistant, configHash, selfTestValid, normalizeGroup, validateGroup,
};
