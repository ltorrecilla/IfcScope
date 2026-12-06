// qcp-boot.js: page controller of the audit features (Quality Report and
// Attributes Explorer).
//
// Role: creates the QcpAudit controller and wires it to the page: engine
// attach, 3D selection to table rows, model scope menu, section switching,
// class and Pset menus, rules loading, toolbar, edit mode, exports, saving the
// audited IFC, and the explorer docked under the 3D viewer.
// Contract: call initQcpBoot({ log }) once, before main.js runs, so the
// engine-ready listener is in place before the first model loads.
// Input:    log(message, type), the loader-screen log of the page.
// Returns:  { audit, ensureParsed }. External Data uses both.
// Exposes:  window.qcpAudit, window.jumpToClass(className).
// Reads:    window.__cooModels, window.__pendingIfcFile, window.Tabulator.
// State:    private to initQcpBoot. Scope: qcpScopeIds, qcpScopeUser,
//           qcpModelsMenu. Table: selectedPsets, rulesActive, qcheckActive,
//           editActive, issuesOnly, editWarnShown. Dock: explorerDocked,
//           outlinerOn.
// Listens:  qcp-engine-ready, qcp-selection, coo-active-model,
//           viewer-mode-changed, languageLoaded, document click and keydown,
//           window pointer events (dock resize); one MutationObserver on the
//           three built-in sections. All for the page lifetime.
// Rule:     one model in scope gives the editable table; two or more give the
//           federated read-only table.

import { QcpAudit } from './qcp-audit.js';
import { setScrollLock, enterAuditLayout, hideAppSections, isVisible } from './viewer-layout.js';

export const QCP_BOOT_BUILD = 1; // v1: moved out of the page, no behaviour change

const $ = (id) => document.getElementById(id);
// UI text: window.t from common.js (current language, English fallback)
const i18n = (key, fallback, vars) => (typeof window.t === 'function' ? window.t(key, fallback, vars) : fallback);

