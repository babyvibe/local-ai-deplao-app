'use strict';
/**
 * Live view feed: the last 200 events in memory with a growing sequence number. The page polls once a second with the
 * last sequence it saw and gets only what is newer; `reset` tells it to reload when it fell more than 200 events behind.
 */
const SIZE = 200;

class EventFeed {
  constructor(size = SIZE) {
    this.size = size;
    this.items = [];
    this.seq = 0;
  }

  push(type, data, at = Date.now()) {
    this.seq += 1;
    this.items.push({ seq: this.seq, at, type, data });
    if (this.items.length > this.size) this.items.shift();
    return this.seq;
  }

  since(cursor) {
    const after = Number(cursor);
    if (!Number.isFinite(after) || after < 0) return { cursor: this.seq, reset: true, events: [] };
    const oldest = this.items.length ? this.items[0].seq : this.seq + 1;
    const reset = after > this.seq || (after < oldest - 1 && this.seq > 0);
    return { cursor: this.seq, reset, events: reset ? [] : this.items.filter(e => e.seq > after) };
  }
}

module.exports = { EventFeed, SIZE };
