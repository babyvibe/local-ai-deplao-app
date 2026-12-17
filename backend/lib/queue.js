'use strict';
/**
 * One queue for every AI turn of the plugin.
 *  - Work someone is waiting for (interactive: reply suggestions, the AI panel, tests, employees) starts before background
 *    work (workflows, other apps, API); first come first served inside each class.
 *  - Each connection runs at most `capacity(providerId)` turns at once.
 *  - At most 50 turns wait; a turn that waits longer than 120 s, or past Deplao's deadline, fails with AI_TIMEOUT.
 *  - A turn that runs past the run timeout (or the deadline) is aborted through its AbortSignal: AI_TIMEOUT.
 *  - Caps per connection per hour / day: at the cap background work fails with AI_LIMIT, interactive work still runs.
 *  - After a connection answers AI_LIMIT it is paused until the time the provider gave (15 min when unknown); waiting work
 *    of that connection fails right away with AI_LIMIT so Deplao moves on to the fallback assistant. When the pause ends,
 *    one turn goes through as a probe; the others keep failing fast until the probe says the limit is over.
 * The clock is injectable so tests can drive time.
 */
const { AiError } = require('./errors');
const { t } = require('./t');
const { HOUR, DAY, clockTime, dayKey, hourKey, startOfDay, startOfHour } = require('./util');

const MAX_WAITING = 50;
const WAIT_MS = 120_000;
const LIMIT_PAUSE_MS = 15 * 60_000;
const PROBE_BUSY_RETRY_MS = 60_000;
const ABORT_GRACE_MS = 10_000;

const realClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: id => clearTimeout(id),
};

const rank = entry => (entry.priority === 'interactive' ? 0 : 1);

class Scheduler {
  /**
   * @param {{
   *   clock?: { now(): number, setTimeout(fn: Function, ms: number): any, clearTimeout(id: any): void },
   *   capacity: (providerId: string) => number,
   *   caps: (providerId: string) => { perHour: number, perDay: number },
   *   runTimeoutMs: () => number,
   *   onState?: (providerId: string) => void,
   * }} opts
   */
  constructor(opts) {
    this.opts = opts;
    this.clock = opts.clock || realClock;
    this.waiting = [];
    this.running = new Map();
    this.paused = new Map();
    this.usage = new Map();
    this.seq = 0;
    this.pumping = false;
  }

  /** Turns already used this hour / today (read from the stats after a restart). */
  seedUsage(providerId, hourCount, dayCount) {
    const now = this.clock.now();
    this.usage.set(providerId, { hour: hourKey(now), hourCount: hourCount || 0, day: dayKey(now), dayCount: dayCount || 0 });
  }

  usageOf(providerId) {
    const now = this.clock.now();
    let u = this.usage.get(providerId);
    if (!u) {
      u = { hour: hourKey(now), hourCount: 0, day: dayKey(now), dayCount: 0 };
      this.usage.set(providerId, u);
    }
    if (u.hour !== hourKey(now)) { u.hour = hourKey(now); u.hourCount = 0; }
    if (u.day !== dayKey(now)) { u.day = dayKey(now); u.dayCount = 0; }
    return u;
  }

  stateOf(providerId) {
    const p = this.paused.get(providerId);
    const u = this.usageOf(providerId);
    return {
      running: this.running.get(providerId) || 0,
      waiting: this.waiting.filter(e => e.providerId === providerId).length,
      pausedUntil: p ? (Number.isFinite(p.until) ? p.until : null) : null,
      pauseReason: p ? p.reason : null,
      usedHour: u.hourCount,
      usedDay: u.dayCount,
    };
  }

  waitingCount() {
    return this.waiting.length;
  }

