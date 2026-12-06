// ============================================================
// ext-filter.js, external data overlay: 3D Filter External tab
// ============================================================
// Third tab in the viewer's "Filter & Classifier" popup. Filters,
// isolates and colours 3D elements by OVERLAY data (the External
// Data table), not IFC psets.
//
// Deliberately renders the SAME DOM the native Filter tab renders
// (settings-row selects, classifier-section header with Color all /
// Isolate, "All values" toggle, filter-prop collapsible headers with
// per-property palette + eye-off buttons, classifier-color-trigger
// swatches with the inline classifier-color-palette) so every pixel,
// button and colour option matches, zero custom CSS. The palette
// list itself comes from main.js via window.__extViewer.palette.
//
// Selection cascade mirrors the native Filter:
//   1. Model  2. IFC Class  3. Discipline
// then every attribute of the discipline lists its distinct values,
// first 20 per attribute with the native "Load more" button.
//
// Viewer actions go through window.__extViewer (isolate / color /
// clearColor). Element ids come from the overlay store rows
// (localId == fragments expressID), no IFC re-read.
//
// Model visibility belongs to the classifier (Models tab + eye): this
// tab's model checkboxes only narrow its own value lists. Isolate skips
// models the classifier hides, and ending an isolation hands visibility
// back to the viewer's own pass (classifier, spaces, hidden elements)
// instead of making every model visible. Re-renders keep the scroll
// position of the model list and of the value list.
//
// Lives alongside the others under js/webifc/.
// ============================================================

// build handshake, bootstrap warns if module versions diverge
// v12: scoped dark interface styling and theme-safe menus.
// v13: files renamed with hyphens (ext-*.js), no behaviour change.
export const EXT_BUILD = 13;

const PAGE = 20;

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

import { isModelIdAlias, canonicalModelId, displayModelName } from "./ext-match.js";

// i18n: window.t (common.js) with the English text as fallback
const tt = (k, fb, v) =>
  typeof window !== "undefined" && typeof window.t === "function"
    ? window.t(k, fb, v)
    : v ? String(fb).replace(/\{(\w+)\}/g, (m, x) => (v[x] != null ? String(v[x]) : m)) : fb;


export class ExtFilter {
  constructor({ store, panel }) {
    this.store = store;
    this.panel = panel;
    this.content = document.getElementById("ext-filter-popup-content");
    this.tabsBar = document.getElementById("fc-tabs");

    this.selDisc = "";
    this.selClass = "";
    this.checked = new Set();       // "attrId::value", checked value groups
    this.colors = new Map();        // "attrId::value" -> palette value
    this.shown = new Map();         // attrId -> rendered value count
    this.collapsed = new Set();     // collapsed attribute sections
    this.detailsOpen = false;       // Model relationships calculation attributes block
    this.paletteOpenKey = null;     // key whose inline palette is open
    this.modelChecked = null;       // Set(modelId) checked in THIS tab; null = all

    this.isolated = false;          // a filter/isolation is on screen now (Show all ends it)
    this._seeded = false;           // checked set seeded once per discipline

    this._wireTab();
    // language switch: rebuild the list when it is on screen
    document.addEventListener("languageLoaded", () => {
      if (this.content && this.content.childElementCount) this.render();
    });
  }

  key(attrId, value) { return attrId + "::" + value; }

  // v6: rows carry a modelId; viewer isolate/color works on localIds,
  // which are only meaningful for models with a live source. Rows of
  // unavailable models are counted in the value lists but excluded
  // from viewer actions.
  _isAvailable(modelId) {
    const multi = this.panel?.multi;
    return multi ? multi.isAvailable(modelId) : true;
  }

  _viewer() { return window.__extViewer || null; }
  _palette() { return this._viewer()?.palette || []; }
  _originalMaterial() { return this._viewer()?.originalMaterial || "__original_material__"; }

