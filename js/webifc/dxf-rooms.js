// ============================================================
// dxf-rooms.js — IFCSPACE polygons + labels for the DXF export engine
// ============================================================
// IMPORTANT: In this Fragments build `model.getSection(plane, ids)` does
// NOT honour the `ids` filter, and `getSection(plane)` skips IFCSPACE meshes
// entirely (regardless of visibility). So we bypass the section engine for
// rooms and slice the raw IFCSPACE triangle mesh ourselves via
// `model.getItemsGeometry([id])`.
//
// Per IFCSPACE:
//   1. Fetch mesh via model.getItemsGeometry — returns positions + indices
//      + per-sample transform; we bake to world space.
//   2. Slice the triangles at planeY = bbox.min.y + planeYOffset.
//   3. Each triangle straddling planeY contributes one edge segment.
//   4. Chain segments end-to-end into closed loops.
//   5. Largest CCW loop = outer ring; CW loops inside it = holes.
//   6. Read attributes (Number / Name / Area) per wizard Step 3 paths.
//   7. Format the area, build the label lines.
//   8. Return { polygon, label point, label lines, area, ... }.
//
// THREE is required (for transform baking). Caller passes it in.
// ============================================================

import { polylabel } from "./dxf-polylabel.js";
import {
  ensureCCW, ensureCW, polygonArea, signedArea, simplifyDP, closeRing,
} from "./dxf-geometry.js";

// ─── Public API ──────────────────────────────────────────────────────────────
/**
 * @param {object} args
 *   @param {object}  model              — Fragments model
 *   @param {Array}   spaceIds           — local IDs of IFCSPACE items
 *   @param {object}  THREE              — the THREE module (required for baking)
 *   @param {object}  config             — { selection, format } from wizard Step 3
 *   @param {number}  planeYOffset       — meters above space floor (default 0.1)
 *   @param {number}  simplifyTolerance  — DP tolerance (default 0.02 m)
 *   @param {number}  minAreaFilter      — drop tiny rings (default 0.5 m²)
 *   @param {number}  drop               — vertical axis (1=Y default, 2=Z, 0=X)
 *   @param {Function} onProgress?       — (done, total) => void
 *
 * @returns Promise<Array<RoomResult>>
 */
export async function buildRooms({
  model,
  spaceIds,
  THREE,
  config = {},
  planeYOffset = 0.1,
  simplifyTolerance = 0.02,
  minAreaFilter = 0.5,
  drop = 1,
  storeyZBand = null,
  onProgress = null,
}) {
  if (!model || typeof model.getItemsData !== "function") {
    throw new Error("rooms.buildRooms: model is invalid");
  }
  if (!THREE) {
    throw new Error("rooms.buildRooms: THREE is required for mesh baking");
  }
  if (typeof model.getItemsGeometry !== "function") {
    throw new Error("rooms.buildRooms: model.getItemsGeometry is unavailable");
  }

  const ids = Array.isArray(spaceIds)
    ? spaceIds.filter(Number.isFinite)
    : [...(spaceIds || [])];
  if (ids.length === 0) return [];

  // Batch attribute + bbox lookups
  const meta = await fetchRoomMetadata(model, ids, config.selection || {});
  const bboxMap = await fetchBoundingBoxes(model, ids);

  // Batch geometry fetch — one call, multiple meshes
  let geomData;
  try {
    geomData = await model.getItemsGeometry(ids);
  } catch (err) {
    console.warn("[rooms] getItemsGeometry failed:", err?.message || err);
    geomData = null;
  }

  // Pre-bake model matrix (TOE applies project CRS / offset here)
  const modelMx = new THREE.Matrix4();
  if (model.object?.matrixWorld) {
    model.object.updateMatrixWorld(true);
    modelMx.copy(model.object.matrixWorld);
  }

  // Area display mode from the wizard's area selection:
  //   "__auto__" (or unset) → compute from the room polygon
  //   a real path           → read that IFC attribute
  //   null / ""             → no area line at all
  const areaSel = (config.selection || {}).area;
  const areaMode = !areaSel ? "none" : (areaSel === "__auto__" ? "auto" : "path");

  const results = new Array(ids.length);
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    const bbox = bboxMap.get(id) || null;
    const m = meta.get(id) || {};
    const samples = geomData?.[i];

    onProgress?.(i, ids.length);

    results[i] = buildOneRoom({
      id, bbox, meta: m, samples,
      THREE, modelMx,
      planeYOffset, simplifyTolerance, minAreaFilter, drop,
      storeyZBand,
      formatCfg: config.format || {},
      areaMode,
    });
  }
  onProgress?.(ids.length, ids.length);
  return results;
}

