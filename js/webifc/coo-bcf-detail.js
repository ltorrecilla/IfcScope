// ============================================================
// coo-bcf-detail.js — ONE topic detail view, TWO placements
// ------------------------------------------------------------
// The 3D dock (coo-bcf-panel.js) and the Issue Management section
// drawer (coo-bcf-board.js) render the same editable topic view:
// title, status, assignment, type/priority/stage, labels, marker,
// dates, description, snapshot, context banner, conversation with
// photo attachments. Both mount this factory, so a new field or a
// fix is written once. Placement differences are options:
//   - actions: { goTo, resnap, markerMove, markerGoto, markerDel }
//     any missing action hides its button (the section drawer has no
//     3D handles: it hands off with "Open in 3D" instead)
//   - onOpen3d: shown when provided (section placement)
// The detail owns its own state per mount (pending photo). Topic
// changes go through core.* and re-render via "coo-bcf-changed".
// Runs on the 3D core (coo-bcf.js) or the hub's file core
// (js/hub/hub-bcf-core.js): imports nothing that loads the 3D engine.
// Optional core hooks: contacts() (assignment list), modelCheck() returning
// null (no models loaded: the banner lists the models instead).
// ============================================================
import {
  BCF_STATUSES, BCF_TYPES, BCF_PRIORITIES, BCF_STAGES, BCF_DISCIPLINES, t, fmt,
} from "./coo-bcf-shared.js";

export const BCF_DETAIL_BUILD = 7; // v7: viewer theme toggles preserve discipline menus; v6: fields may shrink (no sideways scroll), contacts shown "Name - Company"; v5: v5: Federation row (admins reassign, everyone sees it); v4: v4: running issue number above the title; v3: a re-render keeps the field being edited (focus, text, caret), the reply text and the scroll position; v2: no 3D-engine import

export function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
export function dstr(d) {
  if (!d) return "";
  const x = d instanceof Date ? d : new Date(d);
  return isNaN(x) ? "" : x.toISOString().slice(0, 10);
}
export function dnice(d) {
  if (!d) return "-";
  const x = d instanceof Date ? d : new Date(d);
  return isNaN(x) ? "-" : x.toLocaleDateString();
}
export function chipCls(s) {
  const st = String(s || "").toLowerCase();
  if (st === "closed") return "bg-slate-200 text-slate-600";
  if (st === "done") return "bg-emerald-100 text-emerald-700";
  if (st === "in review") return "bg-violet-100 text-violet-700";
  if (st === "in progress") return "bg-sky-100 text-sky-700";
  return "bg-amber-100 text-amber-700";
}
export function fieldRow(label, inner) {
  // minmax(0, 1fr): a field (date, select) may shrink to its column, never widen the panel
  return `<div class="grid grid-cols-[84px_minmax(0,1fr)] items-center gap-2">
    <span class="text-[10px] font-semibold text-slate-500 uppercase">${label}</span>${inner}</div>`;
}

// downscale site photos client-side: keeps IndexedDB and the exported
// .bcf at sane sizes (max 1600 px, JPEG)
export function downscaleImage(file) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, 1600 / Math.max(img.width, img.height));
      const c = document.createElement("canvas");
      c.width = Math.round(img.width * scale);
      c.height = Math.round(img.height * scale);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      resolve(c.toDataURL("image/jpeg", 0.8));
    };
    img.onerror = () => resolve(null);
    img.src = URL.createObjectURL(file);
  });
}

// label options: static discipline catalogue UNION tags of loaded models
// UNION any custom labels already on topics (imported .bcf may carry more)
export function labelOptions(core) {
  const out = new Set(BCF_DISCIPLINES);
  try {
    const shared = window.__cooDisciplines?.() || window.liteAECO?.disciplines?.models?.() || [];
    for (const d of shared)
      if (d?.code) out.add(String(d.code).toUpperCase());
    for (const m of window.__cooModels?.list?.() || [])
      if (m.tag) out.add(String(m.tag).toUpperCase());
  } catch { /* no registry */ }
  for (const tp of core.topics()) for (const l of tp.labels || []) out.add(l);
  return [...out].sort();
}

