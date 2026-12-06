import { narrowVerify, CLS_ENGINE_VERSION, CLS_NARROW_BUILD } from "./cls-narrow.js";
import { turnedOverlap } from "./cls-turned.js";
export { CLS_ENGINE_VERSION, CLS_NARROW_BUILD };

// ============================================================
// cls-engine.js — Clash detection: broad-phase engine (C1)
// ------------------------------------------------------------
// Pure AABB broad-phase between two element sets:
//   - element boxes come from model.getBoxes (data-level, meters,
//     geo-rebase already baked in — no meshes needed)
//   - spatial hash grid over set A, probe with set B
//   - a clash = box overlap whose minimum penetration depth
//     exceeds the pair tolerance (default 10 mm), which is what
//     separates a usable list from thousands of touching faces
//   - stable clash key = order-normalized GlobalId pair, so
//     re-runs merge statuses and Excel round-trips match rows
//
// The math core (buildSpatialHash / runPairClash) is pure and
// node-testable; collectClashElements is the browser-side data
// collector for a fragments model. Chunked with an optional
// progress callback and cancel token.
// ============================================================

export const CLS_BUILD = 6; // v6: building-grid (turned) boxes as a second box test on rotated buildings (cls-turned.js); v5: un-bake getBoxes (fragments returns WORLD boxes); v4: per-pair relative transform

export const CLS_DEFAULT_TOLERANCE = 0.01; // meters (10 mm)
export const CLS_DEFAULT_CELL = 1.0; // meters, fallback spatial hash cell

// classes that only produce noise in clash runs
export const CLS_EXCLUDED_CLASSES = new Set([
  "IFCSPACE",
  "IFCOPENINGELEMENT",
  "IFCANNOTATION",
  "IFCGRID",
  "IFCGRIDAXIS",
  "IFCVIRTUALELEMENT",
]);

// ------------------------------------------------------------
// class-pair skip matrix (v2). OFF by default: skipping a class
// pair can hide a real clash, so it is strictly opt-in via
// opts.skipClassPairs. The suggested preset below lists pairs
// that are near-always coordination noise; review before use.
// Keys are order-normalized "CLSA|CLSB" (uppercase).
// ------------------------------------------------------------
export function classPairKey(clsA, clsB) {
  const a = String(clsA || "").toUpperCase();
  const b = String(clsB || "").toUpperCase();
  return a < b ? a + "|" + b : b + "|" + a;
}
export const CLS_SUGGESTED_SKIP_PAIRS = new Set([
  classPairKey("IFCFURNISHINGELEMENT", "IFCFURNISHINGELEMENT"),
  classPairKey("IFCFURNISHINGELEMENT", "IFCCOVERING"),
  classPairKey("IFCRAILING", "IFCRAILING"),
]);

// ------------------------------------------------------------
// adaptive hash cell (v2): the cell should sit near the typical
// element size. A fixed 1.0 m is too small for slab-heavy sets
// (hundreds of cells per element) and too large for MEP-dense
// sets (hundreds of elements per cell). Median of the largest
// box extent over a bounded sample, clamped to sane meters.
// Pure pruning: cell size never changes WHICH pairs overlap.
// ------------------------------------------------------------
export function adaptiveCell(itemsA, itemsB) {
  const SAMPLE = 4000;
  const ext = [];
  const take = (items) => {
    const step = Math.max(1, Math.floor(items.length / (SAMPLE / 2)));
    for (let i = 0; i < items.length; i += step) {
      const b = items[i].box;
      ext.push(Math.max(b.max.x - b.min.x, b.max.y - b.min.y, b.max.z - b.min.z));
    }
  };
  take(itemsA);
  take(itemsB);
  if (!ext.length) return CLS_DEFAULT_CELL;
  ext.sort((x, y) => x - y);
  const median = ext[ext.length >> 1];
  return Math.min(8, Math.max(0.3, median || CLS_DEFAULT_CELL));
}

// ------------------------------------------------------------
// helpers
// ------------------------------------------------------------
export function sortedPairKey(guidA, guidB) {
  return guidA < guidB ? guidA + "::" + guidB : guidB + "::" + guidA;
}

