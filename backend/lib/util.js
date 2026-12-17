'use strict';
/** Small helpers shared by the backend modules. Pure, no I/O. */
const crypto = require('node:crypto');

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** "<prefix>_<time base36><10 hex>": the time part lets a reader find the day file of an id. */
function newId(prefix, at = Date.now()) {
  return `${prefix}_${Math.max(0, Math.floor(at)).toString(36)}${crypto.randomBytes(5).toString('hex')}`;
}

/** Local calendar day "YYYY-MM-DD" of an epoch ms (the owner reads days in their own time zone). */
function dayKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Local hour "YYYY-MM-DDTHH". */
function hourKey(ms) {
  return `${dayKey(ms)}T${String(new Date(ms).getHours()).padStart(2, '0')}`;
}

/** Local month "YYYY-MM". */
function monthKey(ms) {
  return dayKey(ms).slice(0, 7);
}

/** Start of the local day of `ms`. */
function startOfDay(ms) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function startOfHour(ms) {
  const d = new Date(ms);
  d.setMinutes(0, 0, 0);
  return d.getTime();
}

function isDayKey(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

/** Text of the last user message (Deplao sends the whole conversation). */
function lastUserText(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (m && m.role === 'user' && typeof m.content === 'string' && m.content.trim()) return m.content.trim();
  }
  return '';
}

function median(values) {
  const list = values.filter(v => Number.isFinite(v)).sort((a, b) => a - b);
  if (!list.length) return null;
  const mid = Math.floor(list.length / 2);
  return list.length % 2 ? list[mid] : Math.round((list[mid - 1] + list[mid]) / 2);
}

/** Local "HH:MM" of an epoch ms ("hết lượt đến 14:30"); adds the date when it is not today. */
function clockTime(ms, now = Date.now()) {
  const d = new Date(ms);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return dayKey(ms) === dayKey(now) ? hm : `${hm} ${d.getDate()}/${d.getMonth() + 1}`;
}

/** Rough token estimate (about 4 characters per token) for providers that report none. */
function estimateTokens(text) {
  return Math.ceil(String(text || '').length / 4);
}

module.exports = {
  MINUTE, HOUR, DAY, clampInt, newId, dayKey, hourKey, monthKey, startOfDay, startOfHour, isDayKey, lastUserText, median,
  clockTime, estimateTokens,
};
