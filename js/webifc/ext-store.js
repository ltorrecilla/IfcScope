// ============================================================
// ext-store.js, external data overlay: model + persistence
// ============================================================
// The data layer of the external overlay system. Holds the
// discipline schema (disciplines > groups > attributes), the
// row values keyed by the user's match column, an inverse-op
// undo/redo stack, and localStorage session persistence.
//
// Source of truth is the user's Excel file (ext-excel.js);
// localStorage is only the working-session cache, keyed per
// model filename. Pure: no engine, no DOM.
//
// Events (callback registry, same style as qcp-audit options):
//   onChange({ type, ... })          any data mutation
//   onDirtyChange(dirty)             unsaved-vs-excel flag
//   onHistoryChange({canUndo,canRedo})
//
// Lives alongside the others under js/ext/.
// ============================================================

// build handshake, bootstrap warns if module versions diverge
// v12: scoped dark interface styling and theme-safe menus.
// v13: files renamed with hyphens (ext-*.js), no behaviour change.
export const EXT_BUILD = 13;

export const EXT_SCHEMA_VERSION = 6;
const LS_PREFIX = "ext_overlay:";
const LS_QUOTA_WARN = 4 * 1024 * 1024; // ~4MB serialized -> warn

// ------------------------------------------------------------
// id helper, short, collision-safe within one store
// ------------------------------------------------------------
let _idSeq = 0;
function genId(prefix) {
  _idSeq = (_idSeq + 1) % 0xffff;
  return (
    prefix +
    "_" +
    Date.now().toString(36) +
    _idSeq.toString(36).padStart(3, "0")
  );
}

// ------------------------------------------------------------
// composite row identity (v6)
// One row = one (model, match-key) pair, so the same key value
// may exist once per linked model. Storage key encodes both;
// the row object carries modelId and key explicitly as well.
// ------------------------------------------------------------
import { isModelIdAlias, canonicalModelId } from "./ext-match.js";

export const ROW_KEY_SEP = "\u001F"; // unit separator, never in real keys
export function rowKey(modelId, key) {
  return `${modelId || ""}${ROW_KEY_SEP}${key}`;
}
export function parseRowKey(storageKey) {
  const s = String(storageKey);
  const i = s.indexOf(ROW_KEY_SEP);
  return i === -1
    ? { modelId: "", key: s }
    : { modelId: s.slice(0, i), key: s.slice(i + 1) };
}

// ------------------------------------------------------------
// blank state factory
// ------------------------------------------------------------
function blankState(modelKey) {
  return {
    schemaVersion: EXT_SCHEMA_VERSION,
    modelKey: modelKey || "",
    // v6: linked-model registry. Rows are attributed to one model via a
    // composite storage key; this list carries display metadata for the
    // INFO sheet and import verification. id = IFC file name (stable).
    models: [],              // [{id,fileName,size,schema,linkedAt}]
    activeModelId: "",       // model context for merges/edits
    modelScope: null,        // null = all models; [modelId] = only those (view setting)
    modelScopeUser: false,   // true once the user picked a scope; until then the panel auto-scopes by discipline
    // v3: element rows are partitioned PER IFC CLASS. Each class keeps its
    // own key attribute, model columns and row set; the grid only ever
    // shows the active class. Disciplines/groups/attributes stay global.
    activeClass: "",
    lists: {},               // { CLASS: { keyAttribute, modelColumns, rows } }
    // v5 flat model: disciplines and groups are global lists shared by
    // every IFC class; each attribute links to one class + discipline + group.
    disciplines: [],         // [{id,name}]
    groups: [],              // [{id,name}]
    attributes: [],          // [{id,name,type,ifcClass,disciplineId,groupId}]
  };
}

export class ExtStore {
  constructor({ modelKey = "", onChange, onDirtyChange, onHistoryChange } = {}) {
    this.state = blankState(modelKey);
    this.dirty = false;
    this._undo = [];
    this._redo = [];
    this._cb = { onChange, onDirtyChange, onHistoryChange };
  }

  // ==========================================================
  // events / flags
  // ==========================================================
  _emit(type, detail = {}) {
    if (this._cb.onChange) this._cb.onChange({ type, ...detail });
  }
  _setDirty(d) {
    if (this.dirty === d) return;
    this.dirty = d;
    if (this._cb.onDirtyChange) this._cb.onDirtyChange(d);
  }
  _emitHistory() {
    if (this._cb.onHistoryChange)
      this._cb.onHistoryChange({
        canUndo: this._undo.length > 0,
        canRedo: this._redo.length > 0,
      });
  }