function normBox(b) {
  // accepts THREE.Box3-like or {min:{x,y,z}, max:{x,y,z}}
  return {
    min: { x: b.min.x, y: b.min.y, z: b.min.z },
    max: { x: b.max.x, y: b.max.y, z: b.max.z },
  };
}

export function boxOverlap(a, b) {
  const dx = Math.min(a.max.x, b.max.x) - Math.max(a.min.x, b.min.x);
  if (dx <= 0) return null;
  const dy = Math.min(a.max.y, b.max.y) - Math.max(a.min.y, b.min.y);
  if (dy <= 0) return null;
  const dz = Math.min(a.max.z, b.max.z) - Math.max(a.min.z, b.min.z);
  if (dz <= 0) return null;
  return {
    depth: Math.min(dx, dy, dz),
    volume: dx * dy * dz,
    center: [
      (Math.max(a.min.x, b.min.x) + Math.min(a.max.x, b.max.x)) / 2,
      (Math.max(a.min.y, b.min.y) + Math.min(a.max.y, b.max.y)) / 2,
      (Math.max(a.min.z, b.min.z) + Math.min(a.max.z, b.max.z)) / 2,
    ],
    box: {
      min: {
        x: Math.max(a.min.x, b.min.x),
        y: Math.max(a.min.y, b.min.y),
        z: Math.max(a.min.z, b.min.z),
      },
      max: {
        x: Math.min(a.max.x, b.max.x),
        y: Math.min(a.max.y, b.max.y),
        z: Math.min(a.max.z, b.max.z),
      },
    },
  };
}

// ------------------------------------------------------------
// Relative model transform (CLS_BUILD 4). Models may be repositioned in
// the scene (model.object position/rotation) while every data-level API
// (getBoxes, getItemsGeometry) keeps answering in the model's own data
// space. The engine therefore works PER PAIR in A's data space: B is
// carried over by T = inverse(M_A) * M_B, computed once per run from the
// two matrixWorld's. Unmoved pairs give identity (after quantization)
// and take the zero-cost path — caches never depend on the transform.
// Matrices are column-major 16-arrays, THREE.Matrix4.elements order.
// ------------------------------------------------------------
export const CLS_T_QUANT = 1e-6;

export function mat4Identity() {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

export function mat4Multiply(a, b) {
  // returns a * b (column-major), same convention as THREE multiplyMatrices
  const out = new Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] =
        a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
    }
  }
  return out;
}

