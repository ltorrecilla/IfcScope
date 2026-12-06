// ============================================================
// dxf-polylabel.js — Pole of Inaccessibility for a polygon
// ============================================================
// Port of Mapbox's "polylabel" algorithm (BSD-2-Clause):
//   https://github.com/mapbox/polylabel
//
// Given a polygon, returns the point inside it that is furthest from any
// edge — the "pole of inaccessibility". For room labels, this is much
// better than a centroid: an L-shaped or U-shaped room's centroid often
// falls outside the room, while the PoI always sits comfortably inside.
//
// Self-contained: tinyqueue is inlined (also BSD-2-Clause, by Vladimir
// Agafonkin). No npm install, no external files.
//
// API:
//   polylabel(polygon, precision = 1.0)
//     polygon   — array of rings. polygon[0] is the outer ring (CCW),
//                 polygon[1..] are holes (CW). Each ring is an array of
//                 [x, y] number pairs. Rings need NOT be closed
//                 (last point repeating the first is fine but not required).
//     precision — search granularity in input units. Default 1.0.
//                 For meters with a typical room, 0.05 is plenty.
//
//   Returns: { x, y, distance }
//     x, y      — coordinates of the pole of inaccessibility.
//     distance  — distance from that point to the nearest polygon edge.
//                 Negative if the polygon is degenerate / point ends up
//                 outside. For our caller (room labels), treat negative
//                 as a failure signal.
// ============================================================

export function polylabel(polygon, precision = 1.0) {
  if (!Array.isArray(polygon) || polygon.length === 0 || !Array.isArray(polygon[0]) || polygon[0].length < 3) {
    return { x: 0, y: 0, distance: -Infinity };
  }

  // Bounding box of the outer ring
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of polygon[0]) {
    if (p[0] < minX) minX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] > maxY) maxY = p[1];
  }

  const width = maxX - minX;
  const height = maxY - minY;
  const cellSize = Math.max(precision, Math.min(width, height));

  // Degenerate polygon — width or height effectively 0
  if (cellSize === precision && width < precision && height < precision) {
    return { x: minX, y: minY, distance: 0 };
  }

  const cellQueue = new TinyQueue([], compareMax);

  // Take centroid as the first guess
  let bestCell = getCentroidCell(polygon);

  // Bounding-box centroid as a second guess (sometimes beats centroid)
  const bboxCell = new Cell(minX + width / 2, minY + height / 2, 0, polygon);
  if (bboxCell.d > bestCell.d) bestCell = bboxCell;

  // Cover the polygon's bbox with initial cells
  let h = cellSize / 2;
  for (let x = minX; x < maxX; x += cellSize) {
    for (let y = minY; y < maxY; y += cellSize) {
      cellQueue.push(new Cell(x + h, y + h, h, polygon));
    }
  }

  while (cellQueue.length) {
    const cell = cellQueue.pop();

    if (cell.d > bestCell.d) bestCell = cell;

    // Skip cells that can't beat the best
    if (cell.max - bestCell.d <= precision) continue;

    // Subdivide
    h = cell.h / 2;
    cellQueue.push(new Cell(cell.x - h, cell.y - h, h, polygon));
    cellQueue.push(new Cell(cell.x + h, cell.y - h, h, polygon));
    cellQueue.push(new Cell(cell.x - h, cell.y + h, h, polygon));
    cellQueue.push(new Cell(cell.x + h, cell.y + h, h, polygon));
  }

  return { x: bestCell.x, y: bestCell.y, distance: bestCell.d };
}

// ============================================================
// Internals
// ============================================================

class Cell {
  constructor(x, y, h, polygon) {
    this.x = x;
    this.y = y;
    this.h = h;
    this.d = pointToPolygonDist(x, y, polygon); // signed; positive = inside
    this.max = this.d + this.h * Math.SQRT2;    // upper bound for this cell
  }
}

function compareMax(a, b) {
  return b.max - a.max;
}

// Signed distance from a point to the polygon boundary.
// Positive = inside, negative = outside.
function pointToPolygonDist(x, y, polygon) {
  let inside = false;
  let minDistSq = Infinity;

  for (let k = 0; k < polygon.length; k++) {
    const ring = polygon[k];
    for (let i = 0, len = ring.length, j = len - 1; i < len; j = i++) {
      const a = ring[i];
      const b = ring[j];

      // Ray-casting odd/even rule
      if (
        (a[1] > y !== b[1] > y) &&
        x < ((b[0] - a[0]) * (y - a[1])) / (b[1] - a[1]) + a[0]
      ) {
        inside = !inside;
      }

      minDistSq = Math.min(minDistSq, segDistSq(x, y, a, b));
    }
  }

  if (minDistSq === 0) return 0;
  return (inside ? 1 : -1) * Math.sqrt(minDistSq);
}

// Centroid of the outer ring as a starting guess. Falls back to the first
// vertex if the polygon has zero signed area (degenerate).
function getCentroidCell(polygon) {
  let area = 0, cx = 0, cy = 0;
  const points = polygon[0];
  for (let i = 0, len = points.length, j = len - 1; i < len; j = i++) {
    const a = points[i];
    const b = points[j];
    const f = a[0] * b[1] - b[0] * a[1];
    cx += (a[0] + b[0]) * f;
    cy += (a[1] + b[1]) * f;
    area += f * 3;
  }
  if (area === 0) return new Cell(points[0][0], points[0][1], 0, polygon);
  return new Cell(cx / area, cy / area, 0, polygon);
}

