'use strict';
/**
 * Gate 3, the "bản soi": a read-only copy of only the modules an assistant may read, built in the plugin data folder:
 *
 *   <dataDir>/assistants/<assistantId>/mirror/<shortName>/<module>/...
 *
 * The AI runs inside that folder, so it sees the short names ("app/", "plugin/"), never the real paths. Before every turn
 * syncMirror() copies what changed and removes what disappeared, so the AI always reads the current logic. Secret files
 * are never copied; key / password / token values inside copied text files are replaced by "***". Symlinks are never
 * followed. "tag" folders are read from `git archive <tag>` (git only reads the repository).
 */
const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');

const DEFAULT_EXCLUDE_DIRS = [
  'node_modules', 'dist', 'build', 'out', '.git', '.svn', '.hg', '.idea', '.vscode', 'coverage', '.next', '.nuxt', '.cache',
  '.turbo', '.wrangler', '.mf', '.claude', '__pycache__', '.venv', 'venv', 'target', 'bin', 'obj', 'vendor', 'tmp', '.tmp', 'logs',
];
const SECRET_FILE = [
  /^\.env(\..*)?$/i, /\.(pem|key|p12|pfx|crt|cer|der|keystore|jks|ppk|asc|gpg)$/i, /^id_(rsa|dsa|ecdsa|ed25519)/i,
  /^(secrets?|credentials?|service[-_]?account[^/]*)\.(json|ya?ml|toml|ini|txt)$/i, /^\.(npmrc|netrc|pgpass|htpasswd|git-credentials|dockercfg)$/i,
  /\.(sqlite3?|db|mdb|kdbx)$/i, /^wrangler\.toml$/i, /^\.dev\.vars$/i, /^google-services\.json$/i, /^GoogleService-Info\.plist$/i,
];
const BINARY_EXT = /\.(png|jpe?g|gif|webp|bmp|ico|icns|svgz|mp[34]|m4a|wav|ogg|webm|mov|avi|mkv|zip|gz|tgz|bz2|xz|7z|rar|tar|exe|dll|so|dylib|node|wasm|pdf|docx?|xlsx?|pptx?|ttf|otf|woff2?|eot|bin|dat|class|jar|pyc|lock)$/i;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 300 * 1024 * 1024;
const MAX_FILES = 40_000;
// Mirror manifest entry recording how the copies were masked.
const MASK_KEY = '#mask';
const MASK_SECRETS = 'secrets-1';
const MASK_PERSONAL = 'secrets+personal-1';

/**
 * Phone numbers and emails inside code (sample payloads, comments, test data) never reach the AI when the assistant
 * masks personal data. Long digit runs stay: they are often constants (time spans, limits) the AI needs.
 */
function maskPersonal(text) {
  return String(text)
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, 'email@example.com')
    .replace(/(?<![\d+])(?:\+?84|0)(?:[\s.-]?\d){8,10}(?!\d)/g, '0900000000');
}

/** Replaces secret values in a text file: key = value assignments, JSON / YAML fields, PEM blocks, key-like strings. */
function maskSecrets(text) {
  const KEY = String.raw`[A-Za-z0-9_.-]*(?:secret|token|passw(?:or)?d|pwd|api[_-]?key|apikey|private[_-]?key|client[_-]?secret|auth[_-]?key|access[_-]?key|credential|salt|signing[_-]?key)[A-Za-z0-9_.-]*`;
  return String(text)
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '-----BEGIN PRIVATE KEY-----***-----END PRIVATE KEY-----')
    // "secretKey": "value"  /  secret_key: value  /  API_KEY = "value"  /  password=value
    .replace(new RegExp(String.raw`(["']?${KEY}["']?\s*[:=]\s*)(["'\`])([^"'\`\n]{3,})\2`, 'gi'), (m, head, q) => `${head}${q}***${q}`)
    .replace(new RegExp(String.raw`(^|\n)(\s*(?:export\s+)?${KEY}\s*[:=]\s*)([^\s"'\`#,;][^\n#,;]{2,})`, 'gi'), (m, nl, head) => `${nl}${head}***`)
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}\b|\b(?:ghp|gho|ghs|github_pat)_[A-Za-z0-9_]{16,}\b|\bxox[abprs]-[A-Za-z0-9-]{10,}\b|\bAKIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{30,}\b|\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{8,}\b/g, '***');
}

