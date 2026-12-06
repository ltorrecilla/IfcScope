// ============================================================
// cls-turned.js - Clash detection: building-grid ("turned") boxes
// ------------------------------------------------------------
// On a building rotated against the scene axes, the world-axis boxes of
// long walls, slabs, pipes and ducts are huge diagonal bands: the box
// phase reports thousands of pairs whose geometry never meets (observed:
// 119k false candidates for 7.5k real clashes). Every one of them cost a
// geometry fetch and a triangle check.
//
// A turned box is the element's box in the BUILDING frame (turned about
// the vertical axis by the building grid angle). It contains the element,
// so two elements whose turned boxes do not touch cannot touch either:
// the extra test in the box phase only removes impossible pairs, results
// stay identical.
//
//   small elements (plan box diagonal <= LARGE_DIAG): the corners of the
//     world-axis box, turned (at most a few cm too big, never too small)
//   large elements: their real vertices (one geometry read per element
//     and model version, cached in this browser)
//
// Frame: the element boxes of the run (collectClashElements: data space,
// Y up). The angle is measured in the scene; callers only use it when the
// model's scene matrix carries no rotation (data and scene axes agree).
// Box layout per element: [s0, t0, y0, s1, t1, y1] with
//   s = x cos a + z sin a,  t = -x sin a + z cos a.
// ============================================================

export const CLS_TURNED_BUILD = 1;
export const TURNED_LARGE_DIAG = 1.0; // m, plan diagonal above which vertices are read
const BATCH = 200;
const LANES = 3;
const DB_NAME = "liteaeco-cls-turned";
const DB_STORE = "boxes";
const DB_VERSION = 1;

// ---------------- persistence (IndexedDB, this browser only) ----------------
function openDb() {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(DB_STORE)) req.result.createObjectStore(DB_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
  });
}
async function dbGet(key) {
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    const r = db.transaction(DB_STORE, "readonly").objectStore(DB_STORE).get(key);
    r.onsuccess = () => resolve(r.result || null);
    r.onerror = () => resolve(null);
  });
}
async function dbPut(key, value) {
  const db = await openDb();
  if (!db) return false;
  return new Promise((resolve) => {
    const tx = db.transaction(DB_STORE, "readwrite");
    tx.objectStore(DB_STORE).put(value, key);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => resolve(false);
  });
}
// one record per model version + offset + angle; the angle is part of the
// key (0.01 deg), so a different grid never reuses old boxes
function cacheKey(meta, offset, angle) {
  return [
    "t" + CLS_TURNED_BUILD, meta?.fileName || "", meta?.size ?? "", meta?.lastModified ?? "",
    String(offset ?? ""), (Math.round(angle * 100) / 100).toFixed(2), TURNED_LARGE_DIAG,
  ].join("|");
}

// ---------------- geometry ----------------
// true when the 3x3 part of a column-major 4x4 is the identity
export function matrixHasRotation(m) {
  if (!m || m.length !== 16) return false;
  const I = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const r = [m[0], m[1], m[2], m[4], m[5], m[6], m[8], m[9], m[10]];
  return r.some((v, i) => Math.abs(v - I[i]) > 1e-6);
}

function turnCorners(box, c, s, out, o) {
  let s0 = Infinity, s1 = -Infinity, t0 = Infinity, t1 = -Infinity;
  for (const x of [box.min.x, box.max.x]) for (const z of [box.min.z, box.max.z]) {
    const ss = x * c + z * s, tt = -x * s + z * c;
    if (ss < s0) s0 = ss; if (ss > s1) s1 = ss;
    if (tt < t0) t0 = tt; if (tt > t1) t1 = tt;
  }
  out[o] = s0; out[o + 1] = t0; out[o + 2] = box.min.y;
  out[o + 3] = s1; out[o + 4] = t1; out[o + 5] = box.max.y;
}

// every vertex of one getItemsGeometry element (record transform applied,
// column-major: the data space the clash engine works in)
function forEachVertex(sample, fn) {
  const records = [];
  (function walk(x, depth) {
    if (!x || depth > 6 || typeof x !== "object" || ArrayBuffer.isView(x)) return;
    if (x.positions?.length) { records.push(x); return; }
    if (Array.isArray(x)) { for (const c of x) walk(c, depth + 1); return; }
    for (const v of Object.values(x)) if (v && typeof v === "object") walk(v, depth + 1);
  })(sample, 0);
  for (const r of records) {
    const t = r.transform?.elements || r.transform || r.matrix?.elements || r.matrix;
    const m = t && t.length === 16 ? t : null;
    const p = r.positions;
    for (let i = 0; i + 2 < p.length; i += 3) {
      const x = p[i], y = p[i + 1], z = p[i + 2];
      if (m) fn(m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]);
      else fn(x, y, z);
    }
  }
}