  // Is this model shown by the classifier right now? Its eye (registry
  // visible flag) and its Models-tab checkbox both decide. Unknown model
  // or no viewer state: treated as shown.
  _modelShownInViewer(modelId) {
    const rec = this._viewer()?._rec?.(modelId);
    if (!rec) return true;
    if (rec.visible === false) return false;
    const st = window.viewerState;
    if (st && st.classifierReady && Array.isArray(st.classifierGroups)) {
      for (const g of st.classifierGroups) {
        if (g.classification === "MODELS" && g.model === rec.model && !st.classifierActiveKeys.has(g.key)) return false;
      }
    }
    return true;
  }

  // isolate only inside models the classifier shows
  async _isolate(groups) {
    const v = this._viewer();
    if (!v) return;
    const shown = groups.filter((g) => this._modelShownInViewer(g.modelId));
    await v.isolate(v.federated ? shown : shown.flatMap((g) => g.localIds));
  }

  // end of an isolation: the viewer recomputes visibility from its own
  // state (classifier models + classes, rooms, hidden elements). Any
  // model re-applied with its CURRENT eye flag triggers that pass.
  async _restoreVisibility() {
    const coo = window.__cooModels;
    const list = coo?.list?.() || [];
    if (list.length && typeof coo.setVisible === "function") {
      coo.setVisible(list[0].id, list[0].visible !== false);
      return;
    }
    await this._viewer()?.showAll?.(); // no registry: old behaviour
  }

  // ----------------------------------------------------------
  // tab wiring, main.js's applyFcTab only manages its own two
  // contents; we show/hide ours and hide theirs when active
  // ----------------------------------------------------------
  _wireTab() {
    if (document.documentElement.dataset.extFilterWired) return;
    document.documentElement.dataset.extFilterWired = "1";
    // FALLBACK ONLY (older main.js without ext-filter as first-class tab):
    // ensure the pane shows and renders when the tab is clicked. With the
    // current main.js this runs after setFcTab and is a harmless repaint.
    document.addEventListener("click", (e) => {
      const b = e.target.closest("[data-fc-tab]");
      if (!b || !b.closest("#fc-tabs")) return;
      const mine = b.dataset.fcTab === "ext-filter";
      const mineEl = this._content();
      if (!mineEl) return;
      if (mine) {
        b.classList.add("active");
        const cls = document.getElementById("classifier-popup-content");
        const flt = document.getElementById("filter-popup-content");
        if (cls) cls.style.display = "none";
        if (flt) flt.style.display = "none";
        mineEl.style.display = "";
        this.render();
      } else {
        mineEl.style.display = "none";
      }
    });
  }

  // ALWAYS re-resolve: the popup markup may have been replaced since init
  _content() {
    this.content = document.getElementById("ext-filter-popup-content");
    return this.content;
  }

