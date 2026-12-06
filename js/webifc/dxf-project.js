// ============================================================
// dxf-project.js — wraps OBC.EdgeProjector for the export engine
// ============================================================
// PHASE 1 REWRITE. Key facts (verified against EdgeProjector source):
//
//   1. EdgeProjector.get() pulls geometry via model.getItemsGeometry().
//      Scene visibility is IRRELEVANT — no setVisible() calls needed here.
//   2. nearPlane / farPlane are world-Y bounds (for top-down direction).
//      Exclusion is whole-AABB only: a mesh is dropped iff
//      box.max.y < nearPlane || box.min.y > farPlane. No triangle clipping.
//   3. The result geometries carry a per-vertex `group` attribute (two
//      vertices per segment share one index) and the result has a `groups`
//      map: { groupIndex: { modelId, localId } }. This lets the caller
//      attribute EVERY line segment back to its source element — the
//      mechanism the engine uses to split one whole-storey projection
//      into per-IFC-class DXF layers.
//
// API:
//   await projectBucket(model, projector, world, modelIdMap, options)
//     → { ok, reason?, edges, edgeItems, hiddenEdges, hiddenEdgeItems,
//         groups, stats, raw }
//
//   edges        — [ [ [x,y], [x,y] ], ... ]      visible segments (2D)
//   edgeItems    — [ localId|null, ... ]           parallel to edges
//   hiddenEdges  — same shape as edges (only when includeHidden)
//   hiddenEdgeItems — parallel to hiddenEdges
//   groups       — raw groups map passthrough (may be null)
//
//   configureProjector(projector, config)  ← sets common knobs
// ============================================================

const DEBUG_LOG_SHAPE = true;   // logs result shape on first call; set false later
let _shapeLogged = false;

// ─── Public API ──────────────────────────────────────────────────────────────
/**
 * Runs ONE projection call. No retries, no visibility toggling.
 *
 * @param {object} model            — informational only; projector reads
 *                                    geometry itself via the modelIdMap.
 * @param {object} projector        — OBC.EdgeProjector instance.
 * @param {object} world            — OBC world (renderer used by the culler).
 * @param {object} modelIdMap       — { modelId: number[] | Set<number> }.
 * @param {object} options
 *   @param {number}  drop            — axis to drop (default 1 = y-up plan)
 *   @param {boolean} includeHidden   — also parse the hidden output
 *   @param {object}  configureWith?  — projector knobs set before .get()
 *   @param {boolean} disposeAfter?   — dispose geometries after extraction (default true)
 */
export async function projectBucket(model, projector, world, modelIdMap, options = {}) {
  const {
    drop = 1,
    includeHidden = false,
    configureWith = null,
    disposeAfter = true,
    to2D = null,
  } = options;

  // ── Validate ────────────────────────────────────────────────
  if (!projector || typeof projector.get !== "function") {
    return { ok: false, reason: "projector.get is unavailable" };
  }
  if (!world) {
    return { ok: false, reason: "world is required" };
  }
  if (!modelIdMap || typeof modelIdMap !== "object") {
    return { ok: false, reason: "modelIdMap is required" };
  }
  const idCount = countIds(modelIdMap);
  if (idCount === 0) {
    return { ok: false, reason: "modelIdMap contains no ids" };
  }

  if (configureWith) {
    try { configureProjector(projector, configureWith); }
    catch (err) { return { ok: false, reason: "projector config failed: " + (err?.message || String(err)) }; }
  }

  // ── Single .get() call ──────────────────────────────────────
  // Projector calls localIds.has(id) internally — it expects Sets.
  const normalisedIdMap = normaliseModelIdMap(modelIdMap);
  const t0 = nowMs();
  let raw;
  try {
    raw = await projector.get(normalisedIdMap, world);
  } catch (err) {
    return { ok: false, reason: "projector.get threw: " + (err?.message || String(err)) };
  }
  const durationMs = nowMs() - t0;

  // ── Diagnostic on first call ────────────────────────────────
  if (DEBUG_LOG_SHAPE && !_shapeLogged) {
    _shapeLogged = true;
    try {
      console.log("[dxf-project.js] First projector result shape:", describeShape(raw));
    } catch { /* ignore logging errors */ }
  }

  // ── Locate visible + hidden buffers ─────────────────────────
  const visibleObj = pickByRole(raw, "visible");
  const hiddenObj = includeHidden ? pickByRole(raw, "hidden") : null;

  const visiblePositions = extractPositions(visibleObj);
  const hiddenPositions = extractPositions(hiddenObj);

  if (!visiblePositions || visiblePositions.length === 0) {
    if (disposeAfter) disposeAll(raw);
    return {
      ok: false,
      reason: "projector returned no visible segments",
      raw: disposeAfter ? null : raw,
      stats: { visibleSegments: 0, hiddenSegments: 0, durationMs },
    };
  }

  // ── Convert XYZ pairs → XY segments ─────────────────────────
  const edges = positionsToSegments(visiblePositions, drop, to2D);
  const hiddenEdges = hiddenPositions ? positionsToSegments(hiddenPositions, drop, to2D) : [];

  // ── Per-segment item attribution via group attribute ────────
  const groupsMap = raw?.groups && typeof raw.groups === "object" ? raw.groups : null;
  const edgeItems = segmentItems(extractGroups(visibleObj), groupsMap, edges.length);
  const hiddenEdgeItems = hiddenEdges.length
    ? segmentItems(extractGroups(hiddenObj), groupsMap, hiddenEdges.length)
    : null;

  console.log(
    `[dxf-project.js] projected ${idCount} ids → ${edges.length} visible segments` +
    (hiddenEdges.length ? `, ${hiddenEdges.length} hidden` : "") +
    (edgeItems ? " (item attribution OK)" : " (NO group attribution — all edges unattributed)"),
  );

  // ── Cleanup ─────────────────────────────────────────────────
  if (disposeAfter) disposeAll(raw);

  return {
    ok: true,
    raw: disposeAfter ? null : raw,
    edges,
    edgeItems,
    hiddenEdges,
    hiddenEdgeItems,
    groups: groupsMap,
    stats: {
      visibleSegments: edges.length,
      hiddenSegments: hiddenEdges.length,
      durationMs,
    },
  };
}

