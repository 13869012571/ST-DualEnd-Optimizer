/**
 * O(N) Virtualized Multi-World Lorebook Fast Inspector (v2 Hardened)
 * - Does NOT silently overwrite user `WI_PerPage` on boot; instead provides read-only risk detection + explicit
 *   one-click user reset to `25`.
 * - Before toggling `entry.disable`, checks if native `#world_popup` is currently open with an active focused
 *   editable input (preventing accidental clobbering of unsaved user typing), re-fetches fresh `loadWorldInfo(name)`
 *   right before mutating, saves via `saveWorldInfo(name, freshData, true)`, and immediately calls
 *   `reloadWorldInfoEditor(name, false)` (`world-info.js:1040` / `st-context.js:280`) so native editor closures
 *   never silently roll back the toggle!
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
  const bracket = text.match(/^(?:\[([^\]]{1,12})\]|【([^】]{1,12})】)/);
  if (bracket) return bracket[1] || bracket[2];
  const world = text.match(/^(W\d{1,3}(?:_[^_/\-\s:：]{1,10})?)/i);
  if (world) return world[1];
  const sep = text.match(/^([^/_:\-：]{2,10})[/_:\-：]/);
  if (sep) return sep[1];
  return '常规';
}

/**
 * Normalize raw world info `entries` dictionary into flat indexed array in O(N).
 * @param {Record<string, any>} entriesObj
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
      dictKey: uidKey,
      uid: String(entry.uid ?? uidKey),
      comment,
      keysText,
      content,
      constant: Boolean(entry.constant),
      disable: Boolean(entry.disable),
      depth: entry.depth ?? '-',
      order: Number(entry.order ?? entry.insertion_order ?? 100),
      group: extractEntryGroupPrefix(comment),
    });
  }
  out.sort((a, b) => a.order - b.order || Number(a.uid) - Number(b.uid));
  return out;
}

export class FastWorldbookInspector {
  /**
   * @param {() => any} getContextFn
   */
  constructor(getContextFn) {
    this._getContext = getContextFn;
    this._modalEl = null;
    this._currentBookName = '';
    this._indexedEntries = [];
    this._activeGroup = 'ALL';
    this._statusFilter = 'ALL';
    this._searchQuery = '';
    this._page = 1;
    this._loadSeq = 0;
    this._searchTimer = 0;
  }

  /**
   * Install `/wb-fast` slash command and pair teardown.
   * @param {any} ctx
   * @param {import('./cleanup.js').CleanupRegistry} cleanup
   */
  install(ctx, cleanup) {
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
   * Inspect current `WI_PerPage` without silently modifying user preferences.
   * @param {any} [ctx]
   * @returns {number} Current WI_PerPage value (0 if unset)
   */
  getNativePerPage(ctx) {
    try {
      const c = ctx || this._getContext?.() || {};
      const storage = c?.accountStorage || (typeof localStorage !== 'undefined' ? localStorage : null);
      if (!storage || typeof storage.getItem !== 'function') return 0;
      return Number(storage.getItem('WI_PerPage')) || 0;
    } catch {
      return 0;
    }
  }

  /**
   * Explicit user-triggered action to reset dangerous native `WI_PerPage` (e.g. 500/1000) to 25.
   * @returns {boolean}
   */
  resetNativePerPageToSafe() {
    try {
      const ctx = this._getContext?.() || {};
      const storage = ctx?.accountStorage || (typeof localStorage !== 'undefined' ? localStorage : null);
      if (!storage || typeof storage.setItem !== 'function') return false;
      storage.setItem('WI_PerPage', '25');
      return true;
    } catch {
      return false;
    }
  }

  getCandidateBooks() {
    const ctx = this._getContext?.() || {};
    const names = new Set();

    const chId = ctx.characterId;
    const ch = chId !== undefined && chId !== null ? ctx.characters?.[chId] : null;
    const primary = ch?.data?.extensions?.world || ch?.world;
    if (primary && typeof primary === 'string') names.add(primary);

    const chatLore = ctx.chatMetadata?.world_info;
    if (chatLore && typeof chatLore === 'string') names.add(chatLore);

    const all = typeof ctx.getWorldInfoNames === 'function' ? ctx.getWorldInfoNames() : [];
    for (const n of all) {
      if (n && typeof n === 'string') names.add(n);
    }

    if (typeof document !== 'undefined') {
      document.querySelectorAll('#world_editor_select option').forEach((opt) => {
        const t = opt.textContent?.trim();
        if (t && opt.value !== '') names.add(t);
      });
    }

    return Array.from(names);
  }

  async openModal(preferredBook = '') {
    if (typeof document === 'undefined' || !document.body) return;
    this.closeModal();
    const ctx = this._getContext?.() || {};
    if (typeof ctx.loadWorldInfo !== 'function') {
      globalThis.toastr?.warning?.('当前酒馆版本未暴露 loadWorldInfo 接口', '星枢世界书速查');
      return;
    }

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

    overlay.querySelector('#st-deo-wb-search')?.addEventListener('input', (e) => {
      if (this._searchTimer) clearTimeout(this._searchTimer);
      const val = /** @type {HTMLInputElement} */ (e.target).value;
      this._searchTimer = setTimeout(() => {
        this._searchTimer = 0;
        if (!this._modalEl) return;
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
    const seq = ++this._loadSeq;
    const ctx = this._getContext?.() || {};
    const listEl = this._modalEl.querySelector('#st-deo-wb-list');
    if (listEl) listEl.textContent = '正在读取内存世界书...';

    const t0 = performance.now();
    try {
      const data = await ctx.loadWorldInfo(bookName);
      if (seq !== this._loadSeq || !this._modalEl) return;
      this._currentBookName = bookName;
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
      if (seq !== this._loadSeq || !this._modalEl) return;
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

    const ctx = this._getContext?.() || {};
    const canSave = typeof ctx.saveWorldInfo === 'function';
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
      toggleBtn.disabled = !canSave;
      if (canSave) {
        toggleBtn.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          await this._toggleEntryDisable(item, toggleBtn, card);
        });
      }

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

  _hasNativeWorldEditorActiveFocus() {
    if (typeof document === 'undefined') return false;
    const popup = document.getElementById('world_popup');
    if (!popup || popup.offsetParent === null) return false;
    const active = document.activeElement;
    return Boolean(
      active &&
      popup.contains(active) &&
      active.matches?.('input, textarea, [contenteditable="true"]')
    );
  }

  async _toggleEntryDisable(item, btnEl, cardEl) {
    const ctx = this._getContext?.() || {};
    const targetBook = this._currentBookName;
    const openSeq = this._loadSeq;
    if (!targetBook || typeof ctx.loadWorldInfo !== 'function' || typeof ctx.saveWorldInfo !== 'function') {
      return;
    }

    if (this._hasNativeWorldEditorActiveFocus()) {
      globalThis.toastr?.warning?.('检测到原生世界书面板有未失焦的编辑框，请先点击空白处保存后再在此切换开关', '防覆盖保护');
      return;
    }

    const nextDisable = !item.disable;
    btnEl.textContent = '保存中...';
    btnEl.disabled = true;
    try {
      // Re-fetch latest clone using locked `targetBook` so mid-await dropdown switches never cross-write books
      const freshData = await ctx.loadWorldInfo(targetBook);
      const targetEntry = freshData?.entries?.[item.dictKey];
      if (!targetEntry || typeof targetEntry !== 'object') {
        throw new Error(`未找到条目 key=${item.dictKey}`);
      }
      targetEntry.disable = nextDisable;
      await ctx.saveWorldInfo(targetBook, freshData, true);

      // Sync native World Info editor closure for `targetBook` (`st-context.js:280`)
      if (typeof ctx.reloadWorldInfoEditor === 'function') {
        try {
          await ctx.reloadWorldInfoEditor(targetBook, false);
        } catch {
          // Non-fatal if native editor is closed
        }
      }

      item.disable = nextDisable;
      if (openSeq === this._loadSeq && this._modalEl && btnEl.isConnected) {
        btnEl.textContent = nextDisable ? '已禁用' : '启用中';
        btnEl.className = 'st-deo-btn st-deo-btn-xs ' + (nextDisable ? 'is-off' : 'is-on');
        cardEl.classList.toggle('is-disabled', nextDisable);
      }
    } catch (err) {
      if (openSeq === this._loadSeq && this._modalEl && btnEl.isConnected) {
        btnEl.textContent = item.disable ? '已禁用' : '启用中';
      }
      console.error('[ST-DualEnd-Optimizer] Failed to toggle world info entry:', err);
    } finally {
      if (btnEl.isConnected) {
        btnEl.disabled = false;
      }
    }
  }

  closeModal() {
    this._loadSeq += 1;
    if (this._searchTimer) {
      clearTimeout(this._searchTimer);
      this._searchTimer = 0;
    }
    if (this._modalEl) {
      this._modalEl.remove();
      this._modalEl = null;
    }
  }
}