  // ==========================================================
  // per-class lists (v3)
  // ==========================================================
  listFor(cls, create = false) {
    if (!cls) return null;
    if (!this.state.lists[cls] && create)
      this.state.lists[cls] = { keyAttribute: "", modelColumns: [], rows: {} };
    return this.state.lists[cls] || null;
  }
  get active() {
    return this.listFor(this.state.activeClass);
  }
  // class switching is navigation, not a data edit, not undoable
  setActiveClass(cls) {
    if (this.state.activeClass === cls) return this.listFor(cls, true);
    this.state.activeClass = cls;
    const list = this.listFor(cls, true);
    this._emit("config:class");
    this.saveSession();
    return list;
  }
  // ==========================================================
  // linked-model registry (v6). Registration is session-level
  // bookkeeping like class switching: not undoable.
  // ==========================================================
  getModel(id) {
    return this.state.models.find((m) => m.id === id) || null;
  }
  listModels() {
    return this.state.models.slice();
  }
  // registers or refreshes a model entry and makes it active
  registerModel({ id, fileName, size = null, schema = null } = {}) {
    // canonical identity FIRST: fragments ids and bare base names resolve
    // to the IFC file name before anything is stored
    const mid = canonicalModelId(String(id || fileName || "").trim());
    if (!mid) return null;
    if (fileName) fileName = canonicalModelId(fileName);
    let m = this.getModel(mid);
    if (!m) {
      // alias merge: the same physical model must never appear twice
      // (once as IFC file name, once as fragments "name_size_mtime" id).
      // The IFC-style identity wins because rows and sessions key on it.
      m = this.state.models.find((x) => isModelIdAlias(x.id, mid));
      if (m) {
        const midIsIfc = /\.ifc$/i.test(mid) || mid.length < m.id.length;
        if (midIsIfc && m.id !== mid) this._renameModelId(m.id, mid);
      }
    }
    if (!m) {
      m = { id: mid, fileName: fileName || mid, size, schema, linkedAt: Date.now() };
      this.state.models.push(m);
    } else {
      if (fileName && (/\.ifc$/i.test(fileName) || !m.fileName)) m.fileName = fileName;
      if (size != null) m.size = size;
      if (schema != null) m.schema = schema;
      m.linkedAt = Date.now();
    }
    this.state.activeModelId = m.id;
    this._emit("models:changed");
    this.saveSession();
    return m.id;
  }
  // rename a model identity everywhere: registry entry, row storage keys,
  // row.modelId fields, scope and active references
  _renameModelId(oldId, newId) {
    if (!oldId || !newId || oldId === newId) return;
    const m = this.getModel(oldId);
    if (m) { m.id = newId; if (!/\.ifc$/i.test(m.fileName || "")) m.fileName = newId; }
    for (const list of Object.values(this.state.lists || {})) {
      const renamed = {};
      for (const [sk, row] of Object.entries(list.rows)) {
        const { modelId, key } = parseRowKey(sk);
        if (modelId === oldId) {
          row.modelId = newId;
          renamed[rowKey(newId, key)] = row;
        } else renamed[sk] = row;
      }
      list.rows = renamed;
    }
    if (this.state.activeModelId === oldId) this.state.activeModelId = newId;
    if (Array.isArray(this.state.modelScope))
      this.state.modelScope = this.state.modelScope.map((x) => (x === oldId ? newId : x));
  }
  // one-time cleanup for sessions that ALREADY carry alias duplicates:
  // merge each alias group into the entry owning the most rows (tie: the
  // .ifc-named one), remapping rows and references
  dedupeModels() {
    const models = this.state.models || [];
    // pass 0: canonicalize persisted identities (renames rows too); after
    // this, alias twins collapse to IDENTICAL ids and merge trivially
    for (const m of models) {
      const cid = canonicalModelId(m.id);
      if (cid && cid !== m.id) this._renameModelId(m.id, cid);
    }
    // identical-id duplicates left by pass 0: merge in place
    for (let i = models.length - 1; i > 0; i--) {
      const j = models.findIndex((x) => x.id === models[i].id);
      if (j >= 0 && j < i) {
        models[j].size = models[j].size ?? models[i].size;
        models[j].schema = models[j].schema ?? models[i].schema;
        models.splice(i, 1);
      }
    }
    if (models.length < 2) { this._emit("models:changed"); this.saveSession(); return 0; }
    const rowsOf = (id) => {
      let n = 0;
      for (const list of Object.values(this.state.lists || {}))
        for (const sk of Object.keys(list.rows))
          if (parseRowKey(sk).modelId === id) n++;
      return n;
    };
    let merged = 0;
    for (let i = 0; i < models.length; i++) {
      for (let j = models.length - 1; j > i; j--) {
        if (!isModelIdAlias(models[i].id, models[j].id)) continue;
        // keeper: more rows, tie -> .ifc name, tie -> shorter id
        const [a, b] = [models[i], models[j]];
        const ra = rowsOf(a.id), rb = rowsOf(b.id);
        let keep = a, drop = b;
        if (rb > ra || (rb === ra && /\.ifc$/i.test(b.id) && !/\.ifc$/i.test(a.id)))
          { keep = b; drop = a; }
        this._renameModelId(drop.id, keep.id);
        keep.size = keep.size ?? drop.size;
        keep.schema = keep.schema ?? drop.schema;
        this.state.models.splice(models.indexOf(drop), 1);
        merged++;
        if (drop === a) { i--; break; } // restart outer slot
      }
    }
    if (merged) {
      this._emit("models:changed");
      this.saveSession();
    }
    return merged;
  }
  setActiveModel(id) {
    if (!this.getModel(id) || this.state.activeModelId === id) return false;
    this.state.activeModelId = id;
    this._emit("models:active");
    this.saveSession();
    return true;
  }
  // model scope: which models feed the grid/exports. Session-level view
  // setting like class switching: not undoable. null = all models.
  setModelScope(ids) {
    const norm =
      Array.isArray(ids) && ids.length
        ? [...new Set(ids.map(String))].sort()
        : null;
    const cur = this.state.modelScope;
    const same =
      (cur == null && norm == null) ||
      (Array.isArray(cur) &&
        Array.isArray(norm) &&
        cur.length === norm.length &&
        cur.every((x) => norm.includes(x)));
    if (same) return false;
    this.state.modelScope = norm;
    this._emit("models:scope");
    this.saveSession();
    return true;
  }
  inScope(modelId) {
    const s = this.state.modelScope;
    return !s || s.includes(String(modelId));
  }

