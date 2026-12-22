/*
 * The app page shell and its tabs: Tổng quan (setup card, connections, usage, recent turns), Hoạt động (turns + log),
 * Cài đặt, and the turn drawer. Trợ lý / Hội thoại gắn live in cskh.js (window.AI_VIEWS). Controls come from window.KIT
 * (kit.js); data comes from the backend commands in docs/CONTRACTS.md. The page polls the live feed once a second while
 * it is visible and refreshes the part of the current view that changed, never a form the user is typing in.
 */
(function () {
  'use strict';
  const { T, h, clock, clockSec, dayLabel, dayKey, num, duration, compact, bytes, call, toast, copyText, download, poller } = window.AI;
  const K = window.KIT;

  const STATE_TONE = { ready: 'ok', limit: 'warn', paused: 'warn', 'signed-out': 'bad', 'not-eligible': 'bad', unavailable: 'bad', off: 'off' };
  const DOT_CLASS = { ok: 'success', warn: 'warning', bad: 'danger', run: 'primary' };
  const SETUP_HIDDEN_KEY = 'aitrenmay-setup-hidden';
  const TAB_KEY = 'aitrenmay-tab';
  const ACTIVITY_TAB_KEY = 'aitrenmay-activity-tab';
  const TAB_IDS = ['overview', 'assistants', 'groups', 'activity', 'settings'];
  // Tabs of the older layout that now live inside another tab.
  const OLD_TABS = { setup: 'overview', limits: 'settings', logs: 'activity' };

  const FEATURES = [
    ['', 'Mọi nguồn'], ['suggestions', 'Gợi ý trả lời'], ['chat', 'Khung AI'], ['workflow', 'Workflow'], ['plugin', 'Ứng dụng khác'],
    ['employee', 'Nhân viên'], ['api', 'API'], ['test', 'Thử kết nối'], ['local', 'Thử nhanh'],
  ];
  const PROVIDERS = [['', 'Mọi kết nối'], ['chatgpt', 'ChatGPT'], ['claude', 'Claude Code'], ['antigravity', 'Google Antigravity'], ['gia-lap', 'Giả lập']];
  // The connections to a plan of the user's own, in the order they are shown, and what each asks for.
  const PLANS = [
    ['chatgpt', 'gói Plus hoặc Pro, đăng nhập ngay trong ứng dụng'],
    ['claude', 'gói Pro trở lên, cần cài Claude Code trên máy'],
    ['antigravity', 'gói Google miễn phí, AI Pro hoặc Ultra, cần cài Antigravity CLI trên máy'],
  ];
  const PLAN_IDS = PLANS.map(p => p[0]);
  const STATUSES = [['', 'Mọi trạng thái'], ['done', 'Xong'], ['error', 'Lỗi'], ['running', 'Đang chạy'], ['queued', 'Đang chờ']];
  const RANGES = [['', 'Tất cả'], ['today', 'Hôm nay'], ['7', '7 ngày'], ['30', '30 ngày']];
  const LEVELS = [['debug', 'Tất cả'], ['info', 'Thông tin trở lên'], ['warn', 'Cảnh báo trở lên'], ['error', 'Chỉ lỗi']];
  const EXPORT_KINDS = [['logs', 'Log kỹ thuật'], ['requests', 'Lượt AI']];
  const CONTENT_LEVELS = [
    ['none', 'Không lưu', 'Chỉ giữ số liệu, không giữ chữ của tin nhắn.'],
    ['short', 'Rút gọn', '500 ký tự đầu và cuối, che số điện thoại, email, số tài khoản.'],
    ['full', 'Đầy đủ', 'Giữ nguyên để dò lỗi, tự xoá sau 3 ngày.'],
  ];
  const GIA_LAP_ERRORS = [['none', 'Không'], ['limit', 'Hết lượt'], ['auth', 'Chưa đăng nhập'], ['unavailable', 'Tạm lỗi'], ['timeout', 'Quá hạn']];

  const app = document.getElementById('app');
  const state = { tab: null, setup: null, names: {}, cursor: 0 };
  let view = null;
  let shell = null;
  let turnDrawer = null;

  // ── Small pieces ─────────────────────────────────────────────────────────

  /** replaceChildren without the "null" text nodes it would make for skipped (null / false) parts. */
  function put(el, ...kids) {
    el.replaceChildren(...kids.flat(Infinity).filter(k => k !== null && k !== undefined && k !== false));
  }

  function storageGet(key) {
    try { return window.localStorage.getItem(key); } catch { return null; }
  }

  function storageSet(key, value) {
    try { window.localStorage.setItem(key, value); } catch { /* private storage off */ }
  }

  function dot(tone) {
    return h('span', { class: `k-dot${DOT_CLASS[tone] ? ` k-dot--${DOT_CLASS[tone]}` : ''}`, 'aria-hidden': 'true' });
  }

  /** In-card button: small (2.25rem), secondary unless asked. onClick may be async (spinner, no double press). */
  function btn(label, onClick, o = {}) {
    return K.button({ label, onClick, kind: o.kind, size: o.size === undefined ? 'sm' : o.size, disabled: o.disabled, title: o.title });
  }

  function skel(widths) {
    return h('div', { class: 'skel' }, widths.map(w => h('span', { class: 'k-skeleton', style: { width: w } })));
  }

  function skelCard(widths) {
    return h('div', { class: 'k-card k-card--md' }, skel(widths));
  }

  function pairs(list) {
    return list.map(([value, label]) => ({ value, label: T(label) }));
  }

  /** A small select for filter bars and rows; there is no visible label, so it gets an aria-label. */
  function pick(list, value, onChange, label, o = {}) {
    const el = K.select({ size: o.size || 'sm', options: pairs(list), value, onChange, searchable: false });
    el.setAttribute('aria-label', label);
    return el;
  }

  function fail(err, retry) {
    return K.empty(err.message, retry ? { label: T('Thử lại'), kind: 'secondary', onClick: retry } : null);
  }

  function providerName(id) {
    return state.names[id] || id;
  }

  function statusText(item) {
    if (item.status === 'done') return T('xong {{t}}', { t: duration((item.waitMs || 0) + (item.runMs || 0)) });
    if (item.status === 'running') return T('đang chạy');
    if (item.status === 'queued') return T('đang chờ');
    return item.fallbackHint ? T('{{reason}}, chuyển dự phòng', { reason: item.errorLabel }) : (item.errorLabel || T('Lỗi'));
  }

  function statusTone(item) {
    if (item.status === 'done') return 'ok';
    if (item.status === 'running' || item.status === 'queued') return 'run';
    return item.fallbackHint ? 'warn' : 'bad';
  }

  /** Sign-in: ChatGPT opens its sign-in page in the browser; the result comes back by itself through the live feed. */
  async function signIn(id) {
    const r = await call('connectionAction', { id, action: 'login' });
    if (r.authUrl) {
      try {
        await window.deplao.ui.openExternal(r.authUrl);
      } catch (err) {
        toast(T('Không mở được trình duyệt: {{m}}', { m: err.message }), 'error');
        return r;
      }
    }
    if (r.message) toast(r.message);
    return r;
  }

  function signInLabel(id) {
    return id === 'chatgpt' ? T('Đăng nhập ChatGPT') : T('Đăng nhập');
  }

  function openUrl(url) {
    Promise.resolve(window.deplao.ui.openExternal(url)).catch(err => toast(err.message, 'error'));
  }

  let welcomeShown = false;

  /** Shown once, the first time ChatGPT plan usage works (OpenAI UI guidelines: "You're using your ChatGPT plan"). */
  function showWelcome(c) {
    if (welcomeShown) return;
    welcomeShown = true;
    const actions = [];
    if (c.usageUrl) actions.push({ label: T('Quản lý lượt dùng'), kind: 'secondary', onClick: () => { openUrl(c.usageUrl); return false; } });
    actions.push({ label: T('Đã hiểu'), kind: 'primary', primary: true, onClick: () => call('connectionAction', { id: c.id, action: 'welcomed' }) });
    K.dialog({
      title: T('Bạn đang dùng gói ChatGPT'),
      body: T('Các lượt AI của Deplao đi qua kết nối này dùng gói ChatGPT của bạn. Xem và giới hạn lượt dùng trong cài đặt ChatGPT.'),
      actions,
    });
  }

  // ── Shell ────────────────────────────────────────────────────────────────

  const VIEWS = {};

  function buildShell() {
    const list = [['overview', T('Tổng quan')], ['assistants', T('Trợ lý')], ['groups', T('Hội thoại gắn')], ['activity', T('Hoạt động')], ['settings', T('Cài đặt')]];
    const tabs = K.tabs(list, state.tab, id => show(id));
    const main = h('main', { class: 'main' });
    put(app, h('header', { class: 'top' }, h('div', { class: 'top__name' }, T('Deplao Connect AI')), tabs), main);
    return { tabs, main };
  }

  function show(tab) {
    if (view && view.dispose) view.dispose();
    state.tab = tab;
    storageSet(TAB_KEY, tab);
    shell.tabs.set(tab);
    // Trợ lý / Hội thoại gắn live in cskh.js (window.AI_VIEWS).
    const make = VIEWS[tab] || (window.AI_VIEWS && window.AI_VIEWS[tab]) || VIEWS.overview;
    view = make();
    put(shell.main, view.el);
    window.scrollTo(0, 0);
  }
  window.AI.show = show;

  /** The live feed: refresh what the current view shows when something happened. */
  async function pollFeed() {
    const res = await call('poll', { cursor: state.cursor });
    state.cursor = res.cursor;
    if (!res.reset && !res.events.length) return;
    if (view && view.onEvents) await view.onEvents(res.reset ? null : res.events);
    if (turnDrawer && (res.reset || res.events.some(e => e.type === 'turn' && e.data.id === turnDrawer.id))) {
      openTurn(turnDrawer.id, { keepScroll: true });
    }
  }

  // ── Tổng quan ────────────────────────────────────────────────────────────

  function meter(label, used, cap, text = `${num(used)} / ${num(cap)}`) {
    const pct = Math.min(100, Math.round((used / cap) * 100));
    const tone = used >= cap ? 'bad' : pct >= 80 ? 'warn' : '';
    return h('div', { class: 'meter' },
      h('div', { class: 'meter__row' }, h('span', { class: 'k-muted' }, label), h('span', { class: 'k-num' }, text)),
      h('div', { class: `meter__track${tone ? ` meter__track--${tone}` : ''}`, role: 'progressbar', 'aria-label': label, 'aria-valuemin': '0', 'aria-valuemax': String(cap), 'aria-valuenow': String(used) },
        h('span', { style: { width: `${pct}%` } })));
  }

  /** What is used of the plan itself, for a connection that can tell (a 5-hour and a weekly window), and when it is full again. */
  function planMeter(q) {
    const short = q.window === '5h';
    const time = short || dayKey(q.resetAt) === dayKey(Date.now()) ? clock(q.resetAt) : dayLabel(q.resetAt);
    return meter(short ? T('Hạn mức 5 giờ') : T('Hạn mức tuần'), q.used, 100,
      q.resetAt > Date.now() ? T('đã dùng {{n}}% · đầy lại {{time}}', { n: num(q.used), time }) : T('đã dùng {{n}}%', { n: num(q.used) }));
  }

  /** One connection: state, plan, today's usage against the caps, and what you can do with it. */
  function connCard(c, lim, reload) {
    const tone = STATE_TONE[c.state] || 'off';
    const actions = [];
    if (c.needsLogin && c.enabled && c.state === 'signed-out') {
      actions.push(btn(signInLabel(c.id), async () => { await signIn(c.id); await reload(true); }, { kind: 'primary' }));
    }
    if (c.state === 'unavailable' && c.installUrl) actions.push(btn(T('Cách cài'), () => openUrl(c.installUrl)));
    actions.push(btn(T('Kiểm tra lại'), async () => { await call('connectionAction', { id: c.id, action: 'check' }); await reload(true); }));
    // Pause / resume only makes sense for a connection that works or is held back on purpose.
    if (c.enabled && ['ready', 'paused', 'limit'].includes(c.state)) {
      actions.push(c.state === 'paused' || c.state === 'limit'
        ? btn(T('Chạy lại'), async () => { await call('connectionAction', { id: c.id, action: 'resume' }); await reload(true); })
        : btn(T('Tạm dừng'), async () => { await call('connectionAction', { id: c.id, action: 'pause' }); await reload(true); }));
    }
    if (c.usageUrl && c.state !== 'signed-out') actions.push(btn(T('Quản lý lượt dùng'), async () => openUrl(c.usageUrl)));
    if (c.needsLogin && c.enabled && c.state !== 'signed-out' && c.canLogout) {
      actions.push(btn(T('Đăng xuất'), async () => {
        const ok = await K.confirm({ title: T('Đăng xuất {{name}}?', { name: c.name }), text: T('Trợ lý dùng kết nối này sẽ báo lỗi cho đến khi bạn đăng nhập lại.'), okLabel: T('Đăng xuất'), danger: true });
        if (!ok) return;
        const r = await call('connectionAction', { id: c.id, action: 'logout' });
        if (r.message) toast(r.message, 'warning');
        await reload(true);
      }, { kind: 'danger' }));
    }
    const plan = [c.plan, c.model].filter(Boolean).join(' · ');
    const hasCaps = lim && (lim.perHour || lim.perDay);
    const usage = ['ready', 'limit', 'paused'].includes(c.state) ? (c.quota || []).map(planMeter) : [];
    if (hasCaps) {
      if (lim.perHour) usage.push(meter(T('Giờ này'), lim.usedHour, lim.perHour));
      if (lim.perDay) usage.push(meter(T('Hôm nay'), lim.usedDay, lim.perDay));
    } else if (lim) {
      usage.push(h('div', { class: 'k-muted note' }, T('Giờ này {{h}} lượt · hôm nay {{d}} lượt', { h: num(lim.usedHour), d: num(lim.usedDay) })));
    }
    return h('div', { class: 'k-card k-card--md cn' },
      h('div', { class: 'cn__head' }, h('h3', { class: 'cn__name' }, c.name)),
      h('div', { class: `cn__state tone-${tone}` }, dot(tone), h('span', {}, c.running ? T('{{state}} · {{n}} đang chạy', { state: c.stateText, n: c.running }) : c.stateText)),
      plan ? h('div', { class: 'k-muted note' }, plan) : null,
      h('div', { class: 'k-muted note' }, T('Hôm nay {{turns}} lượt · {{tokens}} token', { turns: num(c.today.turns), tokens: compact(c.today.tokens) }),
        c.today.medianMs ? ` · ${duration(c.today.medianMs)}` : ''),
      usage.length ? h('div', { class: 'cn__usage' }, usage) : null,
      lim && lim.pausedUntil ? h('div', { class: 'tone-warn note' }, T('Hết lượt đến {{time}}', { time: clock(lim.pausedUntil) })) : null,
      h('div', { class: 'cn__actions' }, actions));
  }

  /** Hours of the last day as columns; the title of a column says the numbers. */
  function chart(hourly) {
    const max = Math.max(1, ...hourly.map(x => x.turns));
    const hourOf = x => new Date(x.at).getHours();
    const cols = hourly.map(x => h('div', { class: 'chart__col', title: `${hourOf(x)}h: ${T('{{n}} lượt', { n: x.turns })}${x.errors ? `, ${T('{{n}} lỗi', { n: x.errors })}` : ''}` },
      x.turns ? h('span', { class: `chart__bar${x.errors ? ' is-err' : ''}`, style: { height: `${Math.max(4, Math.round((x.turns / max) * 100))}%` } }) : null));
    const axis = hourly.map(x => h('span', {}, hourOf(x) % 6 === 0 ? `${hourOf(x)}h` : ''));
    return h('div', { class: 'chart', role: 'img', 'aria-label': T('Lượt theo giờ, 24 giờ qua') },
      h('div', { class: 'chart__bars', style: { gridTemplateColumns: `repeat(${hourly.length}, 1fr)` } }, cols),
      h('div', { class: 'chart__axis', style: { gridTemplateColumns: `repeat(${hourly.length}, 1fr)` } }, axis));
  }

  function turnRow(item) {
    const tone = statusTone(item);
    const sub = [item.assistantName, providerName(item.providerId)].filter(Boolean).join(' · ');
    return h('button', { type: 'button', class: 'turn', onclick: () => openTurn(item.id) },
      dot(tone),
      h('span', { class: 'turn__time k-num' }, clock(item.received)),
      h('span', { class: 'turn__main' }, h('span', { class: 'turn__src' }, item.source), h('span', { class: 'k-muted turn__sub' }, sub)),
      h('span', { class: `turn__status tone-${tone}` }, statusText(item)));
  }

  /** The 3 steps that get a new user going; ticked as they are done, hidden for good with "Xong, ẩn". */
  function setupCard(setup, settings, reload, hide) {
    const chosen = PLAN_IDS.filter(id => settings.connections[id].enabled);
    const signedIn = setup.connections.some(c => c.enabled && c.ready);
    // Only the step you are on gets the primary button.
    const kind2 = signedIn || setup.done ? 'secondary' : 'primary';
    const kind3 = signedIn && !setup.done ? 'primary' : 'secondary';
    const step = (n, title, sub, ok, body) => h('div', { class: `step${ok ? ' step--done' : ''}` },
      h('span', { class: 'step__num', 'aria-hidden': 'true' }, ok ? K.icon('check') : String(n)),
      h('div', { class: 'step__main' }, h('h3', { class: 'step__title' }, title), h('p', { class: 'k-hint' }, sub), h('div', { class: 'step__body' }, body)));

    const choose = PLANS.map(([id, needs]) => K.checkbox({
      checked: settings.connections[id].enabled,
      label: h('span', {}, h('b', {}, providerName(id)), ' ', h('span', { class: 'k-muted' }, T(needs))),
      onChange: async on => {
        try { await call('saveSettings', { patch: { connections: { [id]: { enabled: on } } } }); } catch (err) { toast(err.message, 'error'); }
        await reload(true);
      },
    }));

    // setup lists Giả lập only while it is switched on
    const rows = setup.connections.filter(c => c.enabled);
    const signin = rows.map(c => h('div', { class: 'srow' },
      dot(STATE_TONE[c.state] || 'off'), h('b', {}, c.name), h('span', { class: 'k-muted srow__text' }, c.stateText),
      h('div', { class: 'srow__btns' },
        c.state === 'unavailable' && c.installUrl ? btn(T('Cách cài'), () => openUrl(c.installUrl), { kind: kind2 })
          : c.needsLogin && c.state !== 'ready' ? btn(signInLabel(c.id), async () => { await signIn(c.id); await reload(true); }, { kind: kind2 }) : null,
        btn(T('Kiểm tra lại'), async () => { await call('connectionAction', { id: c.id, action: 'check' }); await reload(true); }))));

    const create = rows.map(c => {
      const own = c.assistants || [];
      return h('div', { class: 'srow' },
        h('b', {}, c.name),
        own.length
          ? h('span', { class: 'srow__text' }, T('Đã có: {{names}}', { names: own.map(a => a.name).join(', ') }))
          : h('span', { class: 'k-muted srow__text' }, c.ready ? T('Chưa có trợ lý dùng kết nối này') : T('Đăng nhập xong mới tạo được')),
        own.length ? null : h('div', { class: 'srow__btns' }, btn(T('Tạo trợ lý "{{name}} của tôi"', { name: c.name }), async () => {
          const made = await call('createAssistant', { id: c.id });
          toast(T('Đã tạo trợ lý {{name}}', { name: made.name }), 'success');
          await reload(true);
        }, { kind: kind3, disabled: !c.ready || c.assistants === null })));
    });

    return h('section', { class: 'k-card k-card--md setup' },
      h('div', { class: 'setup__head' }, h('h2', { class: 'k-card-title' }, T('Bắt đầu')),
        h('p', { class: 'k-hint' }, T('Ba bước để Deplao dùng ChatGPT, Claude Code hoặc Google Antigravity bạn đã có thay cho API key.'))),
      step(1, T('Chọn tài khoản bạn có'), T('Bật kết nối nào cũng được, đổi lại ở Cài đặt.'), chosen.length > 0, h('div', { class: 'step__list' }, choose)),
      step(2, T('Đăng nhập'), T('Mỗi lượt AI trừ vào hạn mức gói của bạn.'), rows.some(c => c.ready),
        signin.length ? signin : h('p', { class: 'k-hint' }, T('Chưa chọn tài khoản nào.'))),
      step(3, T('Tạo trợ lý trong Deplao'), T('Rồi chọn trợ lý này ở gợi ý trả lời, khung AI hoặc node AI của workflow.'), setup.done,
        setup.assistantsKnown ? create : h('p', { class: 'k-hint' }, T('Bản Deplao này chưa cho ứng dụng đọc danh sách trợ lý. Tạo trợ lý ở Tích hợp → Trợ lý AI, chọn nguồn "Từ ứng dụng".'))),
      setup.done ? h('div', { class: 'setup__foot' }, K.button({ label: T('Xong, ẩn'), kind: 'primary', onClick: hide })) : null);
  }

  VIEWS.overview = function overviewView() {
    const el = h('section', { class: 'view' });
    const cache = { at: 0, setup: null, settings: null, limits: {}, approvals: 0 };
    let alive = true;

    const hideSetup = () => { storageSet(SETUP_HIDDEN_KEY, '1'); return load(true); };

    async function load(full) {
      const o = await call('overview');
      if (!alive) return;
      // The heavier parts change rarely: refetch them on provider changes, after an action, or every 10 seconds.
      if (full || !cache.setup || Date.now() - cache.at > 10_000) {
        const [setup, limits, cskh] = await Promise.all([call('setup'), call('limits').catch(() => null), call('cskhState').catch(() => null)]);
        const showSetup = !(storageGet(SETUP_HIDDEN_KEY) === '1' && setup.done);
        cache.settings = showSetup ? (await call('settings')).settings : null;
        cache.setup = setup;
        cache.limits = {};
        for (const r of (limits && limits.connections) || []) cache.limits[r.id] = r;
        cache.approvals = cskh && Array.isArray(cskh.approvals) ? cskh.approvals.length : 0;
        cache.at = Date.now();
        state.setup = setup;
        if (!alive) return;
      }
      for (const c of o.connections) state.names[c.id] = c.name;
      const welcome = o.connections.find(c => c.welcome);
      if (welcome) showWelcome(welcome);
      const cards = o.connections.filter(c => c.id !== 'gia-lap' || c.enabled).map(c => connCard(c, cache.limits[c.id], load));
      const running = o.running.length || o.waiting
        ? h('div', { class: 'strip' },
          h('div', {}, h('b', {}, T('Đang chạy')), h('div', { class: 'k-muted note' }, T('{{r}} đang chạy · {{w}} đang chờ', { r: o.running.length, w: o.waiting }))),
          h('div', { class: 'strip__items' }, o.running.slice(0, 3).map(r => h('button', { type: 'button', class: 'strip__item', onclick: () => openTurn(r.id) },
            h('span', {}, r.source, r.assistantName ? ` · ${r.assistantName}` : ''),
            h('span', { class: 'k-muted note' }, `${providerName(r.providerId)} · ${duration(o.now - (r.started || r.received))}`)))))
        : null;
      const kpi = (value, label, tone) => h('div', { class: 'k-card k-card--md kpi' }, h('div', { class: `kpi__value k-num${tone ? ` tone-${tone}` : ''}` }, value), h('div', { class: 'k-muted note' }, label));
      put(el,
        cache.approvals ? K.banner('info', T('{{n}} câu trả lời chờ duyệt', { n: cache.approvals }), { label: T('Xem'), onClick: () => show('groups') }) : null,
        cache.settings ? setupCard(cache.setup, cache.settings, load, hideSetup) : null,
        h('div', { class: 'cards' }, cards),
        running,
        h('div', { class: 'kpis' },
          kpi(num(o.today.done), T('lượt xong hôm nay')),
          kpi(num(o.today.errors), T('lượt lỗi'), o.today.errors ? 'bad' : null),
          kpi(num(o.today.fallback), T('chuyển dự phòng'), o.today.fallback ? 'warn' : null),
          kpi(o.today.medianMs ? duration(o.today.medianMs) : '-', T('trả lời trung vị'))),
        h('div', { class: 'two' },
          h('div', { class: 'k-card k-card--md' }, h('h3', { class: 'k-card-title' }, T('Lượt theo giờ, 24 giờ qua')), chart(o.hourly)),
          h('div', { class: 'k-card k-card--md' }, h('h3', { class: 'k-card-title' }, T('Lượt gần nhất')),
            o.recent.length ? h('div', { class: 'turns' }, o.recent.map(turnRow)) : h('p', { class: 'k-hint' }, T('Chưa có lượt nào hôm nay.')))));
    }

    put(el, h('div', { class: 'cards' }, skelCard(['40%', '65%', '90%', '55%']), skelCard(['40%', '65%', '90%', '55%'])),
      h('div', { class: 'kpis' }, [0, 1, 2, 3].map(() => skelCard(['50%', '70%']))));
    load(true).catch(err => put(el, fail(err, () => load(true))));
    return { el, onEvents: events => load(events === null || events.some(e => e.type === 'provider')), dispose() { alive = false; } };
  };

  // ── Hoạt động ────────────────────────────────────────────────────────────

  function tableSkeleton() {
    return h('div', { class: 'k-card k-card--flush pad-skel' }, skel(['100%', '100%', '100%', '100%', '100%']));
  }

  function turnsView() {
    const filter = { provider: '', feature: '', status: '', range: '', q: '' };
    let items = [];
    let nextCursor = null;
    let auto = true;
    const holder = h('div', {});
    const more = h('div', { class: 'more' });

    const active = () => Object.values(filter).some(Boolean);

    const render = () => {
      if (!items.length) {
        put(holder, h('div', { class: 'k-card' }, active()
          ? K.empty(T('Không có lượt nào khớp bộ lọc.'), { label: T('Xoá lọc'), kind: 'secondary', onClick: clearFilters })
          : K.empty(T('Chưa có lượt AI nào. Gửi một câu thử để xem lượt đầu tiên ở đây.'), { label: T('Thử một câu'), onClick: () => show('settings') })));
        put(more);
        return;
      }
      put(holder, h('div', { class: 'k-card k-card--flush' }, h('div', { class: 'k-table-wrap' }, h('table', { class: 'k-table tbl' },
        h('thead', {}, h('tr', {}, [T('Giờ'), T('Nguồn'), T('Trợ lý'), T('Kết nối · model'), T('Trạng thái'), T('Chờ / chạy'), T('Token')].map(x => h('th', {}, x)))),
        h('tbody', {}, items.map(it => {
          const tone = statusTone(it);
          return h('tr', { class: 'clickable', tabindex: '0', onclick: () => openTurn(it.id), onkeydown: e => { if (e.key === 'Enter') openTurn(it.id); } },
            h('td', { class: 'nowrap k-num' }, `${dayLabel(it.received)} ${clock(it.received)}`),
            h('td', {}, it.source),
            h('td', {}, it.assistantName || h('span', { class: 'k-muted' }, '-')),
            h('td', {}, providerName(it.providerId), it.model ? h('div', { class: 'k-muted note' }, it.model) : null),
            h('td', { class: 'tbl__status' }, h('span', { class: 'stat' }, dot(tone), h('span', { class: `tone-${tone}` }, statusText(it)))),
            h('td', { class: 'nowrap k-num' }, `${duration(it.waitMs) || '-'} / ${duration(it.runMs) || '-'}`),
            h('td', { class: 'nowrap k-num' }, it.tokens.input || it.tokens.output ? `${compact(it.tokens.input)} / ${compact(it.tokens.output)}` : '-'));
        }))))));
      put(more, nextCursor ? btn(T('Xem thêm'), loadMore, { size: null }) : null);
    };

    const params = () => {
      const p = { limit: 50 };
      for (const [k, v] of Object.entries(filter)) if (v && k !== 'range') p[k] = v;
      if (filter.range === 'today') p.date = dayKey(Date.now());
      return p;
    };
    const reload = async () => {
      const res = await fetchPage(null);
      items = res.items;
      nextCursor = res.nextCursor;
      render();
      clearBtn.hidden = !active();
    };
    // The backend filters by one day only: "7 ngày" / "30 ngày" are cut here, newest first, so paging stops at the first older turn.
    const fetchPage = async cursor => {
      const days = Number(filter.range) || 0;
      const cutoff = days ? new Date(new Date().setHours(0, 0, 0, 0) - (days - 1) * 86400000).getTime() : 0;
      const out = [];
      let next = cursor || null;
      for (let i = 0; i < 20; i++) {
        const res = await call('activity', { ...params(), ...(next ? { cursor: next } : {}) });
        next = res.nextCursor;
        const kept = cutoff ? res.items.filter(it => it.received >= cutoff) : res.items;
        out.push(...kept);
        if (cutoff && kept.length < res.items.length) next = null;
        if (!next || out.length >= 20) break;
      }
      return { items: out, nextCursor: next };
    };
    const loadMore = async () => {
      const res = await fetchPage(nextCursor);
      items = items.concat(res.items);
      nextCursor = res.nextCursor;
      render();
    };
    const set = (key, value) => { filter[key] = value; reload().catch(err => toast(err.message, 'error')); };

    let searchTimer = null;
    const provider = pick(PROVIDERS, '', v => set('provider', v), T('Kết nối'));
    const feature = pick(FEATURES, '', v => set('feature', v), T('Nguồn'));
    const status = pick(STATUSES, '', v => set('status', v), T('Trạng thái'));
    const date = pick(RANGES, '', v => set('range', v), T('Thời gian'));
    const search = K.input({
      search: true, size: 'sm', placeholder: T('Tìm nguồn, trợ lý, lỗi…'),
      onInput: v => { clearTimeout(searchTimer); searchTimer = setTimeout(() => set('q', v.trim()), 300); },
    });
    search.ctl.setAttribute('aria-label', T('Tìm'));
    const autoSwitch = K.switchControl({ checked: true, label: T('Tự làm mới'), onChange: v => { auto = v; } });
    const clearBtn = btn(T('Xoá lọc'), () => clearFilters(), { kind: 'ghost' });
    clearBtn.hidden = true;
    function clearFilters() {
      for (const k of Object.keys(filter)) filter[k] = '';
      provider.value = ''; feature.value = ''; status.value = ''; date.value = ''; search.value = '';
      return reload();
    }

    const bar = h('div', { class: 'filters filters--bar' }, provider, feature, status, h('div', { class: 'filters__date' }, date), h('div', { class: 'filters__search' }, search), clearBtn,
      h('label', { class: 'switchline' }, autoSwitch, h('span', {}, T('Tự làm mới'))));
    const el = h('div', { class: 'view' }, bar, holder, more);
    put(holder, tableSkeleton());
    reload().catch(err => put(holder, fail(err, reload)));
    return {
      el,
      onEvents: events => {
        if (!auto || nextCursor && items.length > 50) return null;
        if (events === null || events.some(e => e.type === 'turn')) return reload();
        return null;
      },
    };
  }

  function logsView() {
    const filter = { level: 'info', q: '' };
    let items = [];
    let nextCursor = null;
    const holder = h('div', {});
    const more = h('div', { class: 'more' });

    const render = () => {
      put(holder, h('div', { class: 'k-card k-card--flush' }, items.length
        ? h('div', { class: 'log' }, items.map(e => h('div', { class: 'log__row' },
          h('span', { class: 'nowrap k-muted k-num log__time' }, `${dayLabel(e.at)} ${clockSec(e.at)}`),
          h('span', { class: `k-badge${e.level === 'error' ? ' k-badge--danger' : e.level === 'warn' ? ' k-badge--warning' : ''}` }, e.level),
          h('span', { class: 'k-muted log__area' }, e.area),
          h('span', { class: 'log__msg' }, e.msg, e.data ? h('details', {}, h('summary', { class: 'k-muted note' }, T('chi tiết')), h('pre', { class: 'pre' }, JSON.stringify(e.data, null, 2))) : null))))
        : K.empty(T('Chưa có dòng log nào.'))));
      put(more, nextCursor ? btn(T('Xem thêm'), loadMore, { size: null }) : null);
    };
    const params = () => ({ level: filter.level, ...(filter.q ? { q: filter.q } : {}), limit: 100 });
    const reload = async () => { const r = await call('logs', params()); items = r.items; nextCursor = r.nextCursor; render(); };
    const loadMore = async () => { const r = await call('logs', { ...params(), cursor: nextCursor }); items = items.concat(r.items); nextCursor = r.nextCursor; render(); };

    let searchTimer = null;
    const level = pick(LEVELS, 'info', v => { filter.level = v; reload().catch(err => toast(err.message, 'error')); }, T('Mức'));
    const search = K.input({
      search: true, size: 'sm', placeholder: T('Tìm trong log…'),
      onInput: v => { clearTimeout(searchTimer); searchTimer = setTimeout(() => { filter.q = v.trim(); reload().catch(err => toast(err.message, 'error')); }, 300); },
    });
    search.ctl.setAttribute('aria-label', T('Tìm'));
    const clear = btn(T('Xoá log…'), async () => {
      const ok = await K.confirm({ title: T('Xoá toàn bộ log kỹ thuật?'), text: T('Lịch sử lượt AI vẫn giữ.'), okLabel: T('Xoá'), danger: true });
      if (!ok) return;
      await call('clearLogs', { kind: 'logs' });
      await reload();
    }, { kind: 'danger' });

    const kind = K.select({ options: pairs(EXPORT_KINDS), value: 'logs', searchable: false });
    const span = K.select({ options: pairs(RANGES), value: '7', searchable: false });
    const spanDays = () => ({ '': 3650, today: 1, 7: 7, 30: 30 })[span.value] || 7;
    const exportCard = h('section', { class: 'k-card k-card--md' },
      h('h3', { class: 'k-card-title' }, T('Tải về .jsonl')),
      h('div', { class: 'export' },
        h('div', { class: 'export__field' }, K.field(T('Loại'), kind)),
        h('div', { class: 'export__field' }, K.field(T('Khoảng thời gian'), span)),
        h('div', { class: 'export__actions' },
          K.button({
            label: T('Tải về'), kind: 'secondary', onClick: async () => {
              const res = await call('exportLogs', { kind: kind.value, from: dayKey(Date.now() - (spanDays() - 1) * 86400000), to: dayKey(Date.now()) });
              if (!res.text) { toast(T('Không có dữ liệu trong khoảng ngày này')); return; }
              download(res.name, res.text);
              if (res.truncated) toast(T('Chỉ tải 5 MB đầu, hãy chọn khoảng ngày ngắn hơn'), 'warning');
            },
          }),
          K.button({
            label: T('Sao chép chẩn đoán'), kind: 'secondary', onClick: async () => {
              const d = await call('diagnostics');
              const ok = await copyText(JSON.stringify(d, null, 2));
              toast(ok ? T('Đã sao chép chẩn đoán (đã che dữ liệu riêng)') : T('Không sao chép được'), ok ? 'success' : 'error');
            },
          }))));

    const el = h('div', { class: 'view' },
      h('div', { class: 'filters filters--bar' }, level, h('div', { class: 'filters__search' }, search), clear),
      holder, more, exportCard);
    put(holder, tableSkeleton());
    reload().catch(err => put(holder, fail(err, reload)));
    return { el, onEvents: events => (events === null || events.some(e => e.type === 'log') ? reload() : null) };
  }

  VIEWS.activity = function activityView() {
    let cur = null;
    const holder = h('div', {});
    const open = which => {
      if (cur && cur.dispose) cur.dispose();
      storageSet(ACTIVITY_TAB_KEY, which);
      cur = which === 'logs' ? logsView() : turnsView();
      put(holder, cur.el);
    };
    const first = storageGet(ACTIVITY_TAB_KEY) === 'logs' ? 'logs' : 'turns';
    const tabs = K.tabs([['turns', T('Lượt AI')], ['logs', T('Log')]], first, open);
    open(first);
    return {
      el: h('section', { class: 'view' }, tabs, holder),
      onEvents: events => (cur && cur.onEvents ? cur.onEvents(events) : null),
      dispose() { if (cur && cur.dispose) cur.dispose(); },
    };
  };

  // ── Chi tiết lượt (drawer) ───────────────────────────────────────────────

  function turnBody(t) {
    const rel = at => (at ? `${clockSec(at)} (+${duration(at - t.times.received)})` : '-');
    const line = (label, value) => (value === null || value === undefined || value === '' ? null : h('div', { class: 'kv' }, h('span', { class: 'k-muted' }, label), h('span', {}, value)));
    const contentBlock = (label, text) => h('section', { class: 'block' }, h('h3', { class: 'block__title' }, label),
      text ? h('pre', { class: 'pre' }, text) : h('p', { class: 'k-hint' }, t.contentLevel === 'none'
        ? T('Không lưu nội dung (Cài đặt → Mức lưu nội dung).')
        : t.content && t.content.expired ? T('Nội dung đầy đủ đã tự xoá sau 3 ngày.') : T('Không có.')));
    const tone = statusTone({ status: t.status, fallbackHint: t.fallbackHint });
    return h('div', { class: 'tbody' },
      h('div', { class: 'block' },
        h('div', {}, h('b', {}, t.source), t.origin.assistantName ? h('span', { class: 'k-muted' }, ` · ${t.origin.assistantName}`) : null),
        h('div', { class: `stat tone-${tone}` }, dot(tone), h('span', {}, statusText({ ...t, errorLabel: t.errorCode ? (t.errorMessage || t.errorCode) : null })))),
      h('section', { class: 'block' }, h('h3', { class: 'block__title' }, T('Dòng thời gian')),
        line(T('Nhận'), rel(t.times.received)),
        line(T('Bắt đầu chạy'), t.times.started ? rel(t.times.started) : (t.status === 'queued' ? T('đang chờ') : '-')),
        line(T('Chữ đầu tiên'), t.times.firstToken ? rel(t.times.firstToken) : null),
        line(T('Xong'), t.times.done ? rel(t.times.done) : null)),
      h('section', { class: 'block' }, h('h3', { class: 'block__title' }, T('Thông tin')),
        line(T('Kết nối'), providerName(t.providerId)),
        line(T('Model'), t.answeredModel || t.model || T('mặc định')),
        line(T('Ưu tiên'), t.priority === 'interactive' ? T('Người đang chờ') : T('Chạy nền')),
        line(T('Token vào / ra'), `${num(t.tokens.input)} / ${num(t.tokens.output)}`),
        line(T('Ký tự gửi đi'), num(t.charsSent)),
        line(T('Workflow'), t.origin.workflowId || null),
        line(T('Mã yêu cầu'), t.requestId),
        line(T('Mã phiên'), t.sessionId),
        line(T('Mã yêu cầu của hãng'), t.providerRequestId),
        line(T('Mã thoát CLI'), Number.isInteger(t.exitCode) ? String(t.exitCode) : null)),
      t.status === 'error' ? h('section', { class: 'block' }, h('h3', { class: 'block__title' }, T('Lỗi')),
        line(T('Mã'), t.errorCode),
        line(T('Lý do'), t.errorMessage),
        line(T('Lỗi gốc của hãng'), t.providerError),
        t.fallbackHint ? h('p', { class: 'note tone-warn' }, T('Deplao chuyển lượt này cho trợ lý dự phòng (nếu trợ lý có đặt).')) : null) : null,
      t.steps && t.steps.length ? h('section', { class: 'block' }, h('h3', { class: 'block__title' }, T('Các bước')),
        h('ol', { class: 'steps' }, t.steps.map(st => h('li', {}, h('span', { class: 'k-muted' }, `+${duration(st.at - t.times.received)} `), st.text)))) : null,
      contentBlock(T('Đã gửi cho AI'), t.content && t.content.sent),
      contentBlock(T('Câu trả lời'), t.content && t.content.answer),
      h('div', { class: 'block' }, K.button({
        label: T('Sao chép'), kind: 'secondary', onClick: async () => {
          const ok = await copyText(JSON.stringify(t, null, 2));
          toast(ok ? T('Đã sao chép') : T('Không sao chép được'), ok ? 'success' : 'error');
        },
      })));
  }

  async function openTurn(id, opts = {}) {
    let t;
    try { t = await call('turn', { id }); } catch (err) { toast(err.message, 'error'); return; }
    const body = turnBody(t);
    if (turnDrawer && turnDrawer.id === id) {
      const box = turnDrawer.ctl.panel.querySelector('.k-drawer-body');
      const scroll = opts.keepScroll && box ? box.scrollTop : 0;
      turnDrawer.ctl.setBody(body);
      if (scroll && box) box.scrollTop = scroll;
      return;
    }
    if (turnDrawer) turnDrawer.ctl.close();
    const entry = { id, ctl: null };
    entry.ctl = K.drawer({ title: T('Chi tiết lượt'), body, onClose: () => { if (turnDrawer === entry) turnDrawer = null; } });
    turnDrawer = entry;
  }

  // ── Cài đặt ──────────────────────────────────────────────────────────────

  VIEWS.settings = function settingsView() {
    const el = h('section', { class: 'settings' });
    let settings = null;
    let limitsById = {};
    let alive = true;
    let renderTry = () => {};

    /** Saves a patch; the row shows "Đã lưu". A failed save puts the old values back (reload) unless the control reverts itself. */
    const save = async (patch, block, rethrow) => {
      try {
        settings = (await call('saveSettings', { patch })).settings;
        if (block) block.saved();
      } catch (err) {
        if (rethrow) throw err;
        toast(err.message, 'error');
        await load();
      }
    };
    const saveCap = async (id, key, value, block) => {
      try {
        await call('saveLimits', { id, [key]: value });
        block.saved();
      } catch (err) {
        toast(err.message, 'error');
        await load();
      }
    };
    const cap = (id, key, title, block) => ({
      title, description: T('Số lượt tối đa, để trống nếu không giới hạn'),
      control: K.numberInput({
        value: limitsById[id][key] || null, min: 1, max: 100000, allowEmpty: true, placeholder: T('Không giới hạn'),
        onChange: v => saveCap(id, key, v == null ? 0 : v, block()),
      }),
    });

    const tryBox = () => {
      const box = h('div', { class: 'try' });
      let lastId = '';
      renderTry = () => {
        const ids = Object.keys(settings.connections).filter(id => settings.connections[id].enabled);
        if (!ids.length) {
          put(box, K.empty(T('Bật ít nhất một kết nối để thử.')));
          return;
        }
        if (!ids.includes(lastId)) lastId = ids[0];
        const result = h('div', { class: 'try__result', 'aria-live': 'polite' });
        const conn = K.select({ options: ids.map(id => ({ value: id, label: providerName(id) })), value: lastId, searchable: false, onChange: v => { lastId = v; } });
        const text = K.textarea({ rows: 3, counterLimit: 4000, placeholder: T('Gõ một câu để thử, ví dụ: Chào bạn, shop còn hàng không?'), spellcheck: true, onSubmit: () => send.click() });
        const textField = K.field(T('Câu hỏi'), text, { hint: T('Nhấn Ctrl+Enter để gửi.') });
        const send = K.button({
          label: T('Gửi'), kind: 'primary', onClick: async () => {
            const value = text.value.trim();
            if (!value) { textField.setError(T('Nhập câu hỏi để thử')); text.ctl.focus(); return; }
            if (text.isOver()) { textField.setError(T('Tối đa 4000 ký tự')); text.ctl.focus(); return; }
            textField.setError('');
            const { turnId } = await call('tryNow', { id: conn.value, text: value });
            put(result, h('div', { class: 'try__wait' }, h('span', { class: 'k-spin', 'aria-hidden': 'true' }), h('span', { class: 'k-muted' }, T('Đang chờ trả lời…'))));
            for (let i = 0; i < 200 && alive; i++) {
              await new Promise(r => setTimeout(r, 1000));
              if (!alive) return;
              const t = await call('turn', { id: turnId });
              if (t.status === 'done' || t.status === 'error') {
                put(result, t.status === 'done'
                  ? [h('div', { class: 'note tone-ok' }, T('Xong sau {{t}}', { t: duration((t.waitMs || 0) + (t.runMs || 0)) })),
                    h('pre', { class: 'pre' }, (t.content && t.content.answer) || T('(Câu trả lời không được lưu vì mức lưu nội dung là "Không lưu")'))]
                  : h('div', { class: 'note tone-bad' }, `${t.errorMessage || t.errorCode}`),
                  btn(T('Xem chi tiết'), async () => openTurn(turnId)));
                return;
              }
            }
          },
        });
        put(box, K.field(T('Kết nối'), conn), textField, h('div', { class: 'try__actions' }, send), result);
      };
      renderTry();
      return box;
    };

    /** Where one of the user's CLIs is, for when the app does not find it by itself. */
    const pathRow = (key, title) => {
      let saved = settings.advanced[key];
      let row = null;
      const commit = async v => {
        const value = v.trim();
        if (value === saved) return;
        saved = value;
        await save({ advanced: { [key]: value } }, row);
      };
      const input = K.input({ value: saved, placeholder: T('Để trống = tự tìm'), mono: true, onBlur: commit });
      const choose = K.button({
        label: T('Chọn'), kind: 'secondary', onClick: async () => {
          let r = null;
          try {
            const ui = window.deplao.ui;
            r = await (ui.pickFile ? ui.pickFile({ title }) : ui.pickFolder({ title }));
          } catch (err) { toast(err.message, 'error'); return; }
          if (r && r.path) { input.value = r.path; await commit(r.path); }
        },
      });
      row = K.settingsRow({ title, control: h('div', { class: 'pathctl' }, input, choose) });
      return row;
    };

    const load = async () => {
      const [res, lim] = await Promise.all([call('settings'), call('limits').catch(() => null)]);
      if (!alive) return;
      settings = res.settings;
      limitsById = {};
      for (const r of (lim && lim.connections) || []) limitsById[r.id] = r;
      const modelsOf = {};
      await Promise.all(PLAN_IDS.map(async id => {
        try { modelsOf[id] = (await call('models', { id })).models; } catch { modelsOf[id] = []; }
      }));
      if (!alive) return;

      const connBlock = id => {
        const c = settings.connections[id];
        const lim30 = limitsById[id] && limitsById[id].tokens30;
        const models = modelsOf[id] || [];
        let block = null;
        const me = () => block;
        let modelCtl;
        if (models.length) {
          const list = [{ value: '', label: T('Mặc định của kết nối') }, ...models.map(m => ({ value: m.value, label: m.label }))];
          if (c.model && !models.some(m => m.value === c.model)) list.push({ value: c.model, label: c.model });
          modelCtl = K.select({ options: list, value: c.model, onChange: v => save({ connections: { [id]: { model: v } } }, me()) });
        } else {
          modelCtl = K.input({
            value: c.model, placeholder: T('Mặc định của {{name}}', { name: providerName(id) }),
            onBlur: v => { const value = v.trim(); if (value !== c.model) { c.model = value; save({ connections: { [id]: { model: value } } }, me()); } },
          });
        }
        const subs = [{ title: T('Model mặc định'), control: modelCtl }];
        if (limitsById[id]) subs.push(cap(id, 'perHour', T('Trần mỗi giờ'), me), cap(id, 'perDay', T('Trần mỗi ngày'), me));
        if (id === 'chatgpt') {
          subs.push({
            title: T('Quản lý lượt dùng'), description: T('Xem và giới hạn lượt dùng của Deplao trong cài đặt ChatGPT'),
            control: K.button({ label: T('Quản lý lượt dùng'), kind: 'secondary', onClick: () => openUrl('https://chatgpt.com/settings/usage') }),
          });
        }
        if (id === 'antigravity') {
          subs.push({
            title: T('Nội dung gửi cho Google'),
            description: T('Khi "Enable Telemetry" đang bật, Google được dùng nội dung trò chuyện để cải thiện sản phẩm. Tắt trong ứng dụng Antigravity (Settings, Account) hoặc gõ /config trong agy.'),
            control: K.button({ label: T('Điều khoản'), kind: 'secondary', onClick: () => openUrl('https://antigravity.google/terms') }),
          });
        }
        block = K.settingsRow({
          title: providerName(id),
          description: lim30 ? T('30 ngày: {{turns}} lượt · {{inp}} token vào · {{out}} token ra', { turns: num(lim30.turns), inp: compact(lim30.tokensIn), out: compact(lim30.tokensOut) }) : null,
          control: K.switchControl({
            checked: c.enabled, label: providerName(id),
            onChange: async on => {
              await save({ connections: { [id]: { enabled: on } } }, block, true);
              c.enabled = on;
              for (const s of block.querySelectorAll(':scope > .k-settings-block')) s.hidden = !on;
              renderTry();
            },
          }),
          sub: subs,
        });
        for (const s of block.querySelectorAll(':scope > .k-settings-block')) s.hidden = !c.enabled;
        return block;
      };

      const levelRow = (() => {
        const hint = () => T((CONTENT_LEVELS.find(x => x[0] === settings.contentLevel) || CONTENT_LEVELS[0])[2]);
        const block = K.settingsRow({
          title: T('Mức lưu nội dung'), description: hint(),
          control: K.segmented(CONTENT_LEVELS.map(([v, label]) => [v, T(label)]), settings.contentLevel, async v => {
            await save({ contentLevel: v }, block);
            block.querySelector('.k-settings-desc').textContent = hint();
          }),
        });
        return block;
      })();
      const keepRow = (() => {
        const block = K.settingsRow({
          title: T('Giữ log'), description: T('Đang dùng {{size}}, tối đa 200 MB', { size: bytes(res.diskBytes) }),
          control: K.numberInput({ value: settings.retentionDays, min: 1, max: 90, unit: T('ngày'), onChange: v => save({ retentionDays: v }, block) }),
        });
        return block;
      })();
      const shareRow = (() => {
        const block = K.settingsRow({
          title: T('Cho nhân viên và phần mềm ngoài (API) dùng các kết nối này'),
          description: T('Gói ChatGPT, Claude là gói cá nhân của bạn: mọi lượt của người khác trừ vào hạn mức của bạn và hãng chỉ tính cho một người dùng bình thường. Chỉ bật khi bạn chắc chắn. Google Antigravity luôn chỉ dành cho bạn, theo điều khoản của Google.'),
          control: K.switchControl({ checked: settings.shareWithOthers, label: T('Dùng chung'), onChange: on => save({ shareWithOthers: on }, block, true) }),
        });
        return block;
      })();

      // Nâng cao: closed until opened.
      const advRows = [];
      for (const id of [...PLAN_IDS, 'gia-lap']) {
        const block = K.settingsRow({
          title: T('Số lượt song song: {{name}}', { name: providerName(id) }),
          control: K.numberInput({ value: settings.advanced.concurrency[id], min: 1, max: 8, onChange: v => save({ advanced: { concurrency: { [id]: v } } }, block) }),
        });
        advRows.push(block);
      }
      const pathRows = [pathRow('claudePath', T('Đường dẫn Claude Code')), pathRow('agyPath', T('Đường dẫn Antigravity CLI'))];
      const timeoutRow = (() => {
        const block = K.settingsRow({
          title: T('Thời hạn một lượt'),
          control: K.numberInput({ value: settings.advanced.runTimeoutSec, min: 30, max: 180, unit: T('giây'), onChange: v => save({ advanced: { runTimeoutSec: v } }, block) }),
        });
        return block;
      })();
      const simRow = (() => {
        const on = settings.connections['gia-lap'].enabled;
        let block = null;
        const errCtl = K.select({
          options: pairs(GIA_LAP_ERRORS), value: settings.advanced.giaLapError, searchable: false,
          onChange: v => save({ advanced: { giaLapError: v } }, block),
        });
        block = K.settingsRow({
          title: T('Bật nhà cung cấp Giả lập'), description: T('trả lời giả, không tốn lượt, để thử workflow và trang này'),
          control: K.switchControl({
            checked: on, label: T('Bật nhà cung cấp Giả lập'),
            onChange: async v => {
              await save({ connections: { 'gia-lap': { enabled: v } } }, block, true);
              for (const s of block.querySelectorAll(':scope > .k-settings-block')) s.hidden = !v;
              renderTry();
            },
          }),
          sub: [{ title: T('Giả lập lỗi'), control: errCtl }],
        });
        for (const s of block.querySelectorAll(':scope > .k-settings-block')) s.hidden = !on;
        return block;
      })();
      const wipeRow = K.settingsRow({
        title: T('Xoá toàn bộ log và lịch sử lượt'), description: T('Không lấy lại được.'),
        control: K.button({
          label: T('Xoá…'), kind: 'danger', onClick: async () => {
            const ok = await K.confirm({ title: T('Xoá toàn bộ log và lịch sử lượt AI?'), text: T('Không lấy lại được.'), okLabel: T('Xoá'), danger: true });
            if (!ok) return;
            await call('clearLogs', { kind: 'all' });
            toast(T('Đã xoá'), 'success');
          },
        }),
      });
      const advanced = K.settingsSection(T('Nâng cao'), [...advRows, ...pathRows, timeoutRow, simRow, wipeRow]);
      const advTitle = advanced.querySelector('.k-settings-title');
      const advBody = advanced.querySelector('.k-settings-body');
      advBody.hidden = true;
      const toggle = h('button', { type: 'button', class: 'adv-toggle', 'aria-expanded': 'false', onclick: () => {
        const open = toggle.getAttribute('aria-expanded') !== 'true';
        toggle.setAttribute('aria-expanded', String(open));
        advBody.hidden = !open;
      } }, T('Nâng cao'), K.icon('chevron'));
      advTitle.replaceChildren(toggle);

      const note = h('div', { class: 'settings__note' },
        h('p', { class: 'k-hint' }, T('Trần bạn tự đặt cho từng kết nối. Chạm trần thì việc chạy nền dừng trước, việc người đang chờ vẫn chạy. 0 là không giới hạn.')),
        h('p', { class: 'k-hint' }, T('Tắt một kết nối thì trợ lý dùng nó báo lỗi và Deplao chuyển sang trợ lý dự phòng (nếu có).')));

      put(el,
        K.settingsSection(T('Kết nối'), [...PLAN_IDS.map(connBlock), note]),
        K.settingsSection(T('Lưu nội dung'), [levelRow, keepRow]),
        K.settingsSection(T('Dùng chung'), [shareRow]),
        K.settingsSection(T('Thử nhanh'), [tryBox()]),
        advanced);
    };

    put(el, skelCard(['30%', '80%', '60%']), skelCard(['30%', '80%', '60%']), skelCard(['30%', '80%']));
    load().catch(err => put(el, fail(err, load)));
    return { el, dispose() { alive = false; } };
  };

  // ── Start ────────────────────────────────────────────────────────────────

  async function start() {
    put(app, h('div', { class: 'main' }, skelCard(['40%', '70%', '90%']), skelCard(['30%', '80%'])));
    await window.AI.loadLanguage();
    try {
      const overview = await call('overview');
      state.cursor = overview.cursor;
      for (const c of overview.connections) state.names[c.id] = c.name;
    } catch (err) {
      put(app, h('div', { class: 'main' }, h('div', { class: 'k-card' }, fail(err, () => start()))));
      return;
    }
    let tab = storageGet(TAB_KEY);
    if (OLD_TABS[tab]) {
      if (tab === 'logs') storageSet(ACTIVITY_TAB_KEY, 'logs');
      tab = OLD_TABS[tab];
    }
    state.tab = TAB_IDS.includes(tab) ? tab : 'overview';
    shell = buildShell();
    show(state.tab);
    poller(() => pollFeed(), 1000);
  }

  start();
})();
