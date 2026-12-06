// ============================================================
// js/webifc/ifc-zip.js - parallel zlib for .frag files
// ------------------------------------------------------------
// fragments' loader inflates the .frag with pako (zlib format). pako's
// deflate is single-threaded and slow on flatbuffers (~9 MB/s), so a
// 60 MB raw frag costs ~7 s on one core.
//
// Here the raw bytes are cut into fixed 2 MB pieces. Each piece is raw
// deflate (level 6) primed with the previous 32 KB as dictionary, ended
// by a sync flush (the last one by a finish). Pieces concatenate into ONE
// ordinary zlib stream: header 78 9C + pieces + adler32 of everything.
// Any inflater reads it (pako, zlib, DecompressionStream).
//
// Output depends only on the bytes and the piece size, never on who
// compressed which piece: one thread or eight, the file is identical.
// Size: within 0.1% of pako.deflate (measured smaller on samples).
//
// Pure: no DOM, no workers here. The caller hands pieces to workers
// (ifc-convert.worker.js role "ifc-zip-*") or runs them in-thread.
// ============================================================

import pako from "pako";

export const ZIP_PIECE = 2 * 1024 * 1024;
const WINDOW = 32768;
const LEVEL = 6;
const BASE = 65521;
const STALL_MS = 15000;

/** adler32 of bytes (zlib's checksum). */
export function adler32(u8, start = 1) {
  let s1 = start & 0xffff;
  let s2 = (start >>> 16) & 0xffff;
  const n = u8.length;
  let i = 0;
  while (i < n) {
    const end = Math.min(n, i + 5552); // no overflow before the modulo
    for (; i < end; i++) {
      s1 += u8[i];
      s2 += s1;
    }
    s1 %= BASE;
    s2 %= BASE;
  }
  return ((s2 << 16) | s1) >>> 0;
}

/** adler32 of A+B from adler(A), adler(B) and B's length (zlib's adler32_combine). */
export function adler32Combine(a1, a2, len2) {
  const rem = len2 % BASE;
  let sum1 = a1 & 0xffff;
  let sum2 = (rem * sum1) % BASE;
  sum1 += (a2 & 0xffff) + BASE - 1;
  sum2 += ((a1 >>> 16) & 0xffff) + ((a2 >>> 16) & 0xffff) + BASE - rem;
  if (sum1 >= BASE) sum1 -= BASE;
  if (sum1 >= BASE) sum1 -= BASE;
  if (sum2 >= BASE << 1) sum2 -= BASE << 1;
  if (sum2 >= BASE) sum2 -= BASE;
  return ((sum2 << 16) | sum1) >>> 0;
}

/**
 * One piece: raw deflate primed with `dict` (the 32 KB before it).
 * Returns { out: Uint8Array, adler } (adler32 of the piece alone).
 */
export function deflatePiece(piece, dict, last) {
  const d = new pako.Deflate({
    raw: true, level: LEVEL, chunkSize: 1 << 20,
    ...(dict && dict.length ? { dictionary: dict } : {}),
  });
  const chunks = [];
  let n = 0;
  d.onData = (c) => { chunks.push(c); n += c.length; };
  d.push(piece, last ? 4 /* Z_FINISH */ : 2 /* Z_SYNC_FLUSH */);
  if (d.err) throw new Error("deflate: " + (d.msg || d.err));
  const out = chunks.length === 1 ? chunks[0] : new Uint8Array(n);
  if (chunks.length !== 1) {
    let o = 0;
    for (const c of chunks) { out.set(c, o); o += c.length; }
  }
  return { out, adler: adler32(piece) };
}

/** Work units for raw: [{ i, start, end, last }]. */
export function zipPlan(len, pieceBytes = ZIP_PIECE) {
  const plan = [];
  for (let s = 0, i = 0; s < len || i === 0; s += pieceBytes, i++) {
    plan.push({ i, start: s, end: Math.min(len, s + pieceBytes), last: s + pieceBytes >= len });
    if (len === 0) break;
  }
  return plan;
}

/** Piece i's input: { piece, dict } (views into raw). */
export function zipInput(raw, p) {
  return { piece: raw.subarray(p.start, p.end), dict: raw.subarray(Math.max(0, p.start - WINDOW), p.start) };
}

/** zlib stream from the compressed pieces (in order) + their adlers. */
export function zipJoin(parts, plan) {
  let n = 2 + 4;
  for (const p of parts) n += p.out.length;
  const out = new Uint8Array(n);
  out[0] = 0x78;
  out[1] = 0x9c;
  let o = 2;
  let ad = 1;
  for (let k = 0; k < parts.length; k++) {
    out.set(parts[k].out, o);
    o += parts[k].out.length;
    ad = adler32Combine(ad, parts[k].adler, plan[k].end - plan[k].start);
  }
  new DataView(out.buffer).setUint32(o, ad >>> 0, false);
  return out;
}

/** Whole frag in this thread (same bytes as the parallel path). */
export function deflateFrag(raw) {
  const plan = zipPlan(raw.length);
  const parts = plan.map((p) => {
    const { piece, dict } = zipInput(raw, p);
    return deflatePiece(piece, dict, p.last);
  });
  return zipJoin(parts, plan);
}