/**
 * Turned boxes for the elements of ONE model.
 *   model   fragments model (getItemsGeometry)
 *   items   collected elements [{ localId, box }] (data space)
 *   angle   building grid angle, degrees
 *   meta    { fileName, size, lastModified } (cache key)
 *   offset  project offset tag (cache key, as the element cache)
 * Returns Map(localId -> Float32Array(6)) or null (not usable).
 */
export async function turnedBoxesFor(model, items, angle, { meta, offset, onProgress, token } = {}) {
  if (!Array.isArray(items) || !items.length || !Number.isFinite(angle)) return null;
  const key = cacheKey(meta, offset, angle);
  const rad = (angle * Math.PI) / 180, c = Math.cos(rad), s = Math.sin(rad);

  // cached: ids + boxes of the large elements (small ones are recomputed,
  // they are cheap and follow the item boxes exactly)
  let cachedLarge = null;
  try {
    const rec = await dbGet(key);
    if (rec?.ids && rec?.b) {
      cachedLarge = new Map();
      for (let i = 0; i < rec.ids.length; i++) cachedLarge.set(rec.ids[i], rec.b.subarray(i * 6, i * 6 + 6));
    }
  } catch (e) { cachedLarge = null; }

  const out = new Map();
  const all = new Float32Array(items.length * 6);
  const large = [];
  items.forEach((it, i) => {
    const b = it.box;
    const o = i * 6;
    const view = all.subarray(o, o + 6);
    out.set(it.localId, view);
    turnCorners(b, c, s, all, o); // safe default for every element
    const diag = Math.hypot(b.max.x - b.min.x, b.max.z - b.min.z);
    if (diag > TURNED_LARGE_DIAG) large.push({ it, view });
  });
  out.stats = { large: large.length, exact: 0, cached: 0 };
  if (!large.length) return out;

  // large elements: cached, or their real vertices
  const todo = [];
  for (const l of large) {
    const hit = cachedLarge?.get(l.it.localId);
    if (hit) { l.view.set(hit); out.stats.cached++; }
    else todo.push(l);
  }
  if (todo.length && typeof model?.getItemsGeometry === "function") {
    const batches = [];
    for (let k = 0; k < todo.length; k += BATCH) batches.push(todo.slice(k, k + BATCH));
    let next = 0, done = 0;
    const lane = async () => {
      while (next < batches.length && !token?.cancelled) {
        const batch = batches[next++];
        let res = null;
        try { res = await model.getItemsGeometry(batch.map((l) => l.it.localId)); } catch (e) { res = null; }
        batch.forEach((l, k) => {
          const b = l.it.box;
          // vertices must sit inside the element's own box (same frame); any
          // doubt keeps the corner box, which is always safe
          const pad = 0.05;
          let ok = true, n = 0;
          let s0 = Infinity, s1 = -Infinity, t0 = Infinity, t1 = -Infinity;
          if (res?.[k]) {
            forEachVertex(res[k], (x, y, z) => {
              n++;
              if (x < b.min.x - pad || x > b.max.x + pad || y < b.min.y - pad || y > b.max.y + pad ||
                z < b.min.z - pad || z > b.max.z + pad) ok = false;
              const ss = x * c + z * s, tt = -x * s + z * c;
              if (ss < s0) s0 = ss; if (ss > s1) s1 = ss;
              if (tt < t0) t0 = tt; if (tt > t1) t1 = tt;
            });
          }
          if (ok && n >= 3) {
            // never larger than the corner box (both contain the element)
            l.view[0] = Math.max(l.view[0], s0); l.view[1] = Math.max(l.view[1], t0);
            l.view[3] = Math.min(l.view[3], s1); l.view[4] = Math.min(l.view[4], t1);
            l.exact = true;
            out.stats.exact++;
          }
        });
        done++;
        onProgress?.(Math.round((done / batches.length) * 100));
      }
    };
    await Promise.all(Array.from({ length: Math.min(LANES, batches.length) }, lane));
    if (token?.cancelled) return null;
  }

  // persist every large element (exact or corner fallback): next run reads none
  try {
    const ids = new Int32Array(large.length);
    const b = new Float32Array(large.length * 6);
    large.forEach((l, i) => { ids[i] = l.it.localId; b.set(l.view, i * 6); });
    dbPut(key, { ids, b, savedAt: Date.now() }); // fire and forget
  } catch (e) { /* cache optional */ }
  return out;
}

// two turned boxes touch (eps absorbs float32 rounding: never a false "apart")
export function turnedOverlap(a, b, eps = 1e-3) {
  return a[0] <= b[3] + eps && b[0] <= a[3] + eps &&
    a[1] <= b[4] + eps && b[1] <= a[4] + eps &&
    a[2] <= b[5] + eps && b[2] <= a[5] + eps;
}
