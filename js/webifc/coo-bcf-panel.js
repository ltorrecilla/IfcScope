// ============================================================
// coo-bcf-panel.js — Issue Management: docked right panel (B2)
// ------------------------------------------------------------
// Slide-in dock on the right side of the 3D viewer (reuses the
// .properties-popup CSS pattern). Top: search + status chips +
// issue list. Below: the selected issue with title, snapshot,
// status, description, assignee, creation/due dates, comment
// thread, "Go to viewpoint" and "Update screenshot".
// Pure view layer: all data through the coo-bcf.js core
// (window.__cooBcf), re-rendered on "coo-bcf-changed".
// ============================================================

import {
  BCF_STATUSES, BCF_TYPES, BCF_PRIORITIES, BCF_STAGES, BCF_MARKER_COLORS,
} from "./coo-bcf.js";
import {
  createTopicDetail, labelsDropdown as sharedLabelsDropdown, contactsDatalist as sharedContactsDatalist,
  downscaleImage as sharedDownscale, esc, dnice, fieldRow as sharedFieldRow, contactOptions,
} from "./coo-bcf-detail.js";
import { bcfText } from "./coo-bcf-cde.js";
import { createFilterStore, createFilterBar, matchesFilters } from "./coo-bcf-filters.js";
// "t" is a topic variable in this file: the text helper is imported as txt
import { t as txt } from "./coo-bcf-shared.js";

export const COO_BUILD = 7; // v7: scoped viewer theme; v6: New issue form fits the dock (labels above fields), project contacts for "Assigned to"; v5: v5: "Filters" (same multi-select filters as the board, shared state) instead of status chips; v4: v4: scope filter (This federation / All), shared with the board; v3: running issue number in the list; v2: project mode (M4) access banner, author from the project




function statusChipCls(s) {
  if (s === "Closed" || s === "Done") return "bg-emerald-100 text-emerald-700";
  if (s === "In Progress" || s === "In Review") return "bg-sky-100 text-sky-700";
  return "bg-amber-100 text-amber-700";
}

