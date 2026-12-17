'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Scheduler, WAIT_MS, LIMIT_PAUSE_MS, MAX_WAITING } = require('../backend/lib/queue');
const { AiError } = require('../backend/lib/errors');
const { manualClock, flush } = require('./helpers/fakes');

function setup(opts = {}) {
  const clock = manualClock();
  const states = [];
  const scheduler = new Scheduler({
    clock,
    capacity: pid => (opts.capacity && opts.capacity[pid]) || 1,
    caps: pid => (opts.caps && opts.caps[pid]) || { perHour: 0, perDay: 0 },
    runTimeoutMs: () => opts.runTimeoutMs || 180_000,
    onState: pid => states.push(pid),
  });
  const order = [];
  /** A job that finishes when its `done` / `fail` is called. */
  const job = (name, extra = {}) => {
    const ctl = {};
    const promise = scheduler.submit({
      providerId: 'p',
      priority: 'background',
      ...extra,
      onStart: () => order.push(name),
      run: signal => new Promise((resolve, reject) => {
        ctl.done = () => resolve(name);
        ctl.fail = err => reject(err);
        ctl.signal = signal;
      }),
    });
    promise.catch(() => {});
    ctl.promise = promise;
    return ctl;
  };
  return { clock, scheduler, order, job, states };
}

test('interactive work starts before background work, first come first served inside a class', async () => {
  const { scheduler, order, job } = setup();
  const first = job('bg1');
  const bg2 = job('bg2');
  const ui1 = job('ui1', { priority: 'interactive' });
  const ui2 = job('ui2', { priority: 'interactive' });
  await flush();
  assert.deepEqual(order, ['bg1']);
  for (const j of [first, ui1, ui2]) { j.done(); await flush(); }
  assert.deepEqual(order, ['bg1', 'ui1', 'ui2', 'bg2']);
  bg2.done();
  assert.equal(await bg2.promise, 'bg2');
  await flush();
  assert.equal(scheduler.stateOf('p').running, 0);
});

test('each connection runs at most its capacity; connections do not block each other', async () => {
  const { order, job } = setup({ capacity: { p: 2, q: 1 } });
  job('a'); job('b'); job('c'); job('q1', { providerId: 'q' });
  await flush();
  assert.deepEqual(order, ['a', 'b', 'q1']);
});

test('waiting longer than 120 s fails with AI_TIMEOUT', async () => {
  const { clock, job } = setup();
  job('running');
  const waiting = job('waiting');
  await clock.advance(WAIT_MS - 1);
  await clock.advance(2);
  await assert.rejects(waiting.promise, err => err.code === 'AI_TIMEOUT');
});

test('Deplao\'s deadline shortens the wait and the run', async () => {
  const { clock, job } = setup();
  const late = job('late', { deadlineMs: clock.now() + 1500 });
  await assert.rejects(late.promise, err => err.code === 'AI_TIMEOUT');

  const run = job('run', { deadlineMs: clock.now() + 30_000 });
  await flush();
  await clock.advance(30_000);
  await assert.rejects(run.promise, err => err.code === 'AI_TIMEOUT');
  assert.equal(run.signal.aborted, true);
});

test('a run past the run timeout is aborted; a provider that ignores the abort frees its slot after a grace period', async () => {
  const { clock, scheduler, job } = setup({ runTimeoutMs: 60_000 });
  const stuck = job('stuck');
  await flush();
  await clock.advance(60_000);
  await assert.rejects(stuck.promise, err => err.code === 'AI_TIMEOUT');
  assert.equal(stuck.signal.aborted, true);
  assert.equal(scheduler.stateOf('p').running, 1);
  await clock.advance(10_000);
  assert.equal(scheduler.stateOf('p').running, 0);
});

