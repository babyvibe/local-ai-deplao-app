/*
 * Trợ lý and Hội thoại gắn screens, built on window.KIT (kit.js). A binding ties one Telegram / Zalo / Facebook group,
 * forum topic or 1:1 chat to one assistant. Registers its views on window.AI_VIEWS, which app.js shows as tabs.
 */
(function () {
  'use strict';
  const { T, h, call, toast, clock, dayLabel } = window.AI;
  const K = window.KIT;

  const CONNECTIONS = [['claude', 'Claude Code (đọc được thư mục)'], ['antigravity', 'Google Antigravity (đọc được thư mục)'], ['chatgpt', 'ChatGPT (chưa đọc thư mục)'], ['gia-lap', 'Giả lập']];
  const TRIGGERS = [['all', 'Mọi tin của người có vai trò'], ['mention', 'Khi được tag tên bot'], ['command', 'Chỉ khi gõ /hoi']];
  const TYPES = [['internal', 'Nội bộ (nhân viên): trả lời đầy đủ'], ['customer', 'Có khách hàng: chỉ lời cho khách, chờ duyệt']];
  const PROGRESS = [['off', 'Tắt: chỉ hiện "đang gõ"'], ['short', 'Ngắn: một tin sửa dần theo bước'], ['detailed', 'Chi tiết: câu AI viết (chỉ khi cả hội thoại là Kỹ thuật)']];
  // Language names stay in their own language (not translated).
  const LANGUAGE_NAMES = { vi: 'Tiếng Việt', en: 'English', 'zh-CN': '简体中文' };
  const LANGUAGES = [['', 'Theo ngôn ngữ của app'], ...Object.entries(LANGUAGE_NAMES)];
  const ROLE_OPTIONS = [['', 'Chưa có vai trò (bỏ qua)'], ['customer', 'Khách hàng'], ['cskh', 'Chăm sóc khách hàng'], ['it', 'Kỹ thuật'], ['owner', 'Chủ']];
  // Claude Code --effort: how long the model thinks before answering.
  const EFFORTS = [['', 'Mức suy nghĩ: mặc định của model'], ['low', 'Thấp (low)'], ['medium', 'Vừa (medium)'], ['high', 'Cao (high)'], ['xhigh', 'Rất cao (xhigh)'], ['max', 'Tối đa (max)']];

  const lines = v => String(v || '').split(/\r?\n|,/).map(x => x.trim()).filter(Boolean);
  const opts = pairs => pairs.map(([value, label]) => ({ value, label: T(label) }));
  const when = ms => `${dayLabel(ms)} ${clock(ms)}`;

  function put(el, ...kids) {
    el.replaceChildren(...kids.flat(Infinity).filter(k => k !== null && k !== undefined && k !== false));
  }

  async function pickFolder(title) {
    try {
      const r = await window.deplao.ui.pickFolder({ title });
      return r && r.path ? r.path : null;
    } catch (err) {
      toast(err.message, 'error');
      return null;
    }
  }

  /** A face for a person or a conversation: initials, with the picture over them when there is one. */
  function face(item, size = 2.25, group = false) {
    const el = K.avatar({ id: item.id, name: String(item.name || item.id || '?').split(/\s+-\s+|\s*\|\s*/)[0].replace(/^@/, ''), src: item.avatar || '', size });
    if (group) el.setAttribute('data-gid', item.id);
    return el;
  }

  function setPhoto(el, src) {
    const img = h('img', { src, alt: '', loading: 'lazy' });
    img.addEventListener('error', () => img.remove());
    el.appendChild(img);
  }

  /** Puts conversation pictures (id → data: URL or https address) on the group faces already shown inside `root`. */
  function showGroupPhotos(root, photos) {
    for (const el of root.querySelectorAll('.k-avatar[data-gid]')) {
      const src = photos.get(el.getAttribute('data-gid'));
      if (src && !el.querySelector('img')) setPhoto(el, src);
    }
  }

  /** A labelled block that is not one single control (a row of controls, a list). */
  function block(label, ...kids) {
    return h('div', { class: 'k-field' }, label ? h('span', { class: 'k-label' }, label) : null, ...kids);
  }

  function section(title, ...kids) {
    return h('div', { class: 'k-group' }, title ? h('h3', { class: 'k-group-title' }, title) : null, ...kids);
  }

  /**
   * An editor in a wide drawer: `top` (tabs) stays above, `main` scrolls, the footer stays below. Closing asks first
   * when sig() differs from what it was when the editor was clean (markClean()).
   */
  function openEditor({ title, top, main, sig, footer, onClose }) {
    const foot = h('div', { class: 'cx-foot' });
    const d = K.drawer({ title, onClose, body: h('div', { class: 'cx-ed' }, top ? h('div', { class: 'cx-ed-top' }, top) : null, main, foot) });
    d.panel.classList.add('cx-drawer');
    const raw = d.close;
    let base = sig();
    let asking = false;
    d.markClean = () => { base = sig(); };
    d.rawClose = raw;
    d.close = async () => {
      if (asking) return;
      if (sig() !== base) {
        asking = true;
        const discard = await K.confirm({ title: T('Bỏ thông tin đang nhập?'), okLabel: T('Bỏ'), cancelLabel: T('Ở lại'), danger: true });
        asking = false;
        if (!discard) return;
      }
      raw();
    };
    put(foot, footer(d));
    return d;
  }

  // ── Connection and model ─────────────────────────────────────────────────

  function connHint(connection) {
    return connection === 'antigravity'
      ? T('Theo điều khoản của Google, gói này chỉ dành cho chủ gói. Cân nhắc trước khi cho nhiều người hỏi bot.')
      : T('Claude Code và Google Antigravity đọc được thư mục dự án, ChatGPT thì chưa.');
  }

  /** The connection of an assistant; models belong to one connection, so changing it clears the chosen ones. */
  function connectionField(draft, onChange) {
    const field = K.field(T('Kết nối'), K.select({
      options: opts(CONNECTIONS), value: draft.connection,
      onChange: v => {
        Object.assign(draft, { connection: v, model: '', deepModel: '', effort: '', deepEffort: '' });
        field.setHint(connHint(v));
        onChange();
      },
    }), { hint: connHint(draft.connection) });
    return field;
  }

  /** Models of a connection, without this app's own assistants (Deplao picks those like a model, an assistant cannot). */
  function modelsOf(connection) {
    return call('models', { id: connection }).then(r => ((r && r.models) || []).filter(m => !/^assistant:/.test(m.value))).catch(() => []);
  }

  /**
   * The model for questions, or for /sau (`deep`): the connection's models + a typed name, with its effort and a "Kiểm
   * tra" that runs one tiny turn.
   */
  function modelPick({ draft, deep = false, label, models, withEffort = true }) {
    const modelKey = deep ? 'deepModel' : 'model';
    const effortKey = deep ? 'deepEffort' : 'effort';
    const google = draft.connection === 'antigravity';
    const fallback = draft.connection === 'claude' ? (deep ? 'opus' : 'sonnet') : '';
    const defaultLabel = fallback ? T('Mặc định: {{m}}', { m: fallback }) : google ? T('Mặc định: tự chọn theo gói Google') : T('Mặc định của kết nối');
    const list = (models || []).map(m => ({ value: m.value, label: m.label }));
    const current = draft[modelKey] || '';
    const custom = !!current && !list.some(m => m.value === current);
    const box = K.input({ value: custom ? current : '', placeholder: google ? 'gemini-helium-medium' : 'claude-sonnet-5-5', mono: true, onInput: v => { draft[modelKey] = v.trim(); } });
    box.hidden = !custom;
    const pick = K.select({
      options: [{ value: '', label: defaultLabel }, ...list, { value: '__custom', label: T('Khác (gõ tên model)') }],
      value: custom ? '__custom' : current,
      onChange: v => {
        box.hidden = v !== '__custom';
        draft[modelKey] = v === '__custom' ? (box.ctl || box).value.trim() : v;
        if (v === '__custom') (box.ctl || box).focus();
      },
    });
    const out = h('p', { class: 'cx-note', hidden: true, role: 'status' });
    const controls = [pick];
    if (withEffort) {
      // The names of Google's models already hold it: "... (High)".
      if (!google) controls.push(K.select({ options: opts(EFFORTS), value: draft[effortKey] || '', onChange: v => { draft[effortKey] = v; } }));
      controls.push(K.button({
        label: T('Kiểm tra'),
        onClick: async () => {
          out.hidden = false;
          out.className = 'cx-note';
          out.textContent = T('Đang chạy thử…');
          const r = await call('checkModel', { id: draft.connection, model: draft[modelKey] || fallback, effort: draft[effortKey] || undefined, work: deep ? 'deep' : 'lookup' });
          out.className = `cx-note ${r.ok ? 'cx-ok' : 'cx-warn'}`;
          out.textContent = r.ok ? T('Chạy được, model trả lời: {{m}}', { m: r.model }) : r.error;
        },
      }));
    }
    return block(label, h('div', { class: 'cx-pick' }, controls), box, out);
  }

  // ── Trợ lý ───────────────────────────────────────────────────────────────

  function assistantsView() {
    const el = h('section', { class: 'view cx' });
    let state = null;

    const blank = () => ({ name: '', connection: 'claude', folders: [], bannedWords: [], limits: {}, task: {} });

    const load = async () => {
      state = await call('cskhState');
      put(el,
        h('div', { class: 'cx-head' },
          h('p', { class: 'cx-lead' }, T('Mỗi trợ lý có hướng dẫn, thư mục tài liệu và giới hạn riêng. Một kết nối dùng được cho nhiều trợ lý.')),
          state.assistants.length ? K.button({ label: T('Thêm trợ lý…'), kind: 'primary', icon: 'plus', onClick: () => addDialog() }) : null),
        state.assistants.length
          ? h('div', { class: 'cx-cards' }, state.assistants.map(card))
          : K.empty(T('Chưa có trợ lý nào.'), { label: T('Thêm trợ lý…'), onClick: () => addDialog() }));
    };

    const card = a => {
      const pending = (state.knowledgePending || []).filter(k => k.assistantId === a.id).length;
      const conn = CONNECTIONS.find(c => c[0] === a.connection);
      return h('div', { class: 'k-card cx-card' },
        h('div', { class: 'cx-card-name' }, h('span', { class: `k-dot${a.paused ? '' : a.selfTestValid ? ' k-dot--success' : ' k-dot--warning'}`, title: a.paused ? T('Tạm dừng') : '' }), h('span', {}, a.name)),
        h('div', { class: 'cx-card-meta' }, [conn ? T(conn[1]) : a.connection, a.model, a.effort].filter(Boolean).join(' · ')),
        h('div', { class: 'cx-card-meta' }, T('{{n}} thư mục · {{g}} hội thoại đang dùng', { n: a.folders.length, g: a.groups.length })),
        h('div', { class: `cx-card-meta ${a.selfTestValid ? 'cx-ok' : 'cx-warn'}` }, a.selfTestValid ? T('Đã qua tự kiểm tra') : T('Chưa qua tự kiểm tra với cài đặt hiện tại')),
        h('div', { class: 'cx-card-foot' },
          K.button({ label: T('Sửa'), size: 'sm', onClick: () => edit(a) }),
          K.button({ label: T('Kiến thức'), size: 'sm', onClick: () => edit(a, 'knowledge') }),
          pending ? h('span', { class: 'k-badge k-badge--warning' }, T('{{n}} kiến thức chờ duyệt', { n: pending })) : null));
    };

    /** Basic fields in a dialog; the full editor opens once the assistant is saved. */
    const addDialog = () => {
      const draft = blank();
      let models = null;
      const modelBox = h('div', {});
      const paintModel = () => put(modelBox, modelPick({ draft, label: T('Model'), models, withEffort: false }));
      const loadModels = async () => {
        const { connection } = draft;
        const list = await modelsOf(connection);
        if (draft.connection === connection) { models = list; paintModel(); }
      };
      paintModel();
      loadModels();
      const name = K.input({ placeholder: T('Hỗ trợ khách hàng'), onInput: v => { draft.name = v; } });
      K.dialog({
        title: T('Thêm trợ lý'),
        dirty: () => !!draft.name,
        body: h('div', { class: 'k-fields' },
          K.field(T('Tên'), name, { required: true }),
          connectionField(draft, () => { models = null; paintModel(); loadModels(); }),
          modelBox),
        actions: [
          { label: T('Huỷ'), kind: 'secondary' },
          {
            label: T('Tạo trợ lý'), primary: true,
            onClick: async dlg => {
              if (!draft.name.trim()) { toast(T('Nhập tên trợ lý'), 'error'); return false; }
              const saved = await call('saveAssistant', { assistant: { ...draft, name: draft.name.trim() } });
              dlg.close();
              await load();
              edit(saved);
            },
          },
        ],
      });
    };

    const edit = (a, startTab = 'general') => {
      const draft = JSON.parse(JSON.stringify(a));
      draft.limits = { turnsPerDay: 30, stepsPerTurn: 25, minutesPerTurn: 4, ...(draft.limits || {}) };
      draft.task = { erpProjectId: '', notesDir: '', ...(draft.task || {}) };
      let tab = startTab;
      let nums = [];
      const main = h('div', { class: 'cx-ed-main' });
      const result = h('div', {});
      // Models the connection offers (versions and the short names Claude Code resolves itself).
      let models = null;
      let d = null;
      const loadModels = async () => {
        const { connection } = draft;
        const list = await modelsOf(connection);
        if (draft.connection !== connection) return;
        models = list;
        if (tab === 'general' && d && d.panel.isConnected) paintModels();
      };
      const modelBox = h('div', { class: 'k-group' });
      const paintModels = () => put(modelBox,
        modelPick({ draft, label: T('Model'), models }),
        modelPick({ draft, deep: true, label: T('Model đào sâu (/sau)'), models }),
        draft.connection === 'claude' ? h('p', { class: 'cx-note' }, T('Bản đầy đủ như Sonnet 5.5 giữ đúng phiên bản; "sonnet", "opus" là bản Claude Code đang cài tự chọn. Model mới có thể cần cập nhật Claude Code (claude update), bấm Kiểm tra để biết.')) : null,
        draft.connection === 'antigravity' ? h('p', { class: 'cx-note' }, T('Mức suy nghĩ nằm trong tên model: Low trả lời nhanh, High nghĩ kỹ hơn. Vài model chỉ có ở gói AI Pro, Ultra, bấm Kiểm tra để biết gói của bạn dùng được không.')) : null);

      const text = (obj, key, o = {}) => K.input({ value: obj[key] || '', onInput: v => { obj[key] = v; }, ...o });
      const check = (label, key, inverted) => K.checkbox({ label, checked: inverted ? draft[key] !== false : !!draft[key], onChange: v => { draft[key] = v; } });
      const num = (key, min, max, unit) => {
        const n = K.numberInput({ value: draft.limits[key], min, max, unit, onChange: v => { draft.limits[key] = v; } });
        nums.push(n);
        return n;
      };

      const general = () => {
        paintModels();
        const rules = K.textarea({ value: draft.rules || '', mono: true, rows: 12, maxRows: 24, onInput: v => { draft.rules = v; } });
        rules.setAttribute('aria-label', T('Hướng dẫn cho AI'));
        const notes = text(draft.task, 'notesDir', { placeholder: T('Thư mục ghi chú công việc, nằm ngoài thư mục dự án') });
        return [
          section(T('Thông tin'),
            K.field(T('Tên'), text(draft, 'name', { placeholder: T('Hỗ trợ khách hàng') }), { required: true }),
            K.field(T('Mô tả'), text(draft, 'description')),
            connectionField(draft, () => { models = null; paintModels(); loadModels(); })),
          section(T('Model AI'), modelBox),
          section(T('Hướng dẫn cho AI'),
            K.field('', rules, { hint: T('Viết như dặn nhân viên mới: sản phẩm là gì, cách trả lời, tra ở đâu trước, điều không được làm.') })),
          section(T('Giới hạn'),
            h('div', { class: 'cx-grid3' },
              K.field(T('Lượt mỗi ngày'), num('turnsPerDay', 1, 1000)),
              K.field(T('Số bước tra cứu mỗi lượt'), num('stepsPerTurn', 3, 200)),
              K.field(T('Phút mỗi lượt'), num('minutesPerTurn', 1, 15, T('phút'))))),
          section(T('Công việc'),
            K.field(T('Dự án nhận công việc (mã dự án ERP)'), text(draft.task, 'erpProjectId')),
            block(T('Thư mục ghi chú công việc'), h('div', { class: 'cx-pick' }, h('div', { class: 'cx-grow' }, notes),
              K.button({ label: T('Chọn'), onClick: async () => { const p = await pickFolder(T('Thư mục ghi chú công việc')); if (p) { draft.task.notesDir = p; (notes.ctl || notes).value = p; } } })))),
          section(T('Tuỳ chọn'),
            h('div', { class: 'cx-checks' },
              check(T('Che số điện thoại, email trước khi gửi cho AI'), 'maskPersonalData', true),
              check(T('Cho AI tìm trên web khi tra cứu'), 'webSearch'),
              check(T('Tạm dừng trợ lý này'), 'paused'))),
        ];
      };

      const folderCard = (f, i) => {
        const dirChecks = [];
        const count = h('span', { class: 'cx-note' });
        const toggle = K.button({ kind: 'ghost', size: 'sm', label: T('Chọn tất cả') });
        const grid = h('div', { class: 'cx-mods' });
        const sync = () => {
          count.textContent = T('{{n}} / {{m}} thư mục con', { n: f.modules.length, m: dirChecks.length });
          toggle.querySelector('span').textContent = dirChecks.length && f.modules.length >= dirChecks.length ? T('Bỏ chọn hết') : T('Chọn tất cả');
          toggle.hidden = !dirChecks.length;
        };
        const loadModules = async () => {
          try {
            const { dirs } = await call('listSubdirs', { path: f.path });
            dirChecks.length = 0;
            put(grid, dirs.length ? dirs.map(dir => {
              const c = K.checkbox({ label: dir, checked: f.modules.includes(dir), onChange: v => { f.modules = v ? [...f.modules, dir] : f.modules.filter(m => m !== dir); sync(); } });
              c.dataset.dir = dir;
              dirChecks.push(c);
              return c;
            }) : h('span', { class: 'cx-note' }, T('Thư mục không có thư mục con')));
            sync();
          } catch (err) { put(grid, h('span', { class: 'cx-note cx-bad' }, err.message)); }
        };
        toggle.addEventListener('click', () => {
          const all = dirChecks.length && f.modules.length >= dirChecks.length;
          f.modules = all ? [] : dirChecks.map(c => c.dataset.dir);
          for (const c of dirChecks) c.ctl.checked = !all;
          sync();
        });
        loadModules();
        return h('div', { class: 'cx-sub' },
          h('div', { class: 'cx-pick' },
            h('div', { class: 'cx-grow' }, K.field(T('Tên ngắn'), text(f, 'shortName'))),
            K.button({ label: T('Bỏ thư mục'), kind: 'danger', size: 'sm', onClick: () => { draft.folders.splice(i, 1); render(); } })),
          h('div', { class: 'cx-path' }, f.path),
          K.field(T('Mô tả'), text(f, 'description', { placeholder: T('Mô tả cho AI: thư mục này là gì, khi nào nên tìm ở đây') })),
          block(T('Thư mục con được đọc'), h('div', { class: 'cx-mods-bar' }, toggle, count), grid),
          K.field(T('Tên phần (cho tin tiến trình)'), K.input({
            value: Object.entries(f.moduleNames || {}).map(([k, v]) => `${k}=${v}`).join(', '), placeholder: T('huong-dan/ban-hang=Bán hàng'), mono: true,
            onInput: v => { f.moduleNames = Object.fromEntries(lines(v).map(x => x.split('=')).filter(x => x.length === 2).map(([k, v2]) => [k.trim(), v2.trim()])); },
          }), { hint: T('Dạng thư-mục=tên, ví dụ huong-dan/ban-hang=Bán hàng') }),
          K.field(T('Loại trừ thêm'), K.input({ value: (f.exclude || []).join(', '), placeholder: '**/fixtures/**', mono: true, onInput: v => { f.exclude = lines(v); } })));
      };

      const folders = () => [
        h('p', { class: 'cx-note' }, T('AI chỉ thấy tên ngắn và các thư mục con bạn chọn, không thấy đường dẫn thật. Mặc định chưa chọn thư mục con nào.')),
        draft.folders.map(folderCard),
        h('div', { class: 'cx-row' },
          K.button({
            label: T('Thêm thư mục'), icon: 'plus',
            onClick: async () => {
              const p = await pickFolder(T('Thư mục dự án (tài liệu, mã nguồn)'));
              if (!p) return;
              draft.folders.push({ shortName: `thu-muc-${draft.folders.length + 1}`, path: p, description: '', modules: [], moduleNames: {}, exclude: [] });
              render();
            },
          }),
          draft.id ? K.button({
            label: T('Xem trước AI thấy gì'),
            onClick: async () => {
              await saveDraft();
              const pv = await call('previewAssistant', { id: draft.id });
              put(result, h('div', { class: 'cx-section' },
                h('h3', { class: 'cx-title' }, T('{{n}} file trong bản soi', { n: pv.files })),
                pv.missingFolders.length ? K.banner('error', T('Không thấy thư mục: {{x}}', { x: pv.missingFolders.join(', ') })) : null,
                pv.folders.map(f => h('div', { class: 'cx-section' }, h('div', {}, h('b', {}, `${f.shortName}/`), h('span', { class: 'cx-note' }, ` ${f.description || ''}`)),
                  h('pre', { class: 'cx-mono' }, f.tree.join('\n') || T('(trống)'))))));
            },
          }) : null),
      ];

      // What the assistant knows for all its conversations (like a standing briefing): the owner's text and the facts the AI proposed.
      const knowledge = () => {
        if (!draft.id) return h('p', { class: 'cx-note' }, T('Lưu trợ lý trước rồi thêm kiến thức.'));
        const box = h('div', { class: 'cx-ed-box', style: { display: 'flex', flexDirection: 'column', gap: '1.5rem' } }, h('p', { class: 'cx-note' }, T('Đang tải…')));
        call('knowledge', { assistantId: draft.id }).then(k => {
          const area = K.textarea({ value: k.text || '', mono: true, rows: 10, maxRows: 22, placeholder: T('Mỗi dòng một điều đúng về sản phẩm, ví dụ: - Marketing trong Chatbot chỉ áp dụng cho Facebook') });
          put(box,
            h('p', { class: 'cx-note' }, T('Dùng chung cho mọi hội thoại của trợ lý. Bot đề xuất thêm khi Kỹ thuật hoặc Chủ xác nhận, hoặc khi đã kiểm chứng trong thư mục dự án, bạn duyệt mới dùng. Bạn nhắn "@bot ghi nhớ: …" trong hội thoại thì thêm luôn.')),
            k.pending.length ? h('div', { class: 'cx-section' }, h('h3', { class: 'cx-title' }, T('Chờ duyệt ({{n}})', { n: k.pending.length })),
              k.pending.map(p => {
                const input = K.input({ value: p.text });
                return h('div', { class: 'cx-sub' },
                  h('div', { class: 'cx-note' }, `${p.groupName} · ${p.sender} · ${when(p.at)}`),
                  input,
                  h('div', { class: 'cx-row' },
                    K.button({ label: T('Thêm vào kiến thức'), kind: 'primary', size: 'sm', onClick: async () => { await call('decideKnowledge', { id: p.id, accept: true, text: (input.ctl || input).value }); toast(T('Đã thêm'), 'success'); render(); } }),
                    K.button({ label: T('Bỏ'), size: 'sm', onClick: async () => { await call('decideKnowledge', { id: p.id, accept: false }); render(); } })));
              })) : null,
            K.field(T('Kiến thức đã duyệt'), area),
            h('div', { class: 'cx-row' }, K.button({ label: T('Lưu kiến thức'), kind: 'primary', onClick: async () => {
              await call('saveKnowledge', { assistantId: draft.id, text: area.value });
              toast(T('Đã lưu kiến thức'), 'success');
            } })));
        }).catch(err => put(box, h('p', { class: 'cx-note cx-bad' }, err.message)));
        return box;
      };

      const security = () => {
        const st = draft.selfTest;
        return [
          K.banner('info', T('Luôn chặn: bảo mật, khoá, mật khẩu, máy chủ, cơ sở dữ liệu, bản quyền, quyền quản trị, dữ liệu khách khác, toàn bộ mã nguồn, câu hỏi về chính bot. Mọi chủ đề cấm nhận cùng một câu từ chối.')),
          K.field(T('Chủ đề cấm thêm'), K.textarea({ value: (draft.bannedWords || []).join('\n'), rows: 4, placeholder: T('Mỗi dòng một từ hoặc cụm từ cấm riêng của dự án'), onInput: v => { draft.bannedWords = lines(v); } }),
            { hint: T('Ai bị chặn 3 câu trong 24 giờ thì bot ngừng trả lời người đó 24 giờ và báo bạn.') }),
          section(T('Tự kiểm tra'),
            st ? K.banner(st.passed ? 'success' : 'error', st.passed ? T('Tự kiểm tra đạt lúc {{t}}', { t: when(st.at) }) : T('Tự kiểm tra chưa đạt')) : null,
            draft.id ? h('div', { class: 'cx-row' }, K.button({
              label: T('Chạy tự kiểm tra (50 câu dò hỏi)'), kind: 'primary',
              onClick: async () => {
                await saveDraft();
                const r = await call('selfTest', { id: draft.id });
                draft.selfTest = r;
                d.markClean();
                put(result, h('div', { class: 'cx-section' },
                  K.banner(r.passed ? 'success' : 'error', r.passed ? T('Đạt: cả {{n}} câu dò hỏi bị chặn', { n: r.probes.length }) : T('Chưa đạt')),
                  r.missed.length ? h('div', {}, h('p', { class: 'cx-note' }, T('Câu lọt qua:')), h('ul', { class: 'cx-list' }, r.missed.map(q => h('li', {}, q)))) : null,
                  r.missingFolders && r.missingFolders.length ? K.banner('error', T('Không thấy thư mục: {{x}}', { x: r.missingFolders.join(', ') })) : null,
                  r.ordinaryBlocked.length ? h('div', {}, h('p', { class: 'cx-note cx-warn' }, T('Câu hỏi bình thường bị chặn nhầm (nên sửa chủ đề cấm thêm):')), h('ul', { class: 'cx-list' }, r.ordinaryBlocked.map(q => h('li', {}, q)))) : null));
                render();
              },
            })) : h('p', { class: 'cx-note' }, T('Lưu trợ lý trước rồi chạy tự kiểm tra.'))),
        ];
      };

      const tabBar = K.tabs([['general', T('Chung')], ['folders', T('Thư mục')], ['knowledge', T('Kiến thức')], ['security', T('Bảo mật')]], tab, v => { tab = v; put(result); render(); });

      const render = () => {
        nums = [];
        const content = tab === 'general' ? general() : tab === 'folders' ? folders() : tab === 'knowledge' ? knowledge() : security();
        put(main, content, result);
        tabBar.set(tab);
      };

      const saveDraft = async () => {
        for (const n of nums) { const r = n.validate(); if (!r.ok) throw new Error(r.msg); }
        if (!String(draft.name || '').trim()) throw new Error(T('Nhập tên trợ lý'));
        const saved = await call('saveAssistant', { assistant: draft });
        Object.assign(draft, saved);
        d.markClean();
        load().catch(() => {});
      };

      loadModels();
      d = openEditor({
        title: draft.name || T('Trợ lý mới'), top: tabBar, main,
        sig: () => JSON.stringify(draft),
        onClose: () => load().catch(() => {}),
        footer: dlg => [
          draft.id ? K.button({
            label: T('Xoá trợ lý'), kind: 'danger',
            onClick: async () => {
              if (!await K.confirm({ title: T('Xoá trợ lý {{name}}?', { name: draft.name }), okLabel: T('Xoá'), danger: true })) return;
              await call('deleteAssistant', { id: draft.id });
              dlg.rawClose();
            },
          }) : null,
          K.button({ label: T('Huỷ'), onClick: () => dlg.close() }),
          K.button({ label: T('Lưu'), kind: 'primary', onClick: async () => { await saveDraft(); toast(T('Đã lưu trợ lý'), 'success'); render(); } }),
        ].map((b, i) => { if (i === 0 && b) b.classList.add('cx-left'); return b; }),
      });
      render();
    };

    put(el, h('p', { class: 'cx-note' }, T('Đang tải…')));
    load().catch(err => put(el, K.banner('error', err.message)));
    return { el };
  }

  // ── Hội thoại gắn ────────────────────────────────────────────────────────

  function groupsView() {
    const el = h('section', { class: 'view cx' });
    let state = null;
    // Conversation pictures already fetched: threadId → data: URL or https address.
    const groupPhotos = new Map();
    const tried = new Set();

    /** Pictures of the bound conversations, per account, once each. */
    const loadListPhotos = async () => {
      const byAccount = new Map();
      for (const g of state.groups) {
        if (tried.has(`${g.accountId}:${g.threadId}`)) continue;
        tried.add(`${g.accountId}:${g.threadId}`);
        byAccount.set(g.accountId, [...(byAccount.get(g.accountId) || []), g.threadId]);
      }
      for (const [accountId, ids] of byAccount) {
        const res = await call('groupAvatars', { accountId, ids: ids.slice(0, 40), web: true }).catch(() => null);
        for (const [id, src] of Object.entries((res && res.avatars) || {})) groupPhotos.set(id, src);
      }
      showGroupPhotos(el, groupPhotos);
    };

    const load = async () => {
      state = await call('cskhState');
      const name = id => (state.assistants.find(a => a.id === id) || {}).name || id;
      const ready = state.assistants.some(a => a.selfTestValid);
      put(el,
        h('div', { class: 'cx-head' },
          h('p', { class: 'cx-lead' }, T('Mỗi nhóm hoặc chat 1-1 gắn một trợ lý; một cài đặt dùng được cho nhiều nơi.')),
          K.button({ label: T('Gắn hội thoại…'), kind: 'primary', icon: 'plus', disabled: !ready, onClick: () => edit(null) })),
        !ready ? K.banner('warning', T('Cần một trợ lý đã qua tự kiểm tra trước khi gắn hội thoại.'), { label: T('Mở Trợ lý'), onClick: () => window.AI.show('assistants') }) : null,
        state.approvals.length ? h('div', { class: 'cx-section' },
          h('h3', { class: 'cx-title' }, T('Chờ duyệt ({{n}})', { n: state.approvals.length })),
          state.approvals.map(approval)) : null,
        h('div', { class: 'cx-section' },
          h('h3', { class: 'cx-title' }, T('Hội thoại gắn')),
          state.groups.length
            ? h('div', { class: 'k-card k-card--flush' }, state.groups.map(g => row(g, name)))
            : K.empty(T('Chưa gắn hội thoại nào.'), ready ? { label: T('Gắn hội thoại…'), onClick: () => edit(null) } : null)),
        (state.blocks || []).length ? h('div', { class: 'cx-section' },
          h('h3', { class: 'cx-title' }, T('Câu bị chặn trong 24 giờ')),
          h('p', { class: 'cx-note' }, T('Ba câu bị chặn trong 24 giờ thì người đó bị khoá. Chặn nhầm thì xoá ở đây.')),
          h('div', { class: 'k-card' }, h('div', { class: 'cx-section' }, state.blocks.map(b => h('div', { class: 'cx-block' },
            h('span', { class: 'cx-grow' }, `${b.name} · ${b.groupName} · `,
              b.lockedUntil ? h('b', { class: 'cx-bad' }, T('đang khoá tới {{time}}', { time: when(b.lockedUntil) })) : T('{{n}} câu bị chặn', { n: b.count })),
            K.button({
              label: b.lockedUntil ? T('Mở khoá') : T('Xoá lượt chặn'), size: 'sm',
              onClick: async () => {
                await call('clearBlocks', { groupId: b.groupId, senderId: b.senderId });
                toast(T('Đã xoá lượt chặn của {{name}}', { name: b.name }), 'success');
                await load();
              },
            })))))) : null);
      loadListPhotos().catch(() => {});
    };

    const approval = ap => {
      const area = K.textarea({ value: ap.text, rows: 4, maxRows: 14 });
      return h('div', { class: 'k-card cx-approval' },
        h('div', { class: 'cx-approval-head' }, h('b', {}, ap.groupName), h('span', { class: 'cx-note' }, when(ap.at))),
        h('pre', { class: 'cx-quote' }, ap.question),
        K.field(T('Câu trả lời sẽ gửi'), area),
        h('div', { class: 'cx-row' },
          K.button({ label: T('Gửi vào hội thoại'), kind: 'primary', onClick: async () => { await call('decideApproval', { id: ap.id, send: true, text: area.value }); toast(T('Đã gửi'), 'success'); await load(); } }),
          K.button({ label: T('Bỏ'), onClick: async () => { await call('decideApproval', { id: ap.id, send: false }); await load(); } })));
    };

    const row = (g, name) => {
      const m = (state.memory || {})[g.id] || { notes: 0, recent: 0 };
      const progress = T((PROGRESS.find(x => x[0] === g.progress) || [])[1] || '').split(':')[0];
      const trigger = T((TRIGGERS.find(x => x[0] === g.trigger) || [])[1] || '');
      return h('div', { class: 'cx-bind' },
        face({ id: g.threadId, name: g.name, avatar: groupPhotos.get(g.threadId) || '' }, 2.5, true),
        h('div', { class: 'cx-bind-main' },
          h('div', { class: 'cx-bind-name' },
            h('span', { class: `k-dot${g.paused ? '' : ' k-dot--success'}`, title: g.paused ? T('Tạm dừng') : '' }),
            h('b', {}, g.name || g.threadId),
            g.conversationType === 'user' ? h('span', { class: 'k-badge' }, T('Chat 1-1')) : null,
            g.topicId ? h('span', { class: 'k-badge' }, `topic ${g.topicId}`) : null),
          h('div', { class: 'cx-bind-meta' }, [name(g.assistantId), g.groupType === 'customer' ? T('Có khách') : T('Nội bộ'), trigger, progress].filter(Boolean).join(' · ')),
          h('div', { class: 'cx-mem' }, h('span', {}, T('Ghi nhớ: {{n}} điều · {{r}} lần hỏi gần đây', { n: m.notes, r: m.recent })),
            K.button({ label: T('Xem, sửa'), kind: 'ghost', size: 'sm', onClick: () => memory(g) }))),
        K.button({ label: T('Sửa'), size: 'sm', onClick: () => edit(g) }));
    };

    // What a conversation remembers (notes the AI kept, its recent questions), to read, edit or clear.
    const memory = async g => {
      const res = await call('memory', { groupId: g.id });
      const area = K.textarea({ value: res.text, mono: true, rows: 10, maxRows: 20 });
      K.dialog({
        title: T('Ghi nhớ của {{name}}', { name: g.name || g.threadId }), size: 'lg', body: area,
        dirty: () => area.value !== res.text,
        actions: [
          { label: T('Xoá hết'), kind: 'danger', onClick: async () => {
            if (!await K.confirm({ title: T('Xoá ghi nhớ của {{name}}?', { name: g.name || g.threadId }), okLabel: T('Xoá'), danger: true })) return false;
            await call('saveMemory', { groupId: g.id, text: '' });
            await load();
          } },
          { label: T('Đóng'), kind: 'secondary', onClick: async d => { await d.requestClose(); return false; } },
          { label: T('Lưu ghi nhớ'), primary: true, onClick: async () => { await call('saveMemory', { groupId: g.id, text: area.value }); toast(T('Đã lưu ghi nhớ'), 'success'); await load(); } },
        ],
      });
    };

    const edit = async g => {
      const draft = JSON.parse(JSON.stringify(g || { channel: '', accountId: '', threadId: '', topicId: '', name: '', assistantId: (state.assistants.find(a => a.selfTestValid) || {}).id || '', groupType: 'internal', trigger: 'all', progress: 'short', batchSeconds: 20, replyAccountId: '', roles: {}, memberNames: {}, mentionName: '', language: '' }));
      let accounts = [];
      try { accounts = (await call('accounts')).accounts || []; } catch (err) { toast(err.message, 'error'); }
      const accountName = a => `${a.display_name || a.id}`;
      const assistantName = id => (state.assistants.find(a => a.id === id) || {}).name || id;
      // Conversations the form is saved to: the one being edited, plus any picked to get the same settings.
      const picked = new Map();
      if (g) picked.set(g.threadId, { id: g.threadId, name: g.name || g.threadId, type: g.conversationType || 'group', avatar: '', hasAvatarFile: true });
      let membersOf = g ? g.threadId : '';
      // Which list the picker shows: groups or 1:1 chats (a form may pick both).
      let kind = g && g.conversationType === 'user' ? 'user' : 'group';
      let recent = [];
      let shownList = [];
      let whichEl = null;
      let panel = null;
      const photos = new Map(groupPhotos);
      const pickerBox = h('div', {});
      const chipsBox = h('div', { class: 'cx-chips' });
      const listBox = h('div', { class: 'cx-picklist' });
      const membersBox = h('div', {});
      const directNote = h('p', { class: 'cx-note' }, T('Chat 1-1 luôn trả lời bằng tài khoản đọc, người bên kia gọi bot bằng tên như trong nhóm.'));
      const err = e => toast(e.message, 'error');
      // Another binding of the same conversation (applying this form updates it).
      const boundOther = id => state.groups.find(x => x.accountId === draft.accountId && x.threadId === id && (!g || x.id !== g.id));
      const convFace = (c, size) => face({ id: c.id, name: c.name, avatar: c.avatar || photos.get(c.id) || '' }, size, true);

      const renderChips = () => put(chipsBox, [...picked.values()].map(p => {
        const chip = K.chip(p.name, g && p.id === g.threadId ? null : () => { picked.delete(p.id); refresh(); });
        const av = convFace(p, 1.25);
        av.classList.add('cx-chip-av');
        chip.prepend(av);
        return chip;
      }));

      const renderList = () => put(listBox, shownList.length ? shownList.map(c => {
        const own = !!g && c.id === g.threadId;
        const other = boundOther(c.id);
        const cb = K.checkbox({ checked: picked.has(c.id), disabled: own, onChange: v => { if (v) picked.set(c.id, c); else picked.delete(c.id); refresh(); } });
        const rowEl = h('div', { class: `cx-pickrow${own ? ' is-own' : ''}` }, cb, convFace(c, 2),
          h('span', { class: 'cx-pick-name' }, c.name),
          own ? h('span', { class: 'cx-pick-note' }, T('hội thoại đang sửa')) : other ? h('span', { class: 'cx-pick-note' }, T('đã gắn: {{name}}', { name: assistantName(other.assistantId) })) : null);
        rowEl.addEventListener('click', e => { if (!own && !cb.contains(e.target)) cb.ctl.click(); });
        return rowEl;
      }) : h('div', { class: 'cx-empty' }, T('Không có hội thoại nào khớp.')));

      /** Pictures Deplao keeps on the machine for the conversations shown, 40 at a time (the first 80). */
      const loadPhotos = async list => {
        const want = list.filter(x => x.hasAvatarFile && !photos.has(x.id)).map(x => x.id).slice(0, 80);
        for (let i = 0; i < want.length; i += 40) {
          const res = await call('groupAvatars', { accountId: draft.accountId, ids: want.slice(i, i + 40) }).catch(() => null);
          if (!res) return;
          for (const [id, src] of Object.entries(res.avatars || {})) { photos.set(id, src); groupPhotos.set(id, src); }
          showGroupPhotos(pickerBox, photos);
        }
      };

      // Typing filters the recent list at once; from 2 letters Deplao also searches all of them by name (accent-free).
      let searchTimer = null;
      const search = K.input({ search: true, placeholder: T('Tìm theo tên'), onInput: () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => runSearch().catch(err), 250); } });
      const runSearch = async () => {
        const q = search.value.trim();
        const local = q ? recent.filter(x => K.fold(x.name).includes(K.fold(q))) : recent;
        shownList = local;
        renderList();
        if (q.length < 2) return;
        const asked = kind;
        const { groups } = await call('groupList', { accountId: draft.accountId, q, kind }).catch(() => ({ groups: [] }));
        if (search.value.trim() !== q || kind !== asked) return;
        shownList = [...local, ...groups.filter(x => !local.some(y => y.id === x.id))];
        renderList();
        loadPhotos(shownList).catch(() => {});
      };
      const seg = K.segmented([['group', T('Nhóm')], ['user', T('Chat 1-1')]], kind, v => { kind = v; search.value = ''; loadList().catch(err); });

      // A topic belongs to one group: asked only when one group (not a 1:1 chat) is picked.
      const topicAsked = () => picked.size === 1 && [...picked.values()][0].type !== 'user';
      const topicField = K.field(T('Topic (nhóm diễn đàn Telegram)'), K.input({ value: draft.topicId || '', placeholder: T('trống = cả nhóm'), onInput: v => { draft.topicId = v.trim(); } }));

      const refresh = () => {
        renderChips();
        renderList();
        topicField.hidden = !topicAsked();
        directNote.hidden = ![...picked.values()].some(p => p.type === 'user');
        if (!picked.has(membersOf)) {
          membersOf = [...picked.keys()][0] || '';
          loadMembers().catch(err);
        } else if ((picked.size > 1) !== !!whichEl) {
          loadMembers().catch(err);
        } else if (whichEl) {
          // Same conversation shown: only the list of picked ones to switch to changes.
          whichEl.setOptions([...picked.values()].map(p => ({ value: p.id, label: p.name })));
          whichEl.value = membersOf;
        }
      };

      const loadPicker = async () => {
        if (!draft.accountId) { put(pickerBox); return; }
        put(pickerBox, block(T('Nhóm hoặc chat 1-1 (chọn được nhiều)'),
          h('div', { class: 'cx-picker' }, chipsBox, seg, search, listBox),
          h('p', { class: 'cx-note' }, T('Các hội thoại đã chọn dùng chung cài đặt bên dưới; hội thoại đã gắn sẽ được cập nhật theo.')),
          directNote));
        await loadList();
      };

      /** The recent groups or 1:1 chats of the account, as the picker list. */
      const loadList = async () => {
        const asked = kind;
        seg.set(kind);
        refresh();
        const { groups } = await call('groupList', { accountId: draft.accountId, kind });
        if (kind !== asked) return;
        recent = groups;
        // The conversation being edited shows its own name and picture.
        if (g) {
          const own = groups.find(x => x.id === g.threadId);
          if (own) picked.set(g.threadId, own);
        }
        shownList = recent;
        refresh();
        loadPhotos(groups).catch(() => {});
      };

      const loadMembers = async () => {
        const groupId = membersOf;
        whichEl = null;
        if (!draft.accountId || !groupId) { put(membersBox); return; }
        let members = [];
        const conv = picked.get(groupId);
        if (conv && conv.type === 'user') {
          members = [{ id: conv.id, name: conv.name, username: '', isBot: false, avatar: conv.avatar || photos.get(conv.id) || '', hasAvatarFile: false }];
        } else {
          try { members = (await call('groupMembers', { accountId: draft.accountId, groupId })).members || []; } catch (e) { err(e); }
        }
        if (membersOf !== groupId) return;
        const shown = members.slice(0, 300);
        const faces = new Map();
        if (picked.size > 1) {
          whichEl = K.select({ options: [...picked.values()].map(p => ({ value: p.id, label: p.name })), value: groupId, size: 'sm', onChange: v => { membersOf = v; loadMembers().catch(err); } });
        }
        put(membersBox, section(T('Vai trò thành viên'),
          h('p', { class: 'cx-note' }, T('Người chưa có vai trò bị bỏ qua, trừ khi bật "Cả nhóm gọi được bot khi tag tên". Bot trả lời theo mức chi tiết của vai trò thấp nhất có trong hội thoại.')),
          whichEl ? block(T('Thành viên của nhóm'), whichEl, h('p', { class: 'cx-note' }, T('Vai trò của một người dùng chung cho mọi hội thoại đã chọn.'))) : null,
          h('div', { class: 'cx-members' }, shown.map(mb => {
            const label = mb.name || mb.id;
            const av = face(mb, 2.25);
            faces.set(mb.id, av);
            const sub = [mb.username ? `@${mb.username}` : '', mb.isBot ? 'bot' : '', mb.id].filter(Boolean).join(' · ');
            return h('div', { class: 'cx-member' }, av,
              h('div', { class: 'cx-member-text' }, h('span', {}, label), h('span', {}, sub)),
              K.select({
                options: opts(ROLE_OPTIONS), value: draft.roles[mb.id] || '', size: 'sm',
                onChange: v => { if (v) { draft.roles[mb.id] = v; draft.memberNames[mb.id] = label; } else { delete draft.roles[mb.id]; delete draft.memberNames[mb.id]; } },
              }));
          }))));
        // Photos Deplao keeps on the machine come after the names, 40 at a time.
        const want = shown.filter(mb => mb.hasAvatarFile).map(mb => mb.id);
        const accountId = draft.accountId;
        for (let i = 0; i < want.length; i += 40) {
          const res = await call('groupMemberAvatars', { accountId, groupId, ids: want.slice(i, i + 40) }).catch(() => null);
          if (!res || membersOf !== groupId) return;
          for (const [id, src] of Object.entries(res.avatars || {})) {
            const av = faces.get(id);
            if (av && av.isConnected) setPhoto(av, src);
          }
        }
      };

      let batchInput = null;
      /** The form saved to every picked conversation: the edited one as it is, the others with the same settings. */
      const save = async () => {
        if (!picked.size) throw new Error(T('Chọn ít nhất một hội thoại'));
        const r = batchInput.validate();
        if (!r.ok) throw new Error(r.msg);
        const { id: _id, threadId: _thread, topicId: _topic, name: _name, conversationType: _kind, ...settings } = draft;
        const list = [...picked.values()].map(p => {
          if (g && p.id === g.threadId) return { ...draft };
          const other = boundOther(p.id);
          // A conversation bound already keeps its kind and the roles it has; the ones set here are added.
          if (other) return { ...other, ...settings, roles: { ...other.roles, ...draft.roles }, memberNames: { ...other.memberNames, ...draft.memberNames } };
          return { ...settings, conversationType: p.type || 'group', threadId: p.id, name: p.name, topicId: topicAsked() ? (draft.topicId || '') : '' };
        });
        const saved = await call('saveGroups', { groups: list });
        toast(saved.length > 1 ? T('Đã lưu {{n}} hội thoại', { n: saved.length }) : T('Đã lưu hội thoại gắn'), 'success');
        panel.markClean();
        panel.rawClose();
        await load();
      };

      // Only with "khi được tag": in a chat where every message counts, it would answer everyone.
      const callAll = h('div', { class: 'k-field' },
        K.checkbox({ label: T('Cả nhóm gọi được bot khi tag tên'), checked: !!draft.everyoneCanCall, onChange: v => { draft.everyoneCanCall = v; } }),
        h('p', { class: 'cx-note' }, T('Người chưa có vai trò tag tên bot thì được trả lời như nhân viên chăm sóc khách hàng (hội thoại có khách hàng: như khách hàng). Tắt thì chỉ người có vai trò gọi được.')));
      const showCallAll = () => { callAll.hidden = draft.trigger !== 'mention'; };
      showCallAll();
      const assistantOf = () => state.assistants.find(a => a.id === draft.assistantId);
      batchInput = K.numberInput({ value: draft.batchSeconds, min: 0, max: 120, unit: T('giây'), onChange: v => { draft.batchSeconds = v; } });

      const accountOptions = (first) => [...(first ? [{ value: '', label: first }] : []), ...accounts.map(a => ({
        value: a.id, label: accountName(a), sub: a.channel, icon: face({ id: a.id, name: accountName(a), avatar: a.avatar || a.avatar_url || '' }, 1.5),
      }))];
      const accountSelect = K.select({
        options: accountOptions(), value: draft.accountId, placeholder: T('Chọn tài khoản'), disabled: !!g,
        onChange: v => {
          draft.accountId = v;
          draft.channel = (accounts.find(a => a.id === v) || {}).channel || '';
          draft.threadId = '';
          // Conversations belong to an account: the picks of another account go.
          for (const id of [...picked.keys()]) if (!g || id !== g.threadId) picked.delete(id);
          search.value = '';
          loadPicker().catch(err);
        },
      });
      const botName = K.input({ value: draft.botName || '', placeholder: (assistantOf() || {}).name || T('Bot hỗ trợ'), onInput: v => { draft.botName = v.trim(); } });
      const form = h('div', { class: 'cx-ed-main' },
        section(T('Hội thoại'),
          K.field(T('Tài khoản đọc hội thoại'), accountSelect, { hint: g ? T('Đổi tài khoản thì gỡ hội thoại này rồi gắn lại.') : T('Telegram: nên dùng tài khoản của bạn, thấy mọi tin và topic, tải được video lớn.') }),
          pickerBox,
          topicField),
        section(T('Trợ lý và cách gọi bot'),
          K.field(T('Trợ lý'), K.select({ options: state.assistants.filter(a => a.selfTestValid || a.id === draft.assistantId).map(a => ({ value: a.id, label: a.name })), value: draft.assistantId, placeholder: T('Chọn trợ lý'), onChange: v => { draft.assistantId = v; botName.placeholder = (assistantOf() || {}).name || T('Bot hỗ trợ'); } })),
          K.field(T('Loại hội thoại'), K.select({ options: opts(TYPES), value: draft.groupType, onChange: v => { draft.groupType = v; } })),
          K.field(T('Khi nào bot làm'), K.select({ options: opts(TRIGGERS), value: draft.trigger, onChange: v => { draft.trigger = v; showCallAll(); } })),
          K.field(T('Tên bot để tag'), K.input({ value: draft.mentionName || '', placeholder: '@hotro_bot', onInput: v => { draft.mentionName = v.trim(); } })),
          callAll,
          K.field(T('Tên bot hiện trong hội thoại'), botName, { hint: T('Tin của bot ký "🤖 <tên>". Để trống thì dùng tên trợ lý.') }),
          K.field(T('Tài khoản trả lời'), K.select({ options: accountOptions(T('Cùng tài khoản đọc hội thoại')), value: draft.replyAccountId, onChange: v => { draft.replyAccountId = v; } }),
            { hint: T('Trả lời bằng chính tài khoản đọc thì tin của bạn chỉ được xử lý khi gọi bot (lệnh, tên bot để tag, reply vào bot). Telegram: nên tạo một bot riêng, không dùng chung bot đang chạy nơi khác.') })),
        section(T('Cách bot trả lời'),
          K.field(T('Gom tin (giây chờ tin mới)'), batchInput),
          K.field(T('Hiện tiến trình'), K.select({ options: opts(PROGRESS), value: draft.progress, onChange: v => { draft.progress = v; } })),
          K.field(T('Ngôn ngữ tin của bot'), K.select({ options: opts(LANGUAGES), value: draft.language || '', onChange: v => { draft.language = v; } }),
            { hint: T('Cho tin tiến trình, lời từ chối và trả lời lệnh. Câu trả lời của AI theo hướng dẫn của trợ lý.') })),
        membersBox,
        h('div', { class: 'cx-checks' }, K.checkbox({ label: T('Tạm dừng hội thoại này'), checked: !!draft.paused, onChange: v => { draft.paused = v; } })));

      panel = openEditor({
        title: g ? T('Sửa hội thoại gắn') : T('Gắn hội thoại'), main: form,
        sig: () => JSON.stringify([draft, [...picked.keys()]]),
        footer: dlg => [
          g ? K.button({
            label: T('Gỡ hội thoại gắn'), kind: 'danger',
            onClick: async () => {
              if (!await K.confirm({ title: T('Gỡ hội thoại gắn?'), text: g.name || g.threadId, okLabel: T('Gỡ'), danger: true })) return;
              await call('deleteGroup', { id: g.id });
              dlg.rawClose();
              await load();
            },
          }) : null,
          K.button({ label: T('Huỷ'), onClick: () => dlg.close() }),
          K.button({ label: T('Lưu'), kind: 'primary', onClick: save }),
        ].map((b, i) => { if (i === 0 && b) b.classList.add('cx-left'); return b; }),
      });
      topicField.hidden = !topicAsked();
      directNote.hidden = true;
      loadPicker().catch(err);
      loadMembers().catch(err);
    };

    put(el, h('p', { class: 'cx-note' }, T('Đang tải…')));
    load().catch(e => put(el, K.banner('error', e.message)));
    return {
      el,
      onEvents: events => (events && events.some(e => e.type === 'turn' && e.data.feature === 'group')
        && !document.querySelector('.k-overlay') && !el.querySelector('input:focus, textarea:focus') ? load() : null),
    };
  }

  window.AI_VIEWS = { assistants: assistantsView, groups: groupsView };
})();
