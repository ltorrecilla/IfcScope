// ============================================================
// js/webifc/ifc-convert.js - IFC -> .frag conversion core
// ------------------------------------------------------------
// ONE pipeline for every place that converts an IFC:
//   - the 3D viewer (src/main.js, first open of a model)
//   - the Project Hub (js/hub/hub-convert.js, admin "Convert" button,
//     through the worker build js/hub/hub-convert-worker.js)
//   - a future headless CLI (Node: same module, same output)
// Pure: bytes in, bytes out. No DOM, no THREE scene, no app state.
//
// A shared frag (.liteaeco/cache/models/<fingerprint>.frag + .json
// sidecar) is valid only for the FRAG_FORMAT_VERSION and project offset
// it was built with. Change anything below that alters the geometry
// or data written into the frag -> bump FRAG_FORMAT_VERSION, so every
// cache (browser IndexedDB and project folder) reconverts.
// ============================================================

import * as FRAGS from "@thatopen/fragments";
// same module instance fragments uses: the profiler wraps its IfcAPI
import * as WEBIFC from "web-ifc";
import { buildKeyer, IFC_KEYS_VERSION } from "./ifc-keys.js";
// zlib in 2 MB pieces (same bytes on one thread or many): ifc-zip.js
import { deflateFrag } from "./ifc-zip.js";

// Unchanged by parallel meshing (byte-identical output). web-ifc 0.0.78
// was tried and rejected (2026-09-26): its browser build fails with
// "StreamMeshes called with 4 arguments, expected 3". Stay on 0.0.77.
export const FRAG_FORMAT_VERSION = "2026-06-12-fast-first-pixel-v2-geo1";
// Pinned in package.json; part of the element-cache key salt (ifc-keys.js).
export const WEB_IFC_VERSION = "0.0.77";
export const IFC_CONVERT_BUILD = 8; // 8: ONE latin1 decode per conversion (prepareIfcBytes shares the text with the geo patch, the bench void strip and scanOpenings), root placements resolved in one pass when there are many; 7: ONE web-ifc parse per conversion (installModelReuse: the attributes pass reuses the geometry pass model, or a model pre-opened while the meshers work), zlib in pieces (ifc-zip.js, parallel in ifc-parallel.js); 6: per-element meshing time + size (cache estimate), element keys snapshot (opts.keys); 5: 5: prepareIfcBytes, prepared/modelId options (parallel meshing, ifc-parallel.js); 4: slowest elements (+ openings count), "no opening cuts" bench variant; 3: geometry profiler (WASM vs JS, per class), importer overrides; 2: phase timings, compression choice, benchmark variants

// Root placements farther than this from the origin (meters) are rebased
// by the project offset before conversion.
export const LARGE_COORD_LIMIT = 20000;

// web-ifc settings. Rationale per flag in src/main.js (initEngine).
//   COORDINATE_TO_ORIGIN false: federation-safe; the shared project
//   offset is patched into the bytes instead (applyGeoOffsetInPlace).
//   USE_FAST_BOOLS false: precise CSG (fast bools drop openings).
export const WEB_IFC_SETTINGS = Object.freeze({
  COORDINATE_TO_ORIGIN: false,
  OPTIMIZE_PROFILES: true,
  USE_FAST_BOOLS: false,
  BOOL_ABORT_THRESHOLD: 10000000,
  MEMORY_LIMIT: 4294967295,
  TAPE_SIZE: 134217728,
  CIRCLE_SEGMENTS: 24,
  CIRCLE_SEGMENTS_LOW: 8,
  CIRCLE_SEGMENTS_MEDIUM: 16,
  CIRCLE_SEGMENTS_HIGH: 32,
});

/** Copy of the settings (web-ifc may keep a reference), plus overrides. */
export function webIfcSettings(overrides) {
  return { ...WEB_IFC_SETTINGS, ...(overrides || {}) };
}

/**
 * Benchmark variants (hub admin "Bench", future CLI). "parallel" is what
 * production runs; every bench run uses a fixed model id and returns a
 * hash, so the frags of "base" and the parallel variants must match. Variants that change geometry (webIfc
 * overrides) would need a FRAG_FORMAT_VERSION bump if adopted; a
 * benchmark never writes a frag.
 */
