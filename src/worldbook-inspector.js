/**
 * O(N) Virtualized Multi-World Lorebook Fast Inspector & O(K^2) Native Bomb Guard
 * Fixes the core freeze verified in `public/scripts/world-info.js:2226-2275`:
 * 1. SillyTavern's `updateWorldEntryKeyOptionsCache` runs `Array.prototype.find()` inside `.forEach()` — O(K^2)
 *    across all entry keywords — plus builds tens of thousands of `<option>` Select2 DOM nodes when opening
 *    multi-world books (1,500 ~ 10,000+ entries).
 * 2. Guard 1 caps `WI_PerPage` in `accountStorage` away from dangerous 500/1000 page sizes.
 * 3. Guard 2 provides an instant O(N) in-memory Virtualized Worldbook Inspector modal reading directly via
 *    `getContext().loadWorldInfo(name)` & saving `disable` toggles via `saveWorldInfo(name, data, true)`,
 *    with automatic world/module prefix chip grouping (`W01`, `W02`, `[系统]`, `人物`, `剧情`, etc.).
 */

const PAGE_SIZE = 40;

/**
 * Extract smart grouping prefix from a lorebook entry comment.
 * @param {string} comment
 * @returns {string}
 */
export function extractEntryGroupPrefix(comment) {
  const text = String(comment || '').trim();
  if (!text) return '未命名';
  // Match `[系统]`, `【规则】`
  const bracket = text.match(/^(?:\[([^\]]{1,12})\]|【([^】]{1,12})】)/);
  if (bracket) return bracket[1] || bracket[2];
  // Match `W01_心跳引擎` or `W01-` or `W01:`
  const world = text.match(/^(W\d{1,3}(?:_[^_/\-\s:：]{1,10})?)/i);
  if (world) return world[1];
  // Match `prefix/rest` or `prefix_rest` or `prefix-rest`
  const sep = text.match(/^([^/_:\-：]{2,10})[/_:\-：]/);
  if (sep) return sep[1];
  return '常规';
}

/**
 * Normalize raw world info `entries` dictionary into flat indexed array in O(N).
 * @param {Record<string, any>} entriesObj
 * @returns {Array<{ uid: string, comment: string, keysText: string, content: string, constant: boolean, disable: boolean, depth: number | string, order: number, group: string, raw: any }>}
 */
export function indexWorldEntriesFast(entriesObj) {
  if (!entriesObj || typeof entriesObj !== 'object') return [];
  const out = [];
  for (const [uidKey, entry] of Object.entries(entriesObj)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const comment = String(entry.comment ?? '');
    const primaryKeys = Array.isArray(entry.key) ? entry.key : [];
    const secondaryKeys = Array.isArray(entry.keysecondary) ? entry.keysecondary : [];
    const keysText = [...primaryKeys, ...secondaryKeys].filter(Boolean).join(', ');
    const content = String(entry.content ?? '');
    out.push({
      uid: String(entry.uid ?? uidKey),
      comment,
      keysText,
      content,
      constant: Boolean(entry.constant),
      disable: Boolean(entry.disable),
      depth: entry.depth ?? '-',
      order: Number(entry.order ?? entry.insertion_order ?? 100),
      group: extractEntryGroupPrefix(comment),
      raw: entry,
    });
  }
  out.sort((a, b) => a.order - b.order || Number(a.uid) - Number(b.uid));
  return out;
}

export class FastWorldbookInspector {
  /**
   * @param {() => any} getContextFn
   * @param {() => any} getSettingsFn
   */
  constructor(getContextFn, getSettingsFn) {
    this._getContext = getContextFn;
    this._getSettings = getSettingsFn;
    this._modalEl = null;
    this._currentBookName = '';
    this._currentBookData = null;
    this._indexedEntries = [];
    this._activeGroup = 'ALL';
    this._statusFilter = 'ALL';
    this._searchQuery = '';
    this._page = 1;
  }

  /**
   * Install native WI_PerPage safety cap and `/wb-fast` slash command.
   * @param {any} ctx
   * @param {import('./cleanup.js').CleanupRegistry} cleanup
   */
  install(ctx, cleanup) {
    this.enforceSafeNativePagination(ctx);

    if (ctx.SlashCommandParser && ctx.SlashCommand && typeof ctx.SlashCommandParser.addCommandObject === 'function') {
      try {
        const cmdName = 'wb-fast';
        if (!ctx.SlashCommandParser.commands?.[cmdName]) {
          ctx.SlashCommandParser.addCommandObject(
            ctx.SlashCommand.fromProps({
              name: cmdName,
              helpString: '打开星枢 O(N) 巨型世界书免卡死速查台',
              callback: async () => {
                await this.openModal();
                return '';
              },
            })
          );
          cleanup.add('remove-slash-wb-fast', () => {
            if (ctx.SlashCommandParser?.commands?.[cmdName]) {
              delete ctx.SlashCommandParser.commands[cmdName];
            }
          });
        }
      } catch (err) {
        console.debug('[ST-DualEnd-Optimizer] SlashCommand registration skipped:', err);
      }
    }

    cleanup.add('close-worldbook-inspector-modal', () => this.closeModal());
  }

