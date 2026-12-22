'use strict';
/**
 * Google Antigravity through the user's own CLI (`agy`), signed in with their own Google plan (free, AI Pro, AI Ultra).
 *
 *  - run():    one Deplao turn, one `agy` process in an empty folder, with an agent that has no tools and none of the
 *              user's own rules or MCP servers (antigravity/cli.js);
 *  - lookup(): one support-group turn that reads the assistant's project copy (cskh/agyAgent.js) and has its pictures
 *              looked at (antigravity/viewer.js).
 *
 * Google allows driving its unmodified CLI like this, for the person whose plan it is: `sharedUse: false` keeps
 * employees and outside software away from it, whatever the app's sharing setting says. The app never sees the sign-in.
 */
const childProcess = require('node:child_process');
const { AiError } = require('../errors');
const { t } = require('../t');
const { toClaude } = require('../mapping');
const { flagsOnly } = require('../privacy');
const { makeRunDir, removeDir, IS_WIN } = require('../claude/cli');
const agy = require('../antigravity/cli');
const { mapAgyError, LIMIT_PAUSE_MS } = require('../antigravity/errors');
const { AgyConversations } = require('../antigravity/conversations');
const { runAgyAgent } = require('../cskh/agyAgent');

const ID = 'antigravity';
/**
 * What each kind of work runs on when no model was chosen, best first: the first one the plan offers. The newest and
 * largest models need a paid plan; the last names of each list are on every plan.
 */
const WISHES = {
  quick: ['gemini-4-hydrogen-low', 'gemini-helium-low'],
  chat: ['gemini-helium-low', 'gemini-4-hydrogen-medium'],
  lookup: ['gemini-helium-medium', 'gemini-4-hydrogen-high'],
  deep: ['gemini-4-neon-high', 'gemini-helium-xhigh', 'gemini-helium-high', 'gemini-4-hydrogen-xhigh'],
  view: ['gemini-helium-low', 'gemini-4-hydrogen-low'],
};
/** Shown while the CLI cannot be asked (not signed in yet). */
const MODELS = [
  { value: 'gemini-helium-low', label: 'Gemini Helium (Low)' },
  { value: 'gemini-helium-medium', label: 'Gemini Helium (Medium)' },
  { value: 'gemini-helium-high', label: 'Gemini Helium (High)' },
  { value: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen (Low)' },
  { value: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
];
const RETRY_DELAYS = [2000, 8000];
const LOGIN_POLL_MS = 3000;
const LOGIN_POLL_FOR_MS = 3 * 60_000;
const QUICK_MS = 20_000;
const MODELS_KEEP_MS = 6 * 3600_000;
const QUOTA_KEEP_MS = 5 * 60_000;
// A run without a sign-in opens the browser by itself: asked first when the last good answer is older than this.
const SIGNED_IN_KEEP_MS = 10 * 60_000;
// The CLI ends by itself about half a second after its answer; one that does not is stopped.
const EXIT_GRACE_MS = 10_000;
// The runtime goes on with a session for 7 days at most (cskh/runtime.js).
const SESSION_KEEP_MS = 8 * 24 * 3600_000;
// A look at a picture is over within its turn; should the app end before that, its conversation goes after this long.
const VIEW_KEEP_MS = 2 * 3600_000;

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) { reject(new AiError('AI_TIMEOUT', t('Đã dừng'))); return; }
    const timer = setTimeout(resolve, ms);
    if (signal) signal.addEventListener('abort', () => { clearTimeout(timer); reject(new AiError('AI_TIMEOUT', t('Đã dừng'))); }, { once: true });
  });
}

/**
 * @param {{ settings: () => any, log: Function, dataDir?: string, now?: () => number, onChange?: Function, onQuota?: Function,
 *   env?: object, spawn?: Function, find?: Function, retryDelays?: number[], home?: string, sweepDelayMs?: number }} deps
 *   onQuota = the plan's quota was read again (the card shows it)
 */
