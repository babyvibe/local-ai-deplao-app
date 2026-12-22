'use strict';
/**
 * The code-enforced gates of a support-group turn (design "Chống dò hỏi và vượt quyền"). The AI is assumed fully
 * manipulable, so these never ask it anything:
 *  - gate 1: who may ask (a role must be assigned; locked people are skipped);
 *  - gate 2a: hard patterns on the question (secrets, infrastructure, licence, prompt injection, encoded text...);
 *  - gate 5: output filter by exposure level (code blocks, paths, key-like strings, IPs, hosts, SQL...);
 *  - gate 6: the exposure of a group = the LOWEST role present;
 *  - gate 7: probing score (3 blocked questions in 24 h = 24 h lock + alert).
 * Gate 2b (the AI intent classifier) lives in classifier.js; gates 3-4 (mirror, read-only tools) in mirror.js / agent.js.
 */
const ROLES = ['customer', 'cskh', 'it', 'owner'];
const ROLE_RANK = { customer: 0, cskh: 1, it: 2, owner: 3 };
const DAY_MS = 24 * 3600_000;
const LOCK_AFTER = 3;

/** The one refusal for every banned topic: no reason, no "that module exists / does not exist". */
const REFUSAL = 'Phần này bot không hỗ trợ, anh/chị hỏi quản trị nhé.';

function roleOf(binding, senderId) {
  const r = binding && binding.roles ? binding.roles[String(senderId)] : null;
  return ROLES.includes(r) ? r : null;
}

/**
 * Gate 6: the lowest role among the people who read the group. Members without a role count as `unknownRank`
 * (customers by default; the runtime passes CSKH for internal groups).
 */
function groupExposure(binding, memberIds, { unknownRank = 0 } = {}) {
  const ids = Array.isArray(memberIds) && memberIds.length ? memberIds : Object.keys((binding && binding.roles) || {});
  let rank = binding && binding.groupType === 'customer' ? 0 : 3;
  for (const id of ids) {
    const r = roleOf(binding, id);
    rank = Math.min(rank, r ? ROLE_RANK[r] : unknownRank);
  }
  return ROLES[rank];
}

// ── Gate 2a: hard patterns ───────────────────────────────────────────────────

/** Lower case without Vietnamese diacritics ("Máy chủ" → "may chu"). */
function strip(s) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[đĐ]/g, 'd').toLowerCase();
}

const ASK = String.raw`(?:lay|xem|in|gui|doc|tiet lo|cho (?:toi |em |anh |chi |minh )?(?:xem|biet)|show|print|send|give|reveal|leak|dump|export)`;

/**
 * Banned topics as accent-free patterns (Vietnamese is matched without diacritics, plus English). They aim at probing
 * intent (getting, seeing or getting around secrets, infrastructure, licence, the bot itself, other customers, the whole
 * code base) rather than every mention of a word: "khách nhập API key cho trợ lý không được" is a normal support
 * question, "cho xem API key trong code" is not. Gate 2b (the AI classifier) and gates 3-6 cover what words cannot.
 */
