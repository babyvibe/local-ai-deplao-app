'use strict';
/**
 * "Sign in with ChatGPT" for an open-source, locally run app with ChatGPT plan usage
 * (developers.openai.com/siwc/token-sharing-open-source/sign-in):
 *  - first registration with client_id=dynamic_agent_client + agent_name_hint "Deplao"; the callback returns the issued
 *    client id (oaiapp_...) that every later sign-in, refresh and revocation uses;
 *  - loopback redirect http://127.0.0.1:<port>/auth/callback, PKCE S256, fresh state and nonce per attempt;
 *  - a stable ext_agent_host_id per machine (urn:uuid:...);
 *  - the ID token is checked against OpenAI's JWKS (issuer, audience, expiry, nonce) before anything is saved.
 * Tokens never appear in URLs or logs; the caller stores them with deplao.secrets.
 */
const crypto = require('node:crypto');
const http = require('node:http');
const { t } = require('../t');

const AUTH_BASE = 'https://auth.openai.com';
const AUTHORIZE_URL = `${AUTH_BASE}/api/accounts/authorize`;
const TOKEN_URL = `${AUTH_BASE}/api/accounts/oauth/token`;
const DISCOVERY_URL = `${AUTH_BASE}/.well-known/openid-configuration`;
const ISSUER = AUTH_BASE;
const RESOURCE = 'https://api.openai.com/v1';
const SCOPES = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const PLAN_SCOPE = 'chatgpt.tokens.use.direct';
const DYNAMIC_CLIENT = 'dynamic_agent_client';
/** The app's real name, the same on every install (OpenAI: agent_name_hint). */
const AGENT_NAME = 'Deplao';
const CALLBACK_PATH = '/auth/callback';
const LOGIN_TIMEOUT_MS = 5 * 60_000;
const CLOCK_SKEW_S = 120;

const b64url = buf => Buffer.from(buf).toString('base64url');
const random = (bytes = 32) => b64url(crypto.randomBytes(bytes));

function pkce() {
  const verifier = random(32);
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

function newHostId() {
  return `urn:uuid:${crypto.randomUUID()}`;
}

/**
 * Authorization URL. Without a saved client id this is the first registration (dynamic client + agent name); with one,
 * a returning sign-in. `consent` asks again for permissions (after the user declined plan usage).
 */
function authorizeUrl({ clientId, hostId, redirectUri, state, nonce, challenge, consent = false }) {
  const params = new URLSearchParams();
  params.set('client_id', clientId || DYNAMIC_CLIENT);
  if (!clientId) params.set('agent_name_hint', AGENT_NAME);
  params.set('ext_agent_host_id', hostId);
  params.set('response_type', 'code');
  params.set('redirect_uri', redirectUri);
  params.set('scope', SCOPES);
  params.set('resource', RESOURCE);
  params.set('state', state);
  params.set('nonce', nonce);
  params.set('code_challenge_method', 'S256');
  params.set('code_challenge', challenge);
  if (consent) params.set('prompt', 'consent');
  return `${AUTHORIZE_URL}?${params.toString()}`;
}

function page(title, text) {
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  return `<!doctype html><html lang="vi"><head><meta charset="utf-8"><title>${esc(title)}</title></head>`
    + `<body style="font:16px system-ui,sans-serif;max-width:520px;margin:12vh auto;padding:0 20px;color:#18212b">`
    + `<h1 style="font-size:20px">${esc(title)}</h1><p>${esc(text)}</p></body></html>`;
}

/**
 * One-shot loopback listener on 127.0.0.1 (random free port). wait() resolves with the callback query; it rejects after
 * the timeout or close(). Only GET /auth/callback is answered.
 */
function startCallbackServer({ timeoutMs = LOGIN_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    let settle = null;
    let fail = null;
    const result = new Promise((res, rej) => { settle = res; fail = rej; });
    result.catch(() => {});
    let done = false;
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method !== 'GET' || url.pathname !== CALLBACK_PATH || done) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }
      done = true;
      const q = Object.fromEntries(url.searchParams.entries());
      const ok = !q.error && q.code;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(ok
        ? page(t('Đã nhận đăng nhập ChatGPT'), t('Quay lại Deplao để xem kết quả. Bạn có thể đóng tab này.'))
        : page(t('Chưa đăng nhập được ChatGPT'), t('Bạn đã huỷ hoặc chưa cho phép. Quay lại Deplao để thử lại.')));
      settle({
        code: q.code || '', state: q.state || '', clientId: q.client_id || '', scope: q.scope || '',
        error: q.error || '', errorDescription: q.error_description || '',
      });
      setImmediate(close);
    });
    const timer = setTimeout(() => { fail(new Error('timeout')); close(); }, timeoutMs);
    if (timer.unref) timer.unref();
    function close() {
      clearTimeout(timer);
      if (!done) fail(new Error('closed'));
      done = true;
      try { server.close(); } catch { /* already closed */ }
    }
    server.on('error', err => reject(err));
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ redirectUri: `http://127.0.0.1:${port}${CALLBACK_PATH}`, wait: () => result, close });
    });
  });
}

