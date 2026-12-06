// ============================================================
// js/webifc/ifc-meshcache.js - element mesh cache (pack) for IFC -> .frag
// ------------------------------------------------------------
// Expensive elements (walls with many openings) keep their web-ifc meshes
// in ONE pack per model version. Converting the next version of the same
// model reuses every element whose key (ifc-keys.js) is unchanged: it is
// injected like a parallel-meshed element (ifc-parallel.js), so the frag
// is the same as a full conversion.
//
// Pack = deflate( u32 headerBytes | header JSON | pad to 4 | Float32 blob | Uint32 blob )
//   header: { v, salt, entries: [{ key, ms, refs: [[gh, t16, c4, ch]] }],
//             geoms: [{ g: "gh:ch", vo, vl, io, il }] }
//   gh = structural hash of the geometry item (id-independent); remapped to
//   the new file's id through the element's forward closure (see findHits).
//   ch = content hash of the buffers: one geometry item can carry different
//   buffers per element (openings cut into a shared / mapped item).
// Pure: no DOM, no folder access (callers read / write the bytes).
// ============================================================

import pako from "pako";

export const MESH_PACK_VERSION = 2;
export const CACHE_MIN_MS = 20; // elements meshing slower than this are stored

/* ---------------- encode / decode ---------------- */
export function encodePack({ salt, entries, geoms }) {
  let vTotal = 0;
  let iTotal = 0;
  const gl = [];
  for (const [g0, g] of geoms) {
    gl.push({ g: g0, vo: vTotal, vl: g.v.length, io: iTotal, il: g.ix.length });
    vTotal += g.v.length;
    iTotal += g.ix.length;
  }
  const header = new TextEncoder().encode(JSON.stringify({ v: MESH_PACK_VERSION, salt, entries, geoms: gl }));
  const pad = (4 - ((4 + header.length) % 4)) % 4;
  const off = 4 + header.length + pad;
  const out = new Uint8Array(off + vTotal * 4 + iTotal * 4);
  new DataView(out.buffer).setUint32(0, header.length, true);
  out.set(header, 4);
  const V = new Float32Array(out.buffer, off, vTotal);
  const I = new Uint32Array(out.buffer, off + vTotal * 4, iTotal);
  let k = 0;
  for (const [, g] of geoms) {
    V.set(g.v, gl[k].vo);
    I.set(g.ix, gl[k].io);
    k++;
  }
  return pako.deflate(out, { level: 6 });
}

