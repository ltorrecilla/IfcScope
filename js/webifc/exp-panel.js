// ============================================================
// exp-panel.js — 3D Export dialog (GLB / OBJ / STL / IFC)
// ============================================================
// Single-screen modal. Left: what (models, scope, storeys, classes).
// Right: how (format, split, grouping, axes, units, colours, naming).
// Footer: live estimate, filename preview, progress, Cancel / Export.
//
// IFC tab: a subset of the ORIGINAL IFC (ifc-extract.js), one file per
// model. Right column swaps to content options + destination (project
// folder in CDE mode). Blocked, with the reason in the footer, when a
// model has no IFC source (.frag) or "Visible only" covers a non-active
// model (the viewer tracks visibility for the active model only).
//
// Wiring: main.js sets window.__openExportPanel = openExportPanel (done by
// this module on import). The toolbar button calls it.
// Styling follows the DXF wizard vocabulary (.dxf-*) under an .exp-* prefix.
// ============================================================

import { listModels, listStoreys, listClasses, resolveScope } from "./exp-collect.js";
import { runExport } from "./exp-engine.js";
import { FORMATS } from "./exp-writers.js";
import { runIfcExport, ifcExportName } from "./ifc-extract.js";

export const EXP_PANEL_BUILD = 4; // 4: scoped export theme; 3: IFC tab (subset of the original IFC)

// tabs: the mesh writers + the IFC subset (not a mesh writer)
const TABS = {
  ...FORMATS,
  ifc: { ext: "ifc", mime: "application/x-step", label: "IFC", colors: false, groups: false, ifc: true },
};
const fmt = () => TABS[S.opts.format] || TABS.glb;

const LS_KEY = "exp.v1";
const DEFAULTS = {
  format: "glb", splitStorey: false, grouping: "class", axes: "y-up", units: "m",
  colors: true, naming: "class_name",
  // IFC tab
  ifcProps: true, ifcMaterials: true, ifcTypes: true, ifcHosts: false, ifcKeepGuids: true,
  ifcDest: "download",
};

const S = {
  open: false, el: null,
  models: [], modelIds: [],
  scope: "all",
  storeys: [], storeyKeys: [], storeysLoaded: false, storeysOpen: false,
  classes: [], classKeys: null, classesLoaded: false, classesOpen: false,
  opts: { ...DEFAULTS },
  estimate: null, estimating: false,
  running: false, token: null, progress: null,
};

// ─── persistence ────────────────────────────────────────────────────────────
function loadOpts() {
  try {
    const o = { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(LS_KEY) || "{}")) };
    if (!TABS[o.format]) o.format = DEFAULTS.format;
    return o;
  } catch { return { ...DEFAULTS }; }
}
function saveOpts() {
  try { localStorage.setItem(LS_KEY, JSON.stringify(S.opts)); } catch { /* private mode */ }
}

// ─── open / close ───────────────────────────────────────────────────────────
export async function openExportPanel() {
  S.models = listModels();
  if (!S.models.length) return;
  S.modelIds = S.models.filter((m) => m.visible).map((m) => m.id);
  if (!S.modelIds.length) S.modelIds = [S.models[0].id];
  S.opts = loadOpts();
  const sel = window.__cooModels?.selectedIds?.(S.models.find((m) => m.active)?.id) || [];
  S.scope = sel.length ? "selection" : "all";
  S.storeysLoaded = S.classesLoaded = false;
  S.storeyKeys = []; S.classKeys = null;
  S.storeysOpen = S.classesOpen = false;
  S.estimate = null; S.progress = null; S.running = false;
  ensureDom();
  S.el.classList.remove("closed");
  S.open = true;
  render();
  refreshEstimate();
}
export function closeExportPanel() {
  if (S.running) return;
  S.open = false;
  S.el?.classList.add("closed");
}

