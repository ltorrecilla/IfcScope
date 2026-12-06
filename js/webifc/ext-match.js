// ============================================================
// ext-match.js, external data overlay: model-side matching
// ============================================================
// Reads the Fragments model to (a) enumerate IFC classes, (b)
// discover candidate key columns for a class, (c) build a
// key-value -> element index, and (d) produce a match report
// between Excel keys and model keys.
//
// Property access uses the same dotted-path decoder proven in
// dxf-rooms.js (readPathFromItem): "Pset_DoorCommon.Reference"
// or a direct attribute like "Tag" / "Name". Works on cached
// .frag models, no IFC bytes needed.
//
// GlobalId is the stable cross-session anchor; localId is
// re-resolved per session via the guidToLocal map.
//
// Pure model reader: no DOM, no store writes.
// Lives alongside the others under js/ext/.
// ============================================================

// build handshake, bootstrap warns if module versions diverge
// v12: scoped dark interface styling and theme-safe menus.
// v13: files renamed with hyphens (ext-*.js), no behaviour change.
export const EXT_BUILD = 13;

const SAMPLE_SIZE = 25;   // items sampled for key-candidate discovery
const BATCH = 500;        // getItemsData chunk size for large models

const ITEM_DATA_OPTS = {
  attributesDefault: true,
  relations: {
    IsDefinedBy: { attributes: true, relations: true },
    IsTypedBy: { attributes: true, relations: true },
    HasPropertySets: { attributes: true, relations: true },
  },
};

// ------------------------------------------------------------
// value decoding (mirrors dxf-rooms.js, proven on this engine)
// ------------------------------------------------------------
function unwrapAny(v) {
  if (v == null) return null;
  if (typeof v === "string") return v.trim() || null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "boolean") return v;
  if (Array.isArray(v)) {
    if (v.length === 0) return null;
    if (v.length === 1) return unwrapAny(v[0]);
    return v.map(unwrapAny).filter((x) => x != null).join(", ") || null;
  }
  if (typeof v === "object") {
    return unwrapAny(v.value ?? v.Value ?? v.NominalValue ?? null);
  }
  return null;
}

function* flattenPsets(arr) {
  for (const x of arr) {
    if (!x) continue;
    if (Array.isArray(x.PropertySetDefinitions)) {
      yield* flattenPsets(x.PropertySetDefinitions);
    } else {
      yield x;
    }
  }
}

function extractPropValue(prop) {
  const carriers = [
    "NominalValue", "LengthValue", "AreaValue", "VolumeValue",
    "WeightValue", "CountValue", "TimeValue", "NumericValue",
    "IntegerValue", "RealValue", "BooleanValue", "LogicalValue",
    "EnumerationValues", "ListValues",
  ];
  for (const k of carriers) {
    if (prop[k] !== undefined) return unwrapAny(prop[k]);
  }
  return null;
}

function collectItemPsets(item) {
  const sets = [];
  if (Array.isArray(item.IsDefinedBy)) sets.push(...item.IsDefinedBy);
  if (Array.isArray(item.HasPropertySets)) sets.push(...item.HasPropertySets);
  if (Array.isArray(item.IsTypedBy)) {
    for (const t of item.IsTypedBy) {
      if (Array.isArray(t.HasPropertySets)) sets.push(...t.HasPropertySets);
    }
  }
  return [...flattenPsets(sets)];
}

// Virtual pset name for direct IFC attributes (same convention
// as qcp-ifctext.DIRECT_ATTR_PSET / the qcp audit table).
export const DIRECT_ATTR_PSET = "Attributes";

// keys on a fragments item that are not direct IFC attributes
const DIRECT_ATTR_SKIP = new Set([
  "_localId",
  "_category",
  "_guid",
  "GlobalId",
  "Name",
  "OwnerHistory",
  "ObjectPlacement",
  "Representation",
  "IsDefinedBy",
  "IsTypedBy",
  "HasPropertySets",
  "ContainsElements",
  "ContainedInStructure",
  "IsDecomposedBy",
  "Decomposes",
  "DefinesOccurrence",
  "DefinesOcurrence",
]);