export function mat4Invert(m) {
  // general 4x4 inverse (THREE.Matrix4.invert port); null when singular
  const [n11, n21, n31, n41, n12, n22, n32, n42, n13, n23, n33, n43, n14, n24, n34, n44] = m;
  const t11 = n23 * n34 * n42 - n24 * n33 * n42 + n24 * n32 * n43 - n22 * n34 * n43 - n23 * n32 * n44 + n22 * n33 * n44;
  const t12 = n14 * n33 * n42 - n13 * n34 * n42 - n14 * n32 * n43 + n12 * n34 * n43 + n13 * n32 * n44 - n12 * n33 * n44;
  const t13 = n13 * n24 * n42 - n14 * n23 * n42 + n14 * n22 * n43 - n12 * n24 * n43 - n13 * n22 * n44 + n12 * n23 * n44;
  const t14 = n14 * n23 * n32 - n13 * n24 * n32 - n14 * n22 * n33 + n12 * n24 * n33 + n13 * n22 * n34 - n12 * n23 * n34;
  const det = n11 * t11 + n21 * t12 + n31 * t13 + n41 * t14;
  if (Math.abs(det) < 1e-20) return null;
  const d = 1 / det;
  const o = new Array(16);
  o[0] = t11 * d;
  o[1] = (n24 * n33 * n41 - n23 * n34 * n41 - n24 * n31 * n43 + n21 * n34 * n43 + n23 * n31 * n44 - n21 * n33 * n44) * d;
  o[2] = (n22 * n34 * n41 - n24 * n32 * n41 + n24 * n31 * n42 - n21 * n34 * n42 - n22 * n31 * n44 + n21 * n32 * n44) * d;
  o[3] = (n23 * n32 * n41 - n22 * n33 * n41 - n23 * n31 * n42 + n21 * n33 * n42 + n22 * n31 * n43 - n21 * n32 * n43) * d;
  o[4] = t12 * d;
  o[5] = (n13 * n34 * n41 - n14 * n33 * n41 + n14 * n31 * n43 - n11 * n34 * n43 - n13 * n31 * n44 + n11 * n33 * n44) * d;
  o[6] = (n14 * n32 * n41 - n12 * n34 * n41 - n14 * n31 * n42 + n11 * n34 * n42 + n12 * n31 * n44 - n11 * n32 * n44) * d;
  o[7] = (n12 * n33 * n41 - n13 * n32 * n41 + n13 * n31 * n42 - n11 * n33 * n42 - n12 * n31 * n43 + n11 * n32 * n43) * d;
  o[8] = t13 * d;
  o[9] = (n14 * n23 * n41 - n13 * n24 * n41 - n14 * n21 * n43 + n11 * n24 * n43 + n13 * n21 * n44 - n11 * n23 * n44) * d;
  o[10] = (n12 * n24 * n41 - n14 * n22 * n41 + n14 * n21 * n42 - n11 * n24 * n42 - n12 * n21 * n44 + n11 * n22 * n44) * d;
  o[11] = (n13 * n22 * n41 - n12 * n23 * n41 - n13 * n21 * n42 + n11 * n23 * n42 + n12 * n21 * n43 - n11 * n22 * n43) * d;
  o[12] = t14 * d;
  o[13] = (n13 * n24 * n31 - n14 * n23 * n31 + n14 * n21 * n33 - n11 * n24 * n33 - n13 * n21 * n34 + n11 * n23 * n34) * d;
  o[14] = (n14 * n22 * n31 - n12 * n24 * n31 - n14 * n21 * n32 + n11 * n24 * n32 + n12 * n21 * n34 - n11 * n22 * n34) * d;
  o[15] = (n12 * n23 * n31 - n13 * n22 * n31 + n13 * n21 * n32 - n11 * n23 * n32 - n12 * n21 * n33 + n11 * n22 * n33) * d;
  return o;
}

export function mat4Quantize(m, q = CLS_T_QUANT) {
  // kills float noise from rotated Y-up matrices; also the fingerprint base
  return m.map((v) => {
    const r = Math.round(v / q) * q;
    return r === 0 ? 0 : r; // -0 -> 0
  });
}

export function mat4IsIdentity(m, eps = CLS_T_QUANT) {
  const I = mat4Identity();
  for (let i = 0; i < 16; i++) if (Math.abs(m[i] - I[i]) > eps) return false;
  return true;
}

export function mat4Signature(m) {
  // stable string for skip-unchanged comparisons ("" = identity / none)
  if (!m || mat4IsIdentity(m)) return "";
  return mat4Quantize(m).map((v) => (+v.toFixed(6)).toString()).join(",");
}

/**
 * Relative transform of model B into model A's data space, or null when
 * the pair is effectively unmoved. Inputs: the two matrixWorld element
 * arrays (identity/undefined allowed).
 */
export function pairTransform(elemsA, elemsB) {
  const A = elemsA && elemsA.length === 16 ? [...elemsA] : mat4Identity();
  const B = elemsB && elemsB.length === 16 ? [...elemsB] : mat4Identity();
  const invA = mat4Invert(A);
  if (!invA) return null;
  const T = mat4Quantize(mat4Multiply(invA, B));
  return mat4IsIdentity(T) ? null : T;
}

export function applyMat4Point(m, x, y, z) {
  const w = m[3] * x + m[7] * y + m[11] * z + m[15] || 1;
  return [
    (m[0] * x + m[4] * y + m[8] * z + m[12]) / w,
    (m[1] * x + m[5] * y + m[9] * z + m[13]) / w,
    (m[2] * x + m[6] * y + m[10] * z + m[14]) / w,
  ];
}

