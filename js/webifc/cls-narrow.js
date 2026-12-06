// cls-narrow.js - Triangle-precise clash verification (narrow phase)
//
// The broad phase tests world-axis-aligned boxes. On buildings rotated to the
// world axes (this site: ~43 deg), a long thin wall's AABB is a huge diagonal
// band, and small elements inside the band but METERS from the wall register
// as clashes (observed: 675 mm "depth" between elements ~50 m apart - pure
// phantom). No box-level heuristic can separate those from real hits, so
// every broad-phase candidate is verified here against the actual
// tessellated geometry.
//
// Mesh acquisition (v5, aligned with the proven dxf-rooms pipeline):
//   1. model.getItemsGeometry(localIds) is the ONLY mesh source. Vendor
//      source (fragments 3.4.x) confirms it returns MeshData[][]:
//      { transform: Matrix4, positions, indices, normals, ... } per
//      element, positions LOCAL, transform column-major to model space.
//      getSubsetBuffer was removed: it returns a serialized fragments
//      model (flatbuffer), not triangles, and threw in the worker.
//   2. The return shape can vary by build and CAN BE NESTED, so every
//      object carrying `positions` is collected recursively (depth 6),
//      exactly like dxf-rooms.bakeSamples. Records without indices are
//      treated as triangle soup, not skipped.
//   3. Each record's transform is applied column-major (THREE convention,
//      proven by the dxf modules). Composition with the model root's
//      matrixWorld is tried as an additional interpretation; row-major and
//      identity remain as fallbacks for baked-coordinate builds.
//   4. Per-element calibration gate: the built mesh must land on the
//      element's own model.getBoxes box, else the mesh is declared
//      unavailable (an honestly-unverified candidate beats a garbage
//      verdict).
//   5. Failures are NOT cached. Only successful meshes enter the budgeted
//      cache, so the next run retries instead of replaying a stale failure.
//
// Pipeline per candidate pair (unchanged since v3):
//   1. fetch + world-transform both elements' triangles (cached per model)
//   2. keep only triangles intersecting the pair's box-overlap region
//   3. tri-tri intersection over the survivors (Moller) -> surface contact
//   4. no surface contact -> containment test (ray parity) for fully
//      embedded elements
//   5. contact -> depth/volume/center recomputed from the penetration
//      point cloud; no contact -> candidate discarded (phantom)

// ---------------------------------------------------------------
// 4x4 transforms (column-major = THREE.Matrix4.elements layout)
// ---------------------------------------------------------------

function mat16Of(t) {
  if (!t) return null;
  if (Array.isArray(t) && t.length === 16) return t;
  if (t.elements?.length === 16) return [...t.elements];
  if (ArrayBuffer.isView(t) && t.length === 16) return [...t];
  return null;
}

// out = a * b, both column-major
function mulMat16(a, b) {
  const out = new Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] =
        a[r] * b[c * 4] +
        a[4 + r] * b[c * 4 + 1] +
        a[8 + r] * b[c * 4 + 2] +
        a[12 + r] * b[c * 4 + 3];
    }
  }
  return out;
}

function isIdentity16(m) {
  for (let i = 0; i < 16; i++) {
    const want = i % 5 === 0 ? 1 : 0;
    if (Math.abs(m[i] - want) > 1e-9) return false;
  }
  return true;
}

function applyMat16(p, m, colMajor) {
  const [x, y, z] = p;
  if (colMajor) {
    return [
      m[0] * x + m[4] * y + m[8] * z + m[12],
      m[1] * x + m[5] * y + m[9] * z + m[13],
      m[2] * x + m[6] * y + m[10] * z + m[14],
    ];
  }
  return [
    m[0] * x + m[1] * y + m[2] * z + m[3],
    m[4] * x + m[5] * y + m[6] * z + m[7],
    m[8] * x + m[9] * y + m[10] * z + m[11],
  ];
}

// ---------------------------------------------------------------
// record collection: recursive walk over whatever getItemsGeometry
// returned for ONE element (dxf-rooms.bakeSamples pattern). Shapes
// seen in the wild: [{positions,...}], [[{...}]], [{geometries:[...]}]
// ---------------------------------------------------------------
function collectRecords(sample) {
  const records = [];
  (function visit(x, depth) {
    if (!x || depth > 6 || typeof x !== "object") return;
    if (ArrayBuffer.isView(x)) return; // never walk into typed arrays
    if (x.positions?.length) {
      records.push(x);
      return;
    }
    if (Array.isArray(x)) {
      for (const c of x) visit(c, depth + 1);
      return;
    }
    for (const v of Object.values(x)) {
      if (v && typeof v === "object") visit(v, depth + 1);
    }
  })(sample, 0);
  return records;
}

// ---------------------------------------------------------------
// triangle building under one transform interpretation.
// modes: "col"      - record transform, column-major
//        "colWorld" - modelMatrixWorld * record transform, column-major
//        "row"      - record transform, row-major
//        "identity" - positions used as-is (baked coordinates)
// A record whose transform cannot be decoded falls back to identity
// for that record (dxf behavior), except in colWorld where the model
// matrix alone is applied.
// ---------------------------------------------------------------
function buildTris(records, mode, modelM) {
  let total = 0;
  for (const g of records) {
    if (!g?.positions?.length) continue;
    total += g.indices?.length
      ? Math.floor(g.indices.length / 3)
      : Math.floor(g.positions.length / 9);
  }
  const tris = new Float64Array(total * 9);
  let w = 0;
  for (const g of records) {
    const pos = g.positions;
    if (!pos?.length) continue;
    let m = mode === "identity" ? null : mat16Of(g.transform || g.matrix);
    let col = mode !== "row";
    if (mode === "colWorld") {
      m = m ? mulMat16(modelM, m) : modelM;
      col = true;
    }
    const emit = (o) => {
      if (m) {
        const p = applyMat16([pos[o], pos[o + 1], pos[o + 2]], m, col);
        tris[w++] = p[0];
        tris[w++] = p[1];
        tris[w++] = p[2];
      } else {
        tris[w++] = pos[o];
        tris[w++] = pos[o + 1];
        tris[w++] = pos[o + 2];
      }
    };
    if (g.indices?.length) {
      const idx = g.indices;
      const nTri = Math.floor(idx.length / 3);
      for (let t = 0; t < nTri * 3; t++) emit(idx[t] * 3);
    } else {
      const nTri = Math.floor(pos.length / 9);
      for (let v = 0; v < nTri * 3; v++) emit(v * 3);
    }
  }
  return { tris: w === tris.length ? tris : tris.subarray(0, w), count: w / 9 };
}

