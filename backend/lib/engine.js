'use strict';
/**
 * Engine: ties the settings, the connections, the queue, the records, the stats, the technical log and the live
 * feed together. Deplao's aiProviders[id].complete and the page's commands both end up here.
 */
const { AiError, toAiError, codeLabel } = require('./errors');
const { EventFeed } = require('./events');
const { Scheduler } = require('./queue');
const { DayFiles, applyRetention, usage: diskUsage } = require('./store');
const { Stats } = require('./stats');
const settingsLib = require('./settings');
const turns = require('./turns');
const { scrubSecrets } = require('./privacy');
const { sentText } = require('./mapping');
const { t } = require('./t');
const { HOUR, DAY, dayKey, median, startOfDay, startOfHour, clockTime } = require('./util');
const { createChatGpt } = require('./providers/chatgpt');
const { createClaude } = require('./providers/claude');
const { createAntigravity } = require('./providers/antigravity');
const { createGiaLap } = require('./providers/giaLap');

const PLUGIN_ID = 'io.github.babyvibe.aitrenmay';
const STATUS_TTL_MS = 30_000;
const TODAY_MAX = 20_000;
const RETENTION_EVERY_MS = 6 * HOUR;
const STATS_FLUSH_MS = 10_000;
const LOG_LEVELS = ['debug', 'info', 'warn', 'error'];
const SHARED_FEATURES = new Set(['employee', 'api']);

const PROVIDER_NAMES = { chatgpt: 'ChatGPT', claude: 'Claude Code', antigravity: 'Google Antigravity', 'gia-lap': 'Giả lập' };

/** Name of a connection in the app's language ("Giả lập" is translated, the brand names stay). */
const providerName = id => t(PROVIDER_NAMES[id] || id);

class Engine {
  /**
   * @param {{ dataDir: string, deplao: any, clock?: any, providers?: Record<string, any>, timers?: boolean }} opts
   *   deplao = the SDK object (storage, secrets, ui.notify, call); providers replaces the real connections in tests.
   */
  constructor(opts) {
    this.dataDir = opts.dataDir;
    this.deplao = opts.deplao;
    this.clock = opts.clock || { now: () => Date.now(), setTimeout, clearTimeout };
    this.customProviders = opts.providers || null;
    this.useTimers = opts.timers !== false;
    this.timers = [];
    this.active = new Map();
    this.today = { day: '', items: [] };
    this.statusCache = new Map();
    this.lastError = new Map();
    this.cardState = new Map();
  }

  now() {
    return this.clock.now();
  }

  async init() {
    this.settings = settingsLib.normalize(await this.storageGet('settings'));
    this.requests = new DayFiles(this.dataDir, 'requests');
    this.contentFiles = new DayFiles(this.dataDir, 'content');
    this.logFiles = new DayFiles(this.dataDir, 'logs');
    this.stats = new Stats(this.dataDir);
    this.feed = new EventFeed();
    const deps = {
      settings: () => this.settings,
      log: (...a) => this.log(...a),
      secrets: this.deplao && this.deplao.secrets,
      storage: this.deplao && this.deplao.storage,
      dataDir: this.dataDir,
      now: () => this.now(),
      // A connection changed on its own (sign-in finished in the browser, session expired): refresh its card.
      onChange: pid => { this.statusCache.delete(pid); this.providerChanged(pid); },
      onQuota: pid => this.providerChanged(pid),
    };
    this.providers = this.customProviders || {
      chatgpt: createChatGpt(deps),
      claude: createClaude(deps),
      antigravity: createAntigravity(deps),
      'gia-lap': createGiaLap(deps),
    };
    this.scheduler = new Scheduler({
      clock: this.clock,
      capacity: pid => this.settings.advanced.concurrency[pid] || 1,
      caps: pid => this.settings.caps[pid] || { perHour: 0, perDay: 0 },
      runTimeoutMs: () => this.settings.advanced.runTimeoutSec * 1000,
      onState: pid => this.providerChanged(pid),
    });
    const now = this.now();
    for (const pid of Object.keys(this.providers)) {
      this.scheduler.seedUsage(pid, this.stats.turnsBetween(pid, startOfHour(now), now), this.stats.turnsBetween(pid, startOfDay(now), now));
    }
    this.loadToday(now);
    this.runRetention();
    if (this.useTimers) {
      this.every(RETENTION_EVERY_MS, () => this.runRetention());
      this.every(STATS_FLUSH_MS, () => this.flushStats());
    }
    this.log('info', 'app', t('Ứng dụng đã khởi động'));
  }