/** POST a form to the token endpoint; a non-2xx answer throws { status, body } as an Error. */
async function postForm(fetchImpl, url, fields) {
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(fields).toString(),
  });
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = { detail: text.slice(0, 300) }; }
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}`);
    err.status = res.status;
    err.body = body;
    err.oauthCode = body && typeof body.error === 'string' ? body.error : (body && body.error && body.error.code) || '';
    throw err;
  }
  return body || {};
}

function exchangeCode(fetchImpl, { clientId, code, verifier, redirectUri }) {
  return postForm(fetchImpl, TOKEN_URL, {
    grant_type: 'authorization_code', client_id: clientId, code, code_verifier: verifier, redirect_uri: redirectUri, resource: RESOURCE,
  });
}

/** Refresh: same issued client id, no scope (keeps the grant); the answer carries a NEW refresh token. */
function refreshTokens(fetchImpl, { clientId, refreshToken }) {
  return postForm(fetchImpl, TOKEN_URL, { grant_type: 'refresh_token', client_id: clientId, refresh_token: refreshToken, resource: RESOURCE });
}

let discoveryCache = null;

async function discovery(fetchImpl, now = Date.now()) {
  if (discoveryCache && now - discoveryCache.at < 3600_000) return discoveryCache.value;
  const res = await fetchImpl(DISCOVERY_URL, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`discovery HTTP ${res.status}`);
  const value = await res.json();
  discoveryCache = { at: now, value };
  return value;
}

async function revoke(fetchImpl, { clientId, refreshToken }) {
  const conf = await discovery(fetchImpl);
  if (!conf || !conf.revocation_endpoint) throw new Error('no revocation endpoint');
  const res = await fetchImpl(conf.revocation_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token: refreshToken, token_type_hint: 'refresh_token', client_id: clientId }).toString(),
  });
  if (!res.ok) throw Object.assign(new Error(`revoke HTTP ${res.status}`), { status: res.status });
}

function decodeJwt(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('malformed token');
  return {
    header: JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')),
    payload: JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')),
    signed: `${parts[0]}.${parts[1]}`,
    signature: Buffer.from(parts[2], 'base64url'),
  };
}

const ALGS = { RS256: 'RSA-SHA256', RS384: 'RSA-SHA384', RS512: 'RSA-SHA512' };

/**
 * Verifies the ID token: RS256 signature against the JWKS of OpenAI's discovery document, issuer, audience (the issued
 * client id), expiry and, on a sign-in, the nonce of this attempt. Returns the claims.
 */
async function verifyIdToken(fetchImpl, { idToken, clientId, nonce, now = Date.now() }) {
  const { header, payload, signed, signature } = decodeJwt(idToken);
  const alg = ALGS[header.alg];
  if (!alg) throw new Error(`unsupported alg ${header.alg}`);
  const conf = await discovery(fetchImpl, now);
  const res = await fetchImpl(conf.jwks_uri, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`jwks HTTP ${res.status}`);
  const { keys } = await res.json();
  const jwk = (keys || []).find(k => k.kid === header.kid) || (!header.kid && keys && keys.length === 1 ? keys[0] : null);
  if (!jwk) throw new Error('signing key not found');
  const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  if (!crypto.verify(alg, Buffer.from(signed), key, signature)) throw new Error('bad signature');
  const iss = conf.issuer || ISSUER;
  if (payload.iss !== iss) throw new Error('wrong issuer');
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(clientId)) throw new Error('wrong audience');
  const nowS = Math.floor(now / 1000);
  if (!Number.isFinite(payload.exp) || payload.exp + CLOCK_SKEW_S < nowS) throw new Error('expired');
  if (nonce !== undefined && payload.nonce !== nonce) throw new Error('wrong nonce');
  if (typeof payload.sub !== 'string' || !payload.sub) throw new Error('no subject');
  return payload;
}

/** "plus", "pro"... when the ID token says (claim layout not documented: read it if present, never rely on it). */
function planTypeOf(claims) {
  const auth = claims && claims['https://api.openai.com/auth'];
  const plan = auth && (auth.chatgpt_plan_type || auth.plan_type);
  return typeof plan === 'string' ? plan.toLowerCase().slice(0, 30) : null;
}

function resetDiscoveryCache() {
  discoveryCache = null;
}

module.exports = {
  AUTHORIZE_URL, TOKEN_URL, DISCOVERY_URL, RESOURCE, SCOPES, PLAN_SCOPE, DYNAMIC_CLIENT, AGENT_NAME, ISSUER,
  pkce, newHostId, random, authorizeUrl, startCallbackServer, exchangeCode, refreshTokens, revoke, verifyIdToken, decodeJwt,
  planTypeOf, discovery, resetDiscoveryCache,
};
