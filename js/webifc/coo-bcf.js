// ============================================================
// coo-bcf.js — Coordination: BCF data core (Issue Management B1)
// ------------------------------------------------------------
// Wraps ThatOpen's OBC.BCFTopics + OBC.Viewpoints and adds what
// the UI layers (right dock, Issue Management section) need:
//
//   - PERSISTENCE: the whole topic set is auto-exported as a
//     standard .bcf blob into IndexedDB, keyed by project, on a
//     debounce after every topic/comment change, and re-imported
//     when the project opens. Round-tripping through the official
//     format means zero custom serialization to maintain.
//   - SNAPSHOTS: canvas capture per topic (dataURL), stored in a
//     side table (BCF snapshot embedding varies per OBC build;
//     the side table guarantees the UI always has an image).
//   - QUERIES: search / status filter / sorting / dashboard
//     counters + cumulative created-vs-closed timeline.
//   - EVENTS: "coo-bcf-changed" fires after any mutation so both
//     UI layers re-render from one source of truth.
//
// Engine access only via window.__cooBcfCtx from main.js.
// UI lives in coo-bcf-panel.js (dock) and coo-bcf-board.js
// (sidebar section) — this file has no DOM except the canvas grab.
// ============================================================

import { attachBcfCde } from "./coo-bcf-cde.js";
import {
  BCF_STATUSES, BCF_TYPES, BCF_DISCIPLINES, BCF_PRIORITIES, BCF_STAGES, createTopicQueries,
} from "./coo-bcf-shared.js";

// value lists live in coo-bcf-shared.js (shared with the hub); re-exported
// here for the dock and older importers
export { BCF_STATUSES, BCF_TYPES, BCF_DISCIPLINES, BCF_PRIORITIES, BCF_STAGES };

export const COO_BUILD = 8; // v8: touchMeta (a reassigned federation shows at once); v7: v7: federation / models per topic (federationOf, modelsOf, setTopicMeta) for the scope filter; v6: running issue number (setNumbers / numberOf), search by number; v5: value lists + search/dashboard from coo-bcf-shared.js (same answers as the hub); v4: project mode (M4)

const AUTHOR_KEY = "coo_bcf_author";
const DB_NAME = "liteaeco-bcf";
const DB_VERSION = 1;
const STORE = "projects"; // key: projectKey -> { bcf: ArrayBuffer, snapshots: {topicGuid: dataURL}, savedAt }

// issue marker fill by status (In Progress and In Review share amber)
export const BCF_MARKER_COLORS = {
  "Active": "#f87171",
  "In Progress": "#fbbf24",
  "In Review": "#fbbf24",
  "Done": "#2dd4bf",
  "Closed": "#94a3b8",
};

// ------------------------------------------------------------
// IndexedDB (same minimal pattern as the frag cache in main.js)
// ------------------------------------------------------------
function openDb() {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE))
        req.result.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
  });
}
async function dbGet(key) {
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    const tx = db.transaction(STORE, "readonly").objectStore(STORE).get(key);
    tx.onsuccess = () => resolve(tx.result || null);
    tx.onerror = () => resolve(null);
  });
}
async function dbDel(key) {
  const db = await openDb();
  if (!db) return;
  return new Promise((res) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).delete(key);
    tx.oncomplete = () => res();
    tx.onerror = () => res();
  });
}
async function dbPut(key, value) {
  const db = await openDb();
  if (!db) return false;
  return new Promise((resolve) => {
    const tx = db.transaction(STORE, "readwrite").objectStore(STORE).put(value, key);
    tx.onsuccess = () => resolve(true);
    tx.onerror = () => resolve(false);
  });
}

// ============================================================
// core
// ============================================================
let core = null;

export function getBcfCore() {
  return core;
}