  // every row across every class (filter + info panel work cross-class)
  // yields { cls, storageKey, modelId, key, row }; key = the match-key value
  *allRows() {
    for (const [cls, list] of Object.entries(this.state.lists))
      for (const [storageKey, row] of Object.entries(list.rows)) {
        const { modelId, key } = parseRowKey(storageKey);
        yield { cls, storageKey, modelId, key, row };
      }
  }
  // localIds are only unique WITHIN one model; pass modelId to disambiguate
  findRowByLocalId(localId, modelId = null) {
    const id = Number(localId);
    for (const entry of this.allRows()) {
      if (entry.row.localId !== id) continue;
      if (modelId && entry.modelId !== modelId) continue;
      return entry;
    }
    return null;
  }

  // ==========================================================
  // undo/redo, inverse-op command stack
  // Every mutation goes through _apply(cmd) where cmd is
  // { label, do(), undo() }. do() runs immediately.
  // ==========================================================
  _apply(cmd) {
    cmd.do();
    this._undo.push(cmd);
    if (this._undo.length > 200) this._undo.shift();
    this._redo.length = 0;
    this._setDirty(true);
    this._emitHistory();
    this._emit(cmd.label);
    this.saveSession();
  }
  undo() {
    const cmd = this._undo.pop();
    if (!cmd) return false;
    cmd.undo();
    this._redo.push(cmd);
    this._setDirty(true);
    this._emitHistory();
    this._emit("undo:" + cmd.label);
    this.saveSession();
    return true;
  }
  redo() {
    const cmd = this._redo.pop();
    if (!cmd) return false;
    cmd.do();
    this._undo.push(cmd);
    this._setDirty(true);
    this._emitHistory();
    this._emit("redo:" + cmd.label);
    this.saveSession();
    return true;
  }
  clearHistory() {
    this._undo.length = 0;
    this._redo.length = 0;
    this._emitHistory();
  }

  // ==========================================================
  // schema lookups (v5: flat model)
  //   disciplines: [{id,name}]           - global
  //   groups:      [{id,name}]           - global, shared implicitly
  //   attributes:  [{id,name,type,ifcClass,disciplineId,groupId}]
  // ==========================================================
  getDiscipline(id) {
    return this.state.disciplines.find((d) => d.id === id) || null;
  }
  getGroup(groupId) {
    return this.state.groups.find((g) => g.id === groupId) || null;
  }
  getAttribute(attrId) {
    return this.state.attributes.find((a) => a.id === attrId) || null;
  }
  // enriched flat list; ifcClass filters to one class
  listAttributes(ifcClass = null) {
    const cls = ifcClass ? String(ifcClass).toUpperCase() : null;
    const out = [];
    for (const a of this.state.attributes) {
      if (cls && a.ifcClass !== cls) continue;
      out.push({
        attr: a,
        discipline: this.getDiscipline(a.disciplineId),
        group: this.getGroup(a.groupId),
      });
    }
    return out;
  }
  // grid/infopanel/excel shape: disciplines -> groups -> attrs, in
  // discipline/group list order, only entries that HAVE attributes
  structureFor(ifcClass = null, disciplineId = null) {
    const rows = this.listAttributes(ifcClass);
    const out = [];
    for (const d of this.state.disciplines) {
      if (disciplineId && d.id !== disciplineId) continue;
      const groups = [];
      for (const g of this.state.groups) {
        const attrs = rows
          .filter((r) => r.attr.disciplineId === d.id && r.attr.groupId === g.id)
          .map((r) => r.attr);
        if (attrs.length) groups.push({ group: g, attrs });
      }
      if (groups.length) out.push({ discipline: d, groups });
    }
    return out;
  }

