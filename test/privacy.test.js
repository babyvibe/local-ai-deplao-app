'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { maskSensitive, clip, inlineContent, scrubSecrets, flagsOnly } = require('../backend/lib/privacy');

test('masks Vietnamese phone numbers in their usual spellings', () => {
  for (const phone of ['0912345678', '0912 345 678', '0912.345.678', '+84912345678', '84 912 345 678', '02838123456']) {
    assert.equal(maskSensitive(`SĐT ${phone} nhé`), 'SĐT [số điện thoại] nhé', phone);
  }
});

test('masks emails, bank accounts and card numbers', () => {
  assert.equal(maskSensitive('mail an.nguyen@shop.vn'), 'mail [email]');
  assert.equal(maskSensitive('STK 1903 5678 9012 3456 Techcombank'), 'STK [dãy số] Techcombank');
  assert.equal(maskSensitive('thẻ 4111-1111-1111-1111'), 'thẻ [dãy số]');
  assert.equal(maskSensitive('TK 123456789'), 'TK [dãy số]');
});

test('keeps short numbers, prices and times', () => {
  const text = 'Đơn 3 món, 150.000đ, giao lúc 14:30 ngày 30/11, mã 4521';
  assert.equal(maskSensitive(text), text);
});

test('clip keeps the first and last 500 characters', () => {
  const long = `${'a'.repeat(600)}${'b'.repeat(600)}`;
  const out = clip(long);
  assert.ok(out.startsWith('a'.repeat(500)));
  assert.ok(out.endsWith('b'.repeat(500)));
  assert.ok(out.includes('[bỏ 200 ký tự]'));
  assert.equal(clip('ngắn'), 'ngắn');
});

test('inlineContent: none keeps nothing, short masks and cuts, full stays out of the record', () => {
  assert.equal(inlineContent('none', 'gọi 0912345678'), null);
  assert.equal(inlineContent('short', 'gọi 0912345678'), 'gọi [số điện thoại]');
  assert.equal(inlineContent('full', 'gọi 0912345678'), null);
});

test('scrubSecrets never lets credentials through, keeps usage counters', () => {
  const out = scrubSecrets({
    access_token: 'eyJhbGciOi.xxxxx',
    refreshToken: 'rt-abc',
    id_token: 'x',
    token: 'y',
    cookie: 'sid=1',
    headers: { Authorization: 'Bearer abc.def', accept: 'json' },
    apiKey: 'sk-123',
    env: { PATH: '/bin' },
    tokens: { input: 10, output: 5 },
    tokensIn: 10,
    note: 'Bearer abcdef123456 failed, key sk-ABCDEFGHIJKLMNOPQRSTU, jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.sigsigsig',
  });
  assert.deepEqual(Object.keys(out).sort(), ['headers', 'note', 'tokens', 'tokensIn']);
  assert.deepEqual(out.headers, { accept: 'json' });
  assert.deepEqual(out.tokens, { input: 10, output: 5 });
  assert.equal(out.note, 'Bearer [ẩn] failed, key [token], jwt [token]');
});

test('flagsOnly writes the flags of a command line, never the values', () => {
  assert.equal(flagsOnly(['-p', '--output-format', 'json', '--system-prompt-file', 'C:/tmp/x.txt', 'câu hỏi của khách']),
    '-p --output-format --system-prompt-file');
});
