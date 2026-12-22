'use strict';
/**
 * The user's own Google Antigravity CLI (`agy`), run as installed through its documented headless mode:
 *
 *   agy -p= --input-format stream-json --output-format stream-json --no-server --disable-slash-commands
 *       --agent <name> [--model <slug>] [--conversation <id>] --settings <permissions>          (messages on stdin)
 *
 * What a run may do is written in an agent file inside the run's own empty folder (.agents/agents/<name>.md), the CLI's
 * own way to describe an agent: no built-in tools, none of the user's rules, skills, hooks or MCP servers. A lookup gets
 * one MCP server of this app, which only serves the assistant's project copy (cskh/lookup.js). Pictures and PDF files go
 * to a session of its own over `agy acp` (viewer.js).
 *
 * The app never reads or keeps the Google sign-in: it asks `agy login --status`, and the CLI signs in by itself.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runCli, IS_WIN } = require('../claude/cli');

/** The oldest version with everything used here (`--no-server`, `usage --json`, `inheritMcp`). */
const MIN_VERSION = '1.6.0';
/** Versions this app was tested with (major.minor); others work but the card says so. */
const TESTED = ['1.6'];
const SERVER = 'deplaofiles';
const LOOKUP_AGENT = 'deplao-lookup';
const ANSWER_AGENT = 'deplao-answer';
const VIEW_AGENT = 'deplao-view';
// Printed when a run finds no usable sign-in; the CLI then opens the browser and waits for ever.
const AUTH_PROMPT = /authentication required|visit the URL to log in/i;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
// Sessions of this connection are saved with this mark, so they are never handed to Claude Code (or the other way round).
const SESSION_MARK = 'agy:';
// Prompt text for the AI (not shown to people, so not translated).
const DEFAULT_PROMPT = 'Trả lời tin nhắn của người dùng bằng ngôn ngữ của họ.';

/** The id a session is saved under, and back: the CLI's conversation id, or null for a session of another connection. */
const sessionOf = conversationId => `${SESSION_MARK}${conversationId}`;
const conversationOf = sessionId => {
  const s = String(sessionId || '');
  return s.startsWith(SESSION_MARK) && UUID.test(s.slice(SESSION_MARK.length)) ? s.slice(SESSION_MARK.length) : null;
};

function isFile(file) {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

function namesIn(dir) {
  try { return fs.readdirSync(dir); } catch { return []; }
}

function candidates(env = process.env) {
  const home = os.homedir();
  const name = IS_WIN ? 'agy.exe' : 'agy';
  const out = String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean).map(dir => path.join(dir, name));
  if (IS_WIN) {
    const local = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const packages = path.join(local, 'Microsoft', 'WinGet', 'Packages');
    out.push(path.join(local, 'Microsoft', 'WinGet', 'Links', name));
    // WinGet puts the CLI on PATH only for programs started after the install.
    for (const dir of namesIn(packages)) if (/^Google\.AntigravityCLI/i.test(dir)) out.push(path.join(packages, dir, name));
    out.push(path.join(local, 'agy', 'bin', name), path.join(local, 'Antigravity', name), path.join(home, '.local', 'bin', name));
  } else {
    out.push(path.join(home, '.local', 'bin', name), '/opt/homebrew/bin/agy', '/usr/local/bin/agy', '/usr/bin/agy');
  }
  return out;
}

/** The CLI to run: the configured path first (it must exist), else the first one found. */
function findAgy(configured, env = process.env) {
  if (configured) return { path: isFile(configured) ? configured : null, configured: true };
  return { path: candidates(env).find(isFile) || null, configured: false };
}

/**
 * Environment for the CLI: the user's, minus what would bill another way or talk to another service (API keys, Vertex
 * AI, a gateway) and a parent AI session's variables, so a turn really runs on the plan. Only the switch that says
 * where the sign-in is stored stays. No self-update in the middle of a turn.
 */
