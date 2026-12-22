'use strict';
/**
 * The ERP task of a suspected bug, written for the owner, who reads it in Deplao's task editor (Quill). The HTML only
 * uses what that editor keeps: headings, paragraphs, bold and italic, bullet and numbered lists, quotes and code blocks
 * (it has no inline code). Every text from the chat or the AI is escaped. The same content goes to the notes file as
 * markdown. Labels follow the app's language: the task is the owner's, not the group's.
 */
const { t } = require('../t');
const { isImprovement } = require('./format');
const { conversationOf } = require('../antigravity/cli');

const LIMITS = { section: 3000, entry: 600, entries: 30, files: 40 };

function esc(text) {
  return String(text === undefined || text === null ? '' : text)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function cut(text, max) {
  const s = String(text || '').trim();
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

/** A task title from the AI: one line, no markdown, no trailing dot. */
function cleanTitle(title) {
  const line = String(title || '').split(/\r?\n/).map(s => s.trim()).find(Boolean) || '';
  return cut(line.replace(/^#+\s*/, '').replace(/\*\*|__|`/g, '').replace(/\s+/g, ' ').replace(/[.。]+$/, ''), 150);
}

/** "2026-12-01 10:22" (local time): reads the same in every language. */
function stamp(ms) {
  const d = new Date(Number(ms) || 0);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** "10:22", with the day in front when it is not the day of `ref`. */
function clock(ms, ref) {
  const full = stamp(ms);
  return full.slice(0, 10) === stamp(ref).slice(0, 10) ? full.slice(11) : full;
}

/** Markdown of the AI inside one line: **bold** stays bold; `code` and stray markers become plain text. */
function inline(text) {
  return esc(text).replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>').replace(/`([^`\n]+)`/g, '$1').replace(/\*\*/g, '');
}

function plainInline(text) {
  return String(text || '').replace(/\*\*([^*\n]+)\*\*/g, '$1').replace(/`([^`\n]+)`/g, '$1');
}

/** Lines of the AI → paragraphs and lists ("- x", "1. x"); its markdown headings become bold paragraphs. */
function blocks(text) {
  const out = [];
  let list = null;
  const flush = () => {
    if (!list) return;
    out.push(`<${list.tag}>${list.items.map(i => `<li>${inline(i)}</li>`).join('')}</${list.tag}>`);
    list = null;
  };
  for (const raw of cut(text, LIMITS.section).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) { flush(); continue; }
    const bullet = /^[-*•]\s+(.*)$/.exec(line);
    const number = /^\d+[.)]\s+(.*)$/.exec(line);
    if (bullet || number) {
      const tag = bullet ? 'ul' : 'ol';
      if (!list || list.tag !== tag) { flush(); list = { tag, items: [] }; }
      list.items.push((bullet || number)[1]);
      continue;
    }
    flush();
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    out.push(heading ? `<p><strong>${inline(heading[1])}</strong></p>` : `<p>${inline(line)}</p>`);
  }
  flush();
  return out.join('');
}

/** Every non-empty line is one item (markers the AI put in front are dropped). */
function items(text) {
  return cut(text, LIMITS.section).split(/\r?\n/).map(l => l.trim().replace(/^(?:[-*•]|\d+[.)])\s+/, '')).filter(Boolean);
}

function mediaWord(kind) {
  return ({ image: t('ảnh'), video: t('video'), file: t('file'), voice: t('tin thoại') })[kind] || '';
}

/** What was said in the group about this case, oldest first: each message with its time, sender and attachment kind. */
function conversation({ kase, question, reporter, at }) {
  const list = [];
  for (const turn of (kase && Array.isArray(kase.turns) ? kase.turns : [])) {
    for (const e of turn.entries || []) list.push(e);
  }
  if (!list.length) list.push({ at, sender: reporter, text: question, media: null });
  return list.slice(-LIMITS.entries).map(e => ({
    when: clock(e.at || at, at),
    sender: e.sender || '',
    text: cut(e.text, LIMITS.entry),
    media: e.media ? mediaWord(e.media.kind) : '',
  }));
}

/** Which assistant wrote it, and how to go on with its session on this machine. */
function sessionLine(name, sessionId) {
  const conversation = conversationOf(sessionId);
  if (conversation) return t('{{name}} · phiên Antigravity {{id}} · mở lại: agy --conversation {{id}}', { name, id: conversation });
  return sessionId ? t('{{name}} · phiên Claude {{id}} · mở lại: claude --resume {{id}}', { name, id: sessionId }) : name;
}

/**
 * @param {{ title: string, parsed: object, question: string, kase?: object|null, groupName: string, reporter: string,
 *   at: number, assistantName: string, sessionId?: string, filesRead?: string[], limited?: boolean, answer?: string,
 *   attached?: number }} input `answer` = what the bot replied in the group; `attached` = files added to the task
 * @returns {{ title: string, html: string, markdown: string, checklist: string[], priority: string }}
 */
function buildTask(input) {
  const p = input.parsed || {};
  // An improvement is noted for IT to weigh, not a bug to fix: other steps, normal priority.
  const improvement = isImprovement(p.kind);
  const title = cleanTitle(input.title) || t('Kiểm tra lỗi khách báo');
  const summary = cut(p.summary || input.question, 600);
  const facts = [[t('Nhóm'), input.groupName], [t('Người báo'), input.reporter], [t('Lúc'), stamp(input.at)]].filter(([, v]) => v);
  const verdict = [p.kind, Number.isFinite(p.confidence) ? t('chắc {{n}}%', { n: p.confidence }) : '', input.limited ? t('tra chưa hết') : '']
    .filter(Boolean).join(' · ');
  const known = items(p.known);
  const missing = items(p.ask);
  const talk = conversation(input);
  const answer = cut(input.answer, LIMITS.section).split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const files = (input.filesRead || []).slice(0, LIMITS.files);
  const session = sessionLine(input.assistantName, input.sessionId);
  const checklist = improvement
    ? [t('Xem xét đề xuất'), t('Quyết định có làm hay không'), t('Báo lại nhóm')]
    : [t('Tái hiện lỗi'), t('Xác nhận nguyên nhân'), t('Sửa lỗi'), t('Báo lại nhóm')];

  const html = [];
  const md = [`# ${title}`, ''];
  const section = (head, body, mdBody) => {
    if (!body) return;
    // The editor has no space above headings: an empty line keeps the sections apart.
    html.push(`<p><br></p><h3>${esc(head)}</h3>`, body);
    md.push(`## ${head}`, ...mdBody, '');
  };

  html.push(`<p><strong>${esc(t('Tóm tắt'))}:</strong> ${inline(summary)}</p>`);
  md.push(`**${t('Tóm tắt')}:** ${plainInline(summary)}`, '');
  if (facts.length) {
    html.push(`<p>${facts.map(([k, v]) => `<strong>${esc(k)}:</strong> ${esc(v)}`).join(' · ')}</p>`);
    md.push(facts.map(([k, v]) => `**${k}:** ${v}`).join(' · '), '');
  }
  if (verdict) {
    html.push(`<p><strong>${esc(t('Nhận định'))}:</strong> ${esc(verdict)}</p>`);
    md.push(`**${t('Nhận định')}:** ${verdict}`, '');
  }
  section(t('Thông tin đã có'), known.length && `<ul>${known.map(i => `<li>${inline(i)}</li>`).join('')}</ul>`, known.map(i => `- ${plainInline(i)}`));
  section(t('Còn thiếu'), missing.length && `<ul>${missing.map(i => `<li>${inline(i)}</li>`).join('')}</ul>`, missing.map(i => `- ${plainInline(i)}`));
  const line = e => [e.text, e.media ? `[${e.media}]` : ''].filter(Boolean).join(' ');
  const attachedNote = input.attached ? t('Ảnh, video, file trong nhóm: {{n}} tệp ở phần Tệp đính kèm.', { n: input.attached }) : '';
  section(t('Trao đổi trong nhóm'),
    `<ul>${talk.map(e => `<li><strong>${esc(`${e.when} ${e.sender}`.trim())}:</strong> ${esc(line(e))}</li>`).join('')}</ul>${attachedNote ? `<p><em>${esc(attachedNote)}</em></p>` : ''}`,
    [...talk.map(e => `- **${`${e.when} ${e.sender}`.trim()}:** ${line(e)}`), ...(attachedNote ? ['', `_${attachedNote}_`] : [])]);
  section(t('Bot đã trả lời'), answer.length && answer.map(l => `<blockquote>${inline(l)}</blockquote>`).join(''), answer.map(l => `> ${plainInline(l)}`));
  section(t('Ghi chú kỹ thuật'), p.technical && blocks(p.technical), [cut(p.technical, LIMITS.section)]);
  section(t('File đã đọc'), files.length && `<pre>${esc(files.join('\n'))}</pre>`, files.map(f => `- ${f}`));
  html.push(`<p><em>${esc(session)}</em></p>`);
  md.push(`## ${t('Việc cần làm')}`, ...checklist.map(c => `- [ ] ${c}`), '', `_${session}_`);
  return { title, html: html.join(''), markdown: md.join('\n'), checklist, priority: improvement ? 'normal' : 'high' };
}

/** The comment added to the open task when the same problem comes again. */
function repeatComment({ at, groupName, reporter, question }) {
  return t('Gặp thêm lúc {{at}} ở nhóm {{group}}, {{who}} báo: {{q}}', { at: stamp(at), group: groupName, who: reporter || '?', q: cut(question, 1500) });
}

module.exports = { buildTask, repeatComment, cleanTitle, blocks, stamp, esc };
