// ============================================================
// DXF EXPORT WIZARD — Steps 1-2 wired
// ============================================================
// Standalone module. Inject with:
//     import { openDxfWizard, closeDxfWizard } from "./dxf-wizard.js";
//     openDxfWizard({ model: state.currentModel });
//
// The wizard only needs `model` (the Fragments model). It uses
// model.getItemsOfCategories + model.getItemsData to read storeys and classes,
// so it doesn't depend on state.spatialIndex or any preload completing first.
//
// On Step N "Next", the wizard logs the captured config to console
// (and stashes it on window.__dxfWizardResult) until later steps are wired.
// Steps 3-5 are stub placeholders to be implemented next.
// ============================================================

import { FACADE_DIRS, planRotationDeg } from "../js/webifc/dxf-facade.js";

// i18n: window.t (common.js) with the English text as fallback
const tt = (k, fb, v) =>
  typeof window !== "undefined" && typeof window.t === "function"
    ? window.t(k, fb, v)
    : v ? String(fb).replace(/\{(\w+)\}/g, (m, x) => (v[x] != null ? String(v[x]) : m)) : fb;
// step names: STEP_LABELS stays the English list (its length drives the flow)
const STEP_KEYS = ["dxfStepViews", "dxfStepLayers", "dxfStepRooms", "dxfStepOutput", "dxfStepReview"];
const stepLabel = (i) => tt(STEP_KEYS[i], STEP_LABELS[i]);
// language switch: redraw an open wizard (never the running export view)
if (typeof document !== "undefined") {
  document.addEventListener("languageLoaded", () => {
    if (!STATE.open || !host || host.classList.contains("closed")) return;
    if (STATE.step === 5 && STATE.exportTriggered) { applyChromeText(); return; }
    render();
  });
}

// ─── Wizard state ────────────────────────────────────────────────────────────
const STATE = {
  open: false,
  step: 1,
  // Model selection — populated from the coordination registry when more
  // than one model is loaded. Empty otherwise (selector hidden).
  modelChoices: [],       // [{ id, fileName, tag }]
  modelId: null,          // selected registry id
  // Step 1
  storeys: [],            // [{ id, name, elevation, selected, cutHeightMm }]
  globalCut: { enabled: true, mm: 1200 },
  floorsOpen: false,      // collapsible — Floors section (closed by default)
  facadesOpen: false,     // collapsible — Facades section (closed by default)
  // Orientation — one picked North drives plan rotation + façade directions.
  orientation: {
    north: { x: 0, z: -1 },   // world horizontal unit; default world -Z
    source: "world",          // "world" | "face"
    planMode: "original",     // "original" | "north-up"
  },
  // Facades — 8-point compass; all unchecked by default; names editable.
  facades: FACADE_DIRS.map((d) => ({
    key: d.key, label: d.label, name: d.label, alphaDeg: d.alphaDeg, selected: false,
  })),
  // Step 2
  classes: [],            // [{ ifcClass, count }] — discovered from the model
  classesLoaded: false,   // cache flag so Back/Next doesn't re-query
  mapping: {},            // { IFCWALL: { layer, color, include, lineweight }, IFCSPACE: { ..., labelLayer, labelColor, lineweight, labelLineweight } }
  presetName: "SIADE",      // active preset id (or "CUSTOM" once edited / JSON-loaded)
  cutSplitEnabled: true,  // global toggle — auto-emit {layer}-CUT variant for splittable classes
  emitLayer0: false,       // legacy — UI removed; layer "0" is reserved for unmappable elements only
  // Step 3
  roomCandidatesLoaded: false,
  roomCandidates: [],     // [{ path, group, label, sampleValue, sampleType }]
  roomSamples: [],        // first 3 IFCSPACEs as { id, attrs: { path -> value } }
  roomSelection: { number: null, name: null, area: "__auto__" },
  roomFormat: {
    decimal: ".",                // "." or ","
    thousands: "",               // kept in state for future, no UI
    decimals: 2,                 // 0..4
    unitSuffix: "m²",            // free text
    showUnit: true,
    labelHeight: 0.15,           // model meters (DXF text height)
    labelAlign: "middle-left",   // MTEXT attachment: 9-point compass
  },
  // Step 4
  outputConfig: {
    units: "m",           // "mm" | "m"   — default meters (model-space friendly)
    origin: "storey",     // "world" | "storey"
    mode: "model",        // "model" | "paper" — default model space
    sheetSize: "A1",      // "A0" | "A1" | "A2" | "A3" | "A4"
    scale: 100,           // denominator: 50, 100, 200, 500
    hiddenLines: true,    // always on — hidden edges are fused into each class's main layer
    filenameTemplate: "{project}_{storey}_{date}",
    facadeFilenameTemplate: "{project}_{facade}_{date}",
    filenameSeparator: "_",          // "_" or "-" — used when clicking a token
  },
  // Step 5
  exportTriggered: false, // true once user clicked Export — flips Step 5 to success view
  projectName: null,      // read from IFCPROJECT once, used by filename template preview
};

const STEP_LABELS = ["Views", "Layers", "Rooms", "Output", "Review"];
const DEFAULT_CUT_MM = 1200;        // standard architectural cut: floor + 1.2 m
const MAX_CUT_MM = 5000;            // sanity ceiling
const MIN_CUT_MM = 0;

let host = null;
let modelRef = null;
let lastModelRef = null; // detects model switches between opens

// Drops every piece of state read FROM the model. Called when the wizard
// opens on (or switches to) a different model than the previous run —
// otherwise Step 2/3 would show cached classes/rooms of the old model.
function resetModelScopedState() {
  STATE.storeys = [];
  STATE.classes = [];
  STATE.classesLoaded = false;
  STATE.mapping = {};
  STATE.roomCandidatesLoaded = false;
  STATE.roomCandidates = [];
  STATE.roomSamples = [];
  STATE.projectName = null;
}

// ─── Public API ──────────────────────────────────────────────────────────────
export async function openDxfWizard({ model }) {
  if (!model) {
    console.warn("[DXF Wizard] no model provided");
    return;
  }
  modelRef = model;

  // Multi-model federation: offer every loaded model, default to the first
  // ARC-tagged one (plans/facades are an architectural export), else the
  // active model that was passed in.
  STATE.modelChoices = [];
  STATE.modelId = null;
  try {
    const list = window.__cooModels?.list?.() || [];
    if (list.length > 1) {
      STATE.modelChoices = list.map((m) => ({
        id: m.id,
        fileName: m.fileName,
        tag: String(m.tag || "").toUpperCase(),
      }));
      const arc = STATE.modelChoices.find((m) => m.tag === "ARC");
      const act = list.find((m) => m.active);
      const pick =
        arc ||
        (act && STATE.modelChoices.find((m) => m.id === act.id)) ||
        STATE.modelChoices[0];
      STATE.modelId = pick.id;
      const raw = window.__cooModels.raw?.(pick.id);
      if (raw?.model) modelRef = raw.model;
    }
  } catch (err) {
    console.warn("[DXF Wizard] model registry unavailable:", err);
  }

  if (modelRef !== lastModelRef) resetModelScopedState();
  lastModelRef = modelRef;

  STATE.open = true;
  STATE.step = 1;
  STATE.exportTriggered = false;
  mountHost();

  showLoading(tt("dxfReadingStoreys", "Reading storeys…"));
  try {
    await loadStoreys();
    render();
  } catch (err) {
    console.error("[DXF Wizard] load failed:", err);
    renderError(err?.message || String(err));
  }
}

export function closeDxfWizard() {
  closeColorPalette();
  STATE.open = false;
  host?.classList.add("closed");
}

export function getDxfWizardState() {
  return STATE;
}

// ─── Storey loading ──────────────────────────────────────────────────────────
// Uses model.getItemsOfCategories() to get IFCBUILDINGSTOREY local IDs directly.
// Reasons over the spatial-tree walk (previous approach):
//   • Doesn't depend on state.spatialIndex being built (no race with preload).
//   • Doesn't depend on getSpatialStructure setting `category` on child nodes —
//     in the observed Fragments engine version, only the root node carries
//     category; all 245 descendants have category=null. That broke the walk.
//   • Same API the rest of the app uses to enumerate IFC classes — proven path.
async function loadStoreys() {
  STATE.storeys = [];

  const ids = await collectStoreyIds();
  if (!ids.length) throw new Error(tt("dxfNoStoreyEntities", "No IFCBUILDINGSTOREY entities found."));

  const meta = await readStoreyMeta(ids);

  STATE.storeys = ids
    .map((id) => {
      const m = meta.get(id) || {};
      return {
        id,
        name: m.name || `Storey #${id}`,
        elevation: m.elevation ?? null,
        selected: true,
        cutHeightMm: DEFAULT_CUT_MM,
      };
    })
    .sort((a, b) => {
      // Lowest elevation first (basement → roof). Unknown elevations bubble up.
      const ea = a.elevation ?? Number.POSITIVE_INFINITY;
      const eb = b.elevation ?? Number.POSITIVE_INFINITY;
      if (ea === eb) return a.name.localeCompare(b.name);
      return ea - eb;
    });
}

// Returns an array of unique IFCBUILDINGSTOREY local IDs from the model.
// Uses the same query shape your buildIfcClassGroups uses elsewhere.
async function collectStoreyIds() {
  if (typeof modelRef?.getItemsOfCategories !== "function") {
    throw new Error("model.getItemsOfCategories is unavailable.");
  }

  let result;
  try {
    // Anchored regex — matches IFCBUILDINGSTOREY exactly (case-insensitive),
    // not IFCBUILDINGSTOREYTYPE or similar.
    result = await modelRef.getItemsOfCategories([/^IFCBUILDINGSTOREY$/i]);
  } catch (err) {
    throw new Error(
      "getItemsOfCategories failed: " + (err?.message || String(err)),
    );
  }

  // Result shape: { IFCBUILDINGSTOREY: [123, 456, ...] }. Key casing varies
  // across versions; flatten all values that match a STOREY-like key.
  const ids = new Set();
  for (const [key, arr] of Object.entries(result || {})) {
    if (!/STOREY/i.test(key)) continue;
    if (!Array.isArray(arr)) continue;
    for (const v of arr) {
      const n = Number(v);
      if (Number.isFinite(n)) ids.add(n);
    }
  }
  return [...ids];
}

// Reads Name (+ fallbacks) and Elevation for each storey ID.
async function readStoreyMeta(ids) {
  const map = new Map();
  if (!ids.length || typeof modelRef?.getItemsData !== "function") return map;

  let data;
  try {
    data = await modelRef.getItemsData(ids, { attributesDefault: true });
  } catch (err) {
    console.warn("[DXF Wizard] getItemsData(storeys) failed:", err);
    return map;
  }

  for (let i = 0; i < ids.length; i++) {
    const props = data[i] || null;
    map.set(ids[i], {
      name: extractName(props),
      elevation: extractElevation(props),
    });
  }
  return map;
}

function extractName(props) {
  if (!props) return null;
  // Prefer Name, then LongName. Both are commonly wrapped IFC value objects.
  const raw = props.Name ?? props.LongName ?? props.name ?? props.longName;
  return unwrapString(raw);
}

function unwrapString(v) {
  if (v == null) return null;
  if (typeof v === "string") return v.trim() || null;
  if (typeof v === "number") return String(v);
  if (typeof v === "object") {
    return unwrapString(v.value ?? v.Value ?? v.NominalValue ?? null);
  }
  return null;
}

// ─── Step 2 — Presets ────────────────────────────────────────────────────────
// Layer naming roughly follows the published standards. Customise freely.
// IFCSPACE is special: two layers (outline + label), enforced by the table UI.
// Lineweights use DXF group-code 370 values (1/100 mm). -3 = "Default".

// Standard DXF lineweight values (group code 370) with human labels.
const LINEWEIGHTS = [
  { v: -3, label: "Default" },
  { v: 9, label: "0.09 mm" },
  { v: 13, label: "0.13 mm" },
  { v: 18, label: "0.18 mm" },
  { v: 25, label: "0.25 mm" },
  { v: 35, label: "0.35 mm" },
  { v: 50, label: "0.50 mm" },
  { v: 70, label: "0.70 mm" },
  { v: 100, label: "1.00 mm" },
];

// Classes that get cut at the slicing plane in a floor plan. When
// STATE.cutSplitEnabled is true, the exporter emits a "{layer}-CUT" companion
// layer for these, with doubled lineweight (capped at 1 mm).
const SPLITTABLE_CUT_CLASSES = new Set([
  "IFCWALL", "IFCWALLSTANDARDCASE", "IFCWALLELEMENTEDCASE",
  "IFCCURTAINWALL",
  "IFCCOLUMN", "IFCCOLUMNSTANDARDCASE",
  "IFCSLAB",
  "IFCSTAIR", "IFCSTAIRFLIGHT",
  "IFCBEAM", "IFCBEAMSTANDARDCASE",
  "IFCDOOR", "IFCWINDOW",
  "IFCSPACE",
  // Tall furniture (wardrobes, shelving) crosses the cut plane — give it
  // a -CUT companion so high elements show their footprint at cut height.
  "IFCFURNISHINGELEMENT", "IFCFURNITURE", "IFCSYSTEMFURNITUREELEMENT",
]);

const PRESETS = {
  SIADE: {
    label: "CHE-DE, SIA 4006 Architecture",
    defaultColor: "#808080",
    defaultLineweight: 25,
    defaultLayerFn: (cls) => "A-" + cls.replace(/^IFC/, "").slice(0, 4).toUpperCase(),
    perClass: {
      IFCWALL: { layer: "A-WAND", color: "#000000", lineweight: 25 },
      IFCWALLSTANDARDCASE: { layer: "A-WAND", color: "#000000", lineweight: 25 },
      IFCWALLELEMENTEDCASE: { layer: "A-WAND", color: "#000000", lineweight: 25 },
      IFCCURTAINWALL: { layer: "A-AUSSENWAND", color: "#000000", lineweight: 25 },
      IFCDOOR: { layer: "A-TUER", color: "#00FFFF", lineweight: 25 },
      IFCWINDOW: { layer: "A-FENSTER", color: "#00FF00", lineweight: 18 },
      IFCSLAB: { layer: "A-DECKE", color: "#808080", lineweight: 25 },
      IFCROOF: { layer: "A-DECKE", color: "#808080", lineweight: 25 },
      IFCCOLUMN: { layer: "A-STUETZE", color: "#000000", lineweight: 25 },
      IFCBEAM: { layer: "A-BEAM", color: "#808080", lineweight: 25 },
      IFCSTAIR: { layer: "A-TREPPE", color: "#808080", lineweight: 25 },
      IFCSTAIRFLIGHT: { layer: "A-TREPPE", color: "#808080", lineweight: 25 },
      IFCRAILING: { layer: "A-GELAENDER", color: "#808080", lineweight: 18 },
      IFCRAMP: { layer: "A-RAMPE", color: "#808080", lineweight: 25 },
      IFCCOVERING: { layer: "A-DECKE", color: "#808080", lineweight: 18 },
      IFCFURNISHINGELEMENT: { layer: "A-MOEBEL", color: "#808080", lineweight: 18 },
      IFCFURNITURE: { layer: "A-MOEBEL", color: "#808080", lineweight: 18 },
      IFCSANITARYTERMINAL: { layer: "P-SANITAER", color: "#0000FF", lineweight: 18 },
      IFCFLOWTERMINAL: { layer: "P-SANITAER", color: "#0000FF", lineweight: 18 },
      IFCFOOTING: { layer: "S-FUNDAMENTE", color: "#FF00FF", lineweight: 35 },
      IFCMEMBER: { layer: "S-FRAM", color: "#FF8000", lineweight: 25 },
      IFCPLATE: { layer: "S-DECKE", color: "#FF00FF", lineweight: 25 },
      IFCBUILDINGELEMENTPROXY: { layer: "A-DETAIL", color: "#FF8000", lineweight: 18 },
      IFCSPACE: {
        layer: "A-RAUM", color: "#FFFF00", lineweight: 13,
        labelLayer: "A-RAUMSTEMPEL", labelColor: "#FFFF00", labelLineweight: 13,
      },
    },
  },
  AIA: {
    label: "AIA — US Architectural",
    defaultColor: "#808080",
    defaultLineweight: 25,
    defaultLayerFn: (cls) => "A-" + cls.replace(/^IFC/, "").slice(0, 4).toUpperCase(),
    perClass: {
      IFCWALL: { layer: "A-WALL", color: "#FF0000", lineweight: 25 },
      IFCWALLSTANDARDCASE: { layer: "A-WALL", color: "#FF0000", lineweight: 25 },
      IFCWALLELEMENTEDCASE: { layer: "A-WALL", color: "#FF0000", lineweight: 25 },
      IFCCURTAINWALL: { layer: "A-WALL-CWMG", color: "#FF0000", lineweight: 25 },
      IFCDOOR: { layer: "A-DOOR", color: "#00FF00", lineweight: 25 },
      IFCWINDOW: { layer: "A-GLAZ", color: "#00FFFF", lineweight: 18 },
      IFCSLAB: { layer: "A-FLOR", color: "#FFFF00", lineweight: 25 },
      IFCROOF: { layer: "A-ROOF", color: "#FFAA00", lineweight: 25 },
      IFCCOLUMN: { layer: "A-COLS", color: "#FF00FF", lineweight: 25 },
      IFCBEAM: { layer: "A-BEAM", color: "#FF00FF", lineweight: 25 },
      IFCSTAIR: { layer: "A-FLOR-STRS", color: "#FFFF00", lineweight: 25 },
      IFCSTAIRFLIGHT: { layer: "A-FLOR-STRS", color: "#FFFF00", lineweight: 25 },
      IFCRAILING: { layer: "A-FLOR-HRAL", color: "#FFFF00", lineweight: 18 },
      IFCRAMP: { layer: "A-FLOR-RAMP", color: "#FFFF00", lineweight: 25 },
      IFCCOVERING: { layer: "A-FLOR-FNSH", color: "#FFFF00", lineweight: 18 },
      IFCFURNISHINGELEMENT: { layer: "A-FURN", color: "#808080", lineweight: 18 },
      IFCFURNITURE: { layer: "A-FURN", color: "#808080", lineweight: 18 },
      IFCSANITARYTERMINAL: { layer: "P-SANR-FIXT", color: "#0000FF", lineweight: 18 },
      IFCFLOWTERMINAL: { layer: "P-FIXT", color: "#0000FF", lineweight: 18 },
      IFCFOOTING: { layer: "S-FNDN", color: "#FF8000", lineweight: 35 },
      IFCMEMBER: { layer: "S-FRAM", color: "#FF8000", lineweight: 25 },
      IFCPLATE: { layer: "S-FRAM", color: "#FF8000", lineweight: 25 },
      IFCBUILDINGELEMENTPROXY: { layer: "A-DETL", color: "#808080", lineweight: 18 },
      IFCSPACE: {
        layer: "A-AREA", color: "#FF00FF", lineweight: 13,
        labelLayer: "A-AREA-IDEN", labelColor: "#FF00FF", labelLineweight: 13,
      },
    },
  },
  BS1192: {
    label: "BS 1192 — UK simplified",
    defaultColor: "#808080",
    defaultLineweight: 25,
    defaultLayerFn: (cls) => "A-G-" + cls.replace(/^IFC/, "").slice(0, 4).toUpperCase(),
    perClass: {
      IFCWALL: { layer: "A-G-WALL", color: "#FF0000", lineweight: 25 },
      IFCWALLSTANDARDCASE: { layer: "A-G-WALL", color: "#FF0000", lineweight: 25 },
      IFCCURTAINWALL: { layer: "A-G-CWAL", color: "#FF0000", lineweight: 25 },
      IFCDOOR: { layer: "A-G-DOOR", color: "#00FF00", lineweight: 25 },
      IFCWINDOW: { layer: "A-G-WIND", color: "#00FFFF", lineweight: 18 },
      IFCSLAB: { layer: "A-G-FLOR", color: "#FFFF00", lineweight: 25 },
      IFCROOF: { layer: "A-G-ROOF", color: "#FFAA00", lineweight: 25 },
      IFCCOLUMN: { layer: "A-G-COLS", color: "#FF00FF", lineweight: 25 },
      IFCBEAM: { layer: "A-G-BEAM", color: "#FF00FF", lineweight: 25 },
      IFCSTAIR: { layer: "A-G-STRS", color: "#FFFF00", lineweight: 25 },
      IFCSTAIRFLIGHT: { layer: "A-G-STRS", color: "#FFFF00", lineweight: 25 },
      IFCRAILING: { layer: "A-G-RAIL", color: "#FFFF00", lineweight: 18 },
      IFCRAMP: { layer: "A-G-RAMP", color: "#FFFF00", lineweight: 25 },
      IFCCOVERING: { layer: "A-G-FNSH", color: "#FFFF00", lineweight: 18 },
      IFCFURNISHINGELEMENT: { layer: "A-G-FURN", color: "#808080", lineweight: 18 },
      IFCFURNITURE: { layer: "A-G-FURN", color: "#808080", lineweight: 18 },
      IFCFOOTING: { layer: "S-G-FNDN", color: "#FF8000", lineweight: 35 },
      IFCMEMBER: { layer: "S-G-FRAM", color: "#FF8000", lineweight: 25 },
      IFCPLATE: { layer: "S-G-FRAM", color: "#FF8000", lineweight: 25 },
      IFCBUILDINGELEMENTPROXY: { layer: "A-G-MISC", color: "#808080", lineweight: 18 },
      IFCSPACE: {
        layer: "A-G-ROOM", color: "#FF00FF", lineweight: 13,
        labelLayer: "A-G-ROOM-TEXT", labelColor: "#FF00FF", labelLineweight: 13,
      },
    },
  },
  BLANK: {
    label: "Blank — one-to-one",
    defaultColor: "#000000",
    defaultLineweight: 25,
    defaultLayerFn: (cls) => cls,
    perClass: {
      IFCSPACE: {
        layer: "IFCSPACE", color: "#000000", lineweight: 13,
        labelLayer: "IFCSPACE_LABEL", labelColor: "#000000", labelLineweight: 13,
      },
    },
  },
};

