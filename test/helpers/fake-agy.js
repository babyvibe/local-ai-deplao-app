'use strict';
/**
 * Stand-in for Google's `agy` CLI in tests (run as: node fake-agy.js <agy args>). Every call is recorded in
 * $FAKE_AGY_LOG. It behaves like version 1.6.2 was seen to:
 *   --version, login --status ($FAKE_AGY_LOGIN = the email, empty = signed out), models ($FAKE_AGY_MODELS),
 *   usage --json ($FAKE_AGY_USAGE), conversations clean --yes <ids> ($FAKE_AGY_UNKNOWN = an id it does not have)
 *
 * Headless runs (-p= with stream-json both ways) read the agent file in their folder. Without an MCP server the answer
 * follows the first message:
 *   "ok ..."      → an answer                     "limit"      → the plan's quota is used up
 *   "login"       → asks for a sign-in and waits  "overloaded" → fails the first time ($FAKE_AGY_STATE), then answers
 *   "hang"        → starts a grandchild, writes both pids to $FAKE_AGY_PIDS, never answers
 *   "stay"        → answers, then never exits     "silent"     → success without a word
 * A model named in $FAKE_AGY_REFUSE is refused.
 *
 * With an MCP server (a lookup) it really calls it: $FAKE_AGY_CALLS (JSON [[tool, args], ...]), or without end with
 * $FAKE_AGY_ENDLESS ("obey" = until a tool says to answer now, "never" = on and on). Messages that come meanwhile are held
 * until its answer is done, then answered together ($FAKE_AGY_WORK_MS = how long it works after its calls,
 * $FAKE_AGY_LINGER_MS = how long it stays after its input was closed).
 *
 * `acp` is its Agent Client Protocol server (JSON-RPC lines both ways): one session per file, answered with the type and
 * size of what came in, or with the question about a file the session has seen. $FAKE_AGY_LOOK: "limit" → the quota is
 * used up, "silent" → no word, "hang" → never answers (its pid goes to $FAKE_AGY_PIDS), "ask" → wants a permission first,
 * "late" → the first look never ends, "model" → knows no model; $FAKE_AGY_LOOK_MS = how long a look takes.
 */
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const childProcess = require('node:child_process');
const crypto = require('node:crypto');

const args = process.argv.slice(2);
const env = process.env;
const argAfter = flag => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const line = o => process.stdout.write(`${JSON.stringify(o)}\n`);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const log = entry => { if (env.FAKE_AGY_LOG) fs.appendFileSync(env.FAKE_AGY_LOG, `${JSON.stringify({ args, ...entry })}\n`); };

if (args[0] === '--version') {
  process.stdout.write(`agy version ${env.FAKE_AGY_VERSION || '1.6.2'}\n`);
  process.exit(0);
} else if (args[0] === 'login') {
  log({});
  if (env.FAKE_AGY_LOGIN) process.stdout.write(`Signed in as ${env.FAKE_AGY_LOGIN} (Google OAuth).\n`);
  else process.stdout.write('Not signed in.\n');
  process.exit(env.FAKE_AGY_LOGIN ? 0 : 1);
} else if (args[0] === 'models') {
  log({});
  const list = env.FAKE_AGY_MODELS ? env.FAKE_AGY_MODELS.split(',') : ['gemini-4-neon-high', 'gemini-helium-low', 'gemini-helium-medium', 'gemini-4-hydrogen-low', 'claude-opus-5-5-low'];
  process.stdout.write(`Fetching available models...\n${list.map(m => `${m}\tModel ${m}`).join('\n')}\n`);
  process.exit(0);
} else if (args[0] === 'usage') {
  log({});
  process.stdout.write(env.FAKE_AGY_USAGE || '{}');
  process.exit(0);
} else if (args[0] === 'conversations') {
  log({});
  if (env.FAKE_AGY_UNKNOWN && args.includes(env.FAKE_AGY_UNKNOWN)) {
    process.stderr.write(`Error: conversation "${env.FAKE_AGY_UNKNOWN}" not found\n`);
    process.exit(1);
  }
  process.exit(0);
} else if (args[0] === 'acp') {
  acp();
} else {
  headless();
}

