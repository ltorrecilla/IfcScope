// ============================================================
// exp-mesh.js — per-element mesh fetch + bake for 3D export
// ============================================================
// Mesh source: model.getItemsGeometry(localIds). Same API the clash
// narrow phase uses (cls-narrow.js). Transform decoding is calibrated
// per element against model.getBoxes(), because the record transform
// layout (col/row/world-baked) has varied across fragments builds.
//
// Output per element (indexed, world-baked, metres, Y-up as in scene):
//   { localId, positions: Float32Array, indices: Uint32Array, triCount,
//     parts: [{ start, count, color }],   // index ranges per material
//     color: [r,g,b,a] | null }           // dominant colour (STL / fallback)
//
// Colour source (fragments 3.x): record.sampleId → model.getSamples →
// sample.material → model.getMaterials → { r,g,b,a } 0..255 sRGB. Cached
// per model. Fallback: model.getItemsMaterialDefinition (one per element).
// Colours are returned as sRGB 0..1; writers convert for GLB (linear).
//
// Console probe (after a model is loaded):
//   window.__expMeshProbe()            → dumps raw record shape + colour keys
//   window.__expMeshProbe([12, 340])   → same, for given localIds
// ============================================================

export const EXP_MESH_BUILD = 4;

// ─── mat helpers (lifted from cls-narrow.js) ────────────────────────────────
function mat16Of(t) {
  if (!t) return null;
  if (Array.isArray(t) && t.length === 16) return t;
  if (t.elements?.length === 16) return [...t.elements];
  if (ArrayBuffer.isView(t) && t.length === 16) return [...t];
  return null;
}
function mulMat16(a, b) {
  const out = new Array(16);
  for (let c = 0; c < 4; c++)
    for (let r = 0; r < 4; r++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
      out[c * 4 + r] = s;
    }
  return out;
}
function isIdentity16(m) {
  for (let i = 0; i < 16; i++) {
    if (Math.abs(m[i] - (i % 5 === 0 ? 1 : 0)) > 1e-9) return false;
  }
  return true;
}
function xf(out, o, x, y, z, m, col) {
  if (!m) { out[o] = x; out[o + 1] = y; out[o + 2] = z; return; }
  if (col) {
    out[o]     = m[0] * x + m[4] * y + m[8]  * z + m[12];
    out[o + 1] = m[1] * x + m[5] * y + m[9]  * z + m[13];
    out[o + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
  } else {
    out[o]     = m[0] * x + m[1] * y + m[2]  * z + m[3];
    out[o + 1] = m[4] * x + m[5] * y + m[6]  * z + m[7];
    out[o + 2] = m[8] * x + m[9] * y + m[10] * z + m[11];
  }
}
function invertRigid16(m) {
  const r = [m[0], m[1], m[2], m[4], m[5], m[6], m[8], m[9], m[10]];
  const det =
    r[0] * (r[4] * r[8] - r[5] * r[7]) -
    r[3] * (r[1] * r[8] - r[2] * r[7]) +
    r[6] * (r[1] * r[5] - r[2] * r[4]);
  if (Math.abs(Math.abs(det) - 1) > 1e-3) return null;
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
  const bb = emptyBox();
  const p = new Float64Array(3);
  for (const x of xs) for (const y of ys) for (const z of zs) {
    xf(p, 0, x, y, z, inv, true);
    growBox(bb, p[0], p[1], p[2]);
  }
  return bb;
}

// ─── bbox helpers ───────────────────────────────────────────────────────────
function emptyBox() {
  return { min: { x: Infinity, y: Infinity, z: Infinity }, max: { x: -Infinity, y: -Infinity, z: -Infinity } };
}
function growBox(b, x, y, z) {
  if (x < b.min.x) b.min.x = x; if (x > b.max.x) b.max.x = x;
  if (y < b.min.y) b.min.y = y; if (y > b.max.y) b.max.y = y;
  if (z < b.min.z) b.min.z = z; if (z > b.max.z) b.max.z = z;
}
function boxOfPositions(pos) {
  const b = emptyBox();
  for (let i = 0; i + 2 < pos.length; i += 3) growBox(b, pos[i], pos[i + 1], pos[i + 2]);
  return b;
}
function centerDelta(a, b) {
  return Math.hypot(
    (a.min.x + a.max.x - b.min.x - b.max.x) / 2,
    (a.min.y + a.max.y - b.min.y - b.max.y) / 2,
    (a.min.z + a.max.z - b.min.z - b.max.z) / 2,
  );
}
function diagOf(b) {
  return Math.hypot(b.max.x - b.min.x, b.max.y - b.min.y, b.max.z - b.min.z) || 1;
}

// ─── record collection ──────────────────────────────────────────────────────
// Walk whatever getItemsGeometry returned for ONE element and collect every
// node carrying `positions`. Shapes seen: [{...}], [[{...}]], [{geometries}].
function collectRecords(sample) {
  const out = [];
  (function visit(x, d) {
    if (!x || d > 6 || typeof x !== "object") return;
    if (ArrayBuffer.isView(x)) return;
    if (x.positions?.length) { out.push(x); return; }
    if (Array.isArray(x)) { for (const c of x) visit(c, d + 1); return; }
    for (const v of Object.values(x)) if (v && typeof v === "object") visit(v, d + 1);
  })(sample, 0);
  return out;
}

// ─── colour: sample → material cache (per model) ───────────────────────────
const _matCache = new WeakMap(); // model → { samples: Map, materials: Map }
function cacheOf(model) {
  let c = _matCache.get(model);
  if (!c) { c = { samples: new Map(), materials: new Map() }; _matCache.set(model, c); }
  return c;
}
// [r,g,b,a] sRGB 0..1 from a fragments material record ({r,g,b,a} 0..255)
function rgbaOf(m) {
  if (!m) return null;
  if (m.color?.isColor) return [m.color.r, m.color.g, m.color.b, m.opacity ?? 1];
  if ("r" in m && "g" in m && "b" in m) {
    const s = m.r > 1 || m.g > 1 || m.b > 1 ? 1 / 255 : 1;
    const a = m.a == null ? 1 : m.a > 1 ? m.a / 255 : m.a;
    return [m.r * s, m.g * s, m.b * s, a];
  }
  return null;
}
// One-shot prefetch of EVERY sample + material of the model (two worker
// round trips instead of one pair per batch). Falls back silently to the
// per-batch path when the ids APIs are missing.
async function prefetchMaterials(model) {
  const cache = cacheOf(model);
  if (cache.prefetched) return;
  cache.prefetched = true;
  try {
    if (typeof model.getSamplesIds === "function" && typeof model.getSamples === "function") {
      const ids = await model.getSamplesIds();
      const arr = Array.isArray(ids) ? ids : [...(ids?.values?.() || [])];
      const missing = arr.filter((i) => !cache.samples.has(i));
      if (missing.length) for (const [k, v] of await model.getSamples(missing)) cache.samples.set(k, v);
    }
    if (typeof model.getMaterialsIds === "function" && typeof model.getMaterials === "function") {
      const ids = await model.getMaterialsIds();
      const arr = Array.isArray(ids) ? ids : [...(ids?.values?.() || [])];
      const missing = arr.filter((i) => !cache.materials.has(i));
      if (missing.length) for (const [k, v] of await model.getMaterials(missing)) cache.materials.set(k, rgbaOf(v));
    }
  } catch (e) {
    console.warn("[exp-mesh] material prefetch failed, using per-batch lookups:", e?.message || e);
  }
}
// Resolve colour for every record in `records` (flat, one model). Fills
// record.__color. Missing sample/material → null (caller falls back).
async function resolveRecordColors(model, records) {
  const cache = cacheOf(model);
  const sampleIds = [...new Set(records.map((r) => r.sampleId).filter((v) => v != null && !cache.samples.has(v)))];
  if (sampleIds.length && typeof model.getSamples === "function") {
    try {
      const m = await model.getSamples(sampleIds);
      for (const [k, v] of m) cache.samples.set(k, v);
    } catch (e) { /* fall through */ }
  }
  const matIds = [...new Set(records
    .map((r) => cache.samples.get(r.sampleId)?.material)
    .filter((v) => v != null && !cache.materials.has(v)))];
  if (matIds.length && typeof model.getMaterials === "function") {
    try {
      const m = await model.getMaterials(matIds);
      for (const [k, v] of m) cache.materials.set(k, rgbaOf(v));
    } catch (e) { /* fall through */ }
  }
  for (const r of records) {
    const mid = cache.samples.get(r.sampleId)?.material;
    r.__color = mid != null ? cache.materials.get(mid) || null : null;
  }
}
// Fallback: one colour per element via getItemsMaterialDefinition.
async function fallbackColors(model, localIds) {
  const out = new Map();
  if (typeof model.getItemsMaterialDefinition !== "function") return out;
  try {
    const defs = await model.getItemsMaterialDefinition(localIds);
    for (const d of defs || []) {
      const c = d?.definition;
      const rgba = c?.color ? [c.color.r, c.color.g, c.color.b, c.opacity ?? 1] : null;
      // definition colours are linear; convert to sRGB to match the sample path
      const srgb = rgba && [lin2srgb(rgba[0]), lin2srgb(rgba[1]), lin2srgb(rgba[2]), rgba[3]];
      for (const id of d?.localIds || []) out.set(id, srgb);
    }
  } catch (e) { /* none */ }
  return out;
}
function lin2srgb(v) {
  return v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
}
// dominant colour = colour of the part with most triangles
function dominantColor(parts) {
  let best = null;
  for (const p of parts) if (p.color && (!best || p.count > best.count)) best = p;
  return best ? best.color : null;
}

// ─── mesh build under one transform interpretation ─────────────────────────
// Keeps indexing (OBJ/GLB stay compact). Records are concatenated with
// index offsets. Non-indexed records get sequential indices.
function buildIndexed(records, mode, modelM) {
  let nPos = 0, nIdx = 0;
  for (const g of records) {
    if (!g?.positions?.length) continue;
    const vc = Math.floor(g.positions.length / 3);
    nPos += vc;
    nIdx += g.indices?.length ? Math.floor(g.indices.length / 3) * 3 : Math.floor(vc / 3) * 3;
  }
  const positions = new Float32Array(nPos * 3);
  const indices = new Uint32Array(nIdx);
  let pw = 0, iw = 0, base = 0;
  const parts = [];
  for (const g of records) {
    const pos = g.positions;
    if (!pos?.length) continue;
    const partStart = iw;
    let m = mode === "identity" ? null : mat16Of(g.transform || g.matrix);
    let col = mode !== "row";
    if (mode === "colWorld") { m = m ? mulMat16(modelM, m) : modelM; col = true; }
    const vc = Math.floor(pos.length / 3);
    for (let v = 0; v < vc; v++) {
      xf(positions, pw, pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2], m, col);
      pw += 3;
    }
    if (g.indices?.length) {
      const idx = g.indices;
      const n = Math.floor(idx.length / 3) * 3;
      for (let t = 0; t < n; t++) indices[iw++] = base + idx[t];
    } else {
      const n = Math.floor(vc / 3) * 3;
      for (let t = 0; t < n; t++) indices[iw++] = base + t;
    }
    base += vc;
    if (iw > partStart) parts.push({ start: partStart, count: (iw - partStart) / 3, color: g.__color || null });
  }
  return { positions, indices, triCount: iw / 3, parts };
}