// ─── DOM ────────────────────────────────────────────────────────────────────
function ensureDom() {
  if (S.el) return;
  injectCss();
  const el = document.createElement("div");
  el.className = "exp-modal closed";
  el.innerHTML = `
    <div class="exp-dialog" role="dialog" aria-label="Export" data-i18n-aria="expTitle">
      <div class="exp-header">
        <div class="exp-title" data-i18n="expTitle">Export</div>
        <button class="exp-close" data-close aria-label="Close" data-i18n-aria="expClose">&times;</button>
      </div>
      <div class="exp-body" data-body></div>
      <div class="exp-footer" data-footer></div>
    </div>`;
  document.body.appendChild(el);
  // closes ONLY with its close button: a click beside the dialog or Esc
  // used to drop a half-set export
  el.addEventListener("click", (e) => { if (e.target.closest("[data-close]")) closeExportPanel(); });
  el.addEventListener("change", onChange);
  el.addEventListener("click", onClick);
  S.el = el;
}
const $ = (sel) => S.el.querySelector(sel);
// i18n: window.t (common.js) with the English text as fallback
const tt = (k, fb, v) =>
  typeof window !== "undefined" && typeof window.t === "function"
    ? window.t(k, fb, v)
    : v ? String(fb).replace(/\{(\w+)\}/g, (m, x) => (v[x] != null ? String(v[x]) : m)) : fb;
// language switch: redraw an open panel (header follows data-i18n)
if (typeof document !== "undefined") document.addEventListener("languageLoaded", () => { if (S.open && S.el) render(); });
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// ─── render ─────────────────────────────────────────────────────────────────
function render() {
  if (!S.open) return;
  $("[data-body]").innerHTML = `
    <div class="exp-col">${renderModels()}${renderScope()}${renderStoreys()}${renderClasses()}</div>
    <div class="exp-col">${renderFormat()}${fmt().ifc ? renderIfcOptions() : renderOptions()}</div>`;
  renderFooter();
}

function renderModels() {
  if (S.models.length < 2) return "";
  return `
  <div class="exp-section">
    <div class="exp-section-title">${esc(tt("expModels", "Models"))}</div>
    ${S.models.map((m) => `
      <label class="exp-check exp-row">
        <input type="checkbox" data-model="${esc(m.id)}" ${S.modelIds.includes(m.id) ? "checked" : ""}>
        ${m.tag ? `<span class="exp-tag">${esc(m.tag)}</span>` : ""}
        <span class="exp-ellipsis" title="${esc(m.fileName)}">${esc(m.fileName)}</span>
        ${m.active ? `<span class="exp-muted">${esc(tt("expActive", "active"))}</span>` : ""}
      </label>`).join("")}
  </div>`;
}

function renderScope() {
  const active = S.models.find((m) => m.active);
  const sel = window.__cooModels?.selectedIds?.(active?.id) || [];
  const radio = (v, label, hint = "", dis = false) => `
    <label class="exp-check exp-row ${dis ? "exp-disabled" : ""}">
      <input type="radio" name="exp-scope" value="${v}" ${S.scope === v ? "checked" : ""} ${dis ? "disabled" : ""}>
      <span>${label}</span>${hint ? `<span class="exp-muted">${hint}</span>` : ""}
    </label>`;
  return `
  <div class="exp-section">
    <div class="exp-section-title">${esc(tt("expScope", "Scope"))}</div>
    ${radio("all", esc(tt("expWholeModel", "Whole model")))}
    ${radio("visible", esc(tt("expVisibleOnly", "Visible only")), esc(tt("expVisibleHint", "isolate · filters · hidden")))}
    ${radio("selection", esc(tt("expSelection", "Current selection")), esc(sel.length ? tt("expNElements", "{n} element(s)", { n: sel.length }) : tt("expNothingSelected", "nothing selected")), !sel.length)}
    ${radio("storeys", esc(tt("expStoreys", "Storeys…")), S.scope === "storeys" && S.storeyKeys.length ? esc(tt("expNPicked", "{n} picked", { n: S.storeyKeys.length })) : "")}
  </div>`;
}

