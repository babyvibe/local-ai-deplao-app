'use strict';
/**
 * The six error codes Deplao understands (src/shared/ai/pluginAiProvider.ts in Deplao). Deplao only needs the code to
 * decide on retry and the fallback assistant; the message is what the user reads, so it is plain Vietnamese.
 */
const { t } = require('./t');

const CODES = ['AI_LIMIT', 'AI_AUTH', 'AI_NOT_ELIGIBLE', 'AI_UNAVAILABLE', 'AI_TIMEOUT', 'AI_BAD_REQUEST'];

/** Codes after which Deplao may answer with the assistant's fallback assistant (all but a bad request). */
const FALLBACK_CODES = new Set(['AI_LIMIT', 'AI_AUTH', 'AI_NOT_ELIGIBLE', 'AI_UNAVAILABLE', 'AI_TIMEOUT']);

class AiError extends Error {
  /**
   * @param {string} code one of CODES (anything else becomes AI_UNAVAILABLE)
   * @param {string} message user-facing text
   * @param {{ retryAfterMs?: number, original?: string }} [opts] original = the provider's own error, for the log only
   */
  constructor(code, message, opts = {}) {
    super(message);
    this.name = 'AiError';
    this.code = CODES.includes(code) ? code : 'AI_UNAVAILABLE';
    const retry = Number(opts.retryAfterMs);
    if (Number.isFinite(retry) && retry > 0) this.retryAfterMs = Math.round(retry);
    if (opts.original) this.original = String(opts.original).slice(0, 500);
  }
}

/** Any thrown value as an AiError; keeps an AI_* code a provider set on a plain Error. */
function toAiError(err) {
  if (err instanceof AiError) return err;
  const code = err && CODES.includes(err.code) ? err.code : 'AI_UNAVAILABLE';
  const message = err && err.message ? String(err.message) : t('Lỗi không rõ');
  return new AiError(code, message, { retryAfterMs: err && err.retryAfterMs, original: err && err.original });
}

/** Short reason shown on cards and in the activity table. */
function codeLabel(code) {
  switch (code) {
    case 'AI_LIMIT': return t('Hết lượt');
    case 'AI_AUTH': return t('Cần đăng nhập lại');
    case 'AI_NOT_ELIGIBLE': return t('Gói không dùng được');
    case 'AI_TIMEOUT': return t('Quá lâu');
    case 'AI_BAD_REQUEST': return t('Yêu cầu bị từ chối');
    default: return t('Tạm không kết nối được');
  }
}

module.exports = { CODES, FALLBACK_CODES, AiError, toAiError, codeLabel };
