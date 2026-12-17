/*
 * Vanilla UI kit (window.KIT): controls, popups, dialogs and settings rows that follow Deplao's form kit.
 * Needs window.AI (lib.js) only at call time: T for text, h for DOM, toast for errors. Styles live in kit.css.
 */
(function () {
  'use strict';

  const T = (text, vars) => window.AI.T(text, vars);
  const h = (...a) => window.AI.h(...a);
  const toast = (m, kind) => window.AI.toast(m, kind);
  const report = (err) => toast((err && err.message) || String(err), 'error');
  let uid = 0;

  /** Lower-case, accent-free text (đ folds to d) for searching. */
  function fold(s) {
    return String(s == null ? '' : s).normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'd').toLowerCase();
  }

  // ---------- Icons ----------
  const ICONS = {
    check: '<path d="M4 8.5l2.5 2.5L12 5.5"/>',
    x: '<path d="M4 4l8 8M12 4l-8 8"/>',
    chevron: '<path d="M4 6l4 4 4-4"/>',
    search: '<circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5L14 14"/>',
    info: '<circle cx="8" cy="8" r="6"/><path d="M8 7.5v3.5M8 5v.01"/>',
    success: '<circle cx="8" cy="8" r="6"/><path d="M5.5 8.2l1.8 1.8 3.2-3.6"/>',
    warning: '<path d="M8 2.5l6 10.5H2z"/><path d="M8 6.5v3M8 11.5v.01"/>',
    error: '<circle cx="8" cy="8" r="6"/><path d="M8 5v3.5M8 11v.01"/>',
    plus: '<path d="M8 3v10M3 8h10"/>',
    trash: '<path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.5 8.5h6l.5-8.5"/>',
    refresh: '<path d="M13 8a5 5 0 1 1-1.5-3.5M13 3v2.5h-2.5"/>',
    more: '<path d="M3.5 8h.01M8 8h.01M12.5 8h.01"/>',
    copy: '<rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5V4A1.5 1.5 0 0 0 9 2.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5"/>',
    edit: '<path d="M10.5 3L13 5.5 6 12.5l-3 .5.5-3z"/>',
    external: '<path d="M9 3h4v4M13 3L7.5 8.5M12 9.5V12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h2.5"/>',
  };
  function icon(name, cls) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.6');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', 'k-ico' + (cls ? ' ' + cls : ''));
    svg.innerHTML = ICONS[name] || '';
    return svg;
  }
  function boxSvg() {
    const svg = icon('check');
    svg.setAttribute('class', '');
    svg.innerHTML = '<path class="k-p-check" d="M4 8.5l2.5 2.5L12 5.5"/><path class="k-p-dash" d="M4.5 8h7"/>';
    return svg;
  }

  // Last input device: popups opened or closed by keyboard skip the animation.
  let byKeyboard = false;
  window.addEventListener('keydown', () => { byKeyboard = true; }, true);
  window.addEventListener('pointerdown', () => { byKeyboard = false; }, true);

  function tell(el, msg) {
    el.dispatchEvent(new CustomEvent('kit:error', { bubbles: true, detail: msg || '' }));
  }
  function defineValue(el, get, set) {
    Object.defineProperty(el, 'value', { get, set, configurable: true });
  }

  // ---------- Button ----------
  function button(o = {}) {
    const kind = o.kind || 'secondary';
    const hasLabel = o.label !== undefined && o.label !== null && o.label !== '';
    const b = h('button', {
      class: `k-btn k-btn--${kind}${o.size === 'sm' ? ' k-btn--sm' : ''}${hasLabel ? '' : ' k-btn--icon'}`,
      type: o.type || 'button',
      title: o.title,
      'aria-label': hasLabel ? null : (o.ariaLabel || o.title),
      disabled: o.disabled,
    });
    let iconEl = null;
    if (o.icon) { iconEl = typeof o.icon === 'string' ? icon(o.icon) : o.icon; b.appendChild(iconEl); }
    if (hasLabel) b.appendChild(h('span', {}, o.label));
    let busy = false;
    let spinner = null;
    b.setLoading = (on) => {
      busy = !!on;
      b.classList.toggle('is-loading', busy);
      b.setAttribute('aria-busy', String(busy));
      if (busy && !spinner) { spinner = h('span', { class: 'k-spin', 'aria-hidden': 'true' }); b.prepend(spinner); }
      if (!busy && spinner) { spinner.remove(); spinner = null; }
      if (iconEl) iconEl.style.display = busy ? 'none' : '';
    };
    b.addEventListener('click', async (e) => {
      if (busy) { e.preventDefault(); return; }
      if (!o.onClick) return;
      let r;
      try { r = o.onClick(e); } catch (err) { report(err); return; }
      if (r && typeof r.then === 'function') {
        b.setLoading(true);
        try { await r; } catch (err) { report(err); } finally { b.setLoading(false); }
      }
    });
    return b;
  }

  // ---------- Text inputs ----------
  function input(o = {}) {
    const el = h('input', {
      class: `k-input${o.mono ? ' k-input--mono' : ''}${o.size === 'sm' ? ' k-input--sm' : ''}`,
      type: o.type || 'text',
      value: o.value == null ? '' : String(o.value),
      placeholder: o.placeholder,
      inputmode: o.inputMode,
      name: o.name,
      autocomplete: o.autocomplete || 'off',
      spellcheck: o.spellcheck === undefined ? 'false' : String(o.spellcheck),
      enterkeyhint: o.search ? 'search' : null,
      readonly: o.readonly,
      disabled: o.disabled,
    });
    el.addEventListener('input', (e) => {
      if (el.getAttribute('aria-invalid') === 'true') { el.removeAttribute('aria-invalid'); tell(el, ''); }
      if (clear) clear.hidden = !el.value;
      if (o.onInput) o.onInput(el.value, e);
    });
    if (o.onBlur) el.addEventListener('blur', (e) => o.onBlur(el.value, e));
    if (o.onEnter) el.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) o.onEnter(el.value, e); });
    let clear = null;
    if (!(o.search || o.clearable)) return el;
    clear = h('button', {
      class: 'k-clear', type: 'button', 'aria-label': T('Xoá'), hidden: !el.value,
      onpointerdown: (e) => e.preventDefault(),
      onclick: () => { el.value = ''; clear.hidden = true; el.focus(); if (o.onInput) o.onInput('', null); },
    }, icon('x'));
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && el.value) { e.stopPropagation(); e.preventDefault(); clear.click(); }
    });
    const wrap = h('span', { class: `k-affix${o.search ? ' k-affix--search' : ''}` }, o.search && icon('search', 'k-lead'), el, clear);
    wrap.ctl = el;
    defineValue(wrap, () => el.value, (v) => { el.value = v == null ? '' : String(v); clear.hidden = !el.value; });
    wrap.focus = () => el.focus();
    return wrap;
  }

  function numberInput(o = {}) {
    const el = h('input', {
      class: 'k-input k-num', type: 'text', inputmode: 'numeric', autocomplete: 'off', spellcheck: 'false',
      value: o.value == null ? '' : String(o.value), placeholder: o.placeholder, disabled: o.disabled,
    });
    const wrap = h('span', { class: `k-affix${o.unit ? ' k-affix--unit' : ''}` }, el, o.unit && h('span', { class: 'k-unit' }, o.unit));
    let committed = o.value == null || o.value === '' ? null : Number(o.value);
    function parse() {
      const raw = el.value.trim();
      if (!raw) return o.allowEmpty ? { ok: true, value: null } : { ok: false, msg: T('Nhập một số') };
      const t = raw.replace(/\s/g, '');
      let n;
      if (/^-?\d+$/.test(t)) n = Number(t);
      else if (/^-?\d{1,3}([.,]\d{3})+$/.test(t)) n = Number(t.replace(/[.,]/g, ''));
      else return { ok: false, msg: T('Chỉ nhập số nguyên') };
      if (o.min != null && n < o.min) return { ok: false, msg: o.max != null ? T('Nhập từ {{min}} đến {{max}}', { min: o.min, max: o.max }) : T('Nhập từ {{min}} trở lên', { min: o.min }) };
      if (o.max != null && n > o.max) return { ok: false, msg: o.min != null ? T('Nhập từ {{min}} đến {{max}}', { min: o.min, max: o.max }) : T('Nhập tối đa {{max}}', { max: o.max }) };
      return { ok: true, value: n };
    }
    function validate() {
      const r = parse();
      if (!r.ok) { el.setAttribute('aria-invalid', 'true'); tell(wrap, r.msg); return r; }
      el.removeAttribute('aria-invalid'); tell(wrap, '');
      el.value = r.value == null ? '' : String(r.value);
      if (r.value !== committed) { committed = r.value; if (o.onChange) o.onChange(r.value); }
      return r;
    }
    el.addEventListener('blur', validate);
    el.addEventListener('input', () => { if (el.getAttribute('aria-invalid') === 'true') { el.removeAttribute('aria-invalid'); tell(wrap, ''); } });
    el.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) validate(); });
    wrap.ctl = el;
    wrap.validate = validate;
    defineValue(wrap, () => { const r = parse(); return r.ok ? r.value : NaN; }, (v) => { el.value = v == null ? '' : String(v); committed = v == null ? null : Number(v); });
    return wrap;
  }

  function textarea(o = {}) {
    const el = h('textarea', {
      class: `k-textarea${o.mono ? ' k-textarea--mono' : ''}`,
      rows: o.rows || 3, placeholder: o.placeholder, spellcheck: o.spellcheck === undefined ? null : String(o.spellcheck),
      readonly: o.readonly, disabled: o.disabled,
    });
    el.value = o.value == null ? '' : String(o.value);
    const rows = o.rows || 3;
    const line = o.mono ? '1.21rem' : '1.3125rem';
    el.style.minHeight = `calc(${rows} * ${line} + 1.25rem + 2px)`;
    el.style.maxHeight = `calc(${o.maxRows || Math.max(rows, 10)} * ${line} + 1.25rem + 2px)`;
    const grow = () => {
      if (o.autoGrow === false) return;
      el.style.height = 'auto';
      el.style.height = (el.scrollHeight + 2) + 'px';
    };
    let counter = null;
    const count = () => {
      if (!counter) return;
      const n = el.value.length;
      counter.hidden = n < o.counterLimit * 0.8;
      counter.textContent = `${n}/${o.counterLimit}`;
      counter.classList.toggle('is-over', n > o.counterLimit);
    };
    el.addEventListener('input', (e) => {
      if (el.getAttribute('aria-invalid') === 'true') { el.removeAttribute('aria-invalid'); tell(el, ''); }
      grow(); count();
      if (o.onInput) o.onInput(el.value, e);
    });
    if (o.onBlur) el.addEventListener('blur', (e) => o.onBlur(el.value, e));
    if (o.onSubmit) el.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); o.onSubmit(el.value); } });
    requestAnimationFrame(grow);
    if (!o.counterLimit) { el.refit = grow; return el; }
    counter = h('span', { class: 'k-counter', 'aria-live': 'polite', hidden: true });
    count();
    const wrap = h('div', { class: 'k-field', style: { gap: '.25rem' } }, el, counter);
    wrap.ctl = el;
    wrap.isOver = () => el.value.length > o.counterLimit;
    wrap.refit = () => { grow(); count(); };
    defineValue(wrap, () => el.value, (v) => { el.value = v == null ? '' : String(v); grow(); count(); });
    return wrap;
  }

  /** Label above the control, hint below; an error replaces the hint. control may expose .ctl (the focusable element). */
  function field(label, control, o = {}) {
    const ctl = control.ctl || control;
    if (!ctl.id) ctl.id = o.id || ('k-f' + (++uid));
    const id = ctl.id;
    const labelable = /^(INPUT|TEXTAREA|BUTTON|SELECT)$/.test(ctl.tagName);
    const lab = label ? h(labelable ? 'label' : 'span', { class: 'k-label', 'for': labelable ? id : null, id: labelable ? null : id + '-l' },
      label, o.required && h('span', { class: 'k-req', 'aria-hidden': 'true' }, '*')) : null;
    if (lab && !labelable) ctl.setAttribute('aria-labelledby', id + '-l');
    const hint = h('p', { class: 'k-hint', id: id + '-h', hidden: !o.hint }, o.hint || '');
    const err = h('p', { class: 'k-error', id: id + '-e', role: 'alert', hidden: true });
    const el = h('div', { class: 'k-field' }, lab, control, hint, err);
    el.setError = (msg) => {
      err.textContent = msg || '';
      err.hidden = !msg;
      hint.hidden = !!msg || !hint.textContent;
      if (msg) ctl.setAttribute('aria-invalid', 'true'); else ctl.removeAttribute('aria-invalid');
      ctl.setAttribute('aria-describedby', msg ? err.id : (hint.textContent ? hint.id : ''));
      if (!ctl.getAttribute('aria-describedby')) ctl.removeAttribute('aria-describedby');
    };
    el.setHint = (t) => { hint.textContent = t || ''; el.setError(err.hidden ? '' : err.textContent); };
    el.addEventListener('kit:error', (e) => { e.stopPropagation(); el.setError(e.detail); });
    if (o.error) el.setError(o.error); else if (o.hint) ctl.setAttribute('aria-describedby', hint.id);
    return el;
  }

  // ---------- Switch, checkbox, radio ----------
  function switchControl(o = {}) {
    const b = h('button', { class: 'k-switch', type: 'button', role: 'switch', 'aria-checked': String(!!o.checked), 'aria-label': o.label, disabled: o.disabled });
    b.setChecked = (v) => b.setAttribute('aria-checked', String(!!v));
    b.addEventListener('click', async () => {
      if (b.dataset.busy) return;
      const prev = b.getAttribute('aria-checked') === 'true';
      b.setChecked(!prev);
      if (!o.onChange) return;
      b.dataset.busy = '1';
      try { await o.onChange(!prev); } catch (err) { b.setChecked(prev); report(err); } finally { delete b.dataset.busy; }
    });
    return b;
  }

  function checkbox(o = {}) {
    const inp = h('input', { type: 'checkbox', checked: o.checked, disabled: o.disabled });
    inp.indeterminate = !!o.indeterminate;
    const el = h('label', { class: 'k-check' + (o.disabled ? ' is-disabled' : '') }, inp, h('span', { class: 'k-box' }, boxSvg()), o.label !== undefined && h('span', {}, o.label));
    inp.addEventListener('change', () => { inp.indeterminate = false; if (o.onChange) o.onChange(inp.checked); });
    el.ctl = inp;
    return el;
  }

  /** 2-4 options in a row: options are [value, label] pairs. */
  function radioGroup(o = {}) {
    const name = o.name || 'k-r' + (++uid);
    const el = h('div', { class: 'k-radios', role: 'radiogroup', 'aria-label': o.label });
    for (const [value, label] of o.options || []) {
      const inp = h('input', { type: 'radio', name, value, checked: value === o.value, disabled: o.disabled });
      inp.addEventListener('change', () => { if (inp.checked && o.onChange) o.onChange(value); });
      el.appendChild(h('label', { class: 'k-radio' }, inp, h('span', { class: 'k-box' }), h('span', {}, label)));
    }
    defineValue(el, () => { const c = el.querySelector('input:checked'); return c ? c.value : null; },
      (v) => { for (const i of el.querySelectorAll('input')) i.checked = i.value === v; });
    return el;
  }

  /** Roving group of buttons: shared by segmented (radio) and tabs. */
  function rovingGroup(root, itemSel, attr, get, set) {
    root.addEventListener('keydown', (e) => {
      const keys = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };
      if (!(e.key in keys) && e.key !== 'Home' && e.key !== 'End') return;
      const items = [...root.querySelectorAll(itemSel)];
      let i = items.findIndex((b) => b.getAttribute(attr) === 'true');
      if (e.key === 'Home') i = 0; else if (e.key === 'End') i = items.length - 1; else i = (i + keys[e.key] + items.length) % items.length;
      e.preventDefault();
      items[i].focus();
      set(items[i]);
    });
    root.addEventListener('click', (e) => { const b = e.target.closest(itemSel); if (b) set(b); });
    return get;
  }

  function segmented(options, value, onChange) {
    const el = h('div', { class: 'k-seg', role: 'radiogroup' });
    const paint = (v) => {
      for (const b of el.children) { const on = b.dataset.v === String(v); b.setAttribute('aria-checked', String(on)); b.tabIndex = on ? 0 : -1; }
    };
    for (const [v, label] of options) el.appendChild(h('button', { type: 'button', role: 'radio', 'data-v': v }, label));
    let cur = value;
    paint(cur);
    rovingGroup(el, 'button', 'aria-checked', null, (b) => {
      const v = b.dataset.v;
      if (v === String(cur)) return;
      cur = v; paint(v);
      if (onChange) onChange(options.find((x) => String(x[0]) === v)[0]);
    });
    el.set = (v) => { cur = v; paint(v); };
    return el;
  }

  /** Underline tabs: list items are [value, label] or { value, label, count }. */
  function tabs(list, value, onChange) {
    const el = h('div', { class: 'k-tabs', role: 'tablist' });
    const items = list.map((x) => (Array.isArray(x) ? { value: x[0], label: x[1], count: x[2] } : x));
    const paint = (v) => {
      for (const b of el.children) { const on = b.dataset.v === String(v); b.setAttribute('aria-selected', String(on)); b.tabIndex = on ? 0 : -1; }
    };
    for (const it of items) el.appendChild(h('button', { class: 'k-tab', type: 'button', role: 'tab', 'data-v': it.value }, it.label, it.count != null && h('span', { class: 'k-badge' }, it.count)));
    let cur = value;
    paint(cur);
    rovingGroup(el, '.k-tab', 'aria-selected', null, (b) => {
      const v = b.dataset.v;
      if (v === String(cur)) return;
      cur = v; paint(v);
      if (onChange) onChange(items.find((x) => String(x.value) === v).value);
    });
    el.set = (v) => { cur = v; paint(v); };
    return el;
  }

  // ---------- Popup list (select, multi select, menu) ----------
  let openPopup = null;

  function popupList(o) {
    if (openPopup) openPopup.close(true);
    const anchor = o.anchor;
    const multi = !!o.multi;
    const selected = o.selected || new Set();
    const options = o.options || [];
    const instant = byKeyboard;
    const searchable = !!o.searchable;
    const list = h('div', { class: 'k-pop-list', role: 'listbox', 'aria-multiselectable': multi ? 'true' : null });
    const pop = h('div', { class: 'k-pop' + (instant ? ' is-instant' : ''), tabindex: '-1' });
    let search = null;
    if (searchable) {
      search = h('input', { class: 'k-input', type: 'text', placeholder: T('Tìm…'), autocomplete: 'off', spellcheck: 'false', 'aria-label': T('Tìm') });
      pop.appendChild(h('div', { class: 'k-pop-search' }, search));
    }
    pop.appendChild(list);
    let shown = [];
    let active = -1;
    let closed = false;
    const popId = 'k-pop' + (++uid);
    const kbd = search || pop;

    function place() {
      pop.style.maxHeight = '';
      pop.style.minWidth = anchor.offsetWidth + 'px';
      const w = pop.offsetWidth;
      let hgt = pop.offsetHeight;
      const r = anchor.getBoundingClientRect();
      const gap = 4, edge = 8;
      const below = window.innerHeight - r.bottom - edge - gap;
      const above = r.top - edge - gap;
      const flip = hgt > below && above > below;
      const avail = flip ? above : below;
      if (hgt > avail) { hgt = Math.max(avail, 160); pop.style.maxHeight = hgt + 'px'; }
      let left = r.left;
      let right = false;
      if (left + w > window.innerWidth - edge) { left = r.right - w; right = true; }
      left = Math.max(edge, left);
      pop.style.left = left + 'px';
      pop.style.top = (flip ? r.top - gap - hgt : r.bottom + gap) + 'px';
      pop.style.transformOrigin = `${flip ? 'bottom' : 'top'} ${right ? 'right' : 'left'}`;
    }

    function setActive(i, scroll) {
      active = i;
      for (const el of list.querySelectorAll('.k-item')) el.classList.toggle('is-active', Number(el.dataset.i) === i);
      const el = list.querySelector(`.k-item[data-i="${i}"]`);
      if (el) { kbd.setAttribute('aria-activedescendant', el.id); if (scroll) el.scrollIntoView({ block: 'nearest' }); }
    }
    function move(dir) {
      const ok = shown.map((x, i) => (x.disabled ? -1 : i)).filter((i) => i >= 0);
      if (!ok.length) return;
      const at = ok.indexOf(active);
      const next = at < 0 ? (dir > 0 ? ok[0] : ok[ok.length - 1]) : ok[(at + dir + ok.length) % ok.length];
      setActive(next, true);
    }
    function paintSelection() {
      for (const el of list.querySelectorAll('.k-item')) el.setAttribute('aria-selected', String(selected.has(shown[Number(el.dataset.i)].value)));
      const n = selected.size;
      if (foot) {
        foot.count.textContent = T('{{n}} đã chọn', { n });
        foot.all.querySelector('span').textContent = n >= options.filter((x) => !x.disabled).length ? T('Bỏ chọn hết') : T('Chọn tất cả');
      }
    }
    function pick(i) {
      const opt = shown[i];
      if (!opt || opt.disabled) return;
      o.onPick(opt.value);
      if (multi) paintSelection(); else close(false, true);
    }
    function render(q) {
      const f = fold(q || '');
      shown = options.filter((x) => !f || fold(x.label + ' ' + (x.sub || '')).includes(f));
      list.textContent = '';
      let group;
      shown.forEach((opt, i) => {
        if (opt.group && opt.group !== group) { group = opt.group; list.appendChild(h('div', { class: 'k-group-head', role: 'presentation' }, group)); }
        const item = h('div', {
          class: 'k-item' + (opt.disabled ? ' is-disabled' : '') + (opt.danger ? ' k-item--danger' : ''), role: 'option', id: `${popId}-${i}`, 'data-i': i,
          'aria-selected': String(selected.has(opt.value)), 'aria-disabled': opt.disabled ? 'true' : null,
          onpointerdown: (e) => e.preventDefault(),
          onclick: () => pick(i),
          onmousemove: () => { if (!opt.disabled && active !== i) setActive(i, false); },
        },
        multi && h('span', { class: 'k-box' }, boxSvg()),
        opt.icon && (opt.icon instanceof Node ? opt.icon : icon(opt.icon)),
        h('span', { class: 'k-item-text' }, h('span', { class: 'k-item-label' }, opt.label),
          (opt.disabled && opt.reason ? opt.reason : opt.sub) && h('span', { class: 'k-item-sub' }, opt.disabled && opt.reason ? opt.reason : opt.sub)),
        !multi && selected.has(opt.value) && icon('check', 'k-item-tick'));
        list.appendChild(item);
      });
      if (!shown.length) {
        list.appendChild(h('div', { class: 'k-pop-empty' }, T('Không tìm thấy kết quả'),
          q ? h('div', { style: { marginTop: '.5rem' } }, button({ label: T('Xoá tìm'), kind: 'ghost', size: 'sm', onClick: () => { search.value = ''; render(''); search.focus(); } })) : null));
      }
      const sel = shown.findIndex((x) => selected.has(x.value) && !x.disabled);
      const first = shown.findIndex((x) => !x.disabled);
      setActive(q ? first : (sel >= 0 ? sel : first), !q);
      if (mounted) place();
    }

    let foot = null;
    if (multi) {
      const all = button({ kind: 'ghost', size: 'sm', label: T('Chọn tất cả'), onClick: () => {
        const enabled = options.filter((x) => !x.disabled).map((x) => x.value);
        const every = enabled.every((v) => selected.has(v));
        o.onSetAll(every ? [] : enabled);
        paintSelection();
      } });
      all.addEventListener('pointerdown', (e) => e.preventDefault());
      const done = button({ kind: 'primary', size: 'sm', label: T('Xong'), onClick: () => close(false, true) });
      const count = h('span', { class: 'k-count' });
      foot = { all, count };
      pop.appendChild(h('div', { class: 'k-pop-foot' }, all, count, done));
    }

    let mounted = false;
    function onOutside(e) { if (!pop.contains(e.target) && !anchor.contains(e.target)) close(false, false); }
    function onScroll(e) { if (!pop.contains(e.target)) { if (anchor.isConnected) place(); else close(true); } }
    function onResize() { close(true); }
    function close(now, refocus) {
      if (closed) return;
      closed = true;
      if (openPopup && openPopup.pop === pop) openPopup = null;
      document.removeEventListener('pointerdown', onOutside, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
      anchor.setAttribute('aria-expanded', 'false');
      if (refocus) anchor.focus({ preventScroll: true });
      if (now || instant || byKeyboard) pop.remove();
      else { pop.classList.remove('is-open'); setTimeout(() => pop.remove(), 140); }
      if (o.onClose) o.onClose();
    }

    pop.addEventListener('keydown', (e) => {
      const k = e.key;
      if (k === 'ArrowDown') { move(1); } else if (k === 'ArrowUp') { move(-1); }
      else if (k === 'Home' && !search) { move(1); setActive(shown.findIndex((x) => !x.disabled), true); }
      else if (k === 'Enter') { if (active >= 0) pick(active); }
      else if (k === ' ' && !search) { if (active >= 0) pick(active); }
      else if (k === 'Escape') { close(true, true); }
      else if (k === 'Tab') { close(true, true); e.stopPropagation(); return; }
      else return;
      e.preventDefault();
      e.stopPropagation();
    });
    if (search) search.addEventListener('input', () => render(search.value));

    render('');
    document.body.appendChild(pop);
    pop.id = popId;
    anchor.setAttribute('aria-expanded', 'true');
    anchor.setAttribute('aria-controls', popId);
    list.id = popId + '-l';
    mounted = true;
    paintSelection();
    place();
    pop.offsetWidth; // flush styles so the enter transition runs
    pop.classList.add('is-open');
    (search || pop).focus({ preventScroll: true });
    document.addEventListener('pointerdown', onOutside, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    openPopup = { pop, close };
    return { close: (now) => close(now, false), el: pop };
  }

  function triggerBase(o) {
    const b = h('button', {
      class: `k-trigger${o.size === 'sm' ? ' k-trigger--sm' : ''}${o.multi ? ' k-trigger--multi' : ''}`, type: 'button',
      'aria-haspopup': 'listbox', 'aria-expanded': 'false', disabled: o.disabled,
    });
    return b;
  }

  /** Custom listbox (never a native select). options: [{ value, label, sub?, icon?, disabled?, reason?, group? }] */
  function select(o = {}) {
    let options = o.options || [];
    let value = o.value;
    const trig = triggerBase(o);
    const text = h('span', { class: 'k-trigger-text' });
    trig.append(text, icon('chevron', 'k-caret'));
    const paint = () => {
      const cur = options.find((x) => x.value === value);
      text.textContent = '';
      if (cur) {
        if (cur.icon) text.appendChild(cur.icon instanceof Node ? cur.icon.cloneNode(true) : icon(cur.icon));
        text.appendChild(h('span', { class: 'k-t' }, cur.label));
      } else text.appendChild(h('span', { class: 'k-t k-placeholder' }, o.placeholder || T('Chọn…')));
    };
    const open = () => {
      if (trig.disabled) return;
      if (trig.getAttribute('aria-expanded') === 'true') { if (openPopup) openPopup.close(false); return; }
      popupList({
        anchor: trig, options, selected: new Set(value === undefined ? [] : [value]),
        searchable: o.searchable === undefined || o.searchable === 'auto' ? options.length > 7 : !!o.searchable,
        onPick: (v) => { if (v !== value) { value = v; paint(); if (o.onChange) o.onChange(v); } },
      });
    };
    trig.addEventListener('click', open);
    trig.addEventListener('keydown', (e) => { if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (trig.getAttribute('aria-expanded') !== 'true') open(); } });
    defineValue(trig, () => value, (v) => { value = v; paint(); });
    trig.setOptions = (opts) => { options = opts || []; paint(); };
    paint();
    return trig;
  }

  /** Multi select: checkboxes, footer with select all / count / done; the trigger shows 2 chips and +N. */
  function multiSelect(o = {}) {
    let options = o.options || [];
    let values = new Set(o.values || []);
    const trig = triggerBase({ ...o, multi: true });
    const text = h('span', { class: 'k-trigger-text', style: { flexWrap: 'wrap', overflow: 'visible' } });
    trig.append(text, icon('chevron', 'k-caret'));
    const paint = () => {
      text.textContent = '';
      const chosen = options.filter((x) => values.has(x.value));
      if (!chosen.length) text.appendChild(h('span', { class: 'k-t k-placeholder' }, o.placeholder || T('Chọn…')));
      else if (options.length > 1 && chosen.length === options.length) text.appendChild(h('span', { class: 'k-t' }, o.allLabel || T('Tất cả')));
      else {
        for (const c of chosen.slice(0, 2)) text.appendChild(h('span', { class: 'k-chip k-chip--static' }, h('span', {}, c.label)));
        if (chosen.length > 2) text.appendChild(h('span', { class: 'k-chip k-chip--static' }, `+${chosen.length - 2}`));
      }
    };
    const emit = () => { paint(); if (o.onChange) o.onChange([...values]); };
    const open = () => {
      if (trig.disabled) return;
      if (trig.getAttribute('aria-expanded') === 'true') { if (openPopup) openPopup.close(false); return; }
      popupList({
        anchor: trig, options, selected: values, multi: true,
        searchable: o.searchable === undefined || o.searchable === 'auto' ? options.length > 7 : !!o.searchable,
        onPick: (v) => { if (values.has(v)) values.delete(v); else values.add(v); emit(); },
        onSetAll: (vs) => { values = new Set(vs); emit(); },
      });
    };
    trig.addEventListener('click', open);
    trig.addEventListener('keydown', (e) => { if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (trig.getAttribute('aria-expanded') !== 'true') open(); } });
    defineValue(trig, () => [...values], (v) => { values = new Set(v || []); paint(); });
    trig.setOptions = (opts) => { options = opts || []; paint(); };
    paint();
    return trig;
  }

  /** Small action menu from a trigger: items [{ label, icon?, danger?, disabled?, onClick }]. */
  function menu(anchor, items) {
    const opts = items.map((it, i) => ({ value: i, label: it.label, icon: it.icon, danger: it.danger, disabled: it.disabled }));
    popupList({
      anchor, options: opts, selected: new Set(), searchable: false,
      onPick: (i) => { const it = items[i]; setTimeout(() => it.onClick && it.onClick(), 0); },
    });
  }

  // ---------- Dialog, drawer ----------
  const stack = [];
  const FOCUSABLE = 'button:not(:disabled),input:not(:disabled):not([type=hidden]),textarea:not(:disabled),[href],[tabindex]:not([tabindex="-1"])';

  function mountOverlay(panel, drawer, requestClose, onGone) {
    const overlay = h('div', { class: 'k-overlay' + (drawer ? ' k-overlay--drawer' : '') }, panel);
    const prev = document.activeElement;
    const entry = { overlay };
    let pressedOnOverlay = false;
    let gone = false;
    overlay.addEventListener('pointerdown', (e) => { pressedOnOverlay = e.target === overlay; });
    overlay.addEventListener('click', (e) => { if (pressedOnOverlay && e.target === overlay) requestClose(); pressedOnOverlay = false; });
    function onKey(e) {
      if (stack[stack.length - 1] !== entry) return;
      if (e.key === 'Escape') { e.preventDefault(); requestClose(); return; }
      if (e.key !== 'Tab') return;
      const items = [...overlay.querySelectorAll(FOCUSABLE)].filter((x) => x.getClientRects().length);
      if (!items.length) { e.preventDefault(); return; }
      const first = items[0], last = items[items.length - 1];
      if (!overlay.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
      else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
    document.addEventListener('keydown', onKey);
    stack.push(entry);
    document.body.appendChild(overlay);
    overlay.offsetWidth; // flush styles so the enter transition runs
    overlay.classList.add('is-open');
    function remove() {
      if (gone) return;
      gone = true;
      const i = stack.indexOf(entry);
      if (i >= 0) stack.splice(i, 1);
      document.removeEventListener('keydown', onKey);
      overlay.classList.remove('is-open');
      setTimeout(() => overlay.remove(), drawer ? 330 : 170);
      if (prev && prev.isConnected && typeof prev.focus === 'function') prev.focus({ preventScroll: true });
      if (onGone) onGone();
    }
    return { overlay, remove };
  }

  /**
   * Centered dialog. actions: [{ label, kind, primary, onClick }]; onClick may be async, return false to stay open.
   * dirty(): true asks before discarding on Esc / outside click / close.
   */
  function dialog(o = {}) {
    const actions = o.actions || [];
    const primary = actions.find((a) => a.primary) || actions.find((a) => a.kind === 'primary' || a.kind === 'danger');
    const tid = 'k-dt' + (++uid);
    const bodyEl = h('div', { class: 'k-dialog-body' });
    const setBody = (b) => { bodyEl.textContent = ''; const n = typeof b === 'function' ? b(ctl) : b; if (n) bodyEl.appendChild(typeof n === 'string' ? h('p', {}, n) : n); };
    const btns = actions.map((a) => {
      const kind = a.kind || (a === primary ? 'primary' : 'secondary');
      const btn = button({
        label: a.label, kind, disabled: a.disabled,
        onClick: async () => {
          let r;
          try { r = a.onClick ? await a.onClick(ctl) : undefined; } catch (err) { report(err); return; }
          if (r !== false && !a.keepOpen) ctl.close();
        },
      });
      btn.dataset.primary = a === primary ? '1' : '';
      return btn;
    });
    const panel = h('div', { class: `k-dialog${o.size ? ' k-dialog--' + o.size : ''}`, role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': tid },
      h('div', { class: 'k-dialog-head' }, h('h2', { class: 'k-dialog-title', id: tid }, o.title)),
      bodyEl,
      btns.length ? h('div', { class: 'k-dialog-foot' }, btns) : h('div', { style: { height: '1.5rem' } }));
    let closed = false;
    const ctl = {
      el: null, panel, setBody,
      close() { if (closed) return; closed = true; m.remove(); },
    };
    async function requestClose() {
      if (closed) return;
      if (o.dirty && o.dirty()) {
        const discard = await confirmDialog({ title: T('Bỏ thông tin đang nhập?'), okLabel: T('Bỏ'), cancelLabel: T('Ở lại'), danger: true });
        if (!discard) return;
      }
      ctl.close();
    }
    ctl.requestClose = requestClose;
    setBody(o.body);
    const m = mountOverlay(panel, false, requestClose, () => { if (o.onClose) o.onClose(); });
    ctl.el = m.overlay;
    m.overlay.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.defaultPrevented || e.isComposing || !primary) return;
      const t = e.target;
      const submit = (t.tagName === 'INPUT' && t.type !== 'checkbox' && t.type !== 'radio') || (t.tagName === 'TEXTAREA' && (e.ctrlKey || e.metaKey));
      if (!submit) return;
      e.preventDefault();
      const pb = panel.querySelector('button[data-primary="1"]');
      if (pb) pb.click();
    });
    const first = bodyEl.querySelector('input:not([type=hidden]):not(:disabled):not([readonly]),textarea:not(:disabled),.k-trigger:not(:disabled)');
    (first || panel.querySelector('button[data-primary="1"]') || panel.querySelector('.k-dialog-foot button') || panel).focus({ preventScroll: true });
    return ctl;
  }

  /** Replacement for window.confirm: resolves true only when the ok button is pressed. */
  function confirmDialog(o = {}) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v); } };
      const d = dialog({
        title: o.title, size: 'sm', body: o.text ? h('p', {}, o.text) : null,
        actions: [
          { label: o.cancelLabel || T('Huỷ'), kind: 'secondary', onClick: () => finish(false) },
          { label: o.okLabel || T('Đồng ý'), kind: o.danger ? 'danger' : 'primary', primary: true, onClick: () => finish(true) },
        ],
        onClose: () => finish(false),
      });
      if (o.danger) { const c = d.panel.querySelector('.k-dialog-foot button'); if (c) c.focus({ preventScroll: true }); }
    });
  }

  /** Right-side drawer up to 40rem. */
  function drawer(o = {}) {
    const tid = 'k-dt' + (++uid);
    const bodyEl = h('div', { class: 'k-drawer-body' });
    const setBody = (b) => { bodyEl.textContent = ''; const n = typeof b === 'function' ? b(ctl) : b; if (n) bodyEl.appendChild(n); };
    const panel = h('div', { class: 'k-drawer', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': tid },
      h('div', { class: 'k-drawer-head' }, h('h2', { class: 'k-dialog-title', id: tid }, o.title),
        button({ kind: 'ghost', size: 'sm', icon: 'x', ariaLabel: T('Đóng'), onClick: () => ctl.close() })),
      bodyEl);
    let closed = false;
    const ctl = { panel, setBody, close() { if (closed) return; closed = true; m.remove(); } };
    setBody(o.body);
    const m = mountOverlay(panel, true, () => ctl.close(), () => { if (o.onClose) o.onClose(); });
    ctl.el = m.overlay;
    const first = bodyEl.querySelector('input:not([type=hidden]):not(:disabled),textarea:not(:disabled),.k-trigger:not(:disabled)');
    (first || panel.querySelector('.k-drawer-head button') || panel).focus({ preventScroll: true });
    return ctl;
  }

  // ---------- Banner, empty, chip, avatar, saved ----------
  function banner(kind, text, action) {
    const k = kind === 'error' || kind === 'warning' || kind === 'success' ? kind : 'info';
    return h('div', { class: 'k-banner' + (k === 'info' ? '' : ' k-banner--' + k), role: k === 'error' || k === 'warning' ? 'alert' : 'status' },
      icon(k), h('span', {}, text),
      action && button({ label: action.label, kind: 'secondary', size: 'sm', onClick: action.onClick }));
  }

  function empty(text, action) {
    return h('div', { class: 'k-empty' }, h('p', {}, text),
      action && button({ label: action.label, kind: action.kind || 'primary', onClick: action.onClick }));
  }

  function chip(label, onRemove) {
    return h('span', { class: 'k-chip' + (onRemove ? '' : ' k-chip--static') }, h('span', {}, label),
      onRemove && h('button', { type: 'button', 'aria-label': T('Bỏ {{name}}', { name: label }), onclick: (e) => { e.stopPropagation(); onRemove(); } }, icon('x')));
  }

  function avatar(o = {}) {
    const key = String(o.id == null ? o.name || '' : o.id);
    let hash = 0;
    for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
    const words = String(o.name || '?').trim().split(/\s+/).filter(Boolean);
    const initials = (words.length > 1 ? words[0][0] + words[words.length - 1][0] : (words[0] || '?').slice(0, 2)).toUpperCase();
    const el = h('span', { class: 'k-avatar', style: { background: `hsl(${hash % 360} 50% 42%)` } }, initials);
    if (o.size) el.style.setProperty('--s', typeof o.size === 'number' ? o.size + 'rem' : o.size);
    if (o.src) {
      const img = h('img', { src: o.src, alt: '', loading: 'lazy' });
      img.addEventListener('error', () => img.remove());
      el.appendChild(img);
    }
    return el;
  }

  /** Grey "Đã lưu" next to a title for 2 seconds. */
  function savedHint(el) {
    let s = el.querySelector(':scope > .k-saved');
    if (!s) { s = h('span', { class: 'k-saved', 'aria-live': 'polite' }); el.appendChild(s); }
    s.textContent = T('Đã lưu');
    s.classList.add('is-on');
    clearTimeout(s._t);
    s._t = setTimeout(() => { s.classList.remove('is-on'); s._t = setTimeout(() => { s.textContent = ''; }, 250); }, 2000);
  }

  // ---------- Settings ----------
  /** One setting row. sub: true marks this row as a child, or an array of rows / elements shown under it. */
  function settingsRow(o = {}) {
    const nameEl = h('div', { class: 'k-settings-name' }, o.title);
    const row = h('div', { class: 'k-settings-row' + (o.sub === true ? ' is-sub' : '') },
      h('div', { class: 'k-settings-text' }, nameEl, o.description && h('div', { class: 'k-settings-desc' }, o.description)),
      o.control && h('div', { class: 'k-settings-ctl' }, o.control));
    const subs = Array.isArray(o.sub) ? o.sub : (o.sub instanceof Node ? [o.sub] : []);
    const block = h('div', { class: 'k-settings-block' }, row, subs.filter(Boolean).map((s) => (s instanceof Node ? s : settingsRow({ ...s, sub: true }))));
    block.saved = () => savedHint(nameEl);
    block.row = row;
    return block;
  }

  function settingsSection(title, rows) {
    const titleEl = h('h2', { class: 'k-settings-title' }, title);
    const sec = h('section', { class: 'k-settings-section' }, titleEl,
      h('div', { class: 'k-settings-body' }, (rows || []).filter(Boolean).map((r) => (r instanceof Node ? r : settingsRow(r)))));
    sec.saved = () => savedHint(titleEl);
    return sec;
  }

  window.KIT = {
    fold, icon, button, input, numberInput, textarea, field, switchControl, checkbox, radioGroup, segmented, tabs,
    select, multiSelect, menu, dialog, confirm: confirmDialog, drawer, banner, empty, chip, avatar, savedHint,
    settingsSection, settingsRow,
  };
})();