// ─── Per-space pipeline ──────────────────────────────────────────────────────
function buildOneRoom({
  id, bbox, meta, samples,
  THREE, modelMx,
  planeYOffset, simplifyTolerance, minAreaFilter, drop,
  storeyZBand,
  formatCfg,
  areaMode = "auto",
}) {
  // Bake first — geometry is the authoritative source of bounds.
  // IFCSPACE is default-hidden in Fragments and model.getBoxes often returns
  // empty/missing bboxes for it, even though getItemsGeometry returns full
  // meshes. Compute bbox from baked positions whenever the input bbox is
  // unusable, so missing-bbox spaces still render.
  const baked = bakeSamples(samples, modelMx, THREE);
  if (!baked || baked.indices.length < 3) {
    return failed(id, "no mesh from getItemsGeometry", meta);
  }

  const usableInputBbox =
    bbox &&
    !(typeof bbox.isEmpty === "function" && bbox.isEmpty()) &&
    Number.isFinite(bbox.min?.y) &&
    Number.isFinite(bbox.max?.y);

  const effectiveBbox = usableInputBbox
    ? bbox
    : bboxFromPositions(baked.positions);

  const planeY = pickPlaneY(effectiveBbox, drop, planeYOffset);
  if (planeY === null) {
    return failed(id, "no bounding box — cannot place cut plane", meta);
  }

  // Drop spaces whose vertical extent doesn't overlap the storey Z-band.
  // Needed when dxf-engine.js synthesizes an all-spaces bucket as a fallback —
  // without this filter, every space in the model lands in every storey.
  if (storeyZBand) {
    const sMin = effectiveBbox.min?.y;
    const sMax = effectiveBbox.max?.y;
    const { bottomZ, topZ } = storeyZBand;
    const EPS = 1e-4;
    if (
      Number.isFinite(sMin) && Number.isFinite(sMax) &&
      Number.isFinite(bottomZ) && Number.isFinite(topZ) &&
      !(sMax > bottomZ + EPS && sMin < topZ - EPS)
    ) {
      return failed(id, "outside storey Z-band", meta);
    }
  }

  // Slice the mesh at planeY → list of 2D edge segments.
  const segments = sliceMeshAtPlane(baked.positions, baked.indices, planeY, drop);

  // Chain segments into closed loops.
  let loops = chainSegmentsIntoLoops(segments);
  if (loops.length === 0) {
    return failed(id, `${segments.length} edges produced no closed loop`, meta);
  }

  // Simplify + annotate signed area
  if (simplifyTolerance > 0) {
    loops = loops.map((l) => ({
      ...l,
      points: simplifyDP(l.points, simplifyTolerance),
    }));
  }
  loops = loops
    .map((l) => ({ ...l, signedArea: signedArea(l.points) }))
    .filter((l) => l.points.length >= 3);

  if (loops.length === 0) {
    return failed(id, "no loops after chaining", meta);
  }

  // Pick the largest loop (by absolute area) as the outer ring, regardless
  // of winding. Some IFC authoring tools export IFCSPACE meshes with
  // inverted normals, so the slice yields all-CW loops — the conventional
  // "CCW = outer" assumption breaks. ensureCCW normalises orientation
  // downstream.
  loops.sort((a, b) => Math.abs(b.signedArea) - Math.abs(a.signedArea));
  const outerLoop = loops[0];

  if (Math.abs(outerLoop.signedArea) < minAreaFilter) {
    return failed(
      id,
      `outer ring area ${outerLoop.signedArea.toFixed(3)} below filter`,
      meta,
    );
  }

  // Holes: every other loop whose centroid lies inside the outer ring,
  // regardless of winding direction.
  const holes = loops.slice(1)
    .filter((h) => isPointInside(centroidOf(h.points), outerLoop.points))
    .map((h) => ensureCW(closeRing(h.points)));

  const outerPts = ensureCCW(closeRing(outerLoop.points));
  const poly = [stripClosingDup(outerPts), ...holes.map(stripClosingDup)];
  const pole = polylabel(poly, Math.max(0.05, simplifyTolerance * 2));

  let area = polygonArea(outerPts);
  for (const h of holes) area -= polygonArea(h);
  if (area < 0) area = 0;

  const labelLines = buildLabelLines({
    rawNumber: meta.number,
    rawName: meta.name,
    rawArea: meta.area,
    fallbackArea: area,
    formatCfg,
    areaMode,
  });

  return {
    id, ok: true,
    outer: outerPts,
    holes,
    area,
    labelPoint: { x: pole.x, y: pole.y },
    labelLines,
    raw: { number: meta.number, name: meta.name, area: meta.area },
  };
}

