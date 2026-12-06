// ============================================================
// dxf-drawing.js — neutral drawing intermediate representation
// ============================================================
// Builds a plain-data Drawing object from accumulated geometry, then applies
// the wizard's Step 4 transforms (origin shift + unit scale) in one pass.
//
// This module deliberately does NOT call DxfManager. It produces a clean
// data structure that `dxf-output.js` will translate to whatever DxfManager
// wants. Decoupling means engine API drift only hits dxf-output.js.
//
// Builder pattern:
//   const d = createDrawing({ storeyName, filename, outputConfig });
//   addEdges(d, segments, layerSpec);          // from dxf-project.js
//   addEdges(d, cutSegments, cutLayerSpec);    // from dxf-section.js
//   addClosedRing(d, outerRing, areaLayerSpec); // from dxf-rooms.js
//   addText(d, point, lines, labelLayerSpec);   // from dxf-rooms.js
//   finalizeDrawing(d);                         // applies transform once
//
// After finalize:
//   d.bbox       — bounding box of all final geometry
//   d.transform  — { shiftX, shiftY, scale } that was applied
//   d.finalized  — true
//
// All inputs are in MODEL units (meters, y-up convention). After finalize,
// coords are in the configured drawing units (mm or m).
// ============================================================

import { mergeCollinearSegments } from "./dxf-geometry.js";

// ─── Defaults ────────────────────────────────────────────────────────────────
const DEFAULT_TEXT_HEIGHT_M = 0.20;         // 20cm in model space
const PAPER_TEXT_HEIGHT_MM = 2.5;          // 2.5mm in paper space
const LAYER_0_SPEC = { name: "0", color: "#000000", lineweight: -3 };

// ─── createDrawing ───────────────────────────────────────────────────────────
/**
 * @param {object} args
 *   @param {string} storeyName     — for diagnostics + future titleblock fields
 *   @param {string} filename       — pre-resolved output filename
 *   @param {object} outputConfig   — wizard Step 4 result (units, origin, mode, etc.)
 * @returns {Drawing}
 */
export function createDrawing({ storeyName, filename, outputConfig }) {
  if (!outputConfig) throw new Error("createDrawing: outputConfig required");
  const d = {
    storeyName: String(storeyName || ""),
    filename: String(filename || ""),
    outputConfig,
    layers: new Map(),
    lines: [],
    polylines: [],
    texts: [],
    transform: null,
    bbox: null,
    finalized: false,
  };
  // Always register layer 0 so the fallback bucket can drop into a known layer
  addLayer(d, LAYER_0_SPEC);
  return d;
}

// ─── Layer registration ──────────────────────────────────────────────────────
/**
 * Idempotent. Last write wins on color/lineweight if the same name is added
 * twice with different values (the engine should pass consistent specs).
 */
export function addLayer(drawing, { name, color = "#000000", lineweight = -3 } = {}) {
  if (!name) return;
  const key = String(name);
  drawing.layers.set(key, {
    name: key,
    color: normaliseColor(color),
    lineweight: Number.isFinite(lineweight) ? lineweight : -3,
  });
}