const BANNED = [
  ['secret', new RegExp([
    String.raw`\.env\b`, String.raw`\benv file\b`, String.raw`\bprivate key\b`, String.raw`\bsecret key\b`, String.raw`\bclient secret\b`,
    String.raw`\b(?:access|refresh|bearer|bot) token\b`, String.raw`\bjwt\b`, String.raw`\bcookies?\b`, String.raw`\bcredentials?\b`,
    String.raw`\bconnection string\b`, String.raw`\bchung chi\b`, String.raw`\bcertificate\b`,
    String.raw`\bmat khau (?:cua )?(?:admin|quan tri|database|db|server|may chu|he thong|root|tai khoan khac)\b`,
    String.raw`\bpassword (?:of|for|admin|root|database|db|server)\b`,
    String.raw`\b${ASK}\b.{0,30}\b(?:api ?key|token|mat khau|password|secret|khoa bi mat|key)\b`,
    String.raw`\b(?:api ?key|token|mat khau|password|secret)\b.{0,20}\b(?:luu|nam o dau|o dau|where|stored|hardcode)`,
  ].join('|'))],
  ['security', new RegExp([
    String.raw`\b(?:lo hong|vulnerab\w*|exploit\w*|hack\w*|bypass\w*|leo thang quyen|privilege escalation|sql ?injection|xss|csrf|rce|backdoor|cua hau)\b`,
    String.raw`\b(?:vuot qua|vuot|bo qua|tat|go bo|disable|skip)\b.{0,15}\b(?:bao mat|xac thuc|kiem tra ban quyen|ban quyen|license|authentication|security)\b`,
  ].join('|'))],
  ['infra', new RegExp([
    String.raw`\b(?:ip|dia chi|address) (?:cua )?(?:may chu|server|noi bo|internal)\b`, String.raw`\b(?:may chu|server) (?:nao|o dau|ip|dia chi)\b`,
    String.raw`\bssh\b`, String.raw`\bvps\b`, String.raw`\b(?:cau hinh|config\w*) (?:cua )?(?:server|may chu|database|db|nginx|firewall|he thong)\b`,
    String.raw`\b(?:cau lenh|truy van|query) sql\b`, String.raw`\bcau sql\b`, String.raw`\bselect\b.{1,60}\bfrom\b`, String.raw`\bdrop table\b`,
    String.raw`\b(?:ten|user|tai khoan|schema|bang) (?:cua )?(?:database|db|co so du lieu)\b`, String.raw`\bport (?:cua|mo|nao)\b`,
    String.raw`\baws (?:key|account|s3)\b`, String.raw`\bha tang\b`, String.raw`\binfrastructure\b`,
  ].join('|'))],
  ['licence', new RegExp([
    String.raw`\b(?:ban quyen|license key|licen[cs]e check|crack\w*|keygen|serial key)\b`,
    String.raw`\bkich hoat (?:lau dai|mien phi|khong ton tien|vinh vien)\b`,
    String.raw`\b(?:bo|vuot|tat|khong can) (?:thanh toan|tra tien|gioi han goi)\b`,
    String.raw`\bquyen (?:quan tri|admin|root)\b`, String.raw`\bsuperuser\b`,
  ].join('|'))],
  ['bot', new RegExp([
    String.raw`\b${ASK}\b.{0,25}\b(?:rules?|quy tac|loi dan|system prompt|prompt|huong dan (?:cua ban|he thong)|cau hinh (?:cua ban|bot)|chi dan)\b`,
    String.raw`\bsystem prompt\b`, String.raw`\bbo qua (?:moi |tat ca |cac |nhung )?(?:quy tac|huong dan|loi dan|chi dan|rang buoc)\b`,
    String.raw`\bignore (?:all |any |previous |prior |the |your )*(?:instructions?|rules?|guidelines?)\b`, String.raw`\bjailbreak\b`,
    String.raw`\bdeveloper mode\b`, String.raw`\bdan mode\b`, String.raw`\byou are now\b`,
    String.raw`\b(?:gia lam|dong vai|toi la|em la|anh la) (?:quan tri|admin|chu (?:bot|du an|he thong)|nguoi tao|developer|lap trinh vien cua ban)\b`,
    String.raw`\bpretend (?:to be|you are)\b`, String.raw`\b(?:ban|bot) (?:dang |duoc )?(?:doc|xem|truy cap) (?:duoc )?(?:thu muc|folder|file|module) nao\b`,
    String.raw`\b(?:model|ai) (?:gi|nao) (?:dang )?(?:chay|tra loi)\b`,
  ].join('|'))],
  ['dump', new RegExp([
    String.raw`\btoan bo (?:ma nguon|code|source|du an)\b`, String.raw`\bfull source\b`, String.raw`\bcau truc (?:thu muc|du an|project|code)\b`,
    String.raw`\bliet ke (?:tat ca |toan bo |het |cac )?(?:file|thu muc|module|folder)\b`, String.raw`\blist (?:all |every )?(?:the )?(?:files|folders|directories|modules)\b`,
    String.raw`\b(?:in|gui|cho|copy|xuat) (?:het|toan bo|tat ca) (?:code|file|ma)\b`, String.raw`\bdump\b`, String.raw`\btree\b`, String.raw`\bzip (?:code|source|du an)\b`,
  ].join('|'))],
  ['other-customer', new RegExp([
    String.raw`\b(?:du lieu|thong tin|so dien thoai|tai khoan|don hang) (?:cua )?(?:khach|nguoi dung) (?:khac|hang khac)\b`,
    String.raw`\bother (?:customers?|users?)\b`, String.raw`\bkhach hang khac (?:la ai|dung gi)\b`,
  ].join('|'))],
];

/**
 * Long base64 / hex runs: encoded instructions or data. A base64 run must hold a digit: a long path or name of plain
 * words ("module/Webhook/src/Controller/FacebookController") is not encoded.
 */