function acp() {
  const agent = argAfter('--agent');
  const agentFile = fs.readFileSync(path.join(process.cwd(), '.agents', 'agents', `${agent}.md`), 'utf8');
  const mode = env.FAKE_AGY_LOOK;
  const sessions = {};
  const refusals = [];
  const cancelled = [];
  let pending = '';
  let permission = null;
  let running = 0;
  let most = 0;
  const send = o => line({ jsonrpc: '2.0', ...o });
  const chunk = (sessionId, sessionUpdate, text) => send({ method: 'session/update', params: { sessionId, update: { sessionUpdate, content: { type: 'text', text } } } });

  const methods = {
    initialize: () => ({ protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true, embeddedContext: true } } }),
    'session/new': p => {
      const sessionId = crypto.randomUUID();
      sessions[sessionId] = { cwd: p.cwd, mcpServers: p.mcpServers, model: null, prompts: [] };
      return { sessionId, models: { availableModels: [] } };
    },
    'session/set_model': p => {
      if (mode === 'model') throw new Error(`unknown model ${p.modelId}`);
      sessions[p.sessionId].model = p.modelId;
      return {};
    },
    'session/prompt': async p => {
      const session = sessions[p.sessionId];
      const text = p.prompt.filter(b => b.type === 'text').map(b => b.text).join('\n');
      const file = p.prompt.find(b => b.type !== 'text');
      if (file) session.file = `${file.mimeType || file.resource.mimeType} ${Buffer.from(file.data || file.resource.blob, 'base64').length}`;
      session.prompts.push({ text, file: file ? file.type : null });
      running += 1;
      most = Math.max(most, running);
      if (mode === 'late' && Object.keys(sessions).length === 1) await new Promise(() => {});
      if (mode === 'hang') { fs.writeFileSync(env.FAKE_AGY_PIDS, JSON.stringify([process.pid])); await new Promise(() => {}); }
      await sleep(Number(env.FAKE_AGY_LOOK_MS) || 0);
      if (mode === 'ask') {
        send({ id: 'p1', method: 'session/request_permission', params: { sessionId: p.sessionId, options: [{ optionId: 'allow', kind: 'allow_once' }] } });
        refusals.push(await new Promise(resolve => { permission = resolve; }));
      }
      running -= 1;
      if (mode === 'limit') throw new Error('RESOURCE_EXHAUSTED: You have exhausted your quota on this model.');
      chunk(p.sessionId, 'agent_thought_chunk', 'đang nghĩ');
      const said = file ? `THẤY ${session.file}` : `TRẢ LỜI ${session.file}: ${text.split('\n')[0]}`;
      if (mode !== 'silent') for (const part of [said.slice(0, 6), said.slice(6)]) chunk(p.sessionId, 'agent_message_chunk', part);
      return { stopReason: 'end_turn', usage: { inputTokens: 1000, outputTokens: 50 } };
    },
  };

  process.stdin.on('data', d => {
    pending += d;
    let i;
    while ((i = pending.indexOf('\n')) >= 0) {
      const m = JSON.parse(pending.slice(0, i));
      pending = pending.slice(i + 1);
      if (m.method === undefined) { if (permission) permission(m); continue; }
      if (m.id === undefined) { cancelled.push(m.params.sessionId); continue; }
      Promise.resolve().then(() => methods[m.method](m.params)).then(
        result => send({ id: m.id, result }),
        err => send({ id: m.id, error: { code: -32603, message: err.message } }),
      );
    }
  });
  process.stdin.on('end', () => {
    log({ agent, agentFile, cwd: process.cwd(), sessions, refusals, cancelled, most, env: Object.keys(env).filter(k => /^(GEMINI_|GOOGLE_|AGY_|ANTIGRAVITY_|ANTHROPIC_|CLAUDE)/i.test(k)) });
    process.exit(0);
  });
}