// Squared distance from a point (px, py) to a line segment (a, b).
function segDistSq(px, py, a, b) {
  let x = a[0], y = a[1];
  let dx = b[0] - x, dy = b[1] - y;

  if (dx !== 0 || dy !== 0) {
    const t = ((px - x) * dx + (py - y) * dy) / (dx * dx + dy * dy);
    if (t > 1) {
      x = b[0];
      y = b[1];
    } else if (t > 0) {
      x = x + dx * t;
      y = y + dy * t;
    }
  }

  dx = px - x;
  dy = py - y;
  return dx * dx + dy * dy;
}

// ============================================================
// TinyQueue — min-heap priority queue
// Inlined from https://github.com/mourner/tinyqueue (BSD-2-Clause).
// Used internally by polylabel; not exported.
// ============================================================

class TinyQueue {
  constructor(data = [], compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0)) {
    this.data = data;
    this.length = data.length;
    this.compare = compare;

    if (this.length > 0) {
      for (let i = (this.length >> 1) - 1; i >= 0; i--) this._down(i);
    }
  }

  push(item) {
    this.data.push(item);
    this._up(this.length++);
  }

  pop() {
    if (this.length === 0) return undefined;
    const top = this.data[0];
    const bottom = this.data.pop();
    this.length--;
    if (this.length > 0) {
      this.data[0] = bottom;
      this._down(0);
    }
    return top;
  }

  peek() {
    return this.data[0];
  }

  _up(pos) {
    const { data, compare } = this;
    const item = data[pos];
    while (pos > 0) {
      const parent = (pos - 1) >> 1;
      const current = data[parent];
      if (compare(item, current) >= 0) break;
      data[pos] = current;
      pos = parent;
    }
    data[pos] = item;
  }

  _down(pos) {
    const { data, compare } = this;
    const halfLength = this.length >> 1;
    const item = data[pos];
    while (pos < halfLength) {
      let bestChild = (pos << 1) + 1;
      const right = bestChild + 1;
      if (right < this.length && compare(data[right], data[bestChild]) < 0) {
        bestChild = right;
      }
      if (compare(data[bestChild], item) >= 0) break;
      data[pos] = data[bestChild];
      pos = bestChild;
    }
    data[pos] = item;
  }
}

// ============================================================
// Self-test (call from console to verify after install)
// ============================================================
// Usage: import { _testPolylabel } from "./js/webifc/dxf-polylabel.js";
//        _testPolylabel();
// Prints expected vs actual for three reference shapes. All deltas
// should be < 0.05 in the printed comparison.
// ============================================================

export function _testPolylabel() {
  const tol = 0.05;
  let pass = 0, fail = 0;

  const check = (label, got, expected) => {
    const dx = Math.abs(got.x - expected.x);
    const dy = Math.abs(got.y - expected.y);
    const ok = dx < tol && dy < tol;
    console.log(
      `[polylabel] ${label}: got (${got.x.toFixed(3)}, ${got.y.toFixed(3)}, d=${got.distance.toFixed(3)})` +
      ` expected (~${expected.x}, ~${expected.y}). ${ok ? "PASS" : "FAIL"}`,
    );
    ok ? pass++ : fail++;
  };

  // 1. Unit square — PoI should be at the center, distance ~0.5
  check("unit square",
    polylabel([[[0, 0], [1, 0], [1, 1], [0, 1]]], 0.01),
    { x: 0.5, y: 0.5 });

  // 2. 10×4 rectangle — PoI on the vertical centerline, distance ~2
  check("10x4 rectangle",
    polylabel([[[0, 0], [10, 0], [10, 4], [0, 4]]], 0.01),
    { x: 5, y: 2 });

  // 3. L-shape — PoI should sit in the wider arm, NOT at centroid
  //    Shape: outline of an L (10x10 minus a 5x5 corner)
  const lShape = [[[0, 0], [10, 0], [10, 5], [5, 5], [5, 10], [0, 10]]];
  const lPoI = polylabel(lShape, 0.01);
  console.log(`[polylabel] L-shape: got (${lPoI.x.toFixed(3)}, ${lPoI.y.toFixed(3)}, d=${lPoI.distance.toFixed(3)})`);
  // For an L of this geometry, PoI distance ≈ 2.5
  const lOk = lPoI.distance > 2 && lPoI.distance < 3;
  console.log(`[polylabel] L-shape PoI inside wide arm: ${lOk ? "PASS" : "FAIL"}`);
  lOk ? pass++ : fail++;

  // 4. Donut (square with square hole). PoI should be midway in the ring,
  //    not in the centre. Outer CCW, hole CW.
  const donut = [
    [[0, 0], [10, 0], [10, 10], [0, 10]],          // outer
    [[3, 3], [3, 7], [7, 7], [7, 3]],              // hole (CW)
  ];
  const donutPoI = polylabel(donut, 0.01);
  console.log(`[polylabel] donut: got (${donutPoI.x.toFixed(3)}, ${donutPoI.y.toFixed(3)}, d=${donutPoI.distance.toFixed(3)})`);
  // PoI should sit in the ring portion, distance ≈ 1.5
  const donutOk = donutPoI.distance > 1 && donutPoI.distance < 2;
  console.log(`[polylabel] donut PoI within ring: ${donutOk ? "PASS" : "FAIL"}`);
  donutOk ? pass++ : fail++;

  // 5. Degenerate — single line (zero area). Should not throw.
  const line = polylabel([[[0, 0], [1, 0], [0, 0]]], 0.01);
  const lineOk = Number.isFinite(line.x) && Number.isFinite(line.y);
  console.log(`[polylabel] degenerate line did not throw: ${lineOk ? "PASS" : "FAIL"}`);
  lineOk ? pass++ : fail++;

  console.log(`[polylabel] ${pass}/${pass + fail} tests passed`);
  return { pass, fail };
}

export default polylabel;
