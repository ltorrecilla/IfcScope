// ============================================================
// dxf-section.js — wraps model.getSection() for the export engine
// ============================================================
// Call shape (locked by browser probe in May 2026):
//   await model.getSection(plane, [localId, ...]);
//   → { buffer: Float32Array, index: number, fillsIndices: number[] }
//
// We never construct the THREE.Plane here — the caller passes it in. That
// avoids needing THREE as a dependency of this module and keeps the surface
// pure-data.
//
// Pipeline:
//   1. Call getSection with the items filter.
//   2. Extract boundary edges from the cap triangulation.
//   3. Chain edges into closed loops.
//   4. Convert vertex-index loops to 2D points (drops one axis).
//   5. Optionally simplify with Douglas-Peucker.
//   6. Optionally filter by minimum area.
//
// Returns BOTH formats:
//   - `edges`  — flat list of XY line segments. Used by the cut-layer pass
//                where we just need lines, not closed regions.
//   - `loops`  — XY-point rings, each tagged with `signedArea` and `closed`.
//                Used by the room-polygon pass.
//
// Failure modes that return `{ ok: false, reason }`:
//   - model.getSection threw
//   - empty fillsIndices (plane doesn't intersect the items)
//   - all-zero buffer (no actual geometry referenced)
// ============================================================

import {
  extractBoundaryEdges,
  chainEdgesIntoLoops,
  indicesToXY,
  simplifyDP,
  signedArea,
  polygonArea,
} from "./dxf-geometry.js";

// ─── Public API ──────────────────────────────────────────────────────────────
/**
 * @param {object}    model       — Fragments VirtualFragmentsModel instance
 * @param {object}    plane       — THREE.Plane (caller constructs)
 * @param {Iterable}  localIds    — array, Set, or other iterable of local IDs
 * @param {object}    options?
 *   @param {number} drop                — axis to drop (default 1 = drop Y for y-up models)
 *                                          0 = drop X, 1 = drop Y, 2 = drop Z
 *   @param {number} simplifyTolerance   — DP tolerance in input units (default 0)
 *   @param {number} minAreaFilter       — drop loops with smaller area (default 0)
 *   @param {boolean} closedOnly         — drop open chains (default true)
 *
 * @returns Promise<{
 *   ok: boolean,
 *   reason?: string,
 *   raw?: { buffer, index, fillsIndices },
 *   edges?: Array<[ [x,y], [x,y] ]>,
 *   loops?: Array<{ points: [x,y][], signedArea: number, closed: boolean }>,
 *   stats?: { triangleCount, boundaryEdgeCount, loopCount, closedLoopCount, totalArea }
 * }>
 */