function boxCenterDelta(a, b) {
  const dx = (a.min.x + a.max.x) / 2 - (b.min.x + b.max.x) / 2;
  const dy = (a.min.y + a.max.y) / 2 - (b.min.y + b.max.y) / 2;
  const dz = (a.min.z + a.max.z) / 2 - (b.min.z + b.max.z) / 2;
  return Math.hypot(dx, dy, dz);
}

function bboxOfTris(tris) {
  const bb = { min: { x: Infinity, y: Infinity, z: Infinity }, max: { x: -Infinity, y: -Infinity, z: -Infinity } };
  for (let i = 0; i < tris.length; i += 3) {
    if (tris[i] < bb.min.x) bb.min.x = tris[i];
    if (tris[i] > bb.max.x) bb.max.x = tris[i];
    if (tris[i + 1] < bb.min.y) bb.min.y = tris[i + 1];
    if (tris[i + 1] > bb.max.y) bb.max.y = tris[i + 1];
    if (tris[i + 2] < bb.min.z) bb.min.z = tris[i + 2];
    if (tris[i + 2] > bb.max.z) bb.max.z = tris[i + 2];
  }
  return bb;
}

function diagOf(b) {
  return Math.hypot(b.max.x - b.min.x, b.max.y - b.min.y, b.max.z - b.min.z) || 1;
}

function describeTransform(t) {
  try {
    if (t == null) return "null";
    if (Array.isArray(t)) {
      return `Array(${t.length}) [${t.slice(0, 8).map((v) => (typeof v === "number" ? v.toFixed(3) : typeof v)).join(", ")}${t.length > 8 ? ", …" : ""}]`;
    }
    if (ArrayBuffer.isView(t)) {
      return `${t.constructor.name}(${t.length}) [${[...t].slice(0, 8).map((v) => v.toFixed(3)).join(", ")}${t.length > 8 ? ", …" : ""}]`;
    }
    if (typeof t === "object") {
      const keys = Object.keys(t);
      const sample = keys.slice(0, 6).map((k) => {
        const v = t[k];
        if (typeof v === "number") return `${k}:${v.toFixed(3)}`;
        if (Array.isArray(v) || ArrayBuffer.isView(v)) return `${k}:[${v.length}]`;
        if (v && typeof v === "object") return `${k}:{${Object.keys(v).slice(0, 4).join(",")}}`;
        return `${k}:${typeof v}`;
      });
      return `${t.constructor?.name || "Object"} keys(${keys.length}): ${sample.join(", ")}`;
    }
    return typeof t;
  } catch (e) {
    return "unprintable";
  }
}

// ---------------------------------------------------------------
// per-element calibration: try every interpretation, keep the one
// whose bbox center lands closest to the element's engine box; if
// even the best misses the gate, the mesh is declared unavailable.
// diag aggregates counts + a capped number of decoder-facts details.
// ---------------------------------------------------------------
function meshForElement(records, refBox, modelM, diag, localId) {
  if (!records.length) {
    diag.empty++;
    if (diag.details.length < 2)
      diag.details.push(`localId ${localId}: no positions records in getItemsGeometry result`);
    return null;
  }
  const modes = modelM
    ? ["col", "colWorld", "row", "identity"]
    : ["col", "row", "identity"];
  let best = null;
  const modeDeltas = {};
  for (const mode of modes) {
    const m = buildTris(records, mode, modelM);
    if (!m.count) {
      diag.empty++;
      if (diag.details.length < 2)
        diag.details.push(`localId ${localId}: no triangles after build (records: ${records.length})`);
      return null;
    }
    if (!refBox?.min) return m; // no reference: take the first interpretation
    const bb = bboxOfTris(m.tris);
    const d = boxCenterDelta(bb, refBox);
    modeDeltas[mode] = d;
    diag.modesBuilt = (diag.modesBuilt || 0) + 1;
    if (!best || d < best.d) best = { m, d, bb };
    if (best.d < 1e-6) break; // exact hit
  }
  const tol = Math.max(0.5, diagOf(refBox) * 0.5);
  if (best && best.d <= tol) return best.m;
  diag.rejected++;
  if (diag.details.length < 2) {
    const g = records.find((p) => p?.positions?.length) || records[0] || {};
    diag.details.push(
      `localId ${localId}: REJECTED - transform ${describeTransform(g.transform || g.matrix)}` +
      ` | mode deltas (m): ${Object.entries(modeDeltas).map(([k, v]) => `${k}=${v.toFixed(2)}`).join(" ")}` +
      ` | refBox center ${refBox?.min ? [
        ((refBox.min.x + refBox.max.x) / 2).toFixed(2),
        ((refBox.min.y + refBox.max.y) / 2).toFixed(2),
        ((refBox.min.z + refBox.max.z) / 2).toFixed(2),
      ].join(",") : "none"}`,
    );
  }
  return null;
}

// ---------------------------------------------------------------
// mesh cache: (model, localId) -> { tris, count }; budgeted.
// Successful meshes only - failures are retried on the next run.
//
// CRITICAL: a mesh needed by the CURRENT run must never be evicted
// before the per-candidate loop reads it. The old code evicted
// mid-fetch against a module-global triangle counter that only ever
// grew (never reset, summed both models), so on a large model the
// budget was breached during fetch and early meshes were dropped
// before use - the per-candidate lookup then missed and the pair
// fell through to box-only. That single bug produced the entire
// fixed "box only" population. Fix: eviction happens ONLY at the
// start of a verify (trimIdleCaches), never during a fetch, and the
// live triangle total is recomputed from the maps rather than
// accumulated across runs.
// ---------------------------------------------------------------
const _meshCache = new WeakMap();
const _cacheModels = new Set(); // models with a live cache map (for trim)
// v10.2: 4M was sized for one pair; a federated matrix with a 27M-tri
// ARC model trimmed it between every pair, re-fetching (tens of seconds)
// and minting NEW mesh objects, which the workers then received again
// (new uid = new copy). Idle budget now bounds memory in the tens of
// millions of triangles; the models of the run in progress stay
// exempt as before.
// ---- memory budgets (v11.5): sized from the device, not a constant.
// A 60M-triangle main cache (~2.2 GB of Float32) plus worker caches
// killed 8 GB machines with "Array buffer allocation failed" in the
// middle of a matrix. navigator.deviceMemory (GB, capped at 8 by the
// browser) drives both budgets; override with localStorage
// "cls.memBudgetGB" when a machine is known to have more.
function deviceGB() {
  try {
    const o = typeof localStorage !== "undefined" && localStorage.getItem("cls.memBudgetGB");
    if (o && isFinite(Number(o)) && Number(o) > 0) return Number(o);
  } catch (e) { /* private mode */ }
  const d = typeof navigator !== "undefined" && navigator.deviceMemory;
  return isFinite(d) && d > 0 ? d : 4;
}
// triangles: ~36 B each as Float32 on the main thread; workers hold
// the same tris again plus boxes + BVH (~70 B/tri). Spend roughly 12%
// of RAM on the main cache and 18% on the workers in total.
export function memoryBudgets() {
  const gb = deviceGB();
  // main-thread meshes are Float64Array (buildTris): 9 doubles = 72 B/tri.
  // The old 36 B estimate let the cache grow to TWICE its intended size.
  // v14: also capped at 25% of the PAGE heap limit (Chrome ~4 GB, any
  // RAM). Sized from RAM alone (16 GB -> 27M tris, ~1.9 GB) the cache kept
  // the heap above the 60% guard, so every pair of a matrix dropped it.
  let heapCap = Infinity;
  try {
    const lim = typeof performance !== "undefined" && performance.memory?.jsHeapSizeLimit;
    if (Number.isFinite(lim) && lim > 0) heapCap = Math.round((lim * 0.25) / 72);
  } catch (e) { /* not Chrome */ }
  const mainTris = Math.max(4_000_000, Math.min(Math.round((gb * 0.12 * 1e9) / 72), heapCap));
  const workerTotalTris = Math.max(4_000_000, Math.round((gb * 0.18 * 1e9) / 70));
  return { gb, mainTris, workerTotalTris };
}
const MESH_BUDGET_TRIS = () => memoryBudgets().mainTris;

