#!/usr/bin/env node
/**
 * npm run validate: checks deplao-plugin.json with the rules of Deplao's src/services/plugins/manifest.ts that apply to
 * this app (runtime local, aiProviders, permissions, pages), that the files it names exist, and that every .json file in
 * the repository parses. Exits 1 with the list of problems.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const PLUGIN_PERMISSIONS = [
  'storage', 'ui:pages', 'ui:chat-panel', 'ui:composer', 'ui:microphone', 'workflow:nodes', 'events:emit', 'network', 'schedules',
  'cloudflare:workers', 'ai:provide', 'system:programs',
];
export const API_SCOPES = [
  'accounts:read', 'accounts:manage', 'chat:read', 'chat:send', 'chat:manage', 'contacts:read', 'contacts:write', 'crm:read', 'crm:write',
  'campaigns:run', 'workflow:read', 'workflow:write', 'workflow:run', 'integrations:read', 'integrations:execute', 'integrations:manage',
  'erp:read', 'erp:write', 'ai:use', 'ai:manage', 'media:read', 'media:write', 'analytics:read', 'events:subscribe', 'webhooks:manage',
];
const FORBIDDEN = ['admin', 'plugins:manage', 'employees:manage', 'settings:write'];
const ID_RE = /^[a-z0-9][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)+$/;
const CONTRIB_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+$/;

export function checkManifest(m, dir = root) {
  const problems = [];
  const add = (field, msg) => problems.push(`${field}: ${msg}`);
  if (!m || typeof m !== 'object') return ['manifest: not an object'];
  if (!ID_RE.test(m.id || '')) add('id', 'reverse-DNS, lower case');
  if (typeof m.name !== 'string' || !m.name.trim() || m.name.length > 60) add('name', 'required, at most 60 characters');
  if (!SEMVER_RE.test(m.version || '')) add('version', 'x.y.z');
  if (m.apiVersion !== 1) add('apiVersion', 'must be 1');
  if (m.minDeplaoVersion !== undefined && !SEMVER_RE.test(m.minDeplaoVersion)) add('minDeplaoVersion', 'x.y.z');
  if (m.runtime !== 'local') add('runtime', 'this app needs "local"');
  if (/claude code|anthropic/i.test(m.name || '')) add('name', 'must not use "Claude Code" or "Anthropic" (vendor terms)');
  const perms = Array.isArray(m.permissions) ? m.permissions : [];
  for (const p of perms) {
    if (FORBIDDEN.includes(p)) add('permissions', `"${p}" may not be requested`);
    else if (!PLUGIN_PERMISSIONS.includes(p) && !API_SCOPES.includes(p)) add('permissions', `unknown permission "${p}"`);
  }
  if (new Set(perms).size !== perms.length) add('permissions', 'duplicates');
  for (const [field, rel] of [['ui.entry', m.ui && m.ui.entry], ['backend.entry', m.backend && m.backend.entry], ['icon', m.icon]]) {
    if (typeof rel !== 'string' || !rel || rel.includes('..') || path.isAbsolute(rel)) add(field, 'relative path required');
    else if (!fs.existsSync(path.join(dir, rel))) add(field, `file not found: ${rel}`);
  }
  const c = m.contributes || {};
  const pages = Array.isArray(c.pages) ? c.pages : [];
  if (pages.length && !perms.includes('ui:pages')) add('contributes.pages', 'needs the "ui:pages" permission');
  const providers = Array.isArray(c.aiProviders) ? c.aiProviders : [];
  if (providers.length > 5) add('contributes.aiProviders', 'at most 5');
  if (providers.length && !perms.includes('ai:provide')) add('contributes.aiProviders', 'needs the "ai:provide" permission');
  const ids = new Set();
  providers.forEach((p, i) => {
    const f = `contributes.aiProviders[${i}]`;
    if (!CONTRIB_ID_RE.test(String(p && p.id || ''))) add(`${f}.id`, 'lower case letters, digits, "-"');
    if (ids.has(p.id)) add(`${f}.id`, 'duplicate');
    ids.add(p.id);
    if (typeof p.label !== 'string' || !p.label.trim() || p.label.length > 60) add(`${f}.label`, 'required, at most 60 characters');
    if (p.description !== undefined && (typeof p.description !== 'string' || p.description.length > 200)) add(`${f}.description`, 'at most 200 characters');
    if (p.sharedUse !== undefined && typeof p.sharedUse !== 'boolean') add(`${f}.sharedUse`, 'true | false');
  });
  return problems;
}

function jsonFiles(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.git', 'dist', '.idea', '.vscode', '.tmp'].includes(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) jsonFiles(full, out);
    else if (e.isFile() && e.name.endsWith('.json')) out.push(full);
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const problems = [];
  for (const file of jsonFiles(root)) {
    try { JSON.parse(fs.readFileSync(file, 'utf8')); } catch (err) { problems.push(`${path.relative(root, file)}: invalid JSON (${err.message})`); }
  }
  let manifest = null;
  try { manifest = JSON.parse(fs.readFileSync(path.join(root, 'deplao-plugin.json'), 'utf8')); } catch { /* reported above */ }
  problems.push(...checkManifest(manifest));
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  if (manifest && pkg.version !== manifest.version) problems.push(`version: package.json ${pkg.version} != manifest ${manifest.version}`);
  if (problems.length) {
    console.error(`deplao-plugin.json: ${problems.length} problem(s)\n - ${problems.join('\n - ')}`);
    process.exit(1);
  }
  console.log('deplao-plugin.json OK');
}
