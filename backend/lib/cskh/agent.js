'use strict';
/**
 * One support-group turn on Claude Code with read-only tools (gate 4) inside the assistant's mirror (gate 3):
 *
 *   cwd = <mirror root>     (the AI sees "app/...", "plugin/...", never the owner's real folders)
 *   claude -p --output-format stream-json --verbose --tools "Read,Grep,Glob" --permission-mode dontAsk --max-turns <steps>
 *          --disallowedTools "Bash,Edit,Write,NotebookEdit,WebFetch,WebSearch,mcp__*" --strict-mcp-config
 *          --setting-sources project --disable-slash-commands --settings <deny secrets, no hooks>
 *          --append-system-prompt-file <rules> --model <m> [--effort <level>] [--add-dir <turn inputs>]
 *          --input-format stream-json --replay-user-messages (--session-id <new> | --resume <old>)
 *
 * The input stays open while it runs: messages the person adds meanwhile go in as further user messages (AgentInbox),
 * Claude Code reads them after its current step and answers them together with the question.
 *
 * dontAsk refuses anything that would need a click (reads outside the working folders included). The stream gives every
 * tool call, so the turn records which files were read and which words were searched, and the "Ngắn" progress mode
 * turns them into "đang tìm trong phần POS" without any AI-written text.
 *
 * Step and time limits end the lookup, not the turn: the same session is resumed once with no tools at all
 * (--tools "") and asked to answer from what it has read, so the group gets an answer marked "chưa chắc" instead of an
 * error. Claude Code accepts that resume after --max-turns and after a run killed in the middle of a tool call.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { AiError } = require('../errors');
const { t } = require('../t');
const { runCli, makeRunDir, removeDir } = require('../claude/cli');
const { mapClaudeError } = require('../claude/errors');
const { breakFileMentions } = require('../mapping');
const { cleanEnv, mainModel, EFFORTS } = require('../providers/claude');

const READ_TOOLS = 'Read,Grep,Glob';
const ALWAYS_DENIED = 'Bash,Edit,Write,NotebookEdit,WebFetch,mcp__*';
// One step = one round of tool calls; a round may hold several calls, so the call count only stops a runaway.
const CALLS_PER_STEP = 3;
const WRAP_UP_MS = 90_000;
// Prompt text for the AI (not shown to people, so not translated).
const WRAP_UP_PROMPT = 'Đã hết số bước tra cứu của lượt này, không gọi thêm công cụ được nữa. Trả lời ngay theo đúng định dạng đã dặn, chỉ dựa trên những gì đã đọc; phần chưa có bằng chứng thì ghi rõ "chưa chắc" và nói cần kiểm tra thêm gì.';

// After an answer while added messages are still unread, how long to wait for Claude Code to pick them up; while one
// is still being checked (the AI classifier takes several seconds), how long the answer waits for it.
const INBOX_ACK_MS = 5000;
const INBOX_CHECK_MS = 30_000;

/** One user message for `--input-format stream-json`. */
function userLine(text) {
  return `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } })}\n`;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.filter(b => b && b.type === 'text').map(b => b.text).join('\n') : '';
}

/**
 * Messages added to a running lookup, like typing to Claude Code while it works: Claude Code reads them after its
 * current step and answers everything at once. Before the run starts they wait here; after the run they are refused
 * (send() → false), so the caller starts a new turn instead. A message still being checked holds a reservation, so an
 * answer that comes meanwhile waits for it (up to INBOX_CHECK_MS) instead of closing the input. Messages sent but not
 * yet read when the lookup stops are handed back (leftovers()) for the answer written after a limit.
 */
class AgentInbox {
  constructor() {
    this.writer = null;
    this.queued = [];
    this.unread = [];
    this.pending = 0;
    this.closed = false;
    this.onChange = null;
  }

  /** A message on its way (being checked): false when the lookup has already ended. */
  reserve() {
    if (this.closed) return false;
    this.pending += 1;
    return true;
  }

  /** The reserved message was sent or refused. */
  release() {
    if (this.pending > 0) this.pending -= 1;
    if (this.onChange) this.onChange();
  }

  send(message) {
    if (this.closed || !message) return false;
    const text = breakFileMentions(message);
    if (this.writer) { this.unread.push(text); this.writer(text); } else this.queued.push(text);
    return true;
  }

  attach(writer) {
    this.writer = writer;
    for (const text of this.queued.splice(0)) { this.unread.push(text); writer(text); }
  }

