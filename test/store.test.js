'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DayFiles, applyRetention, usage } = require('../backend/lib/store');
const { Stats } = require('../backend/lib/stats');
const { EventFeed } = require('../backend/lib/events');
const { DAY, HOUR, dayKey } = require('../backend/lib/util');
const { tempDir, rmDir } = require('./helpers/fakes');

const NOW = new Date(2026, 10, 30, 12, 0, 0).getTime();

function writeDays(root, folder, count, bytes = 10) {
  const files = new DayFiles(root, folder);
  for (let i = 0; i < count; i++) files.append(dayKey(NOW - i * DAY), { pad: 'x'.repeat(bytes) });
  return files;
}

test('DayFiles appends JSON lines, skips damaged lines, lists days newest first', () => {
  const root = tempDir();
  try {
    const files = new DayFiles(root, 'requests');
    files.append('2026-11-29', { a: 1 });
    files.append('2026-11-30', { a: 2 });
    files.append('2026-11-30', { a: 3 });
    fs.appendFileSync(files.file('2026-11-30'), '{broken\n');
    assert.deepEqual(files.read('2026-11-30'), [{ a: 2 }, { a: 3 }]);
    assert.deepEqual(files.days(), ['2026-11-30', '2026-11-29']);
    assert.throws(() => files.file('../x'));
  } finally { rmDir(root); }
});

test('retention keeps N days per folder and full content only 3 days', () => {
  const root = tempDir();
  try {
    const requests = writeDays(root, 'requests', 20);
    const logs = writeDays(root, 'logs', 20);
    const content = writeDays(root, 'content', 10);
    applyRetention(root, { now: NOW, days: 14 });
    assert.equal(requests.days().length, 14);
    assert.equal(logs.days().length, 14);
    assert.deepEqual(content.days(), [dayKey(NOW), dayKey(NOW - DAY), dayKey(NOW - 2 * DAY)]);
    applyRetention(root, { now: NOW, days: 1 });
    assert.deepEqual(requests.days(), [dayKey(NOW)]);
  } finally { rmDir(root); }
});

test('over the size limit the oldest day goes first', () => {
  const root = tempDir();
  try {
    const requests = writeDays(root, 'requests', 5, 1000);
    const logs = writeDays(root, 'logs', 5, 1000);
    const perDay = requests.size(dayKey(NOW)) + logs.size(dayKey(NOW));
    applyRetention(root, { now: NOW, days: 90, maxBytes: perDay * 3 });
    assert.deepEqual(requests.days(), [dayKey(NOW), dayKey(NOW - DAY), dayKey(NOW - 2 * DAY)]);
    assert.deepEqual(logs.days(), [dayKey(NOW), dayKey(NOW - DAY), dayKey(NOW - 2 * DAY)]);
    assert.ok(usage(root) <= perDay * 3);
  } finally { rmDir(root); }
});

test('stats keep 13 months', () => {
  const root = tempDir();
  try {
    fs.mkdirSync(path.join(root, 'stats'), { recursive: true });
    for (const m of ['2025-10', '2025-11', '2026-11']) fs.writeFileSync(path.join(root, 'stats', `${m}.json`), '{}');
    applyRetention(root, { now: NOW, days: 14 });
    assert.deepEqual(fs.readdirSync(path.join(root, 'stats')).sort(), ['2025-11.json', '2026-11.json']);
  } finally { rmDir(root); }
});

test('Stats: hourly buckets per connection, survive a reload, count turns for the caps', () => {
  const root = tempDir();
  try {
    const stats = new Stats(root);
    const turn = (pid, at, status = 'done') => ({ providerId: pid, status, times: { received: at, started: at }, tokens: { input: 10, output: 5 }, runMs: 1000 });
    stats.add(turn('chatgpt', NOW - 30 * 60_000));
    stats.add(turn('chatgpt', NOW - 10 * 60_000, 'error'));
    stats.add(turn('claude', NOW - 3 * HOUR));
    stats.flush();
    const again = new Stats(root);
    const hours = again.hourly(NOW, 24);
    assert.equal(hours.length, 24);
    // NOW is 12:00 sharp: both chatgpt turns sit in the 11:00 bucket, the one before the current hour.
    assert.deepEqual(hours[hours.length - 2], { at: hours[hours.length - 2].at, turns: 2, errors: 1 });
    assert.equal(hours[hours.length - 1].turns, 0);
    assert.equal(again.turnsBetween('chatgpt', NOW - HOUR, NOW), 2);
    assert.equal(again.turnsBetween('claude', NOW - HOUR, NOW), 0);
    assert.deepEqual(again.tokensSince(NOW - DAY, NOW).chatgpt, { tokensIn: 20, tokensOut: 10, turns: 2 });
  } finally { rmDir(root); }
});

test('EventFeed returns only newer events and asks for a reload when the page fell behind', () => {
  const feed = new EventFeed(3);
  feed.push('a', 1); feed.push('b', 2);
  assert.deepEqual(feed.since(0).events.map(e => e.type), ['a', 'b']);
  assert.deepEqual(feed.since(1).events.map(e => e.type), ['b']);
  feed.push('c', 3); feed.push('d', 4); feed.push('e', 5);
  assert.equal(feed.since(1).reset, true);
  assert.deepEqual(feed.since(3).events.map(e => e.type), ['d', 'e']);
  assert.equal(feed.since(99).reset, true);
  assert.equal(feed.since(-1).reset, true);
});
