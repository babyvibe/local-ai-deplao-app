'use strict';
/**
 * Failures of the Antigravity CLI → Deplao's six codes. The CLI reports them in its result event, in an `AGY_ERROR` line
 * on stderr, or as plain text with a non-zero exit (cli.js failureText); the words are matched loosely because they
 * change between versions.
 */
const { AiError } = require('../errors');
const { t } = require('../t');

const LIMIT_PAUSE_MS = 15 * 60_000;

const SIGN_IN = /not signed in|sign(?:ed)? in again|unauthenticated|authentication required|agy(?:\.exe)? login|invalid_grant|keyring|retrieve token|\b401\b/i;
const LIMIT = /resource_exhausted|quota|exhausted|usage limit|limit reached|rate limit|too many requests|\b429\b/i;
const MODEL = /invalid model|model selection|unknown model|not recognized as a known model|conflicts with --effort|model\b.{0,80}\bnot (?:available|found|supported|included)/i;
const NOT_ELIGIBLE = /not eligible|ineligible|not available in your (?:country|region|location)|verify your (?:age|account)|permission_denied|\b403\b/i;
const TEMPORARY = /unavailable|overloaded|temporar|deadline|timed? ?out|internal error|\b50\d\b|econn|enotfound|no such host|network|connection|socket/i;
const REFUSED = /too long|too large|token limit|maximum context|invalid[ _]argument|\b400\b|safety|prohibited/i;

/**
 * @param {{ text: string, exitCode?: number|null, needsSignIn?: boolean }} failure
 * @returns {AiError} `modelRefused` is set when it is the model that was refused (another one may still work)
 */
function mapAgyError({ text, exitCode = null, needsSignIn = false }) {
  const s = String(text || '').trim();
  const original = [Number.isInteger(exitCode) ? `exit ${exitCode}` : '', s.slice(0, 300)].filter(Boolean).join(' · ');
  if (needsSignIn || SIGN_IN.test(s)) return new AiError('AI_AUTH', t('Cần đăng nhập Google Antigravity lại (chạy agy login)'), { original });
  if (LIMIT.test(s)) return new AiError('AI_LIMIT', t('Hết lượt Google Antigravity của gói'), { retryAfterMs: LIMIT_PAUSE_MS, original });
  if (MODEL.test(s)) {
    return Object.assign(new AiError('AI_BAD_REQUEST', t('Gói Google này không có model đã chọn, đổi model trong Cài đặt'), { original }), { modelRefused: true });
  }
  if (NOT_ELIGIBLE.test(s)) return new AiError('AI_NOT_ELIGIBLE', t('Tài khoản Google này chưa dùng được Antigravity'), { original });
  if (TEMPORARY.test(s)) return new AiError('AI_UNAVAILABLE', t('Google Antigravity tạm không trả lời được, thử lại sau'), { original });
  if (REFUSED.test(s)) return new AiError('AI_BAD_REQUEST', t('Google Antigravity không nhận yêu cầu này'), { original });
  return new AiError('AI_UNAVAILABLE', t('Google Antigravity báo lỗi'), { original });
}

module.exports = { mapAgyError, LIMIT_PAUSE_MS };
