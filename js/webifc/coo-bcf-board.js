// ============================================================
// coo-bcf-board.js — Issue Management: sidebar section (B3)
// ------------------------------------------------------------
// Renders the full-page issue board into a host element:
//   - dashboard: total / open / in-progress / closed / overdue
//     cards + cumulative created-vs-closed line chart (daily,
//     since the first CreationDate)
//   - toolbar: search, status filter, Import / Export .bcf
//   - table: title, status, description, assignee, created,
//     due (overdue red), "Open in 3D" per row
//
// Pure view layer over an issue core, re-rendered on its changes.
//   viewer: the 3D core (window.__cooBcf, "coo-bcf-changed"); "Open in 3D"
//           switches to the 3D view and dispatches "coo-bcf-open-topic"
//           for the dock (coo-bcf-panel.js)
//   hub:    the file core (js/hub/hub-bcf-core.js) passed as opts.core, with
//           opts.onOpen3d (link to the viewer) and opts.access
// Imports nothing that loads the 3D engine (the hub bundle uses it).
//
// opts: { core, access, onOpen3d(guid), title, onNew() -> guid | null, no3d, wide, top, scope, filterKey, me }
//   hubStyle: { icon, folder, hint }: the Project Hub look (section header
//             like the Coordination list, uppercase buttons with icons, flat panels)
//   filterKey: where the filters are remembered (the viewer shares its key with the dock)
//   me(): the current user's names (member id, name, mail) for "Me" / "Assigned to me"
//   scope: { options() -> [{id,label}], get(), set(id), test(topic), event? }
//          default: the viewer's (window.__cooBcfCde.scope, This federation / All)
//   top: px kept free above the issue panel; default = the page's top padding
//        (both pages reserve the fixed top navigation bar with pt-12)
//   wide: the hub's page width (max-w-7xl, the hub container gives the padding)
//   no3d: issues without a 3D model (meetings): no "Open in 3D" at all
//   onNew: shows a "New issue" button (hub); the returned topic opens in the drawer
//   access: { canWrite, localOnly(), publishLocal(), offerPublish() };
//           default window.__cooBcfCde (viewer project mode)
// ============================================================

import { BCF_STATUSES, t, fmt, createTopicQueries } from "./coo-bcf-shared.js";
import { createFilterStore, createFilterBar, matchesFilters, filterChips, NONE } from "./coo-bcf-filters.js";
import { createTopicDetail, esc, dnice, chipCls } from "./coo-bcf-detail.js";

export const COO_BUILD = 12; // v12: opts.hubStyle: the Project Hub design (section header, uppercase buttons with icons, flat panels); v11: v11: multi-select filters (status, priority, assigned to, created by, labels, type, stage, due, open only, mine) over cards, charts and table, shared with the dock; v10: v10: scope filter (viewer: This federation / All; hub: federation dropdown) over table, cards and charts; v9: running issue number: "No." column (sortable), panel title "Issue 42"; v8: "Open in 3D" inside the panel handled once (the detail owns it); v7: panel below the top bar
export const COO_BUILD_V6 = 6; // v6: issue panel slides in from the right (table keeps its size), charts in a collapsible "Dashboard", opts.wide; v5: "New issue", open(guid)