export function initBcfDock({ buttonId = "coo-btn-bcf" } = {}) {
  const btn = document.getElementById(buttonId);
  const host = document.getElementById("prop-popup")?.parentElement;
  if (!btn || !host || btn.dataset.bcfWired) return null;
  const core = window.__cooBcf;
  if (!core) {
    setTimeout(() => initBcfDock({ buttonId }), 500);
    return null;
  }
  btn.dataset.bcfWired = "1";

  // ---- state ----
  let search = "";
  // filters: the board's (same key "viewer:<project>": one state for both)
  const lcs = (v) => String(v == null ? "" : v).trim().toLowerCase();
  const fctx = () => {
    const c = window.__cdeCtx;
    const me = c ? [c.author, c.me && c.me.memberId, c.me && c.me.name, c.me && c.me.mail].filter(Boolean) : [core.author].filter(Boolean);
    const list = (typeof core.contacts === "function" ? core.contacts() : null) || window.__cooProject?.listContacts?.() || [];
    const personName = (v) => { const x = lcs(v); const hit = list.find((p) => lcs(p.mail) === x || lcs(p.name) === x || (p.id && lcs(p.id) === x)); return hit ? (hit.name || hit.mail) : v; };
    return { isClosed: (tp) => core.isClosed(tp), me, personName, now: Date.now() };
  };
  let fkey = "viewer:local";
  try { fkey = "viewer:" + (new URLSearchParams(window.location.search).get("project") || "local"); } catch { /* no URL */ }
  const fstore = createFilterStore(fkey, window);
  let filterBar = null;
  let selected = null; // topic guid
  let creating = false;
  let tabState = "list"; // "list" | "detail"

  function setTab(t) {
    tabState = t;
    dock.querySelectorAll("[data-tab]").forEach((b) =>
      b.classList.toggle("active", b.dataset.tab === t),
    );
    dock.querySelector("[data-pane-list]").classList.toggle("hidden", t !== "list");
    dock.querySelector("[data-pane-list]").classList.toggle("flex", t === "list");
    dock.querySelector("[data-pane-detail]").classList.toggle("hidden", t !== "detail");
  }

  // ---- shell ----
  document.getElementById("coo-bcf-dock")?.remove();
  const dock = document.createElement("div");
  dock.id = "coo-bcf-dock";
  dock.setAttribute("data-viewer-theme", "");
  dock.setAttribute("data-viewer-data-theme", "");
  dock.setAttribute("data-viewer-coordination-theme", "");
  dock.className = "properties-popup closed";
  dock.style.width = "380px";
  dock.style.zIndex = "26";
  dock.innerHTML = `
    <div class="properties-popup-header">
      <span class="text-sm font-semibold" data-i18n="issBoardTitle">${esc(txt("issBoardTitle", "Issue Management"))}</span>
      <div class="flex items-center gap-1">
        <button data-new class="px-2 py-0.5 rounded bg-blue-600 text-white text-[10px] font-semibold hover:bg-blue-700 disabled:opacity-40 disabled:cursor-not-allowed" data-i18n="issNew">${esc(txt("issNew", "New issue"))}</button>
        <button data-close class="prop-popup-close" title="${esc(txt("issDockClose", "Close"))}" data-i18n-title="issDockClose">
          <i data-lucide="x" class="w-4 h-4"></i>
        </button>
      </div>
    </div>
    <div class="prop-popup-tabs shrink-0" data-tabs>
      <button type="button" class="prop-tab active" data-tab="list" data-i18n="issDockList">${esc(txt("issDockList", "Issue list"))}</button>
      <button type="button" class="prop-tab" data-tab="detail" data-i18n="issDockDetails">${esc(txt("issDockDetails", "Details"))}</button>
    </div>
    <div data-bcf-noright class="hidden shrink-0 px-3 py-2 border-b border-amber-200 bg-amber-50 text-[11px] text-amber-800"></div>
    <div data-pane-list class="flex-1 min-h-0 flex flex-col">
      <div class="px-3 py-2 border-b border-slate-100 shrink-0 flex items-center gap-1.5">
        <input data-author list="bcf-contacts-me" title="${esc(txt("issDockAuthorTip", "Your name or mail. Written as the standard BCF Author on every topic and comment you create."))}" data-i18n-title="issDockAuthorTip"
          class="flex-1 min-w-0 text-[11px] px-2 py-1 border border-slate-200 rounded focus:outline-none focus:border-blue-300" placeholder="${esc(txt("issDockAuthorPh", "your name / mail"))}" data-i18n-placeholder="issDockAuthorPh"/>
        <datalist id="bcf-contacts-me"></datalist>
        <div class="relative shrink-0">
          <button data-mvis-btn type="button" title="${esc(txt("issDockMarkersTip", "Show or hide issue markers by status"))}" data-i18n-title="issDockMarkersTip"
            class="flex items-center gap-1 px-2 py-1 text-[11px] border border-slate-200 rounded bg-white hover:border-slate-400">
            <i data-lucide="map-pin" class="w-3 h-3 text-slate-500"></i>
            <span data-i18n="issDockMarkers">${esc(txt("issDockMarkers", "Markers"))}</span> <span data-mvis-count class="text-slate-400"></span> ▾
          </button>
          <div data-mvis-pop
            class="hidden absolute z-30 mt-1 right-0 w-44 bg-white border border-slate-200 rounded shadow-lg p-1.5 space-y-0.5">
          </div>
        </div>
      </div>
      <div class="px-3 py-2 border-b border-slate-100 shrink-0 space-y-2">
        <div class="flex items-center gap-1">
          <input data-search placeholder="${esc(txt("issSearch", "Search issues..."))}" data-i18n-placeholder="issSearch" spellcheck="false"
            class="flex-1 min-w-0 text-xs px-2 py-1.5 border border-slate-200 rounded focus:outline-none focus:border-blue-300"/>
          <select data-scope class="hidden shrink-0 bg-white text-[11px] px-1 py-1.5 border border-slate-200 rounded"></select>
        </div>
        <div data-filterbar></div>
      </div>
      <div data-list class="flex-1 min-h-0 overflow-y-auto"></div>
    </div>
    <div data-pane-detail class="hidden flex-1 min-h-0 overflow-y-auto overflow-x-hidden"></div>`;
  host.appendChild(dock);
  // The dock sits inside #three-container, whose listeners (view cube,
  // picking) hit-test raw client coordinates: any event bubbling out of the
  // dock over the cube's bottom-right rect snaps the camera. Block ALL
  // pointer bleed-through here, inline — no dependency on load order.
  for (const ev of [
    "pointerdown", "pointerup", "pointermove", "pointercancel",
    "mousedown", "mouseup", "mousemove", "click", "dblclick", "wheel",
    "touchstart", "touchmove", "touchend",
  ]) {
    dock.addEventListener(ev, (e) => e.stopPropagation());
  }

  const $ = (s) => dock.querySelector(s);

  // outside-click closer for every popup INSIDE the dock (the dock blocks
  // bubbling to document, so document-level closers only cover the canvas)
  dock.addEventListener("click", (e) => {
    for (const pop of dock.querySelectorAll("[data-mvis-pop], [data-ldd-pop]")) {
      if (pop.classList.contains("hidden")) continue;
      const key = pop.dataset.lddPop;
      const btn = key != null
        ? dock.querySelector(`[data-ldd-btn="${key}"]`)
        : dock.querySelector("[data-mvis-btn]");
      if (!pop.contains(e.target) && !(btn && btn.contains(e.target)))
        pop.classList.add("hidden");
    }
  }, true);

  // label options: static discipline catalogue UNION tags of loaded models
  // UNION any custom labels already on topics (imported .bcf may carry more)

  // checkbox-dropdown for labels. selected: Set<string>; onChange fires per
  // toggle. Returns { html, wire(scopeEl) }.


  // project contacts feed the assignment and identity fields; issue
  // discipline labels sort matching teams first



  // shared helpers (coo-bcf-detail.js); dock-local wrappers keep call sites
  const labelsDropdown = (key, selected, onChange) => sharedLabelsDropdown(core, key, selected, onChange, () => render());
  const contactsDatalist = sharedContactsDatalist;
  // New issue form: label above the field (fieldRow puts it beside, too wide for half a dock)
  const cell = (label, inner) => `<label class="flex flex-col gap-1 min-w-0"><span class="text-[10px] font-semibold text-slate-500 uppercase">${label}</span>${inner}</label>`;
  const downscaleImage = sharedDownscale;
  const fieldRow = sharedFieldRow;

  let detail = null;         // shared topic detail component (edit view)
  let pendingMarker = null;  // {x,y,z} chosen in create mode
  let pendingLabels = new Set(); // disciplines picked in create mode
  let placingFor = null;     // "new" | topicGuid while the one-shot pick is armed

  // downscale site photos client-side: keeps IndexedDB and the exported
  // .bcf at sane sizes (max 1600 px, JPEG)


  // one-shot marker pick: next click on the model surface becomes the anchor
  function armMarkerPick(target) {
    const ctx = window.__cooBcfCtx;
    const canvas = ctx?.world?.renderer?.three?.domElement;
    if (!canvas || typeof ctx.raycastPoint !== "function") {
      alert(txt("issDockNeed3d", "Marker placement needs the 3D viewer."));
      return;
    }
    placingFor = target;
    canvas.style.cursor = "crosshair";
    const st = dock.querySelector("[data-marker-state]");
    if (st) st.textContent = txt("issDockClickSurface", "Click on the model surface to place the marker. Esc cancels.");
    const done = () => {
      canvas.style.cursor = "";
      canvas.removeEventListener("pointerdown", onPick, true);
      window.removeEventListener("keydown", onKey, true);
      placingFor = null;
    };
    const onKey = (e) => {
      if (e.key !== "Escape") return;
      done();
      if (target === "new") {
        const st = dock.querySelector("[data-marker-state]");
        if (st) st.textContent = pendingMarker ? txt("issDockMarkerPlaced", "Marker placed (dashed circle). Click Reposition Marker to adjust; it is saved with the issue.") : "";
      } else render();
    };
    const onPick = async (e) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      e.preventDefault();
      const target0 = placingFor;
      done();
      try {
        const hit = await ctx.raycastPoint(e.clientX, e.clientY);
        if (!hit?.point) {
          if (target0 === "new") { const st = dock.querySelector("[data-marker-state]"); if (st) st.textContent = txt("issDockNoHit", "No surface hit. Click Place marker again."); }
          else render();
          return;
        }
        const p = { x: hit.point.x, y: hit.point.y, z: hit.point.z };
        if (target0 === "new") {
          pendingMarker = p;
          showPreviewMarker(p); // visible right away, re-placeable
        } else core.setMarker(target0, p);
      } catch (err) {
        console.warn("[coo-bcf] marker pick failed", err);
      }
      if (target0 === "new") {
        // keep what the user typed: update the marker button and hint in place
        const b = dock.querySelector("[data-place-marker]");
        if (b) b.textContent = pendingMarker ? txt("issDockReposition", "Reposition Marker") : txt("issDockPlaceMarker", "Place marker on model");
        const st = dock.querySelector("[data-marker-state]");
        if (st) st.textContent = pendingMarker ? txt("issDockMarkerPlaced", "Marker placed (dashed circle). Click Reposition Marker to adjust; it is saved with the issue.") : "";
      } else {
        render();
        renderMarkers();
      }
    };
    canvas.addEventListener("pointerdown", onPick, true);
    window.addEventListener("keydown", onKey, true);
  }

  // ---- issue markers (circles anchored on the model) ----
  // OBF.Marker anchors HTML via CSS2D: constant screen size at any camera
  // distance by construction. One circle per topic with a stored anchor,
  // filled by status, click opens the issue in this dock.
  let markerHandles = []; // ids returned by marker.create (for disposal)
  let previewHandle = null; // temp circle shown while creating an issue
  // marker visibility by status; Done and Closed hidden by default
  const markerVisible = new Set(
    BCF_STATUSES.filter((s) => s !== "Done" && s !== "Closed"),
  );
  function markerComponent() {
    const ctx = window.__cooBcfCtx;
    if (!ctx?.components || !ctx?.OBF?.Marker) return null;
    try {
      const m = ctx.components.get(ctx.OBF.Marker);
      m.threshold = 10;
      return m;
    } catch { return null; }
  }
  function renderMarkers() {
    const ctx = window.__cooBcfCtx;
    const marker = markerComponent();
    if (!marker || !ctx?.world) return;
    // clear previous set
    for (const id of markerHandles) {
      try { marker.delete?.(id); } catch (e) { /* engine variant */ }
    }
    markerHandles = [];
    try { if (!markerHandles.length && typeof marker.dispose === "function" && marker.list?.size && !core.allMarkers().length) marker.dispose(); } catch (e) { }
    for (const { guid, x, y, z } of core.allMarkers()) {
      const t = core.bcf.list.get(guid);
      if (!t) continue;
      const color = BCF_MARKER_COLORS[t.status] || "#94a3b8";
      if (!markerVisible.has(t.status)) continue;
      const el = document.createElement("div");
      el.title = t.title;
      el.style.cssText =
        "width:20px;height:20px;border-radius:50%;border:2.5px solid #ffffff;" +
        "box-shadow:0 1px 4px rgba(0,0,0,0.45);cursor:pointer;background:" + color + ";";
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        selected = guid;
        creating = false;
        open();
        setTab("detail");
        render();
      });
      try {
        const id = marker.create(ctx.world, el, new ctx.THREE.Vector3(x, y, z));
        if (id !== undefined) markerHandles.push(id);
      } catch (err) {
        console.warn("[coo-bcf] marker create failed", err);
      }
    }
  }
  // temp circle at the pending create-mode anchor: the user SEES the pick
  // immediately and can re-place before the issue exists
  function showPreviewMarker(p) {
    const ctx = window.__cooBcfCtx;
    const marker = markerComponent();
    if (!marker || !ctx?.world) return;
    clearPreviewMarker();
    const el = document.createElement("div");
    el.title = txt("issDockPreviewMarker", "New issue marker (not saved yet)");
    el.style.cssText =
      "width:20px;height:20px;border-radius:50%;background:rgba(99,102,241,0.85);" +
      "border:2.5px dashed #ffffff;box-shadow:0 1px 4px rgba(0,0,0,0.45);";
    try {
      previewHandle = marker.create(ctx.world, el, new ctx.THREE.Vector3(p.x, p.y, p.z));
    } catch (err) { console.warn("[coo-bcf] preview marker failed", err); }
  }
  function clearPreviewMarker() {
    if (previewHandle == null) return;
    try { markerComponent()?.delete?.(previewHandle); } catch (e) { /* engine variant */ }
    previewHandle = null;
  }

  // camera flight to a marker point (Show button)
  async function flyToPoint(p) {
    try {
      const ctx = window.__cooBcfCtx;
      const cam = ctx?.world?.camera;
      const cur = cam?.three?.position;
      if (cam?.controls?.setLookAt && cur) {
        // keep the current view direction, step back 8 m from the point
        const d = new ctx.THREE.Vector3(cur.x - p.x, cur.y - p.y, cur.z - p.z).normalize().multiplyScalar(8);
        await cam.controls.setLookAt(p.x + d.x, p.y + d.y, p.z + d.z, p.x, p.y, p.z, true);
        ctx.components.get(ctx.OBC.FragmentsManager)?.core?.update?.(true);
      }
    } catch (err) { console.warn("[coo-bcf] fly to marker failed", err); }
  }
  // markers follow store changes (status recolor, new topics, project switch)
  window.addEventListener("coo-bcf-changed", () => renderMarkers());

  // ---- marker visibility dropdown (by status; Done/Closed hidden by default) ----
  function renderMarkerVis() {
    const pop = $("[data-mvis-pop]");
    const count = $("[data-mvis-count]");
    if (!pop || !count) return;
    count.textContent =
      markerVisible.size === BCF_STATUSES.length ? "" : `(${markerVisible.size}/${BCF_STATUSES.length})`;
    pop.innerHTML = BCF_STATUSES
      .map(
        (s, i) => `<label class="flex items-center gap-2 px-1 py-0.5 rounded hover:bg-slate-50 cursor-pointer">
        <input type="checkbox" data-mvis-idx="${i}" ${markerVisible.has(s) ? "checked" : ""} class="accent-blue-600 shrink-0">
        <span class="inline-block w-2.5 h-2.5 rounded-full shrink-0" style="background:${BCF_MARKER_COLORS[s] || "#94a3b8"}"></span>
        <span class="truncate text-[11px]">${esc(s)}</span></label>`,
      )
      .join("");
  }
  dock.addEventListener("click", (e) => {
    if (e.target.closest("[data-mvis-btn]")) {
      e.stopPropagation();
      renderMarkerVis();
      $("[data-mvis-pop]").classList.toggle("hidden");
    }
  });
  dock.addEventListener("change", (e) => {
    const box = e.target.closest("[data-mvis-idx]");
    if (!box) return;
    e.stopPropagation();
    const s = BCF_STATUSES[Number(box.dataset.mvisIdx)];
    if (!s) return;
    box.checked ? markerVisible.add(s) : markerVisible.delete(s);
    renderMarkerVis();
    renderMarkers();
  });
  document.addEventListener("click", (e) => {
    if (document.documentElement.classList.contains("ifc-viewer-app") && e.target.closest("[data-theme-toggle], #theme-toggle")) return;
    if (!e.target.closest("[data-mvis-pop]") && !e.target.closest("[data-mvis-btn]"))
      $("[data-mvis-pop]")?.classList.add("hidden");
  });

  // ---- chips ----


  // ---- list ----
  function renderList() {
    // project mode: the viewer's scope (This federation / All), same as the board
    const sc = window.__cooBcfCde?.scope || null;
    const f = fstore.get(), fc = fctx();
    const items = core.query({ search }).filter((tp) => (!sc || sc.test(tp)) && matchesFilters(tp, f, fc));
    $("[data-list]").innerHTML = items.length
      ? items
          .map(
            (t) => `
        <div data-open="${esc(t.guid)}"
          class="flex items-center gap-2 px-3 py-2 text-xs cursor-pointer border-b border-slate-50 ${
            selected === t.guid ? "bg-blue-50" : "hover:bg-slate-50"
          }">
          <span class="px-1.5 py-0.5 rounded text-[9px] font-bold shrink-0 ${statusChipCls(t.status)}">${esc(t.status)}</span>
          <div class="flex-1 min-w-0">
            <div class="truncate font-medium text-slate-700">${core.numberOf?.(t.guid) ? `<span class="text-slate-400 font-semibold tabular-nums mr-1">${core.numberOf(t.guid)}</span>` : ""}${esc(t.title)}</div>
            <div class="flex items-center gap-1 mt-0.5">
              <span class="text-[9px] text-slate-400 font-semibold">${esc(t.type || "")}</span>
              ${[...(t.labels || [])].map((l) => `<span class="px-1 rounded bg-slate-100 text-slate-500 text-[8px] font-bold">${esc(l)}</span>`).join("")}
            </div>
          </div>
          <span class="text-[9px] shrink-0 ${
            !core.isClosed(t) && t.dueDate && new Date(t.dueDate) < new Date()
              ? "text-red-600 font-bold"
              : "text-slate-400"
          }">${dnice(t.dueDate)}</span>
        </div>`,
          )
          .join("")
      : `<p class="text-slate-400 italic text-center py-4 text-xs">${esc(txt("issNoMatch", "No issues match."))}</p>`;
  }

  // ---- detail ----


  // prefill for the create form (set by "Raise issue" from the clash review)
  let prefill = null; // { title, description, clash:{pairKey, clashKey, engine} }
  // the create form is rebuilt by render(); anything typed lives only in the
  // DOM, so re-renders (marker pick, model events) used to wipe it. The
  // draft is captured before every re-render while creating and restored
  // into the fresh inputs afterwards.
  const DRAFT_FIELDS = ["title", "description", "assignedTo", "dueDate", "type", "priority", "stage"];
  let draft = null;
  function captureDraft() {
    if (!creating) return;
    const d = {};
    for (const f of DRAFT_FIELDS) {
      const el = dock.querySelector(`[data-f="${f}"]`);
      if (el) d[f] = el.value;
    }
    if (Object.keys(d).length) draft = d;
  }
  function restoreDraft() {
    if (!creating || !draft) return;
    for (const f of DRAFT_FIELDS) {
      const el = dock.querySelector(`[data-f="${f}"]`);
      if (el && draft[f] !== undefined) el.value = draft[f];
    }
  }
  function renderDetail() {
    const hostEl = $("[data-pane-detail]");
    if (creating) {
      const ldd = labelsDropdown("new", pendingLabels);
      const pf = prefill || {};
      hostEl.innerHTML = `
      <div class="p-3 space-y-2 text-xs">
        <p class="font-bold text-slate-700">${esc(txt("issNew", "New issue"))}${pf.clash ? ` <span class="font-normal text-slate-400">${esc(txt("issDockFromClash", "(from clash)"))}</span>` : ""}</p>
        <input data-f="title" placeholder="${esc(txt("issColTitle", "Title"))}" value="${esc(pf.title || "")}" class="w-full px-2 py-1.5 border border-slate-200 rounded"/>
        <textarea data-f="description" placeholder="${esc(txt("issDescription", "Description"))}" rows="3"
          class="w-full px-2 py-1.5 border border-slate-200 rounded resize-none">${esc(pf.description || "")}</textarea>
        <input data-f="assignedTo" list="bcf-contacts-new" placeholder="${esc(txt("issAssignedToPh", "Assigned to"))}" autocomplete="off" class="w-full px-2 py-1.5 border border-slate-200 rounded"/>
        ${contactsDatalist("bcf-contacts-new", [...pendingLabels], core)}
        <!-- 2 columns, label ABOVE the field: a date field keeps its calendar icon inside the dock -->
        <div class="grid grid-cols-2 gap-x-2 gap-y-2">
          ${cell(esc(txt("issType", "Type")), `<select data-f="type" class="w-full min-w-0 bg-white px-2 py-1 border border-slate-200 rounded">
            ${BCF_TYPES.map((s) => `<option>${s}</option>`).join("")}</select>`)}
          ${cell(esc(txt("issPriority", "Priority")), `<select data-f="priority" class="w-full min-w-0 bg-white px-2 py-1 border border-slate-200 rounded">
            ${BCF_PRIORITIES.map((s) => `<option ${s === "Normal" ? "selected" : ""}>${s}</option>`).join("")}</select>`)}
          ${cell(esc(txt("issStage", "Stage")), `<select data-f="stage" class="w-full min-w-0 bg-white px-2 py-1 border border-slate-200 rounded">
            <option value=""></option>${BCF_STAGES.map((s) => `<option>${s}</option>`).join("")}</select>`)}
          ${cell(esc(txt("issDueDate", "Due date")), `<input data-f="dueDate" type="date" class="w-full min-w-0 px-2 py-1 border border-slate-200 rounded"/>`)}
        </div>
        ${fieldRow(esc(txt("issLabels", "Labels")), ldd.html)}
        <button data-place-marker
          class="w-full px-2 py-1.5 rounded border border-dashed border-blue-300 text-blue-600 font-semibold hover:bg-blue-50">
          ${esc(pendingMarker ? txt("issDockReposition", "Reposition Marker") : txt("issDockPlaceMarker", "Place marker on model"))}
        </button>
        <p data-marker-state class="text-[10px] text-slate-400">${pendingMarker ? esc(txt("issDockMarkerPlaced", "Marker placed (dashed circle). Click Reposition Marker to adjust; it is saved with the issue.")) : ""}</p>
        <p class="text-[10px] text-slate-400">${esc(txt("issDockAutoAttach", "Camera, current selection and a screenshot are attached automatically."))}</p>
        <div class="flex gap-2">
          <button data-create class="px-3 py-1.5 rounded bg-blue-600 text-white font-semibold hover:bg-blue-700">${esc(txt("issDockCreate", "Create"))}</button>
          <button data-cancel class="px-3 py-1.5 rounded border border-slate-300 text-slate-600 hover:bg-slate-50">${esc(txt("btnCancel", "Cancel"))}</button>
        </div>
      </div>`;
      ldd.wire(hostEl);
      return;
    }
    const t = selected ? core.bcf.list.get(selected) : null;
    if (!t) {
      hostEl.innerHTML =
        `<p class="text-slate-400 italic text-center py-8 text-xs">${esc(txt("issDockSelect", "Select an issue above, or create one."))}</p>`;
      detail = null;
      return;
    }
    // shared detail component (same view as the Issue Management drawer).
    // The create form replaces the pane's innerHTML, which detaches the
    // component's mount: remount whenever it is no longer in the pane.
    if (!detail || !hostEl.contains(detail.mount)) {
      hostEl.innerHTML = "";
      const mount = document.createElement("div");
      hostEl.appendChild(mount);
      detail = createTopicDetail(core, mount, {
        key: "dock",
        actions: {
          goTo: (g) => core.goToViewpoint(g),
          resnap: (g) => core.updateSnapshot(g),
          markerMove: (g) => armMarkerPick(g),
          markerDel: (g) => { core.setMarker(g, null); renderMarkers(); render(); },
          markerGoto: (g) => { const p = core.markerOf(g); if (p) flyToPoint(p); },
        },
      });
      detail.mount = mount;
    }
    detail.render(selected);
  }

  function renderScope() {
    const sel = $("[data-scope]");
    const sc = window.__cooBcfCde?.scope || null;
    if (!sel) return;
    sel.classList.toggle("hidden", !sc);
    if (!sc) return;
    const cur = sc.get();
    sel.innerHTML = sc.options().map((o) => `<option value="${esc(o.id)}"${o.id === cur ? " selected" : ""}>${esc(o.label)}</option>`).join("");
  }
  // language switch: the shell follows data-i18n, lists and forms re-render
  // (a draft being typed is captured and restored by render)
  document.addEventListener("languageLoaded", () => { if (dock.isConnected) { detail = null; render(); } });
  function render() {
    captureDraft();
    renderScope();
    filterBar?.render();
    renderList();
    renderDetail();
    restoreDraft();
    window.lucide?.createIcons?.();
  }

  // ---- events ----
  dock.addEventListener("click", async (e) => {
    const tabBtn = e.target.closest("[data-tab]");
    if (tabBtn) { setTab(tabBtn.dataset.tab); return; }

    const openRow = e.target.closest("[data-open]");
    if (openRow) { selected = openRow.dataset.open; creating = false; setTab("detail"); render(); return; }
    if (e.target.closest("[data-new]")) { creating = true; draft = null; prefill = null; setTab("detail"); render(); return; }
    if (e.target.closest("[data-cancel]")) {
      creating = false;
      prefill = null;
      draft = null;
      pendingMarker = null;
      clearPreviewMarker();
      setTab("list");
      render();
      return;
    }
    if (e.target.closest("[data-create]")) {
      const val = (n) => dock.querySelector(`[data-f="${n}"]`)?.value?.trim();
      const t = await core.createTopic({
        title: val("title"),
        description: val("description"),
        assignedTo: val("assignedTo"),
        dueDate: val("dueDate"),
        type: val("type"),
        priority: val("priority"),
        stage: val("stage"),
        labels: [...pendingLabels],
        marker: pendingMarker,
        clash: prefill?.clash || null,
      });
      if (!t) return;   // refused (project mode, no upload right on the issues folder): the form stays
      prefill = null;
      draft = null;
      pendingMarker = null;
      pendingLabels = new Set();
      clearPreviewMarker();
      renderMarkers();
      creating = false;
      selected = t.guid;
      setTab("detail");
      render();
      return;
    }
    if (e.target.closest("[data-place-marker]")) { armMarkerPick("new"); return; }
    if (e.target.closest("[data-close]")) close();
  });

  dock.addEventListener("change", (e) => {
    if (e.target.closest("[data-author]")) core.setAuthor(e.target.value);
  });
  // title/description also commit on blur via change; search is live:
  $("[data-search]").addEventListener("input", (e) => {
    search = e.target.value;
    renderList();
  });

  window.addEventListener("coo-bcf-changed", () => {
    if (dock.classList.contains("closed")) return;
    // a label popup is mid-selection: repaint would close it, wait
    if (dock.querySelector("[data-ldd-pop]:not(.hidden)")) return;
    render();
  });

  // ---- open/close (flyout button) ----
  const open = () => {
    // one panel at a time: close peers through their proper closers so
    // their toolbar buttons deactivate too (classifier included, so the
    // dock can open while the classifier is showing)
    if (window.__closePropertiesPanel) window.__closePropertiesPanel();
    else document.getElementById("prop-popup")?.classList.add("closed");
    if (window.__closeClassifierPanel) window.__closeClassifierPanel();
    else document.getElementById("classifier-popup")?.classList.add("closed");
    document.getElementById("settings-popup")?.classList.add("closed");
    dock.classList.remove("closed");
    btn.setAttribute("active", "");
    const auth = $("[data-author]");
    if (auth && !auth.value) auth.value = core.author || "";
    applyAccess();
    window.__cooBcfCde?.offerPublish?.();
    const dlMe = $("#bcf-contacts-me");
    if (dlMe)
      dlMe.innerHTML = contactOptions()
        .map((o) => `<option value="${esc(o.value)}">${esc(o.label)}</option>`)
        .join("");
    render();
    renderMarkers();
  };
  const close = () => { dock.classList.add("closed"); btn.removeAttribute("active"); };

  // project mode (M4): the author is the project member, and without an
  // upload right on the issues folder the dock is view-only
  function applyAccess() {
    const P = window.__cooBcfCde;
    const off = !!P && !P.canWrite;
    const ban = $("[data-bcf-noright]");
    if (ban) { ban.classList.toggle("hidden", !off); ban.textContent = off ? bcfText("noRight") : ""; }
    const nb = $("[data-new]");
    if (nb) { nb.disabled = off; if (off) nb.title = bcfText("noRight"); else nb.removeAttribute("title"); }
    const auth = $("[data-author]");
    if (auth && P) { auth.value = core.author || ""; auth.readOnly = true; }
  }
  window.addEventListener("coo-bcf-access", applyAccess);
  window.addEventListener("coo-bcf-project", () => { applyAccess(); render(); });

  // any other overlay panel becoming visible hides the dock
  {
    const others = ["prop-popup", "classifier-popup", "settings-popup"]
      .map((id) => document.getElementById(id))
      .filter(Boolean);
    if (others.length && "MutationObserver" in window) {
      const obs = new MutationObserver(() => {
        const anyOpen = others.some((el) => !el.classList.contains("closed"));
        if (anyOpen && !dock.classList.contains("closed")) close();
      });
      others.forEach((el) =>
        obs.observe(el, { attributes: true, attributeFilter: ["class"] }),
      );
    }
  }
  // no stopPropagation: the click must reach the Additional-tools flyout
  // so it closes itself like it does for every other menu item
  btn.addEventListener("click", () => {
    dock.classList.contains("closed") ? open() : close();
  });

  // clash review "Raise issue": open the create form prefilled and linked
  window.addEventListener("coo-bcf-new-from-clash", (e) => {
    const d = e.detail || {};
    prefill = { title: d.title || "", description: d.description || "", clash: d.clash || null };
    draft = null;
    pendingMarker = d.marker && isFinite(d.marker.x) ? { x: d.marker.x, y: d.marker.y, z: d.marker.z } : null;
    creating = true;
    open();
    setTab("detail");
    render();
  });

  dock.addEventListener("change", (e) => {
    const sel = e.target.closest?.("[data-scope]");
    if (sel) window.__cooBcfCde?.scope?.set(sel.value);
  });
  window.addEventListener("coo-bcf-scope-changed", () => render());
  filterBar = createFilterBar($("[data-filterbar]"), {
    store: fstore, compact: true, ctx: fctx,
    getTopics: () => { const sc = window.__cooBcfCde?.scope || null; return core.topics().filter((tp) => !sc || sc.test(tp)); },
  });
  fstore.subscribe(() => render());

  // external open request (Issue Management section's "open in 3D")
  window.addEventListener("coo-bcf-open-topic", (e) => {
    const guid = e.detail?.guid;
    if (!guid) return;
    selected = guid;
    creating = false;
    open();
    setTab("detail");
    render();
    core.goToViewpoint(guid);
  });

  return { open, close, render };
}
