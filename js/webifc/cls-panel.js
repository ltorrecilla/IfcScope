// ============================================================
// cls-panel.js — Clash detection: Model Coordination section (C3)
// ------------------------------------------------------------
// Renders into #clashSection:
//   - pair MATRIX over the loaded models (upper triangle): tick
//     the pairs to test; cells show open/total counts and a
//     "model changed" stale badge from the stored fingerprints
//   - run controls: tolerance (mm), Run selected, Cancel,
//     progress line; element collection is cached per model for
//     the session
//   - clash LIST: pair + status filters, depth in mm, inline
//     status select, Accept shortcut; a row click emits
//     "cls-focus" (3D tint/zoom hooks in via C4)
//
// Data through cls-engine.js + cls-store.js only; models through
// window.__cooModels. Re-renders on cls-changed / coo-models-changed.
// ============================================================

import {
  collectClashElements,
  runPairClash,
  CLS_DEFAULT_TOLERANCE,
  CLS_ENGINE_VERSION,
  CLS_NARROW_BUILD,
  CLS_SUGGESTED_SKIP_PAIRS,
  pairTransform,
  transformBox,
  applyMat4Point,
  mat4Signature,
} from "./cls-engine.js";
import { poolSelfTest, releaseClashMemory, trimClashCaches, clashCacheTris, memoryBudgets } from "./cls-narrow.js";
import { turnedBoxesFor, matrixHasRotation } from "./cls-turned.js";
// federation clash preset (project mode): .ltf clash block <-> panel state
import { presetFromLtf, clashBlockFromUi } from "./cls-ltf.js";
// shared clash results (project mode, M3): compact snapshot in the folder
import { encodeSnapshot, decodeSnapshot, signatureKey } from "./cls-snapshot.js";
import { cdeToast } from "./coo-cde.js";
import { initClsDecisions } from "./cls-decisions.js";
import {
  initClsStore, pairKeyOf, splitPairKey, setCounts, CLS_STATUSES,
  isClashableClass,
  cachedElementsGet, cachedElementsPut, fingerprintsMatch,
} from "./cls-store.js";

export const CLS_BUILD = 16; // v16: scoped viewer theme and persistent theme-toggle menus; v15: scaled first model (unit fix): tolerance in, depths out in real metres; v14: min. depth filter (Depth header, view only, no re-run), matrix marks pairs whose models do not overlap; v13: pair trim by mesh-cache size, heap % log only; v12: heap guard keeps the worker pool and the shared model's meshes; v11: chain pair order (pool + meshes survive a whole matrix) and next pair collected while this one verifies; v10: building-grid boxes on rotated buildings (cls-turned.js); v9: v9: memory hygiene between pairs of a queue (whole matrix froze, pair by pair worked); v8: federation-scoped store + snapshot limited to this federation's models; v7: see-only gating (run, status, import);  v6: shared left-dock slot;  v5: element-box cache frame tag (engine v13 un-baked boxes); v4: duplicate-guid-safe resolution

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function mm(n) {
  return Math.round((n || 0) * 1000) + " mm";
}
// UI text: page dictionary (lang/<code>/ifc-viewer-audit.js), English
// fallback; {name} placeholders filled from vars
function t(key, fallback, vars) {
  const d = (typeof window !== "undefined" && window.BASE_PAGE) || {};
  let v = d[key] || fallback;
  if (typeof v === "function") return v(vars);
  if (vars) v = String(v).replace(/\{(\w+)\}/g, (m, x) => (vars[x] != null ? String(vars[x]) : m));
  return v;
}
/* See-only (M3 step 3 of the handoff): a project opened without edit
 * rights may review, filter, export and raise issues. It may not run the
 * detection, change a status or import statuses/comments: those would
 * diverge from the team (nothing is published) and stick in this
 * browser's clash store. Read live: the panel can open before the project
 * handoff finished. */
export function clsSeeOnly(win) {
  const w = win || (typeof window !== "undefined" ? window : null);
  const c = w && w.__cdeCtx;
  return !!(c && c.readOnly);
}
export const CLS_SEE_ONLY_TEXT = {
  banner: ["clsViewOnlyBanner", "View-only access: you can review, filter and export clashes and raise issues. Running the detection, changing statuses and importing need edit access."],
  run: ["clsViewOnlyRun", "Running the clash detection needs edit access to this federation."],
  status: ["clsViewOnlyStatus", "Changing clash statuses needs edit access to this federation."],
  import: ["clsViewOnlyImport", "Importing statuses and comments needs edit access to this federation."],
};
const seeOnlyText = (k) => t(CLS_SEE_ONLY_TEXT[k][0], CLS_SEE_ONLY_TEXT[k][1]);
export function priorityOf(depth) {
  // hard-clash severity scales WITH penetration: a 5 mm graze is Low, a
  // 50 mm interpenetration is High
  const d = (depth || 0) * 1000; // mm
  if (d <= 10) return "Low";
  if (d <= 30) return "Medium";
  return "High";
}
function prioCls(p) {
  if (p === "High") return "bg-red-100 text-red-700";
  if (p === "Medium") return "bg-amber-100 text-amber-700";
  return "bg-slate-100 text-slate-500";
}
function elementCell(side) {
  const primary = side.name || side.type || side.cls || "-";
  const sub = [side.cls !== primary ? side.cls : "", side.storey ? "· " + side.storey : ""]
    .filter(Boolean)
    .join(" ");
  return (
    `<div class="font-semibold truncate max-w-[200px]" title="${esc(primary)} (${esc(side.guid || "")})">${esc(primary)}</div>` +
    (sub ? `<div class="text-[9px] text-slate-400 truncate max-w-[200px]">${esc(sub)}</div>` : "")
  );
}
function statusCls(s) {
  if (s === "Accepted") return "bg-emerald-100 text-emerald-700";
  if (s === "Resolved") return "bg-slate-100 text-slate-400";
  if (s === "Active") return "bg-sky-100 text-sky-700";
  return "bg-amber-100 text-amber-700"; // New
}

// generic checkbox-dropdown filter. Options resolved by INDEX (values never
// enter DOM attributes). getOptions() -> string[]; selected: Set<string>.
function wireCheckDropdown(root, key, getOptions, selected, onChange) {
  const btn = root.querySelector(`[data-dd-btn="${key}"]`);
  const pop = root.querySelector(`[data-dd-pop="${key}"]`);
  if (!btn || !pop) return { refresh: () => { } };
  const refresh = () => {
    const opts = getOptions();
    btn.querySelector("[data-dd-count]").textContent = selected.size ? `(${selected.size})` : "";
    pop.innerHTML = opts.length
      ? opts
        .map(
          (n, i) => `<label class="flex items-center gap-2 px-1 py-0.5 rounded hover:bg-slate-50 cursor-pointer">
          <input type="checkbox" data-dd-idx="${i}" ${selected.has(n) ? "checked" : ""} class="accent-blue-600 shrink-0">
          <span class="truncate text-[11px]" title="${esc(n)}">${esc(n)}</span></label>`,
        )
        .join("") +
      `<button data-dd-clear class="w-full mt-1 px-2 py-1 rounded border border-slate-200 text-[10px] text-slate-500 hover:bg-slate-50">${esc(t("clsClear", "Clear"))}</button>`
      : `<p class="text-[11px] text-slate-400 italic px-1">${esc(t("clsNoOptions", "No options."))}</p>`;
    pop.__opts = opts;
  };
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    document.querySelectorAll("[data-dd-pop]").forEach((p) => { if (p !== pop) p.classList.add("hidden"); });
    refresh();
    pop.classList.toggle("hidden");
  });
  pop.addEventListener("change", (e) => {
    const cb = e.target.closest("[data-dd-idx]");
    if (!cb) return;
    const v = (pop.__opts || [])[Number(cb.dataset.ddIdx)];
    if (v == null) return;
    cb.checked ? selected.add(v) : selected.delete(v);
    refresh();
    onChange();
  });
  pop.addEventListener("click", (e) => {
    e.stopPropagation();
    if (e.target.closest("[data-dd-clear]")) {
      selected.clear();
      refresh();
      onChange();
    }
  });
  document.addEventListener("click", (e) => { if (!e.target.closest("[data-theme-toggle], #theme-toggle")) pop.classList.add("hidden"); });
  return { refresh };
}

// "group by" options, shared by the section list and the review dock
function groupOptionsHtml() {
  return [["", "clsNoGrouping", "No grouping"], ["elementA", "clsGroupByA", "Group by element A"],
  ["elementB", "clsGroupByB", "Group by element B"], ["storey", "clsGroupByLevel", "Group by level"]]
    .map(([v, k, fb]) => `<option value="${v}" data-i18n="${k}">${esc(t(k, fb))}</option>`).join("");
}
// keys = [labelKey, titleKey]: common.js retranslates them on a language switch
function ddHtml(key, label, title = "", small = false, block = false, keys = []) {
  const pad = small ? "px-1.5 py-0.5 text-[11px]" : "px-2 py-1.5";
  const width = block ? " w-full flex items-center justify-between gap-1 text-left" : "";
  const lbl = keys[0] ? `<span data-i18n="${keys[0]}">${esc(label)}</span>` : esc(label);
  const tip = keys[1] ? ` data-i18n-title="${keys[1]}"` : "";
  const inner = block
    ? `<span class="truncate">${lbl} <span data-dd-count class="text-slate-400"></span></span><span class="text-slate-400 shrink-0">▾</span>`
    : `${lbl} <span data-dd-count class="text-slate-400"></span> ▾`;
  return `<div class="relative${block ? " w-full min-w-0" : ""}">
    <button data-dd-btn="${key}" type="button" title="${esc(title)}"${tip}
      class="${pad}${width} border border-slate-200 rounded bg-white hover:border-slate-400">
      ${inner}
    </button>
    <div data-dd-pop="${key}"
      class="hidden absolute z-40 mt-1 left-0 w-56 max-h-56 overflow-y-auto bg-white border border-slate-200 rounded shadow-lg p-2 space-y-1"></div>
  </div>`;
}