/**
 * Best-effort configuration for common EdgeProjector knobs.
 * Probes both `projector.config.X = v` and `projector.X = v` forms because
 * the OBC API has evolved across versions.
 *
 * Special case: `projectionDirection` is a readonly Vector3 on the current
 * EdgeProjector — mutate it with .copy() instead of reassigning.
 *
 * Recognised keys:
 *   projectionDirection (Vector3)
 *   nearPlane, farPlane (number)
 *   angleThreshold (number, degrees)
 *   cullerPixelsPerMeter (number)
 */
export function configureProjector(projector, config = {}) {
  if (!projector || !config) return;
  for (const [k, v] of Object.entries(config)) {
    if (v === undefined) continue;
    // Prefer the object that actually owns the property. The real OBC
    // EdgeProjector keeps nearPlane/farPlane/projectionDirection on the
    // instance root (no .config object).
    const target = (k in projector) ? projector
      : (projector.config && k in projector.config) ? projector.config
        : (projector.config || projector);
    if (k === "projectionDirection" && target[k] && typeof target[k].copy === "function") {
      try { target[k].copy(v); continue; } catch { /* fall through */ }
    }
    try { target[k] = v; } catch { /* read-only fields silently skipped */ }
  }
}

// ─── Internals ───────────────────────────────────────────────────────────────

function countIds(modelIdMap) {
  let total = 0;
  for (const v of Object.values(modelIdMap)) {
    if (Array.isArray(v)) total += v.length;
    else if (v && typeof v[Symbol.iterator] === "function") total += [...v].length;
  }
  return total;
}

// OBC.EdgeProjector calls `localIds.has(id)` internally — it expects a Set per
// model. Collectors that build modelIdMap with Arrays need their values
// converted before reaching the projector.
function normaliseModelIdMap(idMap) {
  const out = {};
  for (const [modelId, ids] of Object.entries(idMap || {})) {
    if (ids instanceof Set) {
      out[modelId] = ids;
    } else if (Array.isArray(ids)) {
      out[modelId] = new Set(ids.map(Number).filter(Number.isFinite));
    } else if (ids && typeof ids[Symbol.iterator] === "function") {
      out[modelId] = new Set([...ids].map(Number).filter(Number.isFinite));
    } else {
      out[modelId] = ids;
    }
  }
  return out;
}

// Find the part of a projector result that corresponds to "visible" or "hidden".
function pickByRole(raw, role) {
  if (!raw) return null;

  // Shape A: { visible: ..., hidden: ... } — current EdgeProjectionResult
  if (raw[role]) return raw[role];

  // Shape B: a Group with named children
  if (Array.isArray(raw.children)) {
    const named = raw.children.find((c) => c?.name === role);
    if (named) return named;
  }

  // Shape C: bare LineSegments / BufferGeometry (assume visible)
  if (role === "visible" && hasPositionAttribute(raw)) return raw;

  return null;
}

function hasPositionAttribute(obj) {
  return !!(obj?.geometry?.attributes?.position?.array || obj?.attributes?.position?.array);
}