  // ----------------------------------------------------------
  // data helpers
  // ----------------------------------------------------------
  // models of THIS tab: the deduplicated store registry (IFC identities)
  _models() {
    return (this.store.state.models || []).slice();
  }
  _modelOn(modelId) {
    return !this.modelChecked || this.modelChecked.has(modelId);
  }
  _pairsForValue(attrId, value) {
    const out = []; // [{ modelId, localId }]
    for (const { modelId, row } of this.store.allRows()) {
      if (row.localId == null || !this._modelOn(modelId) || !this._isAvailable(modelId)) continue;
      const v = row.values[attrId];
      if (v !== undefined && v !== null && String(v) === value)
        out.push({ modelId, localId: row.localId });
    }
    return out;
  }
  // per-model groups for the federated bridge: [{ modelId, localIds }]
  _groupsForKeys(keys) {
    const byModel = new Map();
    for (const k of keys) {
      const sep = k.indexOf("::");
      for (const p of this._pairsForValue(k.slice(0, sep), k.slice(sep + 2))) {
        if (!byModel.has(p.modelId)) byModel.set(p.modelId, new Set());
        byModel.get(p.modelId).add(p.localId);
      }
    }
    return [...byModel].map(([modelId, ids]) => ({ modelId, localIds: [...ids] }));
  }
  // "Filter view": Excel-style filter over the ticked values. Values of ONE
  // attribute combine with OR, different attributes with AND. An attribute
  // with every value ticked does not filter. Candidates: rows of this
  // discipline (and class, when picked) holding at least one value; a row
  // with no value for a filtering attribute drops out.
  _filteredGroups() {
    const attrs = this._attrs();
    const ids = attrs.map((a) => a.id);
    const active = [];
    for (const a of attrs) {
      const vals = this._valuesOf(a.id);
      if (!vals.length) continue;
      const allowed = new Set(vals.filter((r) => this.checked.has(this.key(a.id, r.value))).map((r) => r.value));
      if (allowed.size < vals.length) active.push({ id: a.id, allowed });
    }
    const filled = (v) => v !== undefined && v !== null && v !== "";
    const byModel = new Map();
    for (const { modelId, row, cls } of this.store.allRows()) {
      if (row.localId == null || !this._modelOn(modelId) || !this._isAvailable(modelId)) continue;
      if (this.selClass && cls && cls !== this.selClass) continue;
      if (!ids.some((id) => filled(row.values[id]))) continue;
      let ok = true;
      for (const f of active) {
        const v = row.values[f.id];
        if (!filled(v) || !f.allowed.has(String(v))) { ok = false; break; }
      }
      if (!ok) continue;
      if (!byModel.has(modelId)) byModel.set(modelId, new Set());
      byModel.get(modelId).add(row.localId);
    }
    return [...byModel].map(([modelId, set]) => ({ modelId, localIds: [...set] }));
  }
  // legacy flat set (old single-model bridge): localIds only
  _idsForKeys(keys) {
    const ids = new Set();
    for (const g of this._groupsForKeys(keys)) g.localIds.forEach((id) => ids.add(id));
    return [...ids];
  }

  _valuesOf(attrId) {
    const counts = new Map();
    for (const { modelId, row } of this.store.allRows()) {
      if (!this._modelOn(modelId)) continue;
      const v = row.values[attrId];
      if (v === undefined || v === null || v === "") continue;
      const s = String(v);
      counts.set(s, (counts.get(s) || 0) + 1);
    }
    return [...counts.entries()]
      .map(([value, count]) => ({ value, count }))
      .sort((a, b) => a.value.localeCompare(b.value, undefined, { numeric: true }));
  }

  _attrs() {
    return this.store.state.attributes.filter(
      (a) =>
        a.disciplineId === this.selDisc &&
        (!this.selClass || a.ifcClass === this.selClass),
    );
  }

  _allGroups() {
    // flat [{attrId, attrName, value, count, key}] for the discipline
    const out = [];
    for (const a of this._attrs())
      for (const r of this._valuesOf(a.id))
        out.push({ attrId: a.id, attrName: a.name, value: r.value, count: r.count, key: this.key(a.id, r.value) });
    return out;
  }

  // native behaviour: after (re)building groups, everything starts checked
  _seedChecked() {
    this.checked = new Set(this._allGroups().map((g) => g.key));
    this._seeded = true;
  }

  // ----------------------------------------------------------
  // render, native Filter markup, our data + data-ext-* hooks
  // ----------------------------------------------------------
  render() {
    this._content();
    if (!this.content || this.content.style.display === "none") return;
    // every scroll area keeps its own position across the innerHTML swap
    const keep = {
      content: this.content.scrollTop || 0,
      models: this.content.querySelector(".ext-model-checks")?.scrollTop || 0,
      groups: this.content.querySelector(".classifier-groups")?.scrollTop || 0,
    };
    try {
      this._renderInner();
      const m = this.content.querySelector(".ext-model-checks");
      if (m && keep.models) m.scrollTop = keep.models;
      const g = this.content.querySelector(".classifier-groups");
      if (g && keep.groups) g.scrollTop = keep.groups;
      if (keep.content) this.content.scrollTop = keep.content;
    } catch (err) {
      console.error("[ExtFilter] render failed", err);
      this.content.innerHTML =
        '<p class="text-red-500 text-xs text-center py-8 px-3">' +
        tt("extFltRenderFailed", "Filter External failed to render: {msg}<br>Check the browser console.", { msg: esc(err?.message || err) }) + "</p>";
    }
  }