// direct attribute names present on one item (Name/GlobalId excluded,
// those stay as the plain legacy paths)
function collectDirectAttrNames(item, out) {
  for (const key of Object.keys(item || {})) {
    if (DIRECT_ATTR_SKIP.has(key)) continue;
    if (Array.isArray(item[key])) continue;
    const v = unwrapAny(item[key]);
    if (v === null || v === "") continue;
    out.add(key);
  }
}

// "PsetName:::PropName" (preferred, pset names may contain dots),
// "Attributes:::AttrName" (virtual pset, direct IFC attribute),
// legacy "PsetName.PropName", or direct attribute name -> primitive | null
export function readPathFromItem(item, path) {
  if (!item || typeof path !== "string" || !path) return null;
  if (path.startsWith(DIRECT_ATTR_PSET + ":::")) {
    return unwrapAny(item[path.slice(DIRECT_ATTR_PSET.length + 3)]);
  }
  let psetName, propName;
  const sep = path.indexOf(":::");
  if (sep !== -1) {
    psetName = path.slice(0, sep);
    propName = path.slice(sep + 3);
  } else {
    const dot = path.indexOf(".");
    if (dot === -1) return unwrapAny(item[path]);
    psetName = path.slice(0, dot);
    propName = path.slice(dot + 1);
  }
  for (const ps of collectItemPsets(item)) {
    if (!ps) continue;
    if (unwrapAny(ps.Name) !== psetName) continue;
    const props =
      (Array.isArray(ps.HasProperties) && ps.HasProperties) ||
      (Array.isArray(ps.Quantities) && ps.Quantities) ||
      [];
    for (const prop of props) {
      if (!prop) continue;
      if (unwrapAny(prop.Name) !== propName) continue;
      return extractPropValue(prop);
    }
  }
  return null;
}

function readGlobalId(item) {
  return unwrapAny(item?.GlobalId) || unwrapAny(item?._guid) || "";
}
function readName(item) {
  return unwrapAny(item?.Name) || unwrapAny(item?.LongName) || "";
}
function readLocalId(item) {
  const n = Number(unwrapAny(item?._localId));
  return Number.isFinite(n) ? n : null;
}

// ------------------------------------------------------------
// ExtMatcher, bound to one Fragments model
// ------------------------------------------------------------
export class ExtMatcher {
  constructor(model) {
    this.model = model || null;
    this._idsCache = new Map();   // className -> [ids]
  }
  attachModel(model) {
    this.model = model;
    this._idsCache.clear();
  }
  get ready() {
    return !!(
      this.model &&
      typeof this.model.getItemsOfCategories === "function" &&
      typeof this.model.getItemsData === "function"
    );
  }

