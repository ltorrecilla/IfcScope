// ============================================================
// qcp-auditviewer.js — 3D bridge + non-compliance highlight
// ============================================================
// The ONLY engine-coupled module. Two jobs:
//
//   1. Bridge. Build GlobalId <-> Fragments localId after a model
//      loads (the text parser's #id is the STEP line number, not the
//      Fragments localId, so GlobalId is the only stable key).
//
//   2. Highlight non-compliant elements by category color via
//      model.setColor()/resetColor() — the exact path main.js uses for
//      its filter paint, so it is known to work. Colors distinguish IDS
//      failures from QCheck error/warning/info.
//
// DESIGN RULE: the audit must survive without this module. Every
// engine touch is capability-guarded.
//
// INJECTION (no hard engine imports — main.js owns the engine):
//   new QcpAuditViewer({ components, world, model, THREE, OBC, OBF })
//
// PUBLIC API
//   await buildBridge(localIds?)
//   setSeverityColors({ids,qcError,qcWarning,qcInfo})
//   await showFailing(failingGuids, byCategory)   // store + color
//   await showOnlySeverity(sev)              // 'none' clears, anything else colors
//   setHighlightEnabled(bool)                // toggle the coloring on/off
//   setOutlinerEnabled(bool)                 // alias of setHighlightEnabled (legacy)
//   await focus(guid, {fit})
//   clear()
//   dispose()
//
//   failingGuids = { error:string[], warning:string[], info:string[] }
// ============================================================

const DEFAULT_COLORS = {
  error: "#ef4444",   // red
  warning: "#f59e0b", // amber
  info: "#38bdf8",    // sky
};

export class QcpAuditViewer {
  constructor({ components, world, model = null, THREE, OBC, OBF, selectById = null } = {}) {
    this.components = components;
    this.world = world;
    this.model = model;
    this.THREE = THREE;
    this.OBC = OBC;
    this.OBF = OBF;
    this._selectById = selectById; // host selection fn: (localId, source, opts) => void

    this.colors = { ...DEFAULT_COLORS };
    // 4-category outliner colors: IDS + the 3 QCheck severities
    this.catColors = {
      ids: "#ef4444",      // red  — IDS failures
      qcError: "#f97316",  // orange — QCheck error
      qcWarning: "#eab308", // yellow — QCheck warning
      qcInfo: "#3b82f6",   // blue — QCheck info
    };

    this.guidToLocal = new Map();
    this.localToGuid = new Map();

    this._coloredIds = new Set();   // localIds currently colored by us
    this._lastFailing = null;       // { error:[], warning:[], info:[] }
    this._lastByCategory = null;    // { ids, qcError, qcWarning, qcInfo }
    this._highlightOn = true;

    this._log = (m, l = "log") => console[l === "error" ? "error" : l === "warn" ? "warn" : "log"](`[qcp_viewer] ${m}`);
  }

  setModel(model) {
    this.clear();
    this.model = model;
    this.guidToLocal.clear();
    this.localToGuid.clear();
    this._coloredIds.clear();
  }

  // Resolve the best model object for a given capability. main.js colors
  // `state.currentModel` (exposed as window.viewerState/__appState) — that is
  // the LIVE object that actually has setColor. The object handed to us via the
  // engine-ready event can be a different/stale reference that only exposes the
  // data-query methods, which is why setColor was "unavailable". So we build a
  // candidate list (live current model first, then our injected model, then the
  // FragmentsManager registry) and return the first one that has the method.
  _model(capability = null) {
    const candidates = [];
    const st = typeof window !== "undefined" ? window.viewerState || window.__appState : null;
    if (st && st.currentModel) candidates.push(st.currentModel);
    if (this.model) candidates.push(this.model);
    try {
      const fm = this.components?.get?.(this.OBC.FragmentsManager);
      if (fm?.list && typeof fm.list[Symbol.iterator] === "function") {
        for (const [, m] of fm.list) if (m) candidates.push(m);
      }
    } catch (e) { /* ignore */ }
    if (!capability) return candidates[0] || this.model || null;
    for (const m of candidates) if (m && typeof m[capability] === "function") return m;
    return candidates[0] || this.model || null;
  }

  get modelId() {
    const m = this._model("setColor") || this._model("getItemsData") || this.model;
    return m ? (m.modelId ?? m.id) : null;
  }

  // ---------------- bridge ----------------
  // Capability check only. Actual GUID->localId mapping is lazy (done in
  // _ensureMapped when we know which GUIDs we need), using the model's
  // getLocalIdsByGuids API — the correct path. getItemsData enumeration is a
  // fallback for builds that lack the GUID API.
  async buildBridge() {
    const model = this._model("getLocalIdsByGuids") || this._model("getItemsData");
    if (!model) { this._log("buildBridge: no model", "warn"); return false; }
    this._hasGuidApi = typeof model.getLocalIdsByGuids === "function";
    this._log(`bridge ready (getLocalIdsByGuids: ${this._hasGuidApi})`);
    return true;
  }