function renderStoreys() {
  if (S.scope !== "storeys") return "";
  if (!S.storeysLoaded) { loadStoreys(); return `<div class="exp-section exp-muted">${esc(tt("expLoadingStoreys", "Loading storeys…"))}</div>`; }
  if (!S.storeys.length) return `<div class="exp-section exp-muted">${esc(tt("expNoStoreys", "No IfcBuildingStorey found."))}</div>`;
  const multi = S.modelIds.length > 1;
  return `
  <div class="exp-section exp-sub">
    <div class="exp-tools">
      <span class="exp-muted">${esc(tt("expNStoreys", "{n} storeys", { n: S.storeys.length }))}</span>
      <span><a href="#" data-storeys="all">${esc(tt("expAll", "All"))}</a> · <a href="#" data-storeys="none">${esc(tt("expNone", "None"))}</a></span>
    </div>
    <div class="exp-list">
    ${S.storeys.map((s) => `
      <label class="exp-check exp-row">
        <input type="checkbox" data-storey="${esc(s.key)}" ${S.storeyKeys.includes(s.key) ? "checked" : ""}>
        <span class="exp-ellipsis">${esc(s.name)}</span>
        <span class="exp-muted">${s.elevation != null ? `${s.elevation.toFixed(2)} m` : ""}${multi ? ` · ${s.models.length}/${S.modelIds.length}` : ""} · ${s.count}</span>
      </label>`).join("")}
    </div>
  </div>`;
}

function renderClasses() {
  const n = S.classKeys ? tt("expNofM", "{n} of {total}", { n: S.classKeys.length, total: S.classes.length }) : tt("expAllLc", "all");
  const head = `
  <div class="exp-section">
    <div class="exp-collapse" data-toggle="classes">
      <span class="exp-caret">${S.classesOpen ? "▾" : "▸"}</span>
      <span class="exp-section-title">${esc(tt("expClasses", "Classes"))}</span>
      <span class="exp-muted">${esc(n)}</span>
    </div>`;
  if (!S.classesOpen) return head + `</div>`;
  if (!S.classesLoaded) { loadClasses(); return head + `<div class="exp-muted exp-sub">${esc(tt("expLoading", "Loading…"))}</div></div>`; }
  const on = (c) => (S.classKeys ? S.classKeys.includes(c.ifcClass) : c.defaultOn);
  return head + `
    <div class="exp-tools exp-sub">
      <span></span>
      <span><a href="#" data-classes="all">${esc(tt("expAll", "All"))}</a> · <a href="#" data-classes="none">${esc(tt("expNone", "None"))}</a> · <a href="#" data-classes="default">${esc(tt("expDefault", "Default"))}</a></span>
    </div>
    <div class="exp-list exp-sub">
    ${S.classes.map((c) => `
      <label class="exp-check exp-row">
        <input type="checkbox" data-class="${esc(c.ifcClass)}" ${on(c) ? "checked" : ""}>
        <span class="exp-ellipsis">${esc(c.ifcClass)}</span>
        <span class="exp-muted">${c.count}</span>
      </label>`).join("")}
    </div>
  </div>`;
}

function renderFormat() {
  return `
  <div class="exp-section">
    <div class="exp-section-title">${esc(tt("expFormat", "Format"))}</div>
    <div class="exp-tabs">
      ${Object.entries(TABS).map(([k, f]) => `
        <button class="exp-tab ${S.opts.format === k ? "active" : ""}" data-format="${k}">${f.label}</button>`).join("")}
    </div>
    <div class="exp-hint">${esc({
      glb: tt("expHintGlb", "Compact binary glTF. Colours, transparency, named groups. Blender, Unity, Unreal, web viewers."),
      obj: tt("expHintObj", "Text mesh + .mtl colours. Named groups. Universally readable, larger files."),
      stl: tt("expHintStl", "Triangles only. No colours, no names. CAD / printing / mesh tools."),
      ifc: tt("expHintIfc", "Subset of the original IFC. Placement, properties, types and materials kept. One file per model."),
    }[S.opts.format] || "")}</div>
  </div>`;
}

