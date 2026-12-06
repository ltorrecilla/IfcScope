// ============================================================
// ext-infopanel.js, external data overlay: info-panel injection
// ============================================================
// Non-invasive append-hook + "External" tab. main.js owns two
// property hosts:
//   #prop-popup-content   (Structure Inspector popup)
//   #tree-prop-content    (tree side panel)
// Both are rewritten via host.innerHTML on every selection by
// renderElementProperties(). We do NOT patch that function.
// Instead we listen for `qcp-selection`, wait one microtask for
// main.js to finish its innerHTML write, then append our own
// "EXT: <discipline>" sections built from the overlay store.
//
// A MutationObserver re-appends if the host is rewritten again
// (e.g. tab switch) while the same element stays selected, so our
// sections never get orphaned or duplicated.
//
// Read-only: shows overlay values; never mutates the store.
// Lives alongside the others under js/ext/.
// ============================================================

// build handshake, bootstrap warns if module versions diverge
// v12: scoped dark interface styling and theme-safe menus.
// v13: files renamed with hyphens (ext-*.js), no behaviour change.
export const EXT_BUILD = 13;

const HOST_IDS = ["prop-popup-content", "tree-prop-content"];
const MARK = "data-ext-section"; // tag our injected nodes for idempotency

// i18n: window.t (common.js) with the English text as fallback
const tt = (k, fb, v) =>
  typeof window !== "undefined" && typeof window.t === "function"
    ? window.t(k, fb, v)
    : v ? String(fb).replace(/\{(\w+)\}/g, (m, x) => (v[x] != null ? String(v[x]) : m)) : fb;

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export class ExtInfoPanel {
  constructor({ store, panel }) {
    this.store = store;
    this.panel = panel;        // ExtPanel, for localId -> key resolution
    this._currentLocalId = null;
    this._pending = false;
    // section open/closed state by section key, kept across selections;
    // unknown key -> default (groups open, relationship "Details" closed)
    this._secCollapsed = new Map();

    window.addEventListener("qcp-selection", (e) => {
      const ids = e.detail?.localIds || e.detail?.ids || [];
      const list = Array.isArray(ids) ? ids : [ids];
      this._currentLocalId = list.length ? Number(list.at(-1)) : null;
      this._scheduleInject();
    });

    this._attachObservers();
    // per-pane tab state: "props" = main.js content, "external" = overlay only
    this._tab = "props";      // floating 3D popup
    this._treeTab = "props";  // structure-inspector right pane
    this._extBtns = {};
    this._injectTabButton("prop-popup-tabs", "_tab");
    this._injectTabButton("tree-prop-tabs", "_treeTab");
    document.addEventListener("languageLoaded", () => this.refresh());
  }

  // ----------------------------------------------------------
  // "External" tab next to Properties/Quantities, injected into
  // both the 3D popup bar and the structure-inspector bar. The
  // bars are static HTML, so one-time injection is enough.
  // main.js's click handlers ignore our button (no data-prop-tab),
  // and its sync functions only toggle [data-prop-tab] buttons.
  // ----------------------------------------------------------
  _injectTabButton(barId, field) {
    const bar = document.getElementById(barId);
    if (!bar || bar.querySelector("[data-ext-tab]")) return;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "prop-tab";
    btn.setAttribute("data-ext-tab", "1");
    btn.setAttribute("data-i18n", "extInfoTab");   // common.js retranslates it
    btn.textContent = tt("extInfoTab", "External");
    bar.appendChild(btn);
    this._extBtns[barId] = btn;
    btn.addEventListener("click", () => {
      this[field] = "external";
      this._syncTabButtons();
      this._scheduleInject();
    });

    // clicking Properties/Quantities returns to main.js content;
    // main.js handles its own active state and re-render, we just
    // flip our mode and let the observer re-run the injection
    bar.addEventListener("click", (e) => {
      if (e.target.closest("[data-prop-tab]")) {
        this[field] = "props";
        this._syncTabButtons();
        this._scheduleInject();
      }
    });
  }

  _syncTabButtons() {
    const states = { "prop-popup-tabs": this._tab, "tree-prop-tabs": this._treeTab };
    for (const [barId, tab] of Object.entries(states)) {
      const bar = document.getElementById(barId);
      const btn = this._extBtns[barId];
      if (!bar || !btn) continue;
      const ext = tab === "external";
      btn.classList.toggle("active", ext);
      if (ext)
        bar.querySelectorAll("[data-prop-tab]").forEach((b) => b.classList.remove("active"));
    }
  }

  // watch each host so re-renders re-trigger our append.
  // CRITICAL: observers MUST be fully disconnected while we mutate the
  // host ourselves. A boolean guard is not enough, MutationObserver
  // callbacks are delivered in a later microtask, after the guard has
  // been cleared, which produced an infinite remove/append/observe loop
  // that froze the app on the first cell click.
  _attachObservers() {
    this._hosts = HOST_IDS.map((id) => document.getElementById(id)).filter(Boolean);
    this._observer = new MutationObserver(() => this._scheduleInject());
    this._observeAll();
  }
  _observeAll() {
    for (const host of this._hosts)
      this._observer.observe(host, { childList: true });
  }

  _scheduleInject() {
    if (this._pending) return;
    this._pending = true;
    // let main.js finish its synchronous innerHTML write first
    queueMicrotask(() => {
      this._pending = false;
      this._inject();
    });
  }

  // localId -> overlay row -> section HTML
  _rowForCurrent() {
    if (this._currentLocalId == null) return null;
    // v3: rows live in per-class lists; the selected element may belong to
    // any linked class, not just the one active in the table.
    // v6: localIds are only unique within one model, and viewer selections
    // can only come from models with a live source, so restrict the scan
    // to available models when the panel exposes them.
    const id = Number(this._currentLocalId);
    const availList = this.panel?.multi?.availableModelIds?.() || [];
    const avail = new Set(availList);
    for (const entry of this.store.allRows()) {
      if (entry.row.localId !== id) continue;
      if (avail.size && !avail.has(entry.modelId)) continue;
      return { key: entry.key, row: entry.row, cls: entry.cls };
    }
    return null;
  }

  _buildSectionsHtml(key, row, cls) {
    const st = this.store.state;
    if (!st.attributes || !st.attributes.length) return "";
    let html = "";
    // Discipline first, then group - same collapsible prop-section markup
    // the Properties/Quantities panels use. v5: one section per
    // discipline/group pair holding attributes of the element's class.
    for (const { discipline, groups } of this.store.structureFor(cls || null)) {
      for (const { group, attrs } of groups) {
        const rows = attrs
          .map((a) => ({ name: a.name, value: row.values[a.id], helper: !!a.relHelper }))
          .filter((x) => x.value !== undefined && x.value !== "" && x.value !== null);
        if (!rows.length) continue;
        const title = `${discipline.name} / ${group.name}`;
        const main = rows.filter((r) => !r.helper);
        const help = rows.filter((r) => r.helper);
        const rowHtml = (r) =>
          `<div class="prop-row">` +
          `<div class="prop-key" title="${esc(r.name)}">${esc(r.name)}</div>` +
          `<div class="prop-val" title="${esc(r.value)}">${esc(r.value)}</div>` +
          `</div>`;
        html +=
          `<div class="prop-section">` +
          `<div class="prop-section-title" data-toggle="ext-prop-section" data-sec-key="${esc(title)}">` +
          `${esc(title)} <span class="text-slate-400 font-normal">(${main.length})</span></div>` +
          `<div class="prop-section-body">`;
        for (const r of main) html += rowHtml(r);
        // Model relationships calculation values: collapsed "Details"
        if (help.length) {
          html +=
            `<div class="prop-section ext-rel-details" data-default-collapsed="1" style="margin:6px 0 0">` +
            `<div class="prop-section-title" data-toggle="ext-prop-section" data-sec-key="${esc(title)}::details"` +
            ` title="${esc(tt("extInfoDetailsTip", "Calculation values of Model relationships"))}" style="color:var(--viewer-data-muted, #64748b);text-transform:none;letter-spacing:0;border-bottom:none;margin-bottom:2px">` +
            `${esc(tt("loadDetails", "Details"))} <span class="text-slate-400 font-normal">(${help.length})</span></div>` +
            `<div class="prop-section-body" style="padding:0 0 0 10px">`;
          for (const r of help) html += rowHtml(r);
          html += `</div></div>`;
        }
        html += `</div></div>`;
      }
    }
    if (!html) return "";
    return (
      `<div class="ext-info-key text-[10px] text-slate-400 italic pb-1">` +
      `${esc(tt("extInfoOverlayKey", "Overlay key: {key}", { key }))}</div>` +
      html
    );
  }

  _inject() {
    const hit = this._rowForCurrent();
    // stop observing before touching the DOM, our own mutations must
    // never generate observer records (see _attachObservers note)
    this._observer.disconnect();
    try {
      for (const host of this._hosts) {
        const isPopup = host.id === "prop-popup-content";
        const externalMode = isPopup
          ? this._tab === "external"
          : this._treeTab === "external";

        // desired content for this host:
        //  - External tab:   overlay sections only (or a placeholder)
        //  - Props/Qtos tab: nothing from us, main.js content only
        let html = "";
        if (externalMode) {
          html = hit
            ? this._buildSectionsHtml(hit.key, hit.row, hit.cls) ||
              this._placeholderHtml(tt("extInfoNoData", "No external data on this element yet."))
            : this._placeholderHtml(tt("extInfoNotLinked", "No selection, or the element is not linked in the External Data table."));
        }

        const stale = host.querySelectorAll(`[${MARK}]`);
        // skip DOM writes entirely when nothing changed (cheap idempotency)
        const unchanged = stale.length === 1 && stale[0].dataset.extHtml === html;
        if (!unchanged) {
          stale.forEach((n) => n.remove());
          if (html) {
            const wrap = document.createElement("div");
            wrap.setAttribute(MARK, "1");
            wrap.dataset.extHtml = html; // pristine snapshot for the comparison above
            wrap.innerHTML = html;
            wrap.querySelectorAll('[data-toggle="ext-prop-section"]').forEach((el) => {
              const section = el.parentElement;
              const key = el.dataset.secKey || el.textContent;
              const dflt = section?.dataset.defaultCollapsed === "1";
              const isCollapsed = this._secCollapsed.has(key) ? this._secCollapsed.get(key) : dflt;
              if (section) section.classList.toggle("collapsed", isCollapsed);
              el.addEventListener("click", (ev) => {
                ev.stopPropagation();   // nested Details must not toggle its group
                if (!section) return;
                this._secCollapsed.set(key, section.classList.toggle("collapsed"));
              });
            });
            host.appendChild(wrap);
          }
        }
        // External tab owns the host viewport: hide main.js's nodes
        for (const child of host.children) {
          const ours = child.hasAttribute(MARK);
          child.style.display = externalMode && !ours ? "none" : "";
        }
      }
      this._syncTabButtons();
    } finally {
      // flush anything queued while (dis)connecting, then resume watching
      this._observer.takeRecords();
      this._observeAll();
    }
  }

  _placeholderHtml(msg) {
    return `<p class="text-slate-400 italic text-center py-8">${esc(msg)}</p>`;
  }

  // manual refresh (e.g. after an overlay edit while something is selected)
  // language switch: _inject skips unchanged html, so new text lands
  refresh() {
    this._scheduleInject();
  }

  destroy() {
    if (this._observer) this._observer.disconnect();
    for (const host of this._hosts || []) {
      host.querySelectorAll(`[${MARK}]`).forEach((n) => n.remove());
    }
  }
}