  // Map the given GUIDs to localIds on demand. Prefer getLocalIdsByGuids;
  // fall back to a full getItemsData enumeration.
  async _ensureMapped(guids) {
    const need = (guids || []).filter((g) => g && !this.guidToLocal.has(g));
    if (!need.length) return;

    const model = this._model("getLocalIdsByGuids");
    if (model && typeof model.getLocalIdsByGuids === "function") {
      try {
        const locals = await model.getLocalIdsByGuids(need);
        let n = 0;
        need.forEach((g, i) => {
          const id = locals ? locals[i] : null;
          if (id !== null && id !== undefined && Number.isFinite(Number(id))) {
            this.guidToLocal.set(g, Number(id));
            this.localToGuid.set(Number(id), g);
            n++;
          }
        });
        this._log(`mapped ${n}/${need.length} guids via getLocalIdsByGuids (total ${this.guidToLocal.size})`);
        if (n > 0) return;
      } catch (err) { this._log(`getLocalIdsByGuids failed: ${err.message}`, "warn"); }
    }
    // fallback: enumerate everything via getItemsData and read GlobalId
    await this._buildBridgeByEnumeration();
  }

  async _buildBridgeByEnumeration() {
    const model = this._model("getItemsData");
    if (!model || typeof model.getItemsData !== "function") return false;
    try {
      const ids = await this._enumerateLocalIds();
      if (!ids || !ids.length) { this._log("enumeration: no localIds", "warn"); return false; }
      const CHUNK = 1000;
      for (let i = 0; i < ids.length; i += CHUNK) {
        const chunk = ids.slice(i, i + CHUNK);
        const data = await model.getItemsData(chunk, { attributesDefault: true });
        for (let j = 0; j < chunk.length; j++) {
          const guid = this._readGuid(data[j]);
          if (guid) { this.guidToLocal.set(guid, chunk[j]); this.localToGuid.set(chunk[j], guid); }
        }
      }
      this._log(`enumeration bridge: ${this.guidToLocal.size} guids mapped`);
      return this.guidToLocal.size > 0;
    } catch (err) {
      this._log(`enumeration bridge failed: ${err.message}`, "error");
      return false;
    }
  }

  // Enumerate every localId via the same call main.js uses.
  async _enumerateLocalIds() {
    const model = this._model("getItemsOfCategories") || this._model("getItemsData");
    if (!model) return [];
    try {
      if (typeof model.getItemsOfCategories === "function") {
        const items = await model.getItemsOfCategories([/^IFC/i]);
        const out = new Set();
        for (const arr of Object.values(items || {})) {
          for (const id of arr || []) { const n = Number(id); if (Number.isFinite(n)) out.add(n); }
        }
        if (out.size) return [...out];
      }
    } catch (e) { /* fall through */ }
    try {
      if (typeof model.getLocalIds === "function") {
        const ids = await model.getLocalIds();
        if (ids && ids.length) return ids.map(Number);
      }
    } catch (e) { /* ignore */ }
    this._log("_enumerateLocalIds: no enumeration API", "warn");
    return [];
  }

  // Robustly unwrap GlobalId from a getItemsData item (same shape main.js reads).
  _readGuid(item) {
    if (!item) return null;
    const unwrap = (v) => {
      if (v == null) return null;
      if (typeof v === "object") return v.value ?? v.Value ?? v.NominalValue ?? null;
      return v;
    };
    let g = unwrap(item.GlobalId) ?? unwrap(item.globalId) ?? unwrap(item._guid) ?? unwrap(item.guid);
    if (g) return String(g);
    const attrs = item.Attributes || item.attributes;
    if (Array.isArray(attrs)) {
      for (const a of attrs) {
        const name = (a?.Name || a?.name || "").toString();
        if (/globalid/i.test(name) || /^_?guid$/i.test(name)) {
          const v = unwrap(a?.Value ?? a?.value ?? a?.NominalValue);
          if (v) return String(v);
        }
      }
    }
    return null;
  }

  _localIdsFor(guids) {
    const out = [];
    (guids || []).forEach((g) => { const id = this.guidToLocal.get(g); if (id !== undefined) out.push(id); });
    return out;
  }

  setSeverityColors(c = {}) {
    this.catColors = { ...this.catColors, ...c };
    this.colors = { ...this.colors, ...c };
    if (this._lastFailing || this._lastByCategory) this._paint();
  }

