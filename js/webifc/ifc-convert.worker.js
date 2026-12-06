// ============================================================
// js/webifc/ifc-convert.worker.js - IFC -> .frag in a Web Worker
// ------------------------------------------------------------
// Message wrapper around ifc-convert.js + ifc-parallel.js (same pipeline
// as the viewer). Built into ONE self-contained file for the static
// Project Hub by vite.hubconvert.config.js -> js/hub/hub-convert-worker.js;
// the viewer bundles it through Vite; under "npm run dev" both load this
// source directly. One worker per conversion: the caller terminates it
// afterwards, so web-ifc's WASM heap is always released (cancel = terminate).
//
// Three roles, one file (so there is nothing extra to deploy):
//   converter  (default)           the coordinator: prepares the bytes,
//                                  runs meshers, assembles the frag
//   mesher     (self.name "ifc-mesh-*") spawned by the converter with
//                                  new Worker(self.location.href): meshes
//                                  its share of the elements (ifc-parallel.js)
//   zipper     (self.name "ifc-zip-*") deflates 2 MB pieces of the frag
//                                  (ifc-zip.js); no web-ifc, no WASM
//
// converter protocol
// in : { type:"convert", id, bytes:ArrayBuffer, offset:{x,y,z}|null, wasmPath,
//        parallel?: "auto" | false | number, budgetFraction?, poolHint?,
//        compress?:"pako"|"native", webIfc?:{overrides}, importer?:{overrides},
//        profile?:true, keys?:true (bench: element keys snapshot), stripVoids?:true (bench),
//        modelId?:string, hash?:true,
//        meshPack?:ArrayBuffer (previous version's element mesh cache), writePack?:true,
//        spotRate?, spotMin?, returnBytes?:true, preview?:true,
//        keep?:false }
//      returnBytes: the prepared (schema-fixed, rebased) IFC bytes come back
//      in done.bytes (transferred: no copy either way)
//      preview: storey boxes while meshing (parallel path only)
//      keep:false (benchmark) -> the frag is measured, not sent back
// out: { type:"ready", version, build, env, variants }
//      { type:"progress", id, p, phase }
//      { type:"preview", id, boxes:[[group, minX, minY, minZ, maxX, maxY, maxZ], ...] }
//      { type:"done", id, frag:ArrayBuffer|null, fragBytes, rawBytes, timings,
//        profile, parallel, fragHash, meshPack:ArrayBuffer|null, cache, offset, derived, patched, schema,
//        normalizedFrom, version }
//      { type:"error", id, message }
// ============================================================

import { FRAG_FORMAT_VERSION, IFC_CONVERT_BUILD, CONVERT_VARIANTS } from "./ifc-convert.js";
import { convertIfcParallel, meshWorkerMain, IFC_PARALLEL_BUILD } from "./ifc-parallel.js";
import { zipWorkerMain } from "./ifc-zip.js";

const isMesher = String(self.name || "").startsWith("ifc-mesh");
const isZipper = String(self.name || "").startsWith("ifc-zip");