function failed(id, reason, meta) {
  return {
    id, ok: false, reason,
    outer: [], holes: [], area: 0,
    labelPoint: { x: 0, y: 0 },
    labelLines: [],
    raw: { number: meta?.number, name: meta?.name, area: meta?.area },
  };
}

// ─── Mesh baking ─────────────────────────────────────────────────────────────
// `samples` is whatever getItemsGeometry returned for one item; the shape
// commonly is `[ { positions, indices, transform }, ... ]` but can also be
// nested. We walk it, bake each sample's transform × model.matrixWorld onto
// every vertex, and return one flat positions + sequential index buffer.
function bakeSamples(samples, modelMx, THREE) {
  if (!samples) return null;

  // Collect every record carrying `positions`.
  const records = [];
  (function visit(x, depth = 0) {
    if (!x || depth > 6 || typeof x !== "object") return;
    if (x.positions) records.push(x);
    if (Array.isArray(x)) {
      for (const c of x) visit(c, depth + 1);
      return;
    }
    for (const v of Object.values(x)) {
      if (v && typeof v === "object") visit(v, depth + 1);
    }
  })(samples);

  if (records.length === 0) return null;

  const allPos = [];
  const allIdx = [];
  let vOff = 0;

  const v = new THREE.Vector3();
  const sampleMx = new THREE.Matrix4();
  const worldMx = new THREE.Matrix4();

  for (const r of records) {
    const posArr = r.positions instanceof Float32Array
      ? r.positions
      : new Float32Array(r.positions);

    const rawIdx = r.indices;
    const idxArr = rawIdx
      ? (rawIdx instanceof Uint32Array || rawIdx instanceof Uint16Array
        ? rawIdx
        : new Uint32Array(rawIdx))
      : null;

    sampleMx.identity();
    const xf = r.transform || r.matrix;
    if (xf?.elements?.length === 16) sampleMx.fromArray(xf.elements);
    else if (xf?.length === 16) sampleMx.fromArray(xf);

    worldMx.copy(modelMx).multiply(sampleMx);

    const vCount = posArr.length / 3;
    for (let j = 0; j < vCount; j++) {
      v.set(posArr[j * 3], posArr[j * 3 + 1], posArr[j * 3 + 2])
        .applyMatrix4(worldMx);
      allPos.push(v.x, v.y, v.z);
    }

    if (idxArr) {
      for (let j = 0; j < idxArr.length; j++) allIdx.push(idxArr[j] + vOff);
    } else {
      for (let j = 0; j < vCount; j++) allIdx.push(j + vOff);
    }
    vOff += vCount;
  }

  if (allPos.length === 0) return null;
  return {
    positions: new Float32Array(allPos),
    indices: new Uint32Array(allIdx),
  };
}