  // ---------------- highlight ----------------
  // failingGuids: { error, warning, info } (severity, for the setColor fill)
  // byCategory:   { ids, qcError, qcWarning, qcInfo } (for the 4-color outliner)
  async showFailing(failingGuids = {}, byCategory = null) {
    this._lastFailing = {
      error: failingGuids.error || [],
      warning: failingGuids.warning || [],
      info: failingGuids.info || [],
    };
    this._lastByCategory = byCategory || null;
    const all = [
      ...this._lastFailing.error, ...this._lastFailing.warning, ...this._lastFailing.info,
      ...(byCategory ? [...byCategory.ids, ...byCategory.qcError, ...byCategory.qcWarning, ...byCategory.qcInfo] : []),
    ];
    await this._ensureMapped(all);
    await this._paint();
  }

  setHighlightEnabled(on) { this._highlightOn = !!on; return this._paint(); }
  // kept for API compatibility — now just toggles the coloring on/off
  setOutlinerEnabled(on) { return this.setHighlightEnabled(on); }

  async _resetAll() {
    const model = this._model("resetColor") || this._model("setColor");
    if (this._coloredIds.size && model && typeof model.resetColor === "function") {
      try { await model.resetColor([...this._coloredIds]); } catch (e) { /* ignore */ }
    }
    this._coloredIds.clear();
  }

  // Color non-compliant elements by category via setColor.
  async _paint() {
    await this._resetAll();
    if (!this._highlightOn || this.guidToLocal.size === 0) { this._update(); return; }
    await this._paintSetColor();
    this._update();
  }

  async _paintSetColor() {
    const model = this._model("setColor");
    if (!model || typeof model.setColor !== "function") { this._log("setColor unavailable on model", "warn"); return; }

    // priority order so an element flagged by several rules takes the most
    // important color: IDS (red) > QCheck error > warning > info.
    const c = this.catColors;
    let buckets;
    if (this._lastByCategory) {
      buckets = [
        [c.ids, this._lastByCategory.ids],
        [c.qcError, this._lastByCategory.qcError],
        [c.qcWarning, this._lastByCategory.qcWarning],
        [c.qcInfo, this._lastByCategory.qcInfo],
      ];
    } else {
      buckets = [
        [this.colors.error, this._lastFailing.error],
        [this.colors.warning, this._lastFailing.warning],
        [this.colors.info, this._lastFailing.info],
      ];
    }

    const seen = new Set();
    for (const [hex, guids] of buckets) {
      const ids = [];
      (guids || []).forEach((g) => {
        if (seen.has(g)) return; seen.add(g);
        const id = this.guidToLocal.get(g);
        if (id !== undefined) ids.push(id);
      });
      if (!ids.length) continue;
      try {
        await model.setColor(ids, new this.THREE.Color(hex));
        ids.forEach((id) => this._coloredIds.add(id));
      } catch (err) { this._log(`setColor failed: ${err.message}`, "error"); }
    }
    this._log(`colored ${this._coloredIds.size} element(s)`);
  }

  async showOnlySeverity(sev) {
    this._highlightOn = sev !== "none";
    return this._paint();
  }

  // ---------------- focus a single element ----------------
  async focus(guid, { fit = true } = {}) {
    const id = this.guidToLocal.get(guid);
    if (id === undefined) { this._log(`focus: ${guid} not in bridge`, "warn"); return; }
    if (fit) await this._fitTo([id]);
    this._update();
  }
  async _fitTo(localIds) {
    const model = this._model("getItemsBoundingBoxes");
    if (!model || !this.world) return;
    try {
      if (typeof model.getItemsBoundingBoxes === "function" && this.world.camera?.controls?.fitToBox) {
        const boxes = await model.getItemsBoundingBoxes(localIds);
        const THREE = this.THREE;
        const box = new THREE.Box3();
        (boxes || []).forEach((b) => {
          if (b?.min && b?.max) {
            box.expandByPoint(new THREE.Vector3(b.min.x, b.min.y, b.min.z));
            box.expandByPoint(new THREE.Vector3(b.max.x, b.max.y, b.max.z));
          }
        });
        if (!box.isEmpty()) await this.world.camera.controls.fitToBox(box, true);
      }
    } catch (err) { this._log(`fit failed: ${err.message}`, "warn"); }
  }

  // ---------------- selection sync (explorer -> 3D) ----------------
  setSelectById(fn) { this._selectById = fn; }

  async selectByGuid(guid) {
    await this._ensureMapped([guid]);
    const id = this.guidToLocal.get(guid);
    if (id === undefined) { this._log(`select: ${guid} not in bridge`, "warn"); return false; }
    // Prefer the host app's own selection so tree, properties and edges stay in sync.
    const sel = this._selectById || (typeof window !== "undefined" ? window.selectByExpressID : null);
    if (typeof sel === "function") {
      try {
        await sel(id, "qcp", { fit: true });
        return true;
      }
      catch (e) { this._log(`host select failed: ${e.message}`, "warn"); }
    }
    // Fallback (no host selection available): just frame the element.
    await this._fitTo([id]); this._update();
    return true;
  }

