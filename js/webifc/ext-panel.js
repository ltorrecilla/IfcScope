// ============================================================
// ext-panel.js, external data overlay: UI panel
// ============================================================
// Self-contained view layer. Builds its own toolbar + Tabulator
// grid inside a provided mount element. Follows the qcp explorer
// visual conventions (Tailwind classes, blue accent, thin
// scrollbars) and the qcp Tabulator config (nestedFieldSeparator
// false, virtual render, fitDataFill).
//
// Wiring:
//   - engine: listens to `qcp-engine-ready` for the Fragments model
//   - row -> 3D: window.selectByExpressID(localId) (main.js global)
//   - 3D -> row: listens to `qcp-selection` {localIds}
//
// Scope (step 3): setup flow (class -> key -> load rows), model
// read-only columns, discipline columns rendered read-only,
// undo/redo buttons, match summary. Editing + CRUD dialogs land
// in step 4; Excel I/O in step 5 (buttons dispatch ext-* events).
//
// Models menu: stays open while models are ticked (same as the qcp
// explorer's); the scope is applied once, when the menu closes. Menu
// checkboxes use the blue accent.
//
// Lives alongside the others under js/ext/.
// ============================================================

// build handshake, bootstrap warns if module versions diverge
// v12: scoped dark interface styling and theme-safe menus.
// v13: files renamed with hyphens (ext-*.js), no behaviour change.
export const EXT_BUILD = 13;

import {
  ExtMatcher, ExtMultiSource, buildMatchReport, normalizeKey,
  isModelIdAlias, canonicalModelId, LazyLocalIdResolver,
} from "./ext-match.js";
import { ExtTextSource } from "./ext-textsource.js";
import { rowKey, parseRowKey } from "./ext-store.js";
import { openManageDialog } from "./ext-manage.js";
import {
  exportToFile,
  exportCsv,
  projectWorkbookBuffer,
  parseWorkbookFile,
  importOwnExport,
  importFromHeaders,
  importForeign,
  openImportDialog,
} from "./ext-excel.js";
import { readRelationshipsWorkbook, REL_SYSTEM, REL_USE_CASES, orderRelColumns } from "./rel-file.js";

const KEY_FIELD = "_key";

function setsEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

// Funnel icon for the Excel-style per-column header filter (same as qcp).
const FUNNEL_SVG =
  '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M2 3.5h12L9.2 9v4.2L6.8 14.5V9z"/></svg>';

function h(html) {
  const t = document.createElement("template");
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
}
function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
// i18n: window.t (common.js) with the English text as fallback
const tt = (k, fb, v) =>
  typeof window !== "undefined" && typeof window.t === "function"
    ? window.t(k, fb, v)
    : v ? String(fb).replace(/\{(\w+)\}/g, (m, x) => (v[x] != null ? String(v[x]) : m)) : fb;

// class sets copied from the QCP explorer toolbar so both tabs look identical
const SEL_CLS =
  "bg-white border border-slate-300 text-slate-800 text-xs rounded focus:border-accent focus:ring-1 focus:ring-accent p-1 outline-none shadow-sm truncate";
const ICON_BTN_CLS =
  "flex items-center justify-center px-2 py-1.5 bg-white border border-slate-300 hover:bg-slate-100 disabled:opacity-50 disabled:cursor-not-allowed text-slate-700 text-xs rounded transition-colors";
const TEXT_BTN_CLS =
  "flex items-center justify-center p-1.5 px-3 bg-white border border-slate-300 hover:bg-slate-100 disabled:opacity-50 disabled:cursor-not-allowed text-slate-700 text-xs rounded transition-colors font-medium";
const PRIMARY_BTN_CLS =
  "flex items-center justify-center p-1.5 px-3 bg-slate-900 hover:bg-accent text-white text-xs rounded transition-all shadow-sm font-medium disabled:opacity-50 disabled:hover:bg-slate-900 disabled:cursor-not-allowed";
// dialogs keep the lighter style
const BTN_CLS =
  "flex items-center gap-1 px-2 py-1 text-xs font-semibold rounded border border-slate-300 bg-white text-slate-600 hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed shadow-sm";

export class ExtPanel {
  constructor({ mountEl, Tabulator, store }) {
    this.mountEl = mountEl;
    this.Tabulator = Tabulator || window.Tabulator;
    this.store = store;
    this.matcher = new ExtMatcher(null); // source of the ACTIVE model
    this.multi = new ExtMultiSource();   // all registered per-model sources (v6)
    this.grid = null;
    this.modelValues = new Map(); // storageKey -> { path: value } (session cache)
    this.report = null;           // last match report
    this._activeDiscId = "";      // "" = read-only; else discipline id whose columns are editable
    this._filters = {};           // field -> Set(allowed display values); Excel-style per column
    this._search = "";            // toolbar search across all visible fields
    this._hfIcons = {};           // field -> funnel icon element (active-state paint)
    this._keyToLocal = new Map(); // storageKey -> localId (for 3D sync)
    this._visibleGroups = null;   // null = all; Set(groupId) = only those
    this._showModelCols = true;   // model attribute columns visible
    this._showHelperCols = false; // Model relationships calculation columns (hidden by default)
    this._orphans = new Set();    // storageKeys with no element in their (available) model
    this._unavailable = new Set(); // storageKeys whose model has no source right now
    this._checked = new Set();    // storageKeys checked in the selection column
    this._localToKey = new Map();
    this._guidToKey = new Map();  // canonical mid + "\u0000" + guid -> storage key
    this.resolver = new LazyLocalIdResolver(this.multi);
    this._syncT = null;           // debounce: sync-map/grid refresh on model events
    this._scopeT = null;          // debounce: once-per-queue scope settle
    this._scopedOut = 0;          // rows hidden by model scope (last _buildRows)
    this._scopedOutShown = 0;     // last count surfaced in the status line
    window.addEventListener("coo-models-changed", () => {
      this.resolver.invalidate();
      // availability changed: sync maps and the grid must follow, matcher
      // or not (maps are store-driven, never gated on a link pass)
      this._scheduleSyncRefresh();
    });
    this._modelsMenu = null;      // open model-scope dropdown (null when closed)

    this._buildDom();
    this._wireStoreCallbacks();
    this._wireEngine();
  }

  // ==========================================================
  // DOM scaffold
  // ==========================================================
  _buildDom() {
    this.mountEl.innerHTML = "";
    this.root = h(`
      <div data-ref="rootCol" class="flex flex-col w-full h-full min-h-0">
        <div data-ref="toolbar" class="flex flex-col gap-2 bg-white border-b border-slate-200 shadow-sm p-2 w-full xl:px-4 shrink-0">
          <div class="flex flex-nowrap items-center gap-2 w-full">
            <div class="flex items-center gap-2 text-slate-800 mx-1 w-[220px] shrink-0">
              <i data-lucide="box" class="w-4 h-4 text-slate-500 shrink-0"></i>
              <button data-ref="btnModels" title="Model scope: choose which loaded models feed this table" data-i18n-title="extModelScopeTip"
                class="flex items-center justify-between gap-1 flex-1 min-w-0 bg-white border border-slate-300 text-slate-800 text-xs rounded focus:border-accent focus:ring-1 focus:ring-accent p-1 outline-none shadow-sm">
                <span data-ref="btnModelsLabel" class="truncate" data-i18n-soft="extNoModel">No model</span>
                <i data-lucide="chevron-down" class="w-3.5 h-3.5 text-slate-400 shrink-0"></i>
              </button>
            </div>
            <div class="h-4 w-px bg-slate-300 mx-1 shrink-0"></div>
            <label class="block text-xs font-semibold text-slate-500 shrink-0" data-i18n="extIfcClass">IFC Class</label>
            <select data-ref="classSel" class="flex-1 min-w-[80px] ${SEL_CLS} block"></select>
            <label class="block text-xs font-semibold text-slate-500 shrink-0 ml-1" data-i18n="extMatchKey">Match Key</label>
            <select data-ref="keySel" class="flex-1 min-w-[120px] ${SEL_CLS} block" disabled></select>
            <button data-ref="btnLoad" disabled title="Read elements of this class and index by key" data-i18n-title="extLinkTip"
              class="flex items-center justify-center p-1 px-3 h-[26px] bg-white border border-slate-300 hover:bg-slate-100 disabled:opacity-50 disabled:cursor-not-allowed text-slate-700 text-xs rounded transition-colors font-medium shadow-sm">
              <i data-lucide="link" class="w-3.5 h-3.5 mr-1.5"></i> <span data-i18n="extLink">Link</span>
            </button>
            <span data-ref="matchBadge" class="text-[11px] font-semibold text-slate-400 shrink-0"></span>
            <div class="h-4 w-px bg-slate-300 mx-1 shrink-0"></div>
            <button data-ref="btnClearFilters" disabled
              class="flex items-center justify-center p-1 px-2 bg-white border border-slate-300 hover:bg-slate-100 disabled:opacity-50 disabled:cursor-not-allowed text-slate-700 text-xs rounded transition-colors shadow-sm ml-1"
              title="Clear filters and search" data-i18n-title="extClearFiltersTip">
              <i data-lucide="filter-x" class="w-4 h-4 text-slate-500"></i>
            </button>
            <div class="relative flex-1 min-w-[150px]">
              <i data-lucide="search" class="w-3.5 h-3.5 absolute left-2.5 top-1.5 text-slate-400 pointer-events-none"></i>
              <input type="text" data-ref="searchInput" disabled
                class="w-full h-[26px] pl-7 pr-2 py-1.5 text-xs bg-white text-slate-800 border border-slate-300 rounded focus:border-accent focus:ring-1 focus:ring-accent outline-none placeholder-slate-400 shadow-sm"
                placeholder="Search data..." data-i18n-placeholder="extSearchData"/>
            </div>
          </div>
          <div class="flex flex-wrap items-center gap-2 pt-1 pb-1 w-full">
            <button data-ref="btnUndo" disabled class="${ICON_BTN_CLS}" title="Undo" data-i18n-title="extUndo"><i data-lucide="undo-2" class="w-4 h-4"></i></button>
            <button data-ref="btnRedo" disabled class="${ICON_BTN_CLS}" title="Redo" data-i18n-title="extRedo"><i data-lucide="redo-2" class="w-4 h-4"></i></button>
            <div class="h-4 w-px bg-slate-300 mx-1"></div>
            <button data-ref="btnExport" disabled class="${TEXT_BTN_CLS}" title="Export current table with schema to Excel" data-i18n-title="extExportTip">
              <i data-lucide="file-output" class="w-4 h-4 mr-1.5"></i> <span data-i18n="extExport">Export</span>
            </button>
            <button data-ref="btnSaveProject" class="${TEXT_BTN_CLS} hidden" title="Save the external data of this coordination to the project (Ctrl+S)" data-i18n-title="extSaveProjectTip">
              <i data-lucide="save" class="w-4 h-4 mr-1.5"></i> <span data-i18n="extSaveProject">Save to project</span>
            </button>
            <button data-ref="btnClear" class="${TEXT_BTN_CLS}" title="Remove the linked external data of this model to start fresh" data-i18n-title="extClearTip">
              <i data-lucide="eraser" class="w-4 h-4 mr-1.5"></i> <span data-i18n="extClear">Clear</span>
            </button>
            <div class="h-4 w-px bg-slate-300 mx-1"></div>
            <label class="block text-xs font-semibold text-slate-500 shrink-0" data-i18n="extWriteIn">Write in</label>
            <select data-ref="discSel" class="min-w-[130px] ${SEL_CLS} block" disabled
              title="Pick the discipline you are editing - its columns unlock, all others stay read-only" data-i18n-title="extWriteInTip">
              <option value="" selected data-i18n="extReadOnly">Read-only</option>
            </select>
            <label class="block text-xs font-semibold text-slate-500 shrink-0 ml-1" data-i18n="extGroups">Groups</label>
            <button data-ref="btnGroups" disabled title="Choose which groups (and model attributes) are visible" data-i18n-title="extGroupsTip"
              class="flex items-center justify-between gap-1 min-w-[110px] bg-white border border-slate-300 text-slate-800 text-xs rounded p-1 outline-none shadow-sm disabled:opacity-50">
              <span data-ref="btnGroupsLabel" class="truncate" data-i18n-soft="extAllGroups">All groups</span>
              <i data-lucide="chevron-down" class="w-3.5 h-3.5 text-slate-400 shrink-0"></i>
            </button>
            <button data-ref="btnManage" disabled class="${TEXT_BTN_CLS}" title="Manage disciplines, groups and attributes" data-i18n-title="extManageTip">
              <i data-lucide="network" class="w-4 h-4 mr-1.5"></i> <span data-i18n="extDataStructure">Data Structure</span>
            </button>
            <button data-ref="btnModelCols" disabled class="${TEXT_BTN_CLS}" title="Pick read-only columns from the model" data-i18n-title="extModelColsTip">
              <i data-lucide="table-2" class="w-4 h-4 mr-1.5"></i> <span data-i18n="extAddModelAttrs">Add Model attributes</span>
            </button>
            <div class="ml-auto flex items-center gap-2 xl:pr-0">
              <button data-ref="btnImport" disabled class="${PRIMARY_BTN_CLS}">
                <i data-lucide="file-up" class="w-4 h-4 mr-1.5"></i> <span data-i18n="extImportData">Import external data</span>
              </button>
            </div>
          </div>
        </div>
        <div data-ref="gridBlock" class="flex flex-col flex-1 min-h-0">
        <div data-ref="gridWrap" class="relative flex-1 min-h-0 bg-slate-50">
          <div data-ref="grid" style="height:100%;width:100%;min-height:300px;"></div>
          <div data-ref="placeholder" class="absolute inset-0 flex flex-col items-center justify-center text-slate-400 bg-slate-50">
            <i data-lucide="table-properties" class="w-10 h-10 mb-3 text-slate-300"></i>
            <p class="text-sm font-medium text-slate-500" data-i18n="extPlaceholder">Select an IFC Class and Match Key, then Link</p>
          </div>
        </div>
        <div class="mt-auto h-6 bg-slate-100 border-t border-slate-300 flex items-center justify-between px-4 shrink-0 z-10 text-[10.5px] font-medium text-slate-600">
          <div class="flex items-center gap-4 min-w-0">
            <div data-ref="savedBadge" class="flex items-center gap-1.5 text-emerald-600 shrink-0">
              <i data-lucide="bookmark-check" class="w-3 h-3"></i> <span data-i18n="extSaved">Saved</span>
            </div>
            <span data-ref="status" class="text-slate-500 italic truncate"></span>
          </div>
          <div class="flex items-center gap-1 shrink-0">
            <span data-i18n="extLinkedElements">Linked elements:</span> <span data-ref="linkedCount" class="text-accent font-bold">0</span>
            <span data-ref="selCount" style="display:none" class="ml-2 text-blue-600 font-semibold"></span>
            <button data-ref="btnPurge" style="display:none"
              class="ml-2 px-2 py-0.5 text-[11px] font-semibold rounded border border-red-300 bg-red-50 text-red-600 hover:bg-red-100"
              title="Delete all rows whose element no longer exists in the model" data-i18n-title="extPurgeTip"></button>
          </div>
        </div>
        </div>
      </div>
    `);
    this.mountEl.appendChild(this.root);
    this.el = {};
    this.el.rootCol = this.root; // querySelectorAll below skips the root itself
    this.root.querySelectorAll("[data-ref]").forEach((n) => {
      this.el[n.dataset.ref] = n;
    });
    if (window.lucide?.createIcons) window.lucide.createIcons();
    if (typeof window.applyI18n === "function") window.applyI18n(this.root);
    this._wireToolbar();
    document.addEventListener("languageLoaded", () => this._onLanguage());
  }