  // --------------------------------------------------------
  // class enumeration: [{name, count}] sorted by name
  // --------------------------------------------------------
  async listClasses() {
    if (!this.ready) return [];
    const result = await this.model.getItemsOfCategories([/^IFC/i]);
    const out = [];
    for (const [key, arr] of Object.entries(result || {})) {
      const list = Array.isArray(arr) ? arr : [...(arr || [])];
      const ids = list.map(Number).filter(Number.isFinite);
      if (ids.length) out.push({ name: key.toUpperCase(), count: ids.length });
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    return out;
  }

  async _classIds(className) {
    if (this._idsCache.has(className)) return this._idsCache.get(className);
    const rx = new RegExp(`^${className}$`, "i");
    const result = await this.model.getItemsOfCategories([rx]);
    const ids = Object.values(result || {})
      .flatMap((v) => (Array.isArray(v) ? v : [...(v || [])]))
      .map(Number)
      .filter(Number.isFinite);
    this._idsCache.set(className, ids);
    return ids;
  }

  async _itemsData(ids) {
    const out = [];
    for (let i = 0; i < ids.length; i += BATCH) {
      const chunk = ids.slice(i, i + BATCH);
      const data = await this.model.getItemsData(chunk, ITEM_DATA_OPTS);
      for (let j = 0; j < chunk.length; j++) {
        out.push({ localId: chunk[j], item: data[j] || null });
      }
    }
    return out;
  }

  // --------------------------------------------------------
  // key-candidate discovery: sampled attribute + pset paths
  // returns [{path, label, fillRatio}] sorted by fill desc
  // --------------------------------------------------------
  async listKeyCandidates(className) {
    if (!this.ready) return [];
    const ids = await this._classIds(className);
    if (!ids.length) return [];
    const sampleIds = ids.slice(0, SAMPLE_SIZE);
    const sample = await this._itemsData(sampleIds);

    // collect candidate paths
    const paths = new Set(["Name", "GlobalId"]);
    const directNames = new Set();
    for (const { item } of sample) {
      if (!item) continue;
      collectDirectAttrNames(item, directNames);
      for (const ps of collectItemPsets(item)) {
        const psName = unwrapAny(ps?.Name);
        if (!psName) continue;
        const props =
          (Array.isArray(ps.HasProperties) && ps.HasProperties) || [];
        for (const prop of props) {
          const pn = unwrapAny(prop?.Name);
          if (pn) paths.add(`${psName}:::${pn}`);
        }
      }
    }
    for (const n of directNames) paths.add(`${DIRECT_ATTR_PSET}:::${n}`);

    // score by fill ratio over the sample
    const out = [];
    for (const path of paths) {
      let filled = 0;
      for (const { item } of sample) {
        const v =
          path === "GlobalId" ? readGlobalId(item) : readPathFromItem(item, path);
        if (v !== null && v !== "") filled++;
      }
      if (filled > 0)
        out.push({
          path,
          label: path.replace(":::", "//"),
          fillRatio: Math.round((filled / sample.length) * 100) / 100,
        });
    }
    out.sort((a, b) => b.fillRatio - a.fillRatio || a.label.localeCompare(b.label));
    return out;
  }

  // --------------------------------------------------------
  // model index for one class + key path
  // returns {
  //   byKey:       Map(keyValue -> {localId, globalId, name}),
  //   guidToLocal: Map(globalId -> localId),
  //   duplicates:  [{key, localIds:[]}],   same key on 2+ elements
  //   missingKey:  [localId],              key attribute empty
  //   total
  // }
  // --------------------------------------------------------
  async buildModelIndex(className, keyPath, { onProgress } = {}) {
    if (!this.ready) throw new Error("Model not attached / API missing.");
    const ids = await this._classIds(className);
    const byKey = new Map();
    const guidToLocal = new Map();
    const dupMap = new Map(); // key -> [localIds]
    const missingKey = [];

    for (let i = 0; i < ids.length; i += BATCH) {
      const chunk = ids.slice(i, i + BATCH);
      const data = await this.model.getItemsData(chunk, ITEM_DATA_OPTS);
      for (let j = 0; j < chunk.length; j++) {
        const localId = chunk[j];
        const item = data[j] || null;
        const globalId = readGlobalId(item);
        if (globalId) guidToLocal.set(globalId, localId);

        const raw =
          keyPath === "GlobalId" ? globalId : readPathFromItem(item, keyPath);
        const key = normalizeKey(raw);
        if (key === "") {
          missingKey.push(localId);
          continue;
        }
        if (byKey.has(key)) {
          if (!dupMap.has(key)) dupMap.set(key, [byKey.get(key).localId]);
          dupMap.get(key).push(localId);
          continue; // first occurrence wins in byKey
        }
        byKey.set(key, { localId, globalId, name: readName(item) });
      }
      if (onProgress)
        onProgress(Math.min(1, (i + chunk.length) / ids.length));
    }

    const duplicates = [...dupMap.entries()].map(([key, localIds]) => ({
      key,
      localIds,
    }));
    return { byKey, guidToLocal, duplicates, missingKey, total: ids.length };
  }

  // --------------------------------------------------------
  // read-only model columns for the grid
  // paths: ["Name","Tag","Pset_DoorCommon.FireRating",...]
  // returns Map(localId -> { path: value })
  // --------------------------------------------------------
  async readModelColumns(localIds, paths) {
    const out = new Map();
    if (!this.ready || !localIds.length || !paths.length) return out;
    for (let i = 0; i < localIds.length; i += BATCH) {
      const chunk = localIds.slice(i, i + BATCH);
      const data = await this.model.getItemsData(chunk, ITEM_DATA_OPTS);
      for (let j = 0; j < chunk.length; j++) {
        const item = data[j] || null;
        const vals = {};
        for (const p of paths) {
          vals[p] =
            p === "GlobalId" ? readGlobalId(item) : readPathFromItem(item, p);
        }
        out.set(chunk[j], vals);
      }
    }
    return out;
  }
}

// ------------------------------------------------------------
// ExtMultiSource (v6): one facade over N per-model sources.
// A "source" is anything with the shared interface implemented
// by ExtMatcher (fragments) and ExtTextSource (raw IFC text):
//   ready, listClasses(), listKeyCandidates(cls),
//   buildModelIndex(cls, keyPath, opts), readModelColumns(ids, paths)
// Each source is registered under its modelId (= IFC file name,
// matching the store's model registry). Phase 1 runs with a single
// registered source; the API is final for Phase 2.
//
// Availability: a model in the store registry with no registered
// (or not-ready) source here is UNAVAILABLE, which is not the same
// as its rows being orphans; the panel must not purge them.
// ------------------------------------------------------------
// ------------------------------------------------------------
// model-id aliasing: the SAME physical model can be referenced by
// its IFC file name ("Building_ARC.ifc") and by the fragments id
// derived from it ("Building_ARC_<size>_<mtime>"). Everything that
// compares model ids must treat those as one model.
// ------------------------------------------------------------
function normModelId(x) {
  return String(x || "")
    .toLowerCase()
    .replace(/\.(ifc|frag|frags)$/i, "")
    // fragments cache tail: "base_size_mtime"
    .replace(/_\d+_\d+$/, "")
    // the fragments converter replaces umlauts/spaces/punctuation with "_";
    // fold BOTH shapes the same way so file name and fragments id align
    // ("Laborgebäude SuD" and "Laborgeb_ude_SuD" become one form)
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}
// ONE canonical identity per physical model: resolve any id shape
// (IFC file name, fragments "base_size_mtime", bare base) through the
// coordination registry; the IFC file name wins. Fallback: strip the
// fragments tail. Every registration path funnels through this, so two
// ids for one model cannot enter the system anymore.
export function canonicalModelId(rawId) {
  const raw = String(rawId || "").trim();
  if (!raw) return raw;
  try {
    for (const m of window.__cooModels?.list?.() || []) {
      if (m.fileName === raw) return m.fileName;
      if (isModelIdAlias(m.fileName, raw) || isModelIdAlias(m.id, raw))
        return m.fileName;
    }
  } catch { /* no registry (headless) */ }
  return raw.replace(/_\d+_\d+(\.(ifc|frag|frags))?$/i, "");
}

// single label implementation for model ids across every ext surface
export function displayModelName(id) {
  return canonicalModelId(id) || String(id || "");
}

export function isModelIdAlias(a, b) {
  const na = normModelId(a), nb = normModelId(b);
  if (!na || !nb) return false;
  return na === nb || na.startsWith(nb) || nb.startsWith(na);
}

// Lazy guid -> localId resolution, shared by the External Data panel and
// the classifier filter tab. One index build per model+class, cached
// until the loaded-model set changes. Rows matched by ANY key attribute
// (RoomID, employee number...) still sync: the matcher stamps globalId on
// them, and this resolver turns that guid into the session's localId.
export class LazyLocalIdResolver {
  constructor(multi) {
    this.multi = multi;
    this._cache = new Map(); // mid + "::" + cls -> built index
  }
  invalidate() { this._cache.clear(); }
  async mapFor(mid, cls) {
    const ck = mid + "::" + String(cls || "").toUpperCase();
    let idx = this._cache.get(ck);
    if (idx) return idx;
    const src = this.multi?.sourceFor?.(mid);
    if (!src?.buildModelIndex) return null;
    try {
      idx = await src.buildModelIndex(String(cls || "").toUpperCase(), "GlobalId");
    } catch (err) {
      console.warn("[ext] localId index failed", mid, cls, err);
      return null;
    }
    this._cache.set(ck, idx);
    return idx;
  }
  async resolveGuid(mid, cls, guid) {
    if (!guid) return null;
    const idx = await this.mapFor(mid, cls);
    return idx?.guidToLocal?.get(guid) ?? null;
  }
}

export class ExtMultiSource {
  constructor() {
    this._sources = new Map(); // modelId -> source
    this._scope = null;        // null = all models; Set(modelId) = only those
  }

