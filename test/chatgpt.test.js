'use strict';
/**
 * ChatGPT plan usage without network: a scripted fetch answers OpenAI's endpoints (token, discovery, JWKS, models,
 * responses as SSE). ID tokens are signed with a key made here and served as the JWKS.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { SseParser } = require('../backend/lib/chatgpt/sse');
const { mapChatGptError } = require('../backend/lib/chatgpt/errors');
const oauth = require('../backend/lib/chatgpt/oauth');
const { createChatGpt, RESPONSES_URL, MODELS_URL } = require('../backend/lib/providers/chatgpt');
const { normalize } = require('../backend/lib/settings');
const { fakeDeplao } = require('./helpers/fakes');

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const JWK = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };

function idToken(claims, key = privateKey, kid = 'k1') {
  const enc = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const head = enc({ alg: 'RS256', typ: 'JWT', kid });
  const body = enc({ iss: 'https://auth.openai.com', exp: Math.floor(Date.now() / 1000) + 3600, ...claims });
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${head}.${body}`), key).toString('base64url');
  return `${head}.${body}.${sig}`;
}

function sse(events) {
  return events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
}

/** A Response whose body arrives in small pieces, to exercise split lines. */
function streamed(text, { status = 200, headers = {} } = {}) {
  const bytes = new TextEncoder().encode(text);
  let i = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (i >= bytes.length) { controller.close(); return; }
      controller.enqueue(bytes.slice(i, i + 37));
      i += 37;
    },
  });
  return new Response(body, { status, headers: { 'content-type': 'text/event-stream', ...headers } });
}

const json = (obj, status = 200, headers = {}) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', ...headers } });