  // language switch: markup follows data-i18n (common.js); code-written
  // labels are rebuilt here
  _onLanguage() {
    const safe = (fn) => { try { fn(); } catch (err) { console.warn("[ext] i18n redraw failed", err); } };
    safe(() => this._renderModelsLabel());
    safe(() => this._renderGroupsLabel());
    safe(() => this._populateDiscSel());
    safe(() => this._renderMatchBadge());
    safe(() => this._updatePurgeUi());
    safe(() => this._syncMasterCheck());
    safe(() => this.store._cb.onDirtyChange?.(this.store.dirty));
    if (this.grid) safe(() => this.grid.setColumns(this._buildColumns()));
  }

  _setStatus(msg) {
    this.el.status.textContent = msg || "";
  }

  // ==========================================================
  // store callbacks (dirty / history / change)
  // ==========================================================
  _wireStoreCallbacks() {
    const cb = this.store._cb;
    cb.onDirtyChange = (d) => {
      this.el.savedBadge.className =
        "flex items-center gap-1.5 shrink-0 " + (d ? "text-amber-600" : "text-emerald-600");
      this.el.savedBadge.innerHTML = d
        ? `<i data-lucide="bookmark-x" class="w-3 h-3"></i> <span data-i18n="extUnsaved">${esc(tt("extUnsaved", "Unsaved changes"))}</span>`
        : `<i data-lucide="bookmark-check" class="w-3 h-3"></i> <span data-i18n="extSaved">${esc(tt("extSaved", "Saved"))}</span>`;
      if (window.lucide?.createIcons) window.lucide.createIcons();
    };
    cb.onHistoryChange = ({ canUndo, canRedo }) => {
      this.el.btnUndo.disabled = !canUndo;
      this.el.btnRedo.disabled = !canRedo;
    };
    cb.onChange = (evt) => {
      if (evt.type === "storage:large")
        this._setStatus(tt("extStLarge", "Working set is large, export to Excel now."));
      if (evt.type === "storage:error")
        this._setStatus(tt("extStStorageFail", "localStorage failed, export to Excel to keep changes!"));

      // CRITICAL: never rebuild the grid from inside a cell edit.
      // cellEdited -> setValue -> "cell:set" lands here while Tabulator is
      // still committing the edit; calling setColumns/setData at that moment
      // re-enters the renderer and freezes the app. The cell already shows
      // the value, only the info panel needs a refresh.
      if (evt.type === "cell:set" || evt.type === "cell:bulk") {
        if (this.infoPanel) this.infoPanel.refresh();
        return;
      }

      if (/^(discipline|group|attribute)/.test(evt.type) || /^(undo|redo):/.test(evt.type)) {
        this._populateDiscSel();
      }
      if (/^(undo|redo):/.test(evt.type) || /^(discipline|group|attribute|rows|config|session)/.test(evt.type)) {
        // defer so we never rebuild synchronously inside a Tabulator callback
        requestAnimationFrame(() => this.refreshGrid());
        if (this.infoPanel) this.infoPanel.refresh();
      }
    };
  }

  // wired by main.js after construction
  setInfoPanel(infoPanel) {
    this.infoPanel = infoPanel;
  }

  // ==========================================================
  // engine wiring
  // ==========================================================
  // Default scope while the user has not chosen one: every loaded model
  // sharing the ACTIVE model's discipline tag. Registry unavailable or a
  // single loaded model -> all (null). Recomputed on every attach so a
  // later-loaded same-discipline model joins automatically.
  // Once per load queue (debounced past the last attach): when the user
  // has not chosen a scope, the default is ALL models. Any auto scope
  // persisted by older builds (discipline clamp) is healed back to null.
  // Narrowing is a user action via the Models menu, never silent.
  _settleScopeAfterQueue() {
    clearTimeout(this._scopeT);
    this._scopeT = setTimeout(() => {
      if (!this.store.state.modelScopeUser && this.store.state.modelScope) {
        this.store.setModelScope(null);
      }
      this.multi.setScope(this.store.state.modelScope);
      this._renderModelsLabel();
      this._rebuildKeyMaps();
      this.refreshGrid();
    }, 400);
  }

  // Debounced full sync refresh on model availability changes: maps and
  // grid rebuild from the store alone, independent of any matcher state.
  _scheduleSyncRefresh() {
    clearTimeout(this._syncT);
    this._syncT = setTimeout(() => {
      this._rebuildKeyMaps();
      this.refreshGrid();
    }, 150);
  }

  // active model in the 3D viewer (coordination registry id), or null.
  // Row/registry ids may be aliases of it (file name vs fragments id).
  _activeViewerModelId() {
    try {
      return window.__cooModels?.list?.().find((m) => m.active)?.id ?? null;
    } catch { return null; }
  }
  _isActiveViewerModel(mid) {
    const act = this._activeViewerModelId();
    return !act || String(mid) === String(act) || isModelIdAlias(mid, act);
  }

  // ---- programmatic system writes (Model Relationships etc.) ----
  // { ifcClass, discipline = "COO", group, columns: [names], rows:
  //   [{ modelFileName, guid, values: { colName: value } }] }
  // Ensures discipline/group/attributes, maps models with alias tolerance,
  // merges rows keyed by GlobalId. Returns the number of rows written.
  // helpers: calculation column names (optional; default from the use case
  // table in rel-file.js). Results come first, helpers last; result columns
  // this run no longer produces are removed (values included).
  writeSystemRows({ ifcClass, discipline = "COO", group, columns = [], helpers = null, rows = [] }) {
    const cls = String(ifcClass || "").toUpperCase();
    if (!cls || !group || !rows.length) return 0;
    const st = this.store;
    // derived results are not External Data edits: they are stored in their
    // own project file (rel-file.js), so they never mark "Unsaved changes"
    const wasDirty = st.dirty;

    // discipline / group by NAME (created once, reused forever)
    let disc = st.state.disciplines.find((d) => d.name === discipline);
    const discId = disc ? disc.id : st.addDiscipline(discipline);
    let grp = st.state.groups.find((g) => g.name === group);
    const groupId = grp ? grp.id : st.addGroup(group);

    // attributes per column for THIS class under that discipline+group
    const { ordered, helpers: helperNames } = orderRelColumns(group, columns, helpers);
    const isHelper = new Set(helperNames);
    const attrIdByName = {};
    for (const name of ordered) {
      let a = st.state.attributes.find(
        (x) => x.name === name && x.ifcClass === cls &&
               x.disciplineId === discId && x.groupId === groupId,
      );
      attrIdByName[name] = a ? a.id : st.addAttribute({
        name, ifcClass: cls, disciplineId: discId, groupId,
      });
      // system column: read-only in the grid, never in the External Data file
      const at = st.getAttribute(attrIdByName[name]);
      if (at && at.system !== REL_SYSTEM) at.system = REL_SYSTEM;
      if (at) { if (isHelper.has(name)) at.relHelper = true; else delete at.relHelper; }
    }
    this._tidyRelAttributes(cls, discId, groupId, ordered.map((n) => attrIdByName[n]).filter(Boolean));

    // rows keyed by GlobalId; the class list adopts GlobalId as key when unset
    const list = st.listFor(cls, true);
    if (!list.keyAttribute) list.keyAttribute = "GlobalId";

    const known = new Set([
      ...st.listModels().map((m) => m.id),
      ...this.multi.modelIds,
    ].map((id) => canonicalModelId(id)));
    const resolveModelId = (fileName) => {
      const cid = canonicalModelId(fileName || "");
      if (!known.has(cid)) {
        st.registerModel({ id: cid, fileName: cid });
        known.add(cid);
      }
      return cid;
    };

    const rowsIn = {};
    let n = 0;
    for (const r of rows) {
      if (!r?.guid) continue;
      const values = {};
      for (const [colName, v] of Object.entries(r.values || {})) {
        const aid = attrIdByName[colName];
        if (aid) values[aid] = v;
      }
      rowsIn[r.guid] = {
        modelId: resolveModelId(r.modelFileName || ""),
        globalId: r.guid,
        values,
      };
      n++;
    }
    if (!n) { if (!wasDirty && st.dirty) st._setDirty(false); return 0; }
    st.mergeRowsIn(cls, rowsIn, "rel:write");
    if (!wasDirty && st.dirty) { st._setDirty(false); st.saveSession(); }

    // visible immediately when the user is looking at that class
    if (st.state.activeClass === cls) {
      this._populateClasses?.();
      this.refreshGrid?.();
    }
    return n;
  }

  // Derived columns of one class + discipline + group: drop the ones the
  // run no longer produces, then put the rest in run order (results, then
  // helpers) inside the attribute list. Direct state edits: system data is
  // not user work, so no undo entry and no "Unsaved changes".
  _tidyRelAttributes(cls, discId, groupId, orderedIds) {
    const st = this.store;
    const keep = new Set(orderedIds);
    const mine = (a) => a.system === REL_SYSTEM && a.ifcClass === cls &&
      a.disciplineId === discId && a.groupId === groupId;
    const stale = st.state.attributes.filter((a) => mine(a) && !keep.has(a.id)).map((a) => a.id);
    if (stale.length) {
      const gone = new Set(stale);
      st.state.attributes = st.state.attributes.filter((a) => !gone.has(a.id));
      st._stripValues(stale);
    }
    const arr = st.state.attributes;
    const slots = [];
    arr.forEach((a, i) => { if (keep.has(a.id)) slots.push(i); });
    const byId = new Map(arr.filter((a) => keep.has(a.id)).map((a) => [a.id, a]));
    const inOrder = orderedIds.map((id) => byId.get(id)).filter(Boolean);
    slots.forEach((slot, k) => { arr[slot] = inOrder[k]; });
  }

  _wireEngine() {
    window.addEventListener("qcp-engine-ready", (e) => {
      const model = e.detail?.model;
      if (model) this.attachModel(model, e.detail?.modelKey);
    });
    // active-model switch: localIds are per model, the 3D-sync maps must
    // rebind to the new active model (same lesson as the classifier).
    // NO index gate: maps are store-driven; the matcher index exists for
    // Excel matching only and may legitimately be null after a refresh.
    window.addEventListener("coo-active-model", () => {
      this._rebuildKeyMaps();
    });
    window.addEventListener("qcp-selection", (e) => {
      const d = e.detail || {};
      const ids = d.localIds || d.ids || [];
      const list = Array.isArray(ids) ? ids : [ids];
      // guid identity when available (enriched dispatch): model-aware,
      // collision-free, independent of which model is active
      let keys = null;
      if (Array.isArray(d.items) && d.items.length) {
        const mid = canonicalModelId(d.modelFileName || d.modelId || "");
        keys = new Set(
          d.items
            .map((it) => it.guid && this._guidToKey.get(mid + "\u0000" + it.guid))
            .filter(Boolean),
        );
      } else {
        keys = new Set(list.map((id) => this._localToKey.get(Number(id))).filter(Boolean));
        // guid-less first stage of a NON-EMPTY selection that found no
        // rows: wait for the enriched dispatch instead of clearing
        if (list.length && !keys.size) { this._selKeysPending = true; return; }
      }
      this._selKeysPending = false;
      this._selKeys = new Set(keys);
      if (this.grid) {
        this.grid.getRows().forEach((r) => this._applyRowSelStyle(r));
        const first = [...this._selKeys][0];
        if (first != null) {
          try { this.grid.scrollToRow(first, "center", false); } catch { /* filtered out */ }
        }
      }
      // FULL mirror: any viewer selection syncs the checkbox column -
      // single click checks that row, clearing the 3D selection clears
      // all checkboxes. Own pushes are loop-guarded via _suppressSel.
      if (!this._suppressSel) {
        if (!setsEqual(keys, this._checked)) {
          this._checked = keys;
          this._repaintChecks();
        }
      }
    });
  }

  // modelKey identifies THIS model (file name); opts.sessionKey selects the
  // localStorage slot — with the project layer that is "project:<name>",
  // shared by every model of the federation (combined-slot decision).
  attachModel(model, modelKey, opts = {}) {
    const mid = canonicalModelId(modelKey || model.modelId || model.id || "model");
    this.matcher = new ExtMatcher(model);
    this.multi.register(mid, this.matcher);
    this._afterSourceAttached(mid, opts.sessionKey || mid, tt("extSrc3d", "3D model"));
  }

  // no-viewer route: parsed IFC text model from the qcp audit (ensureParsed)
  attachTextModel(textModel, modelKey, opts = {}) {
    const mid = canonicalModelId(modelKey || "model");
    // a live fragments source wins, don't downgrade
    const existing = this.multi.sourceFor(mid);
    if (existing?.ready && existing instanceof ExtMatcher) return;
    this.matcher = new ExtTextSource(textModel);
    this.multi.register(mid, this.matcher);
    this._afterSourceAttached(mid, opts.sessionKey || mid, tt("extSrcIfc", "IFC file"));
  }

  get hasSource() {
    return this.multi.ready;
  }