/** AABB of a transformed AABB (8 corners), same {min,max} shape. */
export function transformBox(box, m) {
  const xs = [box.min.x, box.max.x], ys = [box.min.y, box.max.y], zs = [box.min.z, box.max.z];
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  for (const x of xs) for (const y of ys) for (const z of zs) {
    const p = applyMat4Point(m, x, y, z);
    if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0];
    if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1];
    if (p[2] < z0) z0 = p[2]; if (p[2] > z1) z1 = p[2];
  }
  return { min: { x: x0, y: y0, z: z0 }, max: { x: x1, y: y1, z: z1 } };
}

// ------------------------------------------------------------
// spatial hash over element boxes
// ------------------------------------------------------------
export function buildSpatialHash(items, cell = CLS_DEFAULT_CELL) {
  const map = new Map(); // "cx,cy,cz" -> number[] (indices into items)
  const c = cell;
  for (let i = 0; i < items.length; i++) {
    const b = items[i].box;
    const x0 = Math.floor(b.min.x / c), x1 = Math.floor(b.max.x / c);
    const y0 = Math.floor(b.min.y / c), y1 = Math.floor(b.max.y / c);
    const z0 = Math.floor(b.min.z / c), z1 = Math.floor(b.max.z / c);
    for (let x = x0; x <= x1; x++)
      for (let y = y0; y <= y1; y++)
        for (let z = z0; z <= z1; z++) {
          const key = x + "," + y + "," + z;
          let arr = map.get(key);
          if (!arr) map.set(key, (arr = []));
          arr.push(i);
        }
  }
  return { map, cell: c };
}

// v3: epoch-stamped visited array instead of a Set per probe. The old
// candidatesFor allocated (and GC'd) one Set per B element; on 100k
// element sets that dominated broadphase time. Same candidate set,
// zero allocation per probe.
function candidatesInto(hash, box, visited, epoch, out) {
  const c = hash.cell;
  out.length = 0;
  const x0 = Math.floor(box.min.x / c), x1 = Math.floor(box.max.x / c);
  const y0 = Math.floor(box.min.y / c), y1 = Math.floor(box.max.y / c);
  const z0 = Math.floor(box.min.z / c), z1 = Math.floor(box.max.z / c);
  for (let x = x0; x <= x1; x++)
    for (let y = y0; y <= y1; y++)
      for (let z = z0; z <= z1; z++) {
        const arr = hash.map.get(x + "," + y + "," + z);
        if (!arr) continue;
        for (let k = 0; k < arr.length; k++) {
          const i = arr[k];
          if (visited[i] === epoch) continue;
          visited[i] = epoch;
          out.push(i);
        }
      }
}