export function initClsPanel(host) {
  console.log(
    `%c[cls] engine v${CLS_ENGINE_VERSION} — ${CLS_NARROW_BUILD}`,
    "background:#2563eb;color:#fff;padding:2px 6px;border-radius:3px;font-weight:bold",
  );
  if (!host || host.dataset.clsPanel) return null;
  host.dataset.clsPanel = "1";
  // worker pool self-test: a broken worker deployment must be loud
  poolSelfTest().then((r) => {
    if (r.ok) console.info(`[cls] worker pool OK: up to ${r.workers} worker(s)`);
    else console.warn(`[cls] worker pool UNAVAILABLE (runs stay single-threaded): ${r.error}`);
  });
  const store = initClsStore();

  // ---- session state ----
  const ticked = new Set(); // pairKeys selected in the matrix
  const selectedModels = new Set(); // fileNames ticked next to their name
  const elementCache = new Map(); // modelId -> items (session cache)
  let runToken = null;
  let sumOpen = false;
  // model/status/class/priority filters are SHARED with the left clash
  // review dock (navFilter): changing them in either place filters both
  const listClsA = navFilter.clsA;
  const listClsB = navFilter.clsB;
  const listPrio = navFilter.prio;
  let listGroup = "";
  const listSelected = new Set(); // "pairKey\u0000clashKey" ticked in the list (bulk accept)
  const selKey = (row) => row.set.pairKey + "\u0000" + row.c.key;
  let selAnchor = null; // last clicked row index (focusRows order) for shift-range
  let selShift = false; // shift held on the mousedown that produced the change
  const excludedCls = new Set(); // classes skipped by the ENGINE run
  // one column template drives BOTH the clash table (colgroup + table-fixed)
  // and the second filter row (CSS grid), so filters sit over their columns:
  // ID | Status | Element A | Element B | Priority | Depth | Pair | actions
  const LIST_COL_W = ["56px", "110px", "", "", "96px", "72px", "150px", "84px"];
  const LIST_GRID = "56px 110px minmax(0,1fr) minmax(0,1fr) 96px 72px 150px 84px";
  const LIST_COLGROUP =
    "<colgroup>" +
    LIST_COL_W.map((w) => (w ? `<col style="width:${w}">` : "<col>")).join("") +
    "</colgroup>";
  // Excluded by default on a fresh project: sites (terrain) and spaces
  // (room volumes) clash with everything and drown real conflicts.
  const CLS_DEFAULT_EXCLUDED = ["IFCSITE", "IFCSPACE"];
  let listOpen = true;     // open by default
  let listLimit = 50;      // pagination window
  let focusRows = [];      // snapshot for prev/next stepping
  let focusIndex = -1;

  host.innerHTML = `
  <div class="flex-1 min-h-0 overflow-y-auto w-full">
    <div class="max-w-5xl mx-auto p-6 space-y-4">
      <div class="flex items-center justify-between">
        <h2 class="text-base font-bold text-slate-800" data-i18n="clsTitle">${t("clsTitle", "Model Coordination")}</h2>
        <div class="flex items-center gap-2 text-xs">
          <button data-ltf-save class="hidden px-3 py-1.5 rounded border border-blue-200 text-blue-600 font-semibold hover:bg-blue-50" title="${esc(t("clsSaveFedTip", "Store the ticked pairs, tolerance and exclusions in the federation (.ltf) for the whole team"))}" data-i18n-title="clsSaveFedTip" data-i18n="clsSaveFed">${t("clsSaveFed", "Save to federation")}</button>
          <button data-xlsx-export class="px-3 py-1.5 rounded border border-slate-300 text-slate-600 font-semibold hover:bg-slate-50" data-i18n="clsExportXlsx">${t("clsExportXlsx", "Export .xlsx")}</button>
          <button data-xlsx-import class="px-3 py-1.5 rounded border border-slate-300 text-slate-600 font-semibold hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed" data-i18n="clsImportXlsx">${t("clsImportXlsx", "Import .xlsx")}</button>
        </div>
      </div>
      <div data-cls-viewonly class="hidden px-3 py-2 rounded border border-amber-200 bg-amber-50 text-[11px] text-amber-800"></div>

      <div class="bg-white rounded border border-slate-200 shadow-sm p-4">
        <div class="flex items-center justify-between gap-3 flex-wrap mb-3">
          <div class="flex items-center gap-2 text-[11px]">
            <button data-cls-help class="w-5 h-5 rounded-full border border-slate-300 text-slate-500 hover:bg-slate-100 text-[11px] font-bold leading-none" title="${esc(t("clsHelpTip", "What do these options do?"))}" data-i18n-title="clsHelpTip">?</button>
            <span class="text-slate-500 font-semibold" data-i18n="clsMatrix">${t("clsMatrix", "Clash matrix")}</span>
          </div>
          <div class="flex items-center gap-1.5 text-[11px]">
            <button data-run class="px-2.5 py-1 rounded bg-blue-600 text-white font-semibold hover:bg-blue-700 disabled:opacity-40" data-i18n="clsRunSelected">${t("clsRunSelected", "Run selected")}</button>
            <button data-runall class="px-2.5 py-1 rounded border border-blue-300 text-blue-700 font-semibold hover:bg-blue-50 disabled:opacity-40" data-i18n="clsRunAll">${t("clsRunAll", "Run whole matrix")}</button>
            <button data-cancel class="hidden px-2.5 py-1 rounded border border-slate-300 text-slate-600 hover:bg-slate-50" data-i18n="btnCancel">${t("btnCancel", "Cancel")}</button>
          </div>
        </div>
        <div data-cls-help-box class="hidden mb-3 p-3 rounded border border-blue-200 bg-blue-50/60 text-[11px] text-slate-700 leading-relaxed space-y-1.5">
          <p data-i18n="clsHelpTolerance">${t("clsHelpTolerance", "<b>Tolerance (mm)</b> — the minimum penetration depth that counts as a clash. Elements overlapping less than this (surface grazes, touching faces) are ignored. 10&nbsp;mm is the usual coordination default; raise it to see only severe clashes, lower it for millimeter checks.")}</p>
          <p data-i18n="clsHelpExcluded">${t("clsHelpExcluded", "<b>Excluded classes</b> — IFC classes removed from the run entirely, on both sides. Use for classes that only produce noise (sites/terrain, spaces). Non-3D classes (annotations, grids) are always excluded automatically.")}</p>
          <p data-i18n="clsHelpSkipPairs">${t("clsHelpSkipPairs", "<b>Ignore furniture &amp; railing pairs</b> — skips testing between specific class <i>pairs</i> that are near-always coordination noise (furniture vs furniture, furniture vs coverings, railing vs railing — full list in the checkbox tooltip). Unlike Excluded classes, the elements stay in the run: a duct hitting a railing is still tested, only railing-vs-railing is skipped. <b>Skipped pairs are not tested at all</b> — leave this off for contractual/final checks.")}</p>
          <p data-i18n="clsHelpForce">${t("clsHelpForce", "<b>Force re-run</b> — normally a pair is skipped when nothing changed (same models, tolerance, exclusions, engine version): the stored result is already correct. Force ignores that, recollects element boxes fresh and re-tests everything. Use after odd results or a model re-export the app did not detect.")}</p>
          <p data-i18n="clsHelpRun">${t("clsHelpRun", "<b>Run selected</b> — tests only the pairs ticked in the matrix below. <b>Run whole matrix</b> — every loaded model against every other one.")}</p>
          <p data-i18n="clsHelpMatrix">${t("clsHelpMatrix", "<b>Matrix checkboxes</b> — the box in front of a row ticks every pair of that model with the models before it; the box on top of a column ticks every pair of that model with the models after it. Single cells can always be ticked on their own.")}</p>
          <p data-i18n="clsHelpLog">${t("clsHelpLog", "<b>Reading the log</b> — <i>box</i> = fast box pre-pass, <i>fetch</i> = loading element geometry (single-core by design), <i>verify</i> = exact triangle check (runs on all CPU cores when the worker pool is active — the log shows the worker count). <i>Phantoms removed</i> = box-overlap candidates whose real geometry never touches.")}</p>
        </div>
        <p class="text-[11px] text-slate-500 mb-2" data-i18n="clsMatrixHint">${t("clsMatrixHint", "Tick a row or column box to select every pair of that model, or tick single pairs.")}</p>
        <!-- horizontal scroll lives on the matrix wrapper only: an overflow
             on the card would clip the Advanced-options popups below it -->
        <div data-matrix class="overflow-x-auto"></div>
        <!-- run options: collapsed by default, below the matrix -->
        <div class="mt-3 border-t border-slate-100 pt-2">
          <button data-opttoggle class="flex items-center gap-1 text-[11px] font-semibold text-slate-500 hover:text-slate-700">
            <span data-optcaret class="text-slate-400">▸</span> <span data-i18n="clsAdvanced">${t("clsAdvanced", "Advanced options")}</span>
          </button>
          <div data-optbody class="hidden mt-2 flex items-center gap-4 flex-wrap text-[11px]">
            <span class="flex items-center gap-1.5">
              <label class="text-slate-500 font-semibold" data-i18n="clsTolerance">${t("clsTolerance", "Tolerance")}</label>
              <input data-tol type="number" min="0" step="1" value="${CLS_DEFAULT_TOLERANCE * 1000}"
                class="w-14 px-1.5 py-0.5 border border-slate-300 rounded text-right text-[11px]"/>
              <span class="text-slate-400">mm</span>
            </span>
            ${ddHtml("excl", t("clsExcluded", "Excluded classes"), t("clsExcludedTip", "IFC classes skipped by the clash run (e.g. furniture). Non-3D classes (annotations, grids) are never tested."), true, false, ["clsExcluded", "clsExcludedTip"])}
            <label class="flex items-center gap-1 text-slate-500 cursor-pointer" data-skipcls-label>
              <input type="checkbox" data-skipcls class="accent-blue-600"> <span data-i18n="clsSkipPairs">${t("clsSkipPairs", "Ignore furniture &amp; railing pairs")}</span>
            </label>
            <label class="flex items-center gap-1 text-slate-500 cursor-pointer" title="${esc(t("clsForceTip", "Re-test pairs even when neither model changed"))}" data-i18n-title="clsForceTip">
              <input type="checkbox" data-force class="accent-blue-600"> <span data-i18n="clsForce">${t("clsForce", "Force re-run")}</span>
            </label>
          </div>
        </div>
        <!-- fixed-height progress block: the bar fades in/out without
             changing layout, so the controls above never jump -->
        <div class="mt-2 h-7">
          <p data-progress class="text-[11px] text-slate-500 h-4 truncate"></p>
          <div data-bar-wrap class="w-full h-1.5 rounded-full bg-slate-100 overflow-hidden opacity-0 transition-opacity duration-150">
            <div data-bar class="h-full bg-blue-500 transition-all duration-200" style="width:0%"></div>
          </div>
        </div>
      </div>

      <div data-summary class="hidden bg-white rounded border border-slate-200 shadow-sm">
        <button data-sumtoggle class="w-full flex items-center justify-between px-3 py-2 text-xs font-bold text-slate-600 hover:bg-slate-50">
          <span><span data-i18n="clsRunSummary">${t("clsRunSummary", "Run summary")}</span> <span data-sumcount class="font-normal text-slate-400"></span></span>
          <span data-sumcaret class="text-slate-400">▾</span>
        </button>
        <div data-sumbody class="px-3 pb-2 space-y-0.5"></div>
      </div>

      <div data-dash class="grid grid-cols-2 md:grid-cols-5 gap-3"></div>

      <div class="bg-white rounded border border-slate-200 shadow-sm p-4">
        <div class="flex items-center justify-between mb-2">
          <p class="text-xs font-bold text-slate-600" data-i18n="clsProgress">${t("clsProgress", "Resolution progress")}</p>
          <p data-dash-label class="text-xs font-semibold text-slate-500"></p>
        </div>
        <div class="w-full h-4 rounded-full bg-slate-100 overflow-hidden flex">
          <div data-dash-accepted class="h-full bg-emerald-500 transition-all duration-500" style="width:0%" title="Accepted"></div>
          <div data-dash-resolved class="h-full bg-slate-400 transition-all duration-500" style="width:0%" title="Resolved"></div>
        </div>
        <p class="text-[10px] text-slate-400 mt-1" data-i18n="clsProgressHint">${t("clsProgressHint", "100% = all clashes, filled = accepted (green) + resolved (grey)")}</p>
      </div>

      <div class="bg-white rounded border border-slate-200 shadow-sm">
        <button data-listtoggle
          class="w-full flex items-center justify-between px-3 py-2.5 text-xs font-bold text-slate-600 hover:bg-slate-50">
          <span><span data-i18n="clsList">${t("clsList", "Clash list")}</span> <span data-listcount class="font-normal text-slate-400"></span></span>
          <span data-caret class="text-slate-400">▾</span>
        </button>
        <div data-listbody>
          <div class="p-3 border-t border-b border-slate-100 text-[11px] space-y-2">
            <div class="flex items-center gap-2">
              <div class="relative">
                <button data-mfilter-btn="a" type="button" title="${esc(t("clsModelATip", "Show clashes of ONE model (against everything, or against the models chosen next to it)"))}" data-i18n-title="clsModelATip"
                  class="px-1.5 py-0.5 text-[11px] border border-slate-200 rounded bg-white hover:border-slate-400 max-w-[220px] truncate">
                  <span data-i18n="clsModelLbl">${t("clsModelLbl", "Model:")}</span> <span data-mfilter-label-a class="font-semibold">${t("clsAny", "any")}</span> ▾
                </button>
                <div data-mfilter-pop="a"
                  class="hidden absolute z-40 mt-1 left-0 w-72 max-h-56 overflow-y-auto bg-white border border-slate-200 rounded shadow-lg p-2 space-y-1">
                </div>
              </div>
              <span class="text-slate-400 text-[10px]" data-i18n="clsAgainst">${t("clsAgainst", "against")}</span>
              <div class="relative">
                <button data-mfilter-btn="b" type="button" title="${esc(t("clsModelBTip", "Partner models (several allowed). Empty = any partner"))}" data-i18n-title="clsModelBTip"
                  class="px-1.5 py-0.5 text-[11px] border border-slate-200 rounded bg-white hover:border-slate-400">
                  <span data-mfilter-label-b>${t("clsAnyModel", "any model")}</span> ▾
                </button>
                <div data-mfilter-pop="b"
                  class="hidden absolute z-40 mt-1 left-0 w-72 max-h-56 overflow-y-auto bg-white border border-slate-200 rounded shadow-lg p-2 space-y-1">
                </div>
              </div>
              <select data-group class="bg-white px-1.5 py-0.5 text-[11px] border border-slate-200 rounded" title="${esc(t("clsGroupTip", "Group clashes"))}" data-i18n-title="clsGroupTip">
                ${groupOptionsHtml()}
              </select>
            </div>
            <!-- second row: same column template as the table below, so
                 every filter sits exactly over its column -->
            <div class="items-center" style="display:grid;grid-template-columns:${LIST_GRID};column-gap:0;">
              <span class="px-3 text-[10px] uppercase text-slate-400" data-i18n="clsFilter">${t("clsFilter", "Filter")}</span>
              <div class="pr-2">
                <select data-status-filter title="${esc(t("clsStatusFilterTip", "Status filter (shared with the Clash review panel)"))}" data-i18n-title="clsStatusFilterTip"
                  class="w-full bg-white px-1.5 py-0.5 text-[11px] border border-slate-200 rounded">
                  <option value="" data-i18n="clsAll">${t("clsAll", "All")}</option>
                  ${CLS_STATUSES.map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join("")}
                </select>
              </div>
              <div class="pr-2 min-w-0">${ddHtml("clsa", t("clsClassesA", "Classes A"), t("clsClassATip", "Class filter, side 1 (order-agnostic)"), true, true, ["clsClassesA", "clsClassATip"])}</div>
              <div class="pr-2 min-w-0">${ddHtml("clsb", t("clsClassesB", "Classes B"), t("clsClassBTip", "Class filter, side 2 (order-agnostic)"), true, true, ["clsClassesB", "clsClassBTip"])}</div>
              <div class="pr-2">${ddHtml("prio", t("clsPriority", "Priority"), t("clsPrioTip", "Priority filter"), true, true, ["clsPriority", "clsPrioTip"])}</div>
              <span></span>
              <span></span>
              <span class="flex items-center gap-1 justify-end">
                <button data-accept-selected disabled
                  class="px-1.5 py-0.5 text-[11px] rounded border border-emerald-300 text-emerald-700 font-semibold hover:bg-emerald-50 disabled:opacity-40 whitespace-nowrap"
                  title="${esc(t("clsAcceptSelTip", "Mark the ticked clashes as Accepted"))}" data-i18n-title="clsAcceptSelTip">
                  ${t("clsAcceptSelected", "Accept selected")}
                </button>
                <button data-accept-filtered
                  class="px-1.5 py-0.5 text-[11px] rounded border border-emerald-300 text-emerald-700 font-semibold hover:bg-emerald-50 disabled:opacity-40 whitespace-nowrap"
                  title="${esc(t("clsAcceptFiltTip", "Mark every clash matching the current filters as Accepted"))}" data-i18n-title="clsAcceptFiltTip" data-i18n="clsAcceptFiltered">
                  ${t("clsAcceptFiltered", "Accept filtered")}
                </button>
              </span>
            </div>
          </div>
          <div data-list class="overflow-x-auto"></div>
          <div class="p-2 text-center border-t border-slate-50">
            <button data-more class="hidden px-3 py-1 rounded border border-slate-300 text-[11px] font-semibold text-slate-600 hover:bg-slate-50">
              ${t("clsLoadMore", "Load more")}
            </button>
          </div>
        </div>
      </div>
    </div>
  </div>`;

  const $ = (s) => host.querySelector(s);

  // ---- helpers over the bridge ----
  const loadedModels = () =>
    (window.__cooModels?.list?.() || [])
      .slice()
      .sort((a, b) =>
        a.fileName.localeCompare(b.fileName, undefined, { numeric: true, sensitivity: "base" }),
      );
  const metaOf = (m) => {
    const raw = window.__cooModels?.raw?.(m.id);
    return {
      fileName: m.fileName,
      size: raw?.file?.size ?? m.size ?? null,
      lastModified: raw?.file?.lastModified ?? null,
    };
  };
  const metaByFileName = () => {
    const out = {};
    for (const m of loadedModels()) out[m.fileName] = metaOf(m);
    return out;
  };

  // ---- matrix ----
  // models whose boxes do not overlap at all cannot clash: tell, before a run
  function farPairText(mA, mB) {
    const gap = window.__cooModels?.pairGap?.(mA.id, mB.id);
    if (!(gap > 0)) return "";
    const d = gap >= 1000 ? (gap / 1000).toFixed(1) + " km" : Math.round(gap) + " m";
    return t("clsApartTip", "These models do not overlap ({d} apart): no clash possible. Check their position.", { d });
  }
  function renderMatrix() {
    const models = loadedModels();
    const hostEl = $("[data-matrix]");
    if (models.length < 2) {
      hostEl.innerHTML =
        `<p class="text-slate-400 italic text-xs py-3">${esc(t("clsNeedTwo", "Load at least two models (IFC Coordination) to build the matrix."))}</p>`;
      return;
    }
    const short = (n) => (n.length > 22 ? n.slice(0, 20) + "…" : n);
    const meta = metaByFileName();
    // label: DISCIPLINE first, then the (shortened) file name
    const labelOf = (m) => `${m.tag ? "<b>[" + esc(m.tag) + "]</b> " : ""}${esc(short(m.fileName))}`;
    const titleOf = (m) => `${m.tag ? "[" + m.tag + "] " : ""}${m.fileName}`;
    // column j is "fully ticked" when every pair (i>j) with it is ticked
    const colAll = (j) => {
      let any = false;
      for (let i = j + 1; i < models.length; i++) {
        any = true;
        if (!ticked.has(pairKeyOf(models[i].fileName, models[j].fileName))) return false;
      }
      return any;
    };
    // classic matrix layout: LOWER-LEFT triangle active, diagonal darker,
    // column headers rotated 90° so more models fit
    // column header: the column checkbox sits ON TOP, before the rotated
    // name (only columns with pairs below the diagonal get one)
    let html =
      '<table class="text-xs border-collapse"><tr><th class="p-1"></th>' +
      models
        .map(
          (m, j) =>
            `<th class="p-1 align-bottom font-semibold text-slate-500" title="${esc(titleOf(m))}">` +
            // rotated names read bottom-to-top, so "before the name" means
            // BELOW it, right above the matrix cells
            `<div class="flex flex-col items-center gap-1">` +
            `<div style="writing-mode:vertical-rl;transform:rotate(180deg);max-height:150px;overflow:hidden;white-space:nowrap;">` +
            `${labelOf(m)}</div>` +
            (j < models.length - 1
              ? `<input type="checkbox" data-col-idx="${j}" ${colAll(j) ? "checked" : ""} class="accent-blue-600" title="${esc(t("clsColTip", "Check every pair in this column (below the diagonal)"))}">`
              : `<span class="block h-[13px]"></span>`) +
            `</div></th>`,
        )
        .join("") +
      "</tr>";
    for (let i = 0; i < models.length; i++) {
      const label = labelOf(models[i]);
      html += `<tr><th class="p-1 text-left font-semibold text-slate-500" title="${esc(titleOf(models[i]))}">
        ${i > 0
          ? `<label class="flex items-center gap-1.5 cursor-pointer max-w-[190px]">
              <input type="checkbox" data-model-idx="${i}"
                ${selectedModels.has(models[i].fileName) ? "checked" : ""} class="accent-blue-600 shrink-0"
                title="${esc(t("clsRowTip", "Check every pair in this row (up to the diagonal)"))}">
              <span class="truncate">${label}</span>
            </label>`
          : `<span class="block max-w-[190px] truncate pl-5">${label}</span>`}
      </th>`;
      for (let j = 0; j < models.length; j++) {
        if (i === j) {
          html += '<td class="p-1 bg-slate-300/60 border border-slate-200"></td>';
          continue;
        }
        if (j > i) {
          html += '<td class="p-1 bg-slate-50"></td>';
          continue;
        }
        const pk = pairKeyOf(models[i].fileName, models[j].fileName);
        const set = store.getSet(pk);
        // min. depth filter: the cell counts what the list shows
        const shownSet = set && navFilter.minDepth > 0
          ? { ...set, clashes: new Map([...set.clashes].filter(([, c]) => depthPasses(c))) }
          : set;
        const counts = shownSet ? setCounts(shownSet) : null;
        const stale = set && store.isStale(pk, meta);
        const apart = farPairText(models[i], models[j]);
        html += `<td class="p-1 border border-slate-100 align-top">
          <label class="flex items-center gap-1 cursor-pointer">
            <input type="checkbox" data-pk="${esc(pk)}" ${ticked.has(pk) ? "checked" : ""} class="accent-blue-600">
            ${counts
            ? `<span class="px-1 rounded text-[10px] font-bold ${counts.open ? "bg-amber-100 text-amber-700" : "bg-emerald-100 text-emerald-700"}"
                   title="${esc(t("clsOpenOfTotal", "{open} to review of {total}", { open: counts.open, total: counts.total }))}">${counts.open}</span>`
            : '<span class="text-slate-300">-</span>'}
          </label>
          ${stale ? `<div class="text-[9px] text-red-500 font-bold mt-0.5">${esc(t("clsStale", "model changed, re-run"))}</div>` : ""}
          ${apart ? `<div class="text-[9px] text-amber-600 font-bold mt-0.5" title="${esc(apart)}">${esc(t("clsApartShort", "apart"))}</div>` : ""}
        </td>`;
      }
      html += "</tr>";
    }
    hostEl.innerHTML = html + "</table>";
  }

  // ---- list ----
  function renderModelFilter() {
    const names = allModelNamesSorted(store);
    const la = $("[data-mfilter-label-a]"), lb = $("[data-mfilter-label-b]");
    if (la) la.textContent = navFilter.modelA ? shortModel(navFilter.modelA) : t("clsAny", "any");
    if (lb) lb.textContent = navFilter.modelsB.size ? t("clsNModels", "{n} model(s)", { n: navFilter.modelsB.size }) : t("clsAnyModel", "any model");
    const pa = $("[data-mfilter-pop='a']"), pb = $("[data-mfilter-pop='b']");
    if (pa) { pa.innerHTML = modelMenuHtml("mfilter", "single", names, "sec"); pa.__names = names; }
    if (pb) { pb.innerHTML = modelMenuHtml("mfilter", "multi", names, "sec"); pb.__names = names; }
  }

  function rowsForList() {
    let sets = store.listSets();
    if (navFilter.modelA || navFilter.modelsB.size) {
      sets = sets.filter((s) => {
        const { a, b } = splitPairKey(s.pairKey);
        return modelPairMatches(a, b);
      });
    }
    const rows = [];
    for (const set of sets) {
      for (const c of set.clashes.values()) {
        if (navFilter.status && c.status !== navFilter.status) continue;
        if (listPrio.size && !listPrio.has(priorityOf(c.depth))) continue;
        if (!depthPasses(c)) continue;
        // A × B class-set pair, order-agnostic: "walls × pipes" matches either way
        if (listClsA.size || listClsB.size) {
          const m = (x, f) => !f.size || f.has(x);
          const fwd = m(c.a.cls, listClsA) && m(c.b.cls, listClsB);
          const rev = m(c.b.cls, listClsA) && m(c.a.cls, listClsB);
          if (!fwd && !rev) continue;
        }
        rows.push({ set, c });
      }
    }
    rows.sort((x, y) => (y.c.depth || 0) - (x.c.depth || 0));
    return rows;
  }

  function classesInSets() {
    const classes = new Set();
    for (const s of store.listSets())
      for (const c of s.clashes.values()) {
        if (c.a.cls) classes.add(c.a.cls);
        if (c.b.cls) classes.add(c.b.cls);
      }
    return [...classes].sort();
  }

  // classes available across LOADED models (for run exclusions); cached
  const _modelClassCache = new Map();
  async function classesInLoadedModels() {
    const out = new Set();
    for (const m of loadedModels()) {
      if (!_modelClassCache.has(m.id)) {
        try {
          const raw = window.__cooModels?.raw?.(m.id);
          const cats = await raw?.model?.getItemsOfCategories?.([/^IFC/i]);
          _modelClassCache.set(m.id, Object.keys(cats || {}).map((n) => n.toUpperCase()).sort());
        } catch (e) { _modelClassCache.set(m.id, []); }
      }
      for (const n of _modelClassCache.get(m.id)) {
        if (isClashableClass(n)) out.add(n); // only true 3D element classes
      }
    }
    return [...out].sort();
  }
  let _loadedClassList = [];
  async function refreshLoadedClassList() {
    _loadedClassList = await classesInLoadedModels();
    dd.excl.refresh();
  }

  // notifies the OTHER view (section list <-> review dock) that the shared
  // filters changed; each side refreshes its own widgets and list
  const emitFilterSync = () =>
    window.dispatchEvent(new CustomEvent("cls-filter-sync", { detail: { source: "section" } }));
  const onFilterChange = () => { listLimit = 50; renderList(); emitFilterSync(); };
  const dd = {};

  function groupKeyOf(row, mode) {
    const { c } = row;
    if (mode === "elementA") return c.a.name || c.a.type || c.a.cls + " " + (c.a.guid || "").slice(-6);
    if (mode === "elementB") return c.b.name || c.b.type || c.b.cls + " " + (c.b.guid || "").slice(-6);
    if (mode === "storey") {
      // either side may lack a level attribute: take whichever is present
      return c.a.storey || c.b.storey || t("clsNoLevel", "(no level)");
    }
    return "";
  }

  const collapsedGroups = new Set();

  /* See-only gating: disable, never hide, so the user sees what exists
   * and why it is off. Re-applied on every render and after a run (the
   * run re-enables its buttons). */
  const gateBtn = (b, off, why) => {
    if (!b) return;
    if (!("clsTitle" in b.dataset)) b.dataset.clsTitle = b.getAttribute("title") || "";
    b.disabled = off || (b.hasAttribute("data-run") || b.hasAttribute("data-runall") ? !!runToken : false);
    if (off) b.setAttribute("title", why);
    else if (b.dataset.clsTitle) b.setAttribute("title", b.dataset.clsTitle);
    else b.removeAttribute("title");
  };
  function applySeeOnly() {
    const on = clsSeeOnly();
    host.toggleAttribute("data-cls-see-only", on);
    const ban = $("[data-cls-viewonly]");
    if (ban) {
      ban.classList.toggle("hidden", !on);
      ban.textContent = on ? seeOnlyText("banner") : "";
    }
    gateBtn($("[data-run]"), on, seeOnlyText("run"));
    gateBtn($("[data-runall]"), on, seeOnlyText("run"));
    gateBtn($("[data-xlsx-import]"), on, seeOnlyText("import"));
    gateBtn($("[data-accept-filtered]"), on, seeOnlyText("status"));
    return on;
  }
  // one log line per blocked action kind, not one per click
  const seeOnlyLogged = new Set();
  function blockSeeOnly(kind) {
    if (!clsSeeOnly()) return false;
    applySeeOnly();
    if (!seeOnlyLogged.has(kind)) {
      seeOnlyLogged.add(kind);
      logLine("[federation] " + seeOnlyText(kind), "text-amber-600");
    }
    return true;
  }

  function refreshSelectionUi() {
    const btn = $("[data-accept-selected]");
    if (btn) {
      gateBtn(btn, clsSeeOnly(), seeOnlyText("status"));
      btn.disabled = btn.disabled || listSelected.size === 0;
      btn.textContent = listSelected.size
        ? t("clsAcceptSelectedN", "Accept selected ({n})", { n: listSelected.size })
        : t("clsAcceptSelected", "Accept selected");
    }
    const all = $("[data-sel-all]");
    if (all) {
      const rows = rowsForList();
      const n = rows.filter((r) => listSelected.has(selKey(r))).length;
      all.checked = rows.length > 0 && n === rows.length;
      all.indeterminate = n > 0 && n < rows.length;
    }
  }

  function renderList() {
    const rows = rowsForList();
    focusRows = rows; // prev/next steps through the CURRENT filter view
    const totalAll = store.listSets().reduce((n, s) => n + s.clashes.size, 0);
    $("[data-listcount]").textContent = totalAll
      ? t("clsListCount", "({n} shown filter-wise of {total})", { n: rows.length, total: totalAll })
      : t("clsListEmpty", "(empty)");
    const more = $("[data-more]");
    more.classList.toggle("hidden", rows.length <= listLimit);
    more.textContent = t("clsLoadMoreOf", "Load more ({n} of {rest} remaining)", { n: Math.min(50, Math.max(0, rows.length - listLimit)), rest: rows.length - Math.min(listLimit, rows.length) });
    if (listGroup) { renderGroupedList(rows); return; }
    $("[data-list]").innerHTML = rows.length
      ? `<table class="w-full text-xs" style="table-layout:fixed;">
        ${LIST_COLGROUP}
        <thead><tr class="text-left text-[10px] uppercase text-slate-400 border-b border-slate-100">
          <th class="px-3 py-2"><label class="flex items-center gap-1.5 cursor-pointer"><input type="checkbox" data-sel-all class="accent-black" title="${esc(t("clsSelAllTip", "Select every clash currently listed (all pages)"))}">${t("clsColId", "ID")}</label></th><th class="px-3 py-2">${t("clsColStatus", "Status")}</th><th class="px-3 py-2">${t("clsColElemA", "Element A")}</th>
          <th class="px-3 py-2">${t("clsColElemB", "Element B")}</th><th class="px-3 py-2">${t("clsPriority", "Priority")}</th><th class="px-3 py-2">${depthHeaderHtml()}</th>
          <th class="px-3 py-2">${t("clsColPair", "Pair")}</th><th class="px-3 py-2"></th>
        </tr></thead><tbody>
        ${rows
        .slice(0, listLimit)
        .map((row, i) => rowHtml(row, i))
        .join("")}
        </tbody></table>`
      : `<p class="text-slate-400 italic text-center py-6 text-xs">${esc(t("clsNoMatchRun", "No clashes match. Tick pairs in the matrix and run."))}</p>`;
    refreshSelectionUi();
  }

  // Depth column header: opens the min. depth filter
  function depthHeaderHtml() {
    const on = navFilter.minDepth > 0;
    return `<button type="button" data-depth-filter class="inline-flex items-center gap-1 uppercase ${on ? "text-blue-600 font-bold" : "hover:text-slate-600"}" title="${esc(t("clsDepthFilterTip", "Hide clashes shallower than a depth (mm). No new run needed."))}">${esc(t("clsColDepth", "Depth"))}${on ? " ≥ " + navFilter.minDepth + " mm" : ""} ▾</button>`;
  }
  function openDepthFilter(anchor) {
    document.querySelector("[data-depth-pop]")?.remove();
    const pop = document.createElement("div");
    pop.setAttribute("data-viewer-theme", "");
    pop.setAttribute("data-viewer-data-theme", "");
    pop.setAttribute("data-viewer-coordination-theme", "");
    pop.setAttribute("data-depth-pop", "");
    pop.className = "fixed z-[400] bg-white border border-slate-300 rounded-md shadow-xl p-2 text-xs flex flex-col gap-1.5 w-56";
    pop.innerHTML = `<div class="font-semibold text-slate-700">${esc(t("clsDepthFilter", "Min. depth"))}</div>
      <div class="text-[10px] text-slate-400">${esc(t("clsDepthFilterTip", "Hide clashes shallower than a depth (mm). No new run needed."))}</div>
      <div class="flex items-center gap-1"><input type="number" min="0" step="1" data-depth-val class="flex-1 min-w-0 px-2 py-1 border border-slate-300 rounded focus:outline-none focus:border-blue-400" value="${navFilter.minDepth || ""}" placeholder="0"><span class="text-slate-500">mm</span></div>
      <div class="flex gap-1"><button type="button" data-depth-apply class="flex-1 px-2 py-1 rounded bg-blue-600 text-white font-semibold hover:bg-blue-700">${esc(t("clsApply", "Apply"))}</button>
      <button type="button" data-depth-clear class="flex-1 px-2 py-1 rounded border border-slate-300 text-slate-600 hover:bg-slate-50">${esc(t("clsClear", "Clear"))}</button></div>`;
    document.body.appendChild(pop);
    const r = anchor.getBoundingClientRect();
    pop.style.top = Math.min(r.bottom + 4, window.innerHeight - 160) + "px";
    pop.style.left = Math.max(8, Math.min(r.left, window.innerWidth - 240)) + "px";
    const input = pop.querySelector("[data-depth-val]");
    const close = () => {
      pop.remove();
      document.removeEventListener("pointerdown", outside, true);
    };
    const set = (mm) => {
      navFilter.minDepth = Number.isFinite(mm) && mm > 0 ? mm : 0;
      close();
      onFilterChange();
      renderMatrix?.();
    };
    const outside = (e) => { if (e.target.closest("[data-theme-toggle], #theme-toggle")) return; if (!pop.contains(e.target) && !anchor.contains(e.target)) close(); };
    pop.addEventListener("pointerdown", (e) => e.stopPropagation());
    pop.querySelector("[data-depth-apply]").addEventListener("click", () => set(parseFloat(String(input.value).replace(",", "."))));
    pop.querySelector("[data-depth-clear]").addEventListener("click", () => set(0));
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") set(parseFloat(String(input.value).replace(",", ".")));
      else if (e.key === "Escape") close();
    });
    document.addEventListener("pointerdown", outside, true);
    setTimeout(() => { input.focus(); input.select(); }, 0);
  }

  function rowHtml(row, idx) {
    const { set, c } = row;
    const { a, b } = splitPairKey(set.pairKey);
    const resolved = c.status === "Resolved";
    const locked = clsSeeOnly();
    return `<tr data-row="${idx}"
      class="border-b border-slate-50 hover:bg-slate-50 cursor-pointer ${resolved ? "opacity-50" : ""}">
      <td class="px-3 py-1.5 font-mono text-[10px] text-slate-500" title="${esc(t("clsTrackingTip", "Tracking ID (permanent for this project)"))}">
        <label class="flex items-center gap-1.5 cursor-pointer">
          <input type="checkbox" data-sel class="accent-black" ${listSelected.has(selKey(row)) ? "checked" : ""}>#${c.num || "?"}
        </label></td>
      <td class="px-3 py-1.5">
        <select data-status class="bg-white border border-slate-200 rounded p-0.5 text-[10px] disabled:opacity-60 disabled:cursor-not-allowed ${statusCls(c.status)}"${locked ? ` disabled title="${esc(seeOnlyText("status"))}"` : ""}>
          ${CLS_STATUSES.map((s) => `<option ${s === c.status ? "selected" : ""}>${s}</option>`).join("")}
        </select>
      </td>
      <td class="px-3 py-1.5 text-slate-700">${elementCell(c.a)}</td>
      <td class="px-3 py-1.5 text-slate-700">${elementCell(c.b)}</td>
      <td class="px-3 py-1.5"><span class="px-1.5 py-0.5 rounded text-[10px] font-bold ${prioCls(priorityOf(c.depth))}">${priorityOf(c.depth)}</span>${c.method !== "tri"
        ? ` <span class="px-1 py-0.5 rounded text-[9px] font-bold bg-slate-200 text-slate-500" title="${esc(t("clsBoxTip", "Geometry unavailable: box-level result, not triangle-verified"))}">${esc(t("clsBox", "box"))}</span>`
        : ""
      }</td>
      <td class="px-3 py-1.5 font-semibold ${resolved ? "text-slate-400" : "text-slate-700"}">${mm(c.depth)}</td>
      <td class="px-3 py-1.5 text-[9px] text-slate-400 max-w-[160px] truncate" title="${esc(a)} × ${esc(b)}">${esc(a)} × ${esc(b)}</td>
      <td class="px-3 py-1.5 text-right">
        ${c.status !== "Accepted" && !resolved && !locked
        ? `<button data-accept class="px-2 py-0.5 rounded border border-emerald-300 text-emerald-700 text-[10px] font-semibold hover:bg-emerald-50">${esc(t("clsAccept", "Accept"))}</button>`
        : ""}
      </td>
    </tr>`;
  }

  function renderGroupedList(rows) {
    const groups = new Map();
    for (const row of rows) {
      const k = groupKeyOf(row, listGroup);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(row);
    }
    const sorted = [...groups.entries()].sort((x, y) => y[1].length - x[1].length);
    let shown = 0;
    let html = "";
    for (const [gk, grows] of sorted) {
      if (shown >= listLimit) break;
      const collapsed = collapsedGroups.has(gk);
      const openCount = grows.filter((r) => r.c.status === "New" || r.c.status === "Active").length;
      html += `<div class="border-b border-slate-100">
        <button data-group-h="${esc(gk)}" class="w-full flex items-center gap-2 px-3 py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-50">
          <span class="text-slate-400">${collapsed ? "▸" : "▾"}</span>
          <span class="flex-1 min-w-0 truncate text-left" title="${esc(gk)}">${esc(gk)}</span>
          <span class="px-1.5 py-0.5 rounded text-[9px] font-bold ${openCount ? "bg-amber-100 text-amber-700" : "bg-emerald-100 text-emerald-700"}">${openCount}/${grows.length}</span>
        </button>`;
      if (!collapsed) {
        html += `<table class="w-full text-xs" style="table-layout:fixed;">${LIST_COLGROUP}<tbody>${grows
          .slice(0, 200)
          .map((row) => rowHtml(row, focusRows.indexOf(row)))
          .join("")}</tbody></table>`;
      }
      html += "</div>";
      shown++;
    }
    const more = $("[data-more]");
    more.classList.toggle("hidden", sorted.length <= listLimit);
    more.textContent = t("clsLoadMoreGroups", "Load more groups ({rest} remaining)", { rest: sorted.length - Math.min(listLimit, sorted.length) });
    $("[data-list]").innerHTML =
      html || `<p class="text-slate-400 italic text-center py-6 text-xs">${esc(t("clsNoMatch", "No clashes match."))}</p>`;
  }

  function dashCard(label, value, cls) {
    return `<div class="bg-white rounded border border-slate-200 shadow-sm p-3">
      <p class="text-[10px] font-semibold text-slate-400 uppercase">${label}</p>
      <p class="text-xl font-bold ${cls}">${value}</p></div>`;
  }

  // dashboard over ALL stored clashes of the project (unfiltered, like the
  // BCF board): the bar reaches 100% when everything is accepted or resolved
  function renderDash() {
    // statuses are data values (Excel, BCF): they stay English
    const tot = { total: 0, New: 0, Active: 0, Accepted: 0, Resolved: 0 };
    for (const s of store.listSets()) {
      const c = setCounts(s);
      tot.total += c.total; tot.New += c.New; tot.Active += c.Active;
      tot.Accepted += c.Accepted; tot.Resolved += c.Resolved;
    }
    $("[data-dash]").innerHTML =
      dashCard(esc(t("clsTotal", "Total")), tot.total, "text-slate-800") +
      dashCard("New", tot.New, tot.New ? "text-amber-600" : "text-slate-300") +
      dashCard("Active", tot.Active, tot.Active ? "text-sky-600" : "text-slate-300") +
      dashCard("Accepted", tot.Accepted, "text-emerald-600") +
      dashCard("Resolved", tot.Resolved, "text-slate-500");
    const pctA = tot.total ? (tot.Accepted / tot.total) * 100 : 0;
    const pctR = tot.total ? (tot.Resolved / tot.total) * 100 : 0;
    $("[data-dash-accepted]").style.width = pctA + "%";
    $("[data-dash-resolved]").style.width = pctR + "%";
    $("[data-dash-label]").textContent = tot.total
      ? t("clsDashLabel", "{a} accepted + {r} resolved of {n} ({p}%)", { a: tot.Accepted, r: tot.Resolved, n: tot.total, p: Math.round(pctA + pctR) })
      : t("clsDashEmpty", "No clashes yet. Run the matrix.");
  }

  function render() {
    applySeeOnly();
    renderMatrix();
    renderModelFilter();
    renderDash();
    const sf = $("[data-status-filter]");
    if (sf) sf.value = navFilter.status || "";
    renderList();
  }

  // ---- run ----
  // ---- element collection: memory LRU(3) in front of the persistent
  // fingerprint-keyed IndexedDB cache (a model version is collected once) ----
  const LRU_MAX = 3;
  // review bubble asks for boxes of models never collected this session
  setClashElementBoxProvider((entry) => elementsOf(entry, () => { }, false));
  function lruTouch(id, items) {
    elementCache.delete(id);
    elementCache.set(id, items); // Map keeps insertion order = LRU order
    registerClashElementBoxes(id, items); // context bubble source (C4b)
    while (elementCache.size > LRU_MAX)
      elementCache.delete(elementCache.keys().next().value);
  }

  // active project offset (meters, [x,y,z] or null) - the element cache
  // key is bound to it, mirroring the fragments cache
  function currentOffset() {
    try {
      return window.__cooProject?.getOffset?.() || null;
    } catch (e) {
      return null;
    }
  }

  async function elementsOf(modelEntry, onProgress, fresh = false) {
    if (!fresh) {
      const hit = elementCache.get(modelEntry.id);
      if (hit) { lruTouch(modelEntry.id, hit); return hit; }
    }

    const meta = metaOf(modelEntry);
    // "|f2": engine v13 stores element boxes UN-BAKED (data space). Older
    // persisted caches may hold world-baked boxes captured under a pose —
    // the frame tag retires them all once.
    const offset = currentOffset() + "|f2";
    if (!fresh) {
      const cached = await cachedElementsGet(meta, offset);
      if (cached?.length) {
        lruTouch(modelEntry.id, cached);
        return cached;
      }
    }
    const raw = window.__cooModels?.raw?.(modelEntry.id);
    if (!raw?.model) return [];
    let storeyByLocalId = new Map();
    try { storeyByLocalId = await window.__cooModels?.storeyMap?.(modelEntry.id) || new Map(); }
    catch (e) { /* storey optional */ }
    // Force = fresh geometry. Names and types do not change with a re-export
    // of the same model, so a previous collection (memory or persisted)
    // supplies them and the attribute read is skipped for known ids.
    let knownAttrs = null;
    if (fresh) {
      const prev = elementCache.get(modelEntry.id) || (await cachedElementsGet(meta, offset).catch(() => null));
      if (prev?.length) {
        knownAttrs = new Map();
        for (const it of prev) knownAttrs.set(it.localId, { name: it.name || "", type: it.type || "" });
      }
    }
    const items = await collectClashElements(raw.model, { onProgress, storeyByLocalId, knownAttrs });
    lruTouch(modelEntry.id, items);
    cachedElementsPut(meta, offset, items); // fire and forget
    return items;
  }

  // ---- run summary log ----
  const runLog = [];
  function logLine(text, tone = "text-slate-600") {
    runLog.push({ text, tone });
    renderSummary();
  }
  function renderSummary() {
    const box = $("[data-summary]");
    box.classList.toggle("hidden", !runLog.length);
    $("[data-sumcount]").textContent = runLog.length ? `(${runLog.length})` : "";
    $("[data-sumbody]").classList.toggle("hidden", !sumOpen);
    $("[data-sumcaret]").textContent = sumOpen ? "▾" : "▸";
    $("[data-sumbody]").innerHTML = runLog
      .map((l) => `<div class="text-[11px] ${l.tone}">${esc(l.text)}</div>`)
      .join("");
  }

  // ---- pair ordering: matrix order (row by row), never Set insertion ----
  function orderedPairs(pairKeys) {
    const models = loadedModels();
    const order = [];
    for (let i = 0; i < models.length; i++)
      for (let j = 0; j < i; j++)
        order.push(pairKeyOf(models[i].fileName, models[j].fileName));
    const wanted = new Set(pairKeys);
    return order.filter((pk) => wanted.has(pk));
  }

  function allMatrixPairs() {
    const models = loadedModels();
    const out = [];
    for (let i = 0; i < models.length; i++)
      for (let j = 0; j < i; j++)
        out.push(pairKeyOf(models[i].fileName, models[j].fileName));
    return out;
  }

  // ---- skip rule: neither model changed AND tolerance identical ----
  function skipPairsSig() {
    return $("[data-skipcls]")?.checked ? [...CLS_SUGGESTED_SKIP_PAIRS].sort().join(",") : "";
  }
  function canSkip(pk, mA, mB, tolerance) {
    if ($("[data-force]").checked) return false;
    const set = store.getSet(pk);
    if (!set) return false;
    if ((set.engine || 1) !== CLS_ENGINE_VERSION) return false; // narrow-phase upgrade
    if ((set.skipPairs || "") !== skipPairsSig()) return false; // skip-matrix toggled
    // relative pose changed (a model was repositioned): results are stale
    const nowT = mat4Signature(pairTransformOf(window.__cooModels?.raw?.(mA.id), window.__cooModels?.raw?.(mB.id)));
    if ((set.transform || "") !== nowT) return false;
    if (Math.abs((set.tolerance ?? -1) - tolerance) > 1e-9) return false;
    const prevExcl = (set.excluded || []).join(",");
    const nowExcl = [...excludedCls].sort().join(",");
    if (prevExcl !== nowExcl) return false;
    const meta = { [mA.fileName]: metaOf(mA), [mB.fileName]: metaOf(mB) };
    return (
      fingerprintsMatch(set.modelA, meta[set.modelA.fileName]) &&
      fingerprintsMatch(set.modelB, meta[set.modelB.fileName])
    );
  }

  const prog = (t) => { $("[data-progress]").textContent = t; };
  function setBar(pct) {
    // opacity toggle keeps the reserved height: no layout jump on start/stop
    $("[data-bar-wrap]").classList.toggle("opacity-0", pct == null);
    if (pct != null) $("[data-bar]").style.width = Math.max(0, Math.min(100, pct)) + "%";
  }

  // Force re-run asks WHAT to do with stored results first: keeping the
  // interferences of pairs whose models are not loaded now, or wiping the
  // whole project's stored collisions (the "I loaded a wrong model" reset).
  function confirmForceMode() {
    return new Promise((resolve) => {
      const wrap = document.createElement("div");
      wrap.setAttribute("data-viewer-theme", "");
      wrap.setAttribute("data-viewer-data-theme", "");
      wrap.setAttribute("data-viewer-coordination-theme", "");
      wrap.className =
        "fixed inset-0 z-[200] flex items-center justify-center bg-slate-900/40";
      wrap.innerHTML = `
        <div class="bg-white rounded-xl shadow-2xl border border-slate-200 max-w-md w-full p-5 space-y-3 text-sm">
          <p class="font-bold text-slate-800">${esc(t("clsForce", "Force re-run"))}</p>
          <p class="text-slate-600 text-xs leading-relaxed">
            ${esc(window.__cdeCtx?.kind === "federation"
        ? t("clsForceAskFed", "The selected pairs will be re-tested. What should happen to the collisions stored for this federation?")
        : t("clsForceAskProject", "The selected pairs will be re-tested. What should happen to the collisions stored for this project?"))}
          </p>
          <div class="space-y-2 pt-1">
            <button data-keep class="w-full px-3 py-2 rounded border border-blue-300 text-blue-700 font-semibold hover:bg-blue-50 text-left">
              ${esc(t("clsForceKeep", "Keep previous results"))}
              <span class="block text-[10px] font-normal text-slate-400">${esc(t("clsForceKeepHint", "Pairs with models not loaded now stay untouched."))}</span>
            </button>
            <button data-wipe class="w-full px-3 py-2 rounded border border-red-300 text-red-700 font-semibold hover:bg-red-50 text-left">
              ${esc(t("clsForceWipe", "Clear ALL stored collisions first"))}
              <span class="block text-[10px] font-normal text-slate-400">${esc(t("clsForceWipeHint", "Removes every stored pair (use after loading a wrong model), then runs fresh."))}</span>
            </button>
            <button data-abort class="w-full px-3 py-2 rounded border border-slate-200 text-slate-500 hover:bg-slate-50">${esc(t("btnCancel", "Cancel"))}</button>
          </div>
        </div>`;
      const done = (v) => { wrap.remove(); resolve(v); };
      wrap.addEventListener("click", (e) => {
        if (e.target.closest("[data-keep]")) done("keep");
        else if (e.target.closest("[data-wipe]")) done("wipe");
        else if (e.target.closest("[data-abort]") || e.target === wrap) done(null);
      });
      document.body.appendChild(wrap);
    });
  }

  // ---- the queue: pair after pair until the matrix is complete ----
  async function runQueue(pairKeys) {
    if (blockSeeOnly("run")) return;
    const force = $("[data-force]").checked;
    if (force) {
      const mode = await confirmForceMode();
      if (!mode) return;
      if (mode === "wipe") {
        store.clearAll();
        logLine(t("clsLogCleared", "All stored collisions cleared."), "text-red-600");
      }
      // force also invalidates COLLECTED ELEMENT BOXES: the stored clash
      // sets are only half of the state, and stale boxes reproduce the
      // exact same result on every re-run no matter what the engine does
      elementCache.clear();
      logLine(t("clsLogBoxesFresh", "Element box caches bypassed: boxes recollected fresh."), "text-slate-500");
    }
    const models = loadedModels();
    const byName = new Map(models.map((m) => [m.fileName, m]));
    let pairs = orderedPairs(pairKeys).filter((pk) => {
      const { a, b } = splitPairKey(pk);
      return byName.has(a) && byName.has(b);
    });
    if (!pairs.length) {
      prog(t("clsTickPair", "Tick at least one pair (or two models) with both models loaded."));
      return;
    }
    const tolMm = parseFloat($("[data-tol]").value);
    const tolerance = isFinite(tolMm) && tolMm >= 0 ? tolMm / 1000 : CLS_DEFAULT_TOLERANCE;

    // Chain order (v11): every pair shares a model with the one before,
    // biggest model first. Row-by-row order (3x2 -> 4x1) shared nothing at
    // each row change, so every clash cache AND the worker pool were dropped
    // (6 times on 8 models). Skipped pairs go first: they cost nothing.
    {
      const sizeOfName = (n) => Number(metaOf(byName.get(n))?.size) || 0;
      const chain = (list) => {
        const left = list.map((pk) => ({ pk, ...splitPairKey(pk) }));
        const out = [];
        let cur = null;
        while (left.length) {
          let best = 0, bestScore = -Infinity;
          left.forEach((p, i) => {
            const sa = sizeOfName(p.a), sb = sizeOfName(p.b);
            let score = Math.max(sa, sb) + Math.min(sa, sb) * 1e-3;
            if (cur) {
              const shared = [p.a, p.b].filter((n) => n === cur.a || n === cur.b);
              if (shared.length) score = 1e15 + Math.max(...shared.map(sizeOfName)) + Math.max(sa, sb) * 1e-3;
            }
            if (score > bestScore) { bestScore = score; best = i; }
          });
          cur = left.splice(best, 1)[0];
          out.push(cur.pk);
        }
        return out;
      };
      const skipNow = new Set(pairs.filter((pk) => {
        try { const { a, b } = splitPairKey(pk); return canSkip(pk, byName.get(a), byName.get(b), tolerance); }
        catch (e) { return false; }
      }));
      pairs = [...pairs.filter((pk) => skipNow.has(pk)), ...chain(pairs.filter((pk) => !skipNow.has(pk)))];
    }

    runLog.length = 0;
    renderSummary();
    runToken = { cancelled: false };
    $("[data-run]").disabled = true;
    $("[data-runall]").disabled = true;
    $("[data-cancel]").classList.remove("hidden");
    setBar(0);

    const t0 = performance.now();
    let done = 0, totals = { clashes: 0, added: 0, resolved: 0, skipped: 0, failed: 0 };
    const refreshed = new Set(); // force: recollect each model once per run

    // Memory hygiene between pairs. A whole-matrix run used to keep every
    // pair's meshes on the page AND in every worker until the tab ran out
    // of memory (pair by pair worked: the pauses let the browser recover).
    // Now, before each pair:
    //   - nothing shared with the previous pair, or the JS heap above 60%:
    //     drop every clash cache and restart the worker pool
    //   - otherwise: keep only the two models of this pair on the page
    //   - a short pause, so the page can repaint and collect garbage
    // Rotated building: one grid angle for the whole run (same vote as the
    // section box). Below 0.3 deg the world-axis boxes are already right.
    let gridAngle = null;
    try {
      const a = await window.__cooModels?.planAngle?.();
      if (Number.isFinite(a) && Math.min(a, 90 - a) >= 0.3) gridAngle = a;
    } catch (e) { gridAngle = null; }
    if (gridAngle != null) console.info(`[cls] building grid ${gridAngle.toFixed(2)}°: building-grid boxes on`);
    const turnedByModel = new Map(); // model entry id -> Promise<Map|null> (this run)
    const turnedOf = (mEntry, items, label, quiet = false) => {
      if (!turnedByModel.has(mEntry.id)) {
        const raw = window.__cooModels?.raw?.(mEntry.id);
        turnedByModel.set(mEntry.id, turnedBoxesFor(raw?.model, items, gridAngle, {
          meta: metaOf(mEntry), offset: currentOffset() + "|f2", token: runToken,
          onProgress: quiet ? undefined : (p) => prog(label + " · " + t("clsProgTurned", "building-grid boxes {m}… {p}%", { m: mEntry.fileName, p })),
        }).catch((err) => { console.warn("[cls] building-grid boxes failed", err); return null; }));
      }
      return turnedByModel.get(mEntry.id);
    };

    // Next pair collected in the background (v11): while this pair's
    // triangle checks run in the workers the page is idle, so the next
    // pair's new model is collected (element boxes + building-grid boxes)
    // meanwhile. A failed prefetch falls back to the normal collect.
    const prefetched = new Map(); // model entry id -> Promise<items|null>
    const itemsFor = (m, onProgress) => {
      const p = prefetched.get(m.id);
      if (p) {
        prefetched.delete(m.id);
        return p.then((items) => items || elementsOf(m, onProgress, false)).then((items) => { onProgress(100); return items; });
      }
      const fresh = force && !refreshed.has(m.id);
      refreshed.add(m.id);
      return elementsOf(m, onProgress, fresh);
    };
    const prefetchNext = (pk, curIds) => {
      const nk = pairs[pairs.indexOf(pk) + 1];
      if (!nk || runToken.cancelled) return;
      const { a, b } = splitPairKey(nk);
      for (const m of [byName.get(a), byName.get(b)]) {
        if (!m || curIds.has(m.id) || prefetched.has(m.id)) continue;
        const fresh = force && !refreshed.has(m.id);
        refreshed.add(m.id);
        const p = elementsOf(m, () => { }, fresh).catch((err) => { console.warn("[cls] prefetch failed", m.fileName, err); return null; });
        prefetched.set(m.id, p);
        if (gridAngle != null) p.then((items) => {
          const raw = window.__cooModels?.raw?.(m.id);
          if (items?.length && raw?.model && !runToken.cancelled && !matrixHasRotation(worldMatrixOf(raw))) turnedOf(m, items, "", true);
        });
      }
    };

    let prevPair = null;
    const betweenPairs = async (mA, mB) => {
      const cur = new Set([mA.id, mB.id]);
      const shared = prevPair && [...cur].some((id) => prevPair.has(id));
      let heapPct = null;
      try {
        const pm = performance.memory;
        if (pm && pm.jsHeapSizeLimit) heapPct = pm.usedJSHeapSize / pm.jsHeapSizeLimit;
      } catch (e) { /* not Chrome */ }
      // v12: the worker pool is never restarted here (worker memory is not
      // the page heap). v13: the heap % is log-only. Chrome counts typed
      // arrays outside its "limit" (field: 84-122% on every pair), so it
      // trimmed every pair. Decision by the mesh cache size instead: keep
      // the next pair's models; over the cache budget, drop those too.
      if (prevPair) {
        const keep = new Set([...cur].map((id) => window.__cooModels?.raw?.(id)?.model).filter(Boolean));
        const before = clashCacheTris();
        trimClashCaches(keep);
        const over = clashCacheTris() > memoryBudgets().mainTris;
        if (over) trimClashCaches(new Set());
        console.info(`[cls] memory: heap ${heapPct != null ? Math.round(heapPct * 100) + "%" : "n/a"} · mesh cache ${(before / 1e6).toFixed(1)}M -> ${(clashCacheTris() / 1e6).toFixed(1)}M tris${over ? " (over budget: cleared)" : ""}${shared ? "" : " (no shared model)"}`);
      }
      prevPair = cur;
      await new Promise((r) => setTimeout(r, 30));
    };

    for (const pk of pairs) {
      if (runToken.cancelled) break;
      const { a, b } = splitPairKey(pk);
      const mA = byName.get(a), mB = byName.get(b);
      const head = t("clsProgPair", "Pair {i}/{n} · {a} × {b}", { i: done + 1, n: pairs.length, a, b });
      const overall = (p) => setBar(((done + p / 100) / pairs.length) * 100);

      // ONE pair failing must not abort the queue
      try {
        if (canSkip(pk, mA, mB, tolerance)) {
          const c = store.counts(pk);
          logLine(
            t("clsLogSkipped", "{a} × {b}: skipped. Models, tolerance, exclusions, skip-matrix AND engine v{v} unchanged ({open}/{total} open).", { a, b, v: CLS_ENGINE_VERSION, open: c.open, total: c.total }),
            "text-slate-400",
          );
          totals.skipped++;
          done++; overall(100);
          continue;
        }
        await betweenPairs(mA, mB);
        if (runToken.cancelled) break;
        const tPair = performance.now();
        const tCollect0 = performance.now();
        prog(head + " · " + t("clsProgCollecting", "collecting {m}…", { m: a }));
        const itemsA = await itemsFor(mA, (p) => { prog(head + " · " + t("clsProgCollecting", "collecting {m}…", { m: a }) + ` ${p}%`); overall(p * 0.2); });
        if (runToken.cancelled) break;
        prog(head + " · " + t("clsProgCollecting", "collecting {m}…", { m: b }));
        const itemsB = await itemsFor(mB, (p) => { prog(head + " · " + t("clsProgCollecting", "collecting {m}…", { m: b }) + ` ${p}%`); overall(20 + p * 0.2); });
        if (runToken.cancelled) break;

        const collectMs = performance.now() - tCollect0;
        const keep = (it) => isClashableClass(it.cls) && !excludedCls.has(it.cls);
        const fA = itemsA.filter(keep);
        const fB = itemsB.filter(keep);
        const recRawA = window.__cooModels?.raw?.(mA.id);
        const recRawB = window.__cooModels?.raw?.(mB.id);
        const rawA = recRawA?.model;
        const rawB = recRawB?.model;
        const skipOn = $("[data-skipcls]")?.checked;
        // relative pose B -> A data space (null = unmoved pair, zero cost)
        const pairT = pairTransformOf(recRawA, recRawB);
        // field diagnostic: proves the pose reaches the engine (v12)
        console.info("[cls] pair transform:", pairT ? mat4Signature(pairT) : "identity");
        // frame self-check: the first B element carried into A's frame and
        // then into the world MUST land where the scene shows it. A mismatch
        // means the collected boxes are not data-level (offset/world baked).
        if (pairT && fB.length && fA.length) {
          try {
            const mB = worldMatrixOf(recRawB), mA = worldMatrixOf(recRawA);
            const world = transformBox(fB[0].box, mB);
            const viaA = transformBox(transformBox(fB[0].box, pairT), mA);
            const f = (v) => [v.x, v.y, v.z].map((n) => +n.toFixed(3));
            console.info("[cls] frame check B[0]", fB[0].localId, JSON.stringify({
              dataMin: f(fB[0].box.min), worldMin: f(world.min), viaAMin: f(viaA.min),
              aDataMin: f(fA[0].box.min),
            }));
          } catch (err) { console.warn("[cls] frame check failed", err); }
        }
        // building-grid boxes: only for unmoved, unrotated pairs (the angle
        // lives in the scene frame, the boxes in each model's data frame)
        let turned = null;
        if (gridAngle != null && !pairT &&
          !matrixHasRotation(worldMatrixOf(recRawA)) && !matrixHasRotation(worldMatrixOf(recRawB))) {
          const tA = await turnedOf(mA, itemsA, head);
          if (runToken.cancelled) break;
          const tB = await turnedOf(mB, itemsB, head);
          if (runToken.cancelled) break;
          if (tA && tB) {
            turned = { A: tA, B: tB };
            const sd = (m) => m.stats ? `${m.stats.exact} exact + ${m.stats.cached} cached of ${m.stats.large} large` : "";
            console.info(`[cls] building-grid boxes: ${a}: ${sd(tA)} · ${b}: ${sd(tB)}`);
          }
        }
        // A's data space carries A's scale (unit fix in Model position):
        // the engine measures there, so the tolerance goes in, the depths
        // come out in real metres
        const sA = (() => { const m = worldMatrixOf(recRawA); return m ? Math.hypot(m[0], m[1], m[2]) || 1 : 1; })();
        const scaledA = Math.abs(sA - 1) > 1e-9;
        const runOnce = () => runPairClash(fA, fB, {
          tolerance: scaledA ? tolerance / sA : tolerance,
          token: runToken,
          transform: pairT,
          turned,
          skipClassPairs: skipOn ? CLS_SUGGESTED_SKIP_PAIRS : undefined,
          // broad phase 40-70%, narrow (triangle) phase 70-100% of "testing"
          onProgress: (p) => { prog(head + " · " + t("clsProgBox", "box phase…") + ` ${p}%`); overall(40 + p * 0.3); },
          narrow: {
            modelA: rawA,
            modelB: rawB,
            onProgress: (p) => { prog(head + " · " + t("clsProgGeom", "geometry check…") + ` ${p}%`); overall(70 + p * 0.3); },
          },
        });
        prefetchNext(pk, new Set([mA.id, mB.id]));
        let result;
        try {
          result = await runOnce();
        } catch (err) {
          // out-of-memory (e.g. "Array buffer allocation failed") poisons every
          // later pair: drop all clash caches + the worker pool, retry ONCE
          if (/allocation|out of memory|memory/i.test(String(err?.message || err))) {
            console.warn("[cls] memory pressure on", pk, "- releasing caches and retrying once");
            logLine(t("clsLogLowMem", "{a} × {b}: low memory, retrying with caches released…", { a, b }), "text-amber-700");
            releaseClashMemory();
            result = await runOnce();
          } else throw err;
        }
        if (runToken.cancelled) break;
        if (scaledA) {
          for (const c of result.clashes || []) {
            if (Number.isFinite(c.depth)) c.depth *= sA;
            if (Number.isFinite(c.volume)) c.volume *= sA * sA * sA;
          }
          result.tolerance = tolerance;
        }

        // per-mesh attribution: which A meshes ate the kernel time (console only)
        if (result.stats?.topMeshes?.length) {
          try {
            console.info(`[cls] ${a} × ${b}: top A meshes by kernel time`);
            console.table(result.stats.topMeshes.map(([key, e]) => ({
              mesh: key, tris: e.tris, candidates: e.cands,
              "avg B tris": Math.round(e.bTris / Math.max(1, e.cands)),
              "core-ms": Math.round(e.ms), "ms/cand": +(e.ms / Math.max(1, e.cands)).toFixed(2),
            })));
          } catch (e) { /* console.table unavailable */ }
        }
        // clash self-audit: refetch BOTH element boxes fresh from the models
        // (data space), carry them to WORLD with the live matrices, and test
        // the overlap the engine claims. "worldOverlap:false" on a kept
        // clash = engine bug; all-true = engine right, suspect the display.
        if (pairT && result?.clashes?.length) {
          (async () => {
            try {
              const mAe = worldMatrixOf(recRawA), mBe = worldMatrixOf(recRawB);
              const ovl = (p, q) =>
                p.min.x <= q.max.x && p.max.x >= q.min.x &&
                p.min.y <= q.max.y && p.max.y >= q.min.y &&
                p.min.z <= q.max.z && p.max.z >= q.min.z;
              const f = (v) => [v.x, v.y, v.z].map((n) => +n.toFixed(2));
              for (const c of result.clashes.slice(0, 5)) {
                const [ba] = (await rawA.getBoxes([c.a.localId])) || [];
                const [bb] = (await rawB.getBoxes([c.b.localId])) || [];
                if (!ba || !bb) continue;
                const wa = transformBox(ba, mAe);
                const wb = transformBox(bb, mBe);
                const centerWorld = Array.isArray(c.center) ? applyMat4Point(mAe, c.center[0], c.center[1], c.center[2]).map((n) => +n.toFixed(2)) : null;
                console.info("[cls] audit", c.a.name || c.a.localId, "×", c.b.name || c.b.localId,
                  JSON.stringify({ worldOverlap: ovl(wa, wb), aMin: f(wa.min), aMax: f(wa.max), bMin: f(wb.min), bMax: f(wb.max), centerWorld }));
              }
            } catch (err) { console.warn("[cls] audit failed", err); }
          })();
        }
        const tMerge0 = performance.now();
        const { delta, counts } = store.mergeRun(metaOf(mA), metaOf(mB), result);
        const mergeMs = performance.now() - tMerge0;
        const secs = ((performance.now() - tPair) / 1000).toFixed(1);
        totals.clashes += counts.total;
        totals.added += delta.added;
        totals.resolved += delta.resolved;
        const ph = result.stats?.phantoms
          ? " · " + t("clsLogPhantoms", "{n} box-only phantom(s) removed", { n: result.stats.phantoms })
          : "";
        const uv = result.stats?.unverified
          ? " · " + t("clsLogUnverified", "{n} UNVERIFIED (geometry unavailable)", { n: result.stats.unverified })
          : "";
        const tr = result.stats?.turnedRejected
          ? " · " + t("clsLogTurned", "{n} removed by building-grid boxes", { n: result.stats.turnedRejected })
          : "";
        const sk = result.stats?.skippedByClass
          ? " · " + t("clsLogClassSkipped", "{n} pair(s) class-skipped", { n: result.stats.skippedByClass })
          : "";
        const cl = result.stats?.cell
          ? ` · cell ${result.stats.cell.toFixed(2)}m`
          : "";
        // phase breakdown: box (broadphase) / fetch (main-thread mesh
        // fetch, NOT parallelizable) / verify (worker pool when engaged)
        const st = result.stats || {};
        const tm = st.verifyMs || st.fetchMs
          ? ` · collect ${(collectMs / 1000).toFixed(1)}s` +
          ` · box ${((st.broadMs || 0) / 1000).toFixed(1)}s` +
          ` · fetch ${((st.fetchMs || 0) / 1000).toFixed(1)}s (${st.meshesFetched || 0} fetched, ${st.meshesCached || 0} reused)` +
          ` · verify ${((st.verifyMs || 0) / 1000).toFixed(1)}s` +
          (st.narrowWallMs
            ? ` · pipelined: fetch+verify wall ${(st.narrowWallMs / 1000).toFixed(1)}s (overlap ${Math.max(0, ((st.fetchMs || 0) + (st.verifyMs || 0) - st.narrowWallMs) / 1000).toFixed(1)}s)`
            : "") +
          (st.poolWorkers
            ? ` (${st.poolWorkers} workers, ${st.poolJobs || 0} jobs, utilization ${st.verifyMs ? Math.round(((st.poolComputeMs || 0) / (st.poolWorkers * st.verifyMs)) * 100) : 0}%, dispatch ${((st.poolDispatchMs || 0) / 1000).toFixed(1)}s, ${Math.round((st.poolShippedTris || 0) / 1e6 * 10) / 10}M tris shipped` +
            (st.kernelProfile ? `; kernel ${st.kernelProfile}` : "") + ")"
            : " (single-thread)") +
          ` · merge ${(mergeMs / 1000).toFixed(1)}s`
          : "";
        logLine(
          t("clsLogPair", "{a} × {b}: {n} clash(es), +{added} new, {revived} revived, {resolved} resolved", { a, b, n: counts.total, added: delta.added, revived: delta.revived, resolved: delta.resolved }) +
          ` · ${secs}s${tm}${cl}${sk}${tr}${ph}${uv}`,
          delta.added ? "text-amber-700" : "text-slate-600",
        );
      } catch (err) {
        console.error("[cls] pair failed", pk, err);
        logLine(t("clsLogFailed", "{a} × {b}: FAILED. {msg}", { a, b, msg: err?.message || err }), "text-red-600");
        totals.failed++;
      }
      done++;
      overall(100);
    }

    const secs = ((performance.now() - t0) / 1000).toFixed(1);
    if (runToken?.cancelled) {
      logLine(t("clsLogCancelled", "Run cancelled after {done}/{n} pair(s).", { done, n: pairs.length }), "text-slate-500");
      prog(t("clsRunCancelled", "Run cancelled."));
    } else {
      logLine(
        t("clsLogDone", "Done: {n} pair(s), {c} clash(es) total, +{added} new, {resolved} resolved", { n: pairs.length, c: totals.clashes, added: totals.added, resolved: totals.resolved }) +
        (totals.skipped ? t("clsLogDoneSkipped", ", {n} skipped", { n: totals.skipped }) : "") +
        (totals.failed ? t("clsLogDoneFailed", ", {n} failed", { n: totals.failed }) : "") +
        ` · ${secs}s`,
        "text-slate-800 font-semibold",
      );
      prog("");
    }
    const wasCancelled = !!runToken?.cancelled;
    runToken = null;
    // Project mode: the run itself publishes the report. No button, no
    // "I forgot to export" - the reports folder always reflects the last
    // run of this federation.
    if (!wasCancelled && window.__cdeCtx?.kind === "federation" && window.__cdeCtx.readOnly) {
      // view-only: nothing goes back to the folder (no report, no shared results)
      logLine("[federation] " + t("clsFedNotSavedRO", "Results not saved: view-only access."), "text-amber-600");
    } else if (!wasCancelled && window.__cdeCtx?.kind === "federation") {
      writeClashReport({ download: false }).catch((err) => {
        console.error("[cls] auto report write failed", err);
        logLine("[federation] " + t("clsFedReportFailed", "report could not be written: {msg}", { msg: err?.message || err }), "text-red-600");
      });
      // shared results: the next coordinator opens straight into this run
      writeClashSnapshot().catch((err) => {
        console.error("[cls] shared results write failed", err);
        logLine("[federation] " + t("clsFedSnapFailed", "shared results could not be written: {msg}", { msg: err?.message || err }), "text-red-600");
      });
    }
    $("[data-run]").disabled = false;
    $("[data-runall]").disabled = false;
    $("[data-cancel]").classList.add("hidden");
    setBar(null);
    applySeeOnly();   // access may have been resolved while the run was going
  }

  // ---- events ----
  // A model checkbox ticks its LINE up to the diagonal: only the cells in
  // its own row (pairs with models sorted BEFORE it). Cells beyond the
  // diagonal belong to later rows and stay untouched.
  function toggleModelSelection(fileName, on) {
    on ? selectedModels.add(fileName) : selectedModels.delete(fileName);
    const models = loadedModels();
    const i = models.findIndex((m) => m.fileName === fileName);
    for (let j = 0; j < i; j++) {
      const pk = pairKeyOf(fileName, models[j].fileName);
      on ? ticked.add(pk) : ticked.delete(pk);
    }
    renderMatrix();
  }
  // column j: every pair of model j with the models AFTER it (rows below the diagonal)
  function toggleColumnSelection(j, on) {
    const models = loadedModels();
    for (let i = j + 1; i < models.length; i++) {
      const pk = pairKeyOf(models[i].fileName, models[j].fileName);
      on ? ticked.add(pk) : ticked.delete(pk);
    }
    renderMatrix();
  }

  host.addEventListener("mousedown", (e) => {
    if (e.target.closest("[data-sel]")) {
      selShift = e.shiftKey;
      if (e.shiftKey) e.preventDefault(); // no text selection sweep
    }
  });
  host.addEventListener("click", (e) => {
    const df = e.target.closest("[data-depth-filter]");
    if (df) { e.preventDefault(); e.stopPropagation(); openDepthFilter(df); }
  });
  host.addEventListener("click", (e) => {
    // preventDefault on mousedown suppresses focus, not the click: the
    // change event still fires; keep the flag from mousedown
    if (e.target.closest("[data-sel]") && e.shiftKey) selShift = true;
  }, true);
  host.addEventListener("change", (e) => {
    const mb = e.target.closest("[data-model-idx]");
    if (mb) {
      const m = loadedModels()[Number(mb.dataset.modelIdx)];
      if (m) toggleModelSelection(m.fileName, mb.checked);
      return;
    }
    const colb = e.target.closest("[data-col-idx]");
    if (colb) {
      toggleColumnSelection(Number(colb.dataset.colIdx), colb.checked);
      return;
    }
    const cb = e.target.closest("[data-pk]");
    if (cb) {
      cb.checked ? ticked.add(cb.dataset.pk) : ticked.delete(cb.dataset.pk);
      return;
    }
    const st = e.target.closest("[data-status]");
    if (st) {
      if (blockSeeOnly("status")) { renderList(); return; }   // undo the select
      const rowEl = e.target.closest("[data-row]");
      const row = focusRows[Number(rowEl?.dataset.row)];
      if (!row) return;
      store.setStatus(row.set.pairKey, row.c.key, st.value);
      return;
    }
    const selCb = e.target.closest("[data-sel]");
    if (selCb) {
      const rowEl = e.target.closest("[data-row]");
      const idx = Number(rowEl?.dataset.row);
      const row = focusRows[idx];
      if (!row) return;
      const on = selCb.checked;
      if (selShift && selAnchor !== null && selAnchor !== idx) {
        // shift-click: apply the new state to the whole range (in the
        // order the rows are listed, groups included), like a file manager
        const lo = Math.min(selAnchor, idx), hi = Math.max(selAnchor, idx);
        for (let i = lo; i <= hi; i++) {
          const r = focusRows[i];
          if (r) on ? listSelected.add(selKey(r)) : listSelected.delete(selKey(r));
        }
        renderList(); // range boxes must reflect the new state
      } else {
        on ? listSelected.add(selKey(row)) : listSelected.delete(selKey(row));
        refreshSelectionUi();
      }
      selAnchor = idx;
      selShift = false;
      return;
    }
    if (e.target.closest("[data-sel-all]")) {
      const on = $("[data-sel-all]").checked;
      for (const r of rowsForList()) on ? listSelected.add(selKey(r)) : listSelected.delete(selKey(r));
      renderList();
      return;
    }
    const mfa = e.target.closest("[data-mfilter-a]");
    if (mfa) {
      const names = $("[data-mfilter-pop='a']").__names || [];
      navFilter.modelA = mfa.dataset.mfilterA === "" ? "" : (names[Number(mfa.dataset.mfilterA)] || "");
      listLimit = 50;
      renderModelFilter();
      renderList();
      emitFilterSync();
      return;
    }
    const mfb = e.target.closest("[data-mfilter-b]");
    if (mfb) {
      const names = $("[data-mfilter-pop='b']").__names || [];
      const name = names[Number(mfb.dataset.mfilterB)];
      if (name) {
        mfb.checked ? navFilter.modelsB.add(name) : navFilter.modelsB.delete(name);
        listLimit = 50;
        renderModelFilter();
        renderList();
        emitFilterSync();
      }
      return;
    }
    if (e.target.closest("[data-group]")) {
      listGroup = $("[data-group]").value; listLimit = 50; collapsedGroups.clear(); renderList();
      return;
    }
    if (e.target.closest("[data-status-filter]")) {
      navFilter.status = $("[data-status-filter]").value || "";
      listLimit = 50;
      renderList();
      emitFilterSync();
    }
  });
  host.addEventListener("click", (e) => {
    const mfBtn = e.target.closest("[data-mfilter-btn]");
    if (mfBtn) {
      const which = mfBtn.dataset.mfilterBtn;
      const other = which === "a" ? "b" : "a";
      $(`[data-mfilter-pop='${other}']`)?.classList.add("hidden");
      $(`[data-mfilter-pop='${which}']`).classList.toggle("hidden");
      return;
    }
    if (e.target.closest("[data-mfilter-clear]")) {
      navFilter.modelsB.clear();
      listLimit = 50;
      renderModelFilter();
      renderList();
      emitFilterSync();
      return;
    }
    if (!e.target.closest("[data-mfilter-pop]"))
      host.querySelectorAll("[data-mfilter-pop]").forEach((p) => p.classList.add("hidden"));
    if (e.target.closest("[data-run]")) { runQueue([...ticked]); return; }
    if (e.target.closest("[data-runall]")) { runQueue(allMatrixPairs()); return; }
    if (e.target.closest("[data-sumtoggle]")) { sumOpen = !sumOpen; renderSummary(); return; }
    if (e.target.closest("[data-cancel]")) { if (runToken) runToken.cancelled = true; return; }
    if (e.target.closest("[data-ltf-save]")) { saveClashToFederation(); return; }
    if (e.target.closest("[data-xlsx-export]")) {
      (async () => {
        try {
          const X = window.XLSX;
          if (!X) { alert(t("clsNoXlsx", "SheetJS is not loaded.")); return; }
          const M = await import("./cls-excel.js");
          // the workbook is built in memory: give it room by dropping the
          // clash mesh caches first (they re-fill on the next run)
          releaseClashMemory();
          try {
            if (window.__cdeCtx?.kind === "federation") {
              await writeClashReport({ download: true });
            } else {
              M.exportClashWorkbook(store, X, { projectName: window.__cooProject?.currentName || "" });
            }
          } catch (err) {
            if (!/allocation|memory/i.test(String(err?.message || err))) throw err;
            // still too big for one xlsx build: CSV streams row by row
            const res = M.exportClashCsv(store);
            alert(t("clsCsvFallback", "Excel export ran out of memory on this machine. Exported {n} clashes as CSV instead: {file}", { n: res.rows, file: res.fname }));
          }
        } catch (err) {
          console.error("[cls] export failed", err);
          alert(t("clsExportFailed", "Export failed: {msg}", { msg: err?.message || err }));
        }
      })();
      return;
    }
    if (e.target.closest("[data-xlsx-import]")) {
      if (blockSeeOnly("import")) return;
      const input = document.createElement("input");
      input.type = "file";
      input.accept = ".xlsx";
      input.addEventListener("change", async () => {
        const f = input.files?.[0];
        if (!f) return;
        try {
          const X = window.XLSX;
          if (!X) { alert(t("clsNoXlsx", "SheetJS is not loaded.")); return; }
          const M = await import("./cls-excel.js");
          if (blockSeeOnly("import")) return;
          const res = await M.importClashWorkbook(store, X, f);
          $("[data-progress]").textContent =
            t("clsImportApplied", "Import: {n} status/comment update(s) applied", { n: res.applied }) +
            (res.unknown ? t("clsImportUnknown", ", {n} row(s) had no matching clash", { n: res.unknown }) : "") +
            (res.invalidStatus ? t("clsImportInvalid", ", {n} unknown status value(s) ignored (valid: {list})", { n: res.invalidStatus, list: CLS_STATUSES.join(", ") }) : "") + ".";
        } catch (err) {
          console.error("[cls] import failed", err);
          alert(t("clsImportFailed", "Import failed: {msg}", { msg: err?.message || err }));
        }
      });
      input.click();
      return;
    }
    if (e.target.closest("[data-accept-selected]")) {
      if (blockSeeOnly("status")) return;
      const picked = [];
      for (const k of listSelected) {
        const i = k.indexOf("\u0000");
        picked.push({ pairKey: k.slice(0, i), clashKey: k.slice(i + 1) });
      }
      if (!picked.length) return;
      if (!window.confirm(t("clsCfAcceptSel", "Mark {n} selected clash(es) as Accepted?", { n: picked.length }))) return;
      const n = store.setStatusMany(picked, "Accepted");
      listSelected.clear();
      $("[data-progress]").textContent = t("clsAcceptedN", "{n} clash(es) accepted.", { n });
      renderList();
      return;
    }
    if (e.target.closest("[data-accept-filtered]")) {
      if (blockSeeOnly("status")) return;
      const rows = rowsForList().filter(
        ({ c }) => c.status === "New" || c.status === "Active",
      );
      if (!rows.length) {
        $("[data-progress]").textContent = t("clsNoOpenMatch", "No open clashes match the current filters.");
        return;
      }
      if (!window.confirm(t("clsCfAcceptFilt", "Mark {n} filtered clash(es) as Accepted?", { n: rows.length }))) return;
      const n = store.setStatusMany(
        rows.map(({ set, c }) => ({ pairKey: set.pairKey, clashKey: c.key })),
        "Accepted",
      );
      $("[data-progress]").textContent = t("clsAcceptedN", "{n} clash(es) accepted.", { n });
      return;
    }
    if (e.target.closest("[data-more]")) { listLimit += 50; renderList(); return; }
    const gh = e.target.closest("[data-group-h]");
    if (gh) {
      const k = gh.dataset.groupH;
      collapsedGroups.has(k) ? collapsedGroups.delete(k) : collapsedGroups.add(k);
      renderList();
      return;
    }
    if (e.target.closest("[data-listtoggle]")) {
      listOpen = !listOpen;
      $("[data-listbody]").classList.toggle("hidden", !listOpen);
      $("[data-caret]").textContent = listOpen ? "▾" : "▸";
      if (listOpen) renderList();
      return;
    }
    const accept = e.target.closest("[data-accept]");
    if (accept) {
      e.stopPropagation();
      if (blockSeeOnly("status")) return;
      const rowEl = e.target.closest("[data-row]");
      const row = focusRows[Number(rowEl?.dataset.row)];
      if (row) store.setStatus(row.set.pairKey, row.c.key, "Accepted");
      return;
    }
    const rowEl = e.target.closest("[data-row]");
    if (rowEl && !e.target.closest("select") && !e.target.closest("[data-sel]") && !e.target.closest("label")) {
      const row = focusRows[Number(rowEl.dataset.row)];
      if (!row) return;
      // C4 listens: tint teal/amber + zoom to the clash
      window.dispatchEvent(
        new CustomEvent("cls-focus", {
          detail: { pairKey: row.set.pairKey, clashKey: row.c.key },
        }),
      );
    }
  });

  // ---- filter dropdown wiring ----
  dd.clsa = wireCheckDropdown(host, "clsa", classesInSets, listClsA, onFilterChange);
  dd.clsb = wireCheckDropdown(host, "clsb", classesInSets, listClsB, onFilterChange);
  dd.prio = wireCheckDropdown(host, "prio", () => ["High", "Medium", "Low"], listPrio, onFilterChange);
  dd.excl = wireCheckDropdown(host, "excl", () => _loadedClassList, excludedCls, () => {
    store.setExcludedClasses([...excludedCls]);
  });
  // "Skip noise pairs": opt-in class-pair skip matrix (engine v8 feature).
  // Persisted per browser; the pair list itself lives in cls-engine
  // (CLS_SUGGESTED_SKIP_PAIRS) and is shown in the tooltip so the user
  // always sees exactly WHAT would be skipped before enabling it.
  {
    const cb = $("[data-skipcls]");
    const lbl = $("[data-skipcls-label]");
    const pairsTxt = [...CLS_SUGGESTED_SKIP_PAIRS].sort().map((k) => k.replace("|", " x ")).join("\n");
    const skipTip = () => { if (lbl) lbl.title = t("clsSkipTip", "Skip class pairs that are near-always coordination noise.\nAccuracy note: skipped pairs are NOT tested at all.") + "\n\n" + pairsTxt; };
    skipTip();
    document.addEventListener("languageLoaded", skipTip);
    if (cb) {
      cb.checked = localStorage.getItem("cls.skipNoisePairs") === "1";
      cb.addEventListener("change", () => {
        localStorage.setItem("cls.skipNoisePairs", cb.checked ? "1" : "0");
      });
    }
    const helpBtn = $("[data-cls-help]");
    const helpBox = $("[data-cls-help-box]");
    if (helpBtn && helpBox)
      helpBtn.addEventListener("click", () => helpBox.classList.toggle("hidden"));
    const optBtn = $("[data-opttoggle]");
    const optBody = $("[data-optbody]");
    const optCaret = $("[data-optcaret]");
    if (optBtn && optBody) {
      const open = localStorage.getItem("cls.optionsOpen") === "1";
      optBody.classList.toggle("hidden", !open);
      if (optCaret) optCaret.textContent = open ? "▾" : "▸";
      optBtn.addEventListener("click", () => {
        const nowOpen = optBody.classList.toggle("hidden") === false;
        if (optCaret) optCaret.textContent = nowOpen ? "▾" : "▸";
        localStorage.setItem("cls.optionsOpen", nowOpen ? "1" : "0");
      });
    }
  }
  refreshLoadedClassList();
  window.addEventListener("coo-models-changed", refreshLoadedClassList);
  // pre-warm bubble boxes from the PERSISTED cache only (no collection):
  // models run in an earlier session get their boxes back on load
  const prewarmBoxes = async () => {
    for (const m of loadedModels()) {
      if (elementCache.has(m.id)) continue;
      try {
        const cached = await cachedElementsGet(metaOf(m), currentOffset());
        if (cached?.length) lruTouch(m.id, cached);
      } catch (e) { /* cache miss or unavailable */ }
    }
  };
  window.addEventListener("coo-models-changed", () => setTimeout(prewarmBoxes, 500));
  setTimeout(prewarmBoxes, 500);
  // restore persisted exclusions once the project record is in
  const adoptSettings = () => {
    const s = store.getSettings();
    excludedCls.clear();
    for (const n of s.excludedClasses || []) excludedCls.add(n);
    // fresh project (never saved an exclusion list): seed the defaults.
    // A user who deliberately cleared the list has exclDefaultsApplied set,
    // so the seed never overrides that choice.
    if (!s.exclDefaultsApplied) {
      for (const n of CLS_DEFAULT_EXCLUDED) excludedCls.add(n);
      store.setExcludedClasses([...excludedCls]);
    }
    dd.excl.refresh();
  };
  adoptSettings();
  window.addEventListener("coo-project-changed", () => setTimeout(adoptSettings, 100));

  // ---- federation clash preset (project mode, M2) ----
  // The .ltf carries the team's clash setup: apply it ONCE per panel life,
  // after adoptSettings so the preset wins over stored per-project
  // exclusions. Panel edits stay session-local until "Save to federation".
  // .ltf models with the project-wide discipline (log first, .ltf copy second),
  // so the matrix, the preset and the save all group by the same discipline
  const resolvedLtfModels = (ctx) => (ctx?.ltf?.models || []).map((m) =>
    Object.assign({}, m, { tag: (typeof ctx.disciplineFor === "function" && ctx.disciplineFor(m.path)) || m.tag || "" }));
  // file names of the federation models present here (hidden / missing left out)
  const ltfLoadedNames = (ctx) => (ctx?.models || []).map((m) => String(m.path || "").split("/").pop()).filter(Boolean);
  const adoptLtfPreset = () => {
    const ctx = window.__cdeCtx;
    const clash = ctx?.ltf?.clash;
    if (!clash || host.dataset.ltfPresetApplied) return;
    host.dataset.ltfPresetApplied = "1";
    const preset = presetFromLtf(clash, resolvedLtfModels(ctx), ltfLoadedNames(ctx));
    const tolInput = $("[data-tol]");
    if (tolInput) tolInput.value = preset.toleranceMm;
    const skipCb = $("[data-skipcls]");
    if (skipCb) skipCb.checked = preset.skipClassPairs;
    excludedCls.clear();
    for (const n of preset.excludedClasses) excludedCls.add(n);
    dd.excl.refresh();
    ticked.clear();
    for (const pk of preset.pairKeys) ticked.add(pk);
    for (const n of preset.notes) logLine("[federation] " + n, "text-amber-600");
    logLine("[federation] " + t("clsFedPreset", "clash preset applied from {name}: {d} discipline pair(s), {f} file pair(s), {mm} mm.",
      { name: ctx.ltf.name || t("clsTheFederation", "the federation"), d: preset.disciplinePairs, f: preset.pairKeys.length, mm: preset.toleranceMm }), "text-blue-600");
    renderMatrix();
    renderSummary();
    const saveBtn = $("[data-ltf-save]");
    if (saveBtn && ctx.kind === "federation" && !ctx.readOnly) saveBtn.classList.remove("hidden");
  };
  adoptLtfPreset();
  window.addEventListener("coo-models-changed", () => setTimeout(adoptLtfPreset, 300));

  /* Clash report write-back (project mode).
   * Called automatically at the end of every run and manually by the
   * Export button (download:true). The folder copy is the team artifact:
   * it must not depend on anyone remembering to click Export.
   * Failures are LOUD in the log - a silent reports folder was the bug
   * this replaces. */
  async function writeClashReport({ download = false } = {}) {
    const ctx = window.__cdeCtx;
    const X = window.XLSX;
    if (!ctx || ctx.kind !== "federation") return null;
    if (!X) {
      logLine("[federation] " + t("clsFedNoXlsx", "report not written: the Excel library (SheetJS) is not loaded."), "text-red-600");
      return null;
    }
    if (typeof ctx.writeFile !== "function" || typeof ctx.reportsFolder !== "function") {
      logLine("[federation] " + t("clsFedOldBundle", "report not written: the viewer bundle is older than the project bridge (rebuild needed)."), "text-red-600");
      return null;
    }
    const M = await import("./cls-excel.js");
    const cdeMeta = {
      federationId: ctx.ltf?.id || "",
      federationName: ctx.ltf?.name || "",
      fingerprints: (ctx.models || [])
        .filter((m) => m.fp && m.fp.fp)
        .map((m) => ({ path: m.path, tag: (typeof ctx.disciplineFor === "function" && ctx.disciplineFor(m.path)) || m.tag || "", fp: m.fp.fp })),
    };
    const wb = M.buildClashWorkbook(store, X, {
      projectName: window.__cooProject?.currentName || "", cde: cdeMeta,
    });
    M.appendContactsSheet(wb, X);
    const d = new Date();
    const p2 = (n) => String(n).padStart(2, "0");
    const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}`;
    // One file per federation per day: a run replaces the day's report
    // instead of littering the folder with one file per run.
    const fname = `${stamp}_${(ctx.ltf?.name || "federation").replace(/[\\/:*?"<>|]/g, "_")}_clash-report.xlsx`;
    const buf = X.write(wb, { bookType: "xlsx", type: "array", compression: true });
    const folder = ctx.reportsFolder();
    const rel = folder + "/" + fname;
    // view-only, or no upload right on the reports folder: download only
    let canWrite = !ctx.readOnly;
    if (canWrite && typeof ctx.canUpload === "function") {
      try { canWrite = await ctx.canUpload(folder); } catch { canWrite = true; }   // write decides
    }
    if (!canWrite) {
      if (download) {
        X.writeFile(wb, fname, { compression: true });
        logLine("[federation] " + t("clsFedDownloadOnly", "report downloaded only: no write access to {folder}.", { folder }), "text-amber-600");
      } else {
        logLine("[federation] " + t("clsFedNoWrite", "report not saved: no write access to {folder}.", { folder }), "text-amber-600");
      }
      return null;
    }
    try {
      await ctx.writeFile(rel, buf);
    } catch (err) {
      // the download must not depend on the folder (NAS locked, syncing)
      if (!download) throw err;
      X.writeFile(wb, fname, { compression: true });
      logLine("[federation] " + t("clsFedDownloadedNotSaved", "report downloaded, but not saved to {folder}: {msg}", { folder, msg: err?.message || err }), "text-red-600");
      return null;
    }
    ctx.appendEvents([{
      type: "report.save", target: rel,
      payload: {
        kind: "clash", federationId: cdeMeta.federationId,
        modelFingerprints: cdeMeta.fingerprints.map((f) => f.fp), file: fname,
      },
    }]).catch((err) => console.warn("[cls] report.save event failed", err));
    if (download) X.writeFile(wb, fname, { compression: true });
    logLine("[federation] " + t("clsFedWritten", "report written to {path}.", { path: rel }), "text-blue-600");
    return rel;
  }

  /* ---- shared results (M3.1) ----
   * Clash RESULTS are shared through the folder exactly like frags:
   * .liteaeco/cache/clash/<key>.json, keyed by federation + the model
   * fingerprints that produced them. A second coordinator opening the
   * same federation on the same model versions sees the last run at
   * once; a re-exported model changes the key and forces a fresh run. */
  const CLASH_CACHE_DIR = ".liteaeco/cache/clash";
  const SNAP_KEEP = 3;   // newest snapshots kept per federation
  const snapCtx = () => {
    const ctx = window.__cdeCtx;
    if (!ctx || ctx.kind !== "federation" || typeof ctx.readText !== "function") return null;
    const fps = (ctx.models || []).map((m) => m.fp?.fp).filter(Boolean);
    if (!fps.length) return null;
    const fedId = ctx.ltf?.id || "";
    return { ctx, fps, fedId, key: signatureKey(fedId, fps) };
  };
  let snapLoadedKey = null;
  // only pairs whose BOTH models belong to this federation travel through
  // its snapshot (older records may still hold another federation's pairs)
  const inFederation = (ctx, pairKey) => {
    const names = new Set(ltfLoadedNames(ctx));
    const { a, b } = splitPairKey(pairKey);
    return names.has(a) && names.has(b);
  };

  async function writeClashSnapshot() {
    const sc = snapCtx();
    if (!sc || sc.ctx.readOnly) return null;
    const src = store.snapshotSource();
    src.sets = src.sets.filter((x) => inFederation(sc.ctx, x.pairKey));
    if (!src.sets.length) return null;
    const snap = encodeSnapshot(src.sets, {
      federationId: sc.fedId, federationName: sc.ctx.ltf?.name || "",
      fingerprints: sc.fps, by: sc.ctx.author || "", clashSeq: src.clashSeq,
    });
    const rel = `${CLASH_CACHE_DIR}/${sc.key}.json`;
    await sc.ctx.writeFile(rel, JSON.stringify(snap));
    snapLoadedKey = sc.key;   // what is on disk now IS our state
    // retention: newest SNAP_KEEP per federation (older model versions)
    try {
      const prefix = sc.key.slice(0, sc.key.lastIndexOf("-") + 1);
      const mine = (await sc.ctx.listFiles(CLASH_CACHE_DIR))
        .filter((f) => f.name.startsWith(prefix) && f.name.endsWith(".json"))
        .sort((a, b) => (b.lastModified || 0) - (a.lastModified || 0));
      for (const f of mine.slice(SNAP_KEEP)) await sc.ctx.removeFile(f.path).catch(() => { });
    } catch { /* retention is best effort */ }
    return rel;
  }

  async function loadClashSnapshot() {
    const sc = snapCtx();
    if (!sc || snapLoadedKey === sc.key) return false;
    await store.ready();   // the project load clears sets: ingest after it
    const rel = `${CLASH_CACHE_DIR}/${sc.key}.json`;
    let text;
    try { text = await sc.ctx.readText(rel); }
    catch (err) {
      // locked or still syncing: say so and retry on the next trigger
      logLine("[federation] " + t("clsFedSnapUnreadable", "shared clash results could not be read (folder syncing?). Retrying later."), "text-amber-600");
      return false;
    }
    snapLoadedKey = sc.key;
    if (text == null) {
      logLine("[federation] " + t("clsFedNoSnap", "no shared clash results for these model versions yet. Run the detection to create them."), "text-slate-500");
      return false;
    }
    let decoded = null;
    try { decoded = decodeSnapshot(JSON.parse(text)); } catch { decoded = null; }
    if (!decoded) {
      logLine("[federation] " + t("clsFedSnapBad", "shared clash results are unreadable or from another format; run the detection again."), "text-amber-600");
      return false;
    }
    if (decoded.meta.federationId && sc.fedId && decoded.meta.federationId !== sc.fedId) return false;
    const mine = decoded.sets.filter((x) => inFederation(sc.ctx, x.pairKey));
    const adopted = store.ingestSets(mine, { clashSeq: decoded.meta.clashSeq });
    if (!adopted) return false;   // local results are newer: keep them
    const when = decoded.meta.savedAt ? new Date(decoded.meta.savedAt).toLocaleString() : "";
    const msg = decoded.meta.by
      ? t("clsSnapShownBy", "Results displayed from last run ({when}) by {who}", { when, who: decoded.meta.by })
      : t("clsSnapShown", "Results displayed from last run ({when})", { when });
    cdeToast(msg, "info");
    logLine("[federation] " + msg + ": " + t("clsNPairs", "{n} pair(s).", { n: adopted }), "text-blue-600");
    renderMatrix();
    renderSummary();
    return true;
  }
  loadClashSnapshot().catch((err) => console.warn("[cls] snapshot load failed", err));
  // shared decisions (M3.2): publish status/comment edits, replay the team's
  initClsDecisions(store, { log: logLine });
  window.addEventListener("coo-models-changed", () => setTimeout(() => loadClashSnapshot().catch(() => { }), 400));
  // a project change CLEARS the store: forget what was loaded, reload after
  window.addEventListener("coo-project-changed", () => {
    snapLoadedKey = null;
    setTimeout(() => loadClashSnapshot().catch(() => { }), 400);
  });

  async function saveClashToFederation() {
    const ctx = window.__cdeCtx;
    const cdeApi = window.liteAECO?.cde;
    if (!ctx || ctx.kind !== "federation" || !cdeApi?.ltf) return;
    if (ctx.readOnly) {
      logLine("[federation] " + t("clsFedSetupRO", "clash setup not saved: view-only access."), "text-amber-600");
      return;
    }
    const tolMm = parseFloat($("[data-tol]")?.value);
    const res = clashBlockFromUi({
      toleranceMm: tolMm,
      pairKeys: [...ticked],
      excludedClasses: [...excludedCls],
      skipClassPairs: !!$("[data-skipcls]")?.checked,
    }, resolvedLtfModels(ctx), ltfLoadedNames(ctx), ctx.ltf.clash);
    const { clash } = res;
    try {
      // ctx.ltf changes only after the write succeeded
      // the .ltf tag is a copy of the project-wide discipline: refresh it
      const next = Object.assign({}, ctx.ltf, { clash, models: resolvedLtfModels(ctx) });
      await cdeApi.ltf.write(ctx.handle, ctx.openRel, next, ctx.author);
      ctx.ltf = next;
      ctx.appendEvents([{
        type: "federation.save", target: ctx.openRel,
        payload: { id: ctx.ltf.id, name: ctx.ltf.name, models: ctx.ltf.models, clash },
      }]).catch((e) => console.warn("[cls] federation.save event failed", e));
      logLine("[federation] " + t("clsFedSetupSaved", "clash setup saved to {name}: {n} discipline pair(s), {mm} mm", { name: ctx.ltf.name || ctx.openRel, n: clash.pairs.length, mm: clash.tolerance }) +
        (res.kept ? t("clsFedSetupKept", ", {n} kept for models not loaded here", { n: res.kept }) : "") + ".",
        "text-blue-600");
      for (const p of res.partial) {
        logLine("[federation] " + t("clsFedPartial", "{a} x {b} not stored: {k} of {n} file pairs ticked. Tick all of them to store the discipline pair.", { a: p.a, b: p.b, k: p.ticked, n: p.total }), "text-amber-600");
      }
      if (res.sameDiscipline.length) {
        logLine("[federation] " + t("clsFedSameDisc", "same-discipline pairs run but are not stored: {list}.", { list: res.sameDiscipline.join(", ") }), "text-amber-600");
      }
      if (res.noDiscipline.length) {
        logLine("[federation] " + t("clsFedNoDisc", "pairs with a model without discipline not stored: {list}.", { list: res.noDiscipline.join(", ") }), "text-amber-600");
      }
    } catch (err) {
      console.error("[cls] federation save failed", err);
      logLine("[federation] " + t("clsFedSaveFailed", "save failed: {msg}", { msg: err?.message || err }), "text-red-600");
    }
  }

  // the left-docked clash review panel owns its own navigation + filters
  initClsFocus();

  window.addEventListener("cls-changed", render);
  window.addEventListener("coo-models-changed", renderMatrix);
  // model moved / far-away models changed: the "apart" marks follow
  window.addEventListener("coo-far-models", renderMatrix);
  // the project handoff may finish after the panel opened: gate again
  const regate = () => { applySeeOnly(); renderList(); };
  window.addEventListener("coo-models-changed", regate);
  window.addEventListener("coo-project-changed", regate);
  // dock changed the shared filters: mirror them here
  window.addEventListener("cls-filter-sync", (e) => {
    if (e.detail?.source === "section") return;
    const sf = $("[data-status-filter]");
    if (sf) sf.value = navFilter.status || "";
    dd.clsa?.refresh?.(); dd.clsb?.refresh?.(); dd.prio?.refresh?.();
    renderModelFilter();
    listLimit = 50;
    renderList();
  });

  // language switch: static markup follows data-i18n (common.js); lists,
  // labels and dropdowns are re-rendered here. Run log lines keep the
  // language they were written in.
  document.addEventListener("languageLoaded", () => {
    try {
      host.querySelectorAll("[data-cls-title]").forEach((b) => {
        const k = b.getAttribute("data-i18n-title");
        if (k) b.dataset.clsTitle = t(k, b.dataset.clsTitle);
      });
      render();
      renderSummary();
      refreshSelectionUi();
      Object.values(dd).forEach((x) => x?.refresh?.());
    } catch (err) { console.warn("[cls] i18n redraw failed", err); }
  });

  render();
  host.__clsPanelRender = render;
  return { render };
}

// ============================================================
// C4 — 3D focus: ghost both models, tint A amber / B blue,
// zoom to the overlap, prev/next stepping, Accept from the viewer
// ------------------------------------------------------------
// Built through the viewer bridge: the highlight API needs a THREE.Color
// instance, so hex literals defined here would render OPAQUE.
// Highlight-based ghost: every element of every visible model is
// highlighted with a shared ghost material, the two clash elements get
// solid tints on top. Slower than material mutation on huge scenes, but
// robust against lazily streamed tiles (new tiles inherit the highlight
// state through the paint pipeline instead of missing a material pass).
// ---- view mode for clash review (C4b) ----
// "isolate": hide everything, show the two elements solid + a context
//            bubble (elements whose boxes touch the clash box grown by
//            clsContextRadius meters), all opaque. Cheap to render: no
//            transparency, no material pass over the federation.
// "ghost":   the historic look, every element of every model translucent.
//            Kept as an explicit toggle; slow on big models by nature.
const CLS_VIEW_KEY = "cls.viewMode", CLS_CTX_KEY = "cls.contextRadius";
let clsViewMode = (typeof localStorage !== "undefined" && localStorage.getItem(CLS_VIEW_KEY)) || "ghostctx";
let clsContextRadius = Number((typeof localStorage !== "undefined" && localStorage.getItem(CLS_CTX_KEY)) || 3);
export function getClsViewMode() { return clsViewMode; }
// "ghostctx": isolate's bubble, but the bubble is translucent (only the two
// clash elements solid). Transparency cost is bounded by the bubble.
export function setClsViewMode(mode) {
  clsViewMode = mode === "ghost" || mode === "ghostctx" ? mode : "isolate";
  try { localStorage.setItem(CLS_VIEW_KEY, clsViewMode); } catch (e) { /* private mode */ }
}
export function setClsContextRadius(m) {
  const v = Number(m);
  clsContextRadius = isFinite(v) && v >= 0 ? v : 3;
  try { localStorage.setItem(CLS_CTX_KEY, String(clsContextRadius)); } catch (e) { /* private mode */ }
}
// element boxes per model entry id, filled by the panel's collection step
// (the same items the engine boxes come from); lets the context bubble be
// a pure box filter, no geometry fetch
const _elemBoxesByModel = new Map(); // modelEntryId -> items[{localId, box}]
export function registerClashElementBoxes(modelEntryId, items) {
  if (modelEntryId && Array.isArray(items)) _elemBoxesByModel.set(modelEntryId, items);
}
// installed by the panel: async (modelEntry) -> items. Lets a focused clash
// warm the bubble for a model that was never collected in this session
// (persisted cache lookup first, lazy collect otherwise)
let _elemBoxProvider = null;
export function setClashElementBoxProvider(fn) { _elemBoxProvider = typeof fn === "function" ? fn : null; }
const _warming = new Map(); // modelEntryId -> Promise
async function ensureElementBoxes(modelEntry) {
  if (!modelEntry?.id || _elemBoxesByModel.has(modelEntry.id) || !_elemBoxProvider) return;
  if (!_warming.has(modelEntry.id)) {
    _warming.set(modelEntry.id, _elemBoxProvider(modelEntry).then((items) => {
      if (Array.isArray(items)) registerClashElementBoxes(modelEntry.id, items);
    }).catch(() => { /* bubble simply stays empty for this model */ }).finally(() => _warming.delete(modelEntry.id)));
  }
  await _warming.get(modelEntry.id);
}
// ---- repositioned models (engine v12): every data-level box/center the
// engine emits lives in the RUN's A-side data space (set.sideA). These
// helpers move them into another model's data space or into the scene.
function worldMatrixOf(rec) {
  // model.object FIRST: its matrixWorld composes root (georef) AND the
  // repositioning pose. Preferring root here made pairTransform blind to
  // poses and moved pairs clashed at their ORIGINAL positions (0 results).
  const o = rec?.model?.object || rec?.root;
  if (!o?.matrixWorld) return null;
  try { o.updateMatrixWorld?.(true); } catch (e) { /* detached */ }
  return [...o.matrixWorld.elements];
}
function pairTransformOf(recA, recB) {
  return pairTransform(worldMatrixOf(recA), worldMatrixOf(recB));
}
// box given in fromRec's data space -> toRec's data space
function boxInto(box, fromRec, toRec) {
  if (!box?.min) return box;
  const T = pairTransform(worldMatrixOf(toRec), worldMatrixOf(fromRec));
  return T ? transformBox(box, T) : box;
}
// point given in rec's data space -> scene (world) coordinates
function pointToWorld(rec, x, y, z) {
  const M = worldMatrixOf(rec);
  return M ? applyMat4Point(M, x, y, z) : [x, y, z];
}
function sideARec(set) {
  const models = window.__cooModels?.list?.() || [];
  const ent = models.find((m) => m.fileName === set?.sideA);
  return ent ? window.__cooModels.raw(ent.id) : null;
}

function contextIdsFor(modelEntryId, box, radius, exclude) {
  const items = _elemBoxesByModel.get(modelEntryId);
  if (!items || !box?.min) return null; // unknown: caller decides
  const x0 = box.min.x - radius, y0 = box.min.y - radius, z0 = box.min.z - radius;
  const x1 = box.max.x + radius, y1 = box.max.y + radius, z1 = box.max.z + radius;
  const out = [];
  for (const it of items) {
    const b = it.box;
    if (!b) continue;
    if (b.min.x > x1 || b.max.x < x0 || b.min.y > y1 || b.max.y < y0 || b.min.z > z1 || b.max.z < z0) continue;
    if (exclude?.has(it.localId)) continue;
    out.push(it.localId);
  }
  return out;
}

const clsGhost = () =>
  window.__cooModels?.ghostMaterial?.() || {
    color: "#94a3b8", opacity: 0.06, transparent: true, renderedFaces: 0,
  };
const clsSolid = (hex) =>
  window.__cooModels?.material?.({
    color: hex, opacity: 1, transparent: false,
    renderedFaces: 1, depthTest: true, depthWrite: true,
  }) || { color: hex, opacity: 1, transparent: false, renderedFaces: 1 };
const CLS_COLOR_A = "#14b8a6"; // model A: teal (blue is the selection colour)
const CLS_COLOR_B = "#f59e0b"; // model B: amber
const CLS_COLOR_CTX = "#d4d4d8"; // isolate context: neutral zinc, opaque
const clsNeutral = () => clsSolid(CLS_COLOR_CTX);

// every localId of a model (ghost target), cached per registry entry
const _allIdsCache = new Map(); // modelId -> localIds[]
async function allIdsOf(rec, modelEntryId) {
  if (_allIdsCache.has(modelEntryId)) return _allIdsCache.get(modelEntryId);
  const cats = await rec.model.getItemsOfCategories([/^IFC/i]);
  const ids = Object.values(cats || {}).flat();
  _allIdsCache.set(modelEntryId, ids);
  return ids;
}

// focused clash for issue linking (BCF): the dock keeps it current
let _clsFocused = null; // { pairKey, clashKey, engine }
window.__clsFocused = () => _clsFocused;
// NOTE: cls-store.js already publishes window.__clsStore as the store OBJECT;
// keep a separate getter name for consumers that want a function
window.__clsStoreGet = () => initClsStore();

// active clash inspection state: which ids carry which paint, per model
let _clsPaintState = null; // { mode, solid: Map(model -> {ids:Set, color}), all: Map(model -> Set), vis: Set(model) }
// selection gate: while a clash is focused, ONLY the two clashed elements
// are selectable (consulted by main.js isExpressIDSelectable)
window.__clsPickGuard = (model, localId) => {
  if (!_clsPaintState) return true; // mode off: no restriction
  const solid = _clsPaintState.solid.get(model);
  return !!solid && solid.ids.has(Number(localId));
};

// re-apply the ENTIRE clash paint (ghosts on every model, solids on top).
// Used after active-model switches: the switch re-streams fragments tiles
// with their original materials, which would dissolve the inspection view.
window.__clsRepaintAll = async () => {
  if (!_clsPaintState) return;
  try {
    if (_clsPaintState.mode === "overview") {
      const ctxMat = () => (clsOverviewStyle === "ghost" ? clsGhost() : clsNeutral());
      for (const [model, all] of _clsPaintState.all) {
        if (!all.size) continue;
        await model.highlight?.([...all], ctxMat());
      }
      for (const [model, solid] of _clsPaintState.solid) {
        if (solid.teal?.size) await model.highlight?.([...solid.teal], clsSolid(CLS_COLOR_A));
        if (solid.amber?.size) await model.highlight?.([...solid.amber], clsSolid(CLS_COLOR_B));
      }
      window.__cooModels?.refresh?.();
      return;
    }
    if (_clsPaintState.mode !== "ghost") {
      // visibility survives tile streaming per item, but a model switch may
      // re-stream with defaults: hide again, then show the kept ids
      for (const [model, keep] of _clsPaintState.all) {
        try {
          await model.setVisible?.(undefined, false);
          if (keep.size) await model.setVisible?.([...keep], true);
          if (keep.size) {
            const solid = _clsPaintState.solid.get(model);
            const ctx = [...keep].filter((id) => !solid?.ids.has(id));
            if (ctx.length) {
              const mat = _clsPaintState.mode === "ghostctx" ? clsGhost() : clsNeutral();
              await model.highlight?.(ctx, mat);
            }
          }
        } catch (e) { /* engine variant */ }
      }
    } else {
      for (const [model, all] of _clsPaintState.all) {
        if (!all.size) continue;
        await model.highlight?.([...all], clsGhost());
      }
    }
    for (const [model, solid] of _clsPaintState.solid) {
      if (!solid.ids.size) continue;
      await model.highlight?.([...solid.ids], clsSolid(solid.color));
    }
    window.__cooModels?.refresh?.();
  } catch (e) { /* engine variant */ }
};

// re-apply clash paint on ids the selection machinery just reset
window.__clsRepaintIds = async (model, ids) => {
  if (!_clsPaintState || !model || !ids?.length) return;
  const solid = _clsPaintState.solid.get(model);
  const all = _clsPaintState.all.get(model);
  if (!all) return; // model not part of the focused clash
  const solidIds = [], ghostIds = [];
  for (const id of ids) {
    const n = Number(id);
    if (solid?.ids.has(n)) solidIds.push(n);
    else if (all.has(n)) ghostIds.push(n);
  }
  try {
    if (ghostIds.length) {
      const useNeutral =
        _clsPaintState.mode === "isolate" ||
        (_clsPaintState.mode === "overview" && clsOverviewStyle !== "ghost");
      await model.highlight?.(ghostIds, useNeutral ? clsNeutral() : clsGhost());
    }
    if (solidIds.length) {
      if (_clsPaintState.mode === "overview") {
        const teal = solidIds.filter((id) => solid.teal?.has(id));
        const amber = solidIds.filter((id) => solid.amber?.has(id));
        if (teal.length) await model.highlight?.(teal, clsSolid(CLS_COLOR_A));
        if (amber.length) await model.highlight?.(amber, clsSolid(CLS_COLOR_B));
      } else {
        await model.highlight?.(solidIds, clsSolid(solid.color));
      }
    }
  } catch (e) { /* engine variant */ }
};

// full exit from clash inspection: reset the highlight on every id that
// was painted (ghosts and solids alike), each model restores itself
export async function clearClashPaint() {
  const st = _clsPaintState;
  _clsPaintState = null; // gate off first, repaint hooks turn inert
  _clsFocused = null;
  if (!st) return;
  if (st.mode === "overview") _ovClickIndex = null;
  if (st.mode !== "ghost" && st.mode !== "overview") {
    // isolate and ghostctx both highlight the whole kept set (bubble
    // neutral/ghost + solids). Everything else only had visibility toggled.
    const source = st.all;
    for (const [model, entry] of source) {
      try {
        const ids = [...(entry.ids || entry)];
        if (!ids.length) continue;
        if (typeof model.resetHighlight === "function") await model.resetHighlight(ids);
        await model.resetColor?.(ids);
      } catch (e) { /* disposed model */ }
    }
    for (const model of st.vis || []) {
      try { await model.resetVisible?.(); } catch (e) { /* disposed model */ }
    }
  } else {
    // ghost + overview: everything was highlight-only, visibility untouched
    for (const [model, all] of st.all) {
      try {
        const ids = [...all];
        if (!ids.length) continue;
        if (typeof model.resetHighlight === "function") await model.resetHighlight(ids);
        await model.resetColor?.(ids);
      } catch (e) { /* disposed model */ }
    }
  }
  window.__cooModels?.refresh?.();
}

// ------------------------------------------------------------
// Overview mode: paint EVERY clash of the current dock filter at once —
// side-A elements teal, side-B amber, everything else a cheap context
// (opaque neutral #d4d4d8 by default, classic ghost as the alternative).
// The federation stays visible and navigable; clicking a coloured element
// jumps the dock to its clash. Guarded above OV_CONFIRM_AT clashes.
// ------------------------------------------------------------
const OV_CONFIRM_AT = 2000;
const OV_STYLE_KEY = "cls.overviewStyle";
let clsOverviewStyle = (typeof localStorage !== "undefined" && localStorage.getItem(OV_STYLE_KEY)) === "ghost" ? "ghost" : "neutral";
export function setClsOverviewStyle(style) {
  clsOverviewStyle = style === "ghost" ? "ghost" : "neutral";
  try { localStorage.setItem(OV_STYLE_KEY, clsOverviewStyle); } catch (e) { /* private mode */ }
}
export function getClsOverviewStyle() { return clsOverviewStyle; }

// (model, localId) -> row, so a 3D click resolves back to its clash
let _ovClickIndex = null; // Map(model -> Map(localId -> {pairKey, clashKey}))
window.__clsOverviewClashAt = (model, localId) => {
  const m = _ovClickIndex?.get(model);
  return m ? m.get(Number(localId)) || null : null;
};
window.__clsOverviewActive = () => _clsPaintState?.mode === "overview";

// batch GUID resolution: ONE getLocalIdsByGuids call per model
async function resolveManyLocalIds(model, sides) {
  // Duplicate GUIDs are common in the wild (copied precast panels export
  // the same guid): a guid-FIRST lookup then paints the first twin, far
  // from the clash the engine found by localId. Order of trust:
  //   1. the stored localId, when it still carries the clash's guid
  //      (same export, exact element)
  //   2. guid lookup (re-exported model: localIds changed)
  //   3. bare localId (no guid recorded)
  const out = new Array(sides.length).fill(null);
  const withLocal = [];
  sides.forEach((side, i) => {
    if (side.localId != null && side.guid) withLocal.push(i);
  });
  if (withLocal.length && typeof model.getGuidsByLocalIds === "function") {
    try {
      const gs = await model.getGuidsByLocalIds(withLocal.map((i) => Number(sides[i].localId)));
      withLocal.forEach((sideI, k) => {
        if (gs?.[k] && String(gs[k]) === String(sides[sideI].guid))
          out[sideI] = Number(sides[sideI].localId); // exact element confirmed
      });
    } catch (e) { /* guid path below */ }
  }
  const guidIdx = [];
  const guids = [];
  sides.forEach((side, i) => {
    if (out[i] == null && side.guid) { guidIdx.push(i); guids.push(side.guid); }
  });
  if (guids.length && typeof model.getLocalIdsByGuids === "function") {
    try {
      const res = await model.getLocalIdsByGuids(guids);
      guidIdx.forEach((sideI, gi) => {
        const id = res?.[gi];
        if (id !== null && id !== undefined) out[sideI] = Number(id);
      });
    } catch (e) { /* localId fallback below */ }
  }
  sides.forEach((side, i) => {
    if (out[i] == null && side.localId != null) out[i] = Number(side.localId);
  });
  return out;
}

// rows: [{set, c}] straight from the dock filter
export async function showClashOverview(rows) {
  const models = window.__cooModels?.list?.() || [];
  const byFile = new Map(models.map((m) => [m.fileName, m]));
  // group sides per loaded model; A takes precedence over B on collisions
  const perModel = new Map(); // entry -> {rec, sides:[{side,row,which}]}
  let skipped = 0;
  for (const row of rows) {
    const { a: fileA, b: fileB } = splitPairKey(row.set.pairKey);
    const entA = byFile.get(fileA), entB = byFile.get(fileB);
    const recA = entA && window.__cooModels.raw(entA.id);
    const recB = entB && window.__cooModels.raw(entB.id);
    if (!recA?.model || !recB?.model) { skipped++; continue; }
    for (const [ent, rec, side, which] of [[entA, recA, row.c.a, "A"], [entB, recB, row.c.b, "B"]]) {
      if (!perModel.has(ent)) perModel.set(ent, { rec, sides: [] });
      perModel.get(ent).sides.push({ side, row, which });
    }
  }
  await clearClashPaint();
  const H = async (model, ids, mat) => {
    if (!ids.length || typeof model.highlight !== "function") return;
    try { await model.highlight(ids, mat); } catch (e) { /* engine variant */ }
  };
  const solidMap = new Map();
  const allMap = new Map();
  _ovClickIndex = new Map();
  // context first: every visible model, opaque neutral or classic ghost
  const ctxMat = () => (clsOverviewStyle === "ghost" ? clsGhost() : clsNeutral());
  for (const m of models) {
    if (m.visible === false) continue;
    const rec = window.__cooModels.raw(m.id);
    if (!rec?.model) continue;
    const all = await allIdsOf(rec, m.id);
    if (all.length) await H(rec.model, all, ctxMat());
    allMap.set(rec.model, new Set(all.map(Number)));
  }
  // solids on top: one batch resolve + at most two highlight calls per model
  for (const [, { rec, sides }] of perModel) {
    const ids = await resolveManyLocalIds(rec.model, sides.map((s) => s.side));
    const teal = new Set(), amber = new Set();
    const click = _ovClickIndex.get(rec.model) || new Map();
    sides.forEach(({ row, which }, i) => {
      const id = ids[i];
      if (id == null) return;
      if (which === "A") { teal.add(id); amber.delete(id); }
      else if (!teal.has(id)) amber.add(id);
      if (!click.has(id)) click.set(id, { pairKey: row.set.pairKey, clashKey: row.c.key });
    });
    _ovClickIndex.set(rec.model, click);
    if (teal.size) await H(rec.model, [...teal], clsSolid(CLS_COLOR_A));
    if (amber.size) await H(rec.model, [...amber], clsSolid(CLS_COLOR_B));
    solidMap.set(rec.model, { ids: new Set([...teal, ...amber]), color: null, teal, amber });
  }
  _clsFocused = null;
  _clsPaintState = { mode: "overview", solid: solidMap, all: allMap, vis: new Set() };
  // frame the union of the painted clash boxes, then leave the camera alone
  let u = null;
  for (const row of rows) {
    const b = row.c.box;
    if (!b?.min) continue;
    if (!u) u = { min: { ...b.min }, max: { ...b.max } };
    else {
      u.min.x = Math.min(u.min.x, b.min.x); u.min.y = Math.min(u.min.y, b.min.y); u.min.z = Math.min(u.min.z, b.min.z);
      u.max.x = Math.max(u.max.x, b.max.x); u.max.y = Math.max(u.max.y, b.max.y); u.max.z = Math.max(u.max.z, b.max.z);
    }
  }
  if (u) window.__cooModels?.fitToBox?.(u, 4);
  window.__cooModels?.refresh?.();
  return { painted: rows.length - skipped, skipped };
}

async function resolveLocalIds(model, side) {
  // same trust order as resolveManyLocalIds (duplicate-guid safe):
  // confirmed localId > guid lookup > bare localId
  const [id] = await resolveManyLocalIds(model, [side]);
  return id != null ? [id] : [];
}

async function focusClash(pairKey, clashKey) {
  const store = initClsStore();
  const set = store.getSet(pairKey);
  const clash = set?.clashes.get(clashKey);
  if (!clash) return false;
  const { a: fileA, b: fileB } = splitPairKey(pairKey);
  const models = window.__cooModels?.list?.() || [];
  const entA = models.find((m) => m.fileName === fileA);
  const entB = models.find((m) => m.fileName === fileB);
  const recA = entA && window.__cooModels.raw(entA.id);
  const recB = entB && window.__cooModels.raw(entB.id);
  if (!recA?.model || !recB?.model) {
    alert(t("clsBothLoaded", "Both models of this pair must be loaded in the viewer."));
    return false;
  }

  // full reset first: every clash paints the whole scene fresh, which is
  // slower per step but immune to lazily streamed tiles and material churn
  await clearClashPaint();
  const H = async (model, ids, mat) => {
    if (!ids.length || typeof model.highlight !== "function") return;
    try { await model.highlight(ids, mat); } catch (e) { /* engine variant */ }
  };
  const [idsA, idsB] = await Promise.all([
    resolveLocalIds(recA.model, clash.a),
    resolveLocalIds(recB.model, clash.b),
  ]);

  const allMap = new Map();
  const vis = new Set();
  if (clsViewMode !== "ghost") {
    // bubble source: make sure every visible model has element boxes
    // (persisted cache or a one-off boxes-only collect on first use)
    await Promise.all(
      models.filter((m) => m.visible !== false).map((m) => ensureElementBoxes(m)),
    );
    // isolate / ghostctx: hide every visible model, show the two elements
    // plus the context bubble (box filter over the collected element
    // boxes). Models never collected have no boxes: they stay hidden (they
    // are not part of the clash and cannot be scoped cheaply). In ghostctx
    // the bubble is additionally painted translucent.
    const cbox = clash.box?.min ? clash.box : null;
    const recSideA = sideARec(set); // clash.box lives in this model's data space
    for (const m of models) {
      if (m.visible === false) continue;
      const rec = window.__cooModels.raw(m.id);
      if (!rec?.model || typeof rec.model.setVisible !== "function") continue;
      const own = rec.model === recA.model ? new Set(idsA.map(Number))
        : rec.model === recB.model ? new Set(idsB.map(Number)) : new Set();
      const mbox = cbox && recSideA ? boxInto(cbox, recSideA, rec) : cbox;
      const ctx = mbox ? contextIdsFor(m.id, mbox, clsContextRadius, own) : null;
      const keep = new Set(own);
      if (ctx) for (const id of ctx) keep.add(Number(id));
      try {
        await rec.model.setVisible(undefined, false);
        if (keep.size) await rec.model.setVisible([...keep], true);
        if (clsViewMode === "ghostctx" && ctx?.length) await H(rec.model, ctx.map(Number), clsGhost());
        // isolate: bubble painted opaque neutral so teal/amber are the only
        // colours in view — no transparency, early-z stays intact
        if (clsViewMode === "isolate" && ctx?.length) await H(rec.model, ctx.map(Number), clsNeutral());
      } catch (e) { /* engine variant */ }
      vis.add(rec.model);
      allMap.set(rec.model, keep);
    }
  } else {
    // ghost: EVERY visible model ghosts via highlight (bystanders too)
    for (const m of models) {
      if (m.visible === false) continue;
      const rec = window.__cooModels.raw(m.id);
      if (!rec?.model) continue;
      const all = await allIdsOf(rec, m.id);
      if (all.length) await H(rec.model, all, clsGhost());
      allMap.set(rec.model, new Set(all.map(Number)));
    }
  }

  // the two clashed elements: solid teal / amber on top. One FRESH material
  // object per model (the engine registers materials by identity).
  await H(recA.model, idsA, clsSolid(CLS_COLOR_A));
  await H(recB.model, idsB, clsSolid(CLS_COLOR_B));
  _clsFocused = { pairKey, clashKey, engine: set.engine || null };
  _clsPaintState = {
    mode: clsViewMode,
    solid: new Map([
      [recA.model, { ids: new Set(idsA.map(Number)), color: CLS_COLOR_A }],
      [recB.model, { ids: new Set(idsB.map(Number)), color: CLS_COLOR_B }],
    ]),
    all: allMap,
    vis,
  };

  // Frame the SMALLER of the two elements: the overlap box alone is often a
  // sliver, and framing both loses the detail on large-vs-small pairs (a
  // pipe through a slab). bridge.focus handles the scene-space transform.
  await fitSmallestElement(recA, entA.id, idsA, recB, entB.id, idsB, clash);
  window.__cooModels.refresh?.();
  return true;
}

async function boxVolumeOf(model, ids) {
  if (!ids?.length || typeof model?.getBoxes !== "function") return null;
  try {
    const raw = await model.getBoxes(ids);
    const b = Array.isArray(raw) ? raw[0] : raw;
    if (!b?.min || !b?.max) return null;
    const dx = b.max.x - b.min.x, dy = b.max.y - b.min.y, dz = b.max.z - b.min.z;
    if (![dx, dy, dz].every((n) => isFinite(n) && n >= 0)) return null;
    return dx * dy * dz;
  } catch (e) {
    return null;
  }
}

async function fitSmallestElement(recA, entIdA, idsA, recB, entIdB, idsB, clash) {
  const [vA, vB] = await Promise.all([
    boxVolumeOf(recA.model, idsA),
    boxVolumeOf(recB.model, idsB),
  ]);
  let target = null;
  if (vA != null && vB != null) target = vA <= vB ? [entIdA, idsA] : [entIdB, idsB];
  else if (vA != null) target = [entIdA, idsA];
  else if (vB != null) target = [entIdB, idsB];

  if (target && (await window.__cooModels.focus(target[0], target[1]))) return;
  // no usable element box: fall back to the overlap volume
  if (clash.box?.min) window.__cooModels.fitToBox(clash.box, 2);
}

// ---- floating navigator in the viewer ----
// Left-docked clash review panel (mirrors the right Properties panel so both
// can be open together — navigate clashes on the left, raise BCF on the right).
// Its own filter state, independent of the section's list.
// model filter (shared by the section list and the left dock):
//   modelA  = ONE model (or "" for any)
//   modelsB = set of partner models (empty = any partner)
// Rules: A only -> every pair involving A; B only -> pairs touching any B;
// A + B -> pairs of A against a member of B ("ARC against MEP and HVAC").
const navFilter = { modelA: "", modelsB: new Set(), clsA: new Set(), clsB: new Set(), prio: new Set(), status: "", group: "", minDepth: 0 /* mm, 0 = off */ };
// depth filter (mm): hides shallower clashes from the view, no new run
const depthPasses = (c) => !(navFilter.minDepth > 0) || (c.depth || 0) * 1000 >= navFilter.minDepth - 1e-9;
function modelPairMatches(a, b) {
  const A = navFilter.modelA, B = navFilter.modelsB;
  if (!A && !B.size) return true;
  if (A && !B.size) return a === A || b === A;
  if (!A && B.size) return B.has(a) || B.has(b);
  return (a === A && B.has(b)) || (b === A && B.has(a));
}
// sorted union of loaded models and models present in stored sets
function allModelNamesSorted(store) {
  const names = new Set((window.__cooModels?.list?.() || []).map((m) => m.fileName));
  for (const s of store.listSets()) {
    const { a, b } = splitPairKey(s.pairKey);
    names.add(a); names.add(b);
  }
  return [...names].sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }));
}
// popup body for the two model menus. `mode` = "single" (radio-like,
// with "Any model") or "multi" (checkboxes). Attribute prefix keeps the
// section (mfilter) and dock (ndmfilter) handlers apart.
function modelMenuHtml(prefix, mode, names, tag) {
  if (!names.length) return `<p class="text-[11px] text-slate-400 italic px-1">${esc(t("clsNoModels", "No models."))}</p>`;
  const disc = (n) => (window.__cooModels?.list?.() || []).find((m) => m.fileName === n)?.tag || "";
  const label = (n) => (disc(n) ? `<b>[${esc(disc(n))}]</b> ` : "") + esc(n);
  if (mode === "single") {
    return `<label class="flex items-center gap-2 px-1 py-0.5 rounded hover:bg-slate-50 cursor-pointer">
        <input type="radio" name="${prefix}-a-${tag}" data-${prefix}-a="" ${!navFilter.modelA ? "checked" : ""} class="accent-blue-600 shrink-0">
        <span class="text-[11px] italic text-slate-500">${esc(t("clsAnyModelCap", "Any model"))}</span></label>` +
      names.map((n, i) => `<label class="flex items-center gap-2 px-1 py-0.5 rounded hover:bg-slate-50 cursor-pointer">
        <input type="radio" name="${prefix}-a-${tag}" data-${prefix}-a="${i}" ${navFilter.modelA === n ? "checked" : ""} class="accent-blue-600 shrink-0">
        <span class="truncate text-[11px]" title="${esc(n)}">${label(n)}</span></label>`).join("");
  }
  return names.map((n, i) => `<label class="flex items-center gap-2 px-1 py-0.5 rounded hover:bg-slate-50 cursor-pointer">
      <input type="checkbox" data-${prefix}-b="${i}" ${navFilter.modelsB.has(n) ? "checked" : ""} class="accent-blue-600 shrink-0">
      <span class="truncate text-[11px]" title="${esc(n)}">${label(n)}</span></label>`).join("") +
    `<button data-${prefix}-clear class="w-full mt-1 px-2 py-1 rounded border border-slate-200 text-[10px] text-slate-500 hover:bg-slate-50">${esc(t("clsClear", "Clear"))}</button>`;
}
function shortModel(n) { return n.length > 24 ? n.slice(0, 22) + "…" : n; }
let navRows = []; // filtered rows shown in the dock (drives prev/next)
let navPos = -1;
let navLimit = 100; // render window; "Load more" extends it
const navCollapsed = new Set(); // collapsed group keys in the dock

