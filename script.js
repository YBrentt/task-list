/**
 * script.js — Task List Application
 *
 * Architecture:
 *   • Single `state` object as the one source of truth
 *   • Centralized `render()` pipeline — all DOM mutations flow through here
 *   • Event Delegation on `#task-list` for complete / edit / delete actions
 *   • XSS-safe: user text is ALWAYS set via `.textContent`, never `.innerHTML`
 *   • localStorage with try/catch for QuotaExceededError resilience
 *   • aria-live region announces every meaningful state change
 */

(() => {
  'use strict';

  /* ═══════════════════════════════════════════════════════════════
     1. CONSTANTS
  ═══════════════════════════════════════════════════════════════ */

  const STORAGE_KEY = 'tasklist_v3';

  /** Unique ID generator */
  const uid = () => `t_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

  /* ═══════════════════════════════════════════════════════════════
     2. STATE  (single source of truth)
     Task shape: { id, text, done, due, createdAt, order }
  ═══════════════════════════════════════════════════════════════ */

  const state = {
    tasks:  [],   // array of task objects
    filter: 'all',   // 'all' | 'active' | 'completed'
    search: '',       // live search string
  };

  /* ═══════════════════════════════════════════════════════════════
     3. PERSISTENCE  (localStorage with error resilience)
  ═══════════════════════════════════════════════════════════════ */

  let _astraEnabled = false;

  /** Sync tasks to backend Astra DB proxy (best-effort, non-blocking). */
  const syncAstra = async () => {
    if (!window.location.protocol.startsWith('http')) return;
    try {
      const res = await fetch('/api/tasks/sync', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tasks: state.tasks }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        if (data.error) showToast(`⚠️ Astra DB sync gagal: ${data.error}`, 'warning');
      }
    } catch {
      // Backend server not running — localStorage still holds the data
    }
  };

  /** Persist tasks to localStorage + Astra DB (if configured). */
  const save = () => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state.tasks));
    } catch {
      // QuotaExceededError or private-browsing restriction
      showToast('⚠️ Could not save — storage full or unavailable.', 'error');
    }
    if (_astraEnabled) syncAstra();
  };

  /** Load tasks from localStorage. Silently resets on corrupt data. */
  const load = () => {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      state.tasks = Array.isArray(parsed) ? parsed : [];
    } catch {
      state.tasks = [];
    }
  };

  /** Hydrate from server.js (Astra DB / local cache) if running via HTTP. */
  const loadFromAstra = async () => {
    if (!window.location.protocol.startsWith('http')) return;
    try {
      const res = await fetch('/api/tasks');
      if (!res.ok) return;
      const data = await res.json();
      if (!data.ok) return;

      _astraEnabled = true;
      if (Array.isArray(data.tasks) && data.tasks.length > 0) {
        state.tasks = data.tasks;
        try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state.tasks)); } catch { /* ignore */ }
        render();
      } else if (state.tasks.length > 0) {
        // Migrate existing localStorage tasks to server/Astra DB on first connect
        syncAstra();
      }
    } catch {
      // Running as static file or without server.js — continue with localStorage
    }
  };

  /* ═══════════════════════════════════════════════════════════════
     4. DOM REFERENCES  (queried once at startup)
  ═══════════════════════════════════════════════════════════════ */

  /** Shorthand querySelector helpers */
  const $  = (sel, ctx = document) => ctx.querySelector(sel);
  const $$ = (sel, ctx = document) => [...ctx.querySelectorAll(sel)];

  const dom = {
    addForm:          $('#add-form'),
    taskInput:        $('#task-input'),
    dueInput:         $('#due-input'),
    btnAdd:           $('#btn-add'),
    charCount:        $('#char-count'),
    taskList:         $('#task-list'),
    emptyState:       $('#empty-state'),
    emptyIllustration:$('#empty-illustration'),
    emptyTitle:       $('#empty-title'),
    emptySubtitle:    $('#empty-subtitle'),
    searchInput:      $('#search-input'),
    progressBar:      $('#progress-bar'),
    progressPct:      $('#progress-pct'),
    countAll:         $('#count-all'),
    countActive:      $('#count-active'),
    countCompleted:   $('#count-completed'),
    btnTheme:         $('#btn-theme'),
    iconSun:          $('#icon-sun'),
    iconMoon:         $('#icon-moon'),
    btnClearCompleted:$('#btn-clear-completed'),
    confirmBackdrop:  $('#confirm-backdrop'),
    confirmTitle:     $('#confirm-title'),
    confirmDesc:      $('#confirm-desc'),
    confirmCancel:    $('#confirm-cancel'),
    confirmOk:        $('#confirm-ok'),
    toastRegion:      $('#toast-region'),
    ariaAnnouncer:    $('#aria-announcer'),
    taskTemplate:     $('#task-tpl'),
    btnChatToggle:    $('#btn-chat-toggle'),
    chatPanel:        $('#chat-panel'),
    btnChatClose:     $('#btn-chat-close'),
    btnChatSettings:  $('#btn-chat-settings'),
    chatSettings:     $('#chat-settings'),
    lfUrl:            $('#lf-url'),
    lfFlowId:         $('#lf-flow-id'),
    lfApiKey:         $('#lf-api-key'),
    btnLfSave:        $('#btn-lf-save'),
    chatMessages:     $('#chat-messages'),
    chatForm:         $('#chat-form'),
    chatInput:        $('#chat-input'),
    btnChatSend:      $('#btn-chat-send'),
  };

  /* ═══════════════════════════════════════════════════════════════
     5. ARIA LIVE ANNOUNCEMENTS
  ═══════════════════════════════════════════════════════════════ */

  /** Announce a message to screen readers via the aria-live region. */
  const announce = (msg) => {
    dom.ariaAnnouncer.textContent = '';
    // Tiny delay ensures the DOM mutation triggers a new announcement
    requestAnimationFrame(() => { dom.ariaAnnouncer.textContent = msg; });
  };

  /* ═══════════════════════════════════════════════════════════════
     6. TOAST NOTIFICATIONS
  ═══════════════════════════════════════════════════════════════ */

  const TOAST_STYLES = {
    info:    'bg-slate-800 text-white',
    success: 'bg-emerald-600 text-white',
    warning: 'bg-amber-500 text-white',
    error:   'bg-red-500 text-white',
  };

  /** Show a dismissable toast for ~2.8 s. No .innerHTML — text only. */
  const showToast = (msg, type = 'info') => {
    const el = document.createElement('div');
    el.className = [
      'pointer-events-auto px-4 py-2.5 rounded-xl shadow-lg text-sm font-medium',
      'anim-toast-in',
      TOAST_STYLES[type] ?? TOAST_STYLES.info,
    ].join(' ');
    el.textContent = msg; // XSS-safe
    dom.toastRegion.appendChild(el);

    setTimeout(() => {
      el.classList.add('anim-toast-out');
      el.addEventListener('animationend', () => el.remove(), { once: true });
    }, 2800);
  };

  /* ═══════════════════════════════════════════════════════════════
     7. CONFIRM DIALOG  (Promise-based)
  ═══════════════════════════════════════════════════════════════ */

  let _confirmResolve = null;
  let _confirmPrevFocus = null;

  /** Open the confirm dialog with custom title/desc. Returns a Promise<boolean>. */
  const openConfirm = (title, desc) => new Promise((resolve) => {
    _confirmPrevFocus = document.activeElement;
    _confirmResolve = resolve;
    dom.confirmTitle.textContent = title; // XSS-safe
    dom.confirmDesc.textContent  = desc;  // XSS-safe
    dom.confirmBackdrop.classList.remove('hidden');
    dom.confirmBackdrop.classList.add('flex');
    dom.confirmBackdrop.dataset.open = 'true';
    dom.confirmOk.focus();
  });

  const closeConfirm = (result) => {
    dom.confirmBackdrop.classList.add('hidden');
    dom.confirmBackdrop.classList.remove('flex');
    dom.confirmBackdrop.dataset.open = 'false';
    if (_confirmPrevFocus && typeof _confirmPrevFocus.focus === 'function') {
      _confirmPrevFocus.focus();
    }
    _confirmPrevFocus = null;
    if (_confirmResolve) { _confirmResolve(result); _confirmResolve = null; }
  };

  dom.confirmCancel.addEventListener('click', () => closeConfirm(false));
  dom.confirmOk.addEventListener('click',     () => closeConfirm(true));
  dom.confirmBackdrop.addEventListener('click', (e) => {
    if (e.target === dom.confirmBackdrop) closeConfirm(false);
  });
  dom.confirmBackdrop.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    const focusables = [dom.confirmCancel, dom.confirmOk];
    const first = focusables[0];
    const last  = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  });

  /* ═══════════════════════════════════════════════════════════════
     8. DARK MODE
  ═══════════════════════════════════════════════════════════════ */

  const applyTheme = (dark) => {
    document.documentElement.classList.toggle('dark', dark);
    // Toggle sun/moon icons
    dom.iconSun.classList.toggle('hidden', !dark);
    dom.iconMoon.classList.toggle('hidden', dark);
    try { localStorage.setItem('tasklist_theme', dark ? 'dark' : 'light'); } catch { /* ignore */ }
  };

  const initTheme = () => {
    const saved = (() => { try { return localStorage.getItem('tasklist_theme'); } catch { return null; } })();
    const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    applyTheme(saved === 'dark' || (!saved && prefersDark));
  };

  dom.btnTheme.addEventListener('click', () => {
    applyTheme(!document.documentElement.classList.contains('dark'));
  });

  /* ═══════════════════════════════════════════════════════════════
     9. EMPTY-STATE ILLUSTRATIONS
     Each context has a unique inline SVG and copy.
     All SVG is authored here — no user input ever enters these strings.
  ═══════════════════════════════════════════════════════════════ */

  const EMPTY_STATES = {
    /** No tasks have been created yet */
    default: {
      title:    'No tasks yet',
      subtitle: 'Add your first task above to get started.',
      svg: /* clipboard with plus */
        '<svg viewBox="0 0 112 112" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">' +
        '<circle cx="56" cy="56" r="52" fill="#DBEAFE"/>' +
        '<rect x="34" y="30" width="44" height="52" rx="8" fill="#fff" stroke="#BFDBFE" stroke-width="2"/>' +
        '<rect x="42" y="44" width="28" height="4" rx="2" fill="#93C5FD"/>' +
        '<rect x="42" y="54" width="20" height="4" rx="2" fill="#BFDBFE"/>' +
        '<rect x="42" y="64" width="14" height="4" rx="2" fill="#DBEAFE"/>' +
        '<circle cx="82" cy="80" r="14" fill="#2563EB"/>' +
        '<path d="M76 80h12M82 74v12" stroke="#fff" stroke-width="2.5" stroke-linecap="round"/>' +
        '</svg>',
    },
    /** Filter = active, but all tasks are done */
    active: {
      title:    'All caught up! 🎉',
      subtitle: 'You have no active tasks. Enjoy your free time.',
      svg: /* celebration checkmark circle */
        '<svg viewBox="0 0 112 112" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">' +
        '<circle cx="56" cy="56" r="52" fill="#DCFCE7"/>' +
        '<circle cx="56" cy="56" r="28" fill="#BBF7D0"/>' +
        '<path d="M42 56l9 9 19-18" stroke="#16A34A" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"/>' +
        '<circle cx="22" cy="34" r="5" fill="#86EFAC"/>' +
        '<circle cx="88" cy="28" r="4" fill="#86EFAC"/>' +
        '<circle cx="84" cy="84" r="6" fill="#BBF7D0"/>' +
        '</svg>',
    },
    /** Filter = completed, but nothing has been completed yet */
    completed: {
      title:    'No completed tasks',
      subtitle: 'Check off a task and it will appear here.',
      svg: /* empty inbox tray */
        '<svg viewBox="0 0 112 112" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">' +
        '<circle cx="56" cy="56" r="52" fill="#F1F5F9"/>' +
        '<rect x="28" y="40" width="56" height="36" rx="8" fill="#E2E8F0" stroke="#CBD5E1" stroke-width="1.5"/>' +
        '<path d="M28 62h18l5 7h10l5-7h18" stroke="#94A3B8" stroke-width="2" stroke-linejoin="round" fill="none"/>' +
        '<rect x="40" y="50" width="32" height="4" rx="2" fill="#CBD5E1"/>' +
        '<rect x="44" y="58" width="24" height="4" rx="2" fill="#E2E8F0"/>' +
        '</svg>',
    },
    /** Search returned zero results */
    search: {
      title:    'No results found',
      subtitle: '', // set dynamically with the search term
      svg: /* magnifier with question mark */
        '<svg viewBox="0 0 112 112" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">' +
        '<circle cx="56" cy="56" r="52" fill="#FFF7ED"/>' +
        '<circle cx="50" cy="50" r="22" stroke="#FB923C" stroke-width="3"/>' +
        '<path d="M67 67l13 13" stroke="#FB923C" stroke-width="3" stroke-linecap="round"/>' +
        '<path d="M46 44c0-2.2 1.8-4 4-4s4 1.8 4 4-2 3-4 4v2" stroke="#FDBA74" stroke-width="2.5" stroke-linecap="round"/>' +
        '<circle cx="50" cy="55" r="1.5" fill="#FDBA74"/>' +
        '</svg>',
    },
  };

  /** Inject the correct illustration + copy into the empty-state panel. */
  const setEmptyState = (context, dynamicSubtitle) => {
    const cfg = EMPTY_STATES[context];
    // Safe: SVG strings are authored constants, not user data
    dom.emptyIllustration.innerHTML = cfg.svg;
    dom.emptyTitle.textContent    = cfg.title;
    dom.emptySubtitle.textContent = dynamicSubtitle ?? cfg.subtitle;
    dom.emptyState.classList.add('anim-empty');
  };

  /* ═══════════════════════════════════════════════════════════════
     10. FILTERING  (pure — returns a derived list, mutates nothing)
  ═══════════════════════════════════════════════════════════════ */

  const getVisible = () => {
    let list = [...state.tasks];

    // Status filter
    if (state.filter === 'active')    list = list.filter(t => !t.done);
    if (state.filter === 'completed') list = list.filter(t =>  t.done);

    // Live search (case-insensitive substring match on task text)
    if (state.search) {
      const q = state.search.toLowerCase();
      list = list.filter(t => t.text.toLowerCase().includes(q));
    }

    // Preserve insertion order (descending order field = newest first)
    list.sort((a, b) => b.order - a.order);
    return list;
  };

  /* ═══════════════════════════════════════════════════════════════
     11. DUE DATE BADGE HELPER
  ═══════════════════════════════════════════════════════════════ */

  /**
   * Given a due date string (YYYY-MM-DD), return { label, cls } for the badge.
   * Returns null when no due date is set.
   * All strings here are authored constants — never user data.
   */
  const dueBadge = (due) => {
    if (!due) return null;

    // Compare against local midnight so "today" is consistent regardless of time
    const today   = new Date(); today.setHours(0, 0, 0, 0);
    const dueDate = new Date(due + 'T00:00:00');
    const diffDays = Math.round((dueDate - today) / 86_400_000);

    if (diffDays < 0) {
      return { label: `Overdue · ${Math.abs(diffDays)}d`, cls: 'due-badge due-overdue' };
    }
    if (diffDays === 0) return { label: 'Due today',     cls: 'due-badge due-today'    };
    if (diffDays === 1) return { label: 'Due tomorrow',  cls: 'due-badge due-soon'     };
    if (diffDays <= 7)  return { label: `Due in ${diffDays}d`, cls: 'due-badge due-soon' };
    return {
      label: `Due ${dueDate.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`,
      cls: 'due-badge due-future',
    };
  };

  /** Render (or remove) the due badge inside a .task-meta container. */
  const syncDueBadge = (meta, task) => {
    // Remove any existing due badge first
    const existing = meta.querySelector('.due-badge');
    if (existing) existing.remove();

    const badge = dueBadge(task.due);
    if (!badge) return;

    // Build the badge element using textContent — no innerHTML
    const span = document.createElement('span');
    span.className = badge.cls;

    // Calendar icon SVG (authored constant)
    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    icon.setAttribute('viewBox', '0 0 16 16');
    icon.setAttribute('fill', 'currentColor');
    icon.setAttribute('class', 'w-3 h-3 flex-shrink-0');
    icon.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('fill-rule', 'evenodd');
    path.setAttribute('clip-rule', 'evenodd');
    path.setAttribute('d', 'M4 1.75a.75.75 0 0 1 1.5 0V3h5V1.75a.75.75 0 0 1 1.5 0V3A2.25 2.25 0 0 1 14.25 5.25v7.5A2.25 2.25 0 0 1 12 15H4A2.25 2.25 0 0 1 1.75 12.75v-7.5A2.25 2.25 0 0 1 4 3V1.75ZM3.25 7.5A.75.75 0 0 1 4 6.75h8a.75.75 0 0 1 0 1.5H4A.75.75 0 0 1 3.25 7.5Z');
    icon.appendChild(path);
    span.appendChild(icon);

    const text = document.createTextNode(badge.label);
    span.appendChild(text);

    meta.appendChild(span);
  };

  /* ═══════════════════════════════════════════════════════════════
     12. TASK CARD BUILDER
     !! SECURITY: user text is set ONLY via .textContent — never .innerHTML !!
  ═══════════════════════════════════════════════════════════════ */

  /** Clone template, populate with task data, return the <li>. */
  const buildTaskCard = (task) => {
    const tpl  = dom.taskTemplate.content.firstElementChild;
    const li   = tpl.cloneNode(true);

    li.dataset.id = task.id;

    // Priority stripe colour via data attribute (styled in CSS)
    const stripe = li.querySelector('.priority-stripe');
    if (stripe) stripe.dataset.p = task.priority ?? 'none';

    // Checkbox state
    const checkbox = li.querySelector('.task-checkbox');
    checkbox.checked = task.done;
    checkbox.setAttribute('aria-label',
      `Mark "${task.text}" ${task.done ? 'incomplete' : 'complete'}`);

    // ⚠️  XSS-safe: textContent only
    const label = li.querySelector('.task-label');
    label.textContent = task.text;
    if (task.done) label.classList.add('is-done');

    // Due date badge
    const meta = li.querySelector('.task-meta');
    syncDueBadge(meta, task);

    // Accessible li label (textContent — safe)
    li.setAttribute('aria-label', `Task: ${task.text}${task.done ? ' (completed)' : ''}`);

    // Entrance animation (only on newly inserted cards)
    li.classList.add('anim-task-enter');
    li.addEventListener('animationend', () => {
      li.classList.remove('anim-task-enter');
    }, { once: true });

    return li;
  };

  /* ═══════════════════════════════════════════════════════════════
     12. RENDER  (single centralized pipeline — called after every mutation)
  ═══════════════════════════════════════════════════════════════ */

  const render = () => {
    const visible   = getVisible();
    const totalCount     = state.tasks.length;
    const doneCount      = state.tasks.filter(t => t.done).length;
    const activeCount    = totalCount - doneCount;
    const pct            = totalCount ? Math.round((doneCount / totalCount) * 100) : 0;

    // ── Progress bar ──────────────────────────────────
    dom.progressBar.style.width = pct + '%';
    dom.progressBar.setAttribute('aria-valuenow', pct);
    dom.progressPct.textContent = pct + '%';

    // ── Tab count badges ──────────────────────────────
    dom.countAll.textContent       = totalCount;
    dom.countActive.textContent    = activeCount;
    dom.countCompleted.textContent = doneCount;

    // ── Clear-completed button visibility ─────────────
    dom.btnClearCompleted.classList.toggle('hidden', doneCount === 0);

    // ── Filter tab active state ───────────────────────
    $$('.filter-tab').forEach(btn => {
      const isActive = btn.dataset.filter === state.filter;
      btn.setAttribute('aria-selected', String(isActive));
    });

    // ── Empty state ───────────────────────────────────
    if (visible.length === 0) {
      dom.taskList.innerHTML = '';
      dom.emptyState.classList.remove('hidden');
      dom.emptyState.classList.add('flex');
      dom.emptyState.classList.remove('anim-empty');
      dom.emptyState.setAttribute('aria-hidden', 'false');

      if (state.search) {
        setEmptyState('search', `No tasks match "${state.search}".`);
      } else if (state.filter === 'completed') {
        setEmptyState('completed');
      } else if (state.filter === 'active') {
        setEmptyState('active');
      } else {
        setEmptyState('default');
      }
      return;
    }

    dom.emptyState.classList.add('hidden');
    dom.emptyState.classList.remove('flex');
    dom.emptyState.setAttribute('aria-hidden', 'true');

    // ── Diff-patch task list ──────────────────────────
    // Re-use existing <li> nodes in-place to preserve focus and avoid replaying animations.
    const visibleIds = new Set(visible.map(t => t.id));
    const existingMap = new Map();

    $$('li[data-id]', dom.taskList).forEach(el => {
      if (!visibleIds.has(el.dataset.id)) {
        el.remove();
      } else {
        existingMap.set(el.dataset.id, el);
      }
    });

    visible.forEach((task, index) => {
      let li = existingMap.get(task.id);

      if (li) {
        // Update existing card in-place (no re-clone, preserves focus)
        const checkbox = li.querySelector('.task-checkbox');
        checkbox.checked = task.done;
        checkbox.setAttribute('aria-label',
          `Mark "${task.text}" ${task.done ? 'incomplete' : 'complete'}`);

        const label = li.querySelector('.task-label');
        // Only update if text changed (avoids disrupting inline edit)
        if (label.textContent !== task.text && !li.classList.contains('is-editing')) {
          label.textContent = task.text;
        }
        label.classList.toggle('is-done', task.done);
        li.setAttribute('aria-label', `Task: ${task.text}${task.done ? ' (completed)' : ''}`);

        const stripe = li.querySelector('.priority-stripe');
        if (stripe) stripe.dataset.p = task.priority ?? 'none';

        // Sync due badge on existing card
        const meta = li.querySelector('.task-meta');
        syncDueBadge(meta, task);
      } else {
        li = buildTaskCard(task);
      }

      const currentAtIdx = dom.taskList.children[index];
      if (currentAtIdx !== li) {
        dom.taskList.insertBefore(li, currentAtIdx || null);
      }
    });
  };

  /* ═══════════════════════════════════════════════════════════════
     13. INLINE EDITING
  ═══════════════════════════════════════════════════════════════ */

  let _inlineEditId = null; // guard: only one task editable at a time

  /** Convert a task-label span into an <input> in-place. */
  const startInlineEdit = (li, task) => {
    if (_inlineEditId) return; // already editing elsewhere
    if (task.done) return;      // completed tasks are read-only

    _inlineEditId = task.id;
    li.classList.add('is-editing');
    li.setAttribute('draggable', 'false'); // lock drag during edit

    const label        = li.querySelector('.task-label');
    const originalText = task.text;

    // Build an inline input that inherits label styling
    const input = document.createElement('input');
    input.type      = 'text';
    input.maxLength = 200;
    input.className = 'inline-edit-input';
    input.setAttribute('aria-label', 'Edit task text');
    input.value = task.text; // safe — reflects stored (already-sanitized) value

    label.textContent = '';
    label.appendChild(input);
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);

    /** Save the edited text, or revert if blank. */
    const commit = () => {
      _inlineEditId = null;
      li.classList.remove('is-editing');
      li.setAttribute('draggable', 'true');

      const newText = input.value.trim();
      if (newText && newText !== originalText) {
        task.text = newText;
        save();
        announce(`Task updated to: ${newText}`);
        showToast('Task updated.', 'success');
      } else if (!newText) {
        // Empty → revert silently
        task.text = originalText;
      }
      render();
    };

    /** Cancel without saving. */
    const cancel = () => {
      _inlineEditId = null;
      li.classList.remove('is-editing');
      li.setAttribute('draggable', 'true');
      task.text = originalText;
      render();
    };

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter')  { e.preventDefault(); input.removeEventListener('blur', commit); commit(); }
      if (e.key === 'Escape') { e.preventDefault(); input.removeEventListener('blur', commit); cancel(); }
    });

    // blur = commit (clicking away persists the edit)
    input.addEventListener('blur', commit, { once: true });
  };

  /* ═══════════════════════════════════════════════════════════════
     14. EVENT DELEGATION  (single listener on #task-list)
     Covers: complete toggle, edit, delete, dblclick-to-edit
  ═══════════════════════════════════════════════════════════════ */

  dom.taskList.addEventListener('click', async (e) => {
    const li = e.target.closest('li[data-id]');
    if (!li) return;

    const task = state.tasks.find(t => t.id === li.dataset.id);
    if (!task) return;

    // ── Checkbox toggle ──────────────────────────
    if (e.target.closest('.checkbox-wrap')) {
      // A click on the <label> is re-dispatched by the browser as a second
      // click on the wrapped <input>. Both bubble to this delegated handler,
      // so without canceling the default action the task would be toggled
      // twice per click (net effect: nothing appears to happen).
      e.preventDefault();
      task.done = !task.done;
      save();
      render();
      const msg = task.done
        ? `Completed: ${task.text}`
        : `Marked active: ${task.text}`;
      announce(msg);
      if (task.done) showToast('Task completed! ✓', 'success');
      return;
    }

    // ── Edit button ──────────────────────────────
    if (e.target.closest('.btn-edit')) {
      startInlineEdit(li, task);
      return;
    }

    // ── Delete button ────────────────────────────
    if (e.target.closest('.btn-delete')) {
      const confirmed = await openConfirm(
        'Delete task?',
        'This action cannot be undone.'
      );
      if (!confirmed) return;

      // Remove from state immediately so concurrent renders cannot cancel deletion
      const idx = state.tasks.findIndex(t => t.id === task.id);
      if (idx !== -1) state.tasks.splice(idx, 1);
      save();
      announce(`Deleted task: ${task.text}`);
      showToast('Task deleted.', 'warning');

      // Animate exit, then re-sync DOM after animation completes
      li.classList.add('anim-task-exit');
      li.style.pointerEvents = 'none';

      li.addEventListener('animationend', () => {
        render();
      }, { once: true });
    }
  });

  /** Double-click on task label → trigger inline edit. */
  dom.taskList.addEventListener('dblclick', (e) => {
    const li = e.target.closest('li[data-id]');
    if (!li) return;
    const label = e.target.closest('.task-label');
    if (!label) return;
    const task = state.tasks.find(t => t.id === li.dataset.id);
    if (task) startInlineEdit(li, task);
  });

  /* ═══════════════════════════════════════════════════════════════
     15. ADD TASK FORM
  ═══════════════════════════════════════════════════════════════ */

  dom.addForm.addEventListener('submit', (e) => {
    e.preventDefault();

    // Sanitize: trim whitespace
    const text = dom.taskInput.value.trim();

    // Validation: prevent empty submissions → shake animation
    if (!text) {
      dom.taskInput.classList.add('anim-shake');
      dom.taskInput.addEventListener(
        'animationend',
        () => dom.taskInput.classList.remove('anim-shake'),
        { once: true }
      );
      dom.taskInput.focus();
      return;
    }

    // Build task object
    const maxOrder = state.tasks.reduce((m, t) => Math.max(m, t.order ?? 0), -1);
    const task = {
      id:        uid(),
      text,                      // already trimmed — stored as plain text
      done:      false,
      priority:  'none',
      due:       dom.dueInput.value || null,  // 'YYYY-MM-DD' or null
      createdAt: Date.now(),
      order:     maxOrder + 1,
    };

    state.tasks.push(task);
    save();

    // Reset form
    dom.taskInput.value  = '';
    dom.dueInput.value   = '';
    dom.charCount.textContent = '0 / 200';
    dom.taskInput.focus();

    render();
    announce(`Added task: ${text}`);
    showToast('Task added!', 'info');
  });

  /* ═══════════════════════════════════════════════════════════════
     16. CHARACTER COUNTER
  ═══════════════════════════════════════════════════════════════ */

  dom.taskInput.addEventListener('input', () => {
    const len = dom.taskInput.value.length;
    dom.charCount.textContent = `${len} / 200`;
    dom.charCount.classList.toggle('text-red-500', len > 180);
  });

  /* ═══════════════════════════════════════════════════════════════
     17. FILTER TABS  (delegated on the tablist container)
  ═══════════════════════════════════════════════════════════════ */

  document.querySelector('[role="tablist"]').addEventListener('click', (e) => {
    const btn = e.target.closest('.filter-tab');
    if (!btn) return;
    state.filter = btn.dataset.filter;
    render();
  });

  /* ═══════════════════════════════════════════════════════════════
     18. LIVE SEARCH  (debounced)
  ═══════════════════════════════════════════════════════════════ */

  let _searchTimer = null;

  dom.searchInput.addEventListener('input', () => {
    clearTimeout(_searchTimer);
    _searchTimer = setTimeout(() => {
      state.search = dom.searchInput.value.trim();
      render();
    }, 180);
  });

  /* ═══════════════════════════════════════════════════════════════
     19. CLEAR COMPLETED
  ═══════════════════════════════════════════════════════════════ */

  dom.btnClearCompleted.addEventListener('click', async () => {
    const count = state.tasks.filter(t => t.done).length;
    if (!count) return;

    const confirmed = await openConfirm(
      `Clear ${count} completed task${count > 1 ? 's' : ''}?`,
      'This action cannot be undone.'
    );
    if (!confirmed) return;

    state.tasks = state.tasks.filter(t => !t.done);
    save();
    render();
    announce(`Cleared ${count} completed task${count > 1 ? 's' : ''}.`);
    showToast(`Cleared ${count} completed task${count > 1 ? 's' : ''}.`, 'info');
  });

  /* ═══════════════════════════════════════════════════════════════
     20. DRAG & DROP  (manual reorder — delegated on task-list)
  ═══════════════════════════════════════════════════════════════ */

  let _dragSrcId = null;

  dom.taskList.addEventListener('dragstart', (e) => {
    const li = e.target.closest('li[data-id]');
    if (!li || li.classList.contains('is-editing')) return;
    _dragSrcId = li.dataset.id;
    li.classList.add('is-dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', _dragSrcId);
  });

  dom.taskList.addEventListener('dragend', () => {
    $$('li[data-id]', dom.taskList).forEach(el => {
      el.classList.remove('is-dragging', 'drag-target');
    });
    _dragSrcId = null;
  });

  dom.taskList.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const li = e.target.closest('li[data-id]');
    $$('li[data-id]', dom.taskList).forEach(el => el.classList.remove('drag-target'));
    if (li && li.dataset.id !== _dragSrcId) li.classList.add('drag-target');
  });

  dom.taskList.addEventListener('drop', (e) => {
    e.preventDefault();
    const target = e.target.closest('li[data-id]');
    if (!target || !_dragSrcId || target.dataset.id === _dragSrcId) return;

    // Reorder in the same descending order used by getVisible()
    const ordered = [...state.tasks].sort((a, b) => b.order - a.order);
    const srcIdx = ordered.findIndex(t => t.id === _dragSrcId);
    const tgtIdx = ordered.findIndex(t => t.id === target.dataset.id);
    if (srcIdx === -1 || tgtIdx === -1) return;

    const [moved] = ordered.splice(srcIdx, 1);
    ordered.splice(tgtIdx, 0, moved);
    // Re-assign descending order values to preserve new sequence
    ordered.forEach((t, i) => { t.order = ordered.length - 1 - i; });
    state.tasks = ordered;

    save();
    render();
  });

  /* ═══════════════════════════════════════════════════════════════
     21. GLOBAL KEYBOARD SHORTCUTS
  ═══════════════════════════════════════════════════════════════ */

  document.addEventListener('keydown', (e) => {
    const focused = document.activeElement?.tagName;

    // Escape: close confirm dialog if open
    if (e.key === 'Escape' && !dom.confirmBackdrop.classList.contains('hidden')) {
      closeConfirm(false);
      return;
    }

    // 'N' key (when not in a text field): jump to add-task input
    if ((e.key === 'n' || e.key === 'N') && !['INPUT','TEXTAREA','SELECT'].includes(focused)) {
      e.preventDefault();
      dom.taskInput.focus();
    }
  });

  /* ═══════════════════════════════════════════════════════════════
     22. LANGFLOW AI CHATBOT (Q&A over state.tasks)
  ═══════════════════════════════════════════════════════════════ */

  const LANGFLOW_CFG_KEY = 'tasklist_langflow_cfg';

  const loadLangflowCfg = () => {
    const defaults = { url: 'http://localhost:7860', flowId: '', apiKey: '' };
    try {
      const raw = localStorage.getItem(LANGFLOW_CFG_KEY);
      if (!raw) return defaults;
      const parsed = JSON.parse(raw);
      return {
        url:    (parsed.url || defaults.url).replace(/\/+$/, ''),
        flowId: parsed.flowId || '',
        apiKey: parsed.apiKey || '',
      };
    } catch {
      return defaults;
    }
  };

  let langflowCfg = loadLangflowCfg();
  dom.lfUrl.value    = langflowCfg.url;
  dom.lfFlowId.value = langflowCfg.flowId;
  dom.lfApiKey.value = langflowCfg.apiKey;

  const toggleChatPanel = (open) => {
    const isOpen = open ?? dom.chatPanel.classList.contains('hidden');
    dom.chatPanel.classList.toggle('hidden', !isOpen);
    dom.chatPanel.classList.toggle('flex', isOpen);
    dom.chatPanel.setAttribute('aria-hidden', String(!isOpen));
    dom.btnChatToggle.setAttribute('aria-expanded', String(isOpen));
    if (isOpen) {
      if (!langflowCfg.flowId) {
        dom.chatSettings.classList.remove('hidden');
        dom.btnChatSettings.setAttribute('aria-expanded', 'true');
        dom.lfFlowId.focus();
      } else {
        dom.chatInput.focus();
      }
    }
  };

  dom.btnChatToggle.addEventListener('click', () => toggleChatPanel());
  dom.btnChatClose.addEventListener('click',  () => toggleChatPanel(false));

  dom.btnChatSettings.addEventListener('click', () => {
    const show = dom.chatSettings.classList.contains('hidden');
    dom.chatSettings.classList.toggle('hidden', !show);
    dom.btnChatSettings.setAttribute('aria-expanded', String(show));
  });

  dom.btnLfSave.addEventListener('click', () => {
    const url    = (dom.lfUrl.value.trim() || 'http://localhost:7860').replace(/\/+$/, '');
    const flowId = dom.lfFlowId.value.trim();
    const apiKey = dom.lfApiKey.value.trim();

    langflowCfg = { url, flowId, apiKey };
    try {
      localStorage.setItem(LANGFLOW_CFG_KEY, JSON.stringify(langflowCfg));
    } catch { /* ignore */ }

    dom.chatSettings.classList.add('hidden');
    dom.btnChatSettings.setAttribute('aria-expanded', 'false');
    showToast('Pengaturan Langflow disimpan.', 'success');
    dom.chatInput.focus();
  });

  /** Append a message bubble to the chat log using textContent (XSS-safe). */
  const appendChatMessage = (text, role = 'bot') => {
    const el = document.createElement('div');
    const roleClass = role === 'user'
      ? 'chat-msg-user'
      : role === 'error'
        ? 'chat-msg-error'
        : 'chat-msg-bot';
    el.className = `chat-msg ${roleClass}`;
    el.textContent = text;
    dom.chatMessages.appendChild(el);
    dom.chatMessages.scrollTop = dom.chatMessages.scrollHeight;
    return el;
  };

  /** Format state.tasks into a compact, readable context block for Langflow. */
  const buildTasksContext = () => {
    const today = new Date().toISOString().slice(0, 10);
    const ordered = [...state.tasks].sort((a, b) => b.order - a.order);

    if (ordered.length === 0) {
      return `Tanggal hari ini: ${today}\nDaftar Task: (kosong, belum ada task)`;
    }

    const doneCount = ordered.filter(t => t.done).length;
    const lines = ordered.map((t, i) => {
      const status = t.done ? 'SELESAI' : 'BELUM';
      const due    = t.due ? `, due: ${t.due}` : '';
      const prio   = t.priority && t.priority !== 'none' ? `, priority: ${t.priority}` : '';
      return `${i + 1}. [${status}] ${t.text}${due}${prio}`;
    });

    return [
      `Tanggal hari ini: ${today}`,
      `Ringkasan: ${ordered.length} total (${ordered.length - doneCount} aktif, ${doneCount} selesai)`,
      'Daftar Task:',
      ...lines,
    ].join('\n');
  };

  /** Extract reply string from Langflow /api/v1/run/{flow_id} response. */
  const extractLangflowReply = (data) => {
    const out = data?.outputs?.[0]?.outputs?.[0];
    return (
      out?.results?.message?.text ??
      out?.results?.message?.data?.text ??
      out?.artifacts?.message ??
      out?.outputs?.message?.message ??
      out?.messages?.[0]?.message ??
      null
    );
  };

  const askLangflow = async (question) => {
    if (!langflowCfg.flowId) {
      throw new Error('Flow ID belum diisi. Buka ikon pengaturan (⚙) untuk mengisi Flow ID Langflow.');
    }

    const endpoint = `${langflowCfg.url}/api/v1/run/${encodeURIComponent(langflowCfg.flowId)}`;
    const headers = { 'Content-Type': 'application/json' };
    if (langflowCfg.apiKey) headers['x-api-key'] = langflowCfg.apiKey;

    const payload = {
      input_value: `${buildTasksContext()}\n\nPertanyaan User:\n${question}`,
      output_type: 'chat',
      input_type:  'chat',
    };

    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      throw new Error(`Langflow merespons status ${res.status}. Pastikan server & Flow ID benar.`);
    }

    const data = await res.json();
    const reply = extractLangflowReply(data);
    if (!reply) {
      throw new Error('Respons Langflow tidak berisi teks pesan. Pastikan komponen akhir adalah Chat Output.');
    }
    return reply;
  };

  dom.chatForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const question = dom.chatInput.value.trim();
    if (!question) return;

    dom.chatInput.value = '';
    appendChatMessage(question, 'user');

    const thinkingEl = appendChatMessage('Mengetik…', 'bot');
    dom.btnChatSend.disabled = true;
    dom.chatInput.disabled   = true;

    try {
      const reply = await askLangflow(question);
      thinkingEl.textContent = reply;
    } catch (err) {
      thinkingEl.className = 'chat-msg chat-msg-error';
      thinkingEl.textContent = err instanceof TypeError
        ? `Gagal terhubung ke ${langflowCfg.url}. Pastikan Langflow berjalan dan CORS diizinkan.`
        : err.message;
    } finally {
      dom.btnChatSend.disabled = false;
      dom.chatInput.disabled   = false;
      dom.chatInput.focus();
      dom.chatMessages.scrollTop = dom.chatMessages.scrollHeight;
    }
  });

  /* ═══════════════════════════════════════════════════════════════
     23. INIT
  ═══════════════════════════════════════════════════════════════ */

  initTheme();
  load();
  render();
  loadFromAstra();

})();
