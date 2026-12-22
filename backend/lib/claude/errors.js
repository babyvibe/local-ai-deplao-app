'use strict';
/**
 * `claude -p --output-format json` failures → Deplao's six codes. The CLI reports most problems as a result object with
 * `is_error: true` and a sentence in `result` (plus `api_error_status` when the API answered), or as text on stderr with a
 * non-zero exit; the sentences are matched loosely because they change between CLI versions.
 */
const { AiError } = require('../errors');
const { t } = require('../t');

const LIMIT_PAUSE_MS = 15 * 60_000;

/** "Claude AI usage limit reached|1764500000" (reset epoch in seconds) → ms until then. */
function resetFromText(text, now) {
  const m = /limit reached\|(\d{9,11})/i.exec(text);
  if (m) {
    const at = Number(m[1]) * 1000;
    if (at > now) return at - now;
  }
  return null;
}

/**
 * @param {{ text: string, status?: number|null, exitCode?: number|null, now?: number }} failure
 *   text = the result sentence or stderr, status = api_error_status
 */
function mapClaudeError({ text, status = null, exitCode = null, now = Date.now() }) {
  const s = String(text || '').trim();
  const original = [status ? `HTTP ${status}` : '', Number.isInteger(exitCode) ? `exit ${exitCode}` : '', s.slice(0, 300)].filter(Boolean).join(' · ');
  const lower = s.toLowerCase();

  if (/usage limit|limit reached|rate limit|rate_limit|too many requests|quota/.test(lower) || status === 429) {
    const reset = resetFromText(s, now);
    return new AiError('AI_LIMIT', t('Hết lượt Claude của gói'), { retryAfterMs: reset || LIMIT_PAUSE_MS, original });
  }
  // "Failed to authenticate: OAuth session expired and could not be refreshed" (2.1.3xx) is a sign-in problem too.
  if (/\/login|not logged in|log in|invalid api key|oauth|authenticat|unauthorized|please run|credentials|session expired|token expired|could not be refreshed/.test(lower) || status === 401) {
    return new AiError('AI_AUTH', t('Cần đăng nhập Claude Code lại (chạy claude auth login)'), { original });
  }
  if (/requires a (pro|max|paid)|not available on (your|the free)|subscription.*(required|not include)|upgrade your plan/.test(lower) || status === 403) {
    return new AiError('AI_NOT_ELIGIBLE', t('Gói Claude này chưa dùng được Claude Code (cần Pro trở lên)'), { original });
  }
  // "Claude Code 2.1.159 does not support this model; version 2.1.280 or newer is required" (a 400 from the CLI itself).
  const needs = /does not support this model[;,.]?\s*version\s+([\d.]+)\s+or newer/i.exec(s);
  if (needs) {
    return new AiError('AI_BAD_REQUEST', t('Claude Code trên máy chưa dùng được model này, cần bản {{v}} trở lên (chạy claude update)', { v: needs[1] }), { original });
  }
  if (/issue with the selected model|model.*(not exist|not found|not available)|invalid model|unknown model/.test(lower) || status === 404) {
    return new AiError('AI_BAD_REQUEST', t('Claude Code không có model đã chọn, đổi model trong Cài đặt'), { original });
  }
  if (/overloaded|server error|internal error|api error: 5\d\d|service unavailable|timed? ?out|econn|enotfound|network|socket/.test(lower) || (status && status >= 500)) {
    return new AiError('AI_UNAVAILABLE', t('Claude tạm không trả lời được, thử lại sau'), { original });
  }
  if (status === 400 || status === 413 || /prompt is too long|too long|invalid request/.test(lower)) {
    return new AiError('AI_BAD_REQUEST', t('Claude không nhận yêu cầu này'), { original });
  }
  return new AiError('AI_UNAVAILABLE', t('Claude Code báo lỗi'), { original });
}

module.exports = { mapClaudeError, resetFromText, LIMIT_PAUSE_MS };
