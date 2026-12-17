'use strict';
/**
 * What support conversations and assistants learn over time, kept as markdown files the owner can read and edit:
 *
 *  - one file per conversation, <dataDir>/cskh-memory/<conversation>.md: "Điều cần nhớ" (what the AI was asked to keep:
 *    how people want answers, conclusions of cases, what IT confirmed) and "Các lần hỏi gần đây" (one line per turn);
 *  - one file per assistant, <dataDir>/assistants/<id>/knowledge.md: product facts all its conversations share, added
 *    by the owner, directly or by approving what the AI proposed.
 *
 * Both go into the prompt of every turn (capped), so a new session of the conversation still knows what the old ones
 * learned. The conversation file is keyed by the conversation, not the binding: linked again, it finds its notes.
 */
const fs = require('node:fs');
const path = require('node:path');

// Lines kept in a conversation's file, and how many of them go into the prompt.
const NOTES_MAX = 40;
const RECENT_MAX = 20;
const PROMPT_NOTES = 30;
const PROMPT_RECENT = 10;
// The newest part of the assistant's knowledge that goes into the prompt.
const PROMPT_KNOWLEDGE_CHARS = 6000;
// One note at most this long; whole files at most this long when the owner saves them.
const LINE_MAX = 240;
const MEMORY_FILE_MAX = 20_000;
const KNOWLEDGE_FILE_MAX = 30_000;

const NOTES_HEAD = '## Điều cần nhớ';
const RECENT_HEAD = '## Các lần hỏi gần đây';

/** A file name for the conversation of `binding`: channel, account, chat and topic, nothing else. */
function conversationKey(binding) {
  const parts = [binding.channel, binding.accountId, binding.threadId, binding.topicId].filter(Boolean).map(String);
  return parts.join('_').replace(/[^\w.-]+/g, '-').slice(0, 160) || 'hoi-thoai';
}

function memoryPath(dataDir, binding) {
  return path.join(dataDir, 'cskh-memory', `${conversationKey(binding)}.md`);
}

function knowledgePath(dataDir, assistantId) {
  return path.join(dataDir, 'assistants', String(assistantId), 'knowledge.md');
}

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

function writeText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

/** "02/12" or "02/12 14:25", in the machine's time. */
function stamp(ms, withTime = false) {
  const d = new Date(ms);
  const two = n => String(n).padStart(2, '0');
  return `${two(d.getDate())}/${two(d.getMonth() + 1)}${withTime ? ` ${two(d.getHours())}:${two(d.getMinutes())}` : ''}`;
}

/** Lower case, no accents, no date in front, words only: to tell whether a line is already there. */
function same(text) {
  return String(text || '').replace(/^\[[^\]]*\]\s*/, '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** The lines of a part the AI wrote ("GHI NHỚ: a\n- b"), list marks removed; several sentences on a line are several notes. */
function linesOf(text) {
  return String(text || '').split(/\r?\n/)
    .map(l => l.trim().replace(/^(?:[-*•]|\d+[.)])\s+/, '').trim())
    .flatMap(l => l.split(/(?<=[.!?])\s+(?=\p{Lu})/u))
    .map(l => l.trim()).filter(Boolean);
}

/** Share of the words of the shorter text found in the other one. */
function overlap(a, b) {
  const words = s => new Set(same(s).split(' ').filter(w => w.length > 1));
  const wa = words(a);
  const wb = words(b);
  if (!wa.size || !wb.size) return 0;
  let shared = 0;
  for (const w of wa) if (wb.has(w)) shared++;
  return shared / Math.min(wa.size, wb.size);
}

/**
 * Two notes about the same thing, so the newer replaces the older: the same subject before a ":" ("Ca gửi hàng loạt
 * Zalo cá nhân: chưa kết luận" then "…: không phải lỗi"), or most of their words shared.
 */
function alike(a, b) {
  const subject = s => {
    const x = String(s || '').replace(/^\[[^\]]*\]\s*/, '');
    const i = x.indexOf(':');
    return i > 0 && i <= 100 ? x.slice(0, i) : '';
  };
  const sa = subject(a);
  const sb = subject(b);
  if (sa && sb) return overlap(sa, sb) >= 0.8;
  return overlap(a, b) >= 0.75;
}

/** The two lists of a conversation's file; lines the owner typed without the headings count as notes. */
function parseMemory(text) {
  const notes = [];
  const recent = [];
  let into = notes;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (/^#{1,6}\s/.test(line)) {
      const head = same(line);
      if (/gan day/.test(head)) into = recent;
      else if (/can nho/.test(head)) into = notes;
      continue;
    }
    into.push(line.replace(/^[-*•]\s+/, '').slice(0, LINE_MAX * 2));
  }
  return { notes, recent };
}

function renderMemory(title, { notes, recent }) {
  return [`# Ghi nhớ: ${title || ''}`.trim(), '', NOTES_HEAD, ...notes.map(n => `- ${n}`), '', RECENT_HEAD, ...recent.map(r => `- ${r}`), ''].join('\n');
}