if (isZipper) {
  zipWorkerMain({
    post: (m, transfer) => self.postMessage(m, transfer || []),
    onMessage: (fn) => { self.onmessage = (ev) => fn(ev.data || {}); },
  });
} else if (isMesher) {
  meshWorkerMain({
    post: (m, transfer) => self.postMessage(m, transfer || []),
    onMessage: (fn) => { self.onmessage = (ev) => fn(ev.data || {}); },
  });
} else {
  const quietLog = { info() { }, warn: (...a) => console.warn(...a) };

  // browser endpoint for a mesher / zipper: a copy of THIS worker script
  const spawnMesher = (name) => {
    const w = new Worker(self.location.href, { type: "module", name });
    return {
      post: (m, t) => w.postMessage(m, t || []),
      onMessage: (fn) => w.addEventListener("message", (ev) => fn(ev.data || {})),
      onError: (fn) => {
        w.addEventListener("error", (ev) => { ev.preventDefault?.(); fn(ev?.message || "mesher crashed"); });
        w.addEventListener("messageerror", () => fn("mesher message error"));
      },
      terminate: () => w.terminate(),
    };
  };
  const canNest = typeof Worker === "function";

  const phaseLabel = (info) => {
    if (!info) return "";
    if (info.process === "meshing") return info.workers ? `meshing ×${info.workers}` : "meshing";
    return info.process || "";
  };

  self.onmessage = async (ev) => {
    const msg = ev.data || {};
    if (msg.type !== "convert") return;
    const { id } = msg;
    try {
      let last = -1;
      let lastPhase = "";
      const r = await convertIfcParallel(new Uint8Array(msg.bytes), {
        wasmPath: msg.wasmPath,
        offset: msg.offset || null,
        log: quietLog,
        compress: msg.compress || "pako",
        webIfc: msg.webIfc || null,
        importer: msg.importer || null,
        profile: !!msg.profile,
        keys: !!msg.keys,
        stripVoids: !!msg.stripVoids,
        meshPack: msg.meshPack ? new Uint8Array(msg.meshPack) : null,
        writePack: !!msg.writePack,
        spotRate: msg.spotRate ?? 0.03,
        spotMin: msg.spotMin ?? 10,
        cacheMinMs: msg.cacheMinMs ?? undefined, // tests / tuning
        preopen: msg.preopen, // false: bench / diagnostics
        modelId: msg.modelId || null,
        onPreview: msg.preview ? (boxes) => self.postMessage({ type: "preview", id, boxes }) : null,
        onProgress: (p, info) => {
          const pct = Math.round((+p || 0) * 100);
          const phase = phaseLabel(info);
          if (pct === last && phase === lastPhase) return;
          last = pct;
          lastPhase = phase;
          self.postMessage({ type: "progress", id, p: +p || 0, phase });
        },
      }, {
        mode: canNest ? (msg.parallel ?? false) : false,
        spawn: canNest ? spawnMesher : null,
        fraction: msg.budgetFraction || 0.4,
        chunkMs: msg.chunkMs || 0, // light batch size (tests/tuning); 0 = default
        hint: msg.poolHint || 0,
        zipWorkers: msg.zipWorkers || 0, // tests; 0 = half the threads, max 4
        deviceMemoryGB: self.navigator?.deviceMemory || 0,
        cores: self.navigator?.hardwareConcurrency || 4,
      });
      let fragHash = null;
      if (msg.hash && self.crypto?.subtle) {
        const d = new Uint8Array(await self.crypto.subtle.digest("SHA-256", r.frag));
        fragHash = [...d.slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
      }
      const pack = r.meshPack ? (r.meshPack.byteOffset === 0 && r.meshPack.byteLength === r.meshPack.buffer.byteLength ? r.meshPack.buffer : r.meshPack.slice().buffer) : null;
      const keep = msg.keep !== false;
      // the caller's own bytes, patched in place, handed back (grids)
      const back = msg.returnBytes && msg.bytes && msg.bytes.byteLength ? msg.bytes : null;
      const out = !keep ? null
        : r.frag.byteOffset === 0 && r.frag.byteLength === r.frag.buffer.byteLength
          ? r.frag.buffer
          : r.frag.slice().buffer;
      self.postMessage({
        type: "done", id, frag: out,
        fragBytes: r.frag.byteLength, rawBytes: r.rawBytes, timings: r.timings, profile: r.profile,
        parallel: r.parallel || null, fragHash, keys: r.keys || null,
        cache: r.cache || null, meshPack: pack, reuse: r.reuse || null,
        offset: r.offset, derived: r.derived, patched: r.patched,
        schema: r.schema, normalizedFrom: r.normalizedFrom, version: r.formatVersion,
        bytes: back,
      }, [out, pack, back].filter(Boolean));
    } catch (err) {
      self.postMessage({ type: "error", id, message: String(err?.message || err) });
    }
  };

  self.postMessage({
    type: "ready", version: FRAG_FORMAT_VERSION, build: IFC_CONVERT_BUILD, parallelBuild: IFC_PARALLEL_BUILD,
    variants: CONVERT_VARIANTS,
    env: {
      crossOriginIsolated: !!self.crossOriginIsolated,
      cores: self.navigator?.hardwareConcurrency || null,
      memoryGB: self.navigator?.deviceMemory || null,
      nestedWorkers: canNest,
    },
  });
}
