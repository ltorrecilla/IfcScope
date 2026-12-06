// ============================================================
// js/webifc/ifc-parallel.js - parallel meshing for IFC -> .frag
// ------------------------------------------------------------
// web-ifc meshes one element at a time on one thread, and opening cuts
// (booleans) make a few walls very expensive. Here the meshing is spread
// over several "mesher" workers, each with its own web-ifc copy of the
// model; the coordinator then runs the normal fragments IfcImporter with
// those meshes injected (installMeshInjection), so web-ifc does not mesh
// them again. Output is byte-identical to a single-worker conversion
// (verified: same model id -> same frag bytes).
//
// Transport-agnostic: the coordinator gets a spawn(name) factory that
// returns an endpoint { post(msg, transfer), onMessage(fn), onError(fn),
// terminate() }. The browser worker (ifc-convert.worker.js) spawns Web
// Workers; a future CLI can spawn worker_threads the same way.
//
// Safety nets:
//   - elements a mesher could not deliver are simply not in the cache:
//     the assembly meshes them live (slower, never wrong)
//   - if fragments stops calling the web-ifc API the way injection
//     expects, the injected cache is not used: slower, never wrong
//   - rebar (IfcReinforcingBar) is never injected: fragments reads its
//     swept-disk data through another path
//
// Load preview (opts.onPreview, ifc-preview.js): element boxes from the
// meshers, grouped per storey, emitted while meshing runs. Info only:
// the frag bytes are unchanged.
// ============================================================

import * as FRAGS from "@thatopen/fragments";
import * as WEBIFC from "web-ifc";
import { webIfcSettings, prepareIfcBytes, convertIfcToFrag, keySalt, preopenModel } from "./ifc-convert.js";
import { startZipPool } from "./ifc-zip.js";
import { buildKeyer } from "./ifc-keys.js";
import { decodePack, encodePack, findHits, buildPack, pickSpotChecks, sameMesh, CACHE_MIN_MS } from "./ifc-meshcache.js";
import { emptyBox, localBoxOf, growByTransformed, boxOfCachedElement, readSpatialGroups, createPreviewAccumulator } from "./ifc-preview.js";

export const IFC_PARALLEL_BUILD = 9; // 9: load preview (element boxes per storey while meshing, ifc-preview.js); 8: the openings scan reuses the text decoded by prepareIfcBytes; each mesher gets ONE copy of the bytes (no slice before the clone); CPU cap 8 meshers (16+ threads); 7: the assembly model is parsed while the first mesher opens (no parse left in the assembly; dropped when it would cost a mesher), zlib pieces compressed by a worker pool started with the assembly; 6: meshers open while the keys are built (keys off the critical path), timeline + longest tasks in stats; 5: 5: per-element meshing time from the meshers: every element >= 20 ms goes to the pack, openings or not; 4: 4: geometry variants per element (gid + content hash): a gid shared by elements with different cuts keeps each element's own buffers, like web-ifc; 3: 3: element mesh cache (previous version's pack, spot checks, new pack); // 2: CPU cap = half the threads (physical cores), meshers after the first start together

const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
const MB = 1024 * 1024;

/* ---------------- planning ---------------- */

/**
 * Openings per host element, from the IFCRELVOIDSELEMENT lines:
 *   #n=IFCRELVOIDSELEMENT(Guid,Owner,Name,Descr,#host,#opening);
 * One text pass, no web-ifc. Returns Map hostId -> count.
 */