// ─── Mesh-plane slicing ──────────────────────────────────────────────────────
// For every triangle, classify its 3 vertices as above/below planeY along the
// `drop` axis. If they straddle the plane, the triangle's intersection with
// the plane is a single line segment whose endpoints are linear interpolations
// of two edges. Returns segments in 2D drop-projected coords.
function sliceMeshAtPlane(positions, indices, planeY, drop) {
  const segments = [];

  // Helper closures keyed by drop axis.
  const vAt = (i) => {
    const base = i * 3;
    if (drop === 1) return positions[base + 1]; // Y
    if (drop === 2) return positions[base + 2]; // Z
    return positions[base];                     // X
  };
  // 2D projection MUST match dxf-section.js's vertexToXY so polygons render
  // identically against wall projections.
  const xyAt = (i) => {
    const base = i * 3;
    if (drop === 1) return [positions[base], -positions[base + 2]]; // (x, -z)
    if (drop === 2) return [positions[base], positions[base + 1]];  // (x, y)
    return [positions[base + 1], positions[base + 2]]; // (y, z)
  };

  const EPS = 1e-9;
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const ia = indices[i], ib = indices[i + 1], ic = indices[i + 2];
    const ya = vAt(ia), yb = vAt(ib), yc = vAt(ic);

    // Strict above/below; vertices exactly on the plane go to "below" so
    // a coplanar triangle never produces zero-length edges twice.
    const aA = ya > planeY + EPS;
    const aB = yb > planeY + EPS;
    const aC = yc > planeY + EPS;
    const aboveCount = (aA ? 1 : 0) + (aB ? 1 : 0) + (aC ? 1 : 0);
    if (aboveCount === 0 || aboveCount === 3) continue;

    const pts = [];
    if (aA !== aB) pts.push(interp(ia, ib, ya, yb, planeY, xyAt));
    if (aB !== aC) pts.push(interp(ib, ic, yb, yc, planeY, xyAt));
    if (aC !== aA) pts.push(interp(ic, ia, yc, ya, planeY, xyAt));

    if (pts.length !== 2) continue;
    if (eqPt(pts[0], pts[1])) continue; // degenerate
    segments.push(pts);
  }

  return segments;
}