  // Model scope (Phase 1 multi-model): narrows which registered sources
  // participate in class listing, key sampling and index building. Scope
  // is a VIEW setting; out-of-scope rows are kept in the store (never
  // orphaned or purged), exactly like rows of unavailable models.
  setScope(ids) {
    this._scope =
      Array.isArray(ids) && ids.length ? new Set(ids.map(String)) : null;
  }
  get scope() {
    return this._scope ? [...this._scope] : null;
  }
  inScope(modelId) {
    if (!this._scope) return true;
    const id = String(modelId);
    if (this._scope.has(id)) return true;
    // alias tolerance: a scope saved with the fragments id must still
    // match rows attributed to the plain file name (and vice versa)
    for (const s of this._scope) if (isModelIdAlias(s, id)) return true;
    return false;
  }
  scopedModelIds() {
    return this.availableModelIds().filter((id) => this.inScope(id));
  }

  register(modelId, source) {
    modelId = canonicalModelId(modelId);
    const mid = String(modelId || "").trim();
    if (!mid || !source) return false;
    this._sources.set(mid, source);
    return true;
  }
  unregister(modelId) {
    return this._sources.delete(modelId);
  }
  sourceFor(modelId) {
    const exact = this._sources.get(modelId);
    if (exact) return exact;
    // alias tolerance: rows may reference the IFC file name while the
    // live source registered under the fragments id (or vice versa)
    for (const [mid, s] of this._sources)
      if (isModelIdAlias(mid, modelId)) return s;
    return null;
  }
  get modelIds() {
    return [...this._sources.keys()];
  }
  isAvailable(modelId) {
    const s = this.sourceFor(modelId);
    return !!(s && s.ready);
  }
  availableModelIds() {
    return this.modelIds.filter((id) => this.isAvailable(id));
  }
  get ready() {
    return this.availableModelIds().length > 0;
  }