function extractPositions(obj) {
  if (!obj) return null;
  // Mesh/LineSegments wrapper: obj.geometry.attributes.position.array
  if (obj.geometry?.attributes?.position?.array) return obj.geometry.attributes.position.array;
  // BufferGeometry passed directly (current EdgeProjector returns these)
  if (obj.attributes?.position?.array) return obj.attributes.position.array;
  return null;
}

// The `group` attribute — one float per VERTEX, two vertices per segment
// sharing the same group index. May be absent (older library versions).
function extractGroups(obj) {
  if (!obj) return null;
  if (obj.geometry?.attributes?.group?.array) return obj.geometry.attributes.group.array;
  if (obj.attributes?.group?.array) return obj.attributes.group.array;
  return null;
}

// Builds a per-segment localId array from the group attribute + groups map.
// Returns null when attribution is impossible (caller falls back to one layer).
function segmentItems(groupArr, groupsMap, segCount) {
  if (!groupArr || !groupsMap || segCount === 0) return null;
  const out = new Array(segCount);
  for (let s = 0; s < segCount; s++) {
    const gi = groupArr[s * 2];           // first vertex of the segment
    const entry = groupsMap[gi];
    out[s] = entry && Number.isFinite(Number(entry.localId))
      ? Number(entry.localId)
      : null;
  }
  return out;
}

// Each pair of consecutive 3D vertices = one line segment (THREE.LineSegments
// convention). Drop one axis to get 2D.
function positionsToSegments(positions, drop, to2D) {
  const out = new Array(positions.length / 6);
  let w = 0;
  const pt = to2D
    ? (i) => to2D(positions[i], positions[i + 1], positions[i + 2])
    : (i) => pickXY(positions, i, drop);
  for (let i = 0; i + 5 < positions.length; i += 6) {
    out[w++] = [pt(i), pt(i + 3)];
  }
  out.length = w;
  return out;
}

function pickXY(arr, offset, drop) {
  if (drop === 1) return [arr[offset], -arr[offset + 2]];    // drop Y → (x, -z)
  if (drop === 2) return [arr[offset], arr[offset + 1]];     // drop Z (z-up)
  return [arr[offset + 1], arr[offset + 2]];                 // drop X
}

// Current EdgeProjector returns BufferGeometry directly in raw.visible /
// raw.hidden — those have .dispose() themselves, not .geometry.dispose().
// Older shapes wrap them in meshes. Handle both.
function disposeAll(raw) {
  const dispose = (o) => {
    if (!o) return;
    o.geometry?.dispose?.();
    if (typeof o.dispose === "function" && o.isBufferGeometry) o.dispose();
  };
  if (!raw) return;
  dispose(raw.visible);
  dispose(raw.hidden);
  if (Array.isArray(raw.children)) raw.children.forEach(dispose);
  dispose(raw);
}

// Compact JSON-friendly description of the projector result for the
// diagnostic log. Used only once per session.
function describeShape(raw) {
  if (!raw) return { type: "null" };
  const summary = (o) => {
    if (!o) return null;
    return {
      type: o.constructor?.name,
      name: o.name,
      hasGeometry: !!o.geometry,
      positionLen: o.geometry?.attributes?.position?.array?.length
        ?? o.attributes?.position?.array?.length
        ?? null,
      hasGroupAttr: !!(o.geometry?.attributes?.group || o.attributes?.group),
    };
  };
  return {
    rootType: raw.constructor?.name,
    keys: Object.keys(raw).slice(0, 10),
    visible: summary(raw.visible),
    hidden: summary(raw.hidden),
    hasGroupsMap: !!raw.groups,
    childCount: Array.isArray(raw.children) ? raw.children.length : null,
    bare: hasPositionAttribute(raw) ? summary(raw) : null,
  };
}

function nowMs() {
  return typeof performance !== "undefined" && performance.now
    ? performance.now()
    : Date.now();
}

// ============================================================
// Self-test (mock projector — no real engine required)
// ============================================================

