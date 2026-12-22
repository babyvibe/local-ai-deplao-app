'use strict';
/**
 * One support-group turn on Google Antigravity: the same contract as runClaudeAgent (agent.js), so the runtime treats
 * both alike. The CLI runs in an empty folder with an agent that has no tools of its own; it reads the assistant's
 * project copy and the attachments only through this app's lookup server (lookup.js); pictures are looked at by a session
 * of their own (antigravity/viewer.js).
 *
 * The input stays open while it runs: messages the person adds meanwhile go in as further user messages (AgentInbox).
 * The CLI holds them until the answer it is working on is done, then answers again with everything, so the last answer
 * is the one that counts.
 *
 * Step and time limits end the lookup, not the turn: from there on every tool call answers "write your answer now".
 * A run that does not end by itself is stopped, and its conversation is asked once more by an agent without tools.
 */
const { AiError } = require('../errors');
const { t } = require('../t');
const { makeRunDir, removeDir } = require('../claude/cli');
const {
  LOOKUP_AGENT, ANSWER_AGENT, agyArgs, conversationOf, failureText, readEvents, sessionOf, startAgy, userLine, writeAgent,
} = require('../antigravity/cli');
const { mapAgyError } = require('../antigravity/errors');
const { createViewer } = require('../antigravity/viewer');
const { startLookup } = require('./lookup');
const { WRAP_UP_PROMPT } = require('./agent');

// One step = one round of tool calls; a round may hold several calls, so the call count only stops a runaway.
const CALLS_PER_STEP = 3;
// Calls that may still come after the limit was told, before the run is stopped.
const REFUSED_MAX = 6;
const WRAP_UP_MS = 90_000;
// After an answer while added messages are unread, how long to wait for the CLI to take them up; while one is still
// being checked (the AI classifier takes several seconds), how long the answer waits for it.
const INBOX_ACK_MS = 5000;
const INBOX_CHECK_MS = 30_000;
// The CLI ends within a second once its input is closed; when something of its own holds it up, it is stopped.
const EXIT_GRACE_MS = 2000;
// Prompt text for the AI (not shown to people, so not translated).
const REWRITE_ONLY = 'Không tra cứu nữa: chỉ viết lại câu trả lời như vừa được dặn.';

/**
 * @param {{
 *   agyPath: string, env: object, mirrorRoot: string, inputDir?: string|null, systemPrompt: string, prompt: string,
 *   model: string, resumeSessionId?: string|null, steps: number, timeoutMs: number, webSearch?: boolean,
 *   signal?: AbortSignal, spawn?: Function, wrapUpMs?: number, inbox?: import('./agent').AgentInbox,
 *   viewModel?: () => Promise<string>, onConversation?: (id: string) => void,
 *   onViewConversation?: (id: string, over: boolean) => void, onViewFailed?: (err: Error) => void,
 *   onTool?: (ev: { tool: string, rel: string, pattern?: string }) => void, onText?: (text: string) => void,
 *   onWrapUp?: () => void, onInboxRead?: () => void,
 *   shortenPrompt?: (text: string) => string|null, mergeShort?: (text: string, shorter: string) => string,
 *   onShorten?: () => void,
 * }} opts see runClaudeAgent; `onConversation` = the CLI saved a conversation under this id; `viewModel`, `onView...` = for
 *   the sessions that look at pictures (createViewer)
 * @returns {Promise<{ text: string, sessionId: string, usage: { input: number, output: number }, model: string,
 *   filesRead: string[], searches: string[], deniedReads: number, exitCode: number|null, limited: boolean }>}
 */
