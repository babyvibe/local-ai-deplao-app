#!/usr/bin/env node
/**
 * Preview the app page in a normal browser without Deplao: serves ui/ and locales/, a stand-in for Deplao's
 * /__deplao/sdk.js whose backend.call reaches the REAL backend (backend/index.js) running in this process, with an
 * in-memory Deplao (storage, secrets, assistants) and data in .tmp/preview-data.
 *
 *   node scripts/dev-preview.mjs [port=5791]
 *   POST /__simulate?n=20  → n turns on the "Giả lập" connection with assorted sources (fills the pages)
 * Never ships in the zip.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.argv[2]) || 5791;
const dataDir = path.join(root, '.tmp', 'preview-data');
fs.mkdirSync(dataDir, { recursive: true });

const require = createRequire(import.meta.url);
const backend = require(path.join(root, 'backend', 'index.js'));

const storage = new Map();
const secrets = new Map();
const assistants = [];
// One opaque pixel: stands for a picture Deplao keeps on the machine.
const PREVIEW_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
const PREVIEW_GROUPS = [
  ['-1009000000001', 'Nhóm chăm sóc khách hàng', true], ['-1001111', 'Nhóm kỹ thuật', false], ['-1002222', 'Kỹ thuật - Sản phẩm B', true],
  ['-1003333', 'Nhóm Đặt hàng Hà Nội', true], ['-1004444', 'Hỗ trợ khách hàng miền Nam', false], ['-1005555', 'Kho - Giao vận', true],
  ['-1006666', 'Nhóm marketing', false], ['-1007777', 'Kế toán & Công nợ', true],
].map(([id, name, file]) => ({ thread_id: id, display_name: name, type: 'group', channel: 'telegram_user', avatar_url: '', ...(file ? { has_avatar_file: true } : {}) }));
// 1:1 chats of the account ("tg-owner" itself is its Saved Messages, never offered).
const PREVIEW_CHATS = [
  ['900000003', 'Nhóm kỹ thuật nội bộ', true], ['900000004', 'Quản lý 01', false], ['tg-owner', 'Saved Messages', false],
].map(([id, name, file]) => ({ thread_id: id, display_name: name, type: 'user', channel: 'telegram_user', avatar_url: '', ...(file ? { has_avatar_file: true } : {}) }));
const deplao = {
  storage: {
    get: async k => (storage.has(k) ? structuredClone(storage.get(k)) : null),
    set: async (k, v) => { storage.set(k, structuredClone(v)); },
    delete: async k => storage.delete(k),
    list: async () => [...storage.entries()].map(([key, value]) => ({ key, value })),
    dataDir: () => dataDir,
  },
  secrets: {
    get: async k => (secrets.has(k) ? secrets.get(k) : null),
    set: async (k, v) => { secrets.set(k, v); },
    delete: async k => secrets.delete(k),
  },
  ui: { notify: async n => { console.log(`[notify] ${n.level}: ${n.title} ${n.body || ''}`); return { sent: true }; } },
  events: { on: () => () => {} },
  media: { extractFrames: async () => ({ frames: [], durationSec: 0 }) },
  system: { info: async () => ({ appVersion: 'preview', apiVersion: 1, pluginId: 'io.github.babyvibe.aitrenmay', language: process.env.LANG_CODE || 'vi', locale: 'vi-VN' }) },
  async call(operationId, params) {
    if (operationId === 'listAiAssistants') return assistants.map(a => ({ ...a }));
    if (operationId === 'createAiAssistant') {
      const a = { id: `a${assistants.length + 1}`, name: params.name, platform: params.platform, baseUrl: params.base_url, enabled: true, model: params.model || '' };
      assistants.push(a);
      return a;
    }
    // Demo data for the group form (no real accounts in the preview).
    if (operationId === 'listAccounts') return [
      { id: 'tg-owner', channel: 'telegram_user', display_name: 'Telegram của bạn' },
      { id: 'bot-hotro', channel: 'telegram_bot', display_name: 'Bot hỗ trợ (bot)' },
    ];
    // Groups as Deplao lists them: a picture kept on the machine is has_avatar_file (read with getConversationAvatar).
    if (operationId === 'listGroups') {
      const fold = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[đĐ]/g, 'd').toLowerCase();
      return PREVIEW_GROUPS.filter(x => !params.search || fold(x.display_name).includes(fold(params.search)));
    }
    // Every conversation, both kinds, as Deplao's conversation list gives them.
    if (operationId === 'listConversations') {
      const fold = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[đĐ]/g, 'd').toLowerCase();
      return [...PREVIEW_CHATS, ...PREVIEW_GROUPS].filter(x => !params.search || fold(x.display_name).includes(fold(params.search)));
    }
    if (operationId === 'getConversation') {
      const found = [...PREVIEW_GROUPS, ...PREVIEW_CHATS].find(x => x.thread_id === params.threadId);
      if (!found) throw new Error('NOT_FOUND');
      return found;
    }
    if (operationId === 'getConversationAvatar') {
      if (!([...PREVIEW_GROUPS, ...PREVIEW_CHATS].find(x => x.thread_id === params.threadId) || {}).has_avatar_file) throw new Error('NOT_FOUND');
      return { name: 'g.png', mime: 'image/png', size: 70, base64: PREVIEW_PNG };
    }
    // Telegram's shape: names in parts, a photo Deplao keeps on the machine read through getGroupMemberAvatar.
    if (operationId === 'listGroupMembers') return [
      { id: '900000001', firstName: 'Chủ', lastName: 'shop', username: 'chushop', avatar: '', has_avatar_file: true },
      { id: '900000005', firstName: 'Nhân viên', lastName: 'kỹ thuật 01', username: 'kythuat01', avatar: '' },
      { id: '900000002', firstName: 'Nhân viên chăm sóc 01', lastName: '', username: 'chamsoc01', avatar: '' },
      { id: '7700000001', firstName: '', lastName: '', username: 'only_username', avatar: '' },
      { id: '8000000002', firstName: 'Bot hỗ trợ', lastName: '', username: 'hotro_bot', isBot: true, avatar: '' },
    ];
    if (operationId === 'getGroupMemberAvatar') {
      if (params.userId !== '900000001') throw new Error('NOT_FOUND');
      return { name: 'a.png', mime: 'image/png', size: 70, base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==' };
    }
    if (['sendMessage', 'editMessage', 'sendTyping'].includes(operationId)) { console.log(`[${operationId}]`, JSON.stringify(params).slice(0, 200)); return { sent: [{ type: 'text', msg_id: String(Date.now()) }] }; }
    throw new Error(`preview: ${operationId} is not available`);
  },
};
const ctx = { deplao, dataDir, pluginId: 'io.github.babyvibe.aitrenmay', settings: {} };
await backend.activate(ctx);

const SDK = `window.deplao = {
  backend: { call: async (name, params) => {
    const res = await fetch('/__backend', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, params }) });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error || 'error');
    return body.result;
  } },
  system: { info: async () => ({ appVersion: 'preview', language: ${JSON.stringify(process.env.LANG_CODE || 'vi')}, locale: 'vi-VN' }) },
  ui: {
    toast: async (message, kind) => {
      const el = document.createElement('div');
      el.textContent = message;
      el.style.cssText = 'position:fixed;bottom:16px;left:50%;transform:translateX(-50%);padding:8px 14px;border-radius:8px;z-index:99;font:13px sans-serif;color:#fff;background:' + (kind === 'error' ? '#c62828' : kind === 'success' ? '#15803d' : '#334155');
      document.body.appendChild(el);
      setTimeout(() => el.remove(), 2500);
      return { ok: true };
    },
    theme: () => null, onTheme: () => () => {}, openExternal: async url => { window.open(url, '_blank'); return { ok: true }; },
    pickFolder: async () => { const p = window.prompt('Đường dẫn thư mục'); return p ? { path: p } : null; },
  },
};`;

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml' };
const FEATURES = ['suggestions', 'suggestions', 'chat', 'workflow', 'plugin', 'test'];
const ASSISTANTS = ['Giả lập của tôi', 'Hỗ trợ MyShop', null];

async function simulate(n) {
  const jobs = [];
  for (let i = 0; i < n; i++) {
    const feature = FEATURES[i % FEATURES.length];
    jobs.push(backend.aiProviders['gia-lap'].complete({
      requestId: `sim-${Date.now()}-${i}`,
      model: i % 5 === 0 ? 'gia-lap-cham' : 'gia-lap-nhanh',
      messages: [{ role: 'system', content: 'Bạn là trợ lý bán hàng.' }, { role: 'user', content: `Câu hỏi thử số ${i + 1}: shop còn hàng không, gọi 0912345678` }],
      maxTokens: 300,
      origin: { feature, assistantName: ASSISTANTS[i % ASSISTANTS.length] || undefined, callerPluginId: feature === 'plugin' ? 'vn.acme.crm' : undefined, workflowId: feature === 'workflow' ? 'wf-don-hang' : undefined },
      deadlineMs: Date.now() + 180_000,
    }, ctx).catch(() => null));
  }
  await Promise.all(jobs);
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${port}`);
  try {
    if (url.pathname === '/__deplao/sdk.js') {
      res.writeHead(200, { 'content-type': TYPES['.js'] });
      res.end(SDK);
      return;
    }
    if (url.pathname === '/__backend' && req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const { name, params } = JSON.parse(body || '{}');
      const fn = backend.commands[name];
      if (!fn) { res.writeHead(404, { 'content-type': TYPES['.json'] }); res.end(JSON.stringify({ error: `no command ${name}` })); return; }
      try {
        const result = await fn(params || {}, ctx);
        res.writeHead(200, { 'content-type': TYPES['.json'] });
        res.end(JSON.stringify({ result }));
      } catch (err) {
        res.writeHead(502, { 'content-type': TYPES['.json'] });
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }
    if (url.pathname === '/__simulate' && req.method === 'POST') {
      const n = Math.min(500, Math.max(1, Number(url.searchParams.get('n')) || 10));
      simulate(n);
      res.writeHead(202, { 'content-type': TYPES['.json'] });
      res.end(JSON.stringify({ started: n }));
      return;
    }
    if (url.pathname === '/') { res.writeHead(302, { location: '/ui/index.html' }); res.end(); return; }
    const rel = decodeURIComponent(url.pathname);
    const file = path.resolve(root, `.${rel}`);
    const allowed = [path.join(root, 'ui'), path.join(root, 'locales')].some(dir => file.startsWith(dir + path.sep));
    if (!allowed || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:" });
    fs.createReadStream(file).pipe(res);
  } catch (err) {
    res.writeHead(500);
    res.end(String(err && err.message));
  }
}).listen(port, () => console.log(`Deplao Connect AI preview: http://localhost:${port}/`));