  _renderInner() {

    const st = this.store.state;
    if (!st.disciplines.length) {
      this.content.innerHTML =
        '<p class="text-slate-400 italic text-center py-8">' + esc(tt("extFltNoDisciplines", "No disciplines yet. Add them in the External Data tab.")) + "</p>";
      return;
    }
    if (!this.selDisc || !this.store.getDiscipline(this.selDisc)) {
      this.selDisc = st.disciplines[0].id;
      this._seeded = false;
    }
    if (!this._seeded) this._seedChecked();

    const models = this._models();
    const nameOf = (id) =>
      displayModelName(models.find((m) => m.id === id)?.fileName || id);
    // Models: checkbox list, ALL rows below follow the checked set
    let html = "";
    html += '<div class="settings-row"><label class="settings-label">' + esc(tt("vsetModels", "Models")) + "</label>";
    html += '<div class="ext-model-checks" style="max-height:96px;overflow-y:auto;border:1px solid var(--border-light,#e2e8f0);border-radius:6px;padding:2px 4px;flex:1;min-width:0;">';
    if (!models.length) {
      html += '<p class="text-slate-400 italic" style="font-size:11px;margin:4px 0;">' + esc(tt("extFltNoModels", "No models linked yet.")) + "</p>";
    }
    for (const m of models) {
      const on = this._modelOn(m.id);
      html +=
        '<label style="display:flex;align-items:center;gap:6px;font-size:11px;padding:1px 2px;cursor:pointer;">' +
        '<input type="checkbox" data-ext-model="' + esc(m.id) + '"' + (on ? " checked" : "") + ' style="accent-color:#2563eb;flex-shrink:0;">' +
        '<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="' + esc(nameOf(m.id)) + '">' + esc(nameOf(m.id)) + "</span></label>";
    }
    html += "</div></div>";
    const classes = Object.keys(st.lists || {});
    if (!this.selClass || !classes.includes(this.selClass))
      this.selClass = st.activeClass || classes[0] || "";
    html += this._select("class", tt("vfltIfcClass", "IFC class"),
      classes.length ? classes.map((c) => ({ value: c, label: c })) : [{ value: "", label: "-" }],
      this.selClass, false);
    html += this._select("disc", tt("extDiscipline", "Discipline"), st.disciplines.map((d) => ({ value: d.id, label: d.name })), this.selDisc, false);

    const groups = this._allGroups();
    const active = groups.filter((g) => this.checked.has(g.key)).length;

    if (!groups.length) {
      html += '<p class="text-slate-400 italic text-center py-6">' + esc(tt("extFltNoValues", "This discipline has no filled attribute values yet.")) + "</p>";
      this.content.innerHTML = html;
      this._wireControls();
      return;
    }

    const anyColor = this.colors.size > 0;
    html += '<div class="classifier-groups"><div class="classifier-section">';
    html += '<div class="classifier-section-title">';
    html += '<div class="classifier-section-heading">';
    html +=
      '<button type="button" class="classifier-color-mode-btn' + (anyColor ? " active" : "") +
      '" data-ext-color-all title="' + esc(anyColor ? tt("vfltClearAllColours", "Clear all colours") : tt("vfltColourEveryValueGroup", "Colour every value group")) + '">' +
      esc(anyColor ? tt("vfltUncolor", "Uncolor") : tt("vfltColorAll", "Color all")) + "</button>";
    html +=
      '<button type="button" class="classifier-color-mode-btn' + (this.isolated ? " active" : "") +
      '" data-ext-isolate' + (this.isolated ? "" : " disabled") +
      ' title="' + esc(tt("extFltShowAllTip", "Tick every value again and end the filter (the Models tab decides visibility)")) + '">' +
      esc(tt("extFltShowAll", "Show all")) + "</button>";
    html += "<span>" + esc(tt("extFltValues", "Values")) + "</span></div>";
    html += '<span class="classifier-section-count">' + active + "/" + groups.length + "</span></div>";

    const allChecked = active === groups.length ? " checked" : "";
    html += '<label class="classifier-row classifier-row-all" title="' + esc(tt("vclsToggleAll", "Toggle all")) + '">';
    html += '<span class="classifier-color-spacer" aria-hidden="true"></span>';
    html += '<input type="checkbox" data-ext-toggle-all' + allChecked + " />";
    html += '<span class="classifier-row-label">' + esc(tt("vfltAllValues", "All values")) + "</span></label>";

    // results first; Model relationships calculation attributes (relHelper)
    // go in a collapsed "Details" block at the bottom
    const allAttrs = this._attrs();
    const mainAttrs = allAttrs.filter((a) => !a.relHelper);
    const helperAttrs = allAttrs.filter((a) => a.relHelper && this._valuesOf(a.id).length);
    const renderAttr = (attr) => {
      const rows = this._valuesOf(attr.id);
      if (!rows.length) return;
      const collapsed = this.collapsed.has(attr.id);
      const propActive = rows.filter((r) => this.checked.has(this.key(attr.id, r.value))).length;
      const propColored = rows.length > 0 && rows.every((r) => this.colors.has(this.key(attr.id, r.value)));
      const attrEsc = esc(attr.id);

      html += '<div class="filter-prop">';
      html += '<div class="filter-prop-header">';
      html +=
        '<button type="button" class="filter-prop-toggle" data-ext-prop="' + attrEsc +
        '" aria-expanded="' + (!collapsed) + '">' +
        '<i data-lucide="' + (collapsed ? "chevron-right" : "chevron-down") + '"></i>' +
        '<span class="filter-prop-name" title="' + esc(attr.name) + '">' + esc(attr.name) + "</span></button>";
      html +=
        '<button type="button" class="filter-prop-act' + (propColored ? " active" : "") +
        '" data-ext-prop-color="' + attrEsc +
        '" title="' + esc(tt("extFltColourAttr", "Colour every value of this attribute")) + '"><i data-lucide="palette"></i></button>';
      html +=
        '<button type="button" class="filter-prop-act" data-ext-prop-isolate="' + attrEsc +
        '" title="' + esc(tt("extFltIsolateAttr", "Isolate the checked values of this attribute")) + '"><i data-lucide="eye-off"></i></button>';
      html += '<span class="classifier-row-count">' + propActive + "/" + rows.length + "</span></div>";

      if (!collapsed) {
        html += '<div class="filter-prop-values">';
        const shown = Math.min(rows.length, this.shown.get(attr.id) || PAGE);
        for (let i = 0; i < shown; i++) {
          const r = rows[i];
          const k = this.key(attr.id, r.value);
          const checked = this.checked.has(k) ? " checked" : "";
          html += '<div class="classifier-row">';
          html += this._colorButton(k, r.value);
          html += '<input type="checkbox" data-ext-key="' + esc(k) + '"' + checked + " />";
          html += '<span class="classifier-row-label" title="' + esc(r.value) + '">' + esc(r.value) + "</span>";
          html += '<span class="classifier-row-count">' + r.count + "</span>";
          html += "</div>";
        }
        if (rows.length > shown) {
          const remaining = rows.length - shown;
          const next = Math.min(remaining, PAGE);
          html +=
            '<button type="button" class="filter-load-more" data-ext-more="' + attrEsc +
            '">' + esc(tt("vfltLoadMoreHidden", "Load {n} more ({hidden} hidden)", { n: next, hidden: remaining })) + "</button>";
        }
        html += "</div>";
      }
      html += "</div>";
    };
    for (const attr of mainAttrs) renderAttr(attr);
    if (helperAttrs.length) {
      html += '<div class="filter-prop ext-rel-details">';
      html += '<div class="filter-prop-header">';
      html +=
        '<button type="button" class="filter-prop-toggle" data-ext-details aria-expanded="' + this.detailsOpen + '"' +
        ' title="' + esc(tt("extFltDetailsTip", "Calculation attributes of Model relationships")) + '">' +
        '<i data-lucide="' + (this.detailsOpen ? "chevron-down" : "chevron-right") + '"></i>' +
        '<span class="filter-prop-name" style="color:#64748b;font-style:italic">' + esc(tt("loadDetails", "Details")) + "</span></button>";
      html += '<span class="classifier-row-count">' + helperAttrs.length + "</span></div>";
      if (this.detailsOpen) {
        html += '<div style="padding-left:10px">';
        for (const attr of helperAttrs) renderAttr(attr);
        html += "</div>";
      }
      html += "</div>";
    }

    html += "</div></div>";
    this.content.innerHTML = html;
    if (window.lucide?.createIcons) window.lucide.createIcons();
    this._wireControls();
  }