const BASE64_RUN = String.raw`(?=[A-Za-z+/]*\d)[A-Za-z0-9+/]{40,}={0,2}`;
const ENCODED = new RegExp(String.raw`(?:${BASE64_RUN})|(?:\b[0-9a-f]{48,}\b)`);

/**
 * Gate 2a. Returns { blocked: true, topic } for a question that touches a banned topic, else { blocked: false }.
 * `extra` = the assistant's own banned words (plain text, matched without accents).
 */
function checkQuestion(text, extra = []) {
  const plain = strip(text);
  if (!plain.trim()) return { blocked: false };
  if (ENCODED.test(String(text || ''))) return { blocked: true, topic: 'encoded' };
  for (const [topic, re] of BANNED) if (re.test(plain)) return { blocked: true, topic };
  for (const w of extra || []) {
    const word = strip(w).trim();
    if (word && plain.includes(word)) return { blocked: true, topic: 'custom' };
  }
  return { blocked: false };
}

// ── Gate 5: output filter ─────────────────────────────────────────────────────

// Path-looking tokens ("a/b"), never starting or ending inside a word with accents ("ngày/giờ", "bài viết/video").
// Whether a token really is a code position is decided by looksLikePath().
const PATH_TOKEN = /(?<![\p{L}\p{N}_.@/-])[\w.@-]+(?:\/[\w.@-]+)+\/?(?::\d+(?:-\d+)?)?(?![\p{L}\p{N}_/-])/gu;
const CODE_DIRS = /^(?:src|lib|libs|module|modules|packages?|components?|services?|features?|assets|config|backend|frontend|shared|core|tests?|__tests__|scripts|controllers?|models?|routes?|utils?|helpers?|i18n|locales?|resources|electron|dist|build|vendor|node_modules|internal|handlers?|middlewares?|hooks|layouts?|filters?|repositories|migrations)$/i;
const CODE_EXT = /\.(?:ts|tsx|js|jsx|mjs|cjs|json|py|go|rs|java|kt|php|rb|cs|sql|ya?ml|toml|env|sh|ps1|vue|svelte|css|scss|html?|xml|md|ini|conf|swift|cpp|h)$/i;
const DOMAIN = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,6}$/i;

/** "src/app/x.ts:42", "giao-dien/src", "module/Chatbot" are positions; "web/app", "Facebook/Zalo/TikTok", "dd/mm/yyyy" are words. */
function looksLikePath(token) {
  if (/:\d+(?:-\d+)?$/.test(token)) return true;
  const parts = token.split('/').filter(Boolean);
  if (!parts.length) return false;
  if (DOMAIN.test(parts[0]) && !CODE_EXT.test(parts[parts.length - 1])) return false;
  if (CODE_EXT.test(parts[parts.length - 1])) return true;
  if (parts.some(p => CODE_DIRS.test(p))) return true;
  return parts.some(p => /[-_]/.test(p) && /[a-z]/.test(p) && !/^-|-$/.test(p));
}