function meshMapOf(model) {
  let m = _meshCache.get(model);
  if (!m) {
    m = new Map();
    _meshCache.set(model, m);
    _cacheModels.add(model);
  }
  return m;
}

function liveTris() {
  let total = 0;
  for (const model of _cacheModels) {
    const m = _meshCache.get(model);
    if (!m) { _cacheModels.delete(model); continue; }
    for (const v of m.values()) total += v.count || 0;
  }
  return total;
}

// Trim cached meshes BETWEEN runs only, never during one. Models used
// by the run in progress are exempt so nothing the run needs is dropped.
function trimIdleCaches(keepModels) {
  const budget = MESH_BUDGET_TRIS();
  if (liveTris() <= budget) return;
  for (const model of _cacheModels) {
    if (keepModels.has(model)) continue;
    const m = _meshCache.get(model);
    if (m) m.clear();
    if (liveTris() <= budget) return;
  }
}
// drop EVERYTHING the clash engine holds (main mesh caches + worker pool
// with its caches). Called after an allocation failure before a retry,
// and before memory-hungry exports.
// Drop the main-thread meshes of every model NOT in keepModels, whatever
// the budget. A whole-matrix run calls it between pairs: meshes of models
// the next pair does not use are only memory pressure (they re-fetch on
// demand). Unlike releaseClashMemory the worker pool stays alive.
export function trimClashCaches(keepModels) {
  const keep = keepModels instanceof Set ? keepModels : new Set(keepModels || []);
  for (const model of _cacheModels) {
    if (keep.has(model)) continue;
    const m = _meshCache.get(model);
    if (m) m.clear();
  }
}

// triangles held by the main-thread mesh caches (all models)
export function clashCacheTris() { return liveTris(); }

export function releaseClashMemory() {
  for (const model of _cacheModels) { const m = _meshCache.get(model); if (m) m.clear(); }
  killPool();
}

// ---------------------------------------------------------------
// NOTE on getSubsetBuffer: the vendor source (fragments 3.4.x,
// index.mjs + Worker/worker.mjs) shows getSubsetBuffer(localIds,
// raw) returns a SERIALIZED FRAGMENTS MODEL (flatbuffer, pako-
// deflated), not triangle arrays, and iterates localIds in the
// worker (object shapes throw "localIds is not iterable"). It is
// therefore useless as a mesh source and was removed in v5: it
// only produced console errors and per-element deflate work.
// getItemsGeometry(localIds, lod) -> MeshData[][] is the mesh API.
// ---------------------------------------------------------------

// one raw-shape dump per model, so field logs settle the actual
// getItemsGeometry return shape without another blind iteration
const _shapeDumped = new WeakSet();

function describeSample(x, depth = 0) {
  if (x == null) return String(x);
  if (depth > 3) return "…";
  if (ArrayBuffer.isView(x)) return `${x.constructor.name}(${x.length})`;
  if (Array.isArray(x)) {
    return `Array(${x.length})[${x.slice(0, 2).map((v) => describeSample(v, depth + 1)).join(", ")}${x.length > 2 ? ", …" : ""}]`;
  }
  if (typeof x === "object") {
    const keys = Object.keys(x);
    return `{${keys.slice(0, 8).map((k) => `${k}:${describeSample(x[k], depth + 1)}`).join(", ")}${keys.length > 8 ? ", …" : ""}}`;
  }
  return typeof x === "number" ? x.toFixed(3) : String(x);
}

// ---------------------------------------------------------------
// fetch + calibrate meshes for a set of localIds of ONE model
// ---------------------------------------------------------------
// inverse of a RIGID world matrix (rotation + translation, |det| ~ 1):
// transpose the 3x3, negate the rotated translation. getBoxes refs are
// world-baked (BoxManager applies matrixWorld); calibration must gate
// against DATA-space refs or a repositioned model calibrates its meshes
// into the moved frame and the engine double-transforms it.
function invertRigid16(m) {
  const r = [m[0], m[1], m[2], m[4], m[5], m[6], m[8], m[9], m[10]];
  const det =
    r[0] * (r[4] * r[8] - r[5] * r[7]) -
    r[3] * (r[1] * r[8] - r[2] * r[7]) +
    r[6] * (r[1] * r[5] - r[2] * r[4]);
  if (Math.abs(Math.abs(det) - 1) > 1e-3) return null; // scaled: not rigid
  const tx = m[12], ty = m[13], tz = m[14];
  return [
    m[0], m[4], m[8], 0,
    m[1], m[5], m[9], 0,
    m[2], m[6], m[10], 0,
    -(m[0] * tx + m[1] * ty + m[2] * tz),
    -(m[4] * tx + m[5] * ty + m[6] * tz),
    -(m[8] * tx + m[9] * ty + m[10] * tz),
    1,
  ];
}
function unbakeBox16(box, inv) {
  const xs = [box.min.x, box.max.x], ys = [box.min.y, box.max.y], zs = [box.min.z, box.max.z];
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  for (const x of xs) for (const y of ys) for (const z of zs) {
    const px = inv[0] * x + inv[4] * y + inv[8] * z + inv[12];
    const py = inv[1] * x + inv[5] * y + inv[9] * z + inv[13];
    const pz = inv[2] * x + inv[6] * y + inv[10] * z + inv[14];
    if (px < x0) x0 = px; if (px > x1) x1 = px;
    if (py < y0) y0 = py; if (py > y1) y1 = py;
    if (pz < z0) z0 = pz; if (pz > z1) z1 = pz;
  }
  return { min: { x: x0, y: y0, z: z0 }, max: { x: x1, y: y1, z: z1 } };
}