  // union of classes across available IN-SCOPE sources, counts summed
  async listClasses() {
    const acc = new Map(); // name -> count
    for (const mid of this.scopedModelIds()) {
      const classes = await this._sources.get(mid).listClasses();
      for (const c of classes) acc.set(c.name, (acc.get(c.name) || 0) + c.count);
    }
    return [...acc.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  // merged candidates; a path present in several models keeps its
  // best fill ratio (key attribute is shared per class across models)
  async listKeyCandidates(className) {
    const acc = new Map(); // path -> {path, label, fillRatio}
    for (const mid of this.scopedModelIds()) {
      const list = await this._sources.get(mid).listKeyCandidates(className);
      for (const c of list) {
        const cur = acc.get(c.path);
        if (!cur || c.fillRatio > cur.fillRatio) acc.set(c.path, { ...c });
      }
    }
    return [...acc.values()].sort(
      (a, b) => b.fillRatio - a.fillRatio || a.label.localeCompare(b.label),
    );
  }

  // per-model index build plus one composite lookup map.
  // returns {
  //   perModel: Map(modelId -> {byKey, guidToLocal, duplicates, missingKey, total}),
  //   byKey:    Map(key -> [{modelId, localId, globalId, name}]),
  //   total
  // }
  // Same key in two models is two entries in byKey[key] — composite
  // row identity, NOT a duplicate. duplicates stay per-model.
  async buildModelIndex(className, keyPath, { onProgress } = {}) {
    const mids = this.scopedModelIds();
    if (!mids.length) throw new Error("No model source available in the current model scope.");
    const perModel = new Map();
    const byKey = new Map();
    let total = 0;
    for (let s = 0; s < mids.length; s++) {
      const mid = mids[s];
      const idx = await this._sources.get(mid).buildModelIndex(className, keyPath, {
        onProgress: onProgress
          ? (frac) => onProgress((s + frac) / mids.length)
          : undefined,
      });
      perModel.set(mid, idx);
      total += idx.total;
      for (const [key, hit] of idx.byKey) {
        if (!byKey.has(key)) byKey.set(key, []);
        byKey.get(key).push({ modelId: mid, ...hit });
      }
    }
    if (onProgress) onProgress(1);
    return { perModel, byKey, total };
  }

  // model-column read scoped to ONE model (localIds are only unique
  // within a model). Unavailable model -> empty Map.
  async readModelColumns(modelId, localIds, paths) {
    if (!this.isAvailable(modelId)) return new Map();
    return this._sources.get(modelId).readModelColumns(localIds, paths);
  }
}

// ------------------------------------------------------------
// key normalization, Excel and IFC both trimmed to string.
// Numbers lose trailing ".0" noise ("101.0" == "101").
// ------------------------------------------------------------
export function normalizeKey(v) {
  if (v === null || v === undefined) return "";
  let s = String(v).trim();
  if (/^-?\d+\.0+$/.test(s)) s = s.replace(/\.0+$/, "");
  return s;
}

// ------------------------------------------------------------
// match report, pure function, no model access
// excelKeys: iterable of raw Excel key values
// modelIndex: result of buildModelIndex
// ------------------------------------------------------------
export function buildMatchReport(excelKeys, modelIndex) {
  const excelSet = new Set();
  const excelDupes = [];
  for (const raw of excelKeys) {
    const k = normalizeKey(raw);
    if (k === "") continue;
    if (excelSet.has(k)) excelDupes.push(k);
    else excelSet.add(k);
  }

  // works with both index shapes: single-source (byKey -> hit) and
  // ExtMultiSource (byKey -> [hits]); matched entries expose the first
  // hit's fields plus the full per-model hit list under .hits
  const firstOf = (v) => (Array.isArray(v) ? v[0] : v);
  const hitsOf = (v) => (Array.isArray(v) ? v : [v]);

  const matched = [];        // [{key, localId, globalId, name, hits}]
  const unmatchedExcel = []; // keys in Excel, not in model
  for (const k of excelSet) {
    const v = modelIndex.byKey.get(k);
    if (v) matched.push({ key: k, ...firstOf(v), hits: hitsOf(v) });
    else unmatchedExcel.push(k);
  }

  const unmatchedModel = []; // keys in model, not in Excel
  for (const [k, v] of modelIndex.byKey) {
    if (!excelSet.has(k)) unmatchedModel.push({ key: k, ...firstOf(v), hits: hitsOf(v) });
  }

  // multi index carries duplicates/missingKey per model; aggregate
  const duplicates =
    modelIndex.duplicates ||
    [...(modelIndex.perModel || new Map()).values()].flatMap((x) => x.duplicates);
  const missingKey =
    modelIndex.missingKey ||
    [...(modelIndex.perModel || new Map()).values()].flatMap((x) => x.missingKey);

  return {
    matched,
    unmatchedExcel,
    unmatchedModel,
    excelDuplicateKeys: excelDupes,
    modelDuplicates: duplicates,
    modelMissingKey: missingKey,
    counts: {
      matched: matched.length,
      excelOnly: unmatchedExcel.length,
      modelOnly: unmatchedModel.length,
      excelDupes: excelDupes.length,
      modelDupes: duplicates.length,
    },
  };
}