export function scanOpenings(bytes, pre = null) {
  const text = typeof pre === "string" ? pre : new TextDecoder("latin1").decode(bytes);
  const re = /IFCRELVOIDSELEMENT\s*\([^;]*?,\s*#(\d+)\s*,\s*#\d+\s*\)\s*;/gi;
  const map = new Map();
  let m;
  while ((m = re.exec(text))) {
    const host = +m[1];
    map.set(host, (map.get(host) || 0) + 1);
  }
  return map;
}

/**
 * Meshing cost estimate (ms) from the openings count. Fitted on a 120 MB
 * ARC model: 107 openings -> 12.5 s, 44 -> 3.6 s, plain element ~3 ms.
 * Only used to order the work (heaviest first) and weigh progress.
 */
export function estimateMeshMs(openings) {
  return 3 + (openings > 0 ? 18 * Math.pow(openings, 1.4) : 0);
}

/**
 * Work units: elements with >= 10 openings alone (heaviest first, so no
 * mesher is left finishing one monster wall at the end), the rest in
 * batches of ~1.5 s estimated work.
 */
export function planTasks(ids, openings, chunkMs = 1500) {
  const heavy = [];
  const light = [];
  for (const id of ids) {
    const n = openings.get(id) || 0;
    if (n >= 10) heavy.push({ ids: [id], est: estimateMeshMs(n) });
    else light.push(id);
  }
  let cur = [];
  let est = 0;
  for (const id of light) {
    cur.push(id);
    est += estimateMeshMs(openings.get(id) || 0);
    if (est >= chunkMs || cur.length >= 1000) {
      heavy.push({ ids: cur, est });
      cur = [];
      est = 0;
    }
  }
  if (cur.length) heavy.push({ ids: cur, est });
  heavy.sort((a, b) => b.est - a.est);
  heavy.forEach((t, i) => { t.id = i; t.tries = 0; });
  return heavy;
}

/* ---------------- mesher side ---------------- */

/**
 * Element ids fragments' IfcImporter will stream: its own element class
 * list, restricted to classes present in the model. Rebar excluded.
 */
export function listMeshIds(api, modelID) {
  const classes = new FRAGS.IfcImporter().classes.elements;
  const types = api.GetAllTypesOfModel(modelID).map((e) => e.typeID)
    .filter((t) => classes.has(t) && t !== WEBIFC.IFCREINFORCINGBAR);
  const ids = [];
  for (const t of types) {
    const v = api.GetLineIDsWithType(modelID, t);
    for (let i = 0; i < v.size(); i++) ids.push(v.get(i));
  }
  return ids;
}

/**
 * Mesh `ids` and copy the results out of the WASM heap.
 *   elements: [[expressID, [[geometryExpressID, flatTransformation[16], [r,g,b,a], contentHash], ...], ms, box], ...]
 *             ms = web-ifc time for this element (gap before its callback)
 *             box = [minX,minY,minZ,maxX,maxY,maxZ] (preview) or null
 *   geoms:    [[geometryExpressID, contentHash, Float32Array vertexData, Uint32Array indices], ...]
 * web-ifc reports ONE geometryExpressID for a mapped / shared item, but an
 * element's openings are cut into it, so two elements can get different
 * buffers under the same id. Every element therefore records the content
 * hash of the buffers it got; a buffer is sent once per (id, hash).
 * `sent` (Set of "gid:hash") skips what this mesher already delivered.
 * `boxes` (Map "gid:hash" -> local box, or null): element boxes for the
 * load preview; each geometry's local box is computed once.
 */
export function captureMeshes(api, modelID, ids, sent, boxes = null) {
  const elements = [];
  const geoms = [];
  const clock = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
  let last = clock();
  api.StreamMeshes(modelID, ids, (mesh) => {
    const elMs = clock() - last;
    const refs = [];
    const box = boxes ? emptyBox() : null;
    const n = mesh.geometries.size();
    for (let i = 0; i < n; i++) {
      const r = mesh.geometries.get(i);
      const gid = r.geometryExpressID;
      const geo = api.GetGeometry(modelID, gid);
      const vView = api.GetVertexArray(geo.GetVertexData(), geo.GetVertexDataSize());
      const iView = api.GetIndexArray(geo.GetIndexData(), geo.GetIndexDataSize());
      const ch = contentHash(vView, iView);
      const t = Array.from(r.flatTransformation);
      refs.push([gid, t, [r.color.x, r.color.y, r.color.z, r.color.w], ch]);
      const k = gid + ":" + ch;
      if (box) {
        let lb = boxes.get(k);
        if (!lb) { lb = localBoxOf(vView); boxes.set(k, lb); }
        growByTransformed(box, lb, t);
      }
      if (!sent.has(k)) {
        sent.add(k);
        geoms.push([gid, ch, vView.slice(), iView.slice()]);
      }
      geo.delete();
    }
    elements.push([mesh.expressID, refs, Math.round(elMs), box && box[0] <= box[3] ? box : null]);
    last = clock();
  });
  return { elements, geoms };
}

/** 64-bit content hash of one geometry's buffers (two FNV-1a lanes). */
export function contentHash(v, ix) {
  let a = 0x811c9dc5, b = 0x01000193 ^ 0x9e3779b9;
  const eat = (arr) => {
    const u = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
    for (let i = 0; i < u.length; i++) {
      a = Math.imul(a ^ u[i], 0x01000193);
      b = Math.imul(b ^ u[i], 0x5bd1e995) ^ (b >>> 13);
    }
    a = Math.imul(a ^ u.length, 0x01000193);
    b = Math.imul(b ^ u.length, 0x5bd1e995);
  };
  eat(v);
  eat(ix);
  return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
}

/**
 * Mesher message loop. port: { post(msg, transfer), onMessage(fn) }.
 *   in  { type:"open", bytes:ArrayBuffer, wasmPath, webIfc, listIds, spatial }
 *   out { type:"opened", heapBytes, ms, ids? }
 *   out { type:"spatial", ids:Int32Array, groups:Int32Array }  (listIds + spatial)
 *   in  { type:"task", taskId, ids, boxes? }
 *   out { type:"meshes", taskId, elements, geoms, ms, heapBytes }
 *   out { type:"error", taskId?, message }
 */
export function meshWorkerMain(port) {
  let api = null;
  let modelID = 0;
  const sent = new Set();
  const localBoxes = new Map(); // "gid:hash" -> local box (preview)
  const heap = () => {
    try { return api?.wasmModule?.HEAPU8?.length || 0; } catch { return 0; }
  };
  port.onMessage(async (msg) => {
    try {
      if (msg.type === "open") {
        const t = now();
        api = new WEBIFC.IfcAPI();
        if (msg.wasmPath) api.SetWasmPath(msg.wasmPath, msg.wasmAbsolute !== false);
        await api.Init();
        api.SetLogLevel?.(WEBIFC.LogLevel?.LOG_LEVEL_OFF ?? 6);
        modelID = await api.OpenModel(new Uint8Array(msg.bytes), webIfcSettings(msg.webIfc));
        const out = { type: "opened", heapBytes: heap(), ms: Math.round(now() - t) };
        if (msg.listIds) out.ids = listMeshIds(api, modelID);
        port.post(out);
        // after "opened": the coordinator plans meanwhile. Always answers
        // (empty on failure) so the preview never waits for it.
        if (msg.listIds && msg.spatial) {
          let s;
          try { s = readSpatialGroups(api, modelID, out.ids); }
          catch { s = { ids: new Int32Array(0), groups: new Int32Array(0) }; }
          port.post({ type: "spatial", ids: s.ids, groups: s.groups }, [s.ids.buffer, s.groups.buffer]);
        }
      } else if (msg.type === "task") {
        const t = now();
        // spot checks need every buffer, even ones this mesher already sent
        const r = captureMeshes(api, modelID, msg.ids, msg.allGeoms ? new Set() : sent, msg.boxes ? localBoxes : null);
        const transfer = [];
        for (const g of r.geoms) transfer.push(g[2].buffer, g[3].buffer);
        port.post({
          type: "meshes", taskId: msg.taskId, elements: r.elements, geoms: r.geoms,
          ms: Math.round(now() - t), heapBytes: heap(),
        }, transfer);
      }
    } catch (err) {
      port.post({ type: "error", taskId: msg.taskId ?? null, message: String(err?.message || err) });
    }
  });
}

/* ---------------- coordinator side ---------------- */

// the ArrayBuffer to clone for a mesher: the view's own buffer when the
// view covers it, else a copy of just the view
function wholeBuffer(bytes) {
  return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? bytes.buffer
    : bytes.slice().buffer;
}

/**
 * Serve StreamMeshes / GetGeometry / Get*Array from the mesh cache.
 * Ids not in the cache run through the real web-ifc, in their original
 * order (consecutive runs batched), so the output order is unchanged.
 * cache: { elements: Map id -> refs, geoms: Map gid -> { v, ix } }
 */
export function installMeshInjection(cache) {
  const P = WEBIFC.IfcAPI.prototype;
  const orig = {
    StreamMeshes: P.StreamMeshes, GetGeometry: P.GetGeometry,
    GetVertexArray: P.GetVertexArray, GetIndexArray: P.GetIndexArray,
  };
  const stats = { injected: 0, live: 0 };
  const tokens = new Map();
  let next = -1;
  let cur = null; // gid -> content hash of the element being handed over
  const flatMesh = (id, refs) => {
    const geoms = refs.map(([gid, t, c]) => ({
      geometryExpressID: gid,
      flatTransformation: t,
      color: { x: c[0], y: c[1], z: c[2], w: c[3] },
    }));
    return { expressID: id, geometries: { size: () => geoms.length, get: (i) => geoms[i] } };
  };
  P.StreamMeshes = function (modelID, ids, cb, ...rest) {
    let run = [];
    const flush = () => {
      if (!run.length) return;
      stats.live += run.length;
      orig.StreamMeshes.call(this, modelID, run, cb, ...rest);
      run = [];
    };
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      const refs = cache.elements.get(id);
      if (!refs) { run.push(id); continue; }
      flush();
      stats.injected++;
      cur = new Map(refs.map((x) => [x[0], x[3]]));
      try { cb(flatMesh(id, refs)); } finally { cur = null; }
    }
    flush();
  };
  // inside an injected element's callback: THAT element's buffers
  P.GetGeometry = function (modelID, gid) {
    const c = cur && cur.has(gid) ? cache.geoms.get(gid + ":" + cur.get(gid)) : null;
    if (!c) return orig.GetGeometry.call(this, modelID, gid);
    const tv = next--;
    const ti = next--;
    tokens.set(tv, c.v);
    tokens.set(ti, c.ix);
    return {
      GetVertexData: () => tv, GetVertexDataSize: () => c.v.length,
      GetIndexData: () => ti, GetIndexDataSize: () => c.ix.length,
      delete() { tokens.delete(tv); tokens.delete(ti); },
    };
  };
  P.GetVertexArray = function (p, n) {
    return tokens.has(p) ? tokens.get(p) : orig.GetVertexArray.call(this, p, n);
  };
  P.GetIndexArray = function (p, n) {
    return tokens.has(p) ? tokens.get(p) : orig.GetIndexArray.call(this, p, n);
  };
  return { uninstall: () => { Object.assign(P, orig); tokens.clear(); }, stats };
}