  every(ms, fn) {
    const id = setInterval(() => { try { fn(); } catch { /* next round */ } }, ms);
    if (id.unref) id.unref();
    this.timers.push(id);
  }

  async close() {
    for (const id of this.timers) clearInterval(id);
    this.timers = [];
    for (const provider of Object.values(this.providers || {})) if (typeof provider.close === 'function') provider.close();
    this.flushStats();
  }

  flushStats() {
    try { this.stats.flush(); } catch (err) { this.log('warn', 'stats', t('Không ghi được số liệu'), { error: String(err && err.message) }); }
  }

  runRetention() {
    try {
      this.flushStats();
      const removed = applyRetention(this.dataDir, { now: this.now(), days: this.settings.retentionDays });
      if (removed) {
        this.stats.reset();
        this.log('info', 'retention', t('Đã xoá {{n}} file log cũ', { n: removed }));
      }
    } catch (err) {
      this.log('warn', 'retention', t('Không dọn được log cũ'), { error: String(err && err.message) });
    }
  }

  async storageGet(key) {
    try { return this.deplao && this.deplao.storage ? await this.deplao.storage.get(key) : null; } catch { return null; }
  }

  async storageSet(key, value) {
    if (this.deplao && this.deplao.storage) await this.deplao.storage.set(key, value);
  }

  // ── Technical log ──────────────────────────────────────────────────────────

  log(level, area, msg, data) {
    const entry = { at: this.now(), level: LOG_LEVELS.includes(level) ? level : 'info', area: String(area || 'app').slice(0, 40), msg: String(msg || '').slice(0, 500) };
    if (data !== undefined) entry.data = scrubSecrets(data);
    try { this.logFiles.append(dayKey(entry.at), entry); } catch { /* disk full: the feed still shows it */ }
    if (this.feed) this.feed.push('log', entry, entry.at);
    return entry;
  }

  // ── Today's turns (overview numbers) ───────────────────────────────────────

  loadToday(now) {
    const day = dayKey(now);
    this.today = { day, items: this.requests.read(day).map(r => turns.summary(r)).slice(-TODAY_MAX) };
  }

  todayItems() {
    const day = dayKey(this.now());
    if (this.today.day !== day) this.today = { day, items: [] };
    return this.today.items;
  }

  // ── Turns ──────────────────────────────────────────────────────────────────

  /** aiProviders[providerId].complete: one Deplao request. */
  async complete(providerId, request) {
    const req = request && typeof request === 'object' ? request : {};
    return this.runTurn(providerId, this.withAssistant(req), 'deplao');
  }

  /**
   * Runs one turn through the queue and records it. Refusals (sharing off, connection off) are recorded too, so the
   * owner sees who asked. Resolves with { text, model, usage }; rejects with an AiError.
   */
  async runTurn(providerId, request, kind, hooks = {}) {
    const provider = this.providers[providerId];
    if (!provider) throw new AiError('AI_UNAVAILABLE', t('Không có kết nối {{id}}', { id: providerId }));
    const now = this.now();
    const turn = turns.createTurn({ providerId, request, kind, now, contentLevel: this.settings.contentLevel });
    if (hooks.onCreated) hooks.onCreated(turn.id);
    const conn = this.settings.connections[providerId];
    if (!turn.model && conn && conn.model) turn.model = conn.model;
    this.active.set(turn.id, turn);
    this.feed.push('turn', turns.summary(turn), now);
    let answer = null;

    try {
      if (kind === 'deplao' && SHARED_FEATURES.has(turn.origin.feature)) {
        // A plan whose terms are for one person only: the app's sharing setting does not reach it.
        if (provider.sharedUse === false) throw new AiError('AI_NOT_ELIGIBLE', t('{{name}} chỉ cho chủ gói dùng, nhân viên và phần mềm ngoài không dùng được', { name: providerName(providerId) }));
        if (!this.settings.shareWithOthers) throw new AiError('AI_NOT_ELIGIBLE', t('Chủ máy chưa cho nhân viên và phần mềm ngoài dùng kết nối này'));
      }
      if (!conn || !conn.enabled) {
        throw new AiError('AI_UNAVAILABLE', t('Kết nối {{name}} đang tắt trong ứng dụng Deplao Connect AI', { name: providerName(providerId) }));
      }
      const result = await this.scheduler.submit({
        providerId,
        priority: turn.priority,
        deadlineMs: Number.isFinite(request.deadlineMs) ? request.deadlineMs : undefined,
        onStart: at => {
          turn.status = 'running';
          turn.times.started = at;
          this.feed.push('turn', turns.summary(turn), at);
        },
        run: signal => provider.run({
          request: { ...request, model: turn.model },
          signal,
          onEvent: ev => this.onTurnEvent(turn, ev),
        }),
      });
      if (!result || typeof result.text !== 'string') throw new AiError('AI_UNAVAILABLE', t('Kết nối trả kết quả không hợp lệ'));
      turns.finishOk(turn, result, this.now());
      answer = result.text;
      this.lastError.delete(providerId);
      return { text: result.text, model: turn.answeredModel || undefined, usage: { input: turn.tokens.input, output: turn.tokens.output } };
    } catch (err) {
      const e = toAiError(err);
      turns.finishError(turn, e, this.now());
      if (e.code === 'AI_AUTH' || e.code === 'AI_NOT_ELIGIBLE') this.lastError.set(providerId, { code: e.code, message: e.message, at: this.now() });
      if (e.code !== 'AI_BAD_REQUEST') this.log(e.code === 'AI_TIMEOUT' || e.code === 'AI_LIMIT' ? 'warn' : 'error', providerId, e.message, { code: e.code, original: e.original, turn: turn.id });
      throw e;
    } finally {
      this.active.delete(turn.id);
      this.persist(turn, request, answer);
      this.feed.push('turn', turns.summary(turn), this.now());
      this.providerChanged(providerId);
    }
  }

