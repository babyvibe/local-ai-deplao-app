'use strict';
/**
 * Stand-in for the `claude` CLI in tests (run as: node fake-claude.js <claude args>). It records how it was called in
 * $FAKE_CLAUDE_LOG and answers according to the prompt it reads on stdin:
 *   "ok ..."      → success result
 *   "limit"       → usage limit with a reset time
 *   "login"       → not signed in
 *   "garbage"     → not JSON, error on stderr, exit 2
 *   "overloaded"  → overloaded the first time (per $FAKE_CLAUDE_STATE file), then success
 *   "hang"        → starts a grandchild that never ends, writes both pids to $FAKE_CLAUDE_PIDS, never answers
 * `auth status --json` answers $FAKE_CLAUDE_AUTH (JSON) and `--version` prints a version.
 *
 * Support-group agent runs (`--output-format stream-json`): tool calls on the mirror, then the answer (a reply, then the [NỘI BỘ] notes). With
 * `--input-format stream-json` the input stays open like the real CLI: messages that arrive while it "works" (it waits
 * $FAKE_CLAUDE_INJECT_WAIT_MS after its tool calls) are read before the answer, echoed with --replay-user-messages; a
 * message after the answer gets one more answer; it exits when stdin closes.
 */
const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');

const args = process.argv.slice(2);
const logFile = process.env.FAKE_CLAUDE_LOG;

if (args[0] === '--version') {
  process.stdout.write('2.1.159 (Claude Code)\n');
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'status') {
  process.stdout.write(process.env.FAKE_CLAUDE_AUTH || JSON.stringify({ loggedIn: false }));
  process.exit(process.env.FAKE_CLAUDE_AUTH && JSON.parse(process.env.FAKE_CLAUDE_AUTH).loggedIn ? 0 : 1);
}

const argAfter = flag => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const line = o => process.stdout.write(`${JSON.stringify(o)}\n`);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function writeLog(input) {
  if (!logFile) return;
  const spIndex = args.indexOf('--system-prompt-file');
  const systemPrompt = spIndex >= 0 ? fs.readFileSync(args[spIndex + 1], 'utf8') : null;
  // Support-group runs add their rules to Claude Code's own prompt.
  const apIndex = args.indexOf('--append-system-prompt-file');
  const appendSystemPrompt = apIndex >= 0 ? fs.readFileSync(args[apIndex + 1], 'utf8') : null;
  fs.appendFileSync(logFile, `${JSON.stringify({
    args, cwd: process.cwd(), cwdFiles: fs.readdirSync(process.cwd()), input, systemPrompt, appendSystemPrompt,
    env: Object.keys(process.env).filter(k => /^(ANTHROPIC|CLAUDE)/i.test(k)),
  })}\n`);
}

const session = argAfter('--resume') || argAfter('--session-id') || 'sess-new';
// --tools "" = the wrap-up run after a step limit: no tool calls, only the answer (or a failure, on request).
const noTools = argAfter('--tools') === '';
const ANSWER = process.env.FAKE_CLAUDE_ANSWER || [
  'Anh vào Cài đặt → POS, bấm Đồng bộ lại.',
  '[NỘI BỘ]',
  'LOẠI: nghi lỗi', 'ĐỘ CHẮC: 80', 'TÓM TẮT: Đơn POS không đồng bộ khi mất mạng.',
  'CẦN HỎI THÊM: phiên bản app', 'KỸ THUẬT:', 'Lỗi ở app/src/pos/sync.ts:42, đường dẫn C:\\Work\\shop\\src\\pos.', 'TASK: có: Đồng bộ POS lỗi khi mất mạng',
].join('\n');
// Asked to write the answer again shorter (no tools, same session): $FAKE_CLAUDE_SHORT.
const SHORT = process.env.FAKE_CLAUDE_SHORT || 'Bản ngắn: vào Cài đặt → POS, bấm Đồng bộ lại.';
const answer = (text = ANSWER) => line({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: session, usage: { input_tokens: 900, output_tokens: 120 }, modelUsage: { 'claude-sonnet-x': {} } });

/** The lookup part of an agent run; false when it ends there (a failure or Claude Code's own step limit). */
function lookup() {
  line({ type: 'system', subtype: 'init', session_id: session, tools: noTools ? [] : ['Read', 'Grep', 'Glob'] });
  if (noTools && process.env.FAKE_CLAUDE_WRAP_FAIL) {
    line({ type: 'result', subtype: 'error_during_execution', is_error: true, result: '', session_id: session });
    return false;
  }
  if (!noTools) {
    line({ type: 'assistant', message: { content: [{ type: 'text', text: 'Đang tìm phần đồng bộ đơn' }, { type: 'tool_use', name: 'Grep', input: { pattern: 'syncOrders', path: 'app' } }] } });
    line({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: path.join(process.cwd(), 'app', 'src', 'pos', 'sync.ts') } }] } });
    line({ type: 'user', message: { content: [{ type: 'tool_result', is_error: false, content: 'ok' }] } });
  }
  return true;
}