export const CONVERT_VARIANTS = Object.freeze({
  base: { label: "Single worker", compress: "pako", webIfc: null, parallel: false },
  // production path: meshing spread over workers, sized by memory
  parallel: { label: "Parallel (auto, production)", compress: "pako", webIfc: null, parallel: "auto", writePack: true },
  // production path for the NEXT version: the element mesh cache of the
  // newest pack of this model (on the same version: every element a hit)
  incremental: { label: "Incremental (element cache)", compress: "pako", webIfc: null, parallel: "auto", incremental: true },
  // one mesher, no concurrency: busy time vs single = cost of the split
  // itself; more meshers then show how much they slow each other down
  par1: { label: "Parallel ×1 (diagnostic)", compress: "pako", webIfc: null, parallel: 1 },
  par2: { label: "Parallel ×2", compress: "pako", webIfc: null, parallel: 2 },
  par4: { label: "Parallel ×4", compress: "pako", webIfc: null, parallel: 4 },
  native: { label: "Native compression", compress: "native", webIfc: null },
  // fragments merges coplanar triangles of every mesh below `threshold`
  // vertices (JS). threshold 0 = every mesh raw: measures that JS cost.
  // Output differs (bigger, raw shells): info only.
  shellraw: { label: "Raw shells, no face merge (info)", compress: "pako", webIfc: null, importer: { threshold: 0 } },
  // IfcRelVoidsElement disabled in the bytes: web-ifc cuts no openings.
  // Measures the boolean cost of openings. Output is wrong (walls without
  // holes): info only.
  nocuts: { label: "No opening cuts (info)", compress: "pako", webIfc: null, stripVoids: true },
  abort1m: { label: "Bool abort 1M + native", compress: "native", webIfc: { BOOL_ABORT_THRESHOLD: 1000000 } },
  seg16: { label: "Circles 16 + native", compress: "native", webIfc: { CIRCLE_SEGMENTS: 16, CIRCLE_SEGMENTS_HIGH: 24 } },
  fastbools: { label: "Fast bools + native (info)", compress: "native", webIfc: { USE_FAST_BOOLS: true } },
});

/* ---------------- geometry profiler (benchmark only) ----------------
 * Wraps web-ifc's IfcAPI prototype for ONE conversion:
 *   OpenModel     parse (fragments opens the model twice: geometry pass,
 *                 then attributes pass)
 *   StreamMeshes  per IFC class. Its time splits into
 *                   wasm    web-ifc meshing (booleans, triangulation)
 *                   getLine element lookup (GetLine per streamed element)
 *                   fetch   geometry buffer copies out of the WASM heap
 *                   js      fragments post-processing (hash, face merge)
 * Overhead: two clock reads per wrapped call. Restored in finally. */