  onTurnEvent(turn, ev) {
    if (!ev || typeof ev !== 'object') return;
    const at = this.now();
    if (ev.type === 'first-token' && !turn.times.firstToken) turn.times.firstToken = at;
    else if (ev.type === 'step' || ev.type === 'progress') turns.addStep(turn, at, ev.type, ev.text);
    else if (ev.type === 'session' && typeof ev.id === 'string') turn.sessionId = ev.id.slice(0, 100);
  }

  persist(turn, request, answer) {
    const day = dayKey(turn.times.received);
    try {
      this.requests.append(day, turns.toRecord(turn));
      // "Đầy đủ": the whole text goes to content/<day>.jsonl, which retention deletes after 3 days.
      if (turn.contentLevel === 'full') this.contentFiles.append(day, { id: turn.id, sent: sentText(request && request.messages), answer: answer || null });
    } catch (err) {
      this.log('error', 'records', t('Không ghi được lượt vào log'), { error: String(err && err.message) });
    }
    this.stats.add(turn);
    const items = this.todayItems();
    if (dayKey(turn.times.received) === this.today.day) {
      items.push(turns.summary(turn));
      if (items.length > TODAY_MAX) items.shift();
    }
  }

  /**
   * A support-group turn: recorded, queued, capped and counted like a Deplao turn, but the work is the CSKH runtime's
   * `work(signal, onEvent)`, which resolves { text, model, usage, sessionId, extra }. meta: providerId, question, model,
   * priority, deadlineMs, origin (feature 'group', groupId, groupName, senderName, assistantName...).
   */
  async runExternalTurn(meta, work) {
    const providerId = meta.providerId;
    if (!this.providers[providerId]) throw new AiError('AI_UNAVAILABLE', t('Không có kết nối {{id}}', { id: providerId }));
    const now = this.now();
    const request = {
      requestId: meta.requestId || null, model: meta.model || '', messages: [{ role: 'user', content: meta.question || '' }],
      origin: { ...(meta.origin || {}), feature: 'group' }, deadlineMs: meta.deadlineMs,
    };
    const turn = turns.createTurn({ providerId, request, kind: 'group', now, contentLevel: this.settings.contentLevel, priority: meta.priority });
    if (meta.onCreated) meta.onCreated(turn.id);
    this.active.set(turn.id, turn);
    this.feed.push('turn', turns.summary(turn), now);
    let answer = null;
    try {
      const conn = this.settings.connections[providerId];
      if (!conn || !conn.enabled) throw new AiError('AI_UNAVAILABLE', t('Kết nối {{name}} đang tắt trong ứng dụng Deplao Connect AI', { name: providerName(providerId) }));
      const result = await this.scheduler.submit({
        providerId,
        priority: turn.priority,
        deadlineMs: meta.deadlineMs,
        runTimeoutMs: meta.runTimeoutMs,
        onStart: at => { turn.status = 'running'; turn.times.started = at; this.feed.push('turn', turns.summary(turn), at); },
        run: signal => work(signal, ev => this.onTurnEvent(turn, ev), turn.id),
      });
      turns.finishOk(turn, result || { text: '' }, this.now());
      answer = result && result.text;
      return result;
    } catch (err) {
      const e = toAiError(err);
      if (err && err.extra) e.extra = err.extra;
      turns.finishError(turn, e, this.now());
      if (e.code !== 'AI_BAD_REQUEST') this.log(e.code === 'AI_TIMEOUT' || e.code === 'AI_LIMIT' ? 'warn' : 'error', providerId, e.message, { code: e.code, original: e.original, turn: turn.id });
      throw e;
    } finally {
      this.active.delete(turn.id);
      this.persist(turn, request, answer);
      this.feed.push('turn', turns.summary(turn), this.now());
      this.providerChanged(providerId);
    }
  }