/** fetch stand-in: routes by URL; `responses` is a queue of Response factories for POST /v1/responses. */
function fakeOpenAI() {
  const calls = [];
  const state = { responses: [], tokenAnswers: [], models: { models: [{ slug: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', visibility: 'list' }, { slug: 'hidden', visibility: 'hide' }] } };
  async function fetchImpl(url, init = {}) {
    const u = String(url);
    const body = init.body;
    calls.push({ url: u, method: init.method || 'GET', headers: init.headers || {}, body: typeof body === 'string' ? body : null });
    if (u === oauth.DISCOVERY_URL) return json({ issuer: 'https://auth.openai.com', jwks_uri: 'https://auth.openai.com/jwks', revocation_endpoint: 'https://auth.openai.com/revoke' });
    if (u === 'https://auth.openai.com/jwks') return json({ keys: [JWK] });
    if (u === 'https://auth.openai.com/revoke') return new Response('', { status: 200 });
    if (u === oauth.TOKEN_URL) {
      const next = state.tokenAnswers.shift();
      return typeof next === 'function' ? next(new URLSearchParams(body)) : json({ error: 'no scripted answer' }, 500);
    }
    if (u === MODELS_URL) return json(state.models);
    if (u === RESPONSES_URL) {
      const next = state.responses.shift();
      return next ? next(JSON.parse(body)) : json({ error: { code: 'server_error' } }, 500);
    }
    throw new Error(`unexpected fetch ${u}`);
  }
  return { fetchImpl, calls, state };
}

const OK_STREAM = sse([
  { type: 'response.created', response: { id: 'resp_1' } },
  { type: 'response.output_text.delta', delta: 'Dạ shop ' },
  { type: 'response.output_text.delta', delta: 'còn hàng ạ.' },
  { type: 'response.completed', response: { id: 'resp_1', model: 'gpt-6.2-sol', usage: { input_tokens: 120, output_tokens: 9 } } },
]);

async function signedInProvider(opts = {}) {
  oauth.resetDiscoveryCache();
  const deplao = fakeDeplao();
  const openai = fakeOpenAI();
  const now = opts.now || (() => Date.now());
  await deplao.storage.set('chatgpt.account', { clientId: 'oaiapp_1', email: 'chu@shop.vn', subject: 'sub-1', planUsage: true, planType: 'plus', welcomed: true });
  await deplao.storage.set('chatgpt.hostId', 'urn:uuid:11111111-1111-4111-8111-111111111111');
  await deplao.secrets.set('chatgpt.tokens', JSON.stringify({
    access_token: 'at-1', refresh_token: 'rt-1', id_token: 'id-1', scopes: ['chatgpt.tokens.use.direct'],
    expires_at: opts.expiresAt !== undefined ? opts.expiresAt : now() + 3600_000, saved_at: now(),
  }));
  const settings = normalize({});
  const logs = [];
  const provider = createChatGpt({
    settings: () => settings, log: (...a) => logs.push(a), secrets: deplao.secrets, storage: deplao.storage, now, fetch: openai.fetchImpl, retryDelays: [5, 10],
  });
  return { provider, deplao, openai, logs };
}

const request = { messages: [{ role: 'system', content: 'Bạn bán hàng.' }, { role: 'user', content: 'Còn hàng không?' }], maxTokens: 200 };
const run = (provider, req = request, events = []) => provider.run({ request: req, signal: new AbortController().signal, onEvent: e => events.push(e) });

test('SseParser: events split across chunks, comments and [DONE] dropped', () => {
  const p = new SseParser();
  const out = [
    ...p.feed(': keep-alive\n\nevent: response.output_text.delta\ndata: {"type":"response.output_text.delta","del'),
    ...p.feed('ta":"Xin"}\r\n\r\ndata: [DONE]\n\n'),
    ...p.feed('event: x\ndata: {"type":"response.completed"}'),
    ...p.end(),
  ];
  assert.deepEqual(out.map(e => e.event), ['response.output_text.delta', 'x']);
  assert.equal(out[0].data.delta, 'Xin');
});

test('error table: every documented code lands on the right Deplao code', () => {
  const cases = [
    [{ status: 403, body: { error: { code: 'subscription_sharing_user_not_eligible' } } }, 'AI_NOT_ELIGIBLE'],
    [{ status: 429, body: { error: { code: 'subscription_sharing_usage_limit_exceeded' } } }, 'AI_LIMIT'],
    [{ status: 0, body: { error: { code: 'subscription_sharing_usage_limit_exceeded' } } }, 'AI_LIMIT'],
    [{ status: 503, body: { error: { code: 'subscription_sharing_usage_unavailable' } } }, 'AI_UNAVAILABLE'],
    [{ status: 503, body: { error: { code: 'subscription_sharing_user_unavailable' } } }, 'AI_UNAVAILABLE'],
    [{ status: 400, body: { error: { code: 'subscription_sharing_unsupported_capability', param: 'temperature' } } }, 'AI_BAD_REQUEST'],
    [{ status: 403, body: { error: { code: 'subscription_sharing_route_not_supported' } } }, 'AI_UNAVAILABLE'],
    [{ status: 401, body: { error: { code: 'subscription_sharing_invalid_user' } } }, 'AI_AUTH'],
    [{ status: 403, body: { error: { code: 'chatpass_v2_scope_not_authorized' } } }, 'AI_AUTH'],
    [{ status: 401, body: { detail: 'Unauthorized' } }, 'AI_AUTH'],
    [{ status: 403, body: { detail: 'region' } }, 'AI_NOT_ELIGIBLE'],
    [{ status: 503, body: { detail: 'Direct routing unavailable' } }, 'AI_UNAVAILABLE'],
    [{ status: 500, body: 'oops' }, 'AI_UNAVAILABLE'],
  ];
  for (const [input, code] of cases) assert.equal(mapChatGptError(input).code, code, JSON.stringify(input));
  const limit = mapChatGptError(cases[1][0]);
  assert.equal(limit.retryAfterMs, 15 * 60_000);
  assert.match(mapChatGptError(cases[5][0]).message, /temperature/);
  assert.match(mapChatGptError({ status: 429, body: { error: { code: 'subscription_sharing_usage_limit_exceeded' } }, requestId: 'req_9' }).original, /req_9/);
});

test('a turn streams through response.completed with store false and no unsupported fields', async () => {
  const { provider, openai } = await signedInProvider();
  openai.state.responses.push(() => streamed(OK_STREAM, { headers: { 'x-request-id': 'req_1' } }));
  const events = [];
  const out = await run(provider, request, events);
  assert.deepEqual(out, { text: 'Dạ shop còn hàng ạ.', model: 'gpt-6.2-sol', usage: { input: 120, output: 9 }, providerRequestId: 'req_1' });
  assert.deepEqual(events.map(e => e.type), ['first-token']);
  const sent = JSON.parse(openai.calls.find(c => c.url === RESPONSES_URL).body);
  assert.equal(sent.model, 'gpt-6.2-sol', 'first listed model when none is chosen');
  assert.equal(sent.store, false);
  assert.equal(sent.stream, true);
  assert.match(sent.instructions, /Bạn bán hàng\.\n\nTrả lời tối đa khoảng 140 từ\./);
  for (const k of ['temperature', 'max_output_tokens', 'previous_response_id', 'metadata', 'user']) assert.ok(!(k in sent), k);
  assert.ok(!sent.input.some(i => i.role === 'system'));
  assert.equal(openai.calls.find(c => c.url === RESPONSES_URL).headers.authorization, 'Bearer at-1');
});

test('a usage limit in the middle of the stream is AI_LIMIT, never a success', async () => {
  const { provider, openai } = await signedInProvider();
  openai.state.responses.push(() => streamed(sse([
    { type: 'response.output_text.delta', delta: 'Dạ' },
    { type: 'response.failed', response: { error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'limit' } } },
  ])));
  await assert.rejects(run(provider), err => err.code === 'AI_LIMIT' && err.partial === true && err.retryAfterMs === 900_000);
});

test('a stream that stops without response.completed fails; an incomplete response fails', async () => {
  const { provider, openai } = await signedInProvider();
  openai.state.responses.push(() => streamed(sse([{ type: 'response.output_text.delta', delta: 'Dạ' }])));
  await assert.rejects(run(provider), err => err.code === 'AI_UNAVAILABLE' && err.partial === true);
  openai.state.responses.push(() => streamed(sse([{ type: 'response.incomplete', response: { incomplete_details: { reason: 'content_filter' } } }])));
  await assert.rejects(run(provider), err => err.code === 'AI_UNAVAILABLE' && /content_filter/.test(err.message));
});

test('temporary failures are retried twice, then reported', async () => {
  const { provider, openai } = await signedInProvider();
  const busy = () => json({ error: { code: 'subscription_sharing_usage_unavailable' } }, 503);
  openai.state.responses.push(busy, busy, () => streamed(OK_STREAM));
  const events = [];
  assert.equal((await run(provider, request, events)).text, 'Dạ shop còn hàng ạ.');
  assert.equal(events.filter(e => e.type === 'step').length, 2);
  openai.state.responses.push(busy, busy, busy);
  await assert.rejects(run(provider), err => err.code === 'AI_UNAVAILABLE');
});

test('not eligible (Free / Go): reported once, later turns refused without calling OpenAI until "Kiểm tra lại"', async () => {
  const { provider, openai, deplao } = await signedInProvider();
  openai.state.responses.push(() => json({ error: { code: 'subscription_sharing_user_not_eligible' } }, 403));
  await assert.rejects(run(provider), err => err.code === 'AI_NOT_ELIGIBLE');
  const before = openai.calls.filter(c => c.url === RESPONSES_URL).length;
  await assert.rejects(run(provider), err => err.code === 'AI_NOT_ELIGIBLE');
  assert.equal(openai.calls.filter(c => c.url === RESPONSES_URL).length, before);
  const status = await provider.status();
  assert.deepEqual([status.ready, status.state], [false, 'not-eligible']);
  await provider.check();
  assert.equal((await deplao.storage.get('chatgpt.account')).notEligibleAt, null);
});

test('an access token close to expiry is refreshed once for two turns; the rotated refresh token is saved', async () => {
  let t0 = Date.now();
  const { provider, openai, deplao } = await signedInProvider({ now: () => t0, expiresAt: t0 + 60_000 });
  let refreshes = 0;
  openai.state.tokenAnswers.push(async form => {
    refreshes++;
    assert.equal(form.get('grant_type'), 'refresh_token');
    assert.equal(form.get('client_id'), 'oaiapp_1');
    assert.equal(form.get('refresh_token'), 'rt-1');
    assert.equal(form.get('resource'), 'https://api.openai.com/v1');
    assert.equal(form.get('scope'), null);
    await new Promise(r => setTimeout(r, 20));
    return json({ access_token: 'at-2', refresh_token: 'rt-2', expires_in: 3600, scope: 'chatgpt.tokens.use.direct openid' });
  });
  openai.state.responses.push(() => streamed(OK_STREAM), () => streamed(OK_STREAM));
  await Promise.all([run(provider), run(provider)]);
  assert.equal(refreshes, 1);
  const saved = JSON.parse(await deplao.secrets.get('chatgpt.tokens'));
  assert.deepEqual([saved.access_token, saved.refresh_token], ['at-2', 'rt-2']);
  assert.ok(openai.calls.filter(c => c.url === RESPONSES_URL).every(c => c.headers.authorization === 'Bearer at-2'));
});

test('a dead refresh token clears the session and asks for a new sign-in', async () => {
  const { provider, openai, deplao } = await signedInProvider({ expiresAt: Date.now() - 1000 });
  openai.state.tokenAnswers.push(() => json({ error: 'invalid_grant' }, 400));
  await assert.rejects(run(provider), err => err.code === 'AI_AUTH');
  assert.equal(await deplao.secrets.get('chatgpt.tokens'), null);
  assert.equal((await provider.status()).ready, false);
});

test('a 401 during a turn refreshes the token and tries once more', async () => {
  const { provider, openai } = await signedInProvider();
  openai.state.tokenAnswers.push(() => json({ access_token: 'at-3', refresh_token: 'rt-3', expires_in: 3600 }));
  openai.state.responses.push(() => json({ detail: 'Unauthorized' }, 401), () => streamed(OK_STREAM));
  assert.equal((await run(provider)).text, 'Dạ shop còn hàng ạ.');
});

test('models: only list-visible models, server order kept', async () => {
  const { provider } = await signedInProvider();
  assert.deepEqual(await provider.models(), [{ value: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' }]);
});

test('first sign-in: dynamic registration URL, callback, code exchange, ID token check, saved credentials', async () => {
  oauth.resetDiscoveryCache();
  const deplao = fakeDeplao();
  const openai = fakeOpenAI();
  const settings = normalize({});
  const changes = [];
  const provider = createChatGpt({ settings: () => settings, log() {}, secrets: deplao.secrets, storage: deplao.storage, fetch: openai.fetchImpl, onChange: id => changes.push(id) });
  const { authUrl } = await provider.login();
  const url = new URL(authUrl);
  assert.equal(url.origin + url.pathname, oauth.AUTHORIZE_URL);
  const q = Object.fromEntries(url.searchParams.entries());
  assert.equal(q.client_id, 'dynamic_agent_client');
  assert.equal(q.agent_name_hint, 'Deplao');
  assert.match(q.ext_agent_host_id, /^urn:uuid:[0-9a-f-]{36}$/);
  assert.equal(q.scope, 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct');
  assert.equal(q.resource, 'https://api.openai.com/v1');
  assert.equal(q.code_challenge_method, 'S256');
  assert.match(q.redirect_uri, /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
  assert.ok(!('id_token_hint' in q) && !('login_hint' in q));
  assert.equal((await provider.status()).message, 'Đang chờ đăng nhập trong trình duyệt');

  openai.state.tokenAnswers.push(form => {
    assert.equal(form.get('client_id'), 'oaiapp_new');
    assert.equal(form.get('code'), 'code-1');
    assert.equal(form.get('redirect_uri'), q.redirect_uri);
    assert.ok(form.get('code_verifier'));
    return json({
      access_token: 'at-new', refresh_token: 'rt-new', expires_in: 3600, token_type: 'Bearer',
      scope: 'chatgpt.tokens.use.direct email offline_access openid profile resource.invoke',
      id_token: idToken({ aud: 'oaiapp_new', sub: 'sub-9', email: 'chu@shop.vn', nonce: q.nonce }),
    });
  });
  const page = await fetch(`${q.redirect_uri}?code=code-1&state=${encodeURIComponent(q.state)}&client_id=oaiapp_new&scope=chatgpt.tokens.use.direct`);
  assert.equal(page.status, 200);
  for (let i = 0; i < 50 && !(await deplao.secrets.get('chatgpt.tokens')); i++) await new Promise(r => setTimeout(r, 10));
  const account = await deplao.storage.get('chatgpt.account');
  assert.deepEqual([account.clientId, account.email, account.subject, account.planUsage], ['oaiapp_new', 'chu@shop.vn', 'sub-9', true]);
  assert.equal(JSON.parse(await deplao.secrets.get('chatgpt.tokens')).access_token, 'at-new');
  assert.equal(JSON.stringify(await deplao.storage.get('chatgpt.account')).includes('at-new'), false, 'tokens only in secrets');
  const status = await provider.status();
  assert.deepEqual([status.ready, status.welcome], [true, true]);
  assert.ok(changes.length >= 1);

  // Returning sign-in: the saved client id, no agent name; the same host id.
  const again = new URL((await provider.login()).authUrl).searchParams;
  assert.equal(again.get('client_id'), 'oaiapp_new');
  assert.equal(again.get('agent_name_hint'), null);
  assert.equal(again.get('ext_agent_host_id'), q.ext_agent_host_id);
  await provider.logout();
});

test('a callback with the wrong state or a forged ID token saves nothing', async () => {
  oauth.resetDiscoveryCache();
  const deplao = fakeDeplao();
  const openai = fakeOpenAI();
  const provider = createChatGpt({ settings: () => normalize({}), log() {}, secrets: deplao.secrets, storage: deplao.storage, fetch: openai.fetchImpl });
  let q = Object.fromEntries(new URL((await provider.login()).authUrl).searchParams.entries());
  await fetch(`${q.redirect_uri}?code=c&state=wrong&client_id=oaiapp_x`);
  await new Promise(r => setTimeout(r, 50));
  assert.equal(await deplao.secrets.get('chatgpt.tokens'), null);

  const { privateKey: other } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  q = Object.fromEntries(new URL((await provider.login()).authUrl).searchParams.entries());
  openai.state.tokenAnswers.push(() => json({ access_token: 'a', refresh_token: 'r', expires_in: 3600, scope: 'chatgpt.tokens.use.direct', id_token: idToken({ aud: 'oaiapp_x', sub: 's', nonce: q.nonce }, other) }));
  await fetch(`${q.redirect_uri}?code=c&state=${encodeURIComponent(q.state)}&client_id=oaiapp_x`);
  await new Promise(r => setTimeout(r, 100));
  assert.equal(await deplao.secrets.get('chatgpt.tokens'), null);
});

test('declined plan usage keeps the sign-in off and the next sign-in asks for consent', async () => {
  oauth.resetDiscoveryCache();
  const deplao = fakeDeplao();
  const openai = fakeOpenAI();
  const provider = createChatGpt({ settings: () => normalize({}), log() {}, secrets: deplao.secrets, storage: deplao.storage, fetch: openai.fetchImpl });
  const q = Object.fromEntries(new URL((await provider.login()).authUrl).searchParams.entries());
  openai.state.tokenAnswers.push(() => json({ access_token: 'a', refresh_token: 'r', expires_in: 3600, scope: 'openid email profile', id_token: idToken({ aud: 'oaiapp_y', sub: 's', nonce: q.nonce }) }));
  await fetch(`${q.redirect_uri}?code=c&state=${encodeURIComponent(q.state)}&client_id=oaiapp_y`);
  for (let i = 0; i < 50 && !(await deplao.storage.get('chatgpt.account')); i++) await new Promise(r => setTimeout(r, 10));
  await new Promise(r => setTimeout(r, 30));
  const status = await provider.status();
  assert.deepEqual([status.ready, status.state], [false, 'not-eligible']);
  await assert.rejects(run(provider), err => err.code === 'AI_NOT_ELIGIBLE');
  assert.equal(new URL((await provider.login()).authUrl).searchParams.get('prompt'), 'consent');
  await provider.logout();
});

test('sign-out revokes the refresh token with the issued client id, then forgets the tokens', async () => {
  const { provider, openai, deplao } = await signedInProvider();
  await provider.logout();
  const revoke = openai.calls.find(c => c.url === 'https://auth.openai.com/revoke');
  const form = new URLSearchParams(revoke.body);
  assert.deepEqual([form.get('token'), form.get('token_type_hint'), form.get('client_id')], ['rt-1', 'refresh_token', 'oaiapp_1']);
  assert.equal(await deplao.secrets.get('chatgpt.tokens'), null);
  assert.equal((await deplao.storage.get('chatgpt.account')).clientId, 'oaiapp_1', 'the registration is kept for the next sign-in');
});

test('verifyIdToken refuses a wrong audience, nonce or an expired token', async () => {
  oauth.resetDiscoveryCache();
  const { fetchImpl } = fakeOpenAI();
  const ok = idToken({ aud: 'c1', sub: 's', nonce: 'n' });
  assert.equal((await oauth.verifyIdToken(fetchImpl, { idToken: ok, clientId: 'c1', nonce: 'n' })).sub, 's');
  await assert.rejects(oauth.verifyIdToken(fetchImpl, { idToken: ok, clientId: 'c2', nonce: 'n' }), /audience/);
  await assert.rejects(oauth.verifyIdToken(fetchImpl, { idToken: ok, clientId: 'c1', nonce: 'x' }), /nonce/);
  const old = idToken({ aud: 'c1', sub: 's', exp: Math.floor(Date.now() / 1000) - 3600 });
  await assert.rejects(oauth.verifyIdToken(fetchImpl, { idToken: old, clientId: 'c1' }), /expired/);
});