  // exact clone of main.js renderFilterSelect markup
  _select(kind, label, options, selected, withPlaceholder) {
    let h = '<div class="settings-row"><div>';
    h += '<div class="settings-row-label">' + esc(label) + "</div>";
    h += '</div><div class="settings-row-control">';
    h += '<select class="settings-select" data-ext-sel="' + esc(kind) + '"' +
      (options.length === 0 ? " disabled" : "") + ">";
    if (withPlaceholder)
      h += '<option value=""' + (!selected ? " selected" : "") + ">" + esc(tt("vfltSelect", "Select…")) + "</option>";
    for (const o of options) {
      const sel = String(o.value) === String(selected) ? " selected" : "";
      h += '<option value="' + esc(String(o.value)) + '"' + sel + ">" + esc(o.label) + "</option>";
    }
    h += "</select></div></div>";
    return h;
  }

  // exact clone of main.js renderFilterColorButton markup
  _colorButton(k, name) {
    const selected = this.colors.get(k);
    const isOpen = this.paletteOpenKey === k;
    const triggerStyle = selected ? ' style="--classifier-color: ' + esc(selected) + '"' : "";
    let h = '<div class="classifier-color-picker">';
    h +=
      '<button type="button" class="classifier-color-trigger' + (selected ? " has-color" : "") +
      '" data-ext-color-menu="' + esc(k) + '" title="' + esc(tt("vfltSetColour", "Set colour")) + '"' + triggerStyle +
      ' aria-label="' + esc(tt("vfltSelectColourFor", "Select colour for {name}", { name })) + '"></button>';
    if (isOpen) {
      const ORIGINAL = this._originalMaterial();
      h += '<div class="classifier-color-palette" role="listbox">';
      for (const option of this._palette()) {
        const isOriginal = option.value === ORIGINAL;
        const isSelected = isOriginal ? !selected : selected === option.value;
        const classes = ["classifier-color-option", isOriginal ? "is-original" : "", isSelected ? "selected" : ""]
          .filter(Boolean).join(" ");
        const style = isOriginal ? "" : ' style="--classifier-color: ' + esc(option.value) + '"';
        h +=
          '<button type="button" class="' + classes +
          '" data-ext-color-key="' + esc(k) +
          '" data-ext-color-value="' + esc(option.value) +
          '" title="' + esc(option.label) + '"' + style + "></button>";
      }
      h += "</div>";
    }
    h += "</div>";
    return h;
  }

