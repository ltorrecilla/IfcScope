// ============================================================
// exp-worker.js — 3D export encode worker (module worker)
// ============================================================
// One message = one task = one or more groups → one chunk per group.
// The pool in exp-pool.js packs and splits groups; the main thread
// assembles (exp-writers.assemble).
//
// in:  { id, format, groups: [{ name, objName?, vBase?, omitHeader?, meshes }], opts }
// out: { id, type: "progress", tris }            heartbeat (start + every ~50k tris / 250 ms)
//      { id, type: "done", chunks, ms, tris }    chunk buffers transferred
//      { id, type: "error", error }
// Meshes arrive as copies (structured clone): if this worker dies, the
// pool still has them and can retry.
// ============================================================

import { encodeGroupChunk, chunkTransferables } from "./exp-writers.js";

const BEAT_TRIS = 50_000;
const BEAT_MS = 250;

self.onmessage = (e) => {
  const { id, format, groups, opts } = e.data || {};
  try {
    const t0 = performance.now();
    self.postMessage({ id, type: "progress", tris: 0 });
    let tris = 0, beatTris = 0, beatAt = t0;
    const chunks = [];
    for (const g of groups || []) {
      chunks.push(encodeGroupChunk(format, g, opts));
      for (const m of g.meshes || []) tris += m.indices.length / 3;
      const now = performance.now();
      if (tris - beatTris >= BEAT_TRIS || now - beatAt >= BEAT_MS) {
        self.postMessage({ id, type: "progress", tris });
        beatTris = tris; beatAt = now;
      }
    }
    const transfer = new Set();
    for (const c of chunks) for (const b of chunkTransferables(c)) transfer.add(b);
    self.postMessage({ id, type: "done", chunks, ms: Math.round(performance.now() - t0), tris }, [...transfer]);
  } catch (err) {
    self.postMessage({ id, type: "error", error: err?.message || String(err) });
  }
};