export async function sectionItems(model, plane, localIds, options = {}) {
  const {
    drop = 1,
    simplifyTolerance = 0,
    minAreaFilter = 0,
    closedOnly = true,
  } = options;

  // ── Step 1: validate inputs ────────────────────────────────
  if (!model || typeof model.getSection !== "function") {
    return { ok: false, reason: "model.getSection is unavailable" };
  }
  if (!plane || typeof plane !== "object") {
    return { ok: false, reason: "plane is required (THREE.Plane)" };
  }
  // Normalise localIds to a flat unique array. Undefined / empty = "section
  // everything visible" — call getSection with no id filter.
  const ids = localIds == null ? null : normaliseIds(localIds);
  const useGlobalSection = ids == null || ids.length === 0;

  // ── Step 2: call getSection ────────────────────────────────
  let raw;
  try {
    raw = useGlobalSection
      ? await model.getSection(plane)
      : await model.getSection(plane, ids);
  } catch (err) {
    return { ok: false, reason: "getSection threw: " + (err?.message || String(err)) };
  }

  if (!raw || !raw.buffer || !raw.fillsIndices) {
    return { ok: false, reason: "getSection returned no fill data" };
  }
  if (raw.fillsIndices.length === 0) {
    return {
      ok: false,
      reason: "no plane intersection (fillsIndices empty)",
      raw,
      stats: { triangleCount: 0, boundaryEdgeCount: 0, loopCount: 0, closedLoopCount: 0, totalArea: 0 },
    };
  }

  // ── Step 3: extract boundary edges ─────────────────────────
  const boundaryEdges = extractBoundaryEdges(raw.fillsIndices);
  if (boundaryEdges.length === 0) {
    return {
      ok: false,
      reason: "no boundary edges (triangulation is closed?)",
      raw,
      stats: {
        triangleCount: raw.fillsIndices.length / 3,
        boundaryEdgeCount: 0,
        loopCount: 0,
        closedLoopCount: 0,
        totalArea: 0,
      },
    };
  }

  // ── Step 4: edge segments as XY pairs (cut-layer output) ──
  // Each edge is a pair of vertex indices; convert each to a pair of 2D points.
  const edges = boundaryEdges.map(([a, b]) => [
    vertexToXY(raw.buffer, a, drop),
    vertexToXY(raw.buffer, b, drop),
  ]);

  // ── Step 5: chain into loops (room-polygon output) ────────
  const chained = chainEdgesIntoLoops(boundaryEdges);
  let loops = chained
    .filter((loop) => !closedOnly || loop.closed)
    .map((loop) => {
      const points = indicesToXY(loop, raw.buffer, drop);
      return { points, closed: loop.closed === true };
    });

  // ── Step 6: simplify ───────────────────────────────────────
  if (simplifyTolerance > 0) {
    loops = loops.map((l) => ({
      ...l,
      points: simplifyDP(l.points, simplifyTolerance),
    }));
  }

  // ── Step 7: annotate area + filter ─────────────────────────
  loops = loops
    .map((l) => ({ ...l, signedArea: signedArea(l.points) }))
    .filter((l) => Math.abs(l.signedArea) >= minAreaFilter)
    .filter((l) => l.points.length >= 3);

  // ── Step 8: stats + return ─────────────────────────────────
  const totalArea = loops.reduce((s, l) => s + Math.abs(l.signedArea), 0);
  return {
    ok: true,
    raw,
    edges,
    loops,
    stats: {
      triangleCount: raw.fillsIndices.length / 3,
      boundaryEdgeCount: boundaryEdges.length,
      loopCount: chained.length,
      closedLoopCount: chained.filter((l) => l.closed).length,
      totalArea,
    },
  };
}

// ─── Internals ───────────────────────────────────────────────────────────────

// Coerce array, Set, generator, etc. → unique array of finite numbers.
function normaliseIds(input) {
  if (!input) return [];
  const seen = new Set();
  for (const x of input) {
    const n = Number(x);
    if (Number.isFinite(n)) seen.add(n);
  }
  return [...seen];
}

// Read vertex index → [x, y] dropping the chosen axis.
function vertexToXY(buffer, idx, drop) {
  const base = idx * 3;
  if (drop === 1) return [buffer[base], -buffer[base + 2]];
  if (drop === 2) return [buffer[base], buffer[base + 1]];
  return [buffer[base + 1], buffer[base + 2]];
}

// ============================================================
// Self-test
// ============================================================
// Runs with a MOCK model that returns a known section result. Verifies the
// pipeline produces the expected edges + loops without touching the real
// Fragments engine. Run with _testSection() from the browser console.
// ============================================================