// Classes that should never be exported as 3D geometry layers.
// (Spatial containers + admin entities. IFCSPACE is special — kept, drawn as polygon.)
const STEP2_EXCLUDED_CLASSES = new Set([
  "IFCPROJECT", "IFCSITE", "IFCBUILDING", "IFCBUILDINGSTOREY",
  "IFCOPENINGELEMENT",
]);

// Default include-state per class — explicit allowlist. Only these classes
// start checked; everything else starts off (user can enable any class).
const DEFAULT_INCLUDED_CLASSES = new Set([
  "IFCSPACE",
  "IFCSLAB",
  "IFCFURNISHINGELEMENT",
  "IFCFURNITURE",
  "IFCSYSTEMFURNITUREELEMENT",
  "IFCROOF",
  "IFCRAMP",
]);

// Classes whose -CUT companion layer also starts checked. Subset of the
// defaults above; IFCSPACE and IFCSLAB start with projection only.
const DEFAULT_CUT_ON_CLASSES = new Set([
  "IFCWALL",
  "IFCWALLSTANDARDCASE",
  "IFCDOOR",
  "IFCWINDOW",
  "IFCCOLUMN",
  "IFCCOLUMNSTANDARDCASE",
  "IFCSTAIR",
  "IFCSTAIRFLIGHT",
  "IFCCURTAINWALL",
  "IFCRAMP",
  "IFCROOF",
]);

// ─── Step 2 — Class loading + mapping ────────────────────────────────────────
// Discovers every IFC class present in the model (with at least one geometry
// item), then resolves a layer + colour for each via the active preset.
async function loadClassesIfNeeded() {
  if (STATE.classesLoaded && STATE.classes.length) return;

  if (typeof modelRef?.getItemsOfCategories !== "function") {
    throw new Error("model.getItemsOfCategories is unavailable.");
  }

  // Same query the existing classifier panel uses — proven on this engine.
  const items = await modelRef.getItemsOfCategories([/^IFC/i]);

  // Restrict to classes that actually have geometry, except IFCSPACE which we
  // explicitly include even when hidden by the viewer (it's drawn as a polygon).
  let geomIdSet = null;
  if (typeof modelRef.getItemsIdsWithGeometry === "function") {
    try {
      const gids = await modelRef.getItemsIdsWithGeometry();
      geomIdSet = new Set((gids || []).map(Number).filter(Number.isFinite));
    } catch (err) {
      console.warn("[DXF Wizard] geometry-id filter unavailable:", err);
    }
  }

  const rows = [];
  for (const [name, ids] of Object.entries(items || {})) {
    const upper = String(name).toUpperCase();
    if (STEP2_EXCLUDED_CLASSES.has(upper)) continue;

    let arr = (ids || []).map(Number).filter(Number.isFinite);
    if (geomIdSet && upper !== "IFCSPACE") {
      arr = arr.filter((id) => geomIdSet.has(id));
    }
    if (arr.length === 0) continue;
    rows.push({ ifcClass: upper, count: arr.length });
  }

  // IFCSPACE first; everything else alphabetical.
  rows.sort((a, b) => {
    if (a.ifcClass === "IFCSPACE") return -1;
    if (b.ifcClass === "IFCSPACE") return 1;
    return a.ifcClass.localeCompare(b.ifcClass);
  });

  STATE.classes = rows;
  STATE.classesLoaded = true;

  // First-time mapping: apply the active preset.
  if (Object.keys(STATE.mapping).length === 0) {
    applyPreset(STATE.presetName);
  }
}

function applyPreset(name) {
  const preset = PRESETS[name];
  if (!preset) return;
  STATE.presetName = name;
  const next = {};

  for (const { ifcClass } of STATE.classes) {
    const entry = preset.perClass[ifcClass];
    if (ifcClass === "IFCSPACE") {
      next[ifcClass] = {
        layer: entry?.layer ?? "A-AREA",
        color: entry?.color ?? "#FF00FF",
        lineweight: entry?.lineweight ?? preset.defaultLineweight ?? -3,
        labelLayer: entry?.labelLayer ?? (entry?.layer ?? "A-AREA") + "-IDEN",
        labelColor: entry?.labelColor ?? entry?.color ?? "#FF00FF",
        labelLineweight: entry?.labelLineweight ?? entry?.lineweight ?? preset.defaultLineweight ?? -3,
        include: DEFAULT_INCLUDED_CLASSES.has(ifcClass),
      };
    } else {
      next[ifcClass] = {
        layer: entry?.layer ?? preset.defaultLayerFn(ifcClass),
        color: entry?.color ?? preset.defaultColor,
        lineweight: entry?.lineweight ?? preset.defaultLineweight ?? -3,
        include: DEFAULT_INCLUDED_CLASSES.has(ifcClass),
      };
    }
  }
  STATE.mapping = next;
}

// Builds the auto-derived cut-layer entry for a splittable class.
// Lineweight doubles (capped at 100 = 1 mm). Layer name gets "-CUT" suffix.
function deriveCutLayerEntry(mainEntry) {
  const baseLw = (typeof mainEntry.lineweight === "number" && mainEntry.lineweight > 0)
    ? mainEntry.lineweight
    : 25;
  // Snap doubled value to the nearest defined LINEWEIGHTS step.
  const target = Math.min(100, baseLw * 2);
  const snapped = LINEWEIGHTS
    .filter((lw) => lw.v > 0)
    .reduce((best, lw) => Math.abs(lw.v - target) < Math.abs(best - target) ? lw.v : best, 25);
  return {
    layer: (mainEntry.layer || "").trim() + "-CUT",
    color: mainEntry.color,
    lineweight: snapped,
  };
}

// ─── Color palette ───────────────────────────────────────────────────────────
// Predefined CAD palette. The per-row DISPLAY stays the small color chip
// (same footprint as the old <input type="color">). Clicking the chip opens
// a swatch-grid popover — same pattern as the classifier/settings swatch
// picker in main.js — instead of the native color dialog.
const COLOR_PALETTE = [
  { label: "#FF0000 RED", value: "#FF0000" },
  { label: "#FFFF00 YELLOW", value: "#FFFF00" },
  { label: "#00FF00 GREEN", value: "#00FF00" },
  { label: "#00FFFF CIAN", value: "#00FFFF" },
  { label: "#0000FF BLUE", value: "#0000FF" },
  { label: "#FF00FF MAGENTA", value: "#FF00FF" },
  { label: "#FFFFFF WHITE", value: "#FFFFFF" },
  { label: "#94a3b8", value: "#94A3B8" },
  { label: "#fecaca", value: "#FECACA" },
  { label: "#fca5a5", value: "#FCA5A5" },
  { label: "#fde68a", value: "#FDE68A" },
  { label: "#fcd34d", value: "#FCD34D" },
  { label: "#d9f99d", value: "#D9F99D" },
  { label: "#bef264", value: "#BEF264" },
  { label: "#a7f3d0", value: "#A7F3D0" },
  { label: "#6ee7b7", value: "#6EE7B7" },
  { label: "#a5f3fc", value: "#A5F3FC" },
  { label: "#67e8f9", value: "#67E8F9" },
  { label: "#bfdbfe", value: "#BFDBFE" },
  { label: "#93c5fd", value: "#93C5FD" },
  { label: "#ddd6fe", value: "#DDD6FE" },
  { label: "#c4b5fd", value: "#C4B5FD" },
  { label: "#e4e4e7", value: "#e4e4e7" },
  { label: "#a1a1aa", value: "#a1a1aa" },
  { label: "#52525b", value: "#52525b" },
  { label: "#27272a", value: "#27272a" },
];

// Per-row chip — visually identical to the old color input swatch.
function renderColorChip(current, dataAttr) {
  const cur = (current || "#000000").toUpperCase();
  return `<button type="button" class="dxf-color-chip" ${dataAttr}
                  data-current="${escape(cur)}"
                  style="background:${escape(cur)}"
                  title="${escape(cur)} — click to pick"></button>`;
}

// Single shared popover, created lazily, repositioned per chip.
let _palettePop = null;
let _paletteCleanup = null;

function closeColorPalette() {
  if (_paletteCleanup) { _paletteCleanup(); _paletteCleanup = null; }
  if (_palettePop) _palettePop.style.display = "none";
}

function openColorPalette(anchor, current, onPick) {
  closeColorPalette();

  if (!_palettePop) {
    _palettePop = document.createElement("div");
    _palettePop.className = "dxf-color-palette-pop";
    document.body.appendChild(_palettePop);
  }

  const cur = (current || "").toUpperCase();
  _palettePop.innerHTML = COLOR_PALETTE.map((c) => `
    <button type="button" class="dxf-swatch ${c.value === cur ? "selected" : ""}"
            data-value="${escape(c.value)}"
            title="${escape(c.label)}"
            style="background:${escape(c.value)}"></button>
  `).join("");

  // Position below the chip; flip above when near the viewport bottom.
  const r = anchor.getBoundingClientRect();
  _palettePop.style.display = "grid";
  const popH = 132;   // ~4 rows of 28px + padding
  const top = (r.bottom + popH > window.innerHeight) ? r.top - popH - 4 : r.bottom + 4;
  _palettePop.style.top = Math.max(4, top) + "px";
  _palettePop.style.left = Math.max(4, Math.min(r.left, window.innerWidth - 196)) + "px";

  const onSwatch = (e) => {
    const btn = e.target.closest(".dxf-swatch");
    if (!btn) return;
    e.stopPropagation();
    closeColorPalette();
    onPick(btn.dataset.value);
  };
  const onOutside = (e) => {
    if (_palettePop.contains(e.target) || e.target === anchor) return;
    closeColorPalette();
  };
  const onKey = (e) => { if (e.key === "Escape") closeColorPalette(); };

  _palettePop.addEventListener("click", onSwatch);
  // Defer so the opening click doesn't immediately close it.
  setTimeout(() => {
    document.addEventListener("mousedown", onOutside, true);
    document.addEventListener("keydown", onKey, true);
  }, 0);

  _paletteCleanup = () => {
    _palettePop.removeEventListener("click", onSwatch);
    document.removeEventListener("mousedown", onOutside, true);
    document.removeEventListener("keydown", onKey, true);
  };
}

// Wires one chip: click → palette popover → write color back + repaint chip.
function bindColorSelect(rootEl, dataAttr, onPick) {
  const chip = rootEl.querySelector(`[${dataAttr}]`);
  if (!chip) return;
  chip.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    openColorPalette(chip, chip.dataset.current, (v) => {
      chip.dataset.current = v;
      chip.style.background = v;
      chip.title = v + " — click to pick";
      onPick(v);
    });
  });
}

// Returns STATE.mapping[cls].cut, creating it on first access for splittable
// classes. The cut entry is independent — user can toggle it off even if the
// projection is on, and vice versa.
function ensureCutEntry(cls) {
  const m = STATE.mapping[cls];
  if (!m) return null;
  if (!SPLITTABLE_CUT_CLASSES.has(cls)) return null;
  if (!m.cut) m.cut = { include: DEFAULT_CUT_ON_CLASSES.has(cls), ...deriveCutLayerEntry(m) };
  // Refresh derived fields if user edited the parent layer name/color.
  if (m.cut._followsParent !== false) {
    const derived = deriveCutLayerEntry(m);
    m.cut.layer = derived.layer;
    m.cut.color = derived.color;
    if (typeof m.cut.lineweight !== "number") m.cut.lineweight = derived.lineweight;
  }
  return m.cut;
}

// Build a downloadable JSON object representing the current mapping.
function buildMappingJson() {
  const out = {
    name: STATE.presetName === "CUSTOM" ? "Custom mapping" : PRESETS[STATE.presetName]?.label,
    version: 2,                                 // bumped for cut field
    generatedAt: new Date().toISOString(),
    cutSplitEnabled: STATE.cutSplitEnabled,
    mappings: {},
  };
  for (const cls of Object.keys(STATE.mapping).sort()) {
    const m = STATE.mapping[cls];
    const entry = {
      include: m.include,
      layer: m.layer,
      color: m.color,
      lineweight: m.lineweight,
    };
    if (cls === "IFCSPACE") {
      entry.labelLayer = m.labelLayer;
      entry.labelColor = m.labelColor;
      entry.labelLineweight = m.labelLineweight;
    }
    if (SPLITTABLE_CUT_CLASSES.has(cls)) {
      const cut = ensureCutEntry(cls);            // seeds default if absent
      if (cut) {
        entry.cut = {
          include: cut.include !== false,
          layer: cut.layer,
          color: cut.color,
          lineweight: cut.lineweight,
        };
      }
    }
    out.mappings[cls] = entry;
  }
  return out;
}