// refBoxes: Map(localId -> data-space box) the run already collected
// (collectClashElements, same un-baked frame). When given, the per-batch
// getBoxes round trip for calibration references is skipped.
async function fetchMeshes(model, localIds, onProgress, token, refBoxes = null) {
  const map = meshMapOf(model);
  const missing = localIds.filter((id) => !map.has(id));
  if (!missing.length) return map;

  // model root matrix, for the colWorld interpretation (dxf bakes
  // matrixWorld * sample; identity roots skip the redundant mode)
  let modelM = null;
  try {
    const root = model?.object;
    root?.updateMatrixWorld?.(true);
    modelM = mat16Of(root?.matrixWorld);
    if (modelM && isIdentity16(modelM)) modelM = null;
  } catch (e) {
    modelM = null;
  }

  const diag = { ok: 0, empty: 0, rejected: 0, details: [] };
  const BATCH = 200;
  for (let s = 0; s < missing.length; s += BATCH) {
    if (token?.cancelled) return map;
    const slice = missing.slice(s, s + BATCH);

    // reference boxes for per-element calibration. getBoxes is WORLD
    // space (pose/root baked at call time): un-bake to data space so the
    // gate stays pose-independent and cached meshes survive repositioning
    let refs = [];
    if (refBoxes && slice.every((id) => refBoxes.has(id))) {
      refs = slice.map((id) => refBoxes.get(id));
    } else try {
      refs = await model.getBoxes(slice);
      if (modelM) {
        const inv = invertRigid16(modelM);
        if (inv) refs = refs.map((b) => (b?.min || b?.isBox3 ? unbakeBox16(b, inv) : b));
        else console.warn("[cls-narrow] non-rigid model matrix: refs left world-baked");
      }
    } catch (e) {
      refs = [];
    }

    // fetch the batch; on failure retry PER ID so one poison element does
    // not blank two hundred meshes (the mass-passthrough failure mode)
    let res = null;
    try {
      res = await model.getItemsGeometry(slice);
    } catch (e) {
      res = null;
    }
    if (!res) {
      res = [];
      for (const id of slice) {
        if (token?.cancelled) return map;
        try {
          const one = await model.getItemsGeometry([id]);
          res.push(one?.[0]);
        } catch (err) {
          res.push(null);
        }
      }
    }

    if (res && !_shapeDumped.has(model)) {
      _shapeDumped.add(model);
      console.info(
        "[cls-narrow] getItemsGeometry raw shape (first element):",
        describeSample(res[0]),
      );
    }

    for (let k = 0; k < slice.length; k++) {
      const mesh = meshForElement(
        collectRecords(res?.[k]),
        refs?.[k],
        modelM,
        diag,
        slice[k],
      );
      if (mesh) {
        map.set(slice[k], mesh);
        diag.ok++;
      }
      // failure: intentionally NOT stored, retried on the next run
    }
    // NO eviction here: every mesh in this map may be needed by the
    // per-candidate loop that runs right after fetchMeshes returns.
    onProgress?.(Math.min(99, Math.round(((s + slice.length) / missing.length) * 100)));
    await new Promise((r) => setTimeout(r, 0));
  }

  // Always log the outcome: field diagnosis of this pipeline has been
  // blocked twice by silent paths, so the summary is unconditional.
  console.info(
    `[cls-narrow] mesh fetch: ${diag.ok} ok, ${diag.empty} empty, ` +
    `${diag.ok ? (((diag.modesBuilt || diag.ok) / diag.ok).toFixed(2)) : "0"} interpretation(s)/element, ` +
    `${diag.rejected} rejected of ${missing.length} requested` +
    (diag.details.length ? "\n  " + diag.details.join("\n  ") : ""),
  );
  return map;
}

// geometry kernel + worker protocol live in cls-worker.js: one pure
// module shared by the single-thread path, the worker pool, and the
// node harnesses, so every path runs the exact same math.
import { verifyCandidate, CLS_WORKER_SCHEMA, KPROF, resetKernelProfile, transformedView } from "./cls-worker.js";

// sum of per-job kernel profiles -> compact string for the run log
function profileSummary(sum) {
  if (!sum || !sum.cands) return "";
  const tot = sum.regionMs + sum.probeMs + sum.sampleMs + sum.depthMs || 1;
  const pct = (v) => Math.round((v / tot) * 100);
  return `region ${pct(sum.regionMs)}% / probe ${pct(sum.probeMs)}% / sample ${pct(sum.sampleMs)}% / depth ${pct(sum.depthMs)}%` +
    ` · ${(tot / 1000).toFixed(1)} core-s · ${sum.contacts} contacts, ${sum.sampled} sampled, ${sum.rays1 || 0} one-ray decided` +
    ` · avg list A ${Math.round(sum.listA / sum.cands)} / B ${Math.round(sum.listB / sum.cands)} tris, ${Math.round(sum.triTests / sum.cands)} tri-tests/cand`;
}
function addProfile(sum, p) {
  if (!p) return sum;
  for (const k of Object.keys(p)) sum[k] = (sum[k] || 0) + p[k];
  return sum;
}


// ---------------------------------------------------------------
// main entry: verify broad-phase candidates against triangles
// ---------------------------------------------------------------
export const CLS_ENGINE_VERSION = 16; // v16: depth = thickness of the overlap zone (L-shaped few-mm overlaps read as the element size); v15: penetration depth (industry definition): touching faces and flush fits no longer clash, corners count only when clearly inside, 3-ray inside test, duplicates kept; v14: candidates whose meshes a worker had evicted are re-checked instead of dropped as phantoms (missed real clashes under memory pressure); v13: calibration refs un-baked to data space (fragments getBoxes returns WORLD boxes); v12: per-pair relative transform
export const CLS_NARROW_BUILD = "narrow v13 (BVH kernel, one-ray containment, worker pool + persistent mesh caches, relative transforms, job watchdog + worker respawn, per-pair cache trim, heap-capped main cache, reuse count)";

// main-thread transformed views (mirror of the worker's schema-4 views):
// B meshes stay cached in B data space; a transformed copy per run lives
// in a WeakMap keyed by the source mesh so verifySingle / inline fixes
// never re-transform the same mesh twice within a run.
function viewOf(B, transform, views) {
  if (!transform) return B;
  let v = views.get(B);
  if (!v) { v = transformedView(B, transform); views.set(B, v); }
  return v;
}

