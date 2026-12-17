'use strict';
/**
 * "Giả lập": a provider that answers without any AI. It fills the monitoring pages with data, lets workflows be tried for
 * free, and (setting "Giả lập lỗi") fails on purpose so every error state of the pages can be seen. Off by default.
 */
const { AiError } = require('../errors');
const { t } = require('../t');
const { estimateTokens, lastUserText, clockTime } = require('../util');

const MODELS = [
  { value: 'gia-lap-nhanh', label: 'Giả lập nhanh' },
  { value: 'gia-lap-cham', label: 'Giả lập chậm' },
];

/** Waits `ms`, or rejects as soon as the signal aborts. */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) { reject(new AiError('AI_TIMEOUT', t('Đã dừng'))); return; }
    const timer = setTimeout(resolve, ms);
    if (signal) {
      signal.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(new AiError('AI_TIMEOUT', t('Đã dừng')));
      }, { once: true });
    }
  });
}

/**
 * @param {{ settings: () => any, random?: () => number, now?: () => number }} deps
 */
function createGiaLap(deps) {
  const random = deps.random || Math.random;
  const now = deps.now || Date.now;
  const enabled = () => deps.settings().connections['gia-lap'].enabled;

  return {
    id: 'gia-lap',
    label: t('Giả lập'),
    needsLogin: false,

    async status() {
      if (!enabled()) return { ready: false, message: t('Giả lập đang tắt') };
      return { ready: true, account: t('Máy này'), plan: t('Không tốn lượt'), message: t('Sẵn sàng') };
    },

    async models() {
      return MODELS.map(m => ({ value: m.value, label: t(m.label) }));
    },

    async login() {
      return { done: true, message: t('Giả lập không cần đăng nhập') };
    },

    async logout() {
      return { done: true };
    },

    async run({ request, signal, onEvent }) {
      if (!enabled()) throw new AiError('AI_UNAVAILABLE', t('Giả lập đang tắt'));
      const slow = request.model === 'gia-lap-cham';
      const total = Math.round((slow ? 2000 : 300) + random() * (slow ? 4000 : 1700));
      const mode = deps.settings().advanced.giaLapError;
      onEvent({ type: 'step', text: t('Đọc câu hỏi') });

      if (mode === 'timeout') {
        // Never answers: the queue's run timeout stops it.
        await sleep(24 * 3600 * 1000, signal);
      }
      await sleep(Math.round(total / 3), signal);
      if (mode === 'limit') {
        const resetAt = now() + 15 * 60_000;
        throw new AiError('AI_LIMIT', t('Hết lượt đến {{time}}', { time: clockTime(resetAt, now()) }), {
          retryAfterMs: 15 * 60_000, original: 'gia-lap: usage_limit_exceeded',
        });
      }
      if (mode === 'auth') throw new AiError('AI_AUTH', t('Cần đăng nhập lại'), { original: 'gia-lap: invalid_session' });
      if (mode === 'unavailable') throw new AiError('AI_UNAVAILABLE', t('Tạm không kết nối được'), { original: 'gia-lap: 503' });

      onEvent({ type: 'first-token' });
      onEvent({ type: 'step', text: t('Viết câu trả lời') });
      await sleep(total - Math.round(total / 3), signal);
      const question = lastUserText(request.messages);
      const text = `${t('Giả lập')}: ${question.slice(0, 200) || t('(không có câu hỏi)')}`;
      const input = (request.messages || []).reduce((sum, m) => sum + estimateTokens(m && m.content), 0);
      return { text, model: request.model || MODELS[0].value, usage: { input, output: estimateTokens(text) } };
    },
  };
}

module.exports = { createGiaLap, MODELS };