  _afterSourceAttached(modelId, sessionKey, sourceLabel) {
    this._renderModelsLabel();
    // M3.3: in federation mode the browser slot belongs to the federation's
    // project data file, not to the first model that happened to attach
    const fed = this._cdeFed();
    if (fed) sessionKey = "cde:" + (fed.guid || "") + ":" + ((fed.ltf && fed.ltf.id) || fed.dataFile());
    // combined session slot (v6 decision): the FIRST attach decides which
    // slot is loaded; additional coordination models must NOT re-load a
    // different slot over the live state — they only register.
    if (!this._sessionKeyed) {
      this._sessionKeyed = true;
      if (this.store.loadSession(sessionKey)) {
        this._setStatus(tt("extStSessionRestored", "Session restored ({src}).", { src: sourceLabel }));
      } else {
        this.store.state.modelKey = sessionKey;
      }
    }
    // registry entry lives INSIDE the (possibly just loaded) state
    this.store.registerModel({
      id: modelId,
      fileName: modelId,
      size: window.__pendingIfcFile?.size ?? null,
    });
    // persisted scope (combined project slot) applies to the source facade;
    // a newly attached model outside a saved explicit scope stays hidden
    // until the user widens the scope in the models menu.
    // Scope is NEVER re-clamped per attach: the old per-attach discipline
    // default silently excluded federation models from every sync map
    // (probe-confirmed root cause). Defaults settle ONCE after the queue.
    this.multi.setScope(this.store.state.modelScope);
    this._settleScopeAfterQueue();
    this._renderModelsLabel();
    // the central file is read ONCE, before the first link, so the model
    // merge (new rows appended, vanished ones flagged) runs on the team file
    this._centralOnce = this._centralOnce || (fed ? this._loadCentral(fed) : Promise.resolve());
    this._centralOnce
      .catch((err) => console.warn("[ext] project data load failed", err))
      .then(() => this._populateClasses())
      .then(() => this._resumeSession());
  }

  // ==========================================================
  // M3.3 project data file (federation mode)
  // ==========================================================
  _cdeFed() {
    const ctx = window.__cdeCtx;
    return ctx && ctx.kind === "federation" && typeof ctx.dataFile === "function" && ctx.dataFile() ? ctx : null;
  }

  // Excel is the truth. Browser storage only keeps unsaved edits, tagged
  // with the hash of the file version they started from (state.cdeBase).
  //   no file yet            -> offer the newest per-model file, or empty
  //   no unsaved edits       -> load the file silently
  //   edits on this version  -> keep them
  //   edits on an older one  -> offer reload (a copy is downloaded first)
  async _loadCentral(ctx) {
    await this._loadCentralData(ctx);
    await this._loadRelationships(ctx);
  }

  // derived results files (one per use case) -> display (read-only COO
  // columns). Absent or unreadable: that use case shows nothing, no error
  // (results come back on its next run). The pre-split combined
  // <coordination>_Relationships.xlsx is NOT read: it may hold outdated rows.
  async _loadRelationships(ctx) {
    const X = this._xlsx();
    if (!X || typeof ctx.relationshipsFile !== "function") return 0;
    let n = 0;
    for (const uc of REL_USE_CASES) {
      const rel = ctx.relationshipsFile(uc.suffix);
      if (!rel) continue;
      let file = null;
      try { file = await ctx.readFile(rel); } catch (err) { continue; }
      let blocks = [];
      try { blocks = readRelationshipsWorkbook(await file.arrayBuffer(), X); }
      catch (err) { console.warn("[ext] relationships file not readable", rel, err); continue; }
      // a file only restores its own use case
      for (const b of blocks) if (b.group === uc.group) n += this.writeSystemRows(b);
    }
    return n;
  }

  async _loadCentralData(ctx) {
    const X = this._xlsx();
    const rel = ctx.dataFile();
    this._central = { rel, hash: null, stale: false, error: false };
    this.el?.btnSaveProject?.classList.remove("hidden");   // ctx can arrive after the toolbar was wired
    if (!X) { this._setStatus(tt("extStNoXlsxProject", "Excel library not loaded: project data not read.")); return; }
    let file = null;
    try { file = await ctx.readFile(rel); }
    catch (err) {
      if (!err || err.name !== "NotFoundError") {
        this._central.error = true;
        this._setStatus(tt("extStProjectUnreadable", "Project data could not be read (folder syncing?). Working on the browser copy."));
        return;
      }
    }
    if (!file) { await this._migrateCentral(ctx, X); return; }
    let hash = null;
    try { hash = await ctx.hash(rel); } catch (err) { hash = null; }
    this._central.hash = hash;
    const st = this.store.state;
    if (this.store.dirty && hash && st.cdeBase === hash) {
      this._setStatus(tt("extStUnsavedKept", "Unsaved changes kept (based on the current project file)."));
      return;
    }
    if (this.store.dirty && this._hasRows()) {
      const ok = window.confirm(tt("extCfReloadStale",
        "Your browser has unsaved external data, but the project file was saved by someone else since.\n\n" +
        "Reload from the project? Your version is downloaded as a copy first, so nothing is lost.\n\n" +
        "Cancel keeps your version; saving it to the project stays blocked until you reload."),
      );
      if (!ok) { this._central.stale = true; this._setStatus(tt("extStOlderVersion", "Working on an older version of the project data.")); return; }
      this._downloadLocalCopy(X, rel);
    }
    await this._importCentral(file, X, hash, tt("extLoadedProjectData", "Loaded project data"));
  }

  async _importCentral(file, X, hash, label) {
    const parsed = await parseWorkbookFile(file, X);
    let merged = 0;
    if (parsed.schema) merged = importOwnExport(this.store, parsed).merged;
    else if (parsed.ownStripped) merged = importFromHeaders(this.store, parsed).merged;
    else { this._setStatus(tt("extStNotExtExport", "The project data file is not an External Data export; it was not loaded.")); return false; }
    this.store.state.cdeBase = hash || null;
    this.store.saveSession();
    this._setStatus(tt("extStImportedRows", "{label}: {file}, {n} rows.", { label, file: file.name, n: merged }));
    return true;
  }

  // first open of a federation: start from the newest per-model export
  async _migrateCentral(ctx, X) {
    const seen = new Set();
    let best = null;
    for (const m of ctx.models || []) {
      const dir = String(m.path || "").split("/").slice(0, -1).concat("data").join("/");
      if (seen.has(dir)) continue;
      seen.add(dir);
      for (const f of await ctx.listFiles(dir)) {
        if (!/_ExternalData\.xlsx$/i.test(f.name || "")) continue;
        if (!best || (f.lastModified || 0) > (best.lastModified || 0)) best = f;
      }
    }
    if (!best || this._hasRows()) {
      this._setStatus(tt("extStNoProjectFile", "No project data file for this coordination yet. Save to the project to create it."));
      return;
    }
    const when = best.lastModified ? new Date(best.lastModified).toLocaleDateString() : "";
    if (!window.confirm(tt("extCfStartFrom", "No project data file for this coordination yet.\n\nStart from {file}?\n\nCancel starts empty.", { file: best.name + (when ? " (" + when + ")" : "") }))) {
      this._setStatus(tt("extStStartEmpty", "Starting with empty project data."));
      return;
    }
    const file = await ctx.readFile(best.path);
    if (await this._importCentral(file, X, null, tt("extStartedFrom", "Started from"))) this.store._setDirty(true);   // not in the project file yet
  }

  _hasRows() {
    const lists = this.store.state.lists || {};
    return Object.values(lists).some((l) => l && l.rows && Object.keys(l.rows).length);
  }

