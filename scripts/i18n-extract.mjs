#!/usr/bin/env node
/**
 * Collects every user-visible Vietnamese string of the app (the keys of locales/<lang>.json):
 *  - backend: string literals passed to t(), plus the values of PLAN_LABELS / PROVIDER_NAMES and model labels, which
 *    are translated when shown;
 *  - page: literals passed to T(), plus the labels of the option lists ([value, 'Nhãn'] pairs) that the page passes
 *    through T() when it draws them.
 * Writes locales/source.json (sorted) and, with --check, fails when a locale file misses a key or has a stale one.
 *   node scripts/i18n-extract.mjs [--check]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VI = /[À-ỹđĐ]/;

function files(dir, ext) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...files(full, ext));
    else if (e.name.endsWith(ext)) out.push(full);
  }
  return out;
}

/**
 * Literal string arguments of fn('...') / fn("...") / fn(`...` without ${}). With `firstArg`, the literal is the second
 * argument after that exact first argument: tIn(L, '...').
 */
function callLiterals(src, fn, firstArg) {
  const out = [];
  const lead = firstArg ? String.raw`${firstArg}\s*,\s*` : '';
  const re = new RegExp(String.raw`(?<![\w.])${fn}\(\s*${lead}(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|\`((?:[^\`\\$]|\\.)*)\`)`, 'g');
  let m;
  while ((m = re.exec(src))) out.push(unescape(m[1] ?? m[2] ?? m[3]));
  return out;
}

function unescape(s) {
  return s.replace(/\\(['"`\\])/g, '$1').replace(/\\n/g, '\n');
}

/** Second element of ['value', 'Label', ...] pairs, when it is Vietnamese text. */
function pairLabels(src) {
  const out = [];
  const re = /\[\s*'[^']*'\s*,\s*'((?:[^'\\]|\\.)*)'/g;
  let m;
  while ((m = re.exec(src))) if (VI.test(m[1]) || / /.test(m[1])) out.push(unescape(m[1]));
  return out;
}

/** Values of `const NAME = { key: 'Label' }` objects that are shown through t(). */
function objectLabels(src, names) {
  const out = [];
  for (const name of names) {
    const m = new RegExp(String.raw`const ${name} = \{([^}]*)\}`).exec(src);
    if (!m) continue;
    for (const v of m[1].matchAll(/:\s*'((?:[^'\\]|\\.)*)'/g)) out.push(unescape(v[1]));
  }
  return out;
}

const keys = new Set();
for (const f of files(path.join(root, 'backend'), '.js')) {
  const src = fs.readFileSync(f, 'utf8');
  for (const s of callLiterals(src, 't')) keys.add(s);
  // Messages posted in a group: tIn(L, '...') in the group's language, and the one refusal sentence.
  for (const s of callLiterals(src, 'tIn', 'L')) keys.add(s);
  for (const m of src.matchAll(/const REFUSAL = '([^']+)'/g)) keys.add(m[1]);
  for (const s of objectLabels(src, ['PLAN_LABELS', 'PROVIDER_NAMES'])) if (VI.test(s)) keys.add(s);
  if (f.endsWith('giaLap.js')) for (const m of src.matchAll(/label: '([^']+)'/g)) keys.add(m[1]);
  // Model labels of the other connections, when they hold words ("Sonnet (bản Claude Code chọn)"), not bare names.
  else if (/[\\/]providers[\\/]/.test(f)) for (const m of src.matchAll(/label: '([^']+)'/g)) if (VI.test(m[1])) keys.add(m[1]);
}
for (const f of files(path.join(root, 'ui'), '.js')) {
  const src = fs.readFileSync(f, 'utf8');
  for (const s of callLiterals(src, 'T')) keys.add(s);
  for (const s of pairLabels(src)) keys.add(s);
}
for (const k of [...keys]) if (!k.trim()) keys.delete(k);

const sorted = [...keys].sort((a, b) => a.localeCompare(b, 'vi'));
fs.mkdirSync(path.join(root, 'locales'), { recursive: true });
fs.writeFileSync(path.join(root, 'locales', 'source.json'), `${JSON.stringify(sorted, null, 2)}\n`);
console.log(`${sorted.length} strings → locales/source.json`);

if (process.argv.includes('--check')) {
  let bad = 0;
  for (const lang of ['en', 'zh-CN']) {
    const file = path.join(root, 'locales', `${lang}.json`);
    const dict = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
    const missing = sorted.filter(k => typeof dict[k] !== 'string' || !dict[k].trim());
    const stale = Object.keys(dict).filter(k => !keys.has(k));
    const vars = sorted.filter(k => typeof dict[k] === 'string' && [...k.matchAll(/\{\{(\w+)\}\}/g)].some(m => !dict[k].includes(m[0])));
    if (missing.length || stale.length || vars.length) {
      bad++;
      console.error(`${lang}: ${missing.length} missing, ${stale.length} stale, ${vars.length} with lost {{vars}}`);
      for (const k of [...missing, ...vars].slice(0, 20)) console.error(`  - ${k}`);
    } else {
      console.log(`${lang}: complete`);
    }
  }
  if (bad) process.exit(1);
}