function installProfiler() {
  const P = WEBIFC.IfcAPI.prototype;
  const now = () => performance.now();
  const orig = {
    OpenModel: P.OpenModel, StreamMeshes: P.StreamMeshes, GetLine: P.GetLine,
    GetGeometry: P.GetGeometry, GetIndexArray: P.GetIndexArray, GetVertexArray: P.GetVertexArray,
  };
  const prof = { openModel: [], fetch: 0, getLine: 0, classes: new Map(), slow: [], voids: new Map(), el: [] };
  const SLOW_KEEP = 25;
  let inCb = 0;
  let current = null; // element being handed to fragments right now
  const timed = (name, bucket) => function (...a) {
    if (!inCb) return orig[name].apply(this, a);
    const t = now();
    try { return orig[name].apply(this, a); } finally { prof[bucket] += now() - t; }
  };
  const getLineTimed = timed("GetLine", "getLine");
  // fragments' callback reads the streamed element's line: keep its
  // GlobalId / Name for the slow list without an extra lookup
  P.GetLine = function (modelID, id, ...rest) {
    const res = getLineTimed.call(this, modelID, id, ...rest);
    if (inCb && current && id === current.id && res) {
      current.guid = res.GlobalId?.value ?? null;
      current.name = res.Name?.value ?? null;
    }
    return res;
  };
  P.GetGeometry = timed("GetGeometry", "fetch");
  // buffer copies also count the bytes a cached mesh of this element costs
  const sized = (name) => {
    const f = timed(name, "fetch");
    return function (...a) {
      const res = f.apply(this, a);
      if (inCb && current && res && res.byteLength) current.bytes += res.byteLength;
      return res;
    };
  };
  P.GetIndexArray = sized("GetIndexArray");
  P.GetVertexArray = sized("GetVertexArray");
  P.OpenModel = function (...a) {
    const t = now();
    const done = () => prof.openModel.push(Math.round(now() - t));
    const r = orig.OpenModel.apply(this, a);
    if (r && typeof r.then === "function") return r.finally(done);
    done();
    return r;
  };
  P.StreamMeshes = function (modelID, ids, cb, ...rest) {
    let cls = "?";
    try {
      const code = this.GetLineType(modelID, ids && ids[0]);
      cls = (this.GetNameFromTypeCode && this.GetNameFromTypeCode(code)) || String(code);
    } catch { /* unknown */ }
    let cbMs = 0;
    let meshes = 0;
    let lastEnd = 0;
    // web-ifc meshes an element, THEN calls back: the gap since the last
    // callback returned is that element's WASM time (booleans included)
    const wrapped = (...m) => {
      const t = now();
      const mesh = m[0];
      current = { id: mesh?.expressID, cls, ms: t - lastEnd, guid: null, name: null, bytes: 0 };
      inCb++;
      try { return cb(...m); } finally {
        inCb--;
        const end = now();
        cbMs += end - t;
        meshes++;
        lastEnd = end;
        prof.el.push([current.id, current.ms, current.bytes]);
        const slow = prof.slow;
        if (slow.length < SLOW_KEEP || current.ms > slow[slow.length - 1].ms) {
          current.modelID = modelID;
          slow.push(current);
          slow.sort((a, b) => b.ms - a.ms);
          if (slow.length > SLOW_KEEP) slow.length = SLOW_KEEP;
        }
        current = null;
      }
    };
    const f0 = prof.fetch;
    const g0 = prof.getLine;
    const t = now();
    lastEnd = t;
    try {
      return orig.StreamMeshes.call(this, modelID, ids, wrapped, ...rest);
    } finally {
      const total = now() - t;
      const fetch = prof.fetch - f0;
      const getLine = prof.getLine - g0;
      const c = prof.classes.get(cls) || { cls, elements: 0, meshes: 0, total: 0, wasm: 0, js: 0, fetch: 0, getLine: 0 };
      c.elements += ids ? ids.length : 0;
      c.meshes += meshes;
      c.total += total;
      c.wasm += total - cbMs;
      c.js += cbMs - fetch - getLine;
      c.fetch += fetch;
      c.getLine += getLine;
      prof.classes.set(cls, c);
      // openings per slow element, while the model is still open (fragments
      // disposes it after the geometry pass). Outside the timed window.
      try { countVoids(this, modelID); } catch { /* info only */ }
    }
  };
  // IfcRelVoidsElement: RelatingBuildingElement -> number of openings
  const countVoids = (api, modelID) => {
    const need = prof.slow.filter((e) => e.modelID === modelID && e.openings === undefined);
    if (!need.length) return;
    let map = prof.voids.get(modelID);
    if (!map) {
      map = new Map();
      const idsV = api.GetLineIDsWithType(modelID, WEBIFC.IFCRELVOIDSELEMENT);
      for (let i = 0; i < idsV.size(); i++) {
        const rel = orig.GetLine.call(api, modelID, idsV.get(i));
        const host = rel?.RelatingBuildingElement?.value;
        if (host != null) map.set(host, (map.get(host) || 0) + 1);
      }
      prof.voids.set(modelID, map);
    }
    for (const e of need) e.openings = map.get(e.id) || 0;
  };
  const uninstall = () => { Object.assign(P, orig); };
  const report = () => {
    const r = (x) => Math.max(0, Math.round(x));
    const classes = [...prof.classes.values()].sort((a, b) => b.total - a.total);
    const sum = (k) => r(classes.reduce((acc, c) => acc + c[k], 0));
    return {
      openModel: prof.openModel.slice(),
      stream: { total: sum("total"), wasm: sum("wasm"), js: sum("js"), fetch: sum("fetch"), getLine: sum("getLine") },
      elements: classes.reduce((acc, c) => acc + c.elements, 0),
      meshes: classes.reduce((acc, c) => acc + c.meshes, 0),
      classes: classes.map((c) => ({
        cls: c.cls, elements: c.elements, meshes: c.meshes,
        total: r(c.total), wasm: r(c.wasm), js: r(c.js), fetch: r(c.fetch), getLine: r(c.getLine),
      })),
      // slowest elements (WASM time each): what to show the modeller
      slowest: prof.slow.map((e) => ({
        id: e.id, cls: e.cls, ms: r(e.ms), guid: e.guid, name: e.name,
        openings: e.openings === undefined ? null : e.openings,
      })),
      // element mesh cache: what storing the elements above a meshing-time
      // threshold would cost (raw mesh bytes) and save (meshing time)
      cacheEstimate: (() => {
        const tot = prof.el.reduce((a, e) => a + e[1], 0) || 1;
        return [20, 50, 100, 250].map((th) => {
          let n = 0, bytes = 0, ms = 0;
          for (const e of prof.el) if (e[1] >= th) { n++; bytes += e[2]; ms += e[1]; }
          return { thresholdMs: th, elements: n, rawMB: +(bytes / 1048576).toFixed(1), coveredMs: r(ms), coveredPct: Math.round(ms / tot * 100) };
        });
      })(),
      elementTimes: prof.el,
      slowestShare: (() => {
        const tot = classes.reduce((acc, c) => acc + c.wasm, 0);
        return tot ? Math.round(prof.slow.reduce((acc, e) => acc + e.ms, 0) / tot * 100) : 0;
      })(),
    };
  };
  return { uninstall, report };
}

