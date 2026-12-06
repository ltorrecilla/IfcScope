// ============================================================
// exp-collect.js — 3D export scope resolution
// ============================================================
// Turns panel state into per-model localId lists. Read-only against the
// fragments models and the coordination registry (window.__cooModels).
//
//   listModels()                     → [{ id, fileName, tag, active, visible }]
//   listStoreys(modelIds)            → merged storey rows for the UI
//   listClasses(modelIds)            → [{ ifcClass, count }]
//   resolveScope(cfg)                → [{ modelId, fileName, tag, model,
//                                         localIds, storeyOf: Map, classOf: Map }]
//
// cfg:
//   modelIds:  string[]
//   scope:     "all" | "visible" | "selection" | "storeys"
//   storeys:   string[]   (merged storey keys, when scope === "storeys")
//   classes:   string[] | null   (null = every class)
//
// Spatial / non-geometric classes are always dropped (same list as the DXF
// wizard); IFCSPACE stays optional (it is a class the user can tick).
// ============================================================

export const EXP_COLLECT_BUILD = 1;

const EXCLUDED_CLASSES = new Set([
  "IFCPROJECT", "IFCSITE", "IFCBUILDING", "IFCBUILDINGSTOREY",
  "IFCOPENINGELEMENT", "IFCGRID", "IFCGRIDAXIS", "IFCANNOTATION",
  "IFCRELAGGREGATES", "IFCRELCONTAINEDINSPATIALSTRUCTURE",
]);
// hidden by default in the class list (still selectable via search)
const DEFAULT_OFF_CLASSES = new Set(["IFCSPACE", "IFCVIRTUALELEMENT"]);

function coo() {
  return typeof window !== "undefined" ? window.__cooModels : null;
}
function rawOf(id) {
  return coo()?.raw?.(id) || null;
}

// ─── models ─────────────────────────────────────────────────────────────────
export function listModels() {
  return (coo()?.list?.() || []).map((m) => ({
    id: m.id, fileName: m.fileName, tag: m.tag || "", active: !!m.active, visible: m.visible !== false,
  }));
}

// ─── classes ────────────────────────────────────────────────────────────────
// localId → IFC class (upper-case) for ONE model, minus excluded classes.
// Geometry-only: types, materials, quantities, property sets share the IFC
// prefix but carry no mesh. getItemsIdsWithGeometry is the authority
// (same as cls-engine); regex fallback when the API is missing.
const NON_GEOMETRIC = /TYPE$|^IFCMATERIAL|^IFCPROPERTY|^IFCQUANTITY|^IFCELEMENTQUANTITY|^IFCREL|^IFCPRESENTATION|^IFCOWNERHISTORY|^IFCPERSON|^IFCORGANIZATION|^IFCAPPLICATION|^IFCUNIT|^IFCSIUNIT|^IFCCLASSIFICATION|^IFCDOCUMENT|^IFCLIBRARY|^IFCSTYLE|^IFCSURFACESTYLE|^IFCCOLOUR|^IFCGEOMETRIC|^IFCLOCALPLACEMENT|^IFCAXIS|^IFCCARTESIAN|^IFCDIRECTION|^IFCSHAPE|^IFCPRODUCTDEFINITION|^IFCCONNECTION|^IFCPROJECTEDCRS|^IFCMAPCONVERSION|^IFCPOSTALADDRESS|^IFCTELECOM|^IFCACTOR|^IFCPROCESS|^IFCTASK|^IFCWORK|^IFCLABEL|^IFCTEXT/;
const _classCache = new WeakMap();
async function classMapOf(model) {
  if (_classCache.has(model)) return _classCache.get(model);
  const out = new Map();
  if (typeof model?.getItemsOfCategories !== "function") return out;
  let cats;
  try { cats = await model.getItemsOfCategories([/^IFC/i]); } catch { return out; }
  let geom = null;
  if (typeof model.getItemsIdsWithGeometry === "function") {
    try { geom = new Set(((await model.getItemsIdsWithGeometry()) || []).map(Number)); } catch { geom = null; }
  }
  for (const [cat, ids] of Object.entries(cats || {})) {
    const cls = String(cat).toUpperCase();
    if (EXCLUDED_CLASSES.has(cls)) continue;
    if (!geom && NON_GEOMETRIC.test(cls)) continue;
    for (const raw of ids || []) {
      const id = Number(raw);
      if (geom && !geom.has(id)) continue;
      out.set(id, cls);
    }
  }
  _classCache.set(model, out);
  return out;
}

export async function listClasses(modelIds) {
  const counts = new Map();
  for (const id of modelIds) {
    const model = rawOf(id)?.model;
    if (!model) continue;
    for (const cls of (await classMapOf(model)).values()) counts.set(cls, (counts.get(cls) || 0) + 1);
  }
  return [...counts]
    .map(([ifcClass, count]) => ({ ifcClass, count, defaultOn: !DEFAULT_OFF_CLASSES.has(ifcClass) }))
    .sort((a, b) => a.ifcClass.localeCompare(b.ifcClass));
}

