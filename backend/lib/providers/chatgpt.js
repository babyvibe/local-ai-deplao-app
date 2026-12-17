'use strict';
/**
 * ChatGPT through OpenAI "Sign in with ChatGPT" plan usage: POST https://api.openai.com/v1/responses with the user's OAuth
 * access token, `store: false`, `stream: true`, read until response.completed (a usage limit can arrive mid-stream).
 *
 * Saved state: plugin storage "chatgpt.account" (issued client id, email, subject, plan usage granted, not-eligible mark,
 * welcome shown) and "chatgpt.hostId"; the tokens only in deplao.secrets "chatgpt.tokens". Refreshes are serialized
 * (rotating refresh token). One ChatGPT account at a time.
 */
const { AiError } = require('../errors');
const { t } = require('../t');
const { toChatGPT } = require('../mapping');
const oauth = require('../chatgpt/oauth');
const { SseParser } = require('../chatgpt/sse');
const { mapChatGptError, isTransient, DEAD_REFRESH, USAGE_URL } = require('../chatgpt/errors');

const RESPONSES_URL = 'https://api.openai.com/v1/responses';
const MODELS_URL = 'https://api.openai.com/v1/models';
const REFRESH_MARGIN_MS = 5 * 60_000;
const MODELS_TTL_MS = 10 * 60_000;
const RETRY_DELAYS = [2000, 8000];
const ACCOUNT_KEY = 'chatgpt.account';
const HOST_KEY = 'chatgpt.hostId';
const TOKENS_KEY = 'chatgpt.tokens';

const PLAN_LABELS = { plus: 'Gói Plus', pro: 'Gói Pro', team: 'Gói Team', business: 'Gói Business', enterprise: 'Gói Enterprise', edu: 'Gói Edu', free: 'Gói Free', go: 'Gói Go' };

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) { reject(new AiError('AI_TIMEOUT', t('Đã dừng'))); return; }
    const timer = setTimeout(resolve, ms);
    if (signal) signal.addEventListener('abort', () => { clearTimeout(timer); reject(new AiError('AI_TIMEOUT', t('Đã dừng'))); }, { once: true });
  });
}

/**
 * @param {{ settings: () => any, log: Function, secrets: any, storage: any, now?: () => number, fetch?: typeof fetch,
 *           onChange?: (providerId: string) => void, retryDelays?: number[] }} deps
 */
