// ============================================================
// rel-panel.js — Model Relationships: section UI (R3)
//
// Phase A skeleton: three scenario cards with role selectors and
// prerequisite checks against the stored clash sets. Run buttons land in
// Phase B (S1), C (S3) and D (S2); results write into the External Data
// overlay under discipline "COO".
//
// Build 3: stable full re-renders. Every change rebuilds the cards, and
// the lists fill in asynchronously afterwards; that used to shrink the
// page for a moment (the page scroll clamped up = the "jump") and reset
// every list to its first row. Now: the cards keep their height until the
// lists are filled, list scroll positions are remembered from the user's
// own scrolling and restored after filling, focus returns to the clicked
// checkbox, and back-to-back changes render once.
// ============================================================

import { initClsStore, isClashableClass } from "./cls-store.js";
import { isModelIdAlias } from "./ext-match.js";
import { initRelStore } from "./rel-store.js";
import { buildRelationshipsWorkbook, useCaseOf } from "./rel-file.js";
import { runRoomsScenario } from "./rel-rooms.js";
import {
  collectClashElements, runPairClash, pairTransform, applyMat4Point, CLS_EXCLUDED_CLASSES,
} from "./cls-engine.js";
import {
  requiredPairsS1, requiredPairsS2, requiredPairsS3, missingPairs,
  buildGuidIndex, evaluateScenario1, evaluateScenario3, evaluateScenario2Assoc,
  setFingerprints, isResultStale, pairsMissingSideInfo, clashingClasses,
  assignRooms, roomRows, roomContentRows,
} from "./rel-engine.js";

// Federation mode: after a run, THAT use case's results are written to
// <coordination folder>/data/<coordination>_Relationships_<Suffix>.xlsx
// (derived, overwritten each run of that use case, old copy archived by
// ctx.writeFile). Other use cases' files are never touched. Returns the
// sentence appended to the run's status line ("" outside federation mode).
export async function saveRelationshipsFile(scenario, win = window) {
  const ctx = win.__cdeCtx;
  const uc = useCaseOf(scenario);
  if (!uc || !ctx || ctx.kind !== "federation" || typeof ctx.relationshipsFile !== "function") return "";
  const rel = ctx.relationshipsFile(uc.suffix);
  const store = win.__extOverlay?.panel?.store;
  if (!rel || !store) return "";
  const X = win.XLSX;
  if (!X) return t("relNotSavedNoXlsx", " Not saved to the project: Excel library not loaded.");
  const folder = rel.split("/").slice(0, -1).join("/");
  try {
    if (typeof ctx.canUpload === "function") {
      let can = true;
      try { can = await ctx.canUpload(folder); } catch { can = true; }   // the write decides
      if (!can) return t("relNotSavedNoWrite", " Not saved to the project: no write access to {folder}.", { folder });
    }
    const built = buildRelationshipsWorkbook(store.state, X, {
      federation: (ctx.ltf && (ctx.ltf.name || ctx.ltf.id)) || "", author: ctx.author || "",
    }, { groups: [uc.group] });
    if (!built) return "";
    const buf = X.write(built.wb, { bookType: "xlsx", type: "array", compression: true });
    await ctx.writeFile(rel, buf);
    if (typeof ctx.appendEvents === "function") {
      ctx.appendEvents([{
        type: "report.save", target: rel,
        payload: { kind: "relationships", useCase: uc.suffix, federationId: (ctx.ltf && ctx.ltf.id) || "", file: rel.split("/").pop(), rows: built.rows },
      }]).catch((err) => console.warn("[rel] report.save event failed", err));
    }
    return t("relSaved", " Saved to the project: {path}.", { path: rel });
  } catch (err) {
    console.warn("[rel] relationships file not written", err);
    return err && err.readOnly
      ? t("relNotSavedNoWrite", " Not saved to the project: no write access to {folder}.", { folder })
      : t("relNotSaved", " Not saved to the project: {msg}.", { msg: err?.message || err });
  }
}

export const REL_PANEL_BUILD = 5; // 5: roles read through the LOADED models (stale names of another federation ignored, defaults re-seed); 4: page scroll pinned too (scroll anchoring off); 3: no page jump / list reset on checkbox clicks (height lock, scroll + focus memory, coalesced renders)

// UI text: page dictionary (lang/<code>/ifc-viewer-audit.js), English
// fallback; {name} placeholders filled from vars
function t(key, fallback, vars) {
  const d = (typeof window !== "undefined" && window.BASE_PAGE) || {};
  let v = d[key] || fallback;
  if (typeof v === "function") return v(vars);
  if (vars) v = String(v).replace(/\{(\w+)\}/g, (m, x) => (vars[x] != null ? String(vars[x]) : m));
  return v;
}
/* first sentence of a use case description (plain text, "e.g." / "i.e."
 * are not sentence ends): the collapsed header's summary */