// Apply a user-loaded JSON onto the current STATE.mapping. Validates loosely:
// missing classes keep their current entry; unknown extra classes are ignored.
function applyMappingJson(json) {
  if (!json || typeof json !== "object" || !json.mappings) {
    throw new Error(tt("dxfInvalidMapping", "Invalid mapping file (no `mappings` field)."));
  }
  if (typeof json.cutSplitEnabled === "boolean") {
    STATE.cutSplitEnabled = json.cutSplitEnabled;
  }
  let touched = 0;
  for (const cls of Object.keys(STATE.mapping)) {
    const incoming = json.mappings[cls];
    if (!incoming) continue;
    const next = { ...STATE.mapping[cls] };
    if (typeof incoming.layer === "string" && incoming.layer.trim()) next.layer = incoming.layer.trim();
    if (typeof incoming.color === "string" && /^#[0-9a-f]{6}$/i.test(incoming.color)) next.color = incoming.color;
    if (typeof incoming.include === "boolean") next.include = incoming.include;
    if (typeof incoming.lineweight === "number") next.lineweight = incoming.lineweight;
    if (cls === "IFCSPACE") {
      if (typeof incoming.labelLayer === "string" && incoming.labelLayer.trim()) next.labelLayer = incoming.labelLayer.trim();
      if (typeof incoming.labelColor === "string" && /^#[0-9a-f]{6}$/i.test(incoming.labelColor)) next.labelColor = incoming.labelColor;
      if (typeof incoming.labelLineweight === "number") next.labelLineweight = incoming.labelLineweight;
    }
    // ─── cut sub-mapping ───────────────────────────────────────
    if (SPLITTABLE_CUT_CLASSES.has(cls) && incoming.cut && typeof incoming.cut === "object") {
      next.cut = next.cut || {};
      next.cut._followsParent = false;            // explicit values from JSON override auto-derive
      if (typeof incoming.cut.include === "boolean") next.cut.include = incoming.cut.include;
      if (typeof incoming.cut.layer === "string" && incoming.cut.layer.trim()) next.cut.layer = incoming.cut.layer.trim();
      if (typeof incoming.cut.color === "string" && /^#[0-9a-f]{6}$/i.test(incoming.cut.color)) next.cut.color = incoming.cut.color;
      if (typeof incoming.cut.lineweight === "number") next.cut.lineweight = incoming.cut.lineweight;
    }
    STATE.mapping[cls] = next;
    touched++;
  }
  STATE.presetName = "CUSTOM";
  return touched;
}

function triggerJsonDownload(filename, obj) {
  const blob = new Blob([JSON.stringify(obj, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function openJsonFilePicker(onParsed) {
  const inp = document.createElement("input");
  inp.type = "file";
  inp.accept = ".json,application/json";
  inp.style.display = "none";
  inp.addEventListener("change", () => {
    const f = inp.files?.[0];
    if (!f) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(reader.result);
        onParsed(parsed);
      } catch (err) {
        alert(tt("dxfJsonParseFailed", "Couldn't parse JSON: {msg}", { msg: err?.message || String(err) }));
      } finally {
        inp.remove();
      }
    };
    reader.readAsText(f);
  });
  document.body.appendChild(inp);
  inp.click();
}

function extractElevation(props) {
  if (!props) return null;
  const raw = props.Elevation ?? props.elevation;
  return unwrapNumber(raw);
}

function unwrapNumber(v) {
  if (v == null) return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  if (typeof v === "object") {
    // IFC value objects: { value, type } or { Value }
    return unwrapNumber(v.value ?? v.Value ?? v.NominalValue ?? null);
  }
  return null;
}

// ─── DOM mounting ────────────────────────────────────────────────────────────
function mountHost() {
  if (host) {
    host.classList.remove("closed");
    return;
  }
  injectStyles();
  host = document.createElement("div");
  host.id = "dxf-wizard";
  host.className = "dxf-wizard";
  host.innerHTML = `
    <div class="dxf-wizard-card" role="dialog" aria-modal="true" aria-labelledby="dxf-wiz-title">
      <div class="dxf-wizard-header">
        <div id="dxf-wiz-title" class="dxf-wizard-title">
          <span data-dxf-title></span>
        </div>
        <button type="button" class="dxf-wizard-close" data-close aria-label="Close" data-i18n-aria="dxfClose">&times;</button>
      </div>
      <div class="dxf-wizard-stepper" data-stepper></div>
      <div class="dxf-wizard-body" data-body></div>
      <div class="dxf-wizard-footer">
        <button type="button" class="dxf-btn dxf-btn-ghost" data-cancel data-i18n="btnCancel">Cancel</button>
        <div class="dxf-wizard-nav">
          <button type="button" class="dxf-btn dxf-btn-secondary" data-back disabled>← <span data-i18n="dxfBack">Back</span></button>
          <button type="button" class="dxf-btn dxf-btn-primary" data-next>Next →</button>
        </div>
      </div>
    </div>
  `;
  document.body.appendChild(host);

  host.querySelector("[data-close]").addEventListener("click", closeDxfWizard);
  host.querySelector("[data-cancel]").addEventListener("click", closeDxfWizard);
  host.querySelector("[data-next]").addEventListener("click", onNext);
  host.querySelector("[data-back]").addEventListener("click", onBack);

  // The wizard closes ONLY with its close button, Cancel or the success
  // screen's close: a click beside it or Esc used to drop an unfinished export.
}

// ─── Render dispatch ─────────────────────────────────────────────────────────
// header + footer text (the chrome is built once, the body per step)
function applyChromeText() {
  if (!host) return;
  const title = host.querySelector("[data-dxf-title]");
  if (title) title.textContent = tt("dxfTitle", "Export DXF — Step {n} of {total}", { n: STATE.step, total: STEP_LABELS.length });
  if (typeof window !== "undefined" && typeof window.applyI18n === "function") window.applyI18n(host.querySelector(".dxf-wizard-card"));
}

function render() {
  if (!host) return;
  applyChromeText();
  host.querySelector("[data-stepper]").innerHTML = renderStepper();

  if (STATE.step === 1) renderStep1();
  else if (STATE.step === 2) renderStep2Entry();
  else if (STATE.step === 3) renderStep3Entry();
  else if (STATE.step === 4) renderStep4Entry();
  else if (STATE.step === 5) renderStep5();
  else renderStub();

  refreshNav();
}

function renderStepper() {
  const parts = [];
  for (let i = 0; i < STEP_LABELS.length; i++) {
    const n = i + 1;
    const cls =
      n === STATE.step ? "active" : n < STATE.step ? "done" : "pending";
    parts.push(
      `<div class="dxf-step ${cls}"><span class="dxf-step-num">${n}</span><span class="dxf-step-label">${escape(stepLabel(i))}</span></div>`
    );
  }
  return parts.join('<div class="dxf-step-sep"></div>');
}

function showLoading(msg) {
  if (!host) return;
  host.querySelector("[data-body]").innerHTML =
    `<div class="dxf-empty">${escape(msg)}</div>`;
}

function renderError(msg) {
  host.querySelector("[data-body]").innerHTML =
    `<div class="dxf-empty dxf-error">${escape(msg)}</div>`;
}

function renderStub() {
  host.querySelector("[data-body]").innerHTML = `
    <div class="dxf-section-title">${escape(stepLabel(STATE.step - 1))}</div>
    <div class="dxf-tip">${tt("dxfStub", "This step isn't wired in yet. The Step 1 selection is preserved in <code>window.__dxfWizardResult</code>.")}</div>
  `;
}

// ─── Step 1 — Orientation, Floors & Facades ──────────────────────────────────
function renderStep1() {
  const body = host.querySelector("[data-body]");
  const { storeys, globalCut } = STATE;

  if (!storeys.length) {
    body.innerHTML = `<div class="dxf-empty">${escape(tt("dxfNoStoreys", "No storeys detected in this model."))}</div>`;
    return;
  }

  const sel = storeys.filter((s) => s.selected).length;
  const allOn = sel === storeys.length;
  const facSel = STATE.facades.filter((f) => f.selected).length;
  const facSelAll = facSel === STATE.facades.length;
  const facMap = new Map(STATE.facades.map((f) => [f.key, f]));
  const o = STATE.orientation;

  body.innerHTML = `
    <div class="dxf-load-config" style="display:flex; gap:10px; align-items:center; margin-bottom:14px; padding:10px 12px; background:var(--export-subtle, #f8fafc); border:1px dashed var(--export-control-border, #cbd5e1); border-radius:6px;">
      <i data-lucide="upload" style="width:18px; height:18px; color:var(--export-secondary, #475569);"></i>
      <span style="flex:1; font-size:12px; color:var(--export-secondary, #475569);">
        ${escape(tt("dxfSavedConfigQ", "Have a saved configuration from a previous export?"))}
      </span>
      <button type="button" class="dxf-btn dxf-btn-secondary dxf-btn-sm" data-load-config>
        ${escape(tt("dxfLoadConfig", "Load config & export"))}
      </button>
      <input type="file" data-load-config-file accept=".json,application/json" style="display:none;" />
    </div>

    ${STATE.modelChoices.length > 1 ? `
    <div class="dxf-section">
      <div class="dxf-section-title">${escape(tt("dxfModel", "Model"))}</div>
      <div class="dxf-section-hint">${escape(tt("dxfModelHint", "Storeys, layers and rooms are read from this model. Disciplines come from the loader queue / classifier. Re-run the wizard per model to export several buildings."))}</div>
      <select data-model-select style="width:100%; margin:4px 0 10px; padding:6px 8px; font-size:12px; border:1px solid var(--export-control-border, #cbd5e1); border-radius:6px; background:var(--export-surface, #fff);">
        ${STATE.modelChoices.map((m) =>
    `<option value="${escape(m.id)}"${m.id === STATE.modelId ? " selected" : ""}>${escape((m.tag ? "[" + m.tag + "] " : "") + m.fileName)}</option>`,
  ).join("")}
      </select>
    </div>` : ""}

    <div class="dxf-section">
      <div class="dxf-section-title">${escape(tt("dxfOrientation", "Orientation"))}</div>
      <div class="dxf-section-hint">${escape(tt("dxfOrientationHint", "Pick the north façade face to align plans and façade directions. Optional — defaults to world axes."))}</div>
    </div>
    <div class="dxf-orient-row" style="display:flex; gap:8px; align-items:center; flex-wrap:wrap; margin-bottom:6px;">
      <button type="button" class="dxf-btn dxf-btn-secondary dxf-btn-sm" data-pick-north>
        <i data-lucide="crosshair" style="width:14px;height:14px;vertical-align:-2px;"></i> ${escape(tt("dxfPickNorth", "Pick north façade face"))}
      </button>
      <span data-north-readout class="dxf-muted" style="font-size:12px;">${escape(northReadout())}</span>
    </div>

    <div class="dxf-collapse-head" data-floors-toggle style="display:flex; align-items:center; gap:8px; cursor:pointer; padding:8px 0; border-top:1px solid var(--export-border, #e2e8f0); margin-top:8px;">
      <i data-lucide="${STATE.floorsOpen ? "chevron-down" : "chevron-right"}" style="width:16px;height:16px;"></i>
      <strong style="flex:1;">${escape(tt("dxfFloors", "Floors (plans)"))}</strong>
      <span class="dxf-muted" data-counter style="font-size:12px;">${escape(tt("dxfNofM", "{n} of {total}", { n: sel, total: storeys.length }))}</span>
    </div>
    ${STATE.floorsOpen ? `
      <div class="dxf-storey-tools" style="justify-content:space-between; padding:0 8px;">
        <label class="dxf-check">
          <input type="checkbox" data-toggle-all ${allOn ? "checked" : ""} />
          <span>${escape(tt("dxfSelectAll", "Select all"))}</span>
        </label>
        <label class="dxf-check" style="gap:8px;">
          <span class="dxf-format-label" style="margin:0;">${escape(tt("dxfPlanOrientation", "Plan orientation"))}</span>
          <select data-plan-mode>
            <option value="original" ${o.planMode === "original" ? "selected" : ""}>${escape(tt("dxfOrigOrientation", "Original IFC orientation"))}</option>
            <option value="north-up" ${o.planMode === "north-up" ? "selected" : ""}>${escape(tt("dxfNorthUp", "North aligned to top"))}</option>
          </select>
        </label>
      </div>
      <div class="dxf-storey-list">
        <div class="dxf-storey-row dxf-storey-head">
          <div></div><div>${escape(tt("dxfStorey", "Storey"))}</div><div>${escape(tt("dxfElevation", "Elevation"))}</div><div>${escape(tt("dxfCutHeight", "Cut height (above floor)"))}</div>
        </div>
        ${storeys.map((s) => renderStoreyRow(s, globalCut.enabled)).join("")}
      </div>
      <div class="dxf-section dxf-section-divider">
        <label class="dxf-check dxf-global-toggle">
          <input type="checkbox" data-global-toggle ${globalCut.enabled ? "checked" : ""} />
          <span><strong>${escape(tt("dxfSameCut", "Apply the same cut height to every selected floor"))}</strong></span>
        </label>
        <div class="dxf-global-cut ${globalCut.enabled ? "" : "dxf-disabled"}">
          <input type="number" data-global-cut-value value="${globalCut.mm}"
                 min="${MIN_CUT_MM}" max="${MAX_CUT_MM}" step="50" ${globalCut.enabled ? "" : "disabled"} />
          <span class="dxf-unit">${escape(tt("dxfMmAboveFloor", "mm above floor"))}</span>
        </div>
      </div>
    ` : ""}

    <div class="dxf-collapse-head" data-facades-toggle style="display:flex; align-items:center; gap:8px; cursor:pointer; padding:8px 0; border-top:1px solid var(--export-border, #e2e8f0);">
      <i data-lucide="${STATE.facadesOpen ? "chevron-down" : "chevron-right"}" style="width:16px;height:16px;"></i>
      <strong style="flex:1;">${escape(tt("dxfFacades", "Facades (elevations)"))}</strong>
      <span class="dxf-muted" data-facade-count style="font-size:12px;">${escape(tt("dxfNSelected", "{n} selected", { n: facSel }))}</span>
    </div>
    ${STATE.facadesOpen ? `
      <div class="dxf-section-hint" style="margin-bottom:6px;">${tt("dxfFacadesHint", "Each selected façade exports one elevation DXF along its direction. Laid out as a compass; names are editable and used as <code>{facade}</code> in the filename.")}</div>
      <label class="dxf-check" style="margin-bottom:8px;">
        <input type="checkbox" data-facade-toggle-all ${facSelAll ? "checked" : ""} />
        <span>${escape(tt("dxfSelectAllFacades", "Select all façades"))}</span>
      </label>
      <div class="dxf-facade-grid" style="display:grid; grid-template-columns:repeat(3,1fr); gap:8px; max-width:440px;">
        ${["NW", "N", "NE", "W", null, "E", "SW", "S", "SE"].map((key) => {
    if (!key) {
      return `<div style="display:flex; align-items:center; justify-content:center; color:var(--export-muted, #cbd5e1);"><i data-lucide="compass" style="width:20px;height:20px;"></i></div>`;
    }
    const f = facMap.get(key);
    return `
            <div class="dxf-facade-cell" data-facade-key="${f.key}" style="border:1px solid ${f.selected ? "#3b82f6" : "var(--export-border, #e2e8f0)"}; border-radius:6px; padding:6px; text-align:center; background:${f.selected ? "var(--export-selection, #eff6ff)" : "var(--export-surface, #fff)"};">
              <label class="dxf-check" style="justify-content:center; gap:6px;">
                <input type="checkbox" data-facade-sel ${f.selected ? "checked" : ""} />
                <span class="dxf-mono" style="color:var(--export-muted, #64748b);">${escape(f.label)}</span>
              </label>
              <input type="text" data-facade-name value="${escape(f.name)}" placeholder="${escape(f.label)}" style="width:100%; margin-top:4px; font-size:11px; box-sizing:border-box;" />
            </div>
          `;
  }).join("")}
      </div>
    ` : ""}
  `;

  wireStep1();
  window.lucide?.createIcons();
}

// Human-readable orientation readout for the Step 1 button.
function northReadout() {
  const o = STATE.orientation;
  if (o.source === "face") {
    const deg = (Math.atan2(-o.north.z, o.north.x) * 180) / Math.PI;
    return tt("dxfNorthPicked", "Picked face · north at {deg}°", { deg: deg.toFixed(1) });
  }
  return tt("dxfNorthDefault", "Default (world −Z)");
}

// Asks the host viewer for a north face. Hides the modal so the canvas is
// clickable; the result returns via the "dxf-rotation-result" event with a raw
// horizontal normal { north: { x, z } }.
function requestNorth() {
  const onResult = (e) => {
    document.removeEventListener("dxf-rotation-result", onResult);
    host?.classList.remove("closed");
    const n = e.detail?.north;
    if (n && Number.isFinite(n.x) && Number.isFinite(n.z) && (n.x || n.z)) {
      STATE.orientation.north = { x: n.x, z: n.z };
      STATE.orientation.source = "face";
    }
    render();
  };
  document.addEventListener("dxf-rotation-result", onResult);
  host?.classList.add("closed");
  document.dispatchEvent(new CustomEvent("dxf-wizard-request-rotation", { detail: { mode: "north" } }));
}

function renderStoreyRow(s, globalEnabled) {
  return `
    <div class="dxf-storey-row" data-sid="${s.id}">
      <label class="dxf-check">
        <input type="checkbox" data-sel ${s.selected ? "checked" : ""} />
      </label>
      <div class="dxf-storey-name" title="${escape(s.name)}">${escape(s.name)}</div>
      <div class="dxf-storey-elev">${formatElev(s.elevation)}</div>
      <div class="dxf-storey-cut">
        <input type="number"
               data-cut
               value="${s.cutHeightMm}"
               min="${MIN_CUT_MM}" max="${MAX_CUT_MM}" step="50"
               ${globalEnabled ? "disabled" : ""} />
        <span class="dxf-unit">mm</span>
      </div>
    </div>
  `;
}

function wireStep1() {
  const body = host.querySelector("[data-body]");

  body.querySelector("[data-model-select]")?.addEventListener("change", async (e) => {
    const id = e.target.value;
    const raw = window.__cooModels?.raw?.(id);
    if (!raw?.model) {
      console.warn("[DXF Wizard] model not found in registry:", id);
      return;
    }
    STATE.modelId = id;
    modelRef = raw.model;
    lastModelRef = modelRef;
    resetModelScopedState();
    showLoading(tt("dxfReadingStoreys", "Reading storeys…"));
    try {
      await loadStoreys();
      render();
    } catch (err) {
      console.error("[DXF Wizard] model switch failed:", err);
      renderError(err?.message || String(err));
    }
  });

  // Orientation
  body.querySelector("[data-pick-north]")?.addEventListener("click", () => requestNorth());
  body.querySelector("[data-plan-mode]")?.addEventListener("change", (e) => {
    STATE.orientation.planMode = e.target.value;
  });

  // Collapsible section headers
  body.querySelector("[data-floors-toggle]")?.addEventListener("click", () => {
    STATE.floorsOpen = !STATE.floorsOpen;
    renderStep1();
    refreshNav();
  });
  body.querySelector("[data-facades-toggle]")?.addEventListener("click", () => {
    STATE.facadesOpen = !STATE.facadesOpen;
    renderStep1();
    refreshNav();
  });

  // Façade rows
  body.querySelector("[data-facade-toggle-all]")?.addEventListener("change", (e) => {
    const on = e.target.checked;
    STATE.facades.forEach((f) => (f.selected = on));
    renderStep1();
    refreshNav();
  });
  body.querySelectorAll("[data-facade-key]").forEach((row) => {
    const fac = STATE.facades.find((f) => f.key === row.dataset.facadeKey);
    if (!fac) return;
    row.querySelector("[data-facade-sel]")?.addEventListener("change", (e) => {
      fac.selected = e.target.checked;
      const badge = body.querySelector("[data-facade-count]");
      if (badge) badge.textContent = tt("dxfNSelected", "{n} selected", { n: STATE.facades.filter((f) => f.selected).length });
      refreshNav();
    });
    row.querySelector("[data-facade-name]")?.addEventListener("input", (e) => {
      fac.name = e.target.value;
    });
  });

  body.querySelector("[data-toggle-all]")?.addEventListener("change", (e) => {
    const checked = e.target.checked;
    STATE.storeys.forEach((s) => (s.selected = checked));
    renderStep1();
    refreshNav();
  });

  body.querySelectorAll("[data-sid]").forEach((row) => {
    const sid = Number(row.dataset.sid);
    const storey = STATE.storeys.find((s) => s.id === sid);
    if (!storey) return;

    row.querySelector("[data-sel]")?.addEventListener("change", (e) => {
      storey.selected = e.target.checked;
      updateCounter();
      refreshNav();
    });

    row.querySelector("[data-cut]")?.addEventListener("input", (e) => {
      const v = clampInt(e.target.value, MIN_CUT_MM, MAX_CUT_MM);
      storey.cutHeightMm = v;
      // Don't echo to input — user is typing. Echo only on blur if you want.
    });
  });

  body.querySelector("[data-global-toggle]")?.addEventListener("change", (e) => {
    STATE.globalCut.enabled = e.target.checked;
    if (STATE.globalCut.enabled) {
      // Sync all storeys to the global value when enabling.
      STATE.storeys.forEach((s) => (s.cutHeightMm = STATE.globalCut.mm));
    }
    renderStep1();
    refreshNav();
  });

  body.querySelector("[data-global-cut-value]")?.addEventListener("input", (e) => {
    const v = clampInt(e.target.value, MIN_CUT_MM, MAX_CUT_MM);
    STATE.globalCut.mm = v;
    if (STATE.globalCut.enabled) {
      STATE.storeys.forEach((s) => (s.cutHeightMm = v));
      body.querySelectorAll("[data-cut]").forEach((inp) => (inp.value = String(v)));
    }
  });

  // Load saved config and trigger export, skipping the wizard.
  body.querySelector("[data-load-config]")?.addEventListener("click", () => {
    body.querySelector("[data-load-config-file]")?.click();
  });
  body.querySelector("[data-load-config-file]")?.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const config = JSON.parse(await file.text());
      console.log("[DXF Replay] loaded config:", config);

      // Seed STATE so the Step 5 progress view can render the storey list
      // from the loaded config (it reads STATE.storeys.filter(s => s.selected)).
      if (Array.isArray(config.step1)) {
        STATE.storeys = config.step1.map((s) => ({
          id: s.id,
          name: s.name,
          elevation: s.elevationMeters,
          cutHeightMm: s.cutHeightMm,
          selected: true,
        }));
      }
      if (config.orientation) {
        STATE.orientation = {
          north: { x: config.orientation.north?.x ?? 0, z: config.orientation.north?.z ?? -1 },
          source: config.orientation.source || "world",
          planMode: config.orientation.planMode || "original",
        };
      }
      if (Array.isArray(config.facades)) {
        const picked = new Map(config.facades.map((f) => [f.key, f]));
        STATE.facades.forEach((f) => {
          const m = picked.get(f.key);
          f.selected = !!m;
          if (m?.name) f.name = m.name;
        });
      }

      // Jump straight to Step 5 success view.
      STATE.step = STEP_LABELS.length;            // 5 (last step)
      STATE.exportTriggered = true;
      render();                                   // mounts the progress UI + listeners
      refreshNav();

      // Fire the export AFTER the listeners are in the DOM.
      document.dispatchEvent(new CustomEvent("dxf-wizard-export", { detail: config }));
    } catch (err) {
      console.error("[DXF Replay] failed to load JSON:", err);
      alert(tt("dxfLoadConfigFailed", "Failed to load configuration: {msg}", { msg: err.message || err }));
    }
  });
}

function updateCounter() {
  const counter = host.querySelector("[data-counter]");
  if (!counter) return;
  const sel = STATE.storeys.filter((s) => s.selected).length;
  counter.textContent = tt("dxfNofM", "{n} of {total}", { n: sel, total: STATE.storeys.length });
  const all = host.querySelector("[data-toggle-all]");
  if (all) all.checked = sel === STATE.storeys.length;
}

// ─── Step 2 — Layer mapping ──────────────────────────────────────────────────
async function renderStep2Entry() {
  showLoading(tt("dxfReadingClasses", "Reading IFC classes…"));
  try {
    await loadClassesIfNeeded();
    renderStep2();
  } catch (err) {
    console.error("[DXF Wizard] class load failed:", err);
    renderError(err?.message || String(err));
  }
  refreshNav();
}

function renderStep2() {
  closeColorPalette();   // re-render replaces the chips — drop any open popover
  const body = host.querySelector("[data-body]");
  if (!STATE.classes.length) {
    body.innerHTML = `<div class="dxf-empty">${escape(tt("dxfNoClasses", "No IFC classes found in this model."))}</div>`;
    return;
  }

  const space = STATE.classes.find((c) => c.ifcClass === "IFCSPACE");
  const others = STATE.classes.filter((c) => c.ifcClass !== "IFCSPACE");
  const included = STATE.classes.filter((c) => STATE.mapping[c.ifcClass]?.include).length;

  body.innerHTML = `
    <div class="dxf-section">
      <div class="dxf-section-title">${escape(tt("dxfLayerMapping", "Layer mapping"))}</div>
      <div class="dxf-section-hint">
        ${escape(tt("dxfLayerMappingHint", "Each IFC class becomes a CAD layer. Edit names + colours, or load a mapping from JSON."))}
      </div>
    </div>

    <div class="dxf-preset-bar">
      <label class="dxf-preset-label">
        ${escape(tt("dxfPreset", "Preset"))}
        <select data-preset>
          ${Object.entries(PRESETS).map(([k, p]) => `
            <option value="${k}" ${STATE.presetName === k ? "selected" : ""}>${escape(p.label)}</option>
          `).join("")}
          <option value="CUSTOM" ${STATE.presetName === "CUSTOM" ? "selected" : ""}>${escape(tt("dxfCustomEdited", "Custom (edited)"))}</option>
        </select>
      </label>
      <div class="dxf-preset-actions">
        <button type="button" class="dxf-btn dxf-btn-secondary dxf-btn-sm" data-load-json>${escape(tt("dxfLoadJson", "Load JSON…"))}</button>
        <button type="button" class="dxf-btn dxf-btn-secondary dxf-btn-sm" data-save-json>${escape(tt("dxfSaveJson", "Save JSON"))}</button>
        <button type="button" class="dxf-btn dxf-btn-ghost dxf-btn-sm" data-template>${escape(tt("dxfTemplate", "Template"))}</button>
      </div>
    </div>

    ${space ? renderSpaceRow(space) : ""}

    <div class="dxf-section dxf-section-divider">
      <div class="dxf-section-title">${escape(tt("dxfClassesAsLayers", "IFC classes as CAD Layers"))}</div>
      <div class="dxf-section-hint" data-classcount>
        ${escape(tt("dxfClassesIncluded", "{n} of {total} class(es) included", { n: included, total: STATE.classes.length }))}
      </div>
    </div>
    <div class="dxf-lines-row" style="display:flex; gap:24px; flex-wrap:wrap; margin-bottom:8px;">
      <label class="dxf-check dxf-checkbox-row" style="flex:1; min-width:240px;">
        <input type="checkbox" data-toggle-all-layers ${STATE.classes.length > 0 &&
      STATE.classes.every((c) => STATE.mapping[c.ifcClass]?.include)
      ? "checked"
      : ""
    } />
        <span><strong>${escape(tt("dxfToggleLayers", "Toggle all layers"))}</strong></span>
      </label>
      <label class="dxf-check dxf-checkbox-row" style="flex:1; min-width:240px;">
        <input type="checkbox" data-toggle-all-cuts ${(() => {
      const splittable = STATE.classes.filter((c) => SPLITTABLE_CUT_CLASSES.has(c.ifcClass));
      return splittable.length > 0 &&
        splittable.every((c) => ensureCutEntry(c.ifcClass)?.include !== false)
        ? "checked" : "";
    })()} ${STATE.cutSplitEnabled ? "" : "disabled"} />
        <span><strong>${escape(tt("dxfToggleCuts", "Toggle all CUT layers"))}</strong></span>
      </label>
    </div>

    <!-- Cut-split toggle hidden: cut layers are a core feature now, governed
         per class by the CUT rows. The state stays wired for back-compat. -->
    <div class="dxf-lines-row" style="display:none;">
      <label class="dxf-check dxf-checkbox-row" style="flex:1; min-width:240px;">
        <input type="checkbox" data-cut-split ${STATE.cutSplitEnabled ? "checked" : ""} />
        <span><strong>Split cut elements onto a separate layer</strong></span>
      </label>
    </div>
    
    <div class="dxf-class-list">
      <div class="dxf-class-row dxf-class-head">
        <div></div>
        <div>${escape(tt("dxfColClass", "IFC class"))}</div>
        <div>${escape(tt("dxfColItems", "Items"))}</div>
        <div>${escape(tt("dxfColLayer", "Layer name"))}</div>
        <div>${escape(tt("dxfColColor", "Color"))}</div>
        <div>${escape(tt("dxfColWeight", "Weight"))}</div>
      </div>
      ${others.map(renderClassRowWithCut).join("")}
    </div>

    <div class="dxf-tip hidden">
      <strong>Note</strong>: unchecked classes are NOT silently dropped: they export to DXF layer
      <code>0</code> (the universal default), preserving the geometry in case you need it later.
      Step 5 lists exactly which classes will land on layer <code>0</code>.
    </div>
  `;
  wireStep2();
}

function renderSpaceRow(c) {
  const m = STATE.mapping[c.ifcClass] || {};
  const checked = m.include ? "checked" : "";
  return `
    <div class="dxf-space-card" data-cls="IFCSPACE">
      <div class="dxf-space-card-head">
        <label class="dxf-check">
          <input type="checkbox" data-include ${checked} />
          <span><strong>IFCSPACE</strong> — ${escape(tt("dxfSpaceDesc", "rooms (drawn as closed polygons + labels)"))}</span>
        </label>
        <span class="dxf-class-count">${escape(tt("dxfNRooms", "{n} room(s)", { n: c.count }))}</span>
      </div>
      <div class="dxf-space-grid-3col">
        <div class="dxf-space-group">
          <div class="dxf-space-label">${escape(tt("dxfOutline", "Outline"))}</div>
          <input type="text" data-layer value="${escape(m.layer || "")}" placeholder="${escape(tt("dxfLayerPh", "layer"))}" />
          <div class="dxf-space-row-inline">
            ${renderColorChip(m.color || "#FF00FF", "data-color")}
            ${renderLineweightSelect(m.lineweight, "data-lineweight")}
          </div>
        </div>
        <div class="dxf-space-group">
          <div class="dxf-space-label">${escape(tt("dxfLabel", "Label"))}</div>
          <input type="text" data-label-layer value="${escape(m.labelLayer || "")}" placeholder="${escape(tt("dxfLayerPh", "layer"))}" />
          <div class="dxf-space-row-inline">
            ${renderColorChip(m.labelColor || "#FF00FF", "data-label-color")}
            ${renderLineweightSelect(m.labelLineweight, "data-label-lineweight")}
          </div>
        </div>
      </div>
    </div>
  `;
}

// Renders the projection row + (when cut-split is on for a splittable class)
// a second row for the CUT companion layer. Each row has its own include
// checkbox so a user can disable doors projection while keeping doors-CUT.
function renderClassRowWithCut(c) {
  const main = renderClassRow(c);
  if (!STATE.cutSplitEnabled || !SPLITTABLE_CUT_CLASSES.has(c.ifcClass)) return main;

  const m = STATE.mapping[c.ifcClass] || {};
  const cut = ensureCutEntry(c.ifcClass);
  if (!cut) return main;
  const incChecked = cut.include ? "checked" : "";

  const cutRow = `
    <div class="dxf-class-row dxf-class-row-cut" data-cls="${escape(c.ifcClass)}" data-cls-cut="1">
      <label class="dxf-check"><input type="checkbox" data-cut-include ${incChecked} /></label>
      <div class="dxf-class-name dxf-class-name-cut" title="${escape(c.ifcClass)} — ${escape(tt("dxfCutLayer", "cut layer"))}">
        └ ${escape(c.ifcClass)} <span class="dxf-cut-tag">CUT</span>
      </div>
      <div class="dxf-class-count">—</div>
      <input type="text" class="dxf-layer-input" data-cut-layer value="${escape(cut.layer || "")}" />
      ${renderColorChip(cut.color || "#000000", "data-cut-color")}
      ${renderLineweightSelect(cut.lineweight, "data-cut-lineweight")}
    </div>
  `;
  return main + cutRow;
}

function renderClassRow(c) {
  const m = STATE.mapping[c.ifcClass] || {};
  const checked = m.include ? "checked" : "";
  const isSplittable = SPLITTABLE_CUT_CLASSES.has(c.ifcClass);
  const cutHint = "";   // CUT is now rendered as a separate row by renderClassRowWithCut
  return `
    <div class="dxf-class-row" data-cls="${escape(c.ifcClass)}">
      <label class="dxf-check"><input type="checkbox" data-include ${checked} /></label>
      <div class="dxf-class-name" title="${escape(c.ifcClass)}">
        ${escape(c.ifcClass)}
        ${cutHint}
      </div>
      <div class="dxf-class-count">${c.count}</div>
      <input type="text" class="dxf-layer-input" data-layer value="${escape(m.layer || "")}" />
      ${renderColorChip(m.color || "#000000", "data-color")}
      ${renderLineweightSelect(m.lineweight, "data-lineweight")}
    </div>
  `;
}

function renderLineweightSelect(currentValue, dataAttr) {
  const cur = typeof currentValue === "number" ? currentValue : -3;
  return `
    <select class="dxf-lw-input" ${dataAttr}>
      ${LINEWEIGHTS.map((lw) =>
    `<option value="${lw.v}" ${cur === lw.v ? "selected" : ""}>${escape(lw.v === -3 ? tt("dxfLwDefault", "Default") : lw.label)}</option>`
  ).join("")}
    </select>
  `;
}

function wireStep2() {
  const body = host.querySelector("[data-body]");

  // Preset selector
  body.querySelector("[data-preset]")?.addEventListener("change", (e) => {
    const v = e.target.value;
    if (v === "CUSTOM") {
      // CUSTOM is shown only as a status indicator, never picked manually.
      // Reset the dropdown to whatever the state currently says.
      e.target.value = STATE.presetName;
      return;
    }
    if (!confirm(tt("dxfCfPreset", "Switching presets will overwrite layer names and colours. Continue?"))) {
      e.target.value = STATE.presetName;
      return;
    }
    applyPreset(v);
    renderStep2();
    refreshNav();
  });

  // Load / Save / Template
  body.querySelector("[data-load-json]")?.addEventListener("click", () => {
    openJsonFilePicker((json) => {
      try {
        const n = applyMappingJson(json);
        renderStep2();
        refreshNav();
        console.log(`[DXF Wizard] mapping JSON applied — ${n} class(es) updated`);
      } catch (err) {
        alert(err.message || String(err));
      }
    });
  });

  body.querySelector("[data-save-json]")?.addEventListener("click", () => {
    triggerJsonDownload("dxf-mapping.json", buildMappingJson());
  });

  body.querySelector("[data-template]")?.addEventListener("click", () => {
    triggerJsonDownload("dxf-mapping.template.json", buildMappingJson());
  });

  // Cut-split master toggle
  body.querySelector("[data-cut-split]")?.addEventListener("change", (e) => {
    STATE.cutSplitEnabled = e.target.checked;
    // Re-render so +CUT badges on splittable rows update.
    renderStep2();
    refreshNav();
  });

  // Master include toggle — flips every class's include flag in one click.
  body.querySelector("[data-toggle-all-layers]")?.addEventListener("change", (e) => {
    const checked = e.target.checked;
    for (const c of STATE.classes) {
      const m = STATE.mapping[c.ifcClass];
      if (m) m.include = checked;
    }
    markCustom();
    renderStep2();
    refreshNav();
  });

  // Master CUT toggle — flips every splittable class's cut.include in one
  // click. Independent of the main include flags: a user can export ONLY
  // cut layers (main off, cut on).
  body.querySelector("[data-toggle-all-cuts]")?.addEventListener("change", (e) => {
    const checked = e.target.checked;
    for (const c of STATE.classes) {
      if (!SPLITTABLE_CUT_CLASSES.has(c.ifcClass)) continue;
      const cut = ensureCutEntry(c.ifcClass);
      if (cut) cut.include = checked;
    }
    markCustom();
    renderStep2();
    refreshNav();
  });

  // IFCSPACE special card
  const spaceCard = body.querySelector('[data-cls="IFCSPACE"]');
  if (spaceCard) {
    const m = STATE.mapping.IFCSPACE;
    spaceCard.querySelector("[data-include]")?.addEventListener("change", (e) => {
      m.include = e.target.checked;
      markCustom();
      updateClassCount();
      refreshNav();
    });
    spaceCard.querySelector("[data-layer]")?.addEventListener("input", (e) => {
      m.layer = e.target.value;
      markCustom();
    });
    bindColorSelect(spaceCard, "data-color", (v) => {
      m.color = v;
      markCustom();
    });
    spaceCard.querySelector("[data-lineweight]")?.addEventListener("change", (e) => {
      m.lineweight = parseInt(e.target.value, 10);
      markCustom();
    });
    spaceCard.querySelector("[data-label-layer]")?.addEventListener("input", (e) => {
      m.labelLayer = e.target.value;
      markCustom();
    });
    bindColorSelect(spaceCard, "data-label-color", (v) => {
      m.labelColor = v;
      markCustom();
    });
    spaceCard.querySelector("[data-label-lineweight]")?.addEventListener("change", (e) => {
      m.labelLineweight = parseInt(e.target.value, 10);
      markCustom();
    });
  }

  // Regular class rows
  body.querySelectorAll(".dxf-class-row[data-cls]").forEach((row) => {
    const cls = row.dataset.cls;
    const m = STATE.mapping[cls];
    if (!m) return;

    row.querySelector("[data-include]")?.addEventListener("change", (e) => {
      m.include = e.target.checked;
      markCustom();
      updateClassCount();
      refreshNav();
    });
    row.querySelector("[data-layer]")?.addEventListener("input", (e) => {
      m.layer = e.target.value;
      markCustom();
    });
    bindColorSelect(row, "data-color", (v) => {
      m.color = v;
      markCustom();
    });
    row.querySelector("[data-lineweight]")?.addEventListener("change", (e) => {
      m.lineweight = parseInt(e.target.value, 10);
      markCustom();
    });
  });

  // (Hidden-lines toggle removed — hidden edges are always exported, fused
  // into each class's main layer by the engine.)

  // CUT companion rows
  body.querySelectorAll('.dxf-class-row[data-cls-cut="1"]').forEach((row) => {
    const cls = row.dataset.cls;
    const cut = ensureCutEntry(cls);
    if (!cut) return;

    row.querySelector("[data-cut-include]")?.addEventListener("change", (e) => {
      cut.include = e.target.checked;
      markCustom();
    });
    row.querySelector("[data-cut-layer]")?.addEventListener("input", (e) => {
      cut.layer = e.target.value;
      cut._followsParent = false;     // user edited; stop auto-deriving
      markCustom();
    });
    bindColorSelect(row, "data-cut-color", (v) => {
      cut.color = v;
      cut._followsParent = false;
      markCustom();
    });
    row.querySelector("[data-cut-lineweight]")?.addEventListener("change", (e) => {
      cut.lineweight = parseInt(e.target.value, 10);
      markCustom();
    });
  });
}

// Flips state to CUSTOM and reflects that in the preset dropdown without
// triggering a full re-render (which would steal focus from the input the
// user is currently typing in).
function markCustom() {
  if (STATE.presetName === "CUSTOM") return;
  STATE.presetName = "CUSTOM";
  const sel = host?.querySelector("[data-preset]");
  if (sel) sel.value = "CUSTOM";
}

function updateClassCount() {
  const el = host.querySelector("[data-classcount]");
  if (!el) return;
  const inc = STATE.classes.filter((c) => STATE.mapping[c.ifcClass]?.include).length;
  el.textContent = tt("dxfClassesIncluded", "{n} of {total} class(es) included", { n: inc, total: STATE.classes.length });
}

// ─── Step 3 — Room attribute mapping ─────────────────────────────────────────
// Probes the first few IFCSPACE items, discovers every attribute + pset property
// available on them, and lets the user map number/name/area to specific paths.
// Probing is read-only and runs once per wizard session.

// Number of IFCSPACE items to sample. Larger samples cover more pset variants.
const STEP3_SAMPLE_SIZE = 6;
// First N rooms used for the live preview cards.
const STEP3_PREVIEW_COUNT = 3;

async function loadRoomCandidatesIfNeeded() {
  if (STATE.roomCandidatesLoaded) return;
  if (typeof modelRef?.getItemsOfCategories !== "function") {
    throw new Error("model.getItemsOfCategories is unavailable.");
  }

  // Get IFCSPACE local IDs.
  const items = await modelRef.getItemsOfCategories([/^IFCSPACE$/i]);
  let spaceIds = [];
  for (const [, arr] of Object.entries(items || {})) {
    if (!Array.isArray(arr)) continue;
    spaceIds.push(...arr.map(Number).filter(Number.isFinite));
  }
  spaceIds = [...new Set(spaceIds)];

  if (spaceIds.length === 0) {
    STATE.roomCandidates = [];
    STATE.roomSamples = [];
    STATE.roomCandidatesLoaded = true;
    return;
  }

  // Sample a small slice for probing.
  const sampleIds = spaceIds.slice(0, STEP3_SAMPLE_SIZE);
  let dataset;
  try {
    dataset = await modelRef.getItemsData(sampleIds, {
      attributesDefault: true,
      relations: {
        IsDefinedBy: { attributes: true, relations: true },
        IsTypedBy: { attributes: true, relations: true },
        HasPropertySets: { attributes: true, relations: true },
      },
    });
  } catch (err) {
    throw new Error(
      tt("dxfReadSpaceFailed", "Could not read IFCSPACE attributes: {msg}", { msg: err?.message || String(err) }),
    );
  }

  // Discover paths across all sampled items; keep per-item value maps too.
  const candidateMap = new Map(); // path -> { group, label, samples: [] }
  const itemMaps = [];

  for (let i = 0; i < dataset.length; i++) {
    const m = discoverPathsFromItem(dataset[i]);
    itemMaps.push({ id: sampleIds[i], attrs: m });
    for (const [path, info] of m) {
      if (!candidateMap.has(path)) {
        candidateMap.set(path, {
          path,
          group: info.group,
          label: info.label,
          samples: [],
        });
      }
      candidateMap.get(path).samples.push(info.value);
    }
  }

  // Flatten to a sorted array; group order: Attributes first, then psets A-Z.
  const candidates = [...candidateMap.values()].map((c) => ({
    path: c.path,
    group: c.group,
    label: c.label,
    sampleValue: c.samples.find((v) => v != null) ?? null,
    sampleType: typeof (c.samples.find((v) => v != null) ?? ""),
  }));
  candidates.sort((a, b) => {
    if (a.group !== b.group) {
      if (a.group === "Attributes") return -1;
      if (b.group === "Attributes") return 1;
      return a.group.localeCompare(b.group);
    }
    return a.label.localeCompare(b.label);
  });

  STATE.roomCandidates = candidates;
  STATE.roomSamples = itemMaps.slice(0, STEP3_PREVIEW_COUNT);
  STATE.roomCandidatesLoaded = true;

  // Set defaults if not chosen yet. NOTE: `area` initialises to "__auto__"
  // (never null), so it must NOT be part of this guard — otherwise the guard
  // never passes and Number/Name stay null → dropdowns stuck on "(none)".
  if (
    STATE.roomSelection.number === null &&
    STATE.roomSelection.name === null
  ) {
    const defaults = pickRoomDefaults(candidates);
    STATE.roomSelection.number = defaults.number;
    STATE.roomSelection.name = defaults.name;
    // Only seed area default when the user hasn't picked one yet.
    if (STATE.roomSelection.area == null) STATE.roomSelection.area = defaults.area;
  }
}

// Walk one fragment item and produce a Map<path, { value, group, label }>.
function discoverPathsFromItem(item) {
  const out = new Map();
  if (!item || typeof item !== "object") return out;

  // Direct attributes — skip relation arrays and bulky meta.
  const SKIP = new Set([
    "_localId", "_category", "_guid",
    "OwnerHistory", "ObjectPlacement", "Representation",
    "IsDefinedBy", "IsTypedBy", "HasPropertySets",
    "ContainsElements", "ContainedInStructure",
    "IsDecomposedBy", "Decomposes",
    "ReferencedInStructures", "BoundedBy", "HasOpenings",
  ]);
  for (const key of Object.keys(item)) {
    if (SKIP.has(key)) continue;
    const raw = item[key];
    if (Array.isArray(raw)) continue;
    const value = unwrapAny(raw);
    if (value == null || (typeof value === "object")) continue;
    out.set(key, { value, group: "Attributes", label: key });
  }

  // Property sets via IsDefinedBy (+ HasPropertySets for some schemas).
  const psetCandidates = [];
  if (Array.isArray(item.IsDefinedBy)) psetCandidates.push(...item.IsDefinedBy);
  if (Array.isArray(item.HasPropertySets)) psetCandidates.push(...item.HasPropertySets);

  for (const set of psetCandidates) {
    addPsetPathsFromSet(set, out);
  }

  return out;
}

function addPsetPathsFromSet(set, out) {
  if (!set || typeof set !== "object") return;

  // Set-of-sets: PropertySetDefinitions list of further psets.
  if (Array.isArray(set.PropertySetDefinitions)) {
    for (const nested of set.PropertySetDefinitions) {
      addPsetPathsFromSet(nested, out);
    }
    return;
  }

  const psetName =
    unwrapAny(set.Name) ||
    (set._category ? String(set._category).toUpperCase() : null) ||
    `Pset_${set._localId ?? "Unknown"}`;

  const props =
    (Array.isArray(set.HasProperties) && set.HasProperties) ||
    (Array.isArray(set.Quantities) && set.Quantities) ||
    [];

  for (const prop of props) {
    if (!prop || typeof prop !== "object") continue;
    const propName = unwrapAny(prop.Name);
    if (!propName) continue;
    const value = extractPropValue(prop);
    if (value == null || typeof value === "object") continue;
    const path = `${psetName}.${propName}`;
    out.set(path, { value, group: psetName, label: propName });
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
    if (prop[k] === undefined) continue;
    return unwrapAny(prop[k]);
  }
  return null;
}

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

// Picks sensible defaults for number / name / area from a candidate list.
function pickRoomDefaults(candidates) {
  const find = (test) => candidates.find(test)?.path ?? null;

  // IFCSPACE typically carries the room number in `Name` and the descriptive
  // label in `LongName`, so default to that pairing.
  const number =
    find((c) => c.path === "Name") ||
    find((c) => c.path === "Pset_SpaceCommon.Reference") ||
    find((c) => /^(number|roomnumber|spacenumber|reference)$/i.test(c.label)) ||
    null;

  const name =
    find((c) => c.path === "LongName") ||
    find((c) => /^(longname|roomname|description)$/i.test(c.label)) ||
    null;

  // Area defaults to polygon auto-calculation; users can switch to an IFC
  // attribute path or to (none) to suppress the area line entirely.
  const area = "__auto__";

  return { number, name, area };
}

// Formats a numeric area according to STATE.roomFormat.
function formatAreaValue(raw, fmt) {
  if (raw == null) return "";
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return String(raw);

  // Fix decimals first.
  const fixed = n.toFixed(Math.max(0, Math.min(4, fmt.decimals | 0)));

  const [intPart, decPart] = fixed.split(".");
  let intGrouped = intPart;
  if (fmt.thousands) {
    intGrouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, fmt.thousands);
  }
  return decPart ? intGrouped + fmt.decimal + decPart : intGrouped;
}

// Render of preview value for any path against a sampled room.
function previewValueFromSample(sample, path) {
  if (!sample || !path) return null;
  const entry = sample.attrs.get(path);
  return entry ? entry.value : null;
}

// ─── Step 3 render ───────────────────────────────────────────────────────────
async function renderStep3Entry() {
  // If user excluded IFCSPACE in Step 2, this step is a no-op pass-through.
  if (!STATE.mapping.IFCSPACE?.include) {
    host.querySelector("[data-body]").innerHTML = `
      <div class="dxf-section-title">${escape(tt("dxfRoomMapping", "Room attribute mapping"))}</div>
      <div class="dxf-tip">
        ${tt("dxfRoomsSkipped", "<strong>Skipped.</strong> IFCSPACE was excluded in Step 2. No rooms will be drawn, so there are no attributes to map. Click Next to continue.")}
      </div>
    `;
    return;
  }

  showLoading(tt("dxfProbing", "Probing IFCSPACE attributes…"));
  try {
    await loadRoomCandidatesIfNeeded();
    renderStep3();
  } catch (err) {
    console.error("[DXF Wizard] room attribute load failed:", err);
    renderError(err?.message || String(err));
  }
  refreshNav();
}

function renderStep3() {
  const body = host.querySelector("[data-body]");

  if (STATE.roomCandidates.length === 0) {
    body.innerHTML = `
      <div class="dxf-section-title">${escape(tt("dxfRoomMapping", "Room attribute mapping"))}</div>
      <div class="dxf-empty">${escape(tt("dxfNoSpaces", "No IFCSPACE items found in this model. Room labels will be skipped."))}</div>
    `;
    return;
  }

  body.innerHTML = `
    <div class="dxf-section">
      <div class="dxf-section-title">${escape(tt("dxfRoomMapping", "Room attribute mapping"))}</div>
      <div class="dxf-section-hint">
        ${escape(tt("dxfProbeResult", "{n} room(s) probed, {m} attribute path(s) discovered.", { n: STATE.roomSamples.length, m: STATE.roomCandidates.length }))}
      </div>
    </div>

    <div class="dxf-attr-grid">
      ${renderAttrSelectRow("number", tt("dxfNumber", "Number"))}
      ${renderAttrSelectRow("name", tt("dxfName", "Name"))}
      ${renderAttrSelectRow("area", tt("dxfArea", "Area"))}
    </div>

    <div class="dxf-section dxf-section-divider">
      <div class="dxf-section-title">${escape(tt("dxfFormatting", "Formatting"))}</div>
    </div>

    <div class="dxf-format-grid">
      <label class="dxf-format-field">
        <span class="dxf-format-label">${escape(tt("dxfDecimals", "Decimal places"))}</span>
        <select data-fmt-decimals>
          ${[0, 1, 2, 3, 4].map((n) =>
    `<option value="${n}" ${STATE.roomFormat.decimals === n ? "selected" : ""}>${n}</option>`
  ).join("")}
        </select>
      </label>

      <label class="dxf-format-field">
        <span class="dxf-format-label">${escape(tt("dxfDecimalSep", "Decimal separator"))}</span>
        <select data-fmt-decimal>
          <option value="." ${STATE.roomFormat.decimal === "." ? "selected" : ""}>. ${escape(tt("dxfDot", "(dot)"))}</option>
          <option value="," ${STATE.roomFormat.decimal === "," ? "selected" : ""}>, ${escape(tt("dxfComma", "(comma)"))}</option>
        </select>
      </label>

      <label class="dxf-format-field">
        <span class="dxf-format-label">${escape(tt("dxfUnits", "Units"))}</span>
        <div class="dxf-unit-row">
          <input type="text" data-fmt-unit value="${escape(STATE.roomFormat.unitSuffix)}" maxlength="8" ${STATE.roomFormat.showUnit ? "" : "disabled"} />
          <label class="dxf-check">
            <input type="checkbox" data-fmt-show-unit ${STATE.roomFormat.showUnit ? "checked" : ""} />
            <span>${escape(tt("dxfShow", "Show"))}</span>
          </label>
        </div>
      </label>
    </div>

    <div class="dxf-format-grid">
      <label class="dxf-format-field">
        <span class="dxf-format-label">${escape(tt("dxfLabelHeight", "Label height (m)"))}</span>
        <select data-fmt-label-height>
          ${[0.10, 0.15, 0.20, 0.25, 0.30, 0.40, 0.50, 0.75, 1.00].map((h) =>
    `<option value="${h}" ${Math.abs(STATE.roomFormat.labelHeight - h) < 0.001 ? "selected" : ""}>${h.toFixed(2)}</option>`
  ).join("")}
        </select>
      </label>

      <label class="dxf-format-field">
        <span class="dxf-format-label">${escape(tt("dxfLabelAlign", "Label alignment"))}</span>
        <select data-fmt-label-align>
          ${[
      ["middle-left", tt("dxfMiddleLeft", "Middle-left")], ["middle-center", tt("dxfMiddleCenter", "Middle-center")], ["middle-right", tt("dxfMiddleRight", "Middle-right")],
    ].map(([v, l]) =>
      `<option value="${v}" ${STATE.roomFormat.labelAlign === v ? "selected" : ""}>${escape(l)}</option>`
    ).join("")}
        </select>
      </label>
    </div>

    <div class="dxf-section dxf-section-divider">
      <div class="dxf-section-title">${escape(tt("dxfPreview", "Preview"))}</div>
      <div class="dxf-section-hint">${escape(tt("dxfPreviewHint", "Live preview using {n} sample room(s) from the model.", { n: Math.min(STEP3_PREVIEW_COUNT, STATE.roomSamples.length) }))}</div>
    </div>

    <div class="dxf-preview-grid" data-preview-grid>
      ${renderPreviewCards()}
    </div>

    <div class="dxf-tip hidden">
      <strong>About probing</strong>: the wizard inspected the first ${STEP3_SAMPLE_SIZE} IFCSPACE items.
      If a room in your model uses an unusual pset that wasn't seen here, it won't appear in the dropdowns.
    </div>
  `;
  wireStep3();
}

function renderAttrSelectRow(key, label) {
  const sel = STATE.roomSelection[key];
  const sampleRoom = STATE.roomSamples[0];
  const isArea = key === "area";
  const isAuto = isArea && sel === "__auto__";
  const preview = (sel && sel !== "__auto__")
    ? previewValueFromSample(sampleRoom, sel)
    : null;
  const autoOpt = isArea
    ? `<option value="__auto__" ${isAuto ? "selected" : ""}>${escape(tt("dxfAutoCalc", "(Automatically calculated)"))}</option>`
    : "";
  const noneSel = !sel ? "selected" : "";   // null/"" → none (auto keeps sel truthy)
  const previewHtml = isAuto
    ? `<span class="dxf-muted">${escape(tt("dxfAutoPolygon", "auto from polygon"))}</span>`
    : (preview == null ? '<span class="dxf-muted">—</span>' : escape(formatPreviewValue(preview)));
  return `
    <div class="dxf-attr-row" data-attr-row="${key}">
      <div class="dxf-attr-label">${escape(label)}</div>
      <select data-attr-select="${key}">
        ${autoOpt}
        <option value="" ${noneSel}>${escape(tt("dxfNone", "(none)"))}</option>
        ${renderAttrOptions(sel)}
      </select>
      <div class="dxf-attr-preview" data-attr-preview="${key}">
        ${previewHtml}
      </div>
    </div>
  `;
}

function renderAttrOptions(selectedPath) {
  // Group options into <optgroup>s by candidate.group, in encounter order.
  const groups = new Map();
  for (const c of STATE.roomCandidates) {
    if (!groups.has(c.group)) groups.set(c.group, []);
    groups.get(c.group).push(c);
  }
  const parts = [];
  for (const [groupName, list] of groups) {
    parts.push(`<optgroup label="${escape(groupName)}">`);
    for (const c of list) {
      const tooltip = c.sampleValue == null ? "" : " " + escape(tt("dxfSample", "(sample: {v})", { v: String(c.sampleValue) }));
      parts.push(
        `<option value="${escape(c.path)}" ${selectedPath === c.path ? "selected" : ""}>${escape(c.label)}${tooltip}</option>`
      );
    }
    parts.push("</optgroup>");
  }
  return parts.join("");
}

function formatPreviewValue(v) {
  if (v == null) return "—";
  if (typeof v === "number") return String(v);
  return String(v);
}

function renderPreviewCards() {
  if (STATE.roomSamples.length === 0) {
    return `<div class="dxf-empty">${escape(tt("dxfNoPreview", "No rooms to preview."))}</div>`;
  }
  return STATE.roomSamples
    .slice(0, STEP3_PREVIEW_COUNT)
    .map((s) => renderPreviewCard(s))
    .join("");
}

function renderPreviewCard(sample) {
  const sel = STATE.roomSelection;
  const numVal = sel.number ? previewValueFromSample(sample, sel.number) : null;
  const nameVal = sel.name ? previewValueFromSample(sample, sel.name) : null;
  const areaAuto = sel.area === "__auto__";
  const areaRaw = (sel.area && !areaAuto) ? previewValueFromSample(sample, sel.area) : null;

  // Line 1: number + name on the same line.
  let line1 = "";
  if (numVal != null && nameVal != null) line1 = `${numVal} ${nameVal}`;
  else if (numVal != null) line1 = String(numVal);
  else if (nameVal != null) line1 = String(nameVal);

  // Line 2: formatted area. "Automatically calculated" has no geometry in the
  // wizard, so show a representative placeholder (12.34) instead of a blank "—"
  // so users get feedback that an area will appear in the export.
  const unitTxt = STATE.roomFormat.showUnit && STATE.roomFormat.unitSuffix ? ` ${STATE.roomFormat.unitSuffix}` : "";
  let line2 = "";
  if (areaAuto) {
    line2 = formatAreaValue(12.34, STATE.roomFormat) + unitTxt;
  } else if (areaRaw != null) {
    line2 = formatAreaValue(areaRaw, STATE.roomFormat) + unitTxt;
  }

  const align = STATE.roomFormat.labelAlign || "middle-left";
  const horiz = align.endsWith("-left") ? "flex-start"
    : align.endsWith("-right") ? "flex-end"
      : "center";
  const vert = align.startsWith("top-") ? "flex-start"
    : align.startsWith("bottom-") ? "flex-end"
      : "center";
  const textAlign = align.endsWith("-left") ? "left"
    : align.endsWith("-right") ? "right"
      : "center";

  return `
    <div class="dxf-preview-card" style="display:flex; flex-direction:column; align-items:${horiz}; justify-content:${vert}; min-height: 4em;">
      <div class="dxf-preview-line1" style="text-align:${textAlign}; width:100%;">${line1 ? escape(line1) : '<span class="dxf-muted">—</span>'}</div>
      <div class="dxf-preview-line2" style="text-align:${textAlign}; width:100%;">${line2 ? escape(line2) : '<span class="dxf-muted">—</span>'}</div>
    </div>
  `;
}

function wireStep3() {
  const body = host.querySelector("[data-body]");

  // Attribute selectors
  body.querySelectorAll("[data-attr-select]").forEach((sel) => {
    sel.addEventListener("change", (e) => {
      const key = sel.dataset.attrSelect;
      STATE.roomSelection[key] = e.target.value || null;
      // Update the preview cell for this row.
      updateAttrPreviewCell(key);
      // Refresh the preview cards.
      refreshPreviewGrid();
      // Re-evaluate the Next button (step 3 needs number or name).
      refreshNav();
    });
  });

  // Formatting controls
  body.querySelector("[data-fmt-decimal]")?.addEventListener("change", (e) => {
    STATE.roomFormat.decimal = e.target.value;
    refreshPreviewGrid();
  });
  body.querySelector("[data-fmt-thousands]")?.addEventListener("change", (e) => {
    STATE.roomFormat.thousands = e.target.value;
    refreshPreviewGrid();
  });
  body.querySelector("[data-fmt-decimals]")?.addEventListener("change", (e) => {
    STATE.roomFormat.decimals = parseInt(e.target.value, 10) || 0;
    refreshPreviewGrid();
  });
  body.querySelector("[data-fmt-unit]")?.addEventListener("input", (e) => {
    STATE.roomFormat.unitSuffix = e.target.value;
    refreshPreviewGrid();
  });
  body.querySelector("[data-fmt-show-unit]")?.addEventListener("change", (e) => {
    STATE.roomFormat.showUnit = e.target.checked;
    const unitInp = body.querySelector("[data-fmt-unit]");
    if (unitInp) unitInp.disabled = !e.target.checked;
    refreshPreviewGrid();
  });
  body.querySelector("[data-fmt-label-height]")?.addEventListener("change", (e) => {
    STATE.roomFormat.labelHeight = parseFloat(e.target.value) || 0.15;
    refreshPreviewGrid();
  });
  body.querySelector("[data-fmt-label-align]")?.addEventListener("change", (e) => {
    STATE.roomFormat.labelAlign = e.target.value;
    refreshPreviewGrid();
  });
}

function updateAttrPreviewCell(key) {
  const cell = host.querySelector(`[data-attr-preview="${key}"]`);
  if (!cell) return;
  const path = STATE.roomSelection[key];
  if (key === "area" && path === "__auto__") {
    cell.innerHTML = `<span class="dxf-muted">${escape(tt("dxfAutoPolygon", "auto from polygon"))}</span>`;
    return;
  }
  const v = (path && path !== "__auto__") ? previewValueFromSample(STATE.roomSamples[0], path) : null;
  cell.innerHTML = v == null ? '<span class="dxf-muted">—</span>' : escape(formatPreviewValue(v));
}

function refreshPreviewGrid() {
  const grid = host.querySelector("[data-preview-grid]");
  if (!grid) return;
  grid.innerHTML = renderPreviewCards();
}

// ─── Step 4 — Output configuration ───────────────────────────────────────────
const SHEET_SIZES = ["A0", "A1", "A2", "A3", "A4"];
const SHEET_DIMENSIONS_MM = {
  A0: [841, 1189],
  A1: [594, 841],
  A2: [420, 594],
  A3: [297, 420],
  A4: [210, 297],
};
const SCALES = [50, 100, 200, 500];

// Sanitise a filename segment for cross-platform / CAD-tool safety.
function sanitiseFilename(s) {
  return String(s || "")
    .replace(/[\/\\:*?"<>|]/g, "_")    // disallowed chars
    .replace(/\s+/g, " ")               // collapse whitespace
    .trim() || "untitled";
}

// Resolves a filename template against a context (project, storey, date, etc.).
function resolveFilenameTemplate(template, ctx) {
  const safe = (v) => sanitiseFilename(v);
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;

  const project = safe(ctx.project ?? STATE.projectName ?? "model");
  const storey = safe(ctx.storey ?? "all");
  const facade = safe(ctx.facade ?? "elevation");
  const index = ctx.index ?? 1;

  return (template || "{project}_{storey}_{date}")
    .replace(/\{project\}/g, project)
    .replace(/\{storey\}/g, storey)
    .replace(/\{facade\}/g, facade)
    .replace(/\{date\}/g, date)
    .replace(/\{time\}/g, time)
    .replace(/\{index\}/g, String(index));
}

// Builds the live preview filename string shown under the template input.
function buildFilenamePreview(template) {
  const storeys = STATE.storeys.filter((s) => s.selected);
  if (storeys.length === 0) {
    return resolveFilenameTemplate(template, { storey: "Storey", index: 1 }) + ".dxf";
  }
  const first = resolveFilenameTemplate(template, { storey: storeys[0].name, index: 1 });
  if (storeys.length === 1) return first + ".dxf";
  const last = resolveFilenameTemplate(template, { storey: storeys[storeys.length - 1].name, index: storeys.length });
  return `${first}.dxf … ${last}.dxf  (${tt("dxfNFiles", "{n} files", { n: storeys.length })})`;
}

// Live preview for the façade filename template (one file per selected façade).
function buildFacadeFilenamePreview(template) {
  const facs = STATE.facades.filter((f) => f.selected);
  if (facs.length === 0) {
    return resolveFilenameTemplate(template, { facade: "North", index: 1 }) + ".dxf";
  }
  const first = resolveFilenameTemplate(template, { facade: facs[0].name, index: 1 });
  if (facs.length === 1) return first + ".dxf";
  const last = resolveFilenameTemplate(template, { facade: facs[facs.length - 1].name, index: facs.length });
  return `${first}.dxf … ${last}.dxf  (${tt("dxfNFiles", "{n} files", { n: facs.length })})`;
}

// Probe the IFCPROJECT once and cache its Name in STATE.projectName.
// Run on entry to Step 4 — used for the filename preview.
async function loadProjectNameIfNeeded() {
  if (STATE.projectName !== null) return;
  if (typeof modelRef?.getItemsOfCategories !== "function") {
    STATE.projectName = "model";
    return;
  }
  try {
    const r = await modelRef.getItemsOfCategories([/^IFCPROJECT$/i]);
    const ids = [];
    for (const arr of Object.values(r || {})) {
      if (Array.isArray(arr)) ids.push(...arr.map(Number).filter(Number.isFinite));
    }
    if (ids.length === 0) {
      STATE.projectName = "model";
      return;
    }
    const data = await modelRef.getItemsData([ids[0]], { attributesDefault: true });
    const name = unwrapAny(data[0]?.Name) || unwrapAny(data[0]?.LongName);
    STATE.projectName = name || "model";
  } catch (err) {
    console.warn("[DXF Wizard] project name probe failed:", err);
    STATE.projectName = "model";
  }
}

async function renderStep4Entry() {
  await loadProjectNameIfNeeded();
  renderStep4();
  refreshNav();
}

function renderStep4() {
  const body = host.querySelector("[data-body]");
  const c = STATE.outputConfig;
  const storeyCount = STATE.storeys.filter((s) => s.selected).length;
  const facadeCount = STATE.facades.filter((f) => f.selected).length;
  const sep = c.filenameSeparator || "_";

  body.innerHTML = `
    <div class="dxf-section">
      <div class="dxf-section-title">${escape(tt("dxfFileOutput", "File output"))}</div>
      <div class="dxf-section-hint">${escape(tt("dxfFilesToWrite", "{p} plan + {f} elevation DXF file(s) will be written.", { p: storeyCount, f: facadeCount }))}</div>
    </div>

    <div class="dxf-filename-section">
      <div class="dxf-format-label">${escape(tt("dxfPlanTemplate", "Plan filename template"))}</div>
      <input type="text" class="dxf-filename-input" data-filename-template
             value="${escape(c.filenameTemplate)}"
             placeholder="{project}${sep}{storey}${sep}{date}" />
      <div class="dxf-filename-preview" data-filename-preview>${escape(buildFilenamePreview(c.filenameTemplate))}</div>

      <div class="dxf-filename-tokens" style="display:flex; gap:8px; flex-wrap:wrap; align-items:center;">
        <span>${escape(tt("dxfTokens", "Tokens:"))}</span>
        ${["project", "storey", "date", "time", "index"].map((t) => `
          <button type="button" class="dxf-token-btn" data-token="${t}" style="font-family:monospace; padding:2px 8px; cursor:pointer;">{${t}}</button>
        `).join("")}
        <span class="hidden" style="margin-left:auto;">Separator
          <select data-filename-sep>
            <option value="_" ${sep === "_" ? "selected" : ""}>_ (underscore)</option>
            <option value="-" ${sep === "-" ? "selected" : ""}>- (hyphen)</option>
          </select>
        </span>
      </div>
    </div>

    <div class="dxf-filename-section ${facadeCount ? "" : "dxf-disabled"}" style="margin-top:14px;">
      <div class="dxf-format-label">${escape(tt("dxfFacadeTemplate", "Façade filename template"))} ${facadeCount ? "" : `<span class="dxf-muted">${escape(tt("dxfNoFacadesSel", "(no façades selected in Views)"))}</span>`}</div>
      <input type="text" class="dxf-filename-input" data-facade-filename-template
             value="${escape(c.facadeFilenameTemplate)}"
             placeholder="{project}${sep}{facade}${sep}{date}" ${facadeCount ? "" : "disabled"} />
      <div class="dxf-filename-preview" data-facade-filename-preview>${escape(buildFacadeFilenamePreview(c.facadeFilenameTemplate))}</div>

      <div class="dxf-filename-tokens" style="display:flex; gap:8px; flex-wrap:wrap; align-items:center;">
        <span>${escape(tt("dxfTokens", "Tokens:"))}</span>
        ${["project", "facade", "date", "time", "index"].map((t) => `
          <button type="button" class="dxf-token-btn" data-facade-token="${t}" style="font-family:monospace; padding:2px 8px; cursor:pointer;">{${t}}</button>
        `).join("")}
      </div>
    </div>

    <div class="dxf-section dxf-section-divider">
      <div class="dxf-section-title">${escape(tt("dxfOutputConfig", "Output configuration"))}</div>
    </div>

    <div class="dxf-format-grid">
      <label class="dxf-format-field">
        <span class="dxf-format-label">${escape(tt("dxfUnits", "Units"))}</span>
        <select data-units>
          <option value="mm" ${c.units === "mm" ? "selected" : ""}>${escape(tt("dxfMillimeters", "Millimeters"))}</option>
          <option value="m"  ${c.units === "m" ? "selected" : ""}>${escape(tt("dxfMeters", "Meters"))}</option>
        </select>
      </label>
      <label class="dxf-format-field">
        <span class="dxf-format-label">${escape(tt("dxfOrigin", "Coordinate origin"))}</span>
        <select data-origin>
          <option value="world"  ${c.origin === "world" ? "selected" : ""}>${escape(tt("dxfWorldOrigin", "World origin"))}</option>
          <option value="storey" ${c.origin === "storey" ? "selected" : ""}>${escape(tt("dxfStoreyOrigin", "Storey-local origin"))}</option>
        </select>
      </label>
    </div>

    ${(() => {
      // Paper-sheet mode hidden — coming in a future update. Force model space
      // so stale state (older session / loaded settings) can't strand the UI.
      if (c.mode !== "model") c.mode = "model";
      return renderRadioGroup(tt("dxfDrawingMode", "Drawing mode"), "mode", c.mode, [
        { v: "model", title: tt("dxfModelSpace", "Model space"), sub: tt("dxfModelSpaceSub", "1:1 geometry, no sheet layout") },
      ]);
    })()}

    <div class="dxf-paper-config" style="display:none;">
      <div class="dxf-paper-row">
        <label class="dxf-format-field">
          <span class="dxf-format-label">${escape(tt("dxfSheetSize", "Sheet size"))}</span>
          <select data-paper-size disabled>
            ${SHEET_SIZES.map((s) => {
      const [w, h] = SHEET_DIMENSIONS_MM[s];
      return `<option value="${s}" ${c.sheetSize === s ? "selected" : ""}>${s} (${w} × ${h} mm)</option>`;
    }).join("")}
          </select>
        </label>
        <label class="dxf-format-field">
          <span class="dxf-format-label">${escape(tt("dxfScale", "Scale"))}</span>
          <select data-paper-scale disabled>
            ${SCALES.map((n) =>
      `<option value="${n}" ${c.scale === n ? "selected" : ""}>1 : ${n}</option>`
    ).join("")}
          </select>
        </label>
      </div>
    </div>
  `;

  wireStep4();
}

function renderRadioGroup(title, name, currentValue, options) {
  const titleHtml = title
    ? `<div class="dxf-section dxf-section-divider"><div class="dxf-section-title">${escape(title)}</div></div>`
    : "";
  const cards = options.map((o) => {
    const checked = o.v === currentValue;
    return `
      <label class="dxf-radio-card ${checked ? "dxf-radio-checked" : ""}" data-radio-card="${name}">
        <input type="radio" name="${name}" value="${escape(o.v)}" ${checked ? "checked" : ""} />
        <div class="dxf-radio-content">
          <div class="dxf-radio-title">${escape(o.title)}</div>
          ${o.sub ? `<div class="dxf-radio-sub">${escape(o.sub)}</div>` : ""}
        </div>
      </label>
    `;
  }).join("");
  return `${titleHtml}<div class="dxf-radio-group">${cards}</div>`;
}

function wireStep4() {
  const body = host.querySelector("[data-body]");
  const c = STATE.outputConfig;

  // Units + origin dropdowns
  body.querySelector("[data-units]")?.addEventListener("change", (e) => {
    c.units = e.target.value;
    refreshNav();
  });
  body.querySelector("[data-origin]")?.addEventListener("change", (e) => {
    c.origin = e.target.value;
    refreshNav();
  });

  // Drawing mode radios (kept as radios for the paper/model distinction)
  body.querySelectorAll('[data-radio-card] input[type="radio"]').forEach((inp) => {
    inp.addEventListener("change", (e) => {
      const name = inp.name;
      if (!(name in c)) return;
      c[name] = e.target.value;
      if (name === "mode") renderStep4();
      else updateRadioCardVisuals(name);
      refreshNav();
    });
  });

  // Paper-only controls
  body.querySelector("[data-paper-size]")?.addEventListener("change", (e) => {
    c.sheetSize = e.target.value;
  });
  body.querySelector("[data-paper-scale]")?.addEventListener("change", (e) => {
    c.scale = parseInt(e.target.value, 10) || 100;
  });

  // Filename templates (manual edit)
  body.querySelector("[data-filename-template]")?.addEventListener("input", (e) => {
    c.filenameTemplate = e.target.value;
    refreshFilenamePreview(body);
  });
  body.querySelector("[data-facade-filename-template]")?.addEventListener("input", (e) => {
    c.facadeFilenameTemplate = e.target.value;
    refreshFacadeFilenamePreview(body);
  });

  // Insert a token at the caret of a target input (with separator if needed).
  const insertToken = (inp, token) => {
    if (!inp) return null;
    const sep = c.filenameSeparator || "_";
    const start = inp.selectionStart ?? inp.value.length;
    const end = inp.selectionEnd ?? inp.value.length;
    const before = inp.value.slice(0, start);
    const after = inp.value.slice(end);
    const needsSep = before.length > 0 && !/[_\-{}\s]$/.test(before);
    const insertion = (needsSep ? sep : "") + token;
    const newVal = before + insertion + after;
    inp.value = newVal;
    const caret = start + insertion.length;
    inp.setSelectionRange(caret, caret);
    inp.focus();
    return newVal;
  };

  // Plan tokens → plan template. Scoped to [data-token] so non-token buttons
  // (or façade-token buttons) can never inject {undefined}.
  body.querySelectorAll(".dxf-token-btn[data-token]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const v = insertToken(body.querySelector("[data-filename-template]"), "{" + btn.dataset.token + "}");
      if (v != null) { c.filenameTemplate = v; refreshFilenamePreview(body); }
    });
  });
  // Façade tokens → façade template.
  body.querySelectorAll(".dxf-token-btn[data-facade-token]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const v = insertToken(body.querySelector("[data-facade-filename-template]"), "{" + btn.dataset.facadeToken + "}");
      if (v != null) { c.facadeFilenameTemplate = v; refreshFacadeFilenamePreview(body); }
    });
  });

  // Separator dropdown
  body.querySelector("[data-filename-sep]")?.addEventListener("change", (e) => {
    c.filenameSeparator = e.target.value;
  });
}