// ─── per-element calibration ────────────────────────────────────────────────
// lock: { mode } | null. When set, only that mode is built (no getBoxes,
// no bbox check). When null every mode is tried and the winner is voted.
function meshForElement(records, refBox, modelM, diag, localId, lock) {
  if (!records.length) { diag.empty++; return null; }
  if (lock) {
    const m = buildIndexed(records, lock.mode, modelM);
    if (!m.triCount) { diag.empty++; return null; }
    return m;
  }
  const modes = modelM ? ["col", "colWorld", "row", "identity"] : ["col", "row", "identity"];
  let best = null;
  for (const mode of modes) {
    const m = buildIndexed(records, mode, modelM);
    if (!m.triCount) { diag.empty++; return null; }
    if (!refBox?.min) return m;
    const d = centerDelta(boxOfPositions(m.positions), refBox);
    if (!best || d < best.d) best = { m, d, mode };
    if (best.d < 1e-6) break;
  }
  const tol = Math.max(0.5, diagOf(refBox) * 0.5);
  if (best && best.d <= tol) { diag.votes[best.mode] = (diag.votes[best.mode] || 0) + 1; return best.m; }
  diag.rejected++;
  if (diag.details.length < 3) diag.details.push(`localId ${localId}: rejected, best delta ${best?.d?.toFixed(2)} m`);
  return null;
}