  // Bulk selection by GlobalIds (checkbox multi-select). Empty list
  // clears the host selection. No camera fit - bulk changes would jump.
  async selectByGuids(guids) {
    const sel = this._selectById || (typeof window !== "undefined" ? window.selectByExpressID : null);
    if (typeof sel !== "function") return false;
    const list = Array.isArray(guids) ? guids : [];
    if (!list.length) { try { await sel(null, "qcp"); } catch (e) { /* ignore */ } return true; }
    await this._ensureMapped(list);
    const ids = list.map((g) => this.guidToLocal.get(g)).filter((id) => id !== undefined);
    try { await sel(ids, "qcp", { fit: false }); return true; }
    catch (e) { this._log(`bulk select failed: ${e.message}`, "warn"); return false; }
  }

  // localId -> GlobalId (for 3D -> table sync)
  async guidForLocalId(localId) {
    const cached = this.localToGuid.get(Number(localId));
    if (cached) return cached;
    const model = this._model("getGuidsByLocalIds");
    if (model && typeof model.getGuidsByLocalIds === "function") {
      try {
        const guids = await model.getGuidsByLocalIds([Number(localId)]);
        const g = guids && guids[0];
        if (g) { this.localToGuid.set(Number(localId), g); this.guidToLocal.set(g, Number(localId)); return g; }
      } catch (e) { /* ignore */ }
    }
    return null;
  }

  // ---------------- diagnostics ----------------
  async diagnose(failingGuids = null) {
    const cm = this._model("setColor");
    const dm = this._model("getItemsData");
    const st = typeof window !== "undefined" ? window.viewerState || window.__appState : null;
    const log = (k, v) => console.log(`  ${k}:`, v);
    console.group("%c[qcp] viewer diagnose", "color:#2563eb;font-weight:bold");
    log("window.viewerState present", !!st);
    log("live currentModel present", !!(st && st.currentModel));
    log("color model has setColor", typeof cm?.setColor === "function");
    log("color model has resetColor", typeof cm?.resetColor === "function");
    log("color model has highlight", typeof cm?.highlight === "function");
    log("color model has getLocalIdsByGuids", typeof cm?.getLocalIdsByGuids === "function");
    log("color model id", cm?.modelId ?? cm?.id ?? "(none)");
    log("data model has getItemsData", typeof dm?.getItemsData === "function");
    log("data model has getItemsOfCategories", typeof dm?.getItemsOfCategories === "function");
    if (failingGuids) {
      const fail = [...(failingGuids.error || []), ...(failingGuids.warning || []), ...(failingGuids.info || [])];
      log("failing GUIDs total", fail.length);
      log("failing GUIDs sample", fail.slice(0, 5));
      await this._ensureMapped(fail); // map them now
      const matched = fail.filter((g) => this.guidToLocal.has(g));
      log("failing GUIDs matched after mapping", `${matched.length} / ${fail.length}`);
    }
    log("bridge size (guid->local)", this.guidToLocal.size);
    log("sample bridge GUIDs", [...this.guidToLocal.keys()].slice(0, 5));
    const ids = [...this.guidToLocal.values()].slice(0, 8);
    if (cm && typeof cm.setColor === "function" && ids.length) {
      try {
        await cm.setColor(ids, new this.THREE.Color("#ff00ff"));
        this._update();
        log("TEST PAINT", `colored ${ids.length} elements MAGENTA — if you see magenta in 3D, setColor works`);
      } catch (e) { log("TEST PAINT failed", e.message); }
    } else { log("TEST PAINT skipped", "no setColor or empty bridge"); }
    console.groupEnd();
  }

  // ---------------- clear / update / dispose ----------------
  clear() {
    const model = this._model("resetColor") || this._model("setColor");
    if (model && this._coloredIds.size && typeof model.resetColor === "function") {
      try { model.resetColor([...this._coloredIds]); } catch (e) { /* ignore */ }
    }
    this._coloredIds.clear();
    this._update();
  }

  _update() {
    try {
      if (typeof window !== "undefined" && typeof window.__updateFragments === "function") {
        window.__updateFragments(true);
        return;
      }
      const fm = this.components?.get?.(this.OBC.FragmentsManager);
      fm?.core?.update?.(true);
    } catch (e) { /* ignore */ }
  }

  dispose() {
    this.clear();
    this.guidToLocal.clear();
    this.localToGuid.clear();
    this._lastFailing = null;
  }
}