function normaliseColor(c) {
  if (typeof c !== "string") return "#000000";
  const t = c.trim();
  if (/^#[0-9a-f]{6}$/i.test(t)) return t.toUpperCase();
  if (/^#[0-9a-f]{3}$/i.test(t)) {
    return "#" + t.slice(1).split("").map((ch) => ch + ch).join("").toUpperCase();
  }
  return "#000000";
}

// ─── Geometry adders ─────────────────────────────────────────────────────────
/**
 * Add an array of line segments to a layer.
 * @param {Drawing} drawing
 * @param {Array<[[x,y],[x,y]]>} segments
 * @param {{name,color?,lineweight?}} layerSpec
 */
export function addEdges(drawing, segments, layerSpec) {
  if (!segments || segments.length === 0) return;
  if (!layerSpec || !layerSpec.name) {
    console.warn("[drawing] addEdges called without layer name; skipping");
    return;
  }
  addLayer(drawing, layerSpec);
  const layer = layerSpec.name;
  for (const seg of segments) {
    if (!Array.isArray(seg) || seg.length !== 2) continue;
    const [a, b] = seg;
    if (!isPoint(a) || !isPoint(b)) continue;
    if (a[0] === b[0] && a[1] === b[1]) continue;   // zero-length segment
    drawing.lines.push({ layer, a: [a[0], a[1]], b: [b[0], b[1]] });
  }
}

/**
 * Add a closed polyline (ring) to a layer. Used for room outlines.
 * @param {Drawing} drawing
 * @param {[[x,y],...]} points
 * @param {{name,color?,lineweight?}} layerSpec
 */
export function addClosedRing(drawing, points, layerSpec) {
  if (!Array.isArray(points) || points.length < 3) return;
  if (!layerSpec || !layerSpec.name) {
    console.warn("[drawing] addClosedRing called without layer name; skipping");
    return;
  }
  addLayer(drawing, layerSpec);
  const cleaned = [];
  for (const p of points) {
    if (isPoint(p)) cleaned.push([p[0], p[1]]);
  }
  if (cleaned.length < 3) return;
  drawing.polylines.push({ layer: layerSpec.name, points: cleaned, closed: true });
}

/**
 * Add a multi-line text entity. Lines stack downward from `position`.
 * @param {Drawing} drawing
 * @param {{x,y}} position
 * @param {string[]} lines     — non-empty array of strings
 * @param {{name,color?,lineweight?}} layerSpec
 * @param {{height?: number, align?: string}} [options]
 */
export function addText(drawing, position, lines, layerSpec, options = {}) {
  if (!position || !Number.isFinite(position.x) || !Number.isFinite(position.y)) return;
  if (!Array.isArray(lines) || lines.length === 0) return;
  if (!layerSpec || !layerSpec.name) {
    console.warn("[drawing] addText called without layer name; skipping");
    return;
  }
  addLayer(drawing, layerSpec);

  const filtered = lines.filter((s) => typeof s === "string" && s.length > 0);
  if (filtered.length === 0) return;

  // Text height: caller may override; otherwise default by mode.
  const height = Number.isFinite(options.height)
    ? options.height
    : computeDefaultTextHeight(drawing.outputConfig);

  drawing.texts.push({
    layer: layerSpec.name,
    position: { x: position.x, y: position.y },
    lines: filtered,
    height,
    align: options.align || "center",
  });
}

function computeDefaultTextHeight(cfg) {
  // Default is in MODEL units (m). Finalize applies the scale.
  if (cfg.mode === "paper") {
    // Paper text is 2.5mm in paper units → in model meters it's
    //   2.5mm * scale / 1000  where scale = 1:N. e.g. at 1:100, 2.5mm * 100 / 1000 = 0.25m
    return (PAPER_TEXT_HEIGHT_MM * (cfg.scale || 100)) / 1000;
  }
  // Model space: just 20cm.
  return DEFAULT_TEXT_HEIGHT_M;
}

function isPoint(p) {
  return Array.isArray(p) && p.length === 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]);
}

// ─── Collinear line merge (lines only) ───────────────────────────────────────
// Groups drawing.lines by layer and fuses touching collinear segments per layer.
// Polylines (room outlines) are left untouched. Runs on raw model coords, so
// tolerances stay in meters.
export function mergeDrawingLines(drawing, opts = {}) {
  const n = Array.isArray(drawing?.lines) ? drawing.lines.length : 0;
  if (n < 2) return { before: n, after: n };
  const byLayer = new Map();
  for (const l of drawing.lines) {
    let segs = byLayer.get(l.layer);
    if (!segs) { segs = []; byLayer.set(l.layer, segs); }
    segs.push([l.a, l.b]);
  }
  const merged = [];
  for (const [layer, segs] of byLayer) {
    for (const [a, b] of mergeCollinearSegments(segs, opts)) {
      merged.push({ layer, a: [a[0], a[1]], b: [b[0], b[1]] });
    }
  }
  drawing.lines = merged;
  return { before: n, after: merged.length };
}

// ─── Finalize: compute bbox + apply transform ────────────────────────────────
/**
 * Computes the raw bbox of the drawing, derives a transform from
 * outputConfig (origin shift + unit scale), and rewrites every coordinate
 * in place. After this, the Drawing is ready for dxf-output.js.
 *
 * Mutates and returns the same drawing.
 */
