/*
 * Small helpers for the app page: DOM building, formatting, the backend call wrapper, copy / download, and a poller that
 * only runs while the page is visible. No framework: the page is plain scripts loaded by index.html (CSP script-src 'self').
 */
(function () {
  'use strict';

  let dictionary = null;
  let locale = 'vi-VN';

  /** UI text: Vietnamese source, translated when a dictionary for the app's language exists (../locales/<lang>.json). */
  function T(text, vars) {
    const source = String(text);
    let out = dictionary && typeof dictionary[source] === 'string' && dictionary[source] ? dictionary[source] : source;
    if (vars) out = out.replace(/\{\{(\w+)\}\}/g, (m, k) => (vars[k] === undefined || vars[k] === null ? m : String(vars[k])));
    return out;
  }

  async function loadLanguage() {
    try {
      const info = await window.deplao.system.info();
      if (info && info.locale) locale = info.locale;
      const lang = info && info.language;
      if (lang && lang !== 'vi' && /^[a-zA-Z-]{2,10}$/.test(lang)) {
        const res = await fetch(`../locales/${lang}.json`);
        if (res.ok) dictionary = await res.json();
        document.documentElement.lang = lang;
      }
    } catch { /* Vietnamese */ }
  }

  /** h('div', { class: 'x', onclick: fn }, child, [children]...) → Element. null / false children are skipped. */
  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else if (k === 'class') el.className = v;
      else if (k === 'value') el.value = v;
      else if (k === 'checked' || k === 'disabled' || k === 'selected' || k === 'open') el[k] = !!v;
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
      else el.setAttribute(k, v === true ? '' : String(v));
    }
    append(el, children);
    return el;
  }

  function append(el, children) {
    for (const c of children) {
      if (c === null || c === undefined || c === false) continue;
      if (Array.isArray(c)) append(el, c);
      else el.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
    }
  }

  /** SVG element (the chart). */
  function s(tag, attrs, ...children) {
    const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs || {})) if (v !== null && v !== undefined) el.setAttribute(k, String(v));
    for (const c of children) if (c) el.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
    return el;
  }

  // ── Formatting ───────────────────────────────────────────────────────────

  const pad = n => String(n).padStart(2, '0');

  function clock(ms) {
    if (!ms) return '';
    const d = new Date(ms);
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function clockSec(ms) {
    if (!ms) return '';
    const d = new Date(ms);
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function dayLabel(ms) {
    const d = new Date(ms);
    const today = new Date();
    if (d.toDateString() === today.toDateString()) return T('Hôm nay');
    return `${d.getDate()}/${d.getMonth() + 1}`;
  }

  function dayKey(ms) {
    const d = new Date(ms);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function num(n) {
    try { return new Intl.NumberFormat(locale).format(Number(n) || 0); } catch { return String(n); }
  }

  /** 1 450 → "1,5 giây", 650 → "650 ms", 95 000 → "1 phút 35 giây". */
  function duration(ms) {
    if (ms === null || ms === undefined || !Number.isFinite(ms)) return '';
    if (ms < 1000) return T('{{n}} ms', { n: Math.round(ms) });
    if (ms < 60_000) {
      const v = ms / 1000;
      return T('{{n}} giây', { n: new Intl.NumberFormat(locale, { maximumFractionDigits: v < 10 ? 1 : 0 }).format(v) });
    }
    const m = Math.floor(ms / 60_000);
    const sec = Math.round((ms % 60_000) / 1000);
    return sec ? T('{{m}} phút {{s}} giây', { m, s: sec }) : T('{{m}} phút', { m });
  }

  /** 41 000 → "41k", 2 100 000 → "2,1 triệu". */
  function compact(n) {
    const v = Number(n) || 0;
    if (v < 10_000) return num(v);
    if (v < 1_000_000) return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(v / 1000)}k`;
    return T('{{n}} triệu', { n: new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(v / 1_000_000) });
  }

  function bytes(n) {
    const v = Number(n) || 0;
    if (v < 1024 * 1024) return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(v / 1024)} KB`;
    return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(v / 1024 / 1024)} MB`;
  }

  // ── Backend ──────────────────────────────────────────────────────────────

  /** deplao.backend.call with the error turned into a readable message. */
  async function call(name, params) {
    try {
      return await window.deplao.backend.call(name, params || {});
    } catch (err) {
      const msg = err && (err.message || err.error) ? String(err.message || err.error) : T('Lỗi không rõ');
      throw new Error(msg);
    }
  }

  function toast(message, kind) {
    try { window.deplao.ui.toast(String(message).slice(0, 300), kind || 'info'); } catch { /* outside Deplao */ }
  }

  // ── Copy / download ──────────────────────────────────────────────────────

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const area = h('textarea', { style: { position: 'fixed', top: '-1000px' } });
      area.value = text;
      document.body.appendChild(area);
      area.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch { ok = false; }
      area.remove();
      return ok;
    }
  }

  function download(name, text) {
    const url = URL.createObjectURL(new Blob([text], { type: 'application/x-ndjson' }));
    const a = h('a', { href: url, download: name });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  // ── Poller ───────────────────────────────────────────────────────────────

  /** Runs `fn` every `ms` while the page is visible; one run at a time. */
  function poller(fn, ms) {
    let timer = null;
    let busy = false;
    let stopped = false;
    const tick = async () => {
      timer = null;
      if (stopped || document.hidden) return;
      if (!busy) {
        busy = true;
        try { await fn(); } catch { /* next tick */ }
        busy = false;
      }
      if (!stopped) timer = setTimeout(tick, ms);
    };
    const onVisibility = () => { if (!document.hidden && !timer && !stopped) tick(); };
    document.addEventListener('visibilitychange', onVisibility);
    tick();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }

  window.AI = { T, loadLanguage, h, s, clock, clockSec, dayLabel, dayKey, num, duration, compact, bytes, call, toast, copyText, download, poller };
})();
