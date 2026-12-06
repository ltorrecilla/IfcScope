// ============================================================
// dxf-geometry.js — 2D geometry primitives for the DXF export engine
// ============================================================
// Pure functions, no external dependencies. Inputs and outputs are plain
// arrays of [x, y] points. No THREE.js types.
//
// Functions provided:
//   extractBoundaryEdges  — find boundary edges of a triangulated surface
//   chainEdgesIntoLoops   — walk edges into closed vertex-index loops
//   indicesToXY           — convert vertex-index loop + buffer → [x, y] points
//   signedArea            — positive for CCW polygons, negative for CW
//   polygonArea           — absolute area (always >= 0)
//   ensureCCW / ensureCW  — return a polygon with the requested winding
//   simplifyDP            — Douglas-Peucker reduction
//   closeRing / openRing  — toggle whether last point repeats the first
//   bbox                  — bounding box [minX, minY, maxX, maxY]
//
// All algorithms are O(n) or O(n log n). No heap allocations in hot loops
// beyond array growth.
// ============================================================

// ─── Boundary edge extraction ────────────────────────────────────────────────
// Given a flat triangle-index array (3 indices per triangle), find every edge
// that appears in exactly one triangle — those are the boundary.
// Returns an array of edges as [vertexIndexA, vertexIndexB].
export function extractBoundaryEdges(triangleIndices) {
  if (!triangleIndices || triangleIndices.length < 3) return [];

  // Counts edges by canonical key (low|high vertex pair).
  // Map gives O(1) lookup and survives any vertex-index magnitude.
  const counts = new Map();
  const dirs = new Map(); // remember original direction for boundary reuse

  for (let i = 0; i + 2 < triangleIndices.length; i += 3) {
    const a = triangleIndices[i];
    const b = triangleIndices[i + 1];
    const c = triangleIndices[i + 2];
    bumpEdge(counts, dirs, a, b);
    bumpEdge(counts, dirs, b, c);
    bumpEdge(counts, dirs, c, a);
  }

  const boundary = [];
  for (const [key, count] of counts) {
    if (count === 1) boundary.push(dirs.get(key));
  }
  return boundary;
}

function bumpEdge(counts, dirs, u, v) {
  const lo = u < v ? u : v;
  const hi = u < v ? v : u;
  const key = lo * 1e9 + hi; // numeric key — faster than string concat
  counts.set(key, (counts.get(key) || 0) + 1);
  if (!dirs.has(key)) dirs.set(key, [u, v]);
}

// ─── Edge chaining ───────────────────────────────────────────────────────────
// Build closed loops by walking the adjacency graph.
// Returns array of loops; each loop is an array of vertex indices.
// Open chains (loops that don't close back to start) are returned too, with
// a property `closed = false`. Caller can decide what to do.
export function chainEdgesIntoLoops(edges) {
  if (!edges || edges.length === 0) return [];

  // adj: vertexId → array of connected vertexIds (with multiplicity).
  // Modified destructively as edges are consumed.
  const adj = new Map();
  for (const [a, b] of edges) {
    pushAdj(adj, a, b);
    pushAdj(adj, b, a);
  }

  const loops = [];

  while (adj.size > 0) {
    // Start vertex: any remaining vertex
    const startV = adj.keys().next().value;
    const loop = [startV];
    let current = startV;
    let closed = false;

    while (true) {
      const neighbors = adj.get(current);
      if (!neighbors || neighbors.length === 0) break;

      // Greedy: take first available neighbor
      const next = neighbors[0];
      consumeAdj(adj, current, next);

      if (next === startV) { closed = true; break; }

      loop.push(next);
      current = next;
    }

    if (loop.length >= 2) {
      loop.closed = closed;
      loops.push(loop);
    }
  }

  return loops;
}

function pushAdj(adj, u, v) {
  let list = adj.get(u);
  if (!list) { list = []; adj.set(u, list); }
  list.push(v);
}

function consumeAdj(adj, u, v) {
  const lu = adj.get(u);
  if (lu) {
    const i = lu.indexOf(v);
    if (i !== -1) lu.splice(i, 1);
    if (lu.length === 0) adj.delete(u);
  }
  const lv = adj.get(v);
  if (lv) {
    const j = lv.indexOf(u);
    if (j !== -1) lv.splice(j, 1);
    if (lv.length === 0) adj.delete(v);
  }
}