function createAntigravity(deps) {
  const now = deps.now || Date.now;
  const env = deps.env || process.env;
  const spawn = deps.spawn || childProcess.spawn;
  const find = deps.find || agy.findAgy;
  const retryDelays = deps.retryDelays || RETRY_DELAYS;
  const log = (level, msg, data) => { try { deps.log(level, ID, msg, data); } catch { /* best effort */ } };
  let found = null;
  let version = null;
  let signedInAt = 0;
  let loginPoll = null;
  let models = { at: 0, list: [], reading: null };
  let quota = { at: 0, buckets: [], reading: null };
  // Default models this plan refused, until the next "Kiểm tra lại".
  const refused = new Set();

  function cli() {
    const configured = deps.settings().advanced.agyPath || '';
    if (!found || found.key !== configured || !found.path) {
      const before = found && found.path;
      found = { ...find(configured, env), key: configured };
      if (found.path !== before) {
        version = null;
        signedInAt = 0;
        if (found.path) log('info', t('Dùng Google Antigravity tại {{path}}', { path: found.path }));
      }
    }
    return found;
  }

  /** One short command of the CLI; null when it could not run. */
  async function quick(args, timeoutMs = QUICK_MS) {
    const c = cli();
    if (!c.path) return null;
    const dir = makeRunDir('deplao-aitrenmay-agy-');
    try {
      return await agy.startAgy({ file: c.path, args, cwd: dir, env: agy.agyEnv(env), timeoutMs, spawn }).done;
    } catch (err) {
      log('warn', t('Không chạy được Google Antigravity'), { error: String(err && err.message), flags: flagsOnly(args) });
      return null;
    } finally {
      removeDir(dir);
    }
  }

  const conversations = new AgyConversations({
    dataDir: deps.dataDir, now, home: deps.home, delayMs: deps.sweepDelayMs,
    log: (level, msg, data) => log(level, msg, data),
    clean: async ids => {
      const res = await quick(['conversations', 'clean', '--yes', ...ids]);
      return !!res && res.code === 0;
    },
  });

  async function cliVersion() {
    if (version) return version;
    const res = await quick(['--version']);
    const m = res && /(\d+)\.(\d+)\.(\d+)/.exec(res.stdout);
    version = m ? m[0] : null;
    if (version) log('info', t('Phiên bản Google Antigravity: {{v}}', { v: version }));
    return version;
  }

  const tooOld = v => !!v && !agy.atLeast(v, agy.MIN_VERSION);
  const tooOldText = v => t('Google Antigravity {{v}} đã cũ, cần bản {{min}} trở lên (chạy agy update)', { v, min: agy.MIN_VERSION });

  /** `agy login --status`: { signedIn, email }, null when it could not run. */
  async function loginStatus() {
    const login = agy.parseLogin(await quick(['login', '--status']));
    signedInAt = login && login.signedIn ? now() : 0;
    return login;
  }

  async function readModels() {
    if (models.list.length && now() - models.at < MODELS_KEEP_MS) return models.list;
    if (!models.reading) {
      models.reading = quick(['models']).then(res => {
        const list = res && res.code === 0 ? agy.parseModels(res.stdout) : [];
        models = { at: now(), list: list.length ? list : models.list, reading: null };
        return models.list;
      });
    }
    return models.reading;
  }

  /** The plan's quota, read again in the background when it is older than `keepMs`. */
  function readQuota(keepMs = QUOTA_KEEP_MS) {
    if (quota.reading) return quota.reading;
    if (quota.at && now() - quota.at < keepMs) return Promise.resolve(quota.buckets);
    quota.reading = quick(['usage', '--json']).then(res => {
      const buckets = res && res.code === 0 ? agy.parseQuota(res.stdout) : [];
      quota = { at: now(), buckets: buckets.length ? buckets : quota.buckets, reading: null };
      if (buckets.length && deps.onQuota) deps.onQuota(ID);
      return quota.buckets;
    });
    return quota.reading;
  }

  const groupOf = model => (/^claude-/.test(model || '') ? '3p' : 'gemini');

  /** The best default for a kind of work that this plan offers; '' = whatever the CLI picks by itself. */
  async function defaultModel(kind) {
    const wishes = WISHES[kind].filter(m => !refused.has(m));
    const list = (await readModels()).map(m => m.value);
    return (list.length ? wishes.find(m => list.includes(m)) : wishes[0]) || '';
  }

  /** Runs `fn(model)` on the chosen model, else on a default; a default the plan refuses makes way for the next one. */
  async function withModel(kind, chosen, fn) {
    for (;;) {
      const model = chosen || await defaultModel(kind);
      try {
        const res = await fn(model);
        signedInAt = now();
        return res;
      } catch (err) {
        if (err && err.code === 'AI_AUTH') signedInAt = 0;
        if (err && err.code === 'AI_LIMIT') await setReset(err, model);
        if (chosen || !model || !err || !err.modelRefused) throw err;
        refused.add(model);
        log('info', t('Gói Google này không có model {{m}}, dùng model khác', { m: model }));
      }
    }
  }

  /** A used-up quota names no time: the one that is empty says when it fills again. */
  async function setReset(err, model) {
    const buckets = await readQuota(0).catch(() => []);
    const empty = buckets.filter(b => b.group === groupOf(model) && b.used >= 99 && b.resetAt > now());
    err.retryAfterMs = empty.length ? Math.max(...empty.map(b => b.resetAt)) - now() : LIMIT_PAUSE_MS;
  }

  /** Before a run: the CLI is there, new enough, and signed in as far as is known. */
  async function ready() {
    const c = cli();
    if (!c.path) throw new AiError('AI_UNAVAILABLE', t('Chưa cài Google Antigravity CLI trên máy này'));
    const v = await cliVersion();
    if (tooOld(v)) throw new AiError('AI_UNAVAILABLE', tooOldText(v));
    if (now() - signedInAt >= SIGNED_IN_KEEP_MS) {
      const login = await loginStatus();
      if (login && !login.signedIn) throw mapAgyError({ needsSignIn: true });
    }
    return c.path;
  }

  /** One plain turn on one model; resolves as soon as the answer is there, the process ends a moment later by itself. */
  async function answer({ file, model, systemPrompt, prompt, signal, onEvent }) {
    const dir = makeRunDir('deplao-aitrenmay-agy-');
    agy.writeAgent(dir, { name: agy.ANSWER_AGENT, systemPrompt });
    let started = false;
    let graceTimer = null;
    let onResult;
    const result = new Promise(resolve => { onResult = resolve; });
    const events = agy.readEvents({
      onResult,
      onDelta: () => { if (!started) { started = true; onEvent({ type: 'first-token' }); } },
    });
    const proc = agy.startAgy({ file, args: agy.agyArgs({ agent: agy.ANSWER_AGENT, model }), input: agy.userLine(prompt), cwd: dir, env: agy.agyEnv(env), signal, spawn, onLine: events.line });
    const ended = proc.done.finally(() => {
      if (graceTimer) clearTimeout(graceTimer);
      removeDir(dir);
      conversations.drop(events.state.conversationId);
    });
    ended.catch(() => { /* read below, or after the answer */ });

    const first = await Promise.race([result, ended.then(() => null, () => null)]);
    const text = first && first.status === 'SUCCESS' ? String(first.response || '').trim() : '';
    if (text) {
      graceTimer = setTimeout(proc.stop, EXIT_GRACE_MS);
      if (graceTimer.unref) graceTimer.unref();
      return { text, model: events.state.model || model || null, usage: events.state.usage, sessionId: null, exitCode: 0 };
    }
    let res;
    try {
      res = await ended;
    } catch (err) {
      log('error', t('Không chạy được Google Antigravity'), { error: String(err && err.message) });
      throw new AiError('AI_UNAVAILABLE', t('Không chạy được Google Antigravity'), { original: String(err && err.message) });
    }
    if (res.aborted) throw new AiError('AI_TIMEOUT', t('Google Antigravity chạy quá lâu, đã dừng'), { original: `exit ${res.code}` });
    const why = agy.failureText(events.state.result, res.stderr) || t('Google Antigravity không trả kết quả');
    throw Object.assign(mapAgyError({ text: why, exitCode: res.code, needsSignIn: res.needsSignIn }), { exitCode: res.code });
  }

  function stopLoginPoll() {
    if (loginPoll) clearInterval(loginPoll.timer);
    loginPoll = null;
  }

  return {
    id: ID,
    label: 'Google Antigravity',
    needsLogin: true,
    canLogout: false,
    sharedUse: false,
    usageUrl: null,
    installUrl: 'https://antigravity.google/docs/getting-started',

    async status() {
      const c = cli();
      if (!c.path) {
        return {
          ready: false, state: 'unavailable',
          message: c.configured ? t('Không thấy Google Antigravity ở đường dẫn đã đặt') : t('Chưa cài Google Antigravity CLI trên máy này'),
        };
      }
      const [v, login] = await Promise.all([cliVersion(), loginStatus()]);
      const detail = `${c.path}${v ? ` · ${v}` : ''}`;
      if (tooOld(v)) return { ready: false, state: 'unavailable', message: tooOldText(v), detail };
      if (!login) return { ready: false, state: 'unavailable', message: t('Không chạy được Google Antigravity'), detail };
      if (!login.signedIn) {
        return { ready: false, message: loginPoll ? t('Đang chờ đăng nhập trong cửa sổ dòng lệnh') : t('Google Antigravity chưa đăng nhập'), detail };
      }
      // For the card and the model lists; nobody waits for them here.
      readQuota().then(readModels).catch(() => { /* shown without them */ });
      return {
        ready: true,
        account: login.email,
        plan: null,
        message: !v || agy.TESTED.some(prefix => v.startsWith(`${prefix}.`)) ? t('Sẵn sàng') : t('Sẵn sàng, phiên bản {{v}} chưa được kiểm tra', { v }),
        detail,
      };
    },

    /** The plan's quota for the models in use, as last read: [{ window: '5h' | 'weekly', used (percent), resetAt }]. */
    quota() {
      const group = groupOf((deps.settings().connections[ID] || {}).model);
      return quota.buckets.filter(b => b.group === group)
        .sort((a, b) => (a.window === b.window ? 0 : a.window === '5h' ? -1 : 1))
        .map(({ window, used, resetAt }) => ({ window, used, resetAt }));
    },

    async models() {
      const list = await readModels();
      return (list.length ? list : MODELS).map(m => ({ ...m }));
    },

    /**
     * Opens a terminal window running `agy login` (the CLI's own sign-in in the browser), then checks every 3 s for 3
     * minutes until the CLI says it is signed in.
     */
    async login() {
      const c = cli();
      if (!c.path) throw new AiError('AI_UNAVAILABLE', t('Chưa cài Google Antigravity CLI. Cài theo hướng dẫn ở antigravity.google/docs rồi bấm Kiểm tra lại.'));
      try {
        const own = agy.agyEnv(env);
        if (IS_WIN) {
          // `start` gives the CLI a console window of its own that it can ask questions in.
          spawn('cmd.exe', ['/d', '/s', '/c', `"start "Google Antigravity" "${c.path}" login"`], { windowsVerbatimArguments: true, windowsHide: true, detached: true, stdio: 'ignore', env: own }).unref();
        } else if (process.platform === 'darwin') {
          const quoted = `'${c.path.replace(/'/g, "'\\''")}' login`;
          const script = `tell application "Terminal" to do script "${quoted.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
          spawn('osascript', ['-e', script, '-e', 'tell application "Terminal" to activate'], { detached: true, stdio: 'ignore' }).unref();
        } else {
          spawn('x-terminal-emulator', ['-e', c.path, 'login'], { detached: true, stdio: 'ignore', env: own }).on('error', () => {}).unref();
        }
      } catch (err) {
        log('warn', t('Không mở được cửa sổ dòng lệnh'), { error: String(err && err.message) });
        return { message: t('Mở cửa sổ dòng lệnh và chạy: agy login') };
      }
      stopLoginPoll();
      const startedAt = now();
      loginPoll = { timer: setInterval(async () => {
        if (!loginPoll || loginPoll.busy) return;
        loginPoll.busy = true;
        try {
          const login = await loginStatus();
          const signedIn = !!(login && login.signedIn);
          if (!signedIn && now() - startedAt <= LOGIN_POLL_FOR_MS) return;
          stopLoginPoll();
          log('info', signedIn ? t('Google Antigravity đã đăng nhập') : t('Hết 3 phút chờ đăng nhập Google Antigravity'));
          if (deps.onChange) deps.onChange(ID);
        } finally {
          if (loginPoll) loginPoll.busy = false;
        }
      }, LOGIN_POLL_MS) };
      if (loginPoll.timer.unref) loginPoll.timer.unref();
      log('info', t('Mở cửa sổ đăng nhập Google Antigravity'));
      return { message: t('Đăng nhập Google Antigravity trong cửa sổ dòng lệnh vừa mở') };
    },

    /** Signing out would also sign the user's own Antigravity out: the app leaves that to them. */
    async logout() {
      return { done: false, message: t('Ứng dụng không đăng xuất Google Antigravity thay bạn. Muốn đăng xuất, chạy: agy logout') };
    },

    async check() {
      found = null;
      version = null;
      signedInAt = 0;
      models.at = 0;
      quota.at = 0;
      refused.clear();
    },

    /** One Deplao turn; `request.work` = what it is for when that is not a chat answer (WISHES), without a chosen model. */
    async run({ request, signal, onEvent }) {
      const { systemPrompt, prompt } = toClaude(request.messages, { maxTokens: request.maxTokens });
      if (!prompt) throw new AiError('AI_BAD_REQUEST', t('Không có tin nhắn để gửi'));
      const file = await ready();
      return withModel(Object.hasOwn(WISHES, request.work || '') ? request.work : 'chat', request.model, async model => {
        for (let attempt = 0; ; attempt++) {
          onEvent({ type: 'step', text: attempt ? t('Chạy lại Google Antigravity') : t('Chạy Google Antigravity') });
          try {
            return await answer({ file, model, systemPrompt, prompt, signal, onEvent });
          } catch (err) {
            if (err.code !== 'AI_UNAVAILABLE' || attempt >= retryDelays.length) throw err;
            log('warn', t('Google Antigravity tạm lỗi, thử lại'), { original: err.original });
            await sleep(retryDelays[attempt], signal);
          }
        }
      });
    },

    /** One support-group turn that may read the assistant's project copy: runAgyAgent's options, `deep` for /sau. */
    async lookup({ deep = false, model = '', ...opts }) {
      const agyPath = await ready();
      return withModel(deep ? 'deep' : 'lookup', model, chosen => runAgyAgent({
        ...opts, model: chosen, agyPath, env: agy.agyEnv(env), spawn,
        onConversation: id => conversations.keep(id, SESSION_KEEP_MS),
        viewModel: () => defaultModel('view'),
        onViewConversation: (id, over) => (over ? conversations.drop(id) : conversations.keep(id, VIEW_KEEP_MS)),
        onViewFailed: err => log('warn', t('Google Antigravity không xem được một ảnh hoặc tài liệu'), { error: String(err && (err.original || err.message)) }),
      }));
    },

    close() {
      stopLoginPoll();
      conversations.close();
    },
  };
}

module.exports = { createAntigravity, MODELS, WISHES };