// checkbox-dropdown for labels. selected: Set<string>; onChange fires per
// toggle; onClosedDirty fires once when the popup closes after changes.
// Returns { html, wire(scopeEl) }.
export function labelsDropdown(core, key, selected, onChange, onClosedDirty) {
  const html = `<div class="relative">
    <button data-ldd-btn="${key}" type="button"
      class="w-full flex items-center justify-between gap-1 px-2 py-1 border border-slate-200 rounded bg-white hover:border-slate-400 text-left">
      <span class="truncate" data-ldd-label>${selected.size ? esc([...selected].join(", ")) : esc(t("issDisciplinesPh", "Disciplines..."))}</span>
      <span class="text-slate-400 shrink-0">▾</span>
    </button>
    <div data-ldd-pop="${key}"
      class="hidden absolute z-30 mt-1 left-0 w-full max-h-44 overflow-y-auto bg-white border border-slate-200 rounded shadow-lg p-1.5 space-y-0.5">
    </div>
  </div>`;
  const wire = (scope) => {
    const btn = scope.querySelector(`[data-ldd-btn="${key}"]`);
    const pop = scope.querySelector(`[data-ldd-pop="${key}"]`);
    if (!btn || !pop) return;
    const refresh = () => {
      const opts = labelOptions(core);
      btn.querySelector("[data-ldd-label]").textContent =
        selected.size ? [...selected].join(", ") : t("issDisciplinesPh", "Disciplines...");
      pop.innerHTML = opts
        .map(
          (n, i) => `<label class="flex items-center gap-2 px-1 py-0.5 rounded hover:bg-slate-50 cursor-pointer">
          <input type="checkbox" data-ldd-idx="${i}" ${selected.has(n) ? "checked" : ""} class="accent-blue-600 shrink-0">
          <span class="truncate text-[11px]">${esc(n)}</span></label>`,
        )
        .join("");
      pop.__opts = opts;
    };
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      pop.classList.toggle("hidden");
      refresh();
    });
    let dirty = false;
    pop.addEventListener("change", (e) => {
      const box = e.target.closest("[data-ldd-idx]");
      if (!box) return;
      e.stopPropagation();
      const name = (pop.__opts || [])[Number(box.dataset.lddIdx)];
      if (!name) return;
      box.checked ? selected.add(name) : selected.delete(name);
      dirty = true;
      refresh();
      onChange?.();
    });
    document.addEventListener("click", (e) => {
      if (document.documentElement.classList.contains("ifc-viewer-app") && e.target.closest("[data-theme-toggle], #theme-toggle")) return;
      if (!pop.contains(e.target) && !btn.contains(e.target)) {
        const wasOpen = !pop.classList.contains("hidden");
        pop.classList.add("hidden");
        if (wasOpen && dirty) { dirty = false; onClosedDirty?.(); }
      }
    });
    refresh();
  };
  return { html, wire };
}

// project contacts feed the assignment field; issue discipline labels
// sort matching teams first
export function contactOptions(topicLabels = [], core = null) {
  const list = (core && typeof core.contacts === "function" ? core.contacts() : null) || window.__cooProject?.listContacts?.() || [];
  const labels = new Set([...topicLabels].map((l) => String(l).toUpperCase()));
  const score = (c) => ((c.disciplines || c.teams || []).some((t) => labels.has(String(t).toUpperCase())) ? 0 : 1);
  return list
    .slice()
    .sort((a, b) => score(a) - score(b) || a.name.localeCompare(b.name))
    .map((c) => ({
      value: c.mail || c.name,
      // shown next to the value while typing: typing a name or a mail finds it
      label: (c.name || c.mail) + (c.company ? " - " + c.company : ""),
    }));
}
export function contactsDatalist(id, topicLabels, core = null) {
  return `<datalist id="${id}">${contactOptions(topicLabels, core)
    .map((o) => `<option value="${esc(o.value)}">${esc(o.label)}</option>`)
    .join("")}</datalist>`;
}

