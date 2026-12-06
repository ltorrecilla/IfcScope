// ============================================================
// coo-bcf-filters.js - issue filters shared by the board (hub + viewer)
// and the 3D dock (M4). No 3D engine: the hub bundle uses it.
// ------------------------------------------------------------
// Multi-select per field; values of one field combine with OR, fields
// combine with AND. Plus two toggles: "Open only", "Assigned to me".
//   fields: status, priority, assignee, creator, labels, type, stage, due
//   special values: "__none" (Unset / Unassigned / Unlabelled / No due date),
//                   "__me" (assignee / creator = the current user)
// createFilterStore(key): state remembered per key in the browser and
// shared live between components using the same key (board + dock).
// createFilterBar(host, { store, getTopics, ctx, compact }): the UI.
// ctx: { isClosed(tp), me: [aliases], now, personName(value) }
// ============================================================

import { BCF_STATUSES, BCF_PRIORITIES, BCF_TYPES, BCF_STAGES, t } from "./coo-bcf-shared.js";

export const BCF_FILTERS_BUILD = 2; // v2: viewer theme toggles preserve open filters
export const NONE = "__none";
export const ME = "__me";
const DAY = 86400000;
const DUE_ORDER = ["overdue", "week", "twoweeks", "later", NONE];

export const FILTER_FIELDS = [
  { id: "status", label: () => t("issStatus", "Status") },
  { id: "priority", label: () => t("issPriority", "Priority") },
  { id: "assignee", label: () => t("issFAssigned", "Assigned to") },
  { id: "creator", label: () => t("issFCreator", "Created by") },
  { id: "labels", label: () => t("issLabels", "Labels") },
  { id: "type", label: () => t("issType", "Type") },
  { id: "stage", label: () => t("issStage", "Stage") },
  { id: "due", label: () => t("issFDueField", "Due") },
];
const FIELD_IDS = FILTER_FIELDS.map((f) => f.id);

export function emptyFilters() {
  const f = { openOnly: false, mine: false };
  for (const id of FIELD_IDS) f[id] = [];
  return f;
}
export function normalizeFilters(f) {
  const out = emptyFilters();
  if (!f || typeof f !== "object") return out;
  for (const id of FIELD_IDS) if (Array.isArray(f[id])) out[id] = [...new Set(f[id].map(String))];
  out.openOnly = !!f.openOnly;
  out.mine = !!f.mine;
  return out;
}
export function activeCount(f) {
  let n = (f.openOnly ? 1 : 0) + (f.mine ? 1 : 0);
  for (const id of FIELD_IDS) n += (f[id] || []).length;
  return n;
}
export function dueBucketOf(tp, now) {
  if (!tp.dueDate) return NONE;
  const d = new Date(tp.dueDate).getTime() - (now || Date.now());
  if (!isFinite(d)) return NONE;
  if (d < 0) return "overdue";
  if (d < 7 * DAY) return "week";
  if (d < 14 * DAY) return "twoweeks";
  return "later";
}
function valuesOf(tp, field, ctx) {
  switch (field) {
    case "status": return [tp.status || NONE];
    case "priority": return [tp.priority || NONE];
    case "type": return [tp.type || NONE];
    case "stage": return [tp.stage || NONE];
    case "assignee": return [tp.assignedTo || NONE];
    case "creator": return [tp.creationAuthor || NONE];
    case "labels": { const l = [...(tp.labels || [])]; return l.length ? l : [NONE]; }
    // due dates speak about open work: a closed issue is in no due bucket
    case "due": return ctx.isClosed && ctx.isClosed(tp) ? ["__closed"] : [dueBucketOf(tp, ctx.now)];
    default: return [];
  }
}
const lc = (v) => String(v == null ? "" : v).trim().toLowerCase();
function isMe(v, ctx) {
  if (!v || v === NONE) return false;
  const x = lc(v);
  return (ctx.me || []).some((m) => m && lc(m) === x);
}
export function matchesFilters(tp, f, ctx, skipField) {
  if (f.openOnly && ctx.isClosed && ctx.isClosed(tp)) return false;
  if (f.mine && !isMe(tp.assignedTo, ctx)) return false;
  for (const id of FIELD_IDS) {
    if (id === skipField) continue;
    const sel = f[id];
    if (!sel || !sel.length) continue;
    const vals = valuesOf(tp, id, ctx);
    const hit = sel.some((s) => (s === ME ? vals.some((v) => isMe(v, ctx)) : vals.includes(s)));
    if (!hit) return false;
  }
  return true;
}

function noneLabel(field) {
  if (field === "assignee") return t("issUnassigned", "Unassigned");
  if (field === "labels") return t("issUnlabelled", "Unlabelled");
  if (field === "due") return t("issDueNone", "No due date");
  if (field === "creator") return t("issFUnknown", "Unknown");
  return t("issUnset", "Unset");
}
export function valueLabel(field, v, ctx) {
  if (v === NONE) return noneLabel(field);
  if (v === ME) return t("issFMe", "Me");
  if (field === "due") return ({ overdue: t("issCardOverdue", "Overdue"), week: t("issDueWeekShort", "This week"), twoweeks: t("issDue2WeeksShort", "2 weeks"), later: t("issDueLater", "Later") })[v] || v;
  if ((field === "assignee" || field === "creator") && typeof ctx.personName === "function") return ctx.personName(v) || v;
  return v;
}
/* faceted options: counted over the issues matching every OTHER field;
 * selected values stay listed even when nothing matches them now */