// ------------------------------------------------------------
// pair run
// items: [{ localId, guid, cls, box }]
// opts: { tolerance, cell, chunk, onProgress(pct), token:{cancelled} }
// ------------------------------------------------------------
export async function runPairClash(itemsA, itemsB, opts = {}) {
  const tolerance = opts.tolerance ?? CLS_DEFAULT_TOLERANCE;
  // adaptive unless the caller pins a cell (tests, tuning)
  const cell = opts.cell ?? adaptiveCell(itemsA, itemsB);
  const chunk = opts.chunk ?? 2000;
  const token = opts.token || {};
  const onProgress = opts.onProgress || (() => {});
  // strictly opt-in class-pair skips (accuracy first, see above)
  const skipPairs =
    opts.skipClassPairs instanceof Set && opts.skipClassPairs.size
      ? opts.skipClassPairs
      : null;
  let skippedByClass = 0;
  // building-grid boxes (cls-turned.js): Map(localId -> [s0,t0,y0,s1,t1,y1])
  // per side, same frame for both. Only an extra REJECTION of pairs whose
  // turned boxes do not touch: such elements cannot touch either.
  const turned = opts.turned?.A instanceof Map && opts.turned?.B instanceof Map ? opts.turned : null;
  let turnedRejected = 0;
  // relative transform B -> A data space (null/identity = unmoved pair).
  // Boxes are carried over here; triangles are carried over in the worker.
  // Element identity (localId/guid/attributes) is untouched.
  const transform =
    Array.isArray(opts.transform) && opts.transform.length === 16 && !mat4IsIdentity(opts.transform)
      ? mat4Quantize(opts.transform)
      : null;
  if (transform) itemsB = itemsB.map((it) => ({ ...it, box: transformBox(it.box, transform) }));

  const tBroad0 = performance.now();
  const hash = buildSpatialHash(itemsA, cell);
  const clashes = [];
  let tested = 0;
  const visited = new Int32Array(itemsA.length); // epoch stamps (QW1)
  const candIdx = [];
  let epoch = 0;
  let lastYield = performance.now();

  for (let start = 0; start < itemsB.length; start += chunk) {
    if (token.cancelled) break;
    const end = Math.min(start + chunk, itemsB.length);
    for (let j = start; j < end; j++) {
      const eb = itemsB[j];
      candidatesInto(hash, eb.box, visited, ++epoch, candIdx);
      for (let k = 0; k < candIdx.length; k++) {
        const ea = itemsA[candIdx[k]];
        if (ea.guid && eb.guid && ea.guid === eb.guid) continue; // same element
        if (skipPairs && skipPairs.has(classPairKey(ea.cls, eb.cls))) {
          skippedByClass++;
          continue;
        }
        tested++;
        const ov = boxOverlap(ea.box, eb.box);
        if (!ov || ov.depth < tolerance) continue;
        if (turned) {
          const ta = turned.A.get(ea.localId), tb = turned.B.get(eb.localId);
          if (ta && tb && !turnedOverlap(ta, tb)) { turnedRejected++; continue; }
        }
        clashes.push({
          key: sortedPairKey(ea.guid || "a" + ea.localId, eb.guid || "b" + eb.localId),
          a: { localId: ea.localId, guid: ea.guid, cls: ea.cls, name: ea.name || "", type: ea.type || "", storey: ea.storey || "" },
          b: { localId: eb.localId, guid: eb.guid, cls: eb.cls, name: eb.name || "", type: eb.type || "", storey: eb.storey || "" },
          depth: ov.depth,
          volume: ov.volume,
          center: ov.center,
          box: ov.box,
        });
      }
    }
    onProgress(Math.round((end / itemsB.length) * 100));
    // yield to the UI only when a frame budget has elapsed: browsers
    // clamp nested setTimeout(0) to ~4ms, so a yield per chunk was
    // pure sleeping on large sets (QW4)
    if (performance.now() - lastYield > 16) {
      await new Promise((r) => setTimeout(r, 0));
      lastYield = performance.now();
    }
  }

  // one clash per element pair (assemblies can produce duplicates)
  const seen = new Set();
  const unique = [];
  for (const c of clashes) {
    if (seen.has(c.key)) continue;
    seen.add(c.key);
    unique.push(c);
  }
  unique.sort((x, y) => y.depth - x.depth);

  // ---- narrow phase: triangle-precise verification of every candidate.
  // The box test above is only a FILTER (no false negatives); on rotated
  // buildings its false-positive rate is systemic, so candidates are
  // confirmed against real geometry whenever the models are provided.
  const broadMs = performance.now() - tBroad0;
  let final = unique;
  let phantoms = 0;
  let unverifiedCount = 0;
  let verified = false;
  let narrowTiming = null;
  if (!token.cancelled && opts.narrow?.modelA && opts.narrow?.modelB && unique.length) {
    const nv = await narrowVerify(unique, {
      modelA: opts.narrow.modelA,
      modelB: opts.narrow.modelB,
      tolerance,
      token,
      transform,
      transformSig: mat4Signature(transform),
      onProgress: opts.narrow.onProgress,
    });
    final = nv.clashes;
    phantoms = nv.phantoms;
    unverifiedCount = nv.unverified || 0;
    verified = nv.verified;
    narrowTiming = {
      fetchMs: nv.fetchMs || 0, verifyMs: nv.verifyMs || 0, poolWorkers: nv.poolWorkers || 0,
      poolDispatchMs: nv.poolDispatchMs || 0, poolShippedTris: nv.poolShippedTris || 0,
      meshesFetched: nv.meshesFetched || 0, meshesCached: nv.meshesCached || 0,
      kernelProfile: nv.kernelProfile || "",
      wallMs: nv.wallMs || 0, topMeshes: nv.topMeshes || null,
      poolComputeMs: nv.poolComputeMs || 0, poolJobs: nv.poolJobs || 0,
    };
    final.sort((x, y) => y.depth - x.depth);
  }

  return {
    tolerance,
    engine: CLS_ENGINE_VERSION,
    // order-normalized signature of the skip matrix used for THIS run:
    // the panel's skip-unchanged rule compares it so toggling the
    // checkbox never serves results computed under the other mode
    skipPairs: skipPairs ? [...skipPairs].sort().join(",") : "",
    // relative pose of the pair used for THIS run ("" = unmoved). Results
    // (center/box/region) are in A's data space under this transform.
    transform: mat4Signature(transform),
    clashes: final,
    stats: {
      aCount: itemsA.length,
      bCount: itemsB.length,
      cell,
      broadMs,
      fetchMs: narrowTiming?.fetchMs ?? 0,
      verifyMs: narrowTiming?.verifyMs ?? 0,
      poolWorkers: narrowTiming?.poolWorkers ?? 0,
      poolDispatchMs: narrowTiming?.poolDispatchMs ?? 0,
      poolShippedTris: narrowTiming?.poolShippedTris ?? 0,
      meshesFetched: narrowTiming?.meshesFetched ?? 0,
      meshesCached: narrowTiming?.meshesCached ?? 0,
      kernelProfile: narrowTiming?.kernelProfile ?? "",
      narrowWallMs: narrowTiming?.wallMs ?? 0,
      topMeshes: narrowTiming?.topMeshes ?? null,
      poolComputeMs: narrowTiming?.poolComputeMs ?? 0,
      poolJobs: narrowTiming?.poolJobs ?? 0,
      tested,
      skippedByClass,
      turnedRejected,
      candidates: unique.length,
      phantoms,
      unverified: unverifiedCount,
      verified,
      found: final.length,
    },
    cancelled: !!token.cancelled,
  };
}

