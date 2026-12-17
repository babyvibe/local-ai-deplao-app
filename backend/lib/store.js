'use strict';
/**
 * Files in the plugin data folder:
 *   requests/<YYYY-MM-DD>.jsonl  one record per AI turn
 *   content/<YYYY-MM-DD>.jsonl   full text of turns saved at the "Đầy đủ" level (deleted after 3 days)
 *   logs/<YYYY-MM-DD>.jsonl      technical log
 *   stats/<YYYY-MM>.json         hourly totals for the charts (13 months)
 * Retention: keep N days (setting) and at most 200 MB for the day files; over the size limit the oldest day goes first.
 * Synchronous I/O: the plugin backend has its own process and these files stay small.
 */
const fs = require('node:fs');
const path = require('node:path');
const { DAY, dayKey, isDayKey, monthKey } = require('./util');

const DAY_FOLDERS = ['requests', 'content', 'logs'];
const MAX_BYTES = 200 * 1024 * 1024;
const FULL_CONTENT_DAYS = 3;
const STATS_MONTHS = 13;

class DayFiles {
  constructor(root, folder) {
    this.dir = path.join(root, folder);
  }

  file(day) {
    if (!isDayKey(day)) throw new Error(`bad day key: ${day}`);
    return path.join(this.dir, `${day}.jsonl`);
  }

  append(day, obj) {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.appendFileSync(this.file(day), `${JSON.stringify(obj)}\n`);
  }

  /** Records of one day, oldest first; a damaged line is skipped. */
  read(day) {
    let text;
    try { text = fs.readFileSync(this.file(day), 'utf8'); } catch { return []; }
    const out = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try { out.push(JSON.parse(line)); } catch { /* damaged line */ }
    }
    return out;
  }

  /** Days that have a file, newest first. */
  days() {
    let names;
    try { names = fs.readdirSync(this.dir); } catch { return []; }
    return names.map(n => n.replace(/\.jsonl$/, '')).filter(isDayKey).sort().reverse();
  }

  remove(day) {
    try { fs.rmSync(this.file(day), { force: true }); return true; } catch { return false; }
  }

  size(day) {
    try { return fs.statSync(this.file(day)).size; } catch { return 0; }
  }
}

function bytesOf(file) {
  try { return fs.statSync(file).size; } catch { return 0; }
}

/**
 * Deletes what the retention rules say must go. Returns how many files were removed.
 * @param {string} root plugin data folder
 * @param {{ now: number, days: number, maxBytes?: number }} opts
 */
function applyRetention(root, { now, days, maxBytes = MAX_BYTES }) {
  let removed = 0;
  const keepFrom = dayKey(now - (Math.max(1, days) - 1) * DAY);
  const fullFrom = dayKey(now - (FULL_CONTENT_DAYS - 1) * DAY);
  const folders = Object.fromEntries(DAY_FOLDERS.map(f => [f, new DayFiles(root, f)]));

  for (const [name, files] of Object.entries(folders)) {
    const from = name === 'content' ? (fullFrom > keepFrom ? fullFrom : keepFrom) : keepFrom;
    for (const day of files.days()) {
      if (day < from && files.remove(day)) removed++;
    }
  }

  // Size cap over every day file, oldest day first (all folders of that day together).
  const entries = [];
  for (const [name, files] of Object.entries(folders)) {
    for (const day of files.days()) entries.push({ name, day, bytes: files.size(day) });
  }
  let total = entries.reduce((sum, e) => sum + e.bytes, 0);
  entries.sort((a, b) => (a.day === b.day ? a.name.localeCompare(b.name) : a.day < b.day ? -1 : 1));
  for (const e of entries) {
    if (total <= maxBytes) break;
    if (folders[e.name].remove(e.day)) {
      removed++;
      total -= e.bytes;
    }
  }

  // Stats: 13 months.
  const statsDir = path.join(root, 'stats');
  const oldest = new Date(now);
  oldest.setMonth(oldest.getMonth() - (STATS_MONTHS - 1), 1);
  const keepMonth = monthKey(oldest.getTime());
  let names = [];
  try { names = fs.readdirSync(statsDir); } catch { /* none yet */ }
  for (const n of names) {
    const m = /^(\d{4}-\d{2})\.json$/.exec(n);
    if (m && m[1] < keepMonth) {
      try { fs.rmSync(path.join(statsDir, n), { force: true }); removed++; } catch { /* ignore */ }
    }
  }
  return removed;
}

/** Total bytes of everything the plugin keeps (shown in Cài đặt). */
function usage(root) {
  let total = 0;
  for (const folder of [...DAY_FOLDERS, 'stats']) {
    const dir = path.join(root, folder);
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const n of names) total += bytesOf(path.join(dir, n));
  }
  return total;
}

module.exports = { DayFiles, applyRetention, usage, MAX_BYTES, FULL_CONTENT_DAYS, STATS_MONTHS };