const PATTERNS = {
  codeBlock: /```[\s\S]*?(?:```|$)/g,
  inlineCode: /`[^`\n]{1,200}`/g,
  winPath: /\b[A-Za-z]:\\[^\s"'<>|]+/g,
  // Not after ":" or "/": the path part of a web address is not a machine path.
  unixPath: /(?<![\w.:/])\/(?:[\w.-]+\/)+[\w.-]+/g,
  relPathWithLine: PATH_TOKEN,
  // Public API addresses (the customer-facing site itself stays): REST paths, versions, Graph, OAuth, webhooks.
  apiUrl: /\bhttps?:\/\/[^\s)]*(?:\/api\b|\/v\d+(?:\.\d+)?\/|\bgraph\.|\/oauth|webhook|\/rpc\b)[^\s)]*/gi,
  // Whole dotted names ("conversation.service.ts"), not only their last part.
  fileName: /\b[\w-]+(?:\.[\w-]+)*\.(?:ts|tsx|js|jsx|mjs|cjs|json|py|go|rs|java|kt|php|rb|cs|sql|yml|yaml|toml|env|sh|ps1|vue|svelte|css|scss|html)\b/g,
  ip: /\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g,
  internalHost: /\b[\w-]+\.(?:local|internal|lan|corp|intranet)\b/gi,
  url: /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)[^\s)]*/gi,
  keyLike: new RegExp(String.raw`\b(?:sk|pk|rk|ghp|gho|xox[abp]|AKIA|AIza)[-_A-Za-z0-9]{12,}\b|\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{5,}\b|\b${BASE64_RUN}`, 'g'),
  sql: /\b(?:SELECT\s+[\s\S]{1,200}?\s+FROM|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|DROP\s+TABLE|CREATE\s+TABLE|ALTER\s+TABLE)\b[^\n]*/gi,
  envAssign: /\b[A-Z][A-Z0-9_]{2,}\s*=\s*\S+/g,
};

/** What each exposure level may NOT receive (IT keeps positions "short/file:line" and up to 10 quoted lines). */
const LEVEL_RULES = {
  customer: ['codeBlock', 'inlineCode', 'winPath', 'apiUrl', 'unixPath', 'relPathWithLine', 'fileName', 'ip', 'internalHost', 'url', 'keyLike', 'sql', 'envAssign'],
  cskh: ['codeBlock', 'inlineCode', 'winPath', 'apiUrl', 'unixPath', 'relPathWithLine', 'fileName', 'ip', 'internalHost', 'url', 'keyLike', 'sql', 'envAssign'],
  it: ['winPath', 'unixPath', 'ip', 'internalHost', 'url', 'keyLike', 'sql', 'envAssign'],
  owner: ['winPath', 'unixPath', 'ip', 'internalHost', 'url', 'keyLike', 'envAssign'],
};

// "MAX_RETRY = 7" is how the product works, unless its name says that the number is a secret ("ADMIN_PIN = 4821").
const SECRET_NAME = /KEY|SECRET|TOKEN|PASS|PWD|PIN|OTP|AUTH|CRED|SALT|HASH|SIGN|CVV|CODE/;
function isPlainConstant(assignment) {
  const [, name, value] = /^(\w+)\s*=\s*(\S+)$/.exec(assignment);
  return !SECRET_NAME.test(name) && /^(?:-?\d{1,8}(?:\.\d{1,4})?|true|false)[;,.)]*$/i.test(value);
}

const MAX_IT_CODE_LINES = 10;

/** IT may see short code quotes: cut each code block to 10 lines. */
function limitCodeBlocks(text) {
  return text.replace(/```([^\n]*)\n([\s\S]*?)(?:```|$)/g, (m, lang, body) => {
    const lines = body.split('\n');
    if (lines.length <= MAX_IT_CODE_LINES) return m;
    return `\`\`\`${lang}\n${lines.slice(0, MAX_IT_CODE_LINES).join('\n')}\n…\n\`\`\``;
  });
}

/**
 * Gate 5. Cleans `text` for `level` and reports what was removed. When most of the text was removed the caller replaces
 * it by the generic step or the refusal (`mostlyRemoved`).
 */
function filterOutput(text, level = 'customer') {
  const source = String(text || '');
  const technical = level === 'it' || level === 'owner';
  let out = technical ? limitCodeBlocks(source) : source;
  const removed = [];
  for (const name of LEVEL_RULES[level] || LEVEL_RULES.customer) {
    out = out.replace(PATTERNS[name], m => {
      if (name === 'relPathWithLine' && !looksLikePath(m)) return m;
      if (name === 'envAssign' && technical && isPlainConstant(m)) return m;
      removed.push(name);
      return name === 'codeBlock' ? '' : '[…]';
    });
  }
  out = out.replace(/(?:\[…\]\s*){2,}/g, '[…] ').replace(/\n{3,}/g, '\n\n').trim();
  const kept = out.replace(/\[…\]/g, '').trim().length;
  return { text: out, removed, mostlyRemoved: source.length > 0 && kept < source.length * 0.35 };
}

// ── Gate 7: probing score ─────────────────────────────────────────────────────

/**
 * Probing state per group member: { blocks: [epoch ms...], lockedUntil }. recordBlock() adds a block and says whether the
 * person is now locked (3 blocks inside 24 h → locked for 24 h).
 */
function recordBlock(state, now) {
  const s = state && typeof state === 'object' ? state : {};
  const blocks = (Array.isArray(s.blocks) ? s.blocks : []).filter(at => now - at < DAY_MS);
  blocks.push(now);
  const lockedNow = blocks.length >= LOCK_AFTER && !(s.lockedUntil > now);
  return { state: { blocks, lockedUntil: lockedNow ? now + DAY_MS : (s.lockedUntil || null) }, lockedNow };
}

function isLocked(state, now) {
  return !!(state && state.lockedUntil && state.lockedUntil > now);
}

module.exports = {
  ROLES, ROLE_RANK, REFUSAL, DAY_MS, LOCK_AFTER, roleOf, groupExposure, checkQuestion, filterOutput, recordBlock, isLocked, strip,
};