// context banner: models expected, clash link, section planes (from the
// core's per-topic view context)
export function contextBanner(core, guid) {
  const c = core.contextOf?.(guid);
  if (!c) return "";
  const chk = core.modelCheck ? core.modelCheck(guid) : { missing: [], changed: [] };
  const lines = [];
  const disc = (m) => (m.tag ? `[${esc(m.tag)}] ` : "");
  const names = (list) => list.map((m) => disc(m) + esc(m.fileName)).join(", ");
  if (chk === null) {
    // no models loaded here (hub, meetings): say which ones the issue needs
    const fed = core.federationOf?.(guid);
    if (fed && (fed.name || fed.path)) lines.push(`<p class="text-slate-600"><b>${esc(t("issCtxFederation", "Federation:"))}</b> ${esc(fed.name || String(fed.path).split("/").pop())}</p>`);
    if (c.models?.length) lines.push(`<p class="text-slate-600"><b>${esc(t("issCtxModels", "Models:"))}</b> ${names(c.models)}</p>`);
  } else {
    if (chk.missing.length)
      lines.push(`<p class="text-amber-800"><b>${esc(t("issCtxNotLoaded", "Not loaded now:"))}</b> ${names(chk.missing)}. ${esc(t("issCtxNotLoadedTail", "The view was raised with these models visible."))}</p>`);
    if (chk.changed.length)
      lines.push(`<p class="text-amber-800"><b>${esc(t("issCtxChanged", "Changed since:"))}</b> ${names(chk.changed)} ${esc(t("issCtxChangedTail", "(different file size or date)."))}</p>`);
  }
  if (c.clash?.pairKey) {
    const store = typeof window.__clsStoreGet === "function" ? window.__clsStoreGet() : window.__clsStore;
    if (store) {
      const exists = store.getSet?.(c.clash.pairKey)?.clashes?.has?.(c.clash.clashKey);
      lines.push(exists
        ? `<p class="text-slate-600">${esc(t("issCtxClashLinked", "Linked to a clash: \"Go to viewpoint\" also restores the clash view (colours and context)."))}</p>`
        : `<p class="text-amber-800"><b>${esc(t("issCtxClashMissing", "Linked clash not found"))}</b> ${esc(t("issCtxClashMissingTail", "(resolved by a re-run, or the pair was never run in this session)."))}</p>`);
    } else lines.push(`<p class="text-slate-600">${esc(t("issCtxClashRaised", "Raised from a clash."))}</p>`);
  }
  if (c.planes?.length) lines.push(`<p class="text-slate-600">${esc(fmt(t("issCtxPlanes", "{n} section plane(s) stored with this issue."), { n: c.planes.length }))}</p>`);
  if (!lines.length && c.models?.length)
    lines.push(`<p class="text-slate-500">${esc(fmt(t("issCtxAllLoaded", "Raised with {n} model(s) visible, all loaded."), { n: c.models.length }))}</p>`);
  return lines.length
    ? `<div data-ctx-banner class="mx-3 mt-2 p-2 rounded border border-amber-200 bg-amber-50/60 text-[10px] leading-relaxed space-y-0.5">${lines.join("")}</div>`
    : "";
}