  // ==========================================================
  // disciplines (global)
  // ==========================================================
  addDiscipline(name) {
    const d = { id: genId("disc"), name: String(name || "Discipline") };
    this._apply({
      label: "discipline:add",
      do: () => this.state.disciplines.push(d),
      undo: () => {
        this.state.disciplines = this.state.disciplines.filter((x) => x.id !== d.id);
      },
    });
    return d.id;
  }
  renameDiscipline(id, name) {
    const d = this.getDiscipline(id);
    if (!d || !name) return false;
    const prev = d.name;
    this._apply({
      label: "discipline:rename",
      do: () => (d.name = String(name)),
      undo: () => (d.name = prev),
    });
    return true;
  }
  // deleting a discipline deletes ITS attributes (values snapshotted)
  deleteDiscipline(id) {
    const idx = this.state.disciplines.findIndex((d) => d.id === id);
    if (idx === -1) return false;
    const disc = this.state.disciplines[idx];
    const removed = this.state.attributes.filter((a) => a.disciplineId === id);
    const attrIds = removed.map((a) => a.id);
    const valueSnap = this._captureValues(attrIds);
    this._apply({
      label: "discipline:delete",
      do: () => {
        this.state.disciplines.splice(this.state.disciplines.indexOf(disc), 1);
        this.state.attributes = this.state.attributes.filter((a) => a.disciplineId !== id);
        this._stripValues(attrIds);
      },
      undo: () => {
        this.state.disciplines.splice(idx, 0, disc);
        this.state.attributes.push(...removed);
        this._restoreValues(valueSnap);
      },
    });
    return true;
  }
  moveDiscipline(id, dir) {
    const arr = this.state.disciplines;
    const i = arr.findIndex((d) => d.id === id);
    const j = i + (dir === "up" ? -1 : 1);
    if (i === -1 || j < 0 || j >= arr.length) return false;
    this._apply({
      label: "discipline:move",
      do: () => ([arr[i], arr[j]] = [arr[j], arr[i]]),
      undo: () => ([arr[i], arr[j]] = [arr[j], arr[i]]),
    });
    return true;
  }

  // ==========================================================
  // groups (global, shared by all disciplines implicitly)
  // ==========================================================
  addGroup(name) {
    const g = { id: genId("grp"), name: String(name || "Group") };
    this._apply({
      label: "group:add",
      do: () => this.state.groups.push(g),
      undo: () => {
        this.state.groups = this.state.groups.filter((x) => x.id !== g.id);
      },
    });
    return g.id;
  }
  renameGroup(groupId, name) {
    const g = this.getGroup(groupId);
    if (!g || !name) return false;
    const prev = g.name;
    this._apply({
      label: "group:rename",
      do: () => (g.name = String(name)),
      undo: () => (g.name = prev),
    });
    return true;
  }
  // deleting a group deletes ITS attributes (values snapshotted)
  deleteGroup(groupId) {
    const idx = this.state.groups.findIndex((g) => g.id === groupId);
    if (idx === -1) return false;
    const grp = this.state.groups[idx];
    const removed = this.state.attributes.filter((a) => a.groupId === groupId);
    const attrIds = removed.map((a) => a.id);
    const valueSnap = this._captureValues(attrIds);
    this._apply({
      label: "group:delete",
      do: () => {
        this.state.groups.splice(this.state.groups.indexOf(grp), 1);
        this.state.attributes = this.state.attributes.filter((a) => a.groupId !== groupId);
        this._stripValues(attrIds);
      },
      undo: () => {
        this.state.groups.splice(idx, 0, grp);
        this.state.attributes.push(...removed);
        this._restoreValues(valueSnap);
      },
    });
    return true;
  }
  moveGroup(groupId, dir) {
    const arr = this.state.groups;
    const i = arr.findIndex((g) => g.id === groupId);
    const j = i + (dir === "up" ? -1 : 1);
    if (i === -1 || j < 0 || j >= arr.length) return false;
    this._apply({
      label: "group:move",
      do: () => ([arr[i], arr[j]] = [arr[j], arr[i]]),
      undo: () => ([arr[i], arr[j]] = [arr[j], arr[i]]),
    });
    return true;
  }