export function initBcfBoard(host, opts = {}) {
  if (!host || host.dataset.bcfBoard) return null;
  const core = opts.core || window.__cooBcf;
  if (!core) {
    setTimeout(() => initBcfBoard(host, opts), 500);
    return null;
  }
  host.dataset.bcfBoard = "1";
  const accessOf = () => opts.access || window.__cooBcfCde || null;
  const has3d = opts.no3d !== true;
  const numOf = (tp) => (typeof core.numberOf === "function" ? core.numberOf(tp.guid) : null);
  // scope: everything on the board (cards, charts, table) counts the issues in scope only
  const scopeOf = () => opts.scope || accessOf()?.scope || null;
  const inScope = (tp) => { const sc = scopeOf(); return !sc || sc.test(tp); };
  const scopedTopics = () => core.topics().filter(inScope);
  // ---- filters (coo-bcf-filters.js): scope, then filters, then search ----
  const lcs = (v) => String(v == null ? "" : v).trim().toLowerCase();
  function meAliases() {
    if (typeof opts.me === "function") return (opts.me() || []).filter(Boolean);
    if (typeof core.meAliases === "function") return (core.meAliases() || []).filter(Boolean);
    const c = window.__cdeCtx;
    return c ? [c.author, c.me && c.me.memberId, c.me && c.me.name, c.me && c.me.mail].filter(Boolean) : [core.author].filter(Boolean);
  }
  function personName(v) {
    const list = (typeof core.contacts === "function" ? core.contacts() : null) || window.__cooProject?.listContacts?.() || [];
    const x = lcs(v);
    const hit = list.find((c) => lcs(c.mail) === x || lcs(c.name) === x || (c.id && lcs(c.id) === x));
    return hit ? (hit.name || hit.mail) : v;
  }
  const fctx = () => ({ isClosed: (tp) => core.isClosed(tp), me: meAliases(), personName, now: Date.now() });
  const viewerKey = () => { try { return "viewer:" + (new URLSearchParams(window.location.search).get("project") || "local"); } catch { return "viewer:local"; } };
  const fstore = opts.filterStore || createFilterStore(opts.filterKey || viewerKey(), window);
  const filteredTopics = () => { const f = fstore.get(), c = fctx(); return scopedTopics().filter((tp) => matchesFilters(tp, f, c)); };
  let filterBar = null;   // mounted below, once the markup exists
  const SQ = createTopicQueries(filteredTopics, (g) => (typeof core.numberOf === "function" ? core.numberOf(g) : null));
  // change feed: the core's own (file core) or the viewer event
  const onChange = (fn) => (typeof core.onChange === "function" ? core.onChange(fn) : window.addEventListener("coo-bcf-changed", fn));

  let search = "";
  let sortKey = "created";   // title | status | priority | assigned | created | due
  let sortDir = -1;          // 1 asc, -1 desc
  let openGuid = null;       // topic open in the drawer
  let detail = null;         // shared detail component (drawer)
  // chart-driven filters (click a bar to filter the table; click again to clear)
  const DASH_KEY = "liteaeco_issues_dash_open";
  let dashOpen = false;
  try { dashOpen = localStorage.getItem(DASH_KEY) === "1"; } catch { /* private mode */ }

  // ---- look: the viewer's (default) or the Project Hub's (opts.hubStyle) ----
  const HUB = opts.hubStyle || null;
  const PANEL = HUB ? "bg-white rounded border border-slate-200" : "bg-white rounded border border-slate-200 shadow-sm";
  const BTN1 = HUB ? "px-3 py-1.5 bg-blue-600 hover:bg-blue-700 disabled:bg-slate-300 disabled:cursor-not-allowed text-white text-[12px] font-bold uppercase tracking-widest transition flex items-center gap-1.5"
    : "px-3 py-1.5 rounded bg-blue-600 text-white text-xs font-semibold hover:bg-blue-700 disabled:opacity-40 disabled:cursor-not-allowed";
  const BTN2 = HUB ? "px-3 py-1.5 bg-white border border-slate-200 hover:border-blue-200 hover:text-blue-600 disabled:opacity-40 disabled:cursor-not-allowed text-slate-600 text-[12px] font-bold uppercase tracking-widest transition flex items-center gap-1.5"
    : "px-3 py-1.5 rounded border border-slate-300 text-xs font-semibold text-slate-600 hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed";
  const ico = (name) => (HUB ? `<i data-lucide="${name}" class="w-3.5 h-3.5 pointer-events-none"></i>` : "");
  const titleText = esc(opts.title || t("issBoardTitle", "Issue Management"));
  const header = HUB
    ? `<div>
        <div class="mb-3 flex items-center justify-between gap-3">
          <div class="flex items-center gap-2 min-w-0">
            <i data-lucide="${esc(HUB.icon || "layers")}" class="w-4 h-4 text-slate-500 shrink-0"></i>
            <span class="text-sm font-bold text-slate-500 uppercase tracking-widest">${titleText}</span>
            ${HUB.folder ? `<span class="font-mono text-[11px] text-slate-400 truncate">/${esc(HUB.folder)}</span>` : ""}
          </div>
          <div class="flex items-center gap-2 shrink-0">
            <button data-publish-local class="hidden ${BTN2}"></button>
            <button data-import class="${BTN2}">${ico("upload")}<span>${esc(t("issImport", "Import .bcf"))}</span></button>
            <button data-export class="${BTN2}">${ico("download")}<span>${esc(t("issExport", "Export .bcf"))}</span></button>
            ${typeof opts.onNew === "function" ? `<button data-new class="${BTN1}">${ico("plus")}<span>${esc(t("issNew", "New issue"))}</span></button>` : ""}
          </div>
        </div>
        ${HUB.hint ? `<p class="text-[11px] text-slate-500">${esc(HUB.hint)}</p>` : ""}
      </div>`
    : `<div class="flex items-center justify-between">
        <h2 class="text-base font-bold text-slate-800">${titleText}</h2>
        <div class="flex items-center gap-2">
          ${typeof opts.onNew === "function" ? `<button data-new class="${BTN1}">${esc(t("issNew", "New issue"))}</button>` : ""}
          <button data-publish-local class="hidden px-3 py-1.5 rounded border border-blue-300 text-xs font-semibold text-blue-700 hover:bg-blue-50"></button>
          <button data-import class="${BTN2}">${esc(t("issImport", "Import .bcf"))}</button>
          <button data-export class="${BTN2}">${esc(t("issExport", "Export .bcf"))}</button>
        </div>
      </div>`;
  host.innerHTML = `
  <div class="flex-1 min-h-0 overflow-y-auto w-full">
    <div class="${HUB ? "w-full" : opts.wide ? "max-w-7xl mx-auto py-1" : "max-w-5xl mx-auto p-6"} space-y-4">
      ${header}

      <div data-bcf-noright class="hidden px-3 py-2 rounded border border-amber-200 bg-amber-50 text-[11px] text-amber-800"></div>
      <div data-cards class="grid grid-cols-2 md:grid-cols-5 gap-3"></div>

      <div class="${PANEL} p-4">
        <div class="flex items-center justify-between mb-2">
          <p class="text-xs font-bold text-slate-600">${esc(t("issProgress", "Resolution progress"))}</p>
          <p data-progress-label class="text-xs font-semibold text-slate-500"></p>
        </div>
        <div class="w-full h-4 rounded-full bg-slate-100 overflow-hidden">
          <div data-progress-bar class="h-full bg-emerald-500 transition-all duration-500" style="width:0%"></div>
        </div>
        <p class="text-[10px] text-slate-400 mt-1">${esc(t("issProgressHint", "100% = all issues, filled = closed"))}</p>
      </div>

      <!-- dashboard (collapsed by default, remembered): click any bar to filter the table below -->
      <details data-dash class="group ${PANEL}"${dashOpen ? " open" : ""}>
        <summary class="cursor-pointer select-none list-none flex items-center gap-2 px-4 py-2.5">
          <span class="text-slate-400 text-[10px] transition-transform group-open:rotate-90">&#9654;</span>
          <span class="${HUB ? "text-sm font-bold text-slate-500 uppercase tracking-widest" : "text-xs font-bold text-slate-600"}">${esc(t("issDashboard", "Dashboard"))}</span>
        </summary>
      <div class="grid grid-cols-1 md:grid-cols-2 gap-4 p-4 pt-1">
        <div class="${PANEL} p-4">
          <p class="text-xs font-bold text-slate-600 mb-2">${esc(t("issChartDisc", "Issues by discipline"))} <span class="font-normal text-slate-400">${esc(t("issChartDiscHint", "(open / in progress / closed)"))}</span></p>
          <div data-chart-disc class="space-y-1.5"></div>
        </div>
        <div class="${PANEL} p-4">
          <p class="text-xs font-bold text-slate-600 mb-2">${esc(t("issChartDue", "Open issues by due date"))}</p>
          <div data-chart-due class="space-y-1.5"></div>
        </div>
        <div class="${PANEL} p-4">
          <p class="text-xs font-bold text-slate-600 mb-2">${esc(t("issChartPrio", "Open issues by priority"))}</p>
          <div data-chart-prio class="space-y-1.5"></div>
        </div>
        <div class="${PANEL} p-4">
          <p class="text-xs font-bold text-slate-600 mb-2">${esc(t("issChartAssignee", "Open issues by assignee"))} <span class="font-normal text-slate-400">${esc(t("issChartAssigneeHint", "(top 8)"))}</span></p>
          <div data-chart-assignee class="space-y-1.5"></div>
        </div>
        <div class="${PANEL} p-4 md:col-span-2">
          <p class="text-xs font-bold text-slate-600 mb-2">${esc(t("issChartTimeline", "Created vs closed over time"))}</p>
          <div data-chart-timeline></div>
        </div>
      </div>
      </details>
      <div data-active-filters class="hidden flex items-center gap-2 flex-wrap text-[11px]"></div>

      <div>
        <div class="${PANEL} min-w-0">
          <div class="flex items-center gap-2 p-3 border-b border-slate-100">
            <input data-search placeholder="${esc(t("issSearch", "Search issues..."))}" spellcheck="false"
              class="flex-1 min-w-0 text-xs px-2 py-1.5 border border-slate-200 rounded focus:outline-none focus:border-blue-300"/>
            <select data-scope class="hidden bg-white text-xs px-2 py-1.5 border border-slate-200 rounded max-w-[14rem]"></select>
          </div>
          <div data-filterbar class="px-3 py-2 border-b border-slate-100"></div>
          <div data-table class="overflow-x-auto"></div>
        </div>
      </div>
    </div>
  </div>
  <!-- issue panel: slides in from the right over the page (like the 3D dock),
       below the top navigation bar; the table keeps its size, nothing moves -->
  <div data-drawer data-open="0" role="dialog" aria-hidden="true"
    class="fixed right-0 z-[60] w-full max-w-[420px] bg-white border-l border-slate-200 shadow-2xl flex flex-col translate-x-full transition-transform duration-200 ease-out">
    <div class="flex items-center justify-between gap-2 px-4 py-3 border-b border-slate-200 shrink-0">
      <span data-drawer-title class="text-sm font-semibold text-slate-800 truncate">${esc(t("issDrawerTitle", "Issue"))}</span>
      <button data-drawer-close class="shrink-0 p-1 rounded text-slate-500 hover:text-slate-800 hover:bg-slate-100" title="${esc(t("issClose", "Close (Esc)"))}" aria-label="${esc(t("issClose", "Close (Esc)"))}">
        <i data-lucide="x" class="w-4 h-4 pointer-events-none"></i>
      </button>
    </div>
    <div data-drawer-body class="flex-1 min-h-0 overflow-y-auto"></div>
  </div>`;

  const $ = (s) => host.querySelector(s);
  placeDrawer();
  window.lucide?.createIcons?.();

  function card(label, value, cls) {
    return `<div class="${PANEL} p-3">
      <p class="text-[10px] font-semibold text-slate-400 uppercase">${label}</p>
      <p class="text-xl font-bold ${cls}">${value}</p></div>`;
  }

  // language switch: the list, cards and charts re-render (the header keeps
  // the language it was built in until the board is opened again)
  document.addEventListener("languageLoaded", () => { if (host.isConnected) render(); });
  function render() {
    renderScope();
    const { counts } = SQ.dashboard();
    $("[data-cards]").innerHTML =
      card(esc(t("issCardTotal", "Total")), counts.total, "text-slate-800") +
      card(esc(t("issCardOpen", "Open")), counts.open, "text-amber-600") +
      card(esc(t("issCardInProgress", "In progress")), counts.inProgress, "text-sky-600") +
      card(esc(t("issCardClosed", "Closed")), counts.closed, "text-emerald-600") +
      card(esc(t("issCardOverdue", "Overdue")), counts.overdue, counts.overdue ? "text-red-600" : "text-slate-300");
    const pct = counts.total ? Math.round((counts.closed / counts.total) * 100) : 0;
    $("[data-progress-bar]").style.width = pct + "%";
    $("[data-progress-label]").textContent =
      counts.total ? fmt(t("issProgressLabel", "{closed} of {total} closed ({pct}%)"), { closed: counts.closed, total: counts.total, pct }) : t("issNone", "No issues yet");

    const now = Date.now();
    const all = filteredTopics();
    const isOpen = (tp) => !core.isClosed(tp);
    const DAY = 86400000;
    const dueBucket = (tp) => {
      if (!tp.dueDate) return "none";
      const d = new Date(tp.dueDate).getTime() - now;
      if (d < 0) return "overdue";
      if (d < 7 * DAY) return "week";
      if (d < 14 * DAY) return "twoweeks";
      return "later";
    };
    renderCharts(all, isOpen, dueBucket);

    const items = SQ.query({ search });
    renderActiveFilters();
    filterBar?.render();
    if (HUB) queueMicrotask(() => window.lucide?.createIcons?.());   // the rows' icons
    const PR = { Critical: 0, Major: 1, Normal: 2, Low: 3 };
    const key = (tp) => ({
      no: numOf(tp) || Infinity,
      title: String(tp.title || "").toLowerCase(),
      status: BCF_STATUSES.indexOf(tp.status),
      priority: PR[tp.priority] ?? 9,
      assigned: String(tp.assignedTo || "").toLowerCase(),
      created: tp.creationDate ? new Date(tp.creationDate).getTime() : 0,
      due: tp.dueDate ? new Date(tp.dueDate).getTime() : Infinity,
    })[sortKey];
    items.sort((a, b) => { const ka = key(a), kb = key(b); return ka < kb ? -sortDir : ka > kb ? sortDir : 0; });
    const th = (k, label, cls = "") =>
      `<th class="px-3 py-2 ${cls}"><button data-sort="${k}" class="uppercase tracking-wide hover:text-slate-700 ${sortKey === k ? "text-slate-700" : ""}">${label}${sortKey === k ? (sortDir > 0 ? " ▲" : " ▼") : ""}</button></th>`;
    $("[data-table]").innerHTML = items.length
      ? `<table class="w-full text-xs">
        <thead>
          <tr class="text-left text-[10px] uppercase text-slate-400 border-b border-slate-100">
            ${th("no", esc(t("issColNo", "No.")), "w-14")}${th("title", esc(t("issColTitle", "Title")))}${th("status", esc(t("issStatus", "Status")))}${th("priority", esc(t("issPriority", "Priority")))}
            <th class="px-3 py-2">${esc(t("issLabels", "Labels"))}</th>${th("assigned", esc(t("issColAssigned", "Assigned")))}
            ${th("created", esc(t("issColCreated", "Created")))}${th("due", esc(t("issColDue", "Due")))}<th class="px-3 py-2"></th>
          </tr>
        </thead>
        <tbody>
        ${items
          .map((tp) => {
            const overdue = !core.isClosed(tp) && tp.dueDate && new Date(tp.dueDate).getTime() < now;
            const active = tp.guid === openGuid;
            return `<tr data-row="${esc(tp.guid)}" class="border-b border-slate-50 cursor-pointer ${active ? "bg-blue-50/60" : "hover:bg-slate-50"}">
              <td class="px-3 py-2 text-slate-500 font-semibold tabular-nums">${numOf(tp) || "-"}</td>
              <td class="px-3 py-2 font-semibold text-slate-700 max-w-[260px]"><div class="truncate">${esc(tp.title)}</div>
                <div class="text-[10px] font-normal text-slate-400 truncate">${esc(tp.description || "")}</div></td>
              <td class="px-3 py-2">
                <select data-row-status class="text-[10px] font-bold rounded px-1 py-0.5 border-0 ${chipCls(tp.status)} cursor-pointer disabled:cursor-not-allowed" title="${esc(t("issChangeStatus", "Change status"))}"${canWrite() ? "" : " disabled"}>
                  ${BCF_STATUSES.map((s) => `<option ${s === tp.status ? "selected" : ""}>${s}</option>`).join("")}
                </select></td>
              <td class="px-3 py-2 text-slate-500">${esc(tp.priority || "-")}</td>
              <td class="px-3 py-2">${
                [...(tp.labels || [])].map((l) =>
                  `<span class="inline-block px-1 mr-0.5 rounded bg-slate-100 text-slate-500 text-[9px] font-bold">${esc(l)}</span>`,
                ).join("") || '<span class="text-slate-300">-</span>'}</td>
              <td class="px-3 py-2 text-slate-500 max-w-[140px] truncate">${esc(tp.assignedTo || "-")}</td>
              <td class="px-3 py-2 text-slate-500">${dnice(tp.creationDate)}</td>
              <td class="px-3 py-2 ${overdue ? "text-red-600 font-bold" : "text-slate-500"}">${dnice(tp.dueDate)}</td>
              <td class="px-3 py-2 text-right whitespace-nowrap">${has3d ? `
                <button data-open3d="${esc(tp.guid)}"
                  class="${HUB ? "px-2.5 py-1 bg-blue-600 hover:bg-blue-700 text-white text-[10px] font-bold uppercase tracking-widest transition inline-flex items-center gap-1" : "px-2 py-1 rounded border border-slate-300 text-[10px] font-semibold text-blue-600 hover:bg-blue-50"}">${HUB ? '<i data-lucide="box" class="w-3 h-3 pointer-events-none"></i>' : ""}${esc(t("issOpen3d", "Open in 3D"))}</button>` : ""}
              </td>
            </tr>`;
          })
          .join("")}
        </tbody></table>`
      : `<p class="text-slate-400 italic text-center py-6 text-xs">${esc(t("issNoMatch", "No issues match."))}</p>`;
    renderDrawer();
  }

  // horizontal bar: segments [{n, cls, title}], total scale `max`
  function bar(label, segs, max, filterAttr, filterVal, active, rightText) {
    const total = segs.reduce((s, g) => s + g.n, 0);
    const w = (n) => (max ? Math.round((n / max) * 100) : 0);
    return `<button ${filterAttr}="${esc(filterVal)}" class="w-full text-left group ${active ? "ring-1 ring-blue-300 rounded" : ""}" title="${esc(t("issBarFilter", "Click to filter the list"))}">
      <div class="flex items-center gap-2">
        <span class="w-28 shrink-0 text-[11px] ${active ? "text-blue-700 font-bold" : "text-slate-600"} truncate">${esc(label)}</span>
        <div class="flex-1 h-3.5 rounded bg-slate-100 overflow-hidden flex">
          ${segs.map((g) => g.n ? `<div class="${g.cls} h-full" style="width:${w(g.n)}%" title="${esc(g.title)}: ${g.n}"></div>` : "").join("")}
        </div>
        <span class="w-10 text-right text-[11px] font-semibold text-slate-600 tabular-nums">${rightText ?? total}</span>
      </div></button>`;
  }
  function renderCharts(all, isOpen, dueBucket) {
    const st = (tp) => (core.isClosed(tp) ? "closed" : (tp.status === "In Progress" || tp.status === "In Review") ? "prog" : "open");
    const L_OPEN = t("issCardOpen", "Open"), L_PROG = t("issSegProgress", "In progress / review"), L_CLOSED = t("issCardClosed", "Closed");
    // by discipline (labels; multi-label topics count in each)
    const byDisc = new Map();
    for (const tp of all) {
      const labels = tp.labels && tp.labels.size ? [...tp.labels] : ["__none"];
      for (const l of labels) {
        const e = byDisc.get(l) || { open: 0, prog: 0, closed: 0 };
        e[st(tp)]++;
        byDisc.set(l, e);
      }
    }
    const discRows = [...byDisc.entries()].sort((a, b) => (b[1].open + b[1].prog) - (a[1].open + a[1].prog) || a[0].localeCompare(b[0]));
    const discMax = Math.max(1, ...discRows.map(([, e]) => e.open + e.prog + e.closed));
    $("[data-chart-disc]").innerHTML = discRows.length
      ? discRows.map(([l, e]) => bar(l === "__none" ? t("issUnlabelled", "Unlabelled") : l,
          [{ n: e.open, cls: "bg-amber-400", title: L_OPEN }, { n: e.prog, cls: "bg-sky-400", title: L_PROG }, { n: e.closed, cls: "bg-emerald-400", title: L_CLOSED }],
          discMax, "data-f-label", l, fsel("labels", l), `${e.open + e.prog}/${e.open + e.prog + e.closed}`)).join("")
      : `<p class="text-slate-300 italic text-[11px]">${esc(t("issNone", "No issues yet"))}.</p>`;
    // by due date (open only)
    const buckets = [["overdue", t("issCardOverdue", "Overdue"), "bg-red-500"], ["week", t("issDueWeek", "Due this week"), "bg-amber-400"], ["twoweeks", t("issDue2Weeks", "Due in 2 weeks"), "bg-yellow-300"], ["later", t("issDueLater", "Later"), "bg-sky-300"], ["none", t("issDueNone", "No due date"), "bg-slate-300"]];
    const dueCount = Object.fromEntries(buckets.map(([k]) => [k, 0]));
    for (const tp of all) if (isOpen(tp)) dueCount[dueBucket(tp)]++;
    const dueMax = Math.max(1, ...Object.values(dueCount));
    $("[data-chart-due]").innerHTML = buckets.map(([k, label, cls]) =>
      bar(label, [{ n: dueCount[k], cls, title: label }], dueMax, "data-f-due", k, fsel("due", k === "none" ? NONE : k))).join("");
    // by priority (open only)
    const prios = [["Critical", "bg-red-500"], ["Major", "bg-orange-400"], ["Normal", "bg-sky-400"], ["Low", "bg-slate-300"], ["__none", "bg-slate-200"]];
    const pc = Object.fromEntries(prios.map(([k]) => [k, 0]));
    for (const tp of all) if (isOpen(tp)) pc[tp.priority && pc[tp.priority] !== undefined ? tp.priority : "__none"]++;
    const pMax = Math.max(1, ...Object.values(pc));
    $("[data-chart-prio]").innerHTML = prios.map(([k, cls]) =>
      bar(k === "__none" ? t("issUnset", "Unset") : k, [{ n: pc[k], cls, title: k }], pMax, "data-f-prio", k, fsel("priority", k))).join("");
    // by assignee (open only, top 8, unassigned last)
    const ac = new Map();
    for (const tp of all) if (isOpen(tp)) { const k = tp.assignedTo || "__none"; ac.set(k, (ac.get(k) || 0) + 1); }
    const aRows = [...ac.entries()].filter(([k]) => k !== "__none").sort((a, b) => b[1] - a[1]).slice(0, 8);
    if (ac.has("__none")) aRows.push(["__none", ac.get("__none")]);
    const aMax = Math.max(1, ...aRows.map(([, n]) => n));
    $("[data-chart-assignee]").innerHTML = aRows.length
      ? aRows.map(([k, n]) => bar(k === "__none" ? t("issUnassigned", "Unassigned") : personName(k), [{ n, cls: k === "__none" ? "bg-slate-300" : "bg-blue-400", title: L_OPEN }], aMax, "data-f-assignee", k, fsel("assignee", k))).join("")
      : `<p class="text-slate-300 italic text-[11px]">${esc(t("issNoOpen", "No open issues."))}</p>`;
    // timeline (pure SVG): created vs closed cumulative
    const { timeline } = SQ.dashboard();
    $("[data-chart-timeline]").innerHTML = timelineSvg(timeline);
  }
  function timelineSvg(tl) {
    if (!tl || tl.length < 2) return `<p class="text-slate-300 italic text-[11px]">${esc(t("issNoHistory", "Not enough history yet."))}</p>`;
    const W = 640, H = 120, P = 24;
    const maxY = Math.max(1, ...tl.map((p) => p.created));
    const x = (i) => P + (i / (tl.length - 1)) * (W - 2 * P);
    const y = (v) => H - P + 4 - (v / maxY) * (H - 2 * P);
    const path = (key) => tl.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p[key]).toFixed(1)}`).join(" ");
    const d0 = new Date(tl[0].t).toLocaleDateString(), d1 = new Date(tl[tl.length - 1].t).toLocaleDateString();
    return `<svg viewBox="0 0 ${W} ${H}" class="w-full h-28">
      <line x1="${P}" y1="${y(0)}" x2="${W - P}" y2="${y(0)}" stroke="#e2e8f0"/>
      <line x1="${P}" y1="${y(maxY)}" x2="${W - P}" y2="${y(maxY)}" stroke="#f1f5f9" stroke-dasharray="3 3"/>
      <path d="${path("created")}" fill="none" stroke="#f59e0b" stroke-width="2"/>
      <path d="${path("closed")}" fill="none" stroke="#10b981" stroke-width="2"/>
      <text x="${P}" y="${H - 4}" font-size="9" fill="#94a3b8">${esc(d0)}</text>
      <text x="${W - P}" y="${H - 4}" font-size="9" fill="#94a3b8" text-anchor="end">${esc(d1)}</text>
      <text x="${P}" y="${y(maxY) - 3}" font-size="9" fill="#94a3b8">${maxY}</text>
      <g font-size="9"><rect x="${W - 150}" y="6" width="8" height="8" fill="#f59e0b"/><text x="${W - 138}" y="13" fill="#64748b">${esc(t("issLegendCreated", "created"))}</text>
      <rect x="${W - 80}" y="6" width="8" height="8" fill="#10b981"/><text x="${W - 68}" y="13" fill="#64748b">${esc(t("issLegendClosed", "closed"))}</text></g>
    </svg>`;
  }
  const fsel = (field, v) => (fstore.get()[field] || []).includes(v);
  function renderActiveFilters() {
    const el = $("[data-active-filters]");
    const chips = filterChips(fstore.get(), fctx()).map((c) => `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-blue-50 text-blue-700 border border-blue-200">${esc(c.text)} <button data-f-remove="${esc(c.field)}" data-f-value="${esc(c.value)}" class="font-bold hover:text-blue-900" title="${esc(t("issClear", "Clear"))}">×</button></span>`);
    el.classList.toggle("hidden", !chips.length);
    el.innerHTML = chips.length ? `<span class="text-slate-500">${esc(t("issFilteredBy", "Filtered by"))}</span> ` + chips.join(" ") + ` <button data-f-clear class="text-slate-500 underline">${esc(t("issClearAll", "clear all"))}</button>` : "";
  }


  // the fixed top navigation bar (common.js, h-12) is reserved by the page's
  // top padding: start the panel below it, re-read on every open (resizes)
  function navOffset() {
    if (typeof opts.top === "number") return opts.top;
    try { return parseFloat(getComputedStyle(document.body).paddingTop) || 0; } catch { return 0; }
  }
  function placeDrawer() {
    const drawer = $("[data-drawer]");
    const top = navOffset();
    drawer.style.top = top + "px";
    drawer.style.height = `calc(100% - ${top}px)`;
  }
  function setDrawer(open) {
    const drawer = $("[data-drawer]");
    if (open) placeDrawer();
    drawer.dataset.open = open ? "1" : "0";
    drawer.classList.toggle("translate-x-full", !open);
    drawer.classList.toggle("translate-x-0", open);
    drawer.setAttribute("aria-hidden", open ? "false" : "true");
    drawer.inert = !open;   // closed: off screen and out of the tab order
  }
  function renderDrawer() {
    const body = $("[data-drawer-body]");
    if (!openGuid || !core.bcf.list.get(openGuid)) {
      openGuid = null;
      setDrawer(false);
      return;
    }
    setDrawer(true);
    const n = typeof core.numberOf === "function" ? core.numberOf(openGuid) : null;
    $("[data-drawer-title]").textContent = n ? fmt(t("issDrawerTitleN", "Issue {n}"), { n }) : t("issDrawerTitle", "Issue");
    if (!detail || !body.contains(detail.mount)) {
      body.innerHTML = "";
      const mount = document.createElement("div");
      body.appendChild(mount);
      detail = createTopicDetail(core, mount, {
        key: "board",
        onOpen3d: has3d ? (guid) => openIn3d(guid) : undefined,
        // no 3D handles here: goTo/resnap/marker actions live in the dock
        actions: {},
      });
      detail.mount = mount;
    }
    detail.render(openGuid);
  }
  function openIn3d(guid) {
    if (typeof opts.onOpen3d === "function") { opts.onOpen3d(guid); return; }
    // viewer: switch to the 3D view, then let the dock take over
    document.getElementById("nav-viewer")?.click();
    setTimeout(() => {
      window.dispatchEvent(new CustomEvent("coo-bcf-open-topic", { detail: { guid } }));
    }, 150);
  }

  host.addEventListener("click", (e) => {
    // the panel's own buttons (Open in 3D, Send, ...) belong to the detail:
    // handling its "Open in 3D" here too ran it twice, once without an issue
    if (e.target.closest("[data-drawer-close]")) { openGuid = null; render(); return; }
    if (e.target.closest("[data-drawer]")) return;
    const open3d = e.target.closest("[data-open3d]");
    if (open3d) { if (open3d.dataset.open3d) openIn3d(open3d.dataset.open3d); return; }
    const sortBtn = e.target.closest("[data-sort]");
    if (sortBtn) {
      const k = sortBtn.dataset.sort;
      if (sortKey === k) sortDir = -sortDir; else { sortKey = k; sortDir = k === "title" || k === "assigned" ? 1 : -1; }
      render();
      return;
    }
    // chart bars = the same filters as the filter bar (one state). The due /
    // priority / assignee charts count OPEN issues: selecting there also
    // switches "Open only" on, so the table shows what the bar counted.
    const cbar = e.target.closest("[data-f-label],[data-f-due],[data-f-prio],[data-f-assignee]");
    if (cbar) {
      const d = cbar.dataset;
      const [field, value, open] = d.fLabel !== undefined ? ["labels", d.fLabel, false]
        : d.fDue !== undefined ? ["due", d.fDue === "none" ? NONE : d.fDue, true]
          : d.fPrio !== undefined ? ["priority", d.fPrio, true] : ["assignee", d.fAssignee, true];
      const on = !fsel(field, value);
      fstore.toggle(field, value, on);
      if (on && open && !fstore.get().openOnly) fstore.toggle("openOnly", undefined, true);
      return;
    }
    const rm = e.target.closest("[data-f-remove]");
    if (rm) { fstore.toggle(rm.dataset.fRemove, rm.dataset.fValue, false); return; }
    if (e.target.closest("[data-f-clear]")) { fstore.clear(); return; }
    const row = e.target.closest("[data-row]");
    if (row && !e.target.closest("select") && !e.target.closest("button")) {
      openGuid = row.dataset.row === openGuid ? null : row.dataset.row;
      render();
      return;
    }
    if (e.target.closest("[data-export]")) { core.exportBcfFile(); return; }
    if (e.target.closest("[data-new]")) {
      Promise.resolve(opts.onNew()).then((g) => { if (g && core.bcf.list.get(g)) { openGuid = g; render(); } })
        .catch((err) => console.warn("[bcf-board] new issue failed", err));
      return;
    }
    if (e.target.closest("[data-publish-local]")) {
      accessOf()?.publishLocal?.().then(applyAccess);
      return;
    }
    if (e.target.closest("[data-import]")) {
      const input = document.createElement("input");
      input.type = "file";
      input.accept = ".bcf,.bcfzip";
      input.addEventListener("change", async () => {
        const f = input.files?.[0];
        if (!f) return;
        try {
          const rep = await core.importBcfFile(f);
          if (rep?.refused) return;
          // weak element match against the loaded federation: let the user
          // decide. sampled 0 = nothing to validate (no components in the
          // file, or no models loaded) — accept silently.
          if (rep?.sampled > 0 && rep.matched / rep.sampled < 0.25) {
            const keep = confirm(fmt(t("issImportWeak",
              "This BCF references {sampled} element(s); only {matched} found in the loaded models.\nIt may belong to a different project.\n\nKeep the import?"),
              { sampled: rep.sampled, matched: rep.matched }));
            if (!keep) {
              core.removeTopics(rep.imported);
              return;
            }
          }
          // project mode: accepted topics become project files (no-op in scratch mode)
          if (rep?.imported?.length) core.markDirty?.(rep.imported, ["__new"]);
        }
        catch (err) { alert(t("issImportFailed", "BCF import failed:") + " " + (err?.message || err)); }
      });
      input.click();
      return;
    }
  });
  $("[data-search]").addEventListener("input", (e) => { search = e.target.value; render(); });
  $("[data-dash]").addEventListener("toggle", (e) => {
    try { localStorage.setItem(DASH_KEY, e.target.open ? "1" : "0"); } catch { /* private mode */ }
  });
  // the filter bar (multi-select per field); every change re-renders the board
  filterBar = createFilterBar($("[data-filterbar]"), { store: fstore, getTopics: scopedTopics, ctx: fctx });
  fstore.subscribe(() => render());
  function renderScope() {
    const sel = $("[data-scope]");
    const sc = scopeOf();
    if (!sel) return;
    sel.classList.toggle("hidden", !sc);
    if (!sc) return;
    const cur = sc.get();
    sel.innerHTML = sc.options().map((o) => `<option value="${esc(o.id)}"${o.id === cur ? " selected" : ""}>${esc(o.label)}</option>`).join("");
  }
  $("[data-scope]").addEventListener("change", (e) => {
    const sc = scopeOf();
    if (!sc) return;
    sc.set(e.target.value);
    if (!sc.event) render();   // the viewer's scope announces itself (shared with the dock)
  });
  let scopeEvent = null;
  const watchScope = () => {
    const sc = scopeOf();
    if (!sc || !sc.event || scopeEvent === sc.event) return;
    scopeEvent = sc.event;
    window.addEventListener(sc.event, () => render());
  };
  watchScope();
  window.addEventListener("coo-bcf-project", () => { watchScope(); render(); });
  // inline status per row (triage without opening anything)
  host.addEventListener("change", (e) => {
    const sel = e.target.closest("[data-row-status]");
    if (!sel) return;
    const row = e.target.closest("[data-row]");
    if (row) core.updateTopic(row.dataset.row, { status: sel.value });
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && openGuid && !host.classList.contains("hidden")) { openGuid = null; render(); }
  });

  onChange(() => {
    if (detail?.hasOpenPopup?.()) return; // label popup mid-selection
    render();
    applyAccess();
  });

  // project mode (M4): view-only banner, Import off, local issues offer
  function applyAccess() {
    const P = accessOf();
    const off = !canWrite();
    const noRight = t("bcfNoUploadRight", "You can see the issues of this project but not add or change them: no upload right on the issues folder.");
    const ban = $("[data-bcf-noright]");
    if (ban) { ban.classList.toggle("hidden", !off); ban.textContent = off ? noRight : ""; }
    for (const b of [$("[data-import]"), $("[data-new]")]) {
      if (!b) continue;
      b.disabled = off;
      if (off) b.title = noRight; else b.removeAttribute("title");
    }
    const pub = $("[data-publish-local]");
    const n = P && P.canWrite && typeof P.localOnly === "function" ? P.localOnly().length : 0;
    if (pub) { pub.classList.toggle("hidden", !n); pub.textContent = n ? `${t("bcfLocalOnly", "Publish local issues")} (${n})` : ""; }
  }
  function canWrite() {
    const P = accessOf();
    return !P || P.canWrite !== false;
  }
  window.addEventListener("coo-bcf-access", () => { applyAccess(); render(); });
  window.addEventListener("coo-bcf-project", applyAccess);

  render();
  applyAccess();
  // section plumbing re-renders on each show: that is "the panel opens"
  const show = () => { render(); applyAccess(); accessOf()?.offerPublish?.()?.then?.(applyAccess); };
  host.__bcfBoardRender = show;
  // open one issue in the drawer (the hub's deep links, "New issue")
  const open = (g) => { if (g && core.bcf.list.get(g)) { openGuid = g; render(); return true; } return false; };
  return { render, show, applyAccess, open };
}