// ------------------------------------------------------------
// factory. host: element that receives the detail markup.
// options.actions: { goTo(guid), resnap(guid), markerMove(guid),
//   markerGoto(guid), markerDel(guid) } - each optional
// options.onOpen3d(guid): when set, an "Open in 3D" button shows
// options.dense: tighter paddings for the dock (default true)
// ------------------------------------------------------------
export function createTopicDetail(core, host, options = {}) {
  const actions = options.actions || {};
  let pendingImage = null;
  let guid = null;
  const $ = (s) => host.querySelector(s);

  /* Every save re-renders the detail (the core emits a change). Without
   * care that re-render wiped the field the user had just moved into
   * (focus lost, half-typed text replaced by the stored value): keep the
   * field being edited, its live text and caret, the unsent reply and the
   * scroll position across the re-render, for the SAME issue. */
  function uiState() {
    const a = document.activeElement;
    const inside = !!a && host.contains(a);
    const key = inside ? (a.dataset?.e ? "[data-e=\"" + a.dataset.e + "\"]" : a.hasAttribute?.("data-reply") ? "[data-reply]" : null) : null;
    let sc = host.parentElement;
    while (sc && sc !== document.body && !(sc.scrollHeight > sc.clientHeight && /(auto|scroll)/.test(getComputedStyle(sc).overflowY))) sc = sc.parentElement;
    return {
      guid, key,
      typing: !!key && (a.tagName === "TEXTAREA" || (a.tagName === "INPUT" && a.type !== "date")),
      value: key ? a.value : null,
      start: key ? a.selectionStart : null, end: key ? a.selectionEnd : null,
      reply: $("[data-reply]")?.value || "",
      scroller: sc && sc !== document.body ? sc : null,
      scrollTop: sc && sc !== document.body ? sc.scrollTop : 0,
    };
  }
  function restoreUi(ui) {
    if (!ui || ui.guid !== guid) return;
    const reply = $("[data-reply]");
    if (reply && ui.reply && !reply.value) reply.value = ui.reply;
    if (ui.key) {
      const el = $(ui.key);
      if (el) {
        if (ui.typing && ui.value != null) el.value = ui.value;   // the user's live text wins until it is committed
        try { el.focus({ preventScroll: true }); } catch { el.focus(); }
        if (ui.typing && ui.start != null) { try { el.setSelectionRange(ui.start, ui.end); } catch { /* not a text field */ } }
      }
    }
    if (ui.scroller) ui.scroller.scrollTop = ui.scrollTop;
  }

  // project mode: which federation the issue belongs to; admins may move it
  function federationRow(g) {
    if (typeof core.canReassign !== "function") return "";
    const cur = core.federationOf ? core.federationOf(g) : null;
    const curName = cur ? (cur.name || String(cur.path || "").split("/").pop().replace(/\.ltf$/i, "")) : t("issNoFederation", "No federation");
    if (!core.canReassign()) return fieldRow(esc(t("issFederation", "Federation")), `<span data-fed-name class="text-slate-600 truncate">${esc(curName)}</span>`);
    const list = core.federations ? core.federations() : [];
    const opts = list.map((f) => ({ value: f.path, label: f.name }));
    if (cur && cur.path && !opts.some((o) => o.value === cur.path)) opts.unshift({ value: cur.path, label: curName });
    return fieldRow(esc(t("issFederation", "Federation")), `<select data-fed class="w-full bg-white px-2 py-1 border border-slate-200 rounded" title="${esc(t("issFederationHint", "Admins: move the issue to another federation"))}">
        <option value="" ${!cur ? "selected" : ""}>${esc(t("issNoFederation", "No federation"))}</option>
        ${opts.map((o) => `<option value="${esc(o.value)}" ${cur && cur.path === o.value ? "selected" : ""}>${esc(o.label)}</option>`).join("")}</select>`);
  }

  // language switch: an attached detail view re-renders itself
  document.addEventListener("languageLoaded", () => { if (host.isConnected && guid) render(); });
  function render(g = guid) {
    const ui = uiState();
    guid = g;
    const tp = guid ? core.bcf.list.get(guid) : null;
    if (!tp) {
      host.innerHTML = `<p class="text-slate-400 italic text-center py-8 text-xs">${esc(t("issSelect", "Select an issue."))}</p>`;
      return;
    }
    const snap = core.snapshots.get(tp.guid);
    const comments = core.commentsOf(tp);
    const editLabels = new Set(tp.labels || []);
    const ldd = labelsDropdown(core, "edit-" + (options.key || "d"), editLabels,
      () => core.updateTopic(tp.guid, { labels: [...editLabels] }),
      () => render());
    const marker = core.markerOf(tp.guid);
    const can = (n) => typeof actions[n] === "function";
    host.innerHTML = `${contextBanner(core, tp.guid)}
    <div class="p-3 space-y-2 text-xs">
      ${typeof core.numberOf === "function" && core.numberOf(tp.guid) ? `<p data-number class="px-2 text-[10px] font-bold text-slate-400 uppercase tracking-wide">${esc(fmt(t("issNumber", "No. {n}"), { n: core.numberOf(tp.guid) }))}</p>` : ""}
      <input data-e="title" value="${esc(tp.title)}"
        class="w-full px-2 py-1.5 border border-transparent hover:border-slate-200 focus:border-blue-300 rounded font-bold text-slate-800 text-sm focus:outline-none"/>
      ${snap
        ? `<img data-snap src="${snap}" title="${esc(can("goTo") ? t("issSnapGoTo", "Click: go to viewpoint") : t("issSnapTitle", "Screenshot"))}"
             class="w-full rounded border border-slate-200 ${can("goTo") ? "cursor-pointer" : ""}"/>`
        : `<div class="w-full h-24 rounded border border-dashed border-slate-200 flex items-center justify-center text-slate-300 text-[10px]">${esc(t("issNoSnap", "no screenshot"))}</div>`}
      <div class="flex gap-2">
        ${typeof options.onOpen3d === "function"
          ? `<button data-open3d class="flex-1 px-2 py-1 rounded border border-blue-300 text-blue-700 hover:bg-blue-50 text-[10px] font-semibold">${esc(t("issOpen3d", "Open in 3D"))}</button>`
          : ""}
        ${can("goTo") ? `<button data-goto class="flex-1 px-2 py-1 rounded border border-slate-300 text-slate-600 hover:bg-slate-50 text-[10px] font-semibold">${esc(t("issGoTo", "Go to viewpoint"))}</button>` : ""}
        ${can("resnap") ? `<button data-resnap class="flex-1 px-2 py-1 rounded border border-slate-300 text-slate-600 hover:bg-slate-50 text-[10px] font-semibold">${esc(t("issResnap", "Update screenshot"))}</button>` : ""}
      </div>
      ${fieldRow(esc(t("issStatus", "Status")), `<select data-e="status" class="w-full bg-white px-2 py-1 border border-slate-200 rounded">
        ${BCF_STATUSES.map((s) => `<option ${s === tp.status ? "selected" : ""}>${s}</option>`).join("")}</select>`)}
      ${fieldRow(esc(t("issAssignedTo", "Assigned to")), `<input data-e="assignedTo" list="bcf-contacts-${esc(options.key || "d")}" value="${esc(tp.assignedTo || "")}" placeholder="-"
        class="w-full px-2 py-1 border border-slate-200 rounded"/>${contactsDatalist("bcf-contacts-" + (options.key || "d"), [...(tp.labels || [])], core)}`)}
      ${fieldRow(esc(t("issType", "Type")), `<select data-e="type" class="w-full bg-white px-2 py-1 border border-slate-200 rounded">
        ${BCF_TYPES.map((s) => `<option ${s === tp.type ? "selected" : ""}>${s}</option>`).join("")}</select>`)}
      ${fieldRow(esc(t("issPriority", "Priority")), `<select data-e="priority" class="w-full bg-white px-2 py-1 border border-slate-200 rounded">
        <option value="" ${!tp.priority ? "selected" : ""}></option>
        ${BCF_PRIORITIES.map((s) => `<option ${s === tp.priority ? "selected" : ""}>${s}</option>`).join("")}</select>`)}
      ${fieldRow(esc(t("issStage", "Stage")), `<select data-e="stage" class="w-full bg-white px-2 py-1 border border-slate-200 rounded">
        <option value="" ${!tp.stage ? "selected" : ""}></option>
        ${BCF_STAGES.map((s) => `<option ${s === tp.stage ? "selected" : ""}>${s}</option>`).join("")}</select>`)}
      ${fieldRow(esc(t("issLabels", "Labels")), ldd.html)}
      ${federationRow(tp.guid)}
      ${(can("markerMove") || can("markerGoto") || can("markerDel"))
        ? fieldRow(esc(t("issMarker", "Marker")), marker
          ? `<div class="flex gap-1">
              ${can("markerGoto") ? `<button data-marker-goto class="flex-1 px-2 py-1 rounded border border-slate-300 text-slate-600 hover:bg-slate-50 text-[10px] font-semibold">${esc(t("issMarkerShow", "Show"))}</button>` : ""}
              ${can("markerMove") ? `<button data-marker-move class="flex-1 px-2 py-1 rounded border border-slate-300 text-slate-600 hover:bg-slate-50 text-[10px] font-semibold">${esc(t("issMarkerMove", "Move"))}</button>` : ""}
              ${can("markerDel") ? `<button data-marker-del class="px-2 py-1 rounded border border-red-200 text-red-500 hover:bg-red-50 text-[10px] font-semibold">×</button>` : ""}
            </div>`
          : (can("markerMove") ? `<button data-marker-move class="w-full px-2 py-1 rounded border border-dashed border-blue-300 text-blue-600 hover:bg-blue-50 text-[10px] font-semibold">${esc(t("issMarkerPlace", "Place marker"))}</button>` : `<span class="text-slate-400">${esc(t("issMarkerNone", "none"))}</span>`))
        : (marker ? fieldRow(esc(t("issMarker", "Marker")), `<span class="text-slate-600">${esc(t("issMarkerPlaced", "placed (see 3D)"))}</span>`) : "")}
      ${fieldRow(esc(t("issStartDate", "Start date")), `<span class="text-slate-600">${dnice(tp.creationDate)}</span>`)}
      ${fieldRow(esc(t("issDueDate", "Due date")), `<input data-e="dueDate" type="date" value="${dstr(tp.dueDate)}"
        class="w-full px-2 py-1 border border-slate-200 rounded"/>`)}
      <textarea data-e="description" rows="3" placeholder="${esc(t("issDescription", "Description"))}"
        class="w-full px-2 py-1.5 border border-slate-200 rounded resize-none">${esc(tp.description || "")}</textarea>
      <div class="border-t border-slate-100 pt-2">
        <p class="text-[10px] font-semibold text-slate-500 uppercase mb-1">${esc(fmt(t("issConversation", "Conversation ({n})"), { n: comments.length }))}</p>
        <div class="space-y-1.5 mb-2">
          ${comments
            .map((c) => {
              const mine = c.author && c.author === core.author;
              const img = core.commentImage(c);
              return `<div class="text-[11px] rounded-lg px-2 py-1.5 ${mine ? "bg-blue-50 ml-4" : "bg-slate-50 mr-4"}">
                <div class="flex items-baseline justify-between gap-2">
                  <span class="font-semibold ${mine ? "text-blue-600" : "text-slate-600"} truncate">${esc(c.author || t("issUnknownAuthor", "unknown"))}</span>
                  <span class="text-slate-400 text-[9px] shrink-0">${c.date ? dnice(c.date) : ""}</span>
                </div>
                ${c.comment && c.comment !== "(photo)" ? `<div class="text-slate-700 whitespace-pre-wrap break-words">${esc(c.comment)}</div>` : ""}
                ${img ? `<img src="${img}" data-cimg class="mt-1 rounded border border-slate-200 max-h-40 cursor-pointer" title="${esc(t("issPhotoOpen", "Click to open full size"))}"/>` : ""}
              </div>`;
            })
            .join("") || `<p class="text-slate-300 italic text-[10px]">${esc(t("issNoComments", "No comments yet. Start the conversation."))}</p>`}
        </div>
        <div data-attach-preview class="hidden mb-1 relative">
          <img class="rounded border border-slate-200 max-h-24"/>
          <button data-attach-clear class="absolute top-1 right-1 w-4 h-4 rounded-full bg-slate-700 text-white text-[9px] leading-none">×</button>
        </div>
        <div class="flex items-center gap-1">
          <input data-reply placeholder="${esc(fmt(t("issReplyAs", "Reply as {who}..."), { who: core.author || "user" }))}" spellcheck="false"
            class="flex-1 min-w-0 px-2 py-1.5 border border-slate-200 rounded text-[11px] focus:outline-none focus:border-blue-300"/>
          <button data-attach title="${esc(t("issAttach", "Attach a photo (site picture, detail, sketch)"))}"
            class="px-2 py-1.5 rounded border border-slate-300 text-slate-500 hover:bg-slate-50"><i data-lucide="image" class="w-3.5 h-3.5"></i></button>
          <button data-send class="px-2.5 py-1.5 rounded bg-slate-700 text-white text-[10px] font-semibold hover:bg-slate-800">${esc(t("issSend", "Send"))}</button>
        </div>
        <input data-attach-file type="file" accept="image/*" class="hidden"/>
      </div>
    </div>`;
    ldd.wire(host);
    // keep a pending photo preview across re-renders
    if (pendingImage) {
      const pv = $("[data-attach-preview]");
      if (pv) { pv.querySelector("img").src = pendingImage; pv.classList.remove("hidden"); }
    }
    window.lucide?.createIcons?.();
    restoreUi(ui);
  }

  // ---- events (scoped to the host) ----
  host.addEventListener("click", async (e) => {
    if (!guid) return;
    if (e.target.closest("[data-open3d]")) { options.onOpen3d?.(guid); return; }
    if (e.target.closest("[data-goto]") || e.target.closest("[data-snap]")) { actions.goTo?.(guid); return; }
    if (e.target.closest("[data-resnap]")) { actions.resnap?.(guid); return; }
    if (e.target.closest("[data-send]")) {
      const input = $("[data-reply]");
      if (input?.value.trim() || pendingImage) {
        await core.addComment(guid, input?.value || "", pendingImage);
        if (input) input.value = "";
        pendingImage = null;
      }
      return;
    }
    if (e.target.closest("[data-attach]")) { $("[data-attach-file]")?.click(); return; }
    if (e.target.closest("[data-attach-clear]")) {
      pendingImage = null;
      $("[data-attach-preview]")?.classList.add("hidden");
      return;
    }
    const cimg = e.target.closest("[data-cimg]");
    if (cimg) { window.open(cimg.src, "_blank"); return; }
    if (e.target.closest("[data-marker-move]")) { actions.markerMove?.(guid); return; }
    if (e.target.closest("[data-marker-del]")) { actions.markerDel?.(guid); return; }
    if (e.target.closest("[data-marker-goto]")) { actions.markerGoto?.(guid); return; }
  });
  host.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.target.closest("[data-reply]")) { e.preventDefault(); $("[data-send]")?.click(); }
  });
  host.addEventListener("change", async (e) => {
    const file = e.target.closest("[data-attach-file]");
    if (file && file.files?.[0]) {
      pendingImage = await downscaleImage(file.files[0]);
      file.value = "";
      const pv = $("[data-attach-preview]");
      if (pv && pendingImage) { pv.querySelector("img").src = pendingImage; pv.classList.remove("hidden"); }
      return;
    }
    const fs = e.target.closest("[data-fed]");
    if (fs && guid) { const g = guid, v = fs.value; setTimeout(() => core.setFederation?.(g, v || null), 0); return; }
    const f = e.target.closest("[data-e]");
    if (!f || !guid) return;
    const key = f.dataset.e;
    const value = key === "labels" ? f.value.split(",").map((s) => s.trim()).filter(Boolean) : f.value;
    // commit AFTER the browser moved the focus (Tab / click into the next
    // field): the re-render then sees and keeps the field the user went to
    const g = guid;
    setTimeout(() => core.updateTopic(g, { [key]: value }), 0);
  });

  return {
    render,
    get guid() { return guid; },
    set guid(g) { guid = g; },
    hasOpenPopup: () => !!host.querySelector("[data-ldd-pop]:not(.hidden)"),
  };
}