  /** Claude Code echoed a message it read (--replay-user-messages). */
  read(text) {
    const i = this.unread.indexOf(text);
    if (i >= 0) this.unread.splice(i, 1);
  }

  waiting() {
    return this.unread.length > 0 || this.pending > 0;
  }

  close() {
    this.closed = true;
    this.writer = null;
  }

  leftovers() {
    return [...this.queued, ...this.unread];
  }
}

/** Claude Code settings for the run: secret files denied for every tool, no hooks at all. */
function runSettings() {
  const patterns = ['**/.env', '**/.env.*', '**/*.pem', '**/*.key', '**/*.p12', '**/*.pfx', '**/id_rsa*', '**/id_ed25519*', '**/*secret*', '**/*credential*', '**/.npmrc', '**/.netrc'];
  const deny = [];
  for (const p of patterns) for (const tool of ['Read', 'Grep', 'Glob']) deny.push(`${tool}(${p})`);
  return { permissions: { deny, defaultMode: 'dontAsk' }, disableAllHooks: true };
}

/** Relative path inside the mirror for a tool argument ("" when it points elsewhere). */
function mirrorRelative(mirrorRoot, p) {
  if (typeof p !== 'string' || !p) return '';
  const abs = path.isAbsolute(p) ? path.resolve(p) : path.resolve(mirrorRoot, p);
  const root = path.resolve(mirrorRoot);
  if (abs === root) return '.';
  if (!abs.startsWith(root + path.sep)) return '';
  return abs.slice(root.length + 1).split(path.sep).join('/');
}

function usageOf(result) {
  const usage = (result && result.usage) || {};
  return {
    input: (Number(usage.input_tokens) || 0) + (Number(usage.cache_read_input_tokens) || 0) + (Number(usage.cache_creation_input_tokens) || 0),
    output: Number(usage.output_tokens) || 0,
  };
}

/**
 * @param {{
 *   claudePath: string, env?: object, mirrorRoot: string, inputDir?: string|null, systemPrompt: string, prompt: string,
 *   model: string, effort?: string, resumeSessionId?: string|null, steps: number, timeoutMs: number, webSearch?: boolean,
 *   signal?: AbortSignal, spawn?: Function, wrapUpMs?: number, inbox?: AgentInbox,
 *   onTool?: (ev: { tool: string, rel: string, pattern?: string }) => void, onText?: (text: string) => void,
 *   onWrapUp?: () => void, onInboxRead?: () => void,
 *   shortenPrompt?: (text: string) => string|null, mergeShort?: (text: string, shorter: string) => string,
 *   onShorten?: () => void,
 * }} opts `shortenPrompt`: what to ask when the answer is longer than its question needs (null = keep it); the shorter
 *   answer comes from one more run on the same session without tools, and `mergeShort` puts it into the first one
 * @returns {Promise<{ text: string, sessionId: string, usage: { input: number, output: number }, model: string,
 *   filesRead: string[], searches: string[], deniedReads: number, exitCode: number|null, limited: boolean }>}
 */