// ─── public: fetch meshes for localIds of ONE model ─────────────────────────
/**
 * @param {object}   model      fragments model (registry rec.model)
 * @param {number[]} localIds
 * @param {object}   [opts]
 * @param {function} [opts.onProgress]  (pct 0..100)
 * @param {object}   [opts.token]       { cancelled: boolean }
 * @param {number}   [opts.batch=200]
 * @param {Map}      [opts.into]        reuse an existing Map
 * @returns {Promise<{ meshes: Map<number, Mesh>, stats }>}
 */
export async function fetchElementMeshes(model, localIds, opts = {}) {
  const { onProgress, token, batch = 500 } = opts;
  const meshes = opts.into || new Map();
  const stats = { requested: localIds.length, ok: 0, empty: 0, rejected: 0, tris: 0, colored: 0, details: [], votes: {}, mode: null, ms: { boxes: 0, geometry: 0, build: 0, color: 0 } };
  if (!model?.getItemsGeometry) throw new Error("model.getItemsGeometry unavailable");

  // model root matrix (user repositioning lives here)
  let modelM = null;
  try {
    const root = model.object;
    root?.updateMatrixWorld?.(true);
    modelM = mat16Of(root?.matrixWorld);
    if (modelM && isIdentity16(modelM)) modelM = null;
  } catch { modelM = null; }
  const inv = modelM ? invertRigid16(modelM) : null;

  // transform mode lock: calibrate on the first batch (every mode built,
  // bbox-checked against getBoxes), then trust the majority vote for the
  // rest of the model - one build per element, no boxes. A stale lock
  // survives the model (WeakMap) so a second export skips calibration.
  let lock = _modeLock.get(model) || null;

  const todo = localIds.filter((id) => !meshes.has(id));
  let lastYield = performance.now();

  let t = performance.now();
  await prefetchMaterials(model);
  stats.ms.color += performance.now() - t;

  // pipelined: the fragments worker fetches batch n+1 while the main thread
  // builds batch n. Boxes only while calibrating (lock === null at issue time).
  const issue = (s) => {
    const slice = todo.slice(s, s + batch);
    const needBoxes = !lock;
    const started = performance.now();
    return {
      slice, needBoxes, started,
      p: Promise.all([
        needBoxes ? model.getBoxes(slice).catch(() => []) : Promise.resolve([]),
        model.getItemsGeometry(slice).catch(() => null),
      ]),
    };
  };
  let pending = todo.length ? issue(0) : null;

  for (let s = 0; s < todo.length; s += batch) {
    if (token?.cancelled) break;
    const cur = pending;
    pending = s + batch < todo.length ? issue(s + batch) : null;

    t = performance.now();
    const [refsRaw, resRaw] = await cur.p;
    const { slice } = cur;
    let refs = refsRaw;
    if (cur.needBoxes && inv) refs = refs.map((b) => (b?.min ? unbakeBox16(b, inv) : b));
    let res = resRaw;
    if (!res) {
      res = [];
      for (const id of slice) {
        if (token?.cancelled) break;
        try { res.push((await model.getItemsGeometry([id]))?.[0]); } catch { res.push(null); }
      }
    }
    stats.ms.geometry += performance.now() - t; // wait time only (overlap hidden)

    t = performance.now();
    const perItem = slice.map((_, k) => collectRecords(res?.[k]));
    await resolveRecordColors(model, perItem.flat());
    const uncolored = slice.filter((_, k) => perItem[k].some((r) => !r.__color));
    const fb = uncolored.length ? await fallbackColors(model, uncolored) : new Map();
    stats.ms.color += performance.now() - t;

    t = performance.now();
    for (let k = 0; k < slice.length; k++) {
      const records = perItem[k];
      const m = meshForElement(records, refs?.[k], modelM, stats, slice[k], lock);
      if (!m) continue;
      const fbColor = fb.get(slice[k]) || null;
      if (fbColor) for (const p of m.parts) if (!p.color) p.color = fbColor;
      const color = dominantColor(m.parts);
      if (color) stats.colored++;
      meshes.set(slice[k], { localId: slice[k], ...m, color });
      stats.ok++;
      stats.tris += m.triCount;
    }
    stats.ms.build += performance.now() - t;

    // vote → lock (needs a clear majority on a meaningful sample)
    if (!lock) {
      const entries = Object.entries(stats.votes).sort((x, y) => y[1] - x[1]);
      const total = entries.reduce((n, e) => n + e[1], 0);
      if (total >= 20 && entries[0][1] / total >= 0.95) {
        lock = { mode: entries[0][0] };
        _modeLock.set(model, lock);
      }
    }

    onProgress?.(Math.min(99, Math.round(((s + slice.length) / todo.length) * 100)));
    if (performance.now() - lastYield > 24) {
      await new Promise((r) => setTimeout(r, 0));
      lastYield = performance.now();
    }
  }
  stats.mode = lock?.mode || "calibrated";
  for (const k of Object.keys(stats.ms)) stats.ms[k] = Math.round(stats.ms[k]);
  onProgress?.(100);
  console.info(
    `[exp-mesh] ${stats.ok} ok, ${stats.empty} empty, ${stats.rejected} rejected of ${stats.requested}` +
    ` · ${stats.tris.toLocaleString()} tris · ${stats.colored} with colour · mode ${stats.mode}` +
    ` · geometry ${stats.ms.geometry} ms, colour ${stats.ms.color} ms, build ${stats.ms.build} ms` +
    (stats.details.length ? "\n  " + stats.details.join("\n  ") : ""),
  );
  return { meshes, stats };
}
const _modeLock = new WeakMap(); // model → { mode }