  // ==========================================================
  // attributes (each linked to ONE ifcClass + discipline + group)
  // ==========================================================
  addAttribute({ name, ifcClass, disciplineId, groupId, type = "string" }) {
    const cls = String(ifcClass || "").toUpperCase();
    if (!cls || !this.getDiscipline(disciplineId) || !this.getGroup(groupId)) return null;
    const attr = {
      id: genId("att"),
      name: String(name || "Attribute"),
      type,
      ifcClass: cls,
      disciplineId,
      groupId,
    };
    this._apply({
      label: "attribute:add",
      do: () => this.state.attributes.push(attr),
      undo: () => {
        this.state.attributes = this.state.attributes.filter((a) => a.id !== attr.id);
      },
    });
    return attr.id;
  }
  // rename and/or relink (class, discipline, group) in one undoable step
  updateAttribute(attrId, patch) {
    const a = this.getAttribute(attrId);
    if (!a) return false;
    const next = {};
    if (patch.name) next.name = String(patch.name);
    if (patch.ifcClass) next.ifcClass = String(patch.ifcClass).toUpperCase();
    if (patch.disciplineId && this.getDiscipline(patch.disciplineId)) next.disciplineId = patch.disciplineId;
    if (patch.groupId && this.getGroup(patch.groupId)) next.groupId = patch.groupId;
    const keys = Object.keys(next).filter((k) => a[k] !== next[k]);
    if (!keys.length) return false;
    const prev = {};
    for (const k of keys) prev[k] = a[k];
    this._apply({
      label: "attribute:update",
      do: () => Object.assign(a, next),
      undo: () => Object.assign(a, prev),
    });
    return true;
  }
  renameAttribute(attrId, name) {
    return this.updateAttribute(attrId, { name });
  }
  deleteAttribute(attrId) {
    const idx = this.state.attributes.findIndex((a) => a.id === attrId);
    if (idx === -1) return false;
    const attr = this.state.attributes[idx];
    const valueSnap = this._captureValues([attrId]);
    this._apply({
      label: "attribute:delete",
      do: () => {
        this.state.attributes.splice(this.state.attributes.indexOf(attr), 1);
        this._stripValues([attrId]);
      },
      undo: () => {
        this.state.attributes.splice(idx, 0, attr);
        this._restoreValues(valueSnap);
      },
    });
    return true;
  }
  moveAttribute(attrId, dir) {
    const arr = this.state.attributes;
    const i = arr.findIndex((a) => a.id === attrId);
    const j = i + (dir === "up" ? -1 : 1);
    if (i === -1 || j < 0 || j >= arr.length) return false;
    this._apply({
      label: "attribute:move",
      do: () => ([arr[i], arr[j]] = [arr[j], arr[i]]),
      undo: () => ([arr[i], arr[j]] = [arr[j], arr[i]]),
    });
    return true;
  }

  // ==========================================================
  // value helpers used by delete/undo
  // ==========================================================
  _captureValues(attrIds) {
    const snap = []; // [ [cls, storageKey, attrId, value], ... ]
    if (!attrIds.length) return snap;
    const set = new Set(attrIds);
    for (const { cls, storageKey, row } of this.allRows()) {
      for (const aid of Object.keys(row.values)) {
        if (set.has(aid)) snap.push([cls, storageKey, aid, row.values[aid]]);
      }
    }
    return snap;
  }
  _stripValues(attrIds) {
    const set = new Set(attrIds);
    for (const { row } of this.allRows()) {
      for (const aid of Object.keys(row.values)) {
        if (set.has(aid)) delete row.values[aid];
      }
    }
  }
  _restoreValues(snap) {
    for (const [cls, key, aid, v] of snap) {
      const row = this.state.lists[cls]?.rows[key];
      if (row) row.values[aid] = v;
    }
  }

  // ==========================================================
  // cell edits
  // rowKey arguments below are STORAGE keys (modelId + SEP + key),
  // i.e. exactly the object keys of list.rows.
  // ==========================================================
  setValue(rowKey, attrId, value) {
    const list = this.active;
    if (!list) return false;
    const row = list.rows[rowKey];
    if (!row) return false;
    const had = Object.prototype.hasOwnProperty.call(row.values, attrId);
    const prev = row.values[attrId];
    if (had && prev === value) return false;
    this._apply({
      label: "cell:set",
      do: () => (row.values[attrId] = value),
      undo: () => {
        if (had) row.values[attrId] = prev;
        else delete row.values[attrId];
      },
    });
    return true;
  }