  /**
   * Queues one turn. `run(signal)` does the work; `onStart(at)` is called when it leaves the queue.
   * `runTimeoutMs` replaces the run timeout of the settings for this job (support-group turns follow their assistant).
   * @param {{ providerId: string, priority: 'interactive'|'background', deadlineMs?: number, runTimeoutMs?: number, run: (signal: AbortSignal) => Promise<any>, onStart?: (at: number) => void }} job
   */
  submit(job) {
    return new Promise((resolve, reject) => {
      const now = this.clock.now();
      const refusal = this.refusal(job.providerId, job.priority, now);
      if (refusal instanceof Error) { reject(refusal); return; }
      if (this.waiting.length >= MAX_WAITING) {
        reject(new AiError('AI_TIMEOUT', t('Hàng đợi đang đầy, thử lại sau')));
        return;
      }
      const deadline = Number.isFinite(job.deadlineMs) ? job.deadlineMs : Infinity;
      const waitMs = Math.min(WAIT_MS, deadline - now - 2000);
      if (waitMs <= 0) {
        reject(new AiError('AI_TIMEOUT', t('Hết thời gian chờ trước khi kịp chạy')));
        return;
      }
      const entry = { ...job, deadline, seq: ++this.seq, resolve, reject, settled: false, probe: refusal === 'probe' };
      if (entry.probe) this.paused.get(job.providerId).probeInFlight = true;
      entry.waitTimer = this.clock.setTimeout(() => this.expire(entry), waitMs);
      this.waiting.push(entry);
      this.pump();
    });
  }

  /** Why this turn cannot be queued now (an AiError), 'probe' when it is the probe after a limit pause, or null. */
  refusal(providerId, priority, now) {
    const p = this.paused.get(providerId);
    if (p) {
      if (p.reason === 'manual') return new AiError('AI_UNAVAILABLE', t('Kết nối đang tạm dừng'));
      if (now < p.until) {
        return new AiError('AI_LIMIT', t('Hết lượt đến {{time}}', { time: clockTime(p.until, now) }), { retryAfterMs: p.until - now });
      }
      if (p.probeInFlight) return new AiError('AI_LIMIT', t('Đang thử lại kết nối sau khi hết lượt'), { retryAfterMs: PROBE_BUSY_RETRY_MS });
      return 'probe';
    }
    if (priority !== 'interactive') {
      const caps = this.opts.caps(providerId) || {};
      const u = this.usageOf(providerId);
      if (caps.perHour > 0 && u.hourCount >= caps.perHour) {
        return new AiError('AI_LIMIT', t('Đã đủ {{n}} lượt trong giờ này (trần bạn đặt)', { n: caps.perHour }), {
          retryAfterMs: startOfHour(now) + HOUR - now,
        });
      }
      if (caps.perDay > 0 && u.dayCount >= caps.perDay) {
        return new AiError('AI_LIMIT', t('Đã đủ {{n}} lượt hôm nay (trần bạn đặt)', { n: caps.perDay }), {
          retryAfterMs: startOfDay(now) + DAY - now,
        });
      }
    }
    return null;
  }

  expire(entry) {
    const i = this.waiting.indexOf(entry);
    if (i < 0 || entry.settled) return;
    this.waiting.splice(i, 1);
    // The probe never ran: nothing is known about the limit yet, so the pause stays and the next turn probes.
    if (entry.probe) this.endProbe(entry.providerId, false);
    entry.probe = false;
    this.settle(entry, null, new AiError('AI_TIMEOUT', t('Chờ quá lâu trong hàng đợi')));
  }

  pump() {
    if (this.pumping) return;
    this.pumping = true;
    try {
      for (;;) {
        const next = this.waiting
          .filter(e => (this.running.get(e.providerId) || 0) < Math.max(1, this.opts.capacity(e.providerId) || 1))
          .sort((a, b) => rank(a) - rank(b) || a.seq - b.seq)[0];
        if (!next) break;
        this.start(next);
      }
    } finally {
      this.pumping = false;
    }
  }