/**
 * Pool size from memory. Browsers expose total RAM only (Chrome/Edge
 * navigator.deviceMemory, capped at 8); free memory is not exposed.
 * So: budget = total x fraction, per-mesher footprint MEASURED on the
 * first mesher (its web-ifc heap after opening this very file, +25%
 * headroom for meshing growth).
 */
export function poolSize({ deviceMemoryGB, fraction, footprintBytes, cores, hint, forced, reserveBytes }) {
  if (forced) return Math.max(1, forced);
  const total = (deviceMemoryGB || 4) * 1024 * MB;
  // reserveBytes: memory already held by the coordinator (pre-opened model)
  const budget = total * (fraction || 0.4) - (reserveBytes || 0);
  const byMem = Math.max(1, Math.floor(budget / Math.max(64 * MB, footprintBytes * 1.25)));
  // hardwareConcurrency counts hyper-threads: half is the physical-core
  // proxy. Measured: 8 threads -> 4 meshers 136.7 s, 5 meshers 149.8 s.
  // Cap 8: a 16+ thread machine gets 8 meshers (memory still decides).
  const byCpu = Math.max(1, Math.min(8, Math.floor((cores || 4) / 2)));
  let n = Math.min(byMem, byCpu);
  // learned on this machine: never jump more than one above what worked
  if (hint && hint > 0) n = Math.min(n, hint + 1);
  return Math.max(1, n);
}

