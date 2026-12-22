'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { toChatGPT, toClaude, normalizeMessages, lengthHint, sentText, breakFileMentions } = require('../backend/lib/mapping');

test('normalizeMessages drops empty and odd items, keeps unknown roles as user', () => {
  assert.deepEqual(normalizeMessages([
    { role: 'system', content: ' Bạn là trợ lý ' },
    null,
    { role: 'user', content: '   ' },
    { role: 'tool', content: 'x' },
    { role: 'assistant', content: 'Dạ' },
    { role: 'user', content: 42 },
  ]), [
    { role: 'system', content: 'Bạn là trợ lý' },
    { role: 'user', content: 'x' },
    { role: 'assistant', content: 'Dạ' },
  ]);
});

test('lengthHint turns maxTokens into an approximate word count', () => {
  assert.equal(lengthHint(1000), 'Trả lời tối đa khoảng 700 từ.');
  assert.equal(lengthHint(10), 'Trả lời tối đa khoảng 20 từ.');
  assert.equal(lengthHint(undefined), '');
  assert.equal(lengthHint(0), '');
});

test('toChatGPT: system messages become instructions, the rest input items', () => {
  const out = toChatGPT([
    { role: 'system', content: 'Bạn bán mỹ phẩm.' },
    { role: 'system', content: 'Trả lời ngắn.' },
    { role: 'user', content: 'Còn hàng không?' },
    { role: 'assistant', content: 'Dạ còn ạ.' },
    { role: 'user', content: 'Giá bao nhiêu?' },
  ], { maxTokens: 200 });
  assert.equal(out.instructions, 'Bạn bán mỹ phẩm.\n\nTrả lời ngắn.\n\nTrả lời tối đa khoảng 140 từ.');
  assert.deepEqual(out.input, [
    { role: 'user', content: [{ type: 'input_text', text: 'Còn hàng không?' }] },
    { role: 'assistant', content: [{ type: 'output_text', text: 'Dạ còn ạ.' }] },
    { role: 'user', content: [{ type: 'input_text', text: 'Giá bao nhiêu?' }] },
  ]);
});

test('toClaude: one question goes as is', () => {
  assert.deepEqual(toClaude([{ role: 'system', content: 'S' }, { role: 'user', content: 'Chào' }]), { systemPrompt: 'S', prompt: 'Chào' });
});

test('toClaude: history becomes a Khách / Bạn dialogue ending with the message to answer', () => {
  const out = toClaude([
    { role: 'system', content: 'S' },
    { role: 'user', content: 'Còn hàng không?' },
    { role: 'assistant', content: 'Dạ còn ạ.' },
    { role: 'user', content: 'Giá bao nhiêu?' },
  ], { maxTokens: 100 });
  assert.equal(out.systemPrompt, 'S\n\nTrả lời tối đa khoảng 70 từ.');
  assert.equal(out.prompt, [
    'Lịch sử hội thoại (cũ đến mới):',
    'Khách: Còn hàng không?',
    'Bạn: Dạ còn ạ.',
    '',
    'Tin mới nhất của Khách:',
    'Giá bao nhiêu?',
    '',
    'Viết câu trả lời tiếp theo của Bạn. Chỉ trả về nội dung câu trả lời.',
  ].join('\n'));
});

test('toClaude: a conversation ending with our own message asks for the next message', () => {
  const out = toClaude([{ role: 'user', content: 'A' }, { role: 'assistant', content: 'B' }]);
  assert.ok(out.prompt.startsWith('Lịch sử hội thoại (cũ đến mới):\nKhách: A\nBạn: B\n'));
  assert.ok(!out.prompt.includes('Tin mới nhất'));
});

test('breakFileMentions: a path after "@" in someone\'s text no longer names a file to Claude Code; people and links stay as written', () => {
  for (const file of ['C:\\Users\\a\\.env', '/etc/passwd', '~/.ssh/id_rsa', '../secret.txt', '..', '"C:\\my files\\a.txt"', 'src/app.ts']) {
    for (const before of ['', 'xem ', '(', 'dòng một\n', 'a,']) assert.equal(breakFileMentions(`${before}@${file} nhé`), `${before}@\uFEFF${file} nhé`);
  }
  assert.equal(breakFileMentions('@a/b @c/d'), '@\uFEFFa/b @\uFEFFc/d');
  for (const text of ['@minh xem giúp @lan.', 'mail a@shop.vn/x', 'https://www.tiktok.com/@shop/video/1', '5@10', '@ /x', '', '@']) assert.equal(breakFileMentions(text), text);
});

test('sentText keeps the roles for the record', () => {
  assert.equal(sentText([{ role: 'system', content: 'S' }, { role: 'user', content: 'Q' }]), '[system] S\n\n[user] Q');
});