function interp(i1, i2, y1, y2, planeY, xyAt) {
  const t = (planeY - y1) / (y2 - y1);
  const a = xyAt(i1), b = xyAt(i2);
  return [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
}

// ─── Segment chaining ────────────────────────────────────────────────────────
// Quantises endpoints by a small grid so floating-point seams still connect.
// Walks segments end-to-end, building closed loops.
function chainSegmentsIntoLoops(segments) {
  if (segments.length === 0) return [];
  const TOL = 1e-4;
  const key = (p) =>
    Math.round(p[0] / TOL) + "," + Math.round(p[1] / TOL);

  // adjacency: endpoint key → array of { segIdx, otherPt }
  const adj = new Map();
  const add = (k, entry) => {
    if (!adj.has(k)) adj.set(k, []);
    adj.get(k).push(entry);
  };
  for (let i = 0; i < segments.length; i++) {
    const [a, b] = segments[i];
    add(key(a), { idx: i, other: b, self: a });
    add(key(b), { idx: i, other: a, self: b });
  }

  const used = new Uint8Array(segments.length);
  const loops = [];

  for (let start = 0; start < segments.length; start++) {
    if (used[start]) continue;
    used[start] = 1;

    const [a0, b0] = segments[start];
    const loop = [a0, b0];
    let head = b0;

    let guard = 0;
    while (guard++ < segments.length * 4) {
      const candidates = adj.get(key(head)) || [];
      let nextIdx = -1, nextPt = null;
      for (const c of candidates) {
        if (used[c.idx]) continue;
        if (!eqPt(c.self, head)) continue;
        nextIdx = c.idx;
        nextPt = c.other;
        break;
      }
      if (nextIdx < 0) break;
      used[nextIdx] = 1;
      loop.push(nextPt);
      head = nextPt;
      if (eqKey(key(head), key(a0))) break;
    }

    const closed = eqKey(key(head), key(a0));
    if (closed && loop.length >= 4) {
      loops.push({ points: loop.slice(0, -1), closed: true });
    }
  }

  return loops;
}

function eqKey(a, b) { return a === b; }
function eqPt(a, b) {
  return Math.abs(a[0] - b[0]) < 1e-7 && Math.abs(a[1] - b[1]) < 1e-7;
}

// ─── Plane Y selection ───────────────────────────────────────────────────────
function pickPlaneY(bbox, drop, offset) {
  if (!bbox) return null;
  const minComp = bbox.min || bbox[0];
  if (!minComp) return null;
  const v = Array.isArray(minComp)
    ? minComp[drop]
    : (drop === 0 ? minComp.x : drop === 1 ? minComp.y : minComp.z);
  if (!Number.isFinite(v)) return null;
  return v + offset;
}

// Geometry-derived bbox fallback. Walks the flat positions buffer once.
function bboxFromPositions(positions) {
  if (!positions || positions.length < 3) return null;
  let mnx = Infinity, mny = Infinity, mnz = Infinity;
  let mxx = -Infinity, mxy = -Infinity, mxz = -Infinity;
  for (let i = 0; i + 2 < positions.length; i += 3) {
    const x = positions[i], y = positions[i + 1], z = positions[i + 2];
    if (x < mnx) mnx = x; if (x > mxx) mxx = x;
    if (y < mny) mny = y; if (y > mxy) mxy = y;
    if (z < mnz) mnz = z; if (z > mxz) mxz = z;
  }
  if (!Number.isFinite(mnx)) return null;
  return { min: { x: mnx, y: mny, z: mnz }, max: { x: mxx, y: mxy, z: mxz } };
}

// ─── Bounding box fetch (preserved from previous dxf-rooms.js) ───────────────────
async function fetchBoundingBoxes(model, ids) {
  const out = new Map();
  if (!ids.length) return out;

  if (typeof model.getBoxes === "function") {
    try {
      const raw = await model.getBoxes(ids);
      const arr = Array.isArray(raw) ? raw : [raw];
      for (let i = 0; i < ids.length; i++) {
        const b = arr[i];
        if (!b) continue;
        if (typeof b.isEmpty === "function" && b.isEmpty()) continue;
        out.set(ids[i], b);
      }
      if (out.size > 0) return out;
    } catch (err) {
      console.warn("[rooms] model.getBoxes failed:", err?.message || err);
    }
  }

  if (typeof model.getItemsBoundingBoxes === "function") {
    try {
      const result = await model.getItemsBoundingBoxes(ids);
      ingestBoundingBoxes(result, ids, out);
      if (out.size > 0) return out;
    } catch (err) {
      console.warn("[rooms] getItemsBoundingBoxes failed:", err?.message || err);
    }
  }

  if (typeof model.getItemBoundingBox === "function") {
    for (const id of ids) {
      try {
        const b = await model.getItemBoundingBox(id);
        if (b) out.set(id, b);
      } catch { /* skip */ }
    }
    return out;
  }

  return out;
}

function ingestBoundingBoxes(result, ids, out) {
  if (!result) return;
  if (result instanceof Map) {
    for (const [k, v] of result) out.set(Number(k), v);
    return;
  }
  if (Array.isArray(result)) {
    for (let i = 0; i < ids.length; i++) {
      if (result[i]) out.set(ids[i], result[i]);
    }
    return;
  }
  if (typeof result === "object") {
    for (const [k, v] of Object.entries(result)) out.set(Number(k), v);
  }
}

// ─── Metadata fetch (preserved from previous dxf-rooms.js) ───────────────────────
async function fetchRoomMetadata(model, ids, selection) {
  const map = new Map();
  if (!ids.length) return map;

  let data;
  try {
    data = await model.getItemsData(ids, {
      attributesDefault: true,
      relations: {
        IsDefinedBy: { attributes: true, relations: true },
        HasPropertySets: { attributes: true, relations: true },
      },
    });
  } catch (err) {
    console.warn("[rooms] metadata fetch failed:", err?.message || err);
    return map;
  }

  for (let i = 0; i < ids.length; i++) {
    const item = data?.[i];
    if (!item) {
      map.set(ids[i], { number: null, name: null, area: null });
      continue;
    }
    map.set(ids[i], {
      number: selection.number ? readPathFromItem(item, selection.number) : null,
      name: selection.name ? readPathFromItem(item, selection.name) : null,
      area: (selection.area && selection.area !== "__auto__") ? readPathFromItem(item, selection.area) : null,
    });
  }
  return map;
}

export function readPathFromItem(item, path) {
  if (!item || typeof path !== "string" || !path) return null;
  const dot = path.indexOf(".");
  if (dot === -1) return unwrapAny(item[path]);
  const psetName = path.slice(0, dot);
  const propName = path.slice(dot + 1);

  const psets = [];
  if (Array.isArray(item.IsDefinedBy)) psets.push(...item.IsDefinedBy);
  if (Array.isArray(item.HasPropertySets)) psets.push(...item.HasPropertySets);

  for (const ps of flattenPsets(psets)) {
    if (!ps) continue;
    const name = unwrapAny(ps.Name);
    if (name !== psetName) continue;
    const props = (Array.isArray(ps.HasProperties) && ps.HasProperties)
      || (Array.isArray(ps.Quantities) && ps.Quantities)
      || [];
    for (const prop of props) {
      if (!prop) continue;
      const pn = unwrapAny(prop.Name);
      if (pn !== propName) continue;
      return extractPropValue(prop);
    }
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

// ─── Geometry helpers ────────────────────────────────────────────────────────
function isPointInside(pt, ring) {
  if (!ring || ring.length < 3) return false;
  let inside = false;
  for (let i = 0, n = ring.length, j = n - 1; i < n; j = i++) {
    const a = ring[i], b = ring[j];
    if (
      (a[1] > pt[1]) !== (b[1] > pt[1]) &&
      pt[0] < ((b[0] - a[0]) * (pt[1] - a[1])) / (b[1] - a[1]) + a[0]
    ) inside = !inside;
  }
  return inside;
}

function centroidOf(points) {
  let x = 0, y = 0;
  const n = points.length;
  for (const p of points) { x += p[0]; y += p[1]; }
  return [x / n, y / n];
}

function stripClosingDup(ring) {
  if (ring.length < 2) return ring.slice();
  const first = ring[0], last = ring[ring.length - 1];
  if (first[0] === last[0] && first[1] === last[1]) return ring.slice(0, -1);
  return ring.slice();
}

// ─── Label formatting ────────────────────────────────────────────────────────
function buildLabelLines({ rawNumber, rawName, rawArea, fallbackArea, formatCfg, areaMode = "auto" }) {
  const lines = [];

  const numStr = rawNumber == null ? "" : String(rawNumber).trim();
  const nameStr = rawName == null ? "" : String(rawName).trim();

  let line1 = "";
  if (numStr && nameStr) line1 = `${numStr} ${nameStr}`;
  else if (numStr) line1 = numStr;
  else if (nameStr) line1 = nameStr;
  if (line1) lines.push(line1);

  // "none" → no area line at all (not even the polygon-calculated value).
  if (areaMode === "none") return lines;

  let areaVal = null;
  if (areaMode === "path") {
    // Read value; fall back to the polygon area only if the attribute is missing.
    areaVal = (typeof rawArea === "number" && Number.isFinite(rawArea))
      ? rawArea
      : (Number.isFinite(fallbackArea) ? fallbackArea : null);
  } else {
    // "auto" → always the polygon-calculated area.
    areaVal = Number.isFinite(fallbackArea) ? fallbackArea : null;
  }

  if (areaVal != null) {
    const txt = formatAreaValue(areaVal, formatCfg || {});
    const suffix = (formatCfg?.showUnit && formatCfg?.unitSuffix)
      ? " " + formatCfg.unitSuffix
      : "";
    if (txt) lines.push(txt + suffix);
  }

  return lines;
}

export function formatAreaValue(raw, fmt) {
  if (raw == null) return "";
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return String(raw);

  const decimals = Math.max(0, Math.min(4, (fmt.decimals | 0) || 0));
  const decimal = fmt.decimal || ".";
  const thousands = fmt.thousands || "";

  const fixed = n.toFixed(decimals);
  const [intPart, decPart] = fixed.split(".");
  const intGrouped = thousands
    ? intPart.replace(/\B(?=(\d{3})+(?!\d))/g, thousands)
    : intPart;
  return decPart ? intGrouped + decimal + decPart : intGrouped;
}