test('at the cap background work fails with AI_LIMIT, interactive work still runs', async () => {
  const { clock, scheduler, job } = setup({ caps: { p: { perHour: 0, perDay: 2 } }, capacity: { p: 5 } });
  const a = job('a');
  job('b');
  await flush();
  a.done();
  const third = job('c');
  await assert.rejects(third.promise, err => err.code === 'AI_LIMIT' && err.retryAfterMs > 0);
  const ui = job('ui', { priority: 'interactive' });
  await flush();
  ui.done();
  assert.equal(await ui.promise, 'ui');
  assert.equal(scheduler.stateOf('p').usedDay, 3);
  // A new day resets the count.
  await clock.advance(24 * 3600_000);
  const next = job('next');
  await flush();
  next.done();
  assert.equal(await next.promise, 'next');
});

test('AI_LIMIT pauses the connection, fails its waiting work at once, then one probe ends the pause', async () => {
  const { clock, scheduler, job, states } = setup();
  const first = job('first');
  const waiting = job('waiting', { priority: 'interactive' });
  await flush();
  first.fail(new AiError('AI_LIMIT', 'limit', { retryAfterMs: 5 * 60_000 }));
  await assert.rejects(first.promise, err => err.code === 'AI_LIMIT');
  await assert.rejects(waiting.promise, err => err.code === 'AI_LIMIT' && err.retryAfterMs === 5 * 60_000);
  assert.deepEqual(states, ['p']);
  assert.equal(scheduler.stateOf('p').pauseReason, 'limit');

  const early = job('early', { priority: 'interactive' });
  await assert.rejects(early.promise, err => err.code === 'AI_LIMIT');

  await clock.advance(5 * 60_000);
  const probe = job('probe');
  const second = job('second');
  await assert.rejects(second.promise, err => err.code === 'AI_LIMIT');
  await flush();
  probe.done();
  assert.equal(await probe.promise, 'probe');
  assert.equal(scheduler.stateOf('p').pauseReason, null);
  assert.deepEqual(states, ['p', 'p']);
});

test('an unknown reset time pauses for 15 minutes; a probe that hits the limit again pauses again', async () => {
  const { clock, scheduler, job } = setup();
  const first = job('first');
  await flush();
  first.fail(new AiError('AI_LIMIT', 'limit'));
  await assert.rejects(first.promise);
  assert.equal(scheduler.stateOf('p').pausedUntil, clock.now() + LIMIT_PAUSE_MS);
  await clock.advance(LIMIT_PAUSE_MS);
  const probe = job('probe');
  await flush();
  probe.fail(new AiError('AI_LIMIT', 'again', { retryAfterMs: 60_000 }));
  await assert.rejects(probe.promise);
  assert.equal(scheduler.stateOf('p').pausedUntil, clock.now() + 60_000);
});

test('manual pause refuses with AI_UNAVAILABLE until resume', async () => {
  const { scheduler, job } = setup();
  scheduler.pause('p');
  await assert.rejects(job('x').promise, err => err.code === 'AI_UNAVAILABLE');
  scheduler.resume('p');
  const ok = job('ok');
  await flush();
  ok.done();
  assert.equal(await ok.promise, 'ok');
});

test('at most 50 turns wait', async () => {
  const { job } = setup();
  job('running');
  for (let i = 0; i < MAX_WAITING; i++) job(`w${i}`);
  await assert.rejects(job('one-too-many').promise, err => err.code === 'AI_TIMEOUT');
});

test('a job with its own run timeout (support-group turns) is not cut at the timeout of the settings', async () => {
  const { clock, job } = setup({ runTimeoutMs: 60_000 });
  const long = job('long', { runTimeoutMs: 390_000 });
  await flush();
  await clock.advance(200_000);
  assert.equal(long.signal.aborted, false, 'still running past the settings timeout');
  long.done();
  assert.equal(await long.promise, 'long');
  const stuck = job('stuck', { runTimeoutMs: 90_000 });
  await flush();
  await clock.advance(90_000);
  await assert.rejects(stuck.promise, err => err.code === 'AI_TIMEOUT');
});