// ─── console probe ──────────────────────────────────────────────────────────
function describe(x, depth = 0) {
  if (x == null) return String(x);
  if (depth > 3) return "…";
  if (ArrayBuffer.isView(x)) return `${x.constructor.name}(${x.length})`;
  if (Array.isArray(x)) return `Array(${x.length})[${x.slice(0, 2).map((v) => describe(v, depth + 1)).join(", ")}${x.length > 2 ? ", …" : ""}]`;
  if (typeof x === "object") {
    const keys = Object.keys(x);
    return `{${keys.slice(0, 12).map((k) => `${k}:${describe(x[k], depth + 1)}`).join(", ")}${keys.length > 12 ? ", …" : ""}}`;
  }
  return typeof x === "number" ? x.toFixed(3) : String(x);
}

if (typeof window !== "undefined") {
  window.__expMeshProbe = async (ids) => {
    const list = window.__cooModels?.list?.() || [];
    const active = list.find((m) => m.active) || list[0];
    const rec = active && window.__cooModels.raw(active.id);
    const model = rec?.model;
    if (!model) return console.warn("[exp-mesh] no model loaded");
    if (!ids?.length) {
      const cats = await model.getItemsOfCategories([/^IFCWALL/i, /^IFCSLAB/i]);
      ids = Object.values(cats).flat().slice(0, 3);
    }
    const raw = await model.getItemsGeometry(ids);
    console.group("[exp-mesh] probe", active.fileName);
    console.log("raw shape:", describe(raw));
    const recs = collectRecords(raw?.[0]);
    console.log("records[0] keys:", recs[0] ? Object.keys(recs[0]) : "none");
    const { meshes, stats } = await fetchElementMeshes(model, ids);
    console.log("meshes:", [...meshes.values()].map((m) => ({
      id: m.localId, tris: m.triCount, parts: m.parts.length,
      color: m.color && m.color.map((v) => +v.toFixed(3)),
    })));
    console.log("stats:", stats);
    console.groupEnd();
    return { raw, meshes, stats };
  };
}