export function firstSentence(hint) {
  const txt = String(hint || "").replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim();
  const m = txt.match(/^.*?(?<!\be\.g|\bi\.e)[.!?](?=\s+[A-Z(]|$)/);
  return m ? m[0] : txt;
}

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function initRelPanel(host) {
  if (host.__relPanelRender) return;
  const relStore = initRelStore();
  // Roles are read through the models loaded NOW: a stored name of a model
  // that is not here (another federation, a dropped model) never feeds the
  // required pairs, and the next edit of that role drops it for good.
  // Nothing loaded yet: roles pass through untouched.
  const REL_MODEL_FIELDS = ["hosts", "targets", "parentModels", "childModels", "pipes", "walls", "roomModels"];
  const rel = Object.assign({}, relStore, {
    getRoles(scenario) {
      const r = relStore.getRoles(scenario);
      const loaded = new Set((window.__cooModels?.list?.() || []).map((m) => m.fileName));
      if (!loaded.size) return r;
      for (const f of REL_MODEL_FIELDS)
        if (Array.isArray(r[f])) r[f] = r[f].filter((n) => loaded.has(n));
      return r;
    },
  });
  const cls = initClsStore();

  host.innerHTML = `
  <div class="flex-1 min-h-0 overflow-y-auto w-full">
    <div class="max-w-5xl mx-auto p-6 space-y-4" data-rel-root>
      <div class="flex items-center justify-between">
        <h2 class="text-base font-bold text-slate-800" data-i18n="relTitle">${esc(t("relTitle", "Model Relationships"))}</h2>
        <div class="flex items-center gap-2 text-xs">
          <button type="button" data-uc-all="open" class="px-2 py-0.5 rounded border border-slate-300 text-slate-600 font-semibold hover:bg-slate-50" data-i18n="relExpandAll">${esc(t("relExpandAll", "Expand all"))}</button>
          <button type="button" data-uc-all="close" class="px-2 py-0.5 rounded border border-slate-300 text-slate-600 font-semibold hover:bg-slate-50 mr-2" data-i18n="relCollapseAll">${esc(t("relCollapseAll", "Collapse all"))}</button>
          <label class="text-slate-500 font-semibold" data-i18n="relMinDepth">${esc(t("relMinDepth", "Min. depth"))}</label>
          <input data-rel-mindepth type="number" min="0" step="1"
            class="w-14 px-1.5 py-0.5 border border-slate-300 rounded text-right text-[11px]"/>
          <span class="text-slate-400">mm</span>
        </div>
      </div>
      <p class="text-xs text-slate-500" data-i18n="relIntro">${t("relIntro", "Derives element relationships from the stored clash runs and shows the findings read-only in External Data (discipline COO), never in the IFC. In a coordination each use case is saved after its run to its own file, data/&lt;coordination&gt;_Relationships_&lt;use case&gt;.xlsx. Grazing contacts below the minimum depth are ignored.")}</p>
      <div data-rel-cards class="space-y-4"></div>
    </div>
  </div>`;

  const $ = (s) => host.querySelector(s);

  // ---- render stability (build 3) ----
  // List scroll positions come from the USER's scrolling (scroll does not
  // bubble: capture), not from a read at render time: a second render that
  // lands before the lists are filled would read 0 and lose the position.
  const scrollMem = {}; // data-keep-scroll key -> scrollTop
  host.addEventListener("scroll", (e) => {
    const el = e.target;
    if (el && el.nodeType === 1 && el.hasAttribute("data-keep-scroll") && el.isConnected)
      scrollMem[el.getAttribute("data-keep-scroll")] = el.scrollTop;
  }, true);
  function restoreScroll() {
    for (const el of host.querySelectorAll("[data-keep-scroll]")) {
      const v = scrollMem[el.getAttribute("data-keep-scroll")];
      if (v && el.scrollTop !== v) el.scrollTop = v;
    }
  }
  host.__restoreScroll = restoreScroll; // older call sites
  // the focused control inside the cards, by its data-s*/data-rel* attribute
  function focusKey() {
    const a = document.activeElement;
    if (!a || !host.contains(a) || !a.attributes) return null;
    for (const at of a.attributes) {
      if (/^data-(s\d|rel)/.test(at.name)) return [at.name, at.value];
    }
    return null;
  }
  function restoreFocus(key) {
    if (!key) return;
    const [name, value] = key;
    const sel = value === "" ? `[${name}]` : `[${name}="${(window.CSS && CSS.escape) ? CSS.escape(value) : value}"]`;
    const el = host.querySelector(sel);
    if (el && document.activeElement !== el) {
      try { el.focus({ preventScroll: true }); } catch { /* not focusable */ }
    }
  }
  // back-to-back changes (a role write fires rel-changed AND asks for a
  // render): one render per task
  let renderQueued = false;
  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    queueMicrotask(() => { renderQueued = false; render(); });
  }
  let renderToken = 0;

  // The PAGE scroll (the panel's own scroller and any ancestor, up to the
  // document) must not move either. Rebuilding the cards removes the node
  // the browser anchored its scroll to (CSS scroll anchoring), so it picks
  // another one and shifts the page: the small "jump to the next step".
  // Anchoring is switched off on the panel scroller, and every scrolling
  // ancestor is put back where it was, unless the user scrolled meanwhile.
  const panelScroller = host.firstElementChild;
  if (panelScroller) panelScroller.style.overflowAnchor = "none";
  let userScrollAt = 0;
  const markUserScroll = () => { userScrollAt = performance.now(); };
  for (const ev of ["wheel", "touchmove"]) window.addEventListener(ev, markUserScroll, { passive: true, capture: true });
  // keys that scroll the page (Space on a checkbox toggles it: not a scroll)
  window.addEventListener("keydown", (e) => {
    const tag = e.target && e.target.tagName;
    if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
    if (/^(PageUp|PageDown|Home|End|ArrowUp|ArrowDown| )$/.test(e.key)) markUserScroll();
  }, { passive: true, capture: true });
  function pageScrollers(from) {
    const out = [];
    for (let el = from && from.parentElement; el; el = el.parentElement) {
      if (el.scrollHeight <= el.clientHeight + 1) continue;
      const oy = getComputedStyle(el).overflowY;
      if (oy === "auto" || oy === "scroll") out.push(el);
    }
    const doc = document.scrollingElement;
    if (doc && !out.includes(doc)) out.push(doc);
    return out.map((el) => [el, el.scrollTop]);
  }
  function restorePage(saved, since) {
    if (userScrollAt > since) return; // the user moved on: never fight them
    for (const [el, top] of saved) if (el.scrollTop !== top) el.scrollTop = top;
  }

  // async attribute sampling, cached per model+class
  const _attrCache = new Map();  // fileName + "::" + cls -> [{path,label,fillRatio}]
  async function attrsOf(fileName, cls) {
    const key = fileName + "::" + cls;
    if (_attrCache.has(key)) return _attrCache.get(key);
    const src = extSourceOf(fileName);
    if (!src) return null;
    const list = await src.listKeyCandidates(cls);
    _attrCache.set(key, list || []);
    return list || [];
  }

  // model choices come from the coordination registry, labeled with their
  // discipline tag; role values are FILE NAMES (clash pairKey identity)
  function modelChoices() {
    return (window.__cooModels?.list?.() || []).map((m) => ({
      fileName: m.fileName,
      label: (m.tag ? "[" + String(m.tag).toUpperCase() + "] " : "") + m.fileName,
      tag: String(m.tag || "").toUpperCase(),
    }));
  }
  function modelSelect(attr, value, { placeholder = t("relSelectModel", "Select model…") } = {}) {
    const opts = modelChoices();
    return `<select ${attr}
      class="w-full bg-white px-1.5 py-1 text-[11px] border border-slate-200 rounded">
      <option value="" ${value ? "" : "selected"} disabled>${esc(placeholder)}</option>
      ${opts.map((m) =>
        `<option value="${esc(m.fileName)}" ${m.fileName === value ? "selected" : ""}>${esc(m.label)}</option>`,
      ).join("")}
    </select>`;
  }
  // multi-model role picker: EVERY role accepts several models (projects
  // with several buildings per discipline)
  function modelChecks(attr, selected) {
    const opts = modelChoices();
    if (!opts.length) return `<p class="text-[11px] text-slate-400 italic">${esc(t("relNoModels", "No models loaded."))}</p>`;
    const sel = selected || [];
    return `<div data-keep-scroll="${attr}" class="max-h-28 overflow-y-auto border border-slate-100 rounded p-1">` + opts
      .map(
        (m, i) => `<label class="flex items-center gap-2 px-1 py-0.5 rounded hover:bg-slate-50 cursor-pointer">
        <input type="checkbox" ${attr}="${i}" ${sel.includes(m.fileName) ? "checked" : ""} class="accent-blue-600 shrink-0">
        <span class="truncate text-[11px]">${esc(m.label)}</span></label>`,
      )
      .join("") + "</div>";
  }
  function classesInput(attr, list) {
    return `<input ${attr} value="${esc((list || []).join(", "))}"
      class="w-full px-1.5 py-1 text-[11px] border border-slate-200 rounded" placeholder="${esc(t("relClassesPh", "IFC classes, comma separated"))}"/>`;
  }
  function resultLine(scenario) {
    const res = rel.getResult(scenario);
    if (!res) return "";
    // S4 reads geometry, not clash runs: no clash-based staleness
    const stale = scenario === "s4" || scenario === "s5" ? false : isResultStale(res, cls.listSets());
    const when = new Date(res.ranAt).toLocaleString();
    return `<p class="text-[11px] ${stale ? "text-amber-600" : "text-slate-500"}">
      ${esc(t("relLastRunLine", "Last run {date}: {n} row(s) written to External Data (COO).", { date: when, n: res.rows }))}
      ${stale ? esc(t("relStaleLine", "STALE: an underlying clash run changed, re-run to refresh.")) : ""}</p>`;
  }
  function s3Ready(r3) {
    if (!(r3.pipes || []).length || !(r3.walls || []).length || !(r3.hosts || []).length) return false;
    const req = requiredPairsS3(r3);
    if (!req.length) return false;
    return missingPairs(req, cls.listSets()).length === 0;
  }
  function s2Ready(r2) {
    if (!(r2.parentModels || []).length || !(r2.childModels || []).length) return false;
    if (!r2.parentClass || !r2.childClass || !(r2.props || []).length) return false;
    const req = requiredPairsS2(r2);
    if (!req.length) return false;
    return missingPairs(req, cls.listSets()).length === 0;
  }
  function s1Ready(r1) {
    if (!(r1.hosts || []).length || !r1.targets.length || !r1.voidClasses.length) return false;
    const req = requiredPairsS1(r1);
    if (!req.length) return false;
    return missingPairs(req, cls.listSets()).length === 0;
  }

  const pairLabel = (k) => String(k).replace("\u001F", " × ");
  function prereqLine(requiredKeys) {
    if (!requiredKeys.length)
      return `<p class="text-[11px] text-slate-400">${esc(t("relAssignRoles", "Assign the roles above to see the required clash pairs."))}</p>`;
    const sets = cls.listSets();
    const missing = missingPairs(requiredKeys, sets);
    if (missing.length)
      return `<p class="text-[11px] text-amber-600 font-semibold">
        ${esc(t("relMissingRuns", "Missing clash runs: {list}. Run them in Model Coordination first.", { list: missing.map(pairLabel).join(", ") }))}</p>`;
    const legacy = pairsMissingSideInfo(sets, requiredKeys);
    if (legacy.length)
      return `<p class="text-[11px] text-amber-600 font-semibold">
        ${esc(t("relLegacyRuns", "Stored by an older version (side info missing): {list}. Force re-run those pairs in Model Coordination first.", { list: legacy.map(pairLabel).join(", ") }))}</p>`;
    return `<p class="text-[11px] text-emerald-600 font-semibold">${esc(t("relPairsOk", "All required clash pairs are available."))}</p>`;
  }

  // ---- collapsed use cases: title + first sentence + status; open state
  //      remembered (the cards are rebuilt on every change) ----
  const OPEN_KEY = "liteaeco_rel_uc_open";
  const openUc = new Set();
  try { for (const k of JSON.parse(localStorage.getItem(OPEN_KEY) || "[]")) openUc.add(String(k)); } catch { /* private mode */ }
  const saveOpen = () => { try { localStorage.setItem(OPEN_KEY, JSON.stringify([...openUc])); } catch { /* private mode */ } };
  const running = new Set();           // use cases running now
  let states = {};                     // key -> { tone, text } for the headers
  const TONES = {
    grey: "bg-slate-100 text-slate-500", amber: "bg-amber-50 text-amber-700 border border-amber-200",
    green: "bg-emerald-50 text-emerald-700 border border-emerald-200", blue: "bg-blue-50 text-blue-700 border border-blue-200",
  };
  function ucState(key, ready, requiredKeys) {
    if (running.has(key)) {
      const live = $(`[data-${key}-status]`)?.textContent?.trim();
      return { tone: "blue", text: live || t("relStateRunning", "Running...") };
    }
    const res = rel.getResult(key);
    if (res) {
      const stale = key === "s4" || key === "s5" ? false : isResultStale(res, cls.listSets());
      if (stale) return { tone: "amber", text: t("relStateStale", "Stale: re-run") };
      return { tone: "grey", text: t("relStateLastRun", "Last run {date} - {n} rows", { date: new Date(res.ranAt).toLocaleDateString(), n: res.rows }) };
    }
    if (ready) return { tone: "green", text: t("relStateReady", "Ready") };
    if (requiredKeys && requiredKeys.length && missingPairs(requiredKeys, cls.listSets()).length)
      return { tone: "amber", text: t("relStateMissing", "Missing clash runs") };
    return { tone: "grey", text: t("relStateNotSetUp", "Not set up") };
  }
  const stateTag = (key) => {
    const st = states[key] || { tone: "grey", text: "" };
    return `<span data-uc-state="${key}" class="shrink-0 max-w-[16rem] truncate px-2 py-0.5 rounded-full text-[10px] font-semibold ${TONES[st.tone]}" title="${esc(st.text)}">${esc(st.text)}</span>`;
  };
  function card(title, hint, bodyHtml, runAttr, runEnabled, runLabel) {
    const key = (String(runAttr).match(/data-(s\d+)-run/) || [])[1] || title;
    return `<details data-uc="${esc(key)}" class="group bg-white rounded border border-slate-200 shadow-sm"${openUc.has(key) ? " open" : ""}>
      <summary class="cursor-pointer select-none list-none flex items-start gap-2 px-4 py-3">
        <span class="text-slate-400 text-[10px] mt-0.5 transition-transform group-open:rotate-90">&#9654;</span>
        <span class="flex-1 min-w-0">
          <span class="block text-xs font-bold text-slate-600">${esc(title)}</span>
          <span data-uc-brief class="block text-[11px] text-slate-500 line-clamp-2 group-open:hidden">${esc(firstSentence(hint))}</span>
        </span>
        ${stateTag(key)}
      </summary>
      <div class="px-4 pb-4 space-y-3">
      <p class="text-[11px] text-slate-500">${hint}</p>
      ${bodyHtml}
      <div class="flex justify-end pt-1 border-t border-slate-100">
        <button ${runAttr} ${runEnabled ? "" : "disabled"}
          class="px-3 py-1.5 text-[11px] rounded bg-blue-600 text-white font-semibold hover:bg-blue-700 disabled:opacity-40">
          ${esc(runLabel)}
        </button>
      </div>
      </div>
    </details>`;
  }
  function refreshStates() {
    for (const el of host.querySelectorAll("[data-uc-state]")) {
      const key = el.getAttribute("data-uc-state");
      const r = rel.getRoles(key);
      const st = key === "s1" ? ucState(key, s1Ready(r), requiredPairsS1(r))
        : key === "s2" ? ucState(key, s2Ready(r), requiredPairsS2(r))
          : key === "s3" ? ucState(key, s3Ready(r), requiredPairsS3(r))
            : key === "s4" ? ucState(key, s4Ready(r), null) : ucState(key, s5Ready(r), null);
      const cls2 = `shrink-0 max-w-[16rem] truncate px-2 py-0.5 rounded-full text-[10px] font-semibold ${TONES[st.tone]}`;
      // only real changes: this runs from a DOM observer, an unchanged write would loop
      if (el.textContent !== st.text) { el.textContent = st.text; el.title = st.text; }
      if (el.className !== cls2) el.className = cls2;
    }
  }
  const row = (label, control) => `<div class="grid grid-cols-[110px_minmax(0,1fr)] items-center gap-2">
    <span class="text-[10px] uppercase font-semibold text-slate-400">${esc(label)}</span>
    <div>${control}</div></div>`;

  function render() {
    if (applyDisciplineDefaults()) return; // re-render arrives via rel-changed
    const md = $("[data-rel-mindepth]");
    if (md && document.activeElement !== md)
      md.value = Math.round((rel.getSettings().minDepth || 0) * 1000);

    const r1 = rel.getRoles("s1");
    const r2 = rel.getRoles("s2");
    const r3 = rel.getRoles("s3");
    const r4 = rel.getRoles("s4");
    const r5 = rel.getRoles("s5");
    states = {
      s1: ucState("s1", s1Ready(r1), requiredPairsS1(r1)),
      s2: ucState("s2", s2Ready(r2), requiredPairsS2(r2)),
      s3: ucState("s3", s3Ready(r3), requiredPairsS3(r3)),
      s4: ucState("s4", s4Ready(r4), null),
      s5: ucState("s5", s5Ready(r5), null),
    };

    // The rebuild below briefly shows placeholders in the lists that fill
    // asynchronously; the page would shrink and its scroll clamp upward.
    // Hold the current height until every list is filled again.
    const token = ++renderToken;
    const cardsEl = $("[data-rel-cards]");
    const since = performance.now();
    const page = pageScrollers(cardsEl);
    const h = cardsEl.offsetHeight;
    if (h) cardsEl.style.minHeight = h + "px";
    const focus = focusKey();

    cardsEl.innerHTML = [
      card(
        t("relS2Title", "UC - Inherit attributes"),
        t("relS2Hint", "Copies attributes FROM the parent elements ONTO every child element clashing with them, e.g. wall fire rating onto the openings passing through it. Any class pair works; several buildings can be picked per side. Differing parent values are all listed and flagged; edit later in the table."),
        [
          row(t("relS2ParentModels", "1. Parent models"), modelChecks("data-s2-pmodel", r2.parentModels)),
          row(t("relS2ChildModels", "2. Child models"), modelChecks("data-s2-cmodel", r2.childModels)),
          row(t("relS2ParentClass", "3. Parent class"), `<select data-s2-pclass
            class="w-full bg-white px-1.5 py-1 text-[11px] border border-slate-200 rounded"></select>`),
          row(t("relS2Attrs", "3.1. Attributes"), `<div data-s2-attrs data-keep-scroll="s2attrs" class="max-h-36 overflow-y-auto border border-slate-100 rounded p-1">
            <p class="text-[11px] text-slate-400 italic">${esc(t("relS2PickFirst", "Pick the parent models and class first."))}</p></div>`),
          row(t("relS2ChildClass", "4. Child class"), `<select data-s2-cclass
            class="w-full bg-white px-1.5 py-1 text-[11px] border border-slate-200 rounded"></select>`),
          prereqLine(requiredPairsS2(r2)),
          resultLine("s2"),
          `<p data-s2-status class="text-[11px] text-slate-500"></p>`,
        ].join(""),
        "data-s2-run", s2Ready(r2), t("relRun", "Run"),
      ),
      card(
        t("relS1Title", "UC - Opening usage by discipline [VOIDS]"),
        t("relS1Hint", "Per provisional opening: which target disciplines clash with it. Writes UsedBy, HitCount and ClashRefs onto each opening. UNUSED openings become directly filterable."),
        [
          row(t("relS1Hosts", "1. VOIDS Models"), modelChecks("data-s1-host", r1.hosts)),
          row(t("relS1Classes", "2. Void classes"), classesInput("data-s1-classes", r1.voidClasses)),
          row(t("relS1Targets", "3. MEP Models"), modelChecks("data-s1-target", r1.targets)),
          prereqLine(requiredPairsS1(r1)),
          resultLine("s1"),
          `<p data-s1-status class="text-[11px] text-slate-500"></p>`,
        ].join(""),
        "data-s1-run", s1Ready(r1), t("relRun", "Run"),
      ),
      card(
        t("relS3Title", "UC - MEP Wall/Opening check"),
        t("relS3Hint", "Per MEP element: count distinct structural elements it clashes (N) and distinct openings it traverses (M). N equal to M writes Pass, anything else Fail, with both counts and ClashRefs."),
        [
          row(t("relS3Hosts", "1. Voids models"), modelChecks("data-s3-host", r3.hosts)),
          row(t("relS3Walls", "2. ARC models"), modelChecks("data-s3-wall", r3.walls)),
          row(t("relS3WallClasses", "2.1. ARC Classes"), classesInput("data-s3-wallclasses", r3.wallClasses)),
          row(t("relS3Pipes", "3. MEP Models"), modelChecks("data-s3-pipe", r3.pipes)),
          row(t("relS3PipeClasses", "3.1. MEP Classes"), classesInput("data-s3-classes", r3.pipeClasses)),
          prereqLine(requiredPairsS3(r3)),
          resultLine("s3"),
          `<p data-s3-status class="text-[11px] text-slate-500"></p>`,
        ].join(""),
        "data-s3-run", s3Ready(r3), t("relRun", "Run"),
      ),
      card(
        t("relS4Title", "UC - Inherit from rooms"),
        t("relS4Hint", "Per element of the child models: the rooms (IFCSPACE) it sits in or passes through, found from the geometry of the loaded models (no clash run needed). Main room = the room at the element's bottom centre. Writes RoomGUID, the picked room attributes of the main room, AllRooms and RoomCount. Elements outside every room get (no room)."),
        [
          row(t("relRoomModels", "1. Room models"), modelChecks("data-s4-rmodel", r4.roomModels)),
          row(t("relS4RoomAttrs", "1.1. Room attributes"), `<div data-s4-attrs data-keep-scroll="s4attrs" class="max-h-36 overflow-y-auto border border-slate-100 rounded p-1">
            <p class="text-[11px] text-slate-400 italic">${esc(t("relPickRoomModels", "Pick the room models first."))}</p></div>`),
          row(t("relChildModels", "2. Child models"), modelChecks("data-s4-cmodel", r4.childModels)),
          row(t("relChildClasses", "2.1. Child classes"), classChecksBox("s4")),
          `<p class="text-[11px] text-slate-400">${esc(t("relS4Note", "Tick at least one class. Room and child models must be loaded."))}</p>`,
          resultLine("s4"),
          `<p data-s4-status class="text-[11px] text-slate-500"></p>`,
        ].join(""),
        "data-s4-run", s4Ready(r4) || s4Running, s4Running ? t("btnCancel", "Cancel") : t("relRun", "Run"),
      ),
      card(
        t("relS5Title", "UC - Inject into rooms"),
        t("relS5Hint", "Per room (IFCSPACE) of the room models: which elements of the picked classes sit in it or pass through it, found from the geometry of the loaded models (no clash run needed). An element touching several rooms counts in each. Writes one count and one list column per class onto the rooms; the list names each element by the picked attributes (else its GUID)."),
        [
          row(t("relRoomModels", "1. Room models"), modelChecks("data-s5-rmodel", r5.roomModels)),
          row(t("relChildModels", "2. Child models"), modelChecks("data-s5-cmodel", r5.childModels)),
          row(t("relChildClasses", "2.1. Child classes"), classChecksBox("s5")),
          row(t("relS5ElemAttrs", "2.2. Element attributes"), `<div data-s5-attrs data-keep-scroll="s5attrs" class="max-h-36 overflow-y-auto border border-slate-100 rounded p-1">
            <p class="text-[11px] text-slate-400 italic">${esc(t("relS5PickFirst", "Pick the child models and classes first."))}</p></div>`),
          `<p class="text-[11px] text-slate-400">${esc(t("relS5Note", "Every room gets a row, empty rooms with count 0. Room and child models must be loaded."))}</p>`,
          resultLine("s5"),
          `<p data-s5-status class="text-[11px] text-slate-500"></p>`,
        ].join(""),
        "data-s5-run", s5Ready(r5) || s5Running, s5Running ? t("btnCancel", "Cancel") : t("relRun", "Run"),
      ),
    ].join("");
    restoreScroll();
    restoreFocus(focus);
    restorePage(page, since);

    const jobs = [
      hydrateS2Pickers(r2).catch((err) => console.warn("[rel] picker hydrate failed", err)),
      hydrateS4Attrs(r4).catch((err) => console.warn("[rel] S4 picker hydrate failed", err)),
      hydrateS5Attrs(r5).catch((err) => console.warn("[rel] S5 picker hydrate failed", err)),
      hydrateClassChecks("s4", r4).catch((err) => console.warn("[rel] S4 classes hydrate failed", err)),
      hydrateClassChecks("s5", r5).catch((err) => console.warn("[rel] S5 classes hydrate failed", err)),
    ];
    Promise.allSettled(jobs).then(() => {
      if (token !== renderToken) return; // a newer render owns the DOM now
      restoreScroll();
      restoreFocus(focus);
      restorePage(page, since);
      cardsEl.style.minHeight = "";
      restorePage(page, since); // releasing the height lock must not move it either
      requestAnimationFrame(() => { if (token === renderToken) restorePage(page, since); });
    });
  }

  // ---- child class checkboxes (S4 / S5): classes present in the picked
  // child models, 3D element classes only, with element counts ----
  const _classCache = new Map(); // model id -> Map(CLASS -> count)
  async function classCounts(fileName) {
    const reg = (window.__cooModels?.list?.() || []).find((m) => m.fileName === fileName);
    if (!reg) return null;
    if (!_classCache.has(reg.id)) {
      const out = new Map();
      try {
        const cats = await window.__cooModels.raw(reg.id)?.model?.getItemsOfCategories?.([/^IFC/i]);
        for (const [n, ids] of Object.entries(cats || {})) {
          const c = String(n).toUpperCase();
          if (c === "IFCSPACE" || !isClashableClass(c)) continue;
          out.set(c, (out.get(c) || 0) + ((ids && ids.length) || 0));
        }
      } catch (e) { /* model busy: empty list, retried on the next render */ return out; }
      _classCache.set(reg.id, out);
    }
    return _classCache.get(reg.id);
  }
  function classChecksBox(sc) {
    return `<div data-${sc}-clslist data-keep-scroll="${sc}cls" class="max-h-36 overflow-y-auto border border-slate-100 rounded p-1">
      <p class="text-[11px] text-slate-400 italic">${esc(t("relPickChildModels", "Pick the child models first."))}</p></div>`;
  }
  async function hydrateClassChecks(sc, roles) {
    const el = $(`[data-${sc}-clslist]`);
    if (!el || !(roles.childModels || []).length) return; // placeholder stays
    const union = new Map();
    for (const f of roles.childModels) {
      const m = await classCounts(f);
      if (!m) continue;
      for (const [c, n] of m) union.set(c, (union.get(c) || 0) + n);
    }
    if (!el.isConnected) return; // replaced by a newer render meanwhile
    if (!union.size) { el.innerHTML = `<p class="text-[11px] text-slate-400 italic">${esc(t("relNoClasses", "No element classes found in these models."))}</p>`; return; }
    const picked = new Set(roles.childClasses || []);
    el.innerHTML = [...union.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([c, n]) =>
      `<label class="flex items-center gap-2 px-1 py-0.5 rounded hover:bg-slate-50 cursor-pointer">
        <input type="checkbox" data-${sc}-cls="${esc(c)}" ${picked.has(c) ? "checked" : ""} class="accent-blue-600 shrink-0">
        <span class="flex-1 min-w-0 truncate text-[11px]">${esc(c)}</span>
        <span class="text-[9px] text-slate-400 shrink-0">${n}</span></label>`).join("");
    restoreScroll();
  }

  // ---- S5 room contents (same geometry run as S4, written onto the rooms) ----
  let s5Running = false;
  let s5Token = null;
  function s5Ready(r5) {
    if (!(r5.roomModels || []).length || !(r5.childModels || []).length || !(r5.childClasses || []).length) return false;
    const loaded = new Set(modelChoices().map((m) => m.fileName));
    return [...r5.roomModels, ...r5.childModels].every((f) => loaded.has(f));
  }
  // element attributes that label each element: union over child models x classes
  async function hydrateS5Attrs(r5) {
    const el = $("[data-s5-attrs]");
    if (!el) return;
    if (!(r5.childModels || []).length || !(r5.childClasses || []).length) return; // placeholder stays
    const seen = new Map();
    let anySource = false;
    for (const f of r5.childModels) for (const c of r5.childClasses) {
      const cand = await attrsOf(f, c);
      if (cand === null) continue;
      anySource = true;
      for (const x of cand) if (!seen.has(x.path)) seen.set(x.path, x);
    }
    if (!el.isConnected) return; // replaced by a newer render meanwhile
    if (!anySource) { el.innerHTML = `<p class="text-[11px] text-slate-400 italic">${esc(t("relNoSource", "No data source: open External Data once."))}</p>`; return; }
    const cand = [...seen.values()].sort((a, b) => b.fillRatio - a.fillRatio || a.label.localeCompare(b.label));
    if (!cand.length) { el.innerHTML = `<p class="text-[11px] text-slate-400 italic">${esc(t("relNoAttrsClasses", "No attributes found on these classes."))}</p>`; return; }
    const picked = new Set(r5.props || []);
    el.__cand = cand;
    el.innerHTML = cand.map((c, i) => `<label class="flex items-center gap-2 px-1 py-0.5 rounded hover:bg-slate-50 cursor-pointer">
        <input type="checkbox" data-s5-attr="${i}" ${picked.has(c.path) ? "checked" : ""} class="accent-blue-600 shrink-0">
        <span class="flex-1 min-w-0 truncate text-[11px]" title="${esc(c.path)}">${esc(c.label)}</span>
        <span class="text-[9px] text-slate-400 shrink-0">${Math.round(c.fillRatio * 100)}%</span></label>`).join("");
    restoreScroll();
  }

  async function runS5() {
    if (s5Running) { if (s5Token) s5Token.cancelled = true; return; }
    const r5 = rel.getRoles("s5");
    const say = (m) => { const el = $("[data-s5-status]"); if (el) el.textContent = m; };
    s5Running = true;
    s5Token = { cancelled: false };
    render();
    let doneMsg = "";
    try {
      const modelOf = (f) => {
        const reg = (window.__cooModels?.list?.() || []).find((m) => m.fileName === f);
        return (reg && window.__cooModels.raw(reg.id)?.model) || null;
      };
      const res = await runRoomsScenario({
        roles: r5, modelOf, minDepth: rel.getSettings().minDepth || 0, token: s5Token, onProgress: say,
        engine: { collectClashElements, runPairClash, pairTransform, applyMat4Point, CLS_EXCLUDED_CLASSES },
      });
      if (res.missing.length) { doneMsg = t("relNotLoaded", "Not loaded in the viewer: {list}.", { list: res.missing.join(", ") }); return; }
      if (res.cancelled) { doneMsg = t("relCancelled", "Cancelled. Nothing written."); return; }
      if (!res.rooms) { doneMsg = t("relNoRooms", "No rooms (IFCSPACE) found in the room models."); return; }

      // element labels: picked attributes, read once per child model
      const props = r5.props || [];
      const values = new Map(); // model -> Map(localId -> {path: value})
      if (props.length) {
        const idsByModel = new Map();
        for (const h of res.hits) {
          if (!idsByModel.has(h.childModel)) idsByModel.set(h.childModel, new Set());
          idsByModel.get(h.childModel).add(h.childLocalId);
        }
        for (const [m, ids] of idsByModel) {
          const src = extSourceOf(m);
          if (!src) { doneMsg = t("relModelNoSource", "Model {m} has no External Data source yet. Open External Data once, then re-run.", { m }); return; }
          say(t("relReadingElemAttrs", "Reading element attributes from {m}…", { m }));
          values.set(m, await src.readModelColumns([...ids], props));
        }
      }
      const label = (m, lid, guid) => {
        const v = values.get(m)?.get(lid) || {};
        const parts = props.map((p) => v[p]).filter((x) => x !== null && x !== undefined && x !== "");
        return parts.length ? parts.join(" / ") : guid;
      };
      const { rows, columns, withContent, empty } = roomContentRows({ roomList: res.roomList, hits: res.hits, classes: r5.childClasses, label });

      say(t("relWriting", "Writing to External Data…"));
      const writer = window.__extOverlay?.panel;
      if (!writer?.writeSystemRows) { doneMsg = t("relNoPanel", "External Data panel is not available. Open it once, then re-run."); return; }
      const written = writer.writeSystemRows({ ifcClass: "IFCSPACE", discipline: "COO", group: "S5 Inject into rooms", columns, rows });
      rel.setResult("s5", { rows: written, fingerprints: {} });
      say(t("relSaving", "Saving to the project…"));
      const saved = await saveRelationshipsFile("s5");
      doneMsg = t("relS5Done", "Done: {n} room(s) written, {c} with content, {e} empty. Shown read-only in External Data on IFCSPACE, discipline COO (show rooms in the 3D view to filter them).", { n: written, c: withContent, e: empty }) + saved;
    } catch (err) {
      console.warn("[rel] S5 run failed", err);
      doneMsg = t("relRunFailed", "Run failed: {msg}", { msg: err?.message || err });
    } finally {
      s5Running = false;
      s5Token = null;
      render();
      const el2 = $("[data-s5-status]");
      if (el2) el2.textContent = doneMsg;
    }
  }
  // ---- S4 elements in rooms ----
  let s4Running = false;
  let s4Token = null;
  function s4Ready(r4) {
    if (!(r4.roomModels || []).length || !(r4.childModels || []).length || !(r4.childClasses || []).length) return false;
    const loaded = new Set(modelChoices().map((m) => m.fileName));
    return [...r4.roomModels, ...r4.childModels].every((f) => loaded.has(f));
  }
  // room attributes: union over the room models, class IFCSPACE (free pick)
  async function hydrateS4Attrs(r4) {
    const el = $("[data-s4-attrs]");
    if (!el || !(r4.roomModels || []).length) return;
    const seen = new Map();
    let anySource = false;
    for (const f of r4.roomModels) {
      const cand = await attrsOf(f, "IFCSPACE");
      if (cand === null) continue;
      anySource = true;
      for (const c of cand) if (!seen.has(c.path)) seen.set(c.path, c);
    }
    if (!el.isConnected) return; // replaced by a newer render meanwhile
    if (!anySource) { el.innerHTML = `<p class="text-[11px] text-slate-400 italic">${esc(t("relNoSource", "No data source: open External Data once."))}</p>`; return; }
    const cand = [...seen.values()].sort((a, b) => b.fillRatio - a.fillRatio || a.label.localeCompare(b.label));
    if (!cand.length) { el.innerHTML = `<p class="text-[11px] text-slate-400 italic">${esc(t("relNoRoomAttrs", "No rooms (IFCSPACE) with attributes in these models."))}</p>`; return; }
    const picked = new Set(r4.props || []);
    el.__cand = cand;
    el.innerHTML = cand.map((c, i) => `<label class="flex items-center gap-2 px-1 py-0.5 rounded hover:bg-slate-50 cursor-pointer">
        <input type="checkbox" data-s4-attr="${i}" ${picked.has(c.path) ? "checked" : ""} class="accent-blue-600 shrink-0">
        <span class="flex-1 min-w-0 truncate text-[11px]" title="${esc(c.path)}">${esc(c.label)}</span>
        <span class="text-[9px] text-slate-400 shrink-0">${Math.round(c.fillRatio * 100)}%</span></label>`).join("");
    restoreScroll();
  }

  async function runS4() {
    if (s4Running) { if (s4Token) s4Token.cancelled = true; return; }
    const r4 = rel.getRoles("s4");
    const say = (m) => { const el = $("[data-s4-status]"); if (el) el.textContent = m; };
    s4Running = true;
    s4Token = { cancelled: false };
    render();
    let doneMsg = "";
    try {
      const modelOf = (f) => {
        const reg = (window.__cooModels?.list?.() || []).find((m) => m.fileName === f);
        return (reg && window.__cooModels.raw(reg.id)?.model) || null;
      };
      const res = await runRoomsScenario({
        roles: r4, modelOf, minDepth: rel.getSettings().minDepth || 0, token: s4Token, onProgress: say,
        engine: { collectClashElements, runPairClash, pairTransform, applyMat4Point, CLS_EXCLUDED_CLASSES },
      });
      if (res.missing.length) { doneMsg = t("relNotLoaded", "Not loaded in the viewer: {list}.", { list: res.missing.join(", ") }); return; }
      if (res.cancelled) { doneMsg = t("relCancelled", "Cancelled. Nothing written."); return; }
      if (!res.rooms) { doneMsg = t("relNoRooms", "No rooms (IFCSPACE) found in the room models."); return; }
      if (!res.children.length) { doneMsg = t("relNoChildren", "No elements of the picked classes in the child models."); return; }
      const assigned = assignRooms(res.hits);

      // room attributes, read once per room model
      const props = r4.props || [];
      const values = new Map(); // model -> Map(localId -> {path: value})
      if (props.length) {
        const idsByModel = new Map();
        for (const e of assigned.values()) for (const r of e.rooms) {
          if (!idsByModel.has(r.model)) idsByModel.set(r.model, new Set());
          idsByModel.get(r.model).add(r.localId);
        }
        for (const [m, ids] of idsByModel) {
          const src = extSourceOf(m);
          if (!src) { doneMsg = t("relRoomModelNoSource", "Room model {m} has no External Data source yet. Open External Data once, then re-run.", { m }); return; }
          say(t("relReadingRoomAttrs", "Reading room attributes from {m}…", { m }));
          values.set(m, await src.readModelColumns([...ids], props));
        }
      }
      const roomValue = (m, lid, path) => values.get(m)?.get(lid)?.[path] ?? "";
      const { byCls, columns, inRoom, noRoom } = roomRows({ children: res.children, assigned, props, roomValue });

      say(t("relWriting", "Writing to External Data…"));
      const writer = window.__extOverlay?.panel;
      if (!writer?.writeSystemRows) { doneMsg = t("relNoPanel", "External Data panel is not available. Open it once, then re-run."); return; }
      let written = 0;
      for (const [c, rows] of byCls) {
        written += writer.writeSystemRows({ ifcClass: c, discipline: "COO", group: "S4 Inherit from rooms", columns, rows });
      }
      rel.setResult("s4", { rows: written, fingerprints: {} });
      say(t("relSaving", "Saving to the project…"));
      const saved = await saveRelationshipsFile("s4");
      doneMsg = t("relS4Done", "Done: {n} element(s) written, {inRoom} in a room, {noRoom} in no room ({rooms} rooms checked). Shown read-only in External Data, discipline COO.", { n: written, inRoom, noRoom, rooms: res.rooms }) + saved;
    } catch (err) {
      console.warn("[rel] S4 run failed", err);
      doneMsg = t("relRunFailed", "Run failed: {msg}", { msg: err?.message || err });
    } finally {
      s4Running = false;
      s4Token = null;
      render();
      const el2 = $("[data-s4-status]");
      if (el2) el2.textContent = doneMsg;
    }
  }


  // class dropdowns list ONLY classes that actually clash between the two
  // picked model groups (derived from the stored clash sets, counts =
  // clashing elements); anything else would be a dead end for inheritance
  async function hydrateS2Pickers(r2) {
    const sets = cls.listSets();
    const minDepth = rel.getSettings().minDepth || 0;
    const fillClassSel = (sel, mineModels, otherModels, current) => {
      if (!sel) return;
      if (!(mineModels || []).length) {
        sel.innerHTML = `<option value="" selected disabled>${esc(t("relPickModels", "Pick the models first"))}</option>`;
        return;
      }
      if (!(otherModels || []).length) {
        sel.innerHTML = `<option value="" selected disabled>${esc(t("relPickBoth", "Pick both model groups first"))}</option>`;
        return;
      }
      const classes = clashingClasses(sets, mineModels, otherModels, { minDepth });
      if (!classes.length) {
        sel.innerHTML = `<option value="" selected disabled>${esc(t("relNoClashesStored", "No clashes stored between these models: run the pairs first"))}</option>`;
        return;
      }
      sel.innerHTML = '<option value="" ' + (current ? "" : "selected") + " disabled>" + esc(t("relSelectClass", "Select class…")) + "</option>" +
        classes.map((c) =>
          `<option value="${esc(c.name)}" ${c.name === current ? "selected" : ""}>${esc(c.name)} (${esc(t("relNClashing", "{n} clashing", { n: c.count }))})</option>`,
        ).join("");
    };
    fillClassSel($("[data-s2-pclass]"), r2.parentModels, r2.childModels, r2.parentClass);
    fillClassSel($("[data-s2-cclass]"), r2.childModels, r2.parentModels, r2.childClass);

    const attrsEl = $("[data-s2-attrs]");
    if (!attrsEl) return;
    if (!(r2.parentModels || []).length || !r2.parentClass) return; // placeholder stays
    // attribute candidates: union over every parent model that has a source
    const seen = new Map();
    let anySource = false;
    for (const f of r2.parentModels) {
      const cand = await attrsOf(f, r2.parentClass);
      if (cand === null) continue;
      anySource = true;
      for (const c of cand) if (!seen.has(c.path)) seen.set(c.path, c);
    }
    if (!attrsEl.isConnected) return; // replaced by a newer render meanwhile
    if (!anySource) {
      attrsEl.innerHTML = `<p class="text-[11px] text-slate-400 italic">${esc(t("relNoSource", "No data source: open External Data once."))}</p>`;
      return;
    }
    const cand = [...seen.values()].sort((a, b) => b.fillRatio - a.fillRatio || a.label.localeCompare(b.label));
    if (!cand.length) {
      attrsEl.innerHTML = `<p class="text-[11px] text-slate-400 italic">${esc(t("relNoAttrsClass", "No attributes found on this class."))}</p>`;
      return;
    }
    const picked = new Set(r2.props || []);
    attrsEl.innerHTML = cand
      .map(
        (c, i) => `<label class="flex items-center gap-2 px-1 py-0.5 rounded hover:bg-slate-50 cursor-pointer">
        <input type="checkbox" data-s2-attr="${i}" ${picked.has(c.path) ? "checked" : ""} class="accent-blue-600 shrink-0">
        <span class="flex-1 min-w-0 truncate text-[11px]" title="${esc(c.path)}">${esc(c.label)}</span>
        <span class="text-[9px] text-slate-400 shrink-0">${Math.round(c.fillRatio * 100)}%</span></label>`,
      )
      .join("");
    attrsEl.__cand = cand;
    restoreScroll();
  }

  const csv = (v) => String(v || "").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);

  const unwrap = (v) => (v && typeof v === "object" && "value" in v ? v.value : v);

  // every guid of the given classes in ONE loaded model, grouped by class:
  // Map(CLS -> Set(guid)). Chunked reads, openings models can be large.
  async function guidsOfClasses(fileName, classes) {
    const out = new Map();
    const reg = (window.__cooModels?.list?.() || []).find((m) => m.fileName === fileName);
    const model = reg && window.__cooModels.raw(reg.id)?.model;
    if (!model) return out;
    for (const cls of classes) {
      const cats = await model.getItemsOfCategories([new RegExp("^" + cls + "$", "i")]);
      const ids = Object.values(cats || {}).flat();
      const set = new Set();
      for (let i = 0; i < ids.length; i += 4000) {
        const chunk = ids.slice(i, i + 4000);
        const data = await model.getItemsData(chunk, {
          attributesDefault: false,
          attributes: ["GlobalId", "_guid"],
        });
        for (const item of data || []) {
          const g = unwrap(item?.GlobalId) || unwrap(item?._guid) || "";
          if (g) set.add(String(g));
        }
      }
      if (set.size) out.set(cls, set);
    }
    return out;
  }

  async function runS1(btn) {
    const r1 = rel.getRoles("s1");
    const statusEl = $("[data-s1-status]");
    const say = (m) => { if (statusEl) statusEl.textContent = m; };
    if (btn) btn.disabled = true;
    try {
      say(t("relIndexing", "Indexing clash sets…"));
      const sets = cls.listSets();
      const minDepth = rel.getSettings().minDepth || 0;
      const guidIndex = buildGuidIndex(sets, { minDepth });
      const disciplineOf = {};
      for (const m of window.__cooModels?.list?.() || [])
        disciplineOf[m.fileName] = String(m.tag || "").toUpperCase();

      const { rows: usedRows, pairKeys } =
        evaluateScenario1({ roles: r1, guidIndex, disciplineOf });

      // per HOST model: full void list for the UNUSED marking. Same guid in
      // two buildings stays two rows (composite identity).
      const rowsByCls = new Map();
      const pushRow = (c, row) => {
        const k = c || r1.voidClasses[0] || "IFCOPENINGELEMENT";
        if (!rowsByCls.has(k)) rowsByCls.set(k, []);
        rowsByCls.get(k).push(row);
      };
      const usedByHost = new Map(); // host -> Set(guid)
      for (const r of usedRows) {
        if (!usedByHost.has(r.modelFileName)) usedByHost.set(r.modelFileName, new Set());
        usedByHost.get(r.modelFileName).add(r.guid);
      }
      let unused = 0;
      const clsOfGuidByHost = new Map();
      for (const hostFile of r1.hosts) {
        say(t("relReadingOpenings", "Reading openings from {m}…", { m: hostFile }));
        const allByCls = await guidsOfClasses(hostFile, r1.voidClasses);
        const clsOfGuid = new Map();
        for (const [c, set] of allByCls) for (const g of set) clsOfGuid.set(g, c);
        clsOfGuidByHost.set(hostFile, clsOfGuid);
        const used = usedByHost.get(hostFile) || new Set();
        for (const [c, set] of allByCls) {
          for (const g of set) {
            if (used.has(g)) continue;
            unused++;
            pushRow(c, {
              modelFileName: hostFile,
              guid: g,
              values: { UsedBy: "UNUSED", HitCount: 0, ClashRefs: "" },
            });
          }
        }
      }
      for (const r of usedRows)
        pushRow(clsOfGuidByHost.get(r.modelFileName)?.get(r.guid) || r.cls, r);

      say(t("relWriting", "Writing to External Data…"));
      const writer = window.__extOverlay?.panel;
      if (!writer?.writeSystemRows) {
        say(t("relNoPanel", "External Data panel is not available. Open it once, then re-run."));
        return;
      }
      let written = 0;
      for (const [c, rows] of rowsByCls) {
        written += writer.writeSystemRows({
          ifcClass: c,
          discipline: "COO",
          group: "S1 Opening usage",
          columns: ["UsedBy", "HitCount", "ClashRefs"],
          rows,
        });
      }
      rel.setResult("s1", {
        rows: written,
        fingerprints: setFingerprints(sets, pairKeys),
      });
      say(t("relSaving", "Saving to the project…"));
      const saved = await saveRelationshipsFile("s1");
      const doneMsg = t("relS1Done", "Done: {n} opening(s) written ({used} used, {unused} unused). Check External Data, discipline COO.", { n: written, used: usedRows.length, unused }) + saved;
      render(); // refresh result line; render wipes the live status element
      const el2 = $("[data-s1-status]");
      if (el2) el2.textContent = doneMsg;
      return;
    } catch (err) {
      console.warn("[rel] S1 run failed", err);
      const msg = t("relRunFailed", "Run failed: {msg}", { msg: err?.message || err });
      render();
      const el2 = $("[data-s1-status]");
      if (el2) el2.textContent = msg;
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function runS3(btn) {
    const r3 = rel.getRoles("s3");
    const say = (m) => {
      const el = $("[data-s3-status]");
      if (el) el.textContent = m;
    };
    if (btn) btn.disabled = true;
    try {
      say(t("relIndexing", "Indexing clash sets…"));
      const sets = cls.listSets();
      const minDepth = rel.getSettings().minDepth || 0;
      const guidIndex = buildGuidIndex(sets, { minDepth });
      const { rows, pairKeys } = evaluateScenario3({ roles: r3, guidIndex });
      if (!rows.length) {
        say(t("relS3None", "No pipe touches a wall or an opening in the stored clash runs."));
        return;
      }
      say(t("relWriting", "Writing to External Data…"));
      const writer = window.__extOverlay?.panel;
      if (!writer?.writeSystemRows) {
        say(t("relNoPanel", "External Data panel is not available. Open it once, then re-run."));
        return;
      }
      // per-class lists (pipes can span IFCPIPESEGMENT / IFCDUCTSEGMENT / ...)
      const rowsByCls = new Map();
      for (const r of rows) {
        const k = r.cls || r3.pipeClasses[0] || "IFCPIPESEGMENT";
        if (!rowsByCls.has(k)) rowsByCls.set(k, []);
        rowsByCls.get(k).push(r);
      }
      let written = 0;
      for (const [c, list] of rowsByCls) {
        written += writer.writeSystemRows({
          ifcClass: c,
          discipline: "COO",
          group: "S3 Pipe check",
          columns: ["WallHits", "OpeningHits", "Check", "ClashRefs"],
          rows: list,
        });
      }
      rel.setResult("s3", {
        rows: written,
        fingerprints: setFingerprints(sets, pairKeys),
      });
      const fails = rows.filter((r) => r.values.Check === "Fail").length;
      say(t("relSaving", "Saving to the project…"));
      const saved = await saveRelationshipsFile("s3");
      const doneMsg = t("relS3Done", "Done: {n} pipe(s) written, {fail} Fail / {pass} Pass. Colour by Check in External Data, discipline COO.", { n: written, fail: fails, pass: rows.length - fails }) + saved;
      render();
      const el2 = $("[data-s3-status]");
      if (el2) el2.textContent = doneMsg;
      return;
    } catch (err) {
      console.warn("[rel] S3 run failed", err);
      const msg = t("relRunFailed", "Run failed: {msg}", { msg: err?.message || err });
      render();
      const el2 = $("[data-s3-status]");
      if (el2) el2.textContent = msg;
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  // ext source of ONE model (alias-tolerant), for property reads/sampling
  function extSourceOf(fileName) {
    const multi = window.__extOverlay?.panel?.multi;
    if (!multi) return null;
    const hit = multi.modelIds.find(
      (mid) => mid === fileName || isModelIdAlias(mid, fileName),
    );
    return hit ? multi.sourceFor(hit) : null;
  }

  async function runS2(btn) {
    const r2 = rel.getRoles("s2");
    const say = (m) => { const el = $("[data-s2-status]"); if (el) el.textContent = m; };
    if (btn) btn.disabled = true;
    try {
      say(t("relIndexing", "Indexing clash sets…"));
      const sets = cls.listSets();
      const minDepth = rel.getSettings().minDepth || 0;
      const guidIndex = buildGuidIndex(sets, { minDepth });
      const { assoc, pairKeys } = evaluateScenario2Assoc({ roles: r2, guidIndex });
      if (!assoc.length) {
        say(t("relS2None", "No {child} touches a {parent} in the stored clash runs.", { child: r2.childClass, parent: r2.parentClass }));
        return;
      }

      // per PARENT MODEL: guid -> localId (scanning exactly the parent
      // class) and the attribute reads. Values can come from several
      // buildings; every parent reference carries its model.
      say(t("relResolving", "Resolving parent elements…"));
      const wantedByModel = new Map(); // parentModel -> Set(guid)
      for (const a of assoc)
        for (const p of a.parents) {
          if (!wantedByModel.has(p.model)) wantedByModel.set(p.model, new Set());
          wantedByModel.get(p.model).add(p.guid);
        }
      const readers = new Map(); // parentModel -> { guidToLocal, propByLocal }
      for (const [pModel, wanted] of wantedByModel) {
        const reg = (window.__cooModels?.list?.() || []).find((m) => m.fileName === pModel);
        const model = reg && window.__cooModels.raw(reg.id)?.model;
        if (!model) { say(t("relParentNotLoaded", "Parent model {m} is not loaded in the viewer.", { m: pModel })); return; }
        const src = extSourceOf(pModel);
        if (!src) { say(t("relParentNoSource", "Parent model {m} has no External Data source yet. Open External Data once, then re-run.", { m: pModel })); return; }
        const guidToLocal = new Map();
        const cats = await model.getItemsOfCategories([new RegExp("^" + r2.parentClass + "$", "i")]);
        const ids = Object.values(cats || {}).flat();
        for (let i = 0; i < ids.length; i += 4000) {
          const chunk = ids.slice(i, i + 4000);
          const data = await model.getItemsData(chunk, {
            attributesDefault: false, attributes: ["GlobalId", "_guid"],
          });
          for (let j = 0; j < chunk.length; j++) {
            const g = unwrap(data[j]?.GlobalId) || unwrap(data[j]?._guid) || "";
            if (g && wanted.has(String(g))) guidToLocal.set(String(g), chunk[j]);
          }
        }
        say(t("relReadingAttrs", "Reading attributes from {m}…", { m: pModel }));
        const localIds = [...new Set([...guidToLocal.values()])];
        const propByLocal = await src.readModelColumns(localIds, r2.props);
        readers.set(pModel, { guidToLocal, propByLocal });
      }

      const shortName = (p) => (p.includes(":::") ? p.slice(p.indexOf(":::") + 3) : p);
      const propCols = r2.props.map(shortName);
      const rowsByCls = new Map();
      let conflicts = 0;
      let unresolved = 0;
      for (const a of assoc) {
        const values = { Parent: a.parents.map((p) => p.guid).join("; ") };
        let conflict = false;
        for (let i = 0; i < r2.props.length; i++) {
          const path = r2.props[i];
          const distinct = new Set();
          for (const p of a.parents) {
            const rd = readers.get(p.model);
            const lid = rd?.guidToLocal.get(p.guid);
            if (lid == null) { unresolved++; continue; }
            const v = rd.propByLocal.get(lid)?.[path];
            if (v !== null && v !== undefined && v !== "") distinct.add(String(v));
          }
          values[propCols[i]] = [...distinct].join(", ");
          if (distinct.size > 1) conflict = true;
        }
        values.ValueConflict = conflict ? "Yes" : "";
        values.ClashRefs = a.refs.join(", ");
        if (conflict) conflicts++;
        const k = a.cls || r2.childClass;
        if (!rowsByCls.has(k)) rowsByCls.set(k, []);
        rowsByCls.get(k).push({ modelFileName: a.childModel, guid: a.guid, values });
      }

      say(t("relWriting", "Writing to External Data…"));
      const writer = window.__extOverlay?.panel;
      if (!writer?.writeSystemRows) { say(t("relNoPanel", "External Data panel is not available. Open it once, then re-run.")); return; }
      let written = 0;
      for (const [c, rows] of rowsByCls) {
        written += writer.writeSystemRows({
          ifcClass: c,
          discipline: "COO",
          group: "Inherit attributes",
          columns: ["Parent", ...propCols, "ValueConflict", "ClashRefs"],
          rows,
        });
      }
      rel.setResult("s2", { rows: written, fingerprints: setFingerprints(sets, pairKeys) });
      say(t("relSaving", "Saving to the project…"));
      const saved = await saveRelationshipsFile("s2");
      const doneMsg = t("relS2Done", "Done: {n} {cls} element(s) written, {c} value conflict(s)", { n: written, cls: r2.childClass, c: conflicts }) +
        (unresolved ? t("relS2Unresolved", ", {n} parent reference(s) not resolved", { n: unresolved }) : "") +
        t("relS2DoneTail", ". Shown read-only in External Data, discipline COO.") + saved;
      render();
      const el2 = $("[data-s2-status]");
      if (el2) el2.textContent = doneMsg;
      return;
    } catch (err) {
      console.warn("[rel] S2 run failed", err);
      const msg = t("relRunFailed", "Run failed: {msg}", { msg: err?.message || err });
      render();
      const el2 = $("[data-s2-status]");
      if (el2) el2.textContent = msg;
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  // a run shows in its collapsed header: "running" + the live progress text
  function track(key, p) {
    running.add(key);
    refreshStates();
    Promise.resolve(p).finally(() => { running.delete(key); refreshStates(); });
  }
  host.addEventListener("click", (e) => {
    const all = e.target.closest("[data-uc-all]");
    if (all) {
      const open = all.dataset.ucAll === "open";
      for (const d of host.querySelectorAll("details[data-uc]")) { d.open = open; if (open) openUc.add(d.dataset.uc); else openUc.delete(d.dataset.uc); }
      saveOpen();
      return;
    }
    const b1 = e.target.closest("[data-s1-run]");
    if (b1 && !b1.disabled) { track("s1", runS1(b1)); return; }
    const b3 = e.target.closest("[data-s3-run]");
    if (b3 && !b3.disabled) { track("s3", runS3(b3)); return; }
    const b2 = e.target.closest("[data-s2-run]");
    if (b2 && !b2.disabled) { track("s2", runS2(b2)); return; }
    const b4 = e.target.closest("[data-s4-run]");
    if (b4 && !b4.disabled) { if (s4Running) runS4(b4); else track("s4", runS4(b4)); return; }
    const b5 = e.target.closest("[data-s5-run]");
    if (b5 && !b5.disabled) { if (s5Running) runS5(b5); else track("s5", runS5(b5)); }
  });
  // open / close of one use case (toggle does not bubble: capture)
  host.addEventListener("toggle", (e) => {
    const d = e.target;
    if (!d || !d.matches || !d.matches("details[data-uc]")) return;
    if (d.open) openUc.add(d.dataset.uc); else openUc.delete(d.dataset.uc);
    saveOpen();
  }, true);
  // live progress text of a running use case -> its header
  if (typeof MutationObserver !== "undefined") {
    new MutationObserver(() => { if (running.size) refreshStates(); })
      .observe(host, { subtree: true, childList: true, characterData: true });
  }

  host.addEventListener("change", (e) => {
    const t = e.target;
    // role writes fire rel-changed too: both land in ONE scheduled render
    const set = (scenario, patch) => { rel.setRoles(scenario, patch); scheduleRender(); };
    if (t.matches("[data-rel-mindepth]")) { rel.setMinDepth(Number(t.value) / 1000); return; }
    if (t.matches("[data-s1-classes]")) return set("s1", { voidClasses: csv(t.value) });
    if (t.matches("[data-s3-classes]")) return set("s3", { pipeClasses: csv(t.value) });
    if (t.matches("[data-s3-wallclasses]")) return set("s3", { wallClasses: csv(t.value) });
    for (const sc of ["s4", "s5"]) {
      const cb = t.closest(`[data-${sc}-cls]`);
      if (!cb) continue;
      const c = cb.getAttribute(`data-${sc}-cls`);
      const cur = new Set(rel.getRoles(sc).childClasses || []);
      cb.checked ? cur.add(c) : cur.delete(c);
      return set(sc, { childClasses: [...cur] });
    }
    const a5 = t.closest("[data-s5-attr]");
    if (a5) {
      const cand = $("[data-s5-attrs]")?.__cand || [];
      const path = cand[Number(a5.getAttribute("data-s5-attr"))]?.path;
      if (!path) return;
      const cur = new Set(rel.getRoles("s5").props || []);
      a5.checked ? cur.add(path) : cur.delete(path);
      return set("s5", { props: [...cur] });
    }
    const a4 = t.closest("[data-s4-attr]");
    if (a4) {
      const cand = $("[data-s4-attrs]")?.__cand || [];
      const path = cand[Number(a4.getAttribute("data-s4-attr"))]?.path;
      if (!path) return;
      const cur = new Set(rel.getRoles("s4").props || []);
      a4.checked ? cur.add(path) : cur.delete(path);
      return set("s4", { props: [...cur] });
    }
    if (t.matches("[data-s2-pclass]")) return set("s2", { parentClass: t.value, props: [] });
    if (t.matches("[data-s2-cclass]")) return set("s2", { childClass: t.value });

    // attribute checkboxes (Inherit attributes)
    const at = t.closest("[data-s2-attr]");
    if (at) {
      const cand = $("[data-s2-attrs]")?.__cand || [];
      const path = cand[Number(at.getAttribute("data-s2-attr"))]?.path;
      if (!path) return;
      const cur = new Set(rel.getRoles("s2").props || []);
      at.checked ? cur.add(path) : cur.delete(path);
      return set("s2", { props: [...cur] });
    }

    // multi-model role checkboxes: one shared toggle helper. Model-set
    // changes invalidate the dependent class/attribute picks for S2.
    const roleChecks = [
      ["data-s1-host", "s1", "hosts", null],
      ["data-s1-target", "s1", "targets", null],
      ["data-s2-pmodel", "s2", "parentModels", { parentClass: "", props: [] }],
      ["data-s2-cmodel", "s2", "childModels", { childClass: "" }],
      ["data-s3-pipe", "s3", "pipes", null],
      ["data-s3-wall", "s3", "walls", null],
      ["data-s3-host", "s3", "hosts", null],
      ["data-s4-rmodel", "s4", "roomModels", null],
      ["data-s4-cmodel", "s4", "childModels", null],
      ["data-s5-rmodel", "s5", "roomModels", null],
      ["data-s5-cmodel", "s5", "childModels", { props: [] }],
    ];
    for (const [attr, scenario, field, resetPatch] of roleChecks) {
      const box = t.closest(`[${attr}]`);
      if (!box) continue;
      const name = modelChoices()[Number(box.getAttribute(attr))]?.fileName;
      if (!name) return;
      const cur = new Set(rel.getRoles(scenario)[field] || []);
      box.checked ? cur.add(name) : cur.delete(name);
      return set(scenario, { [field]: [...cur], ...(resetPatch || {}) });
    }
  });

  const _autoApplied = new Set();
  function applyDisciplineDefaults() {
    const byTag = (tag) => modelChoices().filter((m) => m.tag === tag).map((m) => m.fileName);
    const apply = (key, scenario, field, tag) => {
      if (_autoApplied.has(key)) return false;
      const cur = rel.getRoles(scenario)[field] || [];
      if (cur.length) { _autoApplied.add(key); return false; }
      const hits = byTag(tag);
      if (!hits.length) return false; // retry when models arrive later
      _autoApplied.add(key);
      rel.setRoles(scenario, { [field]: hits });
      return true;
    };
    let changed = false;
    changed = apply("s1hosts", "s1", "hosts", "VOID") || changed;
    changed = apply("s3hosts", "s3", "hosts", "VOID") || changed;
    changed = apply("s3walls", "s3", "walls", "ARC") || changed;
    changed = apply("s4rooms", "s4", "roomModels", "ARC") || changed;
    changed = apply("s5rooms", "s5", "roomModels", "ARC") || changed;
    return changed;
  }

  // language switch: the header follows data-i18n, the cards re-render
  document.addEventListener("languageLoaded", scheduleRender);
  window.addEventListener("rel-changed", scheduleRender);
  window.addEventListener("cls-changed", scheduleRender);
  window.addEventListener("coo-models-changed", scheduleRender);

  host.__relPanelRender = render;
  render();
}
