// ============================================================
// IFC VIEWER MAIN MODULE
// ============================================================
// Refactor notes:
// - Behavior preserved: no function signatures or public runtime calls changed.
// - Refactor scope: formatting, logical section annotations, and explanatory comments.
// - Commit message: refactor: format viewer module and document responsibilities; no behavior changes.
// ============================================================

// ============================================================
// 1. IMPORTS
// ============================================================
import * as THREE from "three";
import * as OBC from "@thatopen/components";
import * as OBF from "@thatopen/components-front";
import * as WEBIFC from "web-ifc";
import * as BUI from "@thatopen/ui";
import { ViewportGizmo } from "three-viewport-gizmo";
import { aecGizmoOptions, createLoadCameraFramer } from "./viewer-navigation.js";
import { TransformControls } from "three/examples/jsm/controls/TransformControls.js";
import { openDxfWizard } from "./dxf-wizard.js";
import { initTabletUI, createTapTracker } from "./tablet-ui.js";
import "./tablet-ui.css";
let tabletUi = null;
const isTabletMode = () => document.documentElement.classList.contains("viewer-tablet");
// 3D export (js/webifc): mesh layer + scope resolution; console probes
// window.__expMeshProbe / window.__expCollectProbe
import "../js/webifc/exp-mesh.js";
import "../js/webifc/exp-collect.js";
import "../js/webifc/exp-engine.js"; // window.__expExportProbe
import "../js/webifc/exp-panel.js";  // window.__openExportPanel
// project-mode handoff from the Project Hub (?project=&open=), M1:
// resolves the folder, the .ltf and the shared frag helpers
import { initCdeViewer, offsetsEqual, cdeToast } from "../js/webifc/coo-cde.js";
// ONE IFC -> frag pipeline, shared with the Project Hub converter
// (js/hub/hub-convert.js via its worker build) and a future CLI.
import {
  FRAG_FORMAT_VERSION,
  WEB_IFC_SETTINGS,
  LARGE_COORD_LIMIT,
  configureImporter,
  readIfcSchema,
  normalizeIfc4x3SchemaInPlace,
  applyGeoOffsetInPlace as applyGeoOffsetToBytes,
} from "../js/webifc/ifc-convert.js";
// coordination project layer: loaded by IFC_Audit.html from ../js/webifc/
// (main.js sits elsewhere); accessed here only via window.__cooProject?.

document.getElementById("v3d-btn-dxf")?.addEventListener("click", () => {
  if (!state.currentModel) return;
  openDxfWizard({
    model: state.currentModel,
    spatialIndex: state.spatialIndex,
  });
});

// 3D Export (GLB / OBJ / STL): dialog lives in js/webifc/exp-panel.js
document.getElementById("v3d-btn-export3d")?.addEventListener("click", () => {
  if (!state.currentModel) return;
  window.__openExportPanel?.();
});

// Initialize ThatOpen UI web components (must run before any <bim-*> tags upgrade)
BUI.Manager.init();

// ============================================================
// 2. DOM REFERENCES
// ============================================================
const wrapper = document.getElementById("main-content-wrapper");
const appCont = document.getElementById("app-container");

const introSection = document.getElementById("top-intro-section");
const viewerSection = document.getElementById("viewer-3d-section");
const threeContainer = document.getElementById("three-container");

// UI text: window.t from js/common.js (current language, English fallback,
// {name} placeholders). Keys live in lang/<code>/ifc-viewer-audit.js.
function uiText(key, fallback, vars) {
  if (typeof window.t === "function") return window.t(key, fallback, vars);
  return String(fallback).replace(/\{(\w+)\}/g, (m, k) => (vars && vars[k] != null ? String(vars[k]) : m));
}

const navSetup = document.getElementById("nav-setup");
const navViewer = document.getElementById("nav-viewer");

const dropZone = document.getElementById("drop-zone-ifc");
const filePickerBtn = document.getElementById("file-picker-btn");
const fileInput = document.getElementById("fileInput");
const fileNameLabel = document.getElementById("ifc-file-name");
const loaderStatus = document.getElementById("ifc-loader-status");
const openViewerBtn = document.getElementById("open-viewer-btn");

const infoDate = document.getElementById("info-date");
const infoSize = document.getElementById("info-size");
const infoSchema = document.getElementById("info-schema");
const infoApp = document.getElementById("info-app");
const infoPerson = document.getElementById("info-person");
const infoUnits = document.getElementById("info-units");
const infoCoords = document.getElementById("info-coords");

const viewerFilename = document.getElementById("viewer-filename");
const viewerStatus = document.getElementById("viewer-status");
const viewerLoading = document.getElementById("viewer-loading");
const viewerLoadingText = document.getElementById("viewer-loading-text");
const dimensionLabels = document.getElementById("dimension-labels");
const propPopup = document.getElementById("prop-popup");
const propPopupContent = document.getElementById("prop-popup-content");
const propPopupClose = document.getElementById("prop-popup-close");
const propPopupResizeHandle = document.getElementById(
  "prop-popup-resize-handle",
);
const classifierPopup = document.getElementById("classifier-popup");
const classifierPopupContent = document.getElementById(
  "classifier-popup-content",
);
const classifierPopupClose = document.getElementById("classifier-popup-close");
// Filter shares the unified "Filter & Classifier" panel with the classifier.
const filterPopup = document.getElementById("classifier-popup");
const filterPopupContent = document.getElementById("filter-popup-content");
const filterPopupClose = null;
const settingsPopup = document.getElementById("settings-popup");
// Settings lives as a LEFT DOCK (same geometry as the clash/position docks).
// Re-parent to <body> so position:fixed cannot be trapped by a transformed
// ancestor inside the viewer section; the dock classes carry the slide.
if (settingsPopup) {
  settingsPopup.classList.add("clash-nav-popup");
  settingsPopup.classList.remove("settings-popup");
  document.body.appendChild(settingsPopup);
}
const settingsPopupContent = document.getElementById("settings-popup-content");
const settingsPopupClose = document.getElementById("settings-popup-close");

// Structure Inspector
const navTree = document.getElementById("nav-tree");
const treeSection = document.getElementById("tree-inspector-section");
const treeRoot = document.getElementById("tree-root");
const treeFilename = document.getElementById("tree-model-select");
const treePropContent = document.getElementById("tree-prop-content");
const treeBtnExpand = document.getElementById("tree-btn-expand");
const treeBtnCollapse = document.getElementById("tree-btn-collapse");

// ============================================================
// 3. APP STATE
// ============================================================
// Enhanced navigation (orbit around the clicked point): on by default; the
// user's choice is remembered in this browser.
const ENHANCED_NAV_KEY = "liteaeco_viewer_enhanced_nav";
function readEnhancedNav() {
  try { return localStorage.getItem(ENHANCED_NAV_KEY) !== "0"; } catch { return true; }
}
const state = {
  engineReady: true,
  loadedFile: null,
  modelLoaded: false,
  modelLoading: false,
  lastFileSelectionKey: "",
  propPanelTab: "properties", // "properties" | "quantities" — floating panel tab
  inspectorTab: "properties", // "properties" | "quantities" — structure-inspector right pane
  projectOffset: null, // THREE.Vector3 — shared shift for georeferenced models (LV95 etc.)
  modelDataBox: null,  // Box3 in model space, probed from data (pre-offset)
  // v7 coordination: every loaded model, keyed by modelId.
  // record: { model, root, file, fileName, visible, active }
  // state.currentModel/modelRoot stay as ACTIVE-model aliases; single-model
  // code paths keep working unchanged.
  models: new Map(),
  highlightedModel: null, // fragments model currently carrying the selection color
  dropMode: "viewer",      // "viewer" (single file) | "coordination" (queue)
  pendingCoordFiles: [],   // File[] collected in coordination mode
  suppressLoadCameraFits: false, // queue loading: skip per-model camera flights
  loadCameraRevision: 0, // user navigation invalidates pending initial framing
  loadQueueInfo: null,     // { index, total, name } while a load queue runs
  pendingCoordTags: new Map(), // fileKey -> discipline code chosen at queue time
  fcTab: "classifier", // unified panel tab: "classifier" | "filter"
  treeMode: "structure", // "structure" | "type" | "class" | "materials"
  lastFileSelectionAt: 0,
  currentModel: null,
  modelRoot: null,
  gridVisible: false,
  firstPerson: false, // first-person walk mode (WASD); never persisted
  enhancedNav: readEnhancedNav(), // raycast orbit pivot + click gizmo; ON by default, the user's choice is remembered
  metaInfo: {},
  sourceCounts: {}, // parsed entity counts from IFC text
  currentModelId: null, // stable id used by the fragments runtime/cache
  lastLoadSource: null, // "ifc" | "frag-file" | "frag-cache"

  // Structure Inspector
  selectedExpressID: null,
  selectedExpressIDs: [],
  highlightedExpressIDs: [],
  isolateActive: false,
  isolatedExpressIDs: [],
  isolatedByModel: null, // Map(model -> Set<id>) while the filter isolates across models
  userHiddenExpressIDs: new Set(),
  classifierReady: false,
  classifierBuilding: false,
  classifierMode: "IFCCLASS",
  classifierGroups: [],
  classifierGroupsByKey: new Map(),
  classifierActiveKeys: new Set(),
  classifierVisibleExpressIDs: null,
  classifierColorOverrides: new Map(), // classifier group key -> material override colour
  classifierColoredExpressIDs: new Set(), // express IDs currently reset/restored by colour overrides
  classifierPaletteOpenKey: null,
  classifierModelTags: new Map(), // model group key -> discipline tag code used for stable model colours
  // Filter panel (models → IFC classes → property → value groups)
  filterModelIds: null, // Set of model runtime ids in scope; null = all models
  filterClassSet: new Set(), // ticked IFC class names (e.g. "IFCDOOR")
  filterPropKey: null, // "attrs:" | "pset:<Set>" | "prop:<Name>" (any set)
  filterPropOptions: [], // [{ key, label, sub }] for the ticked classes
  filterPropSearch: "", // text in the property search box
  filterPropListOpen: false, // property list shown although one is chosen
  filterClasses: [], // [{ name, count, models }] over the models in scope
  filterGroups: [], // [{ key, prop, name, byModel: Map(model -> Set<id>), count }]
  filterGroupsByKey: new Map(),
  filterCollapsedProps: new Set(),
  filterShownCounts: new Map(), // prop name -> how many values are rendered (paged)
  filterActiveKeys: new Set(), // checked groups (drives isolate)
  filterColorOverrides: new Map(), // group key -> colour
  filterColoredExpressIDs: new Map(), // model -> Set<id> painted by the filter (incl. base coat)
  filterPaletteOpenKey: null,
  filterColorAllActive: false,
  filterIsolated: false,
  filterIsolatedProp: null, // property name currently isolated, if any
  filterBusy: "", // progress text while building groups
  filterCache: new Map(), // filterSpecKey() -> groups
  defaultHiddenExpressIDs: new Set(),
  spatialIndex: null, // { aggMap, containerMap, rootIDs, categoryById }
  psetIndex: null, // expressID -> [psetIDs]
  indexPromise: null, // in-flight structure index build (preload + lazy share)
  classifierPromise: null, // in-flight classifier build (preload + lazy share)
  typeNameMap: null, // numeric IFC code -> "IFCWALL"
  treeBuilt: false,
  treeRowsById: new Map(),
  treeExpandersById: new Map(),
  treeDataById: new Map(), // expressID -> { id, name, type, childIDs, guid }
  treePathByID: new Map(), // expressID -> [ancestorIDs..., self]

  // Highlight
  highlightOutline: null,
  selectionEdges: null, // accent-coloured edge overlay for the selected element

  // Rendering
  modelEdges: false, // Settings toggle — dark thin edge lines on the model
  distanceFog: false, // Settings toggle — fade distant geometry into the background. Not persisted.
  lightPreset: "flat", // Settings select — lighting rig preset
  headlight: true, // Settings toggle — camera-following point light (face gradients)
  shadows: false, // Settings toggle — directional key-light shadows
  sunDate: "equinox", // Settings select — "june" | "equinox" | "december" (solar model)
  sunTime: 14, // Settings range — local SOLAR time in hours (12 = sun due south/north)
  sunLatitude: 45, // site latitude, degrees (+N). From IfcSite RefLatitude when present
  sunNorthDeg: 0, // true north, degrees clockwise from project north (IFC +Y). From TrueNorth
  sunSiteSource: "default", // "default" | "ifc" | "user" — where lat/north came from
  sunPathVisible: false, // Settings toggle — 3D sun-path disc under the model (shadows on); hidden by default
  shadowDark: 25, // Settings range — dims the hemisphere fill while shadows are on
  ambientOcclusion: false, // Settings toggle — GTAO pass ("SHADOWS" aspects)
  clipBoxActive: false, // clipping box (6 planes) currently applied
  clipBoxPlanes: [], // SimplePlane refs belonging to the box
  doubleSided: true, // single-sided = backface culling on (faster); flip to
  // true if a model shows holes/inverted faces (bad winding)
  motionResolution: true, // Settings toggle — drop render resolution while the camera moves (only when frames are slow)
  maxPixelRatio: 0.75, // cap render resolution — default Low (0.75);
  // Settings → Render quality offers Performance (1) and Balanced (1.5).
  backgroundColor: document.documentElement.classList.contains("dark") ? "#2a2e37" : "#f3f4f6",
  backgroundFollowTheme: true, // explicit presets opt out until Follow app theme is selected
  backgroundTexture: null, // generated texture used by the horizon background preset
  horizonBackgroundPlane: null, // screen-filling gradient mesh used instead of scene.background texture
  orthographicCamera: false, // Settings toggle for OrthoPerspectiveCamera projection
  measurePrecision: 2, // decimals on measurement & auto-dim labels
  sectionFill: true, // fill clip-plane cuts with a solid colour cap
  sectionFillColor: "#9aa5b1",
  sectionFillOffset: -0.005, // push the cap this far off the cut (model units) so
  // it never sits coplanar with the clipped faces — kills the z-fight flicker
  sectionPlaceOffset: 0.01, // nudge a newly-placed plane this far off the picked
  // face along its outward normal, so the cut never lands coplanar (no flicker)
  measureMode: false,
  autoDimensionMode: false, // pick a face → auto-dimension its holes/extents
  axisMeasureMode: false, // pick a surface → clear distances on 3 axes
  areaMode: false, // pick a floor → room area, any other face → net face area
  measurePoints: [],
  measureLabels: [],
  measureGroup: null,
  clickGizmo: null,
  clickGizmoTimer: null,
  sectionMode: false,
  sectionPlane: null,
  userSectionPlane: null,
  horizontalPlane: null,
  sectionDragActive: false,
  lastPickPoint: null,
  lastPickNormal: null,
};

window.viewerState = state;
window.__appState = state;
window.__updateFragments = updateFragments;
window.selectByExpressID = selectByExpressID;

// ------------------------------------------------------------
// External Data overlay - viewer bridge (FEDERATED, Phase 3).
// ext-filter.js sends per-model groups [{ modelId, localIds, color }] so
// coloring and isolation work across the whole federation, independent of
// which model is active. The legacy flat form ([ids] / [{ids,color}]) is
// still accepted and maps to the active model (mixed-version tolerance).
// THREE, model handles and the fragment refresh stay owned by main.js.
// ------------------------------------------------------------
window.__extViewer = {
  federated: true, // ext-filter switches to per-model groups when set
  // native filter palette, shared so Filter External renders the exact
  // same colour picker (getters: the consts are declared further down)
  get palette() { return FILTER_COLOR_PALETTE; },
  get originalMaterial() { return CLASSIFIER_ORIGINAL_MATERIAL; },
  // overlay model id (IFC file name shape) -> loaded registry record.
  // Local alias fold on purpose: main.js must not import ext modules
  // (window-bridge architecture); mirrors ext-match normModelId.
  _rec(modelId) {
    if (!modelId) return null;
    const norm = (s) => String(s || "").toLowerCase()
      .replace(/\.(ifc|frag|frags)$/i, "")
      .replace(/_\d+_\d+$/, "")
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "");
    const want = norm(modelId);
    for (const [id, r] of state.models) {
      if (id === modelId || r.fileName === modelId) return r;
      if (norm(id) === want || norm(r.fileName) === want) return r;
    }
    return null;
  },
  // normalize any accepted shape to [{ model, ids, color }]
  _norm(arg) {
    const out = [];
    const list = Array.isArray(arg) ? arg : [];
    const perModel = list.length && typeof list[0] === "object" && list[0] !== null &&
      ("localIds" in list[0] || "modelId" in list[0]);
    if (perModel) {
      for (const g of list) {
        const rec = this._rec(g.modelId);
        const ids = (g.localIds || g.ids || []).map(Number).filter(Number.isFinite);
        if (rec?.model && ids.length) out.push({ model: rec.model, ids, color: g.color });
      }
    } else if (list.length && typeof list[0] === "object" && list[0] !== null) {
      // legacy [{ids,color}]: active model
      const model = state.currentModel;
      if (model) for (const g of list) {
        const ids = (g.ids || []).map(Number).filter(Number.isFinite);
        if (ids.length) out.push({ model, ids, color: g.color });
      }
    } else {
      // legacy flat id array: active model
      const model = state.currentModel;
      const ids = list.map(Number).filter(Number.isFinite);
      if (model && ids.length) out.push({ model, ids, color: null });
    }
    return out;
  },
  async isolate(arg) {
    const groups = this._norm(arg);
    if (!groups.length) return;
    // isolation is federation-wide: every loaded model hides first, only
    // the listed elements per model come back
    for (const [, r] of state.models) {
      if (r.model) _visAtRegister.delete(r.model); // a full pass next time
      try { await r.model?.setVisible?.(undefined, false); } catch { /* per-model best effort */ }
    }
    for (const g of groups) {
      try { if (g.model?.setVisible) await g.model.setVisible(g.ids, true); } catch { /* ditto */ }
    }
    updateFragments(true);
  },
  async showAll() {
    for (const [, r] of state.models) {
      if (r.model) _visAtRegister.delete(r.model);
      try { await r.model?.resetVisible?.(); } catch { /* per-model best effort */ }
    }
    updateFragments(true);
  },
  // groups: [{ modelId, localIds, color }] (federated) or legacy
  // [{ ids, color }] (active model); baseCoat greys the rest of every
  // model that received at least one colored element
  async color(groupsIn, baseCoat) {
    await this.clearColor(false);
    const groups = this._norm(groupsIn);
    if (!groups.length) { updateFragments(true); return; }
    const seenByModel = new Map(); // model -> Set(ids colored)
    for (const g of groups) {
      if (!g.model?.setColor) continue;
      let seen = seenByModel.get(g.model);
      if (!seen) { seen = new Set(); seenByModel.set(g.model, seen); }
      const fresh = g.ids.filter((id) => !seen.has(id));
      fresh.forEach((id) => seen.add(id));
      if (fresh.length) await g.model.setColor(fresh, new THREE.Color(g.color));
    }
    for (const [model, seen] of seenByModel) {
      this._colored.push({ model, ids: [...seen] });
      if (baseCoat && seen.size) {
        const all = await getFilterAllModelIds(model);
        const rest = all.filter((id) => !seen.has(id));
        if (rest.length) {
          await model.setColor(rest, new THREE.Color(baseCoat));
          const entry = this._colored[this._colored.length - 1];
          entry.ids = entry.ids.concat(rest);
        }
      }
    }
    updateFragments(true);
  },
  async clearColor(refresh = true) {
    for (const entry of this._colored) {
      const m = entry.model;
      if (!m || !entry.ids.length) continue;
      try {
        if (m.resetHighlight) await m.resetHighlight(entry.ids);
        else if (m.resetColor) await m.resetColor(entry.ids);
      } catch { /* model may have been unloaded */ }
    }
    this._colored = [];
    if (refresh) updateFragments(false);
  },
  _colored: [], // [{ model, ids }]
};

/**
 * Returns true when the viewer camera is currently using orthographic projection.
 */
function isOrthographicCameraActive() {
  return world?.camera?.projection?.current === "Orthographic";
}

/**
 * Rebinds loaded fragment models to the active Three.js camera.
 * OrthoPerspectiveCamera can swap the internal camera when projection changes,
 * so every loaded model needs to receive the new camera reference.
 */
function refreshLoadedModelCameras(force = true) {
  const cam = world?.camera?.three;
  if (!cam) return;

  try {
    state.currentModel?.useCamera?.(cam);
    for (const [, model] of fragments?.list || []) model?.useCamera?.(cam);
    fragments?.core?.update?.(!!force);
  } catch (err) {
    console.warn("[Camera] Could not refresh fragment camera bindings:", err);
  }
}

/**
 * Keeps secondary viewer helpers in sync after the active camera object changes.
 */
function handleViewerCameraChanged() {
  state.orthographicCamera = isOrthographicCameraActive();
  refreshLoadedModelCameras(true);
  resetViewCubeGizmoForActiveCamera();
  applyCurrentBackgroundToScene(false);
  updateMeasureLabels();
  updateGizmoScales();
  // Postproduction passes hold their own camera reference — rebind it after
  // Perspective ⇄ Orthographic switches or edges render with a stale camera.
  world?.renderer?.postproduction?.updateCamera?.();
  if (world?.renderer?.update) world.renderer.update();
}

/**
 * Switches between Perspective and Orthographic projections from Settings.
 */
function setOrthographicCamera(enabled) {
  if (state.firstPerson) setFirstPerson(false);
  const projection = world?.camera?.projection;
  if (!projection || typeof projection.set !== "function") {
    state.orthographicCamera = false;
    console.warn(
      "[Camera] Orthographic projection is unavailable. Use OBC.OrthoPerspectiveCamera to enable this setting.",
    );
    return false;
  }

  const nextProjection = enabled ? "Orthographic" : "Perspective";

  // First-person navigation is not compatible with orthographic projection in
  // That Open's OrthoPerspectiveCamera. This viewer normally uses Orbit, but
  // the guard keeps the toggle safe if another module changes the mode later.
  if (enabled && world?.camera?.mode?.id === "FirstPerson") {
    try {
      world.camera.set?.("Orbit");
    } catch (err) {
      console.warn("[Camera] Could not leave FirstPerson mode:", err);
    }
  }

  projection.set(nextProjection);
  state.orthographicCamera = isOrthographicCameraActive();
  handleViewerCameraChanged();
  return state.orthographicCamera;
}
window.setOrthographicCamera = setOrthographicCamera;

// ============================================================
// MODEL EDGES (Postproduction)
// ============================================================
// Edges should paint the IFC model only — the grid, gizmos, section caps,
// selection overlays, etc. look strange under the pen pass. We tag those
// "helper" objects and push their materials into
// postproduction.basePass.isolatedMaterials (the same mechanism the official
// PostproductionRenderer tutorial uses for its grid): the base pass still
// draws them normally, but the edge/AO detectors skip them entirely.
// Registration survives material disposal/recreation (recolorGrid rebuilds
// the grid mesh) because we re-scan the scene on every refresh.
const EDGE_HELPER_TAG = "__excludeFromModelEdges";
let edgePassesReady = false;

// Postproduction passes (basePass, excludedObjectsPass) are created lazily by
// the renderer — touching their getters before components.init()/first update
// throws "Base pass not initialized". So registration only TAGS the object;
// material wiring happens in refreshEdgeExclusions, which is throw-safe and
// re-run whenever model edges are (re)enabled.
function registerEdgeExclusion(object) {
  if (!object) return;
  object.userData = object.userData || {};
  object.userData[EDGE_HELPER_TAG] = true;
  if (state.modelEdges && edgePassesReady) refreshEdgeExclusions();
}

function refreshEdgeExclusions() {
  const pp = world?.renderer?.postproduction;
  if (!pp) return false;

  let isolated = null;
  try {
    // This getter throws until the postproduction pipeline is initialized.
    isolated = pp.basePass?.isolatedMaterials;
  } catch (_err) {
    edgePassesReady = false;
    return false;
  }
  edgePassesReady = true;
  if (!Array.isArray(isolated)) return false;

  // Match the docs example exactly: isolatedMaterials only. The base pass
  // still draws these materials normally, but the edge/AO detectors skip
  // them. Do NOT use excludedObjectsPass here — it re-renders the excluded
  // objects in a separate composited pass, which made the screen-filling
  // horizon-background plane (and other transparent helpers) draw ON TOP of
  // the grid as a translucent film.
  // Rebuild from scratch so materials from disposed helpers (old section caps,
  // outlines, markers) drop out instead of accumulating — an ever-growing array
  // here makes every refresh, and the edge pass itself, progressively slower and
  // it never recovers until reload.
  isolated.length = 0;
  const seen = new Set();
  const visit = (obj) => {
    if (!obj?.material) return;
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const m of mats) {
      if (m && !seen.has(m)) { seen.add(m); isolated.push(m); }
    }
  };

  // Walk the scene; any subtree tagged as a helper gets isolated.
  scene3?.traverse?.((obj) => {
    let cur = obj;
    while (cur) {
      if (cur.userData?.[EDGE_HELPER_TAG]) {
        visit(obj);
        return;
      }
      cur = cur.parent;
    }
  });
  return true;
}

// OBF naming trap: in PostproductionAspect, "SHADOWS" is the AO pass, not
// light shadows. Style is a pure function of the two Settings toggles.
function desiredPPStyle() {
  const A = OBF?.PostproductionAspect;
  if (!A) return null;
  if (state.modelEdges && state.ambientOcclusion) return A.COLOR_PEN_SHADOWS;
  if (state.modelEdges) return A.COLOR_PEN;
  if (state.ambientOcclusion) return A.COLOR_SHADOWS;
  return A.COLOR;
}

// (Re)applies the postproduction pipeline for the current edges/AO state.
// Retries once shortly if the pipeline is not initialized yet.
function applyPPState() {
  const pp = world?.renderer?.postproduction;
  if (!pp) return false;
  const wantOn = state.modelEdges || state.ambientOcclusion;
  try {
    if (!wantOn) {
      if (OBF?.PostproductionAspect) pp.style = OBF.PostproductionAspect.COLOR;
      pp.enabled = false;
      return true;
    }
    pp.enabled = true;
    const style = desiredPPStyle();
    if (style != null) pp.style = style;
    if (state.modelEdges) {
      const edges = pp.edgesPass; // getter throws before pipeline init
      if (edges) {
        edges.color?.set?.("#1f2937"); // dark slate
        if ("width" in edges) edges.width = 1; // thin
        if (OBF?.EdgeDetectionPassMode && "mode" in edges) {
          edges.mode = OBF.EdgeDetectionPassMode.DEFAULT;
        }
      }
    }
    if (state.ambientOcclusion) {
      const ao = pp.aoPass; // getter throws before pipeline init
      if (ao) {
        // screenSpaceRadius makes the GTAO radius resolution-relative, which
        // holds up across room-scale and site-scale federations alike
        const params = { ...pp.defaultAoParameters, screenSpaceRadius: true };
        ao.updateGtaoMaterial?.(params);
        // GTAO is a noisy stochastic pass — without the Poisson-disk denoise
        // it reads as pixelated. Same values as the ThatOpen tutorial.
        ao.updatePdMaterial?.({
          lumaPhi: 10,
          depthPhi: 2,
          normalPhi: 3,
          radius: 4,
          radiusExponent: 1,
          rings: 2,
          samples: 16,
        });
        if ("blendIntensity" in ao) ao.blendIntensity = 0.75;
      }
    }
    // excludedObjectsPass re-composites excluded objects over the frame —
    // that pass is what painted a transparent film over the grid. Keep it
    // off; isolatedMaterials (set in refreshEdgeExclusions) is sufficient.
    if ("excludedObjectsEnabled" in pp) pp.excludedObjectsEnabled = false;
    applySmaaForQuality();
    refreshEdgeExclusions();
    pp.updateCamera?.();
    return true;
  } catch (err) {
    console.warn("[PP] Pipeline not ready, retrying…", err?.message);
    window.setTimeout(() => {
      if (state.modelEdges || state.ambientOcclusion) applyPPState();
    }, 250);
    return false;
  }
}

/**
 * Toggles dark thin edge lines on the model via the PostproductionRenderer
 * edge-detection pass (COLOR_PEN style = normal colours + pen edges).
 * Helpers tagged via registerEdgeExclusion bypass the effect.
 */
function setModelEdges(on) {
  const pp = world?.renderer?.postproduction;
  if (!pp) {
    state.modelEdges = false;
    console.warn(
      "[Edges] Postproduction unavailable, install @thatopen/components-front.",
    );
    return false;
  }

  state.modelEdges = !!on;
  applyPPState();
  edgesSuspended = false;
  if (edgeRestTimer) {
    window.clearTimeout(edgeRestTimer);
    edgeRestTimer = null;
  }
  if (world?.renderer?.update) world.renderer.update();
  return state.modelEdges;
}
window.setModelEdges = setModelEdges;

// AO toggle — shares the pipeline and the motion suspension with edges
function setAmbientOcclusion(on) {
  const pp = world?.renderer?.postproduction;
  if (!pp) {
    state.ambientOcclusion = false;
    return false;
  }
  state.ambientOcclusion = !!on;
  applyPPState();
  if (world?.renderer?.update) world.renderer.update();
  return state.ambientOcclusion;
}
window.setAmbientOcclusion = setAmbientOcclusion;

// ------------------------------------------------------------
// Edges at rest: the COLOR_PEN edge pass is expensive on big
// federations, so while the camera moves the pipeline drops to the
// plain COLOR style and the pen edges return ~250ms after motion
// stops. Wired into camera controls in initEngine (same events the
// section-overlay hide/restore uses). Only active while the
// Settings toggle is on; setModelEdges(false) fully wins.
// ------------------------------------------------------------
const EDGE_REST_DELAY = 250;
let edgeRestTimer = null;
let edgesSuspended = false;

function suspendEdgesForMotion() {
  // suspends the whole pen/AO pass set during camera motion
  if (!state.modelEdges && !state.ambientOcclusion) return;
  if (edgeRestTimer) {
    window.clearTimeout(edgeRestTimer);
    edgeRestTimer = null;
  }
  if (edgesSuspended) return;
  const pp = world?.renderer?.postproduction;
  if (!pp) return;
  try {
    if (OBF?.PostproductionAspect) pp.style = OBF.PostproductionAspect.COLOR;
    edgesSuspended = true;
  } catch (_err) {
    /* pipeline not ready — nothing to suspend */
  }
}

function scheduleEdgeRestore() {
  if ((!state.modelEdges && !state.ambientOcclusion) || !edgesSuspended) return;
  if (edgeRestTimer) window.clearTimeout(edgeRestTimer);
  edgeRestTimer = window.setTimeout(() => {
    edgeRestTimer = null;
    if ((!state.modelEdges && !state.ambientOcclusion) || !edgesSuspended) return;
    const pp = world?.renderer?.postproduction;
    if (!pp) return;
    try {
      const style = desiredPPStyle();
      if (style != null) pp.style = style;
      edgesSuspended = false;
      pp.updateCamera?.();
      if (world?.renderer?.update) world.renderer.update();
    } catch (_err) {
      /* retry on the next motion cycle */
    }
  }, EDGE_REST_DELAY);
}

// ============================================================
// 4. ENGINE SETUP
// ============================================================
const components = new OBC.Components();
const worlds = components.get(OBC.Worlds);
const world = worlds.create();

world.scene = new OBC.SimpleScene(components);
// PostproductionRenderer (from @thatopen/components-front) adds GPU passes
// (edge detection, AO, SMAA) on top of the base render. It is a drop-in
// SimpleRenderer replacement; postproduction stays OFF until the Settings
// "Model edges" toggle enables it, so default cost is unchanged.
const ViewerRendererCtor = OBF?.PostproductionRenderer || OBC.SimpleRenderer;
// Dual-GPU laptops: without an explicit preference the browser hands out the
// power-saving (integrated) GPU. Parameters are forwarded to WebGLRenderer.
world.renderer = new ViewerRendererCtor(components, threeContainer, {
  powerPreference: "high-performance",
});
if (!OBF?.PostproductionRenderer) {
  console.warn(
    "[Renderer] OBF.PostproductionRenderer unavailable, model edges setting disabled.",
  );
}
world.renderer.showLogo = false;
// three.js will not honour material.clippingPlanes unless this is on.
// SimpleRenderer does not set it, so the section plane never cut anything.
world.renderer.three.localClippingEnabled = true;

// Motion-resolution: lower cap used while the camera moves, per quality level.
// Low 0.75 -> 0.5, Performance 1 -> 0.6, Balanced 1.5 -> 1.0.
// 0.5 is the floor: below it motion turns blocky and shimmers.
const MOTION_PIXEL_CAP = { 0.75: 0.5, 1: 0.6, 1.5: 1 };
let motionResReduced = false; // true while the motion cap is applied
function motionPixelCap() {
  const rest = Number(state.maxPixelRatio) || 1;
  return MOTION_PIXEL_CAP[rest] ?? Math.max(0.5, rest * 0.65);
}
function effectivePixelCap() {
  return motionResReduced ? motionPixelCap() : state.maxPixelRatio;
}

// Performance: hard-cap the render resolution. On Hi-DPI/Retina displays the
// renderer draws devicePixelRatio² as many pixels (4× on a 2× display, more on
// 4K), and that fragment/shading cost scales with scene complexity — the
// single biggest GPU drain on heavy models. Wrapping setPixelRatio clamps it at
// the source, so no internal call (e.g. SimpleRenderer's resize) can push it
// back to the full ratio. Tune via state.maxPixelRatio, then re-apply with
// world.renderer.three.setPixelRatio(window.devicePixelRatio).
{
  const _three = world.renderer.three;
  const _setPixelRatio = _three.setPixelRatio.bind(_three);
  _three.setPixelRatio = (r) =>
    _setPixelRatio(Math.min(r || 1, effectivePixelCap()));
  _three.setPixelRatio(window.devicePixelRatio || 1);
}
// Use That Open's dual projection camera when available so the Settings
// checkbox can switch between Perspective and Orthographic without rebuilding
// the scene. Keep a SimpleCamera fallback for older @thatopen/components builds.
const ViewerCameraCtor = OBC.OrthoPerspectiveCamera || OBC.SimpleCamera;
world.camera = new ViewerCameraCtor(components);

// Zooming into a clash region put geometry INSIDE the default near plane —
// everything close to the camera was clipped away and the collision itself
// became invisible. Pull the near plane in (5 cm) and let the controls dolly
// all the way there. Applied to every camera the OrthoPerspectiveCamera may
// swap in (perspective <-> ortho keep separate three cameras).
function applyNearPlaneFix() {
  try {
    const cam = world?.camera?.three;
    if (cam?.isPerspectiveCamera && cam.near > 0.05) {
      cam.near = 0.05;
      cam.updateProjectionMatrix();
    }
    const controls = world?.camera?.controls;
    if (controls) {
      if ("minDistance" in controls) controls.minDistance = 0.1;
      if ("dollyToCursor" in controls) controls.dollyToCursor = true;
    }
  } catch (err) {
    console.warn("[Camera] near-plane fix failed", err);
  }
}
applyNearPlaneFix();
world.camera?.projection?.onChanged?.add?.(() => applyNearPlaneFix());

if (!OBC.OrthoPerspectiveCamera) {
  console.warn(
    "[Camera] OBC.OrthoPerspectiveCamera is not available in this @thatopen/components build; orthographic toggle will be disabled.",
  );
}

const fragments = components.get(OBC.FragmentsManager);
const ifcLoader = components.get(OBC.IfcLoader);
// OBC.Classifier reads fragments.list in its constructor → throws
// "FragmentsManager not initialized" if built before fragments.init().
let _classifier = null;
/**
 * Lazily resolves the ThatOpen classifier after the fragments manager has been initialized.
 */
function getClassifier() {
  if (!_classifier && fragments.initialized) {
    _classifier = components.get(OBC.Classifier);
  }
  return _classifier;
}
const classifier = new Proxy(
  {},
  {
    get(_t, prop) {
      const c = getClassifier();
      if (!c) return undefined;
      const v = c[prop];
      return typeof v === "function" ? v.bind(c) : v;
    },
  },
);

components.init();

// coordination modules (BCF, …) live in js/webifc and cannot import the
// engine directly — hand them the live context + a selection-guids helper
window.__cooBcfCtx = {
  components,
  world,
  OBC,
  OBF,
  THREE,
  // ---- view state for issue context (BCF viewpoint enrichment) ----
  // visible models: name + discipline + fingerprint (size/mtime of the
  // source file, same fields the clash cache uses to detect re-exports)
  visibleModels: () => {
    const out = [];
    for (const [id, r] of state.models) {
      if (!r?.visible) continue; // registry visibility flag (same as raycast/root filters)
      out.push({
        id,
        fileName: r?.fileName || id,
        tag: r?.tag || r?.discipline || "",
        size: r?.file?.size ?? null,
        lastModified: r?.file?.lastModified ?? null,
      });
    }
    return out;
  },
  // user section planes (not the 6 planes of a clipping box), as
  // {normal:[x,y,z], point:[x,y,z]} in scene coordinates
  clippingPlanes: () => {
    const out = [];
    if (state.clipBoxActive) return out;
    for (const [, pl] of clipper.list) {
      const t = pl?.three;
      if (!t?.normal) continue;
      const n = t.normal;
      const p = n.clone().multiplyScalar(-t.constant);
      out.push({ normal: [n.x, n.y, n.z], point: [p.x, p.y, p.z] });
    }
    return out;
  },
  // recreate section planes from the shape above (replaces existing ones)
  applyClippingPlanes: (planes) => {
    try {
      clipper.deleteAll();
      state.userSectionPlane = null;
      for (const pl of planes || []) {
        if (!Array.isArray(pl.normal) || !Array.isArray(pl.point)) continue;
        const n = new THREE.Vector3(...pl.normal).normalize();
        const p = new THREE.Vector3(...pl.point);
        clipper.createFromNormalAndCoplanarPoint(world, n, p);
      }
      return true;
    } catch (e) {
      console.warn("[coo-bcf] applyClippingPlanes failed", e);
      return false;
    }
  },
  // world-space point under a client coordinate (same chain as the orbit
  // pivot): used by BCF issue markers to anchor on the model surface
  raycastPoint: (clientX, clientY) => raycastPointAtPointer({ clientX, clientY }),
  // GUIDs of the current viewer selection (active model)
  selectionGuids: async () => {
    const ids = state.selectedExpressIDs || [];
    const m = state.currentModel;
    if (!ids.length || !m) return [];
    try {
      if (typeof m.getGuidsByLocalIds === "function") {
        const res = await m.getGuidsByLocalIds(ids);
        return (res || []).filter(Boolean);
      }
      if (typeof m.getItemsData === "function") {
        const items = await m.getItemsData(ids);
        return (items || []).map((it) => it?._guid?.value ?? it?._guid).filter(Boolean);
      }
    } catch (err) {
      console.warn("[coo-bcf] selection guids failed", err);
    }
    return [];
  },
};
world.scene.setup();
// SimpleScene.setup() adds its own AmbientLight(1.0) + DirectionalLight(1.5).
// Neither casts shadows, so they lit shadowed faces as much as sunny ones and
// flattened all contrast. The viewer owns its rig (hemi fill + sun key, see
// "Lighting presets"): drop the engine defaults.
(() => {
  try { world.scene.deleteAllLights?.(); } catch { /* older OBC builds */ }
  const s3 = world.scene.three;
  for (const obj of [...s3.children]) {
    if (obj.isAmbientLight || obj.isDirectionalLight) {
      s3.remove(obj);
      obj.dispose?.();
    }
  }
})();

// OBC.Raycasters — engine-native picking. Falls back to manual raycasting
// if the component isn't available in this @thatopen/components build.
let obcCaster = null;
try {
  const raycasters = components.get(OBC.Raycasters);
  obcCaster = raycasters.get(world);
  console.log("[Picking] OBC.Raycasters initialized");
} catch (e) {
  console.warn(
    "[Picking] OBC.Raycasters unavailable, will use manual raycaster:",
    e,
  );

}

const clipper = components.get(OBC.Clipper);
// Set while createClippingBox adds its 6 planes, so onAfterCreate's
// single-plane side effects don't fire 6 times. Declared here (before the
// handler below) to avoid any temporal-dead-zone risk.
let clipBoxCreating = false;
const SECTION_TOOL_BUTTON_IDS = [
  "v3d-btn-clip",
  "v3d-btn-section-down",
  "v3d-btn-clipbox",
];
let pendingActiveSectionToolButtonId = "v3d-btn-clip";
let pendingSectionTool = "clip";

function setActiveSectionToolButton() {
  const set = (id, on) => {
    const b = document.getElementById(id);
    if (!b) return;
    if (on) b.setAttribute("active", "");
    else b.removeAttribute("active");
  };
  set("v3d-btn-clip", state.sectionMode || !!state.userSectionPlane);
  set("v3d-btn-section-down", !!state.horizontalPlane);
  set("v3d-btn-clipbox", !!state.clipBoxActive);
}
clipper.enabled = true;
clipper.visible = true;
clipper.setup({
  color: new THREE.Color("#202932"),
  opacity: 0, // transparent plane fill — drag still works via the arrow gizmo
  size: 5,
});
// section plane arrow (the plane's TransformControls): the library default
// (size 1) dwarfs the model, same as the reposition gizmo
const SECTION_ARROW_SIZE = 0.5;
clipper.onAfterCreate.add((plane) => {
  try { plane?.controls?.setSize?.(SECTION_ARROW_SIZE); } catch (e) { /* older build: default size */ }
  if (clipBoxCreating) return;
  if (pendingSectionTool === "horizontal") state.horizontalPlane = plane;
  else state.userSectionPlane = plane;
  pendingSectionTool = "clip";
  state.sectionPlane = getActiveSectionPlane();
  setActiveSectionToolButton();
  setViewerStatus(uiText("vwSectionPlanePlaced", "Section plane placed."));
  updateFragments(true);
  rebuildSectionFill();
});
clipper.onAfterDelete.add(() => {
  if (!clipperHasPlane(state.userSectionPlane)) state.userSectionPlane = null;
  if (!clipperHasPlane(state.horizontalPlane)) state.horizontalPlane = null;
  state.sectionPlane = getActiveSectionPlane();
  if (!clipper.list.size) {
    state.clipBoxActive = false;
    state.clipBoxPlanes = [];
  }
  setActiveSectionToolButton();
  updateFragments(true);
  rebuildSectionFill();
});
clipper.onBeforeDrag.add(() => {
  state.sectionDragActive = true;
  // Drop the fill while dragging; it's rebuilt once at drag end. (Regenerating
  // mid-drag would be the expensive, useless work we're avoiding.)
  clearSectionFill();
});
clipper.onAfterDrag.add(() => {
  state.sectionDragActive = false;
  clipperDragBlockedUntil = performance.now() + 250;
  refreshSectionClipping();
  rebuildSectionFill();
});

const scene3 = world.scene.three;
scene3.background = new THREE.Color(state.backgroundColor);

// While a section plane / clip box is active, the fill caps and the
// selection edge overlay are pure overhead during camera movement: they are
// clipped, re-tested and redrawn every frame while fragments streams tiles,
// which is what tanks the framerate on close zooms. Hide both for the
// duration of the interaction, restore ~200 ms after the camera settles.
(function wireClipInteractionPerfGuard() {
  const controls = world?.camera?.controls;
  if (!controls?.addEventListener) return;
  let restoreTimer = null;
  let hidden = false;
  const clippingActive = () =>
    !!(state.sectionPlane || state.clipBoxActive || state.horizontalPlane);
  const hideOverlays = () => {
    if (hidden || !clippingActive()) return;
    hidden = true;
    if (sectionFillGroup) sectionFillGroup.visible = false;
    if (state.selectionEdges) state.selectionEdges.visible = false;
  };
  const showOverlays = () => {
    hidden = false;
    if (sectionFillGroup) sectionFillGroup.visible = true;
    if (state.selectionEdges) state.selectionEdges.visible = true;
    if (world?.renderer?.update) world.renderer.update();
  };
  const scheduleRestore = () => {
    if (restoreTimer) clearTimeout(restoreTimer);
    restoreTimer = setTimeout(showOverlays, 200);
  };
  controls.addEventListener("controlstart", hideOverlays);
  controls.addEventListener("controlend", scheduleRestore);
  // wheel zoom and inertia only emit "update": debounce-restore off those too
  controls.addEventListener("update", () => {
    if (!clippingActive()) return;
    hideOverlays();
    scheduleRestore();
  });
})();

// ------------------------------------------------------------
// Reduce resolution while moving (Settings > Performance). Heavy models are
// fill-bound: fewer pixels during orbit/pan/zoom keeps motion smooth, and
// the full cap returns ~200 ms after the camera settles (one sharp frame).
// Adaptive: frames are timed during motion and the drop happens only after
// a few slow frames (>22 ms). Once a model set needed it, later motions drop
// at once; the memory resets when the loaded model count changes. Pure
// resolution change, no blur or other effect. Canvas resize happens only at
// motion start/stop, never per frame.
// ------------------------------------------------------------
(function wireMotionResolution() {
  const controls = world?.camera?.controls;
  if (!controls?.addEventListener) return;
  const SLOW_MS = 22;
  const SLOW_FRAMES = 3;
  const REST_MS = 200;
  let moving = false;
  let lastT = 0;
  let slowStreak = 0;
  let restTimer = null;
  let needDropFor = -1; // model count that needed the drop last time
  const modelCount = () => state.models?.size ?? 0;

  const applyCap = (reduced) => {
    if (motionResReduced === reduced) return;
    motionResReduced = reduced;
    const r = world?.renderer;
    try {
      r.three.setPixelRatio(window.devicePixelRatio || 1); // clamped by wrap
      // keep postproduction targets in step with the canvas
      if (r.postproduction?.enabled && typeof r.resize === "function") r.resize();
    } catch (e) { console.warn("[motion-res] resize failed", e); }
    if (r?.update) r.update();
  };

  const onRest = () => {
    restTimer = null;
    moving = false;
    lastT = 0;
    slowStreak = 0;
    applyCap(false);
  };

  const onMotion = () => {
    if (!state.motionResolution) return;
    if (!moving) {
      moving = true;
      lastT = 0;
      slowStreak = 0;
      if (needDropFor === modelCount()) applyCap(true);
    }
    if (restTimer) clearTimeout(restTimer);
    restTimer = setTimeout(onRest, REST_MS);
  };

  controls.addEventListener("controlstart", onMotion);
  controls.addEventListener("update", onMotion);

  world?.renderer?.onAfterUpdate?.add?.(() => {
    if (!moving || motionResReduced) return;
    const now = performance.now();
    if (lastT) {
      const dt = now - lastT;
      if (dt > SLOW_MS && dt < 250) slowStreak++;
      else slowStreak = Math.max(0, slowStreak - 1);
      if (slowStreak >= SLOW_FRAMES) {
        needDropFor = modelCount();
        applyCap(true);
      }
    }
    lastT = now;
  });

  // Settings toggle off mid-motion: restore at once
  window.setMotionResolution = (on) => {
    state.motionResolution = !!on;
    if (!state.motionResolution) {
      if (restTimer) clearTimeout(restTimer);
      onRest();
    }
    return state.motionResolution;
  };
})();
let viewCubeGizmo = null;
let viewCubeOverlayHooked = false;
const hemiLight = new THREE.HemisphereLight(0xffffff, 0xdddddd, 0.1);
scene3.add(hemiLight);
state.hemiLight = hemiLight; // exposed for runtime tuning

// Secondary key light — a directional source coming from the upper-left-front.
// On top of the soft hemisphere fill it gives faces a clearer lit/shadowed
// split, so massing reads with more contrast. Position only sets the ray
// direction (it points at the origin); magnitude doesn't matter, the vector
// does. Intensity is tuned to add depth without washing the model out.
const keyLight = new THREE.DirectionalLight(0xffffff, 1.2);
keyLight.position.set(4, 6, -3);
scene3.add(keyLight);
state.keyLight = keyLight; // exposed for runtime tuning (intensity / position)

// Camera headlight — a point light that follows the camera. Directional and
// hemisphere lights shade a planar face with ONE value (they only see the
// normal); a positional light changes angle across the face, so walls get a
// soft gradient that reads as depth. decay 0 = no distance falloff, so it
// works the same at any zoom and in orthographic. Never casts shadows (6x
// scene renders). Always in the scene: toggling via intensity keeps the
// light count fixed, so no shader recompile hitch.
const headLight = new THREE.PointLight(0xffffff, 0, 0, 0);
headLight.castShadow = false;
scene3.add(headLight);
state.headLight = headLight; // exposed for runtime tuning
function syncHeadlight() {
  const cam = world?.camera?.three;
  if (cam) headLight.position.copy(cam.position);
}
if (world?.renderer?.onBeforeUpdate?.add) {
  world.renderer.onBeforeUpdate.add(syncHeadlight);
} else {
  world?.camera?.controls?.addEventListener?.("update", syncHeadlight);
}
syncHeadlight();


// ------------------------------------------------------------
// Lighting presets (Settings > Lighting). Each preset tunes the
// hemisphere fill (sky/ground tint splits up- from down-facing
// surfaces), the directional key light, and tone mapping. "Flat"
// reproduces the pre-preset rig exactly. Tone-mapping mode changes
// require a material recompile, so the switch marks every scene
// material dirty — rare user action, acceptable cost.
// ------------------------------------------------------------
const LIGHT_PRESETS = {
  // Values assume three's physical light units (Lambert ≈ intensity/π), with
  // NO engine default lights in the scene. Fill (hemi) is kept well under the
  // key so faces turned away from the sun, and cast shadows, read darker.
  flat: {
    get label() { return uiText("vsetFlatDefault", "Flat (default)"); },
    // softer: lighter ground tint + more fill, less key (faces turned
    // away from the key and shadowed areas no longer drop so dark)
    hemi: { sky: 0xffffff, ground: 0xc4c4c4, intensity: 1.45 },
    key: { intensity: 1.7, position: [4, 6, -3] },
    head: 0.9,
    toneMapping: "none",
    exposure: 1.0,
  },
  soft: {
    get label() { return uiText("vsetSoft", "Soft"); },
    hemi: { sky: 0xbfd4e6, ground: 0x8a7f70, intensity: 1.5 },
    key: { intensity: 2.4, position: [4, 6, -3] },
    head: 0.8,
    toneMapping: "aces",
    exposure: 1.1,
  },
  contrast: {
    get label() { return uiText("vsetHighContrast", "High contrast"); },
    hemi: { sky: 0xdfe8f0, ground: 0x6f6a64, intensity: 0.8 },
    key: { intensity: 3.0, position: [4, 6, -3] },
    head: 0.6,
    toneMapping: "aces",
    exposure: 1.15,
  },
};

function activeLightPreset() {
  return LIGHT_PRESETS[state.lightPreset] || LIGHT_PRESETS.flat;
}

// Fill dim while shadows are on: shadowed areas are lit ONLY by the hemi
// fill, so this is the lever for shadow depth. 100 keeps 10% of the fill.
function shadowFillFactor() {
  if (!state.shadows) return 1;
  return 1 - 0.9 * (Math.min(100, Math.max(0, +state.shadowDark || 0)) / 100);
}

// Hemi × shadow dim; key × sun-height fade (sun at/below the horizon = off).
function applyLightIntensities() {
  const preset = activeLightPreset();
  // headlight on: trim the fill so overall brightness stays ~unchanged
  const headOn = state.headlight && preset.head > 0;
  hemiLight.intensity =
    preset.hemi.intensity * (headOn ? 0.8 : 1) * shadowFillFactor();
  // headlight lights shadowed faces too: dim it with the same fill factor
  headLight.intensity = headOn ? preset.head * shadowFillFactor() : 0;
  let k = preset.key.intensity;
  if (state.shadows) {
    const alt = sunSolarNow().altDeg;
    const t = Math.min(1, Math.max(0, (alt + 0.5) / 4.5)); // -0.5° → 0, 4° → 1
    k *= t * t * (3 - 2 * t);
  }
  keyLight.intensity = k;
}

// Without shadows the key keeps the preset's fixed "nice view" direction;
// the solar model only drives it while shadows are on.
function applyPresetKeyDirection() {
  keyLight.position.set(...activeLightPreset().key.position);
  keyLight.target.position.set(0, 0, 0);
  keyLight.target.updateMatrixWorld();
}

function applyLightPreset(name) {
  state.lightPreset = LIGHT_PRESETS[name] ? name : "flat";
  const preset = activeLightPreset();
  const renderer = world?.renderer?.three;
  hemiLight.color.setHex(preset.hemi.sky);
  hemiLight.groundColor.setHex(preset.hemi.ground);
  applyLightIntensities();
  if (!state.shadows) applyPresetKeyDirection();
  if (renderer) {
    const want =
      preset.toneMapping === "aces"
        ? THREE.ACESFilmicToneMapping
        : THREE.NoToneMapping;
    const modeChanged = renderer.toneMapping !== want;
    renderer.toneMapping = want;
    renderer.toneMappingExposure = preset.exposure;
    if (modeChanged) {
      // tone-mapping mode is compiled into shaders — recompile the scene
      scene3.traverse((obj) => {
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const m of mats) if (m) m.needsUpdate = true;
      });
    }
  }
  if (state.shadows && typeof requestShadowBake === "function") requestShadowBake();
}
window.applyLightPreset = applyLightPreset;

function setHeadlight(on) {
  state.headlight = !!on;
  applyLightIntensities();
  if (world?.renderer?.update) world.renderer.update();
  return state.headlight;
}
window.setHeadlight = setHeadlight;
// apply the default rig once at module init (renderer already exists here)
applyLightPreset(state.lightPreset);


// ------------------------------------------------------------
// Shadows (Settings > Shadows). Key light and geometry are static, so the
// shadow map is baked once (autoUpdate=false) and re-baked only when the
// model set changes — camera motion never re-renders it, which keeps the
// per-frame cost at a depth lookup and needs no motion suspension.
// ------------------------------------------------------------
function shadowMapSizeForQuality() {
  // Render quality: Performance -> 2048, Balanced -> 4096
  const q = Number(state.maxPixelRatio) || 1;
  return q >= 1.5 ? 4096 : 2048;
}
// Focus refit: instead of stretching one map over the whole federation
// (which starves large sites of texels even at 4096), fit the shadow ortho
// to a radius around what the camera is orbiting, clamped to the model box.
// Rebaked at camera rest — the videogame near-cascade payoff without CSM's
// per-frame re-render or shader patching.
const SHADOW_FOCUS_MIN = 8; // metres — never tighter than room scale
const SHADOW_FOCUS_K = 0.9; // focus radius as a fraction of camera distance
function fitShadowToModel() {
  const cam = keyLight.shadow?.camera;
  if (!cam) return;
  let box = null;
  try { box = getModelBox(); } catch { /* no model yet */ }
  if (!box || box.isEmpty()) return;
  const boxCenter = box.getCenter(new THREE.Vector3());
  const boxRadius = box.getSize(new THREE.Vector3()).length() / 2;

  let center = boxCenter;
  let radius = boxRadius;
  try {
    const controls = world?.camera?.controls;
    const camera3 = world?.camera?.three;
    if (controls?.getTarget && camera3) {
      const target = controls.getTarget(new THREE.Vector3());
      const dist = camera3.position.distanceTo(target);
      const focusR = Math.min(
        boxRadius,
        Math.max(SHADOW_FOCUS_MIN, dist * SHADOW_FOCUS_K),
      );
      // clamp the focus point into the model box so orbiting empty space
      // still shadows the nearest geometry
      target.x = Math.min(box.max.x, Math.max(box.min.x, target.x));
      target.y = Math.min(box.max.y, Math.max(box.min.y, target.y));
      target.z = Math.min(box.max.z, Math.max(box.min.z, target.z));
      center = target;
      radius = focusR;
    }
  } catch { /* controls not ready — full-box fit */ }

  // sun direction: solar model (latitude, date, solar time, true north)
  const dir = sunDirVec();
  keyLight.position.copy(center).addScaledVector(dir, radius * 2);
  keyLight.target.position.copy(center);
  keyLight.target.updateMatrixWorld();
  cam.left = -radius; cam.right = radius;
  cam.top = radius; cam.bottom = -radius;
  cam.near = radius * 0.1;
  cam.far = radius * 4;
  cam.updateProjectionMatrix();
}

// ---- solar model (shadows) ----------------------------------------------
// Simple astronomical sun: latitude + day of year + LOCAL SOLAR time give
// the true azimuth/altitude (declination: Cooper's formula; hour angle
// 15°/h from solar noon). Solar time, not clock time: no time zone, no
// equation of time — ±15 min accuracy, plenty for shading studies.
// Frames: fragments are Y-up with IFC (x, y, z) → three (x, z, -y), so
// project north (IFC +Y) is three -Z. True north is project north rotated
// by state.sunNorthDeg, clockwise seen from above.
const SUN_DATES = {
  june: { get label() { return uiText("vsetJun21JuneSolstice", "Jun 21 — June solstice"); }, doy: 172 },
  equinox: { get label() { return uiText("vsetMarSep21Equinox", "Mar/Sep 21 — Equinox"); }, doy: 80 },
  december: { get label() { return uiText("vsetDec21DecemberSolstice", "Dec 21 — December solstice"); }, doy: 355 },
};
const SUN_DEFAULT_LATITUDE = 45;

function sunDeclinationDeg(doy) {
  return 23.44 * Math.sin((2 * Math.PI * (284 + doy)) / 365);
}
function sunLatDeg() {
  return Math.min(89, Math.max(-89, Number.isFinite(+state.sunLatitude) ? +state.sunLatitude : SUN_DEFAULT_LATITUDE));
}
function sunDateKey() {
  return SUN_DATES[state.sunDate] ? state.sunDate : "equinox";
}

// → { azDeg: clockwise from TRUE north, altDeg: above horizon }
function solarPosition(latDeg, doy, hour) {
  const d2r = Math.PI / 180;
  const phi = latDeg * d2r;
  const dec = sunDeclinationDeg(doy) * d2r;
  const H = 15 * (hour - 12) * d2r;
  const sinAlt =
    Math.sin(phi) * Math.sin(dec) + Math.cos(phi) * Math.cos(dec) * Math.cos(H);
  const alt = Math.asin(Math.max(-1, Math.min(1, sinAlt)));
  // atan2 gives the angle from SOUTH, positive westward; +180° → from north
  const az =
    Math.atan2(Math.sin(H), Math.cos(H) * Math.sin(phi) - Math.tan(dec) * Math.cos(phi)) + Math.PI;
  return { azDeg: ((az / d2r) % 360 + 360) % 360, altDeg: alt / d2r };
}

// Sunrise/sunset in solar hours for the active date + latitude.
function sunDayRange(dateKey = sunDateKey()) {
  const phi = (sunLatDeg() * Math.PI) / 180;
  const dec = (sunDeclinationDeg(SUN_DATES[dateKey].doy) * Math.PI) / 180;
  const c = -Math.tan(phi) * Math.tan(dec);
  if (c <= -1) return { rise: 0, set: 24, polar: "day" };
  if (c >= 1) return { rise: 0, set: 24, polar: "night" };
  const h0 = (Math.acos(c) * 180) / Math.PI / 15;
  return { rise: 12 - h0, set: 12 + h0, polar: null };
}
// Slider bounds, snapped to the slider's 0.25 h step
function sunTimeMin() {
  return Math.ceil(sunDayRange().rise * 4) / 4;
}
function sunTimeMax() {
  return Math.floor(sunDayRange().set * 4) / 4;
}
function clampSunTime() {
  const lo = sunTimeMin();
  const hi = Math.max(lo, sunTimeMax());
  state.sunTime = Math.min(hi, Math.max(lo, Number.isFinite(+state.sunTime) ? +state.sunTime : 12));
}

function sunSolarNow() {
  return solarPosition(sunLatDeg(), SUN_DATES[sunDateKey()].doy, +state.sunTime || 12);
}

// Unit vectors in three world space
function sunNorthVec() {
  const n = THREE.MathUtils.degToRad(+state.sunNorthDeg || 0);
  return new THREE.Vector3(Math.sin(n), 0, -Math.cos(n));
}
function sunDirFromAngles(azDeg, altDeg) {
  const az = THREE.MathUtils.degToRad(azDeg);
  const el = THREE.MathUtils.degToRad(Math.max(0.5, altDeg)); // never flat: keeps the shadow ortho sane
  const N = sunNorthVec();
  const E = new THREE.Vector3().crossVectors(N, new THREE.Vector3(0, 1, 0));
  return N.multiplyScalar(Math.cos(az) * Math.cos(el))
    .addScaledVector(E, Math.sin(az) * Math.cos(el))
    .add(new THREE.Vector3(0, Math.sin(el), 0))
    .normalize();
}
function sunDirVec() {
  const { azDeg, altDeg } = sunSolarNow();
  return sunDirFromAngles(azDeg, altDeg);
}

function formatSolarTime(v) {
  const h = Math.floor(v);
  const m = Math.round((v - h) * 60);
  return (m === 60 ? h + 1 : h) + ":" + String(m === 60 ? 0 : m).padStart(2, "0");
}

// ---- site data (IfcSite latitude + TrueNorth) ---------------------------
// Called with parseIfcHeader() output. User overrides ("user") win.
function applySiteSolarFromMeta(meta) {
  if (state.sunSiteSource === "user") return;
  const lat = Number.isFinite(meta?.latDeg) ? meta.latDeg : null;
  const north = Number.isFinite(meta?.trueNorthDeg) ? meta.trueNorthDeg : null;
  state.sunLatitude = lat ?? SUN_DEFAULT_LATITUDE;
  state.sunNorthDeg = north ?? 0;
  state.sunSiteSource = lat != null || north != null ? "ifc" : "default";
  clampSunTime();
  onSunSiteChanged();
}
window.__applySiteSolarFromIfcText = (text) => {
  try { applySiteSolarFromMeta(parseIfcHeader(String(text || ""))); } catch (e) { console.warn("[sun] site parse failed", e); }
};

function sunSiteInfoText() {
  const lat = sunLatDeg();
  const src = { ifc: "from IFC", user: "manual", default: "default" }[state.sunSiteSource] || "default";
  return (
    Math.abs(lat).toFixed(1) + "° " + (lat >= 0 ? "N" : "S") +
    " · north " + Math.round(+state.sunNorthDeg || 0) + "° · " + src
  );
}

// ---- 3D sun-path disc ------------------------------------------------------
// Compass ring at the model base (N marker draggable to set true north),
// the three preset day arcs (active one highlighted, hour dots), and the
// sun itself. All MeshBasic/LineBasic/Sprite: unlit, never cast or receive
// shadows (setShadows only touches lit materials), never picked (picking
// raycasts model roots only), skipped by the edge/AO passes.
const sunPathGroup = new THREE.Group();
sunPathGroup.name = "sun-path";
sunPathGroup.visible = false;
scene3.add(sunPathGroup);
registerEdgeExclusion(sunPathGroup);
const sunCompass = new THREE.Group(); // true-north frame: rotation.y = -north
sunPathGroup.add(sunCompass);
const sunMarker = new THREE.Group(); // sun sphere + ray, moved on time change
let sunPathStaticKey = "";
let sunPathRadius = 0;
let sunNorthHit = null;

function makeSunLabelSprite(text, size, bg, fg = "#ffffff") {
  const px = 128;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = px;
  const ctx = canvas.getContext("2d");
  if (bg) {
    ctx.beginPath();
    ctx.arc(px / 2, px / 2, px / 2 - 6, 0, Math.PI * 2);
    ctx.fillStyle = bg;
    ctx.fill();
  }
  ctx.fillStyle = fg;
  ctx.font = "bold " + (text.length > 2 ? 44 : 64) + "px sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, px / 2, px / 2 + 2);
  const tex = new THREE.CanvasTexture(canvas);
  tex.minFilter = THREE.LinearFilter;
  const sprite = new THREE.Sprite(
    new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true }),
  );
  sprite.scale.setScalar(size);
  sprite.renderOrder = 1001;
  return sprite;
}

function sunLocalPoint(azDeg, altDeg, R) {
  // compass-local frame: true north = -Z, east = +X
  const az = THREE.MathUtils.degToRad(azDeg);
  const el = THREE.MathUtils.degToRad(altDeg);
  return new THREE.Vector3(
    Math.sin(az) * Math.cos(el) * R,
    Math.sin(el) * R,
    -Math.cos(az) * Math.cos(el) * R,
  );
}

function buildSunPathStatic(R) {
  sunCompass.remove(sunMarker);
  disposeGroupChildren(sunMarker);
  disposeGroupChildren(sunCompass);
  sunNorthHit = null;
  const unlit = (color, opacity = 1) =>
    new THREE.MeshBasicMaterial({
      color, transparent: opacity < 1, opacity, depthWrite: opacity >= 1, side: THREE.DoubleSide,
    });
  const lineMat = (color, opacity = 1) =>
    new THREE.LineBasicMaterial({ color, transparent: opacity < 1, opacity });

  // base disc + ring
  const disc = new THREE.Mesh(new THREE.CircleGeometry(R, 96).rotateX(-Math.PI / 2), unlit(0x64748b, 0.08));
  disc.renderOrder = 990;
  sunCompass.add(disc);
  const ring = new THREE.Mesh(new THREE.RingGeometry(R * 0.985, R, 128).rotateX(-Math.PI / 2), unlit(0x475569, 0.7));
  ring.renderOrder = 991;
  sunCompass.add(ring);

  // ticks every 15°, long at cardinals
  const tick = [];
  for (let a = 0; a < 360; a += 15) {
    const r0 = a % 90 === 0 ? R * 0.9 : R * 0.95;
    const t = THREE.MathUtils.degToRad(a);
    tick.push(Math.sin(t) * r0, 0, -Math.cos(t) * r0, Math.sin(t) * R, 0, -Math.cos(t) * R);
  }
  const tg = new THREE.BufferGeometry();
  tg.setAttribute("position", new THREE.Float32BufferAttribute(tick, 3));
  sunCompass.add(new THREE.LineSegments(tg, lineMat(0x475569, 0.8)));

  // cardinal labels
  const lbl = R * 0.09;
  for (const [txt, a] of [["E", 90], ["S", 180], ["W", 270]]) {
    const s = makeSunLabelSprite(txt, lbl, "#64748b");
    const t = THREE.MathUtils.degToRad(a);
    s.position.set(Math.sin(t) * R * 1.1, 0, -Math.cos(t) * R * 1.1);
    sunCompass.add(s);
  }
  // north: red arrow + label = the drag handle
  const arrow = new THREE.Shape();
  arrow.moveTo(-R * 0.045, 0);
  arrow.lineTo(R * 0.045, 0);
  arrow.lineTo(0, R * 0.12);
  arrow.closePath();
  const arrowMesh = new THREE.Mesh(
    new THREE.ShapeGeometry(arrow).rotateX(-Math.PI / 2).translate(0, 0, -R),
    unlit(0xdc2626),
  );
  arrowMesh.renderOrder = 992;
  sunCompass.add(arrowMesh);
  const nLabel = makeSunLabelSprite("N", lbl * 1.25, "#dc2626");
  nLabel.position.set(0, 0, -R * 1.2);
  sunCompass.add(nLabel);
  // generous invisible hit target around arrow + label
  sunNorthHit = new THREE.Mesh(
    new THREE.SphereGeometry(R * 0.12, 12, 8),
    new THREE.MeshBasicMaterial({ visible: false }),
  );
  sunNorthHit.position.set(0, 0, -R * 1.13);
  sunCompass.add(sunNorthHit);

  // day arcs: every preset date, active one bold with hour dots + labels
  const lat = sunLatDeg();
  const active = sunDateKey();
  for (const key of Object.keys(SUN_DATES)) {
    const range = sunDayRange(key);
    if (range.polar === "night") continue;
    const doy = SUN_DATES[key].doy;
    const pts = [];
    for (let h = range.rise; h <= range.set + 1e-6; h += 0.1) {
      const p = solarPosition(lat, doy, Math.min(h, range.set));
      pts.push(sunLocalPoint(p.azDeg, Math.max(0, p.altDeg), R));
    }
    if (pts.length < 2) continue;
    const isActive = key === active;
    const line = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints(pts),
      lineMat(isActive ? 0xf59e0b : 0x94a3b8, isActive ? 1 : 0.45),
    );
    line.renderOrder = isActive ? 995 : 993;
    sunCompass.add(line);
    if (!isActive) continue;
    const dotGeo = new THREE.SphereGeometry(R * 0.012, 8, 6);
    const dotMat = unlit(0xb45309);
    for (let h = Math.ceil(range.rise); h <= Math.floor(range.set); h++) {
      const p = solarPosition(lat, doy, h);
      if (p.altDeg < 0) continue;
      const dot = new THREE.Mesh(dotGeo, dotMat);
      dot.position.copy(sunLocalPoint(p.azDeg, p.altDeg, R));
      sunCompass.add(dot);
      if (h % 3 === 0) {
        const s = makeSunLabelSprite(h + "h", R * 0.07, null, "#b45309");
        s.position.copy(sunLocalPoint(p.azDeg, p.altDeg, R * 1.08));
        sunCompass.add(s);
      }
    }
  }

  // sun + ray from the disc centre
  const sun = new THREE.Mesh(new THREE.SphereGeometry(R * 0.04, 16, 12), unlit(0xfbbf24));
  sun.name = "sun";
  sun.renderOrder = 996;
  const ray = new THREE.Line(
    new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(0, 1, 0)]),
    lineMat(0xf59e0b, 0.6),
  );
  ray.name = "ray";
  const drop = new THREE.Line(
    new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(0, 1, 0)]),
    lineMat(0xf59e0b, 0.35),
  );
  drop.name = "drop";
  sunMarker.add(sun, ray, drop);
  sunCompass.add(sunMarker);
}

function updateSunMarker() {
  const R = sunPathRadius;
  if (!R || !sunMarker.children.length) return;
  const { azDeg, altDeg } = sunSolarNow();
  sunMarker.visible = altDeg > 0;
  const p = sunLocalPoint(azDeg, Math.max(0, altDeg), R);
  const ground = new THREE.Vector3(p.x, 0, p.z);
  const [sun, ray, drop] = ["sun", "ray", "drop"].map((n) => sunMarker.getObjectByName(n));
  sun.position.copy(p);
  ray.geometry.setFromPoints([new THREE.Vector3(), p]);
  drop.geometry.setFromPoints([ground, p]);
}

function updateSunPath() {
  const show = state.shadows && state.sunPathVisible;
  let box = null;
  if (show) { try { box = getModelBox(); } catch { /* no model */ } }
  if (!show || !box || box.isEmpty()) {
    sunPathGroup.visible = false;
    return;
  }
  const c = box.getCenter(new THREE.Vector3());
  const size = box.getSize(new THREE.Vector3());
  const R = Math.max(5, Math.max(size.x, size.z) * 0.5 * 1.35);
  sunPathGroup.position.set(c.x, box.min.y + R * 0.002, c.z);
  const key = [R.toFixed(2), sunLatDeg().toFixed(2), sunDateKey()].join("|");
  if (key !== sunPathStaticKey) {
    sunPathStaticKey = key;
    sunPathRadius = R;
    buildSunPathStatic(R);
  }
  sunCompass.rotation.y = -THREE.MathUtils.degToRad(+state.sunNorthDeg || 0);
  updateSunMarker();
  sunPathGroup.visible = true;
}

// Sun moved (time / date / north): relight now, rebake shadows debounced.
function onSunChanged() {
  if (!state.shadows) return;
  applyLightIntensities();
  fitShadowToModel(); // key direction follows immediately; map rebakes below
  updateSunPath();
  scheduleSunRebake();
}
// Latitude/date/north changed: static disc geometry may change too.
function onSunSiteChanged() {
  sunPathStaticKey = "";
  onSunChanged();
}

// Drag the N marker to rotate true north. Capture phase on the container
// runs before camera-controls / picking on the canvas, so a grab on the
// handle never orbits or selects.
(() => {
  if (!threeContainer) return;
  const ray = new THREE.Raycaster();
  let dragging = false;
  let swallowClick = false;
  const ndcOf = (e) => {
    const canvas = world?.renderer?.three?.domElement;
    if (!canvas) return null;
    const r = canvas.getBoundingClientRect();
    return new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
  };
  const hitsHandle = (e) => {
    // only raw canvas hits: overlay panels inside the container keep theirs
    if (e.target !== world?.renderer?.three?.domElement) return false;
    if (!sunPathGroup.visible || !sunNorthHit || !world?.camera?.three) return false;
    const ndc = ndcOf(e);
    if (!ndc) return false;
    ray.setFromCamera(ndc, world.camera.three);
    return ray.intersectObject(sunNorthHit, false).length > 0;
  };
  const angleAt = (e) => {
    const ndc = ndcOf(e);
    if (!ndc) return null;
    ray.setFromCamera(ndc, world.camera.three);
    const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -sunPathGroup.position.y);
    const p = ray.ray.intersectPlane(plane, new THREE.Vector3());
    if (!p) return null;
    const vx = p.x - sunPathGroup.position.x;
    const vz = p.z - sunPathGroup.position.z;
    if (Math.hypot(vx, vz) < sunPathRadius * 0.05) return null;
    let deg = THREE.MathUtils.radToDeg(Math.atan2(vx, -vz));
    deg = e.shiftKey ? Math.round(deg / 15) * 15 : Math.round(deg);
    return ((deg % 360) + 360) % 360;
  };
  threeContainer.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || !hitsHandle(e)) return;
    e.stopPropagation();
    e.preventDefault();
    dragging = true;
    const controls = world?.camera?.controls;
    if (controls) controls.enabled = false;
    try { threeContainer.setPointerCapture(e.pointerId); } catch { /* ok */ }
    threeContainer.style.cursor = "grabbing";
  }, true);
  threeContainer.addEventListener("pointermove", (e) => {
    if (!dragging) {
      if (sunPathGroup.visible) threeContainer.style.cursor = hitsHandle(e) ? "grab" : "";
      return;
    }
    e.stopPropagation();
    const deg = angleAt(e);
    if (deg == null || deg === state.sunNorthDeg) return;
    state.sunNorthDeg = deg;
    state.sunSiteSource = "user";
    onSunChanged();
  }, true);
  const end = (e) => {
    if (!dragging) return;
    e.stopPropagation();
    dragging = false;
    swallowClick = true;
    const controls = world?.camera?.controls;
    if (controls) controls.enabled = true;
    try { threeContainer.releasePointerCapture(e.pointerId); } catch { /* ok */ }
    threeContainer.style.cursor = "";
    if (settingsPopup && !settingsPopup.classList.contains("closed")) renderSettingsPanel();
  };
  threeContainer.addEventListener("pointerup", end, true);
  threeContainer.addEventListener("pointercancel", end, true);
  threeContainer.addEventListener("click", (e) => {
    if (!swallowClick) return;
    swallowClick = false;
    e.stopPropagation();
    e.preventDefault();
  }, true);
})();

// Kept for callers of the old API: dims fill only, no rebake needed.
function applyShadowDarkness() {
  applyLightIntensities();
  updateFragments(true);
}
let sunRebakeTimer = null;
function scheduleSunRebake() {
  if (sunRebakeTimer) window.clearTimeout(sunRebakeTimer);
  sunRebakeTimer = window.setTimeout(() => {
    sunRebakeTimer = null;
    requestShadowBake();
  }, 120);
}

// re-fit + re-bake shortly after the camera comes to rest (shares the edge
// rest delay); during motion the last bake stays frozen
let shadowRestTimer = null;
function scheduleShadowRefit() {
  if (!state.shadows) return;
  if (shadowRestTimer) window.clearTimeout(shadowRestTimer);
  shadowRestTimer = window.setTimeout(() => {
    shadowRestTimer = null;
    requestShadowBake();
  }, EDGE_REST_DELAY);
}

function requestShadowBake() {
  if (!state.shadows) return;
  const renderer = world?.renderer?.three;
  if (!renderer) return;
  fitShadowToModel();
  updateSunPath(); // model set / camera focus changed: re-seat the disc
  renderer.shadowMap.needsUpdate = true;
}
window.refreshShadows = requestShadowBake;

function setShadows(on) {
  state.shadows = !!on;
  if (state.shadows) clampSunTime();
  applyShadowDarkness(); // fill dim + sun-height fade apply only while shadows are on
  if (!state.shadows) {
    applyPresetKeyDirection(); // solar direction only drives the key with shadows on
    updateSunPath(); // hides the disc
  }
  const renderer = world?.renderer?.three;
  if (!renderer) return;
  const enabledFlips = renderer.shadowMap.enabled !== state.shadows;
  renderer.shadowMap.enabled = state.shadows;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.shadowMap.autoUpdate = false; // baked; re-baked via requestShadowBake
  keyLight.castShadow = state.shadows;
  if (state.shadows) {
    const size = shadowMapSizeForQuality();
    if (keyLight.shadow.mapSize.x !== size || keyLight.shadow.mapSize.y !== size) {
      keyLight.shadow.mapSize.set(size, size);
      // the allocated depth target keeps its old resolution — drop it so the
      // next bake reallocates at the new size
      keyLight.shadow.map?.dispose?.();
      keyLight.shadow.map = null;
    }
    keyLight.shadow.bias = -0.0005;
    keyLight.shadow.normalBias = 0.02;
    if (!keyLight.target.parent) scene3.add(keyLight.target);
  }
  scene3.traverse((obj) => {
    if (!obj.isMesh) return;
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    const modelSurface = mats.some(
      (m) => m && (m.isMeshLambertMaterial || m.isMeshPhongMaterial || m.isMeshStandardMaterial)
    );
    if (!modelSurface) return;
    obj.castShadow = state.shadows;
    obj.receiveShadow = state.shadows;
  });
  // shadow-map enable/disable changes the compiled shaders — but ONLY the
  // flip needs a recompile. Re-running setShadows for a new model or a map
  // resize must NOT storm needsUpdate across the scene: doing so mid-load
  // recompiled every material per registered model and glitched loading.
  if (enabledFlips) {
    scene3.traverse((obj) => {
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const m of mats) if (m) m.needsUpdate = true;
    });
  }
  requestShadowBake();
}
window.setShadows = setShadows;

// Background colours. Kept above the initial grid construction because the
// grid helper consults these to pick a colour pair — `const` is not hoisted,
// so referencing them from `makeGridHelper(50, 50)` before this point throws
// a `Cannot access … before initialization` error and aborts module init,
// which silently disables every DOM handler wired further down the file.
const HORIZON_BACKGROUND_VALUE = "horizon-gradient";
// Three.Color expects RGB, so the viewer uses #dbe5f2 for the user-facing
// #dbe5f2ff opaque colour request.
const HORIZON_ORTHOGRAPHIC_BACKGROUND_COLOR = "#dbe5f2";
const HORIZON_BACKGROUND_SWATCH =
  "linear-gradient(to top, #817968ff 0%, #94836fff 16%, #f3edd8ff 31%, #dbe5f2ff 44%, #9badd0ff 70%, #7c94bcff 100%)";

const BACKGROUND_PRESETS = [
  { get label() { return uiText("vsetBgTheme", "Follow app theme"); }, value: "theme", swatch: "linear-gradient(135deg, #f3f4f6 50%, #2a2e37 50%)" },
  { get label() { return uiText("vsetBgLight", "Light"); }, value: "#f3f4f6" },
  { get label() { return uiText("vsetBgDark", "Dark"); }, value: "#2a2e37" },
  {
    get label() { return uiText("vsetBgHorizon", "Horizon"); },
    value: HORIZON_BACKGROUND_VALUE,
    swatch: HORIZON_BACKGROUND_SWATCH,
  },
];

const GRID_COLOR_TABLE = {
  "#2a2e37": { center: 0x4b5364, grid: 0x343b46 },
};
const GRID_COLOR_DEFAULT = { center: 0xcbd5e1, grid: 0xe2e8f0 };

/**
 * Returns the centre-line and division grid colours for the active background.
 */
function getGridColors() {
  const key = (state.backgroundColor || "").toLowerCase();
  return GRID_COLOR_TABLE[key] || GRID_COLOR_DEFAULT;
}

/**
 * Builds a GridHelper using the colours that match the current background.
 * Records size/divisions on userData so `recolorGrid` can rebuild later
 * without knowing where the call originated (THREE.GridHelper drops these).
 */
function makeGridHelper(size, divisions) {
  const { center, grid: gridColor } = getGridColors();
  const g = new THREE.GridHelper(size, divisions, center, gridColor);
  g.userData.__gridSize = size;
  g.userData.__gridDivisions = divisions;
  return g;
}

let grid = makeGridHelper(50, 50);
grid.visible = state.gridVisible;
scene3.add(grid);
registerEdgeExclusion(grid);
const measureGroup = new THREE.Group();
scene3.add(measureGroup);
registerEdgeExclusion(measureGroup);
state.measureGroup = measureGroup;

// Overlay group that holds reconstructed IfcGrid axes (lines + tag labels).
const projectGridsGroup = new THREE.Group();
projectGridsGroup.visible = false;
scene3.add(projectGridsGroup);
registerEdgeExclusion(projectGridsGroup);
state.projectGridsGroup = projectGridsGroup;
state.projectGridsBuilt = false;

// ── IfcGrid project axes ─────────────────────────────────────
// Reconstructs IfcGrid axes (UAxes/VAxes) as 3D lines + tag labels. The axis
// geometry (IfcGridAxis → IfcIndexedPolyCurve/IfcPolyline → 2D point list) is
// read straight from the IFC via a lightweight web-ifc pass, then transformed
// by the grid's ObjectPlacement. The overlay is parented to the fragments
// model object so it inherits the SAME world transform the model uses — that
// keeps the axes aligned even for georeferenced models far from the origin.

function gridNum(v) {
  if (v == null) return 0;
  if (typeof v === "object") return Number(v.value ?? 0);
  return Number(v);
}

function axis2PlacementMatrix(a) {
  const m = new THREE.Matrix4();
  if (!a) return m;
  const loc = a.Location?.Coordinates || [];
  const lx = gridNum(loc[0]), ly = gridNum(loc[1]), lz = gridNum(loc[2]);

  const zRaw = a.Axis?.DirectionRatios;
  const xRaw = a.RefDirection?.DirectionRatios;
  const zAxis = zRaw
    ? new THREE.Vector3(gridNum(zRaw[0]), gridNum(zRaw[1]), gridNum(zRaw[2]))
    : new THREE.Vector3(0, 0, 1);
  if (zAxis.lengthSq() < 1e-12) zAxis.set(0, 0, 1);
  zAxis.normalize();

  let xAxis = xRaw
    ? new THREE.Vector3(gridNum(xRaw[0]), gridNum(xRaw[1]), gridNum(xRaw[2]))
    : new THREE.Vector3(1, 0, 0);
  // Gram–Schmidt: make X orthogonal to Z.
  xAxis.sub(zAxis.clone().multiplyScalar(xAxis.dot(zAxis)));
  if (xAxis.lengthSq() < 1e-12) {
    xAxis = Math.abs(zAxis.z) < 0.9 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(1, 0, 0);
    xAxis.sub(zAxis.clone().multiplyScalar(xAxis.dot(zAxis)));
  }
  xAxis.normalize();
  const yAxis = new THREE.Vector3().crossVectors(zAxis, xAxis).normalize();

  m.makeBasis(xAxis, yAxis, zAxis);
  m.setPosition(lx, ly, lz);
  return m;
}

function localPlacementMatrix(placement) {
  const m = new THREE.Matrix4();
  const chain = [];
  let p = placement;
  let guard = 0;
  while (p && guard++ < 64) {
    if (p.RelativePlacement) chain.push(p.RelativePlacement);
    p = p.PlacementRelTo || null;
  }
  // Compose root → local so the result is world = Proot · … · Plocal.
  for (let i = chain.length - 1; i >= 0; i--) {
    m.multiply(axis2PlacementMatrix(chain[i]));
  }
  return m;
}

function gridAxis2DPoints(curve) {
  if (!curve) return null;
  // IfcIndexedPolyCurve → Points is an IfcCartesianPointList2D (.CoordList).
  const pts = curve.Points;
  if (pts && pts.CoordList && Array.isArray(pts.CoordList)) {
    return pts.CoordList.map((pair) => [gridNum(pair[0]), gridNum(pair[1])]);
  }
  // IfcPolyline → Points is an array of IfcCartesianPoint (.Coordinates).
  if (Array.isArray(pts)) {
    return pts.map((pt) => {
      const c = pt.Coordinates || pt;
      return [gridNum(c[0]), gridNum(c[1])];
    });
  }
  return null;
}

function makeGridLabelSprite(text, worldSize) {
  const px = 128;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = px;
  const ctx = canvas.getContext("2d");
  ctx.beginPath();
  ctx.arc(px / 2, px / 2, px / 2 - 6, 0, Math.PI * 2);
  ctx.fillStyle = "#2563eb";
  ctx.fill();
  ctx.fillStyle = "#ffffff";
  ctx.font = "bold 64px sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, px / 2, px / 2);
  const tex = new THREE.CanvasTexture(canvas);
  tex.minFilter = THREE.LinearFilter;
  const mat = new THREE.SpriteMaterial({
    map: tex,
    depthTest: false,
    transparent: true,
  });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.setScalar(worldSize);
  sprite.renderOrder = 999;
  return sprite;
}

function disposeGroupChildren(group) {
  if (!group) return;
  for (let i = group.children.length - 1; i >= 0; i--) {
    const c = group.children[i];
    group.remove(c);
    if (c.geometry) c.geometry.dispose();
    if (c.material) {
      if (c.material.map) c.material.map.dispose();
      c.material.dispose();
    }
  }
}

function disposeProjectGrids() {
  const g = state.projectGridsGroup;
  if (!g) return;
  disposeGroupChildren(g);
  if (g.parent) g.parent.remove(g);
  scene3.add(g); // return to scene root, hidden, ready for the next model
  g.visible = false;
  state.projectGridsBuilt = false;
}

// Extracts serializable grid data from the IFC via a web-ifc pass. Grids are
// duplicated once per level (same axis tags, different IFCLOCALPLACEMENT height)
// — we keep ONLY the lowest one. Points are raw IFC world coords (Z-up), with
// the up-axis/frame resolved later at build time against the model.
// Returns [{ tag, points:[[x,y,z],...] }] for the bottom grid.
async function extractGridData() {
  const data = state.ifcBytesForGrids;
  if (!data || !data.length) return null;

  let api = null;
  let modelID = -1;
  try {
    api = new WEBIFC.IfcAPI();
    api.SetWasmPath(getWasmBasePath(), true);
    await api.Init();
    modelID = api.OpenModel(data, { COORDINATE_TO_ORIGIN: false });

    const gridIDs = api.GetLineIDsWithType(modelID, WEBIFC.IFCGRID);
    let best = null; // { elevation, axes:[{tag, points}] }

    for (let i = 0; i < gridIDs.size(); i++) {
      const grid = api.GetLine(modelID, gridIDs.get(i), true);
      const placementMat = grid.ObjectPlacement
        ? localPlacementMatrix(grid.ObjectPlacement)
        : new THREE.Matrix4();
      // IFC up-axis is Z; the placement's Z translation is the grid elevation.
      const elevation = placementMat.elements[14];

      const axes = []
        .concat(grid.UAxes || [])
        .concat(grid.VAxes || [])
        .concat(grid.WAxes || []);

      const axisOut = [];
      for (const axis of axes) {
        if (!axis) continue;
        const coords = gridAxis2DPoints(axis.AxisCurve);
        if (!coords || coords.length < 2) continue;
        const points = coords.map(([x, y]) => {
          const v = new THREE.Vector3(x, y, 0).applyMatrix4(placementMat);
          return [v.x, v.y, v.z];
        });
        const tag = axis.AxisTag?.value ?? axis.AxisTag ?? "";
        axisOut.push({ tag: String(tag), points });
      }

      if (axisOut.length === 0) continue;
      // Keep the lowest grid (the one at the very bottom of the building).
      if (!best || elevation < best.elevation) {
        best = { elevation, axes: axisOut };
      }
    }

    return best ? best.axes : [];
  } catch (err) {
    console.error("[Grids] extraction failed:", err);
    return null;
  } finally {
    if (api && modelID !== -1) {
      try { api.CloseModel(modelID); } catch (e) { /* ignore */ }
    }
  }
}

// Scores a candidate frame for the grid overlay. A project grid is a HORIZONTAL
// plan, so flatness (near-zero vertical spread after transform) dominates the
// score — this is what disambiguates Z-up vs Y-up frames, since rotations
// preserve size and center distance alone can favour the wrong one. Ties are
// then broken by horizontal centering on the model and by sitting near the
// model's base (it is the bottom grid). Lower is better.
function scoreGridCandidate(pts, modelBox) {
  if (!pts.length || !modelBox || modelBox.isEmpty()) return Infinity;
  const gb = new THREE.Box3().setFromPoints(pts);
  const gSize = gb.getSize(new THREE.Vector3());
  const gc = gb.getCenter(new THREE.Vector3());
  const mc = modelBox.getCenter(new THREE.Vector3());
  const mSize = modelBox.getSize(new THREE.Vector3());
  const modelDiag = mSize.length() || 1;
  const gridDiag = gSize.length() || 1e-6;

  // 1. Flatness: vertical (scene Y) spread relative to the grid's own extent.
  const flatness = gSize.y / gridDiag; // ~0 when horizontal, ~0.5+ when upright

  // 2. Horizontal centering (XZ plane only — height handled separately).
  const horizDist =
    Math.hypot(gc.x - mc.x, gc.z - mc.z) / modelDiag;

  // 3. Comparable size.
  const sizePenalty = Math.abs(Math.log(gridDiag / modelDiag));

  // 4. Bottom grid should sit near the model's base.
  const modelHeight = Math.max(mSize.y, 1e-6);
  const basePenalty = Math.abs(gc.y - modelBox.min.y) / modelHeight;

  return flatness * 6 + horizDist + sizePenalty * 0.5 + basePenalty * 0.25;
}

// Builds THREE lines + tag labels from serializable grid data. The IFC coords
// are Z-up; the scene may be Y-up (or re-origined). Rather than guess, we try a
// few candidate transforms and keep the one whose footprint actually lands on
// the model, then add the overlay to the scene in world space.
function buildGridObjectsFromData(gridData) {
  const group = state.projectGridsGroup;
  disposeGroupChildren(group);
  // Overlay lives in world space (not parented to the model object).
  if (group.parent !== scene3) {
    if (group.parent) group.parent.remove(group);
    scene3.add(group);
  }
  if (!Array.isArray(gridData) || gridData.length === 0) return 0;

  // Gather all raw points once to evaluate candidate frames.
  const rawAll = [];
  for (const g of gridData)
    for (const p of g.points || []) rawAll.push(new THREE.Vector3(p[0], p[1], p[2]));
  if (rawAll.length < 2) return 0;

  const candidates = [
    { name: "raw", mat: new THREE.Matrix4() },
    { name: "zUpToYUp", mat: new THREE.Matrix4().makeRotationX(-Math.PI / 2) },
    { name: "zUpToYUp+", mat: new THREE.Matrix4().makeRotationX(Math.PI / 2) },
  ];
  if (state.currentModel?.object) {
    state.currentModel.object.updateMatrixWorld(true);
    const mw = state.currentModel.object.matrixWorld.clone();
    candidates.push({ name: "modelWorld", mat: mw });
    // Model matrix applied ON TOP of the up-axis conversion (covers engines
    // whose vertices are converted at serialize time AND transformed at object
    // level, e.g. re-origin translations).
    candidates.push({
      name: "modelWorld*zUpToYUp",
      mat: mw.clone().multiply(new THREE.Matrix4().makeRotationX(-Math.PI / 2)),
    });
  }

  const modelBox = getModelBox();
  let chosen = candidates[1]; // default to Z-up→Y-up
  if (modelBox && !modelBox.isEmpty()) {
    let bestScore = Infinity;
    const scores = {};
    for (const c of candidates) {
      const tp = rawAll.map((v) => v.clone().applyMatrix4(c.mat));
      const score = scoreGridCandidate(tp, modelBox);
      scores[c.name] = Number(score.toFixed(3));
      if (score < bestScore) {
        bestScore = score;
        chosen = c;
      }
    }
    console.info("[Grids] frame scores:", scores, "→ chosen:", chosen.name);
  }
  state.gridTransformName = chosen.name;
  const M = chosen.mat;
  state.gridFrameMatrix = M.clone(); // reused to move the grid between levels
  group.position.set(0, 0, 0); // geometry is baked in world coords

  const lineMat = new THREE.LineBasicMaterial({
    color: 0x2563eb,
    transparent: true,
    opacity: 0.95,
  });
  const bbox = new THREE.Box3();
  const labelDefs = [];
  let axisCount = 0;

  for (const g of gridData) {
    const pts = (g.points || []).map((p) =>
      new THREE.Vector3(p[0], p[1], p[2]).applyMatrix4(M),
    );
    if (pts.length < 2) continue;
    group.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), lineMat));
    pts.forEach((p) => bbox.expandByPoint(p));
    if (g.tag) {
      const a = pts[0];
      const b = pts[pts.length - 1];
      const dir = a.clone().sub(b);
      if (dir.lengthSq() > 1e-9) dir.normalize();
      // A circular tag at BOTH ends of the axis.
      labelDefs.push({ tag: String(g.tag), anchor: a.clone(), dir });
      labelDefs.push({ tag: String(g.tag), anchor: b.clone(), dir: dir.clone().negate() });
    }
    axisCount++;
  }

  const diag = bbox.getSize(new THREE.Vector3()).length() || 10;
  const labelSize = Math.max(diag * 0.02, 0.3);
  for (const def of labelDefs) {
    const sprite = makeGridLabelSprite(def.tag, labelSize);
    // Anchor/dir kept so the label can be re-offset each time its
    // camera-distance scale changes (see updateGridLabelScales).
    sprite.userData.__gridLabel = true;
    sprite.userData.__anchor = def.anchor.clone();
    sprite.userData.__dir = def.dir.clone();
    sprite.position.copy(def.anchor).addScaledVector(def.dir, labelSize * 0.9);
    group.add(sprite);
  }
  updateGridLabelScales();
  return axisCount;
}

async function buildProjectGrids() {
  // Prefer data we already have: cached from a prior session, or extracted
  // earlier this session. Only fall back to a fresh web-ifc pass when neither
  // exists AND we still hold the IFC bytes.
  if (!Array.isArray(state.gridData)) {
    if (state.ifcBytesForGrids?.length) {
      setViewerStatus(uiText("vwReadingProjectGridAxes", "Reading project grid axes…"));
      state.gridData = await extractGridData();
    }
  }
  if (!Array.isArray(state.gridData)) {
    setViewerStatus(
      uiText("vwProjectGridsNoAxis", "Project grids: no axis data for this model. Open it from the IFC once to cache the grids."),
    );
    return false;
  }

  const count = buildGridObjectsFromData(state.gridData);
  state.projectGridsBuilt = true;
  if (count === 0) {
    setViewerStatus(uiText("vwNoIfcgridAxesFound", "No IfcGrid axes found in this model."));
    return false;
  }
  // Position the axes at the bottom of the lowest currently-visible level.
  await ensureGridStoreys();
  updateGridElevation();
  setViewerStatus(uiText("vwProjectGridsAxesReady", "Project grids: {n} axes ready.", { n: count }));
  return true;
}

// Builds { elevation, ids } per IfcBuildingStorey (sorted low→high), cached per
// model. Elevations come from IfcBuildingStorey.Elevation; only their DIFFERENCES
// are used, so a relative origin is fine. ids are the storey's descendants, used
// to test which levels are currently visible.
async function ensureGridStoreys() {
  if (Array.isArray(state.gridStoreys)) return state.gridStoreys;
  const out = [];
  try {
    await ensureStructureIndexes();
    const index = state.spatialIndex;
    const storeyIds = [...(await getIfcClassLocalIds("IFCBUILDINGSTOREY"))];
    if (storeyIds.length && index) {
      const data =
        typeof state.currentModel?.getItemsData === "function"
          ? await state.currentModel.getItemsData(storeyIds, { attributesDefault: true })
          : [];
      for (let i = 0; i < storeyIds.length; i++) {
        const id = storeyIds[i];
        const item = data[i];
        const elevRaw = readAttr(item, "Elevation");
        const elevation = Number(
          elevRaw && typeof elevRaw === "object" ? elevRaw.value : elevRaw,
        );
        const ids = collectDescendantIdsFromIndex(id, index);
        out.push({
          id,
          name: readAttr(item, "Name") || `#${id}`,
          elevation: Number.isFinite(elevation) ? elevation : 0,
          ids: ids instanceof Set ? ids : new Set(),
        });
      }
      out.sort((a, b) => a.elevation - b.elevation);
    }
  } catch (err) {
    console.warn("[Grids] storey list failed:", err);
  }
  state.gridStoreys = out;
  return out;
}

// Moves the grid overlay to the bottom of the lowest VISIBLE level. A level is
// "visible" when any of its elements are currently shown (classifier level
// hiding removes them from classifierVisibleExpressIDs). Shift is applied along
// the model's up direction, derived from the same frame matrix used at build.
function updateGridElevation() {
  const group = state.projectGridsGroup;
  const storeys = state.gridStoreys;
  const M = state.gridFrameMatrix;
  if (!group || !M || !Array.isArray(storeys) || storeys.length === 0) return;

  const visible = state.classifierVisibleExpressIDs; // null = all visible
  const isStoreyVisible = (s) => {
    if (!visible) return true; // nothing hidden
    if (visible.size === 0) return false; // everything hidden
    for (const id of s.ids) if (visible.has(id)) return true;
    return false;
  };

  const baseElevation = storeys[0].elevation; // lowest storey = baked position
  let target = null;
  for (const s of storeys) {
    if (isStoreyVisible(s)) {
      target = s;
      break;
    }
  }
  if (!target) {
    group.position.set(0, 0, 0);
    return;
  }

  const delta = target.elevation - baseElevation; // in IFC length units
  // Up direction (+Z in IFC) transformed by the chosen frame, scale included.
  const up = new THREE.Vector3(M.elements[8], M.elements[9], M.elements[10]);
  group.position.copy(up.multiplyScalar(delta));
  updateFragments(false);
}

// Background: extract grid data after an IFC load and persist it into the
// existing fragments-cache entry, so cached (.frag) opens can show grids
// without the IFC bytes. Non-blocking — never delays first render.
async function cacheGridDataInBackground(file) {
  try {
    if (Array.isArray(state.gridData)) {
      await updateCachedGridData(file, state.gridData);
      return;
    }
    const gridData = await extractGridData();
    if (!Array.isArray(gridData)) return;
    state.gridData = gridData;
    await updateCachedGridData(file, gridData);
  } catch (err) {
    console.warn("[Grids] background cache skipped:", err);
  }
}

async function toggleProjectGrids(btn) {
  if (!state.projectGridsBuilt) {
    const ok = await buildProjectGrids();
    if (!ok) {
      if (btn) btn.removeAttribute("active");
      return;
    }
  }
  const g = state.projectGridsGroup;
  g.visible = !g.visible;
  if (g.visible) updateGridLabelScales();
  if (btn) {
    if (g.visible) btn.setAttribute("active", "");
    else btn.removeAttribute("active");
  }
  updateFragments(false);
}
const selectionMaterial = {
  color: new THREE.Color("#93c5fd"),
  opacity: 0.8, // 80% transparent fill so the element stays readable
  transparent: true,
  renderedFaces: 1,
  depthTest: false,
  depthWrite: false,
  preserveOriginalMaterial: true,
};

// One highlight material definition per classifier colour, cached so every
// group with the same colour shares one registry entry in the worker. Unlike
// the selection material these are opaque, depth-tested solids: they REPLACE
// the element's look rather than tinting over it.
const classifierHighlightMaterials = new Map();
function getClassifierHighlightMaterial(color) {
  const key = String(color).toLowerCase();
  let mat = classifierHighlightMaterials.get(key);
  if (!mat) {
    mat = {
      color: new THREE.Color(color),
      opacity: 1,
      transparent: false,
      renderedFaces: 1,
      depthTest: true,
      depthWrite: true,
    };
    classifierHighlightMaterials.set(key, mat);
  }
  return mat;
}

const CLASSIFIER_ORIGINAL_MATERIAL = "__original_material__";
const CLASSIFIER_COLOR_PALETTE = [
  { get label() { return uiText("vclsOriginalMaterial", "Original material"); }, value: CLASSIFIER_ORIGINAL_MATERIAL },
  { label: "#d4d4d8", value: "#d4d4d8" },
  { label: "#fecaca", value: "#fecaca" },
  { label: "#fca5a5", value: "#fca5a5" },
  { label: "#fde68a", value: "#fde68a" },
  { label: "#fcd34d", value: "#fcd34d" },
  { label: "#d9f99d", value: "#d9f99d" },
  { label: "#bef264", value: "#bef264" },
  { label: "#a7f3d0", value: "#a7f3d0" },
  { label: "#6ee7b7", value: "#6ee7b7" },
  { label: "#a5f3fc", value: "#a5f3fc" },
  { label: "#67e8f9", value: "#67e8f9" },
  { label: "#bfdbfe", value: "#bfdbfe" },
  { label: "#93c5fd", value: "#93c5fd" },
  { label: "#ddd6fe", value: "#ddd6fe" },
  { label: "#c4b5fd", value: "#c4b5fd" },
];
const CLASSIFIER_ASSIGNABLE_COLORS = CLASSIFIER_COLOR_PALETTE.filter(
  (entry) => entry.value !== CLASSIFIER_ORIGINAL_MATERIAL,
).map((entry) => entry.value);

const MODEL_TAG_NONE = "";
// ONE shared discipline vocabulary: js/common.js (liteAECO.disciplines),
// loaded as a classic script before this bundle. The hub uses the same list
// and the same inference, and a model's discipline is recorded project-wide
// in the CDE log (model.discipline, core build 18).
const SHARED_DISCIPLINES = window.liteAECO?.disciplines || null;
if (!SHARED_DISCIPLINES) console.warn("[viewer] js/common.js did not load: discipline pickers stay empty.");
// inference order (roles included, for colours and labels)
const MODEL_TAG_DEFINITIONS = SHARED_DISCIPLINES ? SHARED_DISCIPLINES.all() : [];
// every model picker: A-Z, model codes only (role codes are contacts / BCF)
const MODEL_TAG_DEFINITIONS_SORTED = SHARED_DISCIPLINES ? SHARED_DISCIPLINES.models() : [];
const MODEL_TAGS_BY_CODE = new Map(
  MODEL_TAG_DEFINITIONS_SORTED.map((tag) => [tag.code, tag]),
);


const INITIAL_CAMERA = {
  eye: new THREE.Vector3(30, 30, 30),
  target: new THREE.Vector3(0, 0, 0),
};
let enhancedCameraNavigationWired = false;
let lastAutoOrbitRaycastAt = 0;
const autoOrbitRaycaster = new THREE.Raycaster();
const autoOrbitPointer = new THREE.Vector2();
const autoOrbitLastPoint = new THREE.Vector3();
const autoOrbitHitPoint = new THREE.Vector3();

configureCameraControls();
resetCameraToInitial(false);

window.OBC = OBC;
window.WEBIFC = WEBIFC;
window.ifcLoader = ifcLoader;
window.world = world;

/**
 * Resolves the base path used to load the WebIFC WASM files from the bundled application assets.
 */
function getWasmBasePath() {
  return `${window.location.origin}/src/`;
}

// ============================================================
// 4a. ENGINE INIT — accurate-boolean configuration
// ============================================================
/**
 * Enables file input controls once the viewer engine is ready and updates the setup status text.
 */
function enableFileLoading(
  status = uiText("vwEngineReadyDragA", "Engine ready. Drag a file or click to browse"),
) {
  const currentFileInput = document.getElementById("fileInput") || fileInput;
  const currentLoaderStatus =
    document.getElementById("ifc-loader-status") || loaderStatus;
  state.engineReady = true;
  wireFileInput(currentFileInput);
  if (currentLoaderStatus) {
    currentLoaderStatus.textContent = status;
    currentLoaderStatus.classList.remove("text-slate-400", "text-red-600");
    currentLoaderStatus.classList.add("text-emerald-600");
  }
}

let fragmentsReadyPromise = null;

/**
 * Initializes the fragments manager on demand before a model is loaded or queried.
 */
// Engine worker pool. Each model gets its own worker until the cap; past
// it, a new model SHARES a worker (routed by model count, not by load), so
// a small model can wait behind a big one's parse (seen: 0.3 MB model,
// 13.6 s "parse"). The default cap is threads - 3; one worker per thread
// (max 16) lets a federation of that size give every model its own worker.
// Workers start lazily, one per model. Override: localStorage
// "liteaeco.fragMaxWorkers" = a number (>= 2).
// Measured (8 threads, 8 models): the engine default (threads - 3 = 5
// workers) gave the best queue (23 s); 8 workers 33 s, 8 workers with 4
// loads 41 s. More workers = more threads fighting for the same cores.
// So: engine default unless overridden.
function fragMaxWorkers() {
  try {
    const forced = parseInt(localStorage.getItem("liteaeco.fragMaxWorkers") || "", 10);
    if (forced >= 2) return forced;
  } catch { /* private mode */ }
  return undefined; // engine default
}

async function ensureFragmentsReady() {
  if (fragments.initialized) return;
  if (!fragmentsReadyPromise) {
    fragmentsReadyPromise = Promise.resolve(OBC.FragmentsManager.getWorker())
      .then((worker) => {
        // passed through to FRAGS.FragmentsModels (OBC init forwards options)
        const mw = fragMaxWorkers();
        if (!fragments.initialized) fragments.init(worker, mw ? { maxWorkers: mw } : undefined);
      })
      .catch((err) => {
        fragmentsReadyPromise = null;
        throw err;
      });
  }
  await fragmentsReadyPromise;
}

/**
 * Requests a fragments/core refresh, optionally forcing an update when available in the current API version.
 */
function updateFragments(force = false) {
  if (!fragments.initialized) return;
  const core = fragments.core;
  if (typeof core.update === "function") core.update(force);
}

// With a clip plane active, fragments.core.update() additionally recomputes
// section geometry. Crucially, a clip plane is fixed in world space, so moving
// the CAMERA (zoom/orbit/pan) never changes what it cuts — intermediate
// recomputes during motion are wasted work and were the main perf drain.
// Strategy when clipping is active: skip recompute during motion, run exactly
// one accurate update once motion settles. LOD/visibility still refresh via the
// trailing update.
let fragmentUpdateTrailingTimer = null;
const FRAGMENT_REST_DELAY = 120;
/**
 * Debounces expensive fragment updates while section clipping is active.
 */
function updateFragmentsThrottled() {
  if (!fragments.initialized) return;
  // Camera motion never changes a world-fixed section cut, nor the stored
  // colours — but it DOES change what should be culled / which LOD is drawn.
  // Deferring the light update() during motion froze culling, so on a fully
  // coloured model, zooming in kept drawing all the off-screen geometry →
  // the reported slowdown. update(false) is the cheap culling/LOD path and
  // does NOT recompute stored colours, so we keep it live whenever colours or
  // filters are active. Only a section plane (whose recompute can be costly)
  // still defers to a single trailing update once motion settles.
  const sectionActive = !!state.sectionPlane;
  if (!sectionActive) {
    updateFragments(false); // live LOD/culling — keeps coloured models smooth
    return;
  }
  // Section active: defer the (potentially expensive) refresh to motion rest.
  // force=false here; force=true is reserved for when the plane itself changes
  // (onAfterDrag / create / delete).
  if (fragmentUpdateTrailingTimer)
    window.clearTimeout(fragmentUpdateTrailingTimer);
  fragmentUpdateTrailingTimer = window.setTimeout(() => {
    fragmentUpdateTrailingTimer = null;
    updateFragments(false);
  }, FRAGMENT_REST_DELAY);
}

/**
 * Applies the WebIFC loader settings that control coordinate handling and optional categories.
 */
function applyIfcRuntimeSettings() {
  if (!ifcLoader.settings) ifcLoader.settings = {};
  if (!ifcLoader.settings.webIfc) ifcLoader.settings.webIfc = {};
  ifcLoader.settings.autoSetWasm = false;
  ifcLoader.settings.wasm = { path: getWasmBasePath(), absolute: true };
  ifcLoader.settings.customLocateFileHandler = (path) =>
    new URL(path, getWasmBasePath()).href;

  const s = ifcLoader.settings.webIfc;
  // Keep FALSE — see the long-form rationale in initEngine where the same flag
  // is set. Both call sites must agree because loadModelIntoViewer only calls
  // applyIfcRuntimeSettings(), so this value is what actually reaches web-ifc.
  // values live in js/webifc/ifc-convert.js (shared with the hub converter)
  Object.assign(s, WEB_IFC_SETTINGS);

  const ex = ifcLoader.settings?.excludedCategories;
  if (ex instanceof Set) {
    ex.clear();
    if (WEBIFC.IFCOPENINGELEMENT !== undefined)
      ex.add(WEBIFC.IFCOPENINGELEMENT);
  }
}

/**
 * Bootstraps scene, camera, renderer, IFC loader, controls, lighting, and viewer helper subsystems.
 */
async function initEngine() {
  try {
    if (!state.engineReady) setLoaderStatus(uiText("vwInitializingEngine", "Initializing engine…"));
    await ensureFragmentsReady();

    // Pending data-box framing must never override navigation or explicit views.
    const invalidateLoadCamera = () => {
      // the load preview's own fits are not user navigation
      if (performance.now() < (state.previewFitUntil || 0)) return;
      state.loadCameraRevision++;
    };
    for (const event of ["controlstart", "control", "transitionstart"]) {
      world.camera.controls.addEventListener(event, invalidateLoadCamera);
    }

    // edges-at-rest: pen pass off during motion, back shortly after
    world.camera.controls.addEventListener("controlstart", suspendEdgesForMotion);
    world.camera.controls.addEventListener("controlend", scheduleEdgeRestore);
    world.camera.controls.addEventListener("controlend", scheduleShadowRefit);
    world.camera.controls.addEventListener("update", () => {
      // wheel zoom / inertia emit only "update"
      suspendEdgesForMotion();
      scheduleEdgeRestore();
      scheduleShadowRefit();
      updateFragmentsThrottled();
      updateMeasureLabels();
      updateGizmoScales();

      // viewCubeGizmo.update() intentionally omitted — the viewer render loop
      // updates the cube on actual camera movement, avoiding double work here.
    });

    // OrthoPerspectiveCamera can change its active internal camera when the
    // projection changes. Rebind fragment models and helper UI to the new camera.
    world.onCameraChanged?.add?.(() => handleViewerCameraChanged());
    world.camera.projection?.onChanged?.add?.(() => handleViewerCameraChanged());

    initViewCubeGizmo();

    fragments.list.onItemSet.add(({ value: model }) => {
      model.useCamera(world.camera.three);
      if (!model.object.parent) scene3.add(model.object);
      // NOTE: no colour re-apply hooks needed here anymore. Classifier colours
      // are applied through the highlight registry, which the worker honours on
      // every tile (re)build — colours survive streaming natively.
      // Do NOT set model.getClippingPlanesEvent. Setting it makes the fragments
      // engine draw its OWN solid cap fill at the cut (in each element's colour),
      // which then coincides with the manual grey cap from rebuildSectionFill —
      // two surfaces at identical depth z-fight, producing the flicker. Leaving
      // it at its default ([] ) keeps the cut (still clipped by the Clipper) but
      // hollow, so the single manual grey cap is the only fill. The manual cap
      // reads planes directly via getActiveClippingPlanes(), not this event.
      updateFragments(true);
    });

    fragments.core.models.materials.list.onItemSet.add(
      ({ value: material }) => {
        setMaterialSidedness(material, state.doubleSided);
        if (!("isLodMaterial" in material && material.isLodMaterial)) {
          material.polygonOffset = true;
          material.polygonOffsetUnits = 1;
          // Per-material random offset (matches ThatOpen's Clipper tutorial "remove
          // z-fighting" step). A CONSTANT factor leaves coplanar faces revealed by
          // the cut fighting for the same depth — the shimmer that looked like a
          // second section plane. A distinct factor per material separates them.
          material.polygonOffsetFactor = Math.random();
        }
        // NOTE: clipping is applied to fragment materials automatically by the
        // engine when a Clipper plane exists — no manual per-material call needed.
      },
    );

    ifcLoader.onIfcImporterInitialized.add((importer) => {
      importer.wasm.path = getWasmBasePath();
      importer.wasm.absolute = true;
      importer.webIfcSettings = ifcLoader.settings.webIfc;
    });

    ifcLoader.setup({
      autoSetWasm: false,
      wasm: { path: getWasmBasePath(), absolute: true },
    });
    applyIfcRuntimeSettings();

    // ============================================================
    // CRITICAL: tune web-ifc for completeness over speed.
    // The previous symptom — walls with N openings disappearing —
    // is the well-known FAST_BOOLS dropout. Force the precise
    // (CGAL/Manifold) CSG path even though it's slower.
    // ============================================================
    // Make sure the settings objects exist
    if (!ifcLoader.settings) ifcLoader.settings = {};
    if (!ifcLoader.settings.webIfc) ifcLoader.settings.webIfc = {};

    const s = ifcLoader.settings.webIfc;

    // FALSE keeps geometry in the IFC's original world coords (real survey
    // easting/northing if present). TRUE would translate each model
    // independently toward the origin — fine for a single model, but breaks
    // federated workflows because web-ifc derives the offset per-file (from
    // the first geometry/placement it sees), so two coordinated IFCs end up
    // shifted relative to each other. Kept FALSE so federation stays an option;
    // float-precision jitter at large coords is the trade-off, addressed by
    // applying a single shared project offset at load time if/when needed.
    // COORDINATE_TO_ORIGIN false, OPTIMIZE_PROFILES true, USE_FAST_BOOLS
    // false (precise CSG), memory + curve fidelity: the values live in
    // js/webifc/ifc-convert.js so the hub converter bakes identical frags.
    Object.assign(s, WEB_IFC_SETTINGS);

    // Excluded categories: openings are cut-out volumes.
    // Spaces stay loaded so they can be toggled from the classifier.
    const ex = ifcLoader.settings?.excludedCategories;
    if (ex instanceof Set) {
      ex.clear();
      if (WEBIFC.IFCOPENINGELEMENT !== undefined)
        ex.add(WEBIFC.IFCOPENINGELEMENT);
    }

    enableFileLoading();

    // Activate model edges by default — done here (not at module scope)
    // because the postproduction passes only exist after components.init()
    // and the renderer is live. setModelEdges retries internally if needed.
    if (state.modelEdges) setModelEdges(true);

    console.log(
      "[IFC] settings →",
      JSON.parse(JSON.stringify(ifcLoader.settings || {}, jsonSafe)),
    );
  } catch (err) {
    console.error("Engine init failed:", err);
    enableFileLoading(uiText("vwEngineReadyDragA", "Engine ready. Drag a file or click to browse"));
  }
}
enableFileLoading();
initEngine();
document.addEventListener("DOMContentLoaded", () =>
  window.setTimeout(() => enableFileLoading(), 0),
);
window.addEventListener("load", () => enableFileLoading());
window.setTimeout(() => enableFileLoading(), 1000);

/**
 * JSON.stringify replacer that converts unsupported values into serializable diagnostic output.
 */
function jsonSafe(_k, v) {
  if (v instanceof Set) return Array.from(v);
  return v;
}

// ============================================================
// 5. UI HELPERS
// ============================================================
/**
 * Writes status feedback in the setup/upload area and optionally applies a visual tone.
 */
function setLoaderStatus(msg, tone) {
  if (!loaderStatus) return;
  loaderStatus.textContent = msg || "";
  loaderStatus.classList.remove(
    "text-slate-400",
    "text-emerald-600",
    "text-red-600",
  );
  if (tone === "emerald") loaderStatus.classList.add("text-emerald-600");
  else if (tone === "red") loaderStatus.classList.add("text-red-600");
  else loaderStatus.classList.add("text-slate-400");
}

/**
 * Writes concise status feedback in the 3D viewer toolbar.
 */
function setViewerStatus(msg) {
  if (viewerStatus) viewerStatus.textContent = msg || "";
}

/**
 * Displays the blocking viewer loading overlay with a contextual message.
 */
function showViewerLoading(text) {
  viewerLoadingText.textContent = text || uiText("v3dLoadingGeometry", "Loading geometry…");
  viewerLoading.classList.remove("hidden");
}

/**
 * Hides the viewer loading overlay.
 */
function hideViewerLoading() {
  viewerLoading.classList.add("hidden");
}

// ---------------------------------------------------------------------------
// Background-activity pill: small non-blocking indicator at the top of the
// viewer. The blocking overlay hides as soon as geometry is visible, but the
// load is NOT settled then — classifier rebuild, georeference refits and the
// final camera flight are still running, which read as "loaded" followed by a
// surprise camera move. The pill stays up until that work lands. Reference
// counted so overlapping tasks share it; other layers may use window.__bgTask.
const bgActivity = { count: 0, el: null, textEl: null };

function bgActivityEl() {
  if (bgActivity.el) return bgActivity.el;
  const host = document.getElementById("three-container");
  if (!host) return null;
  const el = document.createElement("div");
  el.id = "viewer-bg-activity";
  el.dataset.viewerTheme = "";
  el.className =
    "hidden absolute top-3 left-1/2 -translate-x-1/2 z-[30] " +
    "flex items-center gap-2 px-3 py-1.5 rounded-full bg-white/90 " +
    "backdrop-blur-sm border border-slate-200 shadow-sm pointer-events-none";
  const spin = document.createElement("div");
  spin.className = "v3d-spinner";
  const txt = document.createElement("span");
  txt.className = "text-[11px] text-slate-600 whitespace-nowrap";
  el.appendChild(spin);
  el.appendChild(txt);
  host.appendChild(el);
  bgActivity.el = el;
  bgActivity.textEl = txt;
  return el;
}

// Load-time paint pump. Fragments only moves finished tiles from the
// worker into the scene when fragments.update runs, and this app renders
// on demand — during a hands-off load nothing pumps, so tiles pile up
// invisible and appear all at once at the end (confirmed in the field:
// orbiting during a load makes elements stream in, stopping freezes it).
// While any background task is active, tick a gentle update so streaming
// paints progressively. Bounded to the task window, idle cost zero.
const BG_PUMP_MS = 200;
const BG_PUMP_EPS = 0.0001; // 0.1 mm — invisible, changes the camera hash
let bgPumpTimer = null;
let bgPumpFlip = 1;
function bgPumpStart() {
  if (bgPumpTimer) return;
  bgPumpTimer = setInterval(() => {
    try {
      // fragments delivers finished tiles only when the CAMERA changed —
      // update(force) alone is ignored (field-verified). Nudge the camera
      // by a sub-millimetre epsilon, alternating so it never drifts, then
      // update: the user's "tiny zoom" trick, invisible and continuous.
      const cam = world?.camera?.three;
      if (cam) {
        cam.position.x += BG_PUMP_EPS * bgPumpFlip;
        bgPumpFlip = -bgPumpFlip;
        cam.updateMatrixWorld(true);
      }
      updateFragments(true);
    } catch (err) { /* renderer not ready */ }
  }, BG_PUMP_MS);
}
function bgPumpStop() {
  if (!bgPumpTimer) return;
  clearInterval(bgPumpTimer);
  bgPumpTimer = null;
  try { updateFragments(true); } catch (err) { /* final settle */ }
}

function bgTaskBegin(label) {
  const el = bgActivityEl();
  bgActivity.count++;
  bgPumpStart();
  if (el) {
    if (bgActivity.textEl)
      bgActivity.textEl.textContent = label || uiText("vwLoadingInBackground", "Loading in background…");
    el.classList.remove("hidden");
    el.classList.add("flex");
  }
}

function bgTaskEnd() {
  bgActivity.count = Math.max(0, bgActivity.count - 1);
  if (bgActivity.count === 0) {
    bgPumpStop();
    if (bgActivity.el) {
      bgActivity.el.classList.add("hidden");
      bgActivity.el.classList.remove("flex");
    }
  }
}
window.__bgTask = { begin: bgTaskBegin, end: bgTaskEnd };

/**
 * Formats file sizes into readable byte, KB, or MB strings.
 */
function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

// ============================================================
// 6. LAYOUT SWITCHING
// ============================================================
/**
 * Switches the shell to the focused 3D-viewer layout.
 */
function setLayoutForFullscreen() {
  wrapper.classList.remove(
    "p-4",
    "md:p-6",
    "flex-col",
    "items-center",
    "justify-start",
    "pt-12",
  );
  wrapper.classList.add("p-0", "items-start", "min-h-0");
  appCont.classList.remove("max-w-7xl", "shrink-0");
  appCont.classList.add("flex-1", "min-w-0", "min-h-0", "max-w-full", "h-full");
}

/**
 * Restores the shell to the regular setup/introduction layout.
 */
function setLayoutForStandard() {
  wrapper.classList.remove("p-0", "items-start", "min-h-0");
  wrapper.classList.add(
    "p-4",
    "md:p-6",
    "flex-col",
    "items-center",
    "justify-start",
    "pt-12",
  );
  appCont.classList.remove(
    "flex-1",
    "min-w-0",
    "min-h-0",
    "max-w-full",
    "h-full",
  );
  appCont.classList.add("max-w-7xl", "shrink-0");
}

/**
 * Activates one of the high-level app sections and synchronizes navigation button state.
 */
function showSection(which) {
  // one left dock at a time, and none survives a module/section switch
  try { window.__leftDock?.closeCurrent?.(); } catch (err) { /* no dock */ }
  // External Data overlay lives outside these sections. Hide it on any tab
  // switch, but keep it if it is docked under the viewer and we're entering
  // the viewer (the dock is meant to coexist with the 3D view).
  if (window.__extHideSection) {
    const keep = which === "viewer" && window.__extIsDocked && window.__extIsDocked();
    if (!keep) window.__extHideSection();
  }
  if (window.__issuesHideSection) window.__issuesHideSection();
  if (window.__clsHideSection) window.__clsHideSection();
  // Reset all sections + nav states first
  introSection.style.display = "none";
  viewerSection.classList.add("hidden");
  viewerSection.classList.remove("flex");
  treeSection.classList.add("hidden");
  treeSection.classList.remove("flex");
  navSetup.classList.remove("active");
  navViewer.classList.remove("active");
  if (navTree) navTree.classList.remove("active");

  if (which === "viewer") {
    viewerSection.classList.remove("hidden");
    viewerSection.classList.add("flex");
    navViewer.classList.add("active");
    setLayoutForFullscreen();
    requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
  } else if (which === "tree") {
    treeSection.classList.remove("hidden");
    treeSection.classList.add("flex");
    if (navTree) navTree.classList.add("active");
    setLayoutForFullscreen();
    if (window.lucide) window.lucide.createIcons();
    // Refresh selection sync when entering
    if (state.selectedExpressID != null) {
      selectInTreeById(state.selectedExpressID, { scroll: true });
      renderElementProperties(state.selectedExpressID);
    }
  } else {
    introSection.style.display = "";
    navSetup.classList.add("active");
    setLayoutForStandard();
  }
}

// ============================================================
// 7. DROP ZONE
// ============================================================
/**
 * Checks whether a selected file appears to be an IFC or preconverted Fragments model.
 */
function isIfcFile(file) {
  return !!file?.name?.toLowerCase?.().endsWith(".ifc");
}

function isFragFile(file) {
  return !!file?.name?.toLowerCase?.().endsWith(".frag");
}

function isSupportedModelFile(file) {
  return isIfcFile(file) || isFragFile(file);
}

/**
 * Stores the chosen model file, updates metadata labels, and enables the viewer navigation controls.
 */
function unlockViewerControls(file) {
  if (!isSupportedModelFile(file)) return;

  state.loadedFile = file;

  const currentFileNameLabel =
    document.getElementById("ifc-file-name") || fileNameLabel;
  const currentInfoSize = document.getElementById("info-size") || infoSize;
  const currentInfoDate = document.getElementById("info-date") || infoDate;
  const currentOpenViewerBtn =
    document.getElementById("open-viewer-btn") || openViewerBtn;
  const currentNavViewer = document.getElementById("nav-viewer") || navViewer;

  if (currentFileNameLabel) {
    currentFileNameLabel.textContent = file.name;
    currentFileNameLabel.classList.remove("text-slate-500");
    currentFileNameLabel.classList.add("text-blue-600", "font-bold");
  }
  if (currentInfoSize) currentInfoSize.textContent = formatSize(file.size);
  if (currentInfoDate)
    currentInfoDate.textContent = new Date(file.lastModified).toLocaleString();

  [currentOpenViewerBtn, currentNavViewer].forEach((button) => {
    if (!button) return;
    button.disabled = false;
    button.removeAttribute("disabled");
    button.removeAttribute("title");
  });
}

/**
 * Opens the 3D viewer section and loads the selected IFC model when necessary.
 */
async function openIfcViewer(e) {
  e?.preventDefault?.();
  e?.stopPropagation?.();

  const input = document.getElementById("fileInput") || fileInput;
  const file = state.loadedFile || window.__pendingIfcFile || input?.files?.[0];
  if (!isSupportedModelFile(file)) {
    setLoaderStatus(uiText("vwSelectAnIfcOr", "Select an IFC or .frag file first."), "red");
    showSection("setup");
    return;
  }

  unlockViewerControls(file);
  showSection("viewer");

  if (!state.modelLoaded && !state.modelLoading) {
    await loadModelIntoViewer(file);
  }
}

window.openIfcViewer = openIfcViewer;

// ============================================================
// Dropzone modes (Phase 2b): "IFC Viewer" loads one file straight
// away (classic flow); "IFC Coordination" collects files into a
// removable queue and loads them all federated on demand.
// ============================================================
function coordFileKey(f) {
  return `${f.name}:${f.size}:${f.lastModified}`;
}

function handleIncomingFiles(fileList) {
  const all = Array.from(fileList || []);
  // Responsibility-Matrix / contacts Excel dropped alongside the models:
  // route it to the contacts importer instead of the model queue
  for (const f of all) {
    if (/\.xlsx$/i.test(f.name || "")) {
      window.__importContactsFile?.(f);
    }
  }
  const files = all.filter(isSupportedModelFile);
  if (!files.length) return;
  if (state.dropMode !== "coordination") {
    dispatchFileSelection(files[0]);
    return;
  }
  const firstEver = !state.pendingCoordFiles.length;
  for (const f of files) {
    const key = coordFileKey(f);
    if (!state.pendingCoordFiles.some((p) => coordFileKey(p) === key)) {
      state.pendingCoordFiles.push(f);
      // discipline preselected from the file name (same inference the
      // classifier uses); editable per row before loading
      // remembered choice from a previous session wins over inference
      if (!state.pendingCoordTags.has(key))
        state.pendingCoordTags.set(
          key,
          window.__cooProject?.recallTag?.(f.name) || inferModelTagCode(f.name),
        );
    }
  }
  state.pendingCoordFiles.sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }),
  );
  // project name appears as soon as the first file is queued (editable);
  // derived from the FIRST model in A-Z order
  if (firstEver && state.pendingCoordFiles.length)
    window.__cooProject?.ensureFromFile?.(state.pendingCoordFiles[0].name);
  renderCoordQueue();
}

function renderCoordQueue() {
  const rows = document.getElementById("coord-file-rows");
  const hint = document.getElementById("coord-file-hint");
  const loadBtn = document.getElementById("coord-load-all");
  if (!rows) return;
  const files = state.pendingCoordFiles;
  const fmt = (n) =>
    n > 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.round(n / 1024) + " KB";
  rows.innerHTML = files.length
    ? files
      .map(
        (f, i) => {
          const cur = String(state.pendingCoordTags.get(coordFileKey(f)) || "").toUpperCase();
          const opts =
            `<option value="">${uiText("loadTagOption", "Tag\u2026")}</option>` +
            MODEL_TAG_DEFINITIONS_SORTED.map(
              (t) =>
                `<option value="${t.code}"${t.code === cur ? " selected" : ""}>${t.code}</option>`,
            ).join("");
          return `
      <div class="flex items-center gap-2 px-2 py-1.5 text-xs">
        <select data-coord-tag="${i}" title="${uiText("loadTagTitle", "Discipline (shared with classifier and coordination)")}"
          class="shrink-0 text-[10px] border border-slate-200 rounded px-1 py-0.5 bg-white text-slate-600 cursor-pointer">${opts}</select>
        <span class="flex-1 min-w-0 truncate text-slate-700 font-medium" title="${f.name}">${f.name}</span>
        <span class="text-[10px] text-slate-400 shrink-0">${fmt(f.size)}</span>
        <button type="button" data-coord-remove="${i}" title="${uiText("loadRemove", "Remove")}"
          class="w-5 h-5 shrink-0 flex items-center justify-center rounded text-slate-300 hover:text-red-600 hover:bg-red-50">&times;</button>
      </div>`;
        },
      )
      .join("")
    : `<p class="text-slate-400 italic text-center py-3 text-xs">${uiText("loadNoFilesQueued", "No files queued.")}</p>`;
  if (hint)
    hint.textContent = files.length
      ? uiText("loadFilesQueued", "{n} file(s) queued", { n: files.length })
      : uiText("loadDropOrPickSeveral", "Drop or pick several .ifc files");
  if (loadBtn) loadBtn.disabled = !files.length;
  // the project selector offers the QUEUED files' names while a queue exists
  window.dispatchEvent(
    new CustomEvent("coo-queue-changed", {
      detail: { names: files.map((f) => f.name) },
    }),
  );
}

async function loadQueuedCoordination() {
  const files = [...state.pendingCoordFiles];
  if (!files.length) return;
  state.pendingCoordFiles = [];
  renderCoordQueue();
  // first file drives nav unlock, metadata and the session key chain
  dispatchFileSelection(files[0]);
  unlockViewerControls(files[0]);
  showSection("viewer");
  await loadModelsIntoViewer(files);
}

function wireDropModeUi() {
  const toggle = document.getElementById("drop-mode-toggle");
  const list = document.getElementById("coord-file-list");   // right panel (coordination)
  const info = document.getElementById("model-info-panel");  // right panel (viewer)
  const rows = document.getElementById("coord-file-rows");
  const loadBtn = document.getElementById("coord-load-all");
  const input = document.getElementById("fileInput");
  const desc = document.getElementById("drop-mode-desc");
  const pickBtn = document.getElementById("file-picker-btn");
  const orTxt = document.getElementById("ui-drop-ifc-or");
  const openBtn = document.getElementById("open-viewer-btn");
  if (!toggle || toggle.dataset.wired) return;
  toggle.dataset.wired = "1";

  // dropzone wording follows the mode (and the language)
  const applyDropModeText = () => {
    const coord = state.dropMode === "coordination";
    if (pickBtn) pickBtn.textContent = coord ? uiText("loadLoadIfcFiles", "Load .ifc files") : uiText("loadLoadIfcFile", "Load .ifc file");
    if (orTxt) orTxt.textContent = coord ? uiText("dropIfcOrMulti", "or drag and drop, several models allowed") : uiText("dropIfcOr", "or drag and drop");
    if (desc)
      desc.textContent = coord
        ? uiText("loadSeveralModelsDesc", "Several models. Federated coordination, diff and BCF.")
        : uiText("loadSingleModelExploreAudit", "Single model. Explore, audit and enrich");
  };
  document.addEventListener("languageLoaded", () => {
    applyDropModeText();
    renderCoordQueue();
  });

  const ACT = ["bg-white", "text-blue-600", "shadow-sm"];
  const IDLE = ["text-slate-500", "hover:text-slate-700"];
  toggle.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-mode]");
    if (!btn) return;
    state.dropMode = btn.dataset.mode;
    toggle.querySelectorAll("[data-mode]").forEach((b) => {
      const on = b === btn;
      b.classList.remove(...ACT, ...IDLE);
      b.classList.add(...(on ? ACT : IDLE));
    });
    const coord = state.dropMode === "coordination";
    // swap the right-hand panel: model info <-> project + queue
    list?.classList.toggle("hidden", !coord);
    list?.classList.toggle("flex", coord);
    info?.classList.toggle("hidden", coord);
    // dropzone wording follows the mode
    applyDropModeText();
    if (input) {
      if (coord) input.setAttribute("multiple", "");
      else input.removeAttribute("multiple");
    }
    // main action button: Load all models replaces Open 3D Viewer
    if (openBtn) {
      openBtn.classList.toggle("hidden", coord);
      openBtn.classList.toggle("flex", !coord);
    }
    if (loadBtn) {
      loadBtn.classList.toggle("hidden", !coord);
      loadBtn.classList.toggle("flex", coord);
    }
    if (coord) renderCoordQueue();
  });

  // IFC Coordination is the default mode
  toggle.querySelector('[data-mode="coordination"]')?.click();

  rows?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-coord-remove]");
    if (!btn) return;
    e.stopPropagation();
    state.pendingCoordFiles.splice(Number(btn.dataset.coordRemove), 1);
    renderCoordQueue();
  });

  rows?.addEventListener("change", (e) => {
    const sel = e.target.closest("[data-coord-tag]");
    if (!sel) return;
    e.stopPropagation();
    const f = state.pendingCoordFiles[Number(sel.dataset.coordTag)];
    if (f) {
      const t = String(sel.value || "").toUpperCase();
      state.pendingCoordTags.set(coordFileKey(f), t);
      window.__cooProject?.rememberTag?.(f.name, t);
    }
  });

  loadBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    loadQueuedCoordination().catch((err) =>
      console.error("[Coordination] queued load failed", err),
    );
  });
}
wireDropModeUi();

/**
 * Emits a normalized custom event so all file-picking paths share one selection flow.
 */
function dispatchFileSelection(file) {
  if (!file) return;
  // project layer: derive a project from the first file when none is open,
  // and preload its persisted georeference offset BEFORE any conversion
  try {
    window.__cooProject?.ensureFromFile?.(file.name);
    const off = window.__cooProject?.getOffset?.();
    if (off && !state.projectOffset) {
      // Sanity: offsets are METERS. Records written by the old unit-blind
      // build stored millimeter magnitudes (~3.3e7) — no place on Earth has
      // survey coordinates beyond ~1e7 m. A poisoned offset rebases one file
      // by thousands of km: the engine skips its geometry entirely and the
      // scene box explodes ("infinite" clipper). Discard and re-derive.
      const mag = Math.hypot(off[0], off[1]);
      if (mag > 1e7) {
        console.warn(
          "[Project] Discarding implausible stored offset (" +
          off.join(", ") +
          ") written by an older build in file units. It will be " +
          "re-derived in meters from the first georeferenced file.",
        );
        window.__cooProject?.setOffset?.({ x: 0, y: 0, z: 0 });
        // leave state.projectOffset null: the next rebase derives it fresh
      } else {
        state.projectOffset = new THREE.Vector3(off[0], off[1], off[2]);
      }
    }
  } catch (err) {
    console.warn("[Project] ensure failed", err);
  }
  unlockViewerControls(file);
  // drag-and-drop bypasses the file input's onchange, so unlock the
  // sidebar buttons (Quality Report / Explorer / External) here too
  if (window.__unlockNavForIfc) window.__unlockNavForIfc(file);
  window.__pendingIfcFile = file;
  window.dispatchEvent(new CustomEvent("ifc-file-selected", { detail: file }));
}

/**
 * Opens the native file picker while preventing duplicate browser click/change events.
 */
function openNativeFilePicker(e) {
  e?.preventDefault?.();
  e?.stopPropagation?.();
  const input = document.getElementById("fileInput") || fileInput;
  input?.click();
}

filePickerBtn?.addEventListener("click", openNativeFilePicker);

document.addEventListener("click", (e) => {
  if (!e.target?.closest?.("#file-picker-btn")) return;
  openNativeFilePicker(e);
});

document.addEventListener("click", (e) => {
  const zone = e.target?.closest?.("#drop-zone-ifc");
  if (
    !zone ||
    e.target?.id === "fileInput" ||
    e.target?.closest?.("#file-picker-btn")
  )
    return;
  openNativeFilePicker(e);
});

document.addEventListener(
  "click",
  (e) => {
    if (!e.target?.closest?.("#open-viewer-btn, #nav-viewer")) return;
    openIfcViewer(e);
  },
  true,
);

window.addEventListener("ifc-file-selected", (e) => {
  handleFileSelection(e.detail);
});

if (dropZone) {
  ["dragenter", "dragover"].forEach((ev) =>
    dropZone.addEventListener(ev, (e) => {
      e.preventDefault();
      dropZone.classList.add("dragover");
    }),
  );
  ["dragleave", "drop"].forEach((ev) =>
    dropZone.addEventListener(ev, (e) => {
      e.preventDefault();
      dropZone.classList.remove("dragover");
    }),
  );

  dropZone.addEventListener("drop", (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!state.engineReady) return;
    handleIncomingFiles(e.dataTransfer?.files);
  });

  dropZone.addEventListener("click", (e) => {
    if (e.target?.id === "fileInput" || e.target?.closest?.("#file-picker-btn"))
      return;
    openNativeFilePicker(e);
  });
}

/**
 * Attaches robust click/change/input handlers to a file input element.
 */
function wireFileInput(input) {
  if (!input || input.dataset.wired === "true") return;
  input.dataset.wired = "true";
  input.disabled = false;
  const onFileChange = (e) => {
    e.stopPropagation();
    handleIfcFileInput(e.target);
  };
  input.addEventListener("click", () => {
    input.value = "";
  });
  input.addEventListener("change", onFileChange);
  input.addEventListener("input", onFileChange);
}

wireFileInput(fileInput);

/**
 * Reads the first IFC file from an input element and forwards it to the shared selection handler.
 */
function handleIfcFileInput(input) {
  handleIncomingFiles(input?.files);
}

window.handleIfcFileInput = handleIfcFileInput;

if (window.__pendingIfcFile) {
  dispatchFileSelection(window.__pendingIfcFile);
}

// ---- CDE project handoff (hub -> viewer, M1) ----
// Scratch mode (no ?project=&open=) resolves null and nothing changes.
(async () => {
  let ctx = null;
  try { ctx = await initCdeViewer(); } catch (err) { console.error("[CDE] init failed", err); }
  if (!ctx) return;
  try {
    // The html registers window.__cooProject through a DYNAMIC import that
    // may settle after this block starts: wait for it (bounded), otherwise
    // project info, contacts and tags land in the void.
    for (let i = 0; i < 100 && !window.__cooProject; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    if (!window.__cooProject) console.warn("[CDE] coo-project not ready after 5 s; continuing without project layer");
    // Project identity comes from the folder manifest; the hub Settings
    // own these fields. coo-project's derive/steal paths are gated off
    // by window.__cdeCtx (set by initCdeViewer before this line runs).
    const mf = ctx.manifest;
    const projName = mf.title || mf.number || ("Project " + String(ctx.guid).slice(0, 8));
    window.__cooProject?.open?.(projName);
    window.__cooProject?.setInfo?.({
      guid: mf.guid, number: mf.number || "", title: mf.title || "",
      client: mf.client || "", address: mf.address || "", type: mf.type || "",
    });
    // Discipline: the project log wins, the .ltf tag is a copy of it, and a
    // guess is the last resort. Never localStorage in project mode.
    const discEvents = [];
    for (const md of ctx.models) {
      const logged = cdeDisciplineFor(md.path);
      const code = logged || String(md.tag || "").toUpperCase() || inferModelTagCode(md.path);
      md.tag = MODEL_TAGS_BY_CODE.has(code) ? code : "";
      if (md.tag && !logged) discEvents.push({ type: "model.discipline", target: md.path, payload: { code: md.tag } });
    }
    if (discEvents.length && !ctx.readOnly) {
      ctx.appendEvents(discEvents).catch((e) => console.warn("[CDE] discipline log failed", e));
      const st = ctx.logState || (ctx.logState = {});
      st.disciplines = st.disciplines || {};
      for (const e of discEvents) st.disciplines[e.target] = { code: e.payload.code, ts: new Date().toISOString(), author: ctx.author };
    }
    // Project-level georeference offset BEFORE any conversion: every
    // member converts against the same baked offset, which is what makes
    // the shared frag cache valid across machines (see getFragCacheKey).
    if (ctx.geo) {
      state.projectOffset = new THREE.Vector3(ctx.geo.x, ctx.geo.y, ctx.geo.z);
      window.__cooProject?.setOffset?.(ctx.geo);
    }

    const files = ctx.models.map((md) => md.file);
    dispatchFileSelection(files[0]);
    unlockViewerControls(files[0]);
    showSection("viewer");
    try {
      await loadModelsIntoViewer(files);
    } finally {
      // M4 3g: every model of the handoff is in (or failed): an issue link
      // (?topic=) waits for this before restoring its viewpoint
      window.__cdeModelsLoaded = true;
      window.dispatchEvent(new CustomEvent("coo-cde-models-loaded", { detail: { paths: ctx.models.map((m) => m.path) } }));
    }

    // Opening is a sighting: log fingerprints the hub scan may not have
    // seen yet (same rule as the hub's Model Viewer tab).
    const evs = [];
    for (const md of ctx.models) {
      if (!md.fp || !md.fp.fp) continue;
      const known = ctx.logState && ctx.logState.models && ctx.logState.models[md.path];
      if (!known || known.current !== md.fp.fp) {
        const payload = {
          fingerprint: md.fp.fp, size: md.fp.size,
          headerTimestamp: md.fp.headerTimestamp || null,
          schema: md.fp.schema || null,
        };
        // core build 24: the log still holds this file's old (head + size) id:
        // same version, re-id only (no history entry; the frag reconverts)
        if (known && md.fp.fpLegacy && md.fp.fpLegacy !== md.fp.fp && known.current === md.fp.fpLegacy) payload.rekeyFrom = md.fp.fpLegacy;
        evs.push({ type: "model.version", target: md.path, payload });
      }
    }
    if (evs.length) ctx.appendEvents(evs).catch((e) => console.warn("[CDE] version log failed", e));

    // Offset derived during THIS load and none stored yet: first writer
    // persists it for the whole project (later opens read it back).
    if (!ctx.geo && state.projectOffset) {
      ctx.persistGeo(state.projectOffset, ctx.models[0]?.path)
        .catch((e) => console.warn("[CDE] geo persist failed", e));
    }
  } catch (err) {
    console.error("[CDE] project handoff failed", err);
  }
})();

document.addEventListener(
  "change",
  (e) => {
    if (e.target?.id !== "fileInput") return;
    handleIfcFileInput(e.target);
  },
  true,
);

document.addEventListener("dragover", (e) => {
  const zone = e.target?.closest?.("#drop-zone-ifc");
  if (!zone) return;
  e.preventDefault();
  zone.classList.add("dragover");
});

document.addEventListener("drop", (e) => {
  const zone = e.target?.closest?.("#drop-zone-ifc");
  if (!zone) return;
  e.preventDefault();
  zone.classList.remove("dragover");
  handleIncomingFiles(e.dataTransfer?.files);
});

/**
 * Validates the selected IFC file, extracts metadata/counts, and prepares the viewer to load it.
 */
async function handleFileSelection(file) {
  if (!file) return;
  const selectionKey = `${file.name}:${file.size}:${file.lastModified}`;
  const selectionAt = performance.now();
  if (
    selectionKey === state.lastFileSelectionKey &&
    selectionAt - state.lastFileSelectionAt < 750
  )
    return;
  state.lastFileSelectionKey = selectionKey;
  state.lastFileSelectionAt = selectionAt;

  if (!isSupportedModelFile(file)) {
    alert(uiText("vwPleaseSelectAValid", "Please select a valid .ifc or .frag file."));
    return;
  }
  const currentFileNameLabel =
    document.getElementById("ifc-file-name") || fileNameLabel;
  const currentInfoSize = document.getElementById("info-size") || infoSize;
  const currentInfoDate = document.getElementById("info-date") || infoDate;
  const currentInfoSchema =
    document.getElementById("info-schema") || infoSchema;
  const currentInfoApp = document.getElementById("info-app") || infoApp;
  const currentInfoPerson =
    document.getElementById("info-person") || infoPerson;
  const currentInfoUnits = document.getElementById("info-units") || infoUnits;
  const currentInfoCoords =
    document.getElementById("info-coords") || infoCoords;
  enableFileLoading("Model selected - click Open 3D Viewer");
  unlockViewerControls(file);
  state.loadedFile = file;
  state.modelLoaded = false;
  state.modelLoading = false;
  state.treeBuilt = false;
  state.selectedExpressID = null;
  state.selectedExpressIDs = [];
  state.highlightedExpressIDs = [];
  state.isolateActive = false;
  state.isolatedExpressIDs = [];
  state.isolatedByModel = null;
  state.userHiddenExpressIDs.clear();
  resetClassifierState({ closePanel: true });
  resetFilterState({ closePanel: true, repaint: false }).catch((err) =>
    console.warn("[Filter] reset failed:", err),
  );
  state.sectionMode = false;
  state.sectionDragActive = false;
  state.lastPickPoint = null;
  state.lastPickNormal = null;
  // Colour-streaming sync state (map + painted baseline) belongs to the old model.
  state.classifierColorIdMap = null;
  state._colorReapplyPainted = null;
  colorEpoch++;
  // Project-grid overlay + stashed bytes belong to the previous model.
  disposeProjectGrids();
  document.getElementById("v3d-btn-grids")?.removeAttribute("active");
  state.ifcBytesForGrids = null;
  state.gridData = null;
  state.gridStoreys = null;
  state.gridFrameMatrix = null;
  state.spatialIndex = null;
  state.psetIndex = null;
  state.indexPromise = null;
  state.classifierPromise = null;
  state.treeRowsById.clear();
  state.treeExpandersById.clear();
  state.treeDataById.clear();
  state.treePathByID.clear();
  clearMeasurements();
  clearSectionPlane();

  currentFileNameLabel.textContent = file.name;
  currentFileNameLabel.classList.remove("text-slate-500");
  currentFileNameLabel.classList.add("text-blue-600", "font-bold");

  currentInfoSize.textContent = formatSize(file.size);
  currentInfoDate.textContent = new Date(file.lastModified).toLocaleString();

  if (isIfcFile(file)) {
    try {
      // Read a generous header window (2 MB). The project, owner-history,
      // application, person, unit assignment and site are all defined near the
      // top of the DATA section, before the bulk geometry, so this captures
      // them without loading huge files entirely.
      const head = await readFileHeadAsText(file, 2 * 1024 * 1024);
      const meta = parseIfcHeader(head);
      state.metaInfo = meta;
      applySiteSolarFromMeta(meta); // sun model: IfcSite latitude + TrueNorth
      currentInfoSchema.textContent = meta.schema || "-";
      currentInfoApp.textContent = meta.application || "-";
      currentInfoPerson.textContent = meta.person || "-";
      currentInfoUnits.textContent = meta.units || "-";
      currentInfoCoords.textContent = meta.coords || "-";
    } catch (err) {
      console.warn("Header parse failed:", err);
    }
  } else {
    state.metaInfo = { schema: "FRAG" };
    currentInfoSchema.textContent = "FRAG";
    currentInfoApp.textContent = "Fragments";
    currentInfoPerson.textContent = "-";
    currentInfoUnits.textContent = "-";
    currentInfoCoords.textContent = "-";
  }

  unlockViewerControls(file);
  setLoaderStatus(uiText("vwModelSelectedClickOpen", "Model selected - click Open 3D Viewer"), "emerald");
}

// ============================================================
// 8. IFC HEADER PARSING
// ============================================================
/**
 * Reads the beginning of a file as text so IFC header metadata can be parsed without loading everything.
 */
function readFileHeadAsText(file, bytes) {
  return new Promise((resolve, reject) => {
    const slice = file.slice(0, Math.min(bytes, file.size));
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(slice);
  });
}

/**
 * Extracts relevant IFC header metadata such as schema, author, app, units, and coordinate hints.
 */
function parseIfcHeader(text) {
  const out = { schema: "", application: "", person: "", date: "", units: "", coords: "" };

  const schemaMatch = text.match(/FILE_SCHEMA\s*\(\s*\(\s*'([^']+)'/i);
  if (schemaMatch) out.schema = schemaMatch[1];

  // FILE_NAME gives the timestamp, and (as a fallback) author / originating system.
  const fnMatch = text.match(/FILE_NAME\s*\(([\s\S]*?)\)\s*;/i);
  if (fnMatch) {
    const parts = splitStepArgs(fnMatch[1]);
    if (parts[1]) out.date = parts[1].replace(/^'|'$/g, "");
    if (parts[2]) out.person = stripStepList(parts[2]); // fallback only
    if (parts[5]) out.application = parts[5].replace(/^'|'$/g, ""); // fallback only
  }

  // IFCAPPLICATION(ApplicationDeveloper, Version, ApplicationFullName, ApplicationIdentifier)
  // The 3rd argument is the human-readable product name, e.g. "Autodesk Revit Architecture 2011".
  const appMatch = text.match(/IFCAPPLICATION\s*\(([\s\S]*?)\)\s*;/i);
  if (appMatch) {
    const a = splitStepArgs(appMatch[1]);
    if (a[2] && a[2] !== "$") out.application = a[2].replace(/^'|'$/g, "");
  }

  // IFCPERSON(Identification, FamilyName, GivenName, MiddleNames, Prefix, Suffix, Roles, Addresses)
  const personMatch = text.match(/IFCPERSON\s*\(([\s\S]*?)\)\s*;/i);
  if (personMatch) {
    const a = splitStepArgs(personMatch[1]);
    const f = (i) => (a[i] && a[i] !== "$" ? a[i].replace(/^'|'$/g, "") : "");
    const name = [f(2), f(1)].filter(Boolean).join(" ") || f(0); // given family, else id
    if (name) out.person = name;
  }

  // First length unit: IFCSIUNIT(Dimensions, UnitType, Prefix, Name)
  const unitRe = /IFCSIUNIT\s*\(([\s\S]*?)\)\s*;/gi;
  let um;
  while ((um = unitRe.exec(text))) {
    const a = splitStepArgs(um[1]);
    const type = (a[1] || "").replace(/[.\s]/g, "").toUpperCase();
    if (type === "LENGTHUNIT") {
      const prefix = (a[2] || "").replace(/[.$\s]/g, "").toUpperCase();
      const name = (a[3] || "").replace(/[.$\s]/g, "").toUpperCase();
      out.units = formatSiLength(prefix, name);
      break;
    }
  }

  // IFCSITE(..., RefLatitude[9], RefLongitude[10], RefElevation[11], ...)
  // Latitude/longitude are IfcCompoundPlaneAngleMeasure lists (deg, min, sec, millionths);
  // shown verbatim, e.g. "(41,52,27,840000) / (-87,-38,-21,-839999) / -0".
  const siteMatch = text.match(/IFCSITE\s*\(([\s\S]*?)\)\s*;/i);
  if (siteMatch) {
    const a = splitStepArgs(siteMatch[1]);
    const lat = a[9] && a[9] !== "$" ? a[9].trim() : "";
    const lon = a[10] && a[10] !== "$" ? a[10].trim() : "";
    const elev = a[11] && a[11] !== "$" ? a[11].trim().replace(/\.$/, "") : "";
    out.coords = [lat, lon, elev].filter((x) => x !== "").join(" / ");
    const latDeg = parseStepDmsDeg(lat);
    if (Number.isFinite(latDeg) && Math.abs(latDeg) <= 90) out.latDeg = latDeg;
  }

  // True north: IFCGEOMETRICREPRESENTATIONCONTEXT(Id, Type, Dim, Precision,
  // WCS, TrueNorth[5]) → #ref IFCDIRECTION((x, y)) in the model's XY plane.
  // Stored as degrees clockwise from project north (+Y), seen from above.
  const ctxRe = /IFCGEOMETRICREPRESENTATIONCONTEXT\s*\(([\s\S]*?)\)\s*;/gi;
  let cm;
  while ((cm = ctxRe.exec(text))) {
    const a = splitStepArgs(cm[1]);
    const ref = (a[5] || "").trim();
    if (!/^#\d+$/.test(ref)) continue;
    const dm = text.match(new RegExp(ref + "\\s*=\\s*IFCDIRECTION\\s*\\(\\s*\\(([^)]*)\\)", "i"));
    if (!dm) continue;
    const [x, y] = dm[1].split(",").map((v) => parseFloat(v));
    if (!Number.isFinite(x) || !Number.isFinite(y) || (x === 0 && y === 0)) continue;
    const deg = (Math.atan2(x, y) * 180) / Math.PI;
    out.trueNorthDeg = Math.round((((deg % 360) + 360) % 360) * 10) / 10;
    if (/'MODEL'/i.test(a[1] || "")) break; // prefer the Model context
  }

  return out;
}

/**
 * Maps an IFC SI length unit (prefix + name) to a readable label, e.g.
 * MILLI + METRE -> "Millimeters", (none) + METRE -> "Meters".
 */
/**
 * IfcCompoundPlaneAngleMeasure "(41,52,27,840000)" → decimal degrees.
 * All components carry the same sign by spec; the first non-zero one decides.
 */
function parseStepDmsDeg(str) {
  const nums = String(str || "").replace(/[()\s]/g, "").split(",").filter(Boolean).map(Number);
  if (!nums.length || nums.some((n) => !Number.isFinite(n))) return NaN;
  const [d = 0, m = 0, sec = 0, micro = 0] = nums.map(Math.abs);
  const sign = (nums.find((n) => n !== 0) ?? 0) < 0 ? -1 : 1;
  return sign * (d + m / 60 + sec / 3600 + micro / 3.6e9);
}

function formatSiLength(prefix, name) {
  const bases = { METRE: "Meters", METER: "Meters" };
  const prefixWords = {
    KILO: "Kilo", HECTO: "Hecto", DECA: "Deca",
    DECI: "Deci", CENTI: "Centi", MILLI: "Milli",
    MICRO: "Micro", NANO: "Nano",
  };
  const base = bases[name] || (name ? name.charAt(0) + name.slice(1).toLowerCase() : "");
  if (!base) return "";
  if (prefix && prefixWords[prefix]) return prefixWords[prefix] + base.toLowerCase();
  return base;
}

/**
 * Splits a STEP argument string while respecting nested parentheses and quoted strings.
 */
function splitStepArgs(argString) {
  const out = [];
  let depth = 0,
    cur = "",
    inStr = false;
  for (let i = 0; i < argString.length; i++) {
    const ch = argString[i];
    if (ch === "'" && argString[i - 1] !== "\\") inStr = !inStr;
    if (!inStr) {
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
      if (ch === "," && depth === 0) {
        out.push(cur.trim());
        cur = "";
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/**
 * Normalizes STEP list syntax into plain text for display.
 */
function stripStepList(s) {
  const m = s.match(/^\((.*)\)$/);
  const inner = m ? m[1] : s;
  return inner
    .split(",")
    .map((x) => x.trim().replace(/^'|'$/g, ""))
    .filter(Boolean)
    .join(", ");
}

/**
 * Schedules optional, non-first-pixel work without blocking the model render.
 */
function scheduleIdleTask(task, timeout = 1200) {
  const run = () => {
    try {
      const result = task();
      if (result && typeof result.catch === "function") {
        result.catch((err) => console.warn("[Idle task] failed:", err));
      }
    } catch (err) {
      console.warn("[Idle task] failed:", err);
    }
  };

  if (typeof window !== "undefined" && "requestIdleCallback" in window) {
    window.requestIdleCallback(run, { timeout });
  } else {
    window.setTimeout(run, 0);
  }
}

/**
 * Yields one frame so the browser can paint the newly-attached model before
 * optional indexing, diagnostics, or visibility cleanup starts.
 */
function waitNextFrame() {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

// ============================================================
// 8a. PERSISTENT FRAGMENTS CACHE
// ============================================================
// The browser cannot display an IFC before Web-IFC has converted it to geometry.
// The largest practical runtime speed-up is therefore to convert once, persist
// the resulting .frag buffer, and load that buffer on subsequent openings.
// ------------------------------------------------------------
// Graphics backend info (Settings). The viewer runs on THREE's
// WebGLRenderer via ThatOpen (WebGL2 when the browser provides it,
// which every current browser does). There is no WebGPU path in
// Fragments yet, so this is informational, not a switch.
// ------------------------------------------------------------
function getRendererInfoText() {
  try {
    const tr = world?.renderer?.three;
    const gl = tr?.getContext?.();
    if (!gl) return "WebGL2";
    const api =
      typeof WebGL2RenderingContext !== "undefined" &&
        gl instanceof WebGL2RenderingContext
        ? "WebGL2"
        : "WebGL1";
    let gpu = "";
    try {
      const dbg = gl.getExtension("WEBGL_debug_renderer_info");
      if (dbg) gpu = String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || "");
    } catch { /* privacy-restricted browsers */ }
    gpu = gpu.replace(/^ANGLE \((.*)\)$/, "$1");
    return gpu ? api + ", " + gpu : api;
  } catch {
    return "WebGL2";
  }
}

// ------------------------------------------------------------
// Clear cached data (Load Model area button). Removes EVERYTHING the
// app persists in this browser: converted geometry caches, External
// Data overlays (Excel links), clash results, BCF issues and the
// project registry. Files on disk are never touched.
// ------------------------------------------------------------
async function clearAllAppData() {
  const sure = window.confirm(
    uiText("vwClearAllCachedData", "Clear all cached data?\n\nThis removes from this browser:\n- Converted geometry caches\n- External Data overlays (Excel links)\n- Clash results\n- BCF issues\n- Project registry\n\nYour IFC and Excel files on disk are not touched.\nThe page will reload.")
  );
  if (!sure) return;
  const dbs = ["liteaeco-frag-cache", "liteaeco-bcf", "liteaeco-cls"];
  await Promise.all(
    dbs.map(
      (name) =>
        new Promise((res) => {
          try {
            const req = indexedDB.deleteDatabase(name);
            req.onsuccess = req.onerror = req.onblocked = () => res();
          } catch {
            res();
          }
        }),
    ),
  );
  try {
    const kill = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k) continue;
      if (
        k.startsWith("ext_overlay:") ||
        k === "coo_projects" ||
        k === "coo_bcf_author" ||
        k.startsWith("liteaeco")
      )
        kill.push(k);
    }
    kill.forEach((k) => localStorage.removeItem(k));
  } catch { /* privacy mode: IndexedDB wipe already done */ }
  window.location.reload();
}
document
  .getElementById("clear-cache-btn")
  ?.addEventListener("click", () => clearAllAppData());

const FRAG_CACHE_DB_NAME = "liteaeco-frag-cache";
const FRAG_CACHE_STORE_NAME = "fragments";
const FRAG_CACHE_DB_VERSION = 1;
// owned by js/webifc/ifc-convert.js: viewer, hub and CLI must agree
const FRAG_CACHE_FORMAT_VERSION = FRAG_FORMAT_VERSION;

function getModelIdForFile(file) {
  const base = String(file?.name || "model")
    .replace(/\.[^.]+$/, "")
    .replace(/[^a-z0-9_-]+/gi, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80) || "model";
  return `${base}_${file?.size || 0}_${file?.lastModified || 0}`;
}

function getFragCacheKey(file) {
  // The georeference rebase is baked into the converted fragments, so a
  // cache entry is only valid for the offset it was built with. Files first
  // converted under different (auto-derived) projects carry different baked
  // offsets — reusing them in one federation displaces the models by the
  // offset difference. Binding the key to the active offset makes such
  // entries miss and reconvert with the session's shared offset.
  const o = state.projectOffset;
  const offKey = o ? `${o.x},${o.y},${o.z}` : "none";
  return [
    FRAG_CACHE_FORMAT_VERSION,
    file?.name || "model",
    file?.size || 0,
    file?.lastModified || 0,
    "off:" + offKey,
  ].join("::");
}

function openFragCacheDb() {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);

  return new Promise((resolve, reject) => {
    const request = indexedDB.open(FRAG_CACHE_DB_NAME, FRAG_CACHE_DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(FRAG_CACHE_STORE_NAME)) {
        db.createObjectStore(FRAG_CACHE_STORE_NAME, { keyPath: "key" });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function idbRequestToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/* ---- shared frag cache (project mode, M1 step 3) ----
 * .liteaeco/cache/models/<fingerprint>.frag + .json sidecar in the
 * project folder. Valid when the sidecar matches BOTH the converter
 * format version and the project offset baked into the geometry.
 * A frag without sidecar is a torn NAS write and never loads. */
function cdeModelFor(file) {
  const ctx = window.__cdeCtx;
  if (!ctx || !Array.isArray(ctx.models)) return null;
  return ctx.models.find((m) => m.file === file)
    || ctx.models.find((m) => m.file && file && m.file.name === file.name && m.file.size === file.size)
    || null;
}
function cdeCurrentOffset() {
  const o = state.projectOffset;
  return o ? { x: o.x, y: o.y, z: o.z } : null;
}

async function getSharedFragBuffer(file) {
  const ctx = window.__cdeCtx;
  const md = ctx && cdeModelFor(file);
  if (!md || !md.fp || !md.fp.fp) return null;
  try {
    const sc = await ctx.sidecarFor(md.fp.fp);
    if (!sc) return null;
    if (sc.fragFormatVersion !== FRAG_CACHE_FORMAT_VERSION) return null;
    if (!offsetsEqual(sc.projectOffset || null, cdeCurrentOffset())) return null;
    const buf = await ctx.readFragBuffer(md.fp.fp);
    console.info(
      "[CDE] Shared frag hit for " + md.path +
      " (converted by " + (sc.createdBy || "unknown") + " on " + (sc.createdAt || "?") + ")",
    );
    return buf;
  } catch (err) {
    console.warn("[CDE] shared frag read skipped:", err);
    return null;
  }
}

async function publishSharedFrag(file, fragsBuffer, extraMeta = null) {
  const ctx = window.__cdeCtx;
  const md = ctx && cdeModelFor(file);
  if (!md || !md.fp || !md.fp.fp || !fragsBuffer) return false;
  try {
    const off = cdeCurrentOffset();
    // Same version + same offset already published (possibly by someone
    // else mid-session): keep theirs, last writer would win harmlessly.
    const existing = await ctx.sidecarFor(md.fp.fp);
    if (existing && existing.fragFormatVersion === FRAG_CACHE_FORMAT_VERSION
      && offsetsEqual(existing.projectOffset || null, off)) return false;
    await ctx.writeFrag(md.fp.fp, fragsBuffer, {
      sourcePath: md.path,
      sourceSize: md.fp.size,
      headerTimestamp: md.fp.headerTimestamp || null,
      schema: md.fp.schema || null,
      projectOffset: off,
      fragFormatVersion: FRAG_CACHE_FORMAT_VERSION,
      createdBy: ctx.author || "",
      createdAt: new Date().toISOString(),
      ...(extraMeta || {}),
    });
    ctx.appendEvents([{
      type: "model.frag", target: md.fp.fp,
      payload: { sourcePath: md.path, fragFormatVersion: FRAG_CACHE_FORMAT_VERSION, projectOffset: off },
    }]).catch((e) => console.warn("[CDE] frag event failed", e));
    ctx.retainFrags().catch(() => { });
    console.info("[CDE] Shared frag published for " + md.path);
    return true;
  } catch (err) {
    console.warn("[CDE] shared frag publish skipped:", err);
    return false;
  }
}

// { buffer, source: "folder" | "browser" } or null. Concurrent-safe (the
// queue preloads several models at once).
async function readCachedFragment(file) {
  if (!isIfcFile(file)) return null;
  // Project mode: the folder cache outranks the browser cache. A frag
  // converted once by ANY project member loads here without web-ifc.
  const shared = await getSharedFragBuffer(file);
  if (shared) return { buffer: shared, source: "folder" };
  const buffer = await readBrowserFragCache(file);
  return buffer ? { buffer, source: "browser" } : null;
}

async function getCachedFragmentBuffer(file) {
  const r = await readCachedFragment(file);
  return r ? r.buffer : null;
}

async function readBrowserFragCache(file) {

  try {
    const db = await openFragCacheDb();
    if (!db) return null;

    try {
      const tx = db.transaction(FRAG_CACHE_STORE_NAME, "readonly");
      const store = tx.objectStore(FRAG_CACHE_STORE_NAME);
      const entry = await idbRequestToPromise(store.get(getFragCacheKey(file)));
      if (!entry || entry.formatVersion !== FRAG_CACHE_FORMAT_VERSION) return null;

      if (entry.buffer instanceof ArrayBuffer) return entry.buffer;
      if (entry.buffer instanceof Blob) return await entry.buffer.arrayBuffer();
      if (entry.buffer?.buffer instanceof ArrayBuffer) return entry.buffer.buffer;
      return null;
    } finally {
      db.close();
    }
  } catch (err) {
    console.warn("[Fragments cache] read skipped:", err);
    return null;
  }
}

async function putCachedFragmentBuffer(file, buffer) {
  if (!isIfcFile(file) || !buffer) return false;

  try {
    const db = await openFragCacheDb();
    if (!db) return false;

    const blob = buffer instanceof Blob ? buffer : new Blob([buffer], { type: "application/octet-stream" });
    const entry = {
      key: getFragCacheKey(file),
      formatVersion: FRAG_CACHE_FORMAT_VERSION,
      name: file.name,
      size: file.size,
      lastModified: file.lastModified,
      modelId: getModelIdForFile(file),
      createdAt: new Date().toISOString(),
      byteLength: blob.size,
      buffer: blob,
    };

    try {
      const tx = db.transaction(FRAG_CACHE_STORE_NAME, "readwrite");
      const store = tx.objectStore(FRAG_CACHE_STORE_NAME);
      await idbRequestToPromise(store.put(entry));
      return true;
    } finally {
      db.close();
    }
  } catch (err) {
    // Quota errors are common on very large models. Loading still works; the
    // only loss is that the next session will have to convert the IFC again.
    console.warn("[Fragments cache] write skipped:", err);
    return false;
  }
}

// Bump when the grid-data shape/semantics change so stale entries are ignored.
const GRID_DATA_VERSION = 2; // v2: lowest grid only, raw IFC coords

// Reads previously-cached grid data (may be absent for entries cached before
// this feature, or when quota trimmed it). Returns an array or null.
async function getCachedGridData(file) {
  if (!isIfcFile(file)) return null;
  try {
    const db = await openFragCacheDb();
    if (!db) return null;
    try {
      const tx = db.transaction(FRAG_CACHE_STORE_NAME, "readonly");
      const store = tx.objectStore(FRAG_CACHE_STORE_NAME);
      const entry = await idbRequestToPromise(store.get(getFragCacheKey(file)));
      if (!entry || entry.formatVersion !== FRAG_CACHE_FORMAT_VERSION) return null;
      if (entry.gridDataVersion !== GRID_DATA_VERSION) return null; // stale shape
      return Array.isArray(entry.gridData) ? entry.gridData : null;
    } finally {
      db.close();
    }
  } catch (err) {
    console.warn("[Fragments cache] grid read skipped:", err);
    return null;
  }
}

// Merges grid data into the existing cache entry (keeps the .frag buffer).
async function updateCachedGridData(file, gridData) {
  if (!isIfcFile(file) || !Array.isArray(gridData)) return false;
  try {
    const db = await openFragCacheDb();
    if (!db) return false;
    try {
      const tx = db.transaction(FRAG_CACHE_STORE_NAME, "readwrite");
      const store = tx.objectStore(FRAG_CACHE_STORE_NAME);
      const key = getFragCacheKey(file);
      const entry = await idbRequestToPromise(store.get(key));
      if (!entry) return false; // no buffer entry yet; nothing to attach to
      entry.gridData = gridData;
      entry.gridDataVersion = GRID_DATA_VERSION;
      await idbRequestToPromise(store.put(entry));
      return true;
    } finally {
      db.close();
    }
  } catch (err) {
    console.warn("[Fragments cache] grid write skipped:", err);
    return false;
  }
}

// ------------------------------------------------------------
// IFC -> frag in a Web Worker: the SAME pipeline and worker as the Project
// Hub converter (js/webifc/ifc-convert.worker.js). Off the main thread the
// conversion runs ~20% faster (no rendering competing for the thread) and
// the page stays responsive. Vite bundles the worker with the viewer
// (vite.config.js "worker" output: src/worker-*.mjs).
// Resolves { frag: Uint8Array, offset, timings, ... }. Rejects with
// err.workerUnavailable = true when the worker never started (caller
// falls back to the main-thread loader); conversion errors reject plain.
// ------------------------------------------------------------
const IFC_WORKER_READY_TIMEOUT = 30000;
// Parallel meshing (js/webifc/ifc-parallel.js): the converter spawns
// meshers sized by memory. The viewer gives them a smaller share of RAM
// than the hub (0.4): the 3D scene lives in the same browser process.
// share of the (browser-reported) memory the meshers may use: same as
// the hub. Chrome/Edge report at most 8 GB, so this is 3.2 GB there.
const IFC_POOL_FRACTION = 0.4;
const IFC_POOL_KEY = "liteaeco.convertPool"; // shared with the hub: learned pool per size bucket
function ifcPoolBucket(bytes) {
  return String(Math.pow(2, Math.ceil(Math.log2(Math.max(1, bytes / 1048576)))));
}
function ifcPoolHint(bytes) {
  try { return JSON.parse(localStorage.getItem(IFC_POOL_KEY) || "{}")[ifcPoolBucket(bytes)] || 0; } catch { return 0; }
}
function ifcPoolLearn(bytes, par) {
  if (!par || !par.used) return;
  const ok = par.failedAt != null ? Math.max(1, par.failedAt - 1) : par.workers;
  if (!ok) return;
  try {
    const m = JSON.parse(localStorage.getItem(IFC_POOL_KEY) || "{}");
    m[ifcPoolBucket(bytes)] = ok;
    localStorage.setItem(IFC_POOL_KEY, JSON.stringify(m));
  } catch { /* private mode */ }
}
function convertIfcInWorker(bytes, offset, onProgress, extra = {}) {
  return new Promise((resolve, reject) => {
    let worker;
    try {
      worker = new Worker(new URL("../js/webifc/ifc-convert.worker.js", import.meta.url), { type: "module" });
    } catch (err) {
      err.workerUnavailable = true;
      reject(err);
      return;
    }
    let ready = false;
    const id = Math.random().toString(36).slice(2);
    const done = (fn, v) => {
      clearTimeout(timer);
      try { worker.terminate(); } catch { /* gone */ }
      fn(v);
    };
    const unavailable = (msg) => {
      const e = new Error(msg);
      e.workerUnavailable = true;
      done(reject, e);
    };
    const timer = setTimeout(() => { if (!ready) unavailable("IFC worker did not start"); }, IFC_WORKER_READY_TIMEOUT);
    worker.addEventListener("error", (ev) => {
      if (!ready) unavailable(ev?.message || "IFC worker failed to load");
      else done(reject, new Error(ev?.message || "IFC worker crashed (out of memory?)"));
    });
    worker.addEventListener("message", (ev) => {
      const m = ev.data || {};
      if (m.type === "ready") {
        ready = true;
        clearTimeout(timer);
        if (m.version && m.version !== FRAG_CACHE_FORMAT_VERSION) {
          console.warn("[IFC] worker format", m.version, "!= viewer", FRAG_CACHE_FORMAT_VERSION);
        }
        const size = bytes.byteLength;
        worker.__ifcSize = size;
        worker.postMessage({
          type: "convert", id, bytes, offset: offset || null,
          wasmPath: getWasmBasePath(), compress: "pako",
          parallel: "auto", budgetFraction: IFC_POOL_FRACTION, poolHint: ifcPoolHint(size),
          meshPack: extra.meshPack || null, writePack: !!extra.writePack,
          returnBytes: true, // prepared bytes come back (grids): no copy kept here
          preview: typeof extra.onPreview === "function", // storey boxes while meshing
        }, [bytes].concat(extra.meshPack ? [extra.meshPack] : []));
        return;
      }
      if (m.id !== id) return;
      if (m.type === "progress") { try { onProgress?.(m.p, m.phase); } catch { /* UI only */ } }
      else if (m.type === "preview") { try { extra.onPreview?.(m.boxes); } catch { /* UI only */ } }
      else if (m.type === "done") {
        ifcPoolLearn(worker.__ifcSize || 0, m.parallel);
        done(resolve, { ...m, frag: new Uint8Array(m.frag) });
      }
      else if (m.type === "error") done(reject, new Error(m.message || "IFC conversion failed"));
    });
  });
}

// ------------------------------------------------------------
// Element mesh cache (project mode): same packs as the hub
// (js/hub/hub-convert.js). The newest pack of this model path is reused
// by the next version; every 5th version converts from scratch. Writing
// is skipped for read-only members (ctx.writeFile refuses).
// ------------------------------------------------------------
const MESH_PACK_DIR = ".liteaeco/cache/meshes/packs";
const MESH_FULL_EVERY = 5;
async function meshPackDir(ctx) {
  let dir = ctx.handle;
  for (const p of MESH_PACK_DIR.split("/")) dir = await dir.getDirectoryHandle(p, { create: false });
  return dir;
}
async function meshPackSidecars(ctx) {
  const out = [];
  let dir;
  try { dir = await meshPackDir(ctx); } catch { return out; }
  for await (const en of dir.values()) {
    if (en.kind !== "file" || !/\.json$/.test(en.name)) continue;
    try { const j = JSON.parse(await (await en.getFile()).text()); j.__fp = en.name.slice(0, -5); out.push(j); } catch { /* torn */ }
  }
  return out;
}
async function meshPackPlan(file) {
  const ctx = window.__cdeCtx;
  const md = ctx && ctx.handle && cdeModelFor(file);
  if (!md || !md.fp || !md.fp.fp) return null;
  const list = (await meshPackSidecars(ctx)).filter((s) => s.sourcePath === md.path)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  const sc = list[0];
  const plan = { ctx, md, pack: null, gen: 0, from: null };
  if (!sc) return plan;
  const gen = (sc.gen || 0) + 1;
  if (gen >= MESH_FULL_EVERY) return plan;
  try {
    const dir = await meshPackDir(ctx);
    plan.pack = await (await (await dir.getFileHandle(sc.__fp + ".pack", { create: false })).getFile()).arrayBuffer();
    plan.gen = gen;
    plan.from = sc.__fp;
  } catch { /* unreadable: full */ }
  return plan;
}
async function meshPackWrite(plan, res) {
  if (!plan || !res || !res.meshPack) return;
  const { ctx, md } = plan;
  if (ctx.readOnly) return;
  try {
    const fp = md.fp.fp;
    await ctx.writeFile(MESH_PACK_DIR + "/" + fp + ".pack", res.meshPack);
    await ctx.writeFile(MESH_PACK_DIR + "/" + fp + ".json", JSON.stringify({
      sourcePath: md.path, fingerprint: fp, createdAt: new Date().toISOString(),
      bytes: res.meshPack.byteLength, gen: plan.pack ? plan.gen : 0,
      entries: res.cache ? res.cache.written : null, createdBy: ctx.author || "", bad: !!(res.cache && res.cache.bad),
    }));
    for (const s of await meshPackSidecars(ctx)) {
      if (s.sourcePath !== md.path || s.__fp === fp) continue;
      await ctx.removeFile(MESH_PACK_DIR + "/" + s.__fp + ".json").catch(() => { });
      await ctx.removeFile(MESH_PACK_DIR + "/" + s.__fp + ".pack").catch(() => { });
    }
  } catch (err) {
    console.warn("[IFC] mesh pack not written:", err?.message || err);
  }
}

async function cacheModelAsFragment(file, model, readyBuffer = null, convertMeta = null) {
  if (!isIfcFile(file)) return;
  if (!readyBuffer && typeof model?.getBuffer !== "function") return;

  try {
    setViewerStatus(uiText("vwModelLoadedBuildingLocal", "Model loaded. Building local fragments cache…"));
    // worker conversion hands over the finished frag: no re-serialize +
    // re-compress of the whole model (several seconds on large files)
    const fragsBuffer = readyBuffer || await model.getBuffer(false);
    const saved = await putCachedFragmentBuffer(file, fragsBuffer);
    // Project mode: publish to the shared folder cache too, so every
    // member's next open of this exact version skips conversion.
    const sharedSaved = await publishSharedFrag(file, fragsBuffer, convertMeta);
    setViewerStatus(
      sharedSaved
        ? uiText("vwModelLoadedFragmentsShared", "Model loaded. Fragments shared with the project cache.")
        : saved
          ? uiText("vwModelLoadedCachedLocally", "Model loaded. Cached locally for faster next open.")
          : uiText("vwModelLoadedLocalCache", "Model loaded. Local cache unavailable; IFC will be converted again next time."),
    );
  } catch (err) {
    console.warn("[Fragments cache] export skipped:", err);
    setViewerStatus(uiText("vwModelLoadedCacheExport", "Model loaded. Cache export failed; IFC will be converted again next time."));
  }
}

// ------------------------------------------------------------
// Georeferenced models (Shared Coordinates exports: Swiss LV95,
// UTM, ...) place geometry millions of meters from the origin.
// At that distance float32 GPU math collapses and the camera/culler
// can end up with an empty-looking scene. Fix: subtract ONE shared
// project offset from every large-coordinate model's root. The same
// offset is reused for all models of the session, so federated files
// that were coordinated in world space stay coordinated in scene
// space. Models already near the origin are left untouched.
// ------------------------------------------------------------
// LARGE_COORD_LIMIT (meters from origin) comes from js/webifc/ifc-convert.js

function applyProjectOffsetFromBox(box, root) {
  if (!box || box.isEmpty() || root?.userData?.__projOffsetApplied) return false;
  const center = box.getCenter(new THREE.Vector3());
  if (center.length() < LARGE_COORD_LIMIT) return false; // near origin
  if (!state.projectOffset) {
    state.projectOffset = new THREE.Vector3(
      Math.round(center.x),
      Math.round(center.y),
      Math.round(center.z),
    );
    console.info(
      "[Model] Georeferenced coordinates detected (center " +
      `${center.x.toFixed(0)}, ${center.y.toFixed(0)}, ${center.z.toFixed(0)}). ` +
      "Applying shared project offset:",
      state.projectOffset,
    );
    window.__cooProject?.setOffset?.(state.projectOffset);
  }
  root.position.sub(state.projectOffset);
  root.updateMatrixWorld(true);
  root.userData.__projOffsetApplied = true;
  return true;
}

function applyProjectOffset(model, root) {
  if (root?.userData?.__projOffsetApplied) return;
  let box = null;
  if (model?.box?.isBox3 && !model.box.isEmpty()) box = model.box.clone();
  else if (root?.isObject3D) {
    const b = new THREE.Box3().setFromObject(root);
    if (!b.isEmpty()) box = b;
  }
  if (box) applyProjectOffsetFromBox(box, root);
}

// True model-space bbox computed from the DATA (model.getBoxes), no meshes
// needed. This is the only reliable box for georeferenced models: the culler
// never instantiates meshes while the camera is millions of meters away, so
// mesh-based boxes stay empty forever (chicken-and-egg).
async function computeModelBoxFromData(model) {
  // The engine computes the WHOLE model's box while it parses; model.box
  // applies the object's matrixWorld, exactly like getBoxes() does for the
  // sampled box below (same space). Free, and exact (the sample could miss
  // outliers). The sampled query (5-11 s
  // on a busy worker) stays as the fallback. Off switch: localStorage
  // "liteaeco.engineBox" = "0".
  try {
    let useEngine = true;
    try { useEngine = localStorage.getItem("liteaeco.engineBox") !== "0"; } catch { /* default on */ }
    const eb = useEngine && model && "box" in model ? model.box : null;
    if (eb && eb.isBox3 && !eb.isEmpty()
      && [eb.min.x, eb.min.y, eb.min.z, eb.max.x, eb.max.y, eb.max.z].every(Number.isFinite)) {
      return eb.clone();
    }
  } catch { /* sampled path below */ }
  try {
    if (typeof model?.getItemsOfCategories !== "function") return null;
    if (typeof model?.getBoxes !== "function") return null;
    // same query as the classifier scan: shared (asked once per model)
    const { cats } = await scanModelForClassifier(model);
    const ids = Object.values(cats || {}).flat();
    if (!ids.length) return null;
    // sample up to ~800 items spread across the whole id range
    const step = Math.max(1, Math.floor(ids.length / 800));
    const sample = [];
    for (let i = 0; i < ids.length; i += step) sample.push(ids[i]);
    const raw = await model.getBoxes(sample);
    const union = new THREE.Box3();
    for (const r of raw || []) {
      if (!r) continue;
      const b = r.isBox3
        ? r
        : new THREE.Box3(
          new THREE.Vector3().copy(r.min),
          new THREE.Vector3().copy(r.max),
        );
      if (!b.isEmpty()) union.union(b);
    }
    return union.isEmpty() ? null : union;
  } catch (err) {
    console.warn("[Model] data-box probe failed:", err);
    return null;
  }
}

// world-space Box3 for a fragments model-space box, honoring the offset
function toSceneBox(box, root) {
  const b = box.clone();
  if (state.projectOffset && root?.userData?.__projOffsetApplied)
    b.translate(state.projectOffset.clone().negate());
  return b;
}

// ============================================================
// COORDINATION CORE (Phase 2a): model registry + queued loading
// ============================================================
// Discipline chosen in the coordination queue, consumed once at registration.
function consumePendingCoordTag(file) {
  if (!file) return "";
  const key = coordFileKey(file);
  const tag = String(state.pendingCoordTags.get(key) || "").toUpperCase();
  state.pendingCoordTags.delete(key);
  if (MODEL_TAGS_BY_CODE.has(tag)) return tag;
  // project mode: the project-wide discipline (log, then .ltf copy), so the
  // registry, classifier and clash matrix start from the CDE, not a name guess
  const md = (window.__cdeCtx?.models || []).find((m) => String(m.path || "").split("/").pop() === file.name);
  const code = md ? (cdeDisciplineFor(md.path) || String(md.tag || "").toUpperCase()) : "";
  return MODEL_TAGS_BY_CODE.has(code) ? code : "";
}

function registerLoadedModel(model, root, file) {
  const id = model?.modelId || getModelIdForFile(file);
  const rec = {
    model,
    root,
    file,
    fileName: file?.name || id,
    schema: state._lastLoadSchema || "",
    size: file?.size ?? null,
    tag: consumePendingCoordTag(file), // discipline (ARC/STR/MEP/...), queue-set or user-set later
    visible: true,
    active: true,
    hiddenSpaceIds: [],  // IFCSPACE localIds of this model
    spacesHidden: true,  // default; the classifier's IFCSPACE checkbox flips it
  };
  state.models.set(id, rec);
  syncTabKeepAlive();
  // fog spans the federation: refit when a model joins (no-op while off)
  refreshDistanceFog();
  // new model: flag its meshes cast/receive and refit/rebake the shadow map
  // (no-op when shadows are off; never recompiles existing materials)
  window.setTimeout(() => {
    if (state.shadows) setShadows(true);
  }, 0);
  // one-shot capability probe: which per-element GEOMETRY APIs does this
  // fragments build expose? Decides the narrow-phase clash path (triangle
  // tests on broad-phase candidates) vs fallbacks. Log-only, no behaviour.
  probeGeometryApis(model, rec.fileName);
  // the classifier is federation-wide (v7): a new model invalidates it.
  // An in-flight build is kept: callers join it and its generation guard
  // re-runs it for the new set (nulling it here started a second build).
  state.classifierReady = false;
  state.classifierGeneration = (state.classifierGeneration || 0) + 1;
  // rooms are hidden by default on EVERY model, not only the active one
  (async () => {
    try {
      // same scan the classifier uses: the model is asked once
      rec.hiddenSpaceIds = await classIdsFromScan(model, "IFCSPACE");
      if (rec.hiddenSpaceIds.length && typeof model.setVisible === "function") {
        await model.setVisible(rec.hiddenSpaceIds, false);
        updateFragments(true);
      }
      // the item visibility this model is in now (all shown, spaces hidden):
      // the first visibility pass skips it when it asks for exactly that
      _visAtRegister.set(model, await visibilityKey(model, rec.hiddenSpaceIds));
    } catch (err) {
      console.warn("[Models] space hiding failed for " + id, err);
    }
  })();
  // single active model: the newest load takes the radio
  for (const [mid, rec] of state.models) rec.active = mid === id;
  window.__cooProject?.noteModel?.(file?.name);
  // stored pose of this file in the project (repositioned earlier): replay
  // on model.object without re-persisting. Consumers read matrixWorld.
  try {
    const stored = window.__cooProject?.poseOf?.(file?.name);
    if (stored && !poseIsZero(stored)) applyPoseToRec(rec, stored, { persist: false });
  } catch (err) {
    console.warn("[pose] replay failed", err);
  }
  window.dispatchEvent(new CustomEvent("coo-models-changed"));
  return id;
}

// Switches the ACTIVE model: viewer-side pointers swap immediately; the
// qcp/explorer/tree rebind listens on "coo-active-model" (Phase 2a-3).
// architectural model: discipline ARC, set by the user/project or guessed
// from the file name
function isArchitecturalRec(rec) {
  return String(rec?.tag || inferModelTagCode(rec?.fileName || "") || "").toUpperCase() === "ARC";
}

// Default ACTIVE model: the first architectural one, else the first loaded
// (state.models keeps load order). A model the user picked in the UI stays
// active while it is loaded.
function defaultActiveModelId() {
  const pick = state.activeModelUserPick;
  if (pick && state.models.has(pick)) return pick;
  const recs = [...state.models.entries()].filter(([, r]) => r?.model);
  const arc = recs.find(([, r]) => isArchitecturalRec(r));
  return (arc || recs[0] || [])[0] || null;
}

function applyDefaultActiveModel() {
  const id = defaultActiveModelId();
  if (id && id !== state.currentModelId) setActiveModel(id);
}

// user choice (Settings > Models, Loaded models, tree selector)
function userSetActiveModel(modelId) {
  if (state.models.has(modelId)) state.activeModelUserPick = modelId;
  return setActiveModel(modelId);
}

function setActiveModel(modelId) {
  const rec = state.models.get(modelId);
  if (!rec) return false;
  if (state.currentModelId === modelId && rec.active) return true;
  for (const [mid, r] of state.models) r.active = mid === modelId;
  state.currentModel = rec.model;
  state.modelRoot = rec.root;
  state.currentModelId = modelId;
  state.modelLoaded = true;
  if (state.classifierVisibleByModel instanceof Map) {
    state.classifierVisibleExpressIDs =
      state.classifierVisibleByModel.get(rec.model) ?? null;
  }
  window.__pendingIfcFile = rec.file || window.__pendingIfcFile;
  window.dispatchEvent(
    new CustomEvent("coo-active-model", {
      detail: { modelId, model: rec.model, file: rec.file },
    }),
  );
  window.dispatchEvent(new CustomEvent("coo-models-changed"));
  return true;
}

const _geomProbed = new Set();
async function probeGeometryApis(model, fileName) {
  try {
    if (!model || _geomProbed.has(fileName)) return;
    _geomProbed.add(fileName);
    // collect candidate method names across the prototype chain
    const names = new Set();
    let o = model;
    while (o && o !== Object.prototype) {
      for (const n of Object.getOwnPropertyNames(o)) {
        if (typeof model[n] === "function" &&
          /geom|mesh|triang|vert|position|buffer|volume|shape|repr/i.test(n))
          names.add(n);
      }
      o = Object.getPrototypeOf(o);
    }
    const list = [...names].sort();
    console.log(`[cls-probe] ${fileName}: geometry-ish methods -> ${list.join(", ") || "(none)"}`);

    // decisive shape test on ONE element for the most likely candidates
    let ids = [];
    try {
      const cats = await model.getItemsOfCategories?.([/^IFCWALL/i]);
      ids = Object.values(cats || {}).flat().slice(0, 1).map(Number);
      if (!ids.length) {
        const any = await model.getItemsOfCategories?.([/^IFC/i]);
        ids = Object.values(any || {}).flat().slice(0, 1).map(Number);
      }
    } catch (e) { /* category probe optional */ }
    if (!ids.length) return;

    for (const fn of ["getItemsGeometry", "getGeometry", "getItemsRepresentation", "getVolumes"]) {
      if (typeof model[fn] !== "function") continue;
      try {
        const r = await model[fn](ids);
        const first = Array.isArray(r) ? r[0] : r;
        const keys = first && typeof first === "object"
          ? Object.keys(first).slice(0, 12).join(",")
          : String(first).slice(0, 60);
        const inner = Array.isArray(first) && first[0] && typeof first[0] === "object"
          ? ` inner[0] keys: ${Object.keys(first[0]).slice(0, 12).join(",")}`
          : "";
        console.log(`[cls-probe] ${fileName}: ${fn}(1 id) OK -> ${Array.isArray(r) ? "array[" + r.length + "]" : typeof r}, first: ${keys}${inner}`);
      } catch (err) {
        console.log(`[cls-probe] ${fileName}: ${fn} threw: ${err?.message || err}`);
      }
    }
  } catch (err) {
    console.warn("[cls-probe] failed", err);
  }
}

// ---- project-wide discipline (CDE log, core build 18) ----
// model path of a loaded model, by file name (project mode only)
function cdePathForFile(fileName) {
  const ctx = window.__cdeCtx;
  if (!ctx || !Array.isArray(ctx.models)) return "";
  const hit = ctx.models.find((m) => String(m.path || "").split("/").pop() === fileName);
  return hit ? hit.path : "";
}
// recorded discipline of a model path, "" when none
function cdeDisciplineFor(path) {
  const d = window.__cdeCtx?.logState?.disciplines?.[path];
  return d && d.code ? d.code : "";
}
let warnedDisciplineReadOnly = false;
// A discipline change in project mode belongs to the whole project.
// Returns true when project mode handled it (published, unchanged, or
// refused for view-only): the caller must not touch localStorage then.
function cdeRecordDiscipline(fileName, code) {
  const ctx = window.__cdeCtx;
  if (!ctx || typeof ctx.appendEvents !== "function") return false;
  const path = cdePathForFile(fileName);
  if (!path) return false;
  if (ctx.readOnly) {
    if (!warnedDisciplineReadOnly) {
      warnedDisciplineReadOnly = true;
      console.warn("[CDE] discipline not shared: view-only access");
      cdeToast(uiText("vwDisciplineNotSharedView", "Discipline not shared: view-only access"), "warn");
    }
    return true;   // project mode: handled, never fall back to localStorage
  }
  if (cdeDisciplineFor(path) === code) return true;
  ctx.appendEvents([{ type: "model.discipline", target: path, payload: { code } }])
    .then(() => {
      const st = ctx.logState || (ctx.logState = {});
      st.disciplines = st.disciplines || {};
      if (code) st.disciplines[path] = { code, ts: new Date().toISOString(), author: ctx.author };
      else delete st.disciplines[path];
    })
    .catch((e) => console.warn("[CDE] discipline log failed", e));
  return true;
}

function setModelTag(modelId, tag) {
  const rec = state.models.get(modelId);
  if (!rec) return false;
  rec.tag = String(tag || "").toUpperCase();
  // project mode: the project log is the truth, localStorage is scratch only
  if (!cdeRecordDiscipline(rec.fileName, rec.tag)) window.__cooProject?.rememberTag?.(rec.fileName, rec.tag);
  // propagate into the classifier's MODELS discipline so both UIs agree
  syncTagToClassifier(rec);
  window.dispatchEvent(new CustomEvent("coo-models-changed"));
  return true;
}

// Resolve the classifier MODELS group key that corresponds to a registry
// model record (matched by the underlying fragments model instance).
function classifierKeyForModel(model) {
  if (!model) return "";
  for (const g of state.classifierGroups) {
    if (g.classification === "MODELS" && g.model === model) return g.key;
  }
  return "";
}

// registry tag -> classifier discipline (best effort; classifier may not be
// built yet, in which case the sync re-runs when it is)
function syncTagToClassifier(rec) {
  if (!rec?.model) return;
  const key = classifierKeyForModel(rec.model);
  if (!key) return;
  const code = String(rec.tag || "").toUpperCase();
  if (typeof setClassifierModelTag === "function") {
    // only assign a valid, known code; empty clears to inference
    if (!code || MODEL_TAGS_BY_CODE.has(code)) setClassifierModelTag(key, code);
  }
}

// classifier discipline (explicit or inferred-by-name) <-> registry tag.
// Called after the classifier builds. Two-way: models tagged at queue time
// (or by the user) PUSH their tag into the classifier; untagged models ADOPT
// the discipline the classifier guessed from the file name.
function seedModelTagsFromClassifier() {
  let changed = false;
  for (const rec of state.models.values()) {
    if (rec.tag) {
      // registry is authoritative when a tag exists (queue / Models panel)
      syncTagToClassifier(rec);
      continue;
    }
    const key = classifierKeyForModel(rec.model);
    if (!key) continue;
    const g = state.classifierGroupsByKey.get(key);
    const code = g ? getClassifierModelTagCode(g) : "";
    if (code) { rec.tag = code; changed = true; }
  }
  if (changed) window.dispatchEvent(new CustomEvent("coo-models-changed"));
}

function setModelVisible(modelId, visible) {
  const rec = state.models.get(modelId);
  if (!rec) return false;
  rec.visible = !!visible;
  if (rec.root) rec.root.visible = rec.visible;
  // per-item visibility must follow too (root.visible alone is not enough
  // once fragments applied per-item setVisible states)
  refreshViewerVisibility().catch(() => { });
  updateFragments(true);
  window.dispatchEvent(new CustomEvent("coo-models-changed"));
  return true;
}

// ============================================================
// TAB KEEP-ALIVE — discourage Memory Saver / Sleeping Tabs from discarding
// ============================================================
// Chromium will not discard a tab that holds a Web Lock (chrome://discards,
// "Cannot discard reasons"). Holding one costs nothing and has no UI side
// effects, so it is held whenever at least one model is loaded and released
// when the last model is unloaded. Not a guarantee: manual discard and hard
// memory pressure still win. Firefox/Safari ignore it (no equivalent policy).
// Opt out for testing: localStorage.setItem("viewer.keepAlive", "0").
let keepAliveRelease = null;
function syncTabKeepAlive() {
  const want = state.models.size > 0;
  let enabled = true;
  try { enabled = localStorage.getItem("viewer.keepAlive") !== "0"; } catch { /* private mode */ }
  if (!enabled || typeof navigator?.locks?.request !== "function") return;
  if (want && !keepAliveRelease) {
    // the lock lives exactly as long as this promise stays pending
    const held = new Promise((resolve) => { keepAliveRelease = resolve; });
    navigator.locks
      .request("liteaeco-viewer-model-loaded", { mode: "shared" }, () => held)
      .catch((err) => console.warn("[keep-alive] web lock unavailable:", err?.message || err));
    console.info("[keep-alive] holding web lock while a model is loaded");
  } else if (!want && keepAliveRelease) {
    keepAliveRelease();
    keepAliveRelease = null;
    console.info("[keep-alive] released");
  }
}

function unloadModel(modelId) {
  const rec = state.models.get(modelId);
  if (!rec) return false;
  try {
    if (rec.root) {
      rec.root.parent?.remove(rec.root);
      world.meshes.delete?.(rec.root);
    }
    rec.model?.dispose?.();
    fragments?.core?.disposeModel?.(modelId);
  } catch (err) {
    console.warn("[Models] dispose failed for " + modelId, err);
  }
  state.models.delete(modelId);
  if (state.activeModelUserPick === modelId) state.activeModelUserPick = null;
  syncTabKeepAlive();
  state.classifierReady = false;
  state.classifierGeneration = (state.classifierGeneration || 0) + 1;
  // ext overlay rows of this model become UNAVAILABLE (kept, never purged)
  try { window.__extOverlay?.panel?.multi?.unregister?.(modelId); } catch { }
  if (state.currentModel === rec.model) {
    const next = state.models.get(defaultActiveModelId()) || null;
    state.currentModel = next?.model || null;
    state.modelRoot = next?.root || null;
    state.modelLoaded = !!next;
    for (const [mid, r] of state.models) r.active = next && r === next;
  }
  updateFragments(true);
  window.dispatchEvent(new CustomEvent("coo-models-changed"));
  return true;
}

// Sequential multi-load with progress ("Processing 2/5: name.ifc").
// First file behaves exactly like the classic single load; the rest are
// ADDITIVE (no state reset), sharing the same georeference offset.
async function loadModelsIntoViewer(files) {
  const list = Array.from(files || []).filter(Boolean);
  if (!list.length) return;
  // pill spans the WHOLE queue: geometry and classifier
  bgTaskBegin("Loading in background…");
  const tQueue = performance.now();
  state._loadQueueT0 = tQueue;
  if (list.length > 1) startFragPreloads(list);
  for (let i = 0; i < list.length; i++) {
    const file = list[i];
    // ext/qcp handoff reads this to derive the per-model session key;
    // loadedFile must follow too (display names, tree header, metadata)
    window.__pendingIfcFile = file;
    state.loadedFile = file;
    // Frame the first model once. Further models preserve the live camera.
    state.suppressLoadCameraFits = i > 0;
    state.loadQueueInfo = { index: i + 1, total: list.length, name: file.name };
    showViewerLoading(uiText("vwLoadingModel", "Loading model {i}/{n}: {name}", { i: i + 1, n: list.length, name: file.name }));
    try {
      await loadModelIntoViewer(file, { additive: i > 0 });
    } catch (err) {
      console.error("[Models] load failed for " + file.name, err);
    }
  }
  state.loadQueueInfo = null;
  dropFragPreloads();
  hideViewerLoading();
  // the newest load took the radio while loading; settle on the default
  // (architectural, else first loaded) before the classifier builds
  try { applyDefaultActiveModel(); } catch (err) { console.warn("[Models] default active failed", err); }
  // FORCE a rebuild against the final model set — any build raced during the
  // queue is invalid regardless of what its ready flag says
  state.classifierReady = false;
  if (!state.classifierPromise) {
    try { await ensureClassifierReady(); } catch (e) { /* lazy on demand */ }
  } else {
    try { await state.classifierPromise; } catch (e) { /* guard re-runs it */ }
  }
  // the build above already applied visibility; only a failed build needs it
  if (!state.classifierReady) {
    try { await applyClassifierVisibility({ render: false }); }
    catch (e) { try { await refreshViewerVisibility(); } catch (e2) { /* best effort */ } }
  }
  setViewerStatus(uiText("vwModelSLoaded", "{n} model(s) loaded.", { n: state.models.size }));
  updateFarModels();
  console.info(`[Load] queue: ${list.length} model(s) + classifier in ${Math.round(performance.now() - tQueue)} ms`);
  // Each model captured its framing permission; ending the queue cannot
  // re-enable a delayed callback belonging to a later model.
  state.suppressLoadCameraFits = false;
  bgTaskEnd();
}
window.__cooLoadModels = loadModelsIntoViewer;

// Active-model switch: per-model UI state must rebuild lazily.
// Tree/structure indexes belong to the active model; selection state is
// active-model-scoped (expressIDs are per model).
window.addEventListener("coo-active-model", async () => {
  const rec = state.models.get(state.currentModelId);
  if (rec && rec.spacesHidden)
    state.defaultHiddenExpressIDs = new Set(rec.hiddenSpaceIds || []);
  else state.defaultHiddenExpressIDs = new Set();
  // stale highlight on the previous model: reset it where it lives
  if (state.highlightedExpressIDs.length) {
    await resetSelectionColoring();
    updateFragments(true);
  }
  // clash inspection survives the switch: re-apply the full ghost + solids
  await window.__clsRepaintAll?.();
  state.treeBuilt = false;
  // per-model caches: force reindex on next tree/filter access
  state.spatialIndex = null;
  state.psetIndex = null;
  state.indexPromise = null;
  state.selectedExpressID = null;
  state.selectedExpressIDs = [];
  state.highlightedExpressIDs = [];
  try { clearHighlight(); } catch { }
  // tree section currently visible -> rebuild now, else lazily on open
  const treeSection = document.getElementById("tree-inspector-section");
  if (treeSection && !treeSection.classList.contains("hidden")) {
    if (await ensureStructureIndexes()) await buildAndRenderTree();
  }
});

// which loaded model owns this raycast hit? null = unknown/active
function resolveHitOwnerModel(hit) {
  if (!hit) return null;
  if (hit.modelId && state.models.has(hit.modelId)) return hit.modelId;
  const obj = hit.object;
  if (!obj) return null;
  for (const [mid, rec] of state.models) {
    let p = obj;
    while (p) {
      if (p === rec.root) return mid;
      p = p.parent;
    }
  }
  return null;
}
// discipline vocabulary shared with the Models classifier tab, so the
// loaded-models panel offers an identical set (code + human label)
window.__cooDisciplines = () =>
  MODEL_TAG_DEFINITIONS_SORTED.map((t) => ({ code: t.code, label: t.label, role: !!t.role }));

window.__cooModels = {
  list: () => [...state.models.entries()].map(([id, r]) => ({
    id,
    fileName: r.fileName,
    schema: r.schema || "",
    size: r.size ?? null,
    tag: r.tag || "",
    visible: r.visible,
    active: r.active,
  })),
  setVisible: setModelVisible,
  setActive: userSetActiveModel,
  // building grid angle (deg, 0-90) of the federation, or null (clash engine)
  planAngle: () => getFederationPlanAngle(),
  // far-away models (misplaced coordinates): [{ id, fileName, gap (m) }]
  farModels: () => {
    const st = getFarState();
    return [...st.far].map(([id, gap]) => ({ id, fileName: state.models.get(id)?.fileName || id, gap }));
  },
  // gap in metres between two models' boxes (0 = they overlap), null = unknown
  pairGap: (idA, idB) => {
    const a = recSceneBox(state.models.get(idA)), b = recSceneBox(state.models.get(idB));
    return a && b ? boxGap(a, b) : null;
  },
  setTag: setModelTag,
  unload: unloadModel,
  // diff/paint support: raw fragments model + File for a registry entry
  raw: (id) => {
    const r = state.models.get(id);
    return r ? { model: r.model, root: r.root, file: r.file } : null;
  },
  refresh: () => updateFragments(true),
  // 3D export scope helpers. visibleIds: Set of localIds visible under the
  // viewer's own restrictions (classifier / isolate / hidden) for the ACTIVE
  // model, or null = everything; other models answer null (fragments'
  // model.visibleItems is the primary source, this is the fallback).
  visibleIds: (id) => {
    if (state.models.get(id)?.model !== state.currentModel) return null;
    const base = getVisibleExpressIDs();
    const hidden = state.userHiddenExpressIDs;
    const dflt = state.defaultHiddenExpressIDs;
    if (!base) return null; // no universe to subtract from; visibleItems covers hidden
    return new Set([...base].filter((x) => !hidden.has(x) && !dflt.has(x)));
  },
  // selectedIds: current selection, active model only (picks are per model)
  selectedIds: (id) => {
    if (state.models.get(id)?.model !== state.currentModel) return [];
    return state.selectedExpressIDs?.length
      ? state.selectedExpressIDs
      : state.selectedExpressID != null ? [state.selectedExpressID] : [];
  },
  // material-level ghost support (clash review): every BIM material in the
  // fragments core, EXCLUDING highlight materials (they carry customId)
  fragmentsMaterials: () => {
    try {
      return [...fragments.core.models.materials.list.values()];
    } catch {
      return [];
    }
  },
  // localId -> IfcBuildingStorey name, for ONE model (ids are per-model).
  // Used by clash detection to report which level a clash is on.
  storeyMap: async (modelId) => {
    const rec = state.models.get(modelId);
    if (!rec?.model || typeof classifier?.byIfcBuildingStorey !== "function")
      return new Map();
    const out = new Map();
    try {
      const cname = "CLS_FLOORS_" + modelId;
      classifier.list?.delete?.(cname);
      await classifier.byIfcBuildingStorey({ classificationName: cname });
      const floors = classifier.list?.get?.(cname);
      if (floors) {
        for (const [name, groupData] of floors) {
          const modelIdMap =
            typeof groupData?.get === "function" ? await groupData.get() : groupData?.map;
          if (!modelIdMap) continue;
          for (const [mid, idSet] of Object.entries(modelIdMap)) {
            // only this model's ids (classifier maps by fragments model id)
            if (rec.model.modelId && mid !== rec.model.modelId) continue;
            for (const id of idSet) out.set(Number(id), name);
          }
        }
      }
      classifier.list?.delete?.(cname);
    } catch (err) {
      console.warn("[coo] storeyMap failed", err);
    }
    return out;
  },
  // Material definitions for overlay modules. The fragments highlight API
  // needs a real THREE.Color (a raw 0xRRGGBB number is ignored and the
  // element stays opaque) — these factories are the only correct way for
  // js/webifc modules to build one.
  material: (spec = {}) => ({
    ...spec,
    color: new THREE.Color(spec.color ?? 0xffffff),
  }),
  // ghost fill in the spirit of the IFCSPACE transparent look: white,
  // barely visible, double-sided, never writing depth
  ghostMaterial: (opacity = 0.05) => ({
    color: new THREE.Color("#ffffff"),
    opacity,
    transparent: true,
    renderedFaces: 1,
    depthTest: true,
    depthWrite: false,
  }),
  fitToBox: ({ min, max }, pad = 2) => {
    try {
      const b = new THREE.Box3(
        new THREE.Vector3(min.x - pad, min.y - pad, min.z - pad),
        new THREE.Vector3(max.x + pad, max.y + pad, max.z + pad),
      );
      fitBoxPreserveOrientation(b);
      updateFragments(true);
      return true;
    } catch (err) {
      console.warn("[coo] fitToBox failed", err);
      return false;
    }
  },
  // zoom to elements of ONE model by localIds (scene-space, offset-aware)
  focus: async (id, localIds) => {
    const r = state.models.get(id);
    if (!r?.model?.getBoxes || !localIds?.length) return false;
    try {
      const raw = await r.model.getBoxes(localIds);
      const union = new THREE.Box3();
      let any = false;
      for (const b of Array.isArray(raw) ? raw : [raw]) {
        if (!b) continue;
        const bx = b.isBox3
          ? b.clone()
          : new THREE.Box3(
            new THREE.Vector3().copy(b.min),
            new THREE.Vector3().copy(b.max),
          );
        if (!bx.isEmpty()) { union.union(toSceneBox(bx, r.root)); any = true; }
      }
      if (any) fitBoxPreserveOrientation(union);
      return any;
    } catch (err) {
      console.warn("[coo] focus failed", err);
      return false;
    }
  },
};

// ============================================================
// Model pose bridge (repositioning). Fragments bakes the IFC Z-up to
// scene Y-up flip into the DATA at conversion (getAbsolutePlacement
// premultiplies RotX(-90)), so model.object starts as identity and data
// space equals scene space for an unmoved model. A pose is a user
// offset on top of that, stored in IFC terms (metres, plan rotation in
// degrees about IFC Z, pivot = IFC origin) and applied to model.object
// only; rec.root stays georef's. Conversion lives HERE and nowhere else:
//   IFC (x, y, z) -> scene (x, z, -y);  rotation about IFC Z -> object.rotation.y
// Consumers (clash engine, DXF, BCF marker) read object.matrixWorld and
// never need to know. Persistence goes through the project registry
// (expectedModels entry of the file) so the pose follows the project.
// ============================================================
// scale (v2): uniform, about the IFC origin like the rotation: a file
// exported with a wrong length unit (mm declared, metres drawn) is off by
// the same factor everywhere, its origin included. 1 = unscaled.
const POSE_ZERO = Object.freeze({ x: 0, y: 0, z: 0, rot: 0, scale: 1 });
function poseScaleOf(p) {
  const s = +p?.scale;
  return Number.isFinite(s) && s > 0 ? s : 1;
}
function poseIfcToScene(p) {
  return {
    px: +p.x || 0,
    py: +p.z || 0,
    pz: -(+p.y || 0),
    ry: THREE.MathUtils.degToRad(+p.rot || 0),
    sc: poseScaleOf(p),
  };
}
function poseSceneToIfc(obj) {
  const r = (v) => Math.round(v * 1e6) / 1e6;
  return {
    x: r(obj.position.x),
    y: r(-obj.position.z),
    z: r(obj.position.y),
    rot: r(THREE.MathUtils.radToDeg(obj.rotation.y)),
    scale: Math.round(obj.scale.x * 1e9) / 1e9,
  };
}
function pointSceneToIfc(v) {
  return { x: v.x, y: -v.z, z: v.y };
}
function pointIfcToScene(p) {
  return new THREE.Vector3(+p.x || 0, +p.z || 0, -(+p.y || 0));
}
function poseIsZero(p) {
  return !p || (Math.abs(p.x) < 1e-9 && Math.abs(p.y) < 1e-9 && Math.abs(p.z) < 1e-9 && Math.abs(p.rot) < 1e-9 &&
    Math.abs(poseScaleOf(p) - 1) < 1e-9);
}
function poseRecOf(id) {
  const rec = state.models.get(id);
  return rec?.model?.object ? rec : null;
}
// scene-side effects every pose write needs: culler, shadows, fog, listeners
function afterPoseChange(rec, pose) {
  rec.pose = { ...pose };
  updateFragments(true);
  try { scheduleShadowRefit(); } catch (e) { /* shadows off */ }
  try { refreshDistanceFog(); } catch (e) { /* fog off */ }
  window.dispatchEvent(new CustomEvent("coo-pose-changed", {
    detail: { id: rec.model?.modelId, fileName: rec.fileName, pose: { ...pose }, staged: !!applyPoseToRec._staged },
  }));
}
function applyPoseToRec(rec, pose, { persist = true } = {}) {
  applyPoseToRec._staged = !persist;
  const o = rec.model.object;
  const s = poseIfcToScene(pose);
  o.position.set(s.px, s.py, s.pz);
  o.rotation.set(0, s.ry, 0);
  o.scale.setScalar(s.sc);
  o.updateMatrixWorld(true);
  const clean = poseSceneToIfc(o);
  if (persist) {
    try { window.__cooProject?.setPose?.(rec.fileName, poseIsZero(clean) ? null : clean); }
    catch (err) { console.warn("[pose] persist failed", err); }
  }
  afterPoseChange(rec, clean);
  return clean;
}
// world-space bounds of a model under its current pose
function poseWorldBox(rec) {
  const box = rec?.model?.box;
  if (!box || box.isEmpty?.()) return null;
  // fragments' box getter already applies object.matrixWorld (pose and
  // scale included): applying it again doubled any pose
  rec.model.object.updateMatrixWorld(true);
  return box.clone();
}

// ---- gizmo (TransformControls on model.object) ----
const poseGizmo = { tc: null, helper: null, id: null };
function ensurePoseGizmo() {
  if (poseGizmo.tc) return poseGizmo.tc;
  const camera = world?.camera?.three;
  const dom = world?.renderer?.three?.domElement;
  if (!camera || !dom) return null;
  const tc = new TransformControls(camera, dom);
  tc.setSize(0.5); // full-size handles dwarf the model; half reads better
  // r169+ split the visual into getHelper(); older builds ARE the helper
  const helper = typeof tc.getHelper === "function" ? tc.getHelper() : tc;
  scene3.add(helper);
  registerEdgeExclusion(helper);
  tc.setSpace("world");
  tc.addEventListener("dragging-changed", (e) => {
    const cc = world?.camera?.controls;
    if (cc) cc.enabled = !e.value;
    // drag end: STAGE the pose once (scene + consumers, no persistence).
    // The position panel persists on Apply and discards staged poses on
    // close, so a gizmo drag alone never writes to the project.
    if (!e.value && poseGizmo.id) {
      const rec = poseRecOf(poseGizmo.id);
      if (rec) applyPoseToRec(rec, poseSceneToIfc(rec.model.object), { persist: false });
    }
  });
  tc.addEventListener("objectChange", () => {
    // live feedback while dragging: rotation stays plan-only; culler follows
    const rec = poseGizmo.id ? poseRecOf(poseGizmo.id) : null;
    if (!rec) return;
    const o = rec.model.object;
    // Euler XYZ wraps past ±90° about Y by flipping X/Z to 180° — reading
    // rotation.y clamps the gizmo to [-90, 90]. The quaternion carries the
    // true yaw: for a (projected) pure-Y rotation, yaw = 2·atan2(q.y, q.w).
    const q = o.quaternion;
    const yaw = 2 * Math.atan2(q.y, q.w);
    o.rotation.set(0, yaw, 0);
    o.updateMatrixWorld(true);
    updateFragmentsThrottled();
    window.dispatchEvent(new CustomEvent("coo-pose-live", {
      detail: { id: rec.model?.modelId, fileName: rec.fileName, pose: poseSceneToIfc(o) },
    }));
  });
  poseGizmo.tc = tc;
  poseGizmo.helper = helper;
  return tc;
}
function setPoseGizmoMode(mode) {
  const tc = poseGizmo.tc;
  if (!tc) return;
  if (mode === "rotate") {
    tc.setMode("rotate");
    tc.showX = false; tc.showZ = false; tc.showY = true; // plan rotation only
  } else {
    tc.setMode("translate");
    tc.showX = true; tc.showY = true; tc.showZ = true;
  }
}
function attachPoseGizmo(id, mode = "translate") {
  const rec = id ? poseRecOf(id) : null;
  const tc = rec ? ensurePoseGizmo() : poseGizmo.tc;
  if (!tc) return false;
  if (!rec) {
    tc.detach();
    if (poseGizmo.helper) poseGizmo.helper.visible = false;
    poseGizmo.id = null;
    updateFragments(true);
    return false;
  }
  tc.attach(rec.model.object);
  if (poseGizmo.helper) poseGizmo.helper.visible = true;
  poseGizmo.id = id;
  setPoseGizmoMode(mode);
  updateFragments(true);
  return true;
}

// ---- one-shot point picking (alignment tools) ----
// resolves with n scene-space points (plus IFC conversion and the model
// hit when the engine reports it). Left-click without drag picks; Escape
// or pickCancel() rejects. Picking hides the gizmo so it cannot be hit.
// snap mode: per-model raycastWithSnapping (POINT > LINE > FACE priority)
// so corners are pickable; a hover marker follows the surface while the
// session is armed (amber when locked to a corner, teal otherwise).
let posePickSession = null;
const posePickHover = { mesh: null };
function posePickHoverMesh() {
  if (posePickHover.mesh) return posePickHover.mesh;
  const m = new THREE.Mesh(
    new THREE.SphereGeometry(1, 12, 12),
    new THREE.MeshBasicMaterial({ color: 0x14b8a6, depthTest: false, transparent: true, opacity: 0.9 }),
  );
  m.renderOrder = 999;
  m.visible = false;
  registerEdgeExclusion(m);
  scene3.add(m);
  posePickHover.mesh = m;
  return m;
}
function posePickHoverShow(point, snapped) {
  const m = posePickHoverMesh();
  m.position.copy(point);
  const dist = world?.camera?.three?.position?.distanceTo?.(point) ?? 10;
  const s = Math.max(0.02, dist * 0.006);
  m.scale.set(s, s, s);
  m.material.color.setHex(snapped ? 0xf59e0b : 0x14b8a6);
  m.visible = true;
}
function posePickHoverHide() {
  if (posePickHover.mesh) posePickHover.mesh.visible = false;
}
// per-model snapping cast; nearest result wins, corner (POINT) results win
// within a small screen-space slack so they beat the face behind them
async function posePickSnapCast(e) {
  const canvas = world?.renderer?.three?.domElement;
  const camera = world?.camera?.three;
  if (!canvas || !camera) return null;
  const mouse = pointerToScreenPoint(e);
  let best = null;
  for (const [, rec] of state.models) {
    const m = rec?.model;
    if (rec.visible === false || typeof m?.raycastWithSnapping !== "function") continue;
    let results = null;
    try {
      results = await m.raycastWithSnapping({ camera, mouse, dom: canvas, snappingClasses: [0, 1, 2] });
    } catch (err) { continue; }
    for (const r of results || []) {
      if (!r?.point?.isVector3 || isPointClipped(r.point)) continue;
      const cls = r.snappingClass ?? r.snapClass ?? 2;
      const d = r.distance ?? r.rayDistance ?? Infinity;
      // POINT (0) beats LINE (1) beats FACE (2); distance breaks class ties
      const rank = cls * 1000 + Math.min(d, 999);
      if (!best || rank < best.rank)
        best = { point: r.point.clone(), normal: r.normal?.clone?.() || null, modelId: m.modelId || null, cls, rank };
    }
  }
  return best ? { point: best.point, normal: best.normal, modelId: best.modelId, snapped: best.cls === 0 } : null;
}
async function posePickRaycast(e, snap = false, verify = false) {
  const canvas = world?.renderer?.three?.domElement;
  const camera = world?.camera?.three;
  if (!canvas || !camera) return null;
  if (snap) {
    const hit = await posePickSnapCast(e);
    if (hit && !verify) return hit;
    if (hit) {
      // frame self-verification (click only). Some fragments builds return
      // snap points WITHOUT the model transform: on a repositioned model
      // that is off by the whole pose. A true corner sits within cm of the
      // plain (world-guaranteed) hit under the same cursor — metres of
      // disagreement mean the frame is wrong. Try lifting through the
      // model matrix; keep whichever candidate lands near the plain hit.
      let ref = null;
      try {
        if (fragments?.initialized && typeof fragments.raycast === "function") {
          const r = await fragments.raycast({ camera, mouse: pointerToScreenPoint(e), dom: canvas });
          if (r?.point?.isVector3) ref = r.point;
        }
      } catch (err) { ref = null; }
      if (!ref) return hit; // nothing to verify against
      const d0 = hit.point.distanceTo(ref);
      if (d0 <= 2) return hit; // plausible corner offset
      let lifted = null;
      if (hit.modelId) {
        for (const [, rec] of state.models) {
          if (rec?.model?.modelId !== hit.modelId || !rec.model.object) continue;
          rec.model.object.updateMatrixWorld(true);
          lifted = hit.point.clone().applyMatrix4(rec.model.object.matrixWorld);
          break;
        }
      }
      if (lifted && lifted.distanceTo(ref) < d0) {
        console.warn("[pose] snap point frame corrected (pre-lift fragments build)");
        return { ...hit, point: lifted };
      }
      console.warn("[pose] snap point implausible, using plain hit");
      return { point: ref.clone(), normal: null, modelId: null, snapped: false };
    }
    // no snapping API in this fragments build: plain cast below
  }
  // federation-wide nearest hit first (all models), then the generic chain
  try {
    if (fragments?.initialized && typeof fragments.raycast === "function") {
      const r = await fragments.raycast({ camera, mouse: pointerToScreenPoint(e), dom: canvas });
      if (r?.point?.isVector3 && !isPointClipped(r.point)) {
        const normal = r.normal?.isVector3 ? r.normal.clone().normalize() : null;
        return { point: r.point.clone(), normal, modelId: r.fragments?.modelId || r.modelId || null };
      }
    }
  } catch (err) { /* fall through */ }
  const hit = await raycastPointAtPointer(e);
  return hit?.point ? { point: hit.point, normal: hit.normal || null, modelId: null, snapped: false } : null;
}
function posePickCancel(reason = "cancelled") {
  const s = posePickSession;
  if (!s) return;
  posePickSession = null;
  s.cleanup();
  s.reject(new Error(reason));
}
function posePickPoints(n = 2, opts = {}) {
  posePickCancel("superseded");
  const snap = !!opts.snap;
  const canvas = world?.renderer?.three?.domElement;
  if (!canvas) return Promise.reject(new Error("no canvas"));
  return new Promise((resolve, reject) => {
    const picked = [];
    let down = null;
    let hoverBusy = false;
    let hoverLast = 0;
    const wasGizmoVisible = poseGizmo.helper?.visible ?? false;
    if (poseGizmo.helper) poseGizmo.helper.visible = false;
    const onDown = (e) => { if (e.button === 0) down = { x: e.clientX, y: e.clientY }; };
    const onMove = async (e) => {
      // hover marker: throttled surface/corner preview while armed
      const now = performance.now();
      if (hoverBusy || now - hoverLast < 60) return;
      hoverBusy = true;
      hoverLast = now;
      try {
        const hit = await posePickRaycast(e, snap);
        if (posePickSession?.token !== token) return;
        if (hit) posePickHoverShow(hit.point, hit.snapped);
        else posePickHoverHide();
        updateFragmentsThrottled();
      } finally { hoverBusy = false; }
    };
    const onUp = async (e) => {
      if (e.button !== 0 || !down) return;
      const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4;
      down = null;
      if (moved) return; // orbit, not a pick
      e.stopPropagation();
      const hit = await posePickRaycast(e, snap, true);
      if (!hit || posePickSession?.token !== token) return;
      // visible confirmation of every pick (same marker as orbit picking)
      try { showClickGizmo(hit.point, hit.normal || undefined); } catch (err) { /* marker optional */ }
      picked.push({
        scene: hit.point.clone(),
        ifc: pointSceneToIfc(hit.point),
        // normals are pure axis swaps in this frame pair: safe for vectors
        normal: hit.normal ? { ...pointSceneToIfc(hit.normal) } : null,
        modelId: hit.modelId,
        snapped: !!hit.snapped,
      });
      window.dispatchEvent(new CustomEvent("coo-pose-pick", { detail: { index: picked.length, total: n, point: picked[picked.length - 1] } }));
      if (picked.length >= n) {
        posePickSession = null;
        cleanup();
        resolve(picked);
      }
    };
    const onKey = (e) => { if (e.key === "Escape") posePickCancel("escape"); };
    const cleanup = () => {
      canvas.removeEventListener("pointerdown", onDown, true);
      canvas.removeEventListener("pointermove", onMove, true);
      canvas.removeEventListener("pointerup", onUp, true);
      window.removeEventListener("keydown", onKey, true);
      if (poseGizmo.helper) poseGizmo.helper.visible = wasGizmoVisible;
      posePickHoverHide();
      canvas.style.cursor = "";
      updateFragments(true);
    };
    const token = {};
    posePickSession = { token, cleanup, reject };
    canvas.addEventListener("pointerdown", onDown, true);
    canvas.addEventListener("pointermove", onMove, true);
    canvas.addEventListener("pointerup", onUp, true);
    window.addEventListener("keydown", onKey, true);
    canvas.style.cursor = "crosshair";
  });
}

window.__cooPose = {
  // pose of a model in IFC terms ({x,y,z,rot}); zero pose when unmoved
  get: (id) => ({ ...(poseRecOf(id)?.pose || POSE_ZERO) }),
  set: (id, pose) => {
    const rec = poseRecOf(id);
    return rec ? applyPoseToRec(rec, { ...POSE_ZERO, ...(pose || {}) }) : null;
  },
  reset: (id) => {
    const rec = poseRecOf(id);
    return rec ? applyPoseToRec(rec, POSE_ZERO) : null;
  },
  // world-space bounds under the current pose, as plain min/max (scene axes)
  bbox: (id) => {
    const b = poseWorldBox(poseRecOf(id));
    return b ? { min: b.min.clone(), max: b.max.clone() } : null;
  },
  // Place the model NEXT TO the main group (v2): beside its box, on the
  // camera's right in plan (so it shows up next to it on screen), with a
  // small gap, centres aligned across, bottoms on the same level. The old
  // centre-on-camera-target placement left the model floating in the air
  // when the camera looked up. Alone: on the ground at the origin.
  // A placement to refine (Move - Corner / Align - 2 faces), never a fit.
  moveIntoView: (id) => {
    const rec = poseRecOf(id);
    const own = poseWorldBox(rec);
    if (!rec || !own) return null;
    let far = null;
    try { far = getFarState().far; } catch { far = null; }
    const collect = (skipFar) => {
      const u = new THREE.Box3();
      for (const [mid, r] of state.models) {
        if (mid === id || r.visible === false || (skipFar && far?.has(mid))) continue;
        const b = poseWorldBox(r);
        if (b) u.union(b);
      }
      return u;
    };
    let ref = collect(true); // the main group, misplaced models left out
    if (ref.isEmpty()) ref = collect(false);
    const center = own.getCenter(new THREE.Vector3());
    const size = own.getSize(new THREE.Vector3());
    const goal = new THREE.Vector3();
    if (ref.isEmpty()) {
      goal.set(0, size.y / 2, 0); // alone: centred on the origin, standing on 0
    } else {
      const rc = ref.getCenter(new THREE.Vector3());
      const rs = ref.getSize(new THREE.Vector3());
      // side: the camera's right in plan, snapped to the nearer scene axis
      const right = new THREE.Vector3(1, 0, 0);
      const cam = world?.camera?.three;
      if (cam) { cam.updateMatrixWorld(); right.setFromMatrixColumn(cam.matrixWorld, 0); }
      right.y = 0;
      const alongX = right.lengthSq() < 1e-8 || Math.abs(right.x) >= Math.abs(right.z);
      const sign = alongX ? (right.x < 0 ? -1 : 1) : (right.z < 0 ? -1 : 1);
      const gap = Math.max(2, 0.1 * Math.max(rs.x, rs.z));
      goal.set(rc.x, ref.min.y + size.y / 2, rc.z);
      if (alongX) goal.x = sign > 0 ? ref.max.x + gap + size.x / 2 : ref.min.x - gap - size.x / 2;
      else goal.z = sign > 0 ? ref.max.z + gap + size.z / 2 : ref.min.z - gap - size.z / 2;
    }
    const delta = goal.sub(center); // scene delta
    const o = rec.model.object;
    o.position.add(delta);
    o.updateMatrixWorld(true);
    // staged like every other preview: the panel's Apply persists
    const res = applyPoseToRec(rec, poseSceneToIfc(o), { persist: false });
    // frame the main group and the placed model together
    try { const fit = getModelBox(); if (fit) fitBoxPreserveOrientation(fit); } catch { /* view only */ }
    return res;
  },
  gizmo: (id, mode) => attachPoseGizmo(id, mode),
  gizmoMode: (mode) => setPoseGizmoMode(mode),
  pickPoints: (n, opts) => posePickPoints(n, opts),
  pickCancel: () => posePickCancel(),
  // frame conversions for panel math (pure)
  toIfc: (v) => pointSceneToIfc(v),
  toScene: (p) => pointIfcToScene(p),
  // preview a pose without persisting (gizmo/panel drafts; Apply persists)
  stage: (id, pose) => {
    const rec = poseRecOf(id);
    return rec ? applyPoseToRec(rec, { ...POSE_ZERO, ...(pose || {}) }, { persist: false }) : null;
  },
  // apply a stored pose without persisting (load-time replay)
  replay: (id, pose) => {
    const rec = poseRecOf(id);
    return rec ? applyPoseToRec(rec, { ...POSE_ZERO, ...(pose || {}) }, { persist: false }) : null;
  },
};

// ============================================================
// BCF bridge (Phase 4): camera in REAL-WORLD coordinates.
// BCF viewpoints from other tools carry survey coordinates; our
// scene is rebased by state.projectOffset, so the bridge converts
// on both directions. Also exposes a canvas snapshot for topic
// creation and a selection painter for viewpoint components.
// ============================================================
window.__cooViewer = {
  // -> { position:[x,y,z], direction:[x,y,z], up:[x,y,z] } in WORLD coords
  getCamera() {
    const cam = world?.camera?.three;
    const controls = world?.camera?.controls;
    if (!cam) return null;
    const off = state.projectOffset || { x: 0, y: 0, z: 0 };
    const pos = cam.position.clone();
    const tgt = controls?.getTarget
      ? controls.getTarget(new THREE.Vector3())
      : pos.clone().add(cam.getWorldDirection(new THREE.Vector3()));
    const dir = tgt.clone().sub(pos).normalize();
    return {
      position: [pos.x + off.x, pos.y + off.y, pos.z + off.z],
      direction: [dir.x, dir.y, dir.z],
      up: [cam.up.x, cam.up.y, cam.up.z],
      target: [tgt.x + off.x, tgt.y + off.y, tgt.z + off.z],
    };
  },
  // accepts WORLD coords; subtracts the project offset for the scene
  setCamera({ position, direction, target }) {
    const controls = world?.camera?.controls;
    if (!controls || !position) return false;
    const off = state.projectOffset || { x: 0, y: 0, z: 0 };
    const p = [position[0] - off.x, position[1] - off.y, position[2] - off.z];
    let t;
    if (target) {
      t = [target[0] - off.x, target[1] - off.y, target[2] - off.z];
    } else {
      const d = direction || [0, 0, -1];
      const box = getModelBox();
      const dist = box ? Math.max(5, box.getSize(new THREE.Vector3()).length() * 0.25) : 15;
      t = [p[0] + d[0] * dist, p[1] + d[1] * dist, p[2] + d[2] * dist];
    }
    controls.setLookAt(p[0], p[1], p[2], t[0], t[1], t[2], true);
    updateFragments(true);
    return true;
  },
  // png data-url of the current viewport
  snapshot() {
    try {
      const canvas =
        world?.renderer?.three?.domElement ||
        document.querySelector("#viewer-3d canvas") ||
        document.querySelector("canvas");
      world?.renderer?.update?.();
      return canvas ? canvas.toDataURL("image/png") : null;
    } catch (err) {
      console.warn("[BCF] snapshot failed", err);
      return null;
    }
  },
  // highlight viewpoint components (guids) across ALL loaded models
  async paintSelection(guids) {
    const mat = {
      color: new THREE.Color("#93c5fd"),
      opacity: 0.85,
      transparent: true,
      renderedFaces: 0,
      depthTest: true,
      depthWrite: false,
    };
    let hit = 0;
    for (const rec of state.models.values()) {
      const m = rec.model;
      if (typeof m?.getLocalIdsByGuids !== "function") continue;
      try {
        const ids = (await m.getLocalIdsByGuids(guids)).filter(
          (v) => v !== null && v !== undefined,
        );
        if (ids.length && typeof m.highlight === "function") {
          await m.highlight(ids, mat);
          hit += ids.length;
        }
      } catch (err) {
        console.warn("[BCF] selection paint failed", err);
      }
    }
    updateFragments(true);
    return hit;
  },
};

// console diagnostic: run  __viewerDebug()  in DevTools and paste the output
window.__viewerDebug = async () => {
  const m = state.currentModel;
  const root = state.modelRoot;
  const v3 = (v) => (v ? [v.x, v.y, v.z].map((n) => Math.round(n * 100) / 100) : null);
  const out = {
    modelId: state.currentModelId,
    loadSource: state.lastLoadSource,
    box:
      m?.box?.isBox3 && !m.box.isEmpty()
        ? { min: v3(m.box.min), max: v3(m.box.max) }
        : "EMPTY",
    rootChildren: root?.children?.length ?? null,
    rootPosition: v3(root?.position),
    projectOffset: v3(state.projectOffset),
    offsetApplied: !!root?.userData?.__projOffsetApplied,
    cameraPos: v3(world?.camera?.three?.position),
    cameraNear: world?.camera?.three?.near,
    cameraFar: world?.camera?.three?.far,
    sceneMeshCount: (() => {
      let n = 0;
      root?.traverse?.((o) => { if (o.isMesh) n++; });
      return n;
    })(),
  };
  try {
    const cats = await m?.getItemsOfCategories?.([/^IFC/i]);
    out.categories = cats ? Object.keys(cats).length : null;
    out.itemsTotal = cats
      ? Object.values(cats).reduce((n, a) => n + (a?.length || 0), 0)
      : null;
  } catch (e) {
    out.categories = "ERR: " + (e?.message || e);
  }

  // per-model forensics: distinguishes "far away" / "no meshes" / "hidden"
  out.models = [];
  for (const [mid, rec] of state.models) {
    const e = { id: mid, fileName: rec.fileName, active: rec.active, eye: rec.visible };
    try {
      const mb = rec.model?.box;
      e.box =
        mb?.isBox3 && !mb.isEmpty()
          ? { min: v3(mb.min), max: v3(mb.max) }
          : "EMPTY";
      let meshes = 0;
      rec.root?.traverse?.((o) => { if (o.isMesh) meshes++; });
      e.meshes = meshes;
      e.rootPos = v3(rec.root?.position);
      e.offsetApplied = !!rec.root?.userData?.__projOffsetApplied;
      const cats2 = await rec.model?.getItemsOfCategories?.([/^IFC/i]);
      e.itemsTotal = cats2
        ? Object.values(cats2).reduce((n, a) => n + (a?.length || 0), 0)
        : null;
      const restr = state.classifierVisibleByModel?.get(rec.model);
      e.restriction = restr === undefined ? "none" : restr === null ? "null(all)" : restr.size;
      e.spacesHidden = rec.spacesHidden;
      e.hiddenSpaces = rec.hiddenSpaceIds?.length ?? 0;
    } catch (err) {
      e.err = String(err?.message || err);
    }
    out.models.push(e);
  }
  console.log("[viewerDebug]", JSON.stringify(out, null, 2));
  return out;
};

async function finalizeLoadedModel(model, file, options = {}) {
  const {
    source = "ifc",
    runSourceDiagnostics = false,
    cacheAfterLoad = false,
    additive = false,
    fragBuffer = null, // converter output (worker path): cached as is
    convertMeta = null, // sidecar extras (convertedIn, timings)
    timing = null, // load timing (logLoadTiming)
  } = options;
  const tSetup = performance.now();

  // non-additive load of a NEW file: drop previously loaded models so the
  // classic single-model flow keeps replacing instead of accumulating
  if (!additive) {
    for (const mid of [...state.models.keys()]) {
      if (mid !== (model?.modelId || "")) unloadModel(mid);
    }
  }

  state.currentModel = model;
  state.modelDataBox = null;
  state.currentModelId = model?.modelId || getModelIdForFile(file);
  state.lastLoadSource = source;
  state.modelLoaded = true;

  const root = model?.object || (model?.isObject3D ? model : null);

  if (!root) {
    console.warn("[Model] loaded but no Object3D root found", model);
    setViewerStatus(uiText("vwModelLoadedButNo", "Model loaded, but no renderable geometry was found."));
    return;
  }

  model.useCamera?.(world.camera.three);
  if (!root.parent) scene3.add(root);
  world.meshes.add(root);
  state.modelRoot = root;
  registerLoadedModel(model, root, file);
  applyProjectOffset(model, root);
  patchModelMaterials(root, { doubleSided: state.doubleSided });
  refreshSectionClipping();
  const loadCameraRevision = state.loadCameraRevision;
  const frameInitialModel = createLoadCameraFramer({
    enabled: !state.suppressLoadCameraFits && (!additive || state.models.size === 1),
    isCurrent: () => state.currentModel === model && state.loadCameraRevision === loadCameraRevision,
    fit: (box) => fitBoxPreserveOrientation(box),
  });
  const initialBox = getModelBox();
  fitGridToModel(initialBox);
  frameInitialModel(initialBox);
  updateFragments(true);

  // Georeference handling. Mesh-based boxes CANNOT resolve this case: the
  // culler only instantiates meshes near the camera, and the camera is at
  // the origin while the data sits at survey coordinates. So probe the box
  // from the DATA, apply the shared offset, aim the camera, then let the
  // culler populate the scene.
  (async () => {
    if (root.userData.__projOffsetApplied) return;
    const dataBox = await computeModelBoxFromData(model);
    if (state.currentModel !== model) return; // superseded by another load
    if (dataBox) {
      state.modelDataBox = dataBox.clone(); // model-space, pre-offset
      const c = dataBox.getCenter(new THREE.Vector3());
      if (state.projectOffset && c.length() > LARGE_COORD_LIMIT) {
        console.warn(
          `[Model] "${file?.name}" geometry center is still ` +
          `${Math.round(c.length() / 1000)} km from the origin AFTER the ` +
          "byte rebase, offset/unit mismatch for this file. Its residual " +
          "site placement did not cover the geometry, or the rebase never ran.",
        );
      }
      const applied = applyProjectOffsetFromBox(dataBox, root);
      const sceneBox = toSceneBox(dataBox, root);
      fitGridToModel(sceneBox);
      frameInitialModel(sceneBox);
      updateFragments(true);
      if (applied) {
        // give the culler a frame, then refit precisely on real meshes
        let tries = 0;
        const refit = () => {
          if (state.currentModel !== model) return;
          const b = new THREE.Box3().setFromObject(root);
          if (!b.isEmpty()) {
            fitGridToModel(b);
            frameInitialModel(b);
            updateFragments(true);
            return;
          }
          if (++tries < 40) setTimeout(refit, 250);
          else
            console.warn(
              "[Model] offset applied and camera aimed, but the culler still " +
              "produced no meshes after 10 s. Clear the fragments cache and " +
              "reconvert the IFC.",
            );
        };
        setTimeout(refit, 300);
      }
    } else {
      console.warn(
        "[Model] could not compute a data-driven bounding box, no items or " +
        "getBoxes unavailable.",
      );
    }
  })();

  const loadedFromCache = source === "frag-cache" || source === "frag-file";
  setViewerStatus(
    loadedFromCache
      ? uiText("vwFragmentsLoadedFinishingIndexes", "Fragments loaded. Finishing indexes in the background…")
      : uiText("vwModelLoadedFinishingIndexes", "Model loaded. Finishing indexes in the background…"),
  );
  hideViewerLoading();
  if (timing) timing.setup = performance.now() - tSetup;
  const tFrame = performance.now();
  await waitNextFrame();
  if (timing) { timing.frame = performance.now() - tFrame; logLoadTiming(file, timing); }

  // Notify the QCP audit layer that the engine + model are ready, so it can
  // build the GlobalId <-> localId bridge and highlight non-compliant elements in 3D.
  try {
    window.dispatchEvent(
      new CustomEvent("qcp-engine-ready", {
        detail: { components, world, THREE, OBC, OBF, model },
      }),
    );
  } catch (err) {
    console.warn("[qcp] engine-ready dispatch failed", err);
  }

  scheduleIdleTask(async () => {
    await initializeDefaultHiddenSpaces();
    updateFragments(true);
  });

  scheduleIdleTask(async () => {
    await onModelLoaded(model);
  });

  if (runSourceDiagnostics) {
    scheduleIdleTask(async () => {
      const counts = await countSourceEntities(file);
      state.sourceCounts = counts || {};
      if (state.modelRoot && state.currentModel) {
        diagnoseModel(state.modelRoot, state.currentModel);
      }
    }, 4000);
  }

  if (cacheAfterLoad) {
    scheduleIdleTask(async () => {
      await cacheModelAsFragment(file, model, fragBuffer, convertMeta);
      // Attach grid axes to the same cache entry so future .frag opens show them.
      await cacheGridDataInBackground(file);
    }, 3000);
  }
}

// ============================================================
// 8b. PARSE SOURCE-FILE ENTITY COUNTS (for diff vs loaded)
// ============================================================
/**
 * Counts IFC entity occurrences directly from the source text for later diagnostics.
 */
async function countSourceEntities(file) {
  // Diagnostic only: never use file.text() here. Reading a large IFC into one
  // giant string can freeze the UI after the model has rendered. Stream chunks
  // instead and carry only a small line tail between reads.
  const counts = {};
  const re = /^#\d+\s*=\s*(IFC[A-Z0-9]+)\s*\(/gm;

  const countChunk = (chunk) => {
    let match;
    re.lastIndex = 0;
    while ((match = re.exec(chunk)) !== null) {
      const category = match[1];
      counts[category] = (counts[category] || 0) + 1;
    }
  };

  if (!file.stream || typeof TextDecoder === "undefined") {
    // Fallback for older browsers: still defer/idle-scheduled by caller.
    const text = await file.text();
    countChunk(text);
    return counts;
  }

  const reader = file.stream().getReader();
  const decoder = new TextDecoder("utf-8");
  let tail = "";

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;

    const text = tail + decoder.decode(value, { stream: true });
    const lastNewline = text.lastIndexOf("\n");

    if (lastNewline === -1) {
      tail = text.slice(-256);
    } else {
      countChunk(text.slice(0, lastNewline + 1));
      tail = text.slice(lastNewline + 1);
    }

    // Give pointer/camera input a chance between chunks on huge files.
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  tail += decoder.decode();
  if (tail) countChunk(tail);

  return counts;
}

// ============================================================
// 9. NAV WIRING
// ============================================================
navSetup.addEventListener("click", () => {
  if (navSetup.disabled) return;
  showSection("setup");
});

navViewer.addEventListener("click", openIfcViewer);

if (navTree) {
  navTree.addEventListener("click", async () => {
    if (navTree.disabled) return;
    // Ensure model is loaded (tree builds off model relations)
    if (state.loadedFile && !state.modelLoaded) {
      showSection("viewer");
      await loadModelIntoViewer(state.loadedFile);
    }
    showSection("tree");
    if (state.modelLoaded && !state.treeBuilt) {
      if (await ensureStructureIndexes()) {
        await buildAndRenderTree();
      }
    }
  });
}

openViewerBtn.addEventListener("click", openIfcViewer);

// ============================================================
// 10. LOAD MODEL
// ============================================================
/**
 * Loads the IFC file into the fragments viewer and runs post-load setup and diagnostics.
 */
// ------------------------------------------------------------
// Frag load speed. Frags are zlib (pako); the engine inflates them in JS
// on its single worker. The browser's native inflate is much faster:
// inflate here, then load raw. Any failure falls back to the classic
// compressed load. A/B switch: localStorage "liteaeco.fragNativeInflate"
// = "0" turns it off.
// ------------------------------------------------------------
function fragNativeInflateOn() {
  if (typeof DecompressionStream !== "function") return false;
  try { return localStorage.getItem("liteaeco.fragNativeInflate") !== "0"; } catch { return true; }
}

async function loadFragBuffer(buffer, modelId, timing = null) {
  const u8 = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  // zlib header: CMF 0x78 and (CMF*256 + FLG) divisible by 31
  const zlib = u8.length > 2 && u8[0] === 0x78 && ((u8[0] << 8) | u8[1]) % 31 === 0;
  if (timing) { timing.zipMB = +(u8.byteLength / 1048576).toFixed(1); timing.unzip = null; }
  if (zlib && fragNativeInflateOn()) {
    let raw = null;
    const t = performance.now();
    try {
      const stream = new Blob([u8]).stream().pipeThrough(new DecompressionStream("deflate"));
      raw = await new Response(stream).arrayBuffer();
    } catch (err) {
      console.warn("[Fragments] native inflate failed, the engine inflates:", err);
      raw = null;
    }
    if (timing) timing.unzip = performance.now() - t;
    if (raw) {
      if (timing) timing.rawMB = +(raw.byteLength / 1048576).toFixed(1);
      const t1 = performance.now();
      try {
        const model = await fragments.core.load(raw, { modelId, raw: true });
        if (timing) { timing.parse = performance.now() - t1; timing.inflate = "native"; }
        return model;
      } catch (err) {
        console.warn("[Fragments] raw load failed, retrying compressed:", err);
        try { await fragments.core.disposeModel?.(modelId); } catch { /* not registered */ }
      }
    }
  }
  const t2 = performance.now();
  const model = await fragments.core.load(buffer, { modelId });
  if (timing) { timing.parse = performance.now() - t2; timing.inflate = "engine"; }
  return model;
}

// one console line per model: where the time went
function logLoadTiming(file, tm) {
  if (!tm || state.loadQueueInfo) return; // a queue logs its own total
  console.info(`[Load] ${file?.name || "?"} in ${Math.round(performance.now() - tm.t0)} ms`);
  return;
  const r = (v) => (v == null ? "–" : Math.round(v));
  console.info(
    `[Load] ${file?.name || "?"} (${tm.source || "?"}${tm.preloaded ? ", preloaded" : ""}, ${tm.zipMB ?? "?"} MB${tm.rawMB ? " → " + tm.rawMB + " MB raw" : ""}, inflate ${tm.inflate || "?"}): ` +
    `read ${r(tm.read)} · unzip ${r(tm.unzip)} · parse ${r(tm.parse)} · setup ${r(tm.setup)} · first frame ${r(tm.frame)} · total ${r(performance.now() - tm.t0)} ms`,
  );
}

// ------------------------------------------------------------
// Parallel preload for the queue. fragments 3.4 spreads models over a
// worker pool (one worker per model, up to hardwareConcurrency - 3), so
// models parse IN PARALLEL when their loads overlap. The queue preloads
// the cached / .frag models a few at a time (list order); each is still
// finalized (scene, registry, classifier) in list order by
// loadModelIntoViewer, which takes the preloaded model. A preloaded model
// stays hidden until it is finalized. Models that need an IFC conversion
// (no cache) keep the sequential path.
// ------------------------------------------------------------
const fragPreloads = new Map(); // modelId -> Promise<{ model, timing } | null>

// parallel loads: the engine's worker pool (threads - 3), capped by the
// memory the browser reports (a big model needs ~1 GB while it parses).
// Override: localStorage "liteaeco.fragPreloadMax" = a number.
function fragPreloadConcurrency() {
  const mem = navigator.deviceMemory || 8;
  const workers = fragments.core?.maxWorkers || 2;
  let byMem = mem >= 16 ? 6 : mem >= 8 ? 4 : 2;
  // one load per engine worker (best measured: 5 workers, 5 at once)
  let n = Math.min(byMem, workers);
  try {
    const forced = parseInt(localStorage.getItem("liteaeco.fragPreloadMax") || "", 10);
    if (forced > 0) n = Math.min(forced, workers);
  } catch { /* private mode */ }
  return Math.max(1, n);
}

async function preloadOneFrag(file, modelId) {
  const timing = { t0: performance.now(), preloaded: true };
  let buffer = null;
  if (isFragFile(file)) {
    buffer = await file.arrayBuffer();
    timing.source = "frag file";
  } else {
    const hit = await readCachedFragment(file);
    if (!hit) return null; // needs a conversion: sequential path
    buffer = hit.buffer;
    timing.source = hit.source === "folder" ? "project folder" : "browser cache";
    publishSharedFrag(file, buffer).catch(() => { });
  }
  timing.read = performance.now() - timing.t0;
  const model = await loadFragBuffer(buffer, modelId, timing);
  buffer = null;
  // hidden until finalized (the engine's list listener already added it)
  if (model?.object) model.object.visible = false;
  return { model, timing };
}

function startFragPreloads(files) {
  const limit = fragPreloadConcurrency();
  let active = 0;
  const waiting = [];
  const acquire = () => (active < limit ? (active++, Promise.resolve()) : new Promise((r) => waiting.push(r)));
  const release = () => { const n = waiting.shift(); if (n) n(); else active--; };
  let started = 0;
  for (const file of files) {
    if (!isFragFile(file) && !isIfcFile(file)) continue;
    const modelId = getModelIdForFile(file);
    if (fragPreloads.has(modelId)) continue;
    // a reload of a model that is loaded now: the sequential path first
    // unloads the old one, so no preload under the same id
    if (fragments.list?.has?.(modelId) || [...state.models.keys()].includes(modelId)) continue;
    started++;
    fragPreloads.set(modelId, (async () => {
      await acquire();
      try { return await preloadOneFrag(file, modelId); }
      catch (err) {
        console.warn("[Load] preload failed for " + file.name + ", loading normally:", err);
        try { await fragments.core.disposeModel?.(modelId); } catch { /* not registered */ }
        return null;
      }
      finally { release(); }
    })());
  }
}

// preloads nobody took (a load skipped or failed early): release them
function dropFragPreloads() {
  for (const [mid, p] of fragPreloads) {
    fragPreloads.delete(mid);
    p.then((r) => { if (r?.model) fragments.core.disposeModel?.(mid)?.catch?.(() => { }); }).catch(() => { });
  }
}

async function loadModelIntoViewer(file, loadOptions = {}) {
  let loadPreview = null; // storey boxes while a first conversion meshes
  if (state.modelLoading) return;
  state.modelLoading = true;
  const additive = !!loadOptions.additive;

  try {
    await ensureFragmentsReady();
    applyIfcRuntimeSettings();
    viewerFilename.textContent = file.name;
    setViewerStatus(uiText("vwLoading", "Loading…"));

    // every progress line carries WHICH model this is and how many are
    // queued, so multi-model loads stop looking like one anonymous parse
    const qi = state.loadQueueInfo;
    const loadCtx = qi
      ? uiText("vwLoadingModel", "Loading model {i}/{n}: {name}", { i: qi.index, n: qi.total, name: qi.name })
      : uiText("vwLoadingModel2", "Loading model: {name}", { name: file.name });
    const step = (s) => showViewerLoading(`${loadCtx}${s ? ", " + s : ""}`);
    step("");

    const modelId = getModelIdForFile(file);
    const timing = { t0: performance.now() };

    // queue preload (parsed in parallel on the engine's worker pool)
    const pre = fragPreloads.get(modelId);
    if (pre) {
      fragPreloads.delete(modelId);
      step(uiText("vwLoadingCachedFragments", "loading cached fragments…"));
      const got = await pre;
      if (got && got.model) {
        got.model.object.visible = true;
        const fromFrag = isFragFile(file);
        if (!fromFrag) state.gridData = await getCachedGridData(file);
        await finalizeLoadedModel(got.model, file, {
          source: fromFrag ? "frag-file" : "frag-cache",
          runSourceDiagnostics: false,
          cacheAfterLoad: false,
          additive,
          timing: got.timing,
        });
        return;
      }
      // no cache hit / failed: the normal path below
    }

    if (isFragFile(file)) {
      step(uiText("vwLoadingFragments", "loading fragments…"));
      timing.source = "frag file";
      const buffer = await file.arrayBuffer();
      timing.read = performance.now() - timing.t0;
      const model = await loadFragBuffer(buffer, modelId, timing);
      await finalizeLoadedModel(model, file, {
        source: "frag-file",
        runSourceDiagnostics: false,
        cacheAfterLoad: false,
        additive,
        timing,
      });
      return;
    }

    step(uiText("vwCheckingLocalFragmentsCache", "checking local fragments cache…"));
    const cachedHit = await readCachedFragment(file);
    const cachedBuffer = cachedHit ? cachedHit.buffer : null;
    if (cachedBuffer) {
      timing.read = performance.now() - timing.t0;
      timing.source = cachedHit.source === "folder" ? "project folder" : "browser cache";
      step(uiText("vwLoadingCachedFragments", "loading cached fragments…"));
      const model = await loadFragBuffer(cachedBuffer, modelId, timing);
      // Project mode: a conversion cached in THIS browser (possibly from
      // old scratch sessions) is just as shareable - publish it so other
      // members skip web-ifc too. No-op in scratch and when the folder
      // already holds a compatible frag.
      publishSharedFrag(file, cachedBuffer).catch(() => { });
      // Grid axes were cached alongside the buffer (if this model was first
      // opened from IFC after the grids feature existed). No IFC bytes here.
      state.gridData = await getCachedGridData(file);
      await finalizeLoadedModel(model, file, {
        source: "frag-cache",
        runSourceDiagnostics: false,
        cacheAfterLoad: false,
        additive,
        timing,
      });
      return;
    }

    step(uiText("vwFirstConversionReadingIfc", "first conversion, reading IFC file…"));
    const buffer = await file.arrayBuffer();
    const data = new Uint8Array(buffer);

    // web-ifc rejects some IFC4X3 header tokens (e.g. IFC4X3_ADD2, IFC4X3_TC1,
    // IFC4X3_DEV_xxxx) as "unsupported schema" even though it supports IFC4X3.
    // Rewrite the FILE_SCHEMA token to plain 'IFC4X3' in place (padding keeps
    // every byte offset identical) so the parser accepts it.
    const detectedSchema = readIfcSchemaFromBytes(data);
    const normalizedFrom = normalizeIfc4x3SchemaInPlace(data);
    if (normalizedFrom) {
      console.info(
        `[IFC] Normalized header schema '${normalizedFrom}' → 'IFC4X3' for web-ifc compatibility.`,
      );
    }

    // Georeference rebase: done by the conversion worker, in the same text
    // pass as its other scans (the file is decoded once, off this thread).
    // The rebased bytes come back for the grids (see toggleProjectGrids).
    state.ifcBytesForGrids = null;
    disposeProjectGrids();

    step(uiText("vwFirstConversionParsingIfc", "first conversion, parsing IFC geometry…"));
    console.time("[IFC] load");
    let model = null;
    let fragBuffer = null;
    let convertMeta = null;
    try {
      // worker path: bytes are already schema-normalized and rebased, so
      // the worker's own geo patch finds nothing left to move (same offset)
      const t0 = performance.now();
      let packPlan = null;
      try { packPlan = await meshPackPlan(file); } catch { packPlan = null; }
      // bytes TRANSFERRED (no copy); the worker hands them back rebased
      const res = await convertIfcInWorker(buffer, state.projectOffset || null, (p, phase) => {
        step(uiText("vwFirstConversionPhase", "first conversion, {phase} {pct}%…", { phase: phase || "processing", pct: Math.round((p || 0) * 100) }));
      }, {
        meshPack: packPlan && packPlan.pack, writePack: !!packPlan,
        onPreview: (boxes) => {
          if (!loadPreview) loadPreview = createLoadPreview(file);
          loadPreview.update(boxes);
        },
      });
      console.info("[IFC] worker conversion (ms):", res.timings, "parallel:", res.parallel, "cache:", res.cache);
      // offset derived by the worker from this file: the session offset now
      adoptWorkerGeoOffset(res);
      // Keep the bytes so IfcGrid axes can be extracted lazily on first
      // toggle. Cleared on the next load / model reset.
      state.ifcBytesForGrids = res.bytes && res.bytes.byteLength ? new Uint8Array(res.bytes) : null;
      meshPackWrite(packPlan, res).catch(() => { });
      step(uiText("vwLoadingConvertedModel", "loading converted model…"));
      // keep our own copy: the fragments worker may take the load buffer
      fragBuffer = res.frag.slice();
      fragments.core.settings.autoCoordinate = true; // as ifcLoader.load(data, true, …)
      timing.source = "converted";
      timing.read = performance.now() - timing.t0; // includes the conversion
      model = await loadFragBuffer(res.frag, file.name, timing);
      convertMeta = {
        convertedIn: "viewer",
        convert: {
          wallMs: Math.round(performance.now() - t0),
          timings: res.timings || null,
          rawBytes: res.rawBytes || null,
          fragBytes: res.fragBytes || null,
          compress: "pako",
          cache: res.cache ? {
            gen: res.meshPack && packPlan && packPlan.pack ? packPlan.gen : 0, from: packPlan ? packPlan.from : null,
            hits: res.cache.hits || 0, reusedMs: res.cache.reusedMs || 0, checks: res.cache.checks || 0,
            checkFailed: res.cache.checkFailed || 0, bad: !!res.cache.bad, written: res.cache.written || 0,
          } : null,
          parallel: res.parallel ? {
            used: !!res.parallel.used, workers: res.parallel.workers || 0,
            meshMs: res.parallel.meshMs || 0, assemblyMs: res.parallel.assemblyMs || 0,
            footprintMB: res.parallel.footprintMB || 0, reason: res.parallel.reason || null,
          } : null,
        },
      };
    } catch (err) {
      if (!err?.workerUnavailable) throw err;
      // no worker (old browser, blocked module worker): main-thread loader
      console.warn("[IFC] worker unavailable, converting on the main thread:", err.message);
      // not transferred (the worker never became ready): rebase here
      applyGeoOffsetInPlace(data);
      state.ifcBytesForGrids = data;
      model = await ifcLoader.load(data, true, file.name, {
        instanceCallback: (importer) => {
          // Fast first-pixel profile (see js/webifc/ifc-convert.js)
          configureImporter(importer);
        },
      });
    }
    console.timeEnd("[IFC] load");

    await finalizeLoadedModel(model, file, {
      source: "ifc",
      runSourceDiagnostics: true,
      cacheAfterLoad: true,
      additive,
      fragBuffer,
      convertMeta,
      timing: timing.source ? timing : null,
    });
  } catch (err) {
    console.error("Model load failed:", err);
    const msg = err?.message ? String(err.message) : String(err);
    setViewerStatus(uiText("vwLoadFailedSeeConsole", "Load failed, see console."));
    let alertMsg = uiText("vwFailedToLoadThe", "Failed to load the model file.\n\n{msg}", { msg });
    const looksSchema =
      /schema|unsupported|GetSetArgument|abort\(/i.test(msg) ||
      /^IFC4X3/i.test(state._lastLoadSchema || "");
    if (looksSchema && /^IFC4X3/i.test(state._lastLoadSchema || "")) {
      alertMsg +=
        "\n\n" + uiText("vwThisFileIsWeb", "This file is {schema}. web-ifc supports IFC4X3, so this is most likely an OUTDATED web-ifc build in /src/. Update the web-ifc .wasm + JS in /src/ to match your @thatopen/components version (0.0.77 line). Verify in the console with: window.ifcLoader.settings.webIfc", { schema: state._lastLoadSchema });
    }
    alert(alertMsg);
  } finally {
    // diagnostics: preview boxes vs the real model (size + center, meters)
    if (loadPreview) {
      try {
        const fmt = (b) => {
          if (!b || b.isEmpty()) return "empty";
          const s = b.getSize(new THREE.Vector3()), c = b.getCenter(new THREE.Vector3());
          const f = (v) => v.toArray().map((n) => n.toFixed(1)).join(", ");
          return `size [${f(s)}] center [${f(c)}]`;
        };
        console.info("[Preview] boxes:", fmt(loadPreview.union), "| model:", fmt(getModelBox()), "| storeys:", loadPreview.count);
        console.table(loadPreview.list());
      } catch (e) { console.warn("[Preview] diagnostics failed", e); }
    }
    loadPreview?.dispose();
    loadPreview = null;
    state.modelLoading = false;
    hideViewerLoading();
    tabletUi?.sync();
  }
}

// ------------------------------------------------------------
// Load preview: while a first IFC conversion meshes, one outlined box per
// storey (spatial container) grows as elements arrive, in the model's
// discipline colour. Boxes come from the worker (ifc-preview.js), only
// the changed ones, at most every 250 ms: a handful of objects, no cost.
// Removed once the real model is in the scene. Camera: fits once on the
// first boxes, refits only when they grow a lot, never after the user
// has moved, and only when no other model is loaded yet.
// ------------------------------------------------------------
const PREVIEW_UNIT_BOX = new THREE.BoxGeometry(1, 1, 1);
const PREVIEW_UNIT_EDGES = new THREE.EdgesGeometry(PREVIEW_UNIT_BOX);
const noRaycast = () => { };

function createLoadPreview(file) {
  const tag = MODEL_TAGS_BY_CODE.get(inferModelTagCode(file?.name || ""));
  const color = new THREE.Color(tag?.color || "#3b82f6");
  const fillMat = new THREE.MeshBasicMaterial({
    color, transparent: true, opacity: 0.1, depthWrite: false, side: THREE.DoubleSide,
  });
  const lineMat = new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.85 });
  const group = new THREE.Group();
  group.name = "load-preview";
  group.raycast = noRaycast;
  scene3.add(group);
  const items = new Map(); // storey id -> { fill, edges }
  const union = new THREE.Box3();
  const canFrame = state.models.size === 0;
  const camRev = state.loadCameraRevision;
  let fittedDiag = 0;
  let lastFit = 0;
  const off = state.projectOffset;

  const fit = () => {
    if (!canFrame || state.loadCameraRevision !== camRev || union.isEmpty()) return;
    const diag = union.min.distanceTo(union.max);
    const t = performance.now();
    if (fittedDiag && (diag < fittedDiag * 1.5 || t - lastFit < 1000)) return;
    fittedDiag = diag;
    lastFit = t;
    state.previewFitUntil = t + 400; // our transition is not user navigation
    fitBoxPreserveOrientation(union);
  };

  return {
    update(boxes) {
      if (!Array.isArray(boxes)) return;
      for (const b of boxes) {
        const [g, x0, y0, z0, x1, y1, z1] = b;
        const min = new THREE.Vector3(x0, y0, z0);
        const max = new THREE.Vector3(x1, y1, z1);
        // georeferenced leftovers: same shared offset as the real model
        if (off && min.clone().add(max).multiplyScalar(0.5).length() > LARGE_COORD_LIMIT) {
          min.sub(off);
          max.sub(off);
        }
        let it = items.get(g);
        if (!it) {
          const fill = new THREE.Mesh(PREVIEW_UNIT_BOX, fillMat);
          const edges = new THREE.LineSegments(PREVIEW_UNIT_EDGES, lineMat);
          fill.raycast = noRaycast;
          edges.raycast = noRaycast;
          fill.renderOrder = edges.renderOrder = 1;
          group.add(fill, edges);
          it = { fill, edges };
          items.set(g, it);
        }
        const size = max.clone().sub(min);
        size.set(Math.max(size.x, 0.01), Math.max(size.y, 0.01), Math.max(size.z, 0.01));
        const center = min.clone().add(max).multiplyScalar(0.5);
        for (const o of [it.fill, it.edges]) {
          o.position.copy(center);
          o.scale.copy(size);
          o.updateMatrixWorld();
        }
        union.expandByPoint(min).expandByPoint(max);
      }
      fit();
      world?.renderer?.update?.();
    },
    get union() { return union.clone(); },
    get count() { return items.size; },
    // per storey: id, size and min/max Y (to spot the oversized one)
    list() {
      return [...items.entries()].map(([g, it]) => ({
        storey: g,
        sx: +it.fill.scale.x.toFixed(1), sy: +it.fill.scale.y.toFixed(1), sz: +it.fill.scale.z.toFixed(1),
        cx: +it.fill.position.x.toFixed(1), cy: +it.fill.position.y.toFixed(1), cz: +it.fill.position.z.toFixed(1),
      }));
    },
    dispose() {
      scene3.remove(group);
      fillMat.dispose();
      lineMat.dispose();
      items.clear();
      world?.renderer?.update?.();
    },
  };
}

/**
 * Reads the FILE_SCHEMA token from the IFC header bytes (no full-file decode).
 */
function readIfcSchemaFromBytes(data) {
  const schema = readIfcSchema(data);
  state._lastLoadSchema = schema;
  return schema;
}

// normalizeIfc4x3SchemaInPlace: imported from js/webifc/ifc-convert.js

// ------------------------------------------------------------
// Georeferenced IFC: the Fragments engine SKIPS any object more
// than 100 km from the origin ("Object N is more than 100000
// meters away..."), so scene-graph offsetting after load can never
// work — the meshes are simply never created. The shift has to
// happen BEFORE conversion. This patches the root placement
// coordinates (IFCLOCALPLACEMENT($ -> IFCAXIS2PLACEMENT3D ->
// IFCCARTESIANPOINT) directly in the IFC bytes, same technique as
// the IFC4X3 schema patch: latin1 decode is 1 byte = 1 char, the
// replacement is padded with spaces (legal STEP whitespace) so
// every downstream byte offset stays identical.
// The SAME offset (state.projectOffset) is reused for every file
// of the session, so federated shared-coordinate exports remain
// coordinated relative to each other.
// ------------------------------------------------------------
// the worker rebased with the session offset, or derived one from this
// file (first georeferenced model): the derived one becomes the session's
function adoptWorkerGeoOffset(res) {
  if (!res || !res.derived || !res.offset || state.projectOffset) return;
  state.projectOffset = new THREE.Vector3(res.offset.x, res.offset.y, res.offset.z);
  window.__cooProject?.setOffset?.(state.projectOffset);
}

function applyGeoOffsetInPlace(data) {
  // byte patch in js/webifc/ifc-convert.js; this wrapper owns the session
  // state (state.projectOffset) and the local project record
  const r = applyGeoOffsetToBytes(data, state.projectOffset || null);
  if (r.derived && r.offset && !state.projectOffset) {
    state.projectOffset = new THREE.Vector3(r.offset.x, r.offset.y, r.offset.z);
    window.__cooProject?.setOffset?.(state.projectOffset);
  }
  return r.patched > 0;
}

// ============================================================
// 11. MATERIAL PATCHING (Normals / Side-rendering)
// ============================================================
// IFC viewers commonly show "inverted" or "missing" faces when materials
// are FrontSide and the source geometry has flipped winding. DoubleSide is the
// safe fix, but it disables backface culling and shades both faces (~2x
// fragment work + overdraw), so we default to single-sided for performance and
// expose setDoubleSided() to flip back per-model when winding is bad. We never
// edit geometry or recompute normals (fragments share geometry across
// instances, so editing it would affect every duplicate).
/**
 * Traverses loaded model materials and applies render-side settings without editing geometry.
 */
function patchModelMaterials(root, opts = {}) {
  const { doubleSided = false } = opts;
  const sideMode = doubleSided ? THREE.DoubleSide : THREE.FrontSide;

  let count = 0;
  root.traverse((obj) => {
    if (!obj.isMesh) return;
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    mats.forEach((m) => {
      setMaterialSidedness(m, doubleSided);
    });
    count++;
  });
  if (world?.renderer?.update) world.renderer.update();
  console.log(
    `[Normals] side=${doubleSided ? "Double" : "Front"} applied to ${count} meshes`,
  );
  return count;
}

/**
 * Updates one material so it uses either single-sided or double-sided rendering.
 */
function setMaterialSidedness(material, doubleSided) {
  if (!material) return;
  if ("side" in material) {
    material.side = doubleSided ? THREE.DoubleSide : THREE.FrontSide;
    material.needsUpdate = true;
  }
  if ("renderedFaces" in material) {
    material.renderedFaces = doubleSided ? 1 : 0;
  }
}

// Runtime A/B toggle — re-applies sidedness to the loaded model without a
// reload. setDoubleSided(false) = single-sided (faster, backface culling on);
// setDoubleSided(true) = double-sided (use if faces look inverted/missing).
// New LOD materials created later inherit the value via the onItemSet hook,
// which reads state.doubleSided live.
/**
 * Toggles double-sided rendering for the active model and refreshes the viewer.
 */
function setDoubleSided(on) {
  state.doubleSided = !!on;
  if (state.modelRoot)
    patchModelMaterials(state.modelRoot, { doubleSided: state.doubleSided });
  return state.doubleSided;
}
window.setDoubleSided = setDoubleSided;

// ---------------------------------------------------------------------------
// Distance fog: fades distant geometry into the background. Kept from the
// wireframe-mode field tests (the mode itself was scrapped; the fade read
// well on its own). Background-colored THREE.Fog fitted to the union bounds
// of every visible model: near 0.35x, far 1.0x of the federation diagonal.
// Refitted when a model joins the registry. Enabling makes fill materials
// compile a fog shader variant once (brief hitch on first toggle, same class
// of hitch as the lighting changes).
function refreshDistanceFog() {
  if (!state.distanceFog) return;
  const box = new THREE.Box3();
  for (const [, rec] of state.models) {
    const obj = rec?.model?.object;
    if (obj && rec.visible !== false) box.expandByObject(obj);
  }
  if (box.isEmpty()) return;
  const diag = box.min.distanceTo(box.max);
  const fogColor =
    scene3.background?.isColor === true
      ? scene3.background
      : new THREE.Color(HORIZON_ORTHOGRAPHIC_BACKGROUND_COLOR);
  scene3.fog = new THREE.Fog(fogColor, diag * 0.35, diag * 1.0);
}

function setDistanceFog(on) {
  state.distanceFog = !!on;
  if (!state.distanceFog) scene3.fog = null;
  else refreshDistanceFog();
  updateFragments(true);
  return state.distanceFog;
}
window.setDistanceFog = setDistanceFog;

// Set the render-resolution cap and re-apply immediately. The setPixelRatio
// wrap clamps to state.maxPixelRatio, so we just bump the cap and re-trigger.
/**
 * Updates the renderer pixel-ratio cap and reapplies it immediately.
 */
function setMaxPixelRatio(v) {
  const n = Number(v);
  if (Number.isFinite(n) && n > 0) state.maxPixelRatio = n;
  world.renderer.three.setPixelRatio(window.devicePixelRatio || 1); // clamped by wrap
  applySmaaForQuality();
  if (state.shadows) setShadows(true); // resize + rebake the shadow map
  if (world?.renderer?.update) world.renderer.update();
  return state.maxPixelRatio;
}
window.setMaxPixelRatio = setMaxPixelRatio;

/**
 * SMAA antialiasing is part of the postproduction pipeline and replaces the
 * canvas MSAA that is lost when rendering through offscreen targets. It is
 * tied to Settings → Render quality: Performance (1) keeps it off for speed,
 * Balanced (1.5) turns it on. Safe to call any time — bails if
 * postproduction is unavailable, disabled, or not yet initialized.
 */
function applySmaaForQuality() {
  const pp = world?.renderer?.postproduction;
  if (!pp || (!state.modelEdges && !state.ambientOcclusion)) return;
  try {
    if ("smaaEnabled" in pp)
      pp.smaaEnabled = state.maxPixelRatio > 1 || state.ambientOcclusion;
  } catch (_err) {
    /* pipeline not initialized yet — setModelEdges' retry covers it */
  }
}

/**
 * Returns the current section plane from the clipper when one exists.
 */
function getActiveSectionPlane() {
  for (const [, plane] of clipper.list) {
    if (plane?.enabled) return plane.three;
  }
  return null;
}

function clipperHasPlane(p) {
  if (!p) return false;
  for (const [, pl] of clipper.list) if (pl === p) return true;
  return false;
}

// Removes one specific clipping plane across OBC versions. The documented
// clipper.delete(world, plane) signature isn't honoured on older builds (it
// only deletes the plane under the mouse), so we disable the cut first as a
// guaranteed stop, then remove the plane from the list manually if needed.
function deleteClipperPlane(plane) {
  if (!plane) return;
  try {
    plane.enabled = false;
  } catch (_) { }
  let key = null;
  for (const [k, pl] of clipper.list)
    if (pl === plane) {
      key = k;
      break;
    }
  try {
    clipper.delete(world, plane);
  } catch (_) { }
  if (key !== null && clipper.list.get(key) === plane) {
    try {
      plane.dispose?.();
    } catch (_) { }
    clipper.list.delete(key);
  }
}

// Shared side effects after a section/horizontal plane is removed.
function finishSectionChange() {
  state.sectionPlane = getActiveSectionPlane();
  refreshSectionClipping();
  rebuildSectionFill();
  setActiveSectionToolButton();
}

// All currently-active clipping planes, in world space. Used to feed the
// fragments section-fill engine via model.getClippingPlanesEvent. NOTE: we read
// from the Clipper list, NOT world.renderer.three.clippingPlanes — OBC.Clipper
// uses LOCAL (per-material) clipping here, so the global renderer array is empty.
/**
 * Collects all active clipper planes for fragment clipping and section-fill generation.
 */
function getActiveClippingPlanes() {
  const planes = [];
  for (const [, plane] of clipper.list) {
    if (plane?.enabled && plane.three) planes.push(plane.three);
  }
  return planes;
}

/**
 * Synchronizes model clipping callbacks after section planes are created, moved, or removed.
 */
function refreshSectionClipping() {
  state.sectionPlane = getActiveSectionPlane();
  if (world?.renderer?.update) world.renderer.update();
  updateFragments(true);
}

// ============================================================
// SECTION FILL — solid colour caps at the clip plane
// ============================================================
// Cut faces are filled by generating cross-section geometry from the active
// plane via model.getSection(), then drawing it as a plain unlit mesh. KEY
// PERF PROPERTY: this is rebuilt ONLY when the plane changes (create / drag /
// delete) — never on camera movement. A world-fixed plane cuts the same
// geometry from every viewpoint, so orbiting and zooming touch nothing here:
// no getSection call, no GPU clip on the cap (the fill material carries no
// clipping planes). Async rebuilds are guarded by a token so a fast second
// plane move can't be overwritten by a slow earlier result.
let sectionFillGroup = null;
let sectionFillToken = 0;

/**
 * Creates or reuses the solid cap material used to fill clipped section cuts.
 */
function getSectionFillMaterial() {
  if (!state._sectionFillMat) {
    state._sectionFillMat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(state.sectionFillColor),
      side: THREE.DoubleSide,
      polygonOffset: true, // nudge off the cut edge to avoid z-fighting
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
  } else {
    state._sectionFillMat.color.set(state.sectionFillColor);
  }
  return state._sectionFillMat;
}

/**
 * Disposes the current section-fill meshes and their geometries.
 */
function disposeSectionFillGroup() {
  if (!sectionFillGroup) return;
  scene3.remove(sectionFillGroup);
  sectionFillGroup.traverse((o) => {
    if (o.isMesh) o.geometry?.dispose();
  });
  sectionFillGroup = null;
}

/**
 * Clears section-fill state and increments the rebuild token to invalidate pending async work.
 */
function clearSectionFill() {
  sectionFillToken++; // cancel any in-flight rebuild
  disposeSectionFillGroup();
  if (world?.renderer?.update) world.renderer.update();
}

/**
 * Regenerates the solid section cap for the current clipping plane and active model.
 */
// Returns the local IDs that should be capped by the section fill, or undefined
// when nothing is hidden (so getSection caps the whole model — the cheap common
// case). Mirrors refreshViewerVisibility's logic: classifier filter ∩ isolation
// (via getVisibleExpressIDs), minus user-hidden and default-hidden. Deterministic
// — reads app state, not the tile-based visibility set.
async function getSectionVisibleIds() {
  const model = state.currentModel;
  const base = getVisibleExpressIDs(); // null = all visible
  const userHidden = state.userHiddenExpressIDs;
  const defaultHiddenActive =
    !state.classifierReady && state.defaultHiddenExpressIDs.size > 0;

  if (base == null && userHidden.size === 0 && !defaultHiddenActive) {
    return undefined; // nothing hidden → cap everything
  }

  let set;
  if (base == null) {
    let all = [];
    if (typeof model?.getItemsIdsWithGeometry === "function") {
      try { all = await model.getItemsIdsWithGeometry(); } catch (e) { all = []; }
    }
    set = new Set(all.map(Number));
    if (defaultHiddenActive) {
      for (const id of state.defaultHiddenExpressIDs) set.delete(Number(id));
    }
  } else {
    set = new Set([...base].map(Number));
  }
  for (const id of userHidden) set.delete(Number(id));
  return [...set];
}

async function rebuildSectionFill() {
  const token = ++sectionFillToken;
  disposeSectionFillGroup();

  const activeModel = state.currentModel;
  const planes = getActiveClippingPlanes();
  // v7: cap EVERY visible model, not only the active one
  const fillRecs = (state.models.size
    ? [...state.models.values()]
    : activeModel
      ? [{ model: activeModel, visible: true, spacesHidden: false, hiddenSpaceIds: [] }]
      : []
  ).filter((r) => r.visible && typeof r.model?.getSection === "function");
  if (!state.sectionFill || fillRecs.length === 0 || planes.length === 0) {
    updateHorizonBackgroundPlane();
    if (world?.renderer?.update) world.renderer.update();
    return;
  }

  const group = new THREE.Group();
  group.name = "section-fill";
  const material = getSectionFillMaterial();

  // Cap only the items that SHOULD be visible right now. We derive this from the
  // app's own visibility state (classifier filter ∩ isolation, minus user-hidden)
  // rather than model.getItemsByVisibility(), because that reports tile-rendered
  // items and lags a frame or two behind an isolate/hide — which left hidden
  // shapes still capped. getSection(plane, ids) restricts the cut to these ids.
  // per-model visible ids: active = full app state (classifier ∩ isolate,
  // minus user-hidden); others = their classifier restriction minus their
  // default-hidden spaces
  async function sectionIdsFor(rec) {
    if (rec.model === activeModel) {
      try { return await getSectionVisibleIds(); }
      catch (err) { console.warn("[Section fill] visibility failed:", err); return undefined; }
    }
    const restriction = state.classifierVisibleByModel?.get(rec.model) ?? null;
    let ids;
    if (restriction) {
      ids = [...restriction];
    } else if (rec.spacesHidden && rec.hiddenSpaceIds?.length) {
      // need the full geometry id list to subtract the spaces; cached per model
      if (!rec._geomIdsCache) {
        try {
          if (typeof rec.model.getItemsIdsWithGeometry === "function")
            rec._geomIdsCache = (await rec.model.getItemsIdsWithGeometry()) || [];
          else {
            const cats = await rec.model.getItemsOfCategories([/^IFC/i]);
            rec._geomIdsCache = Object.values(cats || {}).flat();
          }
        } catch { rec._geomIdsCache = null; }
      }
      ids = rec._geomIdsCache ? [...rec._geomIdsCache] : undefined;
    } else {
      return undefined; // whole model
    }
    if (ids && rec.spacesHidden && rec.hiddenSpaceIds?.length) {
      const hidden = new Set(rec.hiddenSpaceIds);
      ids = ids.filter((id) => !hidden.has(id));
    }
    return ids;
  }
  if (token !== sectionFillToken) return;

  try {
    const offsetDist = state.sectionFillOffset ?? 0;
    for (const rec of fillRecs) {
      const visibleIds = await sectionIdsFor(rec);
      if (token !== sectionFillToken) return;
      if (Array.isArray(visibleIds) && visibleIds.length === 0) continue;
      for (const plane of planes) {
        const section = await rec.model.getSection(plane, visibleIds);
        if (token !== sectionFillToken) return; // a newer rebuild superseded us
        if (!section?.fillsIndices?.length) continue;
        // index counts vertices; fillsIndices are triangle indices into them.
        const geom = new THREE.BufferGeometry();
        geom.setAttribute(
          "position",
          new THREE.BufferAttribute(section.buffer, 3),
        );
        geom.setIndex(section.fillsIndices);
        const mesh = new THREE.Mesh(geom, material);
        // Nudge the cap off the cut along the plane normal toward the clipped-away
        // side. The cut faces live exactly on the plane; sitting the cap there too
        // makes the two fight for the same depth (the flicker). A few mm of offset
        // separates them and is invisible at building scale.
        if (offsetDist)
          mesh.position.copy(plane.normal).multiplyScalar(-offsetDist);
        mesh.renderOrder = 1;
        group.add(mesh);
      }
    }
  } catch (err) {
    console.warn("[Section fill] generation failed:", err);
    return;
  }

  if (token !== sectionFillToken) return;
  if (group.children.length) {
    sectionFillGroup = group;
    scene3.add(group);
    registerEdgeExclusion(group);
  }
  if (world?.renderer?.update) world.renderer.update();
}

// ============================================================
// 12. DIAGNOSTICS — source vs loaded diff
// ============================================================
const RENDERABLE_CATEGORIES = [
  "IFCWALL",
  "IFCWALLSTANDARDCASE",
  "IFCSLAB",
  "IFCROOF",
  "IFCDOOR",
  "IFCWINDOW",
  "IFCSTAIR",
  "IFCSTAIRFLIGHT",
  "IFCRAILING",
  "IFCBEAM",
  "IFCCOLUMN",
  "IFCMEMBER",
  "IFCPLATE",
  "IFCCURTAINWALL",
  "IFCCOVERING",
  "IFCFOOTING",
  "IFCBUILDINGELEMENTPROXY",
  "IFCFURNISHINGELEMENT",
  "IFCFURNITURE",
  "IFCSANITARYTERMINAL",
  "IFCFLOWTERMINAL",
  "IFCRAMP",
];

/**
 * Compares source IFC counts with loaded fragment counts and logs useful load diagnostics.
 */
function diagnoseModel(root, model) {
  console.group("[IFC] diagnostics");

  // Renderer-level clipping
  const tr = world?.renderer?.three;
  console.log("renderer.localClippingEnabled =", tr?.localClippingEnabled);
  console.log(
    "renderer.clippingPlanes      =",
    tr?.clippingPlanes?.length || 0,
  );

  // Totals
  let meshes = 0,
    tris = 0;
  root.traverse((o) => {
    if (!o.isMesh) return;
    meshes++;
    const g = o.geometry;
    const n = g?.index ? g.index.count : g?.attributes?.position?.count || 0;
    tris += n / 3;
  });
  console.log(`meshes=${meshes}  triangles=${tris.toLocaleString()}`);

  // Bounding box
  const box = new THREE.Box3().setFromObject(root);
  console.log(
    "bbox size:",
    box
      .getSize(new THREE.Vector3())
      .toArray()
      .map((n) => n.toFixed(2)),
  );

  // ============================================================
  // The interesting one: source vs loaded
  // ============================================================
  const src = state.sourceCounts || {};
  const loaded = buildLoadedCategoryMap(root, model);

  console.log("source counts (parsed from .ifc text):", src);
  console.log("loaded counts (from scene):", loaded);

  const diff = [];
  for (const cat of RENDERABLE_CATEGORIES) {
    const s = src[cat] || 0;
    const l = loaded[cat] || 0;
    if (s === 0) continue;
    diff.push({
      category: cat,
      source: s,
      loaded: l,
      missing: s - l,
      pct: s ? Math.round((l / s) * 100) : 0,
    });
  }
  console.table(diff);

  // Loud warning if anything renderable is missing
  const totalMissing = diff.reduce((acc, r) => acc + Math.max(0, r.missing), 0);
  if (totalMissing > 0) {
    console.warn(
      `[IFC] ${totalMissing} renderable element(s) appear missing from the scene. ` +
      `Most common cause: web-ifc boolean dropout on walls with many openings. ` +
      `USE_FAST_BOOLS is now OFF, if this persists, your @thatopen/components / web-ifc ` +
      `version may not expose that flag. Run window.ifcLoader.settings.webIfc to verify.`,
    );
  }

  console.groupEnd();
}

/**
 * Builds loaded entity counts grouped by IFC category from fragment/model data.
 */
function buildLoadedCategoryMap(root, model) {
  const counts = {};

  // (a) per-mesh userData
  root.traverse((o) => {
    if (!o.isMesh) return;
    const u = o.userData || {};
    const c = u.category ?? u.ifcCategory ?? u.type;
    if (typeof c === "string") {
      const key = c.toUpperCase();
      counts[key] = (counts[key] || 0) + 1;
    }
  });

  // (b) mesh name (fragments often use the IFC class as the name)
  if (Object.keys(counts).length === 0) {
    root.traverse((o) => {
      if (!o.isMesh) return;
      const n = (o.name || o.parent?.name || "").toUpperCase();
      const m = n.match(/IFC[A-Z0-9]+/);
      if (m) counts[m[0]] = (counts[m[0]] || 0) + 1;
    });
  }

  // (c) FragmentsGroup.itemsByCategory
  if (model?.itemsByCategory) {
    for (const [k, v] of Object.entries(model.itemsByCategory)) {
      const n = Array.isArray(v) ? v.length : (v?.size ?? 0);
      counts[k.toUpperCase()] = n;
    }
  }

  return counts;
}

// ============================================================
// 13. VIEWER CONTROLS
// ============================================================
/**
 * Applies camera-controls configuration for orbiting, panning, zooming, and damping.
 */
function configureCameraControls() {
  const controls = world?.camera?.controls;
  if (!controls) return;
  if ("smoothTime" in controls) controls.smoothTime = 0;
  if ("draggingSmoothTime" in controls) controls.draggingSmoothTime = 0;
  if ("restThreshold" in controls) controls.restThreshold = 0.001;
  if ("dollyToCursor" in controls) controls.dollyToCursor = true;
  if ("truckSpeed" in controls) controls.truckSpeed = 2.4;
  if ("dollySpeed" in controls) controls.dollySpeed = 1.15;
  configureMouseButtonNavigation(controls);
  setupEnhancedCameraNavigation();
}

/**
 * Keeps navigation consistent: right-drag pans, middle/wheel-button drag also pans,
 * and wheel scrolling remains reserved for zoom/dolly.
 */
function configureMouseButtonNavigation(controls) {
  if (!controls?.mouseButtons) return;

  try {
    const mouseButtons = { ...controls.mouseButtons };
    // camera-controls uses ACTION.TRUCK for pan. The current right-button action
    // is already the viewer's pan action, so reuse it for middle-button dragging.
    // If an older build exposes no right action, fall back to the camera-controls
    // numeric TRUCK action value.
    const panAction = mouseButtons.right ?? 2;
    controls.mouseButtons = {
      ...mouseButtons,
      right: panAction,
      middle: panAction,
    };
  } catch (err) {
    console.warn("[Camera] Could not configure mouse button navigation:", err);
  }
}

// Bottom-right AEC axes — click an endpoint to face a fixed world axis.
// IFC Z points up; the renderer remains Y-up. Uses three-viewport-gizmo, driven through
// camera-controls so snaps animate smoothly and the orbit target is preserved.
/**
 * Initializes the bottom-right view cube and keeps it synchronized with the main camera.
 */
// Panels that live INSIDE #three-container (properties popup, BCF dock)
// must not leak pointer events into it: the ViewportGizmo hit-tests raw
// client coordinates on the container, so a button drawn over the cube's
// bottom-right rect would trigger camera snaps. Blocking propagation at
// the panel boundary fixes every overlay at once.
window.__shieldViewerOverlay = function shieldViewerOverlay(el) {
  if (!el || el.dataset.pointerShield) return;
  el.dataset.pointerShield = "1";
  for (const ev of [
    "pointerdown", "pointerup", "pointermove", "pointercancel",
    "mousedown", "mouseup", "mousemove", "click", "dblclick", "wheel",
    "touchstart", "touchmove", "touchend",
  ]) {
    el.addEventListener(ev, (e) => e.stopPropagation());
  }
};
window.__shieldViewerOverlay(document.getElementById("prop-popup"));

// While any overlay panel is open (properties popup, Issue Management dock,
// classifier, settings), the view cube is fully DEACTIVATED: dispose removes
// its pointer listeners, so nothing under a panel can snap the camera. It is
// recreated the moment all panels close.
let gizmoSuppressed = false;
setInterval(() => {
  const open =
    isTabletMode() || !!document.querySelector(".properties-popup:not(.closed)") ||
    (classifierPopup && !classifierPopup.classList.contains("closed")) ||
    (settingsPopup && !settingsPopup.classList.contains("closed"));
  if (open === gizmoSuppressed) return;
  gizmoSuppressed = open;
  if (open) {
    try { viewCubeGizmo?.dispose?.(); } catch (e) { /* best effort */ }
    viewCubeGizmo = null;
  } else if (state.modelLoaded) {
    initViewCubeGizmo();
  }
}, 300);

function initViewCubeGizmo() {
  if (viewCubeGizmo || gizmoSuppressed || isTabletMode()) return;
  const camera = world?.camera?.three;
  const renderer = world?.renderer?.three;
  const controls = world?.camera?.controls;
  if (!camera || !renderer || !controls || !threeContainer) return;

  try {
    viewCubeGizmo = new ViewportGizmo(camera, renderer, {
      container: threeContainer,
      ...aecGizmoOptions(),
      size: 96,
      placement: "bottom-right",
      offset: { right: 16, bottom: 16 },
    });

    // Keep the cube's pivot aligned with the live orbit target.
    viewCubeGizmo.target = controls.getTarget(new THREE.Vector3());

    // While interacting with the cube, suspend scene camera-controls so the
    // two don't fight; re-enable after.
    viewCubeGizmo.addEventListener("start", () => {
      state.loadCameraRevision++;
      controls.enabled = false;
      // Re-anchor the cube's pivot to the current orbit target at the moment of
      // interaction. A stale pivot is what made axis snaps (Top, Front, …) land
      // rotated/offset once the camera had been orbited or panned: the snapped
      // position was computed about an old center, so the eye→target vector was
      // no longer axis-aligned and camera-controls derived a non-zero azimuth.
      controls.getTarget(viewCubeGizmo.target);
    });
    viewCubeGizmo.addEventListener("end", () => {
      controls.enabled = true;
    });

    // The gizmo sets camera.position/up to face the chosen axis. Mirror that
    // into camera-controls with an animated setLookAt so it sticks and eases.
    viewCubeGizmo.addEventListener("change", () => {
      const target = controls.getTarget(new THREE.Vector3());
      const pos = camera.position;
      controls.setLookAt(
        pos.x,
        pos.y,
        pos.z,
        target.x,
        target.y,
        target.z,
        true,
      );
    });

    // Render the gizmo overlay after the scene draws, WITHOUT wiping it.
    // gizmo.render() issues its own renderer.render() on the shared WebGL
    // renderer; with autoClear on (TOE's default) that clears the whole canvas
    // first, erasing the model. Save renderer state, disable autoClear for the
    // gizmo's small viewport pass, then restore everything.
    const tr = renderer; // THREE.WebGLRenderer
    const savedViewport = new THREE.Vector4();
    const savedScissor = new THREE.Vector4();
    const renderGizmoOverlay = () => {
      if (!viewCubeGizmo) return;
      const prevAutoClear = tr.autoClear;
      const prevScissorTest = tr.getScissorTest();
      tr.getViewport(savedViewport);
      tr.getScissor(savedScissor);
      tr.autoClear = false; // don't erase the scene that was just drawn
      try {
        viewCubeGizmo.render();
      } finally {
        // Restore full-canvas state so the NEXT scene render isn't confined
        // to the gizmo's corner viewport (that was the disappearing model).
        tr.autoClear = prevAutoClear;
        tr.setViewport(savedViewport);
        tr.setScissor(savedScissor);
        tr.setScissorTest(prevScissorTest);
      }
    };

    if (!viewCubeOverlayHooked && world.renderer.onAfterUpdate?.add) {
      world.renderer.onAfterUpdate.add(renderGizmoOverlay);
      viewCubeOverlayHooked = true;
    }

    // TOE renders on-demand; without a tick the gizmo wouldn't redraw on idle
    // and the corner would freeze. Keep a light loop running while the viewer
    // section is visible so both scene and gizmo stay live.
    startViewerRenderLoop();
  } catch (err) {
    console.warn("[ViewCube] init failed:", err);
    viewCubeGizmo = null;
  }
}

/**
 * Recreates the ViewCube so it follows the active camera after projection
 * switches. The render callback uses the global viewCubeGizmo reference, so
 * recreating the instance is enough and remains safe across toggles.
 */
function resetViewCubeGizmoForActiveCamera() {
  if (!viewCubeGizmo) {
    initViewCubeGizmo();
    return;
  }

  try {
    viewCubeGizmo.dispose?.();
  } catch (err) {
    console.warn("[ViewCube] dispose failed:", err);
  }
  viewCubeGizmo = null;
  _loopHasPrev = false;
  initViewCubeGizmo();
}

// ── IfcGrid label scaling ─────────────────────────────────────
// Keeps the circular axis tags at a constant on-screen size (~28 px) instead
// of a fixed world size. Perspective uses camera distance + fov; orthographic
// uses the frustum height. Labels are also re-offset from their axis anchor
// so the gap tracks the new size.
const GRID_LABEL_SCREEN_PX = 28;
const _gridLabelWorldPos = new THREE.Vector3();
function updateGridLabelScales() {
  const group = state.projectGridsGroup;
  if (!group) return;
  const cam = world?.camera?.three;
  const canvas = world?.renderer?.three?.domElement;
  if (!cam || !canvas) return;
  const viewH = canvas.clientHeight || canvas.height || 1;
  const pxFactor = GRID_LABEL_SCREEN_PX / viewH;

  for (const child of group.children) {
    if (!child.isSprite || !child.userData.__gridLabel) continue;
    let worldSize;
    if (cam.isOrthographicCamera) {
      worldSize = ((cam.top - cam.bottom) / (cam.zoom || 1)) * pxFactor;
    } else {
      child.getWorldPosition(_gridLabelWorldPos);
      const dist = _gridLabelWorldPos.distanceTo(cam.position);
      worldSize =
        2 * dist * Math.tan(THREE.MathUtils.degToRad(cam.fov) / 2) * pxFactor;
    }
    worldSize = Math.min(Math.max(worldSize, 0.05), 1000);
    if (Math.abs(child.scale.x - worldSize) < worldSize * 0.01) continue;
    child.scale.setScalar(worldSize);
    const a = child.userData.__anchor;
    const d = child.userData.__dir;
    if (a && d) child.position.copy(a).addScaledVector(d, worldSize * 0.9);
  }
}

let viewerRenderLoopId = null;
const _loopCamPos = new THREE.Vector3();
const _loopCamQuat = new THREE.Quaternion();
let _loopHasPrev = false;
/**
 * Runs the viewer render loop and updates controls, labels, gizmos, and fragments.
 */
function startViewerRenderLoop() {
  if (viewerRenderLoopId != null) return;
  const tick = () => {
    viewerRenderLoopId = requestAnimationFrame(tick);
    if (viewerSection?.classList?.contains("hidden")) return;

    const cam = world?.camera?.three;
    if (!cam) return;

    // Only re-render when the camera actually moved or the gizmo is animating.
    // The previous version called world.renderer.update() every frame (~60fps),
    // which re-fired the camera-controls 'update' listener → updateFragments
    // every frame. With a clip plane active that recomputes section geometry
    // continuously, even at rest — the source of the perf drop. Camera motion
    // is already handled by the controls 'update' event, so here we only need
    // to keep the gizmo overlay live, and only when something changed.
    const moved =
      !_loopHasPrev ||
      _loopCamPos.distanceToSquared(cam.position) > 1e-9 ||
      _loopCamQuat.angleTo(cam.quaternion) > 1e-5;
    const gizmoBusy = !!viewCubeGizmo?.animating;

    if (!moved && !gizmoBusy) return; // idle → do nothing (no churn)

    _loopCamPos.copy(cam.position);
    _loopCamQuat.copy(cam.quaternion);
    _loopHasPrev = true;

    // Sync the cube to the camera's current orientation whenever either moved.
    if (viewCubeGizmo) {
      // Keep the cube's pivot locked to the live orbit target so axis snaps stay
      // axis-aligned. Skip during the cube's own animation — the target isn't
      // changing then, only the camera position the gizmo is driving.
      if (moved && !gizmoBusy)
        world?.camera?.controls?.getTarget?.(viewCubeGizmo.target);
      viewCubeGizmo.update();
    }
    updateHorizonBackgroundPlane();
    if (state.projectGridsGroup?.visible) updateGridLabelScales();
    if (world?.renderer?.update) {
      // Opt-in profiler: set window.__viewerPerf = true in the console to log
      // per-frame render cost. Use it while orbiting with a section active vs
      // not, to confirm whether the section slowdown is render-bound (GPU clip
      // + postproduction) or fragment-update bound.
      if (window.__viewerPerf) {
        const t0 = performance.now();
        world.renderer.update();
        const dt = performance.now() - t0;
        window.__viewerPerfLast = dt;
        if (dt > (window.__viewerPerfThreshold ?? 8)) {
          console.log(
            `[perf] render ${dt.toFixed(1)}ms` +
            (state.sectionPlane ? " section=on" : "") +
            (state.classifierColoredExpressIDs.size ? " classifierColor=on" : ""),
          );
        }
      } else {
        world.renderer.update();
      }
    }
  };
  viewerRenderLoopId = requestAnimationFrame(tick);
}

/**
 * Adds pointer/wheel behavior that improves orbit target handling and camera interaction.
 */
function setupEnhancedCameraNavigation() {
  if (enhancedCameraNavigationWired) return;
  const canvas = world?.renderer?.three?.domElement;
  if (!canvas) return;

  // Raycast-based orbit (ported from thatopen-enhanced-camera-controls):
  // On pointerdown we capture the 3D point under the cursor via the engine
  // raycaster (no args → it uses its tracked cursor, reliable on Fragments).
  // We apply setOrbitPoint on the FIRST drag movement past a small threshold,
  // exactly once per drag — so a click+drag immediately orbits around the
  // clicked surface, with no prior click needed and no interference on taps.
  const DRAG_THRESHOLD = 10; // px
  let orbitDownPos = { x: 0, y: 0 };
  let orbitHasSet = false;
  let orbitPoint = null;

  canvas.addEventListener(
    "wheel",
    (e) => {
      if (!state.enhancedNav) return;
      updateAutoOrbitPointFromClient(e.clientX, e.clientY, { force: true });
    },
    { capture: true, passive: true },
  );

  const preventMiddleMouseBrowserAction = (e) => {
    if (e.button !== 1) return;
    // Prevent browser auto-scroll / aux-click behavior so the wheel button can
    // be used as a clean camera pan gesture inside the canvas.
    e.preventDefault();
  };
  canvas.addEventListener("mousedown", preventMiddleMouseBrowserAction, {
    capture: true,
  });
  canvas.addEventListener("auxclick", preventMiddleMouseBrowserAction, {
    capture: true,
  });

  canvas.addEventListener(
    "pointerdown",
    (e) => {
      if (!state.enhancedNav || (isTabletMode() && e.pointerType !== "mouse")) return;
      if (e.pointerType === "mouse" && e.button !== 0) return; // left/touch only
      if (
        state.sectionDragActive ||
        state.sectionMode ||
        state.measureMode ||
        state.autoDimensionMode ||
        state.axisMeasureMode ||
        state.areaMode
      )
        return;
      orbitDownPos = { x: e.clientX, y: e.clientY };
      orbitHasSet = false;
      orbitPoint = null;
      // Use the SAME raycast chain that works on pointerup (fragments.raycast et
      // al.) — obcCaster.castRay() alone misses Fragments geometry. Resolve the
      // hit, then immediately set the orbit pivot and draw the gizmo so the very
      // first click+drag orbits around the clicked surface.
      raycastPointAtPointer(e)
        .then((hit) => {
          if (!hit?.point) return;
          orbitPoint = hit.point;
          orbitHasSet = true;
          setAutoOrbitPoint(orbitPoint);
          showClickGizmo(orbitPoint, hit.normal);
        })
        .catch((err) => console.warn("[Orbit] raycast failed:", err));
    },
    { capture: true },
  );

  canvas.addEventListener(
    "pointermove",
    (e) => {
      // Fallback: if the down-raycast resolved late, still set on first drag.
      if (!state.enhancedNav) return;
      if (orbitHasSet || !orbitPoint) return;
      if (e.buttons !== 1) return;
      const dx = e.clientX - orbitDownPos.x;
      const dy = e.clientY - orbitDownPos.y;

      if (Math.hypot(dx, dy) > DRAG_THRESHOLD) {
        orbitHasSet = true;
        setAutoOrbitPoint(orbitPoint);
      }
    },
    { passive: true },
  );

  enhancedCameraNavigationWired = true;
}

/**
 * Toggles raycast orbit-pivot navigation. Off = default orbit behaviour.
 */
// ------------------------------------------------------------
// First-person walk (toolbar person-standing). OBC's FirstPerson navigation
// gives mouse-look; WASD is ours: a rAF loop driving controls.forward /
// truck / elevate, speed scaled to the federation so walking pace fits a
// room and a site alike. Loop only runs while the mode is active.
// ------------------------------------------------------------
const FP_KEYS = new Set(["w", "a", "s", "d", "q", "e"]);
const fpPressed = new Set();
let fpRafId = null;
let fpLastT = 0;
let fpPrevProjection = null;

function fpBaseSpeed() {
  let diag = 40;
  try {
    const box = getModelBox();
    if (box && !box.isEmpty()) diag = box.getSize(new THREE.Vector3()).length();
  } catch { /* no model — default pace */ }
  // ~1.6% of the diagonal per second, clamped to human-plausible speeds
  return Math.min(30, Math.max(2, diag * 0.016)) * 4;
}

function fpStep(t) {
  fpRafId = null;
  if (!state.firstPerson) return;
  const dt = Math.min(0.1, (t - fpLastT) / 1000 || 0);
  fpLastT = t;
  const controls = world?.camera?.controls;
  if (controls && fpPressed.size) {
    const boost = fpPressed.has("shift") ? 3 : 1;
    const d = fpBaseSpeed() * boost * dt;
    let fwd = 0, side = 0, up = 0;
    if (fpPressed.has("w")) fwd += d;
    if (fpPressed.has("s")) fwd -= d;
    if (fpPressed.has("d")) side += d;
    if (fpPressed.has("a")) side -= d;
    if (fpPressed.has("e")) up += d;
    if (fpPressed.has("q")) up -= d;
    try {
      if (fwd) controls.forward(fwd, false);
      if (side) controls.truck(side, 0, false);
      if (up) controls.elevate(up, false);
    } catch { /* controls swapped mid-frame */ }
  }
  fpRafId = window.requestAnimationFrame(fpStep);
}

function fpOnKeyDown(e) {
  if (!state.firstPerson) return;
  const k = e.key.toLowerCase();
  if (k === "escape") { setFirstPerson(false); return; }
  if (e.target && /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return;
  if (k === "shift") { fpPressed.add("shift"); return; }
  if (!FP_KEYS.has(k)) return;
  e.preventDefault();
  fpPressed.add(k);
}

function fpOnKeyUp(e) {
  const k = e.key.toLowerCase();
  if (k === "shift") fpPressed.delete("shift");
  else fpPressed.delete(k);
}

function setFirstPerson(on) {
  const cam = world?.camera;
  if (!cam || typeof cam.set !== "function") {
    setViewerStatus(uiText("vwFirstPersonModeUnavailable", "First-person mode unavailable in this build."));
    return false;
  }
  const next = !!on;
  if (next === state.firstPerson) return state.firstPerson;
  state.firstPerson = next;
  try {
    if (next) {
      // walking needs perspective; remember what to restore on exit
      fpPrevProjection = cam.projection?.current || null;
      if (fpPrevProjection === "Orthographic") cam.projection.set("Perspective");
      cam.set("FirstPerson");
      window.addEventListener("keydown", fpOnKeyDown, true);
      window.addEventListener("keyup", fpOnKeyUp, true);
      fpLastT = 0;
      fpRafId = window.requestAnimationFrame(fpStep);
      setViewerStatus(uiText("vwFirstPersonWasdMove", "First-person: WASD move, Q/E down/up, Shift run, drag to look, Esc to exit."));
    } else {
      cam.set("Orbit");
      if (fpPrevProjection === "Orthographic") cam.projection.set("Orthographic");
      fpPrevProjection = null;
      window.removeEventListener("keydown", fpOnKeyDown, true);
      window.removeEventListener("keyup", fpOnKeyUp, true);
      fpPressed.clear();
      if (fpRafId) { window.cancelAnimationFrame(fpRafId); fpRafId = null; }
      setViewerStatus(uiText("vwOrbitNavigationRestored", "Orbit navigation restored."));
    }
    world?.renderer?.postproduction?.updateCamera?.();
    const btn = document.getElementById("v3d-btn-walk");
    if (btn) {
      if (next) btn.setAttribute("active", "");
      else btn.removeAttribute("active");
    }
    if (world?.renderer?.update) world.renderer.update();
  } catch (err) {
    console.warn("[Camera] First-person switch failed:", err?.message);
  }
  return state.firstPerson;
}
window.setFirstPerson = setFirstPerson;

function toggleEnhancedNavigation(btn) {
  state.enhancedNav = !state.enhancedNav;
  try { localStorage.setItem(ENHANCED_NAV_KEY, state.enhancedNav ? "1" : "0"); } catch { /* private mode */ }
  if (!state.enhancedNav) clearClickGizmo();
  if (btn) {
    if (state.enhancedNav) btn.setAttribute("active", "");
    else btn.removeAttribute("active");
  }
  setViewerStatus(
    state.enhancedNav
      ? uiText("vwEnhancedNavigationOnOrbit", "Enhanced navigation on: orbit around clicked point.")
      : uiText("vwEnhancedNavigationOffDefault", "Enhanced navigation off: default orbit."),
  );
}

// Returns { point, normal } under the pointer using the proven raycast order
// (fragments-native first), or null. Mirrors handlePick's hit logic but only
// computes the point — no selection side effects.
/**
 * Finds the world-space point and normal under a pointer event without changing selection.
 */
async function raycastPointAtPointer(e) {
  if (!state.modelRoot) return null;
  const canvas = world?.renderer?.three?.domElement;
  const camera = world?.camera?.three;
  if (!canvas || !camera) return null;

  const screenPoint = pointerToScreenPoint(e);
  const ndc = pointerToNDC(e, canvas);
  const accept = (r) => r?.point?.isVector3 && !isPointClipped(r.point);
  const toHit = (r) => ({
    point: r.point.clone(),
    normal: r.normal?.isVector3 ? r.normal.clone().normalize() : undefined,
  });

  if (state.currentModel && typeof state.currentModel.raycast === "function") {
    const r = await state.currentModel.raycast({
      camera,
      mouse: screenPoint,
      dom: canvas,
    });
    if (accept(r)) return toHit(r);
  }
  if (fragments?.initialized && typeof fragments.raycast === "function") {
    const r = await fragments.raycast({
      camera,
      mouse: screenPoint,
      dom: canvas,
    });
    if (accept(r)) return toHit(r);
  }
  const obc = await castWithObcRaycaster(ndc);
  if (accept(obc)) return toHit(obc);

  // Manual THREE fallback.
  const ray = new THREE.Raycaster();
  ray.setFromCamera(ndc, camera);
  const hits = ray.intersectObject(state.modelRoot, true);
  for (const hit of hits) {
    if (!hit?.point?.isVector3 || isPointClipped(hit.point)) continue;
    if (!isObjectVisibleInTree(hit.object)) continue;
    return { point: hit.point.clone(), normal: getHitWorldNormal(hit) };
  }
  return null;
}

/**
 * Updates the orbit target from screen coordinates when enough context is available.
 */
function updateAutoOrbitPointFromClient(
  clientX,
  clientY,
  { force = false } = {},
) {
  if (!state.modelRoot || state.sectionDragActive) return false;
  const now = performance.now();
  if (!force && now - lastAutoOrbitRaycastAt < 120) return false;
  lastAutoOrbitRaycastAt = now;

  const point = getAutoOrbitHitPoint(clientX, clientY);
  if (!point) return false;
  return setAutoOrbitPoint(point);
}

/**
 * Performs a manual raycast from client coordinates to find a visible orbit target.
 */
function getAutoOrbitHitPoint(clientX, clientY) {
  const canvas = world?.renderer?.three?.domElement;
  const camera = world?.camera?.three;
  if (!canvas || !camera || !state.modelRoot) return null;

  const rect = canvas.getBoundingClientRect();
  if (
    clientX < rect.left ||
    clientX > rect.right ||
    clientY < rect.top ||
    clientY > rect.bottom
  ) {
    return null;
  }

  autoOrbitPointer.set(
    ((clientX - rect.left) / rect.width) * 2 - 1,
    -((clientY - rect.top) / rect.height) * 2 + 1,
  );
  autoOrbitRaycaster.setFromCamera(autoOrbitPointer, camera);

  const hits = autoOrbitRaycaster.intersectObject(state.modelRoot, true);
  for (const hit of hits) {
    if (!isObjectVisibleInTree(hit.object)) continue;
    if (isPointClipped(hit.point)) continue;
    const id = getExpressIDFromHit(hit);
    if (id != null && !isExpressIDSelectable(id)) continue;
    return autoOrbitHitPoint.copy(hit.point);
  }
  return null;
}

/**
 * Checks whether an object and its ancestors are visible before using it for interaction.
 */
function isObjectVisibleInTree(object) {
  let current = object;
  while (current) {
    if (current.visible === false) return false;
    if (current === state.modelRoot) return true;
    current = current.parent;
  }
  return true;
}

/**
 * Moves the camera orbit target and visual click gizmo to a new world-space point.
 */
function setAutoOrbitPoint(point) {
  const controls = world?.camera?.controls;
  if (!point?.isVector3 || typeof controls?.setOrbitPoint !== "function")
    return false;
  if (autoOrbitLastPoint.distanceToSquared(point) < 1e-6) return false;
  // Close-up guard: if the picked point is nearer to the camera than the
  // controls' minDistance, setting it as the orbit target makes camera-controls
  // enforce that minimum and dolly the camera backwards — the unwanted
  // reposition. minDistance defaults to ~0, so also use a small near-plane-based
  // floor as the practical lower bound. Skip the update in that case; the camera
  // stays put and the existing pivot remains usable.
  const camera = world?.camera?.three;
  if (camera) {
    const ctrlMin =
      typeof controls.minDistance === "number" &&
        Number.isFinite(controls.minDistance)
        ? controls.minDistance
        : 0;
    const nearFloor = Number.isFinite(camera.near) ? camera.near * 4 : 0;
    const minDist = Math.max(ctrlMin, nearFloor);
    if (minDist > 0 && camera.position.distanceTo(point) < minDist)
      return false;
  }
  controls.setOrbitPoint(point.x, point.y, point.z);
  autoOrbitLastPoint.copy(point);
  if (viewCubeGizmo) viewCubeGizmo.target.copy(point);
  return true;
}

/**
 * Stops any active camera movement so subsequent scripted motions start cleanly.
 */
function stopCameraMotion() {
  const controls = world?.camera?.controls;
  if (typeof controls?.cancel === "function") controls.cancel();
}

/**
 * Restores the camera to the initial model view, optionally with a smooth transition.
 */
function resetCameraToInitial(smooth = false) {
  const controls = world?.camera?.controls;
  if (!controls) return;

  const box = getModelBox();

  // No model yet (engine boot) → fall back to the absolute origin-based iso.
  if (!box || box.isEmpty()) {
    const eye = INITIAL_CAMERA.eye;
    const target = INITIAL_CAMERA.target;
    const go = () =>
      controls.setLookAt(eye.x, eye.y, eye.z, target.x, target.y, target.z, smooth);
    if (smooth) withSmoothCamera(go);
    else {
      go();
      stopCameraMotion();
      updateFragments(true);
    }
    return;
  }

  // Model present — and it may sit far from the origin (survey / coordination
  // point). The old reset flew to INITIAL_CAMERA's fixed origin-target, leaving
  // a georeferenced model off-screen. Instead: frame the model's bounding box,
  // viewed from the default isometric DIRECTION (never the origin POINT).
  const sphere = box.getBoundingSphere(new THREE.Sphere());
  const center = sphere.center;
  let dir = new THREE.Vector3().subVectors(
    INITIAL_CAMERA.eye,
    INITIAL_CAMERA.target,
  );
  if (dir.lengthSq() < 1e-9) dir.set(1, 1, 1);
  dir.normalize();

  // Solve the exact fitted pose without a visible jump: orient to the iso
  // direction around the model, let camera-controls compute the fit distance
  // (works for both perspective and orthographic), capture that pose, revert to
  // the live pose, then animate to the captured pose in a single smooth move.
  const savedEye = controls.getPosition(new THREE.Vector3());
  const savedTarget = controls.getTarget(new THREE.Vector3());

  const rough = (sphere.radius || 1) * 3;
  const tmpEye = center.clone().addScaledVector(dir, rough);
  controls.setLookAt(
    tmpEye.x, tmpEye.y, tmpEye.z,
    center.x, center.y, center.z,
    false,
  );
  controls.fitToSphere(sphere, false);
  const fitEye = controls.getPosition(new THREE.Vector3());
  const fitTarget = controls.getTarget(new THREE.Vector3());

  controls.setLookAt(
    savedEye.x, savedEye.y, savedEye.z,
    savedTarget.x, savedTarget.y, savedTarget.z,
    false,
  );

  const go = () =>
    controls.setLookAt(
      fitEye.x, fitEye.y, fitEye.z,
      fitTarget.x, fitTarget.y, fitTarget.z,
      smooth,
    );
  if (smooth) withSmoothCamera(go);
  else {
    go();
    stopCameraMotion();
    updateFragments(true);
  }
}

// Global smoothTime is 0 (so orbit/drag feel instant). For button-triggered
// view changes we briefly raise it so camera-controls eases the transition,
// then restore it once the animation settles. Relies on the viewer render
// loop calling controls.update() each frame to advance the animation.
const BUTTON_TRANSITION_SMOOTH_TIME = 0.4;
let smoothRestoreTimer = null;
/**
 * Temporarily enables smooth camera animation for scripted view changes.
 */
function withSmoothCamera(applyMotion) {
  const controls = world?.camera?.controls;
  if (!controls) return;
  if ("smoothTime" in controls)
    controls.smoothTime = BUTTON_TRANSITION_SMOOTH_TIME;
  // Don't cancel motion here — that would kill the transition we're starting.
  applyMotion();
  if (smoothRestoreTimer) window.clearTimeout(smoothRestoreTimer);
  smoothRestoreTimer = window.setTimeout(
    () => {
      smoothRestoreTimer = null;
      if ("smoothTime" in controls) controls.smoothTime = 0;
    },
    BUTTON_TRANSITION_SMOOTH_TIME * 1000 + 250,
  );
}

// Resolve the whole-model bbox. Fragments uses GPU-instanced meshes whose
// per-instance transforms live in attributes, not in the scene-graph matrices,
// so THREE.Box3.setFromObject(root) misses the real extents (often returns an
// empty or tiny box around the origin). The fragments model exposes the
// authoritative bbox on `.box`; fall back to setFromObject only for non-fragment
// objects (e.g. an arbitrary Object3D passed in by a caller).
// ============================================================
// FAR-AWAY MODELS (misplaced coordinates)
// ------------------------------------------------------------
// A model with wrong coordinates (often kilometres off: a missing or extra
// georeference) stretched every "whole federation" box: the camera fit,
// the section box, sun / shadows and the ground grid. Models are grouped
// by box distance (single linkage, gap <= limit); the group of the main
// (active) model is the reference, unless another group holds MORE models
// (then the main model is the misplaced one). Limit: the larger of 500 m
// and twice the main model's box diagonal. Models outside the reference
// group are "far": left out of those boxes, flagged in the viewer and in
// Settings > Models, one click to Model position.
// ============================================================
const FAR_MIN_GAP = 500; // m

function boxGap(a, b) {
  const dx = Math.max(0, a.min.x - b.max.x, b.min.x - a.max.x);
  const dy = Math.max(0, a.min.y - b.max.y, b.min.y - a.max.y);
  const dz = Math.max(0, a.min.z - b.max.z, b.min.z - a.max.z);
  return Math.hypot(dx, dy, dz);
}

/**
 * Pure: items [{ id, box:{min,max} }], mainId -> { near:Set, far:Map(id -> gap m), limit, mainFar }.
 */
function classifyFarModels(items, mainId, minGap = FAR_MIN_GAP) {
  const res = { near: new Set(items.map((i) => i.id)), far: new Map(), limit: 0, mainFar: false };
  if (items.length < 2) return res;
  const mi = Math.max(0, items.findIndex((i) => i.id === mainId));
  const mb = items[mi].box;
  const diag = Math.hypot(mb.max.x - mb.min.x, mb.max.y - mb.min.y, mb.max.z - mb.min.z);
  const limit = Math.max(minGap, 2 * diag);
  res.limit = limit;
  const parent = items.map((_, i) => i);
  const find = (i) => { while (parent[i] !== i) i = parent[i] = parent[parent[i]]; return i; };
  for (let i = 0; i < items.length; i++)
    for (let j = i + 1; j < items.length; j++)
      if (boxGap(items[i].box, items[j].box) <= limit) parent[find(i)] = find(j);
  const size = new Map();
  items.forEach((_, i) => size.set(find(i), (size.get(find(i)) || 0) + 1));
  let ref = find(mi);
  for (const [root, n] of size) if (n > size.get(ref)) ref = root; // strictly more models
  res.mainFar = ref !== find(mi);
  res.near = new Set(items.filter((_, i) => find(i) === ref).map((i) => i.id));
  const nearItems = items.filter((i) => res.near.has(i.id));
  for (const it of items) {
    if (res.near.has(it.id)) continue;
    let g = Infinity;
    for (const n of nearItems) g = Math.min(g, boxGap(it.box, n.box));
    res.far.set(it.id, g);
  }
  return res;
}

// scene box of one registered model (fragments' own box first)
function recSceneBox(rec) {
  if (rec?.model?.box?.isBox3 && !rec.model.box.isEmpty()) return toSceneBox(rec.model.box, rec.root);
  if (rec?.root?.isObject3D) {
    const bb = new THREE.Box3().setFromObject(rec.root);
    if (!bb.isEmpty()) return bb;
  }
  return null;
}

// far-away state of the visible models, computed fresh (a few boxes)
function getFarState() {
  const items = [];
  let mainId = null;
  for (const [id, r] of state.models) {
    if (!r.visible) continue;
    const box = recSceneBox(r);
    if (!box) continue;
    items.push({ id, box });
    if (r.model && r.model === state.currentModel) mainId = id;
  }
  return classifyFarModels(items, mainId);
}

function fmtDistance(m) {
  return m >= 1000 ? (m / 1000).toFixed(1) + " km" : Math.round(m) + " m";
}

// ---- notice in the viewer (one row per far model, dismissible) ----
let _farSig = "";
let _farDismissedSig = "";
function farModelsSig(st) {
  return [...st.far.entries()].map(([id, g]) => id + ":" + Math.round(g)).sort().join("|");
}
function updateFarModels() {
  let st;
  try { st = getFarState(); } catch (err) { console.warn("[Models] far check failed", err); return; }
  const sig = farModelsSig(st);
  if (sig !== _farSig) {
    _farSig = sig;
    if (st.far.size) {
      const names = [...st.far].map(([id, g]) => (state.models.get(id)?.fileName || id) + " (" + fmtDistance(g) + ")");
      console.warn("[Models] far from the other models (limit " + fmtDistance(st.limit) + "): " + names.join(", "));
    }
  }
  window.dispatchEvent(new CustomEvent("coo-far-models", { detail: { far: [...st.far.keys()] } }));
  refreshFarFixes(st);
  renderFarNotice(st);
}
// ------------------------------------------------------------
// Suggested exact fixes for far-away models. Candidates come from known
// causes, never from a guess: the file's IfcMapConversion, the project
// offset (model not shifted like the others), the elevation difference of
// storeys with the same name, a length-unit factor. Every candidate pose
// is tried ON PAPER (the model's box moved by it) and offered only if the
// model then lands on the main group. Pure part below (no THREE): boxes
// {min:{x,y,z},max:{x,y,z}} in scene axes (Y up), poses in IFC terms.
// ------------------------------------------------------------
const UNIT_FACTORS = [1000, 100, 10, 0.1, 0.01, 0.001, 0.3048, 1 / 0.3048, 0.0254, 1 / 0.0254];
// data box -> scene box under pose (IFC terms) and the parent matrix
// (column-major 16, or null), minus the scene offset when given
function farPoseBox(dataBox, pose, parent, sceneOff) {
  const s = +pose.scale > 0 ? +pose.scale : 1;
  const a = ((+pose.rot || 0) * Math.PI) / 180, c = Math.cos(a), sn = Math.sin(a);
  const tx = +pose.x || 0, ty = +pose.z || 0, tz = -(+pose.y || 0); // IFC -> scene
  const out = { min: { x: Infinity, y: Infinity, z: Infinity }, max: { x: -Infinity, y: -Infinity, z: -Infinity } };
  for (const X of [dataBox.min.x, dataBox.max.x]) for (const Y of [dataBox.min.y, dataBox.max.y]) for (const Z of [dataBox.min.z, dataBox.max.z]) {
    // object: T * Ry * S (three.js order), rotation about scene Y
    let x = X * s, y = Y * s, z = Z * s;
    let px = c * x + sn * z + tx, py = y + ty, pz = -sn * x + c * z + tz;
    if (parent) {
      const m = parent;
      const qx = m[0] * px + m[4] * py + m[8] * pz + m[12];
      const qy = m[1] * px + m[5] * py + m[9] * pz + m[13];
      const qz = m[2] * px + m[6] * py + m[10] * pz + m[14];
      px = qx; py = qy; pz = qz;
    }
    if (sceneOff) { px -= sceneOff.x; py -= sceneOff.y; pz -= sceneOff.z; }
    if (px < out.min.x) out.min.x = px; if (px > out.max.x) out.max.x = px;
    if (py < out.min.y) out.min.y = py; if (py > out.max.y) out.max.y = py;
    if (pz < out.min.z) out.min.z = pz; if (pz > out.max.z) out.max.z = pz;
  }
  return out;
}
// how well box b lands on the group box g: plan overlap over the smaller
// footprint (scene X/Z) and height overlap over the smaller height
function farLandingScore(b, g) {
  const ox = Math.min(b.max.x, g.max.x) - Math.max(b.min.x, g.min.x);
  const oz = Math.min(b.max.z, g.max.z) - Math.max(b.min.z, g.min.z);
  const oy = Math.min(b.max.y, g.max.y) - Math.max(b.min.y, g.min.y);
  if (ox <= 0 || oz <= 0 || oy <= -0.5) return 0;
  const aB = (b.max.x - b.min.x) * (b.max.z - b.min.z), aG = (g.max.x - g.min.x) * (g.max.z - g.min.z);
  const plan = (ox * oz) / Math.max(1e-9, Math.min(aB, aG));
  const hB = b.max.y - b.min.y, hG = g.max.y - g.min.y;
  const height = Math.max(0, oy) / Math.max(1e-9, Math.min(hB, hG));
  if (plan < 0.3 || height < 0.3) return 0;
  return plan + height;
}
/**
 * Best exact fix for one far model, or null.
 * ctx: { dataBox, parent, sceneOff, groupBox, mainBox,
 *        offset:{x,y,z} (IFC metres) | null,
 *        map: [{ pose, why }] (from IfcMapConversion), storeyDz: [m] }
 * -> { pose, kinds:[...], score }
 */
function farFixSearch(ctx) {
  const diag = (b) => Math.hypot(b.max.x - b.min.x, b.max.y - b.min.y, b.max.z - b.min.z);
  const ratio = diag(ctx.dataBox) / Math.max(1e-9, diag(ctx.mainBox));
  const scales = [{ s: 1, kind: null }];
  for (const f of UNIT_FACTORS) {
    const r = ratio * f;
    if (r > 0.2 && r < 5 && !(ratio > 0.2 && ratio < 5)) scales.push({ s: f, kind: "scale" });
  }
  const shifts = [{ t: { x: 0, y: 0, z: 0 }, kind: null }];
  const O = ctx.offset;
  if (O && (O.x || O.y || O.z)) {
    for (const sg of [-1, 1]) {
      shifts.push({ t: { x: sg * O.x, y: sg * O.y, z: sg * O.z }, kind: "offset" });
      if (O.z) shifts.push({ t: { x: sg * O.x, y: sg * O.y, z: 0 }, kind: "offset" });
      if (O.z) shifts.push({ t: { x: 0, y: 0, z: sg * O.z }, kind: "elev" });
    }
  }
  for (const dz of ctx.storeyDz || []) if (Math.abs(dz) > 1e-6) shifts.push({ t: { x: 0, y: 0, z: dz }, kind: "storey" });
  const cands = [];
  for (const sc of scales) for (const sh of shifts) {
    const kinds = [sc.kind, sh.kind].filter(Boolean);
    if (!kinds.length) continue;
    cands.push({ pose: { x: sh.t.x, y: sh.t.y, z: sh.t.z, rot: 0, scale: sc.s }, kinds });
  }
  for (const m of ctx.map || []) cands.push({ pose: m.pose, kinds: ["map"] });
  let best = null;
  for (const c of cands) {
    const box = farPoseBox(ctx.dataBox, c.pose, ctx.parent, ctx.sceneOff);
    // after the fix the model must be about building-sized next to the
    // main model (a disciplines' models differ, not by 1000x)
    const r = diag(box) / Math.max(1e-9, diag(ctx.mainBox));
    if (!(r > 0.2 && r < 5)) continue;
    const score = farLandingScore(box, ctx.groupBox);
    if (!score) continue;
    const better = !best || score > best.score + 0.02 || (Math.abs(score - best.score) <= 0.02 && c.kinds.length < best.kinds.length);
    if (better) best = { ...c, score };
  }
  return best;
}
// IfcMapConversion (+ projected CRS map unit, file length unit) from the
// head of an IFC file. -> [{ pose, why }] candidate poses (IFC metres),
// with and without the unit correction of the Scale attribute.
function parseMapConversion(text, offset) {
  const m = /IFCMAPCONVERSION\s*\(([^;]*)\)\s*;/i.exec(text);
  if (!m) return [];
  const args = m[1].split(",").map((s) => s.trim());
  const num = (v, d) => { const n = parseFloat(v); return Number.isFinite(n) ? n : d; };
  const E = num(args[2], 0), N = num(args[3], 0), H = num(args[4], 0);
  const ax = num(args[5], 1), ay = num(args[6], 0), sc = num(args[7], 1);
  const unitFactor = (prefix) => ({ MILLI: 0.001, CENTI: 0.01, DECI: 0.1 }[String(prefix || "").replace(/\./g, "").toUpperCase()] || 1);
  const lu = /IFCSIUNIT\s*\(\s*\*\s*,\s*\.LENGTHUNIT\.\s*,\s*(\$|\.[A-Z]+\.)\s*,\s*\.METRE\.\s*\)/i.exec(text);
  const fileU = lu ? unitFactor(lu[1]) : 1;
  let mapU = 1;
  const crs = /IFCPROJECTEDCRS\s*\(([^;]*)\)\s*;/i.exec(text);
  if (crs) {
    const last = crs[1].split(",").pop().trim();
    const ref = /^#(\d+)$/.exec(last);
    if (ref) {
      const u = new RegExp("#" + ref[1] + "\\s*=\\s*IFCSIUNIT\\s*\\([^,]*,[^,]*,\\s*(\\$|\\.[A-Z]+\\.)", "i").exec(text);
      if (u) mapU = unitFactor(u[1]);
    }
  }
  const rot = (Math.atan2(ay, ax) * 180) / Math.PI;
  const O = offset || { x: 0, y: 0, z: 0 };
  const pos = { x: E * mapU - O.x, y: N * mapU - O.y, z: H * mapU - O.z };
  const out = [];
  const seen = new Set();
  for (const s of [(sc * mapU) / fileU, sc, 1]) {
    const k = s.toFixed(9);
    if (!(s > 0) || seen.has(k)) continue;
    seen.add(k);
    out.push({ pose: { ...pos, rot, scale: s } });
  }
  return out;
}

// ---- per far model: suggested exact fix (async: file head, storeys) ----
const _farFix = new Map(); // id -> { key, fix|null, busy }
const _storeyCache = new WeakMap(); // model -> Promise<Map(name -> elevation, file units)>
function storeyElevations(model) {
  if (!model) return Promise.resolve(new Map());
  if (!_storeyCache.has(model)) {
    _storeyCache.set(model, (async () => {
      const out = new Map();
      try {
        const cats = await model.getItemsOfCategories([/^IFCBUILDINGSTOREY$/i]);
        const ids = Object.values(cats || {}).flatMap((v) => (Array.isArray(v) ? v : [...(v || [])])).map(Number);
        if (!ids.length) return out;
        const data = await model.getItemsData(ids, { attributesDefault: true });
        for (const it of data || []) {
          const name = String(classifierValueToLabel(it?.Name) || "").trim().toLowerCase();
          const raw = it?.Elevation;
          const elev = Number(raw?.value ?? raw);
          if (name && Number.isFinite(elev) && !out.has(name)) out.set(name, elev);
        }
      } catch (err) { /* no storeys: no elevation candidate */ }
      return out;
    })());
  }
  return _storeyCache.get(model);
}
// same-name storeys: one consistent elevation difference (raw units), as
// candidate shifts in metres for the usual units (the box test picks)
async function farStoreyDz(mainModel, farModel) {
  const [a, b] = await Promise.all([storeyElevations(mainModel), storeyElevations(farModel)]);
  const diffs = [];
  for (const [n, e] of a) if (b.has(n)) diffs.push(e - b.get(n));
  if (diffs.length < 2) return [];
  diffs.sort((x, y) => x - y);
  const med = diffs[diffs.length >> 1];
  if (diffs.some((d) => Math.abs(d - med) > Math.abs(med) * 0.001 + 1e-3)) return [];
  return [med, med * 0.001, med * 0.01];
}
function farFixKey(id, st) {
  const rec = state.models.get(id);
  const g = getModelBox();
  return id + "|" + JSON.stringify(rec?.pose || {}) + "|" + (g ? [g.min.x, g.min.y, g.min.z, g.max.x].map((v) => Math.round(v)).join(",") : "");
}
async function computeFarFix(id) {
  const rec = state.models.get(id);
  if (!rec?.model) return null;
  const o = rec.model.object;
  o.updateMatrixWorld(true);
  // data-space box: fragments' own (no object transform), else the world box taken back
  let dataBox = rec.model._bbox?.isBox3 && !rec.model._bbox.isEmpty() ? rec.model._bbox.clone() : null;
  if (!dataBox && rec.model.box?.isBox3) dataBox = rec.model.box.clone().applyMatrix4(o.matrixWorld.clone().invert());
  const groupBox = getModelBox();
  if (!dataBox || !groupBox) return null;
  let mainRec = null;
  for (const r of state.models.values()) if (r.model === state.currentModel) mainRec = r;
  const mainBox = (mainRec && mainRec !== rec && recSceneBox(mainRec)) || groupBox;
  const offset = state.projectOffset ? { x: state.projectOffset.x, y: state.projectOffset.y, z: state.projectOffset.z } : null;
  let map = [];
  if (rec.file && /\.ifc$/i.test(rec.fileName || "")) {
    try { map = parseMapConversion(await rec.file.slice(0, 4 * 1024 * 1024).text(), offset); }
    catch (err) { map = []; }
  }
  let storeyDz = [];
  try { if (mainRec && mainRec !== rec) storeyDz = await farStoreyDz(mainRec.model, rec.model); } catch (err) { storeyDz = []; }
  return farFixSearch({
    dataBox, groupBox, mainBox, offset, map, storeyDz,
    parent: o.parent ? [...o.parent.matrixWorld.elements] : null,
    sceneOff: state.projectOffset && rec.root?.userData?.__projOffsetApplied ? state.projectOffset : null,
  });
}
function farWhyText(fix) {
  const parts = [];
  for (const k of fix.kinds) {
    if (k === "map") parts.push(uiText("vwFarWhyMap", "exported in local coordinates: the file's map conversion places it"));
    else if (k === "offset") parts.push(uiText("vwFarWhyOffset", "not shifted like the other models: project offset"));
    else if (k === "elev") parts.push(uiText("vwFarWhyElev", "height shift by the project offset ({d})", { d: fmtDistance(Math.abs(fix.pose.z)) }));
    else if (k === "storey") parts.push(uiText("vwFarWhyStorey", "storey elevations differ by {d}", { d: (Math.round(fix.pose.z * 1000) / 1000) + " m" }));
    else if (k === "scale") parts.push(uiText("vwFarWhyScale", "length unit off, scale ×{f}", { f: +fix.pose.scale.toPrecision(6) }));
  }
  return parts.join(" + ");
}

let _farPreview = null; // { id, prev, pose, why } while a suggested fix is previewed
let _farShown = null; // id the camera flew to with "Show it"
let _farCamHooked = false;
function renderFarNotice(st) {
  const host = threeContainer;
  if (!host) return;
  let el = document.getElementById("far-models-notice");
  const sig = farModelsSig(st);
  const showFar = st.far.size && sig !== _farDismissedSig;
  if (!showFar && !_farPreview) { el?.remove(); return; }
  // a user camera move after "Show it" brings the button back
  if (!_farCamHooked && world?.camera?.controls?.addEventListener) {
    _farCamHooked = true;
    world.camera.controls.addEventListener("controlstart", () => {
      if (_farShown) { _farShown = null; renderFarNotice(getFarState()); }
    });
  }
  if (!el) {
    el = document.createElement("div");
    el.id = "far-models-notice";
    el.dataset.viewerTheme = "";
    el.className = "absolute top-12 left-1/2 -translate-x-1/2 z-[35] max-w-[92%] bg-amber-50 border border-amber-300 text-amber-900 text-xs rounded-md shadow-lg px-3 py-2 flex flex-col gap-1.5";
    host.appendChild(el);
    el.addEventListener("click", (e) => {
      const b = e.target.closest("[data-far-act]");
      if (!b) return;
      onFarAction(b.getAttribute("data-far-act"), b.getAttribute("data-far-id"), el);
    });
  }
  el.setAttribute("data-sig", sig);
  const btn = (act, id, label, strong) =>
    '<button type="button" data-far-act="' + act + '" data-far-id="' + escapeHtml(id || "") + '" class="shrink-0 px-2 py-0.5 rounded border ' +
    (strong ? "border-amber-500 bg-amber-500 text-white font-semibold hover:bg-amber-600" : "border-amber-400 bg-white font-semibold hover:bg-amber-100") +
    '">' + escapeHtml(label) + "</button>";
  let html = "";
  if (_farPreview) {
    const name = state.models.get(_farPreview.id)?.fileName || _farPreview.id;
    html += '<div class="flex items-center gap-2"><i data-lucide="eye" class="w-4 h-4 text-amber-600 shrink-0"></i>' +
      '<span class="flex-1 min-w-0">' + escapeHtml(uiText("vwFarPreviewing", "Preview of {name}: {why}.", { name, why: _farPreview.why })) + "</span>" +
      btn("apply", _farPreview.id, uiText("vwFarApply", "Apply"), true) + btn("undo", _farPreview.id, uiText("vwFarUndo", "Undo")) + "</div>";
  }
  if (showFar) {
    const rows = [...st.far.entries()].filter(([id]) => id !== _farPreview?.id).sort((a, b) => b[1] - a[1]);
    rows.slice(0, 4).forEach(([id, gap], i) => {
      const name = state.models.get(id)?.fileName || id;
      html += '<div class="flex items-center gap-2">' +
        '<i data-lucide="triangle-alert" class="w-4 h-4 text-amber-600 shrink-0"></i>' +
        '<span class="flex-1 min-w-0">' + escapeHtml(uiText("vwFarModel", "{name} is {d} away from the other models. Check its coordinates.", { name, d: fmtDistance(gap) })) + "</span>" +
        btn("fix", id, uiText("vwFarFix", "Fix position")) +
        (_farShown === id ? btn("back", id, uiText("vwFarBack", "Back to main")) : btn("show", id, uiText("vwFarShow", "Show it"))) +
        (i === 0 && !_farPreview ? '<button type="button" data-far-act="dismiss" class="shrink-0 w-5 h-5 flex items-center justify-center rounded hover:bg-amber-100" title="' + escapeHtml(uiText("vwFarDismiss", "Dismiss")) + '">×</button>' : '<span class="w-5 shrink-0"></span>') +
        "</div>";
      const f = _farFix.get(id);
      if (f?.fix) {
        html += '<div class="flex items-center gap-2 pl-6 text-amber-800">' +
          '<span class="flex-1 min-w-0">' + escapeHtml(uiText("vwFarSuggest", "Suggested fix: {why}.", { why: farWhyText(f.fix) })) + "</span>" +
          btn("preview", id, uiText("vwFarPreview", "Preview fix"), true) + '<span class="w-5 shrink-0"></span></div>';
      }
    });
    if (rows.length > 4) html += '<div class="text-[10px] text-amber-700 pl-6">+' + (rows.length - 4) + "</div>";
  }
  el.innerHTML = html;
  if (window.lucide?.createIcons) window.lucide.createIcons();
}
function onFarAction(act, id, el) {
  if (act === "dismiss") { _farDismissedSig = el.getAttribute("data-sig") || ""; renderFarNotice(getFarState()); return; }
  if (act === "fix") {
    if (window.__cooTogglePosition) window.__cooTogglePosition(id);
    else setViewerStatus(uiText("vwPositionPanelNotAvailable", "Position panel not available."));
    return;
  }
  if (act === "show") {
    const box = recSceneBox(state.models.get(id));
    if (box) { fitBoxPreserveOrientation(box); _farShown = id; }
  } else if (act === "back") {
    const box = getModelBox();
    if (box) fitBoxPreserveOrientation(box);
    _farShown = null;
  } else if (act === "preview") {
    const f = _farFix.get(id)?.fix;
    if (!f || !window.__cooPose) return;
    const prev = window.__cooPose.get(id);
    window.__cooPose.stage(id, f.pose);
    _farPreview = { id, prev, pose: f.pose, why: farWhyText(f) };
    _farShown = null;
    const box = getModelBox();
    if (box) fitBoxPreserveOrientation(box);
  } else if (act === "apply" && _farPreview?.id === id) {
    window.__cooPose?.set?.(id, _farPreview.pose); // persists to the project
    setViewerStatus(uiText("posHintSaved", "Position saved to the project."));
    _farPreview = null;
    _farFix.delete(id);
  } else if (act === "undo" && _farPreview?.id === id) {
    window.__cooPose?.stage?.(id, _farPreview.prev);
    _farPreview = null;
  }
  renderFarNotice(getFarState());
  scheduleFarModels(100);
}
// suggested fixes: computed once per far model and placement
function refreshFarFixes(st) {
  for (const id of st.far.keys()) {
    const key = farFixKey(id, st);
    const cur = _farFix.get(id);
    if (cur && cur.key === key) continue;
    const entry = { key, fix: null, busy: true };
    _farFix.set(id, entry);
    computeFarFix(id)
      .then((fix) => {
        if (_farFix.get(id) !== entry) return;
        entry.fix = fix;
        entry.busy = false;
        if (fix) console.info("[Models] suggested fix for " + (state.models.get(id)?.fileName || id) + ": " + farWhyText(fix), fix.pose);
        renderFarNotice(getFarState());
      })
      .catch((err) => { entry.busy = false; console.warn("[Models] fix search failed", err); });
  }
}

// recheck when models come, go, move or the main model changes
let _farTimer = null;
function scheduleFarModels(delay = 300) {
  clearTimeout(_farTimer);
  _farTimer = setTimeout(updateFarModels, delay);
}
window.addEventListener("coo-models-changed", () => scheduleFarModels());
window.addEventListener("coo-active-model", () => scheduleFarModels());
window.addEventListener("coo-expected-changed", () => scheduleFarModels(500));
window.addEventListener("coo-pose-changed", () => scheduleFarModels(500));

/**
 * Returns the true world-space bbox of the loaded model, preferring fragments' own `.box`.
 */
function getModelBox() {
  // union across the visible models of the main group (coordination):
  // far-away models (misplaced coordinates) are left out. Falls back to
  // the classic active-model paths when the registry is empty
  const union = new THREE.Box3();
  let any = false;
  let far = null;
  try { far = getFarState().far; } catch { far = null; }
  for (const [id, rec] of state.models) {
    if (!rec.visible || far?.has(id)) continue;
    const b = recSceneBox(rec);
    if (b) { union.union(b); any = true; }
  }
  if (any) return union;

  const modelBox = state.currentModel?.box;
  if (modelBox?.isBox3 && !modelBox.isEmpty())
    return toSceneBox(modelBox, state.modelRoot);
  if (state.modelRoot?.isObject3D) {
    const b = new THREE.Box3().setFromObject(state.modelRoot);
    if (!b.isEmpty()) return b;
  }
  // meshes not instantiated yet: fall back to the data-probed box
  if (state.modelDataBox)
    return toSceneBox(state.modelDataBox, state.modelRoot);
  return null;
}

// Pan-and-zoom to fit `box` without rotating the camera. We defer to
// camera-controls' fitToSphere, which does exactly the combo we need:
//   1. moveTo(center)        — translates camera + target by the same vector
//                              (unlike setTarget, which rotates to gaze at the
//                              new target). View direction is preserved.
//   2. dollyTo(fitDistance)  — slides the camera along that direction.
//   3. setFocalOffset(0,0,0) — clears any focal offset that would otherwise
//                              shift the centered target off-screen. This was
//                              the bug: omitting it left the model off-center.
/**
 * Fits a bounding box while preserving the current camera viewing direction.
 */
function fitBoxPreserveOrientation(box, padding = 1.08) {
  if (!box || box.isEmpty()) return;
  const controls = world.camera.controls;
  if (!controls) return;

  const sphere = box.getBoundingSphere(new THREE.Sphere());
  if (!Number.isFinite(sphere.radius) || sphere.radius <= 0) return;

  // Tight fit: project the 8 box corners on the camera's own axes and
  // solve the distance (perspective) or zoom (ortho) that just fits them.
  // A bounding sphere wastes most of the screen on long, low buildings.
  // Direction is kept; only target and distance/zoom change.
  try {
    const cam = world.camera.three;
    const c = box.getCenter(new THREE.Vector3());
    const fwd = new THREE.Vector3();
    cam.getWorldDirection(fwd);
    const right = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 0).normalize();
    const up = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 1).normalize();
    const corners = [];
    for (let i = 0; i < 8; i++) {
      corners.push(new THREE.Vector3(
        i & 1 ? box.max.x : box.min.x,
        i & 2 ? box.max.y : box.min.y,
        i & 4 ? box.max.z : box.min.z,
      ).sub(c));
    }
    let maxX = 0, maxY = 0, maxZ = 0;
    for (const p of corners) {
      maxX = Math.max(maxX, Math.abs(p.dot(right)));
      maxY = Math.max(maxY, Math.abs(p.dot(up)));
      maxZ = Math.max(maxZ, Math.abs(p.dot(fwd)));
    }
    if (cam.isPerspectiveCamera) {
      const tanV = Math.tan(THREE.MathUtils.degToRad(cam.fov) / 2);
      const tanH = tanV * (cam.aspect || 1);
      // corner at depth z (toward the camera = negative) must stay inside
      let dist = 0;
      for (const p of corners) {
        const z = p.dot(fwd); // >0: farther than the center
        dist = Math.max(
          dist,
          (Math.abs(p.dot(right)) * padding) / tanH - z,
          (Math.abs(p.dot(up)) * padding) / tanV - z,
        );
      }
      dist = Math.max(dist, maxZ + (cam.near || 0.05) * 2);
      if (!Number.isFinite(dist) || dist <= 0) throw new Error("bad distance");
      const pos = c.clone().addScaledVector(fwd, -dist);
      controls.setFocalOffset?.(0, 0, 0, true);
      controls.setLookAt(pos.x, pos.y, pos.z, c.x, c.y, c.z, true);
      return;
    }
    if (cam.isOrthographicCamera) {
      const w = (cam.right - cam.left) || 1;
      const h = (cam.top - cam.bottom) || 1;
      const zoom = Math.min(w / (2 * maxX * padding || 1), h / (2 * maxY * padding || 1));
      // keep the camera well in front of the box (ortho clips by depth)
      const dist = Math.max(controls.distance || 0, maxZ * 2 + 1);
      const pos = c.clone().addScaledVector(fwd, -dist);
      controls.setFocalOffset?.(0, 0, 0, true);
      controls.setLookAt(pos.x, pos.y, pos.z, c.x, c.y, c.z, true);
      if (Number.isFinite(zoom) && zoom > 0) controls.zoomTo(zoom, true);
      return;
    }
  } catch (err) {
    console.warn("[Camera] tight fit failed, sphere fit used", err);
  }
  controls.fitToSphere(sphere, true);
}

// Fit to current selection if any, otherwise fit to the whole model. In both
// cases the camera's orientation is preserved — only target and distance
// change. Selection bboxes come from model.getBoxes; the whole-model bbox comes
// from getModelBox() which prefers fragments' authoritative `.box`.
/**
 * Fits the camera to the current selection, or to the whole model when nothing is selected.
 */
async function fitToView() {
  const ids =
    state.selectedExpressIDs && state.selectedExpressIDs.length
      ? state.selectedExpressIDs
      : state.selectedExpressID != null
        ? [state.selectedExpressID]
        : [];

  const model = state.currentModel;
  const modelBox = getModelBox();

  // No selection → fit the whole model in the current viewing direction.
  if (ids.length === 0) {
    if (modelBox) fitBoxPreserveOrientation(modelBox);
    return;
  }

  // Selection → union of model.getBoxes results.
  if (!model || typeof model.getBoxes !== "function") {
    if (modelBox) fitBoxPreserveOrientation(modelBox);
    return;
  }

  try {
    const raw = await model.getBoxes(ids);
    const arr = Array.isArray(raw) ? raw : [raw];
    const union = new THREE.Box3();
    let any = false;
    for (const r of arr) {
      if (!r) continue;
      const b = r.isBox3
        ? r.clone()
        : new THREE.Box3(
          new THREE.Vector3().copy(r.min),
          new THREE.Vector3().copy(r.max),
        );
      if (!b.isEmpty()) {
        union.union(toSceneBox(b, state.modelRoot));
        any = true;
      }
    }
    if (any) fitBoxPreserveOrientation(union);
    else if (modelBox) fitBoxPreserveOrientation(modelBox);
  } catch (err) {
    console.warn("[Fit] selection fit failed, falling back to model:", err);
    if (modelBox) fitBoxPreserveOrientation(modelBox);
  }
}

// Rebuild the ground grid so it sits under the model. The default GridHelper is
// 50×50 at the world origin — for IFCs with real-world coords (e.g. Berlin
// survey easting/northing, hundreds of km from origin) it falls completely
// outside the camera frustum, so users see "no grid". We size it to ~2× the
// model footprint, snap to a round step so the divisions stay readable, and
// drop it at the model's bottom Y.
/**
 * Repositions and resizes the ground grid to sit under the loaded model footprint.
 */
function fitGridToModel(box) {
  if (!box || box.isEmpty()) return;
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());

  const footprint = Math.max(size.x, size.z, 1);
  // Round the side up to the next "nice" number so divisions land on whole
  // units (1m grid lines for typical building scale, larger steps when needed).
  const targetSide = footprint * 2;
  const pow = Math.pow(10, Math.floor(Math.log10(targetSide)));
  const step = pow >= targetSide ? pow : pow * (targetSide / pow > 5 ? 10 : targetSide / pow > 2 ? 5 : 2);
  const side = Math.max(step, 10);
  const divisions = Math.min(Math.max(Math.round(side), 10), 200);

  const next = makeGridHelper(side, divisions);
  next.position.set(center.x, box.min.y, center.z);
  next.visible = state.gridVisible;

  disposeGrid(grid);
  scene3.add(next);
  grid = next;
  registerEdgeExclusion(grid);
}

/**
 * Disposes a grid helper's geometry and material(s).
 */
function disposeGrid(g) {
  if (!g) return;
  scene3.remove(g);
  g.geometry?.dispose();
  if (Array.isArray(g.material)) g.material.forEach((m) => m.dispose?.());
  else g.material?.dispose?.();
}

/**
 * Rebuilds the current grid so its colours match the active background. Keeps
 * the existing size/divisions/position so visually only the colour changes.
 */
function recolorGrid() {
  if (!grid) return;
  const size = grid.userData.__gridSize ?? 50;
  const divisions = grid.userData.__gridDivisions ?? 50;
  const pos = grid.position.clone();
  const next = makeGridHelper(size, divisions);
  next.position.copy(pos);
  next.visible = state.gridVisible;
  disposeGrid(grid);
  scene3.add(next);
  grid = next;
  registerEdgeExclusion(grid);
}

/**
 * Shows or hides the scene grid and updates stored grid visibility state.
 */
function setGridVisible(visible) {
  state.gridVisible = !!visible;
  grid.visible = state.gridVisible;
}

/**
 * Builds a lightweight generated texture for the horizon background preset.
 * The bottom third reads as earth/ground, while the upper part fades into sky.
 *
 * In Perspective mode this texture is assigned directly to scene.background
 * with equirectangular mapping, matching the original camera-following
 * behaviour. Orthographic mode uses a flat fallback colour instead.
 */
function makeHorizonBackgroundTexture() {
  const canvas = document.createElement("canvas");
  canvas.width = 16;
  canvas.height = 512;
  const ctx = canvas.getContext("2d");
  const gradient = ctx.createLinearGradient(0, 0, 0, canvas.height);

  // Canvas gradients run from top to bottom. Sky first, horizon band in the
  // middle, earthy ground at the bottom.
  gradient.addColorStop(0, "#b7c0d3ff");
  gradient.addColorStop(0.22, "#d7deeaff");
  gradient.addColorStop(0.48, "#e1e7f0ff");
  gradient.addColorStop(0.50, "#edf0f4ff");
  gradient.addColorStop(0.58, "#f6f3e9ff");
  gradient.addColorStop(0.78, "#b8b4aaff");
  gradient.addColorStop(1, "#96918bff");

  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  // Match the original Horizon behaviour in Perspective mode: use the texture
  // as an equirectangular scene background so it follows camera orientation
  // naturally instead of behaving like a fixed in-scene panel.
  texture.mapping = THREE.EquirectangularReflectionMapping;
  texture.needsUpdate = true;
  return texture;
}

const _horizonCameraDir = new THREE.Vector3();

/**
 * Creates the camera-facing horizon plane if the Horizon preset is active.
 */
function ensureHorizonBackgroundPlane() {
  if (state.horizonBackgroundPlane) return state.horizonBackgroundPlane;
  if (state.backgroundTexture?.dispose) state.backgroundTexture.dispose();
  state.backgroundTexture = makeHorizonBackgroundTexture();

  const geometry = new THREE.PlaneGeometry(1, 1);
  const material = new THREE.MeshBasicMaterial({
    map: state.backgroundTexture,
    depthTest: false,
    depthWrite: false,
    side: THREE.DoubleSide,
    fog: false,
    toneMapped: false,
  });
  const plane = new THREE.Mesh(geometry, material);
  plane.name = "Horizon background";
  plane.renderOrder = -100000;
  plane.frustumCulled = false;
  plane.userData.__viewerBackground = true;
  scene3.add(plane);
  state.horizonBackgroundPlane = plane;
  registerEdgeExclusion(plane);
  updateHorizonBackgroundPlane();
  return plane;
}

/**
 * Removes the camera-facing horizon plane and releases its texture/material.
 */
function disposeHorizonBackgroundPlane() {
  if (state.horizonBackgroundPlane) {
    scene3.remove(state.horizonBackgroundPlane);
    disposeObject(state.horizonBackgroundPlane);
    state.horizonBackgroundPlane = null;
  }
  if (state.backgroundTexture?.dispose) state.backgroundTexture.dispose();
  state.backgroundTexture = null;
}

/**
 * Keeps the horizon plane full-screen in both perspective and orthographic modes.
 */
function updateHorizonBackgroundPlane() {
  const plane = state.horizonBackgroundPlane;
  const camera = world?.camera?.three;
  if (!plane || !camera) return;

  const dom = world?.renderer?.three?.domElement || threeContainer;
  const pixelWidth = Math.max(1, dom?.clientWidth || threeContainer?.clientWidth || 1);
  const pixelHeight = Math.max(1, dom?.clientHeight || threeContainer?.clientHeight || 1);
  const aspect = pixelWidth / pixelHeight;

  camera.getWorldDirection(_horizonCameraDir);

  let distance = 100;
  let visibleHeight = 100;
  let visibleWidth = visibleHeight * aspect;

  if (camera.isOrthographicCamera) {
    const zoom = Math.max(Math.abs(camera.zoom || 1), 1e-6);
    visibleHeight = Math.abs((camera.top ?? 1) - (camera.bottom ?? -1)) / zoom;
    visibleWidth = Math.abs((camera.right ?? aspect) - (camera.left ?? -aspect)) / zoom;
    distance = Math.max(camera.near + 0.1, Math.min((camera.far || 1000) * 0.5, 500));
  } else if (camera.isPerspectiveCamera) {
    const far = Number.isFinite(camera.far) ? camera.far : 2000;
    distance = Math.max(camera.near + 0.1, Math.min(far * 0.5, 500));
    const fov = THREE.MathUtils.degToRad(camera.fov || 50);
    visibleHeight = 2 * Math.tan(fov / 2) * distance;
    visibleWidth = visibleHeight * aspect;
  }

  plane.position.copy(camera.position).addScaledVector(_horizonCameraDir, distance);
  plane.quaternion.copy(camera.quaternion);
  // Slight overscan avoids thin borders caused by rounding after zoom/resizes.
  plane.scale.set(visibleWidth * 1.04, visibleHeight * 1.04, 1);
}

/**
 * Applies the currently selected background preset to the scene.
 *
 * The Horizon preset keeps the original camera-following equirectangular
 * gradient in Perspective mode. Only Orthographic mode overrides it with a
 * flat opaque colour because the texture can render as a boxed artefact there.
 */
function applyCurrentBackgroundToScene(refresh = true) {
  const value = state.backgroundColor || "#f3f4f6";

  if (value === HORIZON_BACKGROUND_VALUE) {
    disposeHorizonBackgroundPlane();
    if (state.backgroundTexture?.dispose) state.backgroundTexture.dispose();
    state.backgroundTexture = null;

    if (isOrthographicCameraActive()) {
      scene3.background = new THREE.Color(HORIZON_ORTHOGRAPHIC_BACKGROUND_COLOR);
    } else {
      state.backgroundTexture = makeHorizonBackgroundTexture();
      scene3.background = state.backgroundTexture;
    }
  } else {
    disposeHorizonBackgroundPlane();
    if (state.backgroundTexture?.dispose) state.backgroundTexture.dispose();
    state.backgroundTexture = null;
    scene3.background = new THREE.Color(value);
  }

  recolorGrid();
  refreshDistanceFog();
  if (refresh && world?.renderer?.update) world.renderer.update();
  return value;
}

/**
 * Applies a preset background and re-tints the grid so it stays legible.
 */
function setBackgroundColor(value) {
  if (!value) return state.backgroundColor;
  state.backgroundFollowTheme = value === "theme";
  state.backgroundColor = state.backgroundFollowTheme
    ? (document.documentElement.classList.contains("dark") ? "#2a2e37" : "#f3f4f6")
    : value;
  applyCurrentBackgroundToScene(true);
  return state.backgroundColor;
}
window.setBackgroundColor = setBackgroundColor;
// The shared controller may apply before this engine finishes loading. Resolve
// once on registration as well as on subsequent theme/system/storage changes.
function syncBackgroundTheme() {
  if (state.backgroundFollowTheme) setBackgroundColor("theme");
}
document.addEventListener("liteaeco:themechange", syncBackgroundTheme);
syncBackgroundTheme();

// ============================================================
// MEASUREMENT PRECISION
// ============================================================
/**
 * Formats a distance in metres at the current measurement precision.
 */
function formatMeasureDistance(distance) {
  const p = Math.max(0, Math.min(6, state.measurePrecision | 0));
  return `${distance.toFixed(p)} m`;
}

/**
 * Updates the decimal precision used on measurement and auto-dim labels.
 * Re-renders existing labels in-place so the user doesn't have to redo any
 * measurements to see the change take effect.
 */
function setMeasurePrecision(n) {
  const p = Math.max(0, Math.min(6, Number(n) | 0));
  state.measurePrecision = p;
  for (const entry of state.measureLabels) {
    if (typeof entry?.render === "function") { entry.render(); continue; } // area labels
    if (!entry || typeof entry.distance !== "number") continue;
    const text = formatMeasureDistance(entry.distance);
    entry.element.textContent = (entry.prefix ? `${entry.prefix}: ${text}` : text) + (entry.suffix ? ` (${entry.suffix})` : "");
  }
  return state.measurePrecision;
}
window.setMeasurePrecision = setMeasurePrecision;

/**
 * Rotates the camera around the current target by the provided angle.
 */
function rotateView(delta) {
  withSmoothCamera(() => {
    world.camera.controls.rotate(delta, 0, true);
  });
}

/**
 * Enables or disables point-to-point measurement mode and updates related UI state.
 */
function toggleMeasureMode(btn) {
  state.measureMode = !state.measureMode;
  if (state.measureMode) exitAutoDimensionMode();
  if (btn) {
    if (state.measureMode) btn.setAttribute("active", "");
    else btn.removeAttribute("active");
  }
  if (state.measureMode) {
    setViewerStatus(uiText("vwMeasureClickTwoModel", "Measure: click two model points (corners snap)."));
    measureHoverStart();
  } else {
    measureHoverStop();
    clearMeasurements();
    setViewerStatus(state.modelLoaded ? uiText("vwModelLoaded", "Model loaded.") : "");
  }
}

// Hover marker for manual measuring: the pose tools' snap dot (teal surface,
// amber corner-lock) follows the cursor while measure mode is armed. Same
// throttle as the pose pick sessions; auto-dimension is untouched.
const measureHover = { handler: null, busy: false, last: 0 };
function measureHoverStart() {
  const canvas = world?.renderer?.three?.domElement;
  if (!canvas || measureHover.handler) return;
  measureHover.handler = async (e) => {
    if (!state.measureMode) return;
    const now = performance.now();
    if (measureHover.busy || now - measureHover.last < 60) return;
    measureHover.busy = true;
    measureHover.last = now;
    try {
      const hit = await posePickRaycast(e, true);
      if (!state.measureMode) return;
      if (hit) posePickHoverShow(hit.point, hit.snapped);
      else posePickHoverHide();
      updateFragmentsThrottled();
    } finally {
      measureHover.busy = false;
    }
  };
  canvas.addEventListener("pointermove", measureHover.handler, true);
}
function measureHoverStop() {
  const canvas = world?.renderer?.three?.domElement;
  if (canvas && measureHover.handler)
    canvas.removeEventListener("pointermove", measureHover.handler, true);
  measureHover.handler = null;
  posePickHoverHide();
  updateFragments(true);
}

// Auto Dimension (Holes): pick a single face and the tool draws the element's
// overall length/height/depth plus every solid/void segment found by scanning
// across the face horizontally and vertically. Mutually exclusive with Measure.
/**
 * Enables or disables automatic face-dimension mode and clears conflicting tools.
 */
function toggleAutoDimensionMode(btn) {
  state.autoDimensionMode = !state.autoDimensionMode;
  if (state.autoDimensionMode) {
    exitAxisMeasureMode();
    exitAreaMode();
    // Turn Measure off without leaving its button lit.
    if (state.measureMode) {
      state.measureMode = false;
      document.getElementById("v3d-btn-measure")?.removeAttribute("active");
    }
    clearMeasurements();
    selectByExpressID(null, "3d"); // drop any highlight/edges
  } else {
    clearMeasurements();
  }
  if (btn) {
    if (state.autoDimensionMode) btn.setAttribute("active", "");
    else btn.removeAttribute("active");
  }
  setViewerStatus(
    state.autoDimensionMode
      ? uiText("vwAutoDimensionClickA", "Auto Dimension: click a face.")
      : state.modelLoaded
        ? uiText("vwModelLoaded", "Model loaded.")
        : "",
  );
}

/**
 * Leaves automatic dimension mode and resets the related button state.
 */
function exitAutoDimensionMode() {
  // every caller (measure, section tools, box) wants ALL face tools off
  exitAxisMeasureMode();
  exitAreaMode();
  if (!state.autoDimensionMode) return;
  state.autoDimensionMode = false;
  document.getElementById("v3d-btn-autodim")?.removeAttribute("active");
}

// 3-axis measure: pick a wall / floor / ceiling face; three rays from the
// picked point give the clear distance along the face (both ways, two axes)
// and to the next object in front of it. Mutually exclusive with Measure
// and Auto Dimension.
function toggleAxisMeasureMode(btn) {
  state.axisMeasureMode = !state.axisMeasureMode;
  if (state.axisMeasureMode) {
    exitAreaMode();
    if (state.measureMode) {
      state.measureMode = false;
      document.getElementById("v3d-btn-measure")?.removeAttribute("active");
    }
    if (state.autoDimensionMode) {
      state.autoDimensionMode = false;
      document.getElementById("v3d-btn-autodim")?.removeAttribute("active");
    }
    clearMeasurements();
    selectByExpressID(null, "3d");
  } else {
    clearMeasurements();
  }
  const b = btn || document.getElementById("v3d-btn-axismeasure");
  if (b) {
    if (state.axisMeasureMode) b.setAttribute("active", "");
    else b.removeAttribute("active");
  }
  setViewerStatus(
    state.axisMeasureMode
      ? uiText("vwAxisMeasureClick", "3-axis measure: click a wall, floor or ceiling.")
      : state.modelLoaded
        ? uiText("vwModelLoaded", "Model loaded.")
        : "",
  );
}

function exitAxisMeasureMode() {
  if (!state.axisMeasureMode) return;
  state.axisMeasureMode = false;
  document.getElementById("v3d-btn-axismeasure")?.removeAttribute("active");
}

// Area: pick a floor (room area from its IfcSpace) or any face (net face
// area with openings). Mutually exclusive with Measure, Auto Dimension and
// 3-axis measure.
function toggleAreaMode(btn) {
  const next = !state.areaMode;
  if (next) {
    exitAutoDimensionMode(); // auto + axis (+ area, already off)
    if (state.measureMode) {
      state.measureMode = false;
      measureHoverStop();
      document.getElementById("v3d-btn-measure")?.removeAttribute("active");
    }
    selectByExpressID(null, "3d");
  }
  state.areaMode = next;
  areaToken++; // a measurement still running is dropped
  clearMeasurements();
  const b = btn || document.getElementById("v3d-btn-area");
  if (b) {
    if (state.areaMode) b.setAttribute("active", "");
    else b.removeAttribute("active");
  }
  setViewerStatus(
    state.areaMode
      ? uiText("vwAreaClick", "Area: click a floor for the room area, or any face.")
      : state.modelLoaded
        ? uiText("vwModelLoaded", "Model loaded.")
        : "",
  );
}

function exitAreaMode() {
  if (!state.areaMode) return;
  state.areaMode = false;
  areaToken++;
  document.getElementById("v3d-btn-area")?.removeAttribute("active");
}

/**
 * Enables section-plane placement mode or clears an existing section plane.
 */
function toggleSectionPlane(btn) {
  exitAutoDimensionMode();
  if (state.clipBoxActive) clearClippingBox(); // box is exclusive

  if (state.userSectionPlane) {           // re-click → remove section plane only
    deleteClipperPlane(state.userSectionPlane);
    state.userSectionPlane = null;
    state.sectionMode = false;
    finishSectionChange();
    return;
  }
  if (state.sectionMode) {                // armed, not placed → disarm
    state.sectionMode = false;
    setActiveSectionToolButton();
    return;
  }
  state.sectionMode = true;               // arm placement
  pendingSectionTool = "clip";
  setActiveSectionToolButton();
  setViewerStatus(uiText("vwSectionClickAFace", "Section: click a face to place the clip plane."));
}

/**
 * Creates a horizontal section plane through the model centre with its normal pointing down.
 */
function createHorizontalDownSection(btn) {
  if (!state.modelLoaded) {
    setViewerStatus(uiText("vwLoadAModelFirst", "Load a model first."));
    return;
  }
  exitAutoDimensionMode();

  if (state.horizontalPlane) {            // re-click → remove horizontal only
    deleteClipperPlane(state.horizontalPlane);
    state.horizontalPlane = null;
    finishSectionChange();
    return;
  }
  if (state.clipBoxActive) clearClippingBox(); // box is exclusive

  const box = getModelBox();
  if (!box || box.isEmpty()) {
    setViewerStatus(uiText("vwHorizontalSectionNoModel", "Horizontal section: no model loaded."));
    return;
  }
  const center = box.getCenter(new THREE.Vector3());
  const down = new THREE.Vector3(0, -1, 0);

  pendingSectionTool = "horizontal";      // no deleteAll → co-exists with clip
  clipper.createFromNormalAndCoplanarPoint(world, down, center);
  state.sectionMode = false;
  setViewerStatus(uiText("vwHorizontalSectionPlacedPlane", "Horizontal section placed, plane points downwards."));
}

/**
 * Shows or hides the floating properties panel for the current selection.
 */
function toggleViewerProperties(btn) {
  const isOpen = propPopup && !propPopup.classList.contains("closed");
  if (isOpen) {
    closePropertiesPanel();
  } else {
    closeClassifierPanel();
    closeSettingsPanel();
    closeFilterPanel();
    propPopup?.classList.remove("closed");
    if (btn) btn.setAttribute("active", "");
    renderViewerProperties();
  }
}

/**
 * Closes the floating properties panel and resets its toolbar state.
 */
function closePropertiesPanel() {
  propPopup?.classList.add("closed");
  document.getElementById("v3d-btn-properties")?.removeAttribute("active");
}

/**
 * Clears classifier filters, visibility restrictions, and optionally closes the panel.
 */
function resetClassifierState({ closePanel = false } = {}) {
  state.classifierReady = false;
  state.classifierBuilding = false;
  state.classifierMode = "IFCCLASS";
  state.classifierGroups = [];
  state.classifierGroupsByKey.clear();
  state.classifierActiveKeys.clear();
  state.classifierVisibleExpressIDs = null;
  state.classifierColorOverrides.clear();
  state.classifierColoredExpressIDs.clear();
  state.classifierPaletteOpenKey = null;
  state.classifierModelTags.clear();
  state.defaultHiddenExpressIDs.clear();
  if (closePanel) closeClassifierPanel();
  renderClassifierPanel();
}

/**
 * Shows or hides the unified Filter & Classifier panel.
 */
async function toggleClassifierPanel(btn) {
  const isOpen =
    classifierPopup && !classifierPopup.classList.contains("closed");
  if (isOpen) {
    closeClassifierPanel();
    return;
  }

  classifierPopup?.classList.remove("closed");
  closePropertiesPanel();
  closeSettingsPanel();
  btn?.setAttribute("active", "");
  wireFcTabs();
  applyFcTab(); // show the active tab's content
  if (state.fcTab === "filter") {
    renderFilterPanel();
    ensureFilterClasses().catch((err) =>
      console.warn("[Filter] class list failed:", err),
    );
  } else if (state.fcTab === "ext-filter") {
    renderExtFilterPanel();
  } else {
    renderClassifierPanel();
    await ensureClassifierReady();
  }
}

/**
 * Closes the unified panel and resets its toolbar state.
 */
function closeClassifierPanel() {
  classifierPopup?.classList.add("closed");
  document.getElementById("v3d-btn-classifier")?.removeAttribute("active");
}
// overlay modules (Issue Management dock) close peers through the proper
// functions so toolbar button states stay in sync
window.__closePropertiesPanel = closePropertiesPanel;
window.__closeClassifierPanel = closeClassifierPanel;

/**
 * Wires the Classifier/Filter tab buttons (once).
 */
function wireFcTabs() {
  const bar = document.getElementById("fc-tabs");
  if (!bar || bar.dataset.wired) return;
  bar.dataset.wired = "1";
  bar.addEventListener("click", (e) => {
    const b = e.target.closest("[data-fc-tab]");
    if (!b) return;
    setFcTab(b.dataset.fcTab);
  });
}

/**
 * Switches the unified panel between the Classifier and Filter views.
 */
function setFcTab(tab) {
  if (tab !== "classifier" && tab !== "filter" && tab !== "ext-filter") return;
  state.fcTab = tab;
  applyFcTab();
  if (tab === "filter") {
    renderFilterPanel();
    ensureFilterClasses().catch((err) =>
      console.warn("[Filter] class list failed:", err),
    );
  } else if (tab === "ext-filter") {
    renderExtFilterPanel();
  } else {
    renderClassifierPanel();
    ensureClassifierReady();
  }
}

// Filter External tab: rendering lives in ext-filter.js; main.js owns the
// tab switching. When the ext module chain failed to load (version drift,
// missing file), say so LOUDLY instead of leaving the static placeholder.
function renderExtFilterPanel() {
  const pane = document.getElementById("ext-filter-popup-content");
  if (!pane) return;
  const f = window.__extOverlay?.filter;
  if (f?.render) {
    try {
      f.render();
      return;
    } catch (err) {
      console.error("[ExtFilter] render failed", err);
      pane.innerHTML =
        '<p class="text-red-500 text-xs text-center py-8 px-3">' + escapeHtml(uiText("vwFilterExternalFailedTo", "Filter External failed to render:")) + ' ' +
        String(err?.message || err) +
        "<br>" + escapeHtml(uiText("vwCheckTheBrowserConsole", "Check the browser console.")) + "</p>";
      return;
    }
  }
  pane.innerHTML =
    '<p class="text-red-500 text-xs text-center py-8 px-3">External Data module did not load. ' +
    "Replace ALL ext-*.js files together (same build) and hard-reload (Ctrl+Shift+R). " +
    "The console shows which file failed.</p>";
}

/**
 * Reflects state.fcTab on the tab buttons and content visibility.
 */
function applyFcTab() {
  const tab = state.fcTab || "classifier";
  const bar = document.getElementById("fc-tabs");
  bar?.querySelectorAll("[data-fc-tab]").forEach((b) => {
    b.classList.toggle("active", b.dataset.fcTab === tab);
  });
  if (classifierPopupContent)
    classifierPopupContent.style.display = tab === "classifier" ? "" : "none";
  if (filterPopupContent)
    filterPopupContent.style.display = tab === "filter" ? "" : "none";
  const extPane = document.getElementById("ext-filter-popup-content");
  if (extPane) extPane.style.display = tab === "ext-filter" ? "" : "none";
}

// ============================================================
// LEFT DOCK MANAGER — one left panel at a time (Settings, Model position,
// Clash review). A panel claims the slot when it opens; claiming with a
// different key closes the current holder. Section switches close whoever
// holds the slot. Panels register their own close function; double claims
// with the same key are a no-op (re-open refresh).
// ============================================================
const leftDock = { key: null, closeFn: null };
// One rule for every section switch: when the 3D view is hidden, the open
// left dock (Settings, clash navigator, positioning) closes. showSection()
// did it already; the page's own section buttons (Model Coordination, Issue
// Management, Relationships, External Data) hide the view without it.
if (viewerSection && typeof MutationObserver !== "undefined") {
  let viewerShown = !viewerSection.classList.contains("hidden");
  new MutationObserver(() => {
    const shown = !viewerSection.classList.contains("hidden");
    if (viewerShown && !shown) { try { window.__leftDock?.closeCurrent?.(); } catch (err) { /* no dock */ } }
    viewerShown = shown;
  }).observe(viewerSection, { attributes: true, attributeFilter: ["class"] });
}
window.__leftDock = {
  claim(key, closeFn) {
    if (leftDock.key && leftDock.key !== key) {
      try { leftDock.closeFn?.(); } catch (err) { /* stale closer */ }
    }
    leftDock.key = key;
    leftDock.closeFn = closeFn;
  },
  release(key) {
    if (leftDock.key !== key) return;
    leftDock.key = null;
    leftDock.closeFn = null;
  },
  closeCurrent() {
    const fn = leftDock.closeFn;
    leftDock.key = null;
    leftDock.closeFn = null;
    try { fn?.(); } catch (err) { /* stale closer */ }
  },
  current: () => leftDock.key,
};

// ============================================================
// SETTINGS PANEL
// ============================================================
// Declarative schema — add a new option by appending one entry here. Supported
// types: 'toggle' (checkbox), 'select' (dropdown), 'swatch' (color picker).
// get/set read and write live app state, so no extra wiring is needed per option.
const SETTINGS_SCHEMA = [
  { type: "section", get label() { return uiText("vsetView", "View"); } },
  {
    id: "orthographicCamera",
    get label() { return uiText("vsetOrthographicCamera", "Orthographic camera"); },
    get hint() { return uiText("vsetSwitchBetweenPerspectiveAnd", "Switch between perspective and orthographic projection"); },
    type: "toggle",
    get: () => isOrthographicCameraActive(),
    set: (v) => setOrthographicCamera(!!v),
  },
  {
    id: "backgroundColor",
    get label() { return uiText("vsetBackgroundColour", "Background colour"); },
    get hint() { return uiText("vsetChangesBackgroundScene", "Changes background scene"); },
    type: "swatch",
    options: BACKGROUND_PRESETS,
    get: () => state.backgroundFollowTheme ? "theme" : state.backgroundColor,
    set: (v) => setBackgroundColor(String(v)),
  },
  {
    id: "gridVisible",
    get label() { return uiText("vsetShowGrid", "Show grid"); },
    get hint() { return uiText("vsetToggleTheGroundReference", "Toggle the ground reference grid"); },
    type: "toggle",
    get: () => state.gridVisible,
    set: (v) => setGridVisible(!!v),
  },
  { type: "section", get label() { return uiText("vsetRenderingStyle", "Rendering / Style"); } },
  {
    id: "modelEdges",
    get label() { return uiText("vsetModelEdges", "Model edges"); },
    get hint() { return uiText("vsetDrawThinDarkLines", "Draw thin dark lines along model edges"); },
    type: "toggle",
    get: () => state.modelEdges,
    set: (v) => setModelEdges(!!v),
  },
  {
    id: "doubleSided",
    get label() { return uiText("vsetDoubleSidedFaces", "Double-sided faces"); },
    get hint() { return uiText("vsetRenderBothFacesOf", "Render both faces of every surface. Slower, fixes models with see-through walls"); },
    type: "toggle",
    get: () => state.doubleSided,
    set: (v) => setDoubleSided(v),
  },
  {
    id: "distanceFog",
    get label() { return uiText("vsetDistanceFog", "Distance fog"); },
    get hint() { return uiText("vsetFadeDistantGeometryInto", "Fade distant geometry into the background"); },
    type: "toggle",
    get: () => state.distanceFog,
    set: (v) => setDistanceFog(!!v),
  },
  {
    id: "sectionFill",
    get label() { return uiText("vsetSectionFill", "Section fill"); },
    get hint() { return uiText("vsetFillSectionCutsWith", "Fill section cuts with a solid colour for solid elements"); },
    type: "toggle",
    get: () => state.sectionFill,
    set: (v) => {
      state.sectionFill = !!v;
      if (state.sectionFill) rebuildSectionFill();
      else clearSectionFill();
    },
  },
  { type: "section", get label() { return uiText("vsetLightingShading", "Lighting & Shading"); } },
  {
    id: "lightPreset",
    get label() { return uiText("vsetLighting", "Lighting"); },
    get hint() { return uiText("vsetLightRigAndTone", "Light rig and tone mapping preset"); },
    type: "select",
    options: Object.entries(LIGHT_PRESETS).map(([value, p]) => ({
      get label() { return p.label; },
      value,
    })),
    get: () => state.lightPreset,
    set: (v) => applyLightPreset(String(v)),
  },
  {
    id: "headlight",
    get label() { return uiText("vsetHeadlight", "Camera headlight"); },
    get hint() { return uiText("vsetHeadlightHint", "Soft light from the camera, gives faces a gradient"); },
    type: "toggle",
    get: () => state.headlight,
    set: (v) => setHeadlight(!!v),
  },
  {
    id: "shadows",
    get label() { return uiText("vsetShadows", "Shadows"); },
    get hint() { return uiText("vsetSunShadowsFromThe", "Sun shadows from the solar model, baked on changes"); },
    type: "toggle",
    rerender: true, // reveals/hides the sun sliders below
    get: () => state.shadows,
    set: (v) => setShadows(!!v),
  },
  {
    id: "sunDate",
    get label() { return uiText("vsetDate", "Date"); },
    get hint() { return uiText("vsetSolsticesAndEquinox", "Solstices and equinox"); },
    type: "select",
    rerender: true, // time bounds change with the date
    visible: () => state.shadows,
    options: Object.entries(SUN_DATES).map(([value, d]) => ({ get label() { return d.label; }, value })),
    get: () => sunDateKey(),
    set: (v) => {
      state.sunDate = SUN_DATES[v] ? String(v) : "equinox";
      clampSunTime();
      onSunSiteChanged();
    },
  },
  {
    id: "sunTime",
    get label() { return uiText("vsetSolarTime", "Solar time"); },
    get hint() { return uiText("vsetSunriseToSunset12", "Sunrise to sunset, 12:00 = solar noon"); },
    type: "range",
    min: () => sunTimeMin(),
    max: () => sunTimeMax(),
    step: 0.25,
    visible: () => state.shadows,
    format: (v) => formatSolarTime(v),
    get: () => state.sunTime,
    set: (v) => {
      state.sunTime = +v;
      clampSunTime();
      onSunChanged();
    },
  },
  {
    id: "shadowDark",
    get label() { return uiText("vsetShadowDarkness", "Shadow darkness"); },
    get hint() { return uiText("vsetDimsTheFillLight", "Dims the fill light inside shadows"); },
    type: "range",
    min: 0,
    max: 100,
    step: 5,
    visible: () => state.shadows,
    format: (v) => Math.round(v) + "%",
    get: () => state.shadowDark,
    set: (v) => {
      state.shadowDark = Math.min(100, Math.max(0, +v || 0));
      applyShadowDarkness();
    },
  },
  {
    id: "sunPathVisible",
    get label() { return uiText("vsetSunPathDiagram", "Sun path diagram"); },
    get hint() { return uiText("vsetCompassDiscUnderThe", "Compass disc under the model, drag N to set north"); },
    type: "toggle",
    visible: () => state.shadows,
    get: () => state.sunPathVisible,
    set: (v) => {
      state.sunPathVisible = !!v;
      updateSunPath();
    },
  },
  {
    id: "sunLatitude",
    get label() { return uiText("vsetLatitude", "Latitude"); },
    get hint() { return uiText("vsetSiteLatitudeIfcsiteWhen", "Site latitude (IfcSite when available)"); },
    type: "range",
    min: -85,
    max: 85,
    step: 0.5,
    rerender: true, // sunrise/sunset bounds follow latitude
    visible: () => state.shadows,
    format: (v) => Math.abs(v).toFixed(1) + "° " + (v >= 0 ? "N" : "S"),
    get: () => sunLatDeg(),
    set: (v) => {
      state.sunLatitude = +v;
      state.sunSiteSource = "user";
      clampSunTime();
      onSunSiteChanged();
    },
  },
  {
    id: "sunNorth",
    get label() { return uiText("vsetTrueNorth", "True north"); },
    get hint() { return uiText("vsetClockwiseFromProjectNorth", "Clockwise from project north (IFC TrueNorth)"); },
    type: "range",
    min: 0,
    max: 359,
    step: 1,
    rerender: true, // refresh the Site info row on release
    visible: () => state.shadows,
    format: (v) => Math.round(v) + "°",
    get: () => +state.sunNorthDeg || 0,
    set: (v) => {
      state.sunNorthDeg = ((Math.round(+v) % 360) + 360) % 360;
      state.sunSiteSource = "user";
      onSunChanged();
    },
  },
  {
    id: "sunSiteInfo",
    get label() { return uiText("vsetSite", "Site"); },
    type: "info",
    visible: () => state.shadows,
    get: () => sunSiteInfoText(),
  },
  {
    id: "ambientOcclusion",
    get label() { return uiText("vsetAmbientOcclusion", "Ambient occlusion"); },
    get hint() { return uiText("vsetSoftContactShadingIn", "Soft contact shading in corners and junctions"); },
    type: "toggle",
    get: () => state.ambientOcclusion,
    set: (v) => setAmbientOcclusion(!!v),
  },
  { type: "section", get label() { return uiText("vsetPerformance", "Performance"); } },
  {
    id: "renderQuality",
    get label() { return uiText("vsetRenderQuality", "Render quality"); },
    get hint() { return uiText("vsetRendersBetterOnhidpiScreens", "Renders better onHiDPI screens"); },
    type: "select",
    options: [
      { get label() { return uiText("vsetLow", "Low (big models)"); }, value: 0.75 },
      { get label() { return uiText("vsetPerformance", "Performance"); }, value: 1 },
      { get label() { return uiText("vsetBalanced", "Balanced"); }, value: 1.5 },
    ],
    get: () => state.maxPixelRatio,
    set: (v) => setMaxPixelRatio(Number(v)),
  },
  {
    id: "motionResolution",
    get label() { return uiText("vsetMotionResolution", "Reduce resolution while moving"); },
    get hint() { return uiText("vsetMotionResolutionHint", "Smoother orbit on heavy models, sharp again when the camera stops"); },
    type: "toggle",
    get: () => state.motionResolution,
    set: (v) => window.setMotionResolution?.(!!v),
  },
  {
    id: "rendererInfo",
    get label() { return uiText("vsetGraphicsBackend", "Graphics backend"); },
    get hint() { return uiText("vsetRenderingApiAndGpu", "Rendering API and GPU in use (read-only)"); },
    type: "info",
    get: () => getRendererInfoText(),
    set: () => { },
  },
  { type: "section", get label() { return uiText("vsetMeasurement", "Measurement"); } },
  {
    id: "measurePrecision",
    get label() { return uiText("vsetMeasurementDecimals", "Measurement decimals"); },
    get hint() { return uiText("vsetDecimalPlacesOnDistance", "Decimal places on distance and auto-dimension labels"); },
    type: "select",
    options: [
      { get label() { return uiText("vset2Decimals", "2 decimals"); }, value: 2 },
      { get label() { return uiText("vset3Decimals", "3 decimals"); }, value: 3 },
    ],
    get: () => state.measurePrecision,
    set: (v) => setMeasurePrecision(Number(v)),
  },
];


// Active tab persists across re-renders within a single popup session.
let _settingsActiveTab = "options";

/**
 * Builds the settings panel: a tab bar (Options / Help) with the active
 * tab's body below it.
 */
function renderSettingsPanel() {
  if (!settingsPopupContent) return;
  // re-renders happen mid-interaction (shadows toggle reveals the sun
  // sliders): keep the user's scroll position instead of jumping to top
  const prevScroll =
    settingsPopupContent.querySelector(".settings-tab-panel")?.scrollTop ?? 0;

  let html = '<div class="settings-tabs" role="tablist">';
  html +=
    '<button type="button" class="settings-tab' +
    (_settingsActiveTab === "options" ? " active" : "") +
    '" data-tab="options" role="tab">' + escapeHtml(uiText("vsetOptions", "Options")) + '</button>';
  html +=
    '<button type="button" class="settings-tab' +
    (_settingsActiveTab === "models" ? " active" : "") +
    '" data-tab="models" role="tab">' + escapeHtml(uiText("vsetModels", "Models")) + '</button>';
  html +=
    '<button type="button" class="settings-tab' +
    (_settingsActiveTab === "help" ? " active" : "") +
    '" data-tab="help" role="tab">' + escapeHtml(uiText("vsetHelp", "Help")) + '</button>';
  html += "</div>";

  html += '<div class="settings-tab-panel">';
  html +=
    _settingsActiveTab === "options"
      ? renderSettingsOptionsHtml()
      : _settingsActiveTab === "models"
        ? renderSettingsModelsHtml()
        : renderSettingsHelpHtml();
  html += "</div>";

  settingsPopupContent.innerHTML = html;
  const scroller = settingsPopupContent.querySelector(".settings-tab-panel");
  if (scroller && prevScroll) scroller.scrollTop = prevScroll;

  settingsPopupContent.querySelectorAll(".settings-tab").forEach((tabBtn) => {
    tabBtn.addEventListener("click", () => {
      const next = tabBtn.dataset.tab;
      if (next === _settingsActiveTab) return;
      _settingsActiveTab = next;
      renderSettingsPanel();
    });
  });

  if (_settingsActiveTab === "options") wireSettingsOptions();
  else if (_settingsActiveTab === "models") wireSettingsModels();
  else wireSettingsHelp();

  if (window.lucide && window.lucide.createIcons) window.lucide.createIcons();
}

/**
 * Builds the HTML body for the Options tab (preferences + controls).
 */
function renderSettingsOptionsHtml() {
  let html = "";
  for (const opt of SETTINGS_SCHEMA) {
    if (isTabletMode() && !["orthographicCamera", "backgroundColor", "gridVisible", "modelEdges", "sectionFill"].includes(opt.id)) continue;
    if (typeof opt.visible === "function" && !opt.visible()) continue;
    if (opt.type === "section") {
      html +=
        '<div class="settings-section-title">' + escapeHtml(opt.label) + "</div>";
      continue;
    }
    const current = opt.get();
    html += '<div class="settings-row">';
    html += "<div>";
    html +=
      '<div class="settings-row-label">' + escapeHtml(opt.label) + "</div>";
    if (opt.hint)
      html +=
        '<div class="settings-row-hint">' + escapeHtml(opt.hint) + "</div>";
    html += "</div>";
    html += '<div class="settings-row-control">';
    if (opt.type === "toggle") {
      const on = !!current;
      html +=
        '<label class="settings-check">' +
        '<input type="checkbox" data-setting="' +
        escapeHtml(opt.id) +
        '"' +
        (on ? " checked" : "") +
        ' /><span class="settings-check-box"></span></label>';
    } else if (opt.type === "select") {
      html +=
        '<select class="settings-select" data-setting="' +
        escapeHtml(opt.id) +
        '">';
      for (const o of opt.options || []) {
        const sel = String(o.value) === String(current) ? " selected" : "";
        html +=
          '<option value="' +
          escapeHtml(String(o.value)) +
          '"' +
          sel +
          ">" +
          escapeHtml(o.label) +
          "</option>";
      }
      html += "</select>";
    } else if (opt.type === "range") {
      const val = Number(current) || 0;
      const fmt = typeof opt.format === "function" ? opt.format(val) : String(val);
      html +=
        '<div class="settings-range" style="display:flex;align-items:center;gap:8px;min-width:180px;">' +
        '<input type="range" data-setting="' +
        escapeHtml(opt.id) +
        '" min="' + Number((typeof opt.min === "function" ? opt.min() : opt.min) ?? 0) +
        '" max="' + Number((typeof opt.max === "function" ? opt.max() : opt.max) ?? 100) +
        '" step="' + Number(opt.step ?? 1) +
        '" value="' + val +
        '" style="flex:1;" />' +
        '<span class="settings-row-hint" data-setting-val="' +
        escapeHtml(opt.id) +
        '" style="min-width:44px;text-align:right;">' +
        escapeHtml(fmt) +
        "</span></div>";
    } else if (opt.type === "info") {
      html +=
        '<div class="settings-row-hint" style="text-align:right;max-width:220px;">' +
        escapeHtml(String(current || "")) +
        "</div>";
    } else if (opt.type === "swatch") {
      html +=
        '<div class="settings-swatches" data-setting="' +
        escapeHtml(opt.id) +
        '">';
      for (const o of opt.options || []) {
        const sel = String(o.value) === String(current) ? " selected" : "";
        html +=
          '<button type="button" class="settings-swatch' +
          sel +
          '" data-value="' +
          escapeHtml(String(o.value)) +
          '" title="' +
          escapeHtml(o.label) +
          '" aria-label="' +
          escapeHtml(o.label) +
          '" style="background:' +
          escapeHtml(String(o.swatch || o.value)) +
          '"></button>';
      }
      html += "</div>";
    }
    html += "</div></div>";
  }
  return html;
}

/**
 * Builds the HTML body for the Help tab (navigation reference + reset button).
 */
// ------------------------------------------------------------
// Settings > Models tab: the loaded-models list (active radio, name,
// discipline shared with the classifier, unload). Replaces the old
// standalone floating panel — reuses the centered Settings modal.
// ------------------------------------------------------------
function renderSettingsModelsHtml() {
  const models = window.__cooModels?.list?.() || [];
  if (!models.length) {
    return '<p class="text-slate-400 italic text-center py-8 text-sm">' + escapeHtml(uiText("vsetNoModelsLoadedUse", "No models loaded. Use IFC Coordination to load several models.")) + '</p>';
  }
  const defs = [{ code: "", label: "—" }, ...(window.__cooDisciplines?.() || [])];
  // entry point to the Model position panel (replaces the old Additional
  // tools button): opening it claims the left-dock slot, which closes
  // Settings automatically
  let html =
    '<div class="px-3 pt-2 pb-1">' +
    '<button type="button" data-open-position class="w-full px-2 py-1.5 rounded border border-blue-300 text-blue-700 text-xs font-semibold hover:bg-blue-50">' +
    escapeHtml(uiText("vsetRepositionModels", "Reposition models…")) + "</button></div>";
  html += '<div class="cls-models-list">';
  let far = null;
  try { far = getFarState().far; } catch { far = null; }
  for (const m of models) {
    const cur = String(m.tag || "").toUpperCase();
    const farGap = far?.get(m.id);
    const farHtml = farGap != null
      ? '<div class="flex items-center gap-1.5 mt-0.5"><span class="text-[10px] font-semibold text-red-600" title="' +
      escapeHtml(uiText("vwFarModel", "{name} is {d} away from the other models. Check its coordinates.", { name: m.fileName, d: fmtDistance(farGap) })) + '">⚠ ' +
      escapeHtml(uiText("vsetFarBadge", "{d} away from the other models", { d: fmtDistance(farGap) })) + "</span>" +
      '<button type="button" data-m-act="fixpos" class="text-[10px] px-1.5 rounded border border-red-200 text-red-700 hover:bg-red-50">' +
      escapeHtml(uiText("vwFarFix", "Fix position")) + "</button></div>"
      : "";
    const meta = [m.schema, fmtBytes(m.size)].filter(Boolean).join(" · ");
    const opts = defs
      .map(
        (d) =>
          '<option value="' + escapeHtml(d.code) + '"' +
          (d.code === cur ? " selected" : "") +
          ' title="' + escapeHtml(d.label) + '">' +
          escapeHtml(d.code || "—") + "</option>",
      )
      .join("");
    html +=
      '<div class="flex items-center gap-2 px-4 py-2 border-b border-slate-100 text-xs" data-model-row="' +
      escapeHtml(m.id) + '">' +
      '<label class="shrink-0 flex items-center cursor-pointer" title="' + escapeHtml(uiText("vsetSetAsActiveModel", "Set as active model")) + '">' +
      '<input type="radio" name="settings-active-model" data-m-act="active"' +
      (m.active ? " checked" : "") + ' class="accent-blue-600"></label>' +
      '<div class="flex-1 min-w-0">' +
      '<div class="font-semibold text-slate-700 truncate" title="' + escapeHtml(m.fileName) + '">' +
      escapeHtml(m.fileName) + "</div>" +
      (meta ? '<div class="text-[10px] text-slate-400">' + escapeHtml(meta) + "</div>" : "") +
      farHtml +
      "</div>" +
      '<select data-m-act="tag" title="' + escapeHtml(uiText("vsetDisciplineSharedWithClassifier", "Discipline (shared with classifier)")) + '" ' +
      'class="shrink-0 bg-white border border-slate-200 text-slate-600 text-[10px] rounded p-0.5 outline-none">' +
      opts + "</select>" +
      '<button data-m-act="unload" title="' + escapeHtml(uiText("vsetUnloadModel", "Unload model")) + '" ' +
      'class="w-6 h-6 shrink-0 flex items-center justify-center rounded text-slate-300 hover:text-red-600 hover:bg-red-50">' +
      '<i data-lucide="x" class="w-4 h-4"></i></button>' +
      "</div>";
  }
  html += "</div>";
  html +=
    '<p class="text-[11px] text-slate-400 px-2 pt-2">' + escapeHtml(uiText("vsetActiveModelFeedsAudit", "Active model feeds audit, explorer and tree. Discipline is shared with the classifier.")) + '</p>';
  return html;
}

function fmtBytes(n) {
  if (n == null) return "";
  return n > 1048576
    ? (n / 1048576).toFixed(1) + " MB"
    : Math.round(n / 1024) + " KB";
}

function wireSettingsModels() {
  if (!settingsPopupContent) return;
  settingsPopupContent
    .querySelector("[data-open-position]")
    ?.addEventListener("click", () => {
      if (window.__cooTogglePosition) window.__cooTogglePosition();
      else setViewerStatus(uiText("vwPositionPanelNotAvailable", "Position panel not available."));
    });
  const b = window.__cooModels;
  settingsPopupContent.querySelectorAll("[data-model-row]").forEach((row) => {
    const id = row.getAttribute("data-model-row");
    row.querySelector('[data-m-act="active"]')?.addEventListener("change", (e) => {
      if (e.target.checked) b?.setActive?.(id);
    });
    row.querySelector('[data-m-act="fixpos"]')?.addEventListener("click", () => {
      if (window.__cooTogglePosition) window.__cooTogglePosition(id);
      else setViewerStatus(uiText("vwPositionPanelNotAvailable", "Position panel not available."));
    });
    row.querySelector('[data-m-act="tag"]')?.addEventListener("change", (e) => {
      b?.setTag?.(id, e.target.value);
    });
    row.querySelector('[data-m-act="unload"]')?.addEventListener("click", () => {
      const cur = b?.list?.().find((m) => m.id === id);
      if (
        window.confirm(
          uiText("vwUnloadFromTheViewer", "Unload \"{name}\" from the viewer?\n\nExternal Data rows linked to it are kept and marked as 'model not loaded'.", { name: cur?.fileName || id }),
        )
      ) {
        b?.unload?.(id);
        renderSettingsPanel(); // reflect the removal
      }
    });
  });
}

// keep the Models tab live while the Settings panel is open
window.addEventListener("coo-models-changed", () => {
  if (
    _settingsActiveTab === "models" &&
    settingsPopup &&
    !settingsPopup.classList.contains("closed")
  ) {
    renderSettingsPanel();
  }
});

// language switch (common.js "languageLoaded"): redraw what is on screen;
// transient status lines simply pick up the new language on their next write
document.addEventListener("languageLoaded", () => {
  const safe = (fn) => { try { fn(); } catch (err) { console.warn("[i18n] redraw failed", err); } };
  if (settingsPopup && !settingsPopup.classList.contains("closed")) safe(renderSettingsPanel);
  safe(renderClassifierPanel);
  safe(renderFilterPanel);   // no-op while its popup is closed
  if (typeof propPopup !== "undefined" && propPopup && !propPopup.classList.contains("closed")) safe(() => renderViewerProperties());
});

function renderSettingsHelpHtml() {
  const navRows = [
    ["mouse-pointer-2", uiText("vhelpLeftClick", "Left click"), uiText("vhelpRotate", "Rotate")],
    ["move", uiText("vhelpRightClick", "Right click"), uiText("vhelpPan", "Pan")],
    ["mouse", uiText("vhelpMouseWheelClick", "Mouse wheel click"), uiText("vhelpPan", "Pan")],
    ["keyboard", "CTRL", uiText("vhelpMultiSelection", "Multi selection")],
    ["zoom-in", uiText("vhelpMouseWheel", "Mouse wheel"), uiText("vhelpZoom", "Zoom")],
    ["scissors", uiText("vhelpSectionPlane", "Section plane"), uiText("vhelpClickFaceThenDrag", "Click face, then drag")],
    ["vector-square", uiText("vhelpClippingBox", "Clipping box"), uiText("vhelpToggleDragFaceArrows", "Toggle, drag face arrows")],
    ["ruler", uiText("vhelpMeasure", "Measure"), uiText("vhelpClickTwoPoints", "Click two points")],
    ["hammer", uiText("vhelpAutoDimension", "Auto Dimension"), uiText("vhelpClickAFace", "Click a face")],
    ["axis-3d", uiText("vhelpAxisMeasure", "3-axis measure"), uiText("vhelpClickWallFloorCeiling", "Click a wall, floor or ceiling")],
    ["square-dimensions", uiText("vhelpArea", "Area"), uiText("vhelpClickFloorOrFace", "Click a floor (room) or a face")],
    ["keyboard", "ESC", uiText("vhelpClearSelectionStopTool", "Clear selection / stop tool")],
  ];
  let html =
    '<div class="settings-section-title settings-section-title--first">' + escapeHtml(uiText("vhelpNavigationHelp", "Navigation & Help")) + '</div>';
  html += '<ul class="settings-help-list">';
  for (const [icon, key, desc] of navRows) {
    html +=
      '<li class="settings-help-row">' +
      '<i class="settings-help-icon" data-lucide="' +
      escapeHtml(icon) +
      '"></i>' +
      '<span class="settings-help-key">' +
      escapeHtml(key) +
      "</span>" +
      '<span class="settings-help-desc">' +
      escapeHtml(desc) +
      "</span>" +
      "</li>";
  }
  html += "</ul>";
  html +=
    '<button type="button" id="settings-reset-view" class="settings-help-reset">' +
    '<i data-lucide="house"></i><span>' + escapeHtml(uiText("vhelpResetViewerPosition", "Reset viewer position")) + '</span></button>';
  return html;
}

/**
 * Wires the Options tab's controls to the schema's get/set handlers.
 */
function wireSettingsOptions() {
  settingsPopupContent.querySelectorAll("[data-setting]").forEach((el) => {
    const opt = SETTINGS_SCHEMA.find((s) => s.id === el.dataset.setting);
    if (!opt) return;
    if (opt.type === "toggle") {
      el.addEventListener("change", () => {
        opt.set(el.checked);
        // entries that reveal/hide other rows (e.g. shadows -> sun sliders)
        if (opt.rerender) renderSettingsPanel();
      });
    } else if (opt.type === "range") {
      el.addEventListener("input", () => {
        const v = parseFloat(el.value);
        opt.set(v);
        const badge = settingsPopupContent.querySelector(
          '[data-setting-val="' + opt.id + '"]',
        );
        if (badge)
          badge.textContent =
            typeof opt.format === "function" ? opt.format(v) : String(v);
      });
      // rows whose change moves other rows' bounds/info (latitude → time)
      if (opt.rerender) el.addEventListener("change", () => renderSettingsPanel());
    } else if (opt.type === "select") {
      el.addEventListener("change", () => {
        opt.set(el.value);
        if (opt.rerender) renderSettingsPanel();
      });
    } else if (opt.type === "swatch") {
      el.querySelectorAll(".settings-swatch").forEach((sw) => {
        sw.addEventListener("click", () => {
          opt.set(sw.dataset.value);
          el.querySelectorAll(".settings-swatch").forEach((s) =>
            s.classList.remove("selected"),
          );
          sw.classList.add("selected");
        });
      });
    }
  });
}

/**
 * Wires the Help tab's reset-view button.
 */
function wireSettingsHelp() {
  settingsPopupContent
    .querySelector("#settings-reset-view")
    ?.addEventListener("click", () => {
      resetCameraToInitial(true);
    });
}

/**
 * Shows or hides the settings panel and renders its controls on open.
 */
function toggleSettingsPanel(btn, opts = {}) {
  const isOpen = settingsPopup && !settingsPopup.classList.contains("closed");
  // a specific tab request re-focuses that tab even if already open
  if (isOpen && !opts.tab) {
    closeSettingsPanel();
    return;
  }
  if (opts.tab) _settingsActiveTab = opts.tab;
  window.__leftDock?.claim?.("settings", closeSettingsPanel);
  closePropertiesPanel();
  closeClassifierPanel();
  closeFilterPanel();
  settingsPopup?.classList.remove("closed");
  btn?.setAttribute("active", "");
  renderSettingsPanel();
}
// open Settings directly on the Models tab (toolbar "Loaded models" button)
function openModelsSettings() {
  toggleSettingsPanel(document.getElementById("v3d-btn-settings"), { tab: "models" });
}
window.__openModelsSettings = openModelsSettings;

/**
 * Closes the settings panel and resets its toolbar state.
 */
function closeSettingsPanel() {
  settingsPopup?.classList.add("closed");
  document.getElementById("v3d-btn-settings")?.removeAttribute("active");
  window.__leftDock?.release?.("settings");
}

// ---- per-model scan cache -------------------------------------------------
// Every classifier consumer needs the same two answers per model: the IFC
// class -> localIds map and the localIds that carry geometry. Each model is
// asked ONCE (both calls in parallel) and the promise is kept for the model's
// life (WeakMap: an unloaded model drops its entry). A failed scan is not
// kept, so the next build retries.
//   { cats: { NAME: number[] }, geom: Set<number> | null }
const _modelScanCache = new WeakMap();
function scanModelForClassifier(model) {
  if (!model) return Promise.resolve({ cats: {}, geom: null });
  const hit = _modelScanCache.get(model);
  if (hit) return hit;
  const p = (async () => {
    const [geom, cats] = await Promise.all([
      typeof model.getItemsIdsWithGeometry === "function"
        ? model.getItemsIdsWithGeometry().then(
          (ids) => new Set((ids || []).map(Number).filter(Number.isFinite)),
          (err) => { console.warn("[Classifier] getItemsIdsWithGeometry failed:", err); return null; })
        : Promise.resolve(null),
      typeof model.getItemsOfCategories === "function"
        ? model.getItemsOfCategories([/^IFC/i]).then((items) => {
          const out = {};
          for (const [name, ids] of Object.entries(items || {}))
            out[String(name).toUpperCase()] = (ids || []).map(Number).filter(Number.isFinite);
          return out;
        })
        : Promise.resolve({}),
    ]);
    return { cats, geom };
  })();
  _modelScanCache.set(model, p);
  p.catch(() => { if (_modelScanCache.get(model) === p) _modelScanCache.delete(model); });
  return p;
}
// localIds of one IFC class in one model, from the scan cache
async function classIdsFromScan(model, className) {
  const { cats } = await scanModelForClassifier(model);
  return cats[String(className).toUpperCase()] || [];
}

/**
 * Precomputes space elements that should be hidden by default in the viewer.
 */
async function initializeDefaultHiddenSpaces() {
  state.defaultHiddenExpressIDs = await getIfcClassLocalIds("IFCSPACE");
  // every registered model already hid its own spaces (registerLoadedModel)
  // and the classifier applies the rest: a full pass here (over ALL models,
  // once per loaded model) was pure repeat work. Legacy no-registry path only.
  if (state.loadQueueInfo || state.models.size) return;
  await refreshViewerVisibility();
}

/**
 * Returns local express IDs for all elements matching an IFC class name.
 */
async function getIfcClassLocalIds(className) {
  const ids = new Set();
  const model = state.currentModel;
  const classRegex = new RegExp(`^${className}$`, "i");

  try {
    if (model) for (const id of await classIdsFromScan(model, className)) ids.add(id);
  } catch (err) {
    console.warn(`[Classifier] ${className} lookup failed:`, err);
  }

  if (ids.size === 0) {
    await ensureStructureIndexes();
    const categoryById = state.spatialIndex?.categoryById;
    if (categoryById instanceof Map) {
      for (const [id, category] of categoryById) {
        if (classRegex.test(String(category || ""))) ids.add(id);
      }
    }
  }

  return ids;
}

/**
 * Builds classifier data once and reuses the in-flight promise for concurrent callers.
 */
async function ensureClassifierReady() {
  if (!classifierPopupContent) return false;
  if (!state.currentModel || !state.modelLoaded) {
    renderClassifierPanel();
    return false;
  }
  if (state.classifierReady) return true;
  if (state.classifierPromise) return state.classifierPromise;

  state.classifierBuilding = true;
  renderClassifierPanel();
  // Generation guard: registerLoadedModel/unloadModel bump the generation.
  // A build that started against an older model set may finish AFTER a new
  // model registered; without the guard its "ready = true" clobbers the
  // invalidation and the classifier stays stale forever (only the first
  // model's classes). With the guard, a stale result is discarded and the
  // build re-runs against the current set.
  const gen = state.classifierGeneration || 0;
  const buildP = (async () => {
    try {
      const t0 = performance.now();
      await buildClassifierGroups();
      if ((state.classifierGeneration || 0) === gen) {
        // floors in the background, never blocking the ready classifier
        setTimeout(() => { buildFloorGroupsDeferred(gen); }, 0);
      }
      if ((state.classifierGeneration || 0) !== gen) {
        console.info("[Classifier] model set changed during build, rebuilding.");
        state.classifierReady = false;
        state.classifierBuilding = false;
        state.classifierPromise = null;
        return ensureClassifierReady();
      }
      state.classifierReady = true;
    } catch (err) {
      console.warn("[Classifier] build failed:", err);
      state.classifierReady = false;
    } finally {
      // only the build that is still current clears the shared state: a
      // re-run started above owns classifierPromise/Building from now on
      if (state.classifierPromise === buildP) {
        state.classifierBuilding = false;
        state.classifierPromise = null;
      }
      renderClassifierPanel();
    }
    return state.classifierReady;
  })();
  state.classifierPromise = buildP;

  return state.classifierPromise;
}

/**
 * Builds all classifier group categories used by the classifier panel.
 */
async function buildClassifierGroups() {
  // the user's checkbox choices survive a rebuild (a model added or
  // removed): groups that existed keep their state, new groups get the
  // default. resetClassifierState (new project) empties both sets first.
  const prevKeys = new Set(state.classifierGroupsByKey.keys());
  const prevActive = new Set(state.classifierActiveKeys);
  state.classifierGroups = [];
  state.classifierGroupsByKey.clear();
  state.classifierActiveKeys.clear();

  const ms = () => performance.now();
  let t = ms();
  const classGroups = await buildIfcClassGroups();
  const tClasses = ms() - t; t = ms();
  // FLOORS are the slow part (the engine's storey grouping over every
  // model) and rarely restrict anything: they are built AFTER the classifier
  // is ready (buildFloorGroupsDeferred), and merged in when done
  state.classifierFloorsLoading = true;
  state._classifierPrevChoice = { keys: prevKeys, active: prevActive };
  const modelGroups = await buildModelGroups(classGroups);
  const tModels = ms() - t;
  const groups = [...classGroups, ...modelGroups];
  sortClassifierGroups(groups);

  state.classifierGroups = groups;
  for (const group of groups) {
    state.classifierGroupsByKey.set(group.key, group);
    if (classifierGroupDefaultOn(group, prevKeys, prevActive)) state.classifierActiveKeys.add(group.key);
  }
  t = ms();
  await applyClassifierVisibility({ render: false });
  await applyClassifierMaterialOverrides({ refresh: false });
  // link: models with no user tag adopt the classifier's name-based guess
  seedModelTagsFromClassifier();
}

// a group that existed keeps the user's choice; a new one gets the default
// (everything on except the IFCSPACE class)
function classifierGroupDefaultOn(group, prevKeys, prevActive) {
  if (prevKeys && prevKeys.has(group.key)) return prevActive.has(group.key);
  return !(group.classification === "IFCCLASS" && group.name === "IFCSPACE");
}

function sortClassifierGroups(groups) {
  groups.sort((a, b) => {
    const ca = classifierSortRank(a.classification);
    const cb = classifierSortRank(b.classification);
    if (ca !== cb) return ca - cb;
    return a.name.localeCompare(b.name, undefined, {
      numeric: true,
      sensitivity: "base",
    });
  });
  return groups;
}

// FLOORS built after the classifier is ready. Same groups as before (same
// engine call, ids tagged to the active model), only later. A build for an
// older model set is discarded (generation), and so is a result that arrives
// after a newer classifier build started.
async function buildFloorGroupsDeferred(gen) {
  const t0 = performance.now();
  const sources = floorSourceModels();
  state.classifierFloorSourceSig = floorSourceSignature(sources);
  state.classifierFloorSourceNames = floorSourceNames(sources);
  let floorGroups = [];
  try {
    const classGroups = state.classifierGroups.filter((g) => g.classification === "IFCCLASS");
    floorGroups = await buildFloorGroups(classGroups);
  } catch (err) {
    console.warn("[Classifier] floors failed:", err);
  }
  if ((state.classifierGeneration || 0) !== gen || !state.classifierReady) return;
  // floors are derived from the ACTIVE model's spatial structure; tag their
  // ids to that model so restrictions never leak onto other models
  for (const g of floorGroups) {
    if (!g.idsByModel && state.currentModel)
      g.idsByModel = new Map([[state.currentModel, g.ids]]);
  }
  const prev = state._classifierPrevChoice || { keys: new Set(), active: new Set() };
  let restricts = false;
  for (const g of floorGroups) {
    if (state.classifierGroupsByKey.has(g.key)) continue;
    state.classifierGroups.push(g);
    state.classifierGroupsByKey.set(g.key, g);
    if (classifierGroupDefaultOn(g, prev.keys, prev.active)) state.classifierActiveKeys.add(g.key);
    else restricts = true;
  }
  sortClassifierGroups(state.classifierGroups);
  state.classifierFloorsLoading = false;
  // an unchecked floor (kept, or one just removed) changes visibility
  if (restricts || state._classifierFloorsForceApply) await applyClassifierVisibility({ render: false });
  state._classifierFloorsForceApply = false;
  renderClassifierPanel();
  // the source changed while building (active model / discipline): redo
  if (floorSourceSignature() !== state.classifierFloorSourceSig) rebuildFloorGroups();
}

// Floors only: drop the current floor groups and build them again from the
// current source model(s). Floor choices survive by name.
function rebuildFloorGroups() {
  if (!state.classifierReady || state.classifierFloorsLoading) return;
  const old = state.classifierGroups.filter((g) => g.classification === "FLOORS");
  const keys = new Set(old.map((g) => g.key));
  const active = new Set(old.filter((g) => state.classifierActiveKeys.has(g.key)).map((g) => g.key));
  state._classifierFloorsForceApply = active.size < keys.size; // a floor was off
  state.classifierGroups = state.classifierGroups.filter((g) => g.classification !== "FLOORS");
  for (const k of keys) { state.classifierGroupsByKey.delete(k); state.classifierActiveKeys.delete(k); }
  state._classifierPrevChoice = { keys, active };
  state.classifierFloorsLoading = true;
  renderClassifierPanel();
  const gen = state.classifierGeneration || 0;
  setTimeout(() => { buildFloorGroupsDeferred(gen); }, 0);
}

// active model or a discipline changed: floors follow their source
window.addEventListener("coo-models-changed", () => {
  if (!state.classifierReady || state.classifierFloorsLoading) return;
  if (floorSourceSignature() === state.classifierFloorSourceSig) return;
  rebuildFloorGroups();
});

/**
 * Returns a stable sort priority for classifier group categories.
 */
function classifierSortRank(classification) {
  if (classification === "FLOORS") return 1;
  if (classification === "MODELS") return 2;
  return 0;
}

/**
 * Builds classifier groups based on IFC class/category membership.
 */
async function buildIfcClassGroups() {
  // v7 coordination: class groups span EVERY loaded model. localIds are only
  // unique per model, so each group keeps a per-model id map (idsByModel);
  // group.ids stays as the merged set for counts and legacy consumers, but
  // any visibility / colour application MUST go through idsByModel.
  // IFCSITE is NOT excluded: sites often carry real geometry (terrain) and
  // hiding them from the classifier made them invisible whenever any class
  // restriction was active (IFCSPACE defaults unchecked -> restriction on ->
  // site ids in no group -> hidden). The geometry-only filter below already
  // drops sites without geometry, so only real terrain produces a group.
  const SPATIAL_CONTAINERS = new Set([
    "IFCPROJECT",
    "IFCBUILDING",
    "IFCBUILDINGSTOREY",
  ]);

  const models = state.models.size
    ? [...state.models.values()].map((r) => r.model).filter(Boolean)
    : state.currentModel
      ? [state.currentModel]
      : [];

  const byClass = new Map(); // NAME -> Map(model -> Set)

  // every model scanned in parallel; models read before come from the cache
  const scans = await Promise.all(models.map((model) =>
    scanModelForClassifier(model).catch((err) => {
      console.warn("[Classifier] class groups failed for a model:", err);
      return null;
    })));
  models.forEach((model, i) => {
    const scan = scans[i];
    if (!scan) return;
    // geometry-only filter per model (drops IFCPERSON & friends)
    const geomIdSet = scan.geom;
    for (const [upper, ids] of Object.entries(scan.cats)) {
      if (SPATIAL_CONTAINERS.has(upper)) continue;
      const arr = geomIdSet ? ids.filter((id) => geomIdSet.has(id)) : ids;
      if (arr.length === 0) continue;
      if (!byClass.has(upper)) byClass.set(upper, new Map());
      byClass.get(upper).set(model, new Set(arr));
    }
  });

  const groups = [];
  for (const [name, idsByModel] of byClass) {
    const merged = new Set();
    for (const set of idsByModel.values()) for (const id of set) merged.add(id);
    groups.push({
      key: getClassifierKey("IFCCLASS", name),
      classification: "IFCCLASS",
      name,
      ids: merged,
      idsByModel,
      count: [...idsByModel.values()].reduce((n, s) => n + s.size, 0),
    });
  }
  return groups;
}

/**
 * Builds one classifier group per fragments model currently loaded in the scene.
 * The app currently loads one IFC model, but this path already reads
 * fragments.list so it can surface multiple models once multi-load is added.
 */
async function buildModelGroups(classGroups = []) {
  const groups = [];
  const models = getLoadedFragmentModels();

  // If fragments.list is not populated yet, still expose the current model.
  if (models.length === 0 && state.currentModel) {
    models.push({
      modelId: getModelRuntimeId(state.currentModel, 0),
      model: state.currentModel,
      index: 0,
    });
  }

  const currentModelIds = unionSets(classGroups.map((group) => group.ids));
  const idSets = await Promise.all(models.map((e) => (e.model ? getModelGeometryLocalIdSet(e.model) : null)));

  for (let mi = 0; mi < models.length; mi++) {
    const entry = models[mi];
    const model = entry.model;
    if (!model) continue;

    let ids = idSets[mi] || new Set();
    if (ids.size === 0 && model === state.currentModel) ids = currentModelIds;
    if (ids.size === 0) continue;

    const name = getModelDisplayName(model, entry.modelId, entry.index);
    const key = getClassifierKey("MODELS", `${entry.modelId || entry.index}`);
    groups.push({
      key,
      classification: "MODELS",
      name,
      ids,
      count: ids.size,
      model,
      modelId: entry.modelId,
    });
  }

  return groups;
}

/**
 * Returns the loaded fragments models as { modelId, model, index } entries.
 */
function getLoadedFragmentModels() {
  const entries = [];
  if (fragments?.list && typeof fragments.list[Symbol.iterator] === "function") {
    let index = 0;
    for (const [modelId, model] of fragments.list) {
      entries.push({ modelId: getModelRuntimeId(model, index, modelId), model, index });
      index += 1;
    }
  }
  return entries;
}

/**
 * Derives a stable runtime id for a fragments model.
 */
function getModelRuntimeId(model, index = 0, fallback = null) {
  return String(
    fallback ||
    model?.modelId ||
    model?.modelID ||
    model?.id ||
    model?.uuid ||
    model?.object?.uuid ||
    `model-${index + 1}`,
  );
}

/**
 * Builds the visible label for a model group.
 */
// Fragments model names/ids often carry a per-load uuid tail
// ("tower-3f9c2a1b-..."), which reads as noise in the UI. Strip full
// uuids and long hex tails; legit names with short hyphenated words stay.
function stripModelIdJunk(name) {
  return String(name || "")
    .replace(/[-_][0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}.*$/i, "")
    .replace(/[-_][0-9a-f]{12,}$/i, "");
}

function getModelDisplayName(model, modelId, index = 0) {
  // the registry knows which FILE produced this model — the only reliable
  // per-model name in a federation (state.loadedFile is frozen to the first
  // queued file and mislabels every other model)
  let regName = "";
  for (const rec of state.models.values()) {
    if (rec.model === model) { regName = rec.fileName || ""; break; }
  }
  const candidates = [
    regName,
    model?.name,
    model?.object?.name,
    model?.data?.name,
    model?.metadata?.name,
    modelId,
    state.currentModel === model ? state.loadedFile?.name : "",
  ];
  const name = candidates
    .map((value) => stripModelIdJunk(String(value || "").trim()))
    .find((value) => value && value !== "[object Object]");
  return name || `Model ${index + 1}`;
}

/**
 * Returns all local IDs with renderable geometry for one model.
 */
async function getModelGeometryLocalIdSet(model) {
  let scan;
  try { scan = await scanModelForClassifier(model); }
  catch (err) { console.warn("[Classifier] model scan failed:", err); return new Set(); }
  // NO early return on an empty set: models without rendered geometry
  // (openings/provision models) must fall back to the category scan,
  // otherwise they vanish from the classifier Models tab entirely
  if (scan.geom && scan.geom.size) return new Set(scan.geom);
  const ids = new Set();
  for (const localIds of Object.values(scan.cats)) for (const id of localIds) ids.add(id);
  return ids;
}

// Build the FLOORS classification from the model's spatial tree directly.
// Mirrors the approach the standalone IFC_Compare PoC uses
// (traverseTreeForLevels): one `getSpatialStructure` call, walk the nodes,
// collect every descendant ID under each IFCBUILDINGSTOREY. No
// per-item getItemsData, no relations crawl, no ensureStructureIndexes — the
// previous path's slowness all came from those.
//
// Falls back to the OBC classifier and the spatial-index path only when the
// spatial structure is unavailable or yields zero storeys.
/**
 * Builds floor/storey groups from the spatial tree, with fallbacks when needed.
 */
async function buildFloorGroups(classGroups = []) {
  const storeyGroups = await buildIfcBuildingStoreyGroups();
  if (storeyGroups.length > 0) return storeyGroups;

  const layerGroups = await buildLayerGroups(classGroups);
  if (layerGroups.length > 0) return layerGroups;

  const groups = [];
  await ensureStructureIndexes();
  const index = state.spatialIndex;
  if (!index) return groups;

  const floorMap = new Map();
  collectFloorsFromSpatialTree(index.spatialTree, floorMap);

  if (floorMap.size === 0 && index.categoryById instanceof Map) {
    for (const [id, category] of index.categoryById) {
      if (
        !String(category || "")
          .toUpperCase()
          .includes("STOREY")
      )
        continue;
      const ids = collectDescendantIdsFromIndex(id, index);
      if (ids.size > 0) floorMap.set(id, { id, ids });
    }
  }

  const floorIds = [...floorMap.keys()];
  const floorProps =
    floorIds.length && typeof state.currentModel?.getItemsData === "function"
      ? await state.currentModel.getItemsData(floorIds, {
        attributesDefault: true,
      })
      : await Promise.all(
        floorIds.map((id) => getProperties(state.currentModel, id)),
      );

  for (let i = 0; i < floorIds.length; i++) {
    const id = floorIds[i];
    const floor = floorMap.get(id);
    const props = floorProps[i];
    const name =
      readAttr(props, "Name") ||
      readAttr(props, "LongName") ||
      floor.name ||
      `Floor #${id}`;
    const ids = floor.ids;
    if (ids.size === 0) continue;
    const key = getClassifierKey("FLOORS", `${name}#${id}`);
    groups.push({ key, classification: "FLOORS", name, ids, count: ids.size });
  }

  return groups;
}

/**
 * Builds groups for IFCBUILDINGSTOREY elements and their descendants.
 */
async function buildIfcBuildingStoreyGroups() {
  const groups = await buildSourceStoreyGroups(floorSourceModels());
  if (groups.length > 0) return groups;
  return buildIfcBuildingStoreyGroupsEngine();
}

// FLOORS source: the architectural model(s) (discipline ARC, set or guessed
// from the name). No architectural model → the active model only.
function floorSourceModels() {
  const recs = [...state.models.values()].filter((r) => r?.model);
  const arc = recs.filter(isArchitecturalRec);
  const list = arc.length ? arc.map((r) => r.model) : state.currentModel ? [state.currentModel] : [];
  return [...new Set(list)];
}

function floorSourceSignature(models = floorSourceModels()) {
  return models.map((m) => m?.modelId || "").join("|");
}

function floorSourceNames(models) {
  const names = [];
  for (const m of models) {
    const rec = [...state.models.values()].find((r) => r.model === m);
    names.push(rec?.fileName || m?.modelId || "");
  }
  return names.filter(Boolean);
}

// IFCBUILDINGSTOREY -> ContainsElements, per source model. Same membership
// as the engine's byIfcBuildingStorey (grouped by storey Name), but only for
// the given models and without loading every contained element's attributes.
async function buildSourceStoreyGroups(models) {
  const byName = new Map(); // name -> Map(model -> Set(localId))
  const relIds = (items) => {
    let n = 0;
    for (const it of items || []) {
      const rel = it?.ContainsElements;
      if (Array.isArray(rel)) for (const r of rel) if (r?._localId && "value" in r._localId) n++;
    }
    return n;
  };
  await Promise.all(models.map(async (m) => {
    if (!m || typeof m.getItemsData !== "function") return;
    let storeys = [];
    try { storeys = await classIdsFromScan(m, "IFCBUILDINGSTOREY"); } catch (err) { return; }
    if (!storeys.length) return;
    const read = (attrs) => m.getItemsData(storeys, {
      attributesDefault: true,
      relations: { ContainsElements: { attributes: attrs, relations: false } },
    });
    let items = [];
    try {
      items = await read(false);
      // some engine builds drop _localId without attributes: full read
      if (!relIds(items)) items = await read(true);
    } catch (err) {
      console.warn("[Classifier] storeys failed:", err);
      return;
    }
    for (const it of items || []) {
      const name = readAttr(it, "Name");
      const rel = it?.ContainsElements;
      if (!name || !Array.isArray(rel)) continue;
      if (!byName.has(name)) byName.set(name, new Map());
      const perModel = byName.get(name);
      if (!perModel.has(m)) perModel.set(m, new Set());
      const set = perModel.get(m);
      for (const r of rel) {
        const id = Number(r?._localId?.value);
        if (Number.isFinite(id)) set.add(id);
      }
    }
  }));
  const groups = [];
  for (const [name, idsByModel] of byName) {
    const ids = new Set();
    for (const s of idsByModel.values()) for (const id of s) ids.add(id);
    if (ids.size === 0) continue;
    groups.push({
      key: getClassifierKey("FLOORS", name),
      classification: "FLOORS",
      name,
      ids,
      idsByModel,
      count: [...idsByModel.values()].reduce((n, s) => n + s.size, 0),
    });
  }
  return groups;
}

// engine fallback (all models), used only when the own query finds nothing
async function buildIfcBuildingStoreyGroupsEngine() {
  const groups = [];
  if (typeof classifier?.byIfcBuildingStorey !== "function") return groups;

  try {
    classifier.list?.delete?.("FLOORS");
    await classifier.byIfcBuildingStorey({ classificationName: "FLOORS" });
    const floors = classifier.list?.get?.("FLOORS");
    if (!floors) return groups;

    const floorEntries = [...floors];
    const maps = await Promise.all(floorEntries.map(([, groupData]) =>
      typeof groupData?.get === "function" ? groupData.get() : groupData?.map));
    for (let fi = 0; fi < floorEntries.length; fi++) {
      const name = floorEntries[fi][0];
      const ids = modelIdMapToLocalIdSet(maps[fi]);
      if (!name || ids.size === 0) continue;
      const key = getClassifierKey("FLOORS", name);
      groups.push({
        key,
        classification: "FLOORS",
        name,
        ids,
        count: ids.size,
      });
    }
  } catch (err) {
    console.warn("[Classifier] IfcBuildingStorey failed:", err);
  }

  return groups;
}

/**
 * Builds layer groups using class groups and layer attribution fallbacks.
 */
async function buildLayerGroups(classGroups) {
  const directGroups = await buildLayerGroupsFromAttributes();
  if (directGroups.length > 0) return directGroups;

  const groups = [];
  const candidateIds = unionSets(classGroups.map((group) => group.ids));
  if (
    !candidateIds ||
    candidateIds.size === 0 ||
    typeof state.currentModel?.getItemsData !== "function"
  ) {
    return groups;
  }

  const byLayer = new Map();
  const ids = [...candidateIds];
  const chunkSize = 1500;
  for (let i = 0; i < ids.length; i += chunkSize) {
    const chunk = ids.slice(i, i + chunkSize);
    const items = await state.currentModel.getItemsData(chunk, {
      attributesDefault: true,
      relations: {
        IsDefinedBy: { attributes: true, relations: true },
        DefinesOccurrence: { attributes: true, relations: true },
        DefinesOcurrence: { attributes: true, relations: true },
      },
    });
    for (let j = 0; j < chunk.length; j++) {
      const layer = readLayerName(items[j]);
      if (!layer) continue;
      if (!byLayer.has(layer)) byLayer.set(layer, new Set());
      byLayer.get(layer).add(chunk[j]);
    }
  }

  for (const [name, idsSet] of byLayer) {
    const key = getClassifierKey("FLOORS", name);
    groups.push({
      key,
      classification: "FLOORS",
      name,
      ids: idsSet,
      count: idsSet.size,
    });
  }

  return groups;
}

/**
 * Builds layer groups by reading layer-related attributes directly from model data.
 */
async function buildLayerGroupsFromAttributes() {
  const groups = [];
  if (typeof state.currentModel?.getAttributesUniqueValues !== "function")
    return groups;

  try {
    const result = await state.currentModel.getAttributesUniqueValues([
      { key: "Layer", get: /^Layer$/i, categories: [/^IFC/i] },
    ]);
    const rows = Object.values(result || {}).flat();
    for (const row of rows) {
      const name = classifierValueToLabel(row?.value);
      const ids = new Set(
        (row?.localIds || []).map(Number).filter(Number.isFinite),
      );
      if (!name || ids.size === 0) continue;
      const key = getClassifierKey("FLOORS", name);
      groups.push({
        key,
        classification: "FLOORS",
        name,
        ids,
        count: ids.size,
      });
    }
  } catch (err) {
    console.warn("[Classifier] layer attributes failed:", err);
  }

  return groups;
}

/**
 * Extracts a displayable layer name from an IFC item when available.
 */
function readLayerName(item) {
  const value = readClassifierValue(item, [
    "Layer",
    "layer",
    "LayerName",
    "layerName",
  ]);
  if (!value || value === "$") return "";
  return value;
}

/**
 * Reads a classifier value from direct or nested properties using a list of possible keys.
 */
function readClassifierValue(item, keys) {
  if (!item) return "";
  for (const key of keys) {
    const value = classifierValueToLabel(item[key]);
    if (value) return value;
  }

  const attributes = item.Attributes || item.attributes;
  if (Array.isArray(attributes)) {
    for (const attr of attributes) {
      const name = classifierValueToLabel(attr?.Name || attr?.name);
      if (!keys.some((key) => key.toLowerCase() === name.toLowerCase()))
        continue;
      const value = classifierValueToLabel(
        attr?.Value || attr?.value || attr?.NominalValue,
      );
      if (value) return value;
    }
  }

  const nested = findNestedClassifierValue(item, keys);
  if (nested) return nested;

  return "";
}

/**
 * Recursively searches nested objects for a classifier value while avoiding cycles.
 */
function findNestedClassifierValue(value, keys, depth = 4, seen = new Set()) {
  if (!value || typeof value !== "object" || depth < 0 || seen.has(value))
    return "";
  seen.add(value);

  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findNestedClassifierValue(item, keys, depth - 1, seen);
      if (found) return found;
    }
    return "";
  }

  for (const [key, child] of Object.entries(value)) {
    if (keys.some((name) => name.toLowerCase() === key.toLowerCase())) {
      const label = classifierValueToLabel(child);
      if (label) return label;
    }
  }

  for (const child of Object.values(value)) {
    const found = findNestedClassifierValue(child, keys, depth - 1, seen);
    if (found) return found;
  }

  return "";
}

/**
 * Converts raw classifier values into readable labels.
 */
function classifierValueToLabel(value) {
  const raw = unwrapValue(value);
  if (raw == null || raw === "$") return "";
  if (Array.isArray(raw)) {
    return raw.map(classifierValueToLabel).filter(Boolean).join(", ");
  }
  if (typeof raw === "object") {
    const nested =
      raw.Name ?? raw.name ?? raw.Value ?? raw.value ?? raw.NominalValue;
    if (nested !== undefined) return classifierValueToLabel(nested);
    return "";
  }
  return String(raw).trim();
}

/**
 * Walks the spatial structure and collects building-storey groups.
 */
function collectFloorsFromSpatialTree(tree, floorMap) {
  const roots = Array.isArray(tree) ? tree : [tree];
  for (const node of roots) collectFloorsFromSpatialNode(node, floorMap);
}

/**
 * Recursively collects floor descendants from one spatial node.
 */
function collectFloorsFromSpatialNode(node, floorMap) {
  if (!node) return new Set();
  const id = asLocalId(node.localId);
  const category = String(node.category || "").toUpperCase();
  const children = Array.isArray(node.children) ? node.children : [];
  const descendantIds = new Set();

  for (const child of children) {
    const childIds = collectFloorsFromSpatialNode(child, floorMap);
    for (const childId of childIds) descendantIds.add(childId);
  }

  if (id != null) descendantIds.add(id);

  if (id != null && category.includes("STOREY")) {
    const ids = new Set(descendantIds);
    ids.delete(id);
    floorMap.set(id, { id, name: node.name || node.Name || null, ids });
  }

  return descendantIds;
}

/**
 * Collects all descendants below a root ID from the spatial index.
 */
function collectDescendantIdsFromIndex(rootId, index) {
  const ids = new Set();
  const queue = [
    ...(index.aggMap?.get(rootId) || []),
    ...(index.containerMap?.get(rootId) || []),
  ];

  while (queue.length) {
    const id = queue.shift();
    if (ids.has(id)) continue;
    ids.add(id);
    queue.push(...(index.aggMap?.get(id) || []));
    queue.push(...(index.containerMap?.get(id) || []));
  }

  return ids;
}

/**
 * Builds the unique key used to identify classifier filters.
 */
function getClassifierKey(classification, name) {
  return `${classification}::${name}`;
}

/**
 * Converts a model-id map returned by ThatOpen components into a set of local express IDs.
 */
function modelIdMapToLocalIdSet(modelIdMap) {
  const ids = new Set();
  if (!modelIdMap || typeof modelIdMap !== "object") return ids;

  for (const localIds of Object.values(modelIdMap)) {
    if (!localIds || typeof localIds[Symbol.iterator] !== "function") continue;
    for (const id of localIds) {
      const localId = Number(id);
      if (Number.isFinite(localId)) ids.add(localId);
    }
  }

  return ids;
}

/**
 * Renders the classifier tabs, groups, colour controls, checkboxes, and status text.
 */
function renderClassifierPanel() {
  if (!classifierPopupContent) return;
  // the scrollable node is the INNER .classifier-groups div, rebuilt on
  // every render; without restoring its scrollTop every colour pick,
  // eye toggle or group collapse snapped the list back to the top
  const keepScroll =
    classifierPopupContent.querySelector(".classifier-groups")?.scrollTop || 0;
  const restoreScroll = () => {
    const g = classifierPopupContent.querySelector(".classifier-groups");
    if (g && keepScroll) g.scrollTop = keepScroll;
  };

  if (!state.currentModel || !state.modelLoaded) {
    classifierPopupContent.innerHTML =
      '<p class="text-slate-400 italic text-center py-8">' + escapeHtml(uiText("vclsNoModelLoaded", "No model loaded")) + '</p>';
    return;
  }

  if (state.classifierBuilding) {
    classifierPopupContent.innerHTML =
      '<p class="text-slate-400 italic text-center py-8">' + escapeHtml(uiText("vclsBuildingClassifier", "Building classifier...")) + '</p>';
    return;
  }

  if (!state.classifierReady) {
    classifierPopupContent.innerHTML =
      '<p class="text-slate-400 italic text-center py-8">' + escapeHtml(uiText("vclsClassifierNotReady", "Classifier not ready")) + '</p>';
    return;
  }

  const mode = state.classifierMode;
  const groups = state.classifierGroups.filter(
    (group) => group.classification === mode,
  );
  const active = groups.filter((group) =>
    state.classifierActiveKeys.has(group.key),
  ).length;

  let html = "";
  html += '<div class="classifier-tabs">';
  html += renderClassifierTab("IFCCLASS", "boxes", "IFCCLASS");
  html += renderClassifierTab("FLOORS", "layers", "FLOORS");
  html += renderClassifierTab("MODELS", "box", uiText("vclsModels", "Models"));
  html += "</div>";
  html += '<div class="classifier-groups">';
  html += '<div class="classifier-section">';
  html += '<div class="classifier-section-title">';
  html += '<div class="classifier-section-heading">';
  if (groups.length > 0) {
    html += renderClassifierModeColorButton(mode, groups);
  }
  html += '<span>' + escapeHtml(getClassifierModeLabel(mode)) + '</span>';
  html += '</div>';
  html +=
    '<span class="classifier-section-count">' +
    active +
    "/" +
    groups.length +
    "</span>";
  html += "</div>";

  if (mode === "FLOORS" && state.classifierFloorSourceNames?.length && !state.classifierFloorsLoading) {
    const names = state.classifierFloorSourceNames.join(", ");
    html +=
      '<p class="text-[10px] text-slate-400 px-2 pb-1 truncate" title="' + escapeHtml(names) + '">' +
      escapeHtml(uiText("vclsFloorsFrom", "From: {names}", { names })) + '</p>';
  }
  if (groups.length === 0 && mode === "FLOORS" && state.classifierFloorsLoading) {
    html +=
      '<p class="text-slate-400 italic text-center py-8">' + escapeHtml(uiText("vclsLoadingFloors", "Loading floors…")) + '</p>';
  } else if (groups.length === 0) {
    html +=
      '<p class="text-slate-400 italic text-center py-8">' + escapeHtml(uiText("vclsNoGroupsFound", "No groups found")) + '</p>';
  } else {
    const allChecked = active === groups.length ? " checked" : "";
    html +=
      '<label class="classifier-row classifier-row-all" title="' + escapeHtml(uiText("vclsToggleAll", "Toggle all")) + '">';
    html += '<span class="classifier-color-spacer" aria-hidden="true"></span>';
    html +=
      '<input type="checkbox" data-classifier-toggle-all="' +
      escapeHtml(mode) +
      '"' +
      allChecked +
      ">";
    html += '<span class="classifier-row-name">' + escapeHtml(uiText("vclsToggleAll", "Toggle all")) + '</span>';
    html += '<span class="classifier-row-count">' + active + "</span>";
    html += "</label>";
    for (const group of groups) {
      const checked = state.classifierActiveKeys.has(group.key)
        ? " checked"
        : "";
      const rowClass =
        group.classification === "MODELS"
          ? "classifier-row classifier-row-model"
          : "classifier-row";
      html += '<div class="' + rowClass + '" title="' + escapeHtml(group.name) + '">';
      html += renderClassifierColorPicker(group);
      html +=
        '<input type="checkbox" aria-label="' +
        escapeHtml(uiText("vclsToggle", "Toggle {name}", { name: group.name })) +
        '" data-classifier-key="' +
        escapeHtml(group.key) +
        '"' +
        checked +
        ">";
      html +=
        '<span class="classifier-row-name">' +
        escapeHtml(group.name) +
        "</span>";
      if (group.classification === "MODELS") {
        html += renderClassifierModelTagSelect(group);
      }
      html += '<span class="classifier-row-count">' + group.count + "</span>";
      html += "</div>";
    }
  }

  html += "</div>";
  html += "</div>";
  html +=
    '<div class="classifier-status">' +
    escapeHtml(getClassifierStatusText()) +
    "</div>";
  classifierPopupContent.innerHTML = html;
  restoreScroll();
  if (window.lucide) window.lucide.createIcons();
  classifierPopupContent
    .querySelectorAll("[data-classifier-toggle-all]")
    .forEach((input) => {
      input.indeterminate = active > 0 && active < groups.length;
    });
  bindClassifierPanel();
}

/**
 * Returns the user-facing label for a classifier mode.
 */
function getClassifierModeLabel(mode) {
  if (mode === "MODELS") return uiText("vclsModels", "Models");
  return mode;
}

/**
 * Renders the model discipline tag selector used by the Models classifier tab.
 */
function renderClassifierModelTagSelect(group) {
  const selectedCode = getClassifierModelTagCode(group);
  const selectedTag = MODEL_TAGS_BY_CODE.get(selectedCode);
  let html =
    '<select class="classifier-model-tag-select" data-classifier-model-tag="' +
    escapeHtml(group.key) +
    '" title="' + escapeHtml(uiText("vclsAssignAModelDiscipline", "Assign a model discipline tag")) + '">';
  html += '<option value="">' + escapeHtml(uiText("vclsTag", "Tag…")) + '</option>';

  for (const tag of MODEL_TAG_DEFINITIONS_SORTED) {
    const selected = tag.code === selectedCode ? " selected" : "";
    html +=
      '<option value="' +
      escapeHtml(tag.code) +
      '"' +
      selected +
      '>' +
      escapeHtml(tag.code) +
      "</option>";
  }

  html += "</select>";

  if (selectedTag) {
    html +=
      '<span class="classifier-model-tag-hint" title="' +
      escapeHtml(selectedTag.code + ": " + selectedTag.label + " → " + selectedTag.color) +
      '">' +
      escapeHtml(selectedTag.code) +
      "</span>";
  }

  return html;
}

/**
 * Renders the circular material-colour selector for one classifier group.
 */
function renderClassifierColorPicker(group) {
  const selected = state.classifierColorOverrides.get(group.key) || null;
  const isOpen = state.classifierPaletteOpenKey === group.key;
  const triggerClass = selected
    ? "classifier-color-trigger"
    : "classifier-color-trigger is-original";
  const triggerStyle = selected ? ' style="--classifier-color: ' + escapeHtml(selected) + '"' : "";
  const triggerTitle = selected
    ? uiText("vclsMaterialOverrideClickTo", "Material override: {color}. Click to change.", { color: selected })
    : uiText("vclsOriginalMaterialClickTo", "Original material. Click to choose a colour.");

  let html = '<div class="classifier-color-picker">';
  html +=
    '<button type="button" class="' +
    triggerClass +
    '" data-classifier-color-menu="' +
    escapeHtml(group.key) +
    '" title="' +
    escapeHtml(triggerTitle) +
    '"' +
    triggerStyle +
    ' aria-label="Select material colour for ' +
    escapeHtml(group.name) +
    '"></button>';

  if (isOpen) {
    html += '<div class="classifier-color-palette" role="listbox">';
    for (const option of CLASSIFIER_COLOR_PALETTE) {
      const isOriginal = option.value === CLASSIFIER_ORIGINAL_MATERIAL;
      const isSelected = isOriginal ? !selected : selected === option.value;
      const classes = [
        "classifier-color-option",
        isOriginal ? "is-original" : "",
        isSelected ? "selected" : "",
      ]
        .filter(Boolean)
        .join(" ");
      const style = isOriginal
        ? ""
        : ' style="--classifier-color: ' + escapeHtml(option.value) + '"';
      html +=
        '<button type="button" class="' +
        classes +
        '" data-classifier-color-key="' +
        escapeHtml(group.key) +
        '" data-classifier-color-value="' +
        escapeHtml(option.value) +
        '" title="' +
        escapeHtml(option.label) +
        '"' +
        style +
        ' aria-label="' +
        escapeHtml(option.label) +
        '"></button>';
    }
    html += "</div>";
  }

  html += "</div>";
  return html;
}

/**
 * Creates one classifier tab button for the provided mode.
 */
function renderClassifierTab(mode, icon, label) {
  const active = state.classifierMode === mode ? " active" : "";
  return (
    '<button class="classifier-tab' +
    active +
    '" data-classifier-mode="' +
    escapeHtml(mode) +
    '">' +
    '<i data-lucide="' +
    escapeHtml(icon) +
    '" class="w-4 h-4"></i>' +
    "<span>" +
    escapeHtml(label) +
    "</span>" +
    "</button>"
  );
}

/**
 * Attaches click/change handlers to rendered classifier panel controls.
 */
function bindClassifierPanel() {
  classifierPopupContent
    .querySelectorAll("[data-classifier-mode]")
    .forEach((button) => {
      button.addEventListener("click", (e) => {
        state.classifierMode =
          e.currentTarget.getAttribute("data-classifier-mode") || "IFCCLASS";
        state.classifierPaletteOpenKey = null;
        renderClassifierPanel();
      });
    });

  classifierPopupContent
    .querySelectorAll("[data-classifier-key]")
    .forEach((input) => {
      input.addEventListener("change", (e) => {
        const key = e.currentTarget.getAttribute("data-classifier-key");
        setClassifierKeyActive(key, e.currentTarget.checked).catch((err) =>
          console.warn("[Classifier] visibility failed:", err),
        );
      });
    });

  classifierPopupContent
    .querySelectorAll("[data-classifier-toggle-all]")
    .forEach((input) => {
      input.addEventListener("change", (e) => {
        const mode = e.currentTarget.getAttribute("data-classifier-toggle-all");
        setClassifierModeActive(mode, e.currentTarget.checked).catch((err) =>
          console.warn("[Classifier] toggle all failed:", err),
        );
      });
    });

  classifierPopupContent
    .querySelectorAll("[data-classifier-model-tag]")
    .forEach((select) => {
      select.addEventListener("change", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const key = e.currentTarget.getAttribute("data-classifier-model-tag");
        const tagCode = e.currentTarget.value || MODEL_TAG_NONE;
        setClassifierModelTag(key, tagCode).catch((err) =>
          console.warn("[Classifier] model tag update failed:", err),
        );
      });
    });

  classifierPopupContent
    .querySelectorAll("[data-classifier-color-menu]")
    .forEach((button) => {
      button.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const key = e.currentTarget.getAttribute("data-classifier-color-menu");
        state.classifierPaletteOpenKey =
          state.classifierPaletteOpenKey === key ? null : key;
        renderClassifierPanel();
      });
    });

  classifierPopupContent
    .querySelectorAll("[data-classifier-color-value]")
    .forEach((button) => {
      button.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const key = e.currentTarget.getAttribute("data-classifier-color-key");
        const value = e.currentTarget.getAttribute(
          "data-classifier-color-value",
        );
        setClassifierGroupColor(key, value).catch((err) =>
          console.warn("[Classifier] material override failed:", err),
        );
      });
    });

  classifierPopupContent
    .querySelectorAll("[data-classifier-color-mode]")
    .forEach((button) => {
      button.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const mode = e.currentTarget.getAttribute("data-classifier-color-mode");
        toggleClassifierModeColors(mode).catch((err) =>
          console.warn("[Classifier] colour mode toggle failed:", err),
        );
      });
    });
}

/**
 * Assigns a discipline tag to one model row and refreshes its stable colour if active.
 */
async function setClassifierModelTag(key, tagCode) {
  if (!key || !state.classifierGroupsByKey.has(key)) return;
  const group = state.classifierGroupsByKey.get(key);
  if (group?.classification !== "MODELS") return;

  const normalized = String(tagCode || "").toUpperCase();
  if (normalized && !MODEL_TAGS_BY_CODE.has(normalized)) return;

  state.classifierModelTags.set(key, normalized);

  // mirror into the registry record so the Models panel shows the same tag
  const grp = state.classifierGroupsByKey.get(key);
  if (grp?.model) {
    for (const rec of state.models.values()) {
      if (rec.model === grp.model) {
        rec.tag = normalized;
        if (!cdeRecordDiscipline(rec.fileName, normalized)) window.__cooProject?.rememberTag?.(rec.fileName, normalized);
        break;
      }
    }
    window.dispatchEvent(new CustomEvent("coo-models-changed"));
  }

  if (state.classifierColorOverrides.has(key)) {
    const index = state.classifierGroups
      .filter((item) => item.classification === "MODELS")
      .findIndex((item) => item.key === key);
    state.classifierColorOverrides.set(
      key,
      getClassifierModelStableColor(group, Math.max(index, 0)),
    );
    await withClassifierColorLock(() => applyClassifierMaterialOverrides());
  }

  renderClassifierPanel();
}

/**
 * Returns the selected or inferred discipline tag code for a model classifier group.
 */
function getClassifierModelTagCode(group) {
  if (!group || group.classification !== "MODELS") return "";
  if (state.classifierModelTags.has(group.key)) {
    return state.classifierModelTags.get(group.key) || "";
  }
  return inferModelTagCode(group.name);
}

/**
 * Model discipline guessed from a file or folder name (shared rule in
 * js/common.js: whole tokens only, multi-word keywords first).
 */
function inferModelTagCode(name) {
  return SHARED_DISCIPLINES ? SHARED_DISCIPLINES.infer(name) : "";
}

/**
 * Returns the deterministic colour used by the Color Models toggle.
 */
function getClassifierModelStableColor(group, index = 0) {
  const tagCode = getClassifierModelTagCode(group);
  const tag = MODEL_TAGS_BY_CODE.get(tagCode);
  if (tag?.color) return tag.color;
  return CLASSIFIER_ASSIGNABLE_COLORS[index % CLASSIFIER_ASSIGNABLE_COLORS.length];
}

/**
 * Assigns or clears the material override colour of one classifier group.
 */
async function setClassifierGroupColor(key, value) {
  return withClassifierColorLock(() => setClassifierGroupColorImpl(key, value));
}

async function setClassifierGroupColorImpl(key, value) {
  if (!key || !state.classifierGroupsByKey.has(key)) return;

  if (!value || value === CLASSIFIER_ORIGINAL_MATERIAL) {
    state.classifierColorOverrides.delete(key);
  } else {
    state.classifierColorOverrides.set(key, value);
  }

  state.classifierPaletteOpenKey = null;
  await applyClassifierMaterialOverrides();
  renderClassifierPanel();
}

/**
 * Renders the bulk colour toggle for IFC classes, floors, and models.
 */
function renderClassifierModeColorButton(mode, groups) {
  const isSupported =
    mode === "IFCCLASS" || mode === "FLOORS" || mode === "MODELS";
  if (!isSupported || groups.length === 0) return "";

  const areColored = areClassifierModeGroupsColored(mode);
  const label = getClassifierModeColorButtonLabel(mode);
  const title = areColored
    ? getClassifierModeColorResetTitle(mode)
    : getClassifierModeColorApplyTitle(mode);
  const buttonClass = areColored
    ? "classifier-color-mode-btn active"
    : "classifier-color-mode-btn";

  return (
    '<button type="button" class="' +
    buttonClass +
    '" data-classifier-color-mode="' +
    escapeHtml(mode) +
    '" title="' +
    escapeHtml(title) +
    '">' +
    escapeHtml(label) +
    "</button>"
  );
}

/**
 * Returns the bulk colour action label for one classifier mode.
 */
function getClassifierModeColorButtonLabel(mode) {
  if (mode === "FLOORS") return uiText("vclsColorFloors", "Color floors");
  if (mode === "MODELS") return uiText("vclsColorModels", "Color Models");
  return uiText("vclsColorClasses", "Color classes");
}

/**
 * Returns the tooltip used before applying bulk colours to one classifier mode.
 */
function getClassifierModeColorApplyTitle(mode) {
  if (mode === "FLOORS") return uiText("vclsAssignADifferentColour", "Assign a different colour to every floor");
  if (mode === "MODELS") return uiText("vclsAssignADifferentColour2", "Assign a different colour to every loaded model");
  return uiText("vclsAssignADifferentColour3", "Assign a different colour to every IFC class");
}

/**
 * Returns the tooltip used when resetting bulk colours for one classifier mode.
 */
function getClassifierModeColorResetTitle(mode) {
  if (mode === "FLOORS") return uiText("vclsReturnFloorsToOriginal", "Return floors to original model materials");
  if (mode === "MODELS") return uiText("vclsReturnModelsToOriginal", "Return models to original model materials");
  return uiText("vclsReturnClassesToOriginal", "Return classes to original model materials");
}

/**
 * Returns true when every group in the current mode has a material override.
 */
function areClassifierModeGroupsColored(mode) {
  const groups = state.classifierGroups.filter(
    (group) => group.classification === mode,
  );
  return (
    groups.length > 0 &&
    groups.every((group) => state.classifierColorOverrides.has(group.key))
  );
}

/**
 * Serializes classifier colour mutations. Rapid on/off toggles were racing:
 * each is async (awaits setColor/resetHighlight), so two overlapping runs
 * left the highlight/colour tracking desynced and paint stopped applying.
 * All colour entry points now queue on this single chain.
 */
let classifierColorChain = Promise.resolve();
function withClassifierColorLock(fn) {
  const next = classifierColorChain.then(fn, fn);
  // Swallow errors on the chain so one failure can't poison later tasks.
  classifierColorChain = next.then(
    () => { },
    () => { },
  );
  return next;
}

/**
 * Toggles predefined colours for every classifier group in one mode.
 * If all groups in that mode are already coloured, it restores them to original material.
 */
async function toggleClassifierModeColors(mode) {
  return withClassifierColorLock(() => toggleClassifierModeColorsImpl(mode));
}

async function toggleClassifierModeColorsImpl(mode) {
  const groups = state.classifierGroups.filter(
    (group) => group.classification === mode,
  );
  if (groups.length === 0) return;

  const wasActive = areClassifierModeGroupsColored(mode);

  // The three global colourings (classes / floors / models) are mutually
  // exclusive — and they also supersede any manual per-group colours. Clear
  // every existing classifier colour first so two can never be active at once.
  state.classifierColorOverrides.clear();

  if (!wasActive) {
    groups.forEach((group, index) => {
      const color =
        mode === "MODELS"
          ? getClassifierModelStableColor(group, index)
          : CLASSIFIER_ASSIGNABLE_COLORS[index % CLASSIFIER_ASSIGNABLE_COLORS.length];
      state.classifierColorOverrides.set(group.key, color);
    });
  }

  state.classifierPaletteOpenKey = null;
  await applyClassifierMaterialOverrides();
  renderClassifierPanel();
}

/**
 * Rebuilds all classifier material overrides from the selected group colours.
 */
async function applyClassifierMaterialOverrides({ refresh = true } = {}) {
  const defaultModel = state.currentModel;
  if (!defaultModel) return;

  // Any colour change invalidates in-flight / pending tile re-applies: bump the
  // epoch and cancel the timer so a stale re-apply can never repaint after a
  // reset (the cause of "turned off but elements stay coloured").
  colorEpoch++;
  if (colorReapplyTimer) {
    window.clearTimeout(colorReapplyTimer);
    colorReapplyTimer = null;
  }

  // Single-writer policy with the Filter panel: whichever system colours
  // last clears the other's paint first. (applyFilterColors calls back into
  // this function only AFTER emptying classifierColorOverrides, so the two
  // can never recurse.)
  if (
    state.classifierColorOverrides.size > 0 &&
    state.filterColoredExpressIDs.size > 0
  ) {
    await clearFilterColors({ render: true });
  }

  const previouslyColouredByModel = new Map();
  for (const token of state.classifierColoredExpressIDs) {
    const { model, id } = parseClassifierColoredToken(token);
    if (!model || !Number.isFinite(id)) continue;
    if (model === defaultModel && state.highlightedExpressIDs.includes(id)) continue;
    if (!previouslyColouredByModel.has(model)) previouslyColouredByModel.set(model, []);
    previouslyColouredByModel.get(model).push(id);
  }

  for (const [model, ids] of previouslyColouredByModel) {
    if (ids.length === 0) continue;
    // Clear via resetHighlight(): on this streamed-fragments build it triggers
    // a tile REBATCH that repaints these items in their original material,
    // which is what actually wipes colour off already-built tiles on big
    // models. resetColor() only strips the colour key at the data level and
    // does NOT rebatch built tiles here, so the colour lingers — and running it
    // first even neutralises the resetHighlight() that follows. So use
    // resetHighlight() as the clear, falling back to resetColor() only when the
    // engine build lacks it. (Colours are still APPLIED with setColor().)
    if (typeof model.resetHighlight === "function") await model.resetHighlight(ids);
    else if (typeof model.resetColor === "function") await model.resetColor(ids);
  }
  state.classifierColoredExpressIDs.clear();

  for (const group of state.classifierGroups) {
    const color = state.classifierColorOverrides.get(group.key);
    if (!color || group.ids.size === 0) continue;
    // v7: paint per model — a group's merged id set must never be applied
    // to a single model (localIds collide across models)
    const perModel = group.idsByModel
      ? [...group.idsByModel.entries()].map(([m, s]) => [m, [...s]])
      : [[group.model || defaultModel, [...group.ids]]];
    for (const [model, ids] of perModel) {
      if (!ids.length || !model) continue;
      // Apply via highlight(), NOT setColor(). The highlight registry lives in
      // the worker and is honoured every time a tile is (re)built, so colours
      // SURVIVE tile streaming — items culled on zoom-in come back coloured on
      // zoom-out, with no re-apply loop needed. setColor state does not survive
      // tile rebuilds here (colour lost on zoom) and repeated re-issuing of it
      // eventually corrupted the engine's colour bookkeeping ("stops working
      // after a few zoom cycles"). This is the same mechanism the selection
      // uses, which is why selection always survives zooming.
      if (typeof model?.highlight === "function") {
        await model.highlight(ids, getClassifierHighlightMaterial(color));
      } else if (typeof model?.setColor === "function") {
        await model.setColor(ids, new THREE.Color(color)); // legacy fallback
      } else {
        continue;
      }
      ids.forEach((id) =>
        state.classifierColoredExpressIDs.add(makeClassifierColoredToken(model, id)),
      );
    } // end per-model paint
  }

  if (state.highlightedExpressIDs.length > 0 && typeof defaultModel.setColor === "function") {
    await defaultModel.setColor(state.highlightedExpressIDs, selectionMaterial.color);
    if (defaultModel.highlight) {
      await defaultModel.highlight(state.highlightedExpressIDs, selectionMaterial);
    }
  }

  // Keep the id→colour map fresh (used to restore group colours on deselect).
  rebuildClassifierColorIdMap();

  if (refresh) {
    updateFragments(true);
    seedColorReapplyBaseline();
  }
}

/**
 * Encodes a coloured element so future multi-model support can reset colours per model.
 */
function makeClassifierColoredToken(model, id) {
  if (model === state.currentModel) return String(id);
  return `${getModelRuntimeId(model)}::${id}`;
}

/**
 * Decodes a coloured element token into its model and local ID.
 */
function parseClassifierColoredToken(token) {
  const raw = String(token);
  if (!raw.includes("::")) {
    return { model: state.currentModel, id: Number(raw) };
  }

  const [modelId, id] = raw.split("::");
  const modelEntry = getLoadedFragmentModels().find(
    (entry) => String(entry.modelId) === modelId,
  );
  return { model: modelEntry?.model || state.currentModel, id: Number(id) };
}

/**
 * Re-applies classifier override colours to a subset after a selection reset.
 */
async function applyClassifierMaterialOverridesToIds(expressIDs, targetModel = null) {
  const model = targetModel || state.currentModel;
  if (!model || !expressIDs || expressIDs.length === 0) return;

  const idsByColor = new Map();
  for (const rawId of expressIDs) {
    const id = Number(rawId);
    if (!Number.isFinite(id)) continue;
    const color = getClassifierMaterialColorForId(id, model);
    if (!color) continue;
    if (!idsByColor.has(color)) idsByColor.set(color, []);
    idsByColor.get(color).push(id);
  }

  for (const [color, ids] of idsByColor) {
    // Same mechanism as the main apply: persistent highlight, not setColor.
    if (typeof model.highlight === "function") {
      await model.highlight(ids, getClassifierHighlightMaterial(color));
    } else if (typeof model.setColor === "function") {
      await model.setColor(ids, new THREE.Color(color));
    }
  }
}

/**
 * Returns the active classifier material override colour for one express ID.
 * Later sorted classifier groups win, so model colours can override floor/class colours.
 */
function getClassifierMaterialColorForId(expressID, model = state.currentModel) {
  let color = null;
  for (const group of state.classifierGroups) {
    const override = state.classifierColorOverrides.get(group.key);
    if (!override) continue;
    // v7: membership is PER MODEL — a numeric id match on another model's
    // set must never colour this model's element
    let member = false;
    if (group.idsByModel) {
      member = !!group.idsByModel.get(model)?.has(expressID);
    } else {
      if (group.model && model && group.model !== model) continue;
      member = !!group.ids?.has?.(expressID);
    }
    if (member) color = override;
  }
  return color;
}

// --- Colour re-apply on tile streaming ------------------------------------
// Fragments stream geometry tiles based on the camera view. setColor() only
// lands on tiles that exist at the moment it runs, so items culled at apply
// time (typically when the camera is close to a big model) keep their ORIGINAL
// colour and only reveal it when they stream in on zoom-out. To fix that we
// repaint newly-streamed, colour-intended items every time the view settles.
let colorReapplyTimer = null;
let colorReapplyRunning = false;
// Bumped on every colour apply/reset. A re-apply captures the epoch at start;
// if it changes before its setColor lands, the re-apply aborts — so turning
// colours off can never be undone by a re-apply that was already in flight.
let colorEpoch = 0;

function classifierColorsActive() {
  return state.classifierColorOverrides.size > 0;
}

/**
 * Resets the "already painted" baseline after a fresh colour apply so the next
 * view pass re-syncs against the current view.
 */
function seedColorReapplyBaseline() {
  state._colorReapplyPainted = new Set();
}

/**
 * Debounced trigger — safe to call on every view/camera update.
 */
function scheduleColorReapply() {
  if (!classifierColorsActive() || colorReapplyRunning) return;
  if (colorReapplyTimer) window.clearTimeout(colorReapplyTimer);
  colorReapplyTimer = window.setTimeout(() => {
    colorReapplyTimer = null;
    reapplyColorsForNewlyVisible().catch((err) =>
      console.warn("[Colour] reapply failed:", err),
    );
  }, 160);
}

/**
 * Paints any currently-visible, colour-intended items that aren't painted yet.
 * Runs inside the colour lock and is guarded by the epoch, so it never races
 * with (or repaints after) a toggle-off. A stable view is a no-op, so it can't
 * loop on its own force-update.
 */
async function reapplyColorsForNewlyVisible() {
  if (!classifierColorsActive()) return;
  const model = state.currentModel;
  if (typeof model?.setColor !== "function") return;
  if (typeof model.getItemsByVisibility !== "function") return;

  const colorMap = state.classifierColorIdMap;
  if (!colorMap || colorMap.size === 0) return;

  const myEpoch = colorEpoch;

  let visible;
  try {
    visible = await model.getItemsByVisibility(true);
  } catch {
    return;
  }
  // Cancelled by a colour change during the async gap?
  if (myEpoch !== colorEpoch || !classifierColorsActive()) return;
  if (!Array.isArray(visible)) return;

  // painted = what we painted on the PREVIOUS pass. We rebuild "current" as
  // EXACTLY the visible-and-coloured set this pass — crucially rebuilt fresh,
  // not unioned — so items that were culled drop out. When such an item streams
  // back in on zoom, it is absent from `painted`, so it is repainted (this is
  // the fix for "re-streamed elements show their original colour").
  const painted = state._colorReapplyPainted || new Set();
  const current = new Set();
  const idsByColor = new Map();

  for (const rawId of visible) {
    const id = Number(rawId);
    if (!Number.isFinite(id)) continue;
    const color = colorMap.get(id);
    if (!color) continue;
    current.add(id);
    if (painted.has(id)) continue; // already painted and still visible → skip
    if (!idsByColor.has(color)) idsByColor.set(color, []);
    idsByColor.get(color).push(id);
  }

  // Record the exact current visible-coloured set (drops culled items).
  state._colorReapplyPainted = current;
  if (idsByColor.size === 0) return; // nothing new → no update → no loop

  // Serialize with apply/reset so setColor can't interleave with a reset, and
  // re-check the epoch inside the lock as the final gate.
  await withClassifierColorLock(async () => {
    if (myEpoch !== colorEpoch || !classifierColorsActive()) return;
    colorReapplyRunning = true;
    try {
      for (const [color, ids] of idsByColor) {
        if (myEpoch !== colorEpoch) break; // aborted mid-loop by a colour change
        await model.setColor(ids, new THREE.Color(color));
        ids.forEach((id) =>
          state.classifierColoredExpressIDs.add(
            makeClassifierColoredToken(model, id),
          ),
        );
      }
      if (myEpoch === colorEpoch) updateFragments(true);
    } finally {
      colorReapplyRunning = false;
    }
  });
}

/**
 * Builds the authoritative { localId -> THREE.Color } map for the currently
 * active classifier colours (IFC class / level / file). Later groups win, which
 * matches getClassifierMaterialColorForId. Rebuilt whenever colours change so
 * the streaming re-apply is a cheap O(visible) lookup instead of scanning every
 * group per item.
 */
function rebuildClassifierColorIdMap() {
  const map = new Map();
  const defaultModel = state.currentModel;
  for (const group of state.classifierGroups) {
    const override = state.classifierColorOverrides.get(group.key);
    if (!override || !group.ids) continue;
    if (group.model && defaultModel && group.model !== defaultModel) continue;
    const color = new THREE.Color(override);
    for (const id of group.ids) map.set(Number(id), color);
  }
  state.classifierColorIdMap = map;
}

/**
 * Turns one classifier group filter on or off and reapplies visibility.
 */
async function setClassifierKeyActive(key, active) {
  if (!key || !state.classifierGroupsByKey.has(key)) return;
  if (active) state.classifierActiveKeys.add(key);
  else state.classifierActiveKeys.delete(key);
  syncSpacesHiddenFlag(key, active);
  await applyClassifierVisibility();
}

// The single IFCSPACE checkbox decides room visibility for EVERY loaded
// model: without this, the per-model default-hidden baseline re-hides
// rooms right after the user enables them.
function syncSpacesHiddenFlag(key, active) {
  const group = state.classifierGroupsByKey.get(key);
  if (!group || group.classification !== "IFCCLASS" || group.name !== "IFCSPACE") return;
  for (const rec of state.models.values()) rec.spacesHidden = !active;
  const cur = state.models.get(state.currentModelId);
  state.defaultHiddenExpressIDs =
    cur && cur.spacesHidden ? new Set(cur.hiddenSpaceIds || []) : new Set();
}

/**
 * Turns every classifier group in a mode on or off.
 */
async function setClassifierModeActive(mode, active) {
  const groups = state.classifierGroups.filter(
    (group) => group.classification === mode,
  );
  for (const group of groups) {
    if (active) state.classifierActiveKeys.add(group.key);
    else state.classifierActiveKeys.delete(group.key);
    syncSpacesHiddenFlag(group.key, active);
  }
  await applyClassifierVisibility();
}

/**
 * Applies active classifier filters to fragment visibility and optionally rerenders the panel.
 */
async function applyClassifierVisibility({ render = true } = {}) {
  const restrictions = getClassifierRestrictions();
  state.classifierVisibleByModel = new Map();
  if (restrictions.hideAll) {
    state.classifierVisibleExpressIDs = new Set();
    for (const rec of state.models.values())
      state.classifierVisibleByModel.set(rec.model, new Set());
  } else {
    for (const [m, sets] of restrictions.setsByModel) {
      state.classifierVisibleByModel.set(
        m,
        sets.length === 0 ? null : intersectSets(sets),
      );
    }
    // legacy consumers (isolate, tree sync, filter) read the ACTIVE set
    state.classifierVisibleExpressIDs =
      state.classifierVisibleByModel.get(state.currentModel) ?? null;
  }

  await refreshViewerVisibility();
  syncSelectionAfterVisibility();
  // If the grid overlay is built, keep it pinned to the lowest visible level.
  if (state.projectGridsBuilt) updateGridElevation();
  if (render) renderClassifierPanel();
}

/**
 * Computes the current visibility restrictions created by classifier filters.
 */
function getClassifierRestrictions() {
  // v7: restrictions are computed PER MODEL. The MODELS classification is
  // excluded here (model checkboxes translate to whole-model visibility in
  // refreshViewerVisibility); a classification that has no ids for a given
  // model does not restrict that model.
  const byClassification = new Map();
  for (const group of state.classifierGroups) {
    if (group.classification === "MODELS") continue;
    if (!byClassification.has(group.classification))
      byClassification.set(group.classification, []);
    byClassification.get(group.classification).push(group);
  }

  const models = state.models.size
    ? [...state.models.values()].map((r) => r.model).filter(Boolean)
    : state.currentModel
      ? [state.currentModel]
      : [];

  const setsByModel = new Map(models.map((m) => [m, []]));
  for (const [, groups] of byClassification) {
    const active = groups.filter((g) => state.classifierActiveKeys.has(g.key));
    if (active.length === 0) return { hideAll: true, setsByModel: new Map() };
    if (active.length >= groups.length) continue; // no restriction

    for (const m of models) {
      const idsOf = (g) =>
        g.idsByModel ? g.idsByModel.get(m) || new Set() : g.ids;
      const known = groups.some(
        (g) => (g.idsByModel ? g.idsByModel.has(m) : true),
      );
      if (!known) continue; // classification knows nothing about this model
      setsByModel.get(m).push(unionSets(active.map(idsOf)));
    }
  }

  return { hideAll: false, setsByModel };
}

/**
 * Returns the union of multiple sets.
 */
function unionSets(sets) {
  const result = new Set();
  for (const set of sets) {
    for (const value of set) result.add(value);
  }
  return result;
}

/**
 * Returns the intersection of multiple sets.
 */
function intersectSets(sets) {
  if (sets.length === 0) return null;
  let result = new Set(sets[0]);
  for (let i = 1; i < sets.length; i++) {
    const next = sets[i];
    result = new Set([...result].filter((value) => next.has(value)));
  }
  return result;
}

// ============================================================
// FILTER PANEL — model → IFC class → attribute → value groups
// ============================================================
// Lets the user bucket all elements of one IFC class by the values of one
// attribute (direct attribute or Pset property) and colour each bucket, e.g.
// all EI30 doors red, all EI90 doors blue. Applying filter colours clears
// classifier colour overrides and paints every NON-filtered element in a
// neutral base coat so the filtered buckets pop.
const FILTER_BASE_COAT = "#d4d4d8";
// The base coat is what every NON-filtered element wears, so it is useless
// (and confusing) as a group colour. Strip it from both the per-group swatch
// menu and the Color-all rotation. Values are hash-normalized because the
// palette stores it as "#d4d4d8".
function isFilterBaseCoat(value) {
  return (
    String(value || "").replace(/^#+/, "").toLowerCase() ===
    FILTER_BASE_COAT.replace(/^#+/, "").toLowerCase()
  );
}
const FILTER_COLOR_PALETTE = CLASSIFIER_COLOR_PALETTE.filter(
  (option) =>
    option.value === CLASSIFIER_ORIGINAL_MATERIAL ||
    !isFilterBaseCoat(option.value),
);
const FILTER_ASSIGNABLE_COLORS = CLASSIFIER_ASSIGNABLE_COLORS.filter(
  (option) => !isFilterBaseCoat(option?.value ?? option),
);
// Direct attributes for the filter's "Attributes" option are
// discovered per item (collectDirectAttributes), not hardcoded.
const FILTER_PSET_SAMPLE_SIZE = 30;
const FILTER_CHUNK_SIZE = 1500;
const FILTER_UNDEFINED_LABEL = "(undefined)";

// ------------------------------------------------------------
// Filter panel v2: several models, several IFC classes, one property.
//   models     checklist, all by default (state.filterModelIds null = all)
//   classes    checklist with search, counts summed over the models
//   property   searched by NAME: "LoadBearing" is read from whichever
//              property set an element carries it in (Pset_WallCommon,
//              Pset_SlabCommon...). A whole set ("pset:") and the direct
//              attributes ("attrs:") stay available.
// Type properties count; the element's own value wins over its type's.
// Value groups keep model + id (ids repeat between models):
//   { key, prop, name, byModel: Map(model -> Set<id>), count }
// Colour and isolation act on every model of the scope. The selection
// (models, classes, property, ticked values) is one plain spec, ready for
// saved filters later.
// ------------------------------------------------------------
const FILTER_PSET_RELATIONS = {
  IsDefinedBy: { attributes: true, relations: true },
  IsTypedBy: { attributes: true, relations: true },
  HasPropertySets: { attributes: true, relations: true },
};
const FILTER_PROP_LIST_MAX = 40;
const FILTER_MODEL_LANES = 2;

function filterAllEntries() {
  return getLoadedFragmentModels();
}
// models of the current scope (falls back to all when the stored ids no
// longer match a loaded model)
function filterScopeEntries() {
  const all = filterAllEntries();
  if (!(state.filterModelIds instanceof Set)) return all;
  const pick = all.filter((e) => state.filterModelIds.has(String(e.modelId)));
  return pick.length ? pick : all;
}
function filterModelName(model) {
  const all = filterAllEntries();
  const i = all.findIndex((e) => e.model === model);
  return i >= 0 ? getModelDisplayName(model, all[i].modelId, i) : "";
}
function filterSpecKey() {
  return [
    filterScopeEntries().map((e) => String(e.modelId)).sort().join(","),
    [...state.filterClassSet].sort().join(","),
    state.filterPropKey || "",
  ].join("|");
}
/** The current filter as plain data (saved filters, later). */
function getFilterSpec() {
  return {
    models: state.filterModelIds instanceof Set ? [...state.filterModelIds] : null,
    classes: [...state.filterClassSet],
    property: state.filterPropKey || null,
    values: state.filterGroups
      .filter((g) => state.filterActiveKeys.has(g.key))
      .map((g) => ({ prop: g.prop, value: g.name })),
  };
}
window.__filterSpec = getFilterSpec;

// ---- per-model indexes (weak: dropped with the model) ----
const _filterClassIdx = new WeakMap(); // model -> Promise<Map(CLASS -> ids[])>
function filterClassIndex(model) {
  let p = _filterClassIdx.get(model);
  if (!p) {
    p = (async () => {
      let geom = null;
      if (typeof model.getItemsIdsWithGeometry === "function") {
        try {
          const g = await model.getItemsIdsWithGeometry();
          geom = new Set((g || []).map(Number).filter(Number.isFinite));
        } catch (err) { geom = null; }
      }
      const items = await model.getItemsOfCategories([/^IFC/i]);
      const idx = new Map();
      for (const [name, ids] of Object.entries(items || {})) {
        let list = (Array.isArray(ids) ? ids : [...(ids || [])]).map(Number).filter(Number.isFinite);
        if (geom) list = list.filter((id) => geom.has(id));
        if (list.length) idx.set(name.toUpperCase(), list);
      }
      return idx;
    })();
    p.catch(() => _filterClassIdx.delete(model));
    _filterClassIdx.set(model, p);
  }
  return p;
}

// property sets seen on a spread sample of one class (names only)
const _filterSampleIdx = new WeakMap(); // model -> Map(CLASS -> Promise<Map(pset -> Set<prop>)>)
function filterClassSample(model, cls) {
  let m = _filterSampleIdx.get(model);
  if (!m) { m = new Map(); _filterSampleIdx.set(model, m); }
  if (!m.has(cls)) {
    const p = (async () => {
      const out = new Map();
      if (typeof model.getItemsData !== "function") return out;
      const ids = (await filterClassIndex(model)).get(cls) || [];
      if (!ids.length) return out;
      const step = Math.max(1, Math.floor(ids.length / FILTER_PSET_SAMPLE_SIZE));
      const sample = [];
      for (let i = 0; i < ids.length && sample.length < FILTER_PSET_SAMPLE_SIZE; i += step) sample.push(ids[i]);
      const data = await model.getItemsData(sample, { attributesDefault: true, relations: FILTER_PSET_RELATIONS });
      for (const item of data || []) {
        const { psetsByName, qtosByName } = collectFragmentPsets(item || {});
        for (const bucket of [psetsByName, qtosByName]) {
          for (const [set, props] of Object.entries(bucket)) {
            if (!out.has(set)) out.set(set, new Set());
            for (const prop of Object.keys(props || {})) out.get(set).add(prop);
          }
        }
      }
      return out;
    })();
    p.catch(() => m.delete(cls));
    m.set(cls, p);
  }
  return m.get(cls);
}

// read results per (model, class, property key): [[prop, value, id], ...]
const _filterReadIdx = new WeakMap(); // model -> Map("CLASS|key" -> triples)

// one display label per value; booleans written several ways become one
function filterValueLabel(v) {
  if (v === null || v === undefined || v === "" || v === "$") return "";
  const s = (typeof v === "object" ? classifierValueToLabel(v) : String(v)).trim();
  if (/^(true|\.t\.)$/i.test(s)) return "TRUE";
  if (/^(false|\.f\.)$/i.test(s)) return "FALSE";
  return s;
}

// [prop, label] pairs of one element for the chosen property key
function filterItemEntries(item, kind, target) {
  const out = [];
  if (!item) return out;
  if (kind === "attrs") {
    const nameLabel = classifierValueToLabel(item?.Name) || readClassifierValue(item, ["Name"]);
    if (nameLabel) out.push(["Name", filterValueLabel(nameLabel)]);
    const direct = collectDirectAttributes(item || {});
    for (const [prop, v] of Object.entries(direct)) {
      const label = filterValueLabel(v);
      if (label) out.push([prop, label]);
    }
    return out;
  }
  // element sets first, then the type's: the element's own value wins
  const own = collectFragmentPsets({ IsDefinedBy: item.IsDefinedBy, HasPropertySets: item.HasPropertySets });
  const typ = collectFragmentPsets({ IsTypedBy: item.IsTypedBy });
  if (kind === "pset") {
    const merged = {
      ...(typ.psetsByName[target] || typ.qtosByName[target] || {}),
      ...(own.psetsByName[target] || own.qtosByName[target] || {}),
    };
    for (const [prop, v] of Object.entries(merged)) {
      const label = filterValueLabel(v);
      if (label) out.push([prop, label]);
    }
    return out;
  }
  // kind "prop": first non-empty value of that name in any set
  for (const src of [own.psetsByName, own.qtosByName, typ.psetsByName, typ.qtosByName]) {
    for (const props of Object.values(src)) {
      if (!props || !(target in props)) continue;
      const label = filterValueLabel(props[target]);
      if (label) { out.push([target, label]); return out; }
    }
  }
  return out;
}

/**
 * Clears filter state. Removes paint and isolation if they are active.
 */
async function resetFilterState({ closePanel = false, repaint = true } = {}) {
  const hadColors = state.filterColoredExpressIDs.size > 0;
  const wasIsolated = state.filterIsolated;

  state.filterModelIds = null;
  state.filterClassSet.clear();
  state.filterPropKey = null;
  state.filterPropOptions = [];
  state.filterPropSearch = "";
  state.filterPropListOpen = false;
  state.filterClasses = [];
  state.filterGroups = [];
  state.filterGroupsByKey.clear();
  state.filterCollapsedProps.clear();
  state.filterShownCounts.clear();
  state.filterActiveKeys.clear();
  state.filterColorOverrides.clear();
  state.filterPaletteOpenKey = null;
  state.filterColorAllActive = false;
  state.filterBusy = "";
  state.filterCache.clear();
  closeFilterMenu(false);

  if (repaint && hadColors) await clearFilterColors({ render: false });
  state.filterColoredExpressIDs.clear();

  if (wasIsolated) {
    state.filterIsolated = false;
    state.filterIsolatedProp = null;
    state.isolateActive = false;
    state.isolatedExpressIDs = [];
    state.isolatedByModel = null;
    document.getElementById("v3d-btn-isolate")?.removeAttribute("active");
    if (repaint) await refreshViewerVisibility();
  }

  if (closePanel) closeFilterPanel();
  renderFilterPanel();
}

/**
 * One-click restore of every visibility/colour filter to its default:
 * classifier groups all on with no colour overrides, filter panel cleared
 * (paint + isolation included), toolbar isolation off, and manual
 * hide/isolate undone. Camera, section planes, and the clipping box are
 * tools, not filters — they are intentionally left untouched.
 */
async function resetAllFilters() {
  if (!state.modelLoaded) {
    setViewerStatus(uiText("vwLoadAModelFirst", "Load a model first."));
    return;
  }

  // 1. Filter panel: groups, paint, base coat, isolation, selections.
  await resetFilterState({ repaint: true });

  // 2. Classifier: restore the DEFAULT key set — every group on except the
  // IFCSPACE class, which the classifier build leaves unchecked by default.
  // Drop colour overrides.
  if (state.classifierReady) {
    state.classifierActiveKeys.clear();
    for (const group of state.classifierGroups) {
      if (group.classification === "IFCCLASS" && group.name === "IFCSPACE")
        continue;
      state.classifierActiveKeys.add(group.key);
    }
    // Always drop colour overrides and reset any painted ids, so Reset all
    // filters reliably removes every colour (mode or manual per-group).
    state.classifierColorOverrides.clear();
    state.classifierPaletteOpenKey = null;
    await applyClassifierMaterialOverrides({ refresh: false });
  }

  // 3. Toolbar isolation + manual hide.
  state.isolateActive = false;
  state.isolatedExpressIDs = [];
  state.isolatedByModel = null;
  document.getElementById("v3d-btn-isolate")?.removeAttribute("active");
  state.userHiddenExpressIDs.clear();

  // 4. Recompute visibility from the (now default) classifier restrictions.
  if (state.classifierReady) {
    await applyClassifierVisibility({ render: true });
  } else {
    await refreshViewerVisibility();
  }

  setViewerStatus(uiText("vwAllFiltersReset", "All filters reset."));
}
window.resetAllFilters = resetAllFilters;

/**
 * Shows or hides the filter panel.
 */
function toggleFilterPanel(btn) {
  // The filter now lives in the unified panel on its own tab.
  const isOpen =
    classifierPopup && !classifierPopup.classList.contains("closed");
  if (isOpen && state.fcTab === "filter") {
    closeClassifierPanel();
    return;
  }
  closePropertiesPanel();
  closeSettingsPanel();
  classifierPopup?.classList.remove("closed");
  document.getElementById("v3d-btn-classifier")?.setAttribute("active", "");
  wireFcTabs();
  state.fcTab = "filter";
  applyFcTab();
  renderFilterPanel();
  ensureFilterClasses().catch((err) =>
    console.warn("[Filter] class list failed:", err),
  );
}

/**
 * Closes the unified panel (kept as an alias so existing callers that hid the
 * old filter popup still close the panel).
 */
function closeFilterPanel() {
  closeFilterMenu(false);
  closeClassifierPanel();
}

/**
 * IFC classes of the models in scope, counts summed (once per scope).
 */
let _filterClassToken = 0;
async function ensureFilterClasses() {
  const entries = filterScopeEntries().filter((e) => typeof e.model?.getItemsOfCategories === "function");
  if (!entries.length || state.filterClasses.length > 0) return;
  const token = ++_filterClassToken;
  state.filterBusy = uiText("vfltReadingClasses", "Reading classes…");
  renderFilterPanel();
  try {
    const agg = new Map();
    const idxs = await Promise.all(entries.map((e) => filterClassIndex(e.model).catch(() => new Map())));
    if (token !== _filterClassToken) return;
    for (const idx of idxs) {
      for (const [name, ids] of idx) {
        const a = agg.get(name) || { name, count: 0, models: 0 };
        a.count += ids.length;
        a.models += 1;
        agg.set(name, a);
      }
    }
    state.filterClasses = [...agg.values()].sort((a, b) => a.name.localeCompare(b.name));
    for (const c of [...state.filterClassSet]) if (!agg.has(c)) state.filterClassSet.delete(c);
  } finally {
    if (token === _filterClassToken) state.filterBusy = "";
    renderFilterPanel();
  }
}

/**
 * Property choices for the ticked classes: direct attributes, whole sets,
 * and every property NAME with the sets it was seen in.
 */
let _filterPropToken = 0;
async function ensureFilterProps() {
  const entries = filterScopeEntries();
  const classes = [...state.filterClassSet];
  const token = ++_filterPropToken;
  state.filterPropOptions = [];
  if (!entries.length || !classes.length) { renderFilterPanel(); return; }
  state.filterBusy = uiText("vfltReadingPropertySets", "Reading property sets…");
  renderFilterPanel();
  try {
    const jobs = [];
    for (const e of entries) {
      const idx = await filterClassIndex(e.model).catch(() => new Map());
      for (const cls of classes) if (idx.has(cls)) jobs.push(filterClassSample(e.model, cls).catch(() => new Map()));
    }
    const samples = await Promise.all(jobs);
    if (token !== _filterPropToken) return;
    const setsOfProp = new Map(); // prop -> Set<pset>
    const psets = new Set();
    for (const s of samples) {
      for (const [set, props] of s) {
        psets.add(set);
        for (const p of props) {
          if (!setsOfProp.has(p)) setsOfProp.set(p, new Set());
          setsOfProp.get(p).add(set);
        }
      }
    }
    const opts = [{ key: "attrs:", label: uiText("vfltAttributesNameTag", "Attributes (Name, Tag…)"), sub: "" }];
    for (const [p, sets] of [...setsOfProp].sort((a, b) => a[0].localeCompare(b[0]))) {
      opts.push({ key: "prop:" + p, label: p, sub: [...sets].sort().join(", ") });
    }
    for (const set of [...psets].sort()) {
      opts.push({ key: "pset:" + set, label: set, sub: uiText("vfltAllProperties", "all properties") });
    }
    state.filterPropOptions = opts;
    if (state.filterPropKey && !opts.some((o) => o.key === state.filterPropKey)) state.filterPropKey = null;
  } finally {
    if (token === _filterPropToken) state.filterBusy = "";
    renderFilterPanel();
  }
}

/**
 * Builds value buckets for (models, classes, property). Cached per spec.
 */
async function buildFilterGroups() {
  const entries = filterScopeEntries();
  const classes = [...state.filterClassSet];
  const propKey = state.filterPropKey;
  if (!entries.length || !classes.length || !propKey) return;

  const specKey = filterSpecKey();
  if (state.filterCache.has(specKey)) {
    adoptFilterGroups(state.filterCache.get(specKey));
    renderFilterPanel();
    return;
  }
  const kind = propKey.startsWith("prop:") ? "prop" : propKey.startsWith("pset:") ? "pset" : "attrs";
  const target = kind === "attrs" ? "" : propKey.slice(5);
  const stillCurrent = () => filterSpecKey() === specKey;

  state.filterBusy = uiText("vfltBuildingGroups", "Building groups…");
  state.filterGroups = [];
  renderFilterPanel();

  // prop -> value -> Map(model -> Set<id>)
  const byProp = new Map();
  const bucket = (model, prop, value, id) => {
    const name = value || FILTER_UNDEFINED_LABEL;
    if (!byProp.has(prop)) byProp.set(prop, new Map());
    const values = byProp.get(prop);
    if (!values.has(name)) values.set(name, new Map());
    const per = values.get(name);
    if (!per.has(model)) per.set(model, new Set());
    per.get(model).add(id);
  };
  const order = new Map(entries.map((e, i) => [e.model, i]));
  const buildGroups = () => {
    const groups = [];
    for (const [prop, values] of [...byProp.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const rows = [...values.entries()].map(([name, per]) => {
        let count = 0;
        for (const s of per.values()) count += s.size;
        const byModel = new Map([...per.entries()].sort((a, b) => (order.get(a[0]) ?? 0) - (order.get(b[0]) ?? 0)));
        return { key: `FILTER::${specKey}::${prop}::${name}`, prop, name, byModel, count };
      }).sort((a, b) => {
        if (a.name === FILTER_UNDEFINED_LABEL) return 1;
        if (b.name === FILTER_UNDEFINED_LABEL) return -1;
        return a.name.localeCompare(b.name, undefined, { numeric: true });
      });
      groups.push(...rows);
    }
    return groups;
  };

  try {
    // work list: (model, class) with its ids
    const work = [];
    let total = 0;
    for (const e of entries) {
      const idx = await filterClassIndex(e.model).catch(() => new Map());
      for (const cls of classes) {
        const ids = idx.get(cls);
        if (ids?.length) { work.push({ model: e.model, cls, ids }); total += ids.length; }
      }
    }
    let read = 0;
    let lastPaint = 0;
    const progress = () => {
      state.filterBusy = uiText("vfltReadingProperties", "Reading properties… {pct}%", { pct: Math.round((read / Math.max(total, 1)) * 100) });
      const now = performance.now();
      if (now - lastPaint > 400) { lastPaint = now; adoptFilterGroups(buildGroups()); renderFilterPanel(); }
    };
    // two models at a time; classes of one model one after the other
    const byModel = new Map();
    for (const w of work) {
      if (!byModel.has(w.model)) byModel.set(w.model, []);
      byModel.get(w.model).push(w);
    }
    const queue = [...byModel.entries()];
    let aborted = false;
    const lane = async () => {
      while (queue.length && !aborted) {
        const [model, jobs] = queue.shift();
        let cache = _filterReadIdx.get(model);
        if (!cache) { cache = new Map(); _filterReadIdx.set(model, cache); }
        for (const { cls, ids } of jobs) {
          const ck = cls + "|" + propKey;
          let triples = cache.get(ck);
          if (!triples) {
            triples = [];
            for (let i = 0; i < ids.length; i += FILTER_CHUNK_SIZE) {
              const chunk = ids.slice(i, i + FILTER_CHUNK_SIZE);
              const data = await model.getItemsData(chunk, {
                attributesDefault: true,
                relations: kind === "attrs" ? undefined : FILTER_PSET_RELATIONS,
              });
              if (!stillCurrent()) { aborted = true; return; }
              for (let j = 0; j < chunk.length; j++) {
                const ents = filterItemEntries(data?.[j], kind, target);
                // an element without the property is still a value ("(undefined)")
                if (!ents.length && kind === "prop") ents.push([target, ""]);
                for (const [prop, label] of ents) triples.push([prop, label, chunk[j]]);
              }
              read += chunk.length;
              progress();
            }
            cache.set(ck, triples);
          } else {
            read += ids.length;
          }
          for (const [prop, label, id] of triples) bucket(model, prop, label, id);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(FILTER_MODEL_LANES, queue.length) }, lane));
    if (aborted || !stillCurrent()) return;
    const groups = buildGroups();
    state.filterCache.set(specKey, groups);
    adoptFilterGroups(groups);
  } finally {
    state.filterBusy = "";
    renderFilterPanel();
  }
}

/**
 * Installs a freshly built/cached group list as the active filter result.
 */
function adoptFilterGroups(groups) {
  state.filterGroups = groups;
  state.filterGroupsByKey = new Map(groups.map((g) => [g.key, g]));
  state.filterActiveKeys = new Set(groups.map((g) => g.key));
  state.filterColorOverrides.clear();
  state.filterPaletteOpenKey = null;
  state.filterColorAllActive = false;
  // one property: open it; several (a whole set / attributes): headers only
  const props = new Set(groups.map((g) => g.prop));
  state.filterCollapsedProps = props.size === 1 ? new Set() : props;
  state.filterShownCounts.clear();
}

// ── Colours ──────────────────────────────────────────────────

// all renderable element ids of a model (cached per model)
const _filterAllIds = new WeakMap();
async function getFilterAllModelIds(model) {
  if (_filterAllIds.has(model)) return _filterAllIds.get(model);
  let ids = [];
  try {
    const idx = await filterClassIndex(model);
    for (const list of idx.values()) for (const id of list) ids.push(id);
  } catch (err) { ids = []; }
  _filterAllIds.set(model, ids);
  return ids;
}

// remove the filter's paint from every model it touched
async function resetFilterPaint() {
  for (const [model, ids] of state.filterColoredExpressIDs) {
    if (!model || !ids?.size) continue;
    const prev = [...ids];
    // resetHighlight() rebatches built tiles → the reliable clear on big models
    if (typeof model.resetHighlight === "function") await model.resetHighlight(prev);
    else if (typeof model.resetColor === "function") await model.resetColor(prev);
  }
  state.filterColoredExpressIDs.clear();
}

/**
 * Paints every model of the scope: each coloured group in its colour, every
 * other element in the neutral base coat. Clears classifier colour
 * overrides first so the two systems never fight over setColor.
 */
async function applyFilterColors() {
  // 1. Classifier colours off (single writer policy).
  if (state.classifierColorOverrides.size > 0) {
    state.classifierColorOverrides.clear();
    await applyClassifierMaterialOverrides({ refresh: false });
    renderClassifierPanel();
  }
  // 2. Previous paint off, so removed/changed groups don't linger.
  await resetFilterPaint();

  // 3. One setColor per model and colour; first colour wins on overlap.
  const colored = new Map(); // model -> Set<id>
  const calls = new Map(); // model -> Map(colour -> ids[])
  for (const group of state.filterGroups) {
    const color = state.filterColorOverrides.get(group.key);
    if (!color) continue;
    for (const [model, ids] of group.byModel) {
      if (!colored.has(model)) colored.set(model, new Set());
      if (!calls.has(model)) calls.set(model, new Map());
      const done = colored.get(model);
      const byColor = calls.get(model);
      if (!byColor.has(color)) byColor.set(color, []);
      const list = byColor.get(color);
      for (const id of ids) {
        if (done.has(id)) continue;
        done.add(id);
        list.push(id);
      }
    }
  }
  for (const [model, byColor] of calls) {
    if (typeof model?.setColor !== "function") continue;
    for (const [color, ids] of byColor) if (ids.length) await model.setColor(ids, new THREE.Color(color));
  }

  // 4. Base coat on everything else in scope (while anything is coloured).
  if (colored.size > 0) {
    for (const e of filterScopeEntries()) {
      const model = e.model;
      if (typeof model?.setColor !== "function") continue;
      const done = colored.get(model) || new Set();
      const rest = (await getFilterAllModelIds(model)).filter((id) => !done.has(id));
      if (rest.length) await model.setColor(rest, new THREE.Color(FILTER_BASE_COAT));
      const all = new Set(done);
      for (const id of rest) all.add(id);
      colored.set(model, all);
    }
  }
  state.filterColoredExpressIDs = colored;
  updateFragments(true); // force so colour state flushes across tiles
}

/**
 * Re-applies filter paint (group colour or base coat) to a subset of ids
 * of one model after something else — e.g. a selection highlight — reset
 * their colour. No-op unless filter paint is active on that model.
 */
async function applyFilterColorsToIds(expressIDs, targetModel = null) {
  const model = targetModel || state.currentModel;
  const painted = state.filterColoredExpressIDs.get?.(model);
  if (!model || !painted?.size || typeof model.setColor !== "function" || !expressIDs?.length) return;

  const idsByColor = new Map();
  for (const rawId of expressIDs) {
    const id = Number(rawId);
    if (!Number.isFinite(id) || !painted.has(id)) continue;
    let color = FILTER_BASE_COAT;
    for (const group of state.filterGroups) {
      const override = state.filterColorOverrides.get(group.key);
      if (override && group.byModel.get(model)?.has(id)) { color = override; break; }
    }
    if (!idsByColor.has(color)) idsByColor.set(color, []);
    idsByColor.get(color).push(id);
  }
  for (const [color, ids] of idsByColor) await model.setColor(ids, new THREE.Color(color));
}

/**
 * Removes all filter paint (groups + base coat).
 */
async function clearFilterColors({ render = true } = {}) {
  await resetFilterPaint();
  state.filterColorOverrides.clear();
  state.filterColorAllActive = false;
  updateFragments(false);
  if (render) renderFilterPanel();
}

/**
 * Sets/clears the colour of one group, then repaints.
 */
async function setFilterGroupColor(key, value) {
  if (!state.filterGroupsByKey.has(key)) return;
  if (!value || value === CLASSIFIER_ORIGINAL_MATERIAL) {
    state.filterColorOverrides.delete(key);
  } else {
    state.filterColorOverrides.set(key, value);
  }
  state.filterPaletteOpenKey = null;
  if (state.filterColorOverrides.size === 0) await clearFilterColors({ render: false });
  else await applyFilterColors();
  renderFilterPanel();
}

/**
 * "Color all": assigns one palette colour per group; off restores originals.
 */
async function setFilterColorAll(on) {
  state.filterColorAllActive = !!on;
  if (state.filterColorAllActive) {
    state.filterGroups.forEach((group, index) => {
      const entry =
        FILTER_ASSIGNABLE_COLORS[index % FILTER_ASSIGNABLE_COLORS.length];
      state.filterColorOverrides.set(group.key, entry?.value ?? entry);
    });
    await applyFilterColors();
  } else {
    await clearFilterColors({ render: false });
  }
  renderFilterPanel();
}

/**
 * Header "Color all" button: if ANY colour is active (global, per-prop or
 * per-value), the first click clears everything. Otherwise it colours all.
 */
async function onFilterColorAllClick() {
  if (state.filterColorOverrides.size > 0) {
    await clearFilterColors({ render: false });
    renderFilterPanel();
    return;
  }
  await setFilterColorAll(true);
}

/**
 * Colours/uncolours just the value groups of one property. Toggles: if every
 * value of the property is already coloured, it clears them.
 */
async function toggleFilterPropColor(prop) {
  const rows = state.filterGroups.filter((g) => g.prop === prop);
  if (rows.length === 0) return;
  const allColored = rows.every((g) => state.filterColorOverrides.has(g.key));
  if (allColored) {
    rows.forEach((g) => state.filterColorOverrides.delete(g.key));
  } else {
    rows.forEach((g, i) => {
      const entry = FILTER_ASSIGNABLE_COLORS[i % FILTER_ASSIGNABLE_COLORS.length];
      state.filterColorOverrides.set(g.key, entry?.value ?? entry);
    });
  }
  state.filterColorAllActive = false;
  if (state.filterColorOverrides.size === 0)
    await clearFilterColors({ render: false });
  else await applyFilterColors();
  renderFilterPanel();
}

// ── Isolation (every model of the scope) ─────────────────────

// model -> Set<id> union of some groups
function filterUnionByModel(groups) {
  const out = new Map();
  for (const g of groups) {
    for (const [model, ids] of g.byModel) {
      if (!out.has(model)) out.set(model, new Set());
      const s = out.get(model);
      for (const id of ids) s.add(id);
    }
  }
  return out;
}

// isolate per model: models without a match are hidden while it is on
async function isolateFilterUnion(map, prop) {
  let n = 0;
  for (const s of map.values()) n += s.size;
  if (!n) return 0;
  state.filterIsolated = true;
  state.filterIsolatedProp = prop;
  state.isolateActive = true;
  state.isolatedByModel = map;
  state.isolatedExpressIDs = [...(map.get(state.currentModel) || [])];
  document.getElementById("v3d-btn-isolate")?.setAttribute("active", "");
  await refreshIsolation();
  return n;
}

/**
 * Isolates the union of checked groups via the existing isolate machinery.
 */
async function toggleFilterIsolation() {
  if (state.filterIsolated) {
    state.filterIsolated = false;
    state.filterIsolatedProp = null;
    await deactivateIsolation();
    renderFilterPanel();
    return;
  }
  const active = state.filterGroups.filter((g) => state.filterActiveKeys.has(g.key));
  const n = await isolateFilterUnion(filterUnionByModel(active), null);
  if (!n) {
    setViewerStatus(uiText("vwFilterNoCheckedGroups", "Filter: no checked groups to isolate."));
    return;
  }
  setViewerStatus(uiText("vwIsolatedFilteredElementS", "Isolated {n} filtered element(s).", { n }));
  renderFilterPanel();
}

/**
 * Isolates the checked value groups of one property. Toggles off if that
 * property is already the isolated one.
 */
async function toggleFilterPropIsolation(prop) {
  if (state.filterIsolated && state.filterIsolatedProp === prop) {
    state.filterIsolated = false;
    state.filterIsolatedProp = null;
    await deactivateIsolation();
    renderFilterPanel();
    return;
  }
  const rows = state.filterGroups.filter((g) => g.prop === prop && state.filterActiveKeys.has(g.key));
  const n = await isolateFilterUnion(filterUnionByModel(rows), prop);
  if (!n) {
    setViewerStatus(uiText("vwFilterNoCheckedValues", "Filter: no checked values under {prop}.", { prop }));
    return;
  }
  setViewerStatus(uiText("vwIsolatedElementSBy", "Isolated {n} element(s) by {prop}.", { n, prop }));
  renderFilterPanel();
}

// drop the result of the previous choice (groups, paint, isolation)
async function clearFilterResults() {
  state.filterGroups = [];
  state.filterGroupsByKey.clear();
  state.filterActiveKeys.clear();
  state.filterCollapsedProps.clear();
  state.filterShownCounts.clear();
  await clearFilterColors({ render: false });
  if (state.filterIsolated) {
    state.filterIsolated = false;
    state.filterIsolatedProp = null;
    await deactivateIsolation();
  }
}

// ── Checklist menu (models, classes) ─────────────────────────
// Floating, stays open while ticking; applied ONCE on close (outside
// click, the button again, Esc): every change re-reads models.
let _filterMenu = null;
function closeFilterMenu(apply = true) {
  const m = _filterMenu;
  if (!m) return;
  _filterMenu = null;
  m.el.remove();
  document.removeEventListener("pointerdown", m.onOutside, true);
  document.removeEventListener("keydown", m.onKey, true);
  if (apply && m.changed()) m.onApply(new Set(m.picked));
}
function openFilterChecklist(anchor, { kind, items, selected, search, onApply }) {
  if (_filterMenu) {
    const same = _filterMenu.kind === kind;
    closeFilterMenu(true);
    if (same) return;
  }
  const picked = new Set(selected);
  const start = new Set(selected);
  const el = document.createElement("div");
  el.dataset.viewerTheme = ""; // Body-mounted classifier checklist.
  el.className = "fixed z-[400] w-72 max-h-80 bg-white border border-slate-300 rounded-md shadow-xl p-1.5 text-xs flex flex-col gap-1";
  let html = "";
  if (search) {
    html += '<input type="text" data-fm-search class="w-full px-2 py-1 border border-slate-300 rounded text-xs focus:outline-none focus:border-blue-400" placeholder="' +
      escapeHtml(uiText("vfltSearchClasses", "Search…")) + '" />';
  }
  html += '<label class="flex items-center gap-2 px-1.5 py-1 hover:bg-slate-50 rounded cursor-pointer font-semibold border-b border-slate-100"><input type="checkbox" data-fm-all class="accent-blue-600 shrink-0" /><span>' +
    escapeHtml(uiText("vfltAll", "All")) + "</span></label>";
  html += '<div data-fm-rows class="overflow-y-auto flex flex-col gap-0.5" style="max-height:16rem">';
  for (const it of items) {
    html += '<label data-fm-row="' + escapeHtml(it.value) + '" data-fm-text="' + escapeHtml(String(it.label).toLowerCase()) +
      '" class="flex items-center gap-2 px-1.5 py-1 hover:bg-slate-50 rounded cursor-pointer"><input type="checkbox" class="accent-blue-600 shrink-0" data-fm-val="' +
      escapeHtml(it.value) + '" /><span class="truncate" title="' + escapeHtml(it.label) + '">' + escapeHtml(it.label) + "</span></label>";
  }
  html += "</div>";
  el.innerHTML = html;
  document.body.appendChild(el);
  const r = anchor.getBoundingClientRect();
  el.style.top = Math.min(r.bottom + 4, window.innerHeight - 340) + "px";
  el.style.left = Math.max(8, Math.min(r.left, window.innerWidth - 300)) + "px";
  // the panel shields pointer events: keep ours inside the menu
  el.addEventListener("pointerdown", (e) => e.stopPropagation());

  const boxes = [...el.querySelectorAll("[data-fm-val]")];
  const allBox = el.querySelector("[data-fm-all]");
  const visibleBoxes = () => boxes.filter((b) => b.closest("[data-fm-row]").style.display !== "none");
  const sync = () => {
    for (const b of boxes) b.checked = picked.has(b.getAttribute("data-fm-val"));
    const vis = visibleBoxes();
    const on = vis.filter((b) => b.checked).length;
    allBox.checked = vis.length > 0 && on === vis.length;
    allBox.indeterminate = on > 0 && on < vis.length;
  };
  for (const b of boxes) {
    b.addEventListener("change", () => {
      const v = b.getAttribute("data-fm-val");
      if (b.checked) picked.add(v); else picked.delete(v);
      sync();
    });
  }
  allBox.addEventListener("change", () => {
    for (const b of visibleBoxes()) {
      const v = b.getAttribute("data-fm-val");
      if (allBox.checked) picked.add(v); else picked.delete(v);
    }
    sync();
  });
  const searchEl = el.querySelector("[data-fm-search]");
  searchEl?.addEventListener("input", () => {
    const q = searchEl.value.trim().toLowerCase();
    for (const row of el.querySelectorAll("[data-fm-row]")) {
      row.style.display = !q || row.getAttribute("data-fm-text").includes(q) ? "" : "none";
    }
    sync();
  });
  sync();
  setTimeout(() => searchEl?.focus(), 0);

  const onOutside = (e) => {
    // Theme changes only presentation; keep unfinished menu choices open.
    if (e.target?.closest?.("[data-theme-toggle], #theme-toggle")) return;
    if (el.contains(e.target) || anchor.contains(e.target)) return;
    closeFilterMenu(true);
  };
  const onKey = (e) => { if (e.key === "Escape") { e.preventDefault(); closeFilterMenu(true); } };
  document.addEventListener("pointerdown", onOutside, true);
  document.addEventListener("keydown", onKey, true);
  _filterMenu = {
    kind, el, picked, onApply, onOutside, onKey,
    changed: () => picked.size !== start.size || [...picked].some((v) => !start.has(v)),
  };
}

// ── Rendering ────────────────────────────────────────────────

// How many values to render per property before showing a "Load more" button.
// Heavy models can have a property with hundreds/thousands of distinct values;
// building DOM (and lucide icons) for all of them at once is the slow part.
const FILTER_VALUE_PAGE_SIZE = 20;

function filterModelsLabel() {
  const all = filterAllEntries();
  const scope = filterScopeEntries();
  if (all.length === 1) return getModelDisplayName(all[0].model, all[0].modelId, 0);
  return scope.length === all.length
    ? uiText("vfltAllModelsN", "All models ({n})", { n: all.length })
    : uiText("vfltNOfModels", "{n}/{total} models", { n: scope.length, total: all.length });
}
function filterClassesLabel() {
  const n = state.filterClassSet.size;
  if (!n) return uiText("vfltSelect", "Select…");
  if (n === 1) return [...state.filterClassSet][0];
  return uiText("vfltNClasses", "{n} classes", { n });
}
function filterPropOption(key) {
  return state.filterPropOptions.find((o) => o.key === key) || null;
}

// one picker row: label + button (opens a checklist)
function renderFilterPickerRow(kind, label, text, disabled) {
  return '<div class="settings-row"><div><div class="settings-row-label">' + escapeHtml(label) +
    '</div></div><div class="settings-row-control"><button type="button" class="settings-select text-left truncate" data-filter-pick="' +
    escapeHtml(kind) + '"' + (disabled ? " disabled" : "") + ' title="' + escapeHtml(text) + '">' + escapeHtml(text) + "</button></div></div>";
}

// matches of the property search box (rendered alone while typing)
function renderFilterPropList() {
  const q = state.filterPropSearch.trim().toLowerCase();
  // a property is chosen: the list comes back on focus / typing
  if (state.filterPropKey && !q && !state.filterPropListOpen) return "";
  const opts = state.filterPropOptions;
  if (!opts.length) return "";
  const hits = q
    ? opts.filter((o) => o.label.toLowerCase().includes(q))
    : opts;
  if (!hits.length) {
    return '<p class="text-slate-400 italic px-2 py-1 text-[11px]">' + escapeHtml(uiText("vfltNoPropMatch", "No property matches.")) + "</p>";
  }
  let html = "";
  for (const o of hits.slice(0, FILTER_PROP_LIST_MAX)) {
    const sel = o.key === state.filterPropKey;
    html += '<button type="button" data-filter-prop-pick="' + escapeHtml(o.key) +
      '" class="w-full text-left px-2 py-1 rounded hover:bg-blue-50' + (sel ? " bg-blue-50" : "") + '">' +
      '<div class="text-[11px] font-semibold text-slate-700 truncate">' + escapeHtml(o.label) + "</div>" +
      (o.sub ? '<div class="text-[10px] text-slate-400 truncate" title="' + escapeHtml(o.sub) + '">' + escapeHtml(o.sub) + "</div>" : "") +
      "</button>";
  }
  if (hits.length > FILTER_PROP_LIST_MAX) {
    html += '<p class="text-slate-400 italic px-2 py-1 text-[10px]">+' + (hits.length - FILTER_PROP_LIST_MAX) + "</p>";
  }
  return html;
}
function bindFilterPropList() {
  filterPopupContent?.querySelectorAll("[data-filter-prop-pick]").forEach((btn) => {
    btn.addEventListener("click", () => {
      onFilterPropPick(btn.getAttribute("data-filter-prop-pick")).catch((err) =>
        console.warn("[Filter] property failed:", err),
      );
    });
  });
}

/**
 * Renders the filter panel: models, classes, property search, value groups.
 */
function renderFilterPanel() {
  if (!filterPopupContent) return;
  if (filterPopup?.classList.contains("closed")) return;
  const keepScroll =
    filterPopupContent.querySelector(".classifier-groups")?.scrollTop || 0;
  const restoreScroll = () => {
    const g = filterPopupContent.querySelector(".classifier-groups");
    if (g && keepScroll) g.scrollTop = keepScroll;
  };
  // typing in the property box must survive a repaint
  const searchHadFocus = document.activeElement?.hasAttribute?.("data-filter-prop-search");

  if (!state.currentModel || !state.modelLoaded) {
    filterPopupContent.innerHTML =
      '<p class="text-slate-400 italic text-center py-8">' + escapeHtml(uiText("vclsNoModelLoaded", "No model loaded")) + '</p>';
    return;
  }

  let html = '<div class="filter-selects">';
  html += renderFilterPickerRow("models", uiText("vfltModels", "Models"), filterModelsLabel(), filterAllEntries().length < 2);
  html += renderFilterPickerRow("classes", uiText("vfltIfcClasses", "IFC classes"), filterClassesLabel(), state.filterClasses.length === 0);
  // property: search box + matches; the chosen one shown under it
  const chosen = filterPropOption(state.filterPropKey);
  html += '<div class="settings-row"><div><div class="settings-row-label">' + escapeHtml(uiText("vfltProperty", "Property")) + "</div></div>" +
    '<div class="settings-row-control"><input type="text" class="settings-select" data-filter-prop-search' +
    (state.filterPropOptions.length ? "" : " disabled") + ' value="' + escapeHtml(state.filterPropSearch) +
    '" placeholder="' + escapeHtml(chosen ? chosen.label : uiText("vfltSearchProperty", "Search a property…")) + '" /></div></div>';
  if (chosen && !state.filterPropSearch) {
    html += '<div class="px-2 pb-1 text-[10px] text-slate-500 truncate" title="' + escapeHtml(chosen.sub || "") + '">' +
      '<span class="font-semibold text-slate-700">' + escapeHtml(chosen.label) + "</span>" +
      (chosen.sub ? " · " + escapeHtml(chosen.sub) : "") + "</div>";
  }
  html += '<div data-filter-prop-list class="max-h-56 overflow-y-auto">' + renderFilterPropList() + "</div>";
  html += "</div>";

  if (state.filterBusy) {
    html +=
      '<p class="text-slate-400 italic text-center py-4">' +
      escapeHtml(state.filterBusy) +
      "</p>";
  }

  if (state.filterGroups.length > 0) {
    const groups = state.filterGroups;
    const active = groups.filter((g) => state.filterActiveKeys.has(g.key)).length;
    const multiModel = filterScopeEntries().length > 1;

    html += '<div class="classifier-groups"><div class="classifier-section">';
    html += '<div class="classifier-section-title">';
    html += '<div class="classifier-section-heading">';
    const anyColor = state.filterColorOverrides.size > 0;
    html +=
      '<button type="button" class="classifier-color-mode-btn' +
      (anyColor ? " active" : "") +
      '" data-filter-color-all title="' +
      (anyColor
        ? uiText("vfltClearAllColours", "Clear all colours")
        : uiText("vfltColourEveryValueGroup", "Colour every value group")) +
      '">' +
      (anyColor ? uiText("vfltUncolor", "Uncolor") : uiText("vfltColorAll", "Color all")) +
      "</button>";
    html +=
      '<button type="button" class="classifier-color-mode-btn' +
      (state.filterIsolated ? " active" : "") +
      '" data-filter-isolate title="' +
      (state.filterIsolated
        ? uiText("vfltShowAllElementsAgain", "Show all elements again")
        : uiText("vfltIsolateTheCheckedValue", "Isolate the checked value groups")) +
      '">' +
      (state.filterIsolated ? uiText("vfltShowAll", "Show all") : uiText("vfltIsolate", "Isolate")) +
      "</button>";
    html += "<span>" + escapeHtml(uiText("vfltValues", "Values")) + "</span></div>";
    html +=
      '<span class="classifier-section-count">' +
      active +
      "/" +
      groups.length +
      "</span></div>";

    // Header actions
    const allChecked = active === groups.length ? " checked" : "";
    html += '<label class="classifier-row classifier-row-all" title="Toggle all">';
    html += '<span class="classifier-color-spacer" aria-hidden="true"></span>';
    html +=
      '<input type="checkbox" data-filter-toggle-all' + allChecked + " />";
    html += '<span class="classifier-row-label">' + escapeHtml(uiText("vfltAllValues", "All values")) + '</span></label>';

    // Group the flat value list by property name, each prop collapsible.
    const byProp = new Map();
    for (const g of groups) {
      if (!byProp.has(g.prop)) byProp.set(g.prop, []);
      byProp.get(g.prop).push(g);
    }

    for (const [prop, rows] of byProp) {
      const collapsed = state.filterCollapsedProps.has(prop);
      const propActive = rows.filter((g) =>
        state.filterActiveKeys.has(g.key),
      ).length;
      const propColored = rows.every((g) =>
        state.filterColorOverrides.has(g.key),
      );
      const propIsolated =
        state.filterIsolated && state.filterIsolatedProp === prop;
      const propEsc = escapeHtml(prop);

      html += '<div class="filter-prop">';
      html += '<div class="filter-prop-header">';
      html +=
        '<button type="button" class="filter-prop-toggle" data-filter-prop="' +
        propEsc +
        '" aria-expanded="' +
        (!collapsed) +
        '">';
      html +=
        '<i data-lucide="' +
        (collapsed ? "chevron-right" : "chevron-down") +
        '"></i>';
      html +=
        '<span class="filter-prop-name" title="' +
        propEsc +
        '">' +
        propEsc +
        "</span></button>";
      html +=
        '<button type="button" class="filter-prop-act' +
        (propColored ? " active" : "") +
        '" data-filter-prop-color="' +
        propEsc +
        '" title="' + escapeHtml(uiText("vfltColourEveryValueOf", "Colour every value of this property")) + '">' +
        '<i data-lucide="palette"></i></button>';
      html +=
        '<button type="button" class="filter-prop-act' +
        (propIsolated ? " active" : "") +
        '" data-filter-prop-isolate="' +
        propEsc +
        '" title="' + escapeHtml(uiText("vfltIsolateTheCheckedValues", "Isolate the checked values of this property")) + '">' +
        '<i data-lucide="eye-off"></i></button>';
      html +=
        '<span class="classifier-row-count">' +
        propActive +
        "/" +
        rows.length +
        "</span></div>";

      if (!collapsed) {
        html += '<div class="filter-prop-values">';
        const shown = Math.min(
          rows.length,
          state.filterShownCounts.get(prop) || FILTER_VALUE_PAGE_SIZE,
        );
        for (let i = 0; i < shown; i++) {
          const group = rows[i];
          const checked = state.filterActiveKeys.has(group.key) ? " checked" : "";
          // per-model counts in the tooltip when several models are in scope
          let tip = group.name;
          if (multiModel) {
            for (const [m, ids] of group.byModel) tip += "\n" + filterModelName(m) + ": " + ids.size;
          }
          html += '<div class="classifier-row">';
          html += renderFilterColorButton(group);
          html +=
            '<input type="checkbox" data-filter-key="' +
            escapeHtml(group.key) +
            '"' +
            checked +
            " />";
          html +=
            '<span class="classifier-row-label" title="' +
            escapeHtml(tip) +
            '">' +
            escapeHtml(group.name) +
            "</span>";
          html +=
            '<span class="classifier-row-count" title="' + escapeHtml(tip) + '">' + group.count + "</span>";
          html += "</div>";
        }
        if (rows.length > shown) {
          const remaining = rows.length - shown;
          const next = Math.min(remaining, FILTER_VALUE_PAGE_SIZE);
          html +=
            '<button type="button" class="filter-load-more" data-filter-load-more="' +
            propEsc +
            '">' +
            escapeHtml(uiText("vfltLoadMoreHidden", "Load {n} more ({hidden} hidden)", { n: next, hidden: remaining })) +
            "</button>";
        }
        html += "</div>";
      }
      html += "</div>";
    }

    html += "</div></div>";
  }

  filterPopupContent.innerHTML = html;
  restoreScroll();
  bindFilterPanel();
  if (searchHadFocus) {
    const s = filterPopupContent.querySelector("[data-filter-prop-search]");
    if (s && !s.disabled) { s.focus(); s.setSelectionRange(s.value.length, s.value.length); }
  }
  if (window.lucide && window.lucide.createIcons) window.lucide.createIcons();
}

/**
 * Renders the per-group colour dot + (optionally open) palette.
 */
function renderFilterColorButton(group) {
  const selected = state.filterColorOverrides.get(group.key);
  const isOpen = state.filterPaletteOpenKey === group.key;
  const triggerStyle = selected
    ? ' style="--classifier-color: ' + escapeHtml(selected) + '"'
    : "";
  let html = '<div class="classifier-color-cell">';
  html +=
    '<button type="button" class="classifier-color-trigger' +
    (selected ? " has-color" : "") +
    '" data-filter-color-menu="' +
    escapeHtml(group.key) +
    '" title="' + escapeHtml(uiText("vfltSetColour", "Set colour")) + '"' +
    triggerStyle +
    ' aria-label="' +
    escapeHtml(uiText("vfltSelectColourFor", "Select colour for {name}", { name: group.name })) +
    '"></button>';
  if (isOpen) {
    html += '<div class="classifier-color-palette" role="listbox">';
    for (const option of FILTER_COLOR_PALETTE) {
      const isOriginal = option.value === CLASSIFIER_ORIGINAL_MATERIAL;
      const isSelected = isOriginal ? !selected : selected === option.value;
      const classes = [
        "classifier-color-option",
        isOriginal ? "is-original" : "",
        isSelected ? "selected" : "",
      ]
        .filter(Boolean)
        .join(" ");
      const style = isOriginal
        ? ""
        : ' style="--classifier-color: ' + escapeHtml(option.value) + '"';
      html +=
        '<button type="button" class="' +
        classes +
        '" data-filter-color-key="' +
        escapeHtml(group.key) +
        '" data-filter-color-value="' +
        escapeHtml(option.value) +
        '" title="' +
        escapeHtml(option.label) +
        '"' +
        style +
        "></button>";
    }
    html += "</div>";
  }
  html += "</div>";
  return html;
}

/**
 * Wires the rendered filter panel controls.
 */
function bindFilterPanel() {
  filterPopupContent.querySelectorAll("[data-filter-pick]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      const kind = btn.getAttribute("data-filter-pick");
      if (kind === "models") {
        const all = filterAllEntries();
        openFilterChecklist(btn, {
          kind,
          items: all.map((e2, i) => ({ value: String(e2.modelId), label: getModelDisplayName(e2.model, e2.modelId, i) })),
          selected: filterScopeEntries().map((e2) => String(e2.modelId)),
          search: all.length > 8,
          onApply: (set) => onFilterModelsChange(set).catch((err) => console.warn("[Filter] models failed:", err)),
        });
      } else if (kind === "classes") {
        openFilterChecklist(btn, {
          kind,
          items: state.filterClasses.map((c) => ({
            value: c.name,
            label: c.name + " (" + c.count + (c.models > 1 ? " · " + uiText("vfltNModels", "{n} models", { n: c.models }) : "") + ")",
          })),
          selected: [...state.filterClassSet],
          search: true,
          onApply: (set) => onFilterClassesChange(set).catch((err) => console.warn("[Filter] classes failed:", err)),
        });
      }
    });
  });

  const search = filterPopupContent.querySelector("[data-filter-prop-search]");
  if (search) {
    const showList = () => {
      const list = filterPopupContent.querySelector("[data-filter-prop-list]");
      if (list) { list.innerHTML = renderFilterPropList(); bindFilterPropList(); }
    };
    // clicking the box shows every property again
    search.addEventListener("focus", () => {
      if (state.filterPropListOpen) return;
      state.filterPropListOpen = true;
      showList();
    });
    search.addEventListener("input", () => {
      state.filterPropSearch = search.value;
      const list = filterPopupContent.querySelector("[data-filter-prop-list]");
      if (list) { list.innerHTML = renderFilterPropList(); bindFilterPropList(); }
    });
    search.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        const first = filterPopupContent.querySelector("[data-filter-prop-pick]");
        if (first) { e.preventDefault(); first.click(); }
      } else if (e.key === "Escape" && (search.value || state.filterPropListOpen)) {
        e.preventDefault();
        e.stopPropagation();
        search.value = "";
        state.filterPropSearch = "";
        state.filterPropListOpen = false;
        search.blur();
        renderFilterPanel();
      }
    });
  }
  bindFilterPropList();

  filterPopupContent.querySelectorAll("[data-filter-key]").forEach((input) => {
    input.addEventListener("change", (e) => {
      const key = e.currentTarget.getAttribute("data-filter-key");
      if (e.currentTarget.checked) state.filterActiveKeys.add(key);
      else state.filterActiveKeys.delete(key);
      if (state.filterIsolated) {
        // Live-update an active isolation as checks change.
        state.filterIsolated = false;
        toggleFilterIsolation().catch(() => { });
      } else {
        renderFilterPanel();
      }
    });
  });

  filterPopupContent
    .querySelector("[data-filter-toggle-all]")
    ?.addEventListener("change", (e) => {
      if (e.currentTarget.checked) {
        state.filterGroups.forEach((g) => state.filterActiveKeys.add(g.key));
      } else {
        state.filterActiveKeys.clear();
      }
      renderFilterPanel();
    });

  filterPopupContent
    .querySelector("[data-filter-color-all]")
    ?.addEventListener("click", () => {
      onFilterColorAllClick().catch((err) =>
        console.warn("[Filter] color all failed:", err),
      );
    });

  filterPopupContent
    .querySelectorAll("[data-filter-color-menu]")
    .forEach((button) => {
      button.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const key = e.currentTarget.getAttribute("data-filter-color-menu");
        state.filterPaletteOpenKey =
          state.filterPaletteOpenKey === key ? null : key;
        renderFilterPanel();
      });
    });

  filterPopupContent
    .querySelectorAll("[data-filter-color-value]")
    .forEach((button) => {
      button.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const key = e.currentTarget.getAttribute("data-filter-color-key");
        const value = e.currentTarget.getAttribute("data-filter-color-value");
        setFilterGroupColor(key, value).catch((err) =>
          console.warn("[Filter] color failed:", err),
        );
      });
    });

  filterPopupContent
    .querySelector("[data-filter-isolate]")
    ?.addEventListener("click", () => {
      toggleFilterIsolation().catch((err) =>
        console.warn("[Filter] isolation failed:", err),
      );
    });

  filterPopupContent.querySelectorAll("[data-filter-prop]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const prop = btn.getAttribute("data-filter-prop");
      if (state.filterCollapsedProps.has(prop))
        state.filterCollapsedProps.delete(prop);
      else state.filterCollapsedProps.add(prop);
      renderFilterPanel();
    });
  });

  filterPopupContent
    .querySelectorAll("[data-filter-load-more]")
    .forEach((btn) => {
      btn.addEventListener("click", () => {
        const prop = btn.getAttribute("data-filter-load-more");
        const cur =
          state.filterShownCounts.get(prop) || FILTER_VALUE_PAGE_SIZE;
        state.filterShownCounts.set(prop, cur + FILTER_VALUE_PAGE_SIZE);
        renderFilterPanel();
      });
    });

  filterPopupContent
    .querySelectorAll("[data-filter-prop-color]")
    .forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        toggleFilterPropColor(btn.getAttribute("data-filter-prop-color")).catch(
          (err) => console.warn("[Filter] prop color failed:", err),
        );
      });
    });

  filterPopupContent
    .querySelectorAll("[data-filter-prop-isolate]")
    .forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        toggleFilterPropIsolation(
          btn.getAttribute("data-filter-prop-isolate"),
        ).catch((err) =>
          console.warn("[Filter] prop isolate failed:", err),
        );
      });
    });
}

// ── Choice changes (each drops the downstream result) ────────

async function onFilterModelsChange(set) {
  const all = filterAllEntries().map((e) => String(e.modelId));
  state.filterModelIds = !set.size || all.every((id) => set.has(id)) ? null : new Set(set);
  state.filterClasses = [];
  state.filterPropOptions = [];
  await clearFilterResults();
  renderFilterPanel();
  await ensureFilterClasses();
  if (state.filterClassSet.size) {
    await ensureFilterProps();
    if (state.filterPropKey) await buildFilterGroups();
  }
}

async function onFilterClassesChange(set) {
  state.filterClassSet = new Set(set);
  state.filterPropOptions = [];
  await clearFilterResults();
  renderFilterPanel();
  await ensureFilterProps();
  if (state.filterPropKey) await buildFilterGroups();
}

async function onFilterPropPick(key) {
  state.filterPropKey = key || null;
  state.filterPropSearch = "";
  state.filterPropListOpen = false;
  await clearFilterResults();
  renderFilterPanel();
  if (state.filterPropKey) await buildFilterGroups();
}

/**
 * Builds the small classifier status message shown in the panel.
 */
function getClassifierStatusText() {
  if (!state.classifierReady) return "";
  if (state.classifierActiveKeys.size === 0) return uiText("vwAllGroupsHidden", "All groups hidden.");
  if (!state.classifierVisibleExpressIDs) return uiText("vwAllGroupsVisible", "All groups visible.");
  return uiText("vwElementsVisible", "{n} elements visible.", { n: state.classifierVisibleExpressIDs.size });
}

/**
 * Opens the properties panel without toggling it closed when it is already visible.
 */
function showViewerPropertiesPanel() {
  closeClassifierPanel();
  closeSettingsPanel();
  propPopup?.classList.remove("closed");
  document.getElementById("v3d-btn-properties")?.setAttribute("active", "");
  renderViewerProperties();
}

/**
 * Hides the currently selected elements and refreshes viewer visibility.
 */
async function hideSelectedElements() {
  const ids = state.selectedExpressIDs
    .map((id) => Number(id))
    .filter((id) => Number.isFinite(id));

  if (ids.length === 0) {
    setViewerStatus(uiText("vwSelectElementsBeforeHiding", "Select elements before hiding."));
    return;
  }

  ids.forEach((id) => state.userHiddenExpressIDs.add(id));
  await refreshViewerVisibility();
  selectByExpressID(null, "visibility");
  setViewerStatus(
    ids.length === 1
      ? uiText("vwHidden", "Hidden #{id}.", { id: ids[0] })
      : uiText("vwHiddenElements", "Hidden {n} elements.", { n: ids.length }),
  );
}

/**
 * Isolates the current selection and refreshes viewer visibility.
 */
async function isolateSelectedElements(
  btn = document.getElementById("v3d-btn-isolate"),
) {
  if (state.selectedExpressIDs.length === 0) {
    setViewerStatus(uiText("vwSelectElementsBeforeIsolating", "Select elements before isolating."));
    return;
  }

  state.isolateActive = true;
  state.isolatedExpressIDs = [...state.selectedExpressIDs];
  state.isolatedByModel = null;
  btn?.setAttribute("active", "");
  await refreshIsolation();
  setViewerStatus(
    state.isolatedExpressIDs.length === 1
      ? uiText("vwIsolated", "Isolated #{id}.", { id: state.isolatedExpressIDs[0] })
      : uiText("vwIsolatedElements", "Isolated {n} elements.", { n: state.isolatedExpressIDs.length }),
  );
}

/**
 * Toggles isolation of the current selection and refreshes viewer visibility.
 */
async function toggleIsolation(btn) {
  if (state.isolateActive) {
    await deactivateIsolation(btn);
    return;
  }
  await isolateSelectedElements(btn);
}

/**
 * Turns isolation mode off and restores visibility for non-classifier-hidden elements.
 */
async function deactivateIsolation(
  btn = document.getElementById("v3d-btn-isolate"),
) {
  state.isolateActive = false;
  state.isolatedExpressIDs = [];
  state.isolatedByModel = null;
  if (state.filterIsolated) {
    state.filterIsolated = false;
    state.filterIsolatedProp = null;
    renderFilterPanel();
  }
  btn?.removeAttribute("active");
  await refreshIsolation();
  setViewerStatus(
    state.selectedExpressID != null
      ? uiText("vwSelected", "Selected #{id}.", { id: state.selectedExpressID })
      : uiText("vwModelLoaded", "Model loaded."),
  );
}

/**
 * Clears manual hide and isolation visibility restrictions.
 * Classifier filters and default hidden spaces remain untouched.
 */
async function unhideAllElements() {
  const hadManualHidden = state.userHiddenExpressIDs.size > 0;
  const hadIsolation = state.isolateActive;

  state.userHiddenExpressIDs.clear();

  if (hadIsolation) {
    await deactivateIsolation();
  } else {
    await refreshViewerVisibility();
  }

  setViewerStatus(
    hadManualHidden || hadIsolation
      ? uiText("vwManualHideIsolateCleared", "Manual hide/isolate cleared.")
      : uiText("vwNoManuallyHiddenElements", "No manually hidden elements."),
  );
}

document
  .getElementById("v3d-btn-fit")
  .addEventListener("click", () => fitToView());
document
  .getElementById("v3d-btn-measure")
  .addEventListener("click", (e) => toggleMeasureMode(e.currentTarget));
document
  .getElementById("v3d-btn-autodim")
  ?.addEventListener("click", (e) => toggleAutoDimensionMode(e.currentTarget));
document
  .getElementById("v3d-btn-axismeasure")
  ?.addEventListener("click", (e) => toggleAxisMeasureMode(e.currentTarget));
document
  .getElementById("v3d-btn-area")
  ?.addEventListener("click", (e) => toggleAreaMode(e.currentTarget));
document
  .getElementById("v3d-btn-clip")
  .addEventListener("click", (e) => toggleSectionPlane(e.currentTarget));
document
  .getElementById("v3d-btn-section-down")
  ?.addEventListener("click", (e) => createHorizontalDownSection(e.currentTarget));
document
  .getElementById("v3d-btn-clipbox")
  ?.addEventListener("click", (e) => toggleClippingBox(e.currentTarget));
document
  .getElementById("v3d-btn-isolate")
  .addEventListener("click", (e) => toggleIsolation(e.currentTarget));
{
  const navBtn = document.getElementById("v3d-btn-nav");
  if (navBtn) {
    if (state.enhancedNav) navBtn.setAttribute("active", "");
    navBtn.addEventListener("click", (e) =>
      toggleEnhancedNavigation(e.currentTarget),
    );
  }
  const walkBtn = document.getElementById("v3d-btn-walk");
  if (walkBtn) {
    walkBtn.addEventListener("click", () => setFirstPerson(!state.firstPerson));
  }
}
document
  .getElementById("v3d-btn-classifier")
  ?.addEventListener("click", (e) => toggleClassifierPanel(e.currentTarget));
document
  .getElementById("v3d-btn-grids")
  ?.addEventListener("click", (e) =>
    toggleProjectGrids(e.currentTarget).catch((err) =>
      console.warn("[Grids] toggle failed:", err),
    ),
  );
document
  .getElementById("v3d-btn-filter")
  ?.addEventListener("click", (e) => toggleFilterPanel(e.currentTarget));
document
  .getElementById("v3d-btn-reset-filters")
  ?.addEventListener("click", () =>
    resetAllFilters().catch((err) =>
      console.warn("[ResetFilters] failed:", err),
    ),
  );
document
  .getElementById("v3d-btn-properties")
  .addEventListener("click", (e) => toggleViewerProperties(e.currentTarget));
document
  .getElementById("v3d-btn-settings")
  ?.addEventListener("click", (e) => toggleSettingsPanel(e.currentTarget));


// "Additional tools" flyout (stone icon): Attribute explorer, IDS Validation,
// External Data, DXF Export. Same pattern as the section/dimension groups;
// action buttons keep their original IDs so qcp/ext/dxf wiring stays intact.
(function wireToolsMenu() {
  const group = document.getElementById("v3d-tools-group");
  const button = document.getElementById("v3d-btn-tools");
  const panel = document.getElementById("v3d-tools-menu");
  if (!group || !button || !panel) return;

  const close = () => {
    group.classList.remove("open");
    button.setAttribute("aria-expanded", "false");
  };

  button.addEventListener("click", (e) => {
    e.stopPropagation();
    const willOpen = !group.classList.contains("open");
    closeAllViewerMenus(group);
    group.classList.toggle("open", willOpen);
    button.setAttribute("aria-expanded", willOpen ? "true" : "false");
  });

  panel.addEventListener("click", (e) => {
    e.stopPropagation();
    if (e.target.closest(".viewer-menu-item"))
      requestAnimationFrame(close);
  });

  document.addEventListener("click", (e) => {
    // Theme changes only presentation; keep unfinished menu choices open.
    if (e.target?.closest?.("[data-theme-toggle], #theme-toggle")) return;
    if (!group.contains(e.target)) close();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") close();
  });

  // stone button lights up while any grouped tool is active
  const items = ["qcp-btn-explorer-dock", "qcp-btn-outliner", "ext-btn-dock"]
    .map((id) => document.getElementById(id))
    .filter(Boolean);
  const sync = () => {
    const anyActive = items.some((b) => b.hasAttribute("active"));
    if (anyActive) button.setAttribute("active", "");
    else button.removeAttribute("active");
  };
  const mo = new MutationObserver(sync);
  for (const b of items)
    mo.observe(b, { attributes: true, attributeFilter: ["active"] });
  sync();
})();

// Section submenu in the bottom toolbar. The original action buttons keep their
// existing IDs, so all section-plane and clipping-box logic above stays intact.
const sectionMenuGroup = document.getElementById("v3d-section-group");
const sectionMenuButton = document.getElementById("v3d-btn-section");
const sectionMenuPanel = document.getElementById("v3d-section-menu");

// Closes every bottom-toolbar dropdown group except the one passed. Opening a
// group calls this so two menus can never be open at once (their own
// stopPropagation prevents the document outside-click handler from closing the
// other one).
function closeAllViewerMenus(except) {
  document.querySelectorAll(".viewer-menu-group.open").forEach((g) => {
    if (g === except) return;
    g.classList.remove("open");
    g.querySelector(".viewer-menu-toggle")?.setAttribute("aria-expanded", "false");
  });
}

function closeSectionMenu() {
  sectionMenuGroup?.classList.remove("open");
  sectionMenuButton?.setAttribute("aria-expanded", "false");
}

function syncSectionMenuActive() {
  const sectionActive =
    document.getElementById("v3d-btn-clip")?.hasAttribute("active") ||
    document.getElementById("v3d-btn-section-down")?.hasAttribute("active") ||
    document.getElementById("v3d-btn-clipbox")?.hasAttribute("active");

  if (sectionActive) sectionMenuButton?.setAttribute("active", "");
  else sectionMenuButton?.removeAttribute("active");
}

if (sectionMenuGroup && sectionMenuButton && sectionMenuPanel) {
  sectionMenuButton.addEventListener("click", (e) => {
    e.stopPropagation();
    const willOpen = !sectionMenuGroup.classList.contains("open");
    closeAllViewerMenus(sectionMenuGroup);
    sectionMenuGroup.classList.toggle("open", willOpen);
    sectionMenuButton.setAttribute("aria-expanded", willOpen ? "true" : "false");
  });

  sectionMenuPanel.addEventListener("click", (e) => {
    e.stopPropagation();
    if (e.target.closest(".viewer-menu-item")) {
      requestAnimationFrame(() => {
        closeSectionMenu();
        syncSectionMenuActive();
      });
    }
  });

  document.addEventListener("click", (e) => {
    // Theme changes only presentation; keep unfinished menu choices open.
    if (e.target?.closest?.("[data-theme-toggle], #theme-toggle")) return;
    if (!sectionMenuGroup.contains(e.target)) closeSectionMenu();
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeSectionMenu();
  });

  const sectionActiveObserver = new MutationObserver(syncSectionMenuActive);
  ["v3d-btn-clip", "v3d-btn-section-down", "v3d-btn-clipbox"].forEach((id) => {
    const button = document.getElementById(id);
    if (button) sectionActiveObserver.observe(button, { attributes: true, attributeFilter: ["active"] });
  });
  syncSectionMenuActive();
}

// Dimension tools grouped like the section tools (Measure + Auto Dimension).
const dimensionMenuGroup = document.getElementById("v3d-dimension-group");
const dimensionMenuButton = document.getElementById("v3d-btn-dimension");
const dimensionMenuPanel = document.getElementById("v3d-dimension-menu");

function closeDimensionMenu() {
  dimensionMenuGroup?.classList.remove("open");
  dimensionMenuButton?.setAttribute("aria-expanded", "false");
}

function syncDimensionMenuActive() {
  const active =
    document.getElementById("v3d-btn-measure")?.hasAttribute("active") ||
    document.getElementById("v3d-btn-autodim")?.hasAttribute("active") ||
    document.getElementById("v3d-btn-axismeasure")?.hasAttribute("active") ||
    document.getElementById("v3d-btn-area")?.hasAttribute("active");
  if (active) dimensionMenuButton?.setAttribute("active", "");
  else dimensionMenuButton?.removeAttribute("active");
}

if (dimensionMenuGroup && dimensionMenuButton && dimensionMenuPanel) {
  dimensionMenuButton.addEventListener("click", (e) => {
    e.stopPropagation();
    const willOpen = !dimensionMenuGroup.classList.contains("open");
    closeAllViewerMenus(dimensionMenuGroup);
    dimensionMenuGroup.classList.toggle("open", willOpen);
    dimensionMenuButton.setAttribute("aria-expanded", willOpen ? "true" : "false");
  });

  dimensionMenuPanel.addEventListener("click", (e) => {
    e.stopPropagation();
    if (e.target.closest(".viewer-menu-item")) {
      requestAnimationFrame(() => {
        closeDimensionMenu();
        syncDimensionMenuActive();
      });
    }
  });

  document.addEventListener("click", (e) => {
    // Theme changes only presentation; keep unfinished menu choices open.
    if (e.target?.closest?.("[data-theme-toggle], #theme-toggle")) return;
    if (!dimensionMenuGroup.contains(e.target)) closeDimensionMenu();
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeDimensionMenu();
  });

  const dimActiveObserver = new MutationObserver(syncDimensionMenuActive);
  ["v3d-btn-measure", "v3d-btn-autodim", "v3d-btn-axismeasure", "v3d-btn-area"].forEach((id) => {
    const button = document.getElementById(id);
    if (button)
      dimActiveObserver.observe(button, {
        attributes: true,
        attributeFilter: ["active"],
      });
  });
  syncDimensionMenuActive();
}
document
  .getElementById("v3d-btn-reset")
  .addEventListener("click", () => resetCameraToInitial(true));
document
  .getElementById("v3d-btn-rot-left")
  .addEventListener("click", () => rotateView(-Math.PI / 2));
document
  .getElementById("v3d-btn-rot-right")
  .addEventListener("click", () => rotateView(Math.PI / 2));
if (propPopupClose)
  propPopupClose.addEventListener("click", () =>
    toggleViewerProperties(document.getElementById("v3d-btn-properties")),
  );
if (classifierPopupClose)
  classifierPopupClose.addEventListener("click", closeClassifierPanel);
if (filterPopupClose)
  filterPopupClose.addEventListener("click", closeFilterPanel);
if (settingsPopupClose)
  settingsPopupClose.addEventListener("click", closeSettingsPanel);
setupPropertiesPopupResize();
wirePropPanelTabs();
wireInspectorTabs();
wireTreeSearch();
wireTreeModelSelect();

// ============================================================
// 14. RESIZE
// ============================================================
window.addEventListener("resize", () => {
  updateHorizonBackgroundPlane();
  if (world?.renderer?.update) world.renderer.update();
  updateMeasureLabels();
  updateGizmoScales();
  if (viewCubeGizmo) viewCubeGizmo.update();
});

if (window.lucide && window.lucide.createIcons) window.lucide.createIcons();

window.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (state.areaMode) {
    exitAreaMode();
    clearMeasurements();
    setViewerStatus(state.modelLoaded ? uiText("vwModelLoaded", "Model loaded.") : "");
    return;
  }
  if (state.axisMeasureMode) {
    exitAxisMeasureMode();
    clearMeasurements();
    setViewerStatus(state.modelLoaded ? uiText("vwModelLoaded", "Model loaded.") : "");
    return;
  }
  if (state.autoDimensionMode) {
    exitAutoDimensionMode();
    clearMeasurements();
    setViewerStatus(state.modelLoaded ? uiText("vwModelLoaded", "Model loaded.") : "");
    return;
  }
  if (state.measureMode) clearMeasurements();
  selectByExpressID(null, "3d");
});

// ============================================================
// 15. STRUCTURE INSPECTOR — post-load hook
// ============================================================
/**
 * Runs structure-inspector, picking, and classifier preloading steps after a model is loaded.
 */
async function onModelLoaded(model) {
  // Filename strip in tree header
  if (treeFilename && state.loadedFile) {
    refreshTreeModelSelect();
    treeFilename.title = state.loadedFile.name;
  }

  // Build IFC type code -> name map once
  if (!state.typeNameMap) state.typeNameMap = buildTypeNameMap();

  // Build relation indices (spatial + psets) from the IFC entities
  state.spatialIndex = null;
  state.psetIndex = null;
  state.indexPromise = null;

  // Wire 3D picking (idempotent)
  setupPicking();

  // Preload in the background, never blocking the render:
  //  - classifier first (it does not need the tree index). Inside a load
  //    queue it is skipped: the queue builds ONCE for the final model set.
  //  - tree index afterwards, when the browser is idle, so the Tree panel
  //    is still ready early. Classifier fallbacks that need it build it.
  const preloadIndexes = () =>
    scheduleIdleTask(() => ensureStructureIndexes().catch((err) => console.warn("[Preload] tree index failed:", err)));
  if (state.loadQueueInfo && state.loadQueueInfo.total > 1) {
    preloadIndexes();
  } else {
    ensureClassifierReady()
      .catch((err) => console.warn("[Preload] classifier failed:", err))
      .finally(preloadIndexes);
  }

  // Enable navigation to tree
  if (navTree) {
    navTree.disabled = false;
    navTree.removeAttribute("title");
  }

  // Debug — useful for inspecting the fragment runtime API
  debugFragmentAPI(state.modelRoot);
}

/**
 * Builds spatial and property-set indexes once and shares the in-flight build promise.
 */
async function ensureStructureIndexes() {
  if (state.spatialIndex && state.psetIndex) return true;
  if (!state.currentModel) return false;
  if (state.indexPromise) return state.indexPromise;

  const treeVisible = treeSection && !treeSection.classList.contains("hidden");
  if (treeVisible && treeRoot) {
    treeRoot.innerHTML =
      '<p class="text-slate-400 italic text-center py-8 text-xs">' + escapeHtml(uiText("vtreeIndexingStructure", "Indexing structure...")) + '</p>';
  }

  const model = state.currentModel;
  state.indexPromise = (async () => {
    try {
      state.spatialIndex = await buildSpatialIndex(model);
      state.psetIndex = await buildPsetIndex(model);
      return true;
    } catch (err) {
      console.warn("[Tree] index build failed:", err);
      state.indexPromise = null;
      if (
        treeSection &&
        !treeSection.classList.contains("hidden") &&
        treeRoot
      ) {
        treeRoot.innerHTML =
          '<p class="text-red-500 italic text-center py-8 text-xs">' + escapeHtml(uiText("vtreeStructureIndexFailed", "Structure index failed.")) + '</p>';
      }
      return false;
    }
  })();

  return state.indexPromise;
}

// ============================================================
// 16. STRUCTURE INSPECTOR — IFC indices
// ============================================================
/**
 * Builds a lookup from numeric WebIFC type codes to IFC class names.
 */
function buildTypeNameMap() {
  const map = {};
  for (const key of Object.keys(WEBIFC)) {
    const v = WEBIFC[key];
    if (
      typeof v === "number" &&
      /^IFC[A-Z0-9]+$/.test(key) &&
      map[v] === undefined
    ) {
      map[v] = key;
    }
  }
  return map;
}

/**
 * Converts a WebIFC numeric type code into a readable IFC class name.
 */
function getIfcTypeName(code) {
  if (typeof code !== "number") return String(code || "UNKNOWN");
  return (state.typeNameMap && state.typeNameMap[code]) || `TYPE_${code}`;
}

// Resolve raw IFC reference forms (number | {value} | array) to plain numeric ID(s)
/**
 * Normalizes IFC relationship references into an array of numeric local IDs.
 */
function toIdArray(ref) {
  if (ref == null) return [];
  if (Array.isArray(ref)) {
    const out = [];
    for (const r of ref) out.push(...toIdArray(r));
    return out;
  }
  if (typeof ref === "number") return [ref];
  if (typeof ref === "object" && "value" in ref) {
    return toIdArray(ref.value);
  }
  return [];
}

/**
 * Converts wrapped IFC reference values into plain numeric IDs when possible.
 */
function asLocalId(value) {

  const raw = unwrapValue(value);
  return typeof raw === "number" && Number.isFinite(raw) ? raw : null;
}

/**
 * Reads a direct IFC item attribute and unwraps its value for easier use.
 */
function readAttr(item, key) {
  if (!item || item[key] == null) return null;
  return unwrapValue(item[key]);
}

/**
 * Determines an IFC item category from type metadata or a fallback value.
 */
function getItemCategory(item, fallback) {
  const category =
    readAttr(item, "_category") ||
    readAttr(item, "category") ||
    readAttr(item, "type") ||
    fallback ||
    "UNKNOWN";
  if (typeof category === "number") return getIfcTypeName(category);
  return String(category).toUpperCase();
}

/**
 * Adds a child ID to a parent-to-children map while avoiding duplicate entries.
 */
// the child list stays an array (tree consumers), a side Set keeps the
// duplicate check O(1) on large storeys
const _childSeen = new WeakMap();
function appendChild(map, parentID, childID) {
  let arr = map.get(parentID);
  if (!arr) { arr = []; map.set(parentID, arr); }
  let seen = _childSeen.get(arr);
  if (!seen) { seen = new Set(arr); _childSeen.set(arr, seen); }
  if (!seen.has(childID)) { seen.add(childID); arr.push(childID); }
}

// Yield to the event loop so a long synchronous tree-walk doesn't block
// the 3D render. Prefers scheduler.yield() (resumes at higher priority than
// setTimeout) and falls back to a 0ms timer where it's unavailable.
const yieldToEventLoop =
  typeof scheduler !== "undefined" && typeof scheduler.yield === "function"
    ? () => scheduler.yield()
    : () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Builds parent/child/spatial containment indexes from IFC relationship entities.
 */
async function buildSpatialIndex(model) {
  if (typeof model.getSpatialStructure === "function") {
    const aggMap = new Map();
    const containerMap = new Map();
    const rootIDs = [];
    const rootSeen = new Set();
    const categoryById = new Map();
    const spatialTree = await model.getSpatialStructure();

    const YIELD_EVERY = 5000; // nodes processed between event-loop yields
    let processed = 0;

    // Iterative DFS. Children are pushed in reverse so pop() visits them in
    // original order — preserving the tree ordering the recursive walk gave.
    const stack = Array.isArray(spatialTree)
      ? spatialTree
        .slice()
        .reverse()
        .map((node) => ({ node, parentID: null }))
      : [{ node: spatialTree, parentID: null }];

    while (stack.length) {
      const { node, parentID } = stack.pop();
      if (!node) continue;

      const id = asLocalId(node.localId);
      const category = node.category
        ? String(node.category).toUpperCase()
        : "UNKNOWN";
      let nextParent = parentID;

      if (id != null) {
        categoryById.set(id, category);
        if (parentID == null) {
          if (!rootSeen.has(id)) { rootSeen.add(id); rootIDs.push(id); }
        } else {
          appendChild(aggMap, parentID, id);
        }
        nextParent = id;
      }

      const children = Array.isArray(node.children) ? node.children : [];
      for (let i = children.length - 1; i >= 0; i--) {
        stack.push({ node: children[i], parentID: nextParent });
      }

      if (++processed % YIELD_EVERY === 0) await yieldToEventLoop();
    }

    console.log("[Tree] fragments spatial tree:", {
      roots: rootIDs.length,
      parents: aggMap.size,
      categories: categoryById.size,
    });

    return { aggMap, containerMap, rootIDs, categoryById, spatialTree };
  }

  // parentID -> [childIDs] from IfcRelAggregates
  const aggMap = new Map();
  // structureID -> [elementIDs] from IfcRelContainedInSpatialStructure
  const containerMap = new Map();

  const aggregates = await getAllOfType(model, WEBIFC.IFCRELAGGREGATES);
  for (const [, rel] of aggregates) {
    const parents = toIdArray(rel.RelatingObject);
    const children = toIdArray(rel.RelatedObjects);
    if (parents.length === 0) continue;
    const p = parents[0];
    const arr = aggMap.get(p) || [];
    arr.push(...children);
    aggMap.set(p, arr);
  }

  const contained = await getAllOfType(
    model,
    WEBIFC.IFCRELCONTAINEDINSPATIALSTRUCTURE,
  );
  for (const [, rel] of contained) {
    const parents = toIdArray(rel.RelatingStructure);
    const elements = toIdArray(rel.RelatedElements);
    if (parents.length === 0) continue;
    const p = parents[0];
    const arr = containerMap.get(p) || [];
    arr.push(...elements);
    containerMap.set(p, arr);
  }

  // Roots: IFCPROJECT entities (fallback: IFCSITE/BUILDING without aggregation parent)
  const projects = await getAllOfType(model, WEBIFC.IFCPROJECT);
  let rootIDs = Array.from(projects.keys());
  if (rootIDs.length === 0) {
    const sites = await getAllOfType(model, WEBIFC.IFCSITE);
    const buildings = await getAllOfType(model, WEBIFC.IFCBUILDING);
    const childIDs = new Set();
    aggMap.forEach((children) => children.forEach((id) => childIDs.add(id)));
    const candidates = [...sites.keys(), ...buildings.keys()];
    rootIDs = candidates.filter((id) => !childIDs.has(id));
  }

  console.log("[Tree] index:", {
    aggregates: aggMap.size,
    containers: containerMap.size,
    rootIDs,
  });

  return { aggMap, containerMap, rootIDs };
}

/**
 * Builds a lookup from element IDs to related property-set IDs.
 */
async function buildPsetIndex(model) {
  const idx = new Map();
  if (typeof model.getItemsData === "function") {
    return idx;
  }
  const defines = await getAllOfType(model, WEBIFC.IFCRELDEFINESBYPROPERTIES);
  for (const [, rel] of defines) {
    const psetIDs = toIdArray(rel.RelatingPropertyDefinition);
    const objs = toIdArray(rel.RelatedObjects);
    for (const oid of objs) {
      const arr = idx.get(oid) || [];
      for (const pid of psetIDs) arr.push(pid);
      idx.set(oid, arr);
    }
  }
  console.log("[Tree] pset index size:", idx.size);
  return idx;
}

// Cross-version helper. Returns a Map<expressID, propertiesObject>.
/**
 * Reads all IFC entities of a given WebIFC type across supported model API variants.
 */
async function getAllOfType(model, code) {
  if (code === undefined) return new Map();
  try {
    if (typeof model.getAllPropertiesOfType === "function") {
      const res = await model.getAllPropertiesOfType(code);
      if (res instanceof Map) return res;
      if (res && typeof res === "object") {
        const m = new Map();
        for (const k of Object.keys(res)) m.set(Number(k), res[k]);
        return m;
      }
    }
    if (typeof model.getAllPropertiesOfClass === "function") {
      const res = await model.getAllPropertiesOfClass(code);
      if (res instanceof Map) return res;
      if (Array.isArray(res)) {
        const m = new Map();
        for (const item of res) {
          const id = item.expressID ?? item.expressId;
          if (id != null) m.set(id, item);
        }
        return m;
      }
    }
  } catch (e) {
    console.warn("[getAllOfType] failed for code", code, e);
  }
  return new Map();
}

/**
 * Reads properties for one express ID across supported model API variants.
 */
async function getProperties(model, expressID) {
  try {
    if (typeof model.getItemsData === "function") {
      const [item] = await model.getItemsData([expressID], {
        attributesDefault: true,
      });
      return item || null;

    }
    if (typeof model.getProperties === "function") {
      return await model.getProperties(expressID);
    }
  } catch (e) {
    console.warn("[getProperties] failed for", expressID, e);
  }
  return null;
}

// ============================================================
// 17. STRUCTURE INSPECTOR — tree build + render
// ============================================================
/**
 * Builds the structure-inspector tree data and renders the first tree level.
 */
async function buildAndRenderTree() {
  if (!state.currentModel || !state.spatialIndex) {
    treeRoot.innerHTML =
      '<p class="text-slate-400 italic text-center py-8 text-xs">' + escapeHtml(uiText("vtreeNoModelLoaded", "No model loaded.")) + '</p>';
    return;
  }

  // Non-spatial groupings (Type / IFC Class / Materials) build a flat two-level
  // tree via a shared helper; the spatial "Structure Tree" keeps its own logic.
  if (state.treeMode && state.treeMode !== "structure") {
    await buildAlternateTree(state.treeMode);
    return;
  }

  treeRoot.innerHTML =
    '<p class="text-slate-400 italic text-center py-8 text-xs">' + escapeHtml(uiText("vtreeBuildingTree", "Building tree…")) + '</p>';

  try {
    // Collect all reachable IDs from roots via aggMap + containerMap
    const { aggMap, containerMap, rootIDs, categoryById } = state.spatialIndex;

    const visitedSet = new Set();
    const allIDs = [];
    const queue = [...rootIDs];
    while (queue.length) {
      const id = queue.shift();
      if (visitedSet.has(id)) continue;
      visitedSet.add(id);
      allIDs.push(id);
      const kids = (aggMap.get(id) || []).concat(containerMap.get(id) || []);
      for (const k of kids) if (!visitedSet.has(k)) queue.push(k);
    }

    const propsArr =
      typeof state.currentModel.getItemsData === "function"
        ? await state.currentModel.getItemsData(allIDs, {
          attributesDefault: true,
        })
        : await Promise.all(
          allIDs.map((id) => getProperties(state.currentModel, id)),
        );

    state.treeDataById.clear();
    state.treePathByID.clear();

    for (let i = 0; i < allIDs.length; i++) {
      const id = allIDs[i];
      const props = propsArr[i];
      const childIDs = (aggMap.get(id) || []).concat(
        containerMap.get(id) || [],
      );
      const typeCode = props?.type ?? null;
      const type = getItemCategory(
        props,
        categoryById?.get(id) ||
        (typeCode != null ? getIfcTypeName(typeCode) : "UNKNOWN"),
      );
      const name =
        readAttr(props, "Name") || readAttr(props, "LongName") || `#${id}`;
      const guid =
        readAttr(props, "GlobalId") || readAttr(props, "_guid") || null;
      state.treeDataById.set(id, { id, type, name, guid, childIDs });
    }

    // Class grouping: under each spatial container, non-spatial children
    // are bucketed into synthetic per-IFC-class group nodes, so all doors,
    // all rooms, etc. sit together. Spaces group too ("Space") but remain
    // grouping parents for their own contained elements.
    const CONTAINER_SET = new Set([
      "IFCPROJECT",
      "IFCSITE",
      "IFCBUILDING",
      "IFCBUILDINGSTOREY",
      "IFCSPACE",
    ]);
    const DIRECT_SET = new Set([
      "IFCPROJECT",
      "IFCSITE",
      "IFCBUILDING",
      "IFCBUILDINGSTOREY",
    ]);
    for (const [pid, node] of [...state.treeDataById]) {
      if (!CONTAINER_SET.has(node.type)) continue;
      const direct = [];
      const byClass = new Map();
      for (const cid of node.childIDs) {
        const kid = state.treeDataById.get(cid);
        if (!kid) continue;
        if (DIRECT_SET.has(kid.type)) {
          direct.push(cid);
        } else {
          if (!byClass.has(kid.type)) byClass.set(kid.type, []);
          byClass.get(kid.type).push(cid);
        }
      }
      if (!byClass.size) continue;
      const newChildIDs = [...direct];
      for (const [cls, ids] of byClass) {
        const gid = `__cls__:${pid}:${cls}`;
        state.treeDataById.set(gid, {
          id: gid,
          isGroup: true,
          type: cls,
          name: String(cls).replace(/^IFC/, ""),
          guid: null,
          count: ids.length,
          childIDs: ids,
        });
        newChildIDs.push(gid);
      }
      node.childIDs = newChildIDs;
    }

    // Build paths for ancestor expansion
    function visitPath(id, ancestors) {
      const node = state.treeDataById.get(id);
      if (!node) return;
      const path = ancestors.concat(id);
      state.treePathByID.set(id, path);
      for (const cid of node.childIDs) visitPath(cid, path);
    }
    for (const rid of rootIDs) visitPath(rid, []);

    // Render
    treeRoot.innerHTML = "";
    state.treeRowsById.clear();
    state.treeExpandersById.clear();

    const synthetic = { childIDs: rootIDs };
    renderTreeChildren(synthetic, treeRoot, 0);

    // Auto-expand first level
    const firstToggle = treeRoot.querySelector(".tree-toggle.has-children");
    if (firstToggle) firstToggle.click();

    state.treeBuilt = true;
    reapplyTreeSearch();

    // Sync current selection if any
    if (state.selectedExpressID != null) {
      selectInTreeById(state.selectedExpressID, { scroll: true });
      renderElementProperties(state.selectedExpressID);
    }
  } catch (err) {
    console.error("[Tree] build failed:", err);
    treeRoot.innerHTML =
      '<p class="text-red-500 italic text-center py-8 text-xs">' + escapeHtml(uiText("vtreeTreeBuildFailed", "Tree build failed:")) + ' ' +
      escapeHtml(err.message || String(err)) +
      "</p>";
  }
}

/**
 * Builds a flat two-level tree (group → elements) for the Type / IFC Class /
 * Materials inspector modes. Group nodes use string ids so they never collide
 * with numeric express IDs and are never treated as selectable geometry.
 */
async function buildAlternateTree(mode) {
  treeRoot.innerHTML =
    '<p class="text-slate-400 italic text-center py-8 text-xs">' + escapeHtml(uiText("vtreeBuildingTree", "Building tree…")) + '</p>';

  try {
    const model = state.currentModel;
    const groups = await buildTreeModeGroups(mode); // [{ label, ids:number[] }]

    if (!groups.length) {
      treeRoot.innerHTML =
        '<p class="text-slate-400 italic text-center py-8 text-xs">' + escapeHtml(uiText("vtreeNoGroupsForThis", "No groups for this view.")) + '</p>';
      state.treeBuilt = true;
      return;
    }

    // Fetch leaf metadata (type/name/guid) for every element in one pass.
    const allElemIds = [
      ...new Set(groups.flatMap((g) => g.ids)),
    ];
    const metaById = await fetchTreeLeafMeta(model, allElemIds);

    state.treeDataById.clear();
    state.treePathByID.clear();
    state.treeRowsById.clear();
    state.treeExpandersById.clear();

    const rootIDs = [];
    for (const g of groups) {
      const groupKey = `__grp__:${mode}:${g.label}`;
      rootIDs.push(groupKey);
      state.treeDataById.set(groupKey, {
        id: groupKey,
        isGroup: true,
        type: "",
        name: g.label,
        guid: null,
        count: g.ids.length,
        childIDs: g.ids,
      });
      state.treePathByID.set(groupKey, [groupKey]);

      for (const id of g.ids) {
        const meta = metaById.get(id) || {};
        if (!state.treeDataById.has(id)) {
          state.treeDataById.set(id, {
            id,
            type: meta.type || "UNKNOWN",
            name: meta.name || `#${id}`,
            guid: meta.guid || null,
            childIDs: [],
          });
        }
        // Last group wins for scroll-to path; acceptable for multi-membership.
        state.treePathByID.set(id, [groupKey, id]);
      }
    }

    treeRoot.innerHTML = "";
    renderTreeChildren({ childIDs: rootIDs }, treeRoot, 0);

    const firstToggle = treeRoot.querySelector(".tree-toggle.has-children");
    if (firstToggle) firstToggle.click();

    state.treeBuilt = true;
    reapplyTreeSearch();

    if (state.selectedExpressID != null) {
      selectInTreeById(state.selectedExpressID, { scroll: true });
    }
  } catch (err) {
    console.error("[Tree] alternate build failed:", err);
    treeRoot.innerHTML =
      '<p class="text-red-500 italic text-center py-8 text-xs">' + escapeHtml(uiText("vtreeTreeBuildFailed", "Tree build failed:")) + ' ' +
      escapeHtml(err.message || String(err)) +
      "</p>";
  }
}

/**
 * Produces the group buckets for a given tree mode as [{ label, ids:number[] }].
 */
async function buildTreeModeGroups(mode) {
  const model = state.currentModel;
  const classGroups = await buildIfcClassGroups(); // geometry-filtered by class

  if (mode === "class") {
    return classGroups
      .map((g) => ({
        label: String(g.name).replace(/^IFC/, ""),
        ids: [...g.ids],
      }))
      .sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
  }

  // Type + Materials both need per-element data over the geometry element pool.
  const poolIds = [...new Set(classGroups.flatMap((g) => [...g.ids]))];
  if (poolIds.length === 0 || typeof model?.getItemsData !== "function") {
    return [];
  }

  const relations =
    mode === "materials"
      ? { HasAssociations: { attributes: true, relations: true } }
      : undefined;

  const byLabel = new Map();
  const push = (label, id) => {
    if (!byLabel.has(label)) byLabel.set(label, []);
    byLabel.get(label).push(id);
  };

  const chunkSize = 1500;
  for (let i = 0; i < poolIds.length; i += chunkSize) {
    const chunk = poolIds.slice(i, i + chunkSize);
    const items = await model.getItemsData(chunk, {
      attributesDefault: true,
      ...(relations ? { relations } : {}),
    });
    for (let j = 0; j < chunk.length; j++) {
      const item = items[j];
      if (mode === "type") {
        const ot = readAttr(item, "ObjectType");
        push(ot != null && String(ot).trim() !== "" ? String(ot).trim() : uiText("vwNoType", "(no type)"), chunk[j]);
      } else {
        const mats = extractMaterialNames(item);
        if (mats.length === 0) push(uiText("vwNoMaterial", "(no material)"), chunk[j]);
        else for (const m of mats) push(m, chunk[j]);
      }
    }
  }

  return [...byLabel.entries()]
    .map(([label, ids]) => ({ label, ids }))
    .sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
}

/**
 * Reads {type,name,guid} for a set of element ids, chunked, for tree leaves.
 */
async function fetchTreeLeafMeta(model, ids) {
  const out = new Map();
  if (!ids.length) return out;
  const categoryById = state.spatialIndex?.categoryById;

  if (typeof model?.getItemsData !== "function") {
    for (const id of ids) {
      out.set(id, {
        type: categoryById?.get(id) || "UNKNOWN",
        name: `#${id}`,
        guid: null,
      });
    }
    return out;
  }

  const chunkSize = 2000;
  for (let i = 0; i < ids.length; i += chunkSize) {
    const chunk = ids.slice(i, i + chunkSize);
    const items = await model.getItemsData(chunk, { attributesDefault: true });
    for (let j = 0; j < chunk.length; j++) {
      const item = items[j];
      out.set(chunk[j], {
        type: getItemCategory(item, categoryById?.get(chunk[j])),
        name:
          readAttr(item, "Name") ||
          readAttr(item, "LongName") ||
          `#${chunk[j]}`,
        guid: readAttr(item, "GlobalId") || readAttr(item, "_guid") || null,
      });
    }
  }
  return out;
}

/**
 * Collects IfcMaterial names reachable from an element's HasAssociations.
 * Best-effort: walks the association graph and picks up any IFCMATERIAL names.
 */
function extractMaterialNames(item) {
  const names = new Set();
  const seen = new Set();
  const walk = (obj, depth) => {
    if (!obj || depth < 0 || typeof obj !== "object" || seen.has(obj)) return;
    seen.add(obj);
    if (Array.isArray(obj)) {
      for (const o of obj) walk(o, depth - 1);
      return;
    }
    const cat = String(obj._category || obj.category || "").toUpperCase();
    if (cat === "IFCMATERIAL") {
      const n = classifierValueToLabel(obj.Name);
      if (n) names.add(n);
    }
    for (const v of Object.values(obj)) walk(v, depth - 1);
  };
  walk(item.HasAssociations, 6);
  return [...names];
}

/**
 * Renders tree child rows recursively as the user expands the structure inspector.
 */
function renderTreeChildren(parentNode, container, depth) {
  container.innerHTML = "";
  const SPATIAL_ORDER = {
    IFCPROJECT: 0,
    IFCSITE: 1,
    IFCBUILDING: 2,
    IFCBUILDINGSTOREY: 3,
    IFCSPACE: 4,
  };

  const isStructure = !state.treeMode || state.treeMode === "structure";
  const sortedIDs = (parentNode.childIDs || []).slice().sort((a, b) => {
    const nA = state.treeDataById.get(a);
    const nB = state.treeDataById.get(b);
    if (!nA || !nB) return 0;
    if (!isStructure) {
      // Type/Class/Materials: groups and leaves both sort alphabetically.
      return String(nA.name).localeCompare(String(nB.name), undefined, {
        numeric: true,
        sensitivity: "base",
      });
    }
    const rA = SPATIAL_ORDER[nA.type] ?? 99;
    const rB = SPATIAL_ORDER[nB.type] ?? 99;
    if (rA !== rB) return rA - rB;
    if (nA.type !== nB.type) return nA.type.localeCompare(nB.type);
    return String(nA.name).localeCompare(String(nB.name), undefined, {
      numeric: true,
      sensitivity: "base",
    });
  });

  for (const cid of sortedIDs) {
    const child = state.treeDataById.get(cid);
    if (!child) continue;

    const row = document.createElement("div");
    row.className = "tree-row";
    row.dataset.id = String(cid);
    if (child.guid) row.dataset.guid = child.guid;
    row.style.paddingLeft = depth * 16 + 6 + "px";

    const hasChildren = child.childIDs && child.childIDs.length > 0;
    const toggle = document.createElement("span");
    toggle.className =
      "tree-toggle" + (hasChildren ? " has-children" : " empty");
    toggle.textContent = "▶";

    const typePill = document.createElement("span");
    typePill.className = child.isGroup ? "tree-type tree-count" : "tree-type";
    typePill.textContent = child.isGroup
      ? String(child.count ?? child.childIDs.length)
      : String(child.type || "").replace(/^IFC/, "");

    const nameSpan = document.createElement("span");
    nameSpan.className = "tree-name" + (child.isGroup ? " tree-group-name" : "");
    nameSpan.textContent = child.name;
    nameSpan.title = child.isGroup
      ? uiText("vwItems", "{name} — {n} items", { name: child.name, n: child.count ?? child.childIDs.length })
      : `${child.type} — ${child.name}`;

    row.appendChild(toggle);
    row.appendChild(typePill);
    row.appendChild(nameSpan);

    const childWrap = document.createElement("div");
    childWrap.className = "tree-children";

    container.appendChild(row);
    container.appendChild(childWrap);

    let expanded = false;
    let rendered = false;

    const expand = () => {
      if (!hasChildren) return;
      if (!rendered) {
        renderTreeChildren(child, childWrap, depth + 1);
        rendered = true;
      }
      childWrap.classList.add("open");
      toggle.classList.add("expanded");
      expanded = true;
    };
    const collapse = () => {
      childWrap.classList.remove("open");
      toggle.classList.remove("expanded");
      expanded = false;
    };

    state.treeRowsById.set(cid, row);
    state.treeExpandersById.set(cid, expand);

    if (hasChildren) {
      toggle.addEventListener("click", (e) => {
        e.stopPropagation();
        if (expanded) collapse();
        else expand();
      });
    }

    row.addEventListener("click", () => {
      if (child.isGroup) {
        // Group header: clicking the row toggles expansion (no geometry select).
        if (expanded) collapse();
        else expand();
        return;
      }
      selectByExpressID(cid, "tree");
    });
  }
}

/**
 * Expands every known tree node in the structure inspector.
 */
function expandAllTreeNodes() {
  if (!state.treeBuilt) return;
  // Multiple passes because expansion adds new toggles
  for (let pass = 0; pass < 16; pass++) {
    const collapsed = treeRoot.querySelectorAll(
      ".tree-toggle.has-children:not(.expanded)",
    );
    let opened = 0;
    collapsed.forEach((t) => {
      t.click();
      opened++;

    });
    if (opened === 0) break;
  }
}

/**
 * Collapses every expanded tree node in the structure inspector.
 */
function collapseAllTreeNodes() {
  if (!state.treeBuilt) return;
  treeRoot
    .querySelectorAll(".tree-toggle.has-children.expanded")
    .forEach((t) => t.click());
}

// ============================================================
// 17b. STRUCTURE INSPECTOR — tree search
// ============================================================
const TREE_SEARCH_CAP = 300; // max matches expanded/shown per query

/**
 * Filters the tree to rows matching the query (name, IFC class or GUID).
 * Ancestors of matches are expanded and kept visible; everything else is
 * hidden. Empty query restores the full tree.
 */
function applyTreeSearch(qRaw) {
  const q = String(qRaw || "").trim().toLowerCase();
  const countEl = document.getElementById("tree-search-count");
  const clearBtn = document.getElementById("tree-search-clear");

  // reset previous filter state
  state.treeRowsById.forEach((row) => {
    row.classList.remove("tree-search-hide", "tree-match");
    const wrap = row.nextElementSibling;
    if (wrap && wrap.classList.contains("tree-children"))
      wrap.classList.remove("tree-search-hide");
  });

  if (clearBtn) clearBtn.classList.toggle("hidden", !q);
  if (!q) {
    if (countEl) countEl.classList.add("hidden");
    return;
  }
  if (!state.treeBuilt) return;

  // collect matches (real nodes only; group headers act as ancestors)
  const matches = [];
  let total = 0;
  for (const [id, node] of state.treeDataById) {
    if (node.isGroup) continue;
    const hay = `${node.name} ${node.type} ${node.guid || ""}`.toLowerCase();
    if (!hay.includes(q)) continue;
    total++;
    if (matches.length < TREE_SEARCH_CAP) matches.push(id);
  }

  if (countEl) {
    countEl.textContent =
      total > matches.length ? uiText("vwOf", "{n} of {total}", { n: matches.length, total }) : uiText("vwFound", "{n} found", { n: total });
    countEl.classList.remove("hidden");
  }
  if (!matches.length) {
    // nothing matches: hide all top-level rows
    state.treeRowsById.forEach((row) => row.classList.add("tree-search-hide"));
    return;
  }

  // expand ancestors so match rows exist, remember what stays visible
  const keep = new Set();
  const matchSet = new Set(matches);
  for (const id of matches) {
    const path = state.treePathByID.get(id) || [id];
    for (const pid of path.slice(0, -1)) {
      const expand = state.treeExpandersById.get(pid);
      if (expand) expand();
    }
    for (const pid of path) keep.add(pid);
  }

  state.treeRowsById.forEach((row, id) => {
    const show = keep.has(id);
    row.classList.toggle("tree-search-hide", !show);
    row.classList.toggle("tree-match", matchSet.has(id));
    const wrap = row.nextElementSibling;
    if (wrap && wrap.classList.contains("tree-children"))
      wrap.classList.toggle("tree-search-hide", !show);
  });
}

/** Re-runs the active search after a tree rebuild (mode switch, reload). */
function reapplyTreeSearch() {
  const input = document.getElementById("tree-search-input");
  if (input && input.value.trim()) applyTreeSearch(input.value);
}

/** Model selector above the structure tree (coordination). */
function refreshTreeModelSelect() {
  const sel = document.getElementById("tree-model-select");
  if (!sel) return;
  const models = [...state.models.entries()];
  if (!models.length) {
    sel.innerHTML = '<option value="">' + escapeHtml(uiText("vtreeNoFileLoaded", "No file loaded")) + '</option>';
    sel.disabled = true;
    return;
  }
  sel.disabled = models.length < 2;
  sel.innerHTML = models
    .map(
      ([id, r]) =>
        `<option value="${id.replace(/"/g, "&quot;")}" ${r.active ? "selected" : ""}>` +
        `${escapeHtml(r.fileName)}${r.tag ? " [" + escapeHtml(r.tag) + "]" : ""}</option>`,
    )
    .join("");
  const active = models.find(([, r]) => r.active);
  if (active) sel.title = active[1].fileName;
}

function wireTreeModelSelect() {
  const sel = document.getElementById("tree-model-select");
  if (!sel || sel.dataset.wired) return;
  sel.dataset.wired = "1";
  sel.addEventListener("change", () => {
    // setActiveModel fires coo-active-model, which rebuilds the tree
    // immediately when the inspector section is visible
    userSetActiveModel(sel.value);
  });
  window.addEventListener("coo-models-changed", refreshTreeModelSelect);
  refreshTreeModelSelect();
}

/** Wires the search input above the structure tree (debounced). */
function wireTreeSearch() {
  const input = document.getElementById("tree-search-input");
  const clearBtn = document.getElementById("tree-search-clear");
  if (!input || input.dataset.wired) return;
  input.dataset.wired = "1";
  let t = null;
  input.addEventListener("input", () => {
    clearTimeout(t);
    t = setTimeout(() => applyTreeSearch(input.value), 200);
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      input.value = "";
      applyTreeSearch("");
    }
  });
  if (clearBtn)
    clearBtn.addEventListener("click", () => {
      input.value = "";
      applyTreeSearch("");
      input.focus();
    });
}

if (treeBtnExpand) treeBtnExpand.addEventListener("click", expandAllTreeNodes);
if (treeBtnCollapse)
  treeBtnCollapse.addEventListener("click", collapseAllTreeNodes);

// Structure-inspector mode selector: Structure Tree / Type / IFC Class / Materials.
const treeModeBar = document.getElementById("tree-mode-bar");
if (treeModeBar) {
  treeModeBar.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-tree-mode]");
    if (!btn) return;
    const mode = btn.dataset.treeMode;
    if (mode === state.treeMode) return;
    state.treeMode = mode;
    treeModeBar.querySelectorAll("[data-tree-mode]").forEach((b) => {
      b.classList.toggle("active", b.dataset.treeMode === mode);
    });
    state.treeBuilt = false;
    buildAndRenderTree().catch((err) =>
      console.warn("[Tree] mode switch failed:", err),
    );
  });
}

// ============================================================
// 18. STRUCTURE INSPECTOR — unified selection
// ============================================================
/**
 * Central selection entry point that synchronizes tree, viewer, properties, and highlight state.
 */
function selectByExpressID(expressID, source, opts = {}) {
  // clash inspection mode: only the two clashed elements are selectable,
  // regardless of which UI the selection comes from
  if (
    expressID != null &&
    typeof window.__clsPickGuard === "function" &&
    !window.__clsPickGuard(state.currentModel, Number(expressID))
  )
    return;
  if (Array.isArray(expressID)) {
    // Bulk selection (e.g. "Select similar"): replace the whole set at once.
    const set = new Set(
      expressID.map((id) => Number(id)).filter((id) => Number.isFinite(id)),
    );
    state.selectedExpressIDs = Array.from(set);
  } else if (expressID == null) {
    state.selectedExpressIDs = [];
  } else if (opts.toggle) {
    const set = new Set(state.selectedExpressIDs);
    if (set.has(expressID)) set.delete(expressID);
    else set.add(expressID);
    state.selectedExpressIDs = Array.from(set);
  } else {
    state.selectedExpressIDs = [expressID];
  }

  state.selectedExpressID = state.selectedExpressIDs.at(-1) ?? null;

  // notify the QCP audit explorer of the current selection. Two-stage:
  // an immediate legacy event (localIds only, zero latency for the tree
  // and highlight consumers), then an enriched re-dispatch adding the
  // active model id and per-element GUIDs once resolved (External Data
  // sync matches rows by modelId + guid, immune to cross-model localId
  // collisions).
  {
    const ids = state.selectedExpressIDs.slice();
    const activeReg = (window.__cooModels?.list?.() || []).find((m) => m.active);
    const modelId = activeReg?.id || "";
    const modelFileName = activeReg?.fileName || "";
    window.dispatchEvent(new CustomEvent("qcp-selection", {
      detail: { localIds: ids, modelId, modelFileName },
    }));
    if (ids.length && state.currentModel?.getItemsData) {
      state.currentModel
        .getItemsData(ids.map(Number), {
          attributesDefault: false,
          attributes: ["GlobalId", "_guid"],
        })
        .then((data) => {
          if (state.selectedExpressIDs.join() !== ids.join()) return; // stale
          const unwrap = (v) => (v && typeof v === "object" && "value" in v ? v.value : v);
          const items = ids.map((lid, i) => ({
            localId: Number(lid),
            guid: String(unwrap(data?.[i]?.GlobalId) || unwrap(data?.[i]?._guid) || ""),
          }));
          window.dispatchEvent(new CustomEvent("qcp-selection", {
            detail: { localIds: ids, modelId, modelFileName, items, enriched: true },
          }));
        })
        .catch(() => { /* guid enrichment is best effort */ });
    }
  }

  if (state.currentModel?.highlight && state.currentModel?.resetHighlight) {
    applyFragmentHighlight(state.selectedExpressIDs).catch((err) =>
      console.warn("[Highlight] failed:", err),
    );
  } else if (state.modelRoot) {
    if (state.selectedExpressID == null) {
      clearHighlight();
    } else {
      const inst = findInstanceByExpressID(state.selectedExpressID);
      if (inst) {
        highlightInstance(inst.mesh, inst.instanceID);
      } else {
        // No visual match (e.g. non-renderable IfcSpace, IfcProject, etc.)
        clearHighlight();
      }
    }
  }

  // Accent edge overlay — runs for both highlight paths and persists through cuts.
  buildSelectionEdges(state.selectedExpressIDs);

  if (state.selectedExpressIDs.length === 0) {
    setViewerStatus(uiText("vwNoElementSelected", "No element selected."));
  } else if (state.selectedExpressIDs.length === 1) {
    setViewerStatus(uiText("vwSelected", "Selected #{id}.", { id: state.selectedExpressID }));
  } else {
    setViewerStatus(uiText("vwElementsSelected", "{n} elements selected.", { n: state.selectedExpressIDs.length }));
  }

  // Tree row mark + scroll
  if (state.selectedExpressID != null && state.treeBuilt) {
    selectInTreeById(state.selectedExpressID, { scroll: source !== "tree" });
  } else if (state.selectedExpressID == null) {
    treeRoot
      .querySelectorAll(".tree-row.selected")
      .forEach((el) => el.classList.remove("selected"));
  }

  renderElementProperties(state.selectedExpressID);
  renderViewerProperties();
}

/**
 * Applies viewer highlight/edge overlays for the selected express IDs.
 */
// Single reset routine for the selection colouring. Order matters on this
// engine build: resetHighlight() FIRST (it rebatches built tiles — the real
// clear), THEN resetColor() (strips the data-level key). The reverse order
// neutralises the highlight clear and leaves the colour on streamed tiles —
// the exact mechanism documented in the classifier paint code, and the cause
// of the cross-model selection "trace".
async function resetSelectionColoring() {
  if (!state.highlightedExpressIDs.length) return;
  const owner = state.highlightedModel || state.currentModel;
  const ids = [...state.highlightedExpressIDs];
  state.highlightedExpressIDs = [];
  state.highlightedModel = null;
  if (!owner) return;
  try {
    if (owner.resetHighlight) await owner.resetHighlight(ids);
    await owner.resetColor?.(ids);
    await applyClassifierMaterialOverridesToIds(ids, owner);
    await applyFilterColorsToIds(ids, owner);
    // clash inspection paint must survive select/deselect cycles: without
    // this, deselecting returns the element to its ORIGINAL material and
    // the teal/amber tint is lost
    await window.__clsRepaintIds?.(owner, ids);
  } catch (e) { /* owner may be disposed */ }
}

async function applyFragmentHighlight(expressIDs) {
  const model = state.currentModel;
  if (!model?.setColor || !model?.resetColor) return;

  clearHighlight();
  await resetSelectionColoring();

  if (!expressIDs || expressIDs.length === 0) {
    updateFragments(true);
    return;
  }

  await model.setColor(expressIDs, selectionMaterial.color);
  if (model.highlight) await model.highlight(expressIDs, selectionMaterial);
  state.highlightedExpressIDs = [...expressIDs];
  state.highlightedModel = model; // reset happens on THIS model next time
  updateFragments(true);
}

/**
 * Updates the structure tree selection and optionally scrolls the selected row into view.
 */
function selectInTreeById(expressID, opts) {
  opts = opts || {};
  const path = state.treePathByID.get(expressID);
  if (!path || path.length === 0) return;

  // Expand all ancestors so the leaf row exists in the DOM
  for (let i = 0; i < path.length - 1; i++) {
    const expander = state.treeExpandersById.get(path[i]);
    if (expander) expander();
  }

  const target = path[path.length - 1];
  const row = state.treeRowsById.get(target);
  if (!row) return;

  treeRoot
    .querySelectorAll(".tree-row.selected")
    .forEach((el) => el.classList.remove("selected"));
  row.classList.add("selected");

  if (opts.scroll) {
    row.scrollIntoView({ behavior: "smooth", block: "center" });
  }
}

/**
 * Refreshes isolation state after selection or classifier visibility changes.
 */
async function refreshIsolation() {
  await refreshViewerVisibility();
}

/**
 * Recomputes fragment visibility from classifier filters, default-hidden spaces, and isolation.
 */
// ---- visibility state left by model registration ----
// A fresh model shows everything except its spaces (registerLoadedModel).
// The classifier's first pass after a load asks for the same state with
// default checkboxes, and redoing it (reset all + hide spaces, per model)
// cost ~0.5 s per model while the engine rebuilt tiles. The key is ONE-
// SHOT: consumed by the first pass that sees the model, so any later
// change (isolate, user hide, other modules) always gets a full pass.
const _visAtRegister = new WeakMap(); // model -> key
async function visibilityKey(model, hiddenIds) {
  let geom = null;
  try { geom = (await scanModelForClassifier(model)).geom; } catch { geom = null; }
  const ids = [];
  const seen = new Set();
  for (const raw of hiddenIds || []) {
    const id = Number(raw);
    if (!Number.isFinite(id) || seen.has(id)) continue;
    if (geom && !geom.has(id)) continue; // no geometry: visibility moot
    seen.add(id);
    ids.push(id);
  }
  ids.sort((a, b) => a - b);
  let h = 0x811c9dc5;
  for (const id of ids) { h = Math.imul(h ^ id, 0x01000193) >>> 0; }
  return ids.length + ":" + h.toString(16);
}

// One pass at a time. A call while a pass runs is folded into ONE follow-
// up pass (callers of that window share it), so bursts of calls (one per
// loaded model, panels reacting to events) cost two passes, not N, and two
// passes never interleave their reset / hide calls on the same model.
let _visRunning = null;
let _visQueued = null;
function refreshViewerVisibility() {
  if (!_visRunning) {
    _visRunning = refreshViewerVisibilityNow().finally(() => { _visRunning = null; });
    return _visRunning;
  }
  if (!_visQueued) {
    _visQueued = _visRunning.catch(() => { }).then(() => {
      _visQueued = null;
      return refreshViewerVisibility();
    });
  }
  return _visQueued;
}

async function refreshViewerVisibilityNow() {
  const activeModel = state.currentModel;
  if (!activeModel?.setVisible) return;

  // per-model classifier restriction (v7); the ACTIVE model additionally
  // merges isolation via getVisibleExpressIDs()
  const activeVisibleIDs = getVisibleExpressIDs();
  const byModel = state.classifierVisibleByModel || new Map();

  // model-level classifier checkboxes ("MODELS" groups)
  const inactiveModelSet = new Set();
  if (state.classifierReady) {
    for (const group of state.classifierGroups) {
      if (group.classification !== "MODELS") continue;
      if (!state.classifierActiveKeys.has(group.key)) inactiveModelSet.add(group.model);
    }
  }

  // One deterministic pass over EVERY loaded model. No model inherits
  // per-item state left behind by a previous pass or a previous active
  // model's class filters. Order per model:
  //   eye off / model checkbox off  -> fully hidden
  //   otherwise: reset -> class filter (active model only)
  //              -> default-hidden spaces (per-model flag)
  //              -> user-hidden ids (active model only)
  const recs = state.models.size
    ? [...state.models.values()]
    : [{ model: activeModel, visible: true, spacesHidden: true, hiddenSpaceIds: [...state.defaultHiddenExpressIDs] }];

  // every model at once (each call only touches its own model)
  await Promise.all(recs.map(async (rec) => {
    const m = rec.model;
    if (!m || typeof m.setVisible !== "function") return;
    const isActive = m === activeModel;

    if (!rec.visible || inactiveModelSet.has(m)) {
      _visAtRegister.delete(m); // no longer the registration state
      await m.setVisible(undefined, false);
      return;
    }

    let restriction = isActive ? activeVisibleIDs : byModel.get(m) ?? null;
    // filter isolation across models: every other model keeps only its
    // share (none = fully hidden while the isolation is on)
    if (!isActive && state.isolateActive && state.isolatedByModel instanceof Map) {
      const iso = state.isolatedByModel.get(m) || new Set();
      restriction = restriction ? new Set([...restriction].filter((id) => iso.has(id))) : iso;
    }
    // a filter that keeps MOST elements (IFCSPACE off by default): hide
    // only the elements it drops, instead of hiding everything and showing
    // hundreds of thousands back. Universe = the model's geometry ids.
    let hideOnly = null;
    if (restriction != null && restriction.size > 0) {
      try {
        const scan = await scanModelForClassifier(m);
        if (scan.geom && scan.geom.size) {
          const drop = [];
          for (const id of scan.geom) if (!restriction.has(id)) drop.push(id);
          if (drop.length < restriction.size) hideOnly = drop;
        }
      } catch (err) { /* no scan: classic path below */ }
    }

    // already in exactly this state since registration: nothing to do
    const regKey = _visAtRegister.get(m);
    if (regKey !== undefined) {
      _visAtRegister.delete(m);
      if (restriction == null || hideOnly) {
        const target = [...(hideOnly || [])];
        if (rec.spacesHidden && rec.hiddenSpaceIds?.length) target.push(...rec.hiddenSpaceIds);
        else if (isActive && !state.classifierReady && state.defaultHiddenExpressIDs.size > 0) target.push(...state.defaultHiddenExpressIDs);
        if (isActive && state.userHiddenExpressIDs.size > 0) target.push(...state.userHiddenExpressIDs);
        if ((await visibilityKey(m, target)) === regKey) return;
      }
    }

    if (typeof m.resetVisible === "function") await m.resetVisible();
    else await m.setVisible(undefined, true);

    if (restriction != null) {
      if (hideOnly) {
        if (hideOnly.length) await m.setVisible(hideOnly, false);
      } else {
        await m.setVisible(undefined, false);
        if (restriction.size > 0) await m.setVisible([...restriction], true);
      }
    }

    if (rec.spacesHidden && rec.hiddenSpaceIds?.length) {
      await m.setVisible(rec.hiddenSpaceIds, false);
    } else if (isActive && !state.classifierReady && state.defaultHiddenExpressIDs.size > 0) {
      // pre-classifier fallback (first seconds after load)
      await m.setVisible([...state.defaultHiddenExpressIDs], false);
    }

    if (isActive && state.userHiddenExpressIDs.size > 0) {
      await m.setVisible([...state.userHiddenExpressIDs], false);
    }
  }));

  updateFragments(true);

  // Visibility changed — if a section cut is showing, regenerate its fill so
  // newly hidden items lose their cap (and re-shown ones regain it).
  if (state.sectionFill && getActiveClippingPlanes().length > 0) {
    rebuildSectionFill();
  }
}

/**
 * Restores non-current models when their model-level checkbox is switched back on.
 */
async function resetActiveNonCurrentModelGroups() {
  if (!state.classifierReady) return;
  const modelGroups = state.classifierGroups.filter(
    (group) => group.classification === "MODELS",
  );

  for (const group of modelGroups) {
    const model = group.model;
    if (!model || model === state.currentModel) continue;
    if (!state.classifierActiveKeys.has(group.key)) continue;
    _visAtRegister.delete(model);
    if (typeof model.resetVisible === "function") await model.resetVisible();
  }
}

/**
 * Hides any model whose Models-tab checkbox is off.
 */
async function hideInactiveModelGroups() {
  if (!state.classifierReady) return;
  const modelGroups = state.classifierGroups.filter(
    (group) => group.classification === "MODELS",
  );

  for (const group of modelGroups) {
    if (state.classifierActiveKeys.has(group.key)) continue;
    const model = group.model || state.currentModel;
    if (typeof model?.setVisible !== "function" || group.ids.size === 0) continue;
    _visAtRegister.delete(model);
    await model.setVisible([...group.ids], false);
  }
}

/**
 * Returns the set of express IDs currently allowed by visibility restrictions.
 */
function getVisibleExpressIDs() {
  let visibleIDs = null;

  // v7: the classifier restriction is PER MODEL — always read the entry for
  // the model that is active NOW. The legacy field is a frozen snapshot of
  // whichever model was active when the classifier last applied, which made
  // every cross-model pick validate ids against the wrong model's set.
  const classifierSet =
    state.classifierVisibleByModel instanceof Map && state.currentModel
      ? state.classifierVisibleByModel.get(state.currentModel) ?? null
      : state.classifierVisibleExpressIDs;
  if (classifierSet instanceof Set) {
    visibleIDs = new Set(classifierSet);
  }

  const isoByModel = state.isolateActive && state.isolatedByModel instanceof Map ? state.isolatedByModel : null;
  if (isoByModel) {
    // filter isolation across models: this model's share (may be empty)
    const isolated = isoByModel.get(state.currentModel) || new Set();
    visibleIDs = visibleIDs
      ? new Set([...visibleIDs].filter((id) => isolated.has(id)))
      : new Set(isolated);
  } else if (state.isolateActive && state.isolatedExpressIDs.length > 0) {
    const isolated = new Set(state.isolatedExpressIDs);
    visibleIDs = visibleIDs
      ? new Set([...visibleIDs].filter((id) => isolated.has(id)))
      : isolated;
  }

  if (
    !state.classifierReady &&
    visibleIDs &&
    state.defaultHiddenExpressIDs.size > 0
  ) {
    visibleIDs = new Set(
      [...visibleIDs].filter((id) => !state.defaultHiddenExpressIDs.has(id)),
    );
  }

  return visibleIDs;
}

/**
 * Checks whether an express ID can be selected under current visibility restrictions.
 */
function isExpressIDSelectable(expressID) {
  // clash inspection mode: only the two clashed elements are selectable,
  // everything ghosted around them is inert (cls-panel installs the guard)
  if (
    typeof window.__clsPickGuard === "function" &&
    !window.__clsPickGuard(state.currentModel, Number(expressID))
  )
    return false;
  if (
    state.userHiddenExpressIDs.has(expressID) ||
    state.userHiddenExpressIDs.has(Number(expressID))
  )
    return false;
  if (!state.classifierReady && state.defaultHiddenExpressIDs.has(expressID))
    return false;
  const visibleIDs = getVisibleExpressIDs();
  if (!visibleIDs) return true;
  return visibleIDs.has(expressID);
}

/**
 * Clears selections that are no longer visible after a filter change.
 */
function syncSelectionAfterVisibility() {
  if (state.selectedExpressID == null) return;
  if (isExpressIDSelectable(state.selectedExpressID)) return;
  selectByExpressID(null, "3d");
}

/**
 * Enables pointer-based resizing for the floating properties popup.
 */
function setupPropertiesPopupResize() {
  if (!propPopup || !propPopupResizeHandle) return;
  // The panel stops every pointer event at its border (view cube shield,
  // __shieldViewerOverlay): moves / release listened for on window never
  // arrived, so the drag stuck and only went one way. The handle holds the
  // pointer (setPointerCapture), so ITS listeners get every event first.
  const WIDTH_KEY = "liteaeco_viewer_prop_width";
  const DEFAULT_PX = 380, MIN_PX = 250;
  const clampWidth = (px) => {
    const cw = propPopup.parentElement ? propPopup.parentElement.getBoundingClientRect().width : 0;
    const maxPx = Math.max(MIN_PX + 50, (cw || 1600) * 0.8);
    return Math.min(maxPx, Math.max(MIN_PX, px));
  };
  const setWidth = (px, remember) => {
    const w = Math.round(clampWidth(px));
    propPopup.style.width = `${w}px`;
    if (remember) { try { localStorage.setItem(WIDTH_KEY, String(w)); } catch { /* private mode */ } }
    if (world?.renderer?.update) world.renderer.update();
    return w;
  };
  // the remembered width (clamped again: the window may be smaller now)
  try {
    const saved = Number(localStorage.getItem(WIDTH_KEY));
    if (saved > 0) propPopup.style.width = `${Math.round(clampWidth(saved))}px`;
  } catch { /* private mode */ }

  let drag = null;   // { id, startX, startWidth }
  const end = () => {
    if (!drag) return;
    const id = drag.id;
    drag = null;
    propPopupResizeHandle.classList.remove("dragging");
    document.body.classList.remove("prop-resizing");
    try { if (propPopupResizeHandle.hasPointerCapture?.(id)) propPopupResizeHandle.releasePointerCapture(id); } catch { /* gone */ }
    try { localStorage.setItem(WIDTH_KEY, String(Math.round(propPopup.getBoundingClientRect().width))); } catch { /* private mode */ }
  };
  propPopupResizeHandle.addEventListener("pointerdown", (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    drag = { id: e.pointerId, startX: e.clientX, startWidth: propPopup.getBoundingClientRect().width };
    propPopupResizeHandle.classList.add("dragging");
    document.body.classList.add("prop-resizing");
    try { propPopupResizeHandle.setPointerCapture?.(e.pointerId); } catch { /* old browser */ }
    e.preventDefault();
  });
  propPopupResizeHandle.addEventListener("pointermove", (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    // the handle is the panel's LEFT edge: moving left widens, right narrows
    setWidth(drag.startWidth - (e.clientX - drag.startX), false);
  });
  propPopupResizeHandle.addEventListener("pointerup", end);
  propPopupResizeHandle.addEventListener("pointercancel", end);
  propPopupResizeHandle.addEventListener("lostpointercapture", end);
  // double-click: back to the default width
  propPopupResizeHandle.addEventListener("dblclick", () => { setWidth(DEFAULT_PX, true); });
}

/**
 * Renders properties for the current viewer selection in the floating popup.
 */
function renderViewerProperties() {
  if (!propPopupContent) return;
  const ids = state.selectedExpressIDs;
  const primary = state.selectedExpressID;

  if (!primary) {
    propPopupContent.innerHTML =
      '<p class="text-slate-400 italic text-center py-8">' + escapeHtml(uiText("vpropNoSelection", "No selection")) + '</p>';
    return;
  }

  syncPropPanelTabs();
  renderElementProperties(primary, propPopupContent, {
    tab: state.propPanelTab,
  }).then(() => {
    if (ids.length <= 1) return;
    const note = document.createElement("div");
    note.className = "mb-3 text-[11px] font-semibold text-slate-500";
    note.textContent = uiText("vwSelectedShowing", "{n} selected. Showing #{id}.", { n: ids.length, id: primary });
    propPopupContent.prepend(note);
  });
}

/**
 * Reflects the active tab on the Properties/Quantities toggle buttons.
 */
function syncPropPanelTabs() {
  const bar = document.getElementById("prop-popup-tabs");
  if (!bar) return;
  bar.querySelectorAll("[data-prop-tab]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.propTab === state.propPanelTab);
  });
}

/**
 * Wires the Properties/Quantities tab buttons in the floating panel header.
 */
function wirePropPanelTabs() {
  const bar = document.getElementById("prop-popup-tabs");
  if (!bar || bar.dataset.wired) return;
  bar.dataset.wired = "1";
  bar.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-prop-tab]");
    if (!btn) return;
    const tab = btn.dataset.propTab;
    if (tab === state.propPanelTab) return;
    state.propPanelTab = tab;
    renderViewerProperties();
  });
}

/**
 * Reflects the active tab on the structure-inspector Properties/Quantities buttons.
 */
function syncInspectorTabs() {
  const bar = document.getElementById("tree-prop-tabs");
  if (!bar) return;
  bar.querySelectorAll("[data-prop-tab]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.propTab === state.inspectorTab);
  });
}

/**
 * Wires the Properties/Quantities tab buttons above the inspector's right pane.
 */
function wireInspectorTabs() {
  const bar = document.getElementById("tree-prop-tabs");
  if (!bar || bar.dataset.wired) return;
  bar.dataset.wired = "1";
  bar.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-prop-tab]");
    if (!btn) return;
    const tab = btn.dataset.propTab;
    if (tab === state.inspectorTab) return;
    state.inspectorTab = tab;
    syncInspectorTabs();
    renderElementProperties(state.selectedExpressID);
  });
}

// ============================================================
// 19. STRUCTURE INSPECTOR — property rendering
// ============================================================
/**
 * Escapes user/model-provided text before inserting it into HTML strings.
 */
function escapeHtml(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// Extract a primitive from an IFC value object (handles wrapped types)
/**
 * Unwraps typed IFC value containers into primitive JavaScript values.
 */
function unwrapValue(v) {
  if (v == null) return null;
  if (typeof v !== "object") return v;
  if ("value" in v) return v.value;
  return v;
}

/**
 * Loads and renders property data for one selected element into the provided host element.
 */
async function renderElementProperties(expressID, host = treePropContent, opts = {}) {
  if (!host) return;

  // tab: "properties" (attributes + psets), "quantities" (Qto/BaseQuantities),
  // or "all" (everything). The structure-inspector pane defaults to its own
  // tab state; other hosts default to "all".
  const tab =
    opts.tab ||
    (host === treePropContent ? state.inspectorTab : "all") ||
    "all";
  const showProps = tab !== "quantities";
  const showQtos = tab === "quantities" || tab === "all";

  // coordination: state which model the selected element belongs to
  // (selection always resolves inside the ACTIVE model)
  const activeRec = state.models.get(state.currentModelId);
  const modelBanner =
    state.models.size > 1 && activeRec
      ? '<div class="flex items-center gap-1.5 mb-2 px-2 py-1 rounded bg-slate-100 text-[10px] text-slate-500">' +
      '<span class="font-semibold uppercase">' + escapeHtml(uiText("vfltModel", "Model")) + '</span>' +
      '<span class="truncate font-medium text-slate-700">' +
      escapeHtml(activeRec.fileName) +
      (activeRec.tag ? " [" + escapeHtml(activeRec.tag) + "]" : "") +
      "</span></div>"
      : "";

  if (expressID == null) {
    host.innerHTML =
      '<div id="tree-prop-empty" class="h-full flex flex-col items-center justify-center text-slate-400">' +
      '<i data-lucide="mouse-pointer-click" class="w-10 h-10 mb-3 text-slate-300"></i>' +
      '<p class="text-sm">' + escapeHtml(uiText("vpropSelectAnElementIn", "Select an element in the Structure Tree.")) + '</p>' +
      "</div>";
    if (window.lucide) window.lucide.createIcons();
    return;
  }

  host.innerHTML =
    '<p class="text-slate-400 italic text-center py-8">' + escapeHtml(uiText("vpropLoadingProperties", "Loading properties…")) + '</p>';

  try {
    const data = await collectElementProperties(state.currentModel, expressID);
    if (!data) {
      host.innerHTML =
        '<p class="text-slate-400 italic text-center py-8">' + escapeHtml(uiText("vpropElementDataNotAvailable", "Element data not available")) + '</p>';
      return;
    }

    let html = "";
    html += modelBanner;
    html += '<div class="prop-meta">';
    html +=
      '<div class="prop-meta-class">' + escapeHtml(data.className) + "</div>";
    if (data.name)
      html += '<div class="prop-meta-name">' + escapeHtml(data.name) + "</div>";
    if (data.globalId)
      html +=
        '<div class="prop-meta-guid">' + escapeHtml(data.globalId) + "</div>";
    html += "</div>";

    let body = "";
    const attrNames = Object.keys(data.attributes).sort();

    if (showProps) {
      // "Attributes" section — direct IFC attributes on the element itself.
      if (attrNames.length > 0) {
        const attrObj = {};
        for (const k of attrNames) attrObj[k] = data.attributes[k];
        body += renderPropGroupHtml("Attributes", attrObj);
      }
      // Property sets.
      for (const psetName of Object.keys(data.psetsByName || {}).sort()) {
        body += renderPropGroupHtml(psetName, data.psetsByName[psetName]);
      }
    }

    if (showQtos) {
      // Quantity sets (Qto_*, BaseQuantities, IfcElementQuantity).
      for (const qtoName of Object.keys(data.qtosByName || {}).sort()) {
        body += renderPropGroupHtml(qtoName, data.qtosByName[qtoName]);
      }
    }

    if (body === "") {
      body =
        '<p class="text-slate-400 italic text-center py-4">' +
        escapeHtml(tab === "quantities" ? uiText("vpropNoQuantitiesAttached", "No quantities attached.") : uiText("vpropNoPropertiesAttached", "No properties attached.")) +
        "</p>";
    }

    host.innerHTML = html + body;
    host.querySelectorAll('[data-toggle="prop-section"]').forEach((el) => {
      el.addEventListener("click", () => {
        const section = el.parentElement;
        if (section) section.classList.toggle("collapsed");
      });
    });
  } catch (err) {
    console.error("renderElementProperties failed:", err);
    host.innerHTML =
      '<p class="text-red-500 italic text-center py-4">' + escapeHtml(uiText("vpropFailedToLoadProperties", "Failed to load properties")) + '</p>';
  }
}

/**
 * Renders one collapsible key/value section (used for attributes, psets, qtos).
 */
function renderPropGroupHtml(title, propsObj) {
  const names = Object.keys(propsObj || {}).sort();
  let html = '<div class="prop-section">';
  html +=
    '<div class="prop-section-title" data-toggle="prop-section">' +
    escapeHtml(title) +
    ' <span class="text-slate-400 font-normal">(' +
    names.length +
    ")</span></div>";
  html += '<div class="prop-section-body">';
  if (names.length === 0) {
    html += '<p class="text-slate-400 italic text-[11px] py-1">' + escapeHtml(uiText("vpropNoEntries", "No entries")) + '</p>';
  } else {
    for (const p of names) {
      const v = propsObj[p];
      const isEmpty = v === null || v === undefined || v === "" || v === "$";
      html += '<div class="prop-row">';
      html +=
        '<div class="prop-key" title="' +
        escapeHtml(p) +
        '">' +
        escapeHtml(p) +
        "</div>";
      if (isEmpty) html += '<div class="prop-val prop-val-empty">—</div>';
      else
        html +=
          '<div class="prop-val" title="' +
          escapeHtml(v) +
          '">' +
          escapeHtml(v) +
          "</div>";
      html += "</div>";
    }
  }
  html += "</div></div>";
  return html;
}

/**
 * Collects direct and property-set data for an element from IFC model APIs.
 */

async function collectElementProperties(model, expressID) {
  if (typeof model.getItemsData === "function") {
    return collectFragmentElementProperties(model, expressID);
  }

  const el = await getProperties(model, expressID);
  if (!el) return null;

  const className = getIfcTypeName(el.type);
  const name = unwrapValue(el.Name) || null;
  const globalId = unwrapValue(el.GlobalId) || null;

  // Direct attributes (skip refs and bulky meta)
  const SKIP_KEYS = new Set([
    "expressID",
    "type",
    "GlobalId",
    "Name",
    "OwnerHistory",
    "ObjectPlacement",
    "Representation",
  ]);
  const attributes = {};
  for (const key of Object.keys(el)) {
    if (SKIP_KEYS.has(key)) continue;
    const raw = el[key];
    const val = simplifyAttribute(raw);
    if (val === undefined) continue;
    attributes[key] = val;
  }

  // Property sets + quantity sets (kept in separate buckets for the tabs).
  const psetIDs = (state.psetIndex && state.psetIndex.get(expressID)) || [];
  const psetsByName = {};
  const qtosByName = {};
  const psetResults = await Promise.all(
    psetIDs.map((id) => getProperties(model, id)),
  );

  const isQtyName = (nm) => /^Qto_/i.test(nm) || /basequantit/i.test(nm);

  for (const pset of psetResults) {
    if (!pset) continue;
    // IfcPropertySet -> .HasProperties
    // IfcElementQuantity -> .Quantities
    // IfcPropertySetDefinitionSet -> .PropertySetDefinitions
    const isSetOfSets = pset.PropertySetDefinitions !== undefined;
    const psetName = unwrapValue(pset.Name) || `Pset_${pset.expressID}`;

    if (isSetOfSets) {
      const innerIDs = toIdArray(pset.PropertySetDefinitions);
      const innerPsets = await Promise.all(
        innerIDs.map((id) => getProperties(model, id)),
      );
      for (const inner of innerPsets) {
        if (!inner) continue;
        const innerName = unwrapValue(inner.Name) || `Pset_${inner.expressID}`;
        const bucket =
          inner.Quantities !== undefined || isQtyName(innerName)
            ? qtosByName
            : psetsByName;
        bucket[innerName] = await readPsetProps(model, inner);
      }
      continue;
    }

    const bucket =
      pset.Quantities !== undefined || isQtyName(psetName)
        ? qtosByName
        : psetsByName;
    bucket[psetName] = await readPsetProps(model, pset);
  }

  return { className, name, globalId, attributes, psetsByName, qtosByName };
}

/**
 * Collects property data for an element from fragment user data fallbacks.
 */
async function collectFragmentElementProperties(model, expressID) {
  const [item] = await model.getItemsData([expressID], {
    attributesDefault: true,
    relations: {
      IsDefinedBy: { attributes: true, relations: true },
      IsTypedBy: { attributes: true, relations: true },
      HasPropertySets: { attributes: true, relations: true },
      DefinesOccurrence: { attributes: false, relations: false },
      DefinesOcurrence: { attributes: false, relations: false },
    },
  });
  if (!item) return null;

  const fallbackType = state.spatialIndex?.categoryById?.get(expressID);
  const className = getItemCategory(item, fallbackType);
  const name = readAttr(item, "Name") || readAttr(item, "LongName") || null;
  const globalId =
    readAttr(item, "GlobalId") || readAttr(item, "_guid") || null;
  const attributes = collectDirectAttributes(item);
  const { psetsByName, qtosByName } = collectFragmentPsets(item);

  return { className, name, globalId, attributes, psetsByName, qtosByName };
}

/**
 * Extracts readable direct attributes from an IFC item object.
 */
function collectDirectAttributes(item) {
  const skip = new Set([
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
  ]);
  const attributes = {};
  for (const key of Object.keys(item)) {
    if (skip.has(key)) continue;
    const raw = item[key];
    if (Array.isArray(raw)) continue;
    const value = simplifyAttribute(raw);
    if (value === undefined) continue;
    attributes[key] = value;
  }
  return attributes;
}

/**
 * Extracts property-set-like data from fragment item data.
 */
function collectFragmentPsets(item) {
  const psetsByName = {};
  const qtosByName = {};
  const sets = [];

  if (Array.isArray(item.IsDefinedBy)) sets.push(...item.IsDefinedBy);

  if (Array.isArray(item.IsTypedBy)) {
    for (const type of item.IsTypedBy) {
      if (Array.isArray(type.HasPropertySets)) {
        sets.push(...type.HasPropertySets);
      }
    }
  }

  if (Array.isArray(item.HasPropertySets)) sets.push(...item.HasPropertySets);

  for (const set of sets) {
    const listName = getPsetPropertyListName(set);
    if (!listName) continue;
    if (listName === "PropertySetDefinitions") {
      const nestedSets = Array.isArray(set[listName]) ? set[listName] : [];
      sets.push(...nestedSets);
      continue;
    }
    const setName =
      readAttr(set, "Name") || `Pset_${readAttr(set, "_localId") || "Unknown"}`;
    // Quantities: IfcElementQuantity carries a Quantities list; some exporters
    // also name pure-property sets "Qto_*" / "BaseQuantities".
    const isQty =
      listName === "Quantities" ||
      /^Qto_/i.test(setName) ||
      /basequantit/i.test(setName);
    const bucket = isQty ? qtosByName : psetsByName;
    if (!bucket[setName]) bucket[setName] = {};
    const props = Array.isArray(set[listName]) ? set[listName] : [];
    for (const prop of props) {
      const propName =
        readAttr(prop, "Name") ||
        `#${readAttr(prop, "_localId") || "Property"}`;
      bucket[setName][propName] = readPropertyValue(prop);
    }
  }

  return { psetsByName, qtosByName };
}

/**
 * Finds the property-list field used by a property set across schema/API variants.
 */
function getPsetPropertyListName(set) {
  const category = getItemCategory(set, "");
  if (category === "IFCELEMENTQUANTITY" || Array.isArray(set.Quantities))
    return "Quantities";
  if (category === "IFCPROPERTYSET" || Array.isArray(set.HasProperties))
    return "HasProperties";
  if (Array.isArray(set.PropertySetDefinitions))
    return "PropertySetDefinitions";
  return null;
}

/**
 * Reads the value stored in one IFC property object.
 */
function readPropertyValue(prop) {
  const valueKeys = [
    "NominalValue",
    "LengthValue",
    "AreaValue",
    "VolumeValue",
    "WeightValue",
    "CountValue",
    "TimeValue",
    "NumericValue",
    "IntegerValue",
    "RealValue",
    "BooleanValue",
    "LogicalValue",
    "EnumerationValues",
    "ListValues",
    "MinValue",
    "MaxValue",
    "SetPointValue",
  ];

  for (const key of valueKeys) {
    if (prop[key] === undefined) continue;
    return formatPropertyValue(prop[key]);
  }

  return null;
}

/**
 * Formats raw property values into readable text for display.
 */
function formatPropertyValue(raw) {
  const value = unwrapValue(raw);
  if (value == null) return null;

  if (Array.isArray(value))
    return value
      .map(formatPropertyValue)
      .filter((v) => v != null)
      .join(", ");
  if (typeof value === "object") return JSON.stringify(value);
  return value;
}

/**
 * Reads and formats all properties belonging to one property set.
 */
async function readPsetProps(model, pset) {
  const out = {};
  if (!pset) return out;
  const listRefs = pset.HasProperties || pset.Quantities || [];
  const ids = toIdArray(listRefs);
  const props = await Promise.all(ids.map((id) => getProperties(model, id)));
  for (const p of props) {
    if (!p) continue;
    const name = unwrapValue(p.Name) || `#${p.expressID}`;
    // Common value carriers:
    const val =
      unwrapValue(p.NominalValue) ??
      unwrapValue(p.LengthValue) ??
      unwrapValue(p.AreaValue) ??
      unwrapValue(p.VolumeValue) ??
      unwrapValue(p.WeightValue) ??
      unwrapValue(p.CountValue) ??
      unwrapValue(p.TimeValue) ??
      unwrapValue(p.NumericValue) ??
      unwrapValue(p.EnumerationValues) ??
      unwrapValue(p.ListValues) ??
      null;
    out[name] = Array.isArray(val) ? val.map(unwrapValue).join(", ") : val;
  }
  return out;
}

/**
 * Converts an attribute value into a compact display-friendly representation.
 */
function simplifyAttribute(raw) {
  if (raw == null) return null;
  if (typeof raw !== "object") return raw;
  if (Array.isArray(raw)) {
    // Skip large reference arrays
    if (raw.length > 8) return undefined;
    const items = raw
      .map(unwrapValue)
      .filter((v) => v != null && typeof v !== "object");
    if (items.length === 0) return undefined;
    return items.join(", ");
  }
  if ("value" in raw && (typeof raw.value !== "object" || raw.value == null)) {
    return raw.value;
  }
  // Reference-like: { type: 5, value: 123 } — skip
  return undefined;
}

// ============================================================
// 20. STRUCTURE INSPECTOR — 3D picking + highlight
// ============================================================
let pickingWired = false;
let clipperDragBlockedUntil = 0;
/**
 * Attaches pointer handlers that distinguish camera interaction from element picking.
 */
function setupPicking() {
  if (pickingWired) return;
  const canvas = world?.renderer?.three?.domElement;
  if (!canvas) return;

  // A pinch never selects; returning to the start still counts as a drag.
  const taps = createTapTracker(8);
  canvas.addEventListener("pointerdown", (e) => taps.down(e));
  canvas.addEventListener("pointermove", (e) => taps.move(e));
  canvas.addEventListener("pointerup", (e) => {
    const isTap = taps.up(e);
    if (
      state.sectionDragActive ||
      performance.now() < clipperDragBlockedUntil
    ) {
      stopCameraMotion();
      return;
    }
    stopCameraMotion();
    if (e.button !== 0 || !isTap) return;
    handlePick(e).catch((err) => console.warn("[Picking] failed:", err));
  });
  canvas.addEventListener("pointercancel", (e) => { taps.cancel(e); stopCameraMotion(); });
  canvas.addEventListener("lostpointercapture", (e) => taps.cancel(e));

  // Double-click on an object → fit the camera to it. The preceding pointerup
  // has already made it the current selection, so we just re-confirm the pick
  // (in case the two down/up pairs landed on different elements) and fit.
  canvas.addEventListener("dblclick", (e) => {
    if (e.button !== 0) return;
    if (
      state.sectionDragActive ||
      state.sectionMode ||
      state.measureMode ||
      state.autoDimensionMode ||
      state.axisMeasureMode ||
      state.areaMode
    )
      return;
    handleDoubleClickFit(e).catch((err) =>
      console.warn("[Fit] double-click failed:", err),
    );
  });

  setupViewerContextMenu(canvas);

  pickingWired = true;
}

/**
 * Picks the element under a double-click and fits the camera to it.
 * Does nothing on empty space so an accidental double-click never zooms out.
 */
async function handleDoubleClickFit(e) {
  const hit = await raycastElementAtPointer(e);
  if (hit?.id == null) return; // only fit when a real object was double-clicked
  if (
    typeof window.__clsPickGuard === "function" &&
    !window.__clsPickGuard(state.currentModel, Number(hit.id))
  )
    return; // clash mode: ghosted elements neither select nor steal the camera
  if (!state.selectedExpressIDs.some((id) => String(id) === String(hit.id))) {
    selectByExpressID(hit.id, "3d");
  }
  await fitToView();
}

let viewerContextMenu = null;
// The normalized raycast hit ({ id, point, normal, hit }) captured at the last
// right-click, so menu actions like "Section plane" know where the user clicked.
let viewerContextHit = null;
let contextMenuWired = false;
let contextMenuRightDown = null;
let suppressContextMenuUntil = 0;
const CONTEXT_MENU_PAN_THRESHOLD = 6;

/**
 * Builds and wires the custom right-click menu for selected viewer elements.
 */
function setupViewerContextMenu(canvas) {
  if (contextMenuWired || !canvas) return;
  viewerContextMenu = ensureViewerContextMenu();

  canvas.addEventListener(
    "pointerdown",
    (e) => {
      if (e.button !== 2) return;
      contextMenuRightDown = {
        x: e.clientX,
        y: e.clientY,
        dragged: false,
      };
      hideViewerContextMenu();
    },
    { capture: true },
  );

  canvas.addEventListener(
    "pointermove",
    (e) => {
      if (!contextMenuRightDown || !(e.buttons & 2)) return;
      const dx = e.clientX - contextMenuRightDown.x;
      const dy = e.clientY - contextMenuRightDown.y;
      if (Math.hypot(dx, dy) <= CONTEXT_MENU_PAN_THRESHOLD) return;
      contextMenuRightDown.dragged = true;
      suppressContextMenuUntil = performance.now() + 800;
      hideViewerContextMenu();
    },
    { capture: true, passive: true },
  );

  canvas.addEventListener(
    "pointerup",
    (e) => {
      if (e.button !== 2 || !contextMenuRightDown) return;
      if (contextMenuRightDown.dragged) {
        suppressContextMenuUntil = performance.now() + 800;
      }
      contextMenuRightDown = null;
    },
    { capture: true },
  );

  canvas.addEventListener(
    "pointercancel",
    () => {
      contextMenuRightDown = null;
    },
    { capture: true },
  );

  canvas.addEventListener("contextmenu", (e) => {
    if (isTabletMode() || shouldSuppressViewerContextMenu(e)) {
      e.preventDefault();
      e.stopPropagation();
      hideViewerContextMenu();
      return;
    }
    handleViewerContextMenu(e).catch((err) =>
      console.warn("[ContextMenu] failed:", err),
    );
  });

  document.addEventListener("pointerdown", (e) => {
    if (!viewerContextMenu || viewerContextMenu.classList.contains("closed"))
      return;
    // Theme changes only presentation; keep unfinished menu choices open.
    if (e.target?.closest?.("[data-theme-toggle], #theme-toggle")) return;
    if (viewerContextMenu.contains(e.target)) return;
    hideViewerContextMenu();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") hideViewerContextMenu();
  });
  window.addEventListener("blur", hideViewerContextMenu);
  window.addEventListener("resize", hideViewerContextMenu);
  canvas.addEventListener("wheel", hideViewerContextMenu, { passive: true });

  contextMenuWired = true;
}

/**
 * Suppresses the custom context menu when the right mouse button was used as a
 * pan gesture instead of a click.
 */
function shouldSuppressViewerContextMenu(e) {
  const now = performance.now();
  if (now < suppressContextMenuUntil) return true;

  if (!contextMenuRightDown) return false;
  const dx = e.clientX - contextMenuRightDown.x;
  const dy = e.clientY - contextMenuRightDown.y;
  const dragged =
    contextMenuRightDown.dragged ||
    Math.hypot(dx, dy) > CONTEXT_MENU_PAN_THRESHOLD;
  if (dragged) {
    suppressContextMenuUntil = now + 800;
    contextMenuRightDown = null;
  }
  return dragged;
}

/**
 * Creates the context menu DOM once and delegates button actions.
 */
function ensureViewerContextMenu() {
  let menu = document.getElementById("viewer-context-menu");
  if (menu) return menu;

  menu = document.createElement("div");
  menu.id = "viewer-context-menu";
  menu.dataset.viewerTheme = "";
  menu.className = "viewer-context-menu closed";
  menu.setAttribute("role", "menu");
  menu.innerHTML = `
    <button type="button" role="menuitem" data-action="properties" data-requires-selection="true">
      <span data-i18n="vctxDisplayProperties">${escapeHtml(uiText("vctxDisplayProperties", "Display properties"))}</span>
    </button>
    <button type="button" role="menuitem" data-action="hide" data-requires-selection="true">
      <span data-i18n="vctxHideElements">${escapeHtml(uiText("vctxHideElements", "Hide elements"))}</span>
    </button>
    <button type="button" role="menuitem" data-action="isolate" data-requires-selection="true">
      <span data-i18n="vctxIsolateElements">${escapeHtml(uiText("vctxIsolateElements", "Isolate elements"))}</span>
    </button>
    <button type="button" role="menuitem" data-action="select-similar" data-requires-selection="true">
      <span data-i18n="vctxSelectSimilar">${escapeHtml(uiText("vctxSelectSimilar", "Select similar"))}</span>
    </button>
    <button type="button" role="menuitem" data-action="select-level" data-requires-selection="true">
      <span data-i18n="vctxSelectLevel">${escapeHtml(uiText("vctxSelectLevel", "Select level"))}</span>
    </button>
    <div class="viewer-context-menu-separator" role="separator"></div>
    <button type="button" role="menuitem" data-action="section-plane" data-requires-hitpoint="true">
      <span data-i18n="vctxSectionPlaneHere">${escapeHtml(uiText("vctxSectionPlaneHere", "Section plane here"))}</span>
    </button>
    <div class="viewer-context-menu-separator" role="separator"></div>
    <button type="button" role="menuitem" data-action="unhide">
      <span data-i18n="vctxUnhideAll">${escapeHtml(uiText("vctxUnhideAll", "Unhide all elements"))}</span>
    </button>
  `;

  menu.addEventListener("click", (e) => {
    const item = e.target.closest("button[data-action]");
    if (!item || item.disabled) return;
    const action = item.dataset.action;
    hideViewerContextMenu();
    handleViewerContextMenuAction(action).catch((err) =>
      console.warn("[ContextMenu] action failed:", err),
    );
  });

  document.body.appendChild(menu);
  return menu;
}

/**
 * Opens the custom menu when right-clicking a selected or selectable element.
 */
async function handleViewerContextMenu(e) {
  e.preventDefault();
  e.stopPropagation();

  if (!state.modelRoot || !state.modelLoaded) return;

  hideViewerContextMenu();

  const hit = await raycastElementAtPointer(e);
  viewerContextHit = hit || null;
  if (
    hit?.id != null &&
    !state.selectedExpressIDs.some((id) => String(id) === String(hit.id))
  ) {
    selectByExpressID(hit.id, "3d");
  }

  const hasSelection = state.selectedExpressIDs.length > 0;
  const hasHitPoint = !!viewerContextHit?.point?.isVector3;
  const canUnhide = state.userHiddenExpressIDs.size > 0 || state.isolateActive;
  if (!hasSelection && !canUnhide && !hasHitPoint) return;

  updateViewerContextMenuState();
  showViewerContextMenu(e.clientX, e.clientY);
}

/**
 * Enables/disables menu commands based on the current viewer state.
 */
function updateViewerContextMenuState() {
  const menu = viewerContextMenu || ensureViewerContextMenu();
  const hasSelection = state.selectedExpressIDs.length > 0;
  const canUnhide = state.userHiddenExpressIDs.size > 0 || state.isolateActive;

  menu.querySelectorAll("button[data-requires-selection='true']").forEach(
    (button) => {
      button.disabled = !hasSelection;
    },
  );

  const hasHitPoint = !!viewerContextHit?.point?.isVector3;
  menu.querySelectorAll("button[data-requires-hitpoint='true']").forEach(
    (button) => {
      button.disabled = !hasHitPoint;
    },
  );

  const unhideButton = menu.querySelector("button[data-action='unhide']");
  if (unhideButton) unhideButton.disabled = !canUnhide;
}

/**
 * Routes a right-click menu command to its handler.
 */
async function handleViewerContextMenuAction(action) {
  switch (action) {
    case "properties":
      showViewerPropertiesPanel();
      break;
    case "hide":
      await hideSelectedElements();
      break;
    case "isolate":
      await isolateSelectedElements();
      break;
    case "select-similar":
      await selectSimilarByObjectType();
      break;
    case "select-level":
      await selectSameLevel();
      break;
    case "section-plane":
      placeSectionPlaneFromContextHit();
      break;
    case "unhide":
      await unhideAllElements();
      break;
    default:
      console.warn("[ContextMenu] unknown action:", action);
  }
}

/**
 * Selects every element on the same building storey as the primary selection.
 */
async function selectSameLevel() {
  const seedId = state.selectedExpressID;
  if (seedId == null) return;
  const seed = Number(seedId);

  const groups = await buildFloorGroups();
  if (!groups || groups.length === 0) {
    setViewerStatus(uiText("vwNoBuildingLevelsWere", "No building levels were found in this model."));
    return;
  }

  const group = groups.find((g) => g.ids?.has?.(seed));
  if (!group) {
    setViewerStatus(uiText("vwTheSelectedElementIsn", "The selected element isn't on a detected level."));
    return;
  }

  const ids = [...group.ids];
  selectByExpressID(ids, "3d");
  setViewerStatus(uiText("vwSelectedOnLevel", "Selected {n} on level \"{level}\".", { n: ids.length, level: group.name }));
}

/**
 * Places a section plane at the right-clicked face, oriented to that face.
 * Placement sets state.userSectionPlane (via clipper.onAfterCreate), which
 * activates the bottom-toolbar section button so the user can toggle it off.
 */
function placeSectionPlaneFromContextHit() {
  const hit = viewerContextHit;
  if (!hit?.point?.isVector3) {
    setViewerStatus(uiText("vwSectionPlaneRightClick", "Section plane: right-click a face first."));
    return;
  }
  const normal = getHitWorldNormal(hit.hit || hit);
  placeSectionPlane(hit.point.clone(), normal);
  setViewerStatus(uiText("vwSectionPlanePlacedToggle", "Section plane placed. Toggle the Section tool to remove it."));
}

/**
 * Selects every element that shares the primary selection's ObjectType.
 * Scope is narrowed to the seed element's IFC category first (cheap), then
 * filtered by matching ObjectType. When the seed has no ObjectType, falls back
 * to selecting the whole category.
 */
async function selectSimilarByObjectType() {
  const model = state.currentModel;
  const seedId = state.selectedExpressID;
  if (!model || seedId == null) return;

  const seed = await getProperties(model, seedId);
  if (!seed) return;

  const category = getItemCategory(
    seed,
    state.spatialIndex?.categoryById?.get(seedId),
  );
  const seedObjectType = readAttr(seed, "ObjectType");
  const target =
    seedObjectType == null ? "" : String(seedObjectType).trim().toLowerCase();

  // Candidate pool: all elements of the same IFC category.
  const idSet = await getIfcClassLocalIds(category);
  const ids = [...idSet];
  if (ids.length === 0) {
    selectByExpressID(seedId, "3d");
    return;
  }

  let matches;
  if (target !== "" && typeof model.getItemsData === "function") {
    const data = await model.getItemsData(ids, { attributesDefault: true });
    matches = [];
    for (let i = 0; i < ids.length; i++) {
      const ot = readAttr(data[i], "ObjectType");
      if (ot != null && String(ot).trim().toLowerCase() === target) {
        matches.push(ids[i]);
      }
    }
  } else {
    // No ObjectType on the seed → treat the whole category as "similar".
    matches = ids;
  }

  if (matches.length === 0) matches = [seedId];

  selectByExpressID(matches, "3d");
  const label = target !== "" ? `${category} · ${seedObjectType}` : category;
  setViewerStatus(uiText("vwSelectedSimilar", "Selected {n} similar ({label}).", { n: matches.length, label }));
}

/**
 * Positions the menu in the viewport and keeps it inside visible bounds.
 */
function showViewerContextMenu(clientX, clientY) {
  const menu = viewerContextMenu || ensureViewerContextMenu();
  menu.style.left = `${clientX}px`;
  menu.style.top = `${clientY}px`;
  menu.classList.remove("closed");

  const rect = menu.getBoundingClientRect();
  const margin = 8;
  const left = Math.min(clientX, window.innerWidth - rect.width - margin);
  const top = Math.min(clientY, window.innerHeight - rect.height - margin);
  menu.style.left = `${Math.max(margin, left)}px`;
  menu.style.top = `${Math.max(margin, top)}px`;
}

/**
 * Hides the custom right-click menu.
 */
function hideViewerContextMenu() {
  viewerContextMenu?.classList.add("closed");
}

/**
 * Raycasts under the pointer and returns the first selectable express ID.
 */
/**
 * Raycasts one fragments model, honouring active clipper planes. The native
 * worker raycast reads view.clippingPlanes from model.getClippingPlanesEvent,
 * which stays unset here (setting it re-enables the engine cap fill and
 * z-fights the manual grey cap) — so with planes active the nearest native hit
 * is often the INVISIBLE clipped surface. In that case raycastAll is used and
 * the nearest unclipped hit wins.
 */
const RAYCAST_ALL_CAP = 50;
async function raycastModelRespectingClips(model, castArgs) {
  if (!model) return null;
  const planesActive = getActiveClippingPlanes().length > 0;
  if (!planesActive || typeof model.raycastAll !== "function") {
    return typeof model.raycast === "function" ? model.raycast(castArgs) : null;
  }
  const all = await model.raycastAll(castArgs);
  if (!all) return null;
  const list = Array.isArray(all) ? all : [all];
  let best = null;
  let bestD = Infinity;
  let seen = 0;
  for (const r of list) {
    if (!r || seen >= RAYCAST_ALL_CAP) break;
    seen++;
    if (!r.point?.isVector3) continue;
    if (isPointClippedByAny(r.point)) continue;
    const d = typeof r.distance === "number"
      ? r.distance
      : r.point.distanceTo(world.camera.three.position);
    if (d < bestD) { best = r; bestD = d; }
  }
  return best;
}

async function raycastElementAtPointer(e) {
  if (!state.modelRoot) return null;

  const canvas = world?.renderer?.three?.domElement;
  const camera = world?.camera?.three;
  if (!canvas || !camera) return null;

  const screenPoint = pointerToScreenPoint(e);
  const ndc = pointerToNDC(e, canvas);

  const normalize = (result) => {
    if (!result) return null;
    // clip check before id resolution — same side-effect rule as
    // processRaycastResult: clipped hits must never switch the active model
    if (result.point?.isVector3 && isPointClipped(result.point)) return null;
    const id = getExpressIDFromHit(result, { switchModel: true });
    if (id == null) return null;
    if (!isExpressIDSelectable(id)) return null;
    return {
      id,
      point: result.point?.isVector3 ? result.point.clone() : null,
      normal: result.normal?.isVector3
        ? result.normal.clone().normalize()
        : undefined,
      hit: result,
    };
  };

  if (state.currentModel && typeof state.currentModel.raycast === "function") {
    const result = await raycastModelRespectingClips(state.currentModel, {
      camera,
      mouse: screenPoint,
      dom: canvas,
    });
    const hit = normalize(result);
    if (hit) return hit;
  }

  // manager-level raycast can't filter clipped hits per model — skip it while
  // planes are active (the per-model path above and fallbacks below cover it)
  if (
    fragments?.initialized &&
    typeof fragments.raycast === "function" &&
    getActiveClippingPlanes().length === 0
  ) {
    const result = await fragments.raycast({
      camera,
      mouse: screenPoint,
      dom: canvas,
    });
    const hit = normalize(result);
    if (hit) return hit;
  }

  const obcResult = await castWithObcRaycaster(ndc);
  const obcHit = normalize(obcResult);
  if (obcHit) return obcHit;

  const ray = new THREE.Raycaster();
  ray.setFromCamera(ndc, camera);
  let hits = [];
  try {
    hits = ray.intersectObject(state.modelRoot, true);
  } catch { /* fragments v3 meshes can crash three's raycaster */ }

  for (const hit of hits) {
    if (!hit?.point?.isVector3 || isPointClipped(hit.point)) continue;
    if (!isObjectVisibleInTree(hit.object)) continue;
    const id = getExpressIDFromHit(hit);
    if (id == null || !isExpressIDSelectable(id)) continue;
    return {
      id,
      point: hit.point.clone(),
      normal: getHitWorldNormal(hit),
      hit,
    };
  }

  return null;
}

/**
 * Handles a completed pointer click and routes it to measure, section, auto-dimension, or selection logic.
 */
async function handlePick(e) {
  if (!state.modelRoot) return;

  const canvas = world.renderer.three.domElement;
  const ndc = pointerToNDC(e, canvas);
  const screenPoint = pointerToScreenPoint(e);

  // NOTE: the old sectionPlane pre-branch (GPU pick + manual pick before the
  // model loop) is gone. The GPU pick ignores local clipping and its manual
  // fallback crashes three's raycaster on Fragments v3 tile meshes, aborting
  // the whole pick. The clip-aware model loop below handles planes correctly.

  // raycast EVERY visible model and keep the nearest hit; the winner's
  // model becomes active inside processRaycastResult ({switchModel})
  {
    const recs = state.models.size
      ? [...state.models.entries()].filter(([, r]) => r.visible && r.model?.raycast)
      : state.currentModel && typeof state.currentModel.raycast === "function"
        ? [[state.currentModelId, { model: state.currentModel }]]
        : [];
    let best = null;
    for (const [mid, rec] of recs) {
      try {
        const r = await raycastModelRespectingClips(rec.model, {
          camera: world.camera.three,
          mouse: screenPoint,
          dom: canvas,
        });
        if (!r) continue;
        const d = r.point?.isVector3
          ? r.point.distanceTo(world.camera.three.position)
          : Infinity;
        if (!best || d < best.d) best = { r: { ...r, modelId: mid }, d };
      } catch { /* per-model raycast failure: try the rest */ }
    }
    if (best && processRaycastResult(best.r, e)) return;
  }

  if (
    fragments?.initialized &&
    typeof fragments.raycast === "function" &&
    getActiveClippingPlanes().length === 0
  ) {
    const result = await fragments.raycast({
      camera: world.camera.three,
      mouse: screenPoint,
      dom: canvas,
    });
    if (processRaycastResult(result, e)) return;
  }

  // Prefer OBC.Raycasters when the fragments pick misses.
  const result = await castWithObcRaycaster(ndc);
  if (processRaycastResult(result, e)) {
    return;
  }

  handleManualPick(e, ndc);
}

/**
 * Runs ThatOpen native raycasting and normalizes the result for downstream picking code.
 */
async function castWithObcRaycaster(ndc) {
  if (!obcCaster || typeof obcCaster.castRay !== "function") return null;
  try {
    return await obcCaster.castRay({
      items: fragments.initialized ? [] : [state.modelRoot],
      position: ndc,
    });
  } catch (err) {
    console.warn("[Picking] OBC.castRay failed, using manual:", err);
    return null;
  }
}

/**
 * Extracts express ID, point, and normal information from a native raycast result.
 */
function processRaycastResult(result, e) {
  if (!result) return false;
  // clip check FIRST: getExpressIDFromHit({switchModel}) switches the active
  // model as a side effect (tree rebuild + tile re-stream). A hit on the
  // invisible clipped side of a foreign model must be rejected before it can
  // trigger that switch — with 2+ models this thrash broke through-plane picking.
  if (isPointClipped(result.point)) {
    return false;
  }
  const id = getExpressIDFromHit(result, { switchModel: true });
  if (id == null) {
    return false;
  }
  if (!isExpressIDSelectable(id)) {
    return false;
  }
  const point = result.point?.clone ? result.point.clone() : result.point;
  const normal = result.normal?.clone ? result.normal.clone() : result.normal;
  processPickedElement(id, point, normal, e, result);
  return true;
}

/**
 * Fallback raycast path using three.js when ThatOpen raycasters are unavailable.
 */
function handleManualPick(e, ndc) {
  const ray = new THREE.Raycaster();
  ray.setFromCamera(ndc, world.camera.three);

  const roots = state.models.size
    ? [...state.models.values()].filter((r) => r.visible && r.root).map((r) => r.root)
    : [state.modelRoot];
  // Fragments v3 tile meshes crash three's raycaster (BufferAttribute.getX on
  // undefined) — never let the last-resort fallback abort the pick pipeline
  let hits = [];
  try {
    hits = ray.intersectObjects(roots, true);
  } catch { /* fragments v3 meshes can crash three's raycaster */ }
  if (hits.length === 0) {
    if (!state.measureMode && !state.sectionMode && !state.autoDimensionMode && !state.axisMeasureMode && !state.areaMode)
      selectByExpressID(null, "3d");
    return false;
  }

  // Walk hits in order until we find one with a resolvable expressID
  for (const hit of hits) {
    if (isPointClipped(hit.point)) continue;
    const id = getExpressIDFromHit(hit, { switchModel: true });
    if (id != null && !isExpressIDSelectable(id)) continue;
    if (id != null) {
      const worldNormal = getHitWorldNormal(hit);
      processPickedElement(id, hit.point.clone(), worldNormal, e, hit);
      return true;
    }
  }
  if (!state.measureMode && !state.sectionMode && !state.autoDimensionMode && !state.axisMeasureMode && !state.areaMode)
    selectByExpressID(null, "3d");
  return false;
}

/**
 * Checks whether a world-space point is hidden by ANY active clipper plane
 * (section plane, horizontal plane, clip box — all live in clipper.list).
 */
function isPointClippedByAny(point) {
  if (!point?.isVector3) return false;
  for (const plane of getActiveClippingPlanes()) {
    if (plane.distanceToPoint(point) < -1e-5) return true;
  }
  return false;
}

/**
 * Checks whether a world-space point is hidden by active clipping.
 */
function isPointClipped(point) {
  return isPointClippedByAny(point);
}

/**
 * Applies the active tool behavior to the element found under the pointer.
 */

function processPickedElement(expressID, point, normal, e, hit) {
  rememberLastPick(point, normal);
  if (state.sectionMode) {
    placeSectionPlane(point, normal);
  } else if (state.autoDimensionMode) {
    computeAutoDimensions(expressID, point, normal, hit);
  } else if (state.axisMeasureMode) {
    computeAxisMeasure(expressID, point, normal, hit);
  } else if (state.areaMode) {
    computeArea(expressID, point, normal, hit);
  } else if (state.measureMode) {
    // snapping is ALWAYS ON for manual measuring: corners are what people
    // measure. The snapped, frame-verified point replaces the plain surface
    // hit when it is a real corner nearby; anything else keeps the raw hit.
    // Async on purpose — the pick pipeline stays sync for other modes.
    const pickEpoch = state.tabletPickEpoch || 0;
    (async () => {
      let p = point.clone();
      try {
        const s = await posePickRaycast(e, true, true);
        if (s?.snapped && s.point && s.point.distanceTo(p) < 2) p = s.point.clone();
      } catch (err) { /* raw hit is fine */ }
      if (pickEpoch !== (state.tabletPickEpoch || 0)) return;
      addMeasurePoint({ point: p, normal });
    })();
  } else {
    showClickGizmo(point, normal);
    selectByExpressID(expressID, "3d", { toggle: e.ctrlKey || e.metaKey });
  }
}

/**
 * Converts pointer coordinates to normalized device coordinates for raycasting.
 */
function pointerToNDC(e, canvas) {
  const rect = canvas.getBoundingClientRect();
  return new THREE.Vector2(
    ((e.clientX - rect.left) / rect.width) * 2 - 1,
    -((e.clientY - rect.top) / rect.height) * 2 + 1,
  );
}

/**
 * Returns pointer coordinates in CSS pixel space for placing labels and popups.
 */
function pointerToScreenPoint(e) {
  return new THREE.Vector2(e.clientX, e.clientY);
}

/**
 * Derives a world-space face normal from a raycast hit.
 */
function getHitWorldNormal(hit) {
  if (hit?.normal?.isVector3) return hit.normal.clone().normalize();
  if (!hit?.face || !hit?.object) return new THREE.Vector3(0, 1, 0);
  const normalMatrix = new THREE.Matrix3().getNormalMatrix(
    hit.object.matrixWorld,
  );
  return hit.face.normal.clone().applyMatrix3(normalMatrix).normalize();
}

/**
 * Stores the most recent valid pick point and normal for section placement and gizmos.
 */
function rememberLastPick(point, normal) {
  if (!point?.isVector3) return;
  const faceNormal = normal?.isVector3
    ? normal.clone()
    : new THREE.Vector3(0, 1, 0);
  if (faceNormal.lengthSq() < 1e-8) faceNormal.set(0, 1, 0);
  state.lastPickPoint = point.clone();
  state.lastPickNormal = faceNormal.normalize();
  // Don't move the orbit target while measuring/sectioning. A close-up measure
  // point sits very near the camera; setting it as the orbit target makes
  // camera-controls enforce its min camera↔target distance and dolly the
  // camera backwards. The pick still records lastPickPoint above.
  if (state.measureMode || state.sectionMode || state.autoDimensionMode || state.axisMeasureMode || state.areaMode) return;
  setAutoOrbitPoint(point);
}

/**
 * Computes a camera-aware gizmo scale so click and measurement markers stay
 * readable. Orthographic cameras do not change apparent size with distance, so
 * distance-based scaling makes the cones enormous. Use viewport pixels there.
 */
function getGizmoScaleAt(point) {
  const camera = world?.camera?.three;
  if (!camera || !point?.isVector3) return 1;

  if (camera.isOrthographicCamera) {
    const dom = world?.renderer?.three?.domElement || threeContainer;
    const viewportHeight = Math.max(1, dom?.clientHeight || threeContainer?.clientHeight || 1);
    const zoom = Math.max(Math.abs(camera.zoom || 1), 1e-6);
    const visibleHeight = Math.abs((camera.top ?? 1) - (camera.bottom ?? -1)) / zoom;
    const targetPixelHeight = 24;
    const markerBaseHeight = 0.42; // current cone marker height before scaling
    const targetWorldHeight = (visibleHeight * targetPixelHeight) / viewportHeight;
    return THREE.MathUtils.clamp(targetWorldHeight / markerBaseHeight, 0.05, 25);
  }

  const dist = camera.position.distanceTo(point);
  return Math.max(dist * 0.05, 0.1);
}

/**
 * Rescales click gizmos after camera movement or viewport changes.
 */
function updateGizmoScales() {
  if (state.clickGizmo) {
    state.clickGizmo.scale.setScalar(
      getGizmoScaleAt(state.clickGizmo.position),
    );
  }

  // only tagged markers: overlay meshes with world coordinates baked into
  // their geometry (Area fill) sit at the origin and must keep scale 1
  if (state.measureGroup) {
    state.measureGroup.children.forEach((child) => {
      if (child.userData?.gizmoScaled) child.scale.setScalar(getGizmoScaleAt(child.position));
    });
  }
}

/**
 * Safely disposes one material or an array of materials.
 */
function disposeMaterial(material) {
  if (!material) return;
  if (Array.isArray(material)) {
    material.forEach(disposeMaterial);
    return;
  }
  material.dispose?.();
}

/**
 * Disposes geometry, materials, and descendants for a Three.js object.
 */
function disposeObject(object) {
  if (!object) return;
  object.traverse?.((item) => {
    item.geometry?.dispose?.();
    disposeMaterial(item.material);
  });
}

/**
 * Creates a section plane at a picked point and aligns it to the picked surface normal.
 */
function placeSectionPlane(point, normal = new THREE.Vector3(0, 1, 0)) {
  if (!point?.isVector3) return;
  const outward = normal?.isVector3 ? normal.clone() : new THREE.Vector3(0, 1, 0);
  if (outward.lengthSq() < 1e-8) outward.set(0, 1, 0);
  outward.normalize();
  const planeNormal = outward.clone().negate();
  const placePoint = point.clone().addScaledVector(outward, state.sectionPlaceOffset);

  if (state.userSectionPlane) {           // replace prior clip plane, keep horizontal
    deleteClipperPlane(state.userSectionPlane);
    state.userSectionPlane = null;
  }
  pendingSectionTool = "clip";
  clipper.createFromNormalAndCoplanarPoint(world, planeNormal, placePoint);
  state.sectionMode = false;
}

/**
 * Removes all section planes and clears associated cap geometry and UI state.
 */
function clearSectionPlane() {
  clipper.deleteAll();
  state.sectionPlane = null;
  state.userSectionPlane = null;
  state.horizontalPlane = null;
  state.sectionDragActive = false;
  refreshSectionClipping();
  clearSectionFill();
  setActiveSectionToolButton();
}

// ============================================================
// CLIPPING BOX — 6 draggable planes around the whole model
// ============================================================
// Builds an axis-aligned box of clipping planes from the model bounding box
// (full-model mode). Each face is a regular Clipper plane, so the existing
// drag gizmos, section fill, and ESC-to-clear behaviour all work unchanged.
// Plane normals point INWARD (into the kept half-space): the inside of the
// box stays visible, dragging any face cuts into the model from that side.

// ------------------------------------------------------------
// Section box arrows follow the box. Every face arrow sits where its face
// was created; the section planes cut the arrows too, so pushing one face
// past another face's arrow made that arrow vanish. While a face is
// dragged (and once more on release), every OTHER arrow slides, inside
// its own plane, to the middle of its face of the current box. Sliding
// within the plane leaves the cut exactly as it is: only the handle moves.
// planes: the 6 box planes in createClippingPlanes order, pairs per axis
// [max face (normal -axis), min face (normal +axis)]. state.clipBoxPlanes
// holds the plane IDs; attachClipBoxArrowFollow resolves them.
// ------------------------------------------------------------
const _cbCenter = new THREE.Vector3();
const _cbFoot = new THREE.Vector3();
function recenterClipBoxArrows(planes, skip = null) {
  if (!Array.isArray(planes) || planes.length !== 6) return;
  // box centre = halfway between each pair of opposite faces
  _cbCenter.set(0, 0, 0);
  for (let k = 0; k < 3; k++) {
    const pMax = planes[2 * k]?.three, pMin = planes[2 * k + 1]?.three;
    if (!pMax || !pMin) return;
    const a = pMin.normal; // +axis (unit)
    const sMin = -pMin.constant; // a·x on the min face
    const sMax = pMax.constant * -pMax.normal.dot(a); // a·x on the max face (normal = -a)
    _cbCenter.addScaledVector(a, (sMin + sMax) / 2);
  }
  for (const p of planes) {
    if (!p || p === skip || p.controls?.dragging) continue;
    const h = p.helper, pl = p.three;
    if (!h || !pl) continue;
    // foot of the centre on this face's plane
    _cbFoot.copy(_cbCenter).addScaledVector(pl.normal, -(pl.normal.dot(_cbCenter) + pl.constant));
    if (_cbFoot.distanceToSquared(h.position) < 1e-8) continue;
    h.position.copy(_cbFoot);
    h.updateMatrixWorld(true);
    try { p.update?.(); } catch (e) { /* same plane either way */ }
  }
}
function attachClipBoxArrowFollow(refs) {
  if (!Array.isArray(refs) || refs.length !== 6) return;
  // createFromNormalAndCoplanarPoint returns the plane ID (components 3.x):
  // resolve the SimplePlane objects through the clipper list
  const planes = refs.map((r) => (r && typeof r === "object" ? r : clipper.list.get(r)));
  if (planes.some((p) => !p?.three || !p?.helper)) {
    console.warn("[Section box] arrows cannot follow the box: planes not found");
    return;
  }
  for (const p of planes) {
    const c = p?.controls;
    if (!c?.addEventListener) continue;
    // live: the dragged face moves, the others follow it
    c.addEventListener("change", () => { if (c.dragging) recenterClipBoxArrows(planes, p); });
    // release: everything once more, the dragged arrow included
    c.addEventListener("dragging-changed", (e) => { if (!e.value) recenterClipBoxArrows(planes); });
  }
}

/**
 * Creates the 6-plane clipping box from oriented-box data
 * ({ center, halfSizes, rotation }). Returns the created planes.
 */
function createClippingPlanes(data, scale = 1) {
  const center = new THREE.Vector3(data.center.x, data.center.y, data.center.z);
  const rot = new THREE.Matrix3().fromArray(data.rotation.elements);

  let { x: hx, y: hy, z: hz } = data.halfSizes;
  hx *= scale;
  hy *= scale;
  hz *= scale;

  // Local box axes in world space.
  const ax = new THREE.Vector3(1, 0, 0).applyMatrix3(rot).normalize();
  const ay = new THREE.Vector3(0, 1, 0).applyMatrix3(rot).normalize();
  const az = new THREE.Vector3(0, 0, 1).applyMatrix3(rot).normalize();

  // [axis, halfSize] pairs → max face (normal = -axis) and min face (normal = +axis).
  const faces = [
    { n: ax.clone().negate(), p: center.clone().addScaledVector(ax, hx) },
    { n: ax.clone(), p: center.clone().addScaledVector(ax, -hx) },
    { n: ay.clone().negate(), p: center.clone().addScaledVector(ay, hy) },
    { n: ay.clone(), p: center.clone().addScaledVector(ay, -hy) },
    { n: az.clone().negate(), p: center.clone().addScaledVector(az, hz) },
    { n: az.clone(), p: center.clone().addScaledVector(az, -hz) },
  ];

  const planes = [];
  for (const { n, p } of faces) {
    const plane = clipper.createFromNormalAndCoplanarPoint(world, n, p);
    if (plane) planes.push(plane);
  }
  return planes;
}

// ------------------------------------------------------------
// ORIENTED section box. A building rotated against the scene axes got an
// axis-aligned box: faces at an angle to every wall. The box now turns
// about the vertical axis to the building's own grid:
//   angle   the dominant plan direction of the building's walls / slabs /
//           columns (architectural model, else the active one): every
//           triangle edge votes with its plan length, angles folded to
//           0-90 deg (a grid has two perpendicular directions)
//   extents every element of every visible model in that turned frame:
//           large elements (plan box diagonal > 3 m, the ones whose axis
//           box would stick out) by their real vertices, the rest by
//           their box corners (at most a few cm too big, never too small)
// Near-axis buildings (< 0.3 deg) keep the classic axis box. The result is
// cached per model set + model placement, so the next toggle is instant.
// ------------------------------------------------------------
const OBOX_ANGLE_CLASSES = ["IFCWALL", "IFCWALLSTANDARDCASE", "IFCCURTAINWALL", "IFCSLAB", "IFCCOLUMN", "IFCROOF", "IFCBEAM"];
const OBOX_ANGLE_SAMPLE = 1500; // elements fetched for the angle vote
const OBOX_LARGE_DIAG = 3; // m: plan box diagonal above which vertices are used
const OBOX_LARGE_CAP = 3000; // elements fetched for exact extents
let _oboxCache = null; // { key, data }

function oboxWorldMatrix(model) {
  const m = new THREE.Matrix4();
  if (model?.object?.matrixWorld) {
    model.object.updateMatrixWorld(true);
    m.copy(model.object.matrixWorld);
  }
  return m;
}

// every vertex of the given elements in WORLD space -> visit(x, y, z, elementStart)
async function oboxForEachVertex(model, ids, visit, onTri = null) {
  const modelMx = oboxWorldMatrix(model);
  const sampleMx = new THREE.Matrix4();
  const worldMx = new THREE.Matrix4();
  const e = worldMx.elements;
  const BATCH = 250;
  for (let s = 0; s < ids.length; s += BATCH) {
    let data = null;
    try { data = await model.getItemsGeometry(ids.slice(s, s + BATCH)); } catch { data = null; }
    if (!data) continue;
    const records = [];
    (function walk(x, depth = 0) {
      if (!x || depth > 6 || typeof x !== "object" || ArrayBuffer.isView(x)) return;
      if (x.positions?.length) { records.push(x); return; }
      if (Array.isArray(x)) { for (const c of x) walk(c, depth + 1); return; }
      for (const v of Object.values(x)) if (v && typeof v === "object") walk(v, depth + 1);
    })(data);
    for (const r of records) {
      sampleMx.identity();
      const xf = r.transform || r.matrix;
      if (xf) {
        if (xf.elements && xf.elements.length === 16) sampleMx.copy(xf);
        else if (xf.length === 16) sampleMx.fromArray(Array.from(xf));
      }
      worldMx.multiplyMatrices(modelMx, sampleMx);
      const p = r.positions;
      const n = Math.floor(p.length / 3);
      const wx = new Float64Array(n), wy = new Float64Array(n), wz = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        const x = p[i * 3], y = p[i * 3 + 1], z = p[i * 3 + 2];
        wx[i] = e[0] * x + e[4] * y + e[8] * z + e[12];
        wy[i] = e[1] * x + e[5] * y + e[9] * z + e[13];
        wz[i] = e[2] * x + e[6] * y + e[10] * z + e[14];
        visit(wx[i], wy[i], wz[i]);
      }
      if (onTri) {
        const idx = r.indices;
        if (idx?.length) {
          for (let t = 0; t + 2 < idx.length; t += 3) onTri(wx, wz, idx[t], idx[t + 1], idx[t + 2]);
        } else {
          for (let t = 0; t + 2 < n; t += 3) onTri(wx, wz, t, t + 1, t + 2);
        }
      }
    }
    await new Promise((res) => setTimeout(res, 0)); // keep the UI alive
  }
}

function evenSample(ids, cap) {
  if (ids.length <= cap) return ids;
  const out = [];
  const step = ids.length / cap;
  for (let i = 0; i < cap; i++) out.push(ids[Math.floor(i * step)]);
  return out;
}

// dominant plan angle (deg, 0-90) of the given models, or null
async function oboxPlanAngle(models) {
  const BINS = 180; // 0.5 deg
  const hist = new Float64Array(BINS);
  const edges = []; // [angleDeg (0-90), weight] kept for the refinement
  const addEdge = (dx, dz) => {
    const len = Math.hypot(dx, dz);
    if (len < 0.05) return;
    let a = (Math.atan2(dz, dx) * 180) / Math.PI;
    a = ((a % 90) + 90) % 90;
    hist[Math.min(BINS - 1, Math.floor(a / (90 / BINS)))] += len;
    if (edges.length < 400000) edges.push(a, len);
  };
  for (const m of models) {
    if (typeof m?.getItemsGeometry !== "function") continue;
    let ids = [];
    try {
      const scan = await scanModelForClassifier(m);
      for (const cls of OBOX_ANGLE_CLASSES) for (const id of scan.cats[cls] || []) if (!scan.geom || scan.geom.has(id)) ids.push(id);
    } catch { ids = []; }
    ids = evenSample(ids, OBOX_ANGLE_SAMPLE);
    await oboxForEachVertex(m, ids, () => { }, (wx, wz, i0, i1, i2) => {
      addEdge(wx[i1] - wx[i0], wz[i1] - wz[i0]);
      addEdge(wx[i2] - wx[i1], wz[i2] - wz[i1]);
      addEdge(wx[i0] - wx[i2], wz[i0] - wz[i2]);
    });
  }
  let total = 0;
  for (const v of hist) total += v;
  if (!total) return null;
  // peak of the circularly smoothed histogram
  let best = 0, bestV = -1;
  for (let i = 0; i < BINS; i++) {
    const v = hist[(i + BINS - 1) % BINS] + hist[i] * 2 + hist[(i + 1) % BINS];
    if (v > bestV) { bestV = v; best = i; }
  }
  const peak = (best + 0.5) * (90 / BINS);
  // refine: weighted circular mean of the edges within 1 deg of the peak
  let sw = 0, sd = 0;
  for (let k = 0; k < edges.length; k += 2) {
    let d = edges[k] - peak;
    if (d > 45) d -= 90; else if (d < -45) d += 90;
    if (Math.abs(d) > 1) continue;
    sw += edges[k + 1];
    sd += d * edges[k + 1];
  }
  const a = sw ? peak + sd / sw : peak;
  return ((a % 90) + 90) % 90;
}

// The federation's building grid angle (deg, 0-90): same vote as the
// section box, over the architectural model(s) (else the active one).
// null when unknown, or when a source model is rotated in the scene (the
// angle is measured in the world; a rotated model's data would not share
// it). Cached per source set + placement.
let _planAngleCache = null; // { key, p }
function getFederationPlanAngle() {
  let models = floorSourceModels();
  if (!models.length) return Promise.resolve(null);
  const rotated = models.some((m) => {
    const e = oboxWorldMatrix(m).elements;
    return Math.abs(e[0] - 1) > 1e-6 || Math.abs(e[5] - 1) > 1e-6 || Math.abs(e[10] - 1) > 1e-6 ||
      Math.abs(e[1]) > 1e-6 || Math.abs(e[2]) > 1e-6 || Math.abs(e[4]) > 1e-6 ||
      Math.abs(e[6]) > 1e-6 || Math.abs(e[8]) > 1e-6 || Math.abs(e[9]) > 1e-6;
  });
  if (rotated) return Promise.resolve(null);
  const key = models.map((m) => m.modelId || "").join("|");
  if (_planAngleCache && _planAngleCache.key === key) return _planAngleCache.p;
  const p = oboxPlanAngle(models).catch(() => null);
  _planAngleCache = { key, p };
  return p;
}

async function computeOrientedBoxData() {
  // far-away models (misplaced coordinates) stay out of the box
  let far = null;
  try { far = getFarState().far; } catch { far = null; }
  const recs = [...state.models.entries()]
    .filter(([id, r]) => r.visible && r.model && !far?.has(id))
    .map(([, r]) => r);
  if (!recs.length) return null;
  const key = recs.map((r) => (r.model.modelId || r.fileName) + "@" +
    oboxWorldMatrix(r.model).elements.map((v) => v.toFixed(4)).join(",")).join("|");
  if (_oboxCache && _oboxCache.key === key) return _oboxCache.data;

  // angle from the floor source (architectural, else active) when visible
  const visibleModels = new Set(recs.map((r) => r.model));
  let angleModels = floorSourceModels().filter((m) => visibleModels.has(m));
  if (!angleModels.length) angleModels = [recs[0].model];
  const angle = await oboxPlanAngle(angleModels);
  let data = null;
  if (angle != null && Math.min(angle, 90 - angle) >= 0.3) {
    const rad = (angle * Math.PI) / 180;
    const ux = Math.cos(rad), uz = Math.sin(rad); // frame axis u (plan)
    const vx = -Math.sin(rad), vz = Math.cos(rad); // frame axis v (plan)
    let s0 = Infinity, s1 = -Infinity, t0 = Infinity, t1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    const addPt = (x, y, z) => {
      const s = x * ux + z * uz, t = x * vx + z * vz;
      if (s < s0) s0 = s; if (s > s1) s1 = s;
      if (t < t0) t0 = t; if (t > t1) t1 = t;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
    };
    const large = []; // { model, id, diag, box }
    await Promise.all(recs.map(async (rec) => {
      const m = rec.model;
      let ids = [];
      try {
        const scan = await scanModelForClassifier(m);
        ids = scan.geom ? [...scan.geom] : Object.values(scan.cats).flat();
      } catch { ids = []; }
      const BATCH = 2000;
      for (let s = 0; s < ids.length; s += BATCH) {
        const slice = ids.slice(s, s + BATCH);
        let boxes = [];
        try { boxes = (await m.getBoxes(slice)) || []; } catch { boxes = []; }
        for (let k = 0; k < slice.length; k++) {
          const b = boxes[k];
          if (!b?.min || !b?.max) continue;
          const { min, max } = b;
          if (![min.x, min.y, min.z, max.x, max.y, max.z].every(Number.isFinite)) continue;
          if (max.x < min.x) continue;
          const diag = Math.hypot(max.x - min.x, max.z - min.z);
          if (diag > OBOX_LARGE_DIAG) { large.push({ model: m, id: slice[k], diag, box: b }); continue; }
          addPt(min.x, min.y, min.z); addPt(max.x, max.y, min.z);
          addPt(min.x, min.y, max.z); addPt(max.x, max.y, max.z);
        }
      }
    }));
    // the largest elements by their vertices, the rest (over the cap) by corners
    large.sort((p, q) => q.diag - p.diag);
    const exact = large.slice(0, OBOX_LARGE_CAP);
    for (const l of large.slice(OBOX_LARGE_CAP)) {
      const { min, max } = l.box;
      addPt(min.x, min.y, min.z); addPt(max.x, max.y, min.z);
      addPt(min.x, min.y, max.z); addPt(max.x, max.y, max.z);
    }
    const byModel = new Map();
    for (const l of exact) {
      if (!byModel.has(l.model)) byModel.set(l.model, []);
      byModel.get(l.model).push(l);
    }
    await Promise.all([...byModel].map(async ([m, list]) => {
      if (typeof m.getItemsGeometry !== "function") {
        for (const l of list) { const { min, max } = l.box; addPt(min.x, min.y, min.z); addPt(max.x, max.y, max.z); addPt(min.x, min.y, max.z); addPt(max.x, max.y, min.z); }
        return;
      }
      await oboxForEachVertex(m, list.map((l) => l.id), addPt);
      // y range stays exact from the boxes (the turn is about y)
      for (const l of list) { if (l.box.min.y < y0) y0 = l.box.min.y; if (l.box.max.y > y1) y1 = l.box.max.y; }
    }));
    if ([s0, s1, t0, t1, y0, y1].every(Number.isFinite) && s1 > s0 && t1 > t0) {
      const cs = (s0 + s1) / 2, ct = (t0 + t1) / 2;
      data = {
        angle,
        center: { x: cs * ux + ct * vx, y: (y0 + y1) / 2, z: cs * uz + ct * vz },
        halfSizes: { x: (s1 - s0) / 2, y: (y1 - y0) / 2, z: (t1 - t0) / 2 },
        // columns: u, up, v (local x, y, z of the box in world space)
        rotation: { elements: new THREE.Matrix3().set(ux, 0, vx, 0, 1, 0, uz, 0, vz).elements },
      };
    }
  }
  _oboxCache = { key, data };
  return data;
}

/**
 * Applies a clipping box around the full model bounding box.
 */
let clipBoxComputing = false;
async function createClippingBox() {
  const box = getModelBox();
  if (!box || box.isEmpty()) {
    setViewerStatus(uiText("vwClippingBoxNoModel", "Clipping box: no model loaded."));
    return false;
  }
  if (clipBoxComputing) return false;

  // turned to the building grid when the building is rotated
  let oriented = null;
  clipBoxComputing = true;
  try {
    setViewerStatus(uiText("vwClippingBoxAligning", "Section box: aligning to the building…"));
    oriented = await computeOrientedBoxData();
  } catch (err) {
    console.warn("[Section box] orientation failed, axis box:", err);
    oriented = null;
  } finally {
    clipBoxComputing = false;
  }
  if (state.clipBoxActive) return false; // toggled meanwhile
  if (oriented) console.info(`[Section box] turned ${oriented.angle.toFixed(2)}° to the building grid`);

  // Replace any existing single section plane / previous box.
  clipBoxCreating = true;
  try {
    clipper.deleteAll();

    const center = oriented ? new THREE.Vector3(oriented.center.x, oriented.center.y, oriented.center.z) : box.getCenter(new THREE.Vector3());
    const half = oriented
      ? new THREE.Vector3(oriented.halfSizes.x, oriented.halfSizes.y, oriented.halfSizes.z)
      : box.getSize(new THREE.Vector3()).multiplyScalar(0.5);
    // Tiny outward margin so the start state clips nothing and faces don't
    // z-fight with geometry that touches the bounds exactly.
    const margin = Math.max(half.length() * 0.005, 0.02);

    state.clipBoxPlanes = createClippingPlanes({
      center: { x: center.x, y: center.y, z: center.z },
      halfSizes: {
        x: half.x + margin,
        y: half.y + margin,
        z: half.z + margin,
      },
      rotation: oriented ? oriented.rotation : { elements: new THREE.Matrix3().identity().elements },
    });
  } finally {
    clipBoxCreating = false;
  }

  state.clipBoxActive = state.clipBoxPlanes.length === 6;
  if (!state.clipBoxActive) {
    setViewerStatus(uiText("vwClippingBoxPlaneCreation", "Clipping box: plane creation failed."));
    clipper.deleteAll();
    return false;
  }

  attachClipBoxArrowFollow(state.clipBoxPlanes);

  // Single batch of side effects (instead of 6× from onAfterCreate).
  state.sectionPlane = getActiveSectionPlane();
  refreshSectionClipping();
  rebuildSectionFill();
  setActiveSectionToolButton("v3d-btn-clipbox");
  setViewerStatus(uiText("vwClippingBoxPlacedDrag", "Clipping box placed, drag any face arrow to cut."));
  return true;
}

/**
 * Removes the clipping box (and any other planes) and resets UI state.
 */
function clearClippingBox() {
  clipper.deleteAll();
  state.clipBoxActive = false;
  state.clipBoxPlanes = [];
  state.sectionPlane = null;
  state.userSectionPlane = null;
  state.horizontalPlane = null;
  refreshSectionClipping();
  clearSectionFill();
  setActiveSectionToolButton();
  setViewerStatus(uiText("vwClippingBoxRemoved", "Clipping box removed."));
}

/**
 * Toolbar toggle for the clipping box tool.
 */
function toggleClippingBox(_btn) {
  if (!state.modelLoaded) {
    setViewerStatus(uiText("vwLoadAModelFirst", "Load a model first."));
    return;
  }
  if (state.clipBoxActive) {
    clearClippingBox();
    return;
  }
  // Mutually exclusive with the section tool: cancel armed section mode and
  // drop its button state. An already-placed plane is removed inside
  // createClippingBox via clipper.deleteAll().
  exitAutoDimensionMode();
  state.sectionMode = false;
  state.sectionPlane = null;
  clearSectionFill();
  setActiveSectionToolButton(null);
  createClippingBox();
}
window.toggleClippingBox = toggleClippingBox;

/**
 * Shows a small marker at the latest pick point to communicate the active orbit/selection point.
 */
function showClickGizmo(point, normal = new THREE.Vector3(0, 1, 0)) {
  if (!point?.isVector3) return;

  clearClickGizmo();

  const geometry = new THREE.ConeGeometry(0.12, 0.42, 16);
  geometry.rotateX(-Math.PI / 2);
  geometry.translate(0, 0, 0.21);
  const material = new THREE.MeshBasicMaterial({
    color: 0xffcc00,
    depthTest: false,
    transparent: true,
    opacity: 0.95,
  });
  const marker = new THREE.Mesh(geometry, material);
  marker.position.copy(point);
  marker.lookAt(point.clone().add(normal));
  marker.renderOrder = 10001;
  scene3.add(marker);
  registerEdgeExclusion(marker);

  state.clickGizmo = marker;
  updateGizmoScales();
  state.clickGizmoTimer = window.setTimeout(clearClickGizmo, 550);
}

/**
 * Removes the pick-point gizmo and clears its timer.
 */
function clearClickGizmo() {
  if (state.clickGizmoTimer) {
    window.clearTimeout(state.clickGizmoTimer);
    state.clickGizmoTimer = null;
  }
  if (!state.clickGizmo) return;
  scene3.remove(state.clickGizmo);
  disposeObject(state.clickGizmo);
  state.clickGizmo = null;
}

/**
 * Adds one measurement point and draws a measurement once two points are available.
 */
function addMeasurePoint(info) {
  const point = info?.point?.clone ? info.point.clone() : null;
  if (!point) return;

  if (state.measurePoints.length >= 2) clearMeasurements();

  const normal = info?.normal?.clone
    ? info.normal.clone().normalize()
    : new THREE.Vector3(0, 1, 0);
  addMeasureMarker(point, normal);
  state.measurePoints.push({ point, normal });

  if (state.measurePoints.length === 2) {
    drawMeasurement(state.measurePoints[0], state.measurePoints[1]);
  }

  updateMeasureLabels();
}

/**
 * Draws a small visual marker for one measurement point.
 */

function addMeasureMarker(point, normal) {
  const geometry = new THREE.ConeGeometry(0.1, 0.4, 16);
  geometry.rotateX(-Math.PI / 2);
  geometry.translate(0, 0, 0.2);

  const material = new THREE.MeshBasicMaterial({
    color: 0xff3344,
    depthTest: false,
    transparent: true,
  });
  const marker = new THREE.Mesh(geometry, material);
  marker.position.copy(point);
  marker.lookAt(point.clone().add(normal));
  marker.renderOrder = 10000;
  marker.userData.gizmoScaled = true; // keeps its screen size (updateGizmoScales)

  const circleGeometry = new THREE.CircleGeometry(0.15, 32);
  const circleEdges = new THREE.EdgesGeometry(circleGeometry);
  const circleMaterial = new THREE.LineBasicMaterial({
    color: 0xff3344,
    depthTest: false,
  });
  const circle = new THREE.LineSegments(circleEdges, circleMaterial);
  circle.renderOrder = 10000;
  marker.add(circle);

  measureGroup.add(marker);
  updateGizmoScales();
}

/**
 * Draws a distance measurement between two picked points.
 */
function drawMeasurement(a, b) {
  const p1 = a.point;
  const p2 = b.point;
  const localZ = a.normal.clone().normalize();
  let up = new THREE.Vector3(0, 1, 0);
  if (Math.abs(localZ.y) > 0.99) up = new THREE.Vector3(0, 0, 1);
  const localX = new THREE.Vector3().crossVectors(up, localZ).normalize();
  const localY = new THREE.Vector3().crossVectors(localZ, localX).normalize();

  const delta = new THREE.Vector3().subVectors(p2, p1);
  const i1 = p1.clone().add(localX.multiplyScalar(delta.dot(localX)));
  const i2 = i1.clone().add(localY.multiplyScalar(delta.dot(localY)));

  addMeasureLine([p1, i1], 0xff3344);
  addMeasureLine([i1, i2], 0x5200ff);
  addMeasureLine([i2, p2], 0x91ff31);
  addMeasureLine([p1, p2], 0x111827, true);

  addMeasureLabel(p1, i1, "#ff3344");
  addMeasureLabel(i1, i2, "#5200ff");
  addMeasureLabel(i2, p2, "#16a34a");
  addMeasureLabel(p1, p2, "#111827", true);
}

/**
 * Adds a line segment to the measurement overlay group.
 */
function addMeasureLine(points, color, dashed = false) {
  const geometry = new THREE.BufferGeometry().setFromPoints(points);
  const material = dashed
    ? new THREE.LineDashedMaterial({
      color,
      dashSize: 0.2,
      gapSize: 0.1,
      depthTest: false,
    })
    : new THREE.LineBasicMaterial({ color, depthTest: false });
  const line = new THREE.Line(geometry, material);
  if (dashed) line.computeLineDistances();
  line.renderOrder = 10000;
  measureGroup.add(line);
}

/**
 * Creates a screen-space label for a measurement segment.
 */
function addMeasureLabel(start, end, color, total = false) {
  const distance = start.distanceTo(end);
  if (distance < 0.001) return;

  const element = document.createElement("div");
  element.className = "dimension-label";
  element.textContent = formatMeasureDistance(distance);
  element.style.borderLeft = `3px solid ${color}`;
  if (total) {
    element.style.backgroundColor = "var(--viewer-measure-total-bg, rgba(17, 24, 39, 0.94))";
    element.style.color = "#fff";
  }

  dimensionLabels?.appendChild(element);
  const position = new THREE.Vector3()
    .addVectors(start, end)
    .multiplyScalar(0.5);
  // Keep raw distance + prefix so setMeasurePrecision can re-render in place.
  state.measureLabels.push({ element, position, distance, prefix: null });
}

/**
 * Projects measurement labels from world space to screen space after camera or layout changes.
 */
function updateMeasureLabels() {
  if (!dimensionLabels || state.measureLabels.length === 0) return;
  const rect = threeContainer.getBoundingClientRect();

  const cam = world.camera.three;
  for (const label of state.measureLabels) {
    const projected = label.position.clone().project(cam);
    const x = (projected.x * 0.5 + 0.5) * rect.width;
    const y = (projected.y * -0.5 + 0.5) * rect.height;
    label.element.style.left = `${x}px`;
    label.element.style.top = `${y}px`;
    let show = !(projected.z > 1 || projected.z < -1);
    // side labels: hidden while their side is too short on screen
    if (show && label.span && label.minPx) {
      const a = label.span[0].clone().project(cam), b = label.span[1].clone().project(cam);
      const px = Math.hypot(((a.x - b.x) / 2) * rect.width, ((a.y - b.y) / 2) * rect.height);
      if (px < label.minPx) show = false;
    }
    label.element.style.display = show ? "block" : "none";
  }
}

/**
 * Removes all measurement geometry, labels, and stored points.
 */
function clearMeasurements() {
  state.measurePoints = [];
  state.measureLabels = [];
  while (measureGroup.children.length) {
    const child = measureGroup.children[0];
    disposeObject(child);
    measureGroup.remove(child);
  }
  if (dimensionLabels) dimensionLabels.innerHTML = "";
}

// ============================================================
// 3-AXIS MEASURE — clear distances from a picked surface.
// Rays are cast by castWorldRay (element boxes + exact triangles) over
// every visible model; the nearest hit wins, also beyond a section cut
// (drawn dashed past the cut, label marked "cut").
// Axes: the Auto Dimension frame of the picked face (walls: along +
// vertical; floors / ceilings: turned to the slab's own edges), plus the
// face normal pointing to the viewer's side.
// Not a boundary: the picked element itself, rooms, openings, virtual
// elements, annotations and furniture. Pipes, ducts, beams... all count.
// Laser: every ray stops at the first visible thing it meets; a ray that
// meets nothing within AXM.maxDist draws nothing on that side.
// ============================================================
const AXM = {
  colorH: 0xff8800, // along the face (horizontal on walls)
  colorV: 0x00aacc, // along the face (vertical on walls)
  colorN: 0x16a34a, // out of the face (tailwind green-600)
  offset: 0.05, // m: rays start this far in front of the face
  maxDist: 200, // m
  tick: 0.1,
  skipClasses: ["IFCSPACE", "IFCOPENINGELEMENT", "IFCVIRTUALELEMENT", "IFCANNOTATION",
    "IFCFURNISHINGELEMENT", "IFCFURNITURE", "IFCSYSTEMFURNITUREELEMENT"],
};
let axisMeasureBusy = false;
const _axmSkip = new WeakMap(); // model -> Promise<Set(localId)>

function axmSkipSet(model) {
  let p = _axmSkip.get(model);
  if (!p) {
    p = (async () => {
      const out = new Set();
      try {
        const { cats } = await scanModelForClassifier(model);
        for (const c of AXM.skipClasses) for (const id of cats[c] || []) out.add(id);
      } catch { /* nothing skipped */ }
      return out;
    })();
    _axmSkip.set(model, p);
  }
  return p;
}

// ---- own ray caster (laser): element boxes -> nearest candidates ->
// exact triangles. The engine raycast is screen-based and was not reliable
// for arbitrary world rays (walls missed on floors). Here:
//   1. per model, the WORLD box of every element with geometry (one
//      getBoxes pass, cached until the model moves)
//   2. the ray is tested against the boxes: candidates sorted by entry
//   3. candidates' real triangles, nearest first, until no box can beat
//      the best hit (Moller-Trumbore)
// Visibility follows the viewer: hidden models, classifier filters,
// isolation and user-hidden elements are not hit; nor are the skip classes.
const _axmBoxIndex = new WeakMap(); // model -> { sig, p: Promise<{ ids, b }> }
const _axmTris = new WeakMap(); // model -> Map(localId -> Float64Array world tris)

function axmBoxIndex(model) {
  const sig = oboxWorldMatrix(model).elements.map((v) => v.toFixed(4)).join(",");
  const hit = _axmBoxIndex.get(model);
  if (hit && hit.sig === sig) return hit.p;
  const p = (async () => {
    let ids = [];
    try {
      const scan = await scanModelForClassifier(model);
      ids = scan.geom ? [...scan.geom] : Object.values(scan.cats).flat();
    } catch { ids = []; }
    const outIds = new Int32Array(ids.length);
    const b = new Float64Array(ids.length * 6);
    let n = 0;
    const BATCH = 2000;
    const slices = [];
    for (let s0 = 0; s0 < ids.length; s0 += BATCH) slices.push(ids.slice(s0, s0 + BATCH));
    const results = new Array(slices.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(3, slices.length) }, async () => {
      while (next < slices.length) {
        const k = next++;
        try { results[k] = (await model.getBoxes(slices[k])) || []; } catch { results[k] = []; }
      }
    }));
    for (let k = 0; k < slices.length; k++) {
      const slice = slices[k], boxes = results[k];
      for (let q = 0; q < slice.length; q++) {
        const bx = boxes[q];
        if (!bx?.min || !bx?.max) continue;
        const v = [bx.min.x, bx.min.y, bx.min.z, bx.max.x, bx.max.y, bx.max.z];
        if (!v.every(Number.isFinite) || v[3] < v[0]) continue;
        outIds[n] = slice[q];
        b.set(v, n * 6);
        n++;
      }
    }
    return { ids: outIds.subarray(0, n), b: b.subarray(0, n * 6) };
  })();
  _axmBoxIndex.set(model, { sig, p });
  p.catch(() => { if (_axmBoxIndex.get(model)?.p === p) _axmBoxIndex.delete(model); });
  return p;
}

// ray (o, d) vs box [x0,y0,z0,x1,y1,z1] at offset k: entry distance or Infinity
function axmRayBox(ox, oy, oz, ix, iy, iz, b, k, pad) {
  let t0 = 0, t1 = Infinity;
  const lo = [b[k] - pad, b[k + 1] - pad, b[k + 2] - pad], hi = [b[k + 3] + pad, b[k + 4] + pad, b[k + 5] + pad];
  const o = [ox, oy, oz], inv = [ix, iy, iz];
  for (let a = 0; a < 3; a++) {
    if (!Number.isFinite(inv[a])) {
      if (o[a] < lo[a] || o[a] > hi[a]) return Infinity;
      continue;
    }
    let ta = (lo[a] - o[a]) * inv[a], tb = (hi[a] - o[a]) * inv[a];
    if (ta > tb) { const t = ta; ta = tb; tb = t; }
    if (ta > t0) t0 = ta;
    if (tb < t1) t1 = tb;
    if (t0 > t1) return Infinity;
  }
  return t0;
}

// world triangles (flat, 9 per tri) of the given elements, cached
async function axmElementTris(model, ids) {
  let cache = _axmTris.get(model);
  if (!cache) { cache = new Map(); _axmTris.set(model, cache); }
  const need = ids.filter((id) => !cache.has(id));
  if (need.length) {
    if (cache.size > 4000) cache.clear(); // bounded memory
    const per = new Map(need.map((id) => [id, []]));
    const modelMx = oboxWorldMatrix(model);
    const sampleMx = new THREE.Matrix4(), worldMx = new THREE.Matrix4();
    const e = worldMx.elements;
    let data = null;
    try { data = await model.getItemsGeometry(need); } catch { data = null; }
    for (let q = 0; q < need.length; q++) {
      const records = [];
      (function walk(x, depth = 0) {
        if (!x || depth > 6 || typeof x !== "object" || ArrayBuffer.isView(x)) return;
        if (x.positions?.length) { records.push(x); return; }
        if (Array.isArray(x)) { for (const c of x) walk(c, depth + 1); return; }
        for (const v of Object.values(x)) if (v && typeof v === "object") walk(v, depth + 1);
      })(data?.[q]);
      const out = per.get(need[q]);
      for (const r of records) {
        sampleMx.identity();
        const xf = r.transform || r.matrix;
        if (xf) {
          if (xf.elements && xf.elements.length === 16) sampleMx.copy(xf);
          else if (xf.length === 16) sampleMx.fromArray(Array.from(xf));
        }
        worldMx.multiplyMatrices(modelMx, sampleMx);
        const P = r.positions;
        const W = (vi) => {
          const x = P[vi * 3], y = P[vi * 3 + 1], z = P[vi * 3 + 2];
          out.push(e[0] * x + e[4] * y + e[8] * z + e[12], e[1] * x + e[5] * y + e[9] * z + e[13], e[2] * x + e[6] * y + e[10] * z + e[14]);
        };
        const idx = r.indices;
        if (idx?.length) for (let t = 0; t + 2 < idx.length; t += 3) { W(idx[t]); W(idx[t + 1]); W(idx[t + 2]); }
        else { const nv = Math.floor(P.length / 3); for (let t = 0; t + 2 < nv; t += 3) { W(t); W(t + 1); W(t + 2); } }
      }
    }
    for (const [id, arr] of per) cache.set(id, Float64Array.from(arr));
  }
  return ids.map((id) => cache.get(id) || null);
}

// Moller-Trumbore, both faces: distance along d or Infinity
function axmRayTri(ox, oy, oz, dx, dy, dz, T, k) {
  const ax = T[k], ay = T[k + 1], az = T[k + 2];
  const e1x = T[k + 3] - ax, e1y = T[k + 4] - ay, e1z = T[k + 5] - az;
  const e2x = T[k + 6] - ax, e2y = T[k + 7] - ay, e2z = T[k + 8] - az;
  const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x;
  const det = e1x * px + e1y * py + e1z * pz;
  if (Math.abs(det) < 1e-12) return Infinity;
  const inv = 1 / det;
  const sx = ox - ax, sy = oy - ay, sz = oz - az;
  const u = (sx * px + sy * py + sz * pz) * inv;
  if (u < -1e-9 || u > 1 + 1e-9) return Infinity;
  const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
  const v = (dx * qx + dy * qy + dz * qz) * inv;
  if (v < -1e-9 || u + v > 1 + 1e-9) return Infinity;
  const t = (e2x * qx + e2y * qy + e2z * qz) * inv;
  return t > 1e-4 ? t : Infinity;
}

// what the viewer shows, once per measurement: model -> { vis:Set|null, hide:Set|null } or absent (hidden model)
function axmVisibilityContext() {
  const ctx = new Map();
  const inactive = new Set();
  if (state.classifierReady) {
    for (const g of state.classifierGroups) {
      if (g.classification === "MODELS" && !state.classifierActiveKeys.has(g.key)) inactive.add(g.model);
    }
  }
  const recs = state.models.size
    ? [...state.models.values()]
    : state.currentModel ? [{ model: state.currentModel, visible: true }] : [];
  for (const rec of recs) {
    const m = rec.model;
    if (!m || rec.visible === false || inactive.has(m)) continue;
    const isActive = m === state.currentModel;
    const vis = isActive
      ? getVisibleExpressIDs()
      : (state.classifierVisibleByModel instanceof Map ? state.classifierVisibleByModel.get(m) ?? null : null);
    const hide = isActive && state.userHiddenExpressIDs.size ? state.userHiddenExpressIDs : null;
    ctx.set(m, { vis: vis instanceof Set ? vis : null, hide });
  }
  return ctx;
}

// ---- AXM-PURE-BEGIN (no THREE: harness-tested) ----
// Distance along a ray (origin inside the visible region) at which it
// leaves the region the section planes keep visible. planes: [nx, ny, nz, c]
// with n.p + c >= 0 = visible (three.js Plane convention). The region is an
// intersection of half-spaces (plane, box, both): convex, so a ray that has
// left it never comes back. Infinity when it never leaves; 0 when the
// origin is already cut away.
function axmClipExit(ox, oy, oz, dx, dy, dz, planes) {
  let exit = Infinity;
  for (const [nx, ny, nz, c] of planes) {
    const s0 = nx * ox + ny * oy + nz * oz + c;
    if (s0 < 0) return 0;
    const sd = nx * dx + ny * dy + nz * dz;
    if (sd >= -1e-12) continue; // parallel or moving deeper into the visible side
    const t = s0 / -sd;
    if (t < exit) exit = t;
  }
  return exit;
}
// ---- AXM-PURE-END ----

// Nearest hit along a world ray -> { dist, point, cut, cutAt } or null.
// Section planes do not stop the ray (option C, v2): the nearest hit wins
// whether it is shown or cut away. Because the visible region is convex,
// a cut-away hit can only be the nearest when the visible side had none,
// so this equals "visible first, then through the cut" in one pass.
// cut = the hit lies on the cut-away side; cutAt = where the ray crossed
// the section. Hidden / isolated elements are still skipped (visCtx).
async function castWorldRay(origin, dir, ignore, visCtx) {
  const d = dir.clone().normalize();
  const ox = origin.x, oy = origin.y, oz = origin.z;
  const ix = 1 / d.x, iy = 1 / d.y, iz = 1 / d.z;
  const cands = []; // [t, model, id]
  for (const [m, vc] of visCtx) {
    // whole-model reject first (no index needed for models off the ray)
    const mb = m.box;
    if (mb?.isBox3 && !mb.isEmpty()) {
      const arr = [mb.min.x, mb.min.y, mb.min.z, mb.max.x, mb.max.y, mb.max.z];
      if (axmRayBox(ox, oy, oz, ix, iy, iz, arr, 0, 0.01) > AXM.maxDist) continue;
    }
    const [idx, skip] = await Promise.all([axmBoxIndex(m), axmSkipSet(m)]);
    const { ids, b } = idx;
    for (let q = 0; q < ids.length; q++) {
      const t = axmRayBox(ox, oy, oz, ix, iy, iz, b, q * 6, 0.001);
      if (t > AXM.maxDist) continue;
      const id = ids[q];
      if (skip.has(id)) continue;
      if (ignore && ignore.model === m && ignore.id === id) continue;
      if (vc.vis && !vc.vis.has(id)) continue;
      if (vc.hide && vc.hide.has(id)) continue;
      cands.push([t, m, id]);
    }
  }
  cands.sort((p, q) => p[0] - q[0]);
  let best = Infinity;
  const CHUNK = 24;
  for (let c0 = 0; c0 < cands.length; c0 += CHUNK) {
    if (cands[c0][0] >= best) break; // no remaining box can be nearer
    const chunk = cands.slice(c0, c0 + CHUNK).filter((c) => c[0] < best);
    const byModel = new Map();
    for (const c of chunk) { if (!byModel.has(c[1])) byModel.set(c[1], []); byModel.get(c[1]).push(c[2]); }
    for (const [m, list] of byModel) {
      const tris = await axmElementTris(m, list);
      for (const T of tris) {
        if (!T) continue;
        for (let k = 0; k + 8 < T.length; k += 9) {
          const t = axmRayTri(ox, oy, oz, d.x, d.y, d.z, T, k);
          if (t >= best || t > AXM.maxDist) continue;
          best = t;
        }
      }
    }
  }
  if (!Number.isFinite(best)) return null;
  const point = new THREE.Vector3(ox + d.x * best, oy + d.y * best, oz + d.z * best);
  const planes = getActiveClippingPlanes().map((pl) => [pl.normal.x, pl.normal.y, pl.normal.z, pl.constant]);
  const cutAt = planes.length ? axmClipExit(ox, oy, oz, d.x, d.y, d.z, planes) : Infinity;
  const cut = cutAt < best - 1e-6;
  return { dist: best, point, cut, cutAt: cut ? cutAt : null };
}

async function computeAxisMeasure(expressID, point, normal /*, hit*/) {
  if (axisMeasureBusy) return;
  axisMeasureBusy = true;
  try {
    clearMeasurements();
    if (!point?.isVector3) {
      setViewerStatus(uiText("vwAutoDimensionBadPick", "Auto Dimension: bad pick."));
      return;
    }
    setViewerStatus(uiText("vwAxisMeasureComputing", "3-axis measure: measuring…"));
    const axes = getFaceScanAxes(normal);
    if (!axes) {
      setViewerStatus(uiText("vwAutoDimensionBadFace", "Auto Dimension: bad face normal."));
      return;
    }
    // the side of the face the viewer is on is the side we measure
    const camPos = world.camera.three.position;
    if (axes.faceNormal.dot(camPos.clone().sub(point)) < 0) {
      axes.faceNormal.negate();
      axes.hAxis.negate(); // keep the frame right-handed
    }
    const pickedModel = state.currentModel;
    const geom = await fetchElementGeometry(expressID);
    if (geom?.triangles?.length) {
      alignFaceAxesToEdges(axes, extractFaceBoundaryEdges(geom, point, axes.faceNormal));
    }
    const ignore = { model: pickedModel, id: Number(expressID) };
    const o = point.clone().addScaledVector(axes.faceNormal, AXM.offset);

    const dirs = {
      hp: axes.hAxis.clone(), hm: axes.hAxis.clone().negate(),
      vp: axes.vAxis.clone(), vm: axes.vAxis.clone().negate(),
      n: axes.faceNormal.clone(),
    };
    const keys = Object.keys(dirs);
    const visCtx = axmVisibilityContext();
    const hits = await Promise.all(keys.map((k) => castWorldRay(o, dirs[k], ignore, visCtx)));
    const hit = Object.fromEntries(keys.map((k, i) => [k, hits[i]]));

    // laser: each side runs to the first thing it hits; a side that hits
    // nothing within AXM.maxDist is not drawn. A side measured through a
    // section is solid up to the cut, dashed beyond it, and its label says so.
    const cutSuffix = uiText("vwAxisCut", "cut");
    let anyCut = false;
    const drawRay = (from, dir, h, color) => {
      const end = from.clone().addScaledVector(dir, h.dist);
      if (h.cut && h.cutAt > 1e-4) {
        const mid = from.clone().addScaledVector(dir, h.cutAt);
        addMeasureLine([from, mid], color);
        addMeasureLine([mid, end], color, true);
      } else {
        addMeasureLine([from, end], color, !!h.cut);
      }
      if (h.cut) anyCut = true;
      return end;
    };
    const drawAxis = (kp, km, dir, color, tickDir) => {
      const a = hit[kp], b = hit[km];
      if (!a && !b) return null;
      const back = dir.clone().negate();
      const pA = a ? drawRay(o, dir, a, color) : null;
      const pB = b ? drawRay(o, back, b, color) : null;
      if (pA) addAutoDimTick(pA, tickDir, color, AXM.tick);
      if (pB) addAutoDimTick(pB, tickDir, color, AXM.tick);
      const suffix = a?.cut || b?.cut ? cutSuffix : null;
      if (pA && pB) { addAutoDimLabel(pB, pA, color, null, suffix); return a.dist + b.dist; }
      addAutoDimLabel(o, pA || pB, color, null, suffix); // open side: one-sided value
      return null;
    };
    const lenH = drawAxis("hp", "hm", dirs.hp, AXM.colorH, axes.faceNormal);
    const lenV = drawAxis("vp", "vm", dirs.vp, AXM.colorV, axes.faceNormal);
    let lenN = null;
    if (hit.n) {
      // drawn from the face itself: the cut distance shifts by the offset
      const hn = { ...hit.n, dist: hit.n.dist + AXM.offset, cutAt: hit.n.cut ? hit.n.cutAt + AXM.offset : null };
      const pN = drawRay(point, dirs.n, hn, AXM.colorN);
      addAutoDimTick(point, axes.hAxis, AXM.colorN, AXM.tick);
      addAutoDimTick(pN, axes.hAxis, AXM.colorN, AXM.tick);
      addAutoDimLabel(point, pN, AXM.colorN, null, hit.n.cut ? cutSuffix : null);
      lenN = hit.n.dist + AXM.offset; // from the face itself
    }

    updateMeasureLabels();
    updateGizmoScales();
    const f = (v) => (v == null ? "–" : formatMeasureDistance(v));
    setViewerStatus(
      uiText("vwAxisMeasureDone", "3-axis measure: {h} × {v}, {n} to the next object.", { h: f(lenH), v: f(lenV), n: f(lenN) }) +
      (anyCut ? " · " + uiText("vwAxisBeyondSection", "partly measured beyond the section") : ""),
    );
  } catch (err) {
    console.error("[AxisMeasure] error:", err);
    setViewerStatus(uiText("vwAxisMeasureFailed", "3-axis measure: failed (see console)."));
  } finally {
    axisMeasureBusy = false;
  }
}

// ============================================================
// AREA TOOL — room area from a floor click, net face area otherwise.
// Floor click (face pointing up, seen from above): the IfcSpace whose
// floor contains the click point gives the room area (spaces of every
// loaded model, hidden ones included). No room there, or any other face:
// the connected flat face around the clicked triangle gives the net area
// (openings are not triangulated, so the triangle sum is already net).
// Openings: inner boundary loops (windows) plus notches on the outline's
// straight sides (doors reaching the face edge). IFC quantities
// (NetFloorArea / NetSideArea / NetArea) go to the status bar; a difference
// above AREA.diffWarn outlines the label red. Limits: curved faces, sloped or stepped
// space floors (fall back to face area), rooms derived from walls.
// The pure part below (no THREE, no DOM) is harness-tested.
// ============================================================
const AREA = {
  colorFace: 0x7c3aed, // violet-600: measured face
  colorRoom: 0x0d9488, // teal-600: room floor
  colorOpening: 0xf59e0b, // amber-500: openings
  fillOpacity: 0.22,
  lift: 0.01, // m: overlay drawn this far off the surface
  weldGrid: 1000, // 1 mm vertex weld
  seedTol: 0.03, // m: the clicked triangle lies within this of the pick
  flatDot: 0.9995, // ~1.8 deg: neighbour triangles on the same flat face
  planeTol: 0.005, // m: neighbour centroid distance to the face plane
  floorDot: 0.95, // |normal.y| above this = horizontal face
  roomBelow: 0.3, // m: space floor may sit this far above the click
  roomAbove: 0.6, // m: ...or this far below it (floor finish, raised floor)
  roomFloorBand: 0.05, // m: space bottom triangles within this of its lowest point
  roomMaxTests: 8, // exact geometry tests per click
  minOpening: 0.005, // m²: smaller loops are triangulation noise
  lineTol: 0.005, // m: vertex counts as lying on an outline side
  sideMin: 0.10, // m: shorter outline sides get no label
  sideAngle: 1, // deg: neighbour pieces bending less than this are one side
  sideOffset: 0.15, // m: side labels sit this far outside the outline
  sideMinPx: 40, // px: a side label hides while its side is shorter on screen
  diffWarn: 0.02, // 2 %: IFC quantity difference flagged above this
};
let areaBusy = false;
let areaToken = 0;

// ---- AREA-PURE-BEGIN (no THREE, no DOM: harness-tested) ----
// Welds vertices on a grid so separately stored copies of one corner
// (multi-sample elements, split normals) become one id.
function areaWeld(positions, grid) {
  const n = positions.length / 3;
  const vid = new Int32Array(n);
  const keyToId = new Map();
  const pts = [];
  for (let i = 0; i < n; i++) {
    const x = positions[i * 3], y = positions[i * 3 + 1], z = positions[i * 3 + 2];
    const key = Math.round(x * grid) + "," + Math.round(y * grid) + "," + Math.round(z * grid);
    let id = keyToId.get(key);
    if (id === undefined) {
      id = pts.length / 3;
      keyToId.set(key, id);
      pts.push(x, y, z);
    }
    vid[i] = id;
  }
  return { vid, pts };
}

function areaSub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
function areaDot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
function areaCross(a, b) {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}
function areaLen(a) { return Math.hypot(a[0], a[1], a[2]); }
function areaPt(pts, i) { return [pts[i * 3], pts[i * 3 + 1], pts[i * 3 + 2]]; }

// Closest point on triangle (a, b, c) to p (Ericson, Real-Time Collision Detection).
function areaClosestOnTri(p, a, b, c) {
  const ab = areaSub(b, a), ac = areaSub(c, a), ap = areaSub(p, a);
  const d1 = areaDot(ab, ap), d2 = areaDot(ac, ap);
  if (d1 <= 0 && d2 <= 0) return a;
  const bp = areaSub(p, b);
  const d3 = areaDot(ab, bp), d4 = areaDot(ac, bp);
  if (d3 >= 0 && d4 <= d3) return b;
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3);
    return [a[0] + v * ab[0], a[1] + v * ab[1], a[2] + v * ab[2]];
  }
  const cp = areaSub(p, c);
  const d5 = areaDot(ab, cp), d6 = areaDot(ac, cp);
  if (d6 >= 0 && d5 <= d6) return c;
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6);
    return [a[0] + w * ac[0], a[1] + w * ac[1], a[2] + w * ac[2]];
  }
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
    return [b[0] + w * (c[0] - b[0]), b[1] + w * (c[1] - b[1]), b[2] + w * (c[2] - b[2])];
  }
  const den = 1 / (va + vb + vc);
  const v = vb * den, w = vc * den;
  return [a[0] + ab[0] * v + ac[0] * w, a[1] + ab[1] * v + ac[1] * w, a[2] + ab[2] * v + ac[2] * w];
}

// Welded triangle list with unit normals and areas; degenerate ones dropped.
function areaTriangles(geom, grid) {
  const { vid, pts } = areaWeld(geom.positions, grid);
  const tris = [];
  for (const t of geom.triangles) {
    const a = vid[t[0]], b = vid[t[1]], c = vid[t[2]];
    if (a === b || b === c || a === c) continue;
    const pa = areaPt(pts, a), pb = areaPt(pts, b), pc = areaPt(pts, c);
    const cr = areaCross(areaSub(pb, pa), areaSub(pc, pa));
    const len = areaLen(cr);
    if (len < 1e-12) continue;
    tris.push({
      v: [a, b, c],
      n: [cr[0] / len, cr[1] / len, cr[2] / len],
      area: len / 2,
      c: [(pa[0] + pb[0] + pc[0]) / 3, (pa[1] + pb[1] + pc[1]) / 3, (pa[2] + pb[2] + pc[2]) / 3],
    });
  }
  return { pts, tris };
}

// Edges used by exactly one of the given triangles (undirected), as id pairs.
function areaBoundaryEdges(tris, idxList) {
  const count = new Map();
  const key = (a, b) => (a < b ? a + "_" + b : b + "_" + a);
  for (const i of idxList) {
    const [a, b, c] = tris[i].v;
    for (const [p, q] of [[a, b], [b, c], [c, a]]) {
      const k = key(p, q);
      const e = count.get(k);
      if (e) e.n++;
      else count.set(k, { n: 1, p, q });
    }
  }
  const out = [];
  for (const e of count.values()) if (e.n === 1) out.push([e.p, e.q]);
  return out;
}

// Chains boundary edges into closed loops (undirected walk). Open chains
// (torn meshes) are reported, never silently closed.
function areaLoops(edges) {
  const adj = new Map();
  edges.forEach(([a, b], i) => {
    if (!adj.has(a)) adj.set(a, []);
    if (!adj.has(b)) adj.set(b, []);
    adj.get(a).push(i);
    adj.get(b).push(i);
  });
  const used = new Uint8Array(edges.length);
  const loops = [];
  let open = 0;
  for (let s = 0; s < edges.length; s++) {
    if (used[s]) continue;
    used[s] = 1;
    const start = edges[s][0];
    const loop = [start];
    let cur = edges[s][1];
    let closed = false;
    for (let guard = 0; guard <= edges.length; guard++) {
      if (cur === start) { closed = true; break; }
      loop.push(cur);
      const next = (adj.get(cur) || []).find((i) => !used[i]);
      if (next === undefined) break;
      used[next] = 1;
      cur = edges[next][0] === cur ? edges[next][1] : edges[next][0];
    }
    if (closed && loop.length >= 3) loops.push(loop);
    else open++;
  }
  return { loops, open };
}

// In-plane frame: u along the dominant boundary direction (length-weighted,
// folded to 0-90 deg), v = n x u. Rectangular faces get axis-aligned sides,
// which the notch search needs.
function areaFrame(n, pts, edges) {
  let ref = Math.abs(n[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const d = areaDot(ref, n);
  let u0 = [ref[0] - d * n[0], ref[1] - d * n[1], ref[2] - d * n[2]];
  const l0 = areaLen(u0);
  u0 = [u0[0] / l0, u0[1] / l0, u0[2] / l0];
  const v0 = areaCross(n, u0);
  const BINS = 180;
  const hist = new Float64Array(BINS);
  for (const [a, b] of edges) {
    const e = areaSub(areaPt(pts, b), areaPt(pts, a));
    const x = areaDot(e, u0), y = areaDot(e, v0);
    const len = Math.hypot(x, y);
    if (len < 1e-4) continue;
    let ang = (Math.atan2(y, x) * 180) / Math.PI;
    ang = ((ang % 90) + 90) % 90;
    hist[Math.min(BINS - 1, Math.floor(ang / (90 / BINS)))] += len;
  }
  let best = 0, bestV = -1;
  for (let i = 0; i < BINS; i++) {
    const v = hist[(i + BINS - 1) % BINS] + 2 * hist[i] + hist[(i + 1) % BINS];
    if (v > bestV) { bestV = v; best = i; }
  }
  // refine: length-weighted mean of the edges near the peak (a bin centre
  // alone is off by up to 0.25 deg: 4 cm over a 10 m wall, enough to miss
  // the outline sides in the notch search)
  const peak = (best + 0.5) * (90 / BINS);
  let sw = 0, sd = 0;
  for (const [a, b] of edges) {
    const e = areaSub(areaPt(pts, b), areaPt(pts, a));
    const x = areaDot(e, u0), y = areaDot(e, v0);
    const len = Math.hypot(x, y);
    if (len < 1e-4) continue;
    let ang = (Math.atan2(y, x) * 180) / Math.PI;
    ang = ((ang % 90) + 90) % 90;
    let dd = ang - peak;
    if (dd > 45) dd -= 90; else if (dd < -45) dd += 90;
    if (Math.abs(dd) > 1) continue;
    sw += len;
    sd += dd * len;
  }
  const th = ((sw ? peak + sd / sw : peak) * Math.PI) / 180;
  const u = [
    u0[0] * Math.cos(th) + v0[0] * Math.sin(th),
    u0[1] * Math.cos(th) + v0[1] * Math.sin(th),
    u0[2] * Math.cos(th) + v0[2] * Math.sin(th),
  ];
  return { u, v: areaCross(n, u), n };
}

function areaShoelace(p2) {
  let s = 0;
  for (let i = 0; i < p2.length; i++) {
    const a = p2[i], b = p2[(i + 1) % p2.length];
    s += a[0] * b[1] - b[0] * a[1];
  }
  return s / 2;
}

// Notches: indentations of the outer loop that start and end on the same
// straight side of its bounding rectangle (a door cut into a wall's bottom
// edge). Outer loop must be counter-clockwise. A detour away from a side
// that comes back to it encloses either the body (positive area) or an
// indentation (negative area): only the negative ones are openings.
function areaNotches(p2, tol, minArea) {
  let umin = Infinity, umax = -Infinity, vmin = Infinity, vmax = -Infinity;
  for (const [x, y] of p2) {
    if (x < umin) umin = x; if (x > umax) umax = x;
    if (y < vmin) vmin = y; if (y > vmax) vmax = y;
  }
  const sides = [
    (q) => Math.abs(q[1] - vmin) <= tol,
    (q) => Math.abs(q[1] - vmax) <= tol,
    (q) => Math.abs(q[0] - umin) <= tol,
    (q) => Math.abs(q[0] - umax) <= tol,
  ];
  const n = p2.length;
  const out = [];
  for (const onSide of sides) {
    const on = p2.map(onSide);
    const count = on.filter(Boolean).length;
    if (count < 2 || count === n) continue;
    // start right after an off-side vertex so runs are not split by the wrap
    let s0 = on.findIndex((x, i) => x && !on[(i - 1 + n) % n]);
    if (s0 < 0) continue;
    // walk: collect [end of run] -> off vertices -> [start of next run]
    let i = s0;
    for (let steps = 0; steps < n;) {
      while (on[(i + 1) % n] && steps < n) { i = (i + 1) % n; steps++; }
      const a = i;
      const detour = [];
      let j = (a + 1) % n;
      let k = 0;
      while (!on[j] && k < n) { detour.push(j); j = (j + 1) % n; k++; }
      steps += detour.length + 1;
      const b = j;
      if (detour.length) {
        const poly = [p2[a], ...detour.map((x) => p2[x]), p2[b]];
        const sa = areaShoelace(poly);
        if (sa < 0 && -sa >= minArea) out.push({ area: -sa, poly });
      }
      i = b;
      if (b === s0) break;
    }
  }
  return out;
}

// Point-in-triangle in a 2D frame (barycentric, edges inclusive).
function areaIn2DTri(p, a, b, c, eps = 1e-9) {
  const d = (b[1] - c[1]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[1] - c[1]);
  if (Math.abs(d) < 1e-14) return false;
  const l1 = ((b[1] - c[1]) * (p[0] - c[0]) + (c[0] - b[0]) * (p[1] - c[1])) / d;
  const l2 = ((c[1] - a[1]) * (p[0] - c[0]) + (a[0] - c[0]) * (p[1] - c[1])) / d;
  return l1 >= -eps && l2 >= -eps && 1 - l1 - l2 >= -eps;
}

// Net area of the flat face around the pick + its openings.
// geom: { positions:[x,y,z...], triangles:[[i0,i1,i2]...] } in world space.
// -> null, or { area, normal, frame, tris:[{a,b,c}], loops:[[pts]], outerIdx,
//    openings:[{area, poly3:[[x,y,z]...], closed}], resolved, centroid, labelAt }
function areaFaceAt(geom, point, normalHint, o) {
  const { pts, tris } = areaTriangles(geom, o.weldGrid);
  if (!tris.length) return null;
  let hint = normalHint && areaLen(normalHint) > 1e-9 ? normalHint : null;
  if (hint) { const l = areaLen(hint); hint = [hint[0] / l, hint[1] / l, hint[2] / l]; }
  // seed: the triangle under the pick (nearest surface point)
  let seed = -1, seedD = Infinity;
  for (let i = 0; i < tris.length; i++) {
    const t = tris[i];
    if (hint && Math.abs(areaDot(t.n, hint)) < 0.9) continue;
    const [a, b, c] = t.v.map((id) => areaPt(pts, id));
    const q = areaClosestOnTri(point, a, b, c);
    const dd = areaLen(areaSub(point, q));
    if (dd < seedD) { seedD = dd; seed = i; }
  }
  if (seed < 0 || seedD > o.seedTol) return null;
  const n0 = tris[seed].n;
  const d0 = areaDot(n0, areaPt(pts, tris[seed].v[0]));
  // flood fill over shared edges, same orientation, same plane
  const byEdge = new Map();
  const key = (a, b) => (a < b ? a + "_" + b : b + "_" + a);
  tris.forEach((t, i) => {
    const [a, b, c] = t.v;
    for (const [p, q] of [[a, b], [b, c], [c, a]]) {
      const k = key(p, q);
      if (!byEdge.has(k)) byEdge.set(k, []);
      byEdge.get(k).push(i);
    }
  });
  const inRegion = new Uint8Array(tris.length);
  inRegion[seed] = 1;
  const stack = [seed];
  const region = [];
  while (stack.length) {
    const i = stack.pop();
    region.push(i);
    const [a, b, c] = tris[i].v;
    for (const [p, q] of [[a, b], [b, c], [c, a]]) {
      for (const j of byEdge.get(key(p, q)) || []) {
        if (inRegion[j]) continue;
        const t = tris[j];
        if (areaDot(t.n, n0) < o.flatDot) continue;
        if (Math.abs(areaDot(n0, t.c) - d0) > o.planeTol) continue;
        inRegion[j] = 1;
        stack.push(j);
      }
    }
  }
  let area = 0, cx = 0, cy = 0, cz = 0;
  for (const i of region) {
    const t = tris[i];
    area += t.area;
    cx += t.c[0] * t.area; cy += t.c[1] * t.area; cz += t.c[2] * t.area;
  }
  const centroid = [cx / area, cy / area, cz / area];
  const edges = areaBoundaryEdges(tris, region);
  const frame = areaFrame(n0, pts, edges);
  const to2 = (p) => [areaDot(p, frame.u), areaDot(p, frame.v)];
  const { loops, open } = areaLoops(edges);
  const loops2 = loops.map((l) => l.map((id) => to2(areaPt(pts, id))));
  const loopAreas = loops2.map(areaShoelace);
  let outerIdx = -1;
  loopAreas.forEach((a, i) => { if (outerIdx < 0 || Math.abs(a) > Math.abs(loopAreas[outerIdx])) outerIdx = i; });
  // openings: inner loops + notches of the outer loop
  const openings = [];
  let resolved = open === 0 && outerIdx >= 0;
  if (outerIdx >= 0) {
    const from2 = (q) => {
      const base = d0; // plane offset along n0
      return [
        frame.u[0] * q[0] + frame.v[0] * q[1] + n0[0] * base,
        frame.u[1] * q[0] + frame.v[1] * q[1] + n0[1] * base,
        frame.u[2] * q[0] + frame.v[2] * q[1] + n0[2] * base,
      ];
    };
    let holes = 0;
    loops.forEach((l, i) => {
      if (i === outerIdx) return;
      const a = Math.abs(loopAreas[i]);
      holes += a;
      if (a >= o.minOpening) openings.push({ area: a, poly3: l.map((id) => areaPt(pts, id)), closed: true });
    });
    // net = outer - holes when the loops are trustworthy (islands, overlaps or
    // torn meshes break this: then openings are "not resolved")
    const outer = Math.abs(loopAreas[outerIdx]);
    if (Math.abs(outer - holes - area) > Math.max(0.01, area * 0.01)) resolved = false;
    let ring = loops2[outerIdx];
    if (loopAreas[outerIdx] < 0) ring = ring.slice().reverse();
    for (const nt of areaNotches(ring, o.lineTol, o.minOpening))
      openings.push({ area: nt.area, poly3: nt.poly.map(from2), closed: true });
  }
  // label: the area centroid when it lies on the face (L-shapes may not)
  const c2 = to2(centroid);
  let inside = false;
  for (const i of region) {
    const [a, b, c] = tris[i].v.map((id) => to2(areaPt(pts, id)));
    if (areaIn2DTri(c2, a, b, c, 1e-6)) { inside = true; break; }
  }
  return {
    area,
    normal: n0,
    frame,
    tris: region.map((i) => tris[i].v.map((id) => areaPt(pts, id))),
    loops: loops.map((l) => l.map((id) => areaPt(pts, id))),
    outerIdx,
    openings: resolved ? openings.sort((a, b) => b.area - a.area) : [],
    resolved,
    centroid,
    labelAt: inside ? centroid : [point[0], point[1], point[2]],
  };
}

// Floor of a space volume at a plan point: its lowest horizontal triangles.
// -> null, or { area, y, tris, loops, centroid, labelAt }
function areaSpaceFloorAt(geom, point, o) {
  const { pts, tris } = areaTriangles(geom, o.weldGrid);
  if (!tris.length) return null;
  let minY = Infinity;
  for (const t of tris) for (const id of t.v) minY = Math.min(minY, pts[id * 3 + 1]);
  const floor = [];
  tris.forEach((t, i) => {
    if (Math.abs(t.n[1]) < o.floorDot) return;
    if (t.c[1] > minY + o.roomFloorBand) return;
    floor.push(i);
  });
  if (!floor.length) return null;
  const p2 = [point[0], point[2]];
  let hit = false, area = 0, cx = 0, cz = 0;
  for (const i of floor) {
    const t = tris[i];
    const [a, b, c] = t.v.map((id) => [pts[id * 3], pts[id * 3 + 2]]);
    if (!hit && areaIn2DTri(p2, a, b, c, 1e-6)) hit = true;
    const pa = Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1])) / 2;
    area += pa;
    cx += t.c[0] * pa; cz += t.c[2] * pa;
  }
  if (!hit || area <= 0) return null;
  const centroid = [cx / area, minY, cz / area];
  let inside = false;
  for (const i of floor) {
    const [a, b, c] = tris[i].v.map((id) => [pts[id * 3], pts[id * 3 + 2]]);
    if (areaIn2DTri([centroid[0], centroid[2]], a, b, c, 1e-6)) { inside = true; break; }
  }
  const { loops } = areaLoops(areaBoundaryEdges(tris, floor));
  return {
    area,
    y: minY,
    tris: floor.map((i) => tris[i].v.map((id) => areaPt(pts, id))),
    loops: loops.map((l) => l.map((id) => areaPt(pts, id))),
    centroid,
    labelAt: inside ? centroid : [point[0], minY, point[2]],
  };
}

// IFC quantity vs measured area: a unit slip (mm², cm², ft²) explains a
// difference only when it lands within 10 %; otherwise the raw value stays.
function areaUnitFactor(measured, ifcValue) {
  if (!(measured > 0) || !(ifcValue > 0)) return 1;
  let best = 1, bestErr = Math.abs(Math.log(ifcValue / measured));
  for (const f of [1e-6, 1e-4, 0.09290304]) {
    const err = Math.abs(Math.log((ifcValue * f) / measured));
    if (err < bestErr) { bestErr = err; best = f; }
  }
  return best !== 1 && bestErr < Math.log(1.1) ? best : 1;
}
// Outline sides of a closed planar loop (3D points, plane normal n): pieces
// bending less than angleDeg and whose corner lies within devTol of the
// chord between its neighbours merge into one side (triangulation splits a
// wall side into many pieces). Sides shorter than minLen are dropped.
// -> [{ a, b, len, mid, out }], out = unit in-plane direction away from the
// loop's interior (from the loop's turning sense about n).
function areaSides(loop, n, minLen, angleDeg, devTol) {
  let pts = [];
  for (const p of loop) {
    const q = pts[pts.length - 1];
    if (!q || areaLen(areaSub(p, q)) > 1e-6) pts.push(p);
  }
  if (pts.length > 1 && areaLen(areaSub(pts[0], pts[pts.length - 1])) <= 1e-6) pts.pop();
  if (pts.length < 3) return [];
  const cosTol = Math.cos((angleDeg * Math.PI) / 180);
  let changed = true;
  while (changed && pts.length > 3) {
    changed = false;
    for (let i = 0; i < pts.length && pts.length > 3; i++) {
      const a = pts[(i - 1 + pts.length) % pts.length], b = pts[i], c = pts[(i + 1) % pts.length];
      const e1 = areaSub(b, a), e2 = areaSub(c, b), ch = areaSub(c, a);
      const l1 = areaLen(e1), l2 = areaLen(e2), lc = areaLen(ch);
      if (l1 < 1e-9 || l2 < 1e-9 || lc < 1e-9) { pts.splice(i, 1); changed = true; i--; continue; }
      const cos = areaDot(e1, e2) / (l1 * l2);
      const dev = areaLen(areaCross(ch, areaSub(b, a))) / lc; // distance of b from chord a-c
      if (cos >= cosTol && dev <= devTol) { pts.splice(i, 1); changed = true; i--; }
    }
  }
  // turning sense about n: positive = counter-clockwise seen from n
  let turn = 0;
  for (let i = 0; i < pts.length; i++) turn += areaDot(areaCross(pts[i], pts[(i + 1) % pts.length]), n);
  const sign = turn >= 0 ? 1 : -1;
  const out = [];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    const e = areaSub(b, a);
    const len = areaLen(e);
    if (len < minLen) continue;
    const o = areaCross(e, n); // right of the edge = outside for a CCW loop
    const ol = areaLen(o) || 1;
    out.push({
      a, b, len,
      mid: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2],
      out: [(sign * o[0]) / ol, (sign * o[1]) / ol, (sign * o[2]) / ol],
    });
  }
  return out;
}

// Width x height of an opening along the face frame. Width runs along the
// more horizontal frame axis (walls: along the wall, height up). Exact for
// rectangles, the bounding size for any other shape.
function areaOpeningSize(poly3, frame) {
  let { u, v } = frame;
  if (Math.abs(u[1]) > Math.abs(v[1])) { const t = u; u = v; v = t; }
  let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
  for (const p of poly3) {
    const a = areaDot(p, u), b = areaDot(p, v);
    if (a < u0) u0 = a; if (a > u1) u1 = a;
    if (b < v0) v0 = b; if (b > v1) v1 = b;
  }
  const c = [(u0 + u1) / 2, (v0 + v1) / 2];
  return { w: u1 - u0, h: v1 - v0, center2: c, u, v };
}

// Largest loop by area (seen along n): the outer outline of a room floor.
function areaOuterLoop(loops, n) {
  let best = null, bestA = -1;
  for (const l of loops) {
    let s = [0, 0, 0];
    for (let i = 0; i < l.length; i++) {
      const c = areaCross(l[i], l[(i + 1) % l.length]);
      s = [s[0] + c[0], s[1] + c[1], s[2] + c[2]];
    }
    const a = Math.abs(areaDot(s, n)) / 2;
    if (a > bestA) { bestA = a; best = l; }
  }
  return best;
}
// ---- AREA-PURE-END ----

// geometry of one element of ANY model (the room may live in another model)
function areaFetchGeometry(model, expressID) {
  return fetchElementGeometry(expressID, model);
}

// First IFC area quantity found on the element, by key priority.
async function areaIfcQuantity(model, expressID, keys) {
  try {
    const props = await collectFragmentElementProperties(model, expressID);
    const qtos = props?.qtosByName || {};
    for (const k of keys) {
      for (const set of Object.values(qtos)) {
        const raw = set?.[k];
        const v = typeof raw === "number" ? raw : parseFloat(String(raw ?? "").replace(",", "."));
        if (Number.isFinite(v) && v > 0) return { key: k, value: v };
      }
    }
  } catch (err) {
    console.warn("[Area] quantity read failed:", err);
  }
  return null;
}

// Name of a space: Name (number) + LongName (room name).
async function areaSpaceName(model, expressID) {
  try {
    const [item] = await model.getItemsData([expressID], { attributesDefault: true });
    const parts = [readAttr(item, "Name"), readAttr(item, "LongName")]
      .map((s) => (s == null ? "" : String(s).trim()))
      .filter(Boolean);
    return [...new Set(parts)].join(" ") || `#${expressID}`;
  } catch {
    return `#${expressID}`;
  }
}

// Candidate spaces under a floor pick, nearest floor first; confirmed by
// their real floor triangles. -> { rec, id, floor } or null
async function areaFindRoom(point) {
  const cands = [];
  for (const [, rec] of state.models.size ? state.models : new Map([["", { model: state.currentModel, root: state.modelRoot }]])) {
    const model = rec?.model;
    if (!model || rec.visible === false || typeof model.getBoxes !== "function") continue;
    let ids = [];
    try { ids = await classIdsFromScan(model, "IFCSPACE"); } catch { ids = []; }
    if (!ids.length) continue;
    let boxes = null;
    try { boxes = await model.getBoxes(ids); } catch { boxes = null; }
    if (!Array.isArray(boxes) || boxes.length !== ids.length) continue; // order unknown: skip
    ids.forEach((id, i) => {
      const r = boxes[i];
      if (!r) return;
      const b = r.isBox3
        ? r.clone()
        : new THREE.Box3(new THREE.Vector3().copy(r.min), new THREE.Vector3().copy(r.max));
      if (b.isEmpty()) return;
      const sb = toSceneBox(b, rec.root);
      const tol = 0.02;
      if (point.x < sb.min.x - tol || point.x > sb.max.x + tol) return;
      if (point.z < sb.min.z - tol || point.z > sb.max.z + tol) return;
      if (point.y < sb.min.y - AREA.roomAbove || point.y > sb.min.y + AREA.roomBelow) return;
      const plan = (sb.max.x - sb.min.x) * (sb.max.z - sb.min.z);
      cands.push({ rec, model, id, dy: Math.abs(sb.min.y - point.y), plan });
    });
  }
  cands.sort((a, b) => a.dy - b.dy || a.plan - b.plan);
  for (const c of cands.slice(0, AREA.roomMaxTests)) {
    const geom = await areaFetchGeometry(c.model, c.id);
    if (!geom?.triangles?.length) continue;
    const floor = areaSpaceFloorAt(geom, [point.x, point.y, point.z], AREA);
    if (floor) return { ...c, floor };
  }
  return null;
}

function formatArea(value) {
  const p = Math.max(0, Math.min(6, state.measurePrecision | 0));
  return `${value.toFixed(p)} m²`;
}

// Screen label for an area; re-rendered in place on precision changes.
function addAreaLabel(position, render, color, warn = false, opts = {}) {
  const element = document.createElement("div");
  element.className = "dimension-label";
  element.style.whiteSpace = "pre";
  element.style.textAlign = "center";
  element.style.borderLeft = `3px solid #${color.toString(16).padStart(6, "0")}`;
  if (warn) element.style.boxShadow = "inset 0 0 0 1px #dc2626";
  const entry = {
    element,
    position: position.clone(),
    render: () => { element.textContent = render(); },
    span: opts.span || null, // [Vector3, Vector3]: hide while shorter than minPx on screen
    minPx: opts.minPx || 0,
  };
  entry.render();
  dimensionLabels?.appendChild(element);
  state.measureLabels.push(entry);
  return entry;
}

// translucent fill + outline of a measured region, lifted off the surface
function drawAreaRegion(tris3, loops3, normal, color) {
  const lift = new THREE.Vector3(normal[0], normal[1], normal[2]).multiplyScalar(AREA.lift);
  const flat = [];
  for (const tri of tris3) for (const p of tri) flat.push(p[0] + lift.x, p[1] + lift.y, p[2] + lift.z);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(flat, 3));
  const mesh = new THREE.Mesh(
    geometry,
    new THREE.MeshBasicMaterial({
      color,
      transparent: true,
      opacity: AREA.fillOpacity,
      side: THREE.DoubleSide,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    }),
  );
  mesh.renderOrder = 9990;
  measureGroup.add(mesh);
  for (const loop of loops3) drawAreaLoop(loop, lift, color);
}

// One length label per outline side (merged, >= AREA.sideMin), outside the
// outline, hidden while the side is under AREA.sideMinPx on screen.
function addAreaSideLabels(loop3, normal, lift, color) {
  if (!loop3?.length) return;
  for (const sd of areaSides(loop3, normal, AREA.sideMin, AREA.sideAngle, AREA.lineTol)) {
    const at = new THREE.Vector3(...sd.mid).addScaledVector(new THREE.Vector3(...sd.out), AREA.sideOffset).add(lift);
    const span = [new THREE.Vector3(...sd.a).add(lift), new THREE.Vector3(...sd.b).add(lift)];
    addAreaLabel(at, () => formatMeasureDistance(sd.len), color, false, { span, minPx: AREA.sideMinPx });
  }
}

function formatOpeningSize(w, h) {
  const p = Math.max(0, Math.min(6, state.measurePrecision | 0));
  return `${w.toFixed(p)} × ${h.toFixed(p)} m`;
}

function drawAreaLoop(loop3, lift, color) {
  if (!loop3?.length) return;
  const pts = loop3.map((p) => new THREE.Vector3(p[0], p[1], p[2]).add(lift));
  pts.push(pts[0].clone());
  addMeasureLine(pts, color);
}

// IFC comparison text; null when the element carries no such quantity
function areaIfcText(measured, ifc) {
  if (!ifc) return null;
  const f = areaUnitFactor(measured, ifc.value);
  const v = ifc.value * f;
  const pct = (Math.abs(v - measured) / measured) * 100;
  const warn = pct > AREA.diffWarn * 100;
  const unit = f !== 1 ? " " + uiText("vwAreaUnitConverted", "(unit converted)") : "";
  return {
    warn,
    text: () =>
      warn
        ? uiText("vwAreaIfcDiff", "IFC {key} {v}, differs by {pct}%", { key: ifc.key, v: formatArea(v), pct: pct.toFixed(1) }) + unit
        : uiText("vwAreaIfc", "IFC {key} {v}", { key: ifc.key, v: formatArea(v) }) + unit,
  };
}

/**
 * Area tool: room area from a floor click, net face area otherwise.
 */
async function computeArea(expressID, point, normal /*, hit*/) {
  if (areaBusy) return;
  areaBusy = true;
  const token = ++areaToken;
  const pickedModel = state.currentModel;
  try {
    clearMeasurements();
    if (!point?.isVector3) {
      setViewerStatus(uiText("vwAutoDimensionBadPick", "Auto Dimension: bad pick."));
      return;
    }
    setViewerStatus(uiText("vwAreaComputing", "Area: measuring…"));
    const n = normal?.isVector3 && normal.lengthSq() > 1e-12 ? normal.clone().normalize() : null;
    const camY = world?.camera?.three?.position?.y ?? Infinity;
    const floorPick = !!n && Math.abs(n.y) >= AREA.floorDot && camY > point.y;

    // 1. floor: the room it belongs to
    if (floorPick) {
      const room = await areaFindRoom(point);
      if (token !== areaToken) return;
      if (room) {
        const [name, ifc] = await Promise.all([
          areaSpaceName(room.model, room.id),
          areaIfcQuantity(room.model, room.id, ["NetFloorArea"]),
        ]);
        if (token !== areaToken) return;
        const f = room.floor;
        drawAreaRegion(f.tris, f.loops, [0, 1, 0], AREA.colorRoom);
        addAreaSideLabels(areaOuterLoop(f.loops, [0, 1, 0]), [0, 1, 0],
          new THREE.Vector3(0, AREA.lift, 0), AREA.colorRoom);
        const cmp = areaIfcText(f.area, ifc);
        addAreaLabel(
          new THREE.Vector3(f.labelAt[0], f.labelAt[1] + AREA.lift, f.labelAt[2]),
          () => name + "\n" + uiText("vwAreaNet", "Net Area {a}", { a: formatArea(f.area) }),
          AREA.colorRoom,
          !!cmp?.warn,
        );
        updateMeasureLabels();
        setViewerStatus(
          uiText("vwAreaStatus", "Area: {text}", {
            text: name + " · " + uiText("vwAreaNet", "Net Area {a}", { a: formatArea(f.area) }),
          }) + (cmp ? " · " + cmp.text() : ""),
        );
        return;
      }
    }

    // 2. any face (or a floor without a room): connected flat face, net
    const geom = await fetchElementGeometry(expressID, pickedModel);
    if (token !== areaToken) return;
    if (!geom?.triangles?.length) {
      setViewerStatus(uiText("vwAreaNoGeometry", "Area: no geometry for #{id}.", { id: expressID }));
      return;
    }
    const face = areaFaceAt(geom, [point.x, point.y, point.z], n ? [n.x, n.y, n.z] : null, AREA);
    if (!face) {
      setViewerStatus(uiText("vwAreaNoFace", "Area: no flat face at the pick."));
      return;
    }
    const ifc = await areaIfcQuantity(pickedModel, expressID, ["NetSideArea", "NetArea"]);
    if (token !== areaToken) return;
    drawAreaRegion(face.tris, face.loops, face.normal, AREA.colorFace);
    const lift = new THREE.Vector3(...face.normal).multiplyScalar(AREA.lift * 2);
    if (face.outerIdx >= 0) addAreaSideLabels(face.loops[face.outerIdx], face.normal, lift, AREA.colorFace);
    for (const op of face.openings) {
      drawAreaLoop(op.poly3, lift, AREA.colorOpening);
      // one width x height label per opening, at the centre of its extent
      const sz = areaOpeningSize(op.poly3, face.frame);
      const d0 = face.normal[0] * op.poly3[0][0] + face.normal[1] * op.poly3[0][1] + face.normal[2] * op.poly3[0][2];
      const at = new THREE.Vector3(...sz.u).multiplyScalar(sz.center2[0])
        .addScaledVector(new THREE.Vector3(...sz.v), sz.center2[1])
        .addScaledVector(new THREE.Vector3(...face.normal), d0)
        .add(lift);
      addAreaLabel(at, () => formatOpeningSize(sz.w, sz.h), AREA.colorOpening);
    }
    const cmp = areaIfcText(face.area, ifc);
    // Label: Net / Openings / Gross. Openings and Gross only when there
    // are openings (gross = net + openings). The IFC comparison lives in the
    // status bar; a difference above AREA.diffWarn outlines the label red.
    const openArea = face.openings.reduce((s, o) => s + o.area, 0);
    const labelText = () => {
      const lines = [];
      if (floorPick) lines.push(uiText("vwAreaSlabFace", "Slab face (no room)"));
      lines.push(uiText("vwAreaNet", "Net Area {a}", { a: formatArea(face.area) }));
      if (face.openings.length) {
        lines.push(uiText("vwAreaOpeningsLine", "Openings ({n}) {a}", { n: face.openings.length, a: formatArea(openArea) }));
        lines.push(uiText("vwAreaGross", "Gross Area {a}", { a: formatArea(face.area + openArea) }));
      }
      return lines.join("\n");
    };
    addAreaLabel(new THREE.Vector3(...face.labelAt).add(lift), labelText, AREA.colorFace, !!cmp?.warn);
    updateMeasureLabels();
    setViewerStatus(
      uiText("vwAreaStatus", "Area: {text}", { text: labelText().replace(/\n/g, " · ") }) +
      (face.resolved ? "" : " · " + uiText("vwAreaOpeningsUnresolved", "openings not resolved")) +
      (cmp ? " · " + cmp.text() : ""),
    );
  } catch (err) {
    console.error("[Area] error:", err);
    setViewerStatus(uiText("vwAreaFailed", "Area: failed (see console)."));
  } finally {
    areaBusy = false;
  }
}

// ============================================================
// AUTO DIMENSION — face-edge approach.
// On a face click we (1) fetch the element's mesh in world space via
// model.getItemsGeometry, (2) find the boundary edges of the picked face
// (outer outline + every opening), (3) intersect a horizontal and a vertical
// scan line on the face plane against those edges, and (4) draw a labeled
// segment between each consecutive crossing — so a wall with five windows
// yields eleven horizontal segments without any volume raycasting. We also
// draw a face-aligned overall bbox offset from the element (width / height /
// depth, all in the picked face's frame, so rotated walls and tilted roofs
// come out correct).
// ============================================================
const FACE_DIM = {
  colorHorizontal: 0xff8800,
  colorVertical: 0x00aacc,
  colorOverall: 0x111827,
  offset: 0.05, // m — distance to push overall dim lines out
  tick: 0.1, // m — tick size for scan crossings
  bigTick: 0.12, // m — tick size for overall dim ends
  normalDotMin: 0.95, // triangles whose normal is within ~18° of the
  // picked normal count as on the same face
  planeTol: 0.02, // m — triangle centroid distance from picked plane
  dedupTol: 0.005, // m — coincident-crossing dedup
};
let autoDimBusy = false;

/**
 * Computes and draws automatic dimensions from a picked face and selected element geometry.
 */
async function computeAutoDimensions(expressID, point, normal /*, hit*/) {
  if (autoDimBusy) return;
  autoDimBusy = true;
  try {
    clearMeasurements();
    setViewerStatus(uiText("vwAutoDimensionComputing", "Auto Dimension: computing #{id}…", { id: expressID }));

    if (!point?.isVector3) {
      setViewerStatus(uiText("vwAutoDimensionBadPick", "Auto Dimension: bad pick."));
      return;
    }
    const axes = getFaceScanAxes(normal);
    if (!axes) {
      setViewerStatus(uiText("vwAutoDimensionBadFace", "Auto Dimension: bad face normal."));
      return;
    }

    const geom = await fetchElementGeometry(expressID);
    if (!geom || geom.triangles.length === 0) {
      setViewerStatus(uiText("vwAutoDimensionNoGeometry", "Auto Dimension: no geometry for #{id}.", { id: expressID }));
      return;
    }

    // Boundary edges of the picked face — every window/door rim, plus the
    // outer wall outline. These are the only edges a scan line should hit.
    const faceEdges = extractFaceBoundaryEdges(geom, point, axes.faceNormal);

    // Floors, ceilings, roofs seen from above: the frame came from the
    // world axes. Turn it (about the face normal) to the face's own edges,
    // so the dimensions run along / across the slab, not along world X / Z.
    alignFaceAxesToEdges(axes, faceEdges);

    // Face-aligned overall bbox (width × height × depth in the face frame).
    const obb = projectedBoundingBox(geom.positions, point, axes);
    drawFaceAlignedOverall(obb, point, axes);

    // Click point projected into the face's 2D (u,v) frame — origin of the
    // scan lines.
    const clickUV = new THREE.Vector2(0, 0);

    // Two scan lines on the face plane: one along ±u, one along ±v.
    drawFaceScanLine(
      faceEdges,
      clickUV,
      "horizontal",
      point,
      axes,
      FACE_DIM.colorHorizontal,
    );
    drawFaceScanLine(
      faceEdges,
      clickUV,
      "vertical",
      point,
      axes,
      FACE_DIM.colorVertical,
    );

    updateMeasureLabels();
    updateGizmoScales();
    setViewerStatus(uiText("vwAutoDimension", "Auto Dimension: #{id}.", { id: expressID }));
  } catch (err) {
    console.error("[AutoDim] error:", err);
    setViewerStatus(uiText("vwAutoDimensionFailedSee", "Auto Dimension: failed (see console)."));
  } finally {
    autoDimBusy = false;

  }
}

// Derive the face-plane frame from the picked normal: hAxis (in-plane
// horizontal), vAxis (in-plane vertical), faceNormal (out of face).
/**
 * Builds a stable face-local coordinate frame from the picked face normal.
 */
function getFaceScanAxes(normal) {
  const n = normal?.isVector3 ? normal.clone() : new THREE.Vector3(0, 1, 0);
  if (n.lengthSq() < 1e-8) n.set(0, 1, 0);
  n.normalize();
  let up = new THREE.Vector3(0, 1, 0);
  if (Math.abs(n.dot(up)) > 0.95) up.set(0, 0, 1);
  const vAxis = up.clone().addScaledVector(n, -up.dot(n));
  if (vAxis.lengthSq() < 1e-8) return null;
  vAxis.normalize();
  const hAxis = new THREE.Vector3().crossVectors(vAxis, n).normalize();
  return { hAxis, vAxis, faceNormal: n };
}

// Near-horizontal faces have no natural "up" in their plane: getFaceScanAxes
// falls back to world Z, so on a rotated building the scan lines cross the
// slab at an angle. Here the frame is turned about the face normal to the
// dominant direction of the face's own boundary edges (outline + openings):
// every edge votes with its length, directions folded to 0-90 deg (edges
// and their perpendiculars agree), smallest turn chosen. Vertical faces
// (walls) keep their true vertical and are left untouched.
function alignFaceAxesToEdges(axes, faceEdges) {
  if (!axes || !faceEdges?.length) return axes;
  if (Math.abs(axes.faceNormal.y) < 0.95) return axes; // walls / steep faces
  const BINS = 180; // 0.5 deg
  const hist = new Float64Array(BINS);
  const votes = [];
  const d = new THREE.Vector3();
  for (const [a, b] of faceEdges) {
    d.subVectors(b, a);
    const x = d.dot(axes.hAxis), y = d.dot(axes.vAxis);
    const len = Math.hypot(x, y);
    if (len < 0.01) continue;
    let ang = (Math.atan2(y, x) * 180) / Math.PI;
    ang = ((ang % 90) + 90) % 90;
    hist[Math.min(BINS - 1, Math.floor(ang / (90 / BINS)))] += len;
    votes.push(ang, len);
  }
  if (!votes.length) return axes;
  let best = 0, bestV = -1;
  for (let i = 0; i < BINS; i++) {
    const v = hist[(i + BINS - 1) % BINS] + hist[i] * 2 + hist[(i + 1) % BINS];
    if (v > bestV) { bestV = v; best = i; }
  }
  const peak = (best + 0.5) * (90 / BINS);
  let sw = 0, sd = 0;
  for (let k = 0; k < votes.length; k += 2) {
    let dd = votes[k] - peak;
    if (dd > 45) dd -= 90; else if (dd < -45) dd += 90;
    if (Math.abs(dd) > 1) continue;
    sw += votes[k + 1];
    sd += dd * votes[k + 1];
  }
  let theta = sw ? peak + sd / sw : peak;
  if (theta > 45) theta -= 90; // smallest turn: -45..45
  if (Math.abs(theta) < 0.05) return axes;
  const r = (theta * Math.PI) / 180, c = Math.cos(r), s = Math.sin(r);
  const h = axes.hAxis.clone(), v = axes.vAxis.clone();
  axes.hAxis.copy(h).multiplyScalar(c).addScaledVector(v, s).normalize();
  axes.vAxis.copy(v).multiplyScalar(c).addScaledVector(h, -s).normalize();
  return axes;
}

// Fetch the picked element's mesh from model.getItemsGeometry, transform every
// vertex into world space (model.matrixWorld × per-sample transform), and
// return a single flat position array + triangle index list. Walks the
// response shape (`[[{positions, indices, transform}, …]]`) so a multi-sample
// element accumulates into one continuous geometry.
/**
 * Fetches selected element geometry and bakes all vertices into world space.
 */
async function fetchElementGeometry(expressID, model = state.currentModel) {
  if (
    !model ||
    expressID == null ||
    typeof model.getItemsGeometry !== "function"
  )
    return null;

  let data;
  try {
    data = await model.getItemsGeometry([expressID]);
  } catch (err) {
    console.warn("[AutoDim] getItemsGeometry failed:", err);
    return null;
  }
  if (!data) return null;

  // Collect every record carrying `positions` (handles nested arrays / objects).
  const records = [];
  (function visit(x, depth = 0) {
    if (!x || depth > 6 || typeof x !== "object") return;
    if (x.positions) records.push(x);
    if (Array.isArray(x)) {
      for (const c of x) visit(c, depth + 1);
      return;
    }
    for (const v of Object.values(x))
      if (v && typeof v === "object") visit(v, depth + 1);
  })(data);
  if (records.length === 0) return null;

  // Model world transform (TOE applies a base CRS / project offset here).
  const modelMx = new THREE.Matrix4();
  if (model.object?.matrixWorld) {
    model.object.updateMatrixWorld(true);
    modelMx.copy(model.object.matrixWorld);
  }

  const allPositions = []; // flat [x,y,z,…] world-space
  const allTriangles = []; // [[i0,i1,i2], …] indices into allPositions/3

  const v = new THREE.Vector3();
  const sampleMx = new THREE.Matrix4();
  const worldMx = new THREE.Matrix4();

  for (const r of records) {
    const posArr =
      r.positions instanceof Float32Array
        ? r.positions
        : new Float32Array(r.positions);
    const rawIdx = r.indices;
    const indices = rawIdx
      ? rawIdx instanceof Uint32Array || rawIdx instanceof Uint16Array
        ? rawIdx
        : new Uint32Array(rawIdx)
      : null;

    // Build the world matrix for this sample.
    sampleMx.identity();
    const xf = r.transform || r.matrix;
    if (xf) {
      if (xf.elements && xf.elements.length === 16) sampleMx.copy(xf);
      else if (xf.length === 16) sampleMx.fromArray(Array.from(xf));
    }
    worldMx.multiplyMatrices(modelMx, sampleMx);

    const baseVertex = allPositions.length / 3;
    for (let i = 0; i < posArr.length; i += 3) {
      v.set(posArr[i], posArr[i + 1], posArr[i + 2]).applyMatrix4(worldMx);
      allPositions.push(v.x, v.y, v.z);
    }

    if (indices) {
      for (let i = 0; i < indices.length; i += 3) {
        allTriangles.push([
          indices[i] + baseVertex,
          indices[i + 1] + baseVertex,
          indices[i + 2] + baseVertex,
        ]);
      }
    } else {
      const vertCount = posArr.length / 3;
      for (let i = 0; i + 2 < vertCount; i += 3) {
        allTriangles.push([
          baseVertex + i,
          baseVertex + i + 1,
          baseVertex + i + 2,
        ]);
      }
    }
  }

  return { positions: allPositions, triangles: allTriangles };
}

// Boundary edges of the picked face: select triangles that lie on the picked
// plane with a matching normal, count each of their edges, keep the ones used
// by exactly one such triangle. Coplanar-triangulation edges (shared by two
// face triangles) are dropped — internal tessellation must not become a
// crossing. Mesh boundary edges (outer face outline + each opening rim) are
// what remain.
/**
 * Finds boundary edges belonging to the clicked face while ignoring triangulation seams.
 */
function extractFaceBoundaryEdges(geom, planeOrigin, faceNormal) {
  const { positions, triangles } = geom;
  const v0 = new THREE.Vector3(),
    v1 = new THREE.Vector3(),
    v2 = new THREE.Vector3();
  const e1 = new THREE.Vector3(),
    e2 = new THREE.Vector3(),
    nrm = new THREE.Vector3();
  const centroid = new THREE.Vector3(),
    toCentroid = new THREE.Vector3();

  const faceTris = [];
  for (const tri of triangles) {
    const [i0, i1, i2] = tri;
    v0.set(positions[i0 * 3], positions[i0 * 3 + 1], positions[i0 * 3 + 2]);
    v1.set(positions[i1 * 3], positions[i1 * 3 + 1], positions[i1 * 3 + 2]);
    v2.set(positions[i2 * 3], positions[i2 * 3 + 1], positions[i2 * 3 + 2]);
    e1.subVectors(v1, v0);
    e2.subVectors(v2, v0);
    nrm.crossVectors(e1, e2);
    if (nrm.lengthSq() < 1e-14) continue; // degenerate
    nrm.normalize();

    if (Math.abs(nrm.dot(faceNormal)) < FACE_DIM.normalDotMin) continue;

    centroid
      .copy(v0)
      .add(v1)
      .add(v2)
      .multiplyScalar(1 / 3);
    toCentroid.subVectors(centroid, planeOrigin);
    if (Math.abs(toCentroid.dot(faceNormal)) > FACE_DIM.planeTol) continue;

    faceTris.push(tri);
  }

  // Count edges over the picked-face triangles.
  const edgeCount = new Map();
  const ek = (a, b) => (a < b ? `${a}_${b}` : `${b}_${a}`);
  for (const [i0, i1, i2] of faceTris) {
    edgeCount.set(ek(i0, i1), (edgeCount.get(ek(i0, i1)) || 0) + 1);
    edgeCount.set(ek(i1, i2), (edgeCount.get(ek(i1, i2)) || 0) + 1);
    edgeCount.set(ek(i2, i0), (edgeCount.get(ek(i2, i0)) || 0) + 1);
  }

  // Boundary = used by exactly one face triangle. Materialise once per pair.
  const seen = new Set();
  const boundary = [];
  const addIfBoundary = (a, b) => {
    const k = ek(a, b);
    if (edgeCount.get(k) !== 1 || seen.has(k)) return;
    seen.add(k);
    boundary.push([
      new THREE.Vector3(
        positions[a * 3],
        positions[a * 3 + 1],
        positions[a * 3 + 2],
      ),
      new THREE.Vector3(
        positions[b * 3],
        positions[b * 3 + 1],
        positions[b * 3 + 2],
      ),
    ]);
  };
  for (const [i0, i1, i2] of faceTris) {
    addIfBoundary(i0, i1);
    addIfBoundary(i1, i2);
    addIfBoundary(i2, i0);
  }
  return boundary;
}

// Project a world point onto the face's 2D (u, v) coords, with origin at the
// pick point. `u` runs along hAxis, `v` along vAxis.
/**
 * Projects a world-space point into the picked face coordinate system.
 */
function projectToFaceUV(p, faceOrigin, axes) {
  const d = p.clone().sub(faceOrigin);
  return new THREE.Vector2(d.dot(axes.hAxis), d.dot(axes.vAxis));
}

// Reverse of projectToFaceUV — turn a (u, v) back into world space at the
// face plane (i.e. no normal component).
/**

 * Converts picked-face coordinates back into world-space points.
 */
function unprojectFromFaceUV(uv, faceOrigin, axes) {
  return faceOrigin
    .clone()
    .addScaledVector(axes.hAxis, uv.x)
    .addScaledVector(axes.vAxis, uv.y);
}

// 1D ordered set of scan-line crossings. For a horizontal scan we sweep along
// u at constant v=clickUV.y, recording the u where each face edge crosses.
// For vertical we swap the roles.
/**
 * Finds ordered edge crossings along a horizontal or vertical scan line on the picked face.
 */
function scanLineCrossings(edgesWorld, clickUV, axisLabel, faceOrigin, axes) {
  const out = [];
  const a2 = new THREE.Vector2(),
    b2 = new THREE.Vector2();
  const isH = axisLabel === "horizontal";
  const target = isH ? clickUV.y : clickUV.x;

  for (const [aw, bw] of edgesWorld) {
    const aUV = projectToFaceUV(aw, faceOrigin, axes);
    const bUV = projectToFaceUV(bw, faceOrigin, axes);
    a2.copy(aUV);
    b2.copy(bUV);
    const aOrth = isH ? a2.y : a2.x;
    const bOrth = isH ? b2.y : b2.x;
    if (Math.abs(aOrth - bOrth) < 1e-9) continue; // edge parallel to scan line
    const t = (target - aOrth) / (bOrth - aOrth);
    if (t < -1e-6 || t > 1 + 1e-6) continue; // crossing not on this edge
    const along = isH ? a2.x + t * (b2.x - a2.x) : a2.y + t * (b2.y - a2.y);
    out.push(along);
  }
  out.sort((p, q) => p - q);

  // De-dupe near-coincident crossings (two face triangles meeting at a vertex
  // shared by two boundary edges).
  const dedup = [];
  for (const x of out) {
    if (!dedup.length || x - dedup[dedup.length - 1] > FACE_DIM.dedupTol)
      dedup.push(x);
  }
  return dedup;
}

/**
 * Draws dimension segments between consecutive scan-line crossings on the picked face.
 */
function drawFaceScanLine(
  edgesWorld,
  clickUV,
  axisLabel,
  faceOrigin,
  axes,
  color,
) {
  const crossings = scanLineCrossings(
    edgesWorld,
    clickUV,
    axisLabel,
    faceOrigin,
    axes,
  );
  if (crossings.length < 2) return;

  const worldPts = crossings.map((x) =>
    axisLabel === "horizontal"
      ? unprojectFromFaceUV(new THREE.Vector2(x, clickUV.y), faceOrigin, axes)
      : unprojectFromFaceUV(new THREE.Vector2(clickUV.x, x), faceOrigin, axes),
  );

  // Continuous baseline, then a tick at each crossing, then a label per
  // segment so every window/door and every solid in between gets a number.
  addMeasureLine([worldPts[0], worldPts[worldPts.length - 1]], color);
  for (const wp of worldPts)
    addAutoDimTick(wp, axes.faceNormal, color, FACE_DIM.tick);
  for (let i = 0; i < worldPts.length - 1; i++) {
    addAutoDimLabel(worldPts[i], worldPts[i + 1], color);
  }
}

// Project every vertex into the face frame to get a face-aligned bbox
// (width along hAxis, height along vAxis, depth along faceNormal). Origin
// is the pick point so the resulting min/max are relative to it.
/**
 * Computes a face-aligned bounding box for all selected element vertices.
 */
function projectedBoundingBox(positions, faceOrigin, axes) {
  let minU = Infinity,
    maxU = -Infinity;
  let minV = Infinity,
    maxV = -Infinity;
  let minN = Infinity,
    maxN = -Infinity;
  const p = new THREE.Vector3();
  for (let i = 0; i < positions.length; i += 3) {
    p.set(
      positions[i] - faceOrigin.x,
      positions[i + 1] - faceOrigin.y,
      positions[i + 2] - faceOrigin.z,
    );
    const u = p.dot(axes.hAxis),
      v = p.dot(axes.vAxis),
      n = p.dot(axes.faceNormal);
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
    if (n < minN) minN = n;
    if (n > maxN) maxN = n;
  }
  return { minU, maxU, minV, maxV, minN, maxN };
}

// Three face-aligned overall dimensions, each offset out of the element's
// bbox so they don't sit on the geometry: width (along hAxis), height (along
// vAxis), depth (along faceNormal).
/**
 * Draws overall width, height, and depth dimensions around a face-aligned bounding box.
 */
function drawFaceAlignedOverall(obb, faceOrigin, axes) {
  const o = FACE_DIM.offset,
    color = FACE_DIM.colorOverall;
  const corner = (u, v, n) =>
    faceOrigin
      .clone()
      .addScaledVector(axes.hAxis, u)
      .addScaledVector(axes.vAxis, v)
      .addScaledVector(axes.faceNormal, n);

  // Width — along hAxis, parked below the bbox (vAxis−) and behind it (faceNormal−).
  const wA = corner(obb.minU, obb.minV - o, obb.minN - o);
  const wB = corner(obb.maxU, obb.minV - o, obb.minN - o);
  addMeasureLine([wA, wB], color);
  addAutoDimTick(wA, axes.vAxis, color, FACE_DIM.bigTick);
  addAutoDimTick(wB, axes.vAxis, color, FACE_DIM.bigTick);
  addAutoDimLabel(wA, wB, color);

  // Height — along vAxis, parked to the left (hAxis−) and behind (faceNormal−).
  const hA = corner(obb.minU - o, obb.minV, obb.minN - o);
  const hB = corner(obb.minU - o, obb.maxV, obb.minN - o);
  addMeasureLine([hA, hB], color);
  addAutoDimTick(hA, axes.hAxis, color, FACE_DIM.bigTick);
  addAutoDimTick(hB, axes.hAxis, color, FACE_DIM.bigTick);
  addAutoDimLabel(hA, hB, color);

  // Depth — along faceNormal, parked to the left (hAxis−) and below (vAxis−).
  const dA = corner(obb.minU - o, obb.minV - o, obb.minN);
  const dB = corner(obb.minU - o, obb.minV - o, obb.maxN);
  addMeasureLine([dA, dB], color);
  addAutoDimTick(dA, axes.hAxis, color, FACE_DIM.bigTick);
  addAutoDimTick(dB, axes.hAxis, color, FACE_DIM.bigTick);
  addAutoDimLabel(dA, dB, color);
}

/**
 * Draws a small perpendicular tick mark at the end of an automatic dimension segment.
 */
function addAutoDimTick(at, dir, color, size) {
  const pts = [
    at.clone().add(dir.clone().multiplyScalar(size)),
    at.clone().add(dir.clone().multiplyScalar(-size)),
  ];
  addMeasureLine(pts, color);
}

/**
 * Adds a label for an automatic dimension segment.
 */
function addAutoDimLabel(start, end, color, prefix, suffix) {
  const distance = start.distanceTo(end);
  if (distance < 0.001) return;
  const element = document.createElement("div");
  element.className = "dimension-label";
  const text = formatMeasureDistance(distance);
  element.textContent = (prefix ? `${prefix}: ${text}` : text) + (suffix ? ` (${suffix})` : "");
  element.style.borderLeft = `3px solid #${color.toString(16).padStart(6, "0")}`;
  dimensionLabels?.appendChild(element);
  const position = new THREE.Vector3()
    .addVectors(start, end)
    .multiplyScalar(0.5);
  // Keep raw distance + prefix so setMeasurePrecision can re-render in place.
  state.measureLabels.push({ element, position, distance, prefix: prefix || null, suffix: suffix || null });
}

// Returns a fresh, non-indexed BufferGeometry of the element baked into world
// space, or null. Built from the same instance lookup used for selection edges.
/**
 * Builds a non-indexed world-space geometry for the selected express ID.
 */
function getElementWorldGeometry(expressID) {
  const inst = findInstanceByExpressID(expressID);
  if (!inst?.mesh?.geometry) return null;
  const { mesh, instanceID } = inst;
  mesh.updateMatrixWorld();
  const local = new THREE.Matrix4();
  if (mesh.isInstancedMesh && typeof instanceID === "number")
    mesh.getMatrixAt(instanceID, local);
  else local.identity();
  const worldMx = mesh.matrixWorld.clone().multiply(local);

  const geom = mesh.geometry.index
    ? mesh.geometry.toNonIndexed()
    : mesh.geometry.clone();
  geom.applyMatrix4(worldMx);
  geom.computeVertexNormals();
  return geom;
}

/**
 * Extracts an express ID from raycast hit data across several fragment API shapes.
 */
function getExpressIDFromHit(hit, opts = {}) {
  // coordination: localIds are only meaningful within ONE model. A hit on a
  // foreign model is rejected by default (hover paths must not thrash), but
  // explicit picks pass { switchModel: true }: the active model switches to
  // the hit's owner and the id resolves inside it.
  const owner = resolveHitOwnerModel(hit);

  // clash inspection gate — BEFORE any active-model switch. The switch is
  // not free: it rebuilds the tree, refreshes visibility and re-streams
  // fragments tiles with their original materials, dissolving the clash
  // ghosting even when the selection itself gets rejected later.
  if (typeof window.__clsPickGuard === "function" && hit?.localId != null) {
    const ownerModel = owner
      ? state.models.get(owner)?.model || state.currentModel
      : state.currentModel;
    if (!window.__clsPickGuard(ownerModel, Number(hit.localId))) return null;
  }

  if (owner && owner !== state.currentModelId) {
    if (opts.switchModel) setActiveModel(owner);
    else return null;
  }
  if (hit?.localId != null) return hit.localId;

  const obj = hit.object;
  if (!obj) return null;

  const fragment =
    obj.fragment ||
    obj.userData?.fragment ||
    obj.parent?.fragment ||
    obj.parent?.userData?.fragment;

  if (fragment) {
    if (
      typeof fragment.getItemID === "function" &&
      typeof hit.instanceId === "number"
    ) {
      try {
        const id = fragment.getItemID(hit.instanceId);
        if (id !== undefined && id !== null && id !== -1) return id;
      } catch { }
    }
    if (fragment.instanceToItem instanceof Map) {
      const id = fragment.instanceToItem.get(hit.instanceId);
      if (id !== undefined) return id;
    }
    if (fragment.ids instanceof Set && fragment.ids.size === 1) {
      // Single-instance fragment
      return Array.from(fragment.ids)[0];
    }
  }

  if (obj.userData?.expressID != null) return obj.userData.expressID;
  if (obj.userData?.id != null) return obj.userData.id;

  return null;
}

/**
 * Finds the fragment mesh and instance ID that represent a given express ID.
 */
function findInstanceByExpressID(expressID) {
  const root = state.modelRoot;
  if (!root) return null;
  let found = null;

  root.traverse((obj) => {
    if (found) return;
    if (!obj.isInstancedMesh && !obj.isMesh) return;

    const fragment =
      obj.fragment ||
      obj.userData?.fragment ||
      obj.parent?.fragment ||
      obj.parent?.userData?.fragment;
    if (!fragment) return;

    // Try API method first
    if (typeof fragment.getInstance === "function") {
      try {
        const inst = fragment.getInstance(expressID);
        if (inst !== undefined && inst !== null && inst >= 0) {
          found = { mesh: obj, instanceID: inst };
          return;
        }
      } catch { }
    }
    // Map-based reverse lookup
    if (fragment.itemToInstances instanceof Map) {
      const set = fragment.itemToInstances.get(expressID);
      if (set && set.size > 0) {
        found = { mesh: obj, instanceID: Array.from(set)[0] };
        return;
      }
    }
    // Single-instance fragment
    if (fragment.ids instanceof Set && fragment.ids.has(expressID)) {
      found = { mesh: obj, instanceID: 0 };
      return;
    }
  });

  return found;
}

/**
 * Draws a wireframe overlay for a specific mesh instance.
 */
function highlightInstance(mesh, instanceID) {
  clearHighlight();
  if (!mesh || !mesh.geometry) return;

  // Build a wireframe overlay matching the instance's world transform
  mesh.updateMatrixWorld();
  const local = new THREE.Matrix4();
  if (mesh.isInstancedMesh && typeof instanceID === "number") {
    mesh.getMatrixAt(instanceID, local);
  } else {
    local.identity();
  }
  const worldMx = mesh.matrixWorld.clone().multiply(local);

  const mat = new THREE.MeshBasicMaterial({
    color: 0x2563eb,
    wireframe: true,
    depthTest: false,
    transparent: true,
    opacity: 0.95,
  });
  const outline = new THREE.Mesh(mesh.geometry, mat);
  outline.applyMatrix4(worldMx);
  outline.renderOrder = 999;
  outline.userData.__highlight = true;
  scene3.add(outline);
  registerEdgeExclusion(outline);
  state.highlightOutline = outline;
}

/**
 * Removes the current highlight overlay and selection edge overlay.
 */
function clearHighlight() {
  const o = state.highlightOutline;
  if (o) {
    scene3.remove(o);
    if (o.material) o.material.dispose();
    state.highlightOutline = null;
  }
  clearSelectionEdges();
}

// Accent-coloured edge overlay for the selected element(s). Drawn as a separate
// scene object with depthTest off and NO clipping planes, so the selection edges
// render on top and stay visible even where the Clipper has cut the element away.
const SELECTION_EDGE_COLOR = 0x2563eb; // --color-accent
let _selectionEdgeMat = null;
/**
 * Creates or reuses the accent-colored material for selection edge overlays.
 */
function getSelectionEdgeMaterial() {
  if (!_selectionEdgeMat) {
    _selectionEdgeMat = new THREE.LineBasicMaterial({
      color: SELECTION_EDGE_COLOR,
      transparent: true,
      opacity: 1,
      depthTest: false, // always visible, including through clipped geometry
      depthWrite: false,
      toneMapped: false,
    });
  }
  return _selectionEdgeMat;
}

/**
 * Removes and disposes selection edge overlay geometry.
 */
function clearSelectionEdges() {
  const g = state.selectionEdges;
  if (!g) return;
  scene3.remove(g);
  g.traverse((o) => {
    if (o.isLineSegments) o.geometry?.dispose();
  });
  state.selectionEdges = null;
}

/**
 * Builds visible edge outlines for selected express IDs.
 */
function buildSelectionEdges(expressIDs) {
  clearSelectionEdges();
  if (!state.modelRoot || !expressIDs || expressIDs.length === 0) {
    if (world?.renderer?.update) world.renderer.update();
    return;
  }
  const group = new THREE.Group();
  group.name = "selection-edges";
  const mat = getSelectionEdgeMaterial();

  for (const id of expressIDs) {
    const inst = findInstanceByExpressID(id);
    if (!inst?.mesh?.geometry) continue;
    const { mesh, instanceID } = inst;
    mesh.updateMatrixWorld();
    const local = new THREE.Matrix4();
    if (mesh.isInstancedMesh && typeof instanceID === "number") {
      mesh.getMatrixAt(instanceID, local);
    } else {
      local.identity();
    }
    const worldMx = mesh.matrixWorld.clone().multiply(local);
    // 30° threshold = clean structural edges, not every triangle seam.
    const edgesGeom = new THREE.EdgesGeometry(mesh.geometry, 30);
    const lines = new THREE.LineSegments(edgesGeom, mat);
    lines.applyMatrix4(worldMx);
    lines.renderOrder = 1000;
    lines.userData.__selectionEdges = true;
    group.add(lines);
  }

  if (group.children.length) {
    state.selectionEdges = group;
    scene3.add(group);
    registerEdgeExclusion(group);
  }
  if (world?.renderer?.update) world.renderer.update();
}

// ============================================================
// 21. STRUCTURE INSPECTOR — debug helper
// ============================================================
/**
 * Logs fragment API details for a small sample of meshes to help diagnose version differences.
 */
function debugFragmentAPI(root) {
  if (!root) return;
  console.groupCollapsed("[Fragment API discovery]");
  let inspected = 0;
  root.traverse((obj) => {
    if (inspected >= 3) return;
    if (!obj.isInstancedMesh && !obj.isMesh) return;
    const fragment = obj.fragment || obj.userData?.fragment;
    console.log("mesh", {
      name: obj.name,
      isInstancedMesh: !!obj.isInstancedMesh,
      hasFragment: !!fragment,
    });
    if (fragment) {
      console.log(
        "  fragment methods:",
        Object.getOwnPropertyNames(Object.getPrototypeOf(fragment) || {}),
      );
      console.log("  fragment keys:", Object.keys(fragment).slice(0, 20));
    }
    inspected++;
  });
  console.groupEnd();
}

// ============================================================
// 22. DXF EXPORT ENGINE — wizard listener
// ============================================================
// The wizard (dxf-wizard.js) dispatches "dxf-wizard-export" on `document`
// with the full export config in event.detail. This listener wires that
// event to the modular engine under /js/webifc/.
//
// Context is built per-event (not at module load), so we always reference
// the currently loaded model rather than a stale reference.

document.addEventListener("dxf-wizard-export", async (event) => {
  if (!state.currentModel) {
    console.warn("[DXF Export] No model loaded. Aborting");
    setViewerStatus(uiText("vwDxfExportNoModel", "DXF Export: no model loaded"));
    document.dispatchEvent(new CustomEvent("dxf-export-done", { detail: { result: { ok: false } } }));
    return;
  }

  let projector;
  try {
    projector = components.get(OBC.EdgeProjector);
  } catch (err) {
    console.error("[DXF Export] OBC.EdgeProjector unavailable:", err);
    setViewerStatus(uiText("vwDxfExportEdgeprojectorUnavailable", "DXF Export: EdgeProjector unavailable. Check console"));
    document.dispatchEvent(new CustomEvent("dxf-export-done", { detail: { result: { ok: false } } }));
    return;
  }
  projector.init?.({ components });

  let result;
  try {
    setViewerStatus(uiText("vwDxfExportStarting", "DXF Export: starting…"));
    const { runDxfExport } = await import("../js/webifc/dxf-engine.js");
    result = await runDxfExport(event.detail, {
      model: state.currentModel,
      world,
      THREE,
      classifier,
      projector,
      onProgress: (msg) => {
        setViewerStatus(uiText("vwDxfExport", "DXF Export: {msg}", { msg }));
        document.dispatchEvent(new CustomEvent("dxf-export-progress", { detail: { message: msg } }));
      },
      syncVisibility: async () => updateFragments(true),
      restoreVisibility: async () => refreshViewerVisibility(),
    });
    console.log("[DXF Export] result:", result);

    if (result.ok) {
      setViewerStatus(
        uiText("vwDxfExportWroteFile", "DXF Export: wrote {n} file(s) in {s}s", { n: result.filesWritten.length, s: (result.stats.durationMs / 1000).toFixed(1) }),
      );
    } else {
      setViewerStatus(uiText("vwDxfExportFailedSee", "DXF Export failed. See console"));
    }
    if (result.warnings?.length) {
      console.warn("[DXF Export] warnings:", result.warnings);
    }
  } catch (err) {
    console.error("[DXF Export] threw:", err);
    setViewerStatus(uiText("vwDxfExportFailedSee", "DXF Export failed. See console"));
    result = { ok: false, error: err?.message || String(err) };
  }

  document.dispatchEvent(new CustomEvent("dxf-export-done", { detail: { result } }));
});

// ============================================================
// 22b. DXF NORTH PICK — pick a façade face to set orientation
// ============================================================
// Wizard dispatches "dxf-wizard-request-rotation" { mode:"north" }.
// One-shot click → raycast the face → take its horizontal outward normal
// (NO snapping, so façades project exactly perpendicular to it) → reply via
// "dxf-rotation-result" { north:{x,z} }, and orbit the camera perpendicular +
// level to the face as confirmation.

function dxfReplyNorth(north) {
  document.dispatchEvent(new CustomEvent("dxf-rotation-result", {
    detail: { north: north || null, source: north ? "face" : null },
  }));
}

// Orbit so the view dir is the inward horizontal face normal, level (no tilt),
// up = world up. Keeps the current distance so zoom is preserved.
function orientCameraPerpendicular(point, outward) {
  const controls = world?.camera?.controls;
  if (!controls) return;
  const pos = controls.getPosition(new THREE.Vector3());
  const tgt = controls.getTarget(new THREE.Vector3());
  const dist = pos.distanceTo(tgt) || 10;
  controls.setLookAt(
    point.x + outward.x * dist, point.y, point.z + outward.z * dist, // camera (level)
    point.x, point.y, point.z,                                       // target
    true,
  );
}

document.addEventListener("dxf-wizard-request-rotation", (event) => {
  if (event.detail?.mode !== "north") return;

  const canvas = world?.renderer?.three?.domElement;
  if (!canvas) return dxfReplyNorth(null);
  setViewerStatus(uiText("vwPickNorthFacade", "Pick north façade: click a face (Esc to cancel)"));

  const cleanup = () => {
    canvas.removeEventListener("pointerup", onUp, true);
    window.removeEventListener("keydown", onKey, true);
  };
  const onUp = async (e) => {
    if (e.button !== 0) return;
    cleanup();
    try {
      const hit = await raycastPointAtPointer(e);
      const n = hit?.normal;
      const len = n ? Math.hypot(n.x, n.z) : 0;
      if (!hit || len < 1e-6) {
        setViewerStatus(uiText("vwPickNorthNoNormal", "Pick north façade: no usable face normal"));
        return dxfReplyNorth(null);
      }
      // Horizontal outward normal — drop any vertical tilt so the view is level.
      const outward = { x: n.x / len, z: n.z / len };
      dxfReplyNorth(outward);
      orientCameraPerpendicular(hit.point, outward);
      setViewerStatus(uiText("vwNorthSetFromPicked", "North set from picked face"));
    } catch (err) {
      console.warn("[DXF North] pick failed:", err);
      dxfReplyNorth(null);
    }
  };
  const onKey = (e) => {
    if (e.key !== "Escape") return;
    cleanup();
    setViewerStatus(uiText("vwPickNorthCancelled", "Pick north façade: cancelled"));
    dxfReplyNorth(null);
  };
  canvas.addEventListener("pointerup", onUp, true);
  window.addEventListener("keydown", onKey, true);
});

// ============================================================
// 23. DXF DEBUG — expose engine context for console probes
// ============================================================
// Temporary debug helper. Remove (or guard behind a flag) before shipping.
window.__dxfDebug = {
  context: () => ({
    model: state.currentModel,
    world,
    THREE,
    classifier,
    projector: components.get(OBC.EdgeProjector),
  }),
};
// Tablet UI keeps engine operations here; its module owns presentation only.
function finishTabletTool() {
  const wasManual = state.measureMode;
  state.tabletPickEpoch = (state.tabletPickEpoch || 0) + 1;
  state.measureMode = false;
  measureHoverStop();
  exitAutoDimensionMode();
  state.sectionMode = false;
  document.getElementById("v3d-btn-measure")?.removeAttribute("active");
  // Keep completed dimensions; discard only the first unfinished endpoint.
  if (wasManual && state.measurePoints.length === 1) clearMeasurements();
  setActiveSectionToolButton();
  setViewerStatus(state.modelLoaded ? uiText("vwModelLoaded", "Model loaded.") : "");
}
function closeTabletPeers() {
  closeAllViewerMenus();
  closePropertiesPanel();
  closeClassifierPanel();
  closeSettingsPanel();
  window.__leftDock?.closeCurrent?.();
}
function tabletState() {
  const has = (id) => document.getElementById(id)?.hasAttribute("active") || false;
  const active = {
    distance: state.measureMode, auto: state.autoDimensionMode, axis: state.axisMeasureMode,
    area: state.areaMode,
    plane: state.sectionMode || !!state.userSectionPlane,
    horizontal: !!state.horizontalPlane, box: state.clipBoxActive,
    information: has("v3d-btn-properties"), classifier: has("v3d-btn-classifier"),
    settings: has("v3d-btn-settings"),
  };
  active.measure = active.distance || active.auto || active.axis || active.area;
  active.section = active.plane || active.horizontal || active.box;
  let height = null;
  if (state.horizontalPlane) {
    const box = getModelBox();
    if (box && !box.isEmpty() && box.max.y > box.min.y)
      height = Math.max(0, Math.min(100, 100 * (state.horizontalPlane.origin.y - box.min.y) / (box.max.y - box.min.y)));
  }
  return {
    ready: state.modelLoaded && !state.modelLoading, active, height,
    tool: active.distance ? "distance" : active.auto ? "auto" : active.axis ? "axis" : active.area ? "area"
      : state.sectionMode ? "plane" : null,
  };
}
let desktopTabletTabs = null;
tabletUi = initTabletUI({
  actions: {
    getState: tabletState,
    shield: (el) => window.__shieldViewerOverlay(el),
    closePanels: closeTabletPeers,
    finishTool: finishTabletTool,
    prepareMode(next) {
      finishTabletTool();
      closeTabletPeers();
      hideViewerContextMenu();
      if (next) {
        document.getElementById("coo-bcf-dock")?.classList.add("closed");
        document.getElementById("coo-btn-bcf")?.removeAttribute("active");
        viewCubeGizmo?.dispose?.();
        viewCubeGizmo = null;
        desktopTabletTabs = { fc: state.fcTab, settings: _settingsActiveTab };
        setFirstPerson(false);
        state.fcTab = "classifier";
        _settingsActiveTab = "options";
      } else if (desktopTabletTabs) {
        state.fcTab = desktopTabletTabs.fc;
        _settingsActiveTab = desktopTabletTabs.settings;
      }
    },
    modeChanged(enabled) {
      if (enabled) {
        window.__extHideSection?.();
        window.__issuesHideSection?.();
        window.__clsHideSection?.();
        window.__relHideSection?.();
        document.querySelectorAll("#app-sidebar nav .active").forEach(el => el.classList.remove("active"));
        showSection(state.modelLoaded ? "viewer" : "intro");
      }
      applyFcTab();
      renderSettingsPanel();
      window.dispatchEvent(new CustomEvent("viewer-mode-changed", { detail: { tablet: enabled } }));
    },
    async run(id) {
      if (id === "information") {
        finishTabletTool();
        toggleViewerProperties(document.getElementById("v3d-btn-properties"));
        return;
      }
      if (id === "classifier") {
        finishTabletTool();
        state.fcTab = "classifier";
        await toggleClassifierPanel(document.getElementById("v3d-btn-classifier"));
        return;
      }
      if (id === "settings") {
        finishTabletTool();
        _settingsActiveTab = "options";
        toggleSettingsPanel(document.getElementById("v3d-btn-settings"));
        return;
      }
      closeTabletPeers();
      if (id === "fit") { await fitToView(); return; }
      if (id === "resetFilters") { await resetAllFilters(); return; }
      if (id === "resetView") { resetCameraToInitial(true); return; }
      const wasActive = tabletState().active[id];
      finishTabletTool();
      const button = (name) => document.getElementById(name);
      if (id === "distance" && !wasActive) toggleMeasureMode(button("v3d-btn-measure"));
      else if (id === "auto" && !wasActive) toggleAutoDimensionMode(button("v3d-btn-autodim"));
      else if (id === "axis" && !wasActive) toggleAxisMeasureMode(button("v3d-btn-axismeasure"));
      else if (id === "area" && !wasActive) toggleAreaMode(button("v3d-btn-area"));
      else if (id === "plane") {
        if (!wasActive || state.userSectionPlane) toggleSectionPlane(button("v3d-btn-clip"));
      } else if (id === "horizontal") createHorizontalDownSection(button("v3d-btn-section-down"));
      else if (id === "box") toggleClippingBox(button("v3d-btn-clipbox"));
      else if (id === "clearMeasurements") clearMeasurements();
      else if (id === "clearSections") {
        if (state.clipBoxActive) clearClippingBox();
        else clearSectionPlane();
      }
    },
    setSectionHeight(percent) {
      if (!state.horizontalPlane) return;
      const box = getModelBox();
      if (!box || box.isEmpty()) return;
      const point = state.horizontalPlane.origin.clone();
      point.y = box.min.y + (box.max.y - box.min.y) * Math.max(0, Math.min(100, percent)) / 100;
      state.horizontalPlane.setFromNormalAndCoplanarPoint(new THREE.Vector3(0, -1, 0), point);
      refreshSectionClipping();
      updateFragmentsThrottled();
    },
    commitSectionHeight() { rebuildSectionFill(); },
  },
});