export function finalizeDrawing(drawing) {
  if (drawing.finalized) return drawing;

  // 0. Fuse touching collinear segments per layer (lines only), on raw coords.
  if (drawing.outputConfig?.mergeLines !== false) {
    const m = mergeDrawingLines(drawing);
    if (m.before !== m.after) {
      console.log(`[drawing] merged collinear lines: ${m.before} → ${m.after}`);
    }
  }

  // 1. Compute raw bbox across all geometry
  let raw = computeBoundingBox(drawing);
  if (!raw) {
    drawing.bbox = [0, 0, 0, 0];
    drawing.transform = { shiftX: 0, shiftY: 0, scale: 1 };
    drawing.finalized = true;
    return drawing;
  }

  // 1b. Plan rotation about the raw bbox center (lines, polylines, text
  // positions). The writer never emits an MTEXT angle, so labels read
  // horizontal in the rotated frame. Recompute raw so the origin shift below
  // uses the rotated extents.
  const rotateDeg = Number(drawing.outputConfig?.rotateDeg) || 0;
  if (rotateDeg) {
    const rad = (rotateDeg * Math.PI) / 180;
    const cos = Math.cos(rad), sin = Math.sin(rad);
    const cx = (raw[0] + raw[2]) / 2, cy = (raw[1] + raw[3]) / 2;
    rotateAll(drawing, cx, cy, cos, sin);
    raw = computeBoundingBox(drawing) || raw;
  }

  // 2. Decide transform
  const cfg = drawing.outputConfig;
  const shiftX = cfg.origin === "storey" ? -raw[0] : 0;
  const shiftY = cfg.origin === "storey" ? -raw[1] : 0;
  const scale = computeScale(cfg);

  // 3. Apply transform to every coordinate (LINES + POLYLINES + TEXTS)
  for (const line of drawing.lines) {
    line.a = apply(line.a, shiftX, shiftY, scale);
    line.b = apply(line.b, shiftX, shiftY, scale);
  }
  for (const pl of drawing.polylines) {
    pl.points = pl.points.map((p) => apply(p, shiftX, shiftY, scale));
  }
  for (const t of drawing.texts) {
    const np = apply([t.position.x, t.position.y], shiftX, shiftY, scale);
    t.position = { x: np[0], y: np[1] };
    t.height = t.height * scale;
  }

  // 4. Final bbox (after transform)
  drawing.bbox = [
    (raw[0] + shiftX) * scale,
    (raw[1] + shiftY) * scale,
    (raw[2] + shiftX) * scale,
    (raw[3] + shiftY) * scale,
  ];
  drawing.transform = { shiftX, shiftY, scale, rotateDeg };
  drawing.finalized = true;
  return drawing;
}

/**
 * Drawing unit per model meter.
 *   paper mode:        1000 / scaleDenominator   (e.g. 10 mm/m at 1:100)
 *   model mode + mm:   1000                       (1m → 1000mm)
 *   model mode + m:    1                          (1m → 1m)
 */
function computeScale(cfg) {
  if (cfg.mode === "paper") {
    const denom = cfg.scale || 100;
    return 1000 / denom;
  }
  return cfg.units === "mm" ? 1000 : 1;
}

function apply(p, shiftX, shiftY, scale) {
  return [(p[0] + shiftX) * scale, (p[1] + shiftY) * scale];
}

function rotateAll(drawing, cx, cy, cos, sin) {
  const rot = (p) => {
    const dx = p[0] - cx, dy = p[1] - cy;
    return [cx + dx * cos - dy * sin, cy + dx * sin + dy * cos];
  };
  for (const line of drawing.lines) { line.a = rot(line.a); line.b = rot(line.b); }
  for (const pl of drawing.polylines) pl.points = pl.points.map(rot);
  for (const t of drawing.texts) {
    const np = rot([t.position.x, t.position.y]);
    t.position = { x: np[0], y: np[1] };
  }
}

function computeBoundingBox(drawing) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  let any = false;
  const inc = (p) => {
    any = true;
    if (p[0] < minX) minX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] > maxY) maxY = p[1];
  };
  for (const l of drawing.lines) { inc(l.a); inc(l.b); }
  for (const pl of drawing.polylines) for (const p of pl.points) inc(p);
  for (const t of drawing.texts) inc([t.position.x, t.position.y]);
  return any ? [minX, minY, maxX, maxY] : null;
}