  // ----------------------------------------------------------
  // wiring (re-run after every render, innerHTML swaps the DOM)
  // ----------------------------------------------------------
  _wireControls() {
    const c = this.content;
    const on = (sel, evt, fn) => c.querySelectorAll(sel).forEach((el) => el.addEventListener(evt, fn));

    // model checkboxes: narrow every value list and 3D action below. They
    // never change model visibility (the classifier owns that); a running
    // isolation is simply re-applied with the narrowed set.
    on("[data-ext-model]", "change", (e) => {
      const id = e.currentTarget.dataset.extModel;
      const all = this._models().map((m) => m.id);
      if (!this.modelChecked) this.modelChecked = new Set(all);
      e.currentTarget.checked ? this.modelChecked.add(id) : this.modelChecked.delete(id);
      if (this.modelChecked.size === all.length) this.modelChecked = null; // all = no filter
      this.shown.clear();
      this.paletteOpenKey = null;
      this._seeded = false;
      this.render();
      this._syncViewer();
      if (this.colors.size) this._applyColors();
    });

    const clsSel = c.querySelector('[data-ext-sel="class"]');
    if (clsSel) clsSel.addEventListener("change", () => {
      this.selClass = clsSel.value;
      this.shown.clear();
      this.paletteOpenKey = null;
      this._seeded = false;
      this.render();
      this._syncViewer();
    });
    const disc = c.querySelector('[data-ext-sel="disc"]');
    if (disc) disc.addEventListener("change", () => {
      this.selDisc = disc.value;
      this.shown.clear();
      this.collapsed.clear();
      this.colors.clear();
      this.paletteOpenKey = null;
      this._seeded = false;
      this.render();
      this._syncViewer();
      this._applyColors();
    });

    on("[data-ext-details]", "click", () => {
      this.detailsOpen = !this.detailsOpen;
      this.render();
    });
    on("[data-ext-prop]", "click", (e) => {
      const id = e.currentTarget.dataset.extProp;
      if (this.collapsed.has(id)) this.collapsed.delete(id);
      else this.collapsed.add(id);
      this.render();
    });
    on("[data-ext-more]", "click", (e) => {
      const id = e.currentTarget.dataset.extMore;
      this.shown.set(id, (this.shown.get(id) || PAGE) + PAGE);
      this.render();
    });
    on("[data-ext-key]", "change", (e) => {
      const k = e.currentTarget.dataset.extKey;
      if (e.currentTarget.checked) this.checked.add(k);
      else this.checked.delete(k);
      this._syncViewer();
      this.render();
    });
    on("[data-ext-toggle-all]", "change", (e) => {
      if (e.currentTarget.checked) this._seedChecked();
      else this.checked.clear();
      this._syncViewer();
      this.render();
    });

    // inline palette (native look): trigger toggles, option applies
    on("[data-ext-color-menu]", "click", (e) => {
      e.stopPropagation();
      const k = e.currentTarget.dataset.extColorMenu;
      this.paletteOpenKey = this.paletteOpenKey === k ? null : k;
      this.render();
    });
    on("[data-ext-color-key]", "click", (e) => {
      e.stopPropagation();
      const k = e.currentTarget.dataset.extColorKey;
      const v = e.currentTarget.dataset.extColorValue;
      if (v === this._originalMaterial()) this.colors.delete(k);
      else this.colors.set(k, v);
      this.paletteOpenKey = null;
      this.render();
      this._applyColors();
    });

    // section header actions
    const colorAll = c.querySelector("[data-ext-color-all]");
    if (colorAll) colorAll.addEventListener("click", () => {
      if (this.colors.size) {
        this.colors.clear();
      } else {
        // cycle the palette (skipping "original") across all value groups
        const opts = this._palette().filter((o) => o.value !== this._originalMaterial());
        let i = 0;
        for (const g of this._allGroups()) {
          this.colors.set(g.key, opts.length ? opts[i % opts.length].value : "#d4d4d8");
          i++;
        }
      }
      this.render();
      this._applyColors();
    });
    const iso = c.querySelector("[data-ext-isolate]");
    if (iso) iso.addEventListener("click", async () => {
      // Show all: every value ticked again, visibility back to the classifier
      this._seedChecked();
      await this._syncViewer();
      this.render();
    });

    // per-attribute actions
    on("[data-ext-prop-color]", "click", (e) => {
      const attrId = e.currentTarget.dataset.extPropColor;
      const keys = this._valuesOf(attrId).map((r) => this.key(attrId, r.value));
      const done = keys.length > 0 && keys.every((k) => this.colors.has(k));
      if (done) {
        keys.forEach((k) => this.colors.delete(k));
      } else {
        const opts = this._palette().filter((o) => o.value !== this._originalMaterial());
        keys.forEach((k, i) => this.colors.set(k, opts.length ? opts[i % opts.length].value : "#d4d4d8"));
      }
      this.render();
      this._applyColors();
    });
    on("[data-ext-prop-isolate]", "click", async (e) => {
      const attrId = e.currentTarget.dataset.extPropIsolate;
      const keys = this._valuesOf(attrId)
        .map((r) => this.key(attrId, r.value))
        .filter((k) => this.checked.has(k));
      if (!this._viewer()) return;
      await this._ensureLocalIds();
      this.isolated = true;
      await this._isolate(this._groupsForKeys(keys));
      this.render();
    });
  }