export function initBcfCore() {
  if (core) return core;
  const ctx = window.__cooBcfCtx;
  if (!ctx?.components || !ctx?.OBC?.BCFTopics) return null;
  const { components, world, OBC } = ctx;

  const bcf = components.get(OBC.BCFTopics);
  const viewpoints = components.get(OBC.Viewpoints);
  // per the Viewpoints tutorial: the component carries the world; without it
  // imported viewpoints cannot restore the camera (go() is a silent no-op)
  viewpoints.world = world;
  bcf.setup({
    author: localStorage.getItem(AUTHOR_KEY) || "user@project",
    types: new Set(BCF_TYPES),
    statuses: new Set(BCF_STATUSES),
    version: "2.1", // widest compatibility; import handles 2.1 + 3.0
  });

  const snapshots = new Map(); // topicGuid -> dataURL
  const markers = new Map();   // topicGuid -> { x, y, z } scene coords
  // view context per topic (app-side, mirrors what cannot travel in BCF):
  //   models: [{ fileName, tag, size, lastModified }]  visible at creation
  //   clash:  { pairKey, clashKey, engine } when raised on a focused clash
  //   planes: [{ normal, point }] user section planes (also written to the
  //           viewpoint's native clippingPlanes when the library supports it)
  const contexts = new Map();  // topicGuid -> { models, clash, planes }
  let loadedProjectKey = null;
  let saveTimer = null;
  let suspended = false; // true while (re)loading, to avoid save loops

  // ---- project mode hooks (M4, coo-bcf-cde.js) ----
  // touch(): which topic changed and which fields. The project layer saves
  // one file per topic and merges by field, so it needs both. Scratch mode
  // has no listeners: IndexedDB persistence below is unchanged.
  const touchFns = new Set();
  function touch(guid, fields) {
    if (!guid) return;
    for (const fn of touchFns) { try { fn(guid, fields || []); } catch (e) { console.warn("[coo-bcf] touch listener failed", e); } }
  }
  // write gate: project mode without upload right on the issues folder
  let gate = null;          // () => true | string (refusal text)
  function refused() {
    if (!gate) return false;
    const r = gate();
    if (r === true) return false;
    window.dispatchEvent(new CustomEvent("coo-bcf-notice", { detail: { message: String(r || "") } }));
    return true;
  }

  const emit = () =>
    window.dispatchEvent(new CustomEvent("coo-bcf-changed"));

  // ---------- persistence ----------
  function projectKey() {
    return (
      window.__cooProject?.sessionKey?.() ||
      "file:" + (window.__pendingIfcFile?.name || "default")
    );
  }

  function scheduleSave() {
    if (suspended) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, 1200);
  }

  // topics created by older builds (or imported) may carry labels: undefined,
  // which the library's serializer cannot iterate; normalize before export
  function healTopics() {
    try {
      for (const t of bcf.list.values()) if (!(t.labels instanceof Set)) t.labels = new Set(t.labels || []);
    } catch (e) { /* read-only list variant */ }
  }
  async function saveNow() {
    healTopics();
    try {
      const data = await bcf.export();
      const buf = data instanceof Blob ? await data.arrayBuffer() : data.buffer || data;
      await dbPut(projectKey(), {
        bcf: buf,
        snapshots: Object.fromEntries(snapshots),
        markers: Object.fromEntries(markers),
        contexts: Object.fromEntries(contexts),
        savedAt: Date.now(),
      });
    } catch (err) {
      console.warn("[coo-bcf] persist failed", err);
    }
  }

  async function loadForProject() {
    const key = projectKey();
    if (key === loadedProjectKey) return;
    loadedProjectKey = key;
    const rec = await dbGet(key);
    if (!rec?.bcf) { emit(); return; }
    suspended = true;
    try {
      await bcf.load(new Uint8Array(rec.bcf));
      snapshots.clear();
      for (const [g, url] of Object.entries(rec.snapshots || {}))
        snapshots.set(g, url);
      markers.clear();
      for (const [g, p] of Object.entries(rec.markers || {}))
        if (p && isFinite(p.x)) markers.set(g, { x: p.x, y: p.y, z: p.z });
      contexts.clear();
      for (const [g, c] of Object.entries(rec.contexts || {}))
        if (c && typeof c === "object") contexts.set(g, c);
      hydrateSnapshotsFromViewpoints(); // natives win over the stored cache
    } catch (err) {
      console.warn("[coo-bcf] restore failed", err);
    } finally {
      suspended = false;
      emit();
    }
  }

  // every mutation persists + notifies the UIs
  for (const ev of ["onItemSet", "onItemUpdated", "onItemDeleted"]) {
    bcf.list[ev]?.add?.(() => { scheduleSave(); emit(); });
  }

  // (re)load when a project opens / changes
  // Project rename: the in-memory state is already the current project;
  // only the persistence key changed. Adopt the new key synchronously
  // (so the follow-up "coo-project-changed" load is a no-op), then move
  // the stored record old -> new in the background.
  window.addEventListener("coo-project-renamed", (e) => {
    const { oldKey, newKey } = e.detail || {};
    if (!oldKey || !newKey) return;
    if (loadedProjectKey === oldKey) loadedProjectKey = newKey;
    (async () => {
      try {
        const rec = await dbGet(oldKey);
        if (rec && !(await dbGet(newKey))) {
          await dbPut(newKey, rec);
          await dbDel(oldKey);
        }
      } catch (err) {
        console.warn("[coo-bcf] rename re-key failed", err);
      }
    })();
  });
  // the project layer waits for this: its folder topics must land AFTER
  // the IndexedDB cache, never be overwritten by it
  let loadingP = loadForProject();
  window.addEventListener("coo-project-changed", () => { loadingP = loadForProject(); });

  // ---------- snapshots ----------
  // Native pipeline (Viewpoints tutorial): updateCamera()/takeSnapshot()
  // store PNG bytes in viewpoints.snapshots keyed by vp.snapshot, and the
  // BCF export embeds them per viewpoint. The side map below is only a
  // DISPLAY cache (dataURLs for <img>), hydrated from the native store —
  // that is what makes screenshots survive the export/import round trip.
  function nativeSnapshotDataUrl(vp) {
    try {
      const raw = viewpoints.snapshots?.get?.(vp?.snapshot);
      if (!raw) return null;
      const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
      let bin = "";
      const CHUNK = 0x8000;
      for (let i = 0; i < bytes.length; i += CHUNK)
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
      return "data:image/png;base64," + btoa(bin);
    } catch (err) {
      console.warn("[coo-bcf] native snapshot read failed", err);
      return null;
    }
  }

  function firstViewpointOf(topic) {
    const vpGuid = topic ? [...topic.viewpoints][0] : null;
    return vpGuid ? viewpoints.list.get(vpGuid) : null;
  }

  function hydrateSnapshotsFromViewpoints() {
    for (const topic of bcf.list.values()) {
      const vp = firstViewpointOf(topic);
      const url = vp ? nativeSnapshotDataUrl(vp) : null;
      if (url) snapshots.set(topic.guid, url);
    }
  }

  // WebGL canvases read black outside a render (no preserveDrawingBuffer):
  // force a draw right before any native capture
  function forceRenderNow() {
    try { world?.renderer?.three?.render?.(world.scene.three, world.camera.three); }
    catch (e) { /* composer pipelines render on their own */ }
  }

  function captureSnapshot() {
    try {
      const renderer = world?.renderer?.three;
      const canvas =
        renderer?.domElement ||
        document.querySelector("#viewer-3d canvas, canvas");
      if (!canvas) return null;
      // WebGL canvases read BLACK unless the pixels are grabbed in the same
      // frame as a render (no preserveDrawingBuffer). Force a synchronous
      // draw right before copying.
      try {
        renderer?.render?.(world.scene.three, world.camera.three);
      } catch (e) { /* fall through: some pipelines render via composer */ }
      // modest size: dock thumbnail + BCF viewing, not print quality
      const scale = Math.min(1, 800 / canvas.width);
      const c2 = document.createElement("canvas");
      c2.width = Math.round(canvas.width * scale);
      c2.height = Math.round(canvas.height * scale);
      c2.getContext("2d").drawImage(canvas, 0, 0, c2.width, c2.height);
      return c2.toDataURL("image/jpeg", 0.75);
    } catch (err) {
      console.warn("[coo-bcf] snapshot failed", err);
      return null;
    }
  }

  // ---------- topic operations ----------
  async function createTopic(fields) {
    if (refused()) return null;
    const topic = bcf.create({
      title: fields.title || "Untitled issue",
      description: fields.description || undefined,
      type: fields.type || "Task",
      priority: fields.priority || undefined,
      stage: fields.stage || undefined,
      labels: new Set(fields.labels || []), // the BCF serializer iterates labels: never undefined
      assignedTo: fields.assignedTo || undefined,
      dueDate: fields.dueDate ? new Date(fields.dueDate) : undefined,
    });
    // marker anchor chosen during creation (scene coords)
    if (fields.marker && isFinite(fields.marker.x))
      markers.set(topic.guid, { x: fields.marker.x, y: fields.marker.y, z: fields.marker.z });
    // view context: visible models, focused clash, section planes
    const context = captureContext(fields);
    if (context.models.length || context.clash || context.planes.length)
      contexts.set(topic.guid, context);
    // viewpoint from the current camera + selection GUIDs; the NATIVE
    // snapshot (updateCamera) is what travels inside the exported .bcf
    // every step isolated: a failure in selection or clipping must never
    // lose the viewpoint itself (the camera is what makes an issue usable)
    const diag = { viewpoint: false, camera: false, selection: 0, native: false };
    let vp = null;
    try { vp = viewpoints.create(); vp.world = world; diag.viewpoint = true; }
    catch (err) { console.warn("[coo-bcf] viewpoint create failed", err); }
    if (vp) {
      try { forceRenderNow(); await vp.updateCamera?.(); diag.camera = true; }
      catch (err) { console.warn("[coo-bcf] viewpoint camera/snapshot failed", err); }
      try {
        const guids = await ctx.selectionGuids?.();
        if (guids?.length) {
          const target =
            vp.selectionComponents instanceof Set ? vp.selectionComponents
            : vp.components instanceof Set ? vp.components : null;
          if (target) for (const g of guids) target.add(g);
          diag.selection = guids.length;
        }
      } catch (err) { console.warn("[coo-bcf] viewpoint selection failed", err); }
      // section planes into the native viewpoint too (portable to other
      // BCF viewers); best effort, shapes differ across library builds
      writeNativeClipping(vp, context.planes);
      try { topic.viewpoints.add(vp.guid); }
      catch (err) { console.warn("[coo-bcf] attaching viewpoint failed", err); }
      try {
        const native = nativeSnapshotDataUrl(vp);
        if (native) { snapshots.set(topic.guid, native); diag.native = true; }
      } catch (err) { console.warn("[coo-bcf] native snapshot failed", err); }
    }
    console.info(
      `[coo-bcf] topic ${topic.guid}: viewpoint ${diag.viewpoint ? "yes" : "NO"}, camera ${diag.camera ? "yes" : "NO"}, ` +
      `selection ${diag.selection}, native snapshot ${diag.native ? "yes" : "no"}, ` +
      `models ${context.models.length}, planes ${context.planes.length}, clash ${context.clash ? "yes" : "no"}` +
      (typeof ctx.visibleModels !== "function" ? " (viewer bridge OLD: models/planes not available, deploy main.js)" : ""),
    );
    if (!snapshots.has(topic.guid)) {
      const snap = captureSnapshot();
      if (snap) snapshots.set(topic.guid, snap);
    }
    touch(topic.guid, ["__new"]);
    scheduleSave();
    emit();
    return topic;
  }

  function updateTopic(guid, fields) {
    const topic = bcf.list.get(guid);
    if (!topic) return false;
    if (refused()) { emit(); return false; }   // re-render: undo the control
    const patch = { ...fields };
    if (patch.dueDate) patch.dueDate = new Date(patch.dueDate);
    if (Array.isArray(patch.labels)) patch.labels = new Set(patch.labels);
    else if ("labels" in patch && !(patch.labels instanceof Set)) patch.labels = new Set();
    if (typeof topic.set === "function") topic.set(patch);
    else Object.assign(topic, patch);
    touch(guid, Object.keys(patch));
    scheduleSave();
    emit();
    return true;
  }

  async function addComment(guid, text, imageDataUrl = null) {
    const topic = bcf.list.get(guid);
    const body = String(text || "").trim();
    if (!topic || (!body && !imageDataUrl)) return null;
    if (refused()) return null;
    const c = topic.createComment(body || "(photo)");
    if (imageDataUrl) {
      // BCF-native transport: the photo becomes the snapshot of a viewpoint
      // referenced by the comment. Any BCF tool then shows it with the
      // comment; nothing proprietary leaves the app.
      try {
        const vp = viewpoints.create();
        vp.world = world;
        forceRenderNow();
        await vp.updateCamera?.(); // valid camera required by the schema
        const bytes = dataUrlToBytes(imageDataUrl);
        if (bytes && vp.snapshot) viewpoints.snapshots.set(vp.snapshot, bytes);
        topic.viewpoints.add(vp.guid);
        c.viewpoint = vp.guid;
      } catch (err) {
        console.warn("[coo-bcf] comment photo viewpoint failed", err);
      }
    }
    touch(guid, ["__comments"]);
    scheduleSave();
    emit();
    return c;
  }

  function dataUrlToBytes(dataUrl) {
    try {
      const b64 = String(dataUrl).split(",")[1];
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return bytes;
    } catch { return null; }
  }

  // image attached to a comment (via its viewpoint), or null
  function commentImage(comment) {
    const vpGuid = comment?.viewpoint;
    if (!vpGuid) return null;
    const vp = viewpoints.list.get(vpGuid);
    return vp ? nativeSnapshotDataUrl(vp) : null;
  }

  // ---------- markers ----------
  function markerOf(guid) { return markers.get(guid) || null; }
  function setMarker(guid, point) {
    if (!bcf.list.has(guid)) return false;
    if (refused()) { emit(); return false; }
    if (point && isFinite(point.x))
      markers.set(guid, { x: point.x, y: point.y, z: point.z });
    else markers.delete(guid);
    // best-effort BCF interop: encode the marker as a small 3-axis line
    // cross in the topic viewpoint, visible in other BCF viewers. The
    // IndexedDB record above stays the exact source of truth.
    try {
      const vp = firstViewpointOf(bcf.list.get(guid));
      const lines = vp?.lines;
      if (lines && point && typeof lines.add === "function") {
        const r = 0.15;
        lines.clear?.();
        lines.add({ start_point: { x: point.x - r, y: point.y, z: point.z }, end_point: { x: point.x + r, y: point.y, z: point.z } });
        lines.add({ start_point: { x: point.x, y: point.y - r, z: point.z }, end_point: { x: point.x, y: point.y + r, z: point.z } });
        lines.add({ start_point: { x: point.x, y: point.y, z: point.z - r }, end_point: { x: point.x, y: point.y, z: point.z + r } });
      }
    } catch (e) { /* viewpoint lines unsupported by this engine build */ }
    touch(guid, ["__marker"]);
    scheduleSave();
    emit();
    return true;
  }
  function allMarkers() {
    return [...markers.entries()].map(([guid, p]) => ({ guid, ...p }));
  }

  async function updateSnapshot(guid) {
    if (refused()) return false;
    try {
      const topic = bcf.list.get(guid);
      const vp = firstViewpointOf(topic);
      if (vp) {
        vp.world = world;
        forceRenderNow();
        await vp.updateCamera?.(); // camera + NATIVE snapshot in one step
        const native = nativeSnapshotDataUrl(vp);
        if (native) snapshots.set(guid, native);
      }
    } catch (err) {
      console.warn("[coo-bcf] viewpoint camera update failed", err);
    }
    if (!snapshots.has(guid)) {
      const snap = captureSnapshot();
      if (!snap) return false;
      snapshots.set(guid, snap);
    }
    touch(guid, ["__snapshot"]);
    scheduleSave();
    emit();
    return true;
  }

  function captureContext(fields) {
    const out = { models: [], clash: null, planes: [] };
    try { out.models = (ctx.visibleModels?.() || []).map(({ fileName, tag, size, lastModified }) => ({ fileName, tag, size, lastModified })); }
    catch (e) { /* bridge older than this feature */ }
    try { out.planes = ctx.clippingPlanes?.() || []; } catch (e) { /* ditto */ }
    // explicit clash from the caller wins; otherwise the clash currently
    // focused in the review dock (raised "while looking at it")
    const focused = fields?.clash || window.__clsFocused?.() || null;
    if (focused?.pairKey && focused?.clashKey)
      out.clash = { pairKey: focused.pairKey, clashKey: focused.clashKey, engine: focused.engine ?? null };
    return out;
  }
  function writeNativeClipping(vp, planes) {
    if (!planes?.length) return;
    try {
      const target = vp.clippingPlanes;
      if (target instanceof Set) {
        for (const p of planes)
          target.add({ location: { x: p.point[0], y: p.point[1], z: p.point[2] }, direction: { x: p.normal[0], y: p.normal[1], z: p.normal[2] } });
      } else if (Array.isArray(target)) {
        for (const p of planes)
          target.push({ location: { x: p.point[0], y: p.point[1], z: p.point[2] }, direction: { x: p.normal[0], y: p.normal[1], z: p.normal[2] } });
      }
    } catch (e) { /* not supported by this build: app-side copy still restores */ }
  }
  // native clipping planes of a viewpoint -> bridge shape [{normal, point}]
  function nativeClippingOf(vp) {
    const out = [];
    try {
      const src = vp?.clippingPlanes;
      const list = src instanceof Set ? [...src] : Array.isArray(src) ? src : [];
      for (const cp of list) {
        const l = cp?.location, d = cp?.direction;
        if (!l || !d) continue;
        out.push({ normal: [Number(d.x), Number(d.y), Number(d.z)], point: [Number(l.x), Number(l.y), Number(l.z)] });
      }
    } catch (e) { /* unsupported shape */ }
    return out;
  }
  // context of a topic (app-side); null when the topic carries none
  function contextOf(guid) { return contexts.get(guid) || null; }
  // compare the topic's expected models with what is loaded now
  function modelCheck(guid) {
    const c = contexts.get(guid);
    if (!c?.models?.length) return { missing: [], changed: [], expected: [] };
    const now = ctx.visibleModels?.() || [];
    // same fold as ext-match/main bridge: extension, fragments "_size_mtime"
    // tail, then every non-alphanumeric run to "_"
    const norm = (x) => String(x || "").toLowerCase()
      .replace(/\.(ifc|frag|frags)$/, "").replace(/_\d+_\d+$/, "")
      .replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
    const missing = [], changed = [];
    for (const m of c.models) {
      const hit = now.find((n) => n.fileName === m.fileName || norm(n.fileName) === norm(m.fileName));
      if (!hit) { missing.push(m); continue; }
      const sizeDiff = m.size != null && hit.size != null && m.size !== hit.size;
      const timeDiff = m.lastModified != null && hit.lastModified != null && m.lastModified !== hit.lastModified;
      if (sizeDiff || timeDiff) changed.push(m);
    }
    return { missing, changed, expected: c.models };
  }

  async function goToViewpoint(guid) {
    const topic = bcf.list.get(guid);
    const vp = firstViewpointOf(topic);
    const c = contexts.get(guid);
    let ok = false;
    if (vp) {
      try {
        vp.world = world; // imported viewpoints arrive without one
        await vp.go?.();
        updateFragmentsAfterCameraJump();
        ok = true;
      } catch (err) {
        console.warn("[coo-bcf] viewpoint restore failed", err);
      }
    }
    // section planes: our copy is authoritative for our own topics; for
    // imported topics fall back to the viewpoint's native clippingPlanes.
    // Applied through the app bridge (go() does not drive OBC.Clipper here).
    if (typeof ctx.applyClippingPlanes === "function") {
      let planes = c?.planes?.length ? c.planes : nativeClippingOf(vp);
      if (planes.length) {
        try { ctx.applyClippingPlanes(planes); } catch (e) { /* logged in bridge */ }
      }
    }
    // clash-born topic: bring the review paint back (colors, bubble, in the
    // user's current review mode) once both models are present
    if (c?.clash?.pairKey) {
      const chk = modelCheck(guid);
      const store = (typeof window.__clsStoreGet === "function" ? window.__clsStoreGet() : window.__clsStore);
      const exists = store?.getSet?.(c.clash.pairKey)?.clashes?.has?.(c.clash.clashKey);
      if (exists && !chk.missing.length) {
        window.dispatchEvent(new CustomEvent("cls-focus", {
          detail: { pairKey: c.clash.pairKey, clashKey: c.clash.clashKey, fromBcf: true },
        }));
      }
    }
    return ok;
  }

  function updateFragmentsAfterCameraJump() {
    try { ctx.components.get(ctx.OBC.FragmentsManager)?.core?.update?.(true); }
    catch (e) { /* viewer render loop catches up anyway */ }
  }

  // ---------- queries ----------
  function topics() {
    return [...bcf.list.values()];
  }

  // search / closed rule / dashboard: coo-bcf-shared.js (the hub's file core uses the same)
  // running issue number per project (coo-bcf-cde.js computes it from the files)
  let numbers = {};
  const numberOf = (g) => (g && numbers[g]) || null;
  const { commentsOf, query, isClosed, dashboard } = createTopicQueries(topics, numberOf);

  // ---------- import / export ----------
  async function exportBcfFile() {
    healTopics();
    const data = await bcf.export();
    const file = new File([data], (window.__cooProject?.currentName || "project") + ".bcf");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(file);
    a.download = file.name;
    a.click();
    URL.revokeObjectURL(a.href);
  }
  // Import validation: BCF topics carry no project identity, only viewpoint
  // component IfcGuids. Those are the honest cross-tool test — a Solibri or
  // BIMcollab export for the SAME building resolves against the loaded
  // federation, a foreign one does not. importBcfFile therefore returns a
  // match report and the board decides (confirm dialog + rollback below a
  // threshold). Validation is skipped when the file references no components
  // or no model is loaded — foreign-tool round trips stay possible.
  const GUID_SAMPLE_CAP = 300;

  function componentGuidsOf(topicGuids) {
    const out = new Set();
    for (const tg of topicGuids) {
      const topic = bcf.list.get(tg);
      if (!topic?.viewpoints) continue;
      for (const vg of topic.viewpoints) {
        const vp = viewpoints.list.get(vg);
        if (!vp) continue;
        const comp =
          vp.selectionComponents instanceof Set ? vp.selectionComponents
          : vp.components instanceof Set ? vp.components : null;
        if (!comp) continue;
        for (const g of comp) {
          out.add(String(g));
          if (out.size >= GUID_SAMPLE_CAP) return out;
        }
      }
    }
    return out;
  }

  async function countResolvedGuids(guids) {
    const list = [...guids];
    if (!list.length) return 0;
    const found = new Set();
    let models = [];
    try {
      models = [...(components.get(OBC.FragmentsManager)?.core?.models?.list?.values?.() || [])];
    } catch { models = []; }
    for (const m of models) {
      if (typeof m?.getLocalIdsByGuids !== "function") continue;
      try {
        const ids = await m.getLocalIdsByGuids(list);
        for (let i = 0; i < list.length; i++)
          if (ids?.[i] !== null && ids?.[i] !== undefined) found.add(list[i]);
      } catch { /* model without guid index: skip */ }
      if (found.size === list.length) break;
    }
    return found.size;
  }

  function removeTopics(guids) {
    suspended = true;
    let removed = 0;
    try {
      for (const g of guids || []) {
        try { if (bcf.list.delete(g)) removed++; }
        catch { /* read-only list variant */ }
        snapshots.delete(g);
        markers.delete(g);
        contexts.delete(g);
      }
    } finally {
      suspended = false;
    }
    scheduleSave();
    emit();
    return removed;
  }

  async function importBcfFile(file) {
    if (refused()) return { imported: [], sampled: 0, matched: 0, modelsLoaded: 0, refused: true };
    const before = new Set(bcf.list.keys());
    await bcf.load(new Uint8Array(await file.arrayBuffer()));
    hydrateSnapshotsFromViewpoints(); // embedded snapshot.png -> display cache
    const imported = [...bcf.list.keys()].filter((g) => !before.has(g));
    // match report for the board: sampled 0 means "nothing to validate"
    let sampled = 0;
    let matched = 0;
    let modelsLoaded = 0;
    try {
      modelsLoaded = (ctx.visibleModels?.() || []).length;
    } catch { modelsLoaded = 0; }
    if (imported.length && modelsLoaded) {
      const guids = componentGuidsOf(imported);
      sampled = guids.size;
      if (sampled) matched = await countResolvedGuids(guids);
    }
    scheduleSave();
    emit();
    return { imported, sampled, matched, modelsLoaded };
  }

  function setAuthor(v) {
    const a = String(v || "").trim() || "user@project";
    localStorage.setItem(AUTHOR_KEY, a);
    bcf.config.author = a;
  }

  /* ---- project mode API (coo-bcf-cde.js) ---- */
  // one topic as .bcf bytes (the library may ignore the subset argument in
  // old builds: the project layer strips foreign topic folders anyway)
  async function exportTopicBytes(guid) {
    const topic = bcf.list.get(guid);
    if (!topic) return null;
    healTopics();
    const data = await bcf.export([topic]);
    const buf = data instanceof Blob ? await data.arrayBuffer() : (data.buffer || data);
    return new Uint8Array(buf);
  }
  // load .bcf bytes WITHOUT marking anything dirty; returns the topic guids
  // in the file. A topic with the same guid is REPLACED by the file's one.
  async function loadTopicBytes(bytes) {
    const before = new Map([...bcf.list.entries()]);
    suspended = true;
    try {
      await bcf.load(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
      hydrateSnapshotsFromViewpoints();
    } finally { suspended = false; }
    const out = [];
    for (const [g, t] of bcf.list.entries()) if (before.get(g) !== t) out.push(g);
    scheduleSave();
    emit();
    return out;
  }
  // app-side data carried in the project file (marker, view context)
  // the federation / models an issue belongs to (liteaeco.json): scope filter
  const meta = new Map();   // guid -> { federation, models: [path] }
  function setTopicMeta(guid, extras) {
    if (!guid || !extras) return;
    const models = Array.isArray(extras.models) ? extras.models.map((m) => (typeof m === "string" ? m : m && (m.path || m.fileName))).filter(Boolean) : [];
    meta.set(guid, { federation: extras.federation && extras.federation.path ? extras.federation : null, models });
  }
  function adoptExtras(guid, extras) {
    if (!extras || !bcf.list.has(guid)) return;
    if ("federation" in extras || "models" in extras) setTopicMeta(guid, extras);
    const m = extras.marker;
    if (m && isFinite(m.x)) markers.set(guid, { x: m.x, y: m.y, z: m.z });
    else if ("marker" in extras) markers.delete(guid);
    if (extras.context && typeof extras.context === "object") contexts.set(guid, extras.context);
  }
  // remove topics deleted from the project folder: no dirty mark, no gate
  function dropTopics(guids) {
    suspended = true;
    try {
      for (const g of guids || []) {
        try { bcf.list.delete(g); } catch { /* read-only list variant */ }
        snapshots.delete(g); markers.delete(g); contexts.delete(g); meta.delete(g);
      }
    } finally { suspended = false; }
    scheduleSave();
    emit();
  }

  core = {
    numberOf,
    setNumbers(map) { numbers = Object.assign({}, map || {}); emit(); },
    setTopicMeta,
    touchMeta(guid, extras) { setTopicMeta(guid, extras); emit(); },
    federationOf: (g) => (meta.get(g) || {}).federation || null,
    modelsOf: (g) => (meta.get(g) || {}).models || [],
    // project mode (M4)
    onTouch(fn) { touchFns.add(fn); return () => touchFns.delete(fn); },
    markDirty(guids, fields) { for (const g of guids || []) touch(g, fields || ["__new"]); },
    setWriteGate(fn) { gate = typeof fn === "function" ? fn : null; },
    canWrite() { return !gate || gate() === true; },
    ready: () => loadingP,
    useAuthor(a) { if (a) bcf.config.author = String(a); },   // project author: not persisted
    exportTopicBytes,
    loadTopicBytes,
    adoptExtras,
    dropTopics,
    bcf,
    viewpoints,
    topics,
    commentsOf,
    query,
    dashboard,
    isClosed,
    createTopic,
    updateTopic,
    addComment,
    commentImage,
    markerOf,
    setMarker,
    allMarkers,
    snapshots,
    updateSnapshot,
    goToViewpoint,
    contextOf,
    modelCheck,
    exportBcfFile,
    importBcfFile,
    removeTopics,
    setAuthor,
    get author() { return bcf.config.author; },
    saveNow,
  };
  window.__cooBcf = core;
  attachBcfCde(core, window);   // project mode (M4): no-op until a project context exists
  return core;
}