  _downloadLocalCopy(X, rel) {
    try {
      const d = new Date();
      const p2 = (n) => String(n).padStart(2, "0");
      const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}`;
      const base = String(rel).split("/").pop().replace(/\.xlsx$/i, "");
      exportToFile(this.store, X, { filename: `${base}_local-copy_${stamp}.xlsx`, markSaved: false, rowStatus: this._rowStatusFn() });
    } catch (err) {
      console.warn("[ext] local copy download failed", err);
    }
  }

  _panelVisible() {
    const el = this.mountEl || this.el?.root;
    return !!(el && el.getClientRects && el.getClientRects().length);
  }

  // Save to project: stop if a colleague saved since this browser loaded the
  // file (offer reload), else write through the folder rights (old copy
  // archived), then remember the new version.
  async _saveCentral() {
    const ctx = this._cdeFed();
    if (!ctx || this._saving) return false;
    const X = this._xlsx();
    if (!X) return false;
    const rel = ctx.dataFile();
    const folder = rel.split("/").slice(0, -1).join("/");
    this._central = this._central || { rel, hash: null, stale: false, error: false };
    this._saving = true;
    try {
      if (typeof ctx.canUpload === "function") {
        let can = true;
        try { can = await ctx.canUpload(folder); } catch (err) { can = true; }
        if (!can) { this._setStatus(tt("extStNoWrite", "Not saved: no write access to {folder}.", { folder })); return false; }
      }
      let current = null;
      try { current = await ctx.hash(rel); }
      catch (err) { if (!err || err.name !== "NotFoundError") { this._setStatus(tt("extStSaveUnreadable", "Not saved: the project data could not be read (folder syncing?). Try again.")); return false; } }
      // conflict = a DIFFERENT file than the one loaded; a missing file is
      // simply (re)created
      if (this._central.stale || (current && current !== this._central.hash)) {
        const ok = window.confirm(tt("extCfSaveConflict",
          "Someone saved the project data since you loaded it.\n\n" +
          "Reload from the project? Your version is downloaded as a copy first, so nothing is lost. Then redo your changes on the new version."),
        );
        if (!ok) { this._central.stale = true; this._setStatus(tt("extStSaveChanged", "Not saved: the project data changed since you loaded it.")); return false; }
        this._downloadLocalCopy(X, rel);
        const file = await ctx.readFile(rel);
        await this._importCentral(file, X, current, tt("extReloadedProjectData", "Reloaded project data"));
        await this._loadRelationships(ctx);   // a reload replaced the store
        this._central.hash = current;
        this._central.stale = false;
        await this._relinkAfterImport({});
        return false;
      }
      this._setStatus(tt("extStSaving", "Saving to the project…"));
      const { buf, truncated } = projectWorkbookBuffer(this.store, X, {
        modelValues: await this._collectAllModelValues(),
        info: { fileName: rel.split("/").pop() },
        rowStatus: this._rowStatusFn(),
      });
      await ctx.writeFile(rel, buf);
      let saved = null;
      try { saved = await ctx.hash(rel); } catch (err) { saved = null; }
      this._central.hash = saved;
      this.store.state.cdeBase = saved;
      this.store.markSaved();
      this.store.saveSession();
      ctx.appendEvents([{
        type: "report.save", target: rel,
        payload: { kind: "extdata", federationId: (ctx.ltf && ctx.ltf.id) || "", file: rel.split("/").pop() },
      }]).catch((err) => console.warn("[ext] report.save event failed", err));
      this._setStatus(truncated
        ? tt("extStSavedTrunc", "Saved to the project: {file} ({n} cells truncated to the Excel limit).", { file: rel, n: truncated })
        : tt("extStSaved", "Saved to the project: {file}.", { file: rel }));
      return true;
    } catch (err) {
      console.warn("[ext] save to project failed", err);
      this._setStatus(err && err.readOnly
        ? tt("extStNoWrite", "Not saved: no write access to {folder}.", { folder })
        : tt("extStNotSaved", "Not saved: {msg}", { msg: err?.message || err }));
      return false;
    } finally {
      this._saving = false;
    }
  }

  // "Model status" column: only the active class has live link data
  _rowStatusFn() {
    const cls = this.store.state.activeClass;
    const linked = !!this.index;
    return (c, sk) => {
      if (c !== cls || !linked) return "";
      if (this._orphans && this._orphans.has(sk)) return "not in model";
      if (this._unavailable && this._unavailable.has(sk)) return "model not loaded";
      return "in model";
    };
  }

  async _populateClasses() {
    this._setStatus(tt("extStReadingClasses", "Reading IFC classes…"));
    const classes = await this.multi.listClasses();
    this.el.classSel.innerHTML =
      `<option value="" disabled selected>${esc(tt("extSelectClass", "Select an IFC Class…"))}</option>` +
      classes
        .map((c) => `<option value="${esc(c.name)}">${esc(c.name)} (${c.count})</option>`)
        .join("");
    this.el.classSel.disabled = false;
    this._setStatus("");
  }

  // ---- model scope (multi-select, Phase 1 multi-model) ----
  // The old single-select switched per-file localStorage sessions; with
  // the combined project slot the selector's job is now SCOPE: choose
  // which loaded models feed the class list, the grid and the exports.
  // Out-of-scope rows stay in the store untouched (never orphaned).
  _modelEntries() {
    // union: registered live sources + store registry (rows may reference
    // models that are not loaded right now). The SAME physical model can
    // appear under two ids (IFC file name and fragments id) - group
    // aliases into ONE entry; the ids array keeps every alias so scope
    // matching stays exact.
    const trim = (s) => String(s || "").replace(/_\d+_\d+$/, "");
    const groups = []; // [{ ids:[], label, available }]
    const add = (id, available, preferLabel) => {
      if (!id) return;
      let g = groups.find((x) => x.ids.some((a) => isModelIdAlias(a, id)));
      if (!g) {
        g = { ids: [], label: "", available: false };
        groups.push(g);
      }
      if (!g.ids.includes(id)) g.ids.push(id);
      g.available = g.available || available;
      // label preference: the raw IFC file name wins, else shortest id
      const cand = preferLabel || trim(id);
      if (!g.label || /\.ifc$/i.test(String(preferLabel || "")) || cand.length < g.label.length)
        g.label = cand;
    };
    for (const mid of this.multi.modelIds) add(mid, this.multi.isAvailable(mid));
    for (const m of this.store.listModels())
      add(m.id, false, /\.ifc$/i.test(String(m.fileName || "")) ? m.fileName : null);
    // discipline tag from the coordination registry, shown in the menu so
    // the same-discipline default scope is self-explanatory
    try {
      const regs = window.__cooModels?.list?.() || [];
      for (const g of groups) {
        const reg = regs.find((r) => g.ids.some((id) => r.id === id || isModelIdAlias(r.id, id)));
        if (reg?.tag) g.label += " [" + String(reg.tag).toUpperCase() + "]";
      }
    } catch { /* no registry */ }
    return groups.sort((a, b) => a.label.localeCompare(b.label));
  }
  _renderModelsLabel() {
    const lbl = this.el.btnModelsLabel;
    if (!lbl) return;
    const entries = this._modelEntries();
    const scope = this.store.state.modelScope;
    if (!entries.length) { lbl.textContent = tt("extNoModel", "No model"); return; }
    if (entries.length === 1) { lbl.textContent = entries[0].label; return; }
    const entryInScope = (e) => scope === null || e.ids.some((id) => this.multi.inScope(id));
    const inScope = entries.filter(entryInScope).length;
    lbl.textContent = scope === null || inScope === entries.length
      ? tt("extAllModelsN", "All models ({n})", { n: entries.length })
      : tt("extNOfModels", "{k}/{n} models", { k: inScope, n: entries.length });
  }
  // The menu stays open while models are ticked (same as the qcp explorer).
  // The scope is applied ONCE, when the menu closes (outside click, the
  // button again, Esc): each change re-lists classes and re-links the
  // table, one pass per click would be slow. The label follows every click.
  _openModelsMenu() {
    if (this._modelsMenu) { this._closeModelsMenu(); return; }
    const entries = this._modelEntries();
    const scope = this.store.state.modelScope;
    const entryChecked = (e) => scope === null || e.ids.some((id) => this.multi.inScope(id));
    const start = new Set(entries.filter(entryChecked));
    const picked = new Set(start);
    const menu = document.createElement("div");
    menu.dataset.viewerTheme = "";
    menu.dataset.viewerDataTheme = "";
    menu.className =
      "fixed z-[300] w-64 max-h-72 overflow-y-auto scrollbar-thin bg-white border border-slate-300 rounded-md shadow-xl p-1.5 text-xs flex flex-col gap-0.5";
    menu.__entries = entries;
    menu.__pending = null;
    const mkRow = (label, bold, muted) => {
      const row = h(`
        <label class="flex items-center gap-2 px-1.5 py-1 hover:bg-slate-50 rounded cursor-pointer${bold ? " font-semibold border-b border-slate-100" : ""}${muted ? " text-slate-400" : ""}">
          <input type="checkbox" class="accent-blue-600 shrink-0"/>
          <span class="truncate">${esc(label)}</span>
        </label>`);
      menu.appendChild(row);
      return row.querySelector("input");
    };
    const boxes = new Map(); // entry -> checkbox
    const allBox = entries.length ? mkRow(tt("extAllModels", "All models"), true, false) : null;
    // ticks, the "All models" state and the button label follow every click
    const sync = () => {
      for (const [e, b] of boxes) b.checked = picked.has(e);
      if (allBox) {
        allBox.checked = picked.size === entries.length;
        allBox.indeterminate = picked.size > 0 && picked.size < entries.length;
      }
      const same = picked.size === start.size && [...picked].every((e) => start.has(e));
      menu.__pending = same ? null : entries.filter((e) => picked.has(e));
      const lbl = this.el.btnModelsLabel;
      if (lbl && entries.length > 1) {
        lbl.textContent = picked.size === entries.length
          ? tt("extAllModelsN", "All models ({n})", { n: entries.length })
          : tt("extNOfModels", "{k}/{n} models", { k: picked.size, n: entries.length });
      }
    };
    if (allBox) {
      allBox.addEventListener("change", () => {
        picked.clear();
        if (allBox.checked) entries.forEach((e) => picked.add(e));
        sync();
      });
    }
    for (const e of entries) {
      const box = mkRow(e.label + (e.available ? "" : " " + tt("extNotLoaded", "(not loaded)")), false, !e.available);
      boxes.set(e, box);
      box.addEventListener("change", () => {
        if (box.checked) picked.add(e); else picked.delete(e);
        sync();
      });
    }
    if (!entries.length)
      menu.appendChild(h(`<p class="text-slate-400 italic text-center py-2">${esc(tt("extNoModels", "No models"))}</p>`));
    sync();

    document.body.appendChild(menu);
    const r = this.el.btnModels.getBoundingClientRect();
    menu.style.top = r.bottom + 4 + "px";
    menu.style.left = Math.min(r.left, window.innerWidth - 270) + "px";
    this._modelsMenu = menu;
    setTimeout(() => {
      if (this._modelsMenu !== menu) return; // closed again meanwhile
      this._modelsMenuOutside = (ev) => {
        if (ev.target?.closest?.("[data-theme-toggle], #theme-toggle")) return;
        if (this._modelsMenu && !this._modelsMenu.contains(ev.target) && !this.el.btnModels.contains(ev.target))
          this._closeModelsMenu();
      };
      this._modelsMenuKey = (ev) => { if (ev.key === "Escape") this._closeModelsMenu(); };
      document.addEventListener("mousedown", this._modelsMenuOutside);
      document.addEventListener("keydown", this._modelsMenuKey, true);
    }, 0);
  }
  _closeModelsMenu() {
    const menu = this._modelsMenu;
    if (menu) { menu.remove(); this._modelsMenu = null; }
    if (this._modelsMenuOutside) { document.removeEventListener("mousedown", this._modelsMenuOutside); this._modelsMenuOutside = null; }
    if (this._modelsMenuKey) { document.removeEventListener("keydown", this._modelsMenuKey, true); this._modelsMenuKey = null; }
    if (menu && menu.__pending) this._commitModelScope(menu.__pending, menu.__entries);
    else this._renderModelsLabel();
  }
  // nothing ticked = all models (an empty table is never a useful scope)
  _commitModelScope(checkedEntries, entries) {
    const chosen = checkedEntries.length ? checkedEntries : entries;
    // scope carries EVERY alias id of every checked entry; null = all
    const norm =
      chosen.length === entries.length
        ? null
        : chosen.flatMap((e) => e.ids);
    // explicit choice: the discipline auto-default stops overriding it
    this.store.state.modelScopeUser = true;
    if (!this.store.setModelScope(norm)) this.store.saveSession();
    this.multi.setScope(norm);
    this._renderModelsLabel();
    this._onScopeChanged().catch((err) => console.warn("[ext] scope change failed", err));
  }
  // scope changed: class counts, key candidates and the index are all
  // scope-dependent. Re-list classes, then re-link the active class if it
  // already has a key (resume path: no undo entries, rows kept).
  async _onScopeChanged() {
    this.index = null;
    this._checked.clear(); this._syncMasterCheck();
    await this._populateClasses();
    const cls = this.store.state.activeClass;
    const list = this.store.listFor(cls);
    if (cls && list && list.keyAttribute) {
      this.el.classSel.value = cls;
      await this._populateKeys(cls);
      this.el.keySel.value = list.keyAttribute;
      await this._link({ resume: true });
    } else if (this.grid) {
      this.grid.setData([]);
      this.el.placeholder.style.display = "";
    }
    this._setStatus(
      this.store.state.modelScope === null
        ? tt("extStScopeAll", "Model scope: all models.")
        : tt("extStScopeN", "Model scope: {n} model(s).", { n: this.store.state.modelScope.length }),
    );
  }

  // ---- Groups visibility menu (like the qcp pset multi-select) ----
  _openGroupsMenu() {
    if (this._groupsMenu) { this._closeGroupsMenu(); return; }
    const groups = this.store.state.groups;
    const menu = document.createElement("div");
    menu.dataset.viewerTheme = "";
    menu.dataset.viewerDataTheme = "";
    menu.className =
      "fixed z-[300] w-56 max-h-72 overflow-y-auto scrollbar-thin bg-white border border-slate-300 rounded-md shadow-xl p-1.5 text-xs flex flex-col gap-0.5";
    const mkRow = (label, checked, onChange, bold) => {
      const row = h(`
        <label class="flex items-center gap-2 px-1.5 py-1 hover:bg-slate-50 rounded cursor-pointer${bold ? " font-semibold border-b border-slate-100" : ""}">
          <input type="checkbox" class="accent-blue-600 shrink-0" ${checked ? "checked" : ""}/>
          <span class="truncate">${esc(label)}</span>
        </label>`);
      row.querySelector("input").addEventListener("change", (e) => onChange(e.target.checked));
      return row;
    };
    // All groups master toggle
    menu.appendChild(mkRow(tt("extAllGroups", "All groups"), this._visibleGroups === null && this._showModelCols, (on) => {
      this._visibleGroups = on ? null : new Set();
      this._showModelCols = on;
      this._closeGroupsMenu(); this._openGroupsMenu(); // re-render menu
      this._applyGroupVisibility();
    }, true));
    // model attribute columns
    menu.appendChild(mkRow(tt("extModelAttributes", "Model attributes"), this._showModelCols, (on) => {
      this._showModelCols = on;
      this._applyGroupVisibility();
    }));
    // Model relationships calculation columns (Parent, ClashRefs, ...)
    menu.appendChild(mkRow(tt("extCalcColumns", "Calculation columns"), this._showHelperCols, (on) => {
      this._showHelperCols = on;
      this._applyGroupVisibility();
    }));
    // one row per group
    for (const g of groups) {
      const visible = this._visibleGroups === null || this._visibleGroups.has(g.id);
      menu.appendChild(mkRow(g.name, visible, (on) => {
        if (this._visibleGroups === null)
          this._visibleGroups = new Set(groups.map((x) => x.id));
        if (on) this._visibleGroups.add(g.id);
        else this._visibleGroups.delete(g.id);
        if (this._visibleGroups.size === groups.length) this._visibleGroups = null;
        this._applyGroupVisibility();
      }));
    }
    if (!groups.length)
      menu.appendChild(h(`<p class="text-slate-400 italic text-center py-2">${esc(tt("extNoGroupsYet", "No groups yet"))}</p>`));

    document.body.appendChild(menu);
    const r = this.el.btnGroups.getBoundingClientRect();
    menu.style.top = r.bottom + 4 + "px";
    menu.style.left = Math.min(r.left, window.innerWidth - 240) + "px";
    this._groupsMenu = menu;
    setTimeout(() => {
      this._groupsMenuOutside = (ev) => {
        if (ev.target?.closest?.("[data-theme-toggle], #theme-toggle")) return;
        if (this._groupsMenu && !this._groupsMenu.contains(ev.target) && ev.target !== this.el.btnGroups)
          this._closeGroupsMenu();
      };
      document.addEventListener("mousedown", this._groupsMenuOutside);
    }, 0);
  }
  _closeGroupsMenu() {
    if (this._groupsMenu) { this._groupsMenu.remove(); this._groupsMenu = null; }
    if (this._groupsMenuOutside) { document.removeEventListener("mousedown", this._groupsMenuOutside); this._groupsMenuOutside = null; }
  }
  _applyGroupVisibility() {
    this._renderGroupsLabel();
    if (this.grid) this.grid.setColumns(this._buildColumns());
  }
  _renderGroupsLabel() {
    const total = this.store.state.groups.length;
    const shown = this._visibleGroups === null ? total : this._visibleGroups.size;
    this.el.btnGroupsLabel.textContent =
      this._visibleGroups === null && this._showModelCols
        ? tt("extAllGroups", "All groups")
        : this._showModelCols
        ? tt("extNOfGroups", "{k}/{n} groups", { k: shown, n: total })
        : tt("extNOfGroupsNoModel", "{k}/{n} groups, no model", { k: shown, n: total });
  }

  // ---- checkbox multi-selection ----
  _visibleKeys() {
    try { return this.grid.getRows("active").map((r) => r.getData()[KEY_FIELD]); }
    catch { return []; }
  }
  _toggleAllChecks(on) {
    const keys = this._visibleKeys(); // respects current filters
    if (on) keys.forEach((k) => this._checked.add(k));
    else keys.forEach((k) => this._checked.delete(k));
    this._repaintChecks();
    this._pushCheckedTo3D();
  }
  // repaint all visible checkbox cells + the master state (no grid rebuild)
  _repaintChecks() {
    if (!this.grid) return;
    try {
      this.grid.getRows("active").forEach((r) => {
        const c = r.getCell("_sel");
        const box = c && c.getElement().querySelector("input");
        if (box) box.checked = this._checked.has(r.getData()[KEY_FIELD]);
      });
    } catch { /* grid mid-render */ }
    this._syncMasterCheck();
  }
  _syncMasterCheck() {
    const box = this._masterCheck;
    if (!box) return;
    const keys = this._visibleKeys();
    const n = keys.filter((k) => this._checked.has(k)).length;
    box.checked = n > 0 && n === keys.length;
    box.indeterminate = n > 0 && n < keys.length;
    if (this.el.selCount) {
      this.el.selCount.style.display = this._checked.size ? "" : "none";
      this.el.selCount.textContent = tt("extSelectedN", "Selected: {n}", { n: this._checked.size });
    }
  }
  // checked rows -> 3D selection (array form clears + replaces atomically).
  // The viewer highlights within ONE model: when every checked row lives in
  // the same model, that model is activated first; mixed sets select the
  // active model's subset and report the remainder.
  async _pushCheckedTo3D() {
    this._syncMasterCheck();
    if (typeof window.selectByExpressID !== "function") return;
    const rows = this.store.active?.rows || {};
    const cls = this.store.state.activeClass;
    const byModel = new Map(); // mid -> [{ sk, row }]
    for (const k of this._checked) {
      const row = rows[k];
      if (!row) continue;
      const mid = row.modelId || parseRowKey(k).modelId;
      if (!byModel.has(mid)) byModel.set(mid, []);
      byModel.get(mid).push({ sk: k, row });
    }

    // single-model selection: make that model active first (kept behavior)
    if (byModel.size === 1 && window.__cooModels?.setActive) {
      const mid = [...byModel.keys()][0];
      if (mid && !this._isActiveViewerModel(mid)) {
        const target = (window.__cooModels.list?.() || []).find(
          (m) => m.id === mid || isModelIdAlias(m.id, mid),
        );
        if (target) {
          window.__cooModels.setActive(target.id);
          this._rebuildKeyMaps();
        }
      }
    }

    let ids = [];
    let offModel = 0;
    let unresolved = 0;
    for (const [mid, list] of byModel) {
      const available = this.multi.isAvailable(mid);
      for (const { sk, row } of list) {
        let lid = row.localId;
        if (lid == null && row.globalId && available) {
          // qcp pattern: resolve at interaction time, inside the row's model
          lid = await this.resolver.resolveGuid(mid, cls, row.globalId);
          if (lid != null) this.store.patchLocalIds({ [sk]: lid }, cls);
        }
        if (lid == null) { unresolved++; continue; }
        if (this._isActiveViewerModel(mid)) ids.push(lid);
        else offModel++;
      }
    }
    if (unresolved || offModel) {
      const parts = [];
      if (unresolved) parts.push(tt("extStUnresolved", "{n} not matched to a model element", { n: unresolved }));
      if (offModel) parts.push(tt("extStOffModel", "{n} in non-active models (multi-model selection)", { n: offModel }));
      this._setStatus(parts.join("; ") + ".");
    }
    this._suppressSel = true;
    try {
      window.selectByExpressID(ids.length ? ids : null, "ext-panel");
    } finally {
      // let the mirrored qcp-selection event pass before re-enabling
      setTimeout(() => { this._suppressSel = false; }, 0);
    }
  }

  // federation mode: purging deletes rows from the TEAM file, admins only
  _canPurge() {
    const fed = this._cdeFed();
    return !fed || !!fed.isAdmin;
  }
  _updatePurgeUi() {
    const n = this._canPurge() ? this._orphans.size : 0;
    this.el.btnPurge.style.display = n ? "" : "none";
    if (n) this.el.btnPurge.textContent = tt("extPurgeN", "Purge {n} orphaned", { n });
  }
  _purgeOrphans() {
    if (!this._canPurge()) { this._setStatus(tt("extStPurgeAdmin", "Only an admin can purge orphaned rows from the project data.")); return; }
    const keys = [...this._orphans];
    if (!keys.length) return;
    if (!window.confirm(tt("extCfPurge",
      "Delete {n} orphaned row(s)?\n\nThese elements no longer exist in the model. Their external values are removed. Undoable from the toolbar.",
      { n: keys.length },
    ))) return;
    this.store.deleteRows(keys, "rows:purge-orphans");
    this._orphans.clear();
    this._checked.clear(); this._syncMasterCheck();
    this._updatePurgeUi();
    this._rebuildKeyMaps();
    this.refreshGrid();
    this._setStatus(tt("extStPurged", "{n} orphaned rows removed.", { n: keys.length }));
  }

  async _resumeSession() {
    let cls = this.store.state.activeClass;
    // session restored without a usable active class: fall back to the
    // first class that has rows, so the grid never sits silently empty
    // after a refresh (probe-confirmed: activeClass "" -> zero maps)
    if (!cls || !this.store.listFor(cls)) {
      const lists = this.store.state.lists || {};
      cls = Object.keys(lists).find(
        (c) => Object.keys(lists[c]?.rows || {}).length,
      ) || "";
      if (cls) this.store.setActiveClass(cls);
    }
    const list = this.store.listFor(cls);
    if (!cls || !list) { this._rebuildKeyMaps(); return; }
    this.el.classSel.value = cls;
    await this._populateKeys(cls);
    if (list.keyAttribute) {
      this.el.keySel.value = list.keyAttribute;
      this.el.btnLoad.disabled = false;
      await this._link({ resume: true });
    } else {
      // no match key yet: grid and sync maps come from the store alone;
      // the matcher stays what it is for, Excel matching
      this.refreshGrid();
    }
  }

  // ==========================================================
  // toolbar wiring
  // ==========================================================
  _wireToolbar() {
    this.el.classSel.addEventListener("change", async () => {
      const cls = this.el.classSel.value;
      await this._populateKeys(cls);
      // switching to a class that already has a linked list: load it right
      // away as its own separate table, never mixed with the previous class
      this._checked.clear(); this._syncMasterCheck();
      const existing = this.store.listFor(cls);
      if (existing && existing.keyAttribute) {
        this.el.keySel.value = existing.keyAttribute;
        this.el.btnLoad.disabled = false;
        await this._link({ resume: true });
      } else if (this.grid) {
        // new class: empty grid until the user links a key
        this.index = null;
        this.grid.setData([]);
        this.el.placeholder.style.display = "";
        this._setStatus(tt("extStPickKey", "Pick a Match Key and Link to start a new list for {cls}.", { cls }));
      }
    });
    this.el.keySel.addEventListener("change", () => {
      this.el.btnLoad.disabled = !this.el.keySel.value;
    });
    this.el.btnLoad.addEventListener("click", () => this._link());
    this.el.btnUndo.addEventListener("click", () => this.store.undo());
    this.el.btnRedo.addEventListener("click", () => this.store.redo());
    this.el.btnImport.addEventListener("click", () => this._doImport());
    this.el.btnExport.addEventListener("click", () => this._doExport());
    // M3.3b: federation mode saves ONE project file (button + Ctrl+S while
    // this panel is on screen). Clash decisions keep their own Ctrl+S flush.
    if (this._cdeFed()) this.el.btnSaveProject.classList.remove("hidden");
    this.el.btnSaveProject.addEventListener("click", () => this._saveCentral());
    window.addEventListener("keydown", (e) => {
      if (!(e.ctrlKey || e.metaKey) || String(e.key).toLowerCase() !== "s") return;
      if (!this._cdeFed() || !this._panelVisible()) return;
      e.preventDefault();
      this._saveCentral();
    });
    this.el.btnModels.addEventListener("click", (e) => { e.stopPropagation(); this._openModelsMenu(); });
    this.el.btnGroups.addEventListener("click", (e) => { e.stopPropagation(); this._openGroupsMenu(); });
    this.el.btnPurge.addEventListener("click", () => this._purgeOrphans());
    this.el.btnClear.addEventListener("click", () => this._doClear());
    this.el.btnModelCols.addEventListener("click", () => this._openModelColsDialog());
    this.el.btnManage.addEventListener("click", () => openManageDialog(this.store));
    this.el.searchInput.addEventListener("input", () => {
      this._search = this.el.searchInput.value || "";
      this._applyFilters();
    });
    this.el.btnClearFilters.addEventListener("click", () => this._clearAllFilters());
    this.el.discSel.addEventListener("change", () => {
      this._activeDiscId = this.el.discSel.value;
      this._activeCell = null;
      this._hideFillHandle();
      if (this.grid) this.grid.setColumns(this._buildColumns());
    });
  }

  async _populateKeys(className) {
    if (!className) return;
    this.el.keySel.disabled = true;
    this.el.btnLoad.disabled = true;
    this._setStatus(tt("extStSampling", "Sampling key candidates…"));
    const cands = await this.multi.listKeyCandidates(className);
    this.el.keySel.innerHTML =
      `<option value="" disabled selected>${esc(tt("extSelectKey", "Select key column…"))}</option>` +
      cands
        .map(
          (c) =>
            `<option value="${esc(c.path)}">${esc(c.label || c.path)} (${esc(tt("extPctFilled", "{p}% filled", { p: Math.round(c.fillRatio * 100) }))})</option>`,
        )
        .join("");
    this.el.keySel.disabled = false;
    this._setStatus("");
  }

  // ==========================================================
  // Link: build model index + seed rows
  // ==========================================================
  async _link({ resume = false } = {}) {
    const className = this.el.classSel.value;
    const keyPath = this.el.keySel.value;
    if (!className || !keyPath) return;

    this._setStatus(tt("extStIndexing", "Indexing model elements…"));
    this.el.btnLoad.disabled = true;
    try {
      this.index = await this.multi.buildModelIndex(className, keyPath, {
        onProgress: (p) => this._setStatus(tt("extStIndexingPct", "Indexing… {p}%", { p: Math.round(p * 100) })),
      });

      // v3: each class has its own list, activate it, then set its key
      // (v6 confirmed: the key attribute is SHARED per class across models)
      this.store.setActiveClass(className);
      if (!resume || this.store.active.keyAttribute !== keyPath) {
        this.store.configure({ keyAttribute: keyPath });
      }

      this._orphans = new Set();
      this._unavailable = new Set();

      if (resume) {
        // no undo entry on resume: re-resolve localIds via GlobalId, then by
        // key (imported/recovered rows may have no GlobalId yet), always
        // WITHIN the row's own model. Three outcomes per row:
        //   resolved      -> localId patched
        //   model has no source right now -> UNAVAILABLE, row untouched
        //     (v6 rule: unavailable is NOT orphaned; never purge these)
        //   model available but element gone -> ORPHAN
        const patch = {};
        for (const [sk, row] of Object.entries(this.store.active.rows)) {
          const mid = row.modelId || parseRowKey(sk).modelId;
          // out-of-scope = unavailable for this pass: row kept, untouched,
          // NEVER orphaned (mirrors the unloaded-model rule)
          if (!this.multi.isAvailable(mid) || !this.multi.inScope(mid)) {
            this._unavailable.add(sk);
            continue;
          }
          const idx = this.index.perModel.get(mid);
          if (!idx) { this._unavailable.add(sk); continue; }
          let lid = row.globalId ? idx.guidToLocal.get(row.globalId) : null;
          if (lid == null) {
            const hit = idx.byKey.get(row.key || parseRowKey(sk).key);
            if (hit) { lid = hit.localId; row.globalId = hit.globalId; }
          }
          if (lid != null) patch[sk] = lid;
          else { this._orphans.add(sk); row.localId = null; }
        }
        this.store.patchLocalIds(patch);
        // add any model elements that appeared since last session,
        // per model so each row lands under its composite key
        for (const [mid, idx] of this.index.perModel) {
          const newRows = {};
          for (const [key, hit] of idx.byKey) {
            if (!this.store.active.rows[rowKey(mid, key)])
              newRows[key] = { modelId: mid, globalId: hit.globalId, localId: hit.localId, values: {} };
          }
          if (Object.keys(newRows).length) this.store.mergeRows(newRows, "rows:model-sync");
        }
      } else {
        // seed rows per model (values untouched; incoming has none)
        for (const [mid, idx] of this.index.perModel) {
          const rowsIn = {};
          for (const [key, hit] of idx.byKey) {
            rowsIn[key] = { modelId: mid, globalId: hit.globalId, localId: hit.localId, values: {} };
          }
          if (Object.keys(rowsIn).length) this.store.mergeRows(rowsIn, "rows:model-load");
        }
      }

      this._rebuildKeyMaps();
      this._renderMatchBadge();
      await this._refreshModelValues();
      this.refreshGrid();

      ["btnImport", "btnExport", "btnModelCols", "btnManage", "discSel", "btnGroups", "searchInput", "btnClearFilters"].forEach(
        (k) => (this.el[k].disabled = false),
      );
      this._populateDiscSel();
      const noSchema = this.store.state.disciplines.length === 0;
      this._updatePurgeUi();
      const idxs = [...this.index.perModel.values()];
      const dupCount = idxs.reduce((n, x) => n + x.duplicates.length, 0);
      const missCount = idxs.reduce((n, x) => n + x.missingKey.length, 0);
      const linked = idxs.reduce((n, x) => n + x.byKey.size, 0);
      this._setStatus(
        tt("extStLinked", "{n} elements linked", { n: linked }) +
        (this._orphans.size ? tt("extStLinkedOrphans", ", {n} orphaned rows (element missing in model)!", { n: this._orphans.size }) : "") +
        (this._unavailable.size ? tt("extStLinkedUnavail", ", {n} rows from models not loaded (kept).", { n: this._unavailable.size }) : "") +
        (dupCount ? tt("extStLinkedDup", ", {n} duplicate keys in model!", { n: dupCount }) : "") +
        (missCount ? tt("extStLinkedNoKey", ", {n} elements without key.", { n: missCount }) : "") +
        (noSchema ? tt("extStLinkedNext", " Next: add a discipline (Disciplines) or Import Excel.") : ""),
      );
    } catch (err) {
      console.warn("[ext] link failed", err);
      this._setStatus(tt("extStLinkFailed", "Link failed: {msg}", { msg: err?.message || err }));
    } finally {
      this.el.btnLoad.disabled = false;
    }
  }

  _rebuildKeyMaps() {
    this._keyToLocal.clear();
    this._localToKey.clear();
    this._guidToKey.clear();
    const rows = this.store.active?.rows || {};
    for (const [sk, row] of Object.entries(rows)) {
      const mid = row.modelId || parseRowKey(sk).modelId;
      // rows from unavailable models never answer viewer events
      if (!this.multi.isAvailable(mid) || !this.multi.inScope(mid)) continue;
      // guid identity: model-aware, collision-free, works without localId
      if (row.globalId)
        this._guidToKey.set(canonicalModelId(mid) + "\u0000" + row.globalId, sk);
      if (row.localId == null) continue;
      this._keyToLocal.set(sk, row.localId);
      // legacy fallback: localIds collide ACROSS models; only the active
      // viewer model's rows may answer localId-only selection events
      if (this._isActiveViewerModel(mid)) this._localToKey.set(row.localId, sk);
    }
    if (this.el.linkedCount) this.el.linkedCount.textContent = String(this._keyToLocal.size);
  }

  _renderMatchBadge() {
    if (!this.report) {
      this.el.matchBadge.textContent = this.index
        ? tt("extBadgeLinked", "{n} linked", { n: [...this.index.perModel.values()].reduce((n, x) => n + x.byKey.size, 0) })
        : "";
      this.el.matchBadge.className = "text-[11px] font-semibold text-emerald-600 ml-1";
      return;
    }
    const c = this.report.counts;
    this.el.matchBadge.textContent =
      tt("extBadgeReport", "{m} matched | {x} excel-only | {o} model-only", { m: c.matched, x: c.excelOnly, o: c.modelOnly });
    this.el.matchBadge.className =
      "text-[11px] font-semibold ml-1 " +
      (c.excelOnly ? "text-amber-600" : "text-emerald-600");
  }

  // called by ext-excel after import: keys from the sheet
  applyMatchReport(excelKeys) {
    if (!this.index) return null;
    this.report = buildMatchReport(excelKeys, this.index);
    this._renderMatchBadge();
    return this.report;
  }

  // ==========================================================
  // model read-only columns
  // ==========================================================
  async _openModelColsDialog() {
    // step-3 minimal picker: prompt-driven multi select via checkboxes dialog
    const className = this.store.state.activeClass;
    if (!className) return;
    const cands = await this.multi.listKeyCandidates(className);
    const current = new Set((this.store.active?.modelColumns || []).map((c) => c.id));
    const dlg = h(`
      <div data-viewer-theme data-viewer-data-theme class="fixed inset-0 z-[200] flex items-center justify-center bg-slate-900/40">
        <div class="bg-white rounded-xl shadow-2xl w-[420px] max-h-[70vh] flex flex-col p-4 gap-3">
          <div class="flex items-center justify-between border-b border-slate-100 pb-2">
            <h3 class="text-sm font-bold text-slate-800">${esc(tt("extModelColsTitle", "Add Model attributes (read-only)"))}</h3>
            <button data-x class="text-slate-400 hover:text-slate-700">✕</button>
          </div>
          <div data-list class="flex-1 overflow-auto scrollbar-thin flex flex-col gap-1 text-xs"></div>
          <div class="flex justify-end gap-2 pt-2 border-t border-slate-100">
            <button data-cancel class="${BTN_CLS}">${esc(tt("btnCancel", "Cancel"))}</button>
            <button data-apply class="${BTN_CLS} !bg-blue-600 !text-white !border-blue-600 hover:!bg-blue-700">${esc(tt("extApply", "Apply"))}</button>
          </div>
        </div>
      </div>
    `);
    const list = dlg.querySelector("[data-list]");
    // search on top; pset//prop display (storage keeps ":::")
    const searchRow = h(`
      <div class="flex gap-1 items-center pb-1 shrink-0">
        <i data-lucide="search" class="w-3.5 h-3.5 text-slate-400 shrink-0"></i>
        <input data-search class="flex-1 min-w-0 border border-slate-300 rounded px-1.5 py-0.5 text-xs outline-none focus:border-blue-400" placeholder="${esc(tt("extSearchModelAttrs", "Search model attributes"))}" />
      </div>`);
    list.parentElement.insertBefore(searchRow, list);
    const renderList = (q) => {
      const query = (q || "").trim().toLowerCase();
      list.innerHTML = "";
      for (const c of cands) {
        const shown = c.path.replace(":::", "//");
        if (query && !shown.toLowerCase().includes(query)) continue;
        list.appendChild(
          h(`<label class="flex items-center gap-2 px-1 py-0.5 hover:bg-slate-50 rounded">
               <input type="checkbox" value="${esc(c.path)}" ${picked.has(c.path) ? "checked" : ""}/>
               <span class="truncate" title="${esc(shown)}">${esc(shown)}</span>
             </label>`),
        );
      }
      if (!list.children.length)
        list.appendChild(h(`<p class="text-slate-400 italic text-center py-3">${esc(tt("extNoMatches", "No matches"))}</p>`));
    };
    // selection survives filtering
    const picked = new Set(current);
    list.addEventListener("change", (e) => {
      if (e.target.type !== "checkbox") return;
      if (e.target.checked) picked.add(e.target.value);
      else picked.delete(e.target.value);
    });
    searchRow.querySelector("[data-search]").addEventListener("input", (e) => renderList(e.target.value));
    renderList("");
    if (window.lucide?.createIcons) window.lucide.createIcons();
    const close = () => dlg.remove();
    dlg.querySelector("[data-x]").addEventListener("click", close);
    dlg.querySelector("[data-cancel]").addEventListener("click", close);
    dlg.querySelector("[data-apply]").addEventListener("click", async () => {
      const chosen = [...picked].map((p) => ({ id: p, name: p }));
      this.store.configure({ modelColumns: chosen });
      close();
      await this._refreshModelValues();
      this.refreshGrid();
    });
    document.body.appendChild(dlg);
  }

  // export needs model values for EVERY class, not just the active one -
  // other classes' rows keep their localIds, so their model attributes can
  // be read directly without re-linking
  // returns Map(storageKey -> { path: value }) across ALL classes
  async _collectAllModelValues() {
    const merged = new Map(this.modelValues); // active class (session cache)
    for (const [cls, list] of Object.entries(this.store.state.lists || {})) {
      if (cls === this.store.state.activeClass) continue;
      const colIds = (list.modelColumns || []).map((c) => c.id);
      if (!colIds.length) continue;
      const byModel = new Map(); // mid -> [{sk, localId}]
      for (const [sk, r] of Object.entries(list.rows)) {
        if (r.localId == null) continue;
        const mid = r.modelId || parseRowKey(sk).modelId;
        if (!this.multi.isAvailable(mid)) continue;
        if (!byModel.has(mid)) byModel.set(mid, []);
        byModel.get(mid).push({ sk, localId: r.localId });
      }
      for (const [mid, entries] of byModel) {
        try {
          const part = await this.multi.readModelColumns(
            mid,
            entries.map((e) => e.localId),
            colIds,
          );
          for (const e of entries) {
            const vals = part.get(e.localId);
            if (vals) merged.set(e.sk, vals);
          }
        } catch (e) {
          console.warn("[ext] model values for " + cls + " failed", e);
        }
      }
    }
    return merged;
  }

  async _refreshModelValues() {
    const cols = this.store.active?.modelColumns || [];
    this.modelValues.clear();
    if (!cols.length || !this.index) return;
    this._setStatus(tt("extStReadingCols", "Reading model columns…"));
    const paths = cols.map((c) => c.id);
    // group linked rows by model, read scoped, cache under storage keys
    const byModel = new Map(); // mid -> [{sk, localId}]
    for (const [sk, lid] of this._keyToLocal) {
      const mid = parseRowKey(sk).modelId;
      if (!byModel.has(mid)) byModel.set(mid, []);
      byModel.get(mid).push({ sk, localId: lid });
    }
    for (const [mid, entries] of byModel) {
      const part = await this.multi.readModelColumns(
        mid,
        entries.map((e) => e.localId),
        paths,
      );
      for (const e of entries) {
        const vals = part.get(e.localId);
        if (vals) this.modelValues.set(e.sk, vals);
      }
    }
    this._setStatus("");
  }

  // ==========================================================
  // grid
  // ==========================================================
  _buildColumns() {
    // qcp-style header: two-line label (prop over pset) + funnel filter icon
    const hf = (cell, params) => {
      const field = cell.getColumn().getField();
      const wrap = document.createElement("div");
      wrap.className = "qcp-hf-head ext-hf-head";
      const lbl = document.createElement("span");
      lbl.className = "qcp-hf-label";
      lbl.innerHTML = (params && params.label) || "";
      wrap.appendChild(lbl);
      const icon = document.createElement("span");
      icon.className = "qcp-hf-icon" + (this._filters[field] ? " qcp-hf-active" : "");
      icon.innerHTML = FUNNEL_SVG;
      icon.title = tt("extFilter", "Filter");
      icon.addEventListener("mousedown", (ev) => ev.stopPropagation());
      icon.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this._openHeaderFilter(field, icon);
      });
      wrap.appendChild(icon);
      this._hfIcons[field] = icon;
      return wrap;
    };
    // "Pset:::Prop" -> prop on top, pset below in small gray; plain names stay one line
    const twoLine = (name) => {
      const s = String(name || "");
      const i = s.indexOf(":::");
      if (i === -1) return esc(s);
      const pset = s.slice(0, i);
      const prop = s.slice(i + 3);
      return `${esc(prop)}<br><span class="ext-hf-sub">${esc(pset)}</span>`;
    };

    const keyName = this.store.active?.keyAttribute || "Key";
    const cols = [
      {
        title: "",
        field: "_sel",
        width: 34,
        frozen: true,
        headerSort: false,
        hozAlign: "center",
        headerHozAlign: "center",
        cssClass: "ext-col-sel",
        titleFormatter: () => {
          const box = document.createElement("input");
          box.type = "checkbox";
          box.title = tt("extCheckAllTip", "Check / uncheck all visible rows");
          this._masterCheck = box;
          this._syncMasterCheck();
          box.addEventListener("click", (e) => {
            e.stopPropagation();
            this._toggleAllChecks(box.checked);
          });
          return box;
        },
        formatter: (cell) => {
          const key = cell.getData()[KEY_FIELD];
          const box = document.createElement("input");
          box.type = "checkbox";
          box.checked = this._checked.has(key);
          box.addEventListener("click", (e) => {
            e.stopPropagation();
            if (box.checked) this._checked.add(key);
            else this._checked.delete(key);
            this._syncMasterCheck();
            this._pushCheckedTo3D();
          });
          return box;
        },
      },
      {
        title: "#",
        field: "_rownum",
        width: 50,
        frozen: true,
        headerHozAlign: "center",
        hozAlign: "center",
        headerSort: false,
        cssClass: "ext-col-rownum",
        formatter: (cell) => cell.getRow().getPosition(true), // live 1-based visible index
      },
      {
        title: keyName.replace(":::", "//"),
        field: "_keyLabel",
        frozen: true,
        cssClass: "ext-col-key",
        titleFormatter: hf,
        titleFormatterParams: { label: twoLine(keyName) },
      },
    ];
    // several linked models: show which model each row belongs to (system
    // column styling, uuid/size tails trimmed for display, raw id kept)
    if ((this.store.state.models || []).length > 1) {
      cols.push({
        title: tt("extModel", "Model"),
        field: "_modelId",
        cssClass: "ext-col-model",
        titleFormatter: hf,
        titleFormatterParams: { label: esc(tt("extModel", "Model")) },
        formatter: (cell) =>
          esc(String(cell.getValue() || "").replace(/_\d+_\d+$/, "")),
      });
    }
    const mcList = this._showModelCols ? (this.store.active?.modelColumns || []) : [];
    for (const mc of mcList) {
      cols.push({
        title: mc.name.replace(":::", "//"),
        field: "m:" + mc.id,
        cssClass: "ext-col-model",
        titleFormatter: hf,
        titleFormatterParams: { label: twoLine(mc.name) },
      });
    }
    // v2: groups are global and can be shared between disciplines.
    // Render each group EXACTLY ONCE (duplicate Tabulator fields would
    // corrupt the grid), under the first discipline that links it; the
    // title notes sharing. A group is writable when the discipline picked
    // v5: attributes carry their own discipline/group links; an attribute
    // is writable when ITS discipline is the one selected in "Write in".
    const activeDiscId = this._activeDiscId || null;
    for (const { discipline, groups } of this.store.structureFor(this.store.state.activeClass)) {
      const groupCols = [];
      for (const { group, attrs } of groups) {
        if (this._visibleGroups !== null && !this._visibleGroups.has(group.id)) continue;
        // helper (calculation) columns: hidden unless switched on in Groups
        const attrCols = attrs.filter((a) => !a.relHelper || this._showHelperCols).map((a) => {
          // derived (system) columns are never editable
          const writable = a.disciplineId === activeDiscId && !a.system;
          // formula columns: amber fill on the header label (same tone as
          // the Excel export marking), no fx text
          const lbl = a.system && a.relHelper
            ? `<span style="color:var(--viewer-data-muted, #94a3b8);font-style:italic" title="${esc(tt("extCalcColTip", "Calculation column from Model relationships (read-only)"))}">${esc(a.name)}</span>`
            : a.system
            ? `<span title="${esc(tt("extDerivedColTip", "Derived from Model relationships (read-only)"))}">${esc(a.name)}</span>`
            : a.hasFormula
            ? `<span class="ext-hf-formula" title="${esc(tt("extFormulaColTip", "This column held Excel formulas; exports write computed values"))}">${esc(a.name)}</span>`
            : esc(a.name);
          return {
            title: a.name,
            field: "a:" + a.id,
            cssClass: writable ? "ext-col-ext ext-col-writable" : "ext-col-ext ext-col-locked",
            editor: writable
              ? (cell, onRendered, success, cancel) => this._cellEditor(cell, onRendered, success, cancel)
              : false,
            titleFormatter: hf,
            titleFormatterParams: { label: lbl },
          };
        });
        if (attrCols.length) groupCols.push({ title: group.name, columns: attrCols });
      }
      if (groupCols.length) cols.push({ title: discipline.name, columns: groupCols });
    }
    return cols;
  }

  _buildRows() {
    const rows = [];
    let scopedOut = 0;
    const modelCols = this.store.active?.modelColumns || [];
    for (const [sk, row] of Object.entries(this.store.active?.rows || {})) {
      // scope is a view filter: out-of-scope rows stay in the store and
      // in every session save, they are just not displayed
      if (!this.multi.inScope(row.modelId || parseRowKey(sk).modelId)) { scopedOut++; continue; }
      // KEY_FIELD carries the composite STORAGE key (grid index, store
      // API handle); the user sees the plain match key in _keyLabel
      const r = { [KEY_FIELD]: sk, _keyLabel: row.key ?? parseRowKey(sk).key };
      const mv = this.modelValues.get(sk);
      for (const mc of modelCols) r["m:" + mc.id] = mv ? mv[mc.id] : null;
      for (const [aid, v] of Object.entries(row.values)) r["a:" + aid] = v;
      r._localId = row.localId;
      r._modelId = row.modelId || parseRowKey(sk).modelId;
      rows.push(r);
    }
    rows.sort((a, b) => String(a._keyLabel).localeCompare(String(b._keyLabel), undefined, { numeric: true }));
    this._scopedOut = scopedOut;
    return rows;
  }

  refreshGrid() {
    this._rebuildKeyMaps();
    const data = this._buildRows();
    // scope must never hide rows silently (probe-confirmed failure mode)
    if (this._scopedOut !== this._scopedOutShown) {
      this._scopedOutShown = this._scopedOut;
      if (this._scopedOut)
        this._setStatus(tt("extStScopedOut", "{n} rows hidden by model scope (Models menu).", { n: this._scopedOut }));
    }
    this.el.placeholder.style.display = data.length ? "none" : "";
    if (this.grid) {
      this._activeCell = null;
      this._hideFillHandle();
      this._hfIcons = {}; // rebuilt by titleFormatter on setColumns
      this.grid.setColumns(this._buildColumns());
      this.grid.setData(data).then(() => this._renumber());
      this._applyFilters();
      return;
    }
    const gridH = Math.max(this.el.gridWrap.clientHeight || 0, 300);
    this.grid = new this.Tabulator(this.el.grid, {
      index: KEY_FIELD,
      nestedFieldSeparator: false, // dotted pset paths are literal keys
      data,
      columns: this._buildColumns(),
      layout: "fitDataFill",
      height: gridH + "px",
      renderHorizontal: "virtual",
      renderVertical: "virtual",
      virtualDomBuffer: 600,
      movableColumns: true,
      resizableColumns: "header",
      selectable: false,
      columnDefaults: { tooltip: false, headerTooltip: false },
      rowFormatter: (row) => this._applyRowSelStyle(row),
    });
    // Select-in-3D from read-only cells only. rowClick fired on EVERY cell
    // click, so clicking a cell to edit it also triggered a 3D selection -
    // that fought the editor and kicked off the info-panel update while
    // Tabulator was opening the input. Editable cells now just edit.
    this.grid.on("cellClick", (e, cell) => {
      const col = cell.getColumn().getDefinition();
      if (col.editor) {
        // editing, not selecting - anchor the fill handle to this cell
        this._activeCell = { key: cell.getData()[KEY_FIELD], colKey: col.field };
        this._positionFillHandle();
        return;
      }
      if (col.field === "_sel") return; // the checkbox handles itself
      this._activeCell = null;
      this._hideFillHandle();
      this._onRowClick(cell.getRow(), e);
    });
    // keep the overlay glued to the cell while scrolling
    this.grid.on("scrollVertical", () => this._positionFillHandle());
    this.grid.on("scrollHorizontal", () => this._positionFillHandle());
    this.grid.on("cellEdited", (cell) => this._onCellEdited(cell));
    this.grid.on("dataProcessed", () => this._renumber());
    this.grid.on("renderComplete", () => this._renumber());
  }

  // resize hook (call when the section becomes visible / dock resizes)
  // Split layout for the 3D viewer dock: toolbar goes into `topSlot`
  // (fixed strip above the viewer), grid+status into `bottomSlot`
  // (docked strip below). off => reassemble in the tab mount.
  dockLayout(on, topSlot, bottomSlot) {
    try {
      const tb = this.el.toolbar, gb = this.el.gridBlock, root = this.el.rootCol;
      if (!tb || !gb || !root) return;
      if (on) {
        if (topSlot && tb.parentElement !== topSlot) topSlot.appendChild(tb);
        if (bottomSlot && gb.parentElement !== bottomSlot) bottomSlot.appendChild(gb);
        // the mount now only holds the empty rootCol shell, hide it so the
        // docked bottom strip shows the grid alone, no blank area above it
        this.mountEl.style.display = "none";
      } else {
        if (tb.parentElement !== root) root.insertBefore(tb, root.firstChild);
        if (gb.parentElement !== root) root.appendChild(gb);
        this.mountEl.style.display = "";
      }
      requestAnimationFrame(() => this.redraw());
    } catch (err) {
      // never let dock plumbing break global tab navigation
      console.warn("[ext] dockLayout failed", err);
    }
  }

  redraw() {
    if (!this.grid) return;
    const gridH = Math.max(this.el.gridWrap.clientHeight || 0, 300);
    this.grid.setHeight(gridH + "px");
    this.grid.redraw(true);
  }

  // ==========================================================
  // editing, write access is per-discipline via the selector
  // ==========================================================
  _populateDiscSel() {
    const cur = this._activeDiscId;
    const opts =
      `<option value="">${esc(tt("extReadOnly", "Read-only"))}</option>` +
      this.store.state.disciplines
        .map((d) => `<option value="${esc(d.id)}">${esc(d.name)}</option>`)
        .join("");
    this.el.discSel.innerHTML = opts;
    // keep selection if the discipline still exists, else drop to read-only
    if (cur && this.store.getDiscipline(cur)) this.el.discSel.value = cur;
    else {
      this.el.discSel.value = "";
      this._activeDiscId = "";
    }
  }
  _onCellEdited(cell) {
    const field = cell.getField();
    if (!field.startsWith("a:")) return;
    const attrId = field.slice(2);
    const key = cell.getRow().getData()[KEY_FIELD];
    this.store.setValue(key, attrId, cell.getValue());
  }

  // ==========================================================
  // Excel-style cell editor + fill handle (ported from the qcp
  // explorer table; reuses the global .qcp-cell-editor,
  // .qcp-fill-handle and .qcp-sel-box CSS)
  // ==========================================================
  _cellEditor(cell, onRendered, success, cancel) {
    this._activeCell = {
      key: cell.getData()[KEY_FIELD],
      colKey: cell.getColumn().getField(),
    };
    setTimeout(() => this._positionFillHandle(), 0);
    const input = document.createElement("input");
    input.type = "text";
    input.className = "qcp-cell-editor";
    const cur = cell.getValue();
    input.value = cur === undefined || cur === null ? "" : String(cur);
    onRendered(() => { try { input.focus(); input.select(); } catch (e) { /* ignore */ } });

    let done = false;
    const commit = () => { if (done) return; done = true; success(input.value); };
    input.addEventListener("blur", () => commit());
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault(); done = true; success(input.value);
        this._editAdjacent(cell, e.shiftKey ? "up" : "down");
      } else if (e.key === "Tab") {
        e.preventDefault(); done = true; success(input.value);
        this._editAdjacent(cell, e.shiftKey ? "left" : "right");
      } else if (e.key === "Escape") {
        e.preventDefault(); done = true; cancel();
      }
    });
    return input;
  }

  _editAdjacent(cell, dir) {
    if (!this.grid) return;
    const field = cell.getColumn().getField();
    const row = cell.getRow();
    let target = null;
    try {
      if (dir === "down") { const r = row.getNextRow(); if (r) target = r.getCell(field); }
      else if (dir === "up") { const r = row.getPrevRow(); if (r) target = r.getCell(field); }
      else {
        const cells = row.getCells();
        const idx = cells.findIndex((c) => c.getColumn().getField() === field);
        const step = dir === "right" ? 1 : -1;
        for (let i = idx + step; i >= 0 && i < cells.length; i += step) {
          const d = cells[i].getColumn().getDefinition();
          if (d && d.editor) { target = cells[i]; break; }
        }
      }
    } catch (e) { /* ignore */ }
    if (target) setTimeout(() => { try { target.edit(true); } catch (e) { /* ignore */ } }, 0);
  }

  _ensureOverlay() {
    if (!this._selBox) {
      const b = document.createElement("div");
      b.className = "qcp-sel-box";
      b.style.display = "none";
      this.el.gridWrap.appendChild(b);
      this._selBox = b;
    }
    if (!this._fillHandle) {
      const h = document.createElement("div");
      h.className = "qcp-fill-handle";
      h.title = tt("extFillTip", "Drag to fill - double-click to fill to end");
      h.style.display = "none";
      h.addEventListener("mousedown", (e) => this._onFillDragStart(e));
      h.addEventListener("dblclick", (e) => { e.preventDefault(); e.stopPropagation(); this._fillToEnd(); });
      this.el.gridWrap.appendChild(h);
      this._fillHandle = h;
    }
  }

  // displayed rows in visual order (respects filters and sorting)
  _activeRows() {
    try { return this.grid.getRows("active"); } catch (e) { return this.grid.getRows(); }
  }

  _cellElFor(key, colKey) {
    try {
      const row = this._activeRows().find((r) => r.getData()[KEY_FIELD] === key);
      const cell = row ? row.getCell(colKey) : null;
      return cell ? cell.getElement() : null;
    } catch (e) { return null; }
  }

  _positionFillHandle(toKey = null) {
    if (!this._activeCell || !this._activeDiscId) { this._hideFillHandle(); return; }
    this._ensureOverlay();
    const srcEl = this._cellElFor(this._activeCell.key, this._activeCell.colKey);
    if (!srcEl) { this._hideFillHandle(); return; }
    const host = this.el.gridWrap.getBoundingClientRect();
    const a = srcEl.getBoundingClientRect();
    let top = a.top, bottom = a.bottom;
    const left = a.left, right = a.right;
    if (toKey != null) {
      const tEl = this._cellElFor(toKey, this._activeCell.colKey);
      if (tEl) { const t = tEl.getBoundingClientRect(); top = Math.min(top, t.top); bottom = Math.max(bottom, t.bottom); }
    }
    if (bottom < host.top || top > host.bottom) { this._hideFillHandle(); return; }
    const size = 8;
    this._selBox.style.display = "block";
    this._selBox.style.left = (left - host.left) + "px";
    this._selBox.style.top = (top - host.top) + "px";
    this._selBox.style.width = (right - left) + "px";
    this._selBox.style.height = (bottom - top) + "px";
    this._fillHandle.style.display = "block";
    this._fillHandle.style.left = (right - host.left - size) + "px";
    this._fillHandle.style.top = (bottom - host.top - size) + "px";
  }

  _hideFillHandle() {
    if (this._fillHandle) this._fillHandle.style.display = "none";
    if (this._selBox) this._selBox.style.display = "none";
  }

  _onFillDragStart(e) {
    e.preventDefault(); e.stopPropagation();
    if (!this._activeCell) return;
    const colKey = this._activeCell.colKey;
    const rows = this._activeRows();
    const keys = rows.map((r) => r.getData()[KEY_FIELD]);
    const srcIdx = keys.indexOf(this._activeCell.key);
    if (srcIdx === -1) return;
    const sv = rows[srcIdx].getData()[colKey];
    const value = sv === undefined || sv === null ? "" : String(sv);

    let lastIdx = srcIdx;
    let lastX = e.clientX;
    const idxAt = (y) => {
      const el = document.elementFromPoint(lastX, y);
      const rowEl = el && el.closest ? el.closest(".tabulator-row") : null;
      if (!rowEl) return null;
      for (let i = 0; i < rows.length; i++) if (rows[i].getElement() === rowEl) return i;
      return null;
    };
    const preview = (toIdx) => {
      const lo = Math.min(srcIdx, toIdx), hi = Math.max(srcIdx, toIdx);
      rows.forEach((r, i) => {
        const el = r.getElement();
        if (i >= lo && i <= hi && i !== srcIdx) el.classList.add("qcp-fill-preview");
        else el.classList.remove("qcp-fill-preview");
      });
      this._positionFillHandle(keys[toIdx]);
    };
    const move = (ev) => {
      lastX = ev.clientX;
      const idx = idxAt(ev.clientY);
      if (idx != null && idx !== -1) { lastIdx = idx; preview(idx); }
    };
    const up = () => {
      document.removeEventListener("mousemove", move);
      document.removeEventListener("mouseup", up);
      rows.forEach((r) => r.getElement().classList.remove("qcp-fill-preview"));
      const lo = Math.min(srcIdx, lastIdx), hi = Math.max(srcIdx, lastIdx);
      const targets = [];
      for (let i = lo; i <= hi; i++) if (i !== srcIdx) targets.push(keys[i]);
      if (targets.length) this._fillCells(colKey, value, targets);
      this._positionFillHandle();
    };
    document.addEventListener("mousemove", move);
    document.addEventListener("mouseup", up);
  }

  _fillToEnd() {
    if (!this._activeCell) return;
    const colKey = this._activeCell.colKey;
    const rows = this._activeRows();
    const keys = rows.map((r) => r.getData()[KEY_FIELD]);
    const srcIdx = keys.indexOf(this._activeCell.key);
    if (srcIdx === -1) return;
    const sv = rows[srcIdx].getData()[colKey];
    const value = sv === undefined || sv === null ? "" : String(sv);
    const targets = keys.slice(srcIdx + 1);
    if (targets.length) this._fillCells(colKey, value, targets);
  }

  // one undo step for the whole fill; grid painted in place (updateData,
  // never setData - see the freeze note in _wireStoreCallbacks)
  _fillCells(colKey, value, targetKeys) {
    if (!colKey.startsWith("a:")) return;
    const attrId = colKey.slice(2);
    const edits = targetKeys.map((rowKey) => ({ rowKey, attrId, value }));
    if (!this.store.setValues(edits)) return;
    const updates = targetKeys.map((k) => ({ [KEY_FIELD]: k, [colKey]: value }));
    this.grid.updateData(updates)
      .then(() => this._positionFillHandle())
      .catch(() => { /* rows filtered out mid-update */ });
  }

  // ==========================================================
  // Excel I/O
  // ==========================================================
  _xlsx() {
    const X = window.XLSX;
    if (!X) this._setStatus(tt("extStNoXlsx", "SheetJS (XLSX) not loaded."));
    return X || null;
  }

  // wipe this model's overlay (memory + localStorage) so a fresh Excel
  // can be linked - e.g. when the loaded Excel belongs to another model
  _doClear() {
    const key = this.store.state.modelKey || tt("extThisModel", "this model");
    if (!window.confirm(tt("extCfClear",
      "Remove ALL external data linked to \"{model}\"?\n\nDisciplines, groups, attributes and values are deleted from the browser session. Exported Excel files are not touched. This cannot be undone.",
      { model: key },
    ))) return;
    this.store.resetAll();
    this.index = null;
    this._checked.clear(); this._syncMasterCheck();
    this._rebuildKeyMaps();
    this._filters = {};
    if (this.grid) this.grid.setData([]);
    this.el.keySel.disabled = true;
    this.el.btnLoad.disabled = true;
    this.el.placeholder.style.display = "";
    this.refreshGrid();
    this._setStatus(tt("extStCleared", "External data cleared. Link a class or import an Excel to start again."));
  }

  async _doExport() {
    const X = this._xlsx();
    if (!X) return;
    try {
      // full model metadata for the INFO sheet (parses IFC text on demand)
      let info = null;
      if (typeof window.__extExportInfo === "function") {
        this._setStatus(tt("extStCollectingInfo", "Collecting model info…"));
        info = await window.__extExportInfo();
      } else {
        const audit = window.qcpAudit || null;
        info = audit
          ? { fileName: audit.fileName, fileSize: audit.fileSize, meta: audit.model?.meta || {} }
          : { fileName: this.store.state.modelKey };
      }
      this._setStatus(tt("extStReadingAllAttrs", "Reading model attributes for all classes…"));
      const allModelValues = await this._collectAllModelValues();
      this._lastModelValues = allModelValues;
      // Project mode: stamp the model's fingerprint into INFO and mirror
      // the file into the model's data folder for the whole team.
      const cdeCtx = window.__cdeCtx;
      const cdeMd = cdeCtx?.models?.find?.(
        (m) => m.file?.name === (info?.fileName || this.store.state.modelKey),
      );
      const cdeMeta = cdeMd?.fp?.fp ? { modelPath: cdeMd.path, fingerprint: cdeMd.fp.fp } : null;
      const fed = this._cdeFed();
      const { fname, truncated, wb } = exportToFile(this.store, X, {
        modelValues: allModelValues,
        info,
        cde: cdeMeta,
        rowStatus: this._rowStatusFn(),
        markSaved: !fed,   // federation: only "Save to project" clears unsaved
      });
      this._setStatus(
        truncated
          ? tt("extStExportedTrunc", "Exported {file}. {n} cell(s) truncated (Excel 32767 char limit); CSV export keeps full values.", { file: fname, n: truncated })
          : tt("extStExported", "Exported {file}", { file: fname }),
      );
      // single model: dated mirror into <model>/data/ (unchanged). Federation
      // mode keeps ONE project file, written by "Save to project" (M3.3b).
      if (!fed && cdeCtx && cdeMeta && wb) {
        try {
          const dir = cdeMd.path.split("/").slice(0, -1).join("/");
          const rel = (dir ? dir + "/" : "") + "data/" + fname;
          const buf = X.write(wb, { bookType: "xlsx", type: "array", compression: true });
          await cdeCtx.writeFile(rel, buf);
          cdeCtx.appendEvents([{
            type: "report.save", target: rel,
            payload: { kind: "extdata", modelPath: cdeMd.path, modelFingerprints: [cdeMeta.fingerprint], file: fname },
          }]).catch((err2) => console.warn("[ext] report.save event failed", err2));
          this._setStatus(tt("extStExportedMirror", "Exported {file} and mirrored to {path}.", { file: fname, path: rel }));
        } catch (errW) {
          console.warn("[ext] project mirror failed", errW);
        }
      }
    } catch (err) {
      console.warn("[ext] export failed", err);
      // size-safe fallback: the active class as CSV (no per-cell limit)
      try {
        const res = exportCsv(this.store, { modelValues: this._lastModelValues || null });
        this._setStatus(
          res
            ? tt("extStCsvFallback", "Excel export failed ({msg}). Exported active class as CSV instead: {file}", { msg: err?.message || err, file: res.fname })
            : tt("extStExportFailed", "Export failed: {msg}", { msg: err?.message || err }),
        );
      } catch (err2) {
        console.warn("[ext] csv fallback failed", err2);
        this._setStatus(tt("extStExportFailed", "Export failed: {msg}", { msg: err?.message || err }));
      }
    }
  }

  _doImport() {
    const X = this._xlsx();
    if (!X) return;
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".xlsx,.xls,.csv";
    input.addEventListener("change", async () => {
      const file = input.files?.[0];
      if (!file) return;
      try {
        this._setStatus(tt("extStReadingExcel", "Reading Excel…"));
        // let, not const: the foreign path re-targets parsed to the sheet
        // matching the active class before opening the mapping dialog
        let parsed = await parseWorkbookFile(file, X);

        // model <-> file verification: the INFO sheet (and hidden schema)
        // carry the model the Excel was exported for
        const fileModel = (parsed.schema?.state?.modelKey || parsed.infoModelName || "").trim();
        const curModel = (this.store.state.modelKey || "").trim();
        if (fileModel && curModel && fileModel !== curModel) {
          if (!window.confirm(tt("extCfModelMismatch",
            "This Excel was exported for model \"{file}\" but \"{cur}\" is loaded.\n\nMatch keys may not correspond. Import anyway?",
            { file: fileModel, cur: curModel },
          ))) {
            this._setStatus(tt("extStImportMismatch", "Import cancelled - model mismatch."));
            return;
          }
        }

        if (parsed.schema) {
          // our own export, full restore (clears undo history)
          if (
            !window.confirm(tt("extCfFullRestore",
              "This file contains a full overlay schema. Importing will replace the current disciplines, attributes and values, and clear the undo history. Continue?",
            ))
          ) {
            this._setStatus(tt("extStImportCancelled", "Import cancelled."));
            return;
          }
          const { merged, modelsInFile = [] } = importOwnExport(this.store, parsed);
          // re-link against the current model to restore localIds + report
          await this._relinkAfterImport(parsed);
          // v6 verification: per-model overlap between the file's linked
          // models and what is loaded right now
          const missing = modelsInFile.filter((m) => !this.multi.isAvailable(m.id));
          this._setStatus(
            tt("extStRestored", "Restored overlay, {n} rows.", { n: merged }) +
            (modelsInFile.length > 1 || missing.length
              ? tt("extStFileCovers", " File covers {n} model(s)", { n: modelsInFile.length }) +
              (missing.length
                ? tt("extStNotLoadedKept", "; not loaded: {list} (rows kept).", { list: missing.map((m) => m.fileName).join(", ") })
                : tt("extStAllLoaded", ", all loaded."))
              : ""),
          );
        } else if (parsed.ownStripped) {
          // our export, but the hidden schema sheet was stripped by another
          // tool, rebuild disciplines/groups/attributes from the visible
          // three-row headers and the sheet names
          if (
            !window.confirm(tt("extCfRecover",
              "This looks like an External Data export whose hidden schema was removed. Rebuild disciplines, groups and attributes from the visible headers? This replaces the current overlay and clears the undo history.",
            ))
          ) {
            this._setStatus(tt("extStImportCancelled", "Import cancelled."));
            return;
          }
          const { merged } = importFromHeaders(this.store, parsed);
          await this._relinkAfterImport(parsed);
          this._setStatus(tt("extStRecovered", "Recovered overlay from headers, {n} rows.", { n: merged }));
        } else {
          // foreign Excel, mapping dialog. If a tab is named after the
          // active class, import that tab; otherwise use the first sheet.
          const cls = (this.store.state.activeClass || "").toUpperCase();
          const match = (parsed.sheets || []).find(
            (s) => s.name.trim().toUpperCase() === cls,
          );
          if (match) {
            parsed = { ...parsed, headers: match.headers, rows: match.rows, sheetName: match.name };
          }
          openImportDialog(this.store, parsed, (mapping) => {
            const { excelKeys, applied } = importForeign(this.store, parsed, mapping);
            this.applyMatchReport(excelKeys);
            this.refreshGrid();
            const c = this.report?.counts;
            this._setStatus(
              (c
                ? tt("extStImportedMatch", "Imported {n} rows, {m} matched, {x} not in model.", { n: applied, m: c.matched, x: c.excelOnly })
                : tt("extStImported", "Imported {n} rows.", { n: applied })),
            );
          });
        }
      } catch (err) {
        console.warn("[ext] import failed", err);
        this._setStatus(tt("extStImportFailed", "Import failed: {msg}", { msg: err?.message || err }));
      }
    });
    input.click();
  }

  // after a full-restore import, re-resolve localIds against the live model
  async _relinkAfterImport(parsed) {
    const cls = this.store.state.activeClass;
    const list = this.store.listFor(cls);
    if (cls && list?.keyAttribute && this.multi.ready) {
      this.el.classSel.value = cls;
      await this._populateKeys(cls);
      this.el.keySel.value = list.keyAttribute;
      await this._link({ resume: true });
    } else {
      this._rebuildKeyMaps();
      this.refreshGrid();
    }
    // report against the imported keys of the active list (match keys,
    // not storage keys)
    this.applyMatchReport(
      Object.values(this.store.active?.rows || {}).map((r) => r.key),
    );
  }

  // ==========================================================
  // filtering, Excel-style per-column value sets + global search
  // (same UX as the qcp explorer; popup reuses .qcp-hf-* CSS)
  // ==========================================================
  _applyFilters() {
    if (!this.grid) return;
    const filters = this._filters;
    const fields = Object.keys(filters);
    const search = (this._search || "").trim().toLowerCase();
    if (!fields.length && !search) {
      this.grid.clearFilter();
      this._renumber();
      return;
    }
    this.grid.setFilter((data) => {
      for (const f of fields) {
        const raw = data[f];
        const v = raw === undefined || raw === null || raw === "" ? "(empty)" : String(raw);
        if (!filters[f].has(v)) return false;
      }
      if (search) {
        let hit = false;
        for (const k in data) {
          if (k === "_localId" || k === "_rownum" || k === "_sel" || k === KEY_FIELD || k === "_modelId") continue;
          const v = data[k];
          if (v != null && String(v).toLowerCase().includes(search)) { hit = true; break; }
        }
        if (!hit) return false;
      }
      return true;
    });
    this._renumber();
  }

  // reformat only the "#" column so numbers reflect current visible order
  _renumber() {
    if (!this.grid) return;
    try {
      this.grid.getRows("active").forEach((r) => {
        const c = r.getCell("_rownum");
        if (c) c.getElement().textContent = r.getPosition(true);
      });
    } catch (e) { /* grid mid-render */ }
    this._syncMasterCheck();
  }

  _clearAllFilters() {
    this._filters = {};
    this._search = "";
    this.el.searchInput.value = "";
    if (this.grid) this.grid.clearFilter();
    for (const icon of Object.values(this._hfIcons)) icon.classList.remove("qcp-hf-active");
    this._setStatus(tt("extStFiltersCleared", "Filters cleared."));
  }

  _setColumnFilter(field, setOrNull) {
    if (setOrNull) this._filters[field] = setOrNull;
    else delete this._filters[field];
    const icon = this._hfIcons[field];
    if (icon) icon.classList.toggle("qcp-hf-active", !!setOrNull);
    this._applyFilters();
  }

  // distinct display values of one field over the full row set
  _columnValues(field) {
    const seen = new Set();
    for (const r of this._buildRows()) {
      const raw = r[field];
      seen.add(raw === undefined || raw === null || raw === "" ? "(empty)" : String(raw));
    }
    return [...seen].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  }

  _openHeaderFilter(field, anchorEl) {
    this._closeHeaderFilter();
    const doc = document;
    const values = this._columnValues(field);
    const active = this._filters[field]; // Set of allowed values, or undefined (= all)

    const pop = doc.createElement("div");
    pop.className = "qcp-hf-pop";
    pop.dataset.viewerTheme = "";
    pop.dataset.viewerDataTheme = "";

    const search = doc.createElement("input");
    search.type = "text"; search.placeholder = tt("extSearchValues", "Search values..."); search.className = "qcp-hf-search";
    pop.appendChild(search);

    const allRow = doc.createElement("label");
    allRow.className = "qcp-hf-item qcp-hf-all";
    const allCb = doc.createElement("input"); allCb.type = "checkbox"; allCb.checked = true;
    allRow.appendChild(allCb);
    const allTxt = doc.createElement("span"); allTxt.className = "qcp-hf-val"; allTxt.textContent = tt("extSelectAll", "(Select all)");
    allRow.appendChild(allTxt);
    pop.appendChild(allRow);

    const list = doc.createElement("div"); list.className = "qcp-hf-list";
    const items = [];
    values.forEach((v) => {
      const item = doc.createElement("label"); item.className = "qcp-hf-item";
      const cb = doc.createElement("input"); cb.type = "checkbox";
      cb.checked = active ? active.has(v) : true;
      item.appendChild(cb);
      const span = doc.createElement("span"); span.className = "qcp-hf-val"; span.textContent = v; span.title = v;
      item.appendChild(span);
      list.appendChild(item);
      items.push({ cb, v, item });
    });
    pop.appendChild(list);

    const syncAll = () => {
      const vis = items.filter((x) => x.item.style.display !== "none");
      const checked = vis.filter((x) => x.cb.checked).length;
      allCb.checked = vis.length > 0 && checked === vis.length;
      allCb.indeterminate = checked > 0 && checked < vis.length;
    };
    syncAll();
    allCb.addEventListener("change", () => {
      items.forEach((x) => { if (x.item.style.display !== "none") x.cb.checked = allCb.checked; });
    });
    items.forEach((x) => x.cb.addEventListener("change", syncAll));
    search.addEventListener("input", () => {
      const q = search.value.toLowerCase();
      items.forEach((x) => { x.item.style.display = x.v.toLowerCase().includes(q) ? "" : "none"; });
      syncAll();
    });

    const btns = doc.createElement("div"); btns.className = "qcp-hf-btns";
    const clearBtn = doc.createElement("button"); clearBtn.type = "button"; clearBtn.className = "qcp-hf-btn"; clearBtn.textContent = tt("extClear", "Clear");
    const applyBtn = doc.createElement("button"); applyBtn.type = "button"; applyBtn.className = "qcp-hf-btn qcp-hf-apply"; applyBtn.textContent = tt("extApply", "Apply");
    btns.appendChild(clearBtn); btns.appendChild(applyBtn);
    pop.appendChild(btns);

    clearBtn.addEventListener("click", () => { this._setColumnFilter(field, null); this._closeHeaderFilter(); });
    applyBtn.addEventListener("click", () => {
      const checked = items.filter((x) => x.cb.checked).map((x) => x.v);
      if (checked.length === items.length) this._setColumnFilter(field, null);
      else this._setColumnFilter(field, new Set(checked));
      this._closeHeaderFilter();
    });

    doc.body.appendChild(pop);
    const r = anchorEl.getBoundingClientRect();
    const pw = 248;
    let left = r.left;
    if (left + pw > window.innerWidth) left = window.innerWidth - pw - 8;
    pop.style.top = (r.bottom + 4) + "px";
    pop.style.left = Math.max(8, left) + "px";

    this._hfPop = pop;
    setTimeout(() => {
      this._hfOutside = (ev) => { if (ev.target?.closest?.("[data-theme-toggle], #theme-toggle")) return; if (this._hfPop && !this._hfPop.contains(ev.target) && ev.target !== anchorEl) this._closeHeaderFilter(); };
      this._hfEsc = (ev) => { if (ev.key === "Escape") this._closeHeaderFilter(); };
      doc.addEventListener("mousedown", this._hfOutside);
      doc.addEventListener("keydown", this._hfEsc);
    }, 0);
    try { search.focus(); } catch (e) { /* ignore */ }
  }

  _closeHeaderFilter() {
    if (this._hfPop) { try { this._hfPop.remove(); } catch (e) { /* ignore */ } this._hfPop = null; }
    if (this._hfOutside) { document.removeEventListener("mousedown", this._hfOutside); this._hfOutside = null; }
    if (this._hfEsc) { document.removeEventListener("keydown", this._hfEsc); this._hfEsc = null; }
  }

  // ==========================================================
  // 3D sync
  // ==========================================================
  // row click = selection (qcp parity): the row's CHECKBOX is set, the
  // 3D push runs through the same path as the master checkbox. Plain
  // click replaces the selection with this row; CTRL-click toggles it
  // in/out of the current set.
  _onRowClick(row, ev) {
    const data = row.getData();
    const key = data[KEY_FIELD];
    if (ev && (ev.ctrlKey || ev.metaKey)) {
      if (this._checked.has(key)) this._checked.delete(key);
      else this._checked.add(key);
    } else {
      this._checked = new Set([key]);
    }
    this._selKeys = new Set(this._checked);
    this.grid.getRows().forEach((r) => this._applyRowSelStyle(r));
    this._repaintChecks();
    this._pushCheckedTo3D();
  }
  _highlightRowsByLocalIds(localIds) {
    if (this._suppressSel || !this.grid) return;
    this._selKeys = new Set(
      localIds.map((id) => this._localToKey.get(Number(id))).filter(Boolean),
    );
    this.grid.getRows().forEach((r) => this._applyRowSelStyle(r));
    // scroll to the first selected row
    const first = [...this._selKeys][0];
    if (first != null) {
      try { this.grid.scrollToRow(first, "center", false); } catch { /* row filtered out */ }
    }
  }
  _applyRowSelStyle(row) {
    const key = row.getData()[KEY_FIELD];
    const el = row.getElement();
    el.classList.toggle(
      "qcp-row-selected",
      !!(this._selKeys && this._selKeys.has(key)),
    );
    el.classList.toggle("ext-row-orphan", this._orphans.has(key));
  }
}