/**
 * Pool of compressor endpoints. spawn(name) -> { post, onMessage, onError, terminate }
 * (same factory as the meshers). Workers start at once, so their start-up
 * overlaps whatever the caller does before deflate().
 *   in  { type:"zip", i, piece:ArrayBuffer, dict:ArrayBuffer, last }
 *   out { type:"zipped", i, out:ArrayBuffer, adler } | { type:"error", i, message }
 * Any failure: the remaining pieces run in-thread (same bytes).
 */
export function startZipPool(spawn, count) {
  const ws = [];
  for (let k = 0; k < count; k++) {
    try {
      const ep = spawn("ifc-zip-" + k);
      ws.push({ ep, alive: true, busy: null });
    } catch { /* fewer workers */ }
  }
  let job = null;
  const failAll = (why) => {
    ws.forEach((w) => { w.alive = false; try { w.ep.terminate(); } catch { /* gone */ } });
    if (job) job.fallback(why);
  };
  ws.forEach((w) => {
    w.ep.onMessage((m) => { if (job) job.onMsg(w, m); });
    w.ep.onError((msg) => { w.alive = false; if (job) job.onDead(w, msg); });
  });
  return {
    size: () => ws.filter((w) => w.alive).length,
    /** -> Promise<{ frag: Uint8Array, workers, ms }> */
    deflate(raw) {
      const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
      const plan = zipPlan(raw.length);
      const parts = new Array(plan.length);
      const queue = plan.slice();
      let done = 0;
      let used = 0;
      return new Promise((resolve, reject) => {
        // watchdog: a piece takes well under a second; no answer for
        // STALL_MS -> the rest runs in-thread (same bytes)
        let stall = null;
        let settled = false;
        const arm = () => {
          if (stall) clearTimeout(stall);
          stall = setTimeout(() => { if (!settled) { ws.forEach((w) => { w.alive = false; }); local(); } }, STALL_MS);
        };
        const finish = () => {
          if (settled) return;
          settled = true;
          if (stall) clearTimeout(stall);
          job = null;
          try {
            const frag = zipJoin(parts, plan);
            const t1 = typeof performance !== "undefined" ? performance.now() : Date.now();
            resolve({ frag, workers: used, ms: Math.round(t1 - t0) });
          } catch (e) { reject(e); }
        };
        const local = () => {
          if (settled) return;
          // in-thread for whatever is left (workers gone / failed)
          for (let k = 0; k < plan.length; k++) {
            if (parts[k]) continue;
            const { piece, dict } = zipInput(raw, plan[k]);
            parts[k] = deflatePiece(piece, dict, plan[k].last);
          }
          finish();
        };
        const feed = (w) => {
          if (!w.alive || w.busy) return;
          const p = queue.shift();
          if (!p) return;
          w.busy = p;
          const { piece, dict } = zipInput(raw, p);
          const pb = piece.slice().buffer;
          const db = dict.slice().buffer;
          w.ep.post({ type: "zip", i: p.i, piece: pb, dict: db, last: p.last }, [pb, db]);
        };
        job = {
          onMsg(w, m) {
            if (settled) return;
            arm();
            if (m.type === "zipped" && w.busy && m.i === w.busy.i) {
              parts[m.i] = { out: new Uint8Array(m.out), adler: m.adler >>> 0 };
              w.busy = null;
              done++;
              if (done === plan.length) { finish(); return; }
              feed(w);
            } else if (m.type === "error") {
              w.alive = false;
              if (w.busy) { queue.unshift(w.busy); w.busy = null; }
              if (!ws.some((x) => x.alive)) local();
              else ws.forEach(feed);
            }
          },
          onDead(w) {
            if (settled) return;
            if (w.busy) { queue.unshift(w.busy); w.busy = null; }
            if (!ws.some((x) => x.alive)) local();
            else ws.forEach(feed);
          },
          fallback() { if (!settled) local(); },
        };
        const alive = ws.filter((w) => w.alive);
        if (!alive.length || plan.length < 2) { local(); return; }
        used = Math.min(alive.length, plan.length);
        arm();
        alive.forEach(feed);
      });
    },
    close() { failAll(); job = null; },
  };
}

/** Compressor role message loop (worker side). */
export function zipWorkerMain(port) {
  // warm the JIT while the coordinator is still assembling (the worker
  // starts with the assembly): the first real piece then runs at full
  // speed instead of ~2x slower. Output is thrown away.
  setTimeout(() => {
    try {
      const n = 512 * 1024;
      const w = new Uint8Array(n);
      let x = 12345;
      for (let i = 0; i < n; i++) {
        x = (Math.imul(x, 1103515245) + 12345) >>> 0;
        w[i] = (i & 63) < 40 ? (i * 7) & 0xff : x >>> 24; // runs + noise, like a flatbuffer
      }
      deflatePiece(w.subarray(32768), w.subarray(0, 32768), false);
      deflatePiece(w.subarray(32768), w.subarray(0, 32768), true);
    } catch { /* warm-up only */ }
  }, 0);
  port.onMessage((m) => {
    if (m.type !== "zip") return;
    try {
      const r = deflatePiece(new Uint8Array(m.piece), new Uint8Array(m.dict), !!m.last);
      const buf = r.out.byteOffset === 0 && r.out.byteLength === r.out.buffer.byteLength ? r.out.buffer : r.out.slice().buffer;
      port.post({ type: "zipped", i: m.i, out: buf, adler: r.adler }, [buf]);
    } catch (err) {
      port.post({ type: "error", i: m.i, message: String(err?.message || err) });
    }
  });
}