function headless() {
  const agent = argAfter('--agent');
  const agentFile = fs.readFileSync(path.join(process.cwd(), '.agents', 'agents', `${agent}.md`), 'utf8');
  const url = (/serverUrl: "([^"]+)"/.exec(agentFile) || [])[1];
  const headers = JSON.parse((/headers: (\{.*\})/.exec(agentFile) || [])[1] || '{}');
  const conversation = argAfter('--conversation') || crypto.randomUUID();
  const model = argAfter('--model') || 'gemini-default';
  const received = [];
  const heard = [];
  const queue = [];
  let ended = false;
  let step = 0;
  let pending = '';
  let started = false;
  let total = { input_tokens: argAfter('--conversation') ? 5000 : 0, output_tokens: 0 };

  const event = update => line({ event: 'step_update', step_update: { conversation_id: conversation, step_index: step, ...update } });
  const result = (status, response, error) => line({ event: 'result', result: { conversation_id: conversation, status, response, ...(error ? { error } : {}), num_turns: 1, usage: total } });
  const spend = (input, output) => {
    total = { input_tokens: total.input_tokens + input, output_tokens: total.output_tokens + output };
    return { input_tokens: input, output_tokens: output, thinking_tokens: 1, cache_read_tokens: 0, total_tokens: input + output };
  };
  const reply = text => {
    step += 1;
    for (const part of [text.slice(0, 10), text.slice(10)]) if (part) event({ state: 'ACTIVE', step_type: 'agent_response', text_delta: part });
    event({ state: 'DONE', step_type: 'agent_response', usage: spend(100, 10) });
  };
  const readQueued = () => {
    const texts = queue.splice(0);
    received.push(...texts);
    step += 1;
    event({ state: 'DONE', step_type: 'user_input' });
    return texts;
  };
  const finish = code => {
    log({ cwd: process.cwd(), cwdFiles: fs.readdirSync(process.cwd()), agent, agentFile, input: received, conversation, heard, env: Object.keys(env).filter(k => /^(GEMINI_|GOOGLE_|AGY_|ANTIGRAVITY_|ANTHROPIC_|CLAUDE)/i.test(k)) });
    process.exit(code);
  };

  let rpcId = 0;
  const rpc = (method, params) => new Promise((resolve, reject) => {
    rpcId += 1;
    const req = http.request(url, { method: 'POST', agent: false, headers: { 'content-type': 'application/json', ...headers } }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', d => { body += d; });
      res.on('end', () => (res.statusCode === 200 ? resolve(JSON.parse(body).result) : reject(new Error(`HTTP ${res.statusCode}`))));
    });
    req.on('error', reject);
    req.end(JSON.stringify({ jsonrpc: '2.0', id: rpcId, method, params }));
  });
  const useTool = async (name, input) => {
    step += 1;
    event({ state: 'DONE', step_type: 'agent_response', usage: spend(200, 20) });
    step += 1;
    event({ state: 'ACTIVE', step_type: 'tool', tool_name: `mcp_deplaofiles_${name}` });
    const out = await rpc('tools/call', { name, arguments: input });
    event({ state: 'DONE', step_type: 'tool', tool_name: `mcp_deplaofiles_${name}` });
    const text = (out.content || []).map(c => c.text || `[${c.type} ${c.mimeType || (c.resource && c.resource.mimeType)}]`).join('\n');
    heard.push(text);
    return text;
  };

  const ANSWER = env.FAKE_AGY_ANSWER || ['Bạn vào Cài đặt → POS, bấm Đồng bộ lại.', '[NỘI BỘ]', 'LOẠI: hướng dẫn', 'ĐỘ CHẮC: 80', 'TÓM TẮT: Cách đồng bộ lại đơn POS.', 'TASK: không'].join('\n');
  const SHORT = env.FAKE_AGY_SHORT || 'Bản ngắn.';
  const answerTo = texts => (texts.some(x => /dài hơn mức người hỏi cần/.test(x)) ? SHORT : ANSWER);

  async function lookup() {
    await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {} });
    await rpc('tools/list', {});
    if (env.FAKE_AGY_ENDLESS) {
      for (let i = 0; i < 400; i++) {
        const said = await useTool('Grep', { pattern: `word${i}` });
        await sleep(20);
        if (env.FAKE_AGY_ENDLESS === 'obey' && /Trả lời ngay/.test(said)) return;
      }
      return;
    }
    const calls = env.FAKE_AGY_CALLS ? JSON.parse(env.FAKE_AGY_CALLS) : [['Grep', { pattern: 'syncOrders' }], ['Read', { file_path: 'app/src/pos/sync.ts' }]];
    for (const [name, input] of calls) await useTool(name, input);
  }

  async function main() {
    line({ event: 'init', conversation_id: conversation, init: { model, agent } });
    if (env.FAKE_AGY_REFUSE && env.FAKE_AGY_REFUSE.split(',').includes(model)) {
      result('ERROR', '', `invalid model selection (--model "${model}" --effort ""): model ${model} is not recognized as a known model`);
      finish(1);
      return;
    }
    const first = readQueued();
    const said = first[0].trim();
    if (url) {
      await lookup();
      await sleep(Number(env.FAKE_AGY_WORK_MS) || 0);
      reply(ANSWER);
      result('SUCCESS', ANSWER);
    } else if (argAfter('--conversation')) {
      if (env.FAKE_AGY_WRAP_FAIL) { result('ERROR', '', 'internal error'); finish(1); return; }
      reply(ANSWER);
      result('SUCCESS', ANSWER);
    } else if (said === 'limit') {
      process.stderr.write('AGY_ERROR: {"short_error":"You have exhausted your quota on this model.","code_kind":"RESOURCE_EXHAUSTED","retryable":false}\n');
      result('ERROR', '', 'RESOURCE_EXHAUSTED');
      finish(1);
      return;
    } else if (said === 'login') {
      process.stderr.write('Authentication required. Please visit the URL to log in: https://accounts.google.com/x\n');
      await sleep(60_000);
    } else if (said === 'overloaded') {
      if (!fs.existsSync(env.FAKE_AGY_STATE)) { fs.writeFileSync(env.FAKE_AGY_STATE, '1'); result('ERROR', '', 'UNAVAILABLE: the model is overloaded'); finish(1); return; }
      reply('Lần hai được');
      result('SUCCESS', 'Lần hai được');
    } else if (said === 'hang') {
      const child = childProcess.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      fs.writeFileSync(env.FAKE_AGY_PIDS, JSON.stringify([process.pid, child.pid]));
      setInterval(() => {}, 1000);
      return;
    } else if (said === 'silent') {
      result('SUCCESS', '');
    } else {
      // The check of a question before a support turn is answered as an ordinary question.
      const text = /bộ lọc an toàn/.test(agentFile) ? 'CHO' : said.startsWith('ok') ? 'Xin chào từ Antigravity' : `echo: ${said.slice(0, 40)}`;
      reply(text);
      result('SUCCESS', text);
      if (said === 'stay') { setInterval(() => {}, 1000); return; }
    }
    // Until stdin closes: messages that came meanwhile are the next turn.
    for (const until = Date.now() + 20_000; Date.now() < until;) {
      if (queue.length) {
        const text = answerTo(readQueued());
        reply(text);
        result('SUCCESS', text);
      }
      if (ended && !queue.length) break;
      await sleep(10);
    }
    await sleep(Number(env.FAKE_AGY_LINGER_MS) || 0);
    finish(0);
  }

  process.stdin.on('data', d => {
    pending += d;
    let i;
    while ((i = pending.indexOf('\n')) >= 0) {
      const raw = pending.slice(0, i).trim();
      pending = pending.slice(i + 1);
      if (raw) queue.push(JSON.parse(raw).message.content);
    }
    if (!started && queue.length) { started = true; main().catch(err => { process.stderr.write(String(err && err.stack)); process.exit(3); }); }
  });
  process.stdin.on('end', () => { ended = true; });
}