  start(entry) {
    this.waiting.splice(this.waiting.indexOf(entry), 1);
    this.clock.clearTimeout(entry.waitTimer);
    const pid = entry.providerId;
    const now = this.clock.now();
    this.running.set(pid, (this.running.get(pid) || 0) + 1);
    const u = this.usageOf(pid);
    u.hourCount += 1;
    u.dayCount += 1;
    try { if (entry.onStart) entry.onStart(now); } catch { /* recording must not stop the turn */ }

    const controller = new AbortController();
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.clock.clearTimeout(graceTimer);
      this.running.set(pid, Math.max(0, (this.running.get(pid) || 0) - 1));
      this.pump();
    };
    let graceTimer = null;
    const limit = Number.isFinite(entry.runTimeoutMs) && entry.runTimeoutMs > 0 ? entry.runTimeoutMs : this.opts.runTimeoutMs();
    const runMs = Math.max(1000, Math.min(limit, entry.deadline - now - 1000));
    const runTimer = this.clock.setTimeout(() => {
      if (entry.settled) return;
      controller.abort();
      this.settle(entry, null, new AiError('AI_TIMEOUT', t('AI trả lời quá lâu')));
      // A provider that ignores the abort must not hold its slot forever.
      graceTimer = this.clock.setTimeout(release, ABORT_GRACE_MS);
    }, runMs);

    Promise.resolve()
      .then(() => entry.run(controller.signal))
      .then(
        value => this.settle(entry, value, null),
        err => this.settle(entry, null, err),
      )
      .finally(() => {
        this.clock.clearTimeout(runTimer);
        release();
      });
  }

  settle(entry, value, err) {
    if (entry.settled) return;
    entry.settled = true;
    const pid = entry.providerId;
    if (err && err.code === 'AI_LIMIT') this.pauseForLimit(pid, err.retryAfterMs);
    else if (entry.probe) this.endProbe(pid, true);
    if (err) entry.reject(err);
    else entry.resolve(value);
  }

  /** The probe after a limit pause is over. It ran without a new limit (an answer, or another kind of error): the pause ends. */
  endProbe(providerId, ran) {
    const p = this.paused.get(providerId);
    if (!p || p.reason !== 'limit') return;
    p.probeInFlight = false;
    if (!ran) return;
    this.paused.delete(providerId);
    if (this.opts.onState) this.opts.onState(providerId);
  }

  pauseForLimit(providerId, retryAfterMs) {
    const now = this.clock.now();
    const wait = Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? retryAfterMs : LIMIT_PAUSE_MS;
    const prev = this.paused.get(providerId);
    if (prev && prev.reason === 'manual') return;
    this.paused.set(providerId, { reason: 'limit', until: now + wait, probeInFlight: false });
    this.failWaiting(providerId, () => new AiError('AI_LIMIT', t('Hết lượt đến {{time}}', { time: clockTime(now + wait, now) }), { retryAfterMs: wait }));
    if (this.opts.onState) this.opts.onState(providerId);
  }

  /** "Tạm dừng" from the page: new and waiting turns of this connection fail until resume(). */
  pause(providerId) {
    this.paused.set(providerId, { reason: 'manual', until: Infinity, probeInFlight: false });
    this.failWaiting(providerId, () => new AiError('AI_UNAVAILABLE', t('Kết nối đang tạm dừng')));
    if (this.opts.onState) this.opts.onState(providerId);
  }

  /** Ends a manual pause, or a limit pause (the user says the plan has turns again). */
  resume(providerId) {
    if (this.paused.delete(providerId) && this.opts.onState) this.opts.onState(providerId);
  }

  failWaiting(providerId, makeError) {
    for (const entry of this.waiting.filter(e => e.providerId === providerId)) {
      this.waiting.splice(this.waiting.indexOf(entry), 1);
      this.clock.clearTimeout(entry.waitTimer);
      entry.settled = true;
      entry.reject(makeError());
    }
  }
}

module.exports = { Scheduler, MAX_WAITING, WAIT_MS, LIMIT_PAUSE_MS, ABORT_GRACE_MS };