function renderOptions() {
  const f = fmt();
  const sel = (key, label, items, dis = false) => `
    <label class="exp-field ${dis ? "exp-disabled" : ""}">
      <span>${label}</span>
      <select data-opt="${key}" ${dis ? "disabled" : ""}>
        ${items.map(([v, l]) => `<option value="${v}" ${String(S.opts[key]) === v ? "selected" : ""}>${l}</option>`).join("")}
      </select>
    </label>`;
  const storeySplit = S.scope === "storeys" ? `
    <label class="exp-check exp-row">
      <input type="checkbox" data-opt="splitStorey" ${S.opts.splitStorey ? "checked" : ""}>
      <span>${esc(tt("expSplitStorey", "One file per storey"))}</span>
    </label>` : "";
  return `
  <div class="exp-section">
    <div class="exp-section-title">${esc(tt("expOptions", "Options"))}</div>
    ${storeySplit}
    ${sel("grouping", esc(tt("expGrouping", "Grouping")), [["class", esc(tt("expPerClass", "Per class"))], ["element", esc(tt("expPerElement", "Per element"))], ["storey", esc(tt("expPerStorey", "Per storey"))], ["none", esc(tt("expNone", "None"))]], !f.groups)}
    ${sel("naming", esc(tt("expNaming", "Element names")), [["class_name", esc(tt("expClassName", "Class + Name"))], ["name", esc(tt("expName", "Name"))], ["guid", "GUID"]], !f.groups || S.opts.grouping !== "element")}
    ${sel("axes", esc(tt("expAxes", "Axes")), [["y-up", esc(tt("expYUp", "Y-up (viewer)"))], ["z-up", esc(tt("expZUp", "Z-up (IFC / CAD)"))]])}
    ${sel("units", esc(tt("expUnits", "Units")), [["m", esc(tt("expMetres", "metres"))], ["mm", esc(tt("expMillimetres", "millimetres"))]])}
    <label class="exp-check exp-row ${f.colors ? "" : "exp-disabled"}">
      <input type="checkbox" data-opt="colors" ${S.opts.colors && f.colors ? "checked" : ""} ${f.colors ? "" : "disabled"}>
      <span>${esc(tt("expColours", "Colours"))}</span>${f.colors ? "" : `<span class="exp-muted">${esc(tt("expNoStlColours", "not supported by STL"))}</span>`}
    </label>
  </div>`;
}

// ─── IFC tab ────────────────────────────────────────────────────────────────
// Destination actually used: project folder only in CDE mode with write access
function ifcDest() {
  const ctx = window.__cdeCtx;
  if (!ctx || ctx.readOnly) return "download";
  return S.opts.ifcDest === "project" ? "project" : "download";
}

