'use strict';
/**
 * Deplao sends an OpenAI-style message list ({ role: system | user | assistant, content }) to every provider. These pure
 * functions turn it into what each connection takes. The texts added here are prompt text for the AI, not UI text, so
 * they are not translated.
 */

const ROLES = new Set(['system', 'user', 'assistant']);

/** Messages with a known role and some text; anything else is dropped. */
function normalizeMessages(messages) {
  const out = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || typeof m.content !== 'string' || !m.content.trim()) continue;
    out.push({ role: ROLES.has(m.role) ? m.role : 'user', content: m.content.trim() });
  }
  return out;
}

/**
 * Neither connection takes an output token limit (ChatGPT plan usage refuses max_output_tokens, claude -p has no flag),
 * so the limit becomes a length hint in the instructions. Roughly 0.7 words per token.
 */
function lengthHint(maxTokens) {
  const tokens = Number(maxTokens);
  if (!Number.isFinite(tokens) || tokens <= 0) return '';
  const words = Math.max(20, Math.round(tokens * 0.7));
  return `Trả lời tối đa khoảng ${words} từ.`;
}

function systemText(list, maxTokens) {
  const parts = list.filter(m => m.role === 'system').map(m => m.content);
  const hint = lengthHint(maxTokens);
  if (hint) parts.push(hint);
  return parts.join('\n\n');
}

/**
 * ChatGPT Responses API (plan usage): system messages joined into `instructions`, the conversation as `input` items.
 * User text is `input_text`, earlier assistant answers are `output_text`.
 */
function toChatGPT(messages, { maxTokens } = {}) {
  const list = normalizeMessages(messages);
  const input = list
    .filter(m => m.role !== 'system')
    .map(m => ({
      role: m.role,
      content: [{ type: m.role === 'assistant' ? 'output_text' : 'input_text', text: m.content }],
    }));
  return { instructions: systemText(list, maxTokens), input };
}

/**
 * Claude Code (`claude -p`) takes one turn: the system prompt goes to its own file, the history is written as a dialogue
 * with the roles "Khách" (the user side) and "Bạn" (the assistant), ending with the message to answer.
 */
function toClaude(messages, { maxTokens } = {}) {
  const list = normalizeMessages(messages);
  const turns = list.filter(m => m.role !== 'system');
  const systemPrompt = systemText(list, maxTokens);
  if (turns.length === 1 && turns[0].role === 'user') return { systemPrompt, prompt: turns[0].content };

  const last = turns[turns.length - 1];
  const answering = last && last.role === 'user';
  const history = answering ? turns.slice(0, -1) : turns;
  const lines = [];
  if (history.length) {
    lines.push('Lịch sử hội thoại (cũ đến mới):');
    for (const m of history) lines.push(`${m.role === 'assistant' ? 'Bạn' : 'Khách'}: ${m.content}`);
    lines.push('');
  }
  if (answering) {
    lines.push('Tin mới nhất của Khách:');
    lines.push(last.content);
    lines.push('');
  }
  lines.push('Viết câu trả lời tiếp theo của Bạn. Chỉ trả về nội dung câu trả lời.');
  return { systemPrompt, prompt: lines.join('\n') };
}

/**
 * Claude Code attaches the file named by "@path" in a prompt, from anywhere on the machine, and prompts carry what
 * customers write. An invisible character after the "@" leaves the text readable and takes that meaning away; people
 * ("@minh") and web addresses with an "@" inside stay as they are.
 */
function breakFileMentions(text) {
  return String(text || '').replace(/(^|[\s("'[{<,;])@(?=(\S+))/g, (all, before, word) => (/[\\/:~"']|\.\./.test(word) ? `${before}@\uFEFF` : all));
}

/** Everything that was sent, as one text, for the record (then masked and cut by the content level). */
function sentText(messages) {
  return normalizeMessages(messages).map(m => `[${m.role}] ${m.content}`).join('\n\n');
}

module.exports = { normalizeMessages, lengthHint, toChatGPT, toClaude, breakFileMentions, sentText };