  /**
   * "Thử nhanh": one question to one connection, recorded like any turn (source "Thử nhanh"). Returns the turn id at once;
   * the page follows the turn with the "turn" command.
   */
  tryNow(providerId, model, text) {
    let turnId = null;
    const request = {
      requestId: `local-${this.now()}`,
      model: model || '',
      messages: [{ role: 'user', content: text }],
      maxTokens: 800,
      origin: { feature: 'local' },
      deadlineMs: this.now() + 180_000,
    };
    this.runTurn(providerId, request, 'local', { onCreated: id => { turnId = id; } }).catch(() => { /* recorded on the turn */ });
    return { turnId };
  }

  /**
   * "Kiểm tra" next to an assistant's model: one tiny run with that model and effort, answered at once (not queued, not
   * recorded): whether the installed CLI and the plan take it, and which model really answered.
   */
  async checkModel(providerId, model, effort, work) {
    const provider = this.providers[providerId];
    if (!provider) return { ok: false, error: t('Không có kết nối này') };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 120_000);
    if (timer.unref) timer.unref();
    try {
      const res = await provider.run({
        request: { model, effort, work, maxTokens: 20, messages: [{ role: 'user', content: 'Trả lời đúng một chữ: OK' }] },
        signal: controller.signal,
        onEvent: () => {},
      });
      return { ok: true, model: (res && res.model) || model };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    } finally {
      clearTimeout(timer);
    }
  }

  // ── Deplao assistants of this app ──────────────────────────────────────────

  /** This app's assistants in Deplao (GET /ai/assistants shows an app only its own); null when Deplao cannot list them. */
  async ownAssistants() {
    try {
      const list = await this.deplao.call('listAiAssistants', {});
      return (Array.isArray(list) ? list : []).map(a => ({
        id: a.id,
        name: a.name,
        enabled: a.enabled !== false,
        ref: a.baseUrl || a.base_url || '',
        model: a.model || '',
        fallbackName: a.fallback_assistant_name || null,
      }));
    } catch (err) {
      this.log('warn', 'deplao', t('Không đọc được danh sách trợ lý của Deplao'), { error: String(err && err.message) });
      return null;
    }
  }

  /** State of the "Bắt đầu" screen: connections, sign-in, and the Deplao assistants already made on each. */
  async setupState() {
    const assistants = await this.ownAssistants();
    const out = [];
    for (const pid of Object.keys(this.providers)) {
      if (pid === 'gia-lap' && !this.settings.connections[pid].enabled) continue;
      const card = await this.card(pid);
      const ref = `plugin://${PLUGIN_ID}/${pid}`;
      out.push({
        id: pid,
        name: card.name,
        enabled: card.enabled,
        needsLogin: card.needsLogin,
        ready: card.state === 'ready',
        state: card.state,
        stateText: card.stateText,
        installUrl: card.installUrl,
        assistants: assistants ? assistants.filter(a => a.ref === ref) : null,
      });
    }
    const done = out.some(c => c.ready && c.assistants && c.assistants.length > 0);
    return { connections: out, assistantsKnown: assistants !== null, done };
  }

  /** Creates "<Connection> của tôi" in Deplao on this connection (platform plugin, no API key). */
  async createAssistant(providerId) {
    const name = t('{{name}} của tôi', { name: providerName(providerId) });
    const body = { name, platform: 'plugin', base_url: `plugin://${PLUGIN_ID}/${providerId}`, enabled: true };
    const model = this.settings.connections[providerId] && this.settings.connections[providerId].model;
    if (model) body.model = model;
    const created = await this.deplao.call('createAiAssistant', body);
    this.log('info', 'deplao', t('Đã tạo trợ lý {{name}} trong Deplao', { name }));
    return { id: created && created.id, name: (created && created.name) || name };
  }

  // ── Connections ────────────────────────────────────────────────────────────

  async providerStatus(providerId, { fresh = false } = {}) {
    const provider = this.providers[providerId];
    if (!provider) throw new AiError('AI_UNAVAILABLE', t('Không có kết nối {{id}}', { id: providerId }));
    const cached = this.statusCache.get(providerId);
    if (!fresh && cached && this.now() - cached.at < STATUS_TTL_MS) return cached.status;
    let status;
    try {
      status = (await provider.status()) || { ready: false };
    } catch (err) {
      status = { ready: false, message: String((err && err.message) || t('Lỗi không rõ')).slice(0, 300) };
    }
    this.statusCache.set(providerId, { at: this.now(), status });
    return status;
  }

  /** Status for Deplao (aiProviders[id].status): the connection's own state, plus pauses and the on / off switch. */
  async statusForDeplao(providerId) {
    const card = await this.card(providerId);
    return { ready: card.state === 'ready', account: card.account || undefined, plan: card.plan || undefined, message: card.stateText };
  }

  /**
   * Models of a connection, then this app's own assistants on it ("Trợ lý: Hỗ trợ khách hàng"): picking one in a Deplao
   * assistant makes Deplao's features answer with that assistant's rules (see runTurn).
   */
  async models(providerId) {
    const provider = this.providers[providerId];
    if (!provider) return [];
    let list = [];
    try { list = (await provider.models()) || []; } catch { list = []; }
    const own = (this.cskh ? this.cskh.assistants : []).filter(a => a.connection === providerId && !a.paused)
      .map(a => ({ value: `assistant:${a.id}`, label: t('Trợ lý: {{name}}', { name: a.name }) }));
    return [...list, ...own];
  }

  /** "assistant:<id>" as the model: the app's assistant rules go first, the feature's own instructions stay after them. */
  withAssistant(request) {
    const m = /^assistant:([a-z0-9-]{1,64})$/.exec(String(request.model || ''));
    if (!m) return request;
    const a = this.cskh && this.cskh.assistants.find(x => x.id === m[1]);
    if (!a) throw new AiError('AI_BAD_REQUEST', t('Không còn trợ lý {{id}} trong ứng dụng', { id: m[1] }));
    return { ...request, model: a.model || '', messages: [{ role: 'system', content: a.rules }, ...(request.messages || [])], origin: { ...(request.origin || {}), assistantName: (request.origin && request.origin.assistantName) || a.name } };
  }

  /** One connection as the overview card shows it. */
  async card(providerId) {
    const provider = this.providers[providerId];
    const conn = this.settings.connections[providerId] || { enabled: false, model: '' };
    // One that is switched off is not asked: every question starts the user's CLI.
    const status = conn.enabled ? await this.providerStatus(providerId) : { ready: false };
    const q = this.scheduler.stateOf(providerId);
    const now = this.now();
    const mine = this.todayItems().filter(i => i.providerId === providerId);
    const done = mine.filter(i => i.status === 'done');
    const lastError = this.lastError.get(providerId);

    let state = 'ready';
    let stateText = status.message || t('Sẵn sàng');
    if (!conn.enabled) { state = 'off'; stateText = t('Đang tắt'); }
    else if (q.pauseReason === 'manual') { state = 'paused'; stateText = t('Đang tạm dừng'); }
    else if (q.pauseReason === 'limit' && q.pausedUntil && q.pausedUntil > now) { state = 'limit'; stateText = t('Hết lượt đến {{time}}', { time: clockTime(q.pausedUntil, now) }); }
    else if (lastError && lastError.code === 'AI_AUTH') { state = 'signed-out'; stateText = t('Cần đăng nhập lại'); }
    else if (lastError && lastError.code === 'AI_NOT_ELIGIBLE') { state = 'not-eligible'; stateText = lastError.message; }
    else if (!status.ready) { state = status.state || (provider && provider.needsLogin ? 'signed-out' : 'unavailable'); stateText = status.message || t('Chưa sẵn sàng'); }

    return {
      id: providerId,
      name: providerName(providerId),
      enabled: conn.enabled,
      needsLogin: !!(provider && provider.needsLogin),
      // Claude Code: signing out is left to the user's own CLI (it would sign their Claude Code out too).
      canLogout: !provider || provider.canLogout !== false,
      detail: status.detail || null,
      state,
      stateText,
      account: status.account || null,
      plan: status.plan || null,
      model: conn.model || null,
      // ChatGPT: the first time it is ready the page shows "Bạn đang dùng gói ChatGPT" once (OpenAI UI guidelines).
      welcome: state === 'ready' && !!status.welcome,
      usageUrl: (provider && provider.usageUrl) || null,
      installUrl: (provider && provider.installUrl) || null,
      // What is used of the plan itself, when the connection can tell: [{ window: '5h' | 'weekly', used (percent), resetAt }].
      quota: (provider && typeof provider.quota === 'function' && provider.quota()) || [],
      running: q.running,
      waiting: q.waiting,
      pausedUntil: q.pausedUntil,
      usedHour: q.usedHour,
      usedDay: q.usedDay,
      today: {
        turns: mine.length,
        errors: mine.filter(i => i.status === 'error').length,
        tokens: mine.reduce((sum, i) => sum + (i.tokens ? i.tokens.input + i.tokens.output : 0), 0),
        medianMs: median(done.map(i => i.runMs)),
      },
    };
  }

  /** Called whenever a connection may have changed state: live feed + one Deplao notification per new problem. */
  providerChanged(providerId) {
    Promise.resolve()
      .then(() => this.card(providerId))
      .then(card => {
        const before = this.cardState.get(providerId);
        const prev = before && before.state;
        const quota = JSON.stringify(card.quota);
        this.cardState.set(providerId, { state: card.state, quota });
        if (prev === card.state && before.quota === quota) return;
        this.feed.push('provider', card, this.now());
        if (prev === card.state) return;
        if (prev !== undefined && ['limit', 'signed-out', 'not-eligible'].includes(card.state)) {
          this.notify(t('{{name}}: {{state}}', { name: card.name, state: card.stateText }), t('Deplao sẽ dùng trợ lý dự phòng nếu trợ lý có đặt.'), 'warning');
        }
        if (prev !== undefined && card.state !== prev) this.log('info', providerId, t('Trạng thái: {{state}}', { state: card.stateText }));
      })
      .catch(() => { /* status read failed: next change tries again */ });
  }

  notify(title, body, level) {
    try {
      const ui = this.deplao && this.deplao.ui;
      if (ui && typeof ui.notify === 'function') Promise.resolve(ui.notify({ title: String(title).slice(0, 80), body: String(body || '').slice(0, 300), level })).catch(() => {});
    } catch { /* notifications are best effort */ }
  }

  async providerAction(providerId, action) {
    const provider = this.providers[providerId];
    if (!provider) throw new AiError('AI_BAD_REQUEST', t('Không có kết nối {{id}}', { id: providerId }));
    switch (action) {
      case 'check':
        this.lastError.delete(providerId);
        if (typeof provider.check === 'function') await provider.check();
        await this.providerStatus(providerId, { fresh: true });
        break;
      case 'login': {
        const res = await provider.login();
        this.lastError.delete(providerId);
        this.statusCache.delete(providerId);
        this.providerChanged(providerId);
        return { card: await this.card(providerId), message: (res && res.message) || null, authUrl: (res && res.authUrl) || null };
      }
      case 'logout': {
        const res = await provider.logout();
        this.lastError.delete(providerId);
        this.statusCache.delete(providerId);
        this.providerChanged(providerId);
        return { card: await this.card(providerId), message: (res && res.message) || null };
      }
      case 'welcomed':
        if (typeof provider.welcomed === 'function') await provider.welcomed();
        this.statusCache.delete(providerId);
        break;
      case 'pause':
        this.scheduler.pause(providerId);
        this.log('info', providerId, t('Đã tạm dừng kết nối'));
        break;
      case 'resume':
        this.scheduler.resume(providerId);
        this.log('info', providerId, t('Đã chạy lại kết nối'));
        break;
      default:
        throw new AiError('AI_BAD_REQUEST', t('Thao tác không hợp lệ'));
    }
    this.providerChanged(providerId);
    return { card: await this.card(providerId), message: null };
  }

  // ── Settings ───────────────────────────────────────────────────────────────

  async saveSettings(patch) {
    const next = settingsLib.applyPatch(this.settings, patch);
    await this.storageSet('settings', next);
    const retentionChanged = next.retentionDays !== this.settings.retentionDays;
    this.settings = next;
    this.statusCache.clear();
    if (retentionChanged) this.runRetention();
    for (const pid of Object.keys(this.providers)) this.providerChanged(pid);
    this.log('info', 'settings', t('Đã lưu cài đặt'));
    return this.settings;
  }

  // ── Reads for the page ─────────────────────────────────────────────────────

  async overview() {
    const now = this.now();
    // Side by side: each may ask its own CLI for a second or so.
    const cards = await Promise.all(Object.keys(this.providers).map(pid => this.card(pid)));
    const items = this.todayItems();
    const done = items.filter(i => i.status === 'done');
    const running = [...this.active.values()].map(turns.summary);
    const recent = [...items].reverse().slice(0, 10);
    return {
      now,
      connections: cards,
      running: running.filter(r => r.status === 'running'),
      waiting: this.scheduler.waitingCount(),
      today: {
        done: done.length,
        errors: items.filter(i => i.status === 'error').length,
        fallback: items.filter(i => i.fallbackHint).length,
        medianMs: median(done.map(i => (i.waitMs || 0) + (i.runMs || 0))),
      },
      hourly: this.stats.hourly(now, 24),
      recent,
      cursor: this.feed.seq,
    };
  }

  /**
   * Turns newest first across day files. `cursor` = "<day>:<index>" of the next item to read (from the previous page).
   */
  activity(filter) {
    const f = filter || {};
    const limit = Math.min(200, Math.max(1, Number(f.limit) || 50));
    const q = typeof f.q === 'string' ? f.q.trim().toLowerCase() : '';
    const match = r => (!f.provider || r.providerId === f.provider)
      && (!f.feature || r.origin.feature === f.feature)
      && (!f.status || r.status === f.status)
      && (!q || [r.source, r.origin.assistantName, r.errorMessage, r.answeredModel, r.model, r.id].some(v => typeof v === 'string' && v.toLowerCase().includes(q)));
    let days = this.requests.days();
    if (f.date) days = days.filter(d => d === f.date);
    let startDay = null;
    let startIndex = null;
    if (typeof f.cursor === 'string' && /^\d{4}-\d{2}-\d{2}:\d+$/.test(f.cursor)) {
      [startDay, startIndex] = f.cursor.split(':');
      startIndex = Number(startIndex);
      days = days.filter(d => d <= startDay);
    }
    // Turns still queued or running are not in the files yet: they lead the first page.
    const items = f.cursor ? [] : [...this.active.values()].filter(r => match(r) && (!f.date || dayKey(r.times.received) === f.date)).map(turns.summary).slice(0, limit);
    for (const day of days) {
      const records = this.requests.read(day);
      let i = day === startDay ? Math.min(startIndex, records.length - 1) : records.length - 1;
      for (; i >= 0; i--) {
        if (!match(records[i])) continue;
        if (items.length === limit) return { items, nextCursor: `${day}:${i}` };
        items.push(turns.summary(records[i]));
      }
    }
    return { items, nextCursor: null };
  }

  /** One turn with everything recorded about it (content per the saving level). */
  turnDetail(id) {
    const live = this.active.get(id);
    if (live) return { ...turns.toRecord(live), live: true };
    const day = this.dayOfId(id);
    for (const d of day ? [day] : this.requests.days()) {
      const rec = this.requests.read(d).find(r => r.id === id);
      if (!rec) continue;
      if (rec.contentLevel === 'full') {
        const full = this.contentFiles.read(d).find(c => c.id === id);
        rec.content = full ? { sent: full.sent, answer: full.answer, full: true } : { sent: null, answer: null, expired: true };
      }
      return rec;
    }
    return null;
  }

  /** Turn ids start with the time they were made (see util.newId), so the day file is known without a scan. */
  dayOfId(id) {
    const m = /^t_([0-9a-z]+)[0-9a-f]{10}$/.exec(String(id || ''));
    const at = m ? parseInt(m[1], 36) : NaN;
    return Number.isFinite(at) && at > 0 ? dayKey(at) : null;
  }

  logs(filter) {
    const f = filter || {};
    const limit = Math.min(500, Math.max(1, Number(f.limit) || 100));
    const minLevel = LOG_LEVELS.indexOf(f.level);
    const q = typeof f.q === 'string' ? f.q.trim().toLowerCase() : '';
    const match = e => (minLevel < 0 || LOG_LEVELS.indexOf(e.level) >= minLevel)
      && (!q || `${e.area} ${e.msg} ${JSON.stringify(e.data || '')}`.toLowerCase().includes(q));
    let days = this.logFiles.days();
    let startDay = null;
    let startIndex = null;
    if (typeof f.cursor === 'string' && /^\d{4}-\d{2}-\d{2}:\d+$/.test(f.cursor)) {
      [startDay, startIndex] = f.cursor.split(':');
      startIndex = Number(startIndex);
      days = days.filter(d => d <= startDay);
    }
    const items = [];
    for (const day of days) {
      const entries = this.logFiles.read(day);
      let i = day === startDay ? Math.min(startIndex, entries.length - 1) : entries.length - 1;
      for (; i >= 0; i--) {
        if (!match(entries[i])) continue;
        if (items.length === limit) return { items, nextCursor: `${day}:${i}` };
        items.push(entries[i]);
      }
    }
    return { items, nextCursor: null };
  }

  /** .jsonl text of turns or log lines between two days (inclusive), at most 5 MB. */
  exportJsonl(kind, from, to) {
    const files = kind === 'logs' ? this.logFiles : this.requests;
    const days = files.days().filter(d => d >= from && d <= to).sort();
    const parts = [];
    let size = 0;
    let truncated = false;
    for (const day of days) {
      for (const rec of files.read(day)) {
        const line = `${JSON.stringify(rec)}\n`;
        if (size + line.length > 5 * 1024 * 1024) { truncated = true; break; }
        parts.push(line);
        size += line.length;
      }
      if (truncated) break;
    }
    return { name: `${kind === 'logs' ? 'log' : 'luot-ai'}-${from}-${to}.jsonl`, text: parts.join(''), truncated };
  }

  /** kind 'logs' = the technical log only (Log page); 'all' = also every recorded turn and its content. */
  clearLogs(kind) {
    let deleted = 0;
    const folders = kind === 'all' ? [this.logFiles, this.requests, this.contentFiles] : [this.logFiles];
    for (const files of folders) {
      for (const day of files.days()) if (files.remove(day)) deleted++;
    }
    if (kind === 'all') this.today = { day: dayKey(this.now()), items: [] };
    this.log('info', 'logs', kind === 'all' ? t('Đã xoá toàn bộ log và lịch sử lượt') : t('Đã xoá log kỹ thuật'));
    return { deleted };
  }

  limits() {
    const now = this.now();
    const tokens30 = this.stats.tokensSince(now - 30 * DAY, now);
    return {
      connections: Object.keys(this.providers).map(pid => {
        const q = this.scheduler.stateOf(pid);
        const cap = this.settings.caps[pid];
        return {
          id: pid,
          name: providerName(pid),
          perHour: cap.perHour,
          perDay: cap.perDay,
          usedHour: q.usedHour,
          usedDay: q.usedDay,
          pausedUntil: q.pauseReason === 'limit' ? q.pausedUntil : null,
          lastLimitAt: this.lastLimitAt(pid),
          tokens30: tokens30[pid] || { tokensIn: 0, tokensOut: 0, turns: 0 },
        };
      }),
    };
  }

  lastLimitAt(providerId) {
    const hit = [...this.todayItems()].reverse().find(i => i.providerId === providerId && i.errorCode === 'AI_LIMIT');
    return hit ? hit.done : null;
  }

  diagnostics(appVersion) {
    const now = this.now();
    const errors = [];
    for (const day of this.logFiles.days()) {
      for (const e of this.logFiles.read(day).reverse()) {
        if (e.level === 'error' || e.level === 'warn') errors.push(e);
        if (errors.length >= 50) break;
      }
      if (errors.length >= 50) break;
    }
    return {
      at: now,
      appVersion: appVersion || null,
      settings: { ...this.settings, advanced: { ...this.settings.advanced, claudePath: this.settings.advanced.claudePath ? '(set)' : '', agyPath: this.settings.advanced.agyPath ? '(set)' : '' } },
      connections: Object.keys(this.providers).map(pid => ({ id: pid, ...this.scheduler.stateOf(pid), lastError: this.lastError.get(pid) || null })),
      diskBytes: diskUsage(this.dataDir),
      recentProblems: errors,
    };
  }

  /** Error text shown for a code (cards, activity). */
  static codeLabel(code) {
    return codeLabel(code);
  }
}

module.exports = { Engine, PLUGIN_ID, PROVIDER_NAMES, LOG_LEVELS };