function refreshFilenamePreview(body) {
  const preview = body.querySelector("[data-filename-preview]");
  const c = STATE.outputConfig;
  if (preview) preview.textContent = buildFilenamePreview(c.filenameTemplate);
}

function refreshFacadeFilenamePreview(body) {
  const preview = body.querySelector("[data-facade-filename-preview]");
  if (preview) preview.textContent = buildFacadeFilenamePreview(STATE.outputConfig.facadeFilenameTemplate);
}

function updateRadioCardVisuals(name) {
  host.querySelectorAll(`[data-radio-card="${name}"]`).forEach((card) => {
    const inp = card.querySelector('input[type="radio"]');
    card.classList.toggle("dxf-radio-checked", inp.checked);
  });
}

// ─── Step 5 — Review & confirm ───────────────────────────────────────────────
// Aggregates the final config from steps 1-4, runs validation, displays a
// summary, and offers the Export action. The Export pipeline itself
// (EdgeProjector + space polygon + DXF emit) is dispatched as a custom event
// to keep this module agnostic of the export engine.

const WIZARD_EXPORT_EVENT = "dxf-wizard-export";

function renderStep5() {
  if (STATE.exportTriggered) {
    renderStep5Success();
    return;
  }

  const body = host.querySelector("[data-body]");
  const config = buildFinalConfig();
  const issues = validateConfig(config);
  const stats = computeStats(config);

  const hasErrors = issues.some((i) => i.severity === "error");

  body.innerHTML = `
    <div class="dxf-section">
      <div class="dxf-section-title">${escape(tt("dxfReview", "Review & confirm"))}</div>
      <div class="dxf-section-hint">
        ${escape(tt("dxfReviewHint", "Final summary of what will be exported. Use Back to amend any step."))}
      </div>
    </div>

    ${renderStatsBar(stats)}
    ${renderIssuesPanel(issues)}

    <div class="dxf-summary-grid">
      ${renderStoreysSummaryCard(config)}
      ${renderLayersSummaryCard(config, stats)}
      ${renderRoomsSummaryCard(config)}
      ${renderOutputSummaryCard(config)}
    </div>

    ${hasErrors
      ? `<div class="dxf-tip dxf-tip-error">
           ${tt("dxfBlocked", "<strong>Export blocked.</strong> Fix the issues above before exporting.")}
         </div>`
      : `<div class="dxf-tip hidden">
           <strong>Note</strong>: the actual DXF generation runs in your host app.
           Clicking Export dispatches a <code>${WIZARD_EXPORT_EVENT}</code> event with the
           full configuration and downloads it as a JSON sidecar for inspection.
         </div>`
    }
  `;

  // Stash a host-readable copy of the latest config and validation result.
  window.__dxfWizardResult = config;
}