function maxTurnsHit() {
  if (noTools || !process.env.FAKE_CLAUDE_MAX_TURNS) return false;
  // Claude Code's own step limit: the run ends without an answer.
  line({ type: 'result', subtype: 'error_max_turns', is_error: true, session_id: session, num_turns: 3, usage: { input_tokens: 500, output_tokens: 20 } });
  return true;
}

if (args.includes('--input-format') && argAfter('--input-format') === 'stream-json') {
  const replay = args.includes('--replay-user-messages');
  const queue = [];
  const received = [];
  let pending = '';
  let started = false;
  let ended = false;
  const textOf = m => {
    const c = m && m.message && m.message.content;
    return typeof c === 'string' ? c : Array.isArray(c) ? c.filter(b => b && b.type === 'text').map(b => b.text).join('\n') : '';
  };
  const readQueued = () => {
    for (const m of queue.splice(0)) {
      received.push(textOf(m));
      if (replay) line({ type: 'user', isReplay: true, message: m.message });
    }
  };
  const finish = code => { writeLog(received.join('\n---\n')); process.exit(code); };
  const run = async () => {
    readQueued();
    if (!lookup()) { finish(1); return; }
    const wait = Number(process.env.FAKE_CLAUDE_INJECT_WAIT_MS) || 0;
    for (const until = Date.now() + wait; Date.now() < until;) await sleep(20);
    readQueued();
    if (maxTurnsHit()) { finish(1); return; }
    answer();
    // Until stdin closes: a message that arrives after an answer gets an answer of its own.
    for (const idleUntil = Date.now() + 10_000; !ended && Date.now() < idleUntil;) {
      await sleep(20);
      if (queue.length) { readQueued(); answer(); }
    }
    finish(0);
  };
  process.stdin.on('data', d => {
    pending += d;
    let i;
    while ((i = pending.indexOf('\n')) >= 0) {
      const raw = pending.slice(0, i).trim();
      pending = pending.slice(i + 1);
      if (!raw) continue;
      try { queue.push(JSON.parse(raw)); } catch { /* not a message */ }
    }
    if (!started && queue.length) { started = true; run(); }
  });
  process.stdin.on('end', () => { ended = true; });
} else {
  let input = '';
  process.stdin.on('data', d => { input += d; });
  process.stdin.on('end', () => {
    writeLog(input);
    const ok = text => {
      process.stdout.write(JSON.stringify({
        type: 'result', subtype: 'success', is_error: false, result: text, num_turns: 1, session_id: 'sess-1',
        usage: { input_tokens: 40, cache_read_input_tokens: 10, cache_creation_input_tokens: 5, output_tokens: 7 },
        modelUsage: { 'claude-sonnet-x': {} }, total_cost_usd: 0.001,
      }));
      process.exit(0);
    };
    const fail = (text, status = null) => {
      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: text, api_error_status: status, num_turns: 1 }));
      process.exit(1);
    };
    const prompt = input.trim();
    if (args.includes('stream-json')) {
      if (!lookup()) process.exit(1);
      if (maxTurnsHit()) process.exit(1);
      answer(/dài hơn mức người hỏi cần/.test(prompt) ? SHORT : ANSWER);
      process.exit(0);
    }
    if (prompt.startsWith('ok')) ok('Xin chào từ Claude');
    else if (prompt === 'limit') fail(`Claude AI usage limit reached|${Math.floor(Date.now() / 1000) + 600}`, 429);
    else if (prompt === 'login') fail('Invalid API key · Please run /login');
    else if (prompt === 'garbage') { process.stdout.write('not json'); process.stderr.write('boom'); process.exit(2); }
    else if (prompt === 'overloaded') {
      const state = process.env.FAKE_CLAUDE_STATE;
      if (state && !fs.existsSync(state)) { fs.writeFileSync(state, '1'); fail('API Error: 529 overloaded', 529); }
      ok('Lần hai được');
    } else if (prompt === 'hang') {
      const child = childProcess.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      fs.writeFileSync(process.env.FAKE_CLAUDE_PIDS, JSON.stringify([process.pid, child.pid]));
      setInterval(() => {}, 1000);
    } else ok(`echo: ${prompt.slice(0, 40)}`);
  });
}
