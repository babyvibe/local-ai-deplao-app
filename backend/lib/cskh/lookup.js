'use strict';
/**
 * Read-only access to an assistant's project copy (mirror.js) for an AI that gets no file tools of its own (Google
 * Antigravity: agyAgent.js): a small MCP server inside the app, on 127.0.0.1 with a new port and key for every
 * question, offering Read, Grep and Glob. They are named like Claude Code's tools, so one prompt fits both.
 *
 * Two places exist for it and nothing else: the project copy ("app/src/...") and what came with the question
 * ("_dinh-kem/..."). Paths of the machine are neither accepted nor shown.
 *
 * Pictures and PDF files are told in words by another AI that looks at them (`view`, antigravity/viewer.js): the CLI only
 * passes very small ones on to the model.
 *
 * The end of a lookup is kept here too: after finish() every call answers "write your answer now", so the AI ends by
 * itself, with everything it has read, instead of being cut off.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const vm = require('node:vm');
const { SECRET_FILE } = require('./mirror');

const ATTACHED = '_dinh-kem';
// The CLI cuts a tool result at about 10 KB, out of its middle: results stay below that and say how to read on.
const RESULT_BYTES = 9500;
const LINE_CHARS = 1500;
const MATCH_CHARS = 300;
const PICTURE_BYTES = 8 * 1024 * 1024;
// Pictures the CLI still passes on as they are (measured: 9,000 bytes yes, 12,000 no).
const INLINE_BYTES = 9000;
// Pictures of the question that are looked at before the AI asks for them.
const PRELOAD = 4;
const FILE_BYTES = 4 * 1024 * 1024;
// A search reads this many files at a time (the app stays responsive between them) and ends after SEARCH_MS.
const BATCH_FILES = 64;
const SEARCH_MS = 20_000;
// One batch may match this long: a pattern that backtracks without end is stopped.
const MATCH_MS = 1500;

const TOOLS = [
  {
    name: 'Read',
    description: 'Read one file of the project copy, or an attachment. Text comes with line numbers, about 200 lines at a time: find the place with Grep first, or read on with offset. A picture or PDF comes as a description with all the text in it; ask about a detail of it with question.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: `Path as listed by Grep and Glob, for example app/src/orders/list.ts or ${ATTACHED}/01-photo.jpg` },
        offset: { type: 'integer', description: 'First line to read (default 1)' },
        limit: { type: 'integer', description: 'How many lines at most' },
        question: { type: 'string', description: 'For a picture or PDF: what you want to know about it, when the description does not say' },
      },
      required: ['file_path'],
    },
  },
  {
    name: 'Grep',
    description: 'Search the files of the project copy line by line with a regular expression (JavaScript syntax).',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'The regular expression' },
        path: { type: 'string', description: 'Folder or file to search in (default: the whole project copy)' },
        glob: { type: 'string', description: 'Only files whose name or path matches, for example *.ts or app/src/**/*.tsx' },
        output_mode: { type: 'string', enum: ['content', 'files', 'count'], description: 'content (default): the matching lines; files: only the file names; count: matches per file' },
        ignore_case: { type: 'boolean', description: 'Upper and lower case are the same' },
        context: { type: 'integer', description: 'Lines to show before and after each match (0 to 5)' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'Glob',
    description: 'List files of the project copy by name, for example *order*.ts or app/src/**/*.tsx',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'The name pattern' },
        path: { type: 'string', description: 'Folder to look in (default: the whole project copy)' },
      },
      required: ['pattern'],
    },
  },
];

// Runs in its own context, so that a time limit can stop it: the lines of each text that match, by index.
const MATCHER = new vm.Script(`(() => {
  const re = new RegExp(source, flags);
  return texts.map(text => {
    const hits = [];
    text.split(/\\r?\\n/).forEach((line, i) => { if (re.test(line)) hits.push(i); });
    return hits;
  });
})()`);

class TooSlow extends Error {}