function agyEnv(env) {
  const out = {};
  for (const [k, v] of Object.entries(env || {})) {
    if (/^(GEMINI_|GOOGLE_|AGY_|ANTIGRAVITY_|ANTHROPIC_|CLAUDE)/i.test(k) && k.toUpperCase() !== 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE') continue;
    out[k] = v;
  }
  out.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
  return out;
}

/** "1.6.2" ≥ "1.6.0", by number. */
function atLeast(version, min) {
  const a = String(version).split('.').map(Number);
  const b = String(min).split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  return true;
}

/**
 * The agent file of a run. Without `excludeDefaultComponents` and both `inherit*` switches off, the user's own rules and
 * MCP servers would reach the AI (Deplao's own MCP server, which can send messages, may be one of them). Values are
 * written as JSON, which YAML reads.
 * @param {{ name: string, systemPrompt?: string, webSearch?: boolean, server?: { url: string, token: string, tools: string[] }|null }} spec
 */
function agentFile({ name, systemPrompt = '', webSearch = false, server = null }) {
  const head = [
    `name: ${name}`,
    `description: ${JSON.stringify(server ? 'Answers from a read-only project copy.' : 'Answers a message.')}`,
    `tools: ${JSON.stringify(webSearch ? ['search_web'] : [])}`,
    'excludeDefaultComponents: true',
    'inheritCustomizations: false',
    'inheritMcp: false',
    'mainAgent: true',
    'subagent: false',
    'commandExecutionPolicy: "off"',
  ];
  if (server) {
    head.push(
      'mcpServers:',
      `  - name: ${SERVER}`,
      `    serverUrl: ${JSON.stringify(server.url)}`,
      `    headers: ${JSON.stringify({ Authorization: `Bearer ${server.token}` })}`,
      // Eager: the tools themselves are offered, not a generic "call an MCP tool".
      `    tools: ${JSON.stringify(Object.fromEntries(server.tools.map(tool => [tool, { eager: true }])))}`,
    );
  }
  return ['---', ...head, '---', '', String(systemPrompt).trim() || DEFAULT_PROMPT, ''].join('\n');
}

/** Writes an agent file where the CLI looks for it, inside the run's folder. */
function writeAgent(dir, spec) {
  const agents = path.join(dir, '.agents', 'agents');
  fs.mkdirSync(agents, { recursive: true });
  fs.writeFileSync(path.join(agents, `${spec.name}.md`), agentFile(spec), 'utf8');
}

/**
 * Arguments of a run. The permissions repeat what the agent file already leaves out; `useG1Credits: false` keeps a turn
 * from spending bought credits once the plan's quota is used up.
 */
function agyArgs({ agent, model = '', conversationId = null }) {
  const lookup = agent === LOOKUP_AGENT;
  const deny = ['command(*)', 'write_file(*)', 'read_file(*)', 'read_url(*)', 'execute_url(*)'];
  const permissions = lookup ? { deny, allow: [`mcp(${SERVER}/*)`] } : { deny: [...deny, 'mcp(*)'] };
  return [
    '-p=', '--input-format', 'stream-json', '--output-format', 'stream-json', '--no-server', '--disable-slash-commands',
    '--agent', agent,
    ...(model ? ['--model', model] : []),
    ...(conversationId ? ['--conversation', conversationId] : []),
    '--settings', JSON.stringify({ agentMode: '', modelProvider: '', useG1Credits: false, permissions }),
  ];
}

/** One user message on stdin. */
function userLine(text) {
  return `${JSON.stringify({ event: 'user', message: { content: text } })}\n`;
}

/**
 * Reads the events of a run, one JSON object per line. `state` keeps what is needed at the end; the callbacks tell each
 * step as it happens. The tokens are added up step by step: `result.usage` counts the whole conversation, earlier runs
 * included.
 * @param {{ onDelta?: Function, onReply?: (text: string) => void, onTool?: (name: string) => void, onUserRead?: Function,
 *   onResult?: (result: any) => void }} [on] onReply = one answer or thought of the model is complete
 */
function readEvents(on = {}) {
  const state = { conversationId: null, model: null, result: null, usage: { input: 0, output: 0 } };
  const texts = new Map();
  const line = raw => {
    let ev;
    try { ev = JSON.parse(raw); } catch { return; }
    if (!ev || typeof ev !== 'object') return;
    if (UUID.test(ev.conversation_id || '')) state.conversationId = ev.conversation_id;
    if (ev.event === 'init') {
      state.model = (ev.init && ev.init.model) || null;
    } else if (ev.event === 'step_update' && ev.step_update) {
      const s = ev.step_update;
      const done = s.state !== 'ACTIVE';
      if (done && s.usage) {
        state.usage.input += Number(s.usage.input_tokens) || 0;
        state.usage.output += Number(s.usage.output_tokens) || 0;
      }
      if (s.step_type === 'agent_response') {
        if (s.text_delta) {
          texts.set(s.step_index, (texts.get(s.step_index) || '') + s.text_delta);
          if (on.onDelta) on.onDelta();
        }
        if (done) {
          const text = (texts.get(s.step_index) || '').trim();
          texts.delete(s.step_index);
          if (on.onReply) on.onReply(text);
        }
      } else if (s.step_type === 'tool' && !done) {
        if (on.onTool) on.onTool(String(s.tool_name || ''));
      } else if (s.step_type === 'user_input' && done) {
        if (on.onUserRead) on.onUserRead();
      }
    } else if (ev.event === 'result' && ev.result) {
      state.result = ev.result;
      if (UUID.test(ev.result.conversation_id || '')) state.conversationId = ev.result.conversation_id;
      if (on.onResult) on.onResult(ev.result);
    }
  };
  return { state, line };
}

/** What went wrong in a run, in the CLI's own words: the result's error, its AGY_ERROR line, else stderr as it is. */
function failureText(result, stderr) {
  const own = result && result.error ? (typeof result.error === 'string' ? result.error : JSON.stringify(result.error)) : '';
  const m = /AGY_ERROR:\s*(\{.*\})/.exec(String(stderr || ''));
  let coded = '';
  if (m) {
    try {
      const e = JSON.parse(m[1]);
      coded = [e.code_kind, e.short_error].filter(Boolean).join(': ');
    } catch { /* half a line */ }
  }
  return [own, coded].filter(Boolean).join(' · ') || String(stderr || '').trim();
}

/**
 * Starts one process of the CLI (runCli). `done` resolves when it has ended ({ code, stdout, stderr, aborted,
 * needsSignIn }) and rejects when it could not start; `stop()` ends it with everything it started. A run that finds no
 * usable sign-in is stopped at once: left alone it waits in the browser for ever.
 */
function startAgy({ file, args, input = '', cwd, env, signal, timeoutMs, spawn, onLine }) {
  const own = new AbortController();
  const stop = () => own.abort();
  let needsSignIn = false;
  if (signal) {
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  }
  const onStderr = all => {
    if (needsSignIn || !AUTH_PROMPT.test(all)) return;
    needsSignIn = true;
    stop();
  };
  const done = runCli({ file, args, input, cwd, env, timeoutMs, spawn, onLine, onStderr, signal: own.signal })
    .then(res => ({ ...res, needsSignIn, aborted: res.aborted && !needsSignIn }))
    .finally(() => { if (signal) signal.removeEventListener('abort', stop); });
  return { done, stop };
}

/** `agy login --status`: "Signed in as a@b.com (Google OAuth)." with exit 0, else exit 1; null when it did not run. */
function parseLogin(res) {
  if (!res) return null;
  if (res.code !== 0) return { signedIn: false, email: null };
  const m = /signed in as\s+([^\s()]+@[^\s()]+)/i.exec(res.stdout);
  return { signedIn: true, email: m ? m[1].replace(/[.,;]+$/, '') : null };
}

/** `agy models`: one "slug<TAB>Name (Effort)" per line, after a "Fetching..." line. */
function parseModels(stdout) {
  return String(stdout || '').split(/\r?\n/)
    .map(l => /^\s*([a-z][a-z0-9]*(?:[.-][a-z0-9]+)+)\s*\t\s*(\S.*?)\s*$/i.exec(l))
    .filter(Boolean)
    .map(([, value, label]) => ({ value, label }));
}

/**
 * `agy usage --json` → [{ id, group, window, used, resetAt }]: used in percent, group "gemini" for Google's own models
 * and "3p" for the others the plan offers; [] when it cannot be read.
 */
function parseQuota(stdout) {
  let json;
  try { json = JSON.parse(String(stdout || '').slice(String(stdout || '').indexOf('{'))); } catch { return []; }
  const data = (json && json.command && json.command.data) || (json && json.data) || json || {};
  const out = [];
  for (const g of Array.isArray(data.groups) ? data.groups : []) {
    for (const b of g && Array.isArray(g.buckets) ? g.buckets : []) {
      const left = Number(b && b.remaining_fraction);
      if (!b || !Number.isFinite(left)) continue;
      const id = String(b.id || '');
      const resetAt = Date.parse(b.reset_time);
      out.push({
        id, group: id.startsWith('3p') ? '3p' : 'gemini', window: b.window === '5h' || /5h/.test(id) ? '5h' : 'weekly',
        used: Math.round((1 - Math.min(1, Math.max(0, left))) * 100), resetAt: Number.isFinite(resetAt) ? resetAt : null,
      });
    }
  }
  return out;
}

module.exports = {
  MIN_VERSION, TESTED, SERVER, LOOKUP_AGENT, ANSWER_AGENT, VIEW_AGENT, AUTH_PROMPT, UUID,
  sessionOf, conversationOf, candidates, findAgy, agyEnv, atLeast, agentFile, writeAgent, agyArgs, userLine, readEvents, failureText, startAgy,
  parseLogin, parseModels, parseQuota,
};
