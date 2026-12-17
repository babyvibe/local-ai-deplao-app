'use strict';
/**
 * Hourly totals per connection, kept in stats/<YYYY-MM>.json: { "YYYY-MM-DDTHH": { "<providerId>": bucket } }.
 * Writes are batched (flush) so a busy hour does not rewrite the file on every turn.
 */
const fs = require('node:fs');
const path = require('node:path');
const { HOUR, hourKey, monthKey, startOfHour } = require('./util');

const emptyBucket = () => ({ turns: 0, errors: 0, tokensIn: 0, tokensOut: 0, durationMs: 0 });

class Stats {
  constructor(root) {
    this.dir = path.join(root, 'stats');
    this.months = new Map();
    this.dirty = new Set();
  }

  month(key) {
    if (!this.months.has(key)) {
      let data = {};
      try { data = JSON.parse(fs.readFileSync(path.join(this.dir, `${key}.json`), 'utf8')) || {}; } catch { /* new month */ }
      this.months.set(key, data && typeof data === 'object' ? data : {});
    }
    return this.months.get(key);
  }

  /** Adds one finished turn to the hour it started in. */
  add(turn) {
    const at = turn.times && (turn.times.started || turn.times.received);
    if (!at || !turn.providerId) return;
    const month = monthKey(at);
    const hours = this.month(month);
    const hour = hourKey(at);
    hours[hour] = hours[hour] || {};
    const b = hours[hour][turn.providerId] = hours[hour][turn.providerId] || emptyBucket();
    b.turns += 1;
    if (turn.status === 'error') b.errors += 1;
    b.tokensIn += Number(turn.tokens && turn.tokens.input) || 0;
    b.tokensOut += Number(turn.tokens && turn.tokens.output) || 0;
    b.durationMs += Number(turn.runMs) || 0;
    this.dirty.add(month);
  }

  bucket(ms, providerId) {
    const hours = this.month(monthKey(ms));
    const row = hours[hourKey(ms)] || {};
    if (providerId) return row[providerId] || emptyBucket();
    const sum = emptyBucket();
    for (const b of Object.values(row)) for (const k of Object.keys(sum)) sum[k] += Number(b[k]) || 0;
    return sum;
  }

  /** The last `count` hours up to now, oldest first: [{ at, turns, errors }]. */
  hourly(now, count = 24) {
    const out = [];
    const last = startOfHour(now);
    for (let i = count - 1; i >= 0; i--) {
      const at = last - i * HOUR;
      const b = this.bucket(at);
      out.push({ at, turns: b.turns, errors: b.errors });
    }
    return out;
  }

  /** Turns of one connection between two times (whole hours), for the caps after a restart. */
  turnsBetween(providerId, from, to) {
    let total = 0;
    for (let at = startOfHour(from); at <= to; at += HOUR) total += this.bucket(at, providerId).turns;
    return total;
  }

  /** Token totals per connection for the last `days` days (Hạn mức). */
  tokensSince(from, to) {
    const out = {};
    for (let at = startOfHour(from); at <= to; at += HOUR) {
      const row = this.month(monthKey(at))[hourKey(at)] || {};
      for (const [pid, b] of Object.entries(row)) {
        out[pid] = out[pid] || { tokensIn: 0, tokensOut: 0, turns: 0 };
        out[pid].tokensIn += Number(b.tokensIn) || 0;
        out[pid].tokensOut += Number(b.tokensOut) || 0;
        out[pid].turns += Number(b.turns) || 0;
      }
    }
    return out;
  }

  flush() {
    if (!this.dirty.size) return;
    fs.mkdirSync(this.dir, { recursive: true });
    for (const month of this.dirty) {
      const file = path.join(this.dir, `${month}.json`);
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.months.get(month) || {}));
      fs.renameSync(tmp, file);
    }
    this.dirty.clear();
  }

  /** Forget cached months (retention may have deleted them). */
  reset() {
    this.flush();
    this.months.clear();
  }
}

module.exports = { Stats };
