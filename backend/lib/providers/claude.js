'use strict';
/**
 * Claude through the user's own Claude Code CLI, signed in with their own plan (`claude auth login`; never `--bare`,
 * which ignores that sign-in). One turn = one `claude -p` process in an empty temporary folder:
 *
 *   claude -p --output-format json --tools "" --max-turns 1 --disallowedTools "mcp__*" --strict-mcp-config --setting-sources project
 *          --no-session-persistence --disable-slash-commands [--system-prompt-file <tmp>] --model <alias>   (prompt on stdin)
 *
 * No tools, no MCP, no user settings, hooks or skills, nothing saved. The child environment drops ANTHROPIC_* and CLAUDE*
 * variables (API keys, proxies, model remaps, a parent Claude Code session) so the turn really runs on the plan; only
 * CLAUDE_CONFIG_DIR is kept because it tells the CLI where its sign-in lives. The plugin never reads that folder.
 */
const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
const { AiError } = require('../errors');
const { t } = require('../t');
const { toClaude, breakFileMentions } = require('../mapping');
const { flagsOnly } = require('../privacy');
const { findClaude, runCli, makeRunDir, removeDir, IS_WIN } = require('../claude/cli');
const { mapClaudeError } = require('../claude/errors');

/**
 * Full model names pin a version; the short names follow what the installed Claude Code calls the latest (2.1.159:
 * sonnet = Sonnet 4.6, opus = Opus 4.8). A model newer than the CLI is refused by it with the version it needs.
 */
const MODELS = [
  { value: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
  { value: 'claude-opus-5-5', label: 'Opus 5.5' },
  { value: 'claude-fable-5-2', label: 'Fable 5.2' },
  { value: 'claude-haiku-5-5', label: 'Haiku 5.5' },
  { value: 'claude-sonnet-5', label: 'Sonnet 5' },
  { value: 'claude-opus-5', label: 'Opus 5' },
  { value: 'claude-opus-4-8', label: 'Opus 4.8' },
  { value: 'claude-sonnet-4-6', label: 'Sonnet 4.6' },
  { value: 'sonnet', label: 'Sonnet (bản Claude Code chọn)' },
  { value: 'opus', label: 'Opus (bản Claude Code chọn)' },
  { value: 'haiku', label: 'Haiku (bản Claude Code chọn)' },
];
const DEFAULT_MODEL = 'sonnet';
/** `--effort`: how long the model thinks; '' = the model's own default. */
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
/** CLI versions this app was tested with (major.minor); others work but the card says so. */
const TESTED = ['2.1'];
const RETRY_DELAYS = [2000, 8000];
const LOGIN_POLL_MS = 3000;
const LOGIN_POLL_FOR_MS = 3 * 60_000;
const PLAN_LABELS = { pro: 'Gói Pro', max: 'Gói Max', team: 'Gói Team', enterprise: 'Gói Enterprise', free: 'Gói Free' };

/**
 * Environment for the CLI: the user's, minus anything that would bill another way or point elsewhere, plus switches
 * that keep the user's own context out of the turn: without them the CLI adds the global CLAUDE.md, auto memory and the
 * account email to every prompt (seen on 2.1.159), which must never reach customers' answers.
 */
function cleanEnv(env) {
  const out = {};
  for (const [k, v] of Object.entries(env || {})) {
    if (/^(ANTHROPIC_|CLAUDE|ENABLE_CLAUDEAI)/i.test(k) && k.toUpperCase() !== 'CLAUDE_CONFIG_DIR') continue;
    out[k] = v;
  }
  out.CLAUDE_CODE_DISABLE_CLAUDE_MDS = '1';
  out.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';
  // claude.ai connectors (MCP servers of the user's account) are not covered by --strict-mcp-config.
  out.ENABLE_CLAUDEAI_MCP_SERVERS = 'false';
  // "@path" in a customer's message must not attach that file of this machine (breakFileMentions is the second lock).
  out.CLAUDE_CODE_DISABLE_ATTACHMENTS = '1';
  // No self-update in the middle of a turn (the output format is tested per version).
  out.DISABLE_AUTOUPDATER = '1';
  return out;
}

/**
 * The model that answered: Claude Code also runs a small model for side jobs inside one turn, and modelUsage lists it
 * too (often first), so the one with the largest cost / output is the answering model.
 */
function mainModel(modelUsage, fallback) {
  const entries = modelUsage && typeof modelUsage === 'object' ? Object.entries(modelUsage) : [];
  if (!entries.length) return fallback;
  const weight = u => (Number(u && u.costUSD) || 0) * 1e6 + (Number(u && u.outputTokens) || 0);
  return entries.reduce((best, cur) => (weight(cur[1]) > weight(best[1]) ? cur : best))[0] || fallback;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) { reject(new AiError('AI_TIMEOUT', t('Đã dừng'))); return; }
    const timer = setTimeout(resolve, ms);
    if (signal) signal.addEventListener('abort', () => { clearTimeout(timer); reject(new AiError('AI_TIMEOUT', t('Đã dừng'))); }, { once: true });
  });
}