function renderStatsBar(stats) {
  return `
    <div class="dxf-stats-bar">
      ${renderStatPill(tt("dxfStatStoreys", "Storeys"), stats.storeyCount)}
      ${renderStatPill(tt("dxfStatLayers", "Layers"), stats.layerCount)}
      ${renderStatPill(tt("dxfStatClasses", "Classes"), stats.includedClassCount)}
      ${renderStatPill(tt("dxfStatRooms", "Rooms"), stats.roomCount, stats.roomCount === "?" ? "muted" : null)}
      ${renderStatPill(tt("dxfStatItems", "Est. items"), stats.itemEstimate)}
    </div>
  `;
}

function renderStatPill(label, value, variant) {
  const cls = "dxf-stat-pill" + (variant ? " dxf-stat-" + variant : "");
  return `
    <div class="${cls}">
      <div class="dxf-stat-value">${escape(String(value))}</div>
      <div class="dxf-stat-label">${escape(label)}</div>
    </div>
  `;
}

function renderIssuesPanel(issues) {
  if (issues.length === 0) {
    return `
      <div class="dxf-issues dxf-issues-clean">
        ${tt("dxfAllPassed", "<strong>All checks passed.</strong> No issues detected with the configuration.")}
      </div>
    `;
  }
  const errors = issues.filter((i) => i.severity === "error");
  const warns = issues.filter((i) => i.severity === "warning");
  const notes = issues.filter((i) => i.severity === "note");

  const block = (list, kind, heading) => {
    if (list.length === 0) return "";
    return `
      <div class="dxf-issues dxf-issues-${kind}">
        <div class="dxf-issues-head">${escape(heading)} (${list.length})</div>
        <ul class="dxf-issues-list">
          ${list.map((i) => `<li>${escape(i.message)}</li>`).join("")}
        </ul>
      </div>
    `;
  };
  return block(errors, "error", tt("dxfMustFix", "Must fix")) +
    block(warns, "warn", tt("dxfWarnings", "Warnings")) +
    block(notes, "note", tt("dxfNotes", "Notes"));
}

