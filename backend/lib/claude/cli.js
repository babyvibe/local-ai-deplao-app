'use strict';
/**
 * The user's own Claude Code CLI: where it is, how to run it once and how to stop it.
 *  - findClaude(): the path set in Cài đặt, else PATH, else the usual install places (native installer, npm, WinGet,
 *    Homebrew). On Windows the npm shim `claude.cmd` is resolved to the native `claude.exe` it starts, so no shell is
 *    ever involved (Node refuses to spawn .cmd files without one, and a shell would parse the arguments).
 *  - runCli(): one process, prompt on stdin, stdout / stderr collected with a size cap, killed with its whole process tree
 *    when the AbortSignal fires (Windows: taskkill /T /F; elsewhere: the process group).
 * The binary is never modified and its config folder is never read.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');

const MAX_OUTPUT = 8 * 1024 * 1024;
const IS_WIN = process.platform === 'win32';

function exists(file) {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

/** Native exe behind an npm `claude.cmd` shim (same folder: node_modules/@anthropic-ai/claude-code/bin/claude.exe). */
function npmShimTarget(shim) {
  const dir = path.dirname(shim);
  const exe = path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
  if (exists(exe)) return exe;
  try {
    const text = fs.readFileSync(shim, 'utf8');
    const m = /"%dp0%\\([^"]+\.exe)"/i.exec(text);
    if (m) {
      const target = path.join(dir, m[1]);
      if (exists(target)) return target;
    }
  } catch { /* unreadable shim */ }
  return null;
}

/** Usable executable for a candidate path (a .cmd shim is followed to its exe), or null. */
function usable(file) {
  if (!file || !exists(file)) return null;
  if (IS_WIN && /\.(cmd|bat)$/i.test(file)) return npmShimTarget(file);
  if (IS_WIN && !/\.exe$/i.test(file)) {
    // npm also writes a POSIX "claude" script next to claude.cmd: follow the .cmd instead.
    return usable(`${file}.cmd`) || usable(`${file}.exe`);
  }
  return file;
}

function candidates(env = process.env) {
  const home = os.homedir();
  const out = [];
  const names = IS_WIN ? ['claude.exe', 'claude.cmd'] : ['claude'];
  for (const dir of String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean)) {
    for (const n of names) out.push(path.join(dir, n));
  }
  if (IS_WIN) {
    const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
    const local = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    out.push(
      path.join(home, '.local', 'bin', 'claude.exe'),
      path.join(appData, 'npm', 'claude.cmd'),
      path.join(local, 'Microsoft', 'WinGet', 'Links', 'claude.exe'),
      path.join(local, 'Programs', 'claude', 'claude.exe'),
    );
  } else {
    out.push(
      path.join(home, '.local', 'bin', 'claude'),
      path.join(home, '.claude', 'local', 'claude'),
      '/opt/homebrew/bin/claude',
      '/usr/local/bin/claude',
      '/usr/bin/claude',
      path.join(home, '.npm-global', 'bin', 'claude'),
    );
  }
  return out;
}

/** The CLI to run: the configured path first (it must exist), else the first usable candidate. */
function findClaude(configured, env = process.env) {
  if (configured) return { path: usable(configured), configured: true };
  for (const c of candidates(env)) {
    const found = usable(c);
    if (found) return { path: found, configured: false };
  }
  return { path: null, configured: false };
}

/** Stops a process and everything it started. */
function killTree(child) {
  if (!child || child.exitCode !== null || child.killed && child.signalCode) return;
  try {
    if (IS_WIN) {
      childProcess.spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
    } else {
      process.kill(-child.pid, 'SIGKILL');
    }
  } catch {
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
  }
}

/**
 * Runs the CLI once. Resolves { code, stdout, stderr, aborted } (never rejects for a non-zero exit); rejects only when the
 * process could not start (ENOENT...).
 * `onLine` receives each complete stdout line as it arrives (stream-json output); `onStderr` all of stderr so far.
 * `input` is the text for stdin, or a function that gets `{ write, end }` and keeps stdin open itself (stream-json input:
 * more messages while the run goes on).
 * @param {{ file: string, args: string[], input?: string | ((stdin: { write: (text: string) => void, end: () => void }) => void),
 *           cwd: string, env?: object, signal?: AbortSignal, timeoutMs?: number, spawn?: Function, onLine?: (line: string) => void,
 *           onStderr?: (all: string) => void }} opts
 */
function runCli({ file, args, input = '', cwd, env, signal, timeoutMs, spawn = childProcess.spawn, onLine, onStderr }) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(file, args, { cwd, env: env || process.env, windowsHide: true, detached: !IS_WIN, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      reject(err);
      return;
    }
    let stdout = '';
    let stderr = '';
    let aborted = false;
    let settled = false;
    let timer = null;
    const stop = () => { aborted = true; killTree(child); };
    const onAbort = () => stop();
    if (signal) {
      if (signal.aborted) stop();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    if (timeoutMs) {
      timer = setTimeout(stop, timeoutMs);
      if (timer.unref) timer.unref();
    }
    let pendingLine = '';
    // Decoded as a stream: a character split between two chunks stays whole.
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', text => {
      if (stdout.length < MAX_OUTPUT) stdout += text;
      if (!onLine) return;
      pendingLine += text;
      let nl;
      while ((nl = pendingLine.indexOf('\n')) >= 0) {
        const line = pendingLine.slice(0, nl).replace(/\r$/, '');
        pendingLine = pendingLine.slice(nl + 1);
        if (line.trim()) { try { onLine(line); } catch { /* a bad listener must not stop the run */ } }
      }
    });
    child.stderr.on('data', text => {
      if (stderr.length < MAX_OUTPUT) stderr += text;
      if (onStderr) { try { onStderr(stderr); } catch { /* a bad listener must not stop the run */ } }
    });
    child.on('error', err => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(err);
    });
    child.on('close', code => {
      if (onLine && pendingLine.trim()) { try { onLine(pendingLine); } catch { /* ignore */ } }
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve({ code, stdout, stderr, aborted });
    });
    child.stdin.on('error', () => { /* the process may exit before reading everything */ });
    if (typeof input === 'function') {
      input({
        write: text => { try { if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.write(text, 'utf8'); } catch { /* exited */ } },
        end: () => { try { if (!child.stdin.writableEnded) child.stdin.end(); } catch { /* exited */ } },
      });
    } else {
      child.stdin.end(input, 'utf8');
    }
  });
}

/** A fresh empty folder for one run, inside the system temp folder; removeDir() deletes it afterwards. */
function makeRunDir(prefix = 'deplao-aitrenmay-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch { /* a file still open: the OS temp cleanup takes it */ }
}

module.exports = { findClaude, candidates, usable, runCli, killTree, makeRunDir, removeDir, IS_WIN };