function ensureClashDock() {
  let el = document.getElementById("cls-nav-dock");
  if (el) return el;
  el = document.createElement("div");
  el.id = "cls-nav-dock";
  el.setAttribute("data-viewer-theme", "");
  el.setAttribute("data-viewer-data-theme", "");
  el.setAttribute("data-viewer-coordination-theme", "");
  el.className = "clash-nav-popup closed";
  el.innerHTML = `
    <div class="properties-popup-header shrink-0">
      <span class="text-sm font-bold text-slate-800" data-i18n="clsReview">${esc(t("clsReview", "Clash review"))}</span>
      <button data-close title="${esc(t("clsCloseTip", "Clear colours and close"))}" data-i18n-title="clsCloseTip"
        class="text-slate-400 hover:text-slate-700 text-lg leading-none">&times;</button>
    </div>
    <div class="px-3 py-2 border-b border-slate-100 shrink-0 space-y-2">
      <div class="flex items-center gap-1.5">
        <button data-prev class="flex-1 px-2 py-1.5 rounded border border-slate-300 text-slate-600 hover:bg-slate-50 text-sm">‹ <span data-i18n="clsPrev">${esc(t("clsPrev", "Prev"))}</span></button>
        <button data-next class="flex-1 px-2 py-1.5 rounded border border-slate-300 text-slate-600 hover:bg-slate-50 text-sm"><span data-i18n="clsNext">${esc(t("clsNext", "Next"))}</span> ›</button>
        <button data-accept class="px-2 py-1.5 rounded border border-emerald-300 text-emerald-700 font-semibold hover:bg-emerald-50 disabled:opacity-40 disabled:cursor-not-allowed text-sm" data-i18n="clsAccept">${esc(t("clsAccept", "Accept"))}</button>
        <button data-raise class="px-2 py-1.5 rounded border border-blue-300 text-blue-700 font-semibold hover:bg-blue-50 text-sm" title="${esc(t("clsRaiseTip", "Create a BCF issue linked to this clash (models, section planes and the clash view are stored with it)"))}" data-i18n-title="clsRaiseTip" data-i18n="clsRaise">${esc(t("clsRaise", "Raise issue"))}</button>
      </div>
      <div data-label class="text-[11px] text-slate-600 font-medium text-center min-h-[16px]"></div>
      <div class="flex items-center justify-between gap-2 text-[11px]">
        <div class="flex rounded border border-slate-200 overflow-hidden" title="${esc(t("clsViewModeTip", "Isolate: only the clash and its surroundings are shown, everything else hidden (fast). Ghost: everything shown translucent (slow on big models)."))}" data-i18n-title="clsViewModeTip">
          <button data-viewmode="isolate" class="px-2 py-0.5" title="${esc(t("clsIsolateTip", "Only the clash and its surroundings, opaque. Fastest."))}" data-i18n-title="clsIsolateTip" data-i18n="clsIsolate">${esc(t("clsIsolate", "Isolate"))}</button>
          <button data-viewmode="ghostctx" class="px-2 py-0.5 border-l border-slate-200" title="${esc(t("clsGhostCtxTip", "Only the clash and its surroundings, surroundings translucent. Fast."))}" data-i18n-title="clsGhostCtxTip" data-i18n="clsGhostCtx">${esc(t("clsGhostCtx", "Ghost context"))}</button>
          <button data-viewmode="ghost" class="px-2 py-0.5 border-l border-slate-200" title="${esc(t("clsGhostAllTip", "Everything shown translucent. Slow on big models."))}" data-i18n-title="clsGhostAllTip" data-i18n="clsGhostAll">${esc(t("clsGhostAll", "Ghost all"))}</button>
        </div>
        <label data-ctxwrap class="flex items-center gap-1 text-slate-500" title="${esc(t("clsContextTip", "Context radius: elements whose box comes within this distance of the clash are shown around it"))}" data-i18n-title="clsContextTip">
          <span data-i18n="clsContext">${esc(t("clsContext", "Context"))}</span> <input data-ctxradius type="number" min="0" max="50" step="0.5" class="w-12 px-1 py-0.5 border border-slate-200 rounded text-right"> m
        </label>
      </div>
      <div class="flex items-center gap-1.5 text-[11px]">
        <button data-overview class="flex-1 px-2 py-1 rounded border border-teal-300 text-teal-700 font-semibold hover:bg-teal-50" title="${esc(t("clsShowAllTip", "Paint every clash of the current filter at once: A elements teal, B amber, everything else as context. Click a coloured element to open its clash."))}" data-i18n-title="clsShowAllTip">${esc(t("clsShowAll", "Show all"))}</button>
        <div class="flex rounded border border-slate-200 overflow-hidden" title="${esc(t("clsOvStyleTip", "Context style for Show all: Grey = opaque neutral (fast), Ghost = translucent (slow on big models)"))}" data-i18n-title="clsOvStyleTip">
          <button data-ovstyle="neutral" class="px-2 py-1" data-i18n="clsGrey">${esc(t("clsGrey", "Grey"))}</button>
          <button data-ovstyle="ghost" class="px-2 py-1 border-l border-slate-200" data-i18n="clsGhost">${esc(t("clsGhost", "Ghost"))}</button>
        </div>
      </div>
    </div>
    <div class="px-3 py-2 border-b border-slate-100 shrink-0 space-y-1.5 text-[11px]">
      <div class="grid grid-cols-2 gap-1.5 w-full">
        <div class="flex flex-col gap-1 w-full min-w-0">
          <div class="relative w-full min-w-0">
            <button data-ndmfilter-btn="a" type="button" title="${esc(t("clsNdModelATip", "One model (against everything, or against the partners chosen below)"))}" data-i18n-title="clsNdModelATip"
              class="w-full flex items-center justify-between gap-1 px-1.5 py-0.5 text-[11px] border border-slate-200 rounded bg-white hover:border-slate-400 text-left">
              <span class="truncate"><span data-i18n="clsModelLbl">${esc(t("clsModelLbl", "Model:"))}</span> <span data-ndmfilter-label-a class="font-semibold">${esc(t("clsAny", "any"))}</span></span>
              <span class="text-slate-400 shrink-0">▾</span>
            </button>
            <div data-ndmfilter-pop="a"
              class="hidden absolute z-40 mt-1 left-0 w-full max-h-56 overflow-y-auto bg-white border border-slate-200 rounded shadow-lg p-2 space-y-1">
            </div>
          </div>
          <div class="relative w-full min-w-0">
            <button data-ndmfilter-btn="b" type="button" title="${esc(t("clsModelBTip", "Partner models (several allowed). Empty = any partner"))}" data-i18n-title="clsModelBTip"
              class="w-full flex items-center justify-between gap-1 px-1.5 py-0.5 text-[11px] border border-slate-200 rounded bg-white hover:border-slate-400 text-left">
              <span class="truncate"><span data-i18n="clsAgainst">${esc(t("clsAgainst", "against"))}</span> <span data-ndmfilter-label-b>${esc(t("clsAnyModel", "any model"))}</span></span>
              <span class="text-slate-400 shrink-0">▾</span>
            </button>
            <div data-ndmfilter-pop="b"
              class="hidden absolute z-40 mt-1 left-0 w-full max-h-56 overflow-y-auto bg-white border border-slate-200 rounded shadow-lg p-2 space-y-1">
            </div>
          </div>
        </div>
        <select data-ndgroup class="w-full bg-white px-1.5 py-0.5 border border-slate-200 rounded text-[11px]">
          ${groupOptionsHtml()}
        </select>
      </div>
      <div class="grid grid-cols-4 gap-1.5 w-full">
        <select data-ndstatus title="${esc(t("clsNdStatusTip", "Status filter (shared with Model Coordination)"))}" data-i18n-title="clsNdStatusTip"
          class="w-full bg-white px-1.5 py-0.5 border border-slate-200 rounded text-[11px]">
          <option value="" data-i18n="clsAll">${esc(t("clsAll", "All"))}</option>
          ${CLS_STATUSES.map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join("")}
        </select>
        ${ddHtml("ndclsa", t("clsClsA", "Cls A"), t("clsClassATip", "Class filter, side 1 (order-agnostic)"), true, true, ["clsClsA", "clsClassATip"])}
        ${ddHtml("ndclsb", t("clsClsB", "Cls B"), t("clsClassBTip", "Class filter, side 2 (order-agnostic)"), true, true, ["clsClsB", "clsClassBTip"])}
        ${ddHtml("ndprio", t("clsPrio", "Prio"), t("clsPrioTip", "Priority filter"), true, true, ["clsPrio", "clsPrioTip"])}
      </div>
    </div>
    <div data-ndlist class="flex-1 min-h-0 overflow-y-auto"></div>`;
  // shield the 3D canvas from pointer/wheel events over the dock
  const canvasEventsToStop = [
    "pointerdown", "pointerup", "pointermove", "wheel", "click", "dblclick",
    "mousedown", "mouseup", "mousemove", "contextmenu", "touchstart", "touchmove",
  ];
  canvasEventsToStop.forEach((ev) =>
    el.addEventListener(ev, (e) => e.stopPropagation()),
  );
  document.body.appendChild(el);
  return el;
}