function readMemory(dataDir, binding) {
  return parseMemory(readText(memoryPath(dataDir, binding)));
}

/** Number of notes and of recent questions kept for the conversation of `binding`. */
function counts(dataDir, binding) {
  const m = readMemory(dataDir, binding);
  return { notes: m.notes.length, recent: m.recent.length };
}

/**
 * Adds notes (new ones only, dated) and one line about the turn to the conversation's file, keeping the newest
 * NOTES_MAX / RECENT_MAX. Returns the notes actually added.
 */
function remember(dataDir, binding, { notes = [], recent = '' } = {}, now = Date.now()) {
  const m = readMemory(dataDir, binding);
  const added = [];
  for (const note of notes) {
    const line = String(note || '').trim().slice(0, LINE_MAX);
    if (!line || m.notes.some(n => same(n) === same(line))) continue;
    // A newer note on the same thing (a case that got its conclusion) replaces the older one.
    m.notes = m.notes.filter(n => !alike(n, line));
    m.notes.push(`[${stamp(now)}] ${line}`);
    added.push(line);
  }
  if (recent) m.recent.push(`[${stamp(now, true)}] ${String(recent).trim().slice(0, LINE_MAX)}`);
  m.notes = m.notes.slice(-NOTES_MAX);
  m.recent = m.recent.slice(-RECENT_MAX);
  if (added.length || recent) writeText(memoryPath(dataDir, binding), renderMemory(binding.name, m));
  return added;
}

/** The conversation's part of the prompt: its notes and its newest questions, or '' when there is none. */
function memoryForPrompt(dataDir, binding) {
  const m = readMemory(dataDir, binding);
  const lines = [];
  if (m.notes.length) lines.push('Điều cần nhớ:', ...m.notes.slice(-PROMPT_NOTES).map(n => `- ${n}`));
  if (m.recent.length) lines.push(...(lines.length ? [''] : []), 'Các lần hỏi gần đây (cũ tới mới):', ...m.recent.slice(-PROMPT_RECENT).map(r => `- ${r}`));
  return lines.join('\n');
}

/** The conversation's file as the owner edits it (an empty template when there is none yet). */
function memoryText(dataDir, binding) {
  return readText(memoryPath(dataDir, binding)) || renderMemory(binding.name, { notes: [], recent: [] });
}

/** The owner's edit of a conversation's file, kept in the same layout; returns the new counts. */
function saveMemoryText(dataDir, binding, text) {
  const m = parseMemory(String(text || '').slice(0, MEMORY_FILE_MAX));
  writeText(memoryPath(dataDir, binding), renderMemory(binding.name, { notes: m.notes.slice(-NOTES_MAX), recent: m.recent.slice(-RECENT_MAX) }));
  return counts(dataDir, binding);
}

function knowledgeText(dataDir, assistantId) {
  return readText(knowledgePath(dataDir, assistantId));
}

/** The facts of `knowledge.md` (its list lines and paragraphs, without the title). */
function knowledgeLines(dataDir, assistantId) {
  return knowledgeText(dataDir, assistantId).split(/\r?\n/).map(l => l.trim()).filter(l => l && !/^#\s/.test(l)).map(l => l.replace(/^[-*•]\s+/, ''));
}

function hasKnowledge(dataDir, assistantId, fact) {
  const key = same(fact);
  return !!key && knowledgeLines(dataDir, assistantId).some(l => same(l) === key);
}

/** Appends one fact to the assistant's knowledge (a new file starts with a title). */
function addKnowledge(dataDir, assistant, fact) {
  const file = knowledgePath(dataDir, assistant.id);
  const now = readText(file);
  const head = now.trim() ? now.replace(/\s*$/, '\n') : `# Kiến thức: ${assistant.name || assistant.id}\n\n`;
  writeText(file, `${head}- ${String(fact).trim().slice(0, LINE_MAX)}\n`);
}

function saveKnowledgeText(dataDir, assistantId, text) {
  writeText(knowledgePath(dataDir, assistantId), String(text || '').slice(0, KNOWLEDGE_FILE_MAX));
  return { lines: knowledgeLines(dataDir, assistantId).length };
}

/** The assistant's part of the prompt: its knowledge, the newest part when it is long, or ''. */
function knowledgeForPrompt(dataDir, assistantId) {
  const body = knowledgeLines(dataDir, assistantId).map(l => `- ${l}`).join('\n');
  return body.length > PROMPT_KNOWLEDGE_CHARS ? body.slice(-PROMPT_KNOWLEDGE_CHARS).replace(/^[^\n]*\n/, '') : body;
}

module.exports = {
  conversationKey, memoryPath, knowledgePath, parseMemory, renderMemory, linesOf, same, alike, counts, remember, memoryForPrompt,
  memoryText, saveMemoryText, knowledgeText, knowledgeLines, hasKnowledge, addKnowledge, saveKnowledgeText,
  knowledgeForPrompt, LINE_MAX,
};