// ─── Vertex-index loop → 2D points ───────────────────────────────────────────
// Takes a loop of vertex indices and reads coords from the buffer, dropping
// one axis. Default drops Y (suits y-up Fragments models on a horizontal cut).
//   drop = 0 → keep [y, z]    (drop X — vertical cut, plane normal along X)
//   drop = 1 → keep [x, z]    (drop Y — horizontal cut on y-up model)  [DEFAULT]
//   drop = 2 → keep [x, y]    (drop Z — horizontal cut on z-up model)
export function indicesToXY(loop, buffer, drop = 1) {
  const out = new Array(loop.length);
  for (let i = 0; i < loop.length; i++) {
    const base = loop[i] * 3;
    if (drop === 1) out[i] = [buffer[base], -buffer[base + 2]];
    else if (drop === 2) out[i] = [buffer[base], buffer[base + 1]];
    else out[i] = [buffer[base + 1], buffer[base + 2]];
  }
  return out;
}

// ─── Area + orientation ──────────────────────────────────────────────────────
// Signed area via the shoelace formula. Positive = CCW, negative = CW.
// Closed polygon (last == first) and open are both handled — the loop closes
// implicitly via the modulo.
export function signedArea(points) {
  if (!points || points.length < 3) return 0;
  let s = 0;
  for (let i = 0, n = points.length; i < n; i++) {
    const j = (i + 1) % n;
    s += points[i][0] * points[j][1] - points[j][0] * points[i][1];
  }
  return s / 2;
}

export function polygonArea(points) {
  return Math.abs(signedArea(points));
}

// Returns the polygon in counter-clockwise order. Reverses if needed.
// Non-destructive — returns a new array.
export function ensureCCW(points) {
  return signedArea(points) < 0 ? points.slice().reverse() : points.slice();
}

// Returns the polygon in clockwise order. For holes.
export function ensureCW(points) {
  return signedArea(points) > 0 ? points.slice().reverse() : points.slice();
}

// ─── Douglas-Peucker simplification ──────────────────────────────────────────
// Tolerance is in input units. Preserves the start + end vertices (for a
// closed polygon, that means one vertex is always preserved as the loop
// anchor — that's fine for our use).
export function simplifyDP(points, tolerance) {
  if (!points || points.length <= 2) return points ? points.slice() : [];
  if (tolerance <= 0) return points.slice();

  const tolSq = tolerance * tolerance;
  // Marker array: which points to keep
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;

  // Iterative DP via a stack of [start, end] ranges
  const stack = [[0, points.length - 1]];
  while (stack.length) {
    const [start, end] = stack.pop();
    if (end - start < 2) continue;

    let maxDistSq = 0;
    let maxIdx = start;
    const a = points[start];
    const b = points[end];

    for (let i = start + 1; i < end; i++) {
      const d = perpDistSq(points[i], a, b);
      if (d > maxDistSq) {
        maxDistSq = d;
        maxIdx = i;
      }
    }

    if (maxDistSq > tolSq) {
      keep[maxIdx] = 1;
      stack.push([start, maxIdx]);
      stack.push([maxIdx, end]);
    }
  }

  const result = [];
  for (let i = 0; i < points.length; i++) if (keep[i]) result.push(points[i]);
  return result;
}

// Squared perpendicular distance from point p to the infinite line ab.
function perpDistSq(p, a, b) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) {
    const ex = p[0] - a[0];
    const ey = p[1] - a[1];
    return ex * ex + ey * ey;
  }
  const cross = (p[0] - a[0]) * dy - (p[1] - a[1]) * dx;
  return (cross * cross) / lenSq;
}

// ─── Ring helpers ────────────────────────────────────────────────────────────
// Ensure last point == first point (DXF-compatible closed polyline).
export function closeRing(points) {
  if (!points || points.length === 0) return [];
  const first = points[0];
  const last = points[points.length - 1];
  if (first[0] === last[0] && first[1] === last[1]) return points.slice();
  return [...points, [first[0], first[1]]];
}

// Ensure last point != first point. Strips the closing duplicate if present.
export function openRing(points) {
  if (!points || points.length === 0) return [];
  if (points.length < 2) return points.slice();
  const first = points[0];
  const last = points[points.length - 1];
  if (first[0] === last[0] && first[1] === last[1]) return points.slice(0, -1);
  return points.slice();
}

// ─── Bounding box ────────────────────────────────────────────────────────────
// Returns [minX, minY, maxX, maxY] or null for empty input.
export function bbox(points) {
  if (!points || points.length === 0) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of points) {
    if (p[0] < minX) minX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] > maxY) maxY = p[1];
  }
  return [minX, minY, maxX, maxY];
}