function renderIfcOptions() {
  const chk = (key, label, hint = "") => `
    <label class="exp-check exp-row">
      <input type="checkbox" data-opt="${key}" ${S.opts[key] ? "checked" : ""}>
      <span>${label}</span>${hint ? `<span class="exp-muted">${hint}</span>` : ""}
    </label>`;
  const ctx = window.__cdeCtx;
  let dest = "";
  if (ctx) {
    const ro = !!ctx.readOnly;
    const radio = (v, label, hint = "", dis = false) => `
      <label class="exp-check exp-row ${dis ? "exp-disabled" : ""}">
        <input type="radio" name="exp-ifc-dest" value="${v}" ${ifcDest() === v ? "checked" : ""} ${dis ? "disabled" : ""}>
        <span>${label}</span>${hint ? `<span class="exp-muted">${hint}</span>` : ""}
      </label>`;
    dest = `
  <div class="exp-section">
    <div class="exp-section-title">${esc(tt("expDestination", "Destination"))}</div>
    ${radio("download", esc(tt("expDownload", "Download")))}
    ${radio("project", esc(tt("expProjectFolder", "Project folder")), esc(ro ? tt("expViewOnly", "view-only access") : tt("expNextToSource", "next to the source model")), ro)}
  </div>`;
  }
  return `
  <div class="exp-section">
    <div class="exp-section-title">${esc(tt("expContent", "Content"))}</div>
    ${chk("ifcProps", esc(tt("expIfcProps", "Properties and quantities")))}
    ${chk("ifcMaterials", esc(tt("expIfcMaterials", "Materials")))}
    ${chk("ifcTypes", esc(tt("expIfcTypes", "Types")))}
    ${chk("ifcHosts", esc(tt("expIfcHosts", "Host elements")), esc(tt("expIfcHostsHint", "walls of doors / windows")))}
    ${chk("ifcKeepGuids", esc(tt("expIfcKeepGuids", "Keep original GlobalIds")))}
  </div>${dest}`;
}

// null = ok, else the reason the IFC export cannot run
function ifcBlock() {
  if (!fmt().ifc) return null;
  const chosen = S.models.filter((m) => S.modelIds.includes(m.id));
  const noSource = chosen.filter((m) => {
    const name = window.__cooModels?.raw?.(m.id)?.file?.name || m.fileName;
    return !/\.ifc$/i.test(name || "");
  });
  if (noSource.length) {
    return tt("expNoIfcSource", "No IFC source for {list} (loaded from .frag).", { list: noSource.map((m) => m.fileName).join(", ") });
  }
  if (S.scope === "visible" && chosen.some((m) => !m.active)) {
    return tt("expVisibleActiveOnly", "Visible only works on the active model. Untick the other models.");
  }
  return null;
}

function renderFooter() {
  const foot = $("[data-footer]");
  const e = S.estimate;
  const f = fmt();
  const first = S.models.find((m) => S.modelIds.includes(m.id));
  let fname = "";
  let nFiles = 0;
  if (f.ifc) {
    fname = first ? ifcExportName(first.fileName, cfg()) : "";
    if (e && e.models > 1) fname += " " + tt("expNMore", "+ {n} more", { n: e.models - 1 });
    nFiles = e ? e.models : 0;
  } else {
    const stemOf = (m) => m.fileName.replace(/\.(ifc|frag|ifczip)$/i, "");
    const storeyPart = S.scope === "storeys" && S.opts.splitStorey ? "_{storey}" : "";
    fname = first ? `${stemOf(first)}${storeyPart}_${dateTag()}.${f.ext}${S.opts.format === "obj" ? " + .mtl" : ""}` : "";
    nFiles = e ? e.models * (S.scope === "storeys" && S.opts.splitStorey ? Math.max(1, S.storeyKeys.length) : 1) : 0;
  }
  const block = ifcBlock();
  let left;
  if (S.progress) {
    left = `<div class="exp-progress"><div class="exp-bar" style="width:${S.progress.pct}%"></div></div>
            <div class="exp-muted exp-ellipsis" title="${esc(S.progress.text)}">${esc(S.progress.text)}</div>`;
  } else if (block) {
    left = `<div class="exp-warn">${esc(block)}</div>`;
  } else if (S.estimating || !e) {
    left = `<div class="exp-muted">${esc(tt("expCounting", "Counting…"))}</div>`;
  } else if (!e.elements) {
    left = `<div class="exp-warn">${esc(tt("expNothingMatches", "Nothing matches this scope."))}</div>`;
  } else {
    const dest = f.ifc && ifcDest() === "project" ? " · " + esc(tt("expProjectFolderLc", "project folder")) : "";
    left = `<div>${tt("expSummary", "<b>{m}</b> model(s) · <b>{e}</b> elements · {f} file(s)", { m: e.models, e: e.elements.toLocaleString(), f: nFiles })}${dest}</div>
            <div class="exp-muted exp-ellipsis" title="${esc(fname)}">${esc(fname)}</div>`;
  }
  const canRun = !S.running && !block && e && e.elements > 0 && !(S.scope === "storeys" && !S.storeyKeys.length);
  foot.innerHTML = `
    <div class="exp-foot-info">${left}</div>
    <div class="exp-nav">
      <button class="exp-btn exp-btn-secondary" data-action="${S.running ? "cancel" : "close"}">${esc(S.running ? tt("btnCancel", "Cancel") : tt("expClose", "Close"))}</button>
      <button class="exp-btn exp-btn-primary" data-action="export" ${canRun ? "" : "disabled"}>${esc(S.running ? tt("expExporting", "Exporting…") : tt("expTitle", "Export"))}</button>
    </div>`;
}