function renderStoreysSummaryCard(config) {
  const rows = config.step1.map((s) => `
    <div class="dxf-sum-row">
      <span class="dxf-sum-key">${escape(s.name)}</span>
      <span class="dxf-sum-val">
        ${s.elevationMeters == null ? `<span class="dxf-muted">${escape(tt("dxfNoElevation", "no elevation"))}</span>` : `${s.elevationMeters.toFixed(3)} m`}
        &nbsp;·&nbsp; ${escape(tt("dxfCutMm", "cut {n} mm", { n: s.cutHeightMm }))}
      </span>
    </div>
  `).join("");
  return `
    <div class="dxf-summary-card">
      <div class="dxf-summary-head">${escape(tt("dxfStoreysN", "Storeys ({n})", { n: config.step1.length }))}</div>
      ${rows}
    </div>
  `;
}

function renderLayersSummaryCard(config, stats) {
  const byLayer = stats.byLayer;
  const lwLabel = (v) => {
    if (v === -3 || v == null) return tt("dxfDefaultLc", "default");
    const entry = LINEWEIGHTS.find((lw) => lw.v === v);
    return entry ? entry.label : `${v / 100} mm`;
  };
  const rows = [...byLayer.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([layer, info]) => `
    <div class="dxf-sum-row">
      <span class="dxf-sum-key">
        <span class="dxf-color-swatch" style="background:${escape(info.color)}"></span>
        ${escape(layer)}
      </span>
      <span class="dxf-sum-val dxf-muted">${escape(lwLabel(info.lineweight))} · ${escape(tt("dxfNClasses", "{n} class(es)", { n: info.classes.length }))}</span>
    </div>
  `).join("");
  return `
    <div class="dxf-summary-card">
      <div class="dxf-summary-head">
        ${escape(tt("dxfLayersN", "Layers ({n})", { n: byLayer.size }))}
        <span class="dxf-summary-sub">${escape(tt("dxfPresetIs", "preset: {name}", { name: config.step2.presetName }))}${config.step2.cutSplitEnabled ? escape(tt("dxfCutSplitOn", " · cut-split on")) : ""}</span>
      </div>
      ${rows}
    </div>
  `;
}

function renderRoomsSummaryCard(config) {
  if (!config.step3.enabled) {
    return `
      <div class="dxf-summary-card dxf-summary-muted">
        <div class="dxf-summary-head">${escape(tt("dxfStatRooms", "Rooms"))}</div>
        <div class="dxf-sum-row">
          <span class="dxf-sum-val dxf-muted">${escape(tt("dxfSpaceExcluded", "IFCSPACE excluded — no rooms will be drawn."))}</span>
        </div>
      </div>
    `;
  }
  const sel = config.step3.selection;
  const fmt = config.step3.format;
  const sampleArea = 12345.67;
  const sampleFormatted = formatAreaValue(sampleArea, fmt) + (fmt.showUnit && fmt.unitSuffix ? " " + fmt.unitSuffix : "");
  return `
    <div class="dxf-summary-card">
      <div class="dxf-summary-head">${escape(tt("dxfStatRooms", "Rooms"))}</div>
      <div class="dxf-sum-row">
        <span class="dxf-sum-key">${escape(tt("dxfNumber", "Number"))}</span>
        <span class="dxf-sum-val dxf-mono">${sel.number ? escape(sel.number) : `<span class="dxf-muted">${escape(tt("dxfNone", "(none)"))}</span>`}</span>
      </div>
      <div class="dxf-sum-row">
        <span class="dxf-sum-key">${escape(tt("dxfName", "Name"))}</span>
        <span class="dxf-sum-val dxf-mono">${sel.name ? escape(sel.name) : `<span class="dxf-muted">${escape(tt("dxfNone", "(none)"))}</span>`}</span>
      </div>
      <div class="dxf-sum-row">
        <span class="dxf-sum-key">${escape(tt("dxfArea", "Area"))}</span>
        <span class="dxf-sum-val dxf-mono">${sel.area ? escape(sel.area) : `<span class="dxf-muted">${escape(tt("dxfNone", "(none)"))}</span>`}</span>
      </div>
      <div class="dxf-sum-row">
        <span class="dxf-sum-key">${escape(tt("dxfFormatExample", "Format example"))}</span>
        <span class="dxf-sum-val dxf-mono">${escape(sampleFormatted)}</span>
      </div>
    </div>
  `;
}

function renderOutputSummaryCard(config) {
  const o = config.step4;
  const orient = config.orientation || {};
  const fileSample = o.filenames && o.filenames[0]
    ? (o.filenames.length === 1 ? o.filenames[0].file : `${o.filenames[0].file} … (${tt("dxfNFiles", "{n} files", { n: o.filenames.length })})`)
    : "—";
  const facadeNames = (config.facades || []).map((f) => f.name).join(", ") || tt("dxfNoneLc", "none");
  const planOrient = (orient.planMode === "north-up" ? tt("dxfNorthUpShort", "North up") : tt("dxfOriginalIfc", "Original IFC"))
    + (orient.source === "face" ? tt("dxfPickedFace", " · picked face") : "");
  const PLAN_FN = tt("dxfPlanFilename", "Plan filename");
  const rows = [
    [tt("dxfUnits", "Units"), o.units === "mm" ? tt("dxfMillimeters", "Millimeters") : tt("dxfMeters", "Meters")],
    [tt("dxfOriginShort", "Origin"), o.origin === "storey" ? tt("dxfOriginStorey", "Storey-local (0, 0 per floor)") : tt("dxfOriginWorld", "World (absolute)")],
    [tt("dxfMode", "Mode"), o.mode === "paper" ? tt("dxfModePaper", "Paper · {size} · 1 : {scale}", { size: o.sheetSize, scale: o.scale }) : tt("dxfModeModel", "Model space (raw)")],
    [tt("dxfPlanOrientation", "Plan orientation"), planOrient],
    [tt("dxfFacadesShort", "Façades"), facadeNames],
    [PLAN_FN, fileSample],
  ];
  return `
    <div class="dxf-summary-card">
      <div class="dxf-summary-head">${escape(tt("dxfStepOutput", "Output"))}</div>
      ${rows.map(([k, v]) => `
        <div class="dxf-sum-row">
          <span class="dxf-sum-key">${escape(k)}</span>
          <span class="dxf-sum-val ${k === PLAN_FN ? "dxf-mono" : ""}">${escape(v)}</span>
        </div>
      `).join("")}
    </div>
  `;
}

// Assembles the consolidated config from each step's collector.
function buildFinalConfig() {
  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    orientation: collectOrientation(),
    step1: collectStep1Result(),
    facades: collectFacades(),
    step2: collectStep2Result(),
    step3: collectStep3Result(),
    step4: collectStep4Result(),
  };
}

// North + plan-orientation mode (drives plan rotation and façade directions).
function collectOrientation() {
  const o = STATE.orientation;
  return {
    north: { x: o.north.x, z: o.north.z },
    source: o.source,
    planMode: o.planMode,
  };
}

// Selected façades only. Names fall back to the compass label.
function collectFacades() {
  return STATE.facades
    .filter((f) => f.selected)
    .map((f) => ({ key: f.key, name: f.name || f.label, alphaDeg: f.alphaDeg, selected: true }));
}

// Returns [{severity: 'error'|'warning'|'note', message: string}]
function validateConfig(config) {
  const issues = [];

  // ── Errors block export ────────────────────────────────────────
  // Empty layer names on included classes.
  for (const [cls, m] of Object.entries(config.step2.perClass)) {
    if (!m.layer || !m.layer.trim()) {
      issues.push({ severity: "error", message: tt("dxfErrLayerEmpty", "Layer name is empty for {cls}", { cls }) });
    }
    if (cls === "IFCSPACE" && (!m.labelLayer || !m.labelLayer.trim())) {
      issues.push({ severity: "error", message: tt("dxfErrLabelLayer", "IFCSPACE label layer is empty") });
    }
  }

  // Storeys with no elevation cannot have a cut plane.
  const noElev = config.step1.filter((s) => s.elevationMeters == null);
  if (noElev.length > 0) {
    issues.push({
      severity: "error",
      message: tt("dxfErrNoElev", "{n} selected storey(s) have no elevation. Cut plane Z is undefined: {list}", { n: noElev.length, list: noElev.map((s) => s.name).join(", ") }),
    });
  }

  // No layers at all = nothing to export.
  if (Object.keys(config.step2.perClass).length === 0) {
    issues.push({
      severity: "error",
      message: tt("dxfErrNoClasses", "No IFC classes are included. Enable at least one class in Step 2."),
    });
  }

  // Nothing selected in Views — no plans and no façades.
  const facadeCount = Array.isArray(config.facades) ? config.facades.length : 0;
  if (config.step1.length === 0 && facadeCount === 0) {
    issues.push({
      severity: "error",
      message: tt("dxfErrNothing", "Nothing selected in Views — pick at least one floor or façade."),
    });
  }

  // Façade handedness is untested — flag once so the result gets eyeballed.
  if (facadeCount > 0) {
    issues.push({
      severity: "note",
      message: tt("dxfNoteFacades", "{n} façade elevation(s) selected. Verify N/S/E/W aren't left-right mirrored; the handedness is provisional.", { n: facadeCount }),
    });
  }

  // ── Warnings allow export to proceed ───────────────────────────
  // IFCSPACE included but no room data.
  if (config.step2.perClass.IFCSPACE && !config.step3.enabled) {
    issues.push({
      severity: "warning",
      message: tt("dxfWarnNoProbe", "IFCSPACE is included but no rooms were probed; rooms will export as polygons only, without labels."),
    });
  }
  // IFCSPACE included, rooms probed, no labels selected.
  if (config.step3.enabled &&
    !config.step3.selection.number &&
    !config.step3.selection.name) {
    issues.push({
      severity: "warning",
      message: tt("dxfWarnNoLabel", "Neither number nor name is selected for room labels. Rooms will draw as outlines only."),
    });
  }
  // Area unselected.
  if (config.step3.enabled && !config.step3.selection.area) {
    issues.push({
      severity: "warning",
      message: tt("dxfWarnNoArea", "Room area attribute not selected. Labels will skip the area line."),
    });
  }
  // ── Notes ──────────────────────────────────────────────────────
  // World origin + many storeys far from world origin → CAD precision loss.
  if (config.step4.origin === "world") {
    issues.push({
      severity: "note",
      message: tt("dxfNoteWorld", "World origin selected. If your project is far from (0,0), CAD precision may degrade past ~10 km."),
    });
  }
  // Excluded classes are dropped entirely; layer "0" is reserved for
  // elements the engine cannot attribute to a class.

  return issues;
}

// Numerical and grouped stats used by the summary cards and the stats bar.
function computeStats(config) {
  // Unique layer names across all included classes (plus IFCSPACE label layer
  // and any auto-derived "-CUT" companions).
  const byLayer = new Map(); // layer -> { color, lineweight, classes: [] }
  const addLayer = (layer, color, lineweight, cls) => {
    if (!byLayer.has(layer)) byLayer.set(layer, { color, lineweight, classes: [] });
    byLayer.get(layer).classes.push(cls);
  };

  for (const [cls, m] of Object.entries(config.step2.perClass)) {
    const layer = m.layer || "(unnamed)";
    addLayer(layer, m.color, m.lineweight ?? -3, cls);
    if (cls === "IFCSPACE" && m.labelLayer) {
      addLayer(m.labelLayer, m.labelColor, m.labelLineweight ?? -3, "IFCSPACE (label)");
    }
    if (m.cut) {
      addLayer(m.cut.layer, m.cut.color, m.cut.lineweight, cls + " (cut)");
    }
  }
  // (Layer "0" is reserved for unmappable elements; excluded classes are
  // dropped entirely and contribute no layer.)

  // Item count estimate from STATE.classes (Step 2 catalog).
  let itemEstimate = 0;
  for (const c of STATE.classes) {
    if (config.step2.perClass[c.ifcClass]) itemEstimate += c.count;
  }

  // Room count — IFCSPACE row in the catalog.
  const spaceCount = STATE.classes.find((c) => c.ifcClass === "IFCSPACE")?.count;
  const roomCount = config.step2.perClass.IFCSPACE ? (spaceCount ?? "?") : 0;

  return {
    storeyCount: config.step1.length,
    layerCount: byLayer.size,
    includedClassCount: Object.keys(config.step2.perClass).length,
    roomCount,
    itemEstimate,
    byLayer,
  };
}

// Final action — dispatches the event, downloads the config JSON, flips
// the wizard to the success state.
function doExport() {
  const config = buildFinalConfig();
  const issues = validateConfig(config);
  const hasErrors = issues.some((i) => i.severity === "error");
  if (hasErrors) {
    console.warn("[DXF Wizard] export blocked by validation errors", issues);
    return;
  }

  config.issues = issues;

  // 1. Console log + global stash
  window.__dxfWizardResult = config;
  console.log("[DXF Wizard] Export config:", config);

  // 2. Download config JSON as sidecar
  triggerJsonDownload("IFC2DXF-export-config.json", config);

  // 3. Dispatch event for host app to listen to
  document.dispatchEvent(new CustomEvent(WIZARD_EXPORT_EVENT, { detail: config }));

  // 4. Flip Step 5 to success view
  STATE.exportTriggered = true;
  render();
}

function renderStep5Success() {
  const body = host.querySelector("[data-body]");
  const storeys = STATE.storeys.filter((s) => s.selected);
  const facades = STATE.facades.filter((f) => f.selected);

  const rowHtml = (attr, i, name) => `
    <div ${attr}="${i}" class="dxf-progress-row" style="display:flex; align-items:center; gap:10px; padding:6px 10px; background:var(--export-subtle, #fafafa); border-radius:4px;">
      <span data-icon style="display:inline-flex; align-items:center; width:18px; color:var(--export-muted, #64748b);">
        <i data-lucide="clock" style="width:16px; height:16px;"></i>
      </span>
      <span style="flex:1;">${escape(name)}</span>
      <span data-msg style="font-size:11px; color:var(--export-muted, #64748b);">${escape(tt("dxfQueued", "queued"))}</span>
    </div>
  `;

  body.innerHTML = `
    <div class="dxf-progress-warning" style="display:flex; gap:10px; align-items:flex-start; background:var(--export-warning-bg, #fff7d6); border:1px solid var(--export-warning-border, #f0c674); padding:10px 14px; border-radius:6px; margin-bottom:14px;">
      <i data-lucide="triangle-alert" style="width:20px; height:20px; color:var(--export-warning-text, #a47100); flex-shrink:0; margin-top:1px;"></i>
      <div>
        <strong>${escape(tt("dxfInProgress", "Export in progress — keep this window open."))}</strong>
        <div style="font-size:12px; color:var(--export-warning-text, #7a5d00); margin-top:2px;">
          ${escape(tt("dxfInProgressHint", "Closing the wizard or the browser tab will abort the export. Large models can take several minutes."))}
        </div>
      </div>
    </div>

    <div class="dxf-section">
      <div class="dxf-section-title">${escape(tt("dxfStatus", "Status"))}</div>
      <div data-progress-status class="dxf-progress-status" style="font-family:monospace; font-size:12px; padding:6px 10px; background:var(--export-inset, #f1f5f9); border-radius:4px;">
        ${escape(tt("dxfStarting", "Starting…"))}
      </div>
    </div>

    ${storeys.length ? `
      <div class="dxf-section dxf-section-divider">
        <div class="dxf-section-title">${escape(tt("dxfPlans", "Plans"))}</div>
        <div class="dxf-section-hint">${escape(tt("dxfPlanFiles", "{n} file(s) will be written.", { n: storeys.length }))}</div>
      </div>
      <div data-plan-list class="dxf-progress-list" style="display:flex; flex-direction:column; gap:4px;">
        ${storeys.map((s, i) => rowHtml("data-progress-storey", i, s.name)).join("")}
      </div>
    ` : ""}

    ${facades.length ? `
      <div class="dxf-section dxf-section-divider">
        <div class="dxf-section-title">${escape(tt("dxfFacadesTitle", "Facades"))}</div>
        <div class="dxf-section-hint">${escape(tt("dxfFacadeFiles", "{n} elevation file(s) will be written.", { n: facades.length }))}</div>
      </div>
      <div data-facade-list class="dxf-progress-list" style="display:flex; flex-direction:column; gap:4px;">
        ${facades.map((f, i) => rowHtml("data-progress-facade", i, f.name)).join("")}
      </div>
    ` : ""}

    <div class="dxf-success-actions" data-progress-actions style="margin-top:16px; display:none;">
      <button type="button" class="dxf-btn dxf-btn-primary" data-close-success>${escape(tt("dxfClose", "Close"))}</button>
    </div>
  `;

  attachProgressListeners(body);

  body.querySelector("[data-close-success]")?.addEventListener("click", closeDxfWizard);

  window.lucide?.createIcons();
}