  // bulk edit (fill handle / paste), one undo step
  setValues(edits) {
    // edits: [ {rowKey, attrId, value}, ... ]
    const list = this.active;
    if (!list) return false;
    const applied = [];
    for (const e of edits) {
      const row = list.rows[e.rowKey];
      if (!row) continue;
      const had = Object.prototype.hasOwnProperty.call(row.values, e.attrId);
      applied.push({ ...e, had, prev: row.values[e.attrId] });
    }
    if (!applied.length) return false;
    this._apply({
      label: "cell:bulk",
      do: () => {
        for (const e of applied) list.rows[e.rowKey].values[e.attrId] = e.value;
      },
      undo: () => {
        for (const e of applied) {
          const row = list.rows[e.rowKey];
          if (!row) continue;
          if (e.had) row.values[e.attrId] = e.prev;
          else delete row.values[e.attrId];
        }
      },
    });
    return true;
  }

  // ==========================================================
  // row management (used by ext-match after key resolution)
  // ==========================================================
  // rowsIn: { "<keyValue>": { globalId, localId, values?, modelId? } }
  // Each incoming row is attributed to rowsIn[k].modelId or, when
  // absent, to the ACTIVE model; the composite storage key is built
  // here. Merge rule: incoming wins on value collisions (per plan).
  mergeRows(rowsIn, label = "rows:merge") {
    return this.mergeRowsIn(this.state.activeClass, rowsIn, label);
  }
  // same merge, explicit class; creates the class list when missing
  mergeRowsIn(cls, rowsIn, label = "rows:merge") {
    const list = this.listFor(String(cls || "").toUpperCase(), true);
    if (!list) return false;
    const inKeys = Object.keys(rowsIn);
    if (!inKeys.length) return false;
    const defaultModel = this.state.activeModelId || "";
    const entries = inKeys.map((k) => {
      const inc = rowsIn[k];
      const mid = inc.modelId || defaultModel;
      return { sk: rowKey(mid, k), key: k, modelId: mid, inc };
    });
    const prevRows = {};
    for (const e of entries)
      prevRows[e.sk] = list.rows[e.sk]
        ? JSON.parse(JSON.stringify(list.rows[e.sk]))
        : undefined;
    this._apply({
      label,
      do: () => {
        for (const e of entries) {
          const cur = list.rows[e.sk];
          if (!cur) {
            list.rows[e.sk] = {
              modelId: e.modelId,
              key: e.key,
              globalId: e.inc.globalId || "",
              localId: e.inc.localId ?? null,
              values: { ...(e.inc.values || {}) },
            };
          } else {
            if (e.inc.globalId) cur.globalId = e.inc.globalId;
            if (e.inc.localId != null) cur.localId = e.inc.localId;
            Object.assign(cur.values, e.inc.values || {});
          }
        }
      },
      undo: () => {
        for (const e of entries) {
          if (prevRows[e.sk] === undefined) delete list.rows[e.sk];
          else list.rows[e.sk] = prevRows[e.sk];
        }
      },
    });
    return true;
  }
  // bulk row delete as ONE undo step (used by orphan purge)
  // rowKeys: STORAGE keys
  deleteRows(rowKeys, label = "rows:delete") {
    const list = this.active;
    if (!list) return false;
    const snap = {};
    for (const k of rowKeys) if (list.rows[k]) snap[k] = JSON.parse(JSON.stringify(list.rows[k]));
    const keys = Object.keys(snap);
    if (!keys.length) return false;
    this._apply({
      label,
      do: () => { for (const k of keys) delete list.rows[k]; },
      undo: () => { for (const k of keys) list.rows[k] = snap[k]; },
    });
    return true;
  }
  deleteRow(rowKey) {
    const list = this.active;
    if (!list) return false;
    const row = list.rows[rowKey];
    if (!row) return false;
    const copy = JSON.parse(JSON.stringify(row));
    this._apply({
      label: "row:delete",
      do: () => delete list.rows[rowKey],
      undo: () => (list.rows[rowKey] = copy),
    });
    return true;
  }

  // non-undoable session-level updates (localId re-resolution on load)
  // map: { "<storageKey>": localId }
  patchLocalIds(map, cls = null) {
    const list = cls ? this.listFor(String(cls).toUpperCase()) : this.active;
    if (!list) return;
    for (const [k, id] of Object.entries(map)) {
      const row = list.rows[k];
      if (row) row.localId = id;
    }
    this._emit("rows:localids");
  }

  // ==========================================================
  // setup (class / key / model columns), undoable as one step
  // ==========================================================
  // key + model columns of the ACTIVE class list (v3)
  configure({ keyAttribute, modelColumns }) {
    const list = this.active;
    if (!list) return;
    const prev = { keyAttribute: list.keyAttribute, modelColumns: list.modelColumns };
    this._apply({
      label: "config:set",
      do: () => {
        if (keyAttribute !== undefined) list.keyAttribute = keyAttribute;
        if (modelColumns !== undefined) list.modelColumns = modelColumns;
      },
      undo: () => {
        list.keyAttribute = prev.keyAttribute;
        list.modelColumns = prev.modelColumns;
      },
    });
  }

