'use strict';
/**
 * What the plugin may keep on disk. Content levels (setting "Mức lưu nội dung"):
 *  - none:  numbers only, no text of the conversation;
 *  - short: first and last 500 characters of what was sent and of the answer, with phone numbers, emails and long digit
 *           runs (bank accounts, cards) masked (default);
 *  - full:  as is, in a separate file deleted after 3 days (see store.js).
 * Secrets are never written at any level: scrubSecrets() drops credential-like keys and masks token-like strings in log data.
 */

const LEVELS = ['none', 'short', 'full'];
const EDGE = 500;

// Labels written into stored text in place of the masked value (stored data, not UI strings).
const MASK = { phone: '[số điện thoại]', email: '[email]', digits: '[dãy số]' };

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// Vietnamese numbers: 0 or (+)84, then 8-10 more digits, optionally split by spaces, dots or dashes.
const PHONE_RE = /(?<![\d+])(?:\+?84|0)(?:[\s.-]?\d){8,10}(?!\d)/g;
// Bank accounts, card numbers, IDs: 8-19 digits, optionally grouped by spaces or dashes.
const DIGITS_RE = /(?<!\d)\d(?:[\s-]?\d){7,18}(?!\d)/g;

function maskSensitive(text) {
  return String(text ?? '')
    .replace(EMAIL_RE, MASK.email)
    .replace(PHONE_RE, MASK.phone)
    .replace(DIGITS_RE, MASK.digits);
}

/** First and last `edge` characters with the middle replaced by a marker saying how much was dropped. */
function clip(text, edge = EDGE) {
  const s = String(text ?? '');
  if (s.length <= edge * 2 + 40) return s;
  return `${s.slice(0, edge)}\n… [bỏ ${s.length - edge * 2} ký tự] …\n${s.slice(-edge)}`;
}

/** The text to keep inline in a record for this level (full content goes to its own file, so it is not inline). */
function inlineContent(level, text) {
  if (level !== 'short') return null;
  return clip(maskSensitive(text));
}

// Credential keys (accessToken, refresh_token, id_token, token, apiKey, cookie...). Usage counters such as "tokens" or
// "tokensIn" are kept.
const SECRET_KEY_RE = /(?:access|refresh|id|auth|bearer|session)[_-]?token|^token$|secret|password|passwd|cookie|authorization|api[_-]?key|credential|session[_-]?key|^env$|environment/i;
const TOKEN_PATTERNS = [
  [/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [ẩn]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, '[token]'],
  [/\b(?:sk|rt|sess)-[A-Za-z0-9_-]{16,}/g, '[token]'],
];

function maskTokens(text) {
  let s = String(text);
  for (const [re, label] of TOKEN_PATTERNS) s = s.replace(re, label);
  return s;
}

/** Deep copy for the technical log: credential-like keys removed, token-like strings masked, size bounded. */
function scrubSecrets(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return maskTokens(value).slice(0, 2000);
  if (typeof value !== 'object') return value;
  if (depth > 5) return '[…]';
  if (Array.isArray(value)) return value.slice(0, 50).map(v => scrubSecrets(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SECRET_KEY_RE.test(k)) continue;
    out[k] = scrubSecrets(v, depth + 1);
  }
  return out;
}

/** A command line for the log: the program and its flags, never prompt text or values that follow a flag. */
function flagsOnly(args) {
  return (Array.isArray(args) ? args : []).filter(a => typeof a === 'string' && a.startsWith('-')).join(' ');
}

module.exports = { LEVELS, MASK, maskSensitive, clip, inlineContent, scrubSecrets, maskTokens, flagsOnly };