// ---------------------------------------------------------------
// single-thread verification over the shared kernel (fallback and
// small runs where worker copy overhead is not worth it)
// ---------------------------------------------------------------
async function verifySingle(jobs, tolerance, token, applyVerdict, onProgress, lastYield, transform = null, views = new WeakMap()) {
  resetKernelProfile();
  for (let i = 0; i < jobs.length; i++) {
    if (token?.cancelled) break;
    const { c, A } = jobs[i];
    const B = viewOf(jobs[i].B, transform, views);
    applyVerdict(c, verifyCandidate({ region: c.box?.min ? c.box : null, boxA: meshBox(A), boxB: meshBox(B) }, A, B, tolerance));
    if (performance.now() - lastYield > 16) {
      onProgress?.(50 + Math.round(((i + 1) / jobs.length) * 50));
      await new Promise((r) => setTimeout(r, 0));
      lastYield = performance.now();
    }
  }
}

// ---------------------------------------------------------------
// worker pool. Kept alive across runs; workers speak the schema in
// cls-worker.js and never see model handles - only candidate data
// and mesh buffers (structured clone: the mesh cache keeps its own
// buffers, nothing is detached). Cancel terminates the pool; the
// next run rebuilds it.
// ---------------------------------------------------------------
// element AABB from the calibrated triangles (exact for the mesh the
// kernel sees; cached on the mesh). Feeds the v10 containment gate.
function meshBox(m) {
  if (m.box) return m.box;
  const T = m.tris;
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  for (let i = 0; i < m.count * 9; i += 3) {
    const x = T[i], y = T[i + 1], z = T[i + 2];
    if (x < x0) x0 = x; if (x > x1) x1 = x;
    if (y < y0) y0 = y; if (y > y1) y1 = y;
    if (z < z0) z0 = z; if (z > z1) z1 = z;
  }
  m.box = { min: { x: x0, y: y0, z: z0 }, max: { x: x1, y: y1, z: z1 } };
  return m.box;
}

// worker script URL: resolved next to THIS module, overridable for
// deployments where bundling relocates modules away from the source
// tree (set window.__clsWorkerUrl before the first run). The exact
// URL is reported by the self-test and by pool failures, so a wrong
// path is named instead of guessed at.
function workerUrl() {
  if (typeof window !== "undefined" && window.__clsWorkerUrl) return window.__clsWorkerUrl;
  return new URL("./cls-worker.js", import.meta.url);
}

// mesh uid: one id per mesh OBJECT. A re-fetched mesh is a new object
// and gets a new uid, so a worker can never reuse a stale copy.
const _meshUid = new WeakMap();
let _uidSeq = 0;
function uidOf(mesh) {
  let u = _meshUid.get(mesh);
  if (u === undefined) { u = "m" + (++_uidSeq); _meshUid.set(mesh, u); }
  return u;
}

let _pool = null; // { workers: Worker[], Impl, have: Set<uid>[] }
function getPool(WorkerImpl) {
  if (_pool && _pool.Impl === WorkerImpl && _pool.workers.length) return _pool;
  killPool();
  const hw = (typeof navigator !== "undefined" && navigator.hardwareConcurrency) || 4;
  // full power: one worker per logical core minus one for the main
  // thread (it keeps fetching meshes and pumping the UI); cap 16
  const size = Math.max(1, Math.min(hw - 1, 16));
  const workers = [];
  for (let i = 0; i < size; i++) {
    try {
      workers.push(new WorkerImpl(workerUrl(), { type: "module" }));
    } catch (e) {
      break; // partial pool is fine; zero workers -> caller falls back
    }
  }
  _pool = { workers, Impl: WorkerImpl, have: workers.map(() => new Set()) };
  try {
    const b = memoryBudgets();
    console.info(`[cls-narrow] pool ${workers.length} workers · memory budget: device ${b.gb} GB -> main cache ${(b.mainTris / 1e6).toFixed(0)}M tris, workers ${(b.workerTotalTris / 1e6).toFixed(0)}M tris total`);
  } catch (e) { /* logging only */ }
  return _pool;
}
// a worker that died (or never answered): terminate and replace it in place;
// its have-list goes with it (the new worker holds no meshes)
const JOB_TIMEOUT_MS = 120_000;
function respawnWorker(pool, wi) {
  try { pool.workers[wi]?.terminate(); } catch (e) { /* already dead */ }
  try { pool.workers[wi] = new pool.Impl(workerUrl(), { type: "module" }); }
  catch (e) { /* keep the slot: its next job times out and is re-sent */ }
  pool.have[wi] = new Set();
}

function killPool() {
  if (!_pool) return;
  for (const w of _pool.workers) { try { w.terminate(); } catch (e) { /* already dead */ } }
  _pool = null;
}

// ---------------------------------------------------------------
// dispatcher (v11.1): submit jobs INCREMENTALLY while the main thread
// keeps fetching; workers verify what has already arrived. Each
// submission is binned by the candidate's affinity key (the element
// on the streaming side), each bin goes to the worker that already
// holds most of the needed triangles (have-lists), ties by least
// load. Verdicts land in a shared array by global job index.
// ---------------------------------------------------------------
// cost units (v14): one candidate with BVHs is about the smaller list
// queried against the larger tree; a mesh new to a worker costs its
// triangles once (ship + BVH build)
const SETUP_PER_TRI = 20;
function jobCost(j) {
  const a = j.A.count + 1, b = j.B.count + 1;
  return Math.min(a, b) * Math.log2(Math.max(a, b) + 2);
}