// ─── data loaders ───────────────────────────────────────────────────────────
async function loadStoreys() {
  S.storeys = await listStoreys(S.modelIds);
  S.storeysLoaded = true;
  if (S.open) render();
}
async function loadClasses() {
  S.classes = await listClasses(S.modelIds);
  S.classesLoaded = true;
  if (S.open) render();
}
let estTimer = null;
function refreshEstimate() {
  clearTimeout(estTimer);
  S.estimating = true;
  renderFooter();
  estTimer = setTimeout(async () => {
    try {
      const r = await resolveScope(cfg());
      const used = r.filter((x) => x.localIds.length);
      S.estimate = { models: used.length, elements: used.reduce((n, x) => n + x.localIds.length, 0) };
    } catch (err) {
      console.warn("[exp] estimate failed", err);
      S.estimate = { models: 0, elements: 0 };
    }
    S.estimating = false;
    if (S.open && !S.running) renderFooter();
  }, 120);
}

function cfg() {
  return {
    modelIds: S.modelIds,
    scope: S.scope,
    storeys: S.storeys.filter((s) => S.storeyKeys.includes(s.key)).map((s) => s.name),
    classes: S.classKeys,
    ...S.opts,
    colors: S.opts.colors && fmt().colors,
    ifcDest: ifcDest(),
  };
}
function dateTag() {
  const d = new Date(), p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

// ─── events ─────────────────────────────────────────────────────────────────
function onChange(e) {
  const t = e.target;
  if (t.dataset.model !== undefined) {
    S.modelIds = t.checked ? [...S.modelIds, t.dataset.model] : S.modelIds.filter((id) => id !== t.dataset.model);
    S.storeysLoaded = S.classesLoaded = false;
    S.storeyKeys = []; S.classKeys = null;
  } else if (t.name === "exp-scope") {
    S.scope = t.value;
  } else if (t.name === "exp-ifc-dest") {
    S.opts.ifcDest = t.value;
    saveOpts();
  } else if (t.dataset.storey !== undefined) {
    S.storeyKeys = t.checked ? [...S.storeyKeys, t.dataset.storey] : S.storeyKeys.filter((k) => k !== t.dataset.storey);
  } else if (t.dataset.class !== undefined) {
    const cur = S.classKeys || S.classes.filter((c) => c.defaultOn).map((c) => c.ifcClass);
    S.classKeys = t.checked ? [...new Set([...cur, t.dataset.class])] : cur.filter((c) => c !== t.dataset.class);
  } else if (t.dataset.opt) {
    const k = t.dataset.opt;
    S.opts[k] = t.type === "checkbox" ? t.checked : t.value;
    saveOpts();
  } else return;
  render();
  refreshEstimate();
}
function onClick(e) {
  const t = e.target.closest("[data-format],[data-toggle],[data-storeys],[data-classes],[data-action]");
  if (!t) return;
  if (t.dataset.format) {
    if (S.running) return;
    S.opts.format = t.dataset.format; saveOpts(); render(); refreshEstimate(); return;
  }
  if (t.dataset.toggle === "classes") { S.classesOpen = !S.classesOpen; render(); return; }
  if (t.dataset.storeys) {
    e.preventDefault();
    S.storeyKeys = t.dataset.storeys === "all" ? S.storeys.map((s) => s.key) : [];
    render(); refreshEstimate(); return;
  }
  if (t.dataset.classes) {
    e.preventDefault();
    const v = t.dataset.classes;
    S.classKeys = v === "all" ? S.classes.map((c) => c.ifcClass) : v === "none" ? [] : null;
    render(); refreshEstimate(); return;
  }
  if (t.dataset.action === "close") closeExportPanel();
  if (t.dataset.action === "cancel" && S.token) S.token.cancelled = true;
  if (t.dataset.action === "export") startExport();
}

async function startExport() {
  if (S.running || ifcBlock()) return;
  S.running = true;
  S.token = { cancelled: false };
  S.progress = { pct: 0, text: tt("expStarting", "Starting…") };
  renderFooter();
  const run = fmt().ifc ? runIfcExport : runExport;
  try {
    await run(cfg(), {
      token: S.token,
      onProgress: (pct, text) => { S.progress = { pct, text }; renderFooter(); },
    });
    // IFC results carry more to read (destination, warnings): keep longer
    const keepMs = fmt().ifc ? 8000 : 4000;
    setTimeout(() => { if (!S.running) { S.progress = null; if (S.open) renderFooter(); } }, keepMs);
  } catch (err) {
    console.error("[exp] export failed", err);
    S.progress = { pct: 0, text: err?.message || String(err) };
  } finally {
    S.running = false;
    S.token = null;
    renderFooter();
  }
}

// ─── CSS ────────────────────────────────────────────────────────────────────
function injectCss() {
  if (document.getElementById("exp-panel-css")) return;
  const st = document.createElement("style");
  st.id = "exp-panel-css";
  st.textContent = `
.exp-modal { position: fixed; inset: 0; background: rgba(15,23,42,0.45); display: flex; align-items: center; justify-content: center; z-index: 9000; font-family: 'Inter', system-ui, -apple-system, sans-serif; color: var(--export-text, #1e293b); }
.exp-modal.closed { display: none; }
.exp-dialog { width: 760px; max-width: 96vw; height: min(620px, 90vh); background: var(--export-surface, #fff); border-radius: 8px; box-shadow: 0 20px 60px rgba(0,0,0,0.3); display: flex; flex-direction: column; overflow: hidden; }
.exp-header { padding: 14px 18px; border-bottom: 1px solid var(--export-border, #e2e8f0); display: flex; justify-content: space-between; align-items: center; background: var(--export-subtle, #f8fafc); }
.exp-title { font-weight: 700; font-size: 14px; }
.exp-close { background: transparent; border: none; cursor: pointer; font-size: 24px; line-height: 1; color: var(--export-muted, #64748b); width: 28px; height: 28px; border-radius: 4px; }
.exp-close:hover { color: var(--export-text, #1e293b); background: var(--export-inset, #f1f5f9); }
.exp-body { flex: 1; min-height: 0; overflow-y: auto; align-content: start; padding: 18px; font-size: 13px; line-height: 1.5; display: grid; grid-template-columns: 1fr 1fr; gap: 24px; }
.exp-col { min-width: 0; }
.exp-section { margin-bottom: 14px; }
.exp-section-title { font-weight: 700; font-size: 13px; color: var(--export-text, #1e293b); margin-bottom: 4px; }
.exp-sub { margin-left: 22px; }
.exp-row { display: flex; align-items: center; gap: 8px; padding: 3px 0; min-width: 0; }
.exp-row > span:last-child.exp-muted { margin-left: auto; white-space: nowrap; }
.exp-check { cursor: pointer; font-size: 12px; user-select: none; }
.exp-check input { accent-color: var(--export-primary, #111827); cursor: pointer; flex: none; }
.exp-muted { color: var(--export-muted, #64748b); font-size: 11px; }
.exp-warn { color: var(--export-warning-text, #b45309); font-size: 12px; }
.exp-ellipsis { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.exp-disabled { opacity: 0.5; }
.exp-tag { font-size: 10px; font-weight: 700; padding: 1px 6px; border-radius: 10px; background: var(--export-inset, #e2e8f0); color: var(--export-secondary, #334155); flex: none; }
.exp-tools { display: flex; justify-content: space-between; align-items: center; font-size: 11px; margin: 4px 0; }
.exp-tools a { color: var(--export-link, #4f46e5); text-decoration: none; }
.exp-tools a:hover { text-decoration: underline; }
.exp-list { max-height: 220px; overflow-y: auto; border: 1px solid var(--export-border, #e2e8f0); border-radius: 6px; padding: 4px 8px; }
.exp-collapse { display: flex; align-items: center; gap: 6px; cursor: pointer; user-select: none; }
.exp-collapse .exp-section-title { margin: 0; }
.exp-caret { width: 12px; color: var(--export-muted, #64748b); font-size: 11px; }
.exp-tabs { display: flex; gap: 6px; margin: 4px 0 8px; }
.exp-tab { flex: 1; padding: 7px 0; font-size: 12px; font-weight: 600; border-radius: 4px; border: 1px solid var(--export-control-border, #cbd5e1); background: var(--export-surface, #fff); color: var(--export-secondary, #475569); cursor: pointer; }
.exp-tab:hover { background: var(--export-inset, #f1f5f9); }
.exp-tab.active { background: var(--export-primary, #4f46e5); border-color: var(--export-primary-hover, #4338ca); color: #fff; }
.exp-hint { font-size: 11px; color: var(--export-muted, #64748b); line-height: 1.4; }
.exp-field { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 4px 0; font-size: 12px; }
.exp-field select { padding: 5px 8px; border: 1px solid var(--export-control-border, #cbd5e1); border-radius: 4px; background: var(--export-surface, #fff); font-size: 12px; min-width: 160px; }
.exp-footer { display: flex; justify-content: space-between; align-items: center; gap: 16px; padding: 12px 18px; border-top: 1px solid var(--export-border, #e2e8f0); background: var(--export-subtle, #f8fafc); font-size: 12px; }
.exp-foot-info { flex: 1; min-width: 0; }
.exp-nav { display: flex; gap: 8px; flex: none; }
.exp-btn { padding: 7px 16px; font-size: 12px; font-weight: 600; border-radius: 4px; cursor: pointer; border: 1px solid transparent; }
.exp-btn-primary { background: var(--export-primary, #4f46e5); color: #fff; border-color: var(--export-primary-hover, #4338ca); }
.exp-btn-primary:hover:not(:disabled) { background: var(--export-primary-hover, #4338ca); }
.exp-btn-primary:disabled { background: var(--export-disabled, #cbd5e1); border-color: var(--export-control-border, #cbd5e1); cursor: not-allowed; }
.exp-btn-secondary { background: var(--export-surface, #fff); color: var(--export-secondary, #475569); border-color: var(--export-control-border, #cbd5e1); }
.exp-btn-secondary:hover { background: var(--export-inset, #f1f5f9); }
.exp-progress { height: 6px; background: var(--export-inset, #e2e8f0); border-radius: 3px; overflow: hidden; margin-bottom: 4px; }
.exp-bar { height: 100%; background: var(--export-primary, #4f46e5); transition: width 0.15s ease; }
@media (max-width: 640px) { .exp-body { grid-template-columns: 1fr; } }
`;
  document.head.appendChild(st);
}

if (typeof window !== "undefined") {
  window.__openExportPanel = openExportPanel;
  window.__closeExportPanel = closeExportPanel;
}