function attachProgressListeners(body) {
  const statusEl = body.querySelector("[data-progress-status]");
  const planRows = body.querySelectorAll("[data-progress-storey]");
  const facRows = body.querySelectorAll("[data-progress-facade]");
  const actions = body.querySelector("[data-progress-actions]");

  function setStatus(text) { if (statusEl) statusEl.textContent = text; }

  function markRow(rows, idx, icon, msg, bg, color) {
    const row = rows[idx];
    if (!row) return;
    const iconHost = row.querySelector("[data-icon]");
    if (iconHost) {
      iconHost.style.color = color || "var(--export-muted, #64748b)";
      iconHost.innerHTML = `<i data-lucide="${icon}" style="width:16px; height:16px;"></i>`;
    }
    row.querySelector("[data-msg]").textContent = msg;
    if (bg) row.style.background = bg;
    window.lucide?.createIcons();
  }

  function finishQueued(rows, ok) {
    for (let i = 0; i < rows.length; i++) {
      const iconHost = rows[i]?.querySelector("[data-icon] i, [data-icon] svg");
      const stillQueued = iconHost && (
        iconHost.getAttribute?.("data-lucide") === "clock" ||
        iconHost.classList?.contains("lucide-clock")
      );
      if (stillQueued) {
        markRow(rows, i, ok ? "circle-check" : "circle-x", ok ? tt("dxfRowDone", "done") : tt("dxfRowFailed", "failed"),
          ok ? "var(--export-success-bg, #ecfdf5)" : "var(--export-error-bg, #fef2f2)", ok ? "var(--export-success-text, #10b981)" : "var(--export-error-text, #ef4444)");
      }
    }
  }

  let curPlan = -1, curFac = -1;

  function onProgress(e) {
    const msg = e.detail?.message || "";
    setStatus(msg);
    const pm = msg.match(/^Storey\s+(\d+)\s*\/\s*(\d+)\s*:/);
    if (pm) {
      const idx = parseInt(pm[1], 10) - 1;
      if (idx !== curPlan) {
        if (curPlan >= 0) markRow(planRows, curPlan, "circle-check", tt("dxfRowDone", "done"), "var(--export-success-bg, #ecfdf5)", "var(--export-success-text, #10b981)");
        curPlan = idx;
        markRow(planRows, curPlan, "loader-circle", tt("dxfRowProcessing", "processing…"), "var(--export-selection, #eff6ff)", "var(--export-link, #3b82f6)");
      }
      return;
    }
    const fm = msg.match(/^Fa(?:ç|c)ade\s+(\d+)\s*\/\s*(\d+)\s*:/);
    if (fm) {
      const idx = parseInt(fm[1], 10) - 1;
      if (idx !== curFac) {
        if (curFac >= 0) markRow(facRows, curFac, "circle-check", tt("dxfRowDone", "done"), "var(--export-success-bg, #ecfdf5)", "var(--export-success-text, #10b981)");
        curFac = idx;
        markRow(facRows, curFac, "loader-circle", tt("dxfRowProcessing", "processing…"), "var(--export-selection, #eff6ff)", "var(--export-link, #3b82f6)");
      }
    }
  }

  function onDone(e) {
    const result = e.detail?.result || {};
    if (curPlan >= 0) markRow(planRows, curPlan, "circle-check", tt("dxfRowDone", "done"), "var(--export-success-bg, #ecfdf5)", "var(--export-success-text, #10b981)");
    if (curFac >= 0) markRow(facRows, curFac, "circle-check", tt("dxfRowDone", "done"), "var(--export-success-bg, #ecfdf5)", "var(--export-success-text, #10b981)");
    finishQueued(planRows, !!result.ok);
    finishQueued(facRows, !!result.ok);
    setStatus(result.ok
      ? tt("dxfDoneStatus", "Done — {n} file(s) in {s}s", { n: result.filesWritten?.length || 0, s: (result.stats?.durationMs / 1000).toFixed(1) })
      : tt("dxfFailedStatus", "Failed — see console"));
    if (actions) actions.style.display = "flex";
    document.removeEventListener("dxf-export-progress", onProgress);
    document.removeEventListener("dxf-export-done", onDone);
  }

  document.addEventListener("dxf-export-progress", onProgress);
  document.addEventListener("dxf-export-done", onDone);
}

// ─── Navigation ──────────────────────────────────────────────────────────────
function refreshNav() {
  const back = host.querySelector("[data-back]");
  const next = host.querySelector("[data-next]");
  back.disabled = STATE.step <= 1 || (STATE.step === 5 && STATE.exportTriggered);
  next.disabled = !canAdvance();
  next.textContent = STATE.step >= STEP_LABELS.length ? tt("dxfExportDxf", "Export DXF") : tt("dxfNext", "Next") + " →";
  // Hide footer Next in success view — buttons live inside the success card.
  next.style.display = (STATE.step === 5 && STATE.exportTriggered) ? "none" : "";
}

function canAdvance() {
  if (STATE.step === 1) {
    return STATE.storeys.some((s) => s.selected) || STATE.facades.some((f) => f.selected);
  }
  if (STATE.step === 2) {
    return STATE.classesLoaded && Object.values(STATE.mapping).some((m) => m?.include);
  }
  if (STATE.step === 3) {
    // If IFCSPACE is excluded, this step is auto-pass.
    if (!STATE.mapping.IFCSPACE?.include) return true;
    if (!STATE.roomCandidatesLoaded) return false;
    // No IFCSPACE in model → also auto-pass.
    if (STATE.roomCandidates.length === 0) return true;
    // Otherwise at least number OR name must be picked (area is optional).
    return STATE.roomSelection.number !== null || STATE.roomSelection.name !== null;
  }
  if (STATE.step === 5) {
    // Block Export if there are validation errors. Re-run validation cheaply
    // every refreshNav call so live edits via Back update the button state.
    if (STATE.exportTriggered) return false;
    const issues = validateConfig(buildFinalConfig());
    return !issues.some((i) => i.severity === "error");
  }
  return true;
}

function onNext() {
  if (!canAdvance()) return;

  if (STATE.step === 1) {
    const result = collectStep1Result();
    window.__dxfWizardResult = { step1: result };
    console.log("[DXF Wizard] Step 1 result:", result);
    STATE.step = 2;
    render();
    return;
  }

  if (STATE.step === 2) {
    const result = collectStep2Result();
    window.__dxfWizardResult = { ...(window.__dxfWizardResult || {}), step2: result };
    console.log("[DXF Wizard] Step 2 result:", result);
    STATE.step = 3;
    render();
    return;
  }

  if (STATE.step === 3) {
    const result = collectStep3Result();
    window.__dxfWizardResult = { ...(window.__dxfWizardResult || {}), step3: result };
    console.log("[DXF Wizard] Step 3 result:", result);
    STATE.step = 4;
    render();
    return;
  }

  if (STATE.step === 4) {
    const result = collectStep4Result();
    window.__dxfWizardResult = { ...(window.__dxfWizardResult || {}), step4: result };
    console.log("[DXF Wizard] Step 4 result:", result);
    STATE.step = 5;
    render();
    return;
  }

  if (STATE.step === 5) {
    doExport();
    return;
  }
}

function onBack() {
  if (STATE.step > 1) {
    STATE.step -= 1;
    render();
  }
}

// ────────────────────────────────────────────────────────────────────────────
// PATCH for dxf-wizard.js — replace the existing `collectStep1Result()` with
// the version below. It adds a `topZ` field per selected storey, derived from
// the next storey's elevation (selected or not), with a default fallback for
// the topmost. dxf-collect.js uses topZ as the upper bound of the storey's Z-band.
// ────────────────────────────────────────────────────────────────────────────

// Default ceiling height (m) when the top storey has no storey above it.
// Mirrors dxf-collect.js. Lives at module scope.
const DEFAULT_TOP_STOREY_HEIGHT_M = 3.5;

// Returns the consolidated Step 1 output — the contract for downstream steps.
// Adds `topZ` so the Z-band collector can clip elements per storey instead of
// relying on IfcRelContainedInSpatialStructure (which authors mis-assign).
function collectStep1Result() {
  const useGlobal = STATE.globalCut.enabled;
  const globalMm = STATE.globalCut.mm;

  // For topZ adjacency we need to see EVERY storey's elevation, not just the
  // selected ones — an unselected first floor is still the ceiling of the
  // selected ground floor.
  const allElevationsAsc = STATE.storeys
    .map((s) => s.elevation)
    .filter((e) => e != null && Number.isFinite(e))
    .sort((a, b) => a - b);

  return STATE.storeys
    .filter((s) => s.selected)
    .map((s) => {
      const elev = s.elevation;
      const cutMm = useGlobal ? globalMm : s.cutHeightMm;
      let topZ = null;
      if (elev != null && Number.isFinite(elev)) {
        const EPS = 1e-4;
        const next = allElevationsAsc.find((e) => e > elev + EPS);
        topZ = next != null ? next : elev + DEFAULT_TOP_STOREY_HEIGHT_M;
      }
      return {
        id: s.id,
        name: s.name,
        elevationMeters: elev,
        cutHeightMm: cutMm,
        // Cut plane absolute Y (meters) — convenience for the projector.
        // null if storey elevation is unknown; downstream must handle that.
        cutPlaneZ:
          elev == null
            ? null
            : elev + cutMm / 1000,
        // Upper bound of this storey's Z-band. Used by dxf-collect.js to assign
        // elements geometrically rather than by IFC containment.
        topZ,
      };
    });
}


// Returns the consolidated Step 2 output — the layer mapping passed to the
// exporter. A class passes into `perClass` when its projection OR its cut
// layer is enabled; `projection: false` marks cut-only classes. Excluded
// classes are dropped entirely.
// When STATE.cutSplitEnabled, splittable classes carry a `cut` companion entry.
function collectStep2Result() {
  const out = {
    presetName: STATE.presetName,
    cutSplitEnabled: STATE.cutSplitEnabled,
    perClass: {},
  };
  for (const cls of Object.keys(STATE.mapping)) {
    const m = STATE.mapping[cls];
    if (!m) continue;

    // Active cut sub-entry? (independent of the main include flag)
    let cutEntry = null;
    if (STATE.cutSplitEnabled && SPLITTABLE_CUT_CLASSES.has(cls)) {
      const cut = m.cut || (m.include ? ensureCutEntry(cls) : m.cut);
      if (cut && cut.include !== false) {
        cutEntry = {
          layer: cut.layer,
          color: cut.color,
          lineweight: typeof cut.lineweight === "number" ? cut.lineweight : -3,
        };
      } else if (!cut && m.include) {
        cutEntry = deriveCutLayerEntry(m);
      }
    }

    // A class is exported when its projection is on OR its cut layer is on.
    // `projection: false` → engine skips it in the merged projection but
    // still runs the -CUT section (cut-only export).
    if (!m.include && !cutEntry) continue;

    const entry = {
      projection: !!m.include,
      layer: m.layer,
      color: m.color,
      lineweight: typeof m.lineweight === "number" ? m.lineweight : -3,
    };
    if (cls === "IFCSPACE") {
      entry.labelLayer = m.labelLayer;
      entry.labelColor = m.labelColor;
      entry.labelLineweight = typeof m.labelLineweight === "number" ? m.labelLineweight : -3;
    }
    if (cutEntry) entry.cut = cutEntry;
    out.perClass[cls] = entry;
  }

  // Façades ignore the plan include flags and use every mapped layer, so classes
  // never ticked for plans (e.g. roofs, which sit above the cut plane) still
  // appear in elevations. IFCSPACE is excluded — rooms don't belong on façades.
  out.allLayers = {};
  for (const cls of Object.keys(STATE.mapping)) {
    if (cls === "IFCSPACE") continue;
    const m = STATE.mapping[cls];
    if (!m || !m.layer) continue;
    out.allLayers[cls] = {
      projection: true,
      layer: m.layer,
      color: m.color,
      lineweight: typeof m.lineweight === "number" ? m.lineweight : -3,
    };
  }
  return out;
}

// Returns the consolidated Step 3 output — room attribute paths + formatting.
// `enabled` is false if IFCSPACE was excluded or no rooms exist; the exporter
// can use that as a hard skip.
function collectStep3Result() {
  const enabled = !!STATE.mapping.IFCSPACE?.include && STATE.roomCandidates.length > 0;
  return {
    enabled,
    selection: { ...STATE.roomSelection },
    format: { ...STATE.roomFormat },
    sampleSize: STATE.roomSamples.length,
  };
}

// Returns the consolidated Step 4 output — final DXF output settings.
// Drops paper-only fields when mode === "model". Resolves filenames using
// the template; the engine can use these directly when writing files.
function collectStep4Result() {
  const c = STATE.outputConfig;
  const out = {
    units: c.units,
    origin: c.origin,
    mode: c.mode,
    hiddenLines: true,   // always on — fused into main layers by the engine
    filenameTemplate: c.filenameTemplate,
    facadeFilenameTemplate: c.facadeFilenameTemplate,
    projectName: STATE.projectName,
    // Plan rotation derived from orientation (façades ignore this).
    rotateDeg: planRotationDeg(STATE.orientation.north, STATE.orientation.planMode),
    filenames: [],
    facadeFilenames: [],
  };
  if (c.mode === "paper") {
    out.sheetSize = c.sheetSize;
    out.sheetMm = SHEET_DIMENSIONS_MM[c.sheetSize];
    out.scale = c.scale;
  }
  // Pre-compute filenames for the exporter's convenience. One per storey.
  const storeys = STATE.storeys.filter((s) => s.selected);
  storeys.forEach((s, idx) => {
    out.filenames.push({
      file: resolveFilenameTemplate(c.filenameTemplate, { storey: s.name, index: idx + 1 }) + ".dxf",
      storeyIds: [s.id],
    });
  });
  // One per selected façade, keyed for the engine to match.
  const facs = STATE.facades.filter((f) => f.selected);
  facs.forEach((f, idx) => {
    out.facadeFilenames.push({
      file: resolveFilenameTemplate(c.facadeFilenameTemplate, { facade: f.name || f.label, index: idx + 1 }) + ".dxf",
      facadeKey: f.key,
    });
  });
  return out;
}

// ─── Utils ───────────────────────────────────────────────────────────────────
function formatElev(v) {
  if (v == null) return '<span class="dxf-muted">—</span>';
  return `${v.toFixed(3)} m`;
}

function clampInt(v, lo, hi) {
  let n = parseInt(v, 10);
  if (!Number.isFinite(n)) n = lo;
  return Math.min(hi, Math.max(lo, n));
}

function escape(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[c]));
}

// ─── Styles ──────────────────────────────────────────────────────────────────
let stylesInjected = false;
function injectStyles() {
  if (stylesInjected) return;
  stylesInjected = true;
  const el = document.createElement("style");
  el.id = "dxf-wizard-styles";
  el.textContent = CSS;
  document.head.appendChild(el);
}