function createDispatcher(pool, tolerance, token, meter, onJobDone) {
  const W = pool.workers.length;
  const load = new Array(W).fill(0);
  const pending = [];
  const verdicts = [];
  let dispatchMs = 0, shippedTris = 0, jobsSent = 0, computeMsSum = 0, missingResent = 0;
  const profile = {};
  const topMeshes = new Map();

  // v14: earliest finish. A worker that lacks a mesh pays its setup
  // (ship + BVH build, SETUP_PER_TRI units per triangle) before the first
  // test; a holder pays nothing. The old rule spread the candidates of ONE
  // 3.9M-tri element over 5 workers: 5 copies shipped (19.6M tris) and 5
  // BVH builds (72 core-s) for 5 candidates.
  // planned: per-worker uids already binned in this submission.
  function pickWorker(needUids, cost, planned) {
    let best = 0, bestT = Infinity, bestMiss = 0;
    for (let i = 0; i < W; i++) {
      let miss = 0;
      for (const [uid, tris] of needUids) if (!pool.have[i].has(uid) && !planned[i].has(uid)) miss += tris;
      const t = load[i] + miss * SETUP_PER_TRI + cost;
      if (t < bestT) { bestT = t; best = i; bestMiss = miss; }
    }
    load[best] += cost + bestMiss * SETUP_PER_TRI;
    for (const uid of needUids.keys()) planned[best].add(uid);
    return best;
  }

  // jobs: [{ gi, c, A, B }] with gi = global index; affinityKey(job) -> string
  // work granularity (v11.3): a group is split when its estimated cost
  // exceeds a slice of the submission's total, so one monster element
  // (3.9M-tri proxy) can no longer pin a single worker while the others
  // idle. Meshes are shipped once regardless (have-lists), so splitting
  // costs nothing but a second small message.
  function submit(jobs, affinityKey) {
    if (!jobs.length) return;
    const groups = new Map();
    let total = 0;
    for (const j of jobs) {
      const k = affinityKey(j);
      let g = groups.get(k);
      if (!g) { g = { jobs: [], cost: 0, need: new Map() }; groups.set(k, g); }
      const c = jobCost(j);
      g.jobs.push(j);
      g.cost += c;
      total += c;
      g.need.set(uidOf(j.A), j.A.count);
      g.need.set(uidOf(j.B), j.B.count);
    }
    const CAP = Math.max(1, total / (W * 4)); // ~4 slices per worker per submission
    const split = [];
    for (const g of groups.values()) {
      if (g.cost <= CAP || g.jobs.length < 2) { split.push(g); continue; }
      let cur = { jobs: [], cost: 0, need: g.need };
      for (const j of g.jobs) {
        const c = jobCost(j);
        if (cur.jobs.length && cur.cost + c > CAP) { split.push(cur); cur = { jobs: [], cost: 0, need: g.need }; }
        cur.jobs.push(j); cur.cost += c;
      }
      if (cur.jobs.length) split.push(cur);
    }
    groups.clear();
    split.forEach((g, i) => groups.set(i, g));
    // one message per worker per submission
    const bins = new Map(); // wi -> jobs[]
    const planned = Array.from({ length: W }, () => new Set());
    for (const g of [...groups.values()].sort((a, b) => b.cost - a.cost)) {
      const wi = pickWorker(g.need, g.cost, planned);
      if (!bins.has(wi)) bins.set(wi, []);
      bins.get(wi).push(...g.jobs);
    }
    for (const [wi, jobs] of bins) pending.push(sendBin(wi, jobs, 0));
  }

  // Ship one bin to worker wi (only the meshes it lacks). A job that is not
  // answered within its time limit, or a worker error, means the worker is
  // gone (a worker killed for memory can vanish WITHOUT an error event, and
  // the run used to wait forever: the "frozen whole matrix"). The worker is
  // replaced, and the bin goes ONCE to another worker; after that its
  // candidates are left to the inline re-check at the end of the run.
  function sendBin(wi, jobs, attempt) {
    const w = pool.workers[wi];
    const have = pool.have[wi];
    const bin = { cands: [], meshes: {} };
    let cost = 0;
    for (const j of jobs) {
      const aKey = uidOf(j.A), bKey = uidOf(j.B);
      if (!have.has(aKey) && !bin.meshes[aKey]) bin.meshes[aKey] = { tris: j.A.tris, count: j.A.count };
      if (!have.has(bKey) && !bin.meshes[bKey]) bin.meshes[bKey] = { tris: j.B.tris, count: j.B.count };
      bin.cands.push({ idx: j.gi, aKey, bKey, region: j.c.box?.min ? j.c.box : null, boxA: meshBox(j.A), boxB: meshBox(j.B) });
      cost += (j.A.count + 1) * (j.B.count + 1);
    }
    const jobId = "j" + wi + "-" + (++jobsSent) + "-" + Date.now();
    // generous: a healthy job is seconds; only a dead worker reaches this
    const base = Number(globalThis.__clsJobTimeoutMs) || JOB_TIMEOUT_MS; // override: tests / slow machines
    const limitMs = base + Math.min(base * 4, cost / 2e6);
    return new Promise((resolve) => {
        let finished = false;
        let timer = null;
        const cleanup = () => {
          clearTimeout(timer);
          w.removeEventListener("message", onMsg);
          w.removeEventListener("error", onErr);
        };
        const lost = (why) => {
          if (finished) return;
          finished = true;
          cleanup();
          console.warn(`[cls-narrow] worker ${wi} ${why}: replacing it` + (attempt < 1 ? ", re-sending its " + jobs.length + " candidate(s)" : ", candidates left to the inline re-check"));
          respawnWorker(pool, wi);
          if (attempt < 1 && !token?.cancelled) {
            // another worker: the least loaded one that is not wi
            let alt = -1;
            for (let i = 0; i < W; i++) if (i !== wi && (alt < 0 || load[i] < load[alt])) alt = i;
            if (alt < 0) alt = wi; // single-worker pool: the fresh replacement
            load[alt] += cost;
            sendBin(alt, jobs, attempt + 1).then(resolve);
            return;
          }
          onJobDone?.();
          resolve();
        };
        const onErr = (err) => lost("error (" + (err?.message || "crashed") + ")");
        const onMsg = (e) => {
          const m = e.data || {};
          if (m.jobId !== jobId) return;
          if (finished) return;
          finished = true;
          cleanup();
          if (m.type === "result") {
            // "mesh missing": the worker evicted a mesh (LRU, between two
            // jobs already in flight) that this side believed it still had.
            // That verdict is NOT a phantom: it was never checked. It used to
            // be counted as one, silently dropping real clashes whenever the
            // worker caches were under pressure (run-to-run differences).
            const missing = [];
            for (const v of m.verdicts) {
              if (v.error === "mesh missing") { missing.push(v.idx); continue; }
              verdicts[v.idx] = v;
            }
            if (m.cacheReset) pool.have[wi].clear();
            else if (Array.isArray(m.evicted)) for (const u of m.evicted) pool.have[wi].delete(u);
            if (missing.length) {
              const byIdx = new Map(jobs.map((j) => [j.gi, j]));
              const again = missing.map((i) => byIdx.get(i)).filter(Boolean);
              for (const j of again) { pool.have[wi].delete(uidOf(j.A)); pool.have[wi].delete(uidOf(j.B)); }
              missingResent += again.length;
              if (again.length && attempt < 2 && !token?.cancelled) {
                // same worker, meshes shipped again (have-list corrected above)
                addProfile(profile, m.profile);
                computeMsSum += m.computeMs || 0;
                sendBin(wi, again, attempt + 1).then(resolve);
                return;
              }
              // still missing after two re-sends: the inline re-check takes them
            }
            addProfile(profile, m.profile);
            computeMsSum += m.computeMs || 0;
            for (const t of m.topMeshes || []) {
              const e2 = topMeshes.get(t.key) || { ms: 0, cands: 0, tris: t.tris, bTris: 0 };
              e2.ms += t.ms; e2.cands += t.cands; e2.bTris += t.bTris; topMeshes.set(t.key, e2);
            }
          } else {
            console.warn("[cls-narrow] worker job failed:", m.error);
            pool.have[wi].clear();
          }
          onJobDone?.();
          resolve();
        };
        w.addEventListener("message", onMsg);
        w.addEventListener("error", onErr);
        timer = setTimeout(() => lost(`no answer in ${Math.round(limitMs / 1000)} s`), limitMs);
        const t0 = performance.now();
        const triBudget = Math.max(1_000_000, Math.floor(memoryBudgets().workerTotalTris / W));
        try {
          w.postMessage({ type: "verify", schema: CLS_WORKER_SCHEMA, jobId, tolerance, candidates: bin.cands, meshes: bin.meshes, triBudget, transform: pool.transform || null, transformSig: pool.transformSig || "" });
        } catch (err) {
          // clone of the meshes failed (allocation): treat like a lost worker
          dispatchMs += performance.now() - t0;
          lost("send failed (" + (err?.message || err) + ")");
          return;
        }
        dispatchMs += performance.now() - t0;
        for (const k of Object.keys(bin.meshes)) { have.add(k); shippedTris += bin.meshes[k].count; }
    });
  }

  async function drain() {
    await Promise.all(pending);
    if (missingResent) console.info(`[cls-narrow] ${missingResent} candidate(s) re-sent: worker had evicted their meshes`);
    if (meter) {
      meter.workers = W;
      meter.dispatchMs = dispatchMs;
      meter.shippedTris = shippedTris;
      meter.profile = profile;
      meter.computeMs = computeMsSum;
      meter.jobs = jobsSent;
      meter.topMeshes = [...topMeshes.entries()].sort((a, b) => b[1].ms - a[1].ms).slice(0, 8);
    }
    return verdicts;
  }
  return { submit, drain, get jobsSent() { return jobsSent; } };
}