export function decodePack(bytes) {
  const raw = pako.inflate(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
  const hl = new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getUint32(0, true);
  const header = JSON.parse(new TextDecoder().decode(raw.subarray(4, 4 + hl)));
  if (header.v !== MESH_PACK_VERSION) throw new Error("mesh pack version " + header.v);
  const pad = (4 - ((4 + hl) % 4)) % 4;
  const off = raw.byteOffset + 4 + hl + pad;
  const vTotal = header.geoms.reduce((a, g) => a + g.vl, 0);
  const iTotal = header.geoms.reduce((a, g) => a + g.il, 0);
  const V = new Float32Array(raw.buffer, off, vTotal);
  const I = new Uint32Array(raw.buffer, off + vTotal * 4, iTotal);
  const geoms = new Map();
  for (const g of header.geoms) geoms.set(g.g, { v: V.subarray(g.vo, g.vo + g.vl), ix: I.subarray(g.io, g.io + g.il) });
  const entries = new Map();
  for (const e of header.entries) entries.set(e.key, e);
  return { salt: header.salt, entries, geoms };
}

/* ---------------- lookup ---------------- */
/**
 * Cache hits among `ids` (new file). A hit needs: a key, an entry with
 * that key, and every geometry of the entry found (by structural hash)
 * inside the element's forward closure. Anything missing -> no hit.
 * Returns Map id -> { key, ms, refs: [[gid, t, c, ch]], geoms: [[gid, ch, v, ix]] }.
 * Several closure entities can share one structural hash (identical
 * content, e.g. two equal profiles): they are told apart by their
 * position in the closure walk, which is id-independent.
 */
export function findHits(keyer, ids, pack, keyOfId) {
  const hits = new Map();
  if (!pack || !pack.entries.size) return hits;
  for (const id of ids) {
    const key = keyOfId ? keyOfId(id) : keyer.keyOf(id);
    if (!key) continue;
    const e = pack.entries.get(key);
    if (!e) continue;
    const byHash = closureIndex(keyer, id);
    const refs = [];
    const geoms = [];
    let ok = true;
    for (const [gh, t, c, ch] of e.refs) {
      const gid = byHash.get(gh);
      const g = pack.geoms.get(gh + ":" + ch);
      if (!gid || !g) { ok = false; break; }
      refs.push([gid, t, c, ch]);
      geoms.push([gid, ch, g.v, g.ix]);
    }
    if (ok && refs.length) hits.set(id, { key, ms: e.ms, refs, geoms });
  }
  return hits;
}

/* "structural hash#n" -> id inside an element's closure, in walk order.
 * The n-th entity with a given hash is the same entity in every export
 * of the same structure (argument order does not depend on ids). */
function closureIndex(keyer, id) {
  const seen = new Map();
  const out = new Map();
  for (const x of keyer.closureIds(id)) {
    const h = keyer.hashOf(x);
    if (!h) continue;
    const n = seen.get(h) || 0;
    seen.set(h, n + 1);
    out.set(n ? h + "#" + n : h, x);
  }
  return out;
}
function closureKeyOf(keyer, id) {
  const idx = closureIndex(keyer, id);
  const back = new Map();
  for (const [k, x] of idx) back.set(x, k);
  return back;
}

/**
 * New pack from this conversion: freshly meshed expensive elements
 * (measured ms >= CACHE_MIN_MS) + reused hits (carried with their ms).
 *   fresh: [[id, ms]]; cache: coordinator mesh cache (id -> refs, gid -> {v, ix})
 */
export function buildPack(keyer, salt, fresh, cache, hits, keyOfId, minMs = CACHE_MIN_MS) {
  const entries = [];
  const geoms = new Map();
  const add = (key, ms, refs, geomOf, id) => {
    const out = [];
    const where = closureKeyOf(keyer, id);
    for (const [gid, t, c, ch] of refs) {
      const gh = where.get(gid); // "hash" or "hash#n" in this element's closure
      const g = geomOf(gid, ch);
      if (!gh || !g) return;
      out.push([gh, Array.from(t), Array.from(c), ch]);
      if (!geoms.has(gh + ":" + ch)) geoms.set(gh + ":" + ch, g);
    }
    if (out.length) entries.push({ key, ms: Math.round(ms), refs: out });
  };
  const seen = new Set();
  for (const [id, ms] of fresh) {
    if (ms < minMs || hits.has(id)) continue;
    const key = keyOfId ? keyOfId(id) : keyer.keyOf(id);
    const refs = cache.elements.get(id);
    if (!key || !refs || seen.has(key)) continue;
    seen.add(key);
    add(key, ms, refs, (gid, ch) => cache.geoms.get(gid + ":" + ch), id);
  }
  for (const [id, h] of hits) {
    if (seen.has(h.key)) continue;
    seen.add(h.key);
    const gm = new Map(h.geoms.map(([gid, ch, v, ix]) => [gid + ":" + ch, { v, ix }]));
    add(h.key, h.ms, h.refs, (gid, ch) => gm.get(gid + ":" + ch), id);
  }
  return entries.length ? { entries, geoms, salt } : null;
}

/* ---------------- spot check ---------------- */
const eqArr = (a, b) => {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
};
/**
 * Cached vs freshly meshed element: same geometry ids, transforms,
 * colours, and byte-identical buffers for every geometry the mesher sent.
 * `fresh`: { refs: [[gid, t, c]], geoms: Map gid -> {v, ix} }
 */
export function sameMesh(hit, fresh) {
  if (!fresh || !fresh.refs || fresh.refs.length !== hit.refs.length) return false;
  let compared = 0;
  for (let i = 0; i < hit.refs.length; i++) {
    const [gid, t, c, ch] = hit.refs[i];
    const [fgid, ft, fc, fch] = fresh.refs[i];
    if (gid !== fgid || ch !== fch || !eqArr(t, ft) || !eqArr(c, fc)) return false;
    const g = fresh.geoms.get(fgid + ":" + fch);
    if (!g) return false; // spot-check tasks always carry every buffer
    const h = hit.geoms[i];
    if (!eqArr(h[2], g.v) || !eqArr(h[3], g.ix)) return false;
    compared++;
  }
  return compared > 0;
}

/**
 * Elements to re-mesh live as a spot check: rate of the hits (min
 * `min`), picked at random among the 2n CHEAPEST hits so the check
 * costs little: a key bug is systematic and shows on cheap elements too.
 * (120 MB model: checks from the cheaper half cost ~13 s of meshing on
 * one mesher; the cheapest 2n cost well under a second.)
 */
export function pickSpotChecks(hits, rate = 0.03, min = 10, rand = Math.random) {
  const list = [...hits.entries()].sort((a, b) => a[1].ms - b[1].ms);
  const n = Math.min(list.length, Math.max(min, Math.ceil(list.length * rate)));
  const pool = list.slice(0, Math.min(list.length, 2 * n));
  const out = [];
  while (out.length < n && pool.length) out.push(pool.splice(Math.floor(rand() * pool.length), 1)[0][0]);
  return out;
}
