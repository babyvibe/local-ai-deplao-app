#!/usr/bin/env node
/**
 * npm run pack: dist/local-ai-deplao-app-<version>.zip, the file users install in Deplao (Công cụ → Ứng dụng → Cài từ
 * file). Contains only what runs: the manifest, icon, licence, backend/, ui/, locales/ and the Vietnamese user guide as
 * README.md (shown by Deplao's install dialog). Checks the manifest and the translations first; the zip is reproducible
 * (sorted names, fixed dates in the zip writer).
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createZip, readZip } from './lib/zip.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'deplao-plugin.json'), 'utf8'));

execFileSync(process.execPath, [path.join(root, 'scripts', 'validate-manifest.mjs')], { stdio: 'inherit' });
execFileSync(process.execPath, [path.join(root, 'scripts', 'i18n-extract.mjs'), '--check'], { stdio: 'inherit' });

function list(dir) {
  const out = [];
  const visit = rel => {
    for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const child = `${rel}/${e.name}`;
      if (e.isDirectory()) visit(child);
      else if (e.isFile()) out.push(child);
    }
  };
  visit(dir);
  return out;
}

const files = [
  'deplao-plugin.json', 'icon.svg', 'LICENSE', 'CHANGELOG.md',
  ...list('backend'), ...list('ui'),
  'locales/en.json', 'locales/zh-CN.json',
].sort();

const entries = files.map(name => ({ name, data: fs.readFileSync(path.join(root, name)) }));
// Deplao's install dialog shows the zip's README.md: the Vietnamese user guide.
entries.push({ name: 'README.md', data: fs.readFileSync(path.join(root, 'README.vi.md')) });
entries.sort((a, b) => a.name.localeCompare(b.name));

const zip = createZip(entries);
readZip(zip);
fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
for (const old of fs.readdirSync(path.join(root, 'dist'))) if (old.endsWith('.zip')) fs.rmSync(path.join(root, 'dist', old));
const out = path.join(root, 'dist', `local-ai-deplao-app-${manifest.version}.zip`);
fs.writeFileSync(out, zip);
console.log(`${path.relative(root, out)}: ${entries.length} files, ${(zip.length / 1024).toFixed(0)} KB`);