/**
 * Parallel conversion. Same result object as convertIfcToFrag plus
 * `parallel` stats; falls back to the single path when parallel is not
 * worth it or not possible.
 *
 * par: {
 *   mode: "auto" | false | number   (number = forced pool size, bench)
 *   spawn(name) -> endpoint         (see header)
 *   fraction, deviceMemoryGB, cores, hint
 *   chunkMs                          (light batch size, est. ms; tests)
 *   zipWorkers                       (zlib pool size; default half the threads, max 4)
 * }
 * opts.meshPack   previous version's pack bytes (ifc-meshcache.js) or null
 * opts.writePack  true: return res.meshPack for THIS version
 * opts.spotRate / opts.spotMin   spot checks (default 3%, min 10)
 * opts.cacheMinMs  store elements meshing slower than this (default 20)
 * opts.onPreview  (boxes) => void: storey boxes while meshing (ifc-preview.js)
 */
export async function convertIfcParallel(bytes, opts = {}, par = {}) {
  const t0 = now();
  const log = opts.log === undefined ? console : opts.log;
  const prepared = opts.prepared || prepareIfcBytes(bytes, { offset: opts.offset, stripVoids: opts.stripVoids, log, keepText: true });
  // the decoded text is only for the openings scan below: never hold it
  // through meshing / assembly (it is as large as the file)
  let text = prepared.text || null;
  prepared.text = null;
  const single = (reason, extra) => { text = null; return convertIfcToFrag(bytes, { ...opts, prepared })
    .then((r) => ({ ...r, parallel: { used: false, reason, ...(extra || {}) } })); };

  // mode 1 = ONE mesher (bench: split + injection cost without concurrency)
  if (!par.mode || typeof par.spawn !== "function") return single(par.mode ? "no spawn" : "off");

  const tScan = now();
  // void strip (bench) renamed the relation in the bytes: rescan those
  const openings = scanOpenings(bytes, opts.stripVoids ? null : text);
  text = null;
  let maxOpen = 0;
  for (const n of openings.values()) if (n > maxOpen) maxOpen = n;
  const scanMs = Math.round(now() - tScan);
  const forced = typeof par.mode === "number" ? par.mode : 0;
  if (!forced && bytes.byteLength < 20 * MB && maxOpen < 30) {
    return single("small model", { scanMs, maxOpenings: maxOpen });
  }

  const onProgress = opts.onProgress || (() => { });
  const preview = typeof opts.onPreview === "function" ? createPreviewAccumulator(opts.onPreview) : null;
  const stats = {
    used: true, workers: 0, target: 0, footprintMB: 0, budgetMB: 0, failedAt: null,
    scanMs, maxOpenings: maxOpen, tasks: 0, perWorker: [], meshMs: 0, openMs: [],
  };
  const cache = { elements: new Map(), geoms: new Map() };
  // element mesh cache state
  const usePack = !!(opts.meshPack && opts.meshPack.byteLength);
  const wantKeys = usePack || !!opts.writePack;
  const cst = { enabled: wantKeys, packEntries: 0, hits: 0, reusedMs: 0, checks: 0, checked: 0, checkFailed: 0, bad: false, error: null, keysMs: 0, written: 0, writtenMB: 0 };
  let hits = new Map();
  let checkSet = new Set();
  const fresh = []; // [[id, ms]] expensive elements measured by the meshers
  const longest = []; // 8 longest tasks (wall ms), for the bench
  let cacheBytes = 0;
  let queue = null;
  let totalEst = 1;
  let doneEst = 0;
  let stopRamp = false;
  let footprint = 0;
  const pool = [];
  let spawned = 0;
  let resolveAll;
  const allDone = new Promise((res) => { resolveAll = res; });

  const report = () => {
    const alive = pool.filter((w) => w.alive).length;
    onProgress(0.7 * Math.min(1, doneEst / totalEst), { process: "meshing", state: "inProgress", workers: alive });
  };
  const finishedIfIdle = () => {
    if (!queue) return;
    if (queue.length === 0 && pool.every((w) => !w.alive || !w.task)) resolveAll();
    else if (pool.every((w) => !w.alive) && !pending) resolveAll(); // no meshers left: rest live
  };
  let pending = 0; // meshers being spawned / opened

  const feed = (w) => {
    // only meshers that finished opening (a task sent during the open
    // would run against a half-initialised web-ifc and be lost)
    if (!w.alive || !w.opened || w.task || !queue) return;
    const task = queue.shift();
    if (!task) { finishedIfIdle(); return; }
    w.task = task;
    task.t0 = now();
    task.w = w.k;
    w.ep.post({ type: "task", taskId: task.id, ids: task.ids, allGeoms: !!task.check, boxes: !!preview });
  };

  // spot check: the freshly meshed element must equal its cached mesh.
  // One mismatch -> the whole cache is dropped: every hit is meshed live.
  const checkResult = (id, m) => {
    const hit = hits.get(id);
    const el = m.elements.find((e) => e[0] === id);
    if (!hit || !el) return;
    const geoms = new Map(m.geoms.map(([gid, ch, v, ix]) => [gid + ":" + ch, { v, ix }]));
    cst.checked++;
    if (sameMesh(hit, { refs: el[1], geoms })) return;
    cst.checkFailed++;
    if (globalThis.__IFC_CACHE_DEBUG) globalThis.__IFC_CACHE_DEBUG({ id, hit, fresh: el[1], geoms });
    if (cst.bad) return;
    cst.bad = true;
    const rest = [...hits.keys()].filter((x) => !checkSet.has(x));
    const more = planTasks(rest, openings, par.chunkMs || 1500);
    let next = queue.length ? Math.max(...queue.map((t) => t.id)) + 1 : stats.tasks;
    more.forEach((t) => { t.id = next++; });
    queue.push(...more);
    totalEst += more.reduce((a, t) => a + t.est, 0);
    stats.tasks += more.length;
    pool.filter((x) => x.alive).forEach(feed);
  };

  const kill = (w, why) => {
    if (!w.alive) return;
    w.alive = false;
    try { w.ep.terminate(); } catch { /* gone */ }
    if (w.task) {
      const t = w.task;
      w.task = null;
      t.tries++;
      if (t.tries < 2) queue?.unshift(t); // retry once elsewhere, else live in assembly
    }
    if (why === "oom" && stats.failedAt == null) stats.failedAt = pool.filter((x) => x.opened).length;
    stopRamp = stopRamp || why === "oom";
    pool.filter((x) => x.alive).forEach(feed);
    finishedIfIdle();
  };

  const spawnMesher = (listIds) => new Promise((resolve) => {
    const k = spawned++;
    const w = { k, alive: true, opened: false, task: null, tasks: 0, ms: 0, elements: 0, ep: null };
    let ep;
    try { ep = par.spawn("ifc-mesh-" + k); } catch (e) { resolve({ w: null, error: String(e?.message || e) }); return; }
    w.ep = ep;
    pool.push(w);
    pending++;
    let settled = false;
    const settle = (v) => { if (!settled) { settled = true; pending--; resolve(v); } };
    ep.onError((msg) => {
      const oom = /memory|alloc|abort|RangeError/i.test(String(msg || ""));
      settle({ w: null, error: String(msg || "mesher crashed") });
      kill(w, oom || !w.opened ? "oom" : "crash");
    });
    ep.onMessage((m) => {
      if (m.type === "opened") {
        w.opened = true;
        w.heap = m.heapBytes || 0;
        stats.openMs.push(m.ms);
        settle({ w, ids: m.ids });
        feed(w);
      } else if (m.type === "spatial") {
        if (preview) preview.setSpatial(m.ids || [], m.groups || []);
      } else if (m.type === "meshes") {
        const task = w.task;
        w.task = null;
        w.tasks++;
        w.ms += m.ms;
        w.heap = Math.max(w.heap || 0, m.heapBytes || 0);
        footprint = Math.max(footprint, w.heap);
        for (const [gid, ch, v, ix] of m.geoms) {
          const k = gid + ":" + ch;
          if (!cache.geoms.has(k)) { cache.geoms.set(k, { v, ix }); cacheBytes += v.byteLength + ix.byteLength; }
        }
        for (const [id, refs, elMs, box] of m.elements) {
          cache.elements.set(id, refs);
          // expensive elements go to the pack whatever made them slow
          if (elMs >= (opts.cacheMinMs ?? CACHE_MIN_MS)) fresh.push([id, elMs]);
          if (preview && box) preview.add(id, box);
        }
        w.elements += m.elements.length;
        if (task && task.check) checkResult(task.ids[0], m);
        if (task) {
          const wall = Math.round(now() - task.t0);
          longest.push({ ms: wall, busy: m.ms, n: task.ids.length, est: Math.round(task.est), w: w.k, end: Math.round(now() - tMesh), check: !!task.check });
          longest.sort((a, b) => b.ms - a.ms);
          if (longest.length > 8) longest.length = 8;
          tl.lastTask = Math.round(now() - tMesh);
        }
        if (task) doneEst += task.est;
        report();
        feed(w);
        finishedIfIdle();
      } else if (m.type === "error") {
        if (m.taskId == null) { // open failed
          settle({ w: null, error: m.message });
          kill(w, "oom");
        } else {
          const oom = /memory|alloc|abort/i.test(m.message || "");
          if (oom) kill(w, "oom");
          else {
            // element-level web-ifc failure: leave it to the assembly
            const t = w.task;
            w.task = null;
            if (t) doneEst += t.est;
            feed(w);
            finishedIfIdle();
          }
        }
      }
    });
    // every mesher gets its own copy: the structured clone IS the copy
    // (a slice first made two)
    ep.post({ type: "open", bytes: wholeBuffer(bytes), wasmPath: opts.wasmPath, wasmAbsolute: opts.wasmAbsolute, webIfc: opts.webIfc || null, listIds, spatial: !!(listIds && preview) });
  });

  onProgress(0, { process: "meshing", state: "start", workers: 0 });
  const tMesh = now();
  const tl = {}; // timeline (ms from the start of meshing)
  const mark = (k) => { tl[k] = Math.round(now() - tMesh); };
  const firstP = spawnMesher(true);
  // The assembly needs this file parsed in THIS thread too. The first
  // mesher is parsing its copy right now and nothing can be planned
  // before it is done: parse ours in that idle window instead of inside
  // the assembly (ifc-convert.js installModelReuse).
  let pre = null;
  stats.preopen = { used: false, ms: 0, heapMB: 0, why: null };
  if (opts.preopen !== false) {
    try {
      pre = await preopenModel(bytes, { wasmPath: opts.wasmPath, wasmAbsolute: opts.wasmAbsolute, webIfc: opts.webIfc });
      stats.preopen.ms = pre.ms;
      stats.preopen.heapMB = Math.round(pre.heapBytes / MB);
    } catch (e) { stats.preopen.why = "failed: " + String(e?.message || e); pre = null; }
  } else stats.preopen.why = "off";
  const dropPre = (why) => { if (pre) { pre.dispose(); pre = null; stats.preopen.why = why; } };
  mark("preopened");
  const first = await firstP;
  mark("firstOpen");
  if (!first.w || !first.ids) {
    pool.forEach((w) => kill(w, "stop"));
    dropPre("mesher failed");
    if (preview) preview.dispose();
    return single("mesher failed: " + (first.error || "no ids"), { scanMs });
  }
  footprint = first.w.heap || bytes.byteLength * 6;
  const memGB = par.deviceMemoryGB || 4;
  stats.budgetMB = Math.round(memGB * 1024 * (par.fraction || 0.4));
  // the first mesher measured this file's footprint: size the pool once
  // and start the rest TOGETHER, right now: they parse (a few seconds)
  // while the keys below are built, so neither waits for the other.
  // A mesher that fails on memory is killed, its task requeued.
  // The pre-opened model counts against the budget; if it would cost a
  // mesher it is dropped (the assembly then parses, as before).
  const sizeArgs = { deviceMemoryGB: memGB, fraction: par.fraction, footprintBytes: footprint, cores: par.cores, hint: par.hint, forced };
  if (pre) {
    const without = poolSize(sizeArgs);
    const withPre = poolSize({ ...sizeArgs, reserveBytes: pre.heapBytes || footprint });
    if (withPre < without) dropPre("memory: would cost a mesher");
  }
  const ramp = (async () => {
    if (stopRamp) return;
    const target = poolSize({ ...sizeArgs, reserveBytes: pre ? (pre.heapBytes || footprint) : 0 });
    stats.target = target;
    const need = target - pool.filter((w) => w.alive).length;
    if (need > 0) await Promise.all(Array.from({ length: need }, () => spawnMesher(false)));
    mark("allOpen");
  })();
  let keyer = null;
  const keyMemo = new Map();
  const keyOfId = (id) => { if (!keyMemo.has(id)) keyMemo.set(id, keyer.keyOf(id)); return keyMemo.get(id); };
  if (wantKeys) {
    const tk = now();
    try { keyer = buildKeyer(bytes, { salt: keySalt(opts) }); }
    catch (e) { cst.error = "keys: " + String(e?.message || e); }
    cst.keysMs = Math.round(now() - tk);
    mark("keys");
  }
  // cache hits from the previous version's pack
  if (usePack && keyer) {
    try {
      const pack = decodePack(opts.meshPack);
      cst.packEntries = pack.entries.size;
      if (pack.salt !== keyer.salt) cst.error = "pack salt differs (library, settings or project units changed)";
      else {
        const tk = now();
        hits = findHits(keyer, first.ids, pack, keyOfId);
        cst.hits = hits.size;
        for (const h of hits.values()) cst.reusedMs += h.ms;
        checkSet = new Set(pickSpotChecks(hits, opts.spotRate ?? 0.03, opts.spotMin ?? 10));
        cst.checks = checkSet.size;
        cst.keysMs += Math.round(now() - tk);
      }
    } catch (e) { cst.error = "pack: " + String(e?.message || e); hits = new Map(); }
  }
  // cached elements show in the preview at once (they are never meshed)
  if (preview && hits.size) {
    for (const [id, h] of hits) {
      try { const b = boxOfCachedElement(h.refs, h.geoms); if (b) preview.add(id, b); } catch { /* preview only */ }
    }
  }
  const toMesh = hits.size ? first.ids.filter((id) => !hits.has(id)) : first.ids;
  queue = planTasks(toMesh, openings, par.chunkMs || 1500);
  // spot checks first: a bad cache is known before most of the meshing
  const checkTasks = [...checkSet].map((id) => ({ ids: [id], est: hits.get(id).ms, tries: 0, check: true }));
  queue = checkTasks.concat(queue);
  queue.forEach((t, i) => { t.id = i; });
  stats.tasks = queue.length;
  totalEst = queue.reduce((a, t) => a + t.est, 0) || 1;
  mark("planned");
  pool.forEach(feed);
  ramp.then(() => finishedIfIdle());

  await allDone;
  if (preview) { preview.flush(true); preview.dispose(); }
  stats.meshMs = Math.round(now() - tMesh);
  stats.timeline = tl;
  stats.longest = longest;
  stats.workers = pool.filter((w) => w.opened).length;
  stats.footprintMB = Math.round(footprint / MB);
  stats.cacheMB = Math.round(cacheBytes / MB);
  stats.perWorker = pool.filter((w) => w.opened).map((w) => ({ tasks: w.tasks, ms: w.ms, elements: w.elements, heapMB: Math.round((w.heap || 0) / MB) }));
  stats.leftForAssembly = queue.reduce((a, t) => a + t.ids.length, 0);
  pool.forEach((w) => { if (w.alive) { w.alive = false; try { w.ep.terminate(); } catch { /* gone */ } } });
  queue = [];

  // cached elements join the injected meshes (fresh results win)
  if (hits.size && !cst.bad) {
    for (const [id, h] of hits) {
      if (cache.elements.has(id)) continue;
      cache.elements.set(id, h.refs.map((r) => [r[0], r[1], r[2], r[3]]));
      for (const [gid, ch, v, ix] of h.geoms) { const k = gid + ":" + ch; if (!cache.geoms.has(k)) cache.geoms.set(k, { v, ix }); }
    }
  }
  // this version's pack: fresh expensive elements + reused hits
  let meshPack = null;
  if (opts.writePack && keyer) {
    try {
      const p = buildPack(keyer, keyer.salt, fresh, cache, cst.bad ? new Map() : hits, keyOfId, opts.cacheMinMs ?? CACHE_MIN_MS);
      if (p) {
        meshPack = encodePack(p);
        cst.written = p.entries.length;
        cst.writtenMB = +(meshPack.byteLength / MB).toFixed(1);
      }
    } catch (e) { cst.error = (cst.error ? cst.error + "; " : "") + "write: " + String(e?.message || e); }
  }
  keyer = null;
  keyMemo.clear();
  stats.cache = cst;

  // assembly: fragments importer with the meshes injected. The zlib
  // workers start now: their start-up overlaps the assembly.
  const tAsm = now();
  const zipN = par.zipWorkers || Math.max(1, Math.min(4, Math.floor((par.cores || 4) / 2)));
  let zipPool = null;
  if (opts.compress !== "native" && opts.compress !== "none" && zipN > 1) {
    try { zipPool = startZipPool(par.spawn, zipN); } catch { zipPool = null; }
  }
  stats.zip = { workers: 0, ms: 0 };
  const zip = zipPool ? async (raw) => {
    const z = await zipPool.deflate(raw);
    stats.zip = { workers: z.workers, ms: z.ms };
    return z.frag;
  } : null;
  stats.preopen.used = !!pre;
  const inj = installMeshInjection(cache);
  let res;
  try {
    res = await convertIfcToFrag(bytes, {
      ...opts,
      prepared,
      injected: true,
      preopened: pre,
      zip,
      onProgress: (p, info) => onProgress(0.7 + 0.3 * (+p || 0), info),
    });
  } finally {
    inj.uninstall();
    if (zipPool) zipPool.close();
    pre = null; // disposed by the reuse hook (convertIfcToFrag)
  }
  stats.assemblyMs = Math.round(now() - tAsm);
  stats.injected = inj.stats.injected;
  stats.live = inj.stats.live;
  cache.elements.clear();
  cache.geoms.clear();
  res.timings = { ...res.timings, mesh: stats.meshMs, total: Math.round(now() - t0) };
  res.parallel = stats;
  res.meshPack = meshPack;
  res.cache = cst;
  return res;
}