// ------------------------------------------------------------
// browser-side collector for a fragments model
// returns [{ localId, guid, cls, box }] in meters (scene units)
// opts: { excludeClasses:Set, onProgress(pct) }
// ------------------------------------------------------------
export async function collectClashElements(model, opts = {}) {
  const excluded = opts.excludeClasses || CLS_EXCLUDED_CLASSES;
  const onProgress = opts.onProgress || (() => {});
  // localId -> storey name, built by the caller from the classifier FLOORS
  // map for THIS model (ids are per-model, so the map must be too)
  const storeyOf = opts.storeyByLocalId || null;
  // v11.4: known names/types by localId (from a previous collection). When
  // supplied, the attribute read is SKIPPED for those ids: a Force re-run
  // re-reads geometry (boxes), which is what changes, and keeps the
  // labels, which do not. Ids without a known name still get read.
  const knownAttrs = opts.knownAttrs || null; // Map(localId -> { name, type })
  if (typeof model?.getItemsOfCategories !== "function") return [];
  // fragments getBoxes applies model.object.matrixWorld before returning
  // (BoxManager.getAllBoxes) — the boxes are WORLD space, pose and root
  // baked in at CALL time. The engine works in per-model DATA space so
  // collected boxes stay valid across repositioning: un-bake with the
  // inverse world matrix. Identity (unmoved, no georef root) skips it.
  let unbake = null;
  try {
    const o = model.object;
    if (o?.matrixWorld) {
      o.updateMatrixWorld?.(true);
      const m = [...o.matrixWorld.elements];
      if (!mat4IsIdentity(mat4Quantize(m))) unbake = mat4Invert(m);
    }
  } catch (err) { unbake = null; }

  const cats = await model.getItemsOfCategories([/^IFC/i]);
  const idToCls = new Map();
  for (const [name, ids] of Object.entries(cats || {})) {
    const upper = String(name).toUpperCase();
    if (excluded.has(upper)) continue;
    for (const id of ids || []) idToCls.set(Number(id), upper);
  }
  let ids = [...idToCls.keys()];

  // geometry-only filter when available
  if (typeof model.getItemsIdsWithGeometry === "function") {
    try {
      const geom = new Set(
        ((await model.getItemsIdsWithGeometry()) || []).map(Number),
      );
      ids = ids.filter((id) => geom.has(id));
    } catch (e) { /* keep the category-derived list */ }
  }
  if (!ids.length) return [];

  // guids (batch) — stable identity across sessions/exports
  let guids = [];
  try {
    if (typeof model.getGuidsByLocalIds === "function")
      guids = (await model.getGuidsByLocalIds(ids)) || [];
  } catch (e) { /* fall back to localIds in the pair key */ }

  // boxes + attributes in batches (data-level, meters)
  const out = [];
  const BATCH = 2000;
  const readAttr = (item, key) => {
    const v = item?.[key];
    if (v == null) return "";
    return typeof v === "object" ? (v.value ?? "") : v;
  };
  // v11.2: boxes and attributes for a batch are independent API calls,
  // and consecutive batches are independent too. Fragments runs its own
  // worker; keeping a few requests in flight lets it pipeline instead of
  // idling between our awaits. Order is preserved by index; concurrency
  // is bounded so memory stays flat.
  const CONC = 4; // measured plateau, see cls-narrow STREAM_CONC
  const batches = [];
  for (let s = 0; s < ids.length; s += BATCH) batches.push(s);
  const results = new Array(batches.length);
  let done = 0, next = 0;
  const runOne = async (bi) => {
    const s0 = batches[bi];
    const slice = ids.slice(s0, s0 + BATCH);
    // attributes only for ids not already known
    const needIdx = [];
    if (knownAttrs) { for (let k = 0; k < slice.length; k++) if (!knownAttrs.has(slice[k])) needIdx.push(k); }
    const askIds = knownAttrs ? needIdx.map((k) => slice[k]) : slice;
    const [raw, got] = await Promise.all([
      model.getBoxes(slice),
      (async () => {
        try {
          if (askIds.length && typeof model.getItemsData === "function")
            return await model.getItemsData(askIds, { attributesDefault: true });
        } catch (e) { /* names optional: fall back to class only */ }
        return [];
      })(),
    ]);
    let attrs;
    if (!knownAttrs) attrs = got || [];
    else {
      attrs = new Array(slice.length);
      for (let k = 0; k < slice.length; k++) {
        const kn = knownAttrs.get(slice[k]);
        if (kn) attrs[k] = { Name: kn.name, ObjectType: kn.type };
      }
      for (let n = 0; n < needIdx.length; n++) attrs[needIdx[n]] = got?.[n] || {};
    }
    results[bi] = { s0, slice, raw, attrs };
    done++;
    onProgress(Math.round((done / batches.length) * 100));
  };
  const lanes = Array.from({ length: Math.min(CONC, batches.length) }, async () => {
    while (next < batches.length) { const bi = next++; await runOne(bi); }
  });
  await Promise.all(lanes);
  for (const r of results) {
    if (!r) continue;
    if (unbake && Array.isArray(r.raw))
      r.raw = r.raw.map((b) => (b?.min ? transformBox(b, unbake) : b));
    const { s0, slice, raw, attrs } = r;
    for (let k = 0; k < slice.length; k++) {
      const b = raw?.[k];
      if (!b || !b.min || !b.max) continue;
      const box = normBox(b);
      if (
        !isFinite(box.min.x) || !isFinite(box.max.x) ||
        box.max.x - box.min.x < 0
      )
        continue;
      const id = slice[k];
      const a = attrs[k] || {};
      const name = readAttr(a, "Name");
      const type = readAttr(a, "ObjectType");
      out.push({
        localId: id,
        guid: guids[s0 + k] || null,
        cls: idToCls.get(id) || "",
        name: name ? String(name) : "",
        type: type ? String(type) : "",
        storey: storeyOf?.get(id) || "",
        box,
      });
    }
  }
  return out;
}