  /**
   * Prevent SillyTavern's native World Info editor from rendering 500/1000 Select2 rows at once.
   * @param {any} ctx
   */
  enforceSafeNativePagination(ctx) {
    const cfg = this._getSettings?.() || {};
    if (!cfg.enabled || !cfg.enableWorldInfoGuard) return;
    try {
      const storage = ctx?.accountStorage || (typeof localStorage !== 'undefined' ? localStorage : null);
      if (!storage || typeof storage.getItem !== 'function') return;
      const cur = Number(storage.getItem('WI_PerPage'));
      if (cur > 50) {
        storage.setItem('WI_PerPage', '25');
        console.info(`[ST-DualEnd-Optimizer] Capped dangerous WI_PerPage=${cur} -> 25 to prevent Select2 DOM freeze.`);
      }
    } catch {
      // Ignore storage errors
    }
  }

  /**
   * Discover candidate worldbook names prioritizing active character's bound books.
   * @returns {string[]}
   */
  getCandidateBooks() {
    const ctx = this._getContext?.() || {};
    const names = new Set();

    // 1. Active character primary lorebook
    const chId = ctx.characterId;
    const ch = chId !== undefined && chId !== null ? ctx.characters?.[chId] : null;
    const primary = ch?.data?.extensions?.world || ch?.world;
    if (primary && typeof primary === 'string') names.add(primary);

    // 2. Character extraBooks or chat lorebook
    const chatLore = ctx.chatMetadata?.world_info;
    if (chatLore && typeof chatLore === 'string') names.add(chatLore);

    // 3. All known worldbooks from host
    const all = typeof ctx.getWorldInfoNames === 'function' ? ctx.getWorldInfoNames() : [];
    for (const n of all) {
      if (n && typeof n === 'string') names.add(n);
    }

    // Fallback: inspect `#world_editor_select option` if getWorldInfoNames wasn't populated yet
    document.querySelectorAll('#world_editor_select option').forEach((opt) => {
      const t = opt.textContent?.trim();
      if (t && opt.value !== '') names.add(t);
    });

    return Array.from(names);
  }