async function runAgyAgent(opts) {
  const steps = Math.max(3, opts.steps);
  const wrapUpMs = opts.wrapUpMs || WRAP_UP_MS;
  const work = makeRunDir('deplao-aitrenmay-agy-');
  let conversationId = conversationOf(opts.resumeSessionId);
  let limited = false;
  let rewriting = false;
  let lookup = null;
  let stopRun = () => {};
  const viewer = createViewer({
    agyPath: opts.agyPath, env: opts.env, model: opts.viewModel || (() => opts.model), spawn: opts.spawn, signal: opts.signal,
    onConversation: opts.onViewConversation, onFailed: opts.onViewFailed,
  });
  const spent = (...usages) => [viewer.usage, ...usages].reduce((sum, u) => ({ input: sum.input + u.input, output: sum.output + u.output }));

  /** The lookup ends here: the answer is written from what was read so far. */
  const limit = () => {
    if (limited) return;
    limited = true;
    lookup.finish(WRAP_UP_PROMPT);
    if (opts.onWrapUp) opts.onWrapUp();
  };

  /**
   * One process of the CLI: `text` goes in first, then what the inbox brings; `next(answer)` may ask for one more
   * answer. Resolves { first, second, state, res, stopped }: the last answer to the question, the answer to `next`, and
   * whether this app ended the run itself.
   */
  const run = async ({ agent, text, timeoutMs, inbox = null, next = null }) => {
    const answers = { first: null, second: null };
    let waiting = false;
    let stopped = false;
    let stdin = null;
    let proc = null;
    let ackTimer = null;
    let softTimer = null;
    let hardTimer = null;
    let userMessages = 0;
    let rounds = 0;

    const stop = () => { stopped = true; if (proc) proc.stop(); };
    const deadline = (ms, end = stop) => {
      if (hardTimer) clearTimeout(hardTimer);
      hardTimer = setTimeout(end, ms);
    };
    const endInput = () => {
      for (const timer of [ackTimer, softTimer]) if (timer) clearTimeout(timer);
      if (inbox) { inbox.onChange = null; inbox.close(); }
      if (!stdin) return;
      stdin.end();
      stdin = null;
      deadline(EXIT_GRACE_MS, () => proc.stop());
    };
    /** The answer stands: one more question on it, or the end. */
    const finish = () => {
      waiting = false;
      if (inbox) { inbox.onChange = null; inbox.close(); }
      const ask = next && stdin ? next(answers.first) : null;
      if (!ask) { endInput(); return; }
      rewriting = true;
      lookup.finish(REWRITE_ONLY);
      deadline(wrapUpMs);
      stdin.write(userLine(ask));
    };
    // After an answer: finish, unless an added message is unread (the CLI answers it next) or still being checked (it
    // goes in when the check ends); each wait is bounded.
    const settle = () => {
      if (!waiting) return;
      if (ackTimer) clearTimeout(ackTimer);
      ackTimer = null;
      if (!inbox || !inbox.waiting()) { finish(); return; }
      ackTimer = setTimeout(finish, inbox.pending > 0 ? INBOX_CHECK_MS : INBOX_ACK_MS);
    };
    if (inbox) inbox.onChange = settle;

    const events = readEvents({
      onReply: reply => {
        rounds += 1;
        if (rewriting) return;
        if (reply && opts.onText) opts.onText(reply);
        // This many rounds of lookups: the next call gets the limit as its answer.
        if (agent === LOOKUP_AGENT && (rounds >= steps || lookup.counts().calls >= steps * CALLS_PER_STEP)) lookup.finish(WRAP_UP_PROMPT);
      },
      onUserRead: () => {
        userMessages += 1;
        if (userMessages === 1 || !inbox || rewriting) return;
        inbox.read(inbox.unread[0]);
        if (opts.onInboxRead) opts.onInboxRead();
        // It is working on that message now: its next answer is the one that counts.
        waiting = false;
        if (ackTimer) { clearTimeout(ackTimer); ackTimer = null; }
      },
      onResult: result => {
        const answer = result.status === 'SUCCESS' ? String(result.response || '').trim() : '';
        if (!answer) { endInput(); return; }
        if (rewriting) { answers.second = answer; endInput(); return; }
        answers.first = answer;
        waiting = true;
        settle();
      },
    });

    deadline(timeoutMs);
    // Told a little before the time is up, so that the answer still fits in.
    if (agent === LOOKUP_AGENT) softTimer = setTimeout(() => lookup.finish(WRAP_UP_PROMPT), Math.max(timeoutMs * 0.8, timeoutMs - 60_000));
    try {
      proc = startAgy({
        file: opts.agyPath, args: agyArgs({ agent, model: opts.model, conversationId }), cwd: work, env: opts.env,
        signal: opts.signal, spawn: opts.spawn, onLine: events.line,
        input: w => {
          stdin = w;
          w.write(userLine(text));
          if (inbox) inbox.attach(added => { if (stdin) stdin.write(userLine(added)); });
        },
      });
      stopRun = stop;
      const res = await proc.done;
      return { ...answers, state: events.state, res, stopped };
    } catch (err) {
      throw new AiError('AI_UNAVAILABLE', t('Không chạy được Google Antigravity'), { original: String(err && err.message) });
    } finally {
      endInput();
      if (hardTimer) clearTimeout(hardTimer);
      if (events.state.conversationId) {
        conversationId = events.state.conversationId;
        if (opts.onConversation) opts.onConversation(conversationId);
      }
    }
  };

  try {
    lookup = await startLookup({
      mirrorRoot: opts.mirrorRoot,
      inputDir: opts.inputDir || null,
      view: viewer.look,
      onTool: opts.onTool,
      onRefused: () => {
        if (!rewriting) limit();
        if (lookup.counts().refused > REFUSED_MAX) stopRun();
      },
    });
    writeAgent(work, { name: LOOKUP_AGENT, systemPrompt: opts.systemPrompt, webSearch: !!opts.webSearch, server: lookup });
    writeAgent(work, { name: ANSWER_AGENT, systemPrompt: opts.systemPrompt });

    lookup.preload().catch(() => { /* looked at when the AI opens them */ });
    const inbox = opts.inbox || null;
    const first = await run({ agent: LOOKUP_AGENT, text: opts.prompt, timeoutMs: opts.timeoutMs, inbox, next: opts.shortenPrompt && (text => {
      const ask = opts.shortenPrompt(text);
      if (ask && opts.onShorten) opts.onShorten();
      return ask;
    }) });
    const cancelled = !!(opts.signal && opts.signal.aborted);
    const base = () => ({
      sessionId: conversationId ? sessionOf(conversationId) : null,
      filesRead: [...lookup.filesRead], searches: lookup.searches, deniedReads: lookup.counts().denied, exitCode: first.res.code,
    });

    if (!cancelled && first.first) {
      // A rewrite that failed or came out no shorter leaves the first answer as it was.
      const shorter = first.second && first.second.length < first.first.length ? first.second : null;
      return {
        ...base(), limited, shortened: !!shorter,
        text: shorter ? (opts.mergeShort ? opts.mergeShort(first.first, shorter) : shorter) : first.first,
        usage: spent(first.state.usage), model: first.state.model || opts.model,
      };
    }

    // Stopped at our own limit (never by the owner's "Dừng"), or ended without a word: one more run in the same
    // conversation, without tools.
    const { result } = first.state;
    const silent = !!result && result.status === 'SUCCESS';
    if (!cancelled && conversationId && (first.stopped || silent)) {
      limit();
      // Messages added too late for the lookup to read go with the request for the answer.
      const late = inbox ? inbox.leftovers() : [];
      const wrap = await run({ agent: ANSWER_AGENT, text: [WRAP_UP_PROMPT, ...late].join('\n\n'), timeoutMs: wrapUpMs }).catch(() => null);
      if (wrap && wrap.first) {
        return {
          ...base(), limited: true, text: wrap.first,
          usage: spent(first.state.usage, wrap.state.usage),
          model: wrap.state.model || first.state.model || opts.model,
        };
      }
    }

    if (opts.signal && opts.signal.aborted) throw Object.assign(new AiError('AI_TIMEOUT', t('Đã dừng')), base());
    if (first.stopped) throw Object.assign(new AiError('AI_TIMEOUT', t('Trợ lý chạy quá lâu, đã dừng')), base());
    const text = silent ? t('Google Antigravity không trả kết quả') : failureText(result, first.res.stderr) || t('Google Antigravity không trả kết quả');
    throw Object.assign(mapAgyError({ text, exitCode: first.res.code, needsSignIn: first.res.needsSignIn }), base());
  } finally {
    if (lookup) lookup.close();
    viewer.close();
    removeDir(work);
  }
}

module.exports = { runAgyAgent };
