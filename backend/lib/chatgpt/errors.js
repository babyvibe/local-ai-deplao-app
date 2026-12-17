'use strict';
/**
 * OpenAI "ChatGPT plan usage" failures → Deplao's six codes, per developers.openai.com/siwc/token-sharing-open-source/
 * errors-and-recovery. The original status, code and request id are kept (AiError.original) for the log; the message is
 * what the user reads.
 */
const { AiError } = require('../errors');
const { t } = require('../t');

const USAGE_URL = 'https://chatgpt.com/settings/usage';

/** Default pause after a usage limit: OpenAI gives no reset time for this code. */
const LIMIT_PAUSE_MS = 15 * 60_000;

/** Refresh-token errors after which only a new sign-in helps. */
const DEAD_REFRESH = new Set([
  'invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused',
]);

function original({ status, code, message, requestId }) {
  return [status ? `HTTP ${status}` : '', code || '', message ? String(message).slice(0, 200) : '', requestId ? `request ${requestId}` : '']
    .filter(Boolean).join(' · ');
}

/** The error object of a Responses error body or a response.failed event; `{ detail }` bodies have no code. */
function readError(body) {
  if (!body || typeof body !== 'object') return { code: '', message: typeof body === 'string' ? body : '' };
  const e = body.error && typeof body.error === 'object' ? body.error : body;
  return {
    code: typeof e.code === 'string' ? e.code : (typeof e.type === 'string' ? e.type : ''),
    message: typeof e.message === 'string' ? e.message : (typeof body.detail === 'string' ? body.detail : ''),
    param: typeof e.param === 'string' ? e.param : '',
  };
}

/**
 * @param {{ status?: number, body?: any, requestId?: string }} failure HTTP status (0 = inside the stream) and the body
 *   or the failed response's error
 */
function mapChatGptError({ status = 0, body, requestId }) {
  const { code, message, param } = readError(body);
  const orig = original({ status, code, message, requestId });
  switch (code) {
    case 'subscription_sharing_user_not_eligible':
      return new AiError('AI_NOT_ELIGIBLE', t('Gói ChatGPT này chưa được OpenAI cho dùng trong ứng dụng khác (gói Free, Go hoặc chính sách của workspace)'), { original: orig });
    case 'subscription_sharing_usage_limit_exceeded':
      return new AiError('AI_LIMIT', t('Hết lượt ChatGPT, xem hạn mức trong cài đặt ChatGPT'), { retryAfterMs: LIMIT_PAUSE_MS, original: orig });
    case 'subscription_sharing_usage_unavailable':
    case 'subscription_sharing_user_unavailable':
      return new AiError('AI_UNAVAILABLE', t('ChatGPT tạm không kiểm tra được lượt dùng, thử lại sau'), { original: orig });
    case 'subscription_sharing_unsupported_capability':
      return new AiError('AI_BAD_REQUEST', param
        ? t('ChatGPT không nhận trường "{{param}}" trong yêu cầu này', { param })
        : t('ChatGPT không nhận yêu cầu này'), { original: orig });
    case 'subscription_sharing_route_not_supported':
      return new AiError('AI_UNAVAILABLE', t('ChatGPT từ chối địa chỉ gọi, cần cập nhật ứng dụng'), { original: orig });
    case 'subscription_sharing_invalid_user':
    case 'chatpass_v2_scope_not_authorized':
    case 'chatpass_v2_invalid_authorization_context':
    case 'invalid_api_key':
      return new AiError('AI_AUTH', t('Cần đăng nhập ChatGPT lại'), { original: orig });
    case 'model_not_found':
      return new AiError('AI_BAD_REQUEST', t('Tài khoản ChatGPT này không có model đã chọn'), { original: orig });
    default:
      break;
  }
  if (status === 401) return new AiError('AI_AUTH', t('Cần đăng nhập ChatGPT lại'), { original: orig });
  if (status === 403) return new AiError('AI_NOT_ELIGIBLE', t('ChatGPT từ chối yêu cầu (quyền hoặc khu vực)'), { original: orig });
  if (status === 429) return new AiError('AI_LIMIT', t('Hết lượt ChatGPT, xem hạn mức trong cài đặt ChatGPT'), { retryAfterMs: LIMIT_PAUSE_MS, original: orig });
  if (status === 400 || status === 404 || status === 422) return new AiError('AI_BAD_REQUEST', t('ChatGPT không nhận yêu cầu này'), { original: orig });
  return new AiError('AI_UNAVAILABLE', t('Tạm không kết nối được ChatGPT'), { original: orig });
}

/** Errors worth one more try after a short wait (the design: 2 s, then 8 s). */
function isTransient(err) {
  return !!err && err.code === 'AI_UNAVAILABLE' && !err.noRetry && !/route_not_supported/.test(err.original || '');
}

module.exports = { mapChatGptError, readError, isTransient, DEAD_REFRESH, USAGE_URL, LIMIT_PAUSE_MS };