export function filterOptions(topics, field, f, ctx) {
  const base = topics.filter((tp) => matchesFilters(tp, f, ctx, field));
  const counts = new Map();
  for (const tp of base) for (const v of new Set(valuesOf(tp, field, ctx))) if (v !== "__closed") counts.set(v, (counts.get(v) || 0) + 1);
  for (const v of f[field] || []) if (!counts.has(v) && v !== ME) counts.set(v, 0);
  const fixed = { status: BCF_STATUSES, priority: [...BCF_PRIORITIES].reverse(), type: BCF_TYPES, stage: BCF_STAGES, due: DUE_ORDER }[field];
  let keys = [...counts.keys()];
  if (fixed) keys.sort((a, b) => ((fixed.indexOf(a) + 1 || 999) - (fixed.indexOf(b) + 1 || 999)) || String(a).localeCompare(String(b)));
  else keys.sort((a, b) => (a === NONE) - (b === NONE) || String(valueLabel(field, a, ctx)).localeCompare(String(valueLabel(field, b, ctx)), undefined, { numeric: true }));
  if (keys.includes(NONE)) keys = keys.filter((k) => k !== NONE).concat([NONE]);
  const out = keys.map((v) => ({ value: v, label: valueLabel(field, v, ctx), count: counts.get(v) || 0 }));
  if (field === "assignee" || field === "creator") {
    const mine = base.filter((tp) => valuesOf(tp, field, ctx).some((v) => isMe(v, ctx))).length;
    if ((ctx.me || []).length) out.unshift({ value: ME, label: t("issFMe", "Me"), count: mine });
  }
  return out;
}
export function filterChips(f, ctx) {
  const out = [];
  if (f.openOnly) out.push({ field: "openOnly", value: "1", text: t("issFOpenOnly", "Open only") });
  if (f.mine) out.push({ field: "mine", value: "1", text: t("issFMine", "Assigned to me") });
  for (const fd of FILTER_FIELDS) for (const v of f[fd.id] || []) out.push({ field: fd.id, value: v, text: fd.label() + ": " + valueLabel(fd.id, v, ctx) });
  return out;
}

// ---------------- state ----------------
export function createFilterStore(key, win) {
  win = win || (typeof window !== "undefined" ? window : null);
  const K = "liteaeco_issue_filters_" + (key || "default");
  let state = emptyFilters();
  try { state = normalizeFilters(JSON.parse(win.localStorage.getItem(K) || "null")); } catch { /* private mode / bad json */ }
  const subs = new Set();
  const publish = () => {
    try { win.localStorage.setItem(K, JSON.stringify(state)); } catch { /* private mode */ }
    for (const fn of subs) { try { fn(state); } catch (e) { console.warn("[bcf-filters] listener failed", e); } }
    try { win.dispatchEvent(new win.CustomEvent("coo-bcf-filters-changed", { detail: { key: K } })); } catch { /* no DOM */ }
  };
  // other components (other store objects) with the same key
  if (win && win.addEventListener) win.addEventListener("coo-bcf-filters-changed", (e) => {
    if (!e.detail || e.detail.key !== K) return;
    try { const next = normalizeFilters(JSON.parse(win.localStorage.getItem(K) || "null")); if (JSON.stringify(next) !== JSON.stringify(state)) { state = next; for (const fn of subs) fn(state); } } catch { /* ignore */ }
  });
  const store = {
    key: K,
    get: () => state,
    set(next) { state = normalizeFilters(next); publish(); },
    toggle(field, value, on) {
      const next = normalizeFilters(state);
      if (field === "openOnly" || field === "mine") next[field] = on === undefined ? !next[field] : !!on;
      else if (FIELD_IDS.includes(field)) {
        const has = next[field].includes(value);
        const want = on === undefined ? !has : !!on;
        next[field] = want ? (has ? next[field] : next[field].concat([value])) : next[field].filter((v) => v !== value);
      }
      state = next;
      publish();
    },
    clear() { state = emptyFilters(); publish(); },
    subscribe(fn) { subs.add(fn); return () => subs.delete(fn); },
  };
  return store;
}

// ---------------- UI ----------------
const escH = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
/* host receives the bar. compact (dock): one "Filters" button with every
 * field in one popover; otherwise one button + popover per field. */