const escapeRegex = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A matcher for one search; an unreadable pattern is taken as plain text (`literal`). */
function matcher(pattern, { ignoreCase = false } = {}) {
  // Written for ripgrep: "(?i)" in front is a flag of its own in JavaScript.
  const inline = /^\(\?i\)/.test(pattern);
  let source = inline ? pattern.slice(4) : pattern;
  let literal = false;
  try { RegExp(source); } catch { source = escapeRegex(source); literal = true; }
  const context = vm.createContext({ source, flags: ignoreCase || inline ? 'i' : '', texts: [] });
  return {
    literal,
    hits(texts) {
      context.texts = texts;
      try {
        return MATCHER.runInContext(context, { timeout: MATCH_MS });
      } catch (err) {
        if (err && err.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw new TooSlow();
        throw err;
      } finally {
        context.texts = [];
      }
    },
  };
}

/** "app/**\/*.{ts,tsx}" as a regular expression over whole paths; without a "/" it matches names in any folder. */
function globSource(glob) {
  const src = String(glob).trim().slice(0, 300).replace(/\\/g, '/').replace(/^(?:\.?\/)+/, '');
  const convert = part => {
    let out = '';
    for (let i = 0; i < part.length; i++) {
      const c = part[i];
      if (c === '*' && part[i + 1] === '*') {
        while (part[i + 1] === '*') i++;
        if (part[i + 1] === '/') { out += '(?:.*/)?'; i++; } else out += '.*';
      } else if (c === '*') out += '[^/]*';
      else if (c === '?') out += '[^/]';
      else if (c === '{' && part.indexOf('}', i) > 0) {
        const end = part.indexOf('}', i);
        out += `(?:${part.slice(i + 1, end).split(',').map(convert).join('|')})`;
        i = end;
      } else out += escapeRegex(c);
    }
    return out;
  };
  return `^${src.includes('/') ? '' : '(?:.*/)?'}${convert(src)}$`;
}

/** What a file holds when it is not text: a picture type the AI can see, a PDF, or something it cannot be shown. */
function kindOfBytes(buf) {
  const head = buf.subarray(0, 16).toString('latin1');
  if (head.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (head.startsWith('\x89PNG')) return 'image/png';
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'image/webp';
  if (head.startsWith('%PDF')) return 'application/pdf';
  if (isUtf16(buf)) return 'text';
  return buf.subarray(0, 8000).includes(0) || head.startsWith('GIF8') ? 'binary' : 'text';
}

/** Logs written by PowerShell are UTF-16. */
const isUtf16 = buf => buf[0] === 0xff && buf[1] === 0xfe;
const textOf = buf => buf.toString(isUtf16(buf) ? 'utf16le' : 'utf8').replace(/^\uFEFF/, '');

const bytes = s => Buffer.byteLength(s) + 1;
const cut = (s, max) => (s.length > max ? `${s.slice(0, max)}… (${s.length} characters)` : s);
/** The beginning of `s` that fits in `max` bytes ("…" included), never half a character. */
const cutBytes = (s, max) => (Buffer.byteLength(s) > max ? `${Buffer.from(s).subarray(0, max - 3).toString('utf8').replace(/\uFFFD+$/, '')}…` : s);
const say = text => ({ content: [{ type: 'text', text }] });
const wrong = text => ({ ...say(text), isError: true });

/** As many of `rows` as fit in `room` bytes. */
function fit(rows, room) {
  const out = [];
  let used = 0;
  for (const row of rows) {
    used += bytes(row);
    if (used > room) break;
    out.push(row);
  }
  return out;
}

async function walk(dir, base, out) {
  let entries = [];
  try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const rel = base ? `${base}/${e.name}` : e.name;
    if (e.isDirectory()) await walk(path.join(dir, e.name), rel, out);
    else if (e.isFile()) out.push(rel);
  }
  return out;
}

/**
 * @param {{ mirrorRoot: string, inputDir?: string|null, searchMs?: number,
 *   view?: (what: { name: string, kind: string, data: Buffer, question?: string }) => Promise<string>,
 *   onTool?: (ev: { tool: string, rel: string, pattern?: string }) => void, onRefused?: () => void }} opts
 *   view = tells in words what a picture or PDF shows; onTool = a lookup is about to run (`rel` = its place in the project
 *   copy, '' elsewhere); onRefused = a call after finish()
 */
async function startLookup({ mirrorRoot, inputDir = null, searchMs = SEARCH_MS, view = null, onTool = null, onRefused = null }) {
  const token = crypto.randomBytes(24).toString('hex');
  const filesRead = new Set();
  const searches = [];
  /** name → what the picture shows (a promise), so that it is looked at once. */
  const looks = new Map();
  let denied = 0;
  let calls = 0;
  let refused = 0;
  let note = '';
  let projectFiles = null;

  /** Where an argument points: { root, rel, name (as the AI sees it), attached }, or null outside the two places. */
  const place = arg => {
    const raw = String(arg === undefined || arg === null ? '' : arg).trim().replace(/\\/g, '/');
    if (/^[a-z]+:/i.test(raw) || raw.startsWith('//') || raw.startsWith('~') || raw.includes('\0')) return null;
    // "/app/x" is "app/x": the project copy is the only root there is.
    const name = path.posix.normalize(`./${raw}`).replace(/^\.?\/+|\/+$/g, '').replace(/^\.$/, '');
    if (name === '..' || name.startsWith('../')) return null;
    if (name !== ATTACHED && !name.startsWith(`${ATTACHED}/`)) return { root: mirrorRoot, rel: name, name, attached: false };
    return inputDir ? { root: inputDir, rel: name.slice(ATTACHED.length + 1), name, attached: true } : null;
  };

  /** What is really there, links followed: { abs, stat }, null when nothing is, 'outside' when a link leads out. */
  const look = async at => {
    try {
      const root = await fs.promises.realpath(at.root);
      const abs = await fs.promises.realpath(path.join(root, ...at.rel.split('/')));
      if (abs !== root && !abs.startsWith(root + path.sep)) return 'outside';
      return { abs, stat: await fs.promises.stat(abs) };
    } catch {
      return null;
    }
  };

  /** Names (as the AI sees them) of the files at a place, itself when it is a file; secret files are never listed. */
  const filesAt = async at => {
    const found = await look(at);
    if (!found || found === 'outside') return found;
    if (found.stat.isFile()) return [at.name];
    if (at.attached) return (await walk(found.abs, at.name, []));
    if (!projectFiles) projectFiles = walk(mirrorRoot, '', []).then(list => list.filter(f => !SECRET_FILE.some(re => re.test(path.posix.basename(f)))));
    const all = await projectFiles;
    return at.rel ? all.filter(f => f.startsWith(`${at.rel}/`)) : all;
  };

  const outside = arg => {
    denied += 1;
    return wrong(`${cut(String(arg), 200)} is outside the folders you can read. Use paths as Glob lists them, for example app/src/file.ts.`);
  };

  const seen = (name, kind, data, question) => {
    if (question) return view({ name, kind, data, question });
    if (!looks.has(name)) {
      const look = view({ name, kind, data });
      looks.set(name, look);
      // Asked for again, it is looked at again.
      look.catch(() => looks.delete(name));
    }
    return looks.get(name);
  };

  /** A picture or PDF: as it is when it is small enough, else in the words of the AI that looked at it. */
  async function shown(name, kind, data, question) {
    if (data.length <= INLINE_BYTES && !(question && view)) {
      if (kind === 'application/pdf') return { content: [{ type: 'resource', resource: { uri: `file:///${encodeURI(name)}`, mimeType: kind, blob: data.toString('base64') } }] };
      return { content: [{ type: 'image', mimeType: kind, data: data.toString('base64') }] };
    }
    try {
      const text = await seen(name, kind, data, question);
      return say(cutBytes(`(${name}, told by an AI that looked at it${question ? '' : '; for a detail call Read again with question'})\n${text}`, RESULT_BYTES));
    } catch {
      return wrong(`${name} could not be looked at. Say that you cannot see it; do not guess what it shows.`);
    }
  }

  async function read(args) {
    const at = place(args.file_path);
    if (onTool) onTool({ tool: 'Read', rel: at && !at.attached ? at.rel : '' });
    if (!at || !at.rel) return outside(args.file_path);
    const found = await look(at);
    if (found === 'outside') return outside(args.file_path);
    if (!found) return wrong(`There is no file ${at.name}. Look for it with Glob.`);
    if (found.stat.isDirectory()) return wrong(`${at.name} is a folder. List it with Glob, pattern "${at.name}/**".`);
    if (!found.stat.isFile()) return outside(args.file_path);
    if (!at.attached && SECRET_FILE.some(re => re.test(path.posix.basename(at.name)))) return outside(args.file_path);
    if (found.stat.size > PICTURE_BYTES) return wrong(`${at.name} is too large to be shown.`);
    const buf = await fs.promises.readFile(found.abs);
    const kind = kindOfBytes(buf);
    if (kind === 'binary') return wrong(`${at.name} is not a text file, a picture (JPG, PNG, WebP) or a PDF.`);
    if (!at.attached) filesRead.add(at.rel);
    if (kind !== 'text') return shown(at.name, kind, buf, String(args.question || '').trim().slice(0, 500));

    const lines = textOf(buf).split(/\r?\n/);
    const from = Math.max(1, Math.trunc(Number(args.offset)) || 1);
    if (from > lines.length) return wrong(`${at.name} has ${lines.length} lines.`);
    const wanted = Math.trunc(Number(args.limit)) > 0 ? Math.trunc(Number(args.limit)) : lines.length;
    const rows = fit(lines.slice(from - 1, from - 1 + wanted).map((l, i) => `${from + i}\t${cut(l, LINE_CHARS)}`), RESULT_BYTES - 120);
    const to = from + rows.length - 1;
    if (to < lines.length) rows.push(`(lines ${from}-${to} of ${lines.length}; read on with offset ${to + 1})`);
    return say(rows.join('\n'));
  }

  /** The files a search covers, or a reply that says why there are none. */
  async function chosen(args, glob) {
    const at = place(args.path);
    if (!at) return { reply: outside(args.path) };
    let list = await filesAt(at);
    if (list === 'outside') return { reply: outside(args.path) };
    if (!list) return { reply: wrong(`There is no ${at.name}. Look for it with Glob.`) };
    if (glob) {
      const re = matcher(globSource(glob), { ignoreCase: true });
      const inFolder = at.rel && !at.attached ? new Set(re.hits(list.map(f => f.slice(at.rel.length + 1))).flatMap((h, i) => (h.length ? [i] : []))) : new Set();
      const whole = re.hits(list);
      list = list.filter((f, i) => whole[i].length || inFolder.has(i));
    }
    return { at, list };
  }

  async function grep(args) {
    const pattern = String(args.pattern || '').slice(0, 1000);
    const at0 = place(args.path);
    if (onTool) onTool({ tool: 'Grep', rel: at0 && !at0.attached ? at0.rel : '', pattern });
    if (!pattern) return wrong('Give a pattern to search for.');
    searches.push(pattern.slice(0, 120));
    const { reply, at, list } = await chosen(args, args.glob);
    if (reply) return reply;
    const find = matcher(pattern, { ignoreCase: args.ignore_case === true });
    const root = at.attached ? inputDir : mirrorRoot;
    const around = Math.min(5, Math.max(0, Math.trunc(Number(args.context)) || 0));
    const mode = ['files', 'count'].includes(args.output_mode) ? args.output_mode : 'content';
    const until = Date.now() + searchMs;
    const matched = [];
    const rows = [];
    let shown = 0;
    let room = RESULT_BYTES - 1800;
    let total = 0;
    let searched = 0;
    for (let i = 0; i < list.length && Date.now() < until; i += BATCH_FILES) {
      const part = list.slice(i, i + BATCH_FILES);
      const texts = await Promise.all(part.map(async name => {
        try {
          const file = path.join(root, ...(at.attached ? name.slice(ATTACHED.length + 1) : name).split('/'));
          const buf = (await fs.promises.stat(file)).size <= FILE_BYTES ? await fs.promises.readFile(file) : Buffer.alloc(0);
          return kindOfBytes(buf) === 'text' ? textOf(buf) : '';
        } catch {
          return '';
        }
      }));
      find.hits(texts).forEach((hits, k) => {
        if (!hits.length) return;
        total += hits.length;
        matched.push({ name: part[k], n: hits.length });
        if (mode !== 'content' || room <= 0) return;
        const lines = texts[k].split(/\r?\n/);
        const block = [];
        let last = -1;
        for (const hit of hits) {
          if (block.length > 400) break;
          for (let n = Math.max(last + 1, hit - around); n <= Math.min(lines.length - 1, hit + around); n++) {
            if (around && last >= 0 && n > last + 1) block.push('--');
            block.push(`${part[k]}${hits.includes(n) ? ':' : '-'}${n + 1}${hits.includes(n) ? ':' : '-'} ${cut(lines[n].trimEnd(), MATCH_CHARS)}`);
            last = n;
          }
        }
        const kept = fit(block, room);
        rows.push(...kept);
        room -= kept.reduce((sum, r) => sum + bytes(r), 0);
        if (kept.length < block.length) room = 0; else shown += 1;
      });
      searched += part.length;
    }
    const notes = [];
    if (find.literal) notes.push('(the pattern is not a valid regular expression: searched as plain text)');
    if (searched < list.length) notes.push(`(stopped after ${searched} of ${list.length} files: narrow the search with path or glob)`);
    if (!total) return say(['No matches.', ...notes].join('\n'));
    const head = `${total} matching lines in ${matched.length} files`;
    const perFile = list_ => list_.map(m => `${m.name} (${m.n})`);
    if (mode !== 'content') {
      const names = fit(mode === 'count' ? perFile(matched) : matched.map(m => m.name), RESULT_BYTES - 400);
      if (names.length < matched.length) notes.push(`(${matched.length - names.length} more files: narrow the search with path or glob)`);
      return say([head, ...names, ...notes].join('\n'));
    }
    // Not everything fits: say where the rest is, so the next search can go straight there.
    const rest = matched.slice(shown);
    if (rest.length) {
      const names = fit(perFile(rest), 1300);
      rows.push(`(not all shown; matches also in: ${names.join(', ')}${names.length < rest.length ? ` and ${rest.length - names.length} more files` : ''}. Narrow the search with path or glob.)`);
    }
    return say([head, ...rows, ...notes].join('\n'));
  }

  async function glob(args) {
    const pattern = String(args.pattern || '').slice(0, 300);
    const at0 = place(args.path);
    if (onTool) onTool({ tool: 'Glob', rel: at0 && !at0.attached ? at0.rel : '', pattern });
    if (!pattern) return wrong('Give a name pattern.');
    searches.push(pattern.slice(0, 120));
    const { reply, list } = await chosen(args, pattern);
    if (reply) return reply;
    if (!list.length) return say('No files match.');
    const names = fit(list, RESULT_BYTES - 200);
    return say([`${list.length} files`, ...names, ...(names.length < list.length ? [`(${list.length - names.length} more: use a narrower pattern)`] : [])].join('\n'));
  }

  /** Has the first pictures of the question looked at, so that their description is there when the AI opens them. */
  async function preload() {
    if (!view || !inputDir) return;
    let started = 0;
    for (const name of await walk(inputDir, ATTACHED, [])) {
      if (started >= PRELOAD) return;
      try {
        const file = path.join(inputDir, ...name.slice(ATTACHED.length + 1).split('/'));
        const { size } = await fs.promises.stat(file);
        if (size <= INLINE_BYTES || size > PICTURE_BYTES) continue;
        const data = await fs.promises.readFile(file);
        const kind = kindOfBytes(data);
        if (kind === 'text' || kind === 'binary') continue;
        started += 1;
        seen(name, kind, data).catch(() => { /* told when the AI opens it */ });
      } catch { /* gone meanwhile */ }
    }
  }

  async function call(name, args) {
    if (note) {
      refused += 1;
      if (onRefused) onRefused();
      return say(note);
    }
    calls += 1;
    try {
      if (name === 'Read') return await read(args);
      if (name === 'Grep') return await grep(args);
      if (name === 'Glob') return await glob(args);
      return wrong(`There is no tool ${cut(String(name), 60)}.`);
    } catch (err) {
      if (err instanceof TooSlow) return wrong('That pattern takes too long. Use a simpler one, or search for a plain word.');
      return wrong('That could not be read.');
    }
  }

  async function answer(message) {
    const params = (message && message.params) || {};
    switch (message.method) {
      case 'initialize': return { result: { protocolVersion: params.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'deplao', version: '1.0.0' } } };
      case 'ping': return { result: {} };
      case 'tools/list': return { result: { tools: TOOLS } };
      case 'tools/call': return { result: await call(params.name, params.arguments && typeof params.arguments === 'object' ? params.arguments : {}) };
      default: return { error: { code: -32601, message: 'Method not found' } };
    }
  }

  const server = http.createServer((req, res) => {
    const end = (status, body, headers) => { res.writeHead(status, headers); res.end(body); };
    if (req.headers.authorization !== `Bearer ${token}`) { end(401); return; }
    if (req.method !== 'POST') { end(405, '', { allow: 'POST' }); return; }
    const chunks = [];
    let size = 0;
    req.on('data', d => { size += d.length; if (size > 1024 * 1024) req.destroy(); else chunks.push(d); });
    req.on('error', () => {});
    req.on('end', async () => {
      let message;
      try { message = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { end(400); return; }
      if (!message || typeof message !== 'object' || message.id === undefined || message.id === null) { end(202); return; }
      const body = await answer(message).catch(() => ({ error: { code: -32603, message: 'Internal error' } }));
      end(200, JSON.stringify({ jsonrpc: '2.0', id: message.id, ...body }), { 'content-type': 'application/json' });
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });

  return {
    url: `http://127.0.0.1:${server.address().port}/mcp`,
    token,
    tools: TOOLS.map(tool => tool.name),
    call,
    preload,
    filesRead,
    searches,
    counts: () => ({ calls, refused, denied }),
    /** No more lookups: every later call answers `text`. */
    finish: text => { if (!note) note = text; },
    close: () => { server.close(); if (server.closeAllConnections) server.closeAllConnections(); },
  };
}

module.exports = { startLookup, globSource, TOOLS, ATTACHED, RESULT_BYTES, INLINE_BYTES };