  // ==========================================================
  // persistence, localStorage session cache
  // ==========================================================
  _lsKey() {
    return LS_PREFIX + (this.state.modelKey || "default");
  }
  saveSession() {
    try {
      const json = JSON.stringify({ dirty: this.dirty, state: this.state });
      if (json.length > LS_QUOTA_WARN) {
        this._emit("storage:large", { bytes: json.length });
      }
      localStorage.setItem(this._lsKey(), json);
      return true;
    } catch (err) {
      this._emit("storage:error", { error: String(err) });
      return false;
    }
  }
  // wipe the overlay of the CURRENT model: blank state + LS slot removed.
  // Used by the toolbar "Clear" so a fresh Excel can be linked.
  resetAll() {
    const key = this.state.modelKey;
    try { localStorage.removeItem(this._lsKey()); } catch { /* ignore */ }
    this.state = blankState(key);
    this._setDirty(false);
    this.clearHistory();
    this._emit("session:replaced");
  }

  // switch the session to another model: persist the current one, then
  // load (or start blank) under the new key. Multi-model groundwork.
  rekeySession(newKey) {
    if (!newKey || newKey === this.state.modelKey) return;
    this.saveSession();
    this.state = blankState(newKey);
    this._setDirty(false);
    this.clearHistory();
    this.loadSession(newKey); // no-op if the slot is empty
    this._emit("session:replaced");
  }

  loadSession(modelKey) {
    if (modelKey) this.state.modelKey = modelKey;
    let raw = null;
    try {
      raw = localStorage.getItem(this._lsKey());
    } catch {
      return false;
    }
    if (!raw) return false;
    try {
      const parsed = JSON.parse(raw);
      let st = parsed.state || parsed; // tolerate old shape
      st = migrateState(st);
      if (!st || st.schemaVersion !== EXT_SCHEMA_VERSION) return false;
      st.modelKey = this.state.modelKey; // key stays as requested
      if (st.modelScope === undefined) st.modelScope = null; // pre-scope sessions
      if (st.modelScopeUser === undefined) st.modelScopeUser = false;
      this.state = st;
      // heal sessions that accumulated alias duplicates (IFC name +
      // fragments id for the same model) before the register merge landed
      this.dedupeModels();
      this._setDirty(!!parsed.dirty);
      this.clearHistory();
      this._emit("session:loaded");
      return true;
    } catch {
      return false;
    }
  }
  clearSession() {
    try {
      localStorage.removeItem(this._lsKey());
    } catch { /* ignore */ }
    this.state = blankState(this.state.modelKey);
    this._setDirty(false);
    this.clearHistory();
    this._emit("session:cleared");
  }

  // called by ext-excel after a successful export, Excel now matches
  markSaved() {
    this._setDirty(false);
    this.saveSession();
  }

  // full state for ext-excel serialization
  toJSON() {
    return JSON.parse(JSON.stringify(this.state));
  }
  // replace state wholesale (Excel re-import), clears history
  fromJSON(state) {
    const st = migrateState(state);
    if (!st || st.schemaVersion !== EXT_SCHEMA_VERSION) return false;
    const copy = JSON.parse(JSON.stringify(st));
    // CRITICAL: keep OUR session key. An imported file carries the modelKey
    // of the machine it was exported on; adopting it made saveSession write
    // to a foreign localStorage slot while the current slot kept the stale
    // pre-import session, which then "restored itself" on the next load.
    copy.modelKey = this.state.modelKey;
    this.state = copy;
    this._setDirty(false);
    this.clearHistory();
    this._emit("session:replaced");
    this.saveSession();
    return true;
  }
}