// one-shot worker self-test: spawns a worker, pings the protocol,
// reports success/error. Called by the panel at init so a broken
// worker deployment (missing file, MIME, CSP) is visible in the
// console BEFORE anyone wonders why runs stay single-threaded.
export function poolSelfTest(timeoutMs = 4000) {
  return new Promise((resolve) => {
    if (typeof Worker === "undefined")
      return resolve({ ok: false, error: "Worker API unavailable" });
    const hw = (typeof navigator !== "undefined" && navigator.hardwareConcurrency) || 1;
    if (hw < 3)
      return resolve({ ok: false, error: `only ${hw} logical core(s): pool disabled by design` });
    let w = null;
    const done = (r) => { try { w?.terminate(); } catch (e) { /* gone */ } resolve(r); };
    const url = String(workerUrl());
    const t = setTimeout(() => done({ ok: false, error: `worker ping timed out - is ${url} served? (404/MIME/CSP)` }), timeoutMs);
    try {
      w = new Worker(workerUrl(), { type: "module" });
      w.onmessage = (e) => {
        clearTimeout(t);
        done(e.data?.type === "result"
          ? { ok: true, workers: Math.min(hw - 1, 16), url }
          : { ok: false, error: "unexpected reply from " + url + ": " + e.data?.type });
      };
      w.onerror = (e) => { clearTimeout(t); done({ ok: false, error: (e?.message || "worker error") + " [" + url + "]" }); };
      w.postMessage({ type: "verify", schema: CLS_WORKER_SCHEMA, jobId: "ping", tolerance: 0.01, candidates: [], meshes: {} });
    } catch (e) {
      clearTimeout(t);
      done({ ok: false, error: String(e?.message || e) });
    }
  });
}