// ─── storeys ────────────────────────────────────────────────────────────────
function unwrap(v) {
  if (v == null) return null;
  if (typeof v !== "object") return v;
  return unwrap(v.value ?? v.Value ?? v.NominalValue ?? null);
}
export function storeyKey(name) {
  return String(name ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

// per model: [{ localId, name, elevation }]
async function storeysOf(model) {
  const out = [];
  if (typeof model?.getItemsOfCategories !== "function") return out;
  let cats;
  try { cats = await model.getItemsOfCategories([/^IFCBUILDINGSTOREY$/i]); } catch { return out; }
  const ids = Object.values(cats || {}).flat().map(Number).filter(Number.isFinite);
  if (!ids.length) return out;
  let data = [];
  try { data = await model.getItemsData(ids, { attributesDefault: true }); } catch { data = []; }
  for (let i = 0; i < ids.length; i++) {
    const p = data[i] || {};
    const name = unwrap(p.Name ?? p.LongName) ?? `Storey ${ids[i]}`;
    const el = Number(unwrap(p.Elevation));
    out.push({ localId: ids[i], name: String(name), elevation: Number.isFinite(el) ? el : null });
  }
  return out;
}

/**
 * Merged storey rows across models. key = normalised name.
 * @returns {Promise<Array<{ key, name, elevation, models: string[], count }>>}
 *   sorted by elevation desc (unknown elevation last), count = element count
 */
export async function listStoreys(modelIds) {
  const rows = new Map();
  for (const id of modelIds) {
    const model = rawOf(id)?.model;
    if (!model) continue;
    const storeys = await storeysOf(model);
    const smap = await coo()?.storeyMap?.(id) || new Map(); // localId → storey name
    const counts = new Map();
    for (const name of smap.values()) {
      const k = storeyKey(name);
      counts.set(k, (counts.get(k) || 0) + 1);
    }
    for (const s of storeys) {
      const k = storeyKey(s.name);
      let r = rows.get(k);
      if (!r) { r = { key: k, name: s.name, elevation: s.elevation, models: [], count: 0 }; rows.set(k, r); }
      if (!r.models.includes(id)) r.models.push(id);
      if (r.elevation == null && s.elevation != null) r.elevation = s.elevation;
      r.count += counts.get(k) || 0;
    }
  }
  return [...rows.values()].sort((a, b) => {
    if (a.elevation == null && b.elevation == null) return a.name.localeCompare(b.name);
    if (a.elevation == null) return 1;
    if (b.elevation == null) return -1;
    return b.elevation - a.elevation;
  });
}

// ─── visibility / selection ─────────────────────────────────────────────────
// Set<localId> of what is actually visible for this model, or null = all.
// Viewer restriction (isolate / classifier / user-hidden), active model
// only; null = everything. fragments' model.visibleItems is NOT usable here:
// it is a different id space (probed: 237 ids, zero overlap with localIds).
async function visibleSetOf(model, modelId) {
  const ids = coo()?.visibleIds?.(modelId);
  if (ids instanceof Set) return ids;
  if (Array.isArray(ids)) return new Set(ids.map(Number));
  return null;
}
function selectedSetOf(modelId) {
  const ids = coo()?.selectedIds?.(modelId);
  if (!ids) return new Set();
  return new Set([...ids].map(Number));
}

// ─── resolve ────────────────────────────────────────────────────────────────
export async function resolveScope(cfg) {
  const scope = cfg.scope || "all";
  const wantClasses = Array.isArray(cfg.classes) ? new Set(cfg.classes.map((c) => c.toUpperCase())) : null;
  const wantStoreys = scope === "storeys" ? new Set((cfg.storeys || []).map(storeyKey)) : null;
  const out = [];

  for (const m of listModels()) {
    if (!cfg.modelIds.includes(m.id)) continue;
    const raw = rawOf(m.id);
    const model = raw?.model;
    if (!model) continue;
    if (scope === "visible" && !m.visible) continue;

    const classOf = await classMapOf(model);
    let ids = [...classOf.keys()];

    if (wantClasses) ids = ids.filter((id) => wantClasses.has(classOf.get(id)));
    else ids = ids.filter((id) => !DEFAULT_OFF_CLASSES.has(classOf.get(id)));

    let storeyOf = null;
    if (scope === "storeys" || cfg.needStoreys) {
      storeyOf = await coo()?.storeyMap?.(m.id) || new Map();
      if (wantStoreys) ids = ids.filter((id) => wantStoreys.has(storeyKey(storeyOf.get(id))));
    }
    if (scope === "visible") {
      const vis = await visibleSetOf(model, m.id);
      if (vis) ids = ids.filter((id) => vis.has(id));
    }
    if (scope === "selection") {
      const sel = selectedSetOf(m.id);
      ids = ids.filter((id) => sel.has(id));
    }

    out.push({ modelId: m.id, fileName: m.fileName, tag: m.tag, model, localIds: ids, storeyOf, classOf });
  }
  return out;
}

// ─── console probe ──────────────────────────────────────────────────────────
if (typeof window !== "undefined") {
  window.__expCollectProbe = async (scope = "all") => {
    const models = listModels();
    const ids = models.map((m) => m.id);
    console.group("[exp-collect] probe", scope);
    console.log("models:", models);
    console.log("storeys:", await listStoreys(ids));
    console.log("classes:", (await listClasses(ids)).slice(0, 12));
    console.log("viewer visibleIds:", coo()?.visibleIds?.(ids[0]), "selected:", coo()?.selectedIds?.(ids[0]));
    const r = await resolveScope({ modelIds: ids, scope, classes: null, storeys: [] });
    console.log("resolve:", r.map((x) => ({ file: x.fileName, n: x.localIds.length })));
    console.groupEnd();
    return r;
  };
}