/**
 * zlib deflate, the format fragments' loader inflates (pako.inflate).
 *   "pako"   JS level 6 in 2 MB pieces (ifc-zip.js): one zlib stream,
 *            same bytes whether one thread or a worker pool made it
 *            (default). Size within 0.1% of pako.deflate.
 *   "native" CompressionStream("deflate"): same format, native speed
 *   "none"   raw flatbuffer (load with raw = true only)
 * zip: optional async (raw) => Uint8Array, the parallel pool of the
 * same "pako" format (ifc-zip.js startZipPool).
 */
export async function compressFrag(raw, mode = "pako", zip = null) {
  if (mode === "none") return raw;
  if (mode === "native" && typeof CompressionStream === "function") {
    const stream = new Blob([raw]).stream().pipeThrough(new CompressionStream("deflate"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  if (zip) {
    try { return await zip(raw); } catch { /* in-thread below: same bytes */ }
  }
  return deflateFrag(raw);
}

/* ---------------- one parse per conversion ----------------
 * fragments' IfcImporter parses the IFC twice: the geometry pass opens
 * it, disposes web-ifc, then the attributes pass opens it again. Both
 * read the SAME bytes with the SAME settings, so the second parse only
 * rebuilds what the first one had. For ONE importer.process() call:
 *   - the first OpenModel is kept (Dispose ignored)
 *   - every later IfcAPI.Init() shares that web-ifc instance, and its
 *     OpenModel returns the kept model (id 0) without parsing
 * `pre` = a model opened beforehand ({ api }) (ifc-parallel.js opens it
 * while the meshers work): then even the first parse is gone from here.
 * Attributes are still read from THIS file's model: nothing is cached
 * across files. Output verified byte-identical (fixed model id).
 * Only where the kept model holds no meshes: injected (parallel) runs,
 * or small models (the geometry pass keeps web-ifc's meshes in memory). */
export async function preopenModel(bytes, opts = {}) {
  const t = typeof performance !== "undefined" ? performance.now() : Date.now();
  const api = new WEBIFC.IfcAPI();
  if (opts.wasmPath) api.SetWasmPath(opts.wasmPath, opts.wasmAbsolute !== false);
  await api.Init();
  api.SetLogLevel?.(WEBIFC.LogLevel?.LOG_LEVEL_OFF ?? 6);
  const id = await api.OpenModel(bytes, webIfcSettings(opts.webIfc));
  if (id !== 0) { try { api.Dispose(); } catch { /* ignore */ } throw new Error("pre-open: model id " + id); }
  const t1 = typeof performance !== "undefined" ? performance.now() : Date.now();
  let heapBytes = 0;
  try { heapBytes = api.wasmModule?.HEAPU8?.length || 0; } catch { /* unknown */ }
  return { api, bytes: bytes.byteLength, ms: Math.round(t1 - t), heapBytes, dispose() { try { api.Dispose(); } catch { /* gone */ } } };
}

export function installModelReuse(pre = null) {
  const P = WEBIFC.IfcAPI.prototype;
  const orig = { Init: P.Init, OpenModel: P.OpenModel, Dispose: P.Dispose };
  let kept = pre && pre.api && pre.api.wasmModule ? pre.api : null;
  const stats = { parses: 0, reused: 0, inits: 0, preopened: !!kept };
  const adopt = (self) => {
    // same web-ifc instance and bookkeeping (schema lists, guid map...)
    for (const k of Object.keys(kept)) self[k] = kept[k];
    self.__liteReuse = true;
  };
  P.Init = async function (...a) {
    if (kept && kept.wasmModule) { adopt(this); stats.inits++; return; }
    return orig.Init.apply(this, a);
  };
  P.OpenModel = function (data, settings) {
    if (kept && (this === kept || this.__liteReuse) && data && data.byteLength === (pre ? pre.bytes : kept.__liteBytes)) {
      stats.reused++;
      return 0;
    }
    const id = orig.OpenModel.call(this, data, settings);
    stats.parses++;
    if (!kept && id === 0) { kept = this; kept.__liteBytes = data.byteLength; }
    return id;
  };
  P.Dispose = function () {
    if (kept && (this === kept || this.__liteReuse)) return; // released by uninstall
    return orig.Dispose.call(this);
  };
  return {
    stats,
    uninstall() {
      Object.assign(P, orig);
      if (kept) { try { orig.Dispose.call(kept); } catch { /* gone */ } }
      kept = null;
    },
  };
}

/**
 * Fast first-pixel profile for the fragments IfcImporter: only what the
 * viewer needs to render and identify elements.
 */
export function configureImporter(importer) {
  importer.includeUniqueAttributes = false;
  importer.includeRelationNames = false;
  return importer;
}

function headText(data) {
  const n = Math.min(data.length, 16384);
  return new TextDecoder("latin1").decode(data.subarray(0, n));
}

/** FILE_SCHEMA token from the header bytes ("" when absent). */
export function readIfcSchema(data) {
  const m = headText(data).match(/FILE_SCHEMA\s*\(\s*\(\s*'([^']+)'/i);
  return m ? m[1] : "";
}

/**
 * IFC4X3 variant tokens web-ifc may reject (IFC4X3_ADD2, _TC1, _DEV_*)
 * rewritten to 'IFC4X3' in place, padded with spaces so every byte
 * offset stays identical. Returns the original token, or null.
 */
export function normalizeIfc4x3SchemaInPlace(data) {
  const head = headText(data);
  const m = head.match(/FILE_SCHEMA\s*\(\s*\(\s*'([^']+)'/i);
  if (!m) return null;
  const token = m[1];
  const upper = token.toUpperCase();
  if (!upper.startsWith("IFC4X3") || upper === "IFC4X3") return null;
  const quotedLen = token.length + 2;
  const quotedStart = m.index + m[0].length - quotedLen;
  const replacement = "'IFC4X3'" + " ".repeat(quotedLen - "'IFC4X3'".length);
  for (let i = 0; i < replacement.length; i++) data[quotedStart + i] = replacement.charCodeAt(i);
  return token;
}

/**
 * Georeference rebase BEFORE conversion. The fragments engine skips
 * objects > 100 km from the origin, so the shift has to live in the IFC
 * bytes: root placements (IFCLOCALPLACEMENT($ -> IFCAXIS2PLACEMENT3D ->
 * IFCCARTESIANPOINT) farther than LARGE_COORD_LIMIT get the project
 * offset subtracted, in the file's own length unit, padded in place.
 *
 * offset: { x, y, z } in METERS, or null. When null and a far root
 * placement is found, an offset is DERIVED from it (whole meters) and
 * used for the rest of the file.
 *
 * Returns { offset, derived, patched, toMeters }.
 */
export function applyGeoOffsetInPlace(data, offset, log = console, pre = null) {
  // pre: the latin1 text of `data` when the caller already decoded it
  const text = typeof pre === "string" ? pre : new TextDecoder("latin1").decode(data);
  const fmt = (n) => {
    let s = String(Math.round(n * 1000) / 1000);
    if (!s.includes(".")) s += ".";
    return s;
  };
  let off = offset ? { x: +offset.x || 0, y: +offset.y || 0, z: +offset.z || 0 } : null;
  let derived = false;
  let patched = 0;

  // length unit of THIS file: the offset is canonical meters
  let toMeters = 1;
  const um = /IFCSIUNIT\s*\(\s*\*\s*,\s*\.LENGTHUNIT\.\s*,\s*(\$|\.MILLI\.|\.CENTI\.|\.DECI\.)\s*,\s*\.METRE\.\s*\)/i.exec(text);
  if (um) {
    toMeters = um[1] === ".MILLI." ? 0.001 : um[1] === ".CENTI." ? 0.01 : um[1] === ".DECI." ? 0.1 : 1;
  } else if (/\.LENGTHUNIT\./i.test(text)) {
    log?.warn?.("[IFC] Unrecognized length unit declaration, assuming meters for the georeference rebase.");
  }
  const toFileUnits = 1 / toMeters;

  const rootRe = /#\d+\s*=\s*IFCLOCALPLACEMENT\s*\(\s*\$\s*,\s*#(\d+)/gi;
  const roots = [];
  let m;
  while ((m = rootRe.exec(text))) roots.push(m[1]);
  // root -> placement -> point. A few roots: one targeted search each (as
  // before). Many roots (some exporters place every element absolutely):
  // ONE pass per entity type instead of two whole-file searches per root.
  // Same result: the first definition of each id wins either way.
  const MANY = 8;
  let axisOf = null;
  let pointOf = null;
  if (roots.length > MANY) {
    const need = new Set(roots);
    axisOf = new Map();
    const axRe = /#(\d+)\s*=\s*IFCAXIS2PLACEMENT3D\s*\(\s*#(\d+)/gi;
    while ((m = axRe.exec(text))) if (need.has(m[1]) && !axisOf.has(m[1])) axisOf.set(m[1], m[2]);
    const needP = new Set(axisOf.values());
    pointOf = new Map();
    const ptRe = /#(\d+)\s*=\s*IFCCARTESIANPOINT\s*\(\s*\(([^)]*)\)/gi;
    while ((m = ptRe.exec(text))) {
      if (needP.has(m[1]) && !pointOf.has(m[1])) pointOf.set(m[1], { 1: m[2], index: m.index, 0: m[0] });
    }
  }
  for (const root of roots) {
    const am = axisOf
      ? (axisOf.has(root) ? [null, axisOf.get(root)] : null)
      : new RegExp("#" + root + "\\s*=\\s*IFCAXIS2PLACEMENT3D\\s*\\(\\s*#(\\d+)", "i").exec(text);
    if (!am) continue;
    const pm = pointOf
      ? pointOf.get(am[1]) || null
      : new RegExp("#" + am[1] + "\\s*=\\s*IFCCARTESIANPOINT\\s*\\(\\s*\\(([^)]*)\\)", "i").exec(text);
    if (!pm) continue;

    const coordsStr = pm[1];
    const coords = coordsStr.split(",").map((s) => parseFloat(s));
    if (coords.length < 2 || coords.some((n) => !isFinite(n))) continue;
    const [x, y, z = 0] = coords;
    if (Math.hypot(x, y) * toMeters < LARGE_COORD_LIMIT) continue;

    if (!off) {
      off = { x: Math.round(x * toMeters), y: Math.round(y * toMeters), z: Math.round(z * toMeters) };
      derived = true;
      log?.info?.(
        "[IFC] Georeferenced site placement detected " +
        `(${(x * toMeters).toFixed(1)}, ${(y * toMeters).toFixed(1)}, ${(z * toMeters).toFixed(1)} m). ` +
        "Rebasing to shared project offset (m):", off,
      );
    }
    const ox = off.x * toFileUnits, oy = off.y * toFileUnits, oz = off.z * toFileUnits;
    let repl = [fmt(x - ox), fmt(y - oy), fmt(z - oz)].slice(0, coords.length).join(",");
    if (repl.length > coordsStr.length) {
      repl = coords.map((v, i) => fmt(Math.round(v - [ox, oy, oz][i]))).join(",");
      if (repl.length > coordsStr.length) continue; // give up, leave intact
    }
    repl = repl + " ".repeat(coordsStr.length - repl.length);
    const start = pm.index + pm[0].length - coordsStr.length - 1;
    for (let i = 0; i < repl.length; i++) data[start + i] = repl.charCodeAt(i);
    patched++;
  }
  log?.info?.(
    patched
      ? `[IFC] Rebased ${patched} root placement(s) in-place (unit scale to meters: ${toMeters}).`
      : `[IFC] No root placement rebased (unit scale to meters: ${toMeters}, offset ${off ? "set" : "unset"}).`,
  );
  return { offset: off, derived, patched, toMeters };
}

/**
 * BENCHMARK ONLY. Renames IFCRELVOIDSELEMENT( to a same-length unknown
 * entity so web-ifc skips every opening cut. Returns the count.
 */
export function stripVoidsInPlace(data, pre = null) {
  const text = typeof pre === "string" ? pre : new TextDecoder("latin1").decode(data);
  const re = /IFCRELVOIDSELEMENT\s*\(/gi;
  const r = "IFCRELVOIDSELEMENX";
  let m;
  let n = 0;
  while ((m = re.exec(text))) {
    for (let i = 0; i < r.length; i++) data[m.index + i] = r.charCodeAt(i);
    n++;
  }
  return n;
}

/**
 * Schema fix, georeference rebase, optional bench patches: everything
 * done to the bytes (IN PLACE) before web-ifc sees them. Done once per
 * conversion; parallel meshers receive the prepared bytes.
 */
export function prepareIfcBytes(bytes, opts = {}) {
  const log = opts.log === undefined ? console : opts.log;
  const t = typeof performance !== "undefined" ? performance.now() : Date.now();
  const schema = readIfcSchema(bytes);
  const normalizedFrom = normalizeIfc4x3SchemaInPlace(bytes);
  if (normalizedFrom) log?.info?.(`[IFC] Normalized header schema '${normalizedFrom}' -> 'IFC4X3' for web-ifc compatibility.`);
  // ONE decode for every text pass. Later patches keep the length of what
  // they rewrite (coordinates, one type name), so the text stays valid for
  // any pass that does not read the patched tokens themselves.
  const text = new TextDecoder("latin1").decode(bytes);
  const geo = applyGeoOffsetInPlace(bytes, opts.offset || null, log, text);
  const voidsStripped = opts.stripVoids ? stripVoidsInPlace(bytes, text) : 0;
  const ms = Math.round((typeof performance !== "undefined" ? performance.now() : Date.now()) - t);
  // keepText: the caller scans it once more (scanOpenings) and drops it
  return { schema, normalizedFrom, geo, voidsStripped, ms, text: opts.keepText ? text : null };
}

/**
 * Full conversion, headless.
 *   bytes      Uint8Array of the IFC (patched IN PLACE: pass a copy if
 *              the caller still needs the original)
 *   opts.wasmPath    absolute URL/path of the web-ifc .wasm folder
 *   opts.offset      project offset {x,y,z} meters, or null
 *   opts.onProgress  (fraction 0..1, info) => void
 *   opts.compress    "pako" (default) | "native" | "none"
 *   opts.webIfc      web-ifc setting overrides (benchmark only)
 *   opts.importer    fragments geometryProcessSettings overrides (benchmark only)
 *   opts.profile     true: return profile{} (WASM vs JS, per IFC class, slowest elements)
 *   opts.stripVoids  true: no opening cuts (benchmark only, wrong output)
 *   opts.prepared    result of prepareIfcBytes (bytes already patched)
 *   opts.modelId     fixed model guid (reproducible output, bench verify)
 *   opts.keys        true (with profile): element keys snapshot (ifc-keys.js)
 *   opts.preopened   model opened beforehand (preopenModel): no parse here
 *   opts.reuseModel  false: let fragments parse twice (default: once when
 *                    injected or preopened, or the file is < 50 MB)
 *   opts.zip         async (raw) => Uint8Array: parallel zlib (ifc-zip.js)
 * Returns { frag: Uint8Array, offset, derived, patched, schema,
 *           normalizedFrom, formatVersion, rawBytes, timings }.
 * `offset` is the one the frag was built for (given, derived, or null):
 * it belongs in the sidecar as projectOffset.
 * timings (ms): prep (schema + geo patch), parse (web-ifc open + setup),
 * geometry, attributes, relations, compress, total.
 */
export async function convertIfcToFrag(bytes, opts = {}) {
  const log = opts.log === undefined ? console : opts.log;
  const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
  const t0 = now();
  const prep = opts.prepared || prepareIfcBytes(bytes, { offset: opts.offset, stripVoids: opts.stripVoids, log });
  const { schema, normalizedFrom, geo, voidsStripped } = prep;
  const tPrep = now();

  const importer = new FRAGS.IfcImporter();
  if (opts.wasmPath) {
    importer.wasm.path = opts.wasmPath;
    importer.wasm.absolute = opts.wasmAbsolute !== false;
  }
  importer.webIfcSettings = webIfcSettings(opts.webIfc);
  configureImporter(importer);
  if (opts.importer) Object.assign(importer.geometryProcessSettings, opts.importer);
  // one parse (see installModelReuse); installed BEFORE the profiler so
  // the profiler's OpenModel times wrap it (a reused open shows ~0 ms)
  const reuseOk = opts.reuseModel !== false
    && (opts.preopened || opts.injected || bytes.byteLength < 50 * 1024 * 1024);
  const reuse = reuseOk ? installModelReuse(opts.preopened || null) : null;
  let profiler = null;
  try { profiler = opts.profile ? installProfiler() : null; } catch (e) { reuse?.uninstall(); throw e; }

  // first progress event of each stage marks its start
  const marks = {};
  let raw;
  try {
    raw = await importer.process({
      bytes,
      // fixed id -> reproducible bytes (bench verify); default: random
      ...(opts.modelId ? { id: opts.modelId } : {}),
      raw: true, // compression below: same output as the importer's own, timed apart
      progressCallback: (p, info) => {
        const k = info?.process;
        if (k && marks[k] === undefined) marks[k] = now();
        if (opts.onProgress) { try { opts.onProgress(p, info); } catch { /* UI only */ } }
      },
    });
  } finally {
    if (profiler) profiler.uninstall();
    if (reuse) reuse.uninstall(); // disposes the kept model
  }
  const tProc = now();
  const frag = await compressFrag(raw, opts.compress || "pako", opts.zip || null);
  const tEnd = now();

  const g = marks.geometries ?? tPrep;
  const a = marks.attributes ?? g;
  const r = marks.relations ?? a;
  const ms = (x) => Math.max(0, Math.round(x));
  let profile = null;
  if (profiler) {
    profile = profiler.report();
    // geometry pass wall time (parse #1 + meshing + fragments build) and
    // what is left once parse and streaming are taken out: fragments'
    // flatbuffer build, web-ifc re-init, misc
    profile.geomWall = ms(a - tPrep);
    profile.build = ms(a - tPrep - (profile.openModel[0] || 0) - profile.stream.total);
    if (opts.stripVoids) profile.voidsStripped = voidsStripped;
  }
  // element keys snapshot (bench): GlobalId -> key, meshing ms, mesh bytes
  let keys = null;
  if (opts.keys && profile && profile.elementTimes) {
    const tk = now();
    try {
      const keyer = buildKeyer(bytes, { salt: keySalt(opts) });
      const tBuilt = now();
      const entries = [];
      let keyed = 0;
      for (const [id, elMs, elBytes] of profile.elementTimes) {
        const k = keyer.keyOf(id);
        if (k) keyed++;
        entries.push([keyer.guidOf(id) || "#" + id, k, Math.round(elMs), elBytes]);
      }
      keys = {
        version: IFC_KEYS_VERSION, salt: keyer.salt, entries, keyed,
        ms: { scan: keyer.ms.scan, index: keyer.ms.index, build: ms(tBuilt - tk), keys: ms(now() - tBuilt), total: ms(now() - tk) },
      };
    } catch (err) {
      keys = { error: String(err?.message || err), ms: { total: ms(now() - tk) } };
    }
  }
  if (profile) delete profile.elementTimes; // large: only the keys snapshot needs it
  return {
    frag,
    offset: geo.offset,
    derived: geo.derived,
    patched: geo.patched,
    schema,
    normalizedFrom,
    formatVersion: FRAG_FORMAT_VERSION,
    rawBytes: raw.byteLength,
    timings: {
      prep: ms(tPrep - t0 + (opts.prepared ? prep.ms || 0 : 0)),
      parse: ms(g - tPrep),
      geometry: ms(a - g),
      attributes: ms(r - a),
      relations: ms(tProc - r),
      compress: ms(tEnd - tProc),
      total: ms(tEnd - t0),
    },
    // parses: web-ifc parses done here (1 = the attributes pass reused
    // the model; 0 = pre-opened); reused: opens served without parsing
    reuse: reuse ? { ...reuse.stats } : null,
    profile,
    keys,
  };
}

/** Salt of every element key: anything that changes meshes globally. */
export function keySalt(opts = {}) {
  return JSON.stringify({
    webIfc: WEB_IFC_VERSION, settings: webIfcSettings(opts.webIfc), format: FRAG_FORMAT_VERSION,
    importer: opts.importer || null,
  });
}