export async function _testProject() {
  let pass = 0, fail = 0;
  const ok = (cond, label) => {
    if (cond) { pass++; console.log(`[project] ${label}: PASS`); }
    else { fail++; console.log(`[project] ${label}: FAIL`); }
  };

  // Mock: unit-square outline (4 segments, 8 vertices) at Y=1.5.
  const positions = new Float32Array([
    0, 1.5, 0, 1, 1.5, 0,
    1, 1.5, 0, 1, 1.5, 1,
    1, 1.5, 1, 0, 1.5, 1,
    0, 1.5, 1, 0, 1.5, 0,
  ]);
  // Group attribute: segments 0,1 from group 0; segments 2,3 from group 1.
  const groupAttr = new Float32Array([0, 0, 0, 0, 1, 1, 1, 1]);

  const mockResult = {
    visible: {
      attributes: {
        position: { array: positions },
        group: { array: groupAttr },
      },
      isBufferGeometry: true,
      dispose: () => { },
    },
    hidden: {
      attributes: { position: { array: new Float32Array() } },
      isBufferGeometry: true,
      dispose: () => { },
    },
    groups: {
      0: { modelId: "m1", localId: 101 },
      1: { modelId: "m1", localId: 202 },
    },
  };

  const mockProjector = { get: async () => mockResult, config: {} };
  const fakeWorld = { _: 1 };
  const idMap = { "model-1": [101, 202] };

  // 1. Happy path with attribution
  {
    const r = await projectBucket({}, mockProjector, fakeWorld, idMap, { disposeAfter: false });
    ok(r.ok, "happy: ok");
    ok(r.edges.length === 4, `4 segments (got ${r.edges.length})`);
    const [p1, p2] = r.edges[0];
    ok(p1[0] === 0 && p1[1] === 0 && p2[0] === 1 && p2[1] === 0, "drop=1 yields XZ");
    ok(Array.isArray(r.edgeItems), "edgeItems present");
    ok(r.edgeItems[0] === 101 && r.edgeItems[1] === 101, "segments 0,1 → localId 101");
    ok(r.edgeItems[2] === 202 && r.edgeItems[3] === 202, "segments 2,3 → localId 202");
  }

  // 2. No group attribute → edgeItems null (caller falls back)
  {
    const noGroups = {
      visible: { attributes: { position: { array: positions } } },
    };
    const mp = { get: async () => noGroups, config: {} };
    const r = await projectBucket({}, mp, fakeWorld, idMap, { disposeAfter: false });
    ok(r.ok && r.edgeItems === null, "no group attr → edgeItems null");
  }

  // 3. Empty modelIdMap
  {
    const r = await projectBucket({}, mockProjector, fakeWorld, {}, {});
    ok(!r.ok && /no ids/.test(r.reason), "empty idMap → fail with reason");
  }

  // 4. Projector throws
  {
    const mp = { get: async () => { throw new Error("synth"); }, config: {} };
    const r = await projectBucket({}, mp, fakeWorld, idMap, {});
    ok(!r.ok && /synth/.test(r.reason), "throw propagates as reason");
  }

  // 5. Empty visible
  {
    const mp = {
      get: async () => ({
        visible: { attributes: { position: { array: new Float32Array() } } },
      }),
      config: {},
    };
    const r = await projectBucket({}, mp, fakeWorld, idMap, {});
    ok(!r.ok && /no visible/.test(r.reason), "empty visible → reason set");
  }

  // 6. Hidden parsing + attribution
  {
    const mp = {
      get: async () => ({
        visible: mockResult.visible,
        hidden: {
          attributes: {
            position: { array: new Float32Array([0, 1.5, 0, 2, 1.5, 0]) },
            group: { array: new Float32Array([1, 1]) },
          },
        },
        groups: mockResult.groups,
      }),
      config: {},
    };
    const r = await projectBucket({}, mp, fakeWorld, idMap, { includeHidden: true, disposeAfter: false });
    ok(r.ok && r.hiddenEdges.length === 1, "1 hidden segment");
    ok(r.hiddenEdgeItems?.[0] === 202, "hidden segment attributed to 202");
  }

  // 7. configureProjector: readonly Vector3 mutated via .copy()
  {
    const vec = { x: 0, y: -1, z: 0, copy(v) { this.x = v.x; this.y = v.y; this.z = v.z; } };
    const p = { config: { projectionDirection: vec }, get: async () => mockResult };
    configureProjector(p, { projectionDirection: { x: 0, y: 0, z: -1 }, nearPlane: -2, farPlane: 1.2 });
    ok(p.config.projectionDirection.z === -1, "projectionDirection via .copy()");
    ok(p.config.nearPlane === -2 && p.config.farPlane === 1.2, "near/far written");
  }

  // 8. dispose called on BufferGeometry-shaped results
  {
    let disposed = false;
    const mp = {
      get: async () => ({
        visible: {
          attributes: { position: { array: positions } },
          isBufferGeometry: true,
          dispose: () => { disposed = true; },
        },
      }),
      config: {},
    };
    await projectBucket({}, mp, fakeWorld, idMap, { disposeAfter: true });
    ok(disposed === true, "disposeAfter disposes bare BufferGeometry");
  }

  console.log(`[project] ${pass}/${pass + fail} tests passed`);
  return { pass, fail };
}