  async openModal(preferredBook = '') {
    this.closeModal();
    const books = this.getCandidateBooks();
    const initialBook = preferredBook || books[0] || '';

    const overlay = document.createElement('div');
    overlay.className = 'st-deo-modal-backdrop';
    overlay.innerHTML = `
      <div class="st-deo-modal" role="dialog" aria-label="星枢 · 巨型世界书虚拟速查台">
        <div class="st-deo-modal-head">
          <div class="st-deo-modal-title">📖 星枢 · 巨型世界书免卡死速查台 <span class="st-deo-badge" id="st-deo-wb-perf">O(N) 极速索引</span></div>
          <button type="button" class="st-deo-close-btn" id="st-deo-wb-close" title="关闭">✕</button>
        </div>
        <div class="st-deo-wb-toolbar">
          <select id="st-deo-wb-select" class="st-deo-input st-deo-wb-book-select" aria-label="选择世界书"></select>
          <select id="st-deo-wb-status" class="st-deo-input st-deo-wb-status-select" aria-label="状态筛选">
            <option value="ALL">全部状态</option>
            <option value="ENABLED">仅已启用</option>
            <option value="DISABLED">仅已禁用</option>
            <option value="CONSTANT">常驻蓝灯</option>
            <option value="KEYWORD">关键词绿灯</option>
          </select>
          <input id="st-deo-wb-search" type="search" class="st-deo-input st-deo-wb-search" placeholder="秒搜条目名 / 触发关键词 / 正文片段..." />
        </div>
        <div class="st-deo-wb-chips" id="st-deo-wb-chips"></div>
        <div class="st-deo-wb-list" id="st-deo-wb-list"></div>
        <div class="st-deo-wb-foot">
          <span id="st-deo-wb-summary">准备就绪</span>
          <div class="st-deo-wb-pager">
            <button type="button" class="st-deo-btn" id="st-deo-wb-prev">上一页</button>
            <span id="st-deo-wb-pageinfo">1 / 1</span>
            <button type="button" class="st-deo-btn" id="st-deo-wb-next">下一页</button>
          </div>
        </div>
      </div>
    `;

    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) this.closeModal();
    });
    document.body.appendChild(overlay);
    this._modalEl = overlay;

    overlay.querySelector('#st-deo-wb-close')?.addEventListener('click', () => this.closeModal());

    const sel = /** @type {HTMLSelectElement} */ (overlay.querySelector('#st-deo-wb-select'));
    if (books.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '（当前未检测到世界书）';
      sel.appendChild(opt);
    } else {
      for (const b of books) {
        const opt = document.createElement('option');
        opt.value = b;
        opt.textContent = b;
        if (b === initialBook) opt.selected = true;
        sel.appendChild(opt);
      }
    }

    sel.addEventListener('change', () => this.loadBook(sel.value));
    overlay.querySelector('#st-deo-wb-status')?.addEventListener('change', (e) => {
      this._statusFilter = /** @type {HTMLSelectElement} */ (e.target).value;
      this._page = 1;
      this._renderEntries();
    });

    let searchTimer = 0;
    overlay.querySelector('#st-deo-wb-search')?.addEventListener('input', (e) => {
      clearTimeout(searchTimer);
      const val = /** @type {HTMLInputElement} */ (e.target).value;
      searchTimer = window.setTimeout(() => {
        this._searchQuery = val.trim().toLowerCase();
        this._page = 1;
        this._renderEntries();
      }, 90);
    });

    overlay.querySelector('#st-deo-wb-prev')?.addEventListener('click', () => {
      if (this._page > 1) {
        this._page -= 1;
        this._renderEntries();
      }
    });
    overlay.querySelector('#st-deo-wb-next')?.addEventListener('click', () => {
      this._page += 1;
      this._renderEntries();
    });

    if (initialBook) {
      await this.loadBook(initialBook);
    } else {
      this._renderEntries();
    }
  }

  async loadBook(bookName) {
    if (!this._modalEl || !bookName) return;
    const ctx = this._getContext?.() || {};
    const listEl = this._modalEl.querySelector('#st-deo-wb-list');
    if (listEl) listEl.textContent = '正在读取内存世界书...';

    const t0 = performance.now();
    try {
      const data = typeof ctx.loadWorldInfo === 'function' ? await ctx.loadWorldInfo(bookName) : null;
      this._currentBookName = bookName;
      this._currentBookData = data;
      this._indexedEntries = indexWorldEntriesFast(data?.entries || {});
      this._activeGroup = 'ALL';
      this._page = 1;
      const elapsed = (performance.now() - t0).toFixed(1);
      const perfBadge = this._modalEl.querySelector('#st-deo-wb-perf');
      if (perfBadge) {
        perfBadge.textContent = `${this._indexedEntries.length} 条 · ${elapsed} ms`;
      }
      this._renderGroupChips();
      this._renderEntries();
    } catch (err) {
      if (listEl) listEl.textContent = `读取世界书失败：${err?.message || err}`;
    }
  }

  _renderGroupChips() {
    if (!this._modalEl) return;
    const chipsEl = this._modalEl.querySelector('#st-deo-wb-chips');
    if (!chipsEl) return;
    chipsEl.innerHTML = '';

    /** @type {Map<string, number>} */
    const counts = new Map();
    for (const item of this._indexedEntries) {
      counts.set(item.group, (counts.get(item.group) || 0) + 1);
    }

    const sortedGroups = Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 18);

    const makeChip = (groupKey, label) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'st-deo-chip' + (this._activeGroup === groupKey ? ' active' : '');
      btn.textContent = label;
      btn.addEventListener('click', () => {
        this._activeGroup = groupKey;
        this._page = 1;
        this._renderGroupChips();
        this._renderEntries();
      });
      chipsEl.appendChild(btn);
    };

    makeChip('ALL', `全部 (${this._indexedEntries.length})`);
    for (const [grp, cnt] of sortedGroups) {
      makeChip(grp, `${grp} (${cnt})`);
    }
  }

  _getFilteredEntries() {
    const q = this._searchQuery;
    return this._indexedEntries.filter((item) => {
      if (this._activeGroup !== 'ALL' && item.group !== this._activeGroup) return false;
      if (this._statusFilter === 'ENABLED' && item.disable) return false;
      if (this._statusFilter === 'DISABLED' && !item.disable) return false;
      if (this._statusFilter === 'CONSTANT' && !item.constant) return false;
      if (this._statusFilter === 'KEYWORD' && item.constant) return false;
      if (q) {
        const hit =
          item.comment.toLowerCase().includes(q) ||
          item.keysText.toLowerCase().includes(q) ||
          item.content.toLowerCase().includes(q) ||
          item.uid.toLowerCase().includes(q);
        if (!hit) return false;
      }
      return true;
    });
  }

  _renderEntries() {
    if (!this._modalEl) return;
    const listEl = this._modalEl.querySelector('#st-deo-wb-list');
    const summaryEl = this._modalEl.querySelector('#st-deo-wb-summary');
    const pageInfoEl = this._modalEl.querySelector('#st-deo-wb-pageinfo');
    if (!listEl) return;

    const filtered = this._getFilteredEntries();
    const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    if (this._page > totalPages) this._page = totalPages;

    const start = (this._page - 1) * PAGE_SIZE;
    const slice = filtered.slice(start, start + PAGE_SIZE);

    const enabledTotal = this._indexedEntries.filter((e) => !e.disable).length;
    if (summaryEl) {
      summaryEl.textContent = `命中 ${filtered.length} 条（全书启用 ${enabledTotal} / 总计 ${this._indexedEntries.length} 条）`;
    }
    if (pageInfoEl) {
      pageInfoEl.textContent = `${this._page} / ${totalPages}`;
    }

    listEl.innerHTML = '';
    if (slice.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'st-deo-wb-empty';
      empty.textContent = '没有匹配的条目。';
      listEl.appendChild(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    for (const item of slice) {
      const card = document.createElement('div');
      card.className = 'st-deo-wb-row' + (item.disable ? ' is-disabled' : '');

      const head = document.createElement('div');
      head.className = 'st-deo-wb-row-head';

      const lamp = document.createElement('span');
      lamp.className = 'st-deo-lamp ' + (item.constant ? 'lamp-blue' : 'lamp-green');
      lamp.title = item.constant ? '常驻蓝灯' : '关键词绿灯';

      const title = document.createElement('strong');
      title.className = 'st-deo-wb-row-title';
      title.textContent = item.comment || `(UID ${item.uid})`;

      const meta = document.createElement('span');
      meta.className = 'st-deo-wb-row-meta';
      meta.textContent = `#${item.uid} · 顺序 ${item.order} · ${item.content.length} 字`;

      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'st-deo-btn st-deo-btn-xs ' + (item.disable ? 'is-off' : 'is-on');
      toggleBtn.textContent = item.disable ? '已禁用' : '启用中';
      toggleBtn.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        await this._toggleEntryDisable(item, toggleBtn, card);
      });

      head.append(lamp, title, meta, toggleBtn);

      const keysLine = document.createElement('div');
      keysLine.className = 'st-deo-wb-row-keys';
      keysLine.textContent = item.keysText ? `触发词：${item.keysText}` : '触发词：（无 / 常驻或受控激活）';

      const preview = document.createElement('pre');
      preview.className = 'st-deo-wb-row-body';
      preview.hidden = true;
      preview.textContent = item.content || '（空正文）';

      head.addEventListener('click', () => {
        preview.hidden = !preview.hidden;
      });

      card.append(head, keysLine, preview);
      frag.appendChild(card);
    }

    listEl.appendChild(frag);
    listEl.scrollTop = 0;
  }

  async _toggleEntryDisable(item, btnEl, cardEl) {
    const ctx = this._getContext?.() || {};
    if (!this._currentBookData || typeof ctx.saveWorldInfo !== 'function') return;
    const nextDisable = !item.disable;
    item.disable = nextDisable;
    item.raw.disable = nextDisable;
    btnEl.textContent = '保存中...';
    btnEl.disabled = true;
    try {
      await ctx.saveWorldInfo(this._currentBookName, this._currentBookData, true);
      btnEl.textContent = nextDisable ? '已禁用' : '启用中';
      btnEl.className = 'st-deo-btn st-deo-btn-xs ' + (nextDisable ? 'is-off' : 'is-on');
      cardEl.classList.toggle('is-disabled', nextDisable);
    } catch (err) {
      // Revert on failure
      item.disable = !nextDisable;
      item.raw.disable = !nextDisable;
      btnEl.textContent = item.disable ? '已禁用' : '启用中';
      console.error('[ST-DualEnd-Optimizer] Failed to save world info toggle:', err);
    } finally {
      btnEl.disabled = false;
    }
  }

  closeModal() {
    if (this._modalEl) {
      this._modalEl.remove();
      this._modalEl = null;
    }
  }
}