// Create the audit controller and wire every audit control of the page.
export function initQcpBoot({ log }) {
  // ---- controller (table -> #tabulator-grid; dashboard uses the static board) ----
  const audit = new QcpAudit({
    tableMount: $('tabulator-grid'),
    dashboardMount: null, // static board (#quality-report-section) is filled by id
    Tabulator: window.Tabulator,
    onStatus: (m) => { const s = $('dashboard-loader-text'); if (s) s.textContent = m; },
    onClassesLoaded: (classes) => {
      const sel = $('tbClassSelect');
      if (!sel) return;
      sel.innerHTML = '<option value="" disabled selected>Select an IFC Class...</option>' +
        classes.map((c) => `<option value="${c.name}">${c.name} (${c.count} instances)</option>`).join('');
    },
    onDirtyChange: (dirty) => { if ($('btnSaveTableIfc')) $('btnSaveTableIfc').disabled = !dirty; },
    onHistoryChange: ({ canUndo, canRedo }) => {
      if ($('btnUndo')) $('btnUndo').disabled = !canUndo;
      if ($('btnRedo')) $('btnRedo').disabled = !canRedo;
    },
  });
  window.qcpAudit = audit;

  // ---- 3D engine hook (main.js dispatches after Fragments loads) ----
  // window.dispatchEvent(new CustomEvent('qcp-engine-ready',{detail:{components,world,THREE,OBC,OBF,model}}))
  window.addEventListener('qcp-engine-ready', async (e) => {
    try {
      audit.attachViewer(e.detail || {});
      if (e.detail && e.detail.model) { audit.setFragmentsModel(e.detail.model); await audit.buildViewerBridge(); }
      renderQcpModelsLabel();
    } catch (err) { console.warn('[qcp] viewer attach failed', err); }
  });

  // ---- 3D viewer -> explorer row sync ----
  // main.js should dispatch on selection:
  //   window.dispatchEvent(new CustomEvent('qcp-selection',{detail:{localIds: state.selectedExpressIDs}}))
  window.addEventListener('qcp-selection', (e) => {
    const ids = e.detail && (e.detail.localIds || e.detail.ids);
    if (ids) audit.onExternalSelect(Array.isArray(ids) ? ids : [ids]);
  });

  // ---- model scope (multi-select, mirrors the External Data panel) ----
  // One entry per loaded model from the coordination registry. DEFAULT:
  // every model sharing the ACTIVE model's discipline tag (an ARC table
  // must not silently mix STR "doors"). 1 model in scope = normal
  // editable explorer; 2+ = federated read-only view with a Model column.
  let qcpScopeIds = null;      // null = auto (discipline default); [registryId]
  let qcpScopeUser = false;    // true once the user commits a choice
  let qcpModelsMenu = null;

  function qcpEntries() {
    return (window.__cooModels?.list?.() || []).map((m) => ({
      id: m.id,
      label: m.fileName + (m.tag ? ' [' + String(m.tag).toUpperCase() + ']' : ''),
      fileName: m.fileName,
      tag: String(m.tag || '').toUpperCase(),
      active: !!m.active,
    }));
  }
  function qcpDefaultScope(entries) {
    if (entries.length < 2) return entries.map((e) => e.id);
    const act = entries.find((e) => e.active) || entries[0];
    const same = entries.filter((e) => e.tag === act.tag).map((e) => e.id);
    return same.length ? same : entries.map((e) => e.id);
  }
  function qcpCurrentScope(entries) {
    if (qcpScopeUser && Array.isArray(qcpScopeIds)) {
      const valid = qcpScopeIds.filter((id) => entries.some((e) => e.id === id));
      if (valid.length) return valid;
    }
    return qcpDefaultScope(entries);
  }
  function renderQcpModelsLabel() {
    const lbl = $('qcp-models-label');
    if (!lbl) return;
    const entries = qcpEntries();
    if (!entries.length) {
      const f = window.__pendingIfcFile;
      lbl.textContent = (f && f.name) || audit.fileName || i18n('tbNoModel', 'No model');
      return;
    }
    const scope = qcpCurrentScope(entries);
    if (entries.length === 1) { lbl.textContent = entries[0].label; return; }
    lbl.textContent = scope.length === entries.length
      ? i18n('tbAllModelsN', 'All models ({n})', { n: entries.length })
      : i18n('tbNOfModels', '{n}/{total} models', { n: scope.length, total: entries.length });
  }
  document.addEventListener('languageLoaded', () => renderQcpModelsLabel());
  // The menu stays open while models are ticked (same as the Pset menu).
  // The scope is applied ONCE, when the menu closes (outside click, the
  // button again, Esc): every change can re-parse whole IFC files, so one
  // reload per click would be slow. The label follows every click.
  function closeQcpModelsMenu() {
    if (!qcpModelsMenu) return;
    const menu = qcpModelsMenu;
    qcpModelsMenu = null;
    menu.remove();
    if (closeQcpModelsMenu._outside) {
      document.removeEventListener('mousedown', closeQcpModelsMenu._outside);
      closeQcpModelsMenu._outside = null;
    }
    if (closeQcpModelsMenu._key) {
      document.removeEventListener('keydown', closeQcpModelsMenu._key, true);
      closeQcpModelsMenu._key = null;
    }
    const pending = menu.__pending;
    if (pending) {
      qcpScopeUser = true;
      qcpScopeIds = pending.length ? pending : menu.__allIds; // nothing ticked = all
      applyQcpScope().catch((err) => console.warn('[qcp] scope apply failed', err));
    }
    renderQcpModelsLabel();
  }
  function openQcpModelsMenu() {
    if (qcpModelsMenu) { closeQcpModelsMenu(); return; }
    const entries = qcpEntries();
    const btn = $('qcp-models-btn');
    if (!btn || !entries.length) return;
    const allIds = entries.map((e) => e.id);
    const start = qcpCurrentScope(entries);
    const picked = new Set(start);
    const menu = document.createElement('div');
    menu.dataset.viewerTheme = '';
    menu.dataset.viewerDataTheme = '';
    menu.className = 'fixed z-[300] w-64 max-h-72 overflow-y-auto scrollbar-thin bg-white border border-slate-300 rounded-md shadow-xl p-1.5 text-xs flex flex-col gap-0.5';
    menu.__allIds = allIds;
    menu.__pending = null;
    const boxes = new Map();
    const mkRow = (label, bold) => {
      const row = document.createElement('label');
      row.className = 'flex items-center gap-2 px-1.5 py-1 hover:bg-slate-50 rounded cursor-pointer' + (bold ? ' font-semibold border-b border-slate-100' : '');
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.className = 'accent-blue-600 shrink-0';
      const span = document.createElement('span');
      span.className = 'truncate'; span.textContent = label;
      row.appendChild(box); row.appendChild(span);
      menu.appendChild(row);
      return box;
    };
    const allBox = mkRow(i18n('tbAllModels', 'All models'), true);
    // ticks, the "All models" state and the button label follow every click
    const sync = () => {
      for (const [id, b] of boxes) b.checked = picked.has(id);
      allBox.checked = picked.size === allIds.length;
      allBox.indeterminate = picked.size > 0 && picked.size < allIds.length;
      const same = picked.size === start.length && start.every((id) => picked.has(id));
      menu.__pending = same ? null : allIds.filter((id) => picked.has(id));
      const lbl = $('qcp-models-label');
      if (lbl) lbl.textContent = picked.size === allIds.length
        ? i18n('tbAllModelsN', 'All models ({n})', { n: allIds.length })
        : i18n('tbNOfModels', '{n}/{total} models', { n: picked.size, total: allIds.length });
    };
    allBox.addEventListener('change', () => {
      picked.clear();
      if (allBox.checked) allIds.forEach((id) => picked.add(id));
      sync();
    });
    for (const e of entries) {
      const box = mkRow(e.label, false);
      boxes.set(e.id, box);
      box.addEventListener('change', () => {
        if (box.checked) picked.add(e.id); else picked.delete(e.id);
        sync();
      });
    }
    sync();
    document.body.appendChild(menu);
    const r = btn.getBoundingClientRect();
    menu.style.top = (r.bottom + 4) + 'px';
    menu.style.left = Math.min(r.left, window.innerWidth - 270) + 'px';
    qcpModelsMenu = menu;
    setTimeout(() => {
      if (qcpModelsMenu !== menu) return; // closed again meanwhile
      closeQcpModelsMenu._outside = (ev) => {
        if (ev.target?.closest?.('[data-theme-toggle], #theme-toggle')) return;
        if (qcpModelsMenu && !qcpModelsMenu.contains(ev.target) && !btn.contains(ev.target)) closeQcpModelsMenu();
      };
      closeQcpModelsMenu._key = (ev) => { if (ev.key === 'Escape') closeQcpModelsMenu(); };
      document.addEventListener('mousedown', closeQcpModelsMenu._outside);
      document.addEventListener('keydown', closeQcpModelsMenu._key, true);
    }, 0);
  }
  $('qcp-models-btn') && $('qcp-models-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    openQcpModelsMenu();
  });

  // Applies the current scope: 1 model = single editable mode (that model
  // becomes ACTIVE); 2+ = federated read-only, models parsed sequentially.
  async function applyQcpScope() {
    const entries = qcpEntries();
    const scope = qcpCurrentScope(entries);
    renderQcpModelsLabel();
    if (!entries.length) return; // no coordination registry: plain single-file mode
    const scoped = entries.filter((e) => scope.includes(e.id));
    if (scoped.length <= 1) {
      const one = scoped[0] || entries.find((e) => e.active) || entries[0];
      audit.setFederationScope(null);
      if (one && window.__cooModels) window.__cooModels.setActive(one.id);
      await ensureParsed();
      if (audit.currentClass) { audit.showClass(audit.currentClass, currentPsets()); showTable(); }
      return;
    }
    // federated: hand File objects to the audit layer (sequential parses)
    const fedEntries = scoped.map((e) => {
      const raw = window.__cooModels?.raw?.(e.id);
      return { id: e.id, label: e.fileName, file: raw?.file || null };
    }).filter((e) => e.file);
    if (fedEntries.length < 2) {
      log('Federated view needs the original files of at least 2 models.', 'warn');
      return;
    }
    audit.setFederationScope(fedEntries);
    $('dashboard-loader') && $('dashboard-loader').classList.replace('hidden', 'flex');
    try {
      await audit.ensureFederationScan((m) => {
        const s = $('dashboard-loader-text'); if (s) s.textContent = m;
        log(m);
      });
    } finally {
      $('dashboard-loader') && $('dashboard-loader').classList.replace('flex', 'hidden');
    }
    // class dropdown = union across the scope
    const classes = audit.getClasses();
    const sel = $('tbClassSelect');
    if (sel) {
      const keep = audit.currentClass && classes.some((c) => c.name === audit.currentClass) ? audit.currentClass : '';
      sel.innerHTML = '<option value="" disabled ' + (keep ? '' : 'selected') + '>Select an IFC Class...</option>' +
        classes.map((c) => `<option value="${c.name}" ${c.name === keep ? 'selected' : ''}>${c.name} (${c.count} instances)</option>`).join('');
    }
    // read-only in federation: drop edit mode if it was on
    if (editActive) { $('btnToggleEdit') && $('btnToggleEdit').click(); }
    if (audit.currentClass && classes.some((c) => c.name === audit.currentClass)) {
      buildPsetMenu(audit.currentClass);
      await audit.showClass(audit.currentClass, currentPsets());
      showTable();
      log('Federated explorer: ' + fedEntries.length + ' models, read-only.', 'info');
    } else {
      log('Federated explorer active (' + fedEntries.length + ' models). Pick an IFC Class.', 'info');
    }
  }

  // active model changed anywhere (models panel, select): the parsed text
  // belongs to the previous model — drop it, reparse lazily on next use
  window.addEventListener('coo-active-model', (e) => {
    const f = e.detail?.file;
    if (audit.model && f && audit.fileName !== f.name) {
      audit.model = null; // discard old text model (memory + correctness)
    }
    renderQcpModelsLabel();
  });

  async function ensureParsed() {
    const f = window.__pendingIfcFile;
    // parsed AND still the active model's text -> reuse
    if (audit.model && (!f || audit.fileName === f.name)) return true;
    if (!f) return !!audit.model;
    log('Parsing IFC structure: ' + f.name + '…');
    await audit.loadIfcText(await f.text(), f.name);
    log('Parse complete.', 'success');
    renderQcpModelsLabel();
    // explorer tools that don't need a rules file
    ['btnToggleEdit', 'btnExportMenu', 'btnClearFilters', 'btnFilterIssues', 'btnRunIntegrity'].forEach((id) => { if ($(id)) $(id).disabled = false; });
    return true;
  }

  // ============ VIEW MANAGER ============
  // Aligns with main.js: it shows intro via inline display, and viewer/tree
  // via the `hidden` class, and owns layout (setLayoutForFullscreen/Standard).
  // So we hide its sections the SAME way (never inline display on viewer/tree),
  // and on return we touch ONLY our audit views + scroll lock, main.js
  // restores its sections and layout itself.
  const auditNavs = ['nav-quality', 'nav-explorer'];
  const appNavs = ['nav-setup', 'nav-tree', 'nav-viewer'];

  function hideAuditViews() {
    ['quality-report-section', 'editorSection', 'compact-toolbar'].forEach((id) => {
      const el = $(id); if (!el) return;
      el.style.display = 'none'; el.classList.add('hidden'); el.classList.remove('flex');
    });
    auditNavs.forEach((id) => $(id) && $(id).classList.remove('active'));
    if (window.__extHideSection) window.__extHideSection();
  }

  async function showQuality() {
    if ($('nav-quality') && $('nav-quality').disabled) return;
    if (!(await ensureParsed())) return;
    hideAppSections();
    enterAuditLayout();
    setScrollLock(false);
    const tb = $('compact-toolbar'); tb.style.display = 'none'; tb.classList.add('hidden'); tb.classList.remove('flex');
    const ed = $('editorSection'); ed.style.display = 'none'; ed.classList.add('hidden'); ed.classList.remove('flex');
    const qs = $('quality-report-section'); qs.classList.remove('hidden'); qs.classList.add('flex'); qs.style.display = 'flex';
    appNavs.forEach((id) => $(id) && $(id).classList.remove('active'));
    $('nav-explorer') && $('nav-explorer').classList.remove('active');
    $('nav-quality') && $('nav-quality').classList.add('active');
    if (window.lucide) window.lucide.createIcons();
  }

  async function showExplorer() {
    if ($('nav-explorer') && $('nav-explorer').disabled) return;
    if (!(await ensureParsed())) return;
    hideAppSections();
    enterAuditLayout();
    setScrollLock(true);
    const qs = $('quality-report-section'); qs.style.display = 'none'; qs.classList.add('hidden'); qs.classList.remove('flex');
    const tb = $('compact-toolbar'); tb.classList.remove('hidden'); tb.classList.add('flex'); tb.style.display = 'flex';
    const ed = $('editorSection'); ed.classList.remove('hidden', 'qcp-dock'); ed.classList.add('flex'); ed.style.display = 'flex';
    appNavs.forEach((id) => $(id) && $(id).classList.remove('active'));
    $('nav-quality') && $('nav-quality').classList.remove('active');
    $('nav-explorer') && $('nav-explorer').classList.add('active');
    requestAnimationFrame(() => audit.table.resize());
    if (window.lucide) window.lucide.createIcons();
  }

  $('nav-quality') && $('nav-quality').addEventListener('click', showQuality);
  $('nav-explorer') && $('nav-explorer').addEventListener('click', showExplorer);
  $('open-explorer-btn') && $('open-explorer-btn').addEventListener('click', () => { log('Opening Attributes Explorer…'); showExplorer(); });
  // Returning to a built-in tab: just unlock scroll. The MutationObserver
  // (defined below) hides the audit views when main.js reveals its section.
  appNavs.forEach((id) => $(id) && $(id).addEventListener('click', () => setScrollLock(false)));

  // jump from a dashboard class bar straight into the explorer for that class
  window.jumpToClass = (cName) => {
    showExplorer().then(() => {
      const sel = $('tbClassSelect');
      if (sel) { sel.value = cName; }
      audit.showClass(cName, currentPsets());
      showTable();
    });
  };

  // ============ EXPLORER TABLE PLUMBING ============
  function showTable() {
    const tc = $('table-container'); const ph = $('editor-placeholder');
    if (tc) { tc.style.display = 'flex'; }
    if (ph) ph.style.display = 'none';
    requestAnimationFrame(() => audit.table.resize());
  }

  // ---- Pset multi-select menu ----
  let selectedPsets = ['ALL'];
  function currentPsets() { return selectedPsets.includes('ALL') ? ['ALL'] : selectedPsets.slice(); }
  function buildPsetMenu(cName) {
    const menu = $('tbPsetMenu'); if (!menu) return;
    const psets = audit.getPsetsForClass(cName);
    selectedPsets = ['ALL'];
    const row = (val, label, checked) =>
      `<label class="flex items-center gap-2 px-2 py-1 hover:bg-slate-50 rounded cursor-pointer">
         <input type="checkbox" class="qcp-pset-cb accent-blue-600" value="${val}" ${checked ? 'checked' : ''}> <span class="truncate">${label}</span>
       </label>`;
    menu.innerHTML = row('ALL', 'All Psets', true) + psets.map((p) => row(p, p, false)).join('');
    $('tbPsetBtnText').textContent = i18n('tbAllPsets', 'All Psets');
    menu.querySelectorAll('.qcp-pset-cb').forEach((cb) => cb.addEventListener('change', onPsetChange));
  }
  function onPsetChange(e) {
    const menu = $('tbPsetMenu');
    const all = menu.querySelector('.qcp-pset-cb[value="ALL"]');
    if (e.target.value === 'ALL' && e.target.checked) {
      menu.querySelectorAll('.qcp-pset-cb').forEach((cb) => { if (cb.value !== 'ALL') cb.checked = false; });
      selectedPsets = ['ALL'];
    } else {
      if (all) all.checked = false;
      selectedPsets = Array.from(menu.querySelectorAll('.qcp-pset-cb:checked')).map((cb) => cb.value).filter((v) => v !== 'ALL');
      if (selectedPsets.length === 0) { if (all) all.checked = true; selectedPsets = ['ALL']; }
    }
    renderPsetBtnText();
    const c = $('tbClassSelect').value;
    if (c) { audit.showClass(c, currentPsets()); showTable(); }
  }
  function renderPsetBtnText() {
    const el = $('tbPsetBtnText');
    if (!el) return;
    el.textContent = selectedPsets.includes('ALL')
      ? i18n('tbAllPsets', 'All Psets')
      : i18n('tbNPsets', '{n} Pset(s)', { n: selectedPsets.length });
  }
  document.addEventListener('languageLoaded', () => { if (typeof selectedPsets !== 'undefined' && !selectedPsets.includes('ALL')) renderPsetBtnText(); });
  $('tbPsetBtn') && $('tbPsetBtn').addEventListener('click', () => $('tbPsetMenu').classList.toggle('hidden'));
  document.addEventListener('click', (e) => {
    if (e.target?.closest?.('[data-theme-toggle], #theme-toggle')) return;
    const w = $('tbPsetWrapper'); if (w && !w.contains(e.target)) $('tbPsetMenu').classList.add('hidden');
    const em = $('exportMenuOptions'); const eb = $('btnExportMenu');
    if (em && eb && !eb.parentElement.contains(e.target)) em.classList.add('hidden');
  });

  // ---- class select ----
  $('tbClassSelect') && $('tbClassSelect').addEventListener('change', (e) => {
    const c = e.target.value; if (!c) return;
    buildPsetMenu(c);
    audit.showClass(c, currentPsets());
    showTable();
  });

  // ---- rules ----
  $('rulesInput') && $('rulesInput').addEventListener('change', async (e) => {
    const f = e.target.files && e.target.files[0]; if (!f) return;
    if (!(await ensureParsed())) return;
    $('dashboard-loader') && $('dashboard-loader').classList.replace('hidden', 'flex');
    await audit.loadRulesFile(f);
    $('dashboard-loader') && $('dashboard-loader').classList.replace('flex', 'hidden');
    const enable = (id) => { if ($(id)) $(id).disabled = false; };
    ['btnRunGlobalInspection', 'btnToggleRules', 'btnToggleQCheck', 'btnExportMenu', 'btnClearFilters', 'btnToggleEdit'].forEach(enable);
    if ($('tbRulesText')) $('tbRulesText').textContent = audit.ruleSet ? audit.ruleSet.format : i18n('tbRules', 'Rules');
    if ($('editor-rules-status')) $('editor-rules-status').classList.remove('hidden');
    if (audit.ruleSet && audit.ruleSet.qcheckRules.length && $('editor-qcheck-status')) $('editor-qcheck-status').classList.remove('hidden');
    const c = $('tbClassSelect').value; if (c) { audit.showClass(c, currentPsets()); showTable(); }
  });

  $('btnRunGlobalInspection') && $('btnRunGlobalInspection').addEventListener('click', () => {
    $('dashboard-loader') && $('dashboard-loader').classList.replace('hidden', 'flex');
    requestAnimationFrame(() => {
      audit.rerunInspection(); // re-apply current rules + run the full analysis
      $('dashboard-loader') && $('dashboard-loader').classList.replace('flex', 'hidden');
    });
  });

  // Spatial Integrity card, rules-free analysis (no IDS / QCheck needed).
  $('btnRunIntegrity') && $('btnRunIntegrity').addEventListener('click', async () => {
    const btn = $('btnRunIntegrity');
    btn.disabled = true;
    $('dashboard-loader') && $('dashboard-loader').classList.replace('hidden', 'flex');
    try {
      if (await ensureParsed()) audit.runIntegrityOnly();
    } catch (err) {
      console.warn('[qcp] integrity analysis failed', err);
    }
    $('dashboard-loader') && $('dashboard-loader').classList.replace('flex', 'hidden');
    btn.disabled = false;
  });

  // ---- toolbar controls ----
  $('global-search') && $('global-search').addEventListener('input', (e) => audit.table.setSearch(e.target.value));
  $('btnClearFilters') && $('btnClearFilters').addEventListener('click', () => {
    audit.table.clearFilters();
    if ($('global-search')) $('global-search').value = '';
    if (issuesOnly) { issuesOnly = false; audit.table.setFilterIssuesOnly(false); paintToggle($('btnFilterIssues'), false); }
  });
  $('btnUndo') && $('btnUndo').addEventListener('click', () => audit.undo());
  $('btnRedo') && $('btnRedo').addEventListener('click', () => audit.redo());

  // Keyboard undo/redo. Only acts in edit mode and never while focus is in a
  // text field or an open cell editor (so native text undo keeps working).
  document.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    if (!audit || !audit.table || !audit.table.editable) return;
    const t = e.target, tag = t && t.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (t && t.isContentEditable)) return;
    const k = (e.key || '').toLowerCase();
    if (k === 'z' && !e.shiftKey) {
      if ($('btnUndo') && !$('btnUndo').disabled) { e.preventDefault(); audit.undo(); }
    } else if (k === 'y' || (k === 'z' && e.shiftKey)) {
      if ($('btnRedo') && !$('btnRedo').disabled) { e.preventDefault(); audit.redo(); }
    }
  });

  // Acknowledge modal: blocks until the user clicks the button (or Enter/Esc).
  let editWarnShown = false;
  function qcpAcknowledge(msg, title = 'Notice', btnLabel = 'I understand') {
    let ov = $('qcp-modal');
    if (!ov) {
      ov = document.createElement('div');
      ov.id = 'qcp-modal';
      ov.dataset.viewerTheme = '';
      ov.dataset.viewerDataTheme = '';
      ov.className = 'fixed inset-0 z-[9999] hidden items-center justify-center bg-black/40 backdrop-blur-sm';
      ov.innerHTML =
        '<div role="dialog" aria-modal="true" aria-labelledby="qcp-modal-title" class="w-[min(92vw,420px)] bg-white rounded-xl shadow-2xl border border-slate-200 p-5">' +
        '<div class="flex items-start gap-3">' +
        '<div class="shrink-0 mt-0.5 w-9 h-9 rounded-full bg-amber-50 flex items-center justify-center"><i data-lucide="alert-triangle" class="w-5 h-5 text-amber-500"></i></div>' +
        '<div class="flex-1 min-w-0"><h3 id="qcp-modal-title" class="text-sm font-semibold text-slate-800"></h3><p id="qcp-modal-msg" class="mt-1 text-[13px] leading-relaxed text-slate-600"></p></div>' +
        '</div>' +
        '<div class="mt-5 flex justify-end"><button id="qcp-modal-ok" class="px-4 py-2 rounded-lg bg-accent text-white text-sm font-medium hover:opacity-90 transition">' + btnLabel + '</button></div>' +
        '</div>';
      document.body.appendChild(ov);
    }
    $('qcp-modal-title').textContent = title;
    $('qcp-modal-msg').textContent = msg;
    $('qcp-modal-ok').textContent = btnLabel;
    if (window.lucide) window.lucide.createIcons();
    const onKey = (e) => {
      if (e.key === 'Enter' || e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
    };
    const close = () => {
      ov.classList.add('hidden'); ov.classList.remove('flex');
      document.removeEventListener('keydown', onKey, true);
    };
    $('qcp-modal-ok').onclick = close;
    ov.classList.remove('hidden'); ov.classList.add('flex');
    document.addEventListener('keydown', onKey, true);
    setTimeout(() => { const b = $('qcp-modal-ok'); if (b) b.focus(); }, 0);
  }

  let rulesActive = true, qcheckActive = true, editActive = false, issuesOnly = false;
  function paintToggle(btn, on) { if (!btn) return; btn.classList.toggle('bg-accent', on); btn.classList.toggle('text-white', on); btn.classList.toggle('border-accent', on); }
  $('btnToggleRules') && $('btnToggleRules').addEventListener('click', () => { rulesActive = !rulesActive; audit.setRulesActive(rulesActive); paintToggle($('btnToggleRules'), rulesActive); });
  $('btnToggleQCheck') && $('btnToggleQCheck').addEventListener('click', () => { qcheckActive = !qcheckActive; audit.setQcheckActive(qcheckActive); paintToggle($('btnToggleQCheck'), qcheckActive); });
  paintToggle($('btnToggleRules'), true); paintToggle($('btnToggleQCheck'), true);

  document.addEventListener('languageLoaded', () => {
    const tx = $('textToggleEdit');
    if (tx && editActive) tx.textContent = i18n('tbEditing', 'Editing');
  });
  $('btnToggleEdit') && $('btnToggleEdit').addEventListener('click', () => {
    editActive = !editActive; audit.setEditable(editActive);
    const ic = $('iconToggleEditWrapper'), tx = $('textToggleEdit');
    if (ic) ic.innerHTML = `<i data-lucide="${editActive ? 'lock-open' : 'lock'}" class="w-4 h-4 mr-1.5 ${editActive ? 'text-accent' : 'text-slate-400'}"></i>`;
    if (tx) tx.textContent = editActive ? i18n('tbEditing', 'Editing') : i18n('tbEdit', 'Edit');
    if (window.lucide) window.lucide.createIcons();
    if (editActive && !editWarnShown) {
      editWarnShown = true;
      qcpAcknowledge('Table edits are not reflected in the 3D viewer. Save the audited IFC and load it again to see the changes in 3D.', 'Edit mode enabled');
    }
  });

  $('btnFilterIssues') && $('btnFilterIssues').addEventListener('click', () => {
    issuesOnly = !issuesOnly; audit.table.setFilterIssuesOnly(issuesOnly); paintToggle($('btnFilterIssues'), issuesOnly);
  });

  // ---- export ----
  $('btnExportMenu') && $('btnExportMenu').addEventListener('click', (e) => { e.stopPropagation(); $('exportMenuOptions').classList.toggle('hidden'); });
  document.querySelectorAll('.export-format-btn').forEach((b) => b.addEventListener('click', () => {
    const fmt = b.dataset.format; $('exportMenuOptions').classList.add('hidden');
    const base = (audit.fileName || 'audit').replace(/\.ifc$/i, '');
    if (fmt === 'csv') audit.downloadCsv(`${base}.csv`);
    else audit.downloadXlsx(`${base}.${fmt}`); // xlsx / ods via SheetJS
  }));

  $('btnSaveTableIfc') && $('btnSaveTableIfc').addEventListener('click', () => {
    try {
      const base = (audit.fileName || 'model').replace(/\.ifc$/i, '');
      const text = audit.getModifiedIfc();
      if (!text) {
        const t = audit.table;
        const diag =
          'audit.model: ' + (audit.model ? 'set' : 'NULL') +
          ' | table.model: ' + (t && t.model ? 'set' : 'NULL') +
          ' | statements: ' + (t && t.model && t.model.statements ? t.model.statements.length : 'MISSING') +
          ' | entities: ' + (t && t.model && t.model.entities ? t.model.entities.size : 'n/a') +
          ' | edits: ' + (t && t.modifications ? t.modifications.size : 'n/a');
        console.warn('[qcp save] no IFC ->', diag);
        alert('No IFC available to export.\n\nState: ' + diag);
        return;
      }
      const blob = new Blob([text], { type: 'application/x-step' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = `${base}_audited.ifc`;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
    } catch (err) {
      console.error('[qcp] save failed', err);
      alert('Save failed: ' + (err && err.message ? err.message : err));
    }
  });

  // ============ 3D VIEWER: DOCKED EXPLORER + HIGHLIGHT TOGGLE ============
  let explorerDocked = false;
  let outlinerOn = true;
  window.addEventListener('viewer-mode-changed', () => {
    hideAuditViews();
    setScrollLock(false);
    explorerDocked = false;
    $('editorSection')?.classList.remove('qcp-dock');
    $('qcp-btn-explorer-dock')?.removeAttribute('active');
  });

  const viewerActive = () => isVisible($('viewer-3d-section'));

  async function ensureExplorerClass() {
    if (!(await ensureParsed())) return;
    if (!audit.currentClass) {
      const sel = $('tbClassSelect');
      const opt = sel && Array.from(sel.options).find((o) => o.value);
      if (opt) { sel.value = opt.value; buildPsetMenu(opt.value); audit.showClass(opt.value, currentPsets()); }
    }
    showTable();
  }
  async function applyDock() {
    const tb = $('compact-toolbar'), ed = $('editorSection');
    if (tb) { tb.classList.remove('hidden'); tb.classList.add('flex'); tb.style.display = 'flex'; }
    if (ed) { ed.classList.remove('hidden'); ed.classList.add('flex'); ed.style.display = 'flex'; ed.classList.add('qcp-dock'); }
    renderQcpModelsLabel();
    await ensureExplorerClass();
    requestAnimationFrame(() => { audit.table.resize(); window.dispatchEvent(new Event('resize')); });
  }
  function clearDock() {
    const tb = $('compact-toolbar'), ed = $('editorSection');
    if (ed) { ed.classList.remove('qcp-dock'); ed.style.display = 'none'; ed.classList.add('hidden'); ed.classList.remove('flex'); }
    if (tb) { tb.style.display = 'none'; tb.classList.add('hidden'); tb.classList.remove('flex'); }
    requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
  }

  // Robust hide: whenever a built-in section becomes visible, hide the
  // dashboard always, and the explorer unless it's intentionally docked
  // under the 3D viewer. Decoupled from main.js listener ordering.
  const observed = ['top-intro-section', 'viewer-3d-section', 'tree-inspector-section'].map((id) => $(id)).filter(Boolean);
  if (observed.length && 'MutationObserver' in window) {
    const obs = new MutationObserver(() => {
      if (!(isVisible($('top-intro-section')) || isVisible($('viewer-3d-section')) || isVisible($('tree-inspector-section')))) return;
      const qs = $('quality-report-section');
      if (qs) { qs.style.display = 'none'; qs.classList.add('hidden'); qs.classList.remove('flex'); }
      $('nav-quality') && $('nav-quality').classList.remove('active');
      $('nav-explorer') && $('nav-explorer').classList.remove('active');
      if (viewerActive() && explorerDocked) applyDock();
      else clearDock();
    });
    observed.forEach((el) => obs.observe(el, { attributes: true, attributeFilter: ['class', 'style'] }));
  }

  $('qcp-btn-explorer-dock') && $('qcp-btn-explorer-dock').addEventListener('click', () => {
    explorerDocked = !explorerDocked;
    $('qcp-btn-explorer-dock').classList.toggle('active', explorerDocked);
    if (viewerActive()) { explorerDocked ? applyDock() : clearDock(); }
  });

  $('qcp-btn-outliner') && $('qcp-btn-outliner').addEventListener('click', () => {
    outlinerOn = !outlinerOn;
    $('qcp-btn-outliner').classList.toggle('active', outlinerOn);
    audit.setHighlight3D(outlinerOn); // show/hide non-compliant element coloring
  });
  $('qcp-btn-outliner') && $('qcp-btn-outliner').classList.add('active'); // default on

  // ---- docked explorer: drag-to-resize height ----
  (function () {
    const handle = $('qcp-dock-resizer'), ed = $('editorSection');
    if (!handle || !ed) return;
    let startY = 0, startH = 0, dragging = false;
    handle.addEventListener('pointerdown', (e) => {
      if (!ed.classList.contains('qcp-dock')) return;
      dragging = true; startY = e.clientY; startH = ed.getBoundingClientRect().height;
      try { handle.setPointerCapture(e.pointerId); } catch (_) { }
      e.preventDefault();
    });
    window.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const h = Math.max(160, Math.min(window.innerHeight * 0.85, startH + (startY - e.clientY)));
      ed.style.setProperty('--qcp-dock-h', h + 'px');
    });
    window.addEventListener('pointerup', (e) => {
      if (!dragging) return;
      dragging = false;
      try { handle.releasePointerCapture(e.pointerId); } catch (_) { }
      requestAnimationFrame(() => { audit.table.resize(); window.dispatchEvent(new Event('resize')); });
    });
  })();

  return { audit, ensureParsed };
}