/** Simple exclude patterns: "name" (any folder or file with that name), "*.ext", "dir/**", "**\/fixtures/**". */
function compileExcludes(patterns) {
  return (patterns || []).filter(p => typeof p === 'string' && p.trim()).map(p => {
    const src = p.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    const re = src
      .split('**').map(part => part.split('*').map(s => s.replace(/[.+^${}()|[\]\\?]/g, '\\$&')).join('[^/]*')).join('.*');
    return new RegExp(src.includes('/') ? `^${re}$|^${re}/|/${re}$|/${re}/` : `(^|/)${re}($|/)`, 'i');
  });
}

function isExcluded(rel, excludes) {
  const norm = rel.replace(/\\/g, '/');
  return excludes.some(re => re.test(norm));
}

/** `module` relative to `root`, inside it (no "..", not absolute); "" or "." = the whole folder. */
function safeModule(root, module) {
  const m = String(module || '').trim().replace(/\\/g, '/').replace(/^\.\/?/, '').replace(/\/+$/, '');
  if (m.split('/').includes('..') || path.isAbsolute(m) || /^[a-z]:/i.test(m)) return null;
  const abs = path.resolve(root, m);
  const rootAbs = path.resolve(root);
  return abs === rootAbs || abs.startsWith(rootAbs + path.sep) ? { rel: m, abs } : null;
}

function isTextBuffer(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return false;
  return true;
}

/** Walks a folder without following symlinks; yields relative file paths. */
function* walk(dir, base, excludes, state) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (state.count >= MAX_FILES) return;
    const rel = base ? `${base}/${e.name}` : e.name;
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) {
      if (DEFAULT_EXCLUDE_DIRS.includes(e.name) || isExcluded(rel, excludes)) continue;
      yield* walk(path.join(dir, e.name), rel, excludes, state);
    } else if (e.isFile()) {
      if (SECRET_FILE.some(re => re.test(e.name)) || BINARY_EXT.test(e.name) || isExcluded(rel, excludes)) continue;
      state.count++;
      yield rel;
    }
  }
}

function mirrorRoot(dataDir, assistantId) {
  if (!/^[a-z0-9-]{1,64}$/.test(assistantId)) throw new Error('bad assistant id');
  return path.join(dataDir, 'assistants', assistantId, 'mirror');
}

function readManifest(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { return {}; }
}

/**
 * Brings the mirror of one assistant up to date with its folders (mode "current"). Returns counts and a short tree per
 * folder for the prompt. Folders in "tag" mode are refreshed by syncTagFolder() when their tag changes.
 * @param {{ id: string, folders: Array<{ shortName: string, path: string, modules: string[], mode?: string, tag?: string, exclude?: string[] }>, exclude?: string[] }} assistant
 */