// ─── Collinear segment merging ───────────────────────────────────────────────
// Fuse segments on the same infinite line that touch/overlap into the longest
// spans. Input/output are [[x,y],[x,y]] segments. A real gap (e.g. a door
// opening) stays split — joinTol is tiny on purpose.
//   angTol  — direction tolerance, radians (default ~0.5°)
//   perpTol — max perpendicular distance to count as the same line (model units)
//   joinTol — max gap along the line to still merge (model units)
export function mergeCollinearSegments(segments, opts = {}) {
  if (!segments || segments.length < 2) return segments ? segments.slice() : [];
  const angTol = Number.isFinite(opts.angTol) ? opts.angTol : 0.0087; // ~0.5°
  const perpTol = Number.isFinite(opts.perpTol) ? opts.perpTol : 1e-3; // 1 mm
  const joinTol = Number.isFinite(opts.joinTol) ? opts.joinTol : 1e-3; // 1 mm

  const clusters = new Map();
  for (const seg of segments) {
    if (!seg || seg.length !== 2) continue;
    const p1 = seg[0], p2 = seg[1];
    let dx = p2[0] - p1[0], dy = p2[1] - p1[1];
    const len = Math.hypot(dx, dy);
    if (len === 0) continue;                       // zero-length — drop
    dx /= len; dy /= len;
    if (dx < 0 || (dx === 0 && dy < 0)) { dx = -dx; dy = -dy; } // canonical dir
    const angle = Math.atan2(dy, dx);              // (-π/2, π/2]
    const c = -dy * p1[0] + dx * p1[1];            // signed perp offset
    const key = Math.round(angle / angTol) + ":" + Math.round(c / perpTol);
    let cl = clusters.get(key);
    if (!cl) { cl = { dx, dy, p0: p1, intervals: [] }; clusters.set(key, cl); }
    const t1 = (p1[0] - cl.p0[0]) * cl.dx + (p1[1] - cl.p0[1]) * cl.dy;
    const t2 = (p2[0] - cl.p0[0]) * cl.dx + (p2[1] - cl.p0[1]) * cl.dy;
    cl.intervals.push(t1 < t2 ? [t1, t2] : [t2, t1]);
  }

  const out = [];
  for (const cl of clusters.values()) {
    cl.intervals.sort((a, b) => a[0] - b[0]);
    let s = cl.intervals[0][0], e = cl.intervals[0][1];
    for (let i = 1; i < cl.intervals.length; i++) {
      const ns = cl.intervals[i][0], ne = cl.intervals[i][1];
      if (ns <= e + joinTol) { if (ne > e) e = ne; }
      else { out.push(spanToSeg(cl, s, e)); s = ns; e = ne; }
    }
    out.push(spanToSeg(cl, s, e));
  }
  return out;
}

function spanToSeg(cl, s, e) {
  return [
    [cl.p0[0] + cl.dx * s, cl.p0[1] + cl.dy * s],
    [cl.p0[0] + cl.dx * e, cl.p0[1] + cl.dy * e],
  ];
}

// ============================================================
// Self-test
// ============================================================
// Call _testGeometry() from console to verify.
// ============================================================