function createChatGpt(deps) {
  const fetchImpl = deps.fetch || globalThis.fetch;
  const now = deps.now || Date.now;
  const retryDelays = deps.retryDelays || RETRY_DELAYS;
  const log = (level, msg, data) => { try { deps.log(level, 'chatgpt', msg, data); } catch { /* logging is best effort */ } };
  let loaded = false;
  let account = null;
  let tokens = null;
  let refreshing = null;
  let models = null;
  let pending = null;

  async function load() {
    if (loaded) return;
    account = (deps.storage && await deps.storage.get(ACCOUNT_KEY)) || null;
    try {
      const raw = deps.secrets ? await deps.secrets.get(TOKENS_KEY) : null;
      tokens = raw ? JSON.parse(raw) : null;
    } catch { tokens = null; }
    loaded = true;
  }

  async function saveAccount(next) {
    account = next;
    if (deps.storage) await deps.storage.set(ACCOUNT_KEY, next);
  }

  async function saveTokens(next) {
    tokens = next;
    if (!deps.secrets) return;
    if (next) await deps.secrets.set(TOKENS_KEY, JSON.stringify(next));
    else await deps.secrets.delete(TOKENS_KEY);
  }

  async function hostId() {
    let id = deps.storage ? await deps.storage.get(HOST_KEY) : null;
    if (typeof id !== 'string' || !id) {
      id = oauth.newHostId();
      if (deps.storage) await deps.storage.set(HOST_KEY, id);
    }
    return id;
  }

  function tokenRecord(res, prev) {
    const at = now();
    return {
      access_token: res.access_token,
      refresh_token: res.refresh_token || (prev && prev.refresh_token) || null,
      id_token: res.id_token || (prev && prev.id_token) || null,
      scopes: String(res.scope || (prev && prev.scopes && prev.scopes.join(' ')) || '').split(/\s+/).filter(Boolean),
      expires_at: at + (Number(res.expires_in) > 0 ? Number(res.expires_in) : 3600) * 1000,
      earliest_refresh_at: Number(res.earliest_refresh_at) > 0 ? Number(res.earliest_refresh_at) * 1000 : null,
      saved_at: at,
    };
  }

  const changed = () => { if (deps.onChange) deps.onChange('chatgpt'); };

  async function refresh() {
    if (!tokens || !tokens.refresh_token || !account || !account.clientId) {
      throw new AiError('AI_AUTH', t('Cần đăng nhập ChatGPT lại'));
    }
    try {
      const res = await oauth.refreshTokens(fetchImpl, { clientId: account.clientId, refreshToken: tokens.refresh_token });
      if (!res.access_token) throw Object.assign(new Error('no access token'), { status: 200 });
      await saveTokens(tokenRecord(res, tokens));
      log('info', t('Đã làm mới phiên ChatGPT'));
    } catch (err) {
      if (err instanceof AiError) throw err;
      if (DEAD_REFRESH.has(err.oauthCode)) {
        await saveTokens(null);
        log('warn', t('Phiên ChatGPT đã hết, cần đăng nhập lại'), { code: err.oauthCode, status: err.status });
        changed();
        throw new AiError('AI_AUTH', t('Phiên ChatGPT đã hết, cần đăng nhập lại'), { original: err.oauthCode });
      }
      if (err.oauthCode === 'invalid_client') {
        log('error', t('OpenAI không nhận mã ứng dụng đã đăng ký, cần đăng nhập lại'), { code: err.oauthCode });
        throw new AiError('AI_AUTH', t('Cần đăng nhập ChatGPT lại'), { original: 'invalid_client' });
      }
      log('warn', t('Không làm mới được phiên ChatGPT'), { status: err.status || null, code: err.oauthCode || null, error: String(err.message) });
      throw new AiError('AI_UNAVAILABLE', t('Tạm không kết nối được ChatGPT'), { original: err.oauthCode || String(err.message) });
    }
  }

  /** A valid access token, refreshed when it is close to expiry (or `force`); one refresh at a time. */
  async function accessToken(force = false) {
    await load();
    if (!tokens || !tokens.access_token) throw new AiError('AI_AUTH', t('Chưa đăng nhập ChatGPT'));
    const at = now();
    const due = tokens.expires_at - at < REFRESH_MARGIN_MS;
    const allowed = !tokens.earliest_refresh_at || at >= tokens.earliest_refresh_at;
    if ((force || due) && allowed) {
      if (!refreshing) refreshing = refresh().finally(() => { refreshing = null; });
      await refreshing;
    }
    return tokens.access_token;
  }

  function planUsageError() {
    if (account && account.planUsage === false) {
      return new AiError('AI_NOT_ELIGIBLE', t('Bạn chưa cho phép Deplao dùng gói ChatGPT, hãy đăng nhập lại và đồng ý'));
    }
    if (account && account.notEligibleAt) {
      return new AiError('AI_NOT_ELIGIBLE', t('Gói ChatGPT này chưa được OpenAI cho dùng trong ứng dụng khác (gói Free, Go hoặc chính sách của workspace)'));
    }
    return null;
  }

  async function listModels(force = false) {
    if (!force && models && now() - models.at < MODELS_TTL_MS) return models.list;
    let token = await accessToken();
    let res = await fetchImpl(MODELS_URL, { headers: { authorization: `Bearer ${token}`, accept: 'application/json' } });
    if (res.status === 401) {
      token = await accessToken(true);
      res = await fetchImpl(MODELS_URL, { headers: { authorization: `Bearer ${token}`, accept: 'application/json' } });
    }
    if (!res.ok) {
      let body = null;
      try { body = await res.json(); } catch { /* not JSON */ }
      throw mapChatGptError({ status: res.status, body, requestId: res.headers.get('x-request-id') });
    }
    const json = await res.json();
    const raw = Array.isArray(json && json.models) ? json.models : (Array.isArray(json && json.data) ? json.data : []);
    const list = raw
      .filter(m => m && (m.visibility === undefined || m.visibility === 'list'))
      .map(m => ({ value: String(m.slug || m.id || ''), label: String(m.display_name || m.slug || m.id || '') }))
      .filter(m => m.value);
    models = { at: now(), list };
    return list;
  }

  async function defaultModel() {
    const chosen = deps.settings().connections.chatgpt.model;
    if (chosen) return chosen;
    const list = await listModels();
    if (!list.length) throw new AiError('AI_UNAVAILABLE', t('Tài khoản ChatGPT này không có model nào dùng được'));
    return list[0].value;
  }

  /** One streamed Responses request. Errors carry `partial` when some text had already arrived. */
  async function streamOnce(body, signal, onEvent) {
    const token = await accessToken();
    let res;
    try {
      res = await fetchImpl(RESPONSES_URL, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'text/event-stream' },
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      if (signal && signal.aborted) throw new AiError('AI_TIMEOUT', t('ChatGPT trả lời quá lâu'));
      throw new AiError('AI_UNAVAILABLE', t('Mất kết nối tới ChatGPT'), { original: String(err && err.message) });
    }
    const requestId = res.headers.get('x-request-id') || null;
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let parsed = text;
      try { parsed = JSON.parse(text); } catch { /* plain text */ }
      throw Object.assign(mapChatGptError({ status: res.status, body: parsed, requestId }), { requestId });
    }

    const parser = new SseParser();
    const decoder = new TextDecoder();
    let text = '';
    let completed = null;
    const fail = err => { throw Object.assign(err, { partial: text.length > 0, requestId }); };
    const handle = ev => {
      const data = ev.data && typeof ev.data === 'object' ? ev.data : {};
      const type = data.type || ev.event;
      if (type === 'response.output_text.delta') {
        if (!text && typeof data.delta === 'string' && data.delta) onEvent({ type: 'first-token' });
        if (typeof data.delta === 'string') text += data.delta;
      } else if (type === 'response.completed') {
        completed = data.response || {};
      } else if (type === 'response.failed') {
        const e = data.response && data.response.error ? { error: data.response.error } : data;
        fail(mapChatGptError({ status: 0, body: e, requestId }));
      } else if (type === 'response.incomplete') {
        const reason = data.response && data.response.incomplete_details && data.response.incomplete_details.reason;
        // The same request would stop the same way (content filter, length): no retry.
        fail(Object.assign(new AiError('AI_UNAVAILABLE', t('ChatGPT dừng giữa chừng ({{reason}})', { reason: reason || t('không rõ lý do') }), { original: `incomplete: ${reason || ''}` }), { noRetry: true }));
      } else if (type === 'error') {
        fail(mapChatGptError({ status: 0, body: data.error ? data : { error: data }, requestId }));
      }
    };

    try {
      const reader = res.body.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        for (const ev of parser.feed(decoder.decode(value, { stream: true }))) handle(ev);
        if (completed) break;
      }
      for (const ev of parser.end()) handle(ev);
    } catch (err) {
      if (err instanceof AiError) throw err;
      if (signal && signal.aborted) fail(new AiError('AI_TIMEOUT', t('ChatGPT trả lời quá lâu')));
      fail(new AiError('AI_UNAVAILABLE', t('Kết nối ChatGPT bị ngắt giữa chừng'), { original: String(err && err.message) }));
    }
    if (!completed) fail(new AiError('AI_UNAVAILABLE', t('Kết nối ChatGPT bị ngắt giữa chừng'), { original: 'stream ended without response.completed' }));

    if (!text) {
      // Some streams only carry the text in the final response object.
      for (const item of completed.output || []) {
        for (const part of (item && item.content) || []) if (part && part.type === 'output_text' && typeof part.text === 'string') text += part.text;
      }
    }
    const usage = completed.usage || {};
    return {
      text: text.trim(),
      model: completed.model || body.model,
      usage: { input: Number(usage.input_tokens) || 0, output: Number(usage.output_tokens) || 0 },
      providerRequestId: requestId,
    };
  }

  return {
    id: 'chatgpt',
    label: 'ChatGPT',
    needsLogin: true,
    usageUrl: USAGE_URL,

    async status() {
      await load();
      const email = account && account.email ? account.email : null;
      if (pending) return { ready: false, account: email, message: t('Đang chờ đăng nhập trong trình duyệt') };
      if (!tokens || !tokens.access_token) return { ready: false, account: email, message: email ? t('Đã đăng xuất') : t('Chưa đăng nhập') };
      const blocked = planUsageError();
      if (blocked) return { ready: false, state: 'not-eligible', account: email, message: blocked.message };
      const plan = account && account.planType ? t(PLAN_LABELS[account.planType] || account.planType) : null;
      return { ready: true, account: email, plan, message: t('Sẵn sàng'), welcome: !account.welcomed };
    },

    async models() {
      await load();
      if (!tokens || !tokens.access_token || planUsageError()) return [];
      try { return await listModels(); } catch (err) {
        log('warn', t('Không lấy được danh sách model ChatGPT'), { code: err.code, original: err.original });
        return [];
      }
    },

    /** Starts a sign-in: returns the URL the page opens in the browser; the result arrives on the loopback listener. */
    async login() {
      await load();
      if (pending) pending.close();
      const server = await oauth.startCallbackServer();
      pending = server;
      const state = oauth.random(24);
      const nonce = oauth.random(24);
      const { verifier, challenge } = oauth.pkce();
      const savedClient = account && account.clientId ? account.clientId : '';
      // Asked again for consent only when the user declined plan usage before.
      const consent = !!(account && account.planUsage === false);
      const url = oauth.authorizeUrl({ clientId: savedClient, hostId: await hostId(), redirectUri: server.redirectUri, state, nonce, challenge, consent });
      log('info', savedClient ? t('Mở trình duyệt để đăng nhập ChatGPT lại') : t('Mở trình duyệt để đăng ký và đăng nhập ChatGPT'));

      server.wait()
        .then(cb => finishLogin(cb, { state, nonce, verifier, savedClient, redirectUri: server.redirectUri }))
        .catch(err => {
          const reason = err && err.message === 'timeout' ? t('quá 5 phút chưa xong') : err && err.message === 'closed' ? t('đã huỷ') : String(err && err.message);
          log('warn', t('Đăng nhập ChatGPT không xong: {{reason}}', { reason }));
        })
        .finally(() => {
          server.close();
          if (pending === server) pending = null;
          changed();
        });
      return { authUrl: url, message: t('Hoàn tất đăng nhập trong trình duyệt vừa mở') };
    },

    async logout() {
      await load();
      if (pending) { pending.close(); pending = null; }
      let message = null;
      if (tokens && tokens.refresh_token && account && account.clientId) {
        try {
          await oauth.revoke(fetchImpl, { clientId: account.clientId, refreshToken: tokens.refresh_token });
          log('info', t('Đã thu hồi phiên ChatGPT'));
        } catch (err) {
          log('warn', t('OpenAI chưa xác nhận thu hồi phiên'), { status: err.status || null, error: String(err.message) });
          message = t('Đã đăng xuất trên máy này nhưng OpenAI chưa xác nhận thu hồi. Có thể ngắt kết nối Deplao trong cài đặt ChatGPT.');
        }
      }
      await saveTokens(null);
      models = null;
      log('info', t('Đã đăng xuất ChatGPT'));
      return { done: true, message };
    },

    /** "Kiểm tra lại": forget the not-eligible mark so the next turn asks OpenAI again. */
    async check() {
      await load();
      if (account && account.notEligibleAt) await saveAccount({ ...account, notEligibleAt: null });
      models = null;
    },

    async welcomed() {
      await load();
      if (account) await saveAccount({ ...account, welcomed: true });
    },

    async run({ request, signal, onEvent }) {
      await load();
      const blocked = planUsageError();
      if (blocked) throw blocked;
      const model = request.model || await defaultModel();
      const { instructions, input } = toChatGPT(request.messages, { maxTokens: request.maxTokens });
      if (!input.length) throw new AiError('AI_BAD_REQUEST', t('Không có tin nhắn để gửi'));
      const body = { model, input, store: false, stream: true };
      if (instructions) body.instructions = instructions;

      let authRetried = false;
      for (let attempt = 0; ; attempt++) {
        try {
          return await streamOnce(body, signal, onEvent);
        } catch (err) {
          if (err.code === 'AI_AUTH' && !authRetried && !err.partial && tokens && tokens.refresh_token) {
            // The access token may have been revoked or expired early: one refresh, one more try.
            authRetried = true;
            await accessToken(true);
            continue;
          }
          if (err.code === 'AI_NOT_ELIGIBLE' && /user_not_eligible/.test(err.original || '')) {
            await saveAccount({ ...(account || {}), notEligibleAt: now() });
            changed();
          }
          if (isTransient(err) && !err.partial && attempt < retryDelays.length) {
            onEvent({ type: 'step', text: t('ChatGPT tạm lỗi, thử lại sau {{s}} giây', { s: Math.round(retryDelays[attempt] / 1000) }) });
            await sleep(retryDelays[attempt], signal);
            continue;
          }
          throw err;
        }
      }
    },
  };

  /** Callback → code exchange → ID token check → saved account and tokens. */
  async function finishLogin(cb, attempt) {
    if (cb.state !== attempt.state) throw new Error(t('mã state không khớp'));
    if (cb.error) {
      if (cb.error === 'access_denied') {
        log('info', t('Bạn đã không cho phép Deplao dùng gói ChatGPT'));
        if (account) await saveAccount({ ...account, planUsage: false });
        return;
      }
      throw new Error(`${cb.error} ${cb.errorDescription || ''}`.trim());
    }
    const clientId = attempt.savedClient || cb.clientId;
    if (!clientId) throw new Error(t('OpenAI không trả mã ứng dụng, đăng ký chưa xong'));
    if (attempt.savedClient && cb.clientId && cb.clientId !== attempt.savedClient) throw new Error(t('OpenAI trả mã ứng dụng khác với mã đã lưu'));
    const res = await oauth.exchangeCode(fetchImpl, { clientId, code: cb.code, verifier: attempt.verifier, redirectUri: attempt.redirectUri })
      .catch(err => { throw new Error(t('Đổi mã đăng nhập thất bại ({{code}})', { code: err.oauthCode || err.status || err.message })); });
    if (!res.access_token || !res.id_token) throw new Error(t('OpenAI không trả đủ thông tin đăng nhập'));
    let claims;
    try {
      claims = await oauth.verifyIdToken(fetchImpl, { idToken: res.id_token, clientId, nonce: attempt.nonce, now: now() });
    } catch (err) {
      throw new Error(t('ID token không hợp lệ ({{reason}})', { reason: err.message }));
    }
    if (attempt.savedClient && account && account.subject && account.subject !== claims.sub) {
      throw new Error(t('Bạn vừa đăng nhập một tài khoản ChatGPT khác. Đăng xuất trước rồi đăng nhập tài khoản mới.'));
    }
    const record = tokenRecord(res, null);
    const planUsage = record.scopes.includes(oauth.PLAN_SCOPE);
    const same = account && account.subject === claims.sub;
    await saveAccount({
      clientId,
      email: typeof claims.email === 'string' ? claims.email : null,
      subject: claims.sub,
      planType: oauth.planTypeOf(claims),
      planUsage,
      notEligibleAt: null,
      welcomed: !!(same && account.welcomed),
      signedInAt: now(),
    });
    await saveTokens(record);
    models = null;
    if (planUsage) log('info', t('Đã đăng nhập ChatGPT'), { email: claims.email ? '(có)' : '(không)' });
    else log('warn', t('Đã đăng nhập ChatGPT nhưng chưa cho phép dùng gói'));
  }
}

module.exports = { createChatGpt, RESPONSES_URL, MODELS_URL };
