'use strict';
/**
 * Server-sent events of the Responses API stream. feed() takes text chunks as they arrive (a chunk may end in the middle
 * of a line or an event) and returns the complete events; each event is { event, data } with `data` parsed as JSON when
 * it is JSON. "[DONE]" sentinels and comment lines are dropped.
 */
class SseParser {
  constructor() {
    this.buffer = '';
    this.eventName = '';
    this.dataLines = [];
  }

  feed(chunk) {
    this.buffer += chunk;
    const out = [];
    let nl;
    while ((nl = this.buffer.search(/\r?\n/)) >= 0) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(this.buffer[nl] === '\r' ? nl + 2 : nl + 1);
      const ev = this.line(line);
      if (ev) out.push(ev);
    }
    return out;
  }

  /** Whatever is left when the stream closes (a last event without its blank line). */
  end() {
    const out = [];
    if (this.buffer) {
      const ev = this.line(this.buffer);
      this.buffer = '';
      if (ev) out.push(ev);
    }
    const last = this.dispatch();
    if (last) out.push(last);
    return out;
  }

  line(line) {
    if (line === '') return this.dispatch();
    if (line.startsWith(':')) return null;
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') this.eventName = value;
    else if (field === 'data') this.dataLines.push(value);
    return null;
  }

  dispatch() {
    if (!this.dataLines.length) {
      this.eventName = '';
      return null;
    }
    const raw = this.dataLines.join('\n');
    const name = this.eventName;
    this.dataLines = [];
    this.eventName = '';
    if (raw === '[DONE]') return null;
    let data = raw;
    try { data = JSON.parse(raw); } catch { /* keep the text */ }
    return { event: name || (data && typeof data === 'object' && data.type) || '', data };
  }
}

module.exports = { SseParser };