export function initClsFocus() {
  const store = initClsStore();
  const dock = ensureClashDock();
  const $$ = (s) => dock.querySelector(s);

  // dock filters reuse the section's option sources
  const classesInSets = () => {
    const set = new Set();
    for (const s of store.listSets())
      for (const c of s.clashes.values()) {
        if (c.a.cls) set.add(c.a.cls);
        if (c.b.cls) set.add(c.b.cls);
      }
    return [...set].sort();
  };

  function ndRows() {
    const rows = [];
    let setList = store.listSets();
    if (navFilter.modelA || navFilter.modelsB.size) {
      setList = setList.filter((s) => {
        const { a, b } = splitPairKey(s.pairKey);
        return modelPairMatches(a, b);
      });
    }
    for (const set of setList) {
      for (const c of set.clashes.values()) {
        if (navFilter.status && c.status !== navFilter.status) continue;
        if (navFilter.prio.size && !navFilter.prio.has(priorityOf(c.depth))) continue;
        if (!depthPasses(c)) continue;
        if (navFilter.clsA.size || navFilter.clsB.size) {
          const m = (x, f) => !f.size || f.has(x);
          const fwd = m(c.a.cls, navFilter.clsA) && m(c.b.cls, navFilter.clsB);
          const rev = m(c.b.cls, navFilter.clsA) && m(c.a.cls, navFilter.clsB);
          if (!fwd && !rev) continue;
        }
        rows.push({ set, c });
      }
    }
    rows.sort((x, y) => (y.c.depth || 0) - (x.c.depth || 0));
    return rows;
  }

  function renderNdFilters() {
    const sf = $$("[data-ndstatus]");
    if (sf) sf.value = navFilter.status || "";
    renderNdModelFilter();
    renderViewMode();
  }
  function renderViewMode() {
    const mode = getClsViewMode();
    dock.querySelectorAll("[data-viewmode]").forEach((b) => {
      const on = b.dataset.viewmode === mode;
      b.classList.toggle("bg-blue-600", on);
      b.classList.toggle("text-white", on);
      b.classList.toggle("text-slate-600", !on);
    });
    const ctx = $$("[data-ctxradius]");
    if (ctx && document.activeElement !== ctx) ctx.value = String(clsContextRadius);
    const wrap = $$("[data-ctxwrap]");
    if (wrap) wrap.classList.toggle("opacity-40", mode === "ghost");
  }

  function renderNdModelFilter() {
    const names = allModelNamesSorted(store);
    const la = $$("[data-ndmfilter-label-a]"), lb = $$("[data-ndmfilter-label-b]");
    if (la) la.textContent = navFilter.modelA ? shortModel(navFilter.modelA) : t("clsAny", "any");
    if (lb) lb.textContent = navFilter.modelsB.size ? t("clsNModels", "{n} model(s)", { n: navFilter.modelsB.size }) : t("clsAnyModel", "any model");
    const pa = $$("[data-ndmfilter-pop='a']"), pb = $$("[data-ndmfilter-pop='b']");
    if (pa) { pa.innerHTML = modelMenuHtml("ndmfilter", "single", names, "dock"); pa.__names = names; }
    if (pb) { pb.innerHTML = modelMenuHtml("ndmfilter", "multi", names, "dock"); pb.__names = names; }
  }

  function ndGroupKey(row) {
    const { c } = row;
    if (navFilter.group === "elementA") return c.a.name || c.a.type || c.a.cls + " " + (c.a.guid || "").slice(-6);
    if (navFilter.group === "elementB") return c.b.name || c.b.type || c.b.cls + " " + (c.b.guid || "").slice(-6);
    if (navFilter.group === "storey") return c.a.storey || c.b.storey || t("clsNoLevel", "(no level)");
    return "";
  }

  function ndRowHtml(row, i) {
    const { c } = row;
    const active = i === navPos;
    const resolved = c.status === "Resolved";
    return `<button data-nd-idx="${i}"
      class="w-full text-left px-3 py-1.5 border-b border-slate-50 hover:bg-slate-50 ${active ? "bg-blue-50" : ""} ${resolved ? "opacity-50" : ""}">
      <div class="flex items-center gap-1.5">
        <span class="px-1 rounded text-[9px] font-bold ${prioCls(priorityOf(c.depth))}">${priorityOf(c.depth)}</span>${c.method !== "tri"
        ? `<span class="px-1 rounded text-[9px] font-bold bg-slate-200 text-slate-500" title="${esc(t("clsBoxTip2", "Box-level result, not triangle-verified"))}">${esc(t("clsBox", "box"))}</span>`
        : ""
      }
        <span class="font-mono text-[9px] text-slate-400">#${c.num || "?"}</span>
        <span class="text-[11px] font-semibold text-slate-700 truncate">${esc(c.a.name || c.a.cls)} // ${esc(c.b.name || c.b.cls)}</span>
      </div>
      <div class="text-[9px] text-slate-400 truncate">${esc(c.a.cls)} × ${esc(c.b.cls)} · ${mm(c.depth)}${c.a.storey || c.b.storey ? " · " + esc(c.a.storey || c.b.storey) : ""}</div>
    </button>`;
  }

  function renderNdList() {
    navRows = ndRows();
    if (navPos >= navRows.length) navPos = navRows.length - 1;
    const body = $$("[data-ndlist]");
    if (!navRows.length) {
      body.innerHTML = `<p class="text-slate-400 italic text-center py-6 text-xs">${esc(t("clsNoMatch", "No clashes match."))}</p>`;
      return;
    }

    let html = "";
    let moreBtn = "";
    if (navFilter.group) {
      // group headers; only rows of expanded groups render, capped by navLimit
      const groups = new Map();
      navRows.forEach((row, i) => {
        const k = ndGroupKey(row);
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(i);
      });
      const sorted = [...groups.entries()].sort((x, y) => y[1].length - x[1].length);
      let shownRows = 0;
      for (const [gk, idxs] of sorted) {
        const collapsed = navCollapsed.has(gk);
        const openN = idxs.filter((i) => {
          const s = navRows[i].c.status;
          return s === "New" || s === "Active";
        }).length;
        html += `<button data-ndgh="${esc(gk)}"
          class="w-full flex items-center gap-1.5 px-3 py-1.5 bg-slate-50 border-b border-slate-100 text-[11px] font-semibold text-slate-600 hover:bg-slate-100">
          <span class="text-slate-400">${collapsed ? "▸" : "▾"}</span>
          <span class="flex-1 min-w-0 truncate text-left" title="${esc(gk)}">${esc(gk)}</span>
          <span class="px-1 rounded text-[9px] font-bold ${openN ? "bg-amber-100 text-amber-700" : "bg-emerald-100 text-emerald-700"}">${openN}/${idxs.length}</span>
        </button>`;
        if (!collapsed) {
          for (const i of idxs) {
            if (shownRows >= navLimit) break; // stop adding rows, keep headers
            html += ndRowHtml(navRows[i], i);
            shownRows++;
          }
        }
      }
      if (navRows.length > navLimit)
        moreBtn = `<button data-nd-more class="w-full py-2 text-[11px] font-semibold text-blue-600 hover:bg-slate-50 border-t border-slate-100">${esc(t("clsLoadMoreHidden", "Load more ({n} hidden)", { n: navRows.length - navLimit }))}</button>`;
    } else {
      html = navRows.slice(0, navLimit).map((row, i) => ndRowHtml(row, i)).join("");
      if (navRows.length > navLimit)
        moreBtn = `<button data-nd-more class="w-full py-2 text-[11px] font-semibold text-blue-600 hover:bg-slate-50 border-t border-slate-100">${esc(t("clsLoadMoreHidden", "Load more ({n} hidden)", { n: navRows.length - navLimit }))}</button>`;
    }
    body.innerHTML = html + moreBtn;
  }

  function renderOverviewUi() {
    const btn = $$("[data-overview]");
    if (btn) {
      const count = ndRows().length;
      const active = window.__clsOverviewActive?.();
      btn.textContent = t("clsShowAllN", "Show all ({n})", { n: count }) + (active ? " ✓" : "");
      active ? btn.setAttribute("active", "") : btn.removeAttribute("active");
    }
    for (const b of dock.querySelectorAll("[data-ovstyle]")) {
      const on = b.dataset.ovstyle === getClsOverviewStyle();
      b.classList.toggle("bg-slate-200", on);
      b.classList.toggle("font-semibold", on);
    }
  }

  async function enterOverview() {
    const rows = ndRows();
    if (!rows.length) { setLabelMsg(t("clsNoMatchFilter", "No clashes match the current filter.")); return; }
    if (rows.length > OV_CONFIRM_AT &&
      !window.confirm(t("clsCfPaint", "Paint {n} clashes at once? This may take a moment.", { n: rows.length }))) return;
    const res = await showClashOverview(rows);
    navPos = -1;
    renderNdList();
    renderOverviewUi();
    const lab = $$("[data-label]");
    if (lab) lab.textContent =
      t("clsOverview", "Overview: {n} clash(es) painted", { n: res.painted }) +
      (res.skipped ? " · " + t("clsOverviewSkipped", "{n} skipped (models not loaded)", { n: res.skipped }) : "") +
      " · " + t("clsOverviewHint", "click a coloured element to open its clash");
  }
  function setLabelMsg(t) { const lab = $$("[data-label]"); if (lab) lab.textContent = t; }

  // see-only: the dock Accept is off (same rule as the section)
  function applyDockSeeOnly() {
    const b = $$("[data-accept]");
    if (!b) return false;
    const on = clsSeeOnly();
    b.disabled = on;
    if (on) b.setAttribute("title", seeOnlyText("status"));
    else b.removeAttribute("title");
    return on;
  }
  function refreshLabel() {
    applyDockSeeOnly();
    const lab = $$("[data-label]");
    if (navPos < 0 || !navRows[navPos]) {
      if (!window.__clsOverviewActive?.()) lab.textContent = "";
      return;
    }
    const { c } = navRows[navPos];
    lab.textContent =
      `#${c.num || "?"} · ${navPos + 1}/${navRows.length} · ${mm(c.depth)} · ${priorityOf(c.depth)}` +
      (c.status === "Accepted" ? " · Accepted" : "");
    // keep the active row visible
    dock.querySelector(`[data-nd-idx="${navPos}"]`)?.scrollIntoView({ block: "nearest" });
  }

  async function goTo(pos) {
    if (!navRows.length) return;
    navPos = (pos + navRows.length) % navRows.length;
    const { set, c } = navRows[navPos];
    renderNdList();
    refreshLabel();
    await focusClash(set.pairKey, c.key); // clears any overview paint first
    renderOverviewUi();
  }

  const dd = {
    clsa: wireCheckDropdown(dock, "ndclsa", classesInSets, navFilter.clsA, onNdFilter),
    clsb: wireCheckDropdown(dock, "ndclsb", classesInSets, navFilter.clsB, onNdFilter),
    prio: wireCheckDropdown(dock, "ndprio", () => ["High", "Medium", "Low"], navFilter.prio, onNdFilter),
  };
  // language switch: dock markup follows data-i18n, dynamic parts redraw
  document.addEventListener("languageLoaded", () => {
    try {
      renderNdFilters(); renderNdList(); refreshLabel(); renderOverviewUi();
      Object.values(dd).forEach((x) => x?.refresh?.());
    } catch (err) { console.warn("[cls] dock i18n redraw failed", err); }
  });
  const emitNdFilterSync = () =>
    window.dispatchEvent(new CustomEvent("cls-filter-sync", { detail: { source: "dock" } }));
  function onNdFilter() {
    navLimit = 100; renderNdList(); refreshLabel(); emitNdFilterSync();
    renderOverviewUi();
    if (window.__clsOverviewActive?.()) enterOverview(); // repaint under new filter
  }

  dock.addEventListener("click", async (e) => {
    if (e.target.closest("[data-close]")) {
      dock.classList.add("closed");
      syncReviewBtn();
      await clearClashPaint();
      return;
    }
    const vm = e.target.closest("[data-viewmode]");
    if (vm) {
      setClsViewMode(vm.dataset.viewmode);
      renderViewMode();
      const cur = navRows[navPos];
      if (cur) await focusClash(cur.set.pairKey, cur.c.key); // re-paint in the new mode
      return;
    }
    if (e.target.closest("[data-raise]")) {
      const cur = navRows[navPos];
      if (!cur) return;
      const { set, c } = cur;
      const { a, b } = splitPairKey(set.pairKey);
      const models = window.__cooModels?.list?.() || [];
      const tagOf = (fn) => models.find((m) => m.fileName === fn)?.tag || "";
      const side = (fn, el) => `${tagOf(fn) ? "[" + tagOf(fn) + "] " : ""}${el.name || el.type || el.cls || "element"}`;
      const title = `Clash #${c.num || "?"}: ${side(a, c.a)} × ${side(b, c.b)}`;
      const description =
        `Depth ${Math.round((c.depth || 0) * 1000)} mm, priority ${priorityOf(c.depth)}.\n` +
        `A: ${c.a.cls || ""} ${c.a.name || ""} ${c.a.guid ? "(" + c.a.guid + ")" : ""}\n` +
        `B: ${c.b.cls || ""} ${c.b.name || ""} ${c.b.guid ? "(" + c.b.guid + ")" : ""}\n` +
        `Models: ${a} × ${b}`;
      let center = null;
      if (Array.isArray(c.center)) {
        // center is in the run's A-side data space: lift into the scene
        const w = pointToWorld(sideARec(set), c.center[0], c.center[1], c.center[2]);
        center = { x: w[0], y: w[1], z: w[2] };
      }
      window.dispatchEvent(new CustomEvent("coo-bcf-new-from-clash", {
        detail: { title, description, marker: center, clash: { pairKey: set.pairKey, clashKey: c.key, engine: set.engine || null } },
      }));
      return;
    }
    if (e.target.closest("[data-overview]")) {
      if (window.__clsOverviewActive?.()) {
        await clearClashPaint();
        renderOverviewUi();
        setLabelMsg("");
      } else {
        await enterOverview();
      }
      return;
    }
    const ovs = e.target.closest("[data-ovstyle]");
    if (ovs) {
      setClsOverviewStyle(ovs.dataset.ovstyle);
      renderOverviewUi();
      if (window.__clsOverviewActive?.()) await window.__clsRepaintAll();
      return;
    }
    if (e.target.closest("[data-prev]")) { await goTo(navPos - 1); return; }
    if (e.target.closest("[data-next]")) { await goTo(navPos + 1); return; }
    if (e.target.closest("[data-accept]")) {
      if (applyDockSeeOnly()) return;
      const cur = navRows[navPos];
      if (cur) {
        store.setStatus(cur.set.pairKey, cur.c.key, "Accepted");
        renderNdList();
        refreshLabel();
        // if the dock filter dropped the accepted row, navRows[navPos] is
        // now a DIFFERENT clash: the list already shows it, so move the
        // camera and paint there too instead of lingering on the old one
        const now = navRows[navPos];
        if (now && (now.set.pairKey !== cur.set.pairKey || now.c.key !== cur.c.key)) {
          await goTo(navPos);
        }
      }
      return;
    }
    const ndBtn = e.target.closest("[data-ndmfilter-btn]");
    if (ndBtn) {
      const which = ndBtn.dataset.ndmfilterBtn;
      const other = which === "a" ? "b" : "a";
      $$(`[data-ndmfilter-pop='${other}']`)?.classList.add("hidden");
      $$(`[data-ndmfilter-pop='${which}']`).classList.toggle("hidden");
      return;
    }
    if (e.target.closest("[data-ndmfilter-clear]")) {
      navFilter.modelsB.clear();
      renderNdModelFilter();
      onNdFilter();
      return;
    }
    if (e.target.closest("[data-nd-more]")) { navLimit += 100; renderNdList(); refreshLabel(); return; }
    const gh = e.target.closest("[data-ndgh]");
    if (gh) {
      const k = gh.dataset.ndgh;
      navCollapsed.has(k) ? navCollapsed.delete(k) : navCollapsed.add(k);
      renderNdList();
      return;
    }
    const rowBtn = e.target.closest("[data-nd-idx]");
    if (rowBtn) { await goTo(Number(rowBtn.dataset.ndIdx)); return; }
  });

  // group/status/model selects (change event, not click)
  dock.addEventListener("change", async (e) => {
    if (e.target.closest("[data-ctxradius]")) {
      setClsContextRadius($$("[data-ctxradius]").value);
      const cur = navRows[navPos];
      if (cur && getClsViewMode() !== "ghost") await focusClash(cur.set.pairKey, cur.c.key);
      return;
    }
    if (e.target.closest("[data-ndgroup]")) {
      navFilter.group = $$("[data-ndgroup]").value;
      navLimit = 100;
      navCollapsed.clear();
      renderNdList();
      refreshLabel();
      return;
    }
    if (e.target.closest("[data-ndstatus]")) {
      navFilter.status = $$("[data-ndstatus]").value || "";
      onNdFilter();
      return;
    }
    const mfa = e.target.closest("[data-ndmfilter-a]");
    if (mfa) {
      const names = $$("[data-ndmfilter-pop='a']").__names || [];
      navFilter.modelA = mfa.dataset.ndmfilterA === "" ? "" : (names[Number(mfa.dataset.ndmfilterA)] || "");
      renderNdModelFilter();
      onNdFilter();
      return;
    }
    const mfb = e.target.closest("[data-ndmfilter-b]");
    if (mfb) {
      const names = $$("[data-ndmfilter-pop='b']").__names || [];
      const name = names[Number(mfb.dataset.ndmfilterB)];
      if (name) {
        mfb.checked ? navFilter.modelsB.add(name) : navFilter.modelsB.delete(name);
        renderNdModelFilter();
        onNdFilter();
      }
    }
  });
  // close the model pop on outside clicks (mirror of the section behavior)
  document.addEventListener("click", (e) => {
    if (e.target.closest("[data-theme-toggle], #theme-toggle")) return;
    if (!e.target.closest("[data-ndmfilter-pop]") && !e.target.closest("[data-ndmfilter-btn]"))
      dock.querySelectorAll("[data-ndmfilter-pop]").forEach((p) => p.classList.add("hidden"));
  });

  applyDockSeeOnly();
  window.addEventListener("coo-project-changed", applyDockSeeOnly);
  window.addEventListener("coo-models-changed", applyDockSeeOnly);

  // section changed the shared filters: mirror them here (only when open)
  window.addEventListener("cls-filter-sync", (e) => {
    if (e.detail?.source === "dock") return;
    dd.clsa?.refresh?.(); dd.clsb?.refresh?.(); dd.prio?.refresh?.();
    renderNdFilters();
    if (dock.classList.contains("closed")) return;
    navLimit = 100;
    renderNdList();
    refreshLabel();
  });

  const syncReviewBtn = () => {
    const b = document.getElementById("cls-btn-review");
    if (b) b.toggleAttribute("active", !dock.classList.contains("closed"));
  };
  const closeDockForSlot = () => {
    // close callback for the shared left-dock slot (Settings / Model
    // position / Clash review: one at a time)
    if (dock.classList.contains("closed")) return;
    dock.classList.add("closed");
    syncReviewBtn();
  };
  const openDock = () => {
    window.__leftDock?.claim?.("clash", closeDockForSlot);
    dock.classList.remove("closed");
    renderNdFilters();
    dd.clsa?.refresh?.(); dd.clsb?.refresh?.(); dd.prio?.refresh?.();
    navLimit = 100;
    renderNdList();
    refreshLabel();
    renderOverviewUi();
    syncReviewBtn();
  };

  // toolbar toggle (Additional tools > Clash Review): open/close the dock
  // without going through the section. Opening lands on the current clash
  // or the first available one; the 3D paint follows via goTo.
  window.__clsToggleReview = async () => {
    if (!dock.classList.contains("closed")) {
      window.__leftDock?.release?.("clash");
      dock.classList.add("closed");
      syncReviewBtn();
      await clearClashPaint();
      return false;
    }
    document.getElementById("nav-viewer")?.click();
    openDock();
    if (navRows.length && navPos < 0) await goTo(0);
    else if (navRows.length) await goTo(navPos);
    return true;
  };

  // clicking a row in the SECTION list opens the dock at that clash
  window.addEventListener("cls-focus", async (e) => {
    const { pairKey, clashKey } = e.detail || {};
    if (!pairKey || !clashKey) return;
    document.getElementById("nav-viewer")?.click();
    openDock();
    const idx = navRows.findIndex(
      ({ set, c }) => set.pairKey === pairKey && c.key === clashKey,
    );
    await goTo(idx >= 0 ? idx : 0);
  });

  // overview: clicking a coloured element in 3D opens its clash
  window.addEventListener("qcp-selection", async (e) => {
    if (!window.__clsOverviewActive?.()) return;
    const ids = e.detail?.localIds || [];
    if (ids.length !== 1) return;
    const models = window.__cooModels?.list?.() || [];
    const active = models.find((m) => m.active);
    const rec = active && window.__cooModels.raw(active.id);
    if (!rec?.model) return;
    const hit = window.__clsOverviewClashAt?.(rec.model, ids[0]);
    if (!hit) return;
    const idx = navRows.findIndex(
      ({ set, c }) => set.pairKey === hit.pairKey && c.key === hit.clashKey,
    );
    if (idx >= 0) await goTo(idx);
  });

  // store changes refresh the dock if it is open
  window.addEventListener("cls-changed", () => {
    if (!dock.classList.contains("closed")) { renderNdList(); refreshLabel(); }
  });

  window.addEventListener("coo-models-changed", () => {
    _allIdsCache.clear();
    clearClashPaint();
  });

  // the dock belongs to the 3D viewer: hide it when the viewer is not active,
  // restore it (with paint) when the viewer returns
  const viewerSection = document.getElementById("viewer-3d-section");
  if (viewerSection && "MutationObserver" in window) {
    let wasOpen = false;
    const obs = new MutationObserver(() => {
      const visible =
        !viewerSection.classList.contains("hidden") &&
        viewerSection.style.display !== "none";
      if (!visible && !dock.classList.contains("closed")) {
        wasOpen = true;
        dock.classList.add("closed");
        syncReviewBtn();
      } else if (visible && wasOpen && _clsPaintState) {
        wasOpen = false;
        dock.classList.remove("closed");
        syncReviewBtn();
      }
    });
    obs.observe(viewerSection, { attributes: true, attributeFilter: ["class", "style"] });
  }
}