const CSS = `
.dxf-wizard {
  position: fixed; inset: 0;
  background: rgba(15, 23, 42, 0.45);
  display: flex; align-items: center; justify-content: center;
  z-index: 9000;
  font-family: 'Inter', system-ui, -apple-system, sans-serif;
  color: var(--export-text, #1e293b);
}
.dxf-wizard.closed { display: none; }

.dxf-wizard-card {
  background: var(--export-surface, #fff);
  border-radius: 10px;
  width: 760px; max-width: 92vw;
  height: 850px;
  max-height: 88vh;
  display: flex; flex-direction: column;
  box-shadow: 0 20px 60px rgba(0,0,0,0.25);
  overflow: hidden;
}

.dxf-wizard-header {
  padding: 14px 18px;
  border-bottom: 1px solid var(--export-border, #e2e8f0);
  display: flex; justify-content: space-between; align-items: center;
  background: var(--export-subtle, #f8fafc);
}
.dxf-wizard-title { font-weight: 700; font-size: 14px; }
.dxf-wizard-close {
  background: transparent; border: none; cursor: pointer;
  font-size: 24px; line-height: 1; color: var(--export-muted, #64748b);
  width: 28px; height: 28px;
  border-radius: 4px;
}
.dxf-wizard-close:hover { color: var(--export-text, #1e293b); background: var(--export-inset, #f1f5f9); }

.dxf-wizard-stepper {
  padding: 12px 18px;
  border-bottom: 1px solid var(--export-border, #e2e8f0);
  display: flex; align-items: center; gap: 6px;
  background: var(--export-surface, #fff);
}
.dxf-step {
  display: flex; align-items: center; gap: 6px;
  color: var(--export-muted, #94a3b8); font-size: 11px; font-weight: 600;
  white-space: nowrap;
}
.dxf-step.active { color: var(--export-link, #2563eb); }
.dxf-step.done { color: var(--export-success-text, #10b981); }
.dxf-step-num {
  width: 20px; height: 20px;
  border-radius: 50%;
  background: var(--export-inset, #e2e8f0); color: var(--export-muted, #64748b);
  display: inline-flex; align-items: center; justify-content: center;
  font-weight: 700; font-size: 11px;
}
.dxf-step.active .dxf-step-num { background: #2563eb; color: #fff; }
.dxf-step.done .dxf-step-num { background: #10b981; color: #fff; }
.dxf-step-sep { flex: 1; height: 1px; background: var(--export-inset, #e2e8f0); min-width: 12px; }

.dxf-wizard-body {
  flex: 1; padding: 18px;
  overflow-y: auto;
  font-size: 13px;
  line-height: 1.5;
}

.dxf-section { margin-bottom: 12px; }
.dxf-section-title {
  font-weight: 700; font-size: 13px; color: var(--export-text, #1e293b); margin-bottom: 4px;
}
.dxf-section-hint { font-size: 11px; color: var(--export-muted, #64748b); }
.dxf-section-divider {
  margin-top: 18px; padding-top: 14px;
  border-top: 1px solid var(--export-border, #e2e8f0);
}

.dxf-storey-tools {
  display: flex; align-items: center; justify-content: flex-end;
  margin: 8px 0;
}

.dxf-storey-list { display: flex; flex-direction: column; gap: 1px; }
.dxf-storey-row {
  display: grid;
  grid-template-columns: 36px 1fr 110px 230px;
  gap: 12px;
  align-items: center;
  padding: 6px 8px;
  border-radius: 4px;
}
.dxf-storey-row:hover:not(.dxf-storey-head) { background: var(--export-subtle, #f8fafc); }
.dxf-storey-head {
  font-size: 10px; font-weight: 700;
  text-transform: uppercase; letter-spacing: 0.04em;
  color: var(--export-muted, #94a3b8);
  padding: 6px 8px;
  border-bottom: 1px solid var(--export-border, #e2e8f0);
  margin-bottom: 2px;
}
.dxf-storey-name {
  font-weight: 600;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.dxf-storey-elev {
  color: var(--export-secondary, #475569);
  font-variant-numeric: tabular-nums;
  font-family: ui-monospace, monospace;
  font-size: 12px;
}
.dxf-storey-cut { display: flex; align-items: center; gap: 6px; }
.dxf-storey-cut input,
.dxf-global-cut input {
  width: 90px; padding: 4px 6px;
  border: 1px solid var(--export-control-border, #cbd5e1); border-radius: 4px;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  text-align: right;
}
.dxf-storey-cut input:focus,
.dxf-global-cut input:focus {
  outline: none; border-color: #2563eb;
  box-shadow: 0 0 0 2px rgba(79, 70, 229, 0.15);
}
.dxf-storey-cut input:disabled,
.dxf-global-cut input:disabled {
  background: var(--export-inset, #f1f5f9); color: var(--export-muted, #94a3b8);
}
.dxf-unit { color: var(--export-muted, #94a3b8); font-size: 11px; }
.dxf-muted { color: var(--export-muted, #cbd5e1); }

.dxf-global-toggle { margin-bottom: 8px; }
.dxf-global-cut {
  display: inline-flex; align-items: center; gap: 6px;
  margin-left: 24px;
}
.dxf-disabled { opacity: 0.5; }

.dxf-check {
  display: inline-flex; align-items: center; gap: 6px;
  cursor: pointer; font-size: 12px; user-select: none;
}
.dxf-check input { accent-color: var(--export-primary, #111827); cursor: pointer; }

.dxf-tip {
  margin-top: 16px;
  background: var(--export-warning-bg, #fef9c3);
  border-left: 3px solid #f59e0b;
  padding: 10px 12px;
  font-size: 11px;
  line-height: 1.5;
  color: var(--export-warning-text, #713f12);
  border-radius: 0 4px 4px 0;
}
.dxf-tip code {
  background: rgba(0,0,0,0.05);
  padding: 0 4px; border-radius: 3px;
  font-family: ui-monospace, monospace;
}

.dxf-empty {
  padding: 40px;
  text-align: center;
  color: var(--export-muted, #94a3b8);
  font-style: italic;
}
.dxf-error { color: var(--export-error-text, #b91c1c); }

.dxf-wizard-footer {
  display: flex; justify-content: space-between; align-items: center;
  padding: 12px 18px;
  border-top: 1px solid var(--export-border, #e2e8f0);
  background: var(--export-subtle, #f8fafc);
}
.dxf-wizard-nav { display: flex; gap: 8px; }
.dxf-btn {
  padding: 7px 16px;
  font-size: 12px; font-weight: 600;
  border-radius: 4px; cursor: pointer;
  border: 1px solid transparent;
  transition: background-color 0.12s ease, color 0.12s ease;
}
.dxf-btn-primary { background: #2563eb; color: #fff; border-color: #1d4ed8; }
.dxf-btn-primary:hover:not(:disabled) { background: #1d4ed8; }
.dxf-btn-primary:disabled { background: var(--export-disabled, #cbd5e1); border-color: var(--export-control-border, #cbd5e1); color: #fff; cursor: not-allowed; }
.dxf-btn-secondary { background: var(--export-surface, #fff); color: var(--export-secondary, #475569); border-color: var(--export-control-border, #cbd5e1); }
.dxf-btn-secondary:hover:not(:disabled) { background: var(--export-inset, #f1f5f9); }
.dxf-btn-secondary:disabled { color: var(--export-muted, #cbd5e1); border-color: var(--export-border, #e2e8f0); cursor: not-allowed; }
.dxf-btn-ghost { background: transparent; color: var(--export-muted, #64748b); border-color: transparent; }
.dxf-btn-ghost:hover { color: var(--export-text, #1e293b); background: rgba(0,0,0,0.04); }
.dxf-btn-sm { padding: 5px 10px; font-size: 11px; }

/* ── Step 2 — Layer mapping ───────────────────────────────────────── */
.dxf-preset-bar {
  display: flex; align-items: center; justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  background: var(--export-subtle, #f8fafc);
  border: 1px solid var(--export-border, #e2e8f0);
  border-radius: 6px;
  margin: 8px 0 14px;
}
.dxf-preset-label {
  display: inline-flex; align-items: center; gap: 8px;
  font-size: 12px; font-weight: 600; color: var(--export-secondary, #475569);
}
.dxf-preset-label select {
  padding: 5px 8px;
  border: 1px solid var(--export-control-border, #cbd5e1); border-radius: 4px;
  background: var(--export-surface, #fff); font-size: 12px;
  cursor: pointer;
}
.dxf-preset-label select:focus {
  outline: none; border-color: #2563eb;
  box-shadow: 0 0 0 2px rgba(79, 70, 229, 0.15);
}
.dxf-preset-actions { display: flex; gap: 6px; }

.dxf-space-card {
  background: var(--export-subtle, #f8fafc);
  border: 1px solid var(--export-border, #e2e8f0);
  border-radius: 6px;
  padding: 12px;
  margin-bottom: 14px;
  position: relative;
}
.dxf-space-card-head {
  display: flex; align-items: center; justify-content: space-between;
  margin-bottom: 10px;
  gap: 10px;
}
.dxf-space-grid {
  display: grid;
  grid-template-columns: 1fr auto 1fr auto;
  gap: 8px 12px;
  align-items: center;
}
.dxf-space-field {
  display: flex; flex-direction: column; gap: 3px;
  min-width: 0;
}
.dxf-space-field:nth-child(2),
.dxf-space-field:nth-child(4) {
  flex-direction: row; align-items: center; gap: 6px;
}
.dxf-space-label {
  font-size: 10px; font-weight: 700;
  text-transform: uppercase; letter-spacing: 0.04em;
  color: var(--export-secondary, #475569);
}
.dxf-space-field input[type="text"] {
  padding: 5px 8px;
  border: 1px solid var(--export-border, #e2e8f0); border-radius: 4px;
  font-size: 12px; font-family: ui-monospace, monospace;
  background: var(--export-surface, #fff);
}
.dxf-space-field input[type="text"]:focus {
  outline: none; border-color: var(--export-control-border, #475569);
  box-shadow: 0 0 0 2px rgba(147, 51, 234, 0.2);
}
.dxf-space-field input[type="color"] {
  width: 32px; height: 28px; padding: 0;
  border: 1px solid var(--export-border, #e2e8f0); border-radius: 4px;
  background: var(--export-surface, #fff); cursor: pointer;
}

.dxf-class-list { display: flex; flex-direction: column; gap: 1px; }
.dxf-class-row {
  display: grid;
  grid-template-columns: 36px 1fr 50px 1fr 32px 90px;
  gap: 8px;
  align-items: center;
  padding: 5px 8px;
  border-radius: 4px;
  font-size: 12px;
}
.dxf-class-row:hover:not(.dxf-class-head) { background: var(--export-subtle, #f8fafc); }
.dxf-class-head {
  font-size: 10px; font-weight: 700;
  text-transform: uppercase; letter-spacing: 0.04em;
  color: var(--export-muted, #94a3b8);
  padding: 6px 8px;
  border-bottom: 1px solid var(--export-border, #e2e8f0);
  margin-bottom: 2px;
}
.dxf-class-name {
  font-family: ui-monospace, monospace;
  font-weight: 600;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  display: flex; align-items: center; gap: 6px;
}
.dxf-cut-tag {
  font-family: 'Inter', system-ui, sans-serif;
  font-size: 9px; font-weight: 700;
  background: var(--export-warning-bg, #fef3c7);
  color: var(--export-warning-text, #92400e);
  padding: 1px 5px;
  border-radius: 2px;
  border: 1px solid var(--export-warning-border, #fde68a);
  letter-spacing: 0.02em;
  flex-shrink: 0;
}
.dxf-class-count {
  color: var(--export-muted, #64748b);
  font-variant-numeric: tabular-nums;
  font-size: 11px;
  text-align: right;
}
.dxf-layer-input {
  padding: 4px 6px;
  border: 1px solid var(--export-control-border, #cbd5e1); border-radius: 4px;
  font-size: 12px; font-family: ui-monospace, monospace;
  background: var(--export-surface, #fff);
  min-width: 0;
}
.dxf-layer-input:focus {
  outline: none; border-color: #2563eb;
  box-shadow: 0 0 0 2px rgba(79, 70, 229, 0.15);
}
.dxf-color-input {
  width: 28px; height: 24px; padding: 0;
  border: 1px solid var(--export-control-border, #cbd5e1); border-radius: 3px;
  background: var(--export-surface, #fff); cursor: pointer;
}
/* Per-row color chip — same footprint as the old <input type="color"> */
.dxf-color-chip {
  width: 28px; height: 24px; padding: 0;
  border: 1px solid var(--export-control-border, #cbd5e1); border-radius: 3px;
  cursor: pointer; flex-shrink: 0;
  transition: transform 0.1s ease, border-color 0.12s ease;
}
.dxf-color-chip:hover { transform: scale(1.06); border-color: var(--export-control-border, #475569); }
/* Floating swatch palette (classifier/settings swatch pattern) */
.dxf-color-palette-pop {
  position: fixed; z-index: 100000;
  display: none;
  grid-template-columns: repeat(6, 24px);
  gap: 6px;
  padding: 8px;
  background: var(--export-surface, #ffffff);
  border: 1px solid var(--export-control-border, #cbd5e1); border-radius: 8px;
  box-shadow: 0 8px 24px rgba(15, 23, 42, 0.18);
}
.dxf-swatch {
  width: 24px; height: 24px; padding: 0;
  border-radius: 6px;
  border: 1.5px solid var(--export-control-border, #cbd5e1);
  cursor: pointer;
  transition: transform 0.1s ease, border-color 0.12s ease, box-shadow 0.12s ease;
}
.dxf-swatch:hover { transform: scale(1.06); border-color: var(--export-link, #111827); }
.dxf-swatch.selected {
  border-color: var(--export-link, #111827);
  box-shadow: 0 0 0 2px #ffffff inset, 0 0 0 1px #111827;
}
.dxf-lw-input {
  padding: 3px 4px;
  border: 1px solid var(--export-control-border, #cbd5e1); border-radius: 4px;
  background: var(--export-surface, #fff);
  font-size: 11px; font-family: ui-monospace, monospace;
  min-width: 0;
  cursor: pointer;
}
.dxf-lw-input:focus {
  outline: none; border-color: #2563eb;
  box-shadow: 0 0 0 2px rgba(79, 70, 229, 0.15);
}
.dxf-cut-split-row {
  align-items: flex-start;
  padding: 8px 12px;
  background: var(--export-warning-bg, #fffbeb);
  border: 1px solid var(--export-warning-border, #fde68a);
  border-radius: 6px;
  gap: 10px;
  font-size: 12px;
  margin: 8px 0;
}
.dxf-cut-split-row > input[type="checkbox"] { margin: 3px 0 0; flex-shrink: 0; accent-color: var(--export-primary, #111827); }
.dxf-cut-split-row > span { display: flex; flex-direction: column; gap: 3px; }
.dxf-cut-split-row code {
  background: rgba(0,0,0,0.06); padding: 0 4px; border-radius: 3px;
  font-family: ui-monospace, monospace;
}

/* IFCSPACE redesigned 2-column grid */
.dxf-space-grid-3col {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px 14px;
}
.dxf-space-group {
  display: flex; flex-direction: column; gap: 5px;
}
.dxf-space-row-inline {
  display: flex; align-items: center; gap: 6px;
}
.dxf-space-row-inline .dxf-lw-input { flex: 1 1 auto; }
.dxf-space-group input[type="text"] {
  padding: 5px 8px;
  border: 1px solid var(--export-border, #e2e8f0); border-radius: 4px;
  font-size: 12px; font-family: ui-monospace, monospace;
  background: var(--export-surface, #fff);
}
.dxf-space-group input[type="text"]:focus {
  outline: none; border-color: #9333ea;
  box-shadow: 0 0 0 2px rgba(147, 51, 234, 0.2);
}
.dxf-space-group input[type="color"] {
  width: 30px; height: 26px; padding: 0;
  border: 1px solid var(--export-border, #e2e8f0); border-radius: 4px;
  background: var(--export-surface, #fff); cursor: pointer; flex-shrink: 0;
}

/* Filename template */
.dxf-filename-section {
  margin: 10px 0 14px;
  padding: 12px;
  background: var(--export-subtle, #f8fafc);
  border: 1px dashed var(--export-control-border, #cbd5e1);
  border-radius: 6px;
}
.dxf-filename-input {
  width: 100%;
  padding: 6px 10px;
  border: 1px solid var(--export-control-border, #cbd5e1); border-radius: 4px;
  font-size: 12px; font-family: ui-monospace, monospace;
  background: var(--export-surface, #fff);
  margin: 4px 0 6px;
  box-sizing: border-box;
}
.dxf-filename-input:focus {
  outline: none; border-color: #2563eb;
  box-shadow: 0 0 0 2px rgba(79, 70, 229, 0.15);
}
.dxf-filename-preview {
  font-size: 11px;
  color: var(--export-success-text, #16a34a);
  font-family: ui-monospace, monospace;
  background: var(--export-surface, #fff);
  padding: 5px 8px;
  border-radius: 3px;
  border: 1px solid var(--export-border, #bbf7d0);
  word-break: break-all;
}
.dxf-filename-tokens {
  font-size: 10px;
  color: var(--export-muted, #64748b);
  margin-top: 6px;
}
.dxf-filename-tokens code {
  background: rgba(0,0,0,0.05);
  padding: 1px 5px; border-radius: 3px;
  font-family: ui-monospace, monospace;
  margin-right: 3px;
}

/* ── Step 3 — Room attribute mapping ──────────────────────────────── */
.dxf-attr-grid {
  display: flex; flex-direction: column; gap: 6px;
  margin-top: 8px;
}
.dxf-attr-row {
  display: grid;
  grid-template-columns: 90px 1fr 180px;
  gap: 10px;
  align-items: center;
  padding: 6px 10px;
  background: var(--export-subtle, #f8fafc);
  border: 1px solid var(--export-border, #e2e8f0);
  border-radius: 6px;
}
.dxf-attr-label {
  font-weight: 700; font-size: 12px;
  color: var(--export-secondary, #475569);
  text-transform: uppercase; letter-spacing: 0.03em;
}
.dxf-attr-row select {
  padding: 5px 8px;
  border: 1px solid var(--export-control-border, #cbd5e1); border-radius: 4px;
  background: var(--export-surface, #fff);
  font-size: 12px; font-family: ui-monospace, monospace;
  cursor: pointer;
  min-width: 0;
}
.dxf-attr-row select:focus {
  outline: none; border-color: #2563eb;
  box-shadow: 0 0 0 2px rgba(79, 70, 229, 0.15);
}
.dxf-attr-preview {
  font-size: 11px;
  color: var(--export-text, #1e293b);
  font-family: ui-monospace, monospace;
  background: var(--export-surface, #fff);
  padding: 4px 8px;
  border: 1px dashed var(--export-control-border, #cbd5e1);
  border-radius: 4px;
  white-space: nowrap;
  overflow: hidden; text-overflow: ellipsis;
}

.dxf-format-grid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 10px 14px;
  margin-top: 8px;
}
.dxf-format-field {
  display: flex; flex-direction: column; gap: 4px;
}
.dxf-format-label {
  font-size: 10px; font-weight: 700;
  text-transform: uppercase; letter-spacing: 0.04em;
  color: var(--export-muted, #64748b);
}
.dxf-format-field select,
.dxf-format-field input[type="text"] {
  padding: 5px 8px;
  border: 1px solid var(--export-control-border, #cbd5e1); border-radius: 4px;
  background: var(--export-surface, #fff); font-size: 12px;
}
.dxf-format-field select:focus,
.dxf-format-field input[type="text"]:focus {
  outline: none; border-color: #2563eb;
  box-shadow: 0 0 0 2px rgba(79, 70, 229, 0.15);
}
.dxf-format-field input[type="text"]:disabled {
  background: var(--export-inset, #f1f5f9); color: var(--export-muted, #94a3b8);
}
.dxf-unit-row {
  display: flex; align-items: center; gap: 8px;
}
.dxf-unit-row input[type="text"] {
  flex: 1 1 auto;
  min-width: 0;
}

.dxf-preview-grid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 10px;
  margin-top: 8px;
}
.dxf-preview-card {
  background: var(--export-surface, #fff);
  border: 1.5px solid var(--export-control-border, #cbd5e1);
  border-radius: 6px;
  padding: 14px 12px;
  min-height: 68px;
  display: flex; flex-direction: column; justify-content: center;
  text-align: center;
  font-family: 'Inter', system-ui, sans-serif;
}
.dxf-preview-line1 {
  font-size: 13px; font-weight: 700;
  color: var(--export-text, #1e293b);
  margin-bottom: 4px;
  word-break: break-word;
}
.dxf-preview-line2 {
  font-size: 12px;
  color: var(--export-muted, #64748b);
  font-variant-numeric: tabular-nums;
}

/* ── Step 4 — Output configuration ────────────────────────────────── */
.dxf-radio-group {
  display: flex; flex-direction: column; gap: 6px;
  margin-bottom: 4px;
}
.dxf-radio-card {
  display: flex; align-items: flex-start; gap: 10px;
  padding: 10px 12px;
  background: var(--export-surface, #fff);
  border: 1.5px solid var(--export-border, #e2e8f0);
  border-radius: 6px;
  cursor: pointer;
  transition: border-color 0.12s ease, background-color 0.12s ease;
}
.dxf-radio-card:hover { background: var(--export-subtle, #f8fafc); }
.dxf-radio-card.dxf-radio-checked {
  border-color: #2563eb;
  background: var(--export-selection, #eef2ff);
}
.dxf-radio-card input[type="radio"] {
  margin: 3px 0 0;
  accent-color: #2563eb;
  cursor: pointer;
  flex-shrink: 0;
}
.dxf-radio-content { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dxf-radio-title {
  font-size: 12px; font-weight: 700;
  color: var(--export-text, #1e293b);
}
.dxf-radio-sub {
  font-size: 11px;
  color: var(--export-muted, #64748b);
  line-height: 1.45;
}
.dxf-radio-card.dxf-radio-checked .dxf-radio-title { color: var(--export-link, #1e3a8a); }
.dxf-radio-card.dxf-radio-checked .dxf-radio-sub { color: var(--export-link, #1d4ed8); }

.dxf-paper-config {
  margin: 6px 0 0;
  padding: 10px 12px;
  background: var(--export-subtle, #f8fafc);
  border: 1px dashed var(--export-control-border, #cbd5e1);
  border-radius: 6px;
}
.dxf-paper-config.dxf-disabled {
  opacity: 0.4;
  pointer-events: none;
}
.dxf-paper-row {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 14px;
}

.dxf-checkbox-row {
  align-items: flex-start;
  padding: 10px 12px;
  background: var(--export-surface, #fff);
  border: 1.5px solid var(--export-border, #e2e8f0);
  border-radius: 6px;
  gap: 10px;
  font-size: 12px;
}
.dxf-checkbox-row > input[type="checkbox"] { margin: 3px 0 0; flex-shrink: 0; }
.dxf-checkbox-row > span {
  display: flex; flex-direction: column; gap: 3px;
}
.dxf-checkbox-sub {
  font-weight: 400;
  font-size: 11px;
  color: var(--export-muted, #64748b);
  line-height: 1.45;
}

/* ── Step 5 — Review & confirm ────────────────────────────────────── */
.dxf-stats-bar {
  display: grid;
  grid-template-columns: repeat(5, 1fr);
  gap: 8px;
  margin: 6px 0 12px;
}
.dxf-stat-pill {
  background: var(--export-selection, #eef2ff);
  border: 1px solid var(--export-border, #bfdbfe);
  border-radius: 6px;
  padding: 8px 10px;
  text-align: center;
}
.dxf-stat-value {
  font-size: 18px; font-weight: 800;
  color: var(--export-link, #1e3a8a);
  font-variant-numeric: tabular-nums;
  line-height: 1.1;
}
.dxf-stat-label {
  font-size: 10px; font-weight: 600;
  text-transform: uppercase; letter-spacing: 0.04em;
  color: var(--export-link, #2563eb);
  margin-top: 2px;
}
.dxf-stat-muted { background: var(--export-inset, #f1f5f9); border-color: var(--export-border, #e2e8f0); }
.dxf-stat-muted .dxf-stat-value { color: var(--export-secondary, #475569); }
.dxf-stat-muted .dxf-stat-label { color: var(--export-muted, #94a3b8); }

.dxf-issues {
  margin: 8px 0;
  padding: 10px 12px;
  border-radius: 6px;
  border-left-width: 4px;
  border-left-style: solid;
  font-size: 12px;
  line-height: 1.5;
}
.dxf-issues-clean { background: var(--export-success-bg, #f0fdf4); border-left-color: #16a34a; color: var(--export-success-text, #14532d); }
.dxf-issues-error { background: var(--export-error-bg, #fef2f2); border-left-color: #dc2626; color: var(--export-error-text, #7f1d1d); }
.dxf-issues-warn  { background: var(--export-warning-bg, #fefce8); border-left-color: #ca8a04; color: var(--export-warning-text, #713f12); }
.dxf-issues-note  { background: var(--export-inset, #f1f5f9); border-left-color: #64748b; color: var(--export-secondary, #334155); }
.dxf-issues-head {
  font-weight: 700; font-size: 11px;
  text-transform: uppercase; letter-spacing: 0.03em;
  margin-bottom: 4px;
}
.dxf-issues-list { margin: 0; padding-left: 18px; }
.dxf-issues-list li { margin: 2px 0; }

.dxf-summary-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
  margin-top: 10px;
}
.dxf-summary-card {
  background: var(--export-surface, #fff);
  border: 1px solid var(--export-border, #e2e8f0);
  border-radius: 6px;
  padding: 10px 12px;
  font-size: 12px;
}
.dxf-summary-muted { background: var(--export-subtle, #f8fafc); border-style: dashed; }
.dxf-summary-head {
  font-weight: 700; font-size: 12px;
  color: var(--export-text, #1e293b);
  margin-bottom: 6px;
  padding-bottom: 5px;
  border-bottom: 1px solid var(--export-border, #f1f5f9);
  display: flex; justify-content: space-between; align-items: baseline;
  gap: 8px;
}
.dxf-summary-sub {
  font-size: 10px; font-weight: 500;
  color: var(--export-muted, #94a3b8);
  text-transform: uppercase; letter-spacing: 0.03em;
}
.dxf-sum-row {
  display: flex; justify-content: space-between; align-items: center;
  gap: 10px;
  padding: 3px 0;
  font-size: 11px;
}
.dxf-sum-key {
  color: var(--export-secondary, #475569); font-weight: 600;
  display: flex; align-items: center; gap: 6px;
  min-width: 0;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.dxf-sum-val {
  color: var(--export-text, #1e293b);
  text-align: right;
  font-variant-numeric: tabular-nums;
  min-width: 0;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.dxf-mono { font-family: ui-monospace, monospace; }
.dxf-color-swatch {
  display: inline-block;
  width: 12px; height: 12px;
  border: 1px solid rgba(0,0,0,0.2);
  border-radius: 2px;
  flex-shrink: 0;
}

.dxf-tip-error {
  background: var(--export-error-bg, #fef2f2);
  border-left-color: #dc2626;
  color: var(--export-error-text, #7f1d1d);
}

.dxf-success {
  text-align: center;
  padding: 32px 24px;
}
.dxf-success-icon {
  display: inline-block;
  width: 48px; height: 48px;
  border-radius: 50%;
  background: #16a34a;
  color: #fff;
  font-weight: 800; font-size: 14px;
  line-height: 48px;
  margin-bottom: 14px;
}
.dxf-success-title {
  font-size: 18px; font-weight: 700;
  color: var(--export-text, #1e293b);
  margin-bottom: 8px;
}
.dxf-success-sub {
  font-size: 12px;
  color: var(--export-muted, #64748b);
  line-height: 1.6;
  max-width: 460px;
  margin: 0 auto 18px;
}
.dxf-success-sub code {
  background: var(--export-inset, #f1f5f9);
  padding: 1px 5px;
  border-radius: 3px;
  font-size: 11px;
}
.dxf-success-actions {
  display: flex; justify-content: center; gap: 8px;
}
`;
