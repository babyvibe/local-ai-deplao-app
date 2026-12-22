'use strict';
/**
 * Conversations the Antigravity CLI saved for this app. The CLI keeps every headless run on disk (the whole text, and
 * the pictures it read), next to the user's own conversations. The app removes its own again: a plain turn's as soon as
 * it is answered, a bound chat's once nobody can go on with it.
 *
 * Only conversations this app started are ever touched: their ids are written to <dataDir>/antigravity-conversations.json
 * with the time from which each may go, so a restart does not forget them.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { t } = require('../t');
const { UUID } = require('./cli');

const SWEEP_DELAY_MS = 3000;
const SWEEP_EVERY_MS = 6 * 3600_000;
// Ids per command, and how often one that cannot be removed is tried.
const PER_CALL = 20;
const MAX_TRIES = 5;

class AgyConversations {
  /**
   * @param {{ dataDir?: string, clean: (ids: string[]) => Promise<boolean>, now?: () => number, home?: string,
   *   log?: Function, delayMs?: number, everyMs?: number }} opts clean = `agy conversations clean --yes <ids>`: true when done
   */
  constructor(opts) {
    this.file = opts.dataDir ? path.join(opts.dataDir, 'antigravity-conversations.json') : null;
    this.clean = opts.clean;
    this.now = opts.now || Date.now;
    // The CLI removes its record of a conversation but leaves this folder (transcript, pictures).
    this.brain = path.join(opts.home || os.homedir(), '.gemini', 'antigravity-cli', 'brain');
    this.log = opts.log || (() => {});
    this.delayMs = opts.delayMs === undefined ? SWEEP_DELAY_MS : opts.delayMs;
    this.timer = null;
    this.sweeping = null;
    this.items = this.load();
    this.every = setInterval(() => { this.sweep(); }, opts.everyMs || SWEEP_EVERY_MS);
    if (this.every.unref) this.every.unref();
    if (Object.keys(this.items).length) this.soon();
  }

  /** { "<id>": { after: ms, tries } } */
  load() {
    const out = {};
    if (!this.file) return out;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const [id, v] of Object.entries(raw || {})) if (UUID.test(id) && v) out[id] = { after: Number(v.after) || 0, tries: Number(v.tries) || 0 };
    } catch { /* none yet */ }
    return out;
  }

  save() {
    // Without its folder the app was removed meanwhile: it is not made again.
    if (!this.file || !fs.existsSync(path.dirname(this.file))) return;
    try {
      fs.writeFileSync(this.file, JSON.stringify(this.items));
    } catch (err) {
      this.log('warn', t('Không ghi được danh sách cuộc trò chuyện Antigravity cần dọn'), { error: String(err && err.message) });
    }
  }

  /** A conversation someone may go on with for `ms` from now (counted again after every turn). */
  keep(id, ms) {
    if (!UUID.test(id || '')) return;
    this.items[id] = { after: this.now() + ms, tries: 0 };
    this.save();
  }

  /** A conversation nobody needs any more. */
  drop(id) {
    if (!UUID.test(id || '')) return;
    this.items[id] = { after: 0, tries: 0 };
    this.save();
    this.soon();
  }

  /** Several turns in a row are cleaned in one go. */
  soon() {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.sweep(); }, this.delayMs);
    if (this.timer.unref) this.timer.unref();
  }

  sweep() {
    if (!this.sweeping) this.sweeping = this.removeDue().catch(() => {}).finally(() => { this.sweeping = null; });
    return this.sweeping;
  }

  async removeDue() {
    const due = Object.keys(this.items).filter(id => this.items[id].after <= this.now());
    for (let i = 0; i < due.length; i += PER_CALL) {
      const ids = due.slice(i, i + PER_CALL);
      if (await this.clean(ids)) { ids.forEach(id => this.forget(id)); continue; }
      // One id the CLI does not know refuses the whole call: one at a time then.
      for (const id of ids) {
        const item = this.items[id];
        if ((ids.length > 1 && await this.clean([id])) || (item.tries += 1) >= MAX_TRIES) this.forget(id);
      }
    }
    if (due.length) this.save();
  }

  forget(id) {
    delete this.items[id];
    try { fs.rmSync(path.join(this.brain, id), { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch { /* in use: only text the CLI no longer lists */ }
  }

  close() {
    clearInterval(this.every);
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

module.exports = { AgyConversations };