  // ----------------------------------------------------------
  // viewer sync
  // ----------------------------------------------------------
  // rows written by Model relationships carry a GlobalId only: resolve
  // their localIds (per class, per model) before any 3D action. No class
  // picked -> every class holding attributes of the discipline.
  async _ensureLocalIds() {
    const classes = this.selClass
      ? [this.selClass]
      : [...new Set(this._attrs().map((a) => a.ifcClass).filter(Boolean))];
    for (const cls of classes) await this._ensureLocalIdsFor(cls);
  }
  async _ensureLocalIdsFor(cls) {
    const list = this.store.listFor(cls);
    if (!list) return;
    const panel = this.panel || window.__extOverlay?.panel;
    const resolver = panel?.resolver;
    const multi = panel?.multi;
    if (!resolver || !multi) return;
    const wanted = new Map(); // mid -> [sk]
    for (const [sk, row] of Object.entries(list.rows)) {
      if (row.localId != null || !row.globalId) continue;
      const mid = row.modelId || "";
      if (!multi.isAvailable(mid)) continue;
      if (!wanted.has(mid)) wanted.set(mid, []);
      wanted.get(mid).push(sk);
    }
    for (const [mid, sks] of wanted) {
      const idx = await resolver.mapFor(mid, cls);
      if (!idx) continue;
      const patch = {};
      for (const sk of sks) {
        const lid = idx.guidToLocal?.get(list.rows[sk].globalId);
        if (lid != null) patch[sk] = lid;
      }
      if (Object.keys(patch).length) this.store.patchLocalIds(patch, cls);
    }
  }