// ------------------------------------------------------------
// v1 -> v2 migration: groups were nested under disciplines;
// now they are global and disciplines hold groupIds.
// ------------------------------------------------------------
export function migrateState(st) {
  if (!st) return null;
  if (st.schemaVersion === EXT_SCHEMA_VERSION) return st;
  if (st.schemaVersion === 1) {
    const out = { ...st, schemaVersion: 2, groups: [], disciplines: [] };
    for (const d of st.disciplines || []) {
      const groupIds = [];
      for (const g of d.groups || []) {
        out.groups.push({ id: g.id, name: g.name, attributes: g.attributes || [] });
        groupIds.push(g.id);
      }
      out.disciplines.push({ id: d.id, name: d.name, groupIds });
    }
    return migrateState(out);
  }
  if (st.schemaVersion === 5) {
    // v6: composite row identity + linked-model registry. Every existing
    // row is attributed to the session's model (modelKey); its storage key
    // becomes modelId + SEP + matchKey and the row carries both fields.
    const modelId = st.modelKey || "model_1";
    const out = {
      schemaVersion: 6,
      modelKey: st.modelKey || "",
      models: [
        {
          id: modelId,
          fileName: st.modelKey || "Unknown model",
          size: null,
          schema: null,
          linkedAt: null,
        },
      ],
      activeModelId: modelId,
      activeClass: st.activeClass || "",
      lists: {},
      disciplines: st.disciplines || [],
      groups: st.groups || [],
      attributes: st.attributes || [],
    };
    for (const [cls, list] of Object.entries(st.lists || {})) {
      const rows = {};
      for (const [key, row] of Object.entries(list.rows || {})) {
        rows[rowKey(modelId, key)] = {
          modelId,
          key,
          globalId: row.globalId || "",
          localId: row.localId ?? null,
          values: row.values || {},
        };
      }
      out.lists[cls] = {
        keyAttribute: list.keyAttribute || "",
        modelColumns: list.modelColumns || [],
        rows,
      };
    }
    return out;
  }
  if (st.schemaVersion === 4) {
    // v5: flatten discipline->groupIds->group.attributes into global
    // disciplines/groups plus flat attribute records. A shared group's
    // attribute is assigned to the FIRST discipline that linked the group.
    const out = {
      schemaVersion: 5,
      modelKey: st.modelKey || "",
      activeClass: st.activeClass || "",
      lists: JSON.parse(JSON.stringify(st.lists || {})),
      disciplines: (st.disciplines || []).map((d) => ({ id: d.id, name: d.name })),
      groups: (st.groups || []).map((g) => ({ id: g.id, name: g.name })),
      attributes: [],
    };
    const ownerOf = (gid) => {
      const d = (st.disciplines || []).find((x) => (x.groupIds || []).includes(gid));
      return d ? d.id : (st.disciplines || [])[0]?.id || null;
    };
    for (const g of st.groups || []) {
      const discId = ownerOf(g.id);
      for (const a of g.attributes || []) {
        out.attributes.push({
          id: a.id,
          name: a.name,
          type: a.type || "string",
          ifcClass: String(a.ifcClass || out.activeClass || "UNSET").toUpperCase(),
          disciplineId: discId,
          groupId: g.id,
        });
      }
    }
    // an attribute must have a discipline; invent one if none existed
    if (out.attributes.some((a) => !a.disciplineId)) {
      const d = { id: "disc_migr5", name: "Imported" };
      out.disciplines.push(d);
      out.attributes.forEach((a) => { if (!a.disciplineId) a.disciplineId = d.id; });
    }
    return migrateState(out);
  }
  if (st.schemaVersion === 3) {
    // v4: attributes get an ifcClass. Assign each attribute to the class
    // where it actually holds values; duplicate per class when values
    // exist in several (values re-keyed to the clone), else active class.
    const out = JSON.parse(JSON.stringify(st));
    out.schemaVersion = 4;
    const classes = Object.keys(out.lists || {});
    const fallback = out.activeClass || classes[0] || "UNSET";
    let seq = 0;
    for (const g of out.groups || []) {
      const migrated = [];
      for (const attr of g.attributes || []) {
        const withValues = classes.filter((cls) =>
          Object.values(out.lists[cls].rows).some(
            (r) => r.values[attr.id] !== undefined && r.values[attr.id] !== "",
          ),
        );
        if (withValues.length <= 1) {
          attr.ifcClass = (withValues[0] || fallback).toUpperCase();
          migrated.push(attr);
        } else {
          // clone per class, re-keying values in the extra classes
          withValues.forEach((cls, i) => {
            if (i === 0) {
              attr.ifcClass = cls.toUpperCase();
              migrated.push(attr);
            } else {
              const clone = { ...attr, id: attr.id + "_c" + (++seq), ifcClass: cls.toUpperCase() };
              for (const r of Object.values(out.lists[cls].rows)) {
                if (r.values[attr.id] !== undefined) {
                  r.values[clone.id] = r.values[attr.id];
                  delete r.values[attr.id];
                }
              }
              migrated.push(clone);
            }
          });
        }
      }
      g.attributes = migrated;
    }
    return migrateState(out);
  }
  if (st.schemaVersion === 2) {
    // v3: flat rows become one per-class list under the old ifcClass
    const cls = st.ifcClass || "";
    const out = {
      schemaVersion: 3,
      modelKey: st.modelKey || "",
      activeClass: cls,
      lists: {},
      groups: st.groups || [],
      disciplines: st.disciplines || [],
    };
    if (cls || Object.keys(st.rows || {}).length) {
      out.lists[cls || "UNSET"] = {
        keyAttribute: st.keyAttribute || "",
        modelColumns: st.modelColumns || [],
        rows: st.rows || {},
      };
      if (!cls) out.activeClass = "UNSET";
    }
    return migrateState(out);
  }
  return null; // unknown version
}