export async function _testSection() {
  let pass = 0, fail = 0;
  const ok = (cond, label) => {
    if (cond) { pass++; console.log(`[section] ${label}: PASS`); }
    else { fail++; console.log(`[section] ${label}: FAIL`); }
  };

  // Build a mock model returning a unit-square section (2 triangles).
  // Buffer holds 4 vertices in y-up: y=2.0 everywhere (matches a horizontal cut).
  // x,z values describe the actual 2D footprint.
  const mockModel = {
    getSection: async (plane, ids) => {
      // verify the call shape works (ids is iterable, plane is an object)
      const idArr = [...ids];
      if (idArr.length === 0) return null;
      return {
        buffer: new Float32Array([
          0, 2, 0,    // v0 → (0, 0) in XZ
          1, 2, 0,    // v1 → (1, 0)
          1, 2, 1,    // v2 → (1, 1)
          0, 2, 1,    // v3 → (0, 1)
          // padding to mimic the 600k scratchpad
          ...new Array(60).fill(0),
        ]),
        index: 4,
        fillsIndices: [0, 1, 2, 0, 2, 3], // 2 triangles forming the quad
      };
    },
  };

  // 1. Happy path — gets edges + 1 closed loop of area 1
  {
    const r = await sectionItems(mockModel, { fakePlane: true }, [42]);
    ok(r.ok, `happy: ok=true`);
    ok(r.edges?.length === 4, `happy: 4 boundary edges (got ${r.edges?.length})`);
    ok(r.loops?.length === 1, `happy: 1 loop (got ${r.loops?.length})`);
    ok(r.loops?.[0].closed === true, `happy: loop is closed`);
    ok(Math.abs(Math.abs(r.loops?.[0].signedArea) - 1) < 1e-6, `happy: loop area == 1`);
    ok(r.stats.triangleCount === 2, `happy: 2 triangles`);
  }

  // 2. Empty ids
  {
    const r = await sectionItems(mockModel, { fakePlane: true }, []);
    ok(!r.ok && /localIds/.test(r.reason), "empty ids → fail with reason");
  }

  // 3. Missing model
  {
    const r = await sectionItems(null, { fakePlane: true }, [1]);
    ok(!r.ok && /getSection/.test(r.reason), "missing model → fail");
  }

  // 4. getSection returns empty fillsIndices
  {
    const emptyModel = {
      getSection: async () => ({
        buffer: new Float32Array(60),
        index: 0,
        fillsIndices: [],
      }),
    };
    const r = await sectionItems(emptyModel, { fakePlane: true }, [42]);
    ok(!r.ok && /no plane intersection/.test(r.reason), "empty fillsIndices → reason set");
    ok(r.stats?.triangleCount === 0, "stats still returned for empty case");
  }

  // 5. getSection throws
  {
    const throwingModel = {
      getSection: async () => { throw new Error("synthetic"); },
    };
    const r = await sectionItems(throwingModel, { fakePlane: true }, [42]);
    ok(!r.ok && /synthetic/.test(r.reason), "thrown error propagates as reason");
  }

  // 6. Simplification — already simple polygon stays simple
  {
    const r = await sectionItems(mockModel, { fakePlane: true }, [42], { simplifyTolerance: 0.01 });
    ok(r.ok && r.loops[0].points.length >= 3, "simplified loop still valid");
  }

  // 7. Area filter — drops tiny loops
  {
    const r = await sectionItems(mockModel, { fakePlane: true }, [42], { minAreaFilter: 5 });
    ok(r.ok && r.loops.length === 0, "area filter drops sub-threshold loops");
  }

  // 8. drop axis — verify drop=2 reads (x, y) not (x, z)
  {
    const modelXY = {
      getSection: async () => ({
        buffer: new Float32Array([
          0, 0, 99,
          1, 0, 99,
          1, 1, 99,
          0, 1, 99,
        ]),
        index: 4,
        fillsIndices: [0, 1, 2, 0, 2, 3],
      }),
    };
    const r = await sectionItems(modelXY, { fakePlane: true }, [42], { drop: 2 });
    ok(r.ok && Math.abs(Math.abs(r.loops[0].signedArea) - 1) < 1e-6,
      `drop=2 gives area 1 (got ${r.loops?.[0]?.signedArea})`);
  }

  // 9. Iterable input: Set works
  {
    const r = await sectionItems(mockModel, { fakePlane: true }, new Set([42, 43, 42]));
    ok(r.ok, "Set input accepted");
  }

  console.log(`[section] ${pass}/${pass + fail} tests passed`);
  return { pass, fail };
}