/** The last complete JSON object in the CLI output (the CLI prints exactly one with --output-format json). */
function parseResult(stdout) {
  const s = String(stdout || '').trim();
  if (!s) return null;
  try { return JSON.parse(s); } catch { /* look for the last line that is JSON */ }
  const lines = s.split(/\r?\n/).reverse();
  for (const line of lines) {
    try { const v = JSON.parse(line); if (v && typeof v === 'object') return v; } catch { /* next */ }
  }
  return null;
}

/**
 * @param {{ settings: () => any, log: Function, now?: () => number, onChange?: Function, env?: object,
 *           spawn?: Function, find?: Function, retryDelays?: number[] }} deps
 */
function createClaude(deps) {
  const now = deps.now || Date.now;
  const env = deps.env || process.env;
  const spawn = deps.spawn || childProcess.spawn;
  const find = deps.find || findClaude;
  const retryDelays = deps.retryDelays || RETRY_DELAYS;
  const log = (level, msg, data) => { try { deps.log(level, 'claude', msg, data); } catch { /* best effort */ } };
  let found = null;
  let version = null;
  let loginPoll = null;

  function cli() {
    const configured = deps.settings().advanced.claudePath || '';
    if (!found || found.key !== configured) {
      found = { ...find(configured, env), key: configured };
      version = null;
      if (found.path) log('info', t('Dùng Claude Code tại {{path}}', { path: found.path }));
    }
    return found;
  }

  async function quick(args, timeoutMs) {
    const c = cli();
    if (!c.path) return null;
    const dir = makeRunDir();
    try {
      return await runCli({ file: c.path, args, cwd: dir, env: cleanEnv(env), timeoutMs, spawn });
    } catch (err) {
      log('warn', t('Không chạy được Claude Code'), { error: String(err && err.message), flags: flagsOnly(args) });
      return null;
    } finally {
      removeDir(dir);
    }
  }

  async function cliVersion() {
    if (version) return version;
    const res = await quick(['--version'], 15_000);
    const m = res && /(\d+)\.(\d+)\.(\d+)/.exec(res.stdout);
    version = m ? m[0] : null;
    if (version) log('info', t('Phiên bản Claude Code: {{v}}', { v: version }));
    return version;
  }

  /** `claude auth status` (JSON): { loggedIn, authMethod, email, subscriptionType... } or null when it cannot run. */
  async function authStatus() {
    const res = await quick(['auth', 'status', '--json'], 20_000);
    if (!res) return null;
    const json = parseResult(res.stdout);
    if (json && typeof json.loggedIn === 'boolean') return json;
    return { loggedIn: false };
  }

  function stopLoginPoll() {
    if (loginPoll) clearInterval(loginPoll.timer);
    loginPoll = null;
  }

  return {
    id: 'claude',
    label: 'Claude Code',
    needsLogin: true,
    canLogout: false,
    usageUrl: 'https://claude.ai/settings/usage',
    installUrl: 'https://code.claude.com/docs/en/setup',

    async status() {
      const c = cli();
      if (!c.path) {
        return {
          ready: false, state: 'unavailable',
          message: c.configured ? t('Không thấy Claude Code ở đường dẫn đã đặt') : t('Chưa cài Claude Code trên máy này'),
        };
      }
      const auth = await authStatus();
      const v = await cliVersion();
      const detail = `${c.path}${v ? ` · ${v}` : ''}`;
      if (!auth) return { ready: false, state: 'unavailable', message: t('Không chạy được Claude Code'), detail };
      if (!auth.loggedIn) {
        return { ready: false, message: loginPoll ? t('Đang chờ đăng nhập trong cửa sổ dòng lệnh') : t('Claude Code chưa đăng nhập'), detail };
      }
      const tested = v && TESTED.some(prefix => v.startsWith(`${prefix}.`));
      // authMethod: "claude.ai" or "oauth_token" = signed in with a plan; an API key login bills the Console account instead.
      const viaKey = /api[_ -]?key|console/i.test(String(auth.authMethod || ''));
      const plan = auth.subscriptionType ? t(PLAN_LABELS[String(auth.subscriptionType).toLowerCase()] || String(auth.subscriptionType))
        : (viaKey ? t('API key') : null);
      return {
        ready: true,
        account: typeof auth.email === 'string' ? auth.email : null,
        plan,
        message: !v || tested ? t('Sẵn sàng') : t('Sẵn sàng, phiên bản {{v}} chưa được kiểm tra', { v }),
        detail,
      };
    },

    async models() {
      return MODELS.map(m => ({ ...m }));
    },

    /**
     * Opens a terminal window running `claude auth login` (the CLI's own sign-in, the app never sees the credentials),
     * then checks every 3 s for 3 minutes until the CLI says it is signed in.
     */
    async login() {
      const c = cli();
      if (!c.path) throw new AiError('AI_UNAVAILABLE', t('Chưa cài Claude Code. Cài theo hướng dẫn ở code.claude.com rồi bấm Kiểm tra lại.'));
      try {
        if (IS_WIN) {
          // A detached process on Windows gets its own console window.
          spawn(c.path, ['auth', 'login'], { detached: true, stdio: 'ignore', windowsHide: false, env: cleanEnv(env) }).unref();
        } else if (process.platform === 'darwin') {
          const quoted = `'${c.path.replace(/'/g, "'\\''")}' auth login`;
          const script = `tell application "Terminal" to do script "${quoted.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
          spawn('osascript', ['-e', script, '-e', 'tell application "Terminal" to activate'], { detached: true, stdio: 'ignore' }).unref();
        } else {
          spawn('x-terminal-emulator', ['-e', c.path, 'auth', 'login'], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
        }
      } catch (err) {
        log('warn', t('Không mở được cửa sổ dòng lệnh'), { error: String(err && err.message) });
        return { message: t('Mở cửa sổ dòng lệnh và chạy: claude auth login') };
      }
      stopLoginPoll();
      const started = now();
      loginPoll = { timer: setInterval(async () => {
        if (!loginPoll || loginPoll.busy) return;
        loginPoll.busy = true;
        try {
          const auth = await authStatus();
          if (auth && auth.loggedIn) {
            stopLoginPoll();
            log('info', t('Claude Code đã đăng nhập'));
            if (deps.onChange) deps.onChange('claude');
            return;
          }
          if (now() - started > LOGIN_POLL_FOR_MS) {
            stopLoginPoll();
            log('info', t('Hết 3 phút chờ đăng nhập Claude Code'));
            if (deps.onChange) deps.onChange('claude');
          }
        } finally {
          if (loginPoll) loginPoll.busy = false;
        }
      }, LOGIN_POLL_MS) };
      if (loginPoll.timer.unref) loginPoll.timer.unref();
      log('info', t('Mở cửa sổ đăng nhập Claude Code'));
      return { message: t('Đăng nhập Claude Code trong cửa sổ dòng lệnh vừa mở') };
    },

    /** Signing out would also sign the user's own Claude Code out: the app leaves that to them. */
    async logout() {
      return { done: false, message: t('Ứng dụng không đăng xuất Claude Code thay bạn. Muốn đăng xuất, chạy: claude auth logout') };
    },

    async check() {
      found = null;
      version = null;
    },

    async run({ request, signal, onEvent }) {
      const c = cli();
      if (!c.path) throw new AiError('AI_UNAVAILABLE', t('Chưa cài Claude Code trên máy này'));
      const { systemPrompt, prompt } = toClaude(request.messages, { maxTokens: request.maxTokens });
      if (!prompt) throw new AiError('AI_BAD_REQUEST', t('Không có tin nhắn để gửi'));
      const model = request.model || DEFAULT_MODEL;

      for (let attempt = 0; ; attempt++) {
        const dir = makeRunDir();
        const args = [
          '-p', '--output-format', 'json', '--tools', '', '--max-turns', '1', '--disallowedTools', 'mcp__*', '--strict-mcp-config',
          '--setting-sources', 'project', '--no-session-persistence', '--disable-slash-commands', '--model', model,
          ...(EFFORTS.includes(request.effort) ? ['--effort', request.effort] : []),
        ];
        if (systemPrompt) {
          const file = path.join(dir, 'system-prompt.txt');
          fs.writeFileSync(file, systemPrompt, 'utf8');
          args.push('--system-prompt-file', file);
        }
        onEvent({ type: 'step', text: attempt ? t('Chạy lại Claude Code') : t('Chạy Claude Code') });
        let res;
        try {
          res = await runCli({ file: c.path, args, input: breakFileMentions(prompt), cwd: dir, env: cleanEnv(env), signal, spawn });
        } catch (err) {
          log('error', t('Không chạy được Claude Code'), { error: String(err && err.message), flags: flagsOnly(args) });
          throw new AiError('AI_UNAVAILABLE', t('Không chạy được Claude Code'), { original: String(err && err.message) });
        } finally {
          removeDir(dir);
        }
        if (res.aborted) throw new AiError('AI_TIMEOUT', t('Claude Code chạy quá lâu, đã dừng'), { original: `exit ${res.code}` });

        const json = parseResult(res.stdout);
        let err = null;
        if (!json) err = mapClaudeError({ text: res.stderr || res.stdout || t('Claude Code không trả kết quả'), exitCode: res.code, now: now() });
        else if (json.is_error || (json.subtype && json.subtype !== 'success')) {
          err = mapClaudeError({ text: json.result || json.subtype || res.stderr, status: json.api_error_status || null, exitCode: res.code, now: now() });
        }
        if (err) {
          err.exitCode = res.code;
          if (err.code === 'AI_UNAVAILABLE' && attempt < retryDelays.length) {
            log('warn', t('Claude tạm lỗi, thử lại'), { original: err.original });
            await sleep(retryDelays[attempt], signal);
            continue;
          }
          throw err;
        }

        onEvent({ type: 'first-token' });
        if (json.session_id) onEvent({ type: 'session', id: String(json.session_id) });
        const usage = json.usage || {};
        const input = (Number(usage.input_tokens) || 0) + (Number(usage.cache_read_input_tokens) || 0) + (Number(usage.cache_creation_input_tokens) || 0);
        return {
          text: String(json.result || '').trim(),
          model: mainModel(json.modelUsage, model),
          usage: { input, output: Number(usage.output_tokens) || 0 },
          sessionId: json.session_id ? String(json.session_id) : null,
          exitCode: res.code,
        };
      }
    },
  };
}

module.exports = { createClaude, cleanEnv, parseResult, mainModel, MODELS, DEFAULT_MODEL, EFFORTS };