export async function narrowVerify(candidates, opts = {}) {
  const { modelA, modelB, tolerance = 0.01, onProgress, token } = opts;
  // relative transform B -> A data space for repositioned models (v12);
  // null = unmoved pair = v11 behaviour exactly
  const transform = Array.isArray(opts.transform) && opts.transform.length === 16 ? opts.transform : null;
  const transformSig = transform ? String(opts.transformSig || "") : "";
  const views = new WeakMap();
  if (!modelA?.getItemsGeometry || !modelB?.getItemsGeometry) {
    // no geometry API: pass candidates through, flagged box-only
    for (const c of candidates) c.method = "box";
    return { clashes: candidates, phantoms: 0, verified: false };
  }

  const idsA = [...new Set(candidates.map((c) => c.a.localId))];
  const idsB = [...new Set(candidates.map((c) => c.b.localId))];
  // Free idle carry-over from earlier pairs BEFORE fetching, exempting the
  // two models this run needs. Nothing the run uses is ever evicted.
  trimIdleCaches(new Set([modelA, modelB]));
  const mapA = meshMapOf(modelA), mapB = meshMapOf(modelB);
  const cachedBefore = mapA.size + mapB.size;
  // meshes this run needs that an earlier pair already fetched
  let reused = 0;
  for (const id of idsA) if (mapA.has(id)) reused++;
  for (const id of idsB) if (mapB.has(id)) reused++;
  const tWall0 = performance.now();
  let fetchMs = 0;
  let poolWorkers = 0, poolDispatchMs = 0, poolShippedTris = 0, poolComputeMs = 0, poolJobs = 0;
  let kernelProfile = "";
  let topMeshes = null;

  const out = [];
  let phantoms = 0;
  let unverified = 0;
  let lastYield = performance.now();

  const applyVerdict = (c, v) => {
    if (!v.keep) { phantoms++; return; }
    c.depth = v.depth;
    c.volume = v.volume;
    c.center = v.center;
    c.box = v.box;
    c.method = v.method;
    out.push(c);
  };
  const markUnverified = (c) => { c.method = "box"; unverified++; out.push(c); };

  const WorkerImpl = opts.WorkerImpl || (typeof Worker !== "undefined" ? Worker : null);
  const hwOk = ((typeof navigator !== "undefined" && navigator.hardwareConcurrency) || 1) >= 3;
  const wantPool = opts.workers !== false && WorkerImpl && hwOk && candidates.length >= 24;
  const pool = wantPool ? getPool(WorkerImpl) : null;
  // per-run relative pose rides on the pool handle (runs are sequential
  // per pair; set every run, so an unmoved pair after a moved one is clean)
  if (pool) { pool.transform = transform; pool.transformSig = transformSig; }
  const usePool = !!(pool && pool.workers.length);

  // ---- streaming side = the model with MORE meshes to fetch (its
  // fetch dominates), grouped so each batch releases whole candidate
  // groups; the other side is fetched up front (fat meshes, shipped
  // once thanks to the have-lists).
  const streamA = idsA.length >= idsB.length;
  const streamModel = streamA ? modelA : modelB;
  const streamIds = streamA ? idsA : idsB;
  const otherModel = streamA ? modelB : modelA;
  const otherIds = streamA ? idsB : idsA;
  const byStream = new Map(); // streaming localId -> [candidate global indices]
  candidates.forEach((c, gi) => {
    const k = streamA ? c.a.localId : c.b.localId;
    let arr = byStream.get(k);
    if (!arr) { arr = []; byStream.set(k, arr); }
    arr.push(gi);
  });

  // fetch the non-streaming side fully first
  let tf = performance.now();
  await fetchMeshes(otherModel, otherIds, (p) => onProgress?.(Math.round(p * 0.2)), token);
  fetchMs += performance.now() - tf;
  if (token?.cancelled) return { clashes: [], phantoms: 0, verified: true };

  const meter = {};
  let jobsDone = 0;
  const dispatcher = usePool ? createDispatcher(pool, tolerance, token, meter, () => {
    jobsDone++;
  }) : null;
  const affinityKey = streamA ? (j) => uidOf(j.A) : (j) => uidOf(j.B);
  const singleJobs = []; // non-pool path: verify after all fetching (unchanged behavior)
  let released = 0;
  const totalJobs = candidates.length;
  const tVerify0 = performance.now();

  // release candidates whose streaming element is now available
  const release = (ids) => {
    const batch = [];
    for (const id of ids) {
      const gis = byStream.get(id);
      if (!gis) continue;
      for (const gi of gis) {
        const c = candidates[gi];
        const A = mapA.get(c.a.localId), B = mapB.get(c.b.localId);
        if (!A?.count || !B?.count) { markUnverified(c); continue; }
        batch.push({ gi, c, A, B });
      }
      byStream.delete(id);
    }
    released += batch.length;
    if (!batch.length) return;
    if (dispatcher) dispatcher.submit(batch, affinityKey);
    else singleJobs.push(...batch);
  };

  // stream: fetch in batches, release each batch to the workers at once.
  // v11.2: several batches in flight (fragments has its own worker and
  // can pipeline requests); each batch is released as soon as IT lands,
  // so verification never waits on the slowest neighbour. Bounded
  // concurrency keeps memory flat; the mesh cache is per model and
  // batches touch disjoint ids, so no ordering hazard.
  // measured on a 36k-mesh pair: 3x400 -> 49s, 4x800 -> 31s, 6x1200 -> 45s.
  // 4x800 is the fragments plateau; larger batches only add clone pressure.
  const STREAM_BATCH = 800;
  const STREAM_CONC = 4;
  const missingStream = streamIds.filter((id) => !meshMapOf(streamModel).has(id));
  const alreadyThere = streamIds.filter((id) => meshMapOf(streamModel).has(id));
  release(alreadyThere);
  {
    const slices = [];
    for (let i = 0; i < missingStream.length; i += STREAM_BATCH) slices.push(missingStream.slice(i, i + STREAM_BATCH));
    let nextSlice = 0, landed = 0;
    const tStream0 = performance.now();
    const lane = async () => {
      while (nextSlice < slices.length && !token?.cancelled) {
        const slice = slices[nextSlice++];
        await fetchMeshes(streamModel, slice, null, token);
        if (token?.cancelled) return;
        release(slice);
        landed++;
        onProgress?.(20 + Math.round((landed / Math.max(1, slices.length)) * 50));
      }
    };
    await Promise.all(Array.from({ length: Math.min(STREAM_CONC, slices.length) }, lane));
    fetchMs += performance.now() - tStream0; // wall time of the streaming fetch
  }
  // anything never released (cancel or fetch failure): honest label
  for (const gis of byStream.values()) for (const gi of gis) markUnverified(candidates[gi]);
  byStream.clear();
  const cachedAfter = mapA.size + mapB.size;
  const fetchedNow = Math.max(0, cachedAfter - cachedBefore);

  if (token?.cancelled) { killPool(); return { clashes: [], phantoms: 0, verified: true }; }

  if (dispatcher) {
    // workers still chewing: wait, then apply
    const verdicts = await dispatcher.drain();
    poolWorkers = meter.workers || 0;
    poolDispatchMs = meter.dispatchMs || 0;
    poolShippedTris = meter.shippedTris || 0;
    kernelProfile = profileSummary(meter.profile);
    topMeshes = meter.topMeshes || null;
    poolComputeMs = meter.computeMs || 0;
    poolJobs = meter.jobs || 0;
    if (token?.cancelled) { killPool(); return { clashes: [], phantoms: 0, verified: true }; }
    // apply in candidate order; a missing verdict (worker died) is
    // re-verified inline so nothing is ever silently dropped
    let inlineFix = 0;
    for (let gi = 0; gi < candidates.length; gi++) {
      const c = candidates[gi];
      if (c.method === "box") continue; // marked unverified above
      let v = verdicts[gi];
      if (v === undefined) {
        const A = mapA.get(c.a.localId), B = viewOf(mapB.get(c.b.localId), transform, views);
        v = verifyCandidate({ region: c.box?.min ? c.box : null, boxA: meshBox(A), boxB: meshBox(B) }, A, B, tolerance);
        inlineFix++;
      }
      applyVerdict(c, v);
    }
    if (inlineFix) console.warn("[cls-narrow] re-verified", inlineFix, "candidate(s) inline (worker gap)");
  } else {
    await verifySingle(singleJobs, tolerance, token, applyVerdict, onProgress, lastYield, transform, views);
    kernelProfile = profileSummary({ ...KPROF });
  }
  const verifyMs = performance.now() - tVerify0;
  const wallMs = performance.now() - tWall0;
  onProgress?.(100);
  if (unverified)
    console.warn(
      `[cls-narrow] ${unverified} candidate(s) kept UNVERIFIED (geometry unavailable on one side)`,
    );
  return {
    clashes: out, phantoms, unverified, verified: true,
    // phase timing for the run log: WHERE the seconds go decides what
    // to optimize next (fetch is main-thread, verify parallelizes)
    fetchMs, verifyMs, wallMs, poolWorkers,
    poolDispatchMs, poolShippedTris,
    meshesFetched: fetchedNow, meshesCached: reused,
    kernelProfile, topMeshes, poolComputeMs, poolJobs,
  };
}