function syncMirror(dataDir, assistant) {
  const root = mirrorRoot(dataDir, assistant.id);
  fs.mkdirSync(root, { recursive: true });
  const manifestFile = path.join(dataDir, 'assistants', assistant.id, 'mirror-manifest.json');
  const old = readManifest(manifestFile);
  // What the copies are masked for; a change (e.g. personal data masking turned on) copies every file again.
  const maskMode = assistant.maskPersonalData === false ? MASK_SECRETS : MASK_PERSONAL;
  const fresh = !old[MASK_KEY] || old[MASK_KEY].mode !== maskMode;
  const next = { [MASK_KEY]: { mode: maskMode } };
  const stats = { copied: 0, removed: 0, files: 0, bytes: 0, skippedLarge: 0, missingFolders: [] };
  const shortNames = new Set();

  for (const folder of assistant.folders || []) {
    if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(folder.shortName || '')) continue;
    shortNames.add(folder.shortName);
    if (folder.mode === 'tag') {
      // A tag copy is static: keep its files in the manifest so they are not removed below.
      for (const [k, v] of Object.entries(old)) if (k.startsWith(`${folder.shortName}/`)) next[k] = v;
      continue;
    }
    let rootStat;
    try { rootStat = fs.statSync(folder.path); } catch { rootStat = null; }
    if (!rootStat || !rootStat.isDirectory()) { stats.missingFolders.push(folder.shortName); continue; }
    const excludes = compileExcludes([...(assistant.exclude || []), ...(folder.exclude || [])]);
    const state = { count: 0 };
    for (const module of folder.modules || []) {
      const mod = safeModule(folder.path, module);
      if (!mod) continue;
      for (const relInModule of walk(mod.abs, '', excludes, state)) {
        const relFromRoot = mod.rel ? `${mod.rel}/${relInModule}` : relInModule;
        const key = `${folder.shortName}/${relFromRoot}`;
        if (next[key]) continue;
        const src = path.join(folder.path, relFromRoot);
        let st;
        try { st = fs.statSync(src); } catch { continue; }
        if (st.size > MAX_FILE_BYTES) { stats.skippedLarge++; continue; }
        if (stats.bytes + st.size > MAX_TOTAL_BYTES) { stats.skippedLarge++; continue; }
        stats.files++;
        stats.bytes += st.size;
        next[key] = { mtimeMs: st.mtimeMs, size: st.size };
        const prev = fresh ? null : old[key];
        const dest = path.join(root, folder.shortName, ...relFromRoot.split('/'));
        if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size && fs.existsSync(dest)) continue;
        let buf;
        try { buf = fs.readFileSync(src); } catch { delete next[key]; continue; }
        if (!isTextBuffer(buf)) { delete next[key]; continue; }
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        const masked = maskSecrets(buf.toString('utf8'));
        fs.writeFileSync(dest, maskMode === MASK_PERSONAL ? maskPersonal(masked) : masked);
        stats.copied++;
      }
    }
  }

  for (const key of Object.keys(old)) {
    if (next[key] || key === MASK_KEY) continue;
    const dest = path.join(root, ...key.split('/'));
    try { fs.rmSync(dest, { force: true }); stats.removed++; } catch { /* already gone */ }
  }
  // Folders whose short name is no longer used go entirely.
  for (const name of safeReaddir(root)) {
    if (!shortNames.has(name)) { fs.rmSync(path.join(root, name), { recursive: true, force: true }); }
  }
  fs.mkdirSync(path.dirname(manifestFile), { recursive: true });
  fs.writeFileSync(manifestFile, JSON.stringify(next));
  return { root, ...stats };
}

function safeReaddir(dir) {
  try { return fs.readdirSync(dir); } catch { return []; }
}

/** Short tree of a mirror folder for the prompt: directories down to `depth`, at most `limit` lines. */
function treeSummary(dataDir, assistantId, shortName, { depth = 3, limit = 60 } = {}) {
  const base = path.join(mirrorRoot(dataDir, assistantId), shortName);
  const lines = [];
  const visit = (dir, rel, level) => {
    if (level > depth || lines.length >= limit) return;
    const dirs = safeReaddir(dir).filter(n => { try { return fs.statSync(path.join(dir, n)).isDirectory(); } catch { return false; } }).sort();
    for (const d of dirs) {
      if (lines.length >= limit) return;
      lines.push(`${'  '.repeat(level - 1)}${rel ? `${rel}/` : ''}${d}/`);
      visit(path.join(dir, d), rel ? `${rel}/${d}` : d, level + 1);
    }
  };
  visit(base, '', 1);
  return lines;
}

/** Git tags of a folder (newest first), for the "theo tag" choice. Read-only: `git tag`. */
function listTags(folderPath, run = childProcess.execFileSync) {
  try {
    const out = run('git', ['-C', folderPath, 'tag', '--sort=-creatordate'], { encoding: 'utf8', windowsHide: true, timeout: 15_000, maxBuffer: 1024 * 1024 });
    return String(out).split(/\r?\n/).map(s => s.trim()).filter(Boolean).slice(0, 200);
  } catch {
    return [];
  }
}

module.exports = {
  DEFAULT_EXCLUDE_DIRS, SECRET_FILE, maskSecrets, maskPersonal, compileExcludes, isExcluded, safeModule, syncMirror, treeSummary, mirrorRoot, listTags,
  MAX_FILE_BYTES,
};
