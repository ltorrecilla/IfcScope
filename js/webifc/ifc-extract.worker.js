// ============================================================
// js/webifc/ifc-extract.worker.js - IFC subset extraction in a Web Worker
// ------------------------------------------------------------
// Thin message wrapper around ifc-extract-core.js. One worker per export;
// the caller terminates it afterwards (cancel = terminate).
//
// in : { type:"extract", id, bytes:ArrayBuffer, ids:number[], opts }
// out: { type:"ready", build }
//      { type:"progress", id, p, phase }
//      { type:"done", id, ifc:ArrayBuffer, stats }
//      { type:"error", id, message }
// ============================================================

import { extractIfcSubset, IFC_EXTRACT_BUILD } from "./ifc-extract-core.js";

self.onmessage = (ev) => {
  const msg = ev.data || {};
  if (msg.type !== "extract") return;
  const { id } = msg;
  try {
    const r = extractIfcSubset(new Uint8Array(msg.bytes), msg.ids || [], msg.opts || {}, {
      onProgress: (p, phase) => self.postMessage({ type: "progress", id, p, phase }),
    });
    const buf = r.bytes.byteOffset === 0 && r.bytes.byteLength === r.bytes.buffer.byteLength
      ? r.bytes.buffer
      : r.bytes.slice().buffer;
    self.postMessage({ type: "done", id, ifc: buf, stats: r.stats }, [buf]);
  } catch (err) {
    self.postMessage({ type: "error", id, message: String(err?.message || err) });
  }
};

self.postMessage({ type: "ready", build: IFC_EXTRACT_BUILD });