export function createFilterBar(host, { store, getTopics, ctx, compact = false }) {
  let openPop = null;          // field id (or "__all") whose popover is open
  const ctxNow = () => Object.assign({ now: Date.now() }, typeof ctx === "function" ? ctx() : ctx);
  const btnCls = (on) => `inline-flex items-center gap-1 px-2 py-1 rounded border text-[11px] font-semibold whitespace-nowrap ${on ? "border-blue-300 bg-blue-50 text-blue-700" : "border-slate-200 bg-white text-slate-600 hover:border-slate-400"}`;
  function optionsHtml(field, f, c) {
    const opts = filterOptions(getTopics(), field, f, c);
    if (!opts.length) return `<p class="px-2 py-1 text-[11px] text-slate-400 italic">${escH(t("issFNoValues", "No values"))}</p>`;
    return opts.map((o) => `<label class="flex items-center gap-2 px-1.5 py-0.5 rounded hover:bg-slate-50 cursor-pointer ${o.count || (f[field] || []).includes(o.value) ? "" : "opacity-50"}">
        <input type="checkbox" data-fv-field="${escH(field)}" data-fv-value="${escH(o.value)}" ${(f[field] || []).includes(o.value) ? "checked" : ""} class="accent-blue-600 shrink-0">
        <span class="flex-1 truncate text-[11px]">${escH(o.label)}</span>
        <span class="text-[10px] text-slate-400 tabular-nums">${o.count}</span></label>`).join("");
  }
  function render() {
    const f = store.get();
    const c = ctxNow();
    const toggles = `
      <button type="button" data-fv-toggle="openOnly" class="${btnCls(f.openOnly)}">${escH(t("issFOpenOnly", "Open only"))}</button>
      ${(c.me || []).length ? `<button type="button" data-fv-toggle="mine" class="${btnCls(f.mine)}">${escH(t("issFMine", "Assigned to me"))}</button>` : ""}`;
    if (compact) {
      const n = activeCount(f);
      host.innerHTML = `<div class="relative flex items-center gap-1 flex-wrap">
        <button type="button" data-fv-open="__all" class="${btnCls(n > 0)}">${escH(t("issFilters", "Filters"))}${n ? ` <span data-fv-badge class="px-1 rounded-full bg-blue-600 text-white text-[9px]">${n}</span>` : ""} <span class="text-slate-400">▾</span></button>
        ${toggles}
        ${n ? `<button type="button" data-fv-clear class="text-[11px] text-slate-500 underline">${escH(t("issClearAll", "clear all"))}</button>` : ""}
        <div data-fv-pop="__all" class="${openPop === "__all" ? "" : "hidden "}absolute z-40 left-0 top-full mt-1 w-72 max-h-[60vh] overflow-y-auto bg-white border border-slate-200 rounded shadow-lg p-2 space-y-2">
          ${FILTER_FIELDS.map((fd) => `<div><p class="px-1 text-[10px] font-bold uppercase text-slate-500">${escH(fd.label())}</p>${optionsHtml(fd.id, f, c)}</div>`).join("")}
        </div></div>`;
      return;
    }
    host.innerHTML = `<div class="flex items-center gap-1 flex-wrap">
      ${FILTER_FIELDS.map((fd) => {
        const n = (f[fd.id] || []).length;
        return `<div class="relative">
          <button type="button" data-fv-open="${fd.id}" class="${btnCls(n > 0)}">${escH(fd.label())}${n ? ` <span class="px-1 rounded-full bg-blue-600 text-white text-[9px]">${n}</span>` : ""} <span class="text-slate-400">▾</span></button>
          <div data-fv-pop="${fd.id}" class="${openPop === fd.id ? "" : "hidden "}absolute z-40 left-0 top-full mt-1 w-60 max-h-72 overflow-y-auto bg-white border border-slate-200 rounded shadow-lg p-1.5">${optionsHtml(fd.id, f, c)}</div>
        </div>`;
      }).join("")}
      <span class="mx-1 h-4 border-l border-slate-200"></span>
      ${toggles}
    </div>`;
  }
  host.addEventListener("click", (e) => {
    const op = e.target.closest("[data-fv-open]");
    if (op) { e.stopPropagation(); openPop = openPop === op.dataset.fvOpen ? null : op.dataset.fvOpen; render(); return; }
    const tg = e.target.closest("[data-fv-toggle]");
    if (tg) { store.toggle(tg.dataset.fvToggle); return; }
    if (e.target.closest("[data-fv-clear]")) { store.clear(); return; }
    if (e.target.closest("[data-fv-pop]")) e.stopPropagation();   // clicks inside a popover keep it open
  });
  host.addEventListener("change", (e) => {
    const cb = e.target.closest("[data-fv-field]");
    if (cb) store.toggle(cb.dataset.fvField, cb.dataset.fvValue, cb.checked);
  });
  const doc = host.ownerDocument;
  doc.addEventListener("click", (e) => {
    if (doc.documentElement.classList.contains("ifc-viewer-app") && e.target.closest("[data-theme-toggle], #theme-toggle")) return;
    if (openPop && !host.contains(e.target)) { openPop = null; render(); }
  });
  doc.addEventListener("keydown", (e) => { if (e.key === "Escape" && openPop) { openPop = null; render(); } });
  store.subscribe(() => render());
  render();
  return { render, close: () => { openPop = null; render(); } };
}