export function _testGeometry() {
  const tol = 1e-6;
  let pass = 0, fail = 0;
  const ok = (cond, label) => {
    if (cond) { pass++; console.log(`[geometry] ${label}: PASS`); }
    else { fail++; console.log(`[geometry] ${label}: FAIL`); }
  };
  const approxEq = (a, b) => Math.abs(a - b) < tol;

  // 1. Boundary extraction on a quad split into 2 triangles
  //    Vertices: 0=(0,0) 1=(1,0) 2=(1,1) 3=(0,1)
  //    Triangles: (0,1,2) and (0,2,3)
  //    Boundary should be 4 edges: 0-1, 1-2, 2-3, 3-0
  //    Shared edge 0-2 is interior (count == 2), not boundary
  {
    const tris = [0, 1, 2, 0, 2, 3];
    const edges = extractBoundaryEdges(tris);
    ok(edges.length === 4, `boundary on a 2-tri quad has 4 edges (got ${edges.length})`);
  }

  // 2. Chain edges into a closed loop
  {
    const edges = [[0, 1], [1, 2], [2, 3], [3, 0]];
    const loops = chainEdgesIntoLoops(edges);
    ok(loops.length === 1, `chain → 1 loop (got ${loops.length})`);
    ok(loops[0].length === 4, `loop has 4 vertices (got ${loops[0]?.length})`);
    ok(loops[0].closed === true, `loop is closed`);
  }

  // 3. Chain TWO disjoint loops (donut)
  {
    const edges = [
      [0, 1], [1, 2], [2, 3], [3, 0],     // outer square
      [4, 5], [5, 6], [6, 7], [7, 4],     // inner square
    ];
    const loops = chainEdgesIntoLoops(edges);
    ok(loops.length === 2, `donut → 2 loops (got ${loops.length})`);
  }

  // 4. Signed area sign
  {
    const ccw = [[0, 0], [1, 0], [1, 1], [0, 1]];
    const cw = [[0, 0], [0, 1], [1, 1], [1, 0]];
    ok(signedArea(ccw) > 0, "CCW square has positive area");
    ok(signedArea(cw) < 0, "CW  square has negative area");
    ok(approxEq(Math.abs(signedArea(ccw)), 1), "unit square area is 1");
  }

  // 5. ensureCCW reverses CW
  {
    const cw = [[0, 0], [0, 1], [1, 1], [1, 0]];
    const fixed = ensureCCW(cw);
    ok(signedArea(fixed) > 0, "ensureCCW flipped CW input");
  }

  // 6. DP simplification — straight line of 5 collinear points → 2 points
  {
    const line = [[0, 0], [1, 0], [2, 0], [3, 0], [4, 0]];
    const simp = simplifyDP(line, 0.001);
    ok(simp.length === 2, `5 collinear points reduce to 2 (got ${simp.length})`);
  }

  // 7. DP simplification — sharp turn preserved
  {
    const sharp = [[0, 0], [1, 0], [1.01, 0.0], [2, 0], [2, 2]];
    const simp = simplifyDP(sharp, 0.05);
    ok(simp.length === 3, `sharp turn preserves 3 points (got ${simp.length})`);
  }

  // 8. indicesToXY drops the Y axis by default (y-up)
  {
    const buf = new Float32Array([
      1, 99, 2,   // vertex 0 → (1, 2) after dropping y=99
      3, 99, 4,   // vertex 1 → (3, 4)
      5, 99, 6,   // vertex 2 → (5, 6)
    ]);
    const pts = indicesToXY([0, 1, 2], buf, 1);
    ok(approxEq(pts[0][0], 1) && approxEq(pts[0][1], 2), "indicesToXY drop=1 vertex 0");
    ok(approxEq(pts[2][0], 5) && approxEq(pts[2][1], 6), "indicesToXY drop=1 vertex 2");
  }

  // 9. closeRing / openRing round-trip
  {
    const open = [[0, 0], [1, 0], [1, 1], [0, 1]];
    const closed = closeRing(open);
    ok(closed.length === 5 && closed[4][0] === 0 && closed[4][1] === 0, "closeRing appends start");
    const re_open = openRing(closed);
    ok(re_open.length === 4, "openRing strips closing duplicate");
  }

  // 10. bbox
  {
    const b = bbox([[-1, -2], [3, 5], [0, 0]]);
    ok(b[0] === -1 && b[1] === -2 && b[2] === 3 && b[3] === 5, "bbox correct");
  }

  // 11. End-to-end: 2-triangle quad → boundary → chained loop → 4-point ring
  {
    const tris = [0, 1, 2, 0, 2, 3];
    const edges = extractBoundaryEdges(tris);
    const loops = chainEdgesIntoLoops(edges);
    const buf = new Float32Array([
      0, 0, 0,
      1, 0, 0,
      1, 0, 1,
      0, 0, 1,
    ]);
    const ring = indicesToXY(loops[0], buf, 1);
    const ringCCW = ensureCCW(ring);
    ok(ringCCW.length === 4 && approxEq(polygonArea(ringCCW), 1),
      `end-to-end: quad → CCW ring of area 1 (got area ${polygonArea(ringCCW).toFixed(3)})`);
  }

  // 12. merge: chain of 3 collinear → 1 span
  {
    const m = mergeCollinearSegments([[[0, 0], [1, 0]], [[1, 0], [2, 0]], [[2, 0], [3, 0]]]);
    ok(m.length === 1, `merge: chain → 1 (got ${m.length})`);
    ok(approxEq(m[0][0][0], 0) && approxEq(m[0][1][0], 3), "merge: span 0→3");
  }
  // 13. merge: real gap stays split
  {
    const m = mergeCollinearSegments([[[0, 0], [1, 0]], [[2, 0], [3, 0]]]);
    ok(m.length === 2, `merge: door gap preserved (got ${m.length})`);
  }
  // 14. merge: overlap → 1
  {
    const m = mergeCollinearSegments([[[0, 0], [2, 0]], [[1, 0], [3, 0]]]);
    ok(m.length === 1 && approxEq(m[0][1][0], 3), "merge: overlap 0→3");
  }
  // 15. merge: parallel offset NOT merged
  {
    const m = mergeCollinearSegments([[[0, 0], [1, 0]], [[0, 1], [1, 1]]]);
    ok(m.length === 2, "merge: parallel offset separate");
  }
  // 16. merge: opposite-direction collinear touching → 1
  {
    const m = mergeCollinearSegments([[[0, 0], [1, 0]], [[2, 0], [1, 0]]]);
    ok(m.length === 1 && approxEq(m[0][0][0], 0) && approxEq(m[0][1][0], 2),
      "merge: opposite-dir 0→2");
  }
  // 17. merge: L-corner stays 2
  {
    const m = mergeCollinearSegments([[[0, 0], [1, 0]], [[1, 0], [1, 1]]]);
    ok(m.length === 2, "merge: perpendicular not merged");
  }

  console.log(`[geometry] ${pass}/${pass + fail} tests passed`);
  return { pass, fail };
}