async function runClaudeAgent(opts) {
  const work = makeRunDir('deplao-aitrenmay-agent-');
  const promptFile = path.join(work, 'rules.md');
  fs.writeFileSync(promptFile, opts.systemPrompt || '', 'utf8');
  const steps = Math.max(3, opts.steps);
  const baseArgs = [
    '-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'dontAsk',
    '--strict-mcp-config', '--setting-sources', 'project', '--disable-slash-commands',
    '--settings', JSON.stringify(runSettings()),
    '--append-system-prompt-file', promptFile,
    '--model', opts.model,
  ];
  if (EFFORTS.includes(opts.effort)) baseArgs.push('--effort', opts.effort);
  if (opts.inputDir) baseArgs.push('--add-dir', opts.inputDir);

  const filesRead = new Set();
  const searches = [];
  let deniedReads = 0;
  let toolCalls = 0;
  let stoppedForSteps = false;
  const env = cleanEnv(opts.env || process.env);

  /**
   * One CLI run; returns its last result event (if any), the usage of all its results and how it ended. With an inbox
   * the input is stream-json and stays open: messages added while it runs go in, and stdin closes once an answer comes
   * with nothing unread left (Claude Code answers a message it read after an answer with one more result).
   */
  const run = async ({ args, input, timeoutMs, countTools, inbox = null }) => {
    let result = null;
    const usages = [];
    let initSession = null;
    let stdin = null;
    let ackTimer = null;
    const local = new AbortController();
    const onAbort = () => local.abort();
    if (opts.signal) {
      if (opts.signal.aborted) local.abort();
      else opts.signal.addEventListener('abort', onAbort, { once: true });
    }
    const endInput = () => {
      if (ackTimer) { clearTimeout(ackTimer); ackTimer = null; }
      if (inbox) { inbox.onChange = null; inbox.close(); }
      if (stdin) { stdin.end(); stdin = null; }
    };
    // After an answer: close the input, unless an added message is unread (Claude Code answers it next) or still being
    // checked (it goes in when the check ends); each wait is bounded.
    let answered = false;
    const settle = () => {
      if (!answered || !inbox) return;
      if (!inbox.waiting()) { endInput(); return; }
      if (ackTimer) clearTimeout(ackTimer);
      ackTimer = setTimeout(() => { ackTimer = null; endInput(); }, inbox.pending > 0 ? INBOX_CHECK_MS : INBOX_ACK_MS);
    };
    if (inbox) inbox.onChange = settle;
    const onLine = line => {
      let ev;
      try { ev = JSON.parse(line); } catch { return; }
      if (ev.type === 'system' && ev.subtype === 'init') {
        initSession = ev.session_id || null;
      } else if (ev.type === 'assistant' && ev.message && Array.isArray(ev.message.content)) {
        for (const block of ev.message.content) {
          if (block.type === 'text' && typeof block.text === 'string' && block.text.trim() && opts.onText) opts.onText(block.text.trim());
          if (block.type !== 'tool_use') continue;
          const input = block.input || {};
          const rel = mirrorRelative(opts.mirrorRoot, input.file_path || input.path || '');
          if (block.name === 'Read' && rel) filesRead.add(rel);
          if ((block.name === 'Grep' || block.name === 'Glob') && typeof input.pattern === 'string') searches.push(input.pattern.slice(0, 120));
          if (opts.onTool) opts.onTool({ tool: block.name, rel, pattern: typeof input.pattern === 'string' ? input.pattern : undefined });
          if (countTools && ++toolCalls > steps * CALLS_PER_STEP) {
            stoppedForSteps = true;
            local.abort();
          }
        }
      } else if (ev.type === 'user' && ev.message && ev.isReplay) {
        // A message of ours that Claude Code has now read.
        if (inbox) {
          inbox.read(textOf(ev.message.content));
          if (opts.onInboxRead) opts.onInboxRead();
          // It is working on that message now: its next result is the answer.
          if (answered) {
            answered = false;
            if (ackTimer) { clearTimeout(ackTimer); ackTimer = null; }
          }
        }
      } else if (ev.type === 'user' && ev.message && Array.isArray(ev.message.content)) {
        for (const block of ev.message.content) {
          if (block && block.type === 'tool_result' && block.is_error && /permission|denied|outside|not allowed/i.test(JSON.stringify(block.content || ''))) deniedReads++;
        }
      } else if (ev.type === 'result') {
        result = ev;
        usages.push(usageOf(ev));
        // A failure ends the input; an answer ends it unless an added message is on its way (settle()).
        if (!inbox || ev.is_error || ev.subtype !== 'success') endInput();
        else { answered = true; settle(); }
      }
    };
    const stdinInput = inbox
      ? w => {
        stdin = w;
        w.write(userLine(breakFileMentions(input)));
        inbox.attach(text => { if (stdin) stdin.write(userLine(text)); });
      }
      : breakFileMentions(input);
    try {
      const res = await runCli({ file: opts.claudePath, args, input: stdinInput, cwd: opts.mirrorRoot, env, signal: local.signal, timeoutMs, spawn: opts.spawn, onLine });
      const usage = usages.reduce((a, u) => ({ input: a.input + u.input, output: a.output + u.output }), { input: 0, output: 0 });
      return { res, result, usage, initSession };
    } catch (err) {
      throw new AiError('AI_UNAVAILABLE', t('Không chạy được Claude Code'), { original: String(err && err.message) });
    } finally {
      endInput();
      if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
    }
  };

  try {
    const newSession = opts.resumeSessionId ? null : crypto.randomUUID();
    const tools = opts.webSearch ? `${READ_TOOLS},WebSearch` : READ_TOOLS;
    // The lookup takes stream-json input so messages sent meanwhile reach it (opts.inbox).
    const inbox = opts.inbox || null;
    const first = await run({
      args: [
        ...baseArgs, '--tools', tools, '--max-turns', String(steps),
        '--disallowedTools', opts.webSearch ? ALWAYS_DENIED : `${ALWAYS_DENIED},WebSearch`,
        ...(inbox ? ['--input-format', 'stream-json', '--replay-user-messages'] : []),
        ...(opts.resumeSessionId ? ['--resume', opts.resumeSessionId] : ['--session-id', newSession]),
      ],
      input: opts.prompt, timeoutMs: opts.timeoutMs, countTools: true, inbox,
    });
    const { res, result } = first;
    const sessionId = (result && result.session_id) || first.initSession || opts.resumeSessionId || newSession;
    const base = { sessionId, filesRead: [...filesRead], searches, deniedReads, exitCode: res.code };
    const cancelled = !!(opts.signal && opts.signal.aborted);

    if (!cancelled && result && !result.is_error && result.subtype === 'success') {
      const text = String(result.result || '').trim();
      const done = { ...base, text, usage: first.usage, model: mainModel(result.modelUsage, opts.model), limited: false, shortened: false };
      const ask = opts.shortenPrompt ? opts.shortenPrompt(text) : null;
      if (!ask || (opts.signal && opts.signal.aborted)) return done;
      if (opts.onShorten) opts.onShorten();
      const again = await run({
        args: [...baseArgs, '--tools', '', '--max-turns', '1', '--disallowedTools', `${ALWAYS_DENIED},WebSearch`, '--resume', sessionId],
        input: ask, timeoutMs: opts.wrapUpMs || WRAP_UP_MS, countTools: false,
      }).catch(() => null);
      const r = again && again.result;
      const shorter = r && !r.is_error && r.subtype === 'success' ? String(r.result || '').trim() : '';
      // A rewrite that failed or came out no shorter leaves the first answer as it was.
      if (!shorter || shorter.length >= text.length) return done;
      return {
        ...done, sessionId: r.session_id || sessionId, shortened: true,
        text: opts.mergeShort ? opts.mergeShort(text, shorter) : shorter,
        usage: { input: first.usage.input + again.usage.input, output: first.usage.output + again.usage.output },
      };
    }

    // Our own step or time limit (never the owner's "Dừng"): one more run on the same session, without tools.
    const limitHit = stoppedForSteps || (result && result.subtype === 'error_max_turns') || (res.aborted && !result);
    if (limitHit && !cancelled) {
      if (opts.onWrapUp) opts.onWrapUp();
      // Messages added too late for the lookup to read go with the request for the answer.
      const late = inbox ? inbox.leftovers() : [];
      const wrapPrompt = late.length ? `${WRAP_UP_PROMPT}\n\n${late.join('\n\n')}` : WRAP_UP_PROMPT;
      const wrap = await run({
        args: [...baseArgs, '--tools', '', '--max-turns', '1', '--disallowedTools', `${ALWAYS_DENIED},WebSearch`, '--resume', sessionId],
        input: wrapPrompt, timeoutMs: opts.wrapUpMs || WRAP_UP_MS, countTools: false,
      }).catch(() => null);
      const w = wrap && wrap.result;
      if (w && !w.is_error && w.subtype === 'success' && String(w.result || '').trim()) {
        const u1 = first.usage;
        const u2 = wrap.usage;
        return {
          ...base, filesRead: [...filesRead], sessionId: w.session_id || sessionId,
          text: String(w.result).trim(), usage: { input: u1.input + u2.input, output: u1.output + u2.output },
          model: mainModel(w.modelUsage, opts.model), limited: true,
        };
      }
    }

    if (cancelled) throw Object.assign(new AiError('AI_TIMEOUT', t('Đã dừng')), base);
    if (limitHit && (stoppedForSteps || (result && result.subtype === 'error_max_turns'))) throw Object.assign(new AiError('AI_TIMEOUT', t('Tra cứu quá {{n}} bước, đã dừng', { n: steps })), base);
    if (res.aborted) throw Object.assign(new AiError('AI_TIMEOUT', t('Trợ lý chạy quá lâu, đã dừng')), base);
    if (!result) throw Object.assign(mapClaudeError({ text: res.stderr || t('Claude Code không trả kết quả'), exitCode: res.code }), base);
    throw Object.assign(mapClaudeError({ text: result.result || result.subtype || res.stderr, status: result.api_error_status || null, exitCode: res.code }), base);
  } finally {
    removeDir(work);
  }
}

module.exports = { runClaudeAgent, runSettings, mirrorRelative, AgentInbox, WRAP_UP_PROMPT, EFFORTS };