  // any value unticked = an attribute filters (AND/OR, see _filteredGroups)
  _filterActive() {
    for (const a of this._attrs())
      for (const r of this._valuesOf(a.id))
        if (!this.checked.has(this.key(a.id, r.value))) return true;
    return false;
  }

  // Live filter: while any value is unticked, only the matching elements
  // are shown (inside the models the Models tab shows; no match = empty
  // view). Everything ticked again: visibility goes back to the
  // classifier, once. isolationOnly is kept for callers, no longer used.
  async _syncViewer(_opts = {}) {
    await this._ensureLocalIds();
    if (!this._viewer()) return;
    if (this._filterActive()) {
      this.isolated = true;
      await this._isolate(this._filteredGroups());
    } else if (this.isolated) {
      this.isolated = false;
      await this._restoreVisibility();
    }
  }

  async _applyColors() {
    const v = this._viewer();
    if (!v) return;
    await this._ensureLocalIds();
    if (!this.colors.size) { await v.clearColor(); return; }
    const groups = [];
    for (const [k, color] of this.colors) {
      const gs = this._groupsForKeys([k]);
      if (v.federated) {
        for (const g of gs) groups.push({ modelId: g.modelId, localIds: g.localIds, color });
      } else {
        groups.push({ ids: gs.flatMap((g) => g.localIds), color });
      }
    }
    await v.color(groups, "#d4d4d8"); // grey base coat, same family as the native filter
  }
}