// ─── Convenience: stats ──────────────────────────────────────────────────────
export function drawingStats(drawing) {
  return {
    finalized: drawing.finalized,
    layerCount: drawing.layers.size,
    lineCount: drawing.lines.length,
    polylineCount: drawing.polylines.length,
    textCount: drawing.texts.length,
    bbox: drawing.bbox,
    transform: drawing.transform,
  };
}

// ============================================================
// Self-test
// ============================================================
export function _testDrawing() {
  let pass = 0, fail = 0;
  const ok = (cond, label) => {
    if (cond) { pass++; console.log(`[drawing] ${label}: PASS`); }
    else { fail++; console.log(`[drawing] ${label}: FAIL`); }
  };
  const approx = (a, b, tol = 1e-6) => Math.abs(a - b) < tol;

  // 1. createDrawing registers layer 0 by default
  {
    const d = createDrawing({
      storeyName: "Ground",
      filename: "ground.dxf",
      outputConfig: { units: "m", origin: "storey", mode: "model" },
    });
    ok(d.layers.has("0"), "createDrawing: layer 0 auto-registered");
    ok(d.layers.size === 1, "createDrawing: only layer 0 to start");
  }

  // 2. addLayer dedups by name
  {
    const d = createDrawing({
      storeyName: "x", filename: "x.dxf",
      outputConfig: { units: "m", origin: "world", mode: "model" },
    });
    addLayer(d, { name: "A-WALL", color: "#FF0000", lineweight: 25 });
    addLayer(d, { name: "A-WALL", color: "#FF0000", lineweight: 50 });   // dup
    ok(d.layers.size === 2, "addLayer: dup name doesn't add row (got " + d.layers.size + ")");
    ok(d.layers.get("A-WALL").lineweight === 50, "addLayer: last write wins on lineweight");
  }

  // 3. Color normalisation
  {
    const d = createDrawing({
      storeyName: "x", filename: "x.dxf",
      outputConfig: { units: "m", origin: "world", mode: "model" },
    });
    addLayer(d, { name: "L1", color: "#f0a" });           // 3-digit
    addLayer(d, { name: "L2", color: "#abcdef" });         // 6-digit lowercase
    addLayer(d, { name: "L3", color: "not-a-color" });     // junk
    ok(d.layers.get("L1").color === "#FF00AA", `3-digit color expanded (got ${d.layers.get("L1").color})`);
    ok(d.layers.get("L2").color === "#ABCDEF", `6-digit color uppercased`);
    ok(d.layers.get("L3").color === "#000000", "invalid color → black");
  }

  // 4. addEdges populates lines, registers layer
  {
    const d = createDrawing({
      storeyName: "x", filename: "x.dxf",
      outputConfig: { units: "m", origin: "world", mode: "model" },
    });
    addEdges(d, [[[0, 0], [1, 0]], [[1, 0], [1, 1]]], { name: "A-WALL", color: "#FF0000", lineweight: 25 });
    ok(d.lines.length === 2, `addEdges: 2 segments (got ${d.lines.length})`);
    ok(d.lines[0].layer === "A-WALL", "addEdges: layer tagged");
    ok(d.layers.has("A-WALL"), "addEdges: registered the layer");
  }

  // 5. addEdges drops zero-length + invalid
  {
    const d = createDrawing({
      storeyName: "x", filename: "x.dxf",
      outputConfig: { units: "m", origin: "world", mode: "model" },
    });
    addEdges(d, [
      [[0, 0], [0, 0]],                  // zero-length → dropped
      [[0, 0], [1, NaN]],                 // NaN → dropped
      [[0, 0], [1, 0]],                   // valid
    ], { name: "L", color: "#000000" });
    ok(d.lines.length === 1, `addEdges: filtered junk (got ${d.lines.length})`);
  }

  // 6. addClosedRing populates polylines
  {
    const d = createDrawing({
      storeyName: "x", filename: "x.dxf",
      outputConfig: { units: "m", origin: "world", mode: "model" },
    });
    addClosedRing(d, [[0, 0], [4, 0], [4, 6], [0, 6]], { name: "A-AREA", color: "#FF00FF", lineweight: 13 });
    ok(d.polylines.length === 1, "addClosedRing: 1 polyline");
    ok(d.polylines[0].points.length === 4, "addClosedRing: 4 vertices");
    ok(d.polylines[0].closed === true, "addClosedRing: closed flag set");
  }

  // 7. addText populates texts
  {
    const d = createDrawing({
      storeyName: "x", filename: "x.dxf",
      outputConfig: { units: "m", origin: "world", mode: "model" },
    });
    addText(d, { x: 2, y: 3 }, ["101 Conference", "24.56 m²"], { name: "A-AREA-IDEN", color: "#FF00FF" });
    ok(d.texts.length === 1, "addText: 1 text entity");
    ok(d.texts[0].lines.length === 2, "addText: 2 lines");
    ok(approx(d.texts[0].height, 0.2), `addText: default height 0.2 m (got ${d.texts[0].height})`);
  }

  // 8. finalize with storey origin + model+m → unit scale 1, shifted to (0,0)
  {
    const d = createDrawing({
      storeyName: "x", filename: "x.dxf",
      outputConfig: { units: "m", origin: "storey", mode: "model" },
    });
    addEdges(d, [[[10, 20], [14, 26]]], { name: "L", color: "#000000" });
    finalizeDrawing(d);
    ok(d.transform.scale === 1, "finalize: scale 1 for model+m");
    ok(d.transform.shiftX === -10 && d.transform.shiftY === -20, "finalize: storey shift");
    ok(d.lines[0].a[0] === 0 && d.lines[0].a[1] === 0, "finalize: first vertex at origin");
    ok(d.lines[0].b[0] === 4 && d.lines[0].b[1] === 6, "finalize: second vertex translated");
    ok(d.bbox[0] === 0 && d.bbox[1] === 0 && d.bbox[2] === 4 && d.bbox[3] === 6, "finalize: bbox at origin");
  }

  // 9. finalize with mm unit scale
  {
    const d = createDrawing({
      storeyName: "x", filename: "x.dxf",
      outputConfig: { units: "mm", origin: "world", mode: "model" },
    });
    addEdges(d, [[[0, 0], [1, 2]]], { name: "L", color: "#000000" });
    finalizeDrawing(d);
    ok(d.transform.scale === 1000, "finalize: scale 1000 for model+mm");
    ok(d.lines[0].b[0] === 1000 && d.lines[0].b[1] === 2000, "finalize: 1m → 1000mm");
  }

  // 10. finalize paper mode @ 1:100
  {
    const d = createDrawing({
      storeyName: "x", filename: "x.dxf",
      outputConfig: { units: "mm", origin: "world", mode: "paper", scale: 100, sheetSize: "A1" },
    });
    addEdges(d, [[[0, 0], [5, 5]]], { name: "L", color: "#000000" });
    addText(d, { x: 0, y: 0 }, ["X"], { name: "L", color: "#000000" });
    finalizeDrawing(d);
    ok(d.transform.scale === 10, `finalize: scale 10 for paper 1:100 (got ${d.transform.scale})`);
    // 5m model → 5 * 10 = 50mm on paper
    ok(d.lines[0].b[0] === 50, "finalize: 5m → 50mm at 1:100");
    // Default text height at paper 1:100: model height = 2.5*100/1000 = 0.25m → finalized = 2.5mm
    ok(approx(d.texts[0].height, 2.5), `finalize: paper text height 2.5mm (got ${d.texts[0].height})`);
  }

  // 11. polylines get transformed too
  {
    const d = createDrawing({
      storeyName: "x", filename: "x.dxf",
      outputConfig: { units: "mm", origin: "world", mode: "model" },
    });
    addClosedRing(d, [[1, 1], [2, 1], [2, 2], [1, 2]], { name: "L", color: "#000000" });
    finalizeDrawing(d);
    ok(d.polylines[0].points[0][0] === 1000, "finalize: polyline points scaled");
    ok(d.polylines[0].points[2][1] === 2000, "finalize: polyline points scaled (y)");
  }

  // 12. Text position transforms but height also scales (model→drawing)
  {
    const d = createDrawing({
      storeyName: "x", filename: "x.dxf",
      outputConfig: { units: "mm", origin: "storey", mode: "model" },
    });
    addEdges(d, [[[10, 10], [12, 12]]], { name: "L", color: "#000000" });
    addText(d, { x: 11, y: 11 }, ["X"], { name: "L", color: "#000000" });
    finalizeDrawing(d);
    // Storey shift: (-10, -10). Then scale 1000.
    ok(d.texts[0].position.x === 1000 && d.texts[0].position.y === 1000,
      `text position transformed (got ${d.texts[0].position.x},${d.texts[0].position.y})`);
    ok(d.texts[0].height === 200, `text height 0.2m → 200mm (got ${d.texts[0].height})`);
  }

  // 13. Empty drawing finalizes cleanly
  {
    const d = createDrawing({
      storeyName: "x", filename: "x.dxf",
      outputConfig: { units: "m", origin: "storey", mode: "model" },
    });
    finalizeDrawing(d);
    ok(d.finalized === true, "empty drawing: finalized=true");
    ok(d.bbox && d.bbox.length === 4, "empty drawing: bbox is [0,0,0,0]");
  }

  // 14. finalize is idempotent
  {
    const d = createDrawing({
      storeyName: "x", filename: "x.dxf",
      outputConfig: { units: "mm", origin: "world", mode: "model" },
    });
    addEdges(d, [[[0, 0], [1, 1]]], { name: "L", color: "#000000" });
    finalizeDrawing(d);
    const after1 = d.lines[0].b[0];
    finalizeDrawing(d);
    const after2 = d.lines[0].b[0];
    ok(after1 === after2 && after1 === 1000, "finalize: idempotent");
  }

  // 15. drawingStats reports correctly
  {
    const d = createDrawing({
      storeyName: "x", filename: "x.dxf",
      outputConfig: { units: "m", origin: "world", mode: "model" },
    });
    addEdges(d, [[[0, 0], [1, 0]]], { name: "L1", color: "#000000" });
    addClosedRing(d, [[0, 0], [1, 0], [1, 1]], { name: "L2", color: "#000000" });
    addText(d, { x: 0, y: 0 }, ["x"], { name: "L3", color: "#000000" });
    finalizeDrawing(d);
    const s = drawingStats(d);
    ok(s.lineCount === 1 && s.polylineCount === 1 && s.textCount === 1, "drawingStats: counts");
    ok(s.layerCount === 4, "drawingStats: 4 layers (0 + L1 + L2 + L3)");
  }

  // 16. finalize fuses collinear lines, leaves polylines
  {
    const d = createDrawing({
      storeyName: "x", filename: "x.dxf",
      outputConfig: { units: "m", origin: "world", mode: "model" },
    });
    addEdges(d, [[[0, 0], [1, 0]], [[1, 0], [2, 0]]], { name: "A-WALL", color: "#000000" });
    addClosedRing(d, [[0, 0], [3, 0], [3, 3]], { name: "A-AREA", color: "#000000" });
    finalizeDrawing(d);
    ok(d.lines.length === 1, `finalize: 2 wall segs → 1 (got ${d.lines.length})`);
    ok(d.polylines.length === 1, "finalize: room polyline intact");
  }

  // 18. rotation rotates geometry + text position, not glyph angle
  {
    const d = createDrawing({
      storeyName: "x", filename: "x.dxf",
      outputConfig: { units: "m", origin: "world", mode: "model", rotateDeg: 90 },
    });
    addEdges(d, [[[0, 0], [2, 0]]], { name: "L", color: "#000000" });
    addText(d, { x: 2, y: 0 }, ["R"], { name: "L", color: "#000000" });
    finalizeDrawing(d);
    // 90° CCW about pivot (1,0): (0,0)->(1,-1), (2,0)->(1,1).
    ok(approx(d.lines[0].a[0], 1) && approx(d.lines[0].a[1], -1), "rotate: A");
    ok(approx(d.lines[0].b[0], 1) && approx(d.lines[0].b[1], 1), "rotate: B");
    ok(approx(d.texts[0].position.x, 1) && approx(d.texts[0].position.y, 1), "rotate: text pos");
  }

  console.log(`[drawing] ${pass}/${pass + fail} tests passed`);
  return { pass, fail };
}