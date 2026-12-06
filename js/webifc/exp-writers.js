// ============================================================
// exp-writers.js — pure encoders: STL (binary), OBJ + MTL, GLB
// ============================================================
// No DOM, no THREE. Typed arrays in, Uint8Array out. Safe in a worker.
//
// Two layers:
//   chunk layer    — encodeGroupChunk(format, group, opts) → chunk
//                    (runs per group, parallelisable across workers)
//   assemble layer — assemble(format, chunks, opts) → files
//                    (memcpy + headers, main thread)
// writeSTL / writeOBJ / writeGLB wrap both for single-thread use + tests.
//
// Input shape:
//   groups: [{ name: string, meshes: Mesh[] }]
//   Mesh:   { localId, positions: Float32Array, indices: Uint32Array,
//             parts: [{ start, count, color: [r,g,b,a]|null }] }
//   (parts index ranges are in INDEX units: start = first index, count = tris)
//
// opts:
//   axes:   "y-up" (scene, default) | "z-up"  → (x,y,z) → (x,-z,y)
//   units:  "m" (default) | "mm"              → ×1000
//   colors: true (default) | false
//   defaultColor: [r,g,b,a] for uncoloured parts (default mid grey)
//
// Colours arrive as sRGB 0..1. OBJ Kd stays sRGB. GLB baseColorFactor is
// converted to linear as the spec requires.
// ============================================================

export const EXP_WRITERS_BUILD = 5;

const DEFAULT_COLOR = [0.6, 0.6, 0.6, 1];
const enc = new TextEncoder();

// ─── shared helpers ─────────────────────────────────────────────────────────
// Writes the transformed vertex straight into out[o..o+2]. No allocation.
function makeWriter(opts = {}) {
  const s = opts.units === "mm" ? 1000 : 1;
  if (opts.axes === "z-up") return (out, o, x, y, z) => { out[o] = x * s; out[o + 1] = -z * s; out[o + 2] = y * s; };
  return (out, o, x, y, z) => { out[o] = x * s; out[o + 1] = y * s; out[o + 2] = z * s; };
}
function colorKey(c) {
  const q = (v) => Math.round(Math.min(1, Math.max(0, v)) * 255);
  return `${q(c[0])}_${q(c[1])}_${q(c[2])}_${q(c[3] ?? 1)}`;
}
function partColor(p, opts) {
  if (opts.colors === false) return null;
  return p.color || opts.defaultColor || DEFAULT_COLOR;
}
function partsOf(m) {
  return m.parts?.length ? m.parts : [{ start: 0, count: m.indices.length / 3, color: null }];
}
function srgb2lin(v) {
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}
function concatBytes(chunks) {
  let len = 0;
  for (const c of chunks) len += c.byteLength;
  const out = new Uint8Array(len);
  let o = 0;
  for (const c of chunks) { out.set(c instanceof Uint8Array ? c : new Uint8Array(c.buffer, c.byteOffset, c.byteLength), o); o += c.byteLength; }
  return out;
}
export function safeName(s, fallback = "group") {
  const n = String(s ?? "").replace(/[^\w.\-]+/g, "_").replace(/^_+|_+$/g, "");
  return n || fallback;
}
// OBJ needs unique object names + running vertex base per group: main
// thread precomputes both so chunks are independent.
export function prepareGroups(groups) {
  const seen = new Map();
  let vBase = 1;
  return groups.map((g) => {
    let name = safeName(g.name);
    const k = seen.get(name) || 0;
    seen.set(name, k + 1);
    if (k) name = `${name}_${k + 1}`;
    let vc = 0;
    for (const m of g.meshes) vc += m.positions.length / 3;
    const out = { ...g, objName: name, vBase };
    vBase += vc;
    return out;
  });
}

// ═══ STL ════════════════════════════════════════════════════════════════════
// chunk: raw 50-byte triangle records for one group
export function stlChunk(group, opts = {}) {
  const w = makeWriter(opts);
  let n = 0;
  for (const m of group.meshes) n += m.indices.length / 3;
  const buf = new ArrayBuffer(n * 50);
  const dv = new DataView(buf);
  const a = new Float32Array(3), b = new Float32Array(3), c = new Float32Array(3);
  let o = 0;
  for (const m of group.meshes) {
    const P = m.positions, I = m.indices;
    for (let t = 0; t + 2 < I.length; t += 3) {
      const ia = I[t] * 3, ib = I[t + 1] * 3, ic = I[t + 2] * 3;
      w(a, 0, P[ia], P[ia + 1], P[ia + 2]);
      w(b, 0, P[ib], P[ib + 1], P[ib + 2]);
      w(c, 0, P[ic], P[ic + 1], P[ic + 2]);
      const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
      const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
      let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const L = Math.hypot(nx, ny, nz) || 1;
      dv.setFloat32(o, nx / L, true); dv.setFloat32(o + 4, ny / L, true); dv.setFloat32(o + 8, nz / L, true);
      dv.setFloat32(o + 12, a[0], true); dv.setFloat32(o + 16, a[1], true); dv.setFloat32(o + 20, a[2], true);
      dv.setFloat32(o + 24, b[0], true); dv.setFloat32(o + 28, b[1], true); dv.setFloat32(o + 32, b[2], true);
      dv.setFloat32(o + 36, c[0], true); dv.setFloat32(o + 40, c[1], true); dv.setFloat32(o + 44, c[2], true);
      dv.setUint16(o + 48, 0, true);
      o += 50;
    }
  }
  return { kind: "stl", tris: n, bytes: new Uint8Array(buf) };
}
export function assembleSTL(chunks) {
  const n = chunks.reduce((s, c) => s + c.tris, 0);
  const head = new Uint8Array(84);
  head.set(enc.encode("LiteAECO 3D export").subarray(0, 80));
  new DataView(head.buffer).setUint32(80, n, true);
  return concatBytes([head, ...chunks.map((c) => c.bytes)]);
}
export function writeSTL(groups, opts = {}) {
  return assembleSTL(groups.map((g) => stlChunk(g, opts)));
}

// ═══ OBJ + MTL ══════════════════════════════════════════════════════════════
// chunk: "o name / v… / usemtl / f…" text for one group. Needs objName +
// vBase from prepareGroups. materials: key → color used in this chunk.
export function objChunk(group, opts = {}) {
  const w = makeWriter(opts);
  const dec = opts.units === "mm" ? 1 : 4;
  const useColors = opts.colors !== false;
  const materials = {};
  // sub-chunks of one group (pool splitting) skip the header: the first
  // sub-chunk carries the "o" line, the rest continue its vertex numbering.
  const out = group.omitHeader ? [] : [`o ${group.objName || safeName(group.name)}\n`];
  let vBase = group.vBase ?? 1;
  let curMtl = null;
  const p = new Float64Array(3);
  for (const m of group.meshes) {
    const P = m.positions, I = m.indices;
    const vc = P.length / 3;
    const vs = new Array(vc);
    for (let v = 0; v < vc; v++) {
      w(p, 0, P[v * 3], P[v * 3 + 1], P[v * 3 + 2]);
      vs[v] = `v ${p[0].toFixed(dec)} ${p[1].toFixed(dec)} ${p[2].toFixed(dec)}\n`;
    }
    out.push(vs.join(""));
    for (const part of partsOf(m)) {
      if (useColors) {
        const c = partColor(part, opts);
        const key = "m_" + colorKey(c);
        materials[key] = c;
        if (key !== curMtl) { out.push(`usemtl ${key}\n`); curMtl = key; }
      }
      const fs = new Array(part.count);
      for (let t = 0; t < part.count; t++) {
        const i = part.start + t * 3;
        fs[t] = `f ${vBase + I[i]} ${vBase + I[i + 1]} ${vBase + I[i + 2]}\n`;
      }
      out.push(fs.join(""));
    }
    vBase += vc;
  }
  return { kind: "obj", bytes: enc.encode(out.join("")), materials };
}
export function assembleOBJ(chunks, opts = {}) {
  const useColors = opts.colors !== false;
  const mtlName = opts.mtlFileName || "materials.mtl";
  const head = enc.encode(`# LiteAECO 3D export\n${useColors ? `mtllib ${mtlName}\n` : ""}`);
  const materials = new Map();
  for (const c of chunks) for (const [k, v] of Object.entries(c.materials || {})) materials.set(k, v);
  let mtl = null;
  if (useColors) {
    const lines = ["# LiteAECO materials\n"];
    for (const [key, c] of materials) {
      lines.push(`newmtl ${key}\nKd ${c[0].toFixed(4)} ${c[1].toFixed(4)} ${c[2].toFixed(4)}\nKa 0 0 0\nKs 0 0 0\nd ${(c[3] ?? 1).toFixed(3)}\nillum 1\n\n`);
    }
    mtl = enc.encode(lines.join(""));
  }
  return { obj: concatBytes([head, ...chunks.map((c) => c.bytes)]), mtl, materialCount: materials.size };
}
export function writeOBJ(groups, opts = {}) {
  return assembleOBJ(prepareGroups(groups).map((g) => objChunk(g, opts)), opts);
}

// ═══ GLB ════════════════════════════════════════════════════════════════════
// chunk: one node/mesh per group; one primitive per distinct colour with
// vertices merged per colour. Typed arrays only; two passes (size, emit).
export function glbChunk(group, opts = {}) {
  const w = makeWriter(opts);
  const sizes = new Map(); // key → { color, v, i }
  const keyOf = (part) => { const c = partColor(part, opts); return [c ? colorKey(c) : "none", c]; };
  let maxVc = 1;
  for (const m of group.meshes) {
    const vcm = m.positions.length / 3;
    if (vcm > maxVc) maxVc = vcm;
    for (const part of partsOf(m)) {
      const [key, c] = keyOf(part);
      let sz = sizes.get(key);
      if (!sz) { sz = { color: c, v: 0, i: 0 }; sizes.set(key, sz); }
      sz.i += part.count * 3;
      sz.v += Math.min(vcm, part.count * 3);
    }
  }
  const buckets = new Map();
  for (const [key, sz] of sizes) buckets.set(key, { color: sz.color, pos: new Float32Array(sz.v * 3), idx: new Uint32Array(sz.i), vw: 0, iw: 0 });
  // generation-stamped remap: no fill per part (a mesh with thousands of
  // parts × its vertex count was quadratic)
  const remap = new Int32Array(maxVc);
  const stamp = new Uint32Array(maxVc);
  let gen = 0;
  for (const m of group.meshes) {
    const P = m.positions, I = m.indices;
    for (const part of partsOf(m)) {
      const [key] = keyOf(part);
      const b = buckets.get(key);
      gen++;
      const end = part.start + part.count * 3;
      for (let t = part.start; t < end; t++) {
        const vi = I[t];
        let ni;
        if (stamp[vi] === gen) ni = remap[vi];
        else {
          ni = b.vw++;
          w(b.pos, ni * 3, P[vi * 3], P[vi * 3 + 1], P[vi * 3 + 2]);
          remap[vi] = ni;
          stamp[vi] = gen;
        }
        b.idx[b.iw++] = ni;
      }
    }
  }
  const prims = [];
  for (const b of buckets.values()) {
    if (!b.iw) continue;
    const pos = b.pos.subarray(0, b.vw * 3);
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let v = 0; v < pos.length; v += 3) {
      if (pos[v] < min[0]) min[0] = pos[v]; if (pos[v] > max[0]) max[0] = pos[v];
      if (pos[v + 1] < min[1]) min[1] = pos[v + 1]; if (pos[v + 1] > max[1]) max[1] = pos[v + 1];
      if (pos[v + 2] < min[2]) min[2] = pos[v + 2]; if (pos[v + 2] > max[2]) max[2] = pos[v + 2];
    }
    const use16 = b.vw <= 65535;
    const idx = use16 ? Uint16Array.from(b.idx.subarray(0, b.iw)) : b.idx.slice(0, b.iw);
    prims.push({ pos: pos.slice(), vc: b.vw, idx, use16, min, max, color: b.color });
  }
  return { kind: "glb", name: String(group.name ?? ""), prims };
}
export function assembleGLB(chunks, opts = {}) {
  const useColors = opts.colors !== false;
  const json = {
    asset: { version: "2.0", generator: "LiteAECO 3D export" },
    scene: 0, scenes: [{ nodes: [] }], nodes: [], meshes: [], materials: [],
    accessors: [], bufferViews: [], buffers: [],
  };
  const matIndex = new Map();
  const bin = [];
  let binLen = 0;
  const pushBV = (bytes, target) => {
    const pad = (4 - (binLen % 4)) % 4;
    if (pad) { bin.push(new Uint8Array(pad)); binLen += pad; }
    json.bufferViews.push({ buffer: 0, byteOffset: binLen, byteLength: bytes.byteLength, target });
    bin.push(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    binLen += bytes.byteLength;
    return json.bufferViews.length - 1;
  };
  const materialFor = (c) => {
    if (!c) return undefined;
    const key = colorKey(c);
    if (matIndex.has(key)) return matIndex.get(key);
    const a = c[3] ?? 1;
    const mat = {
      name: "m_" + key,
      pbrMetallicRoughness: { baseColorFactor: [srgb2lin(c[0]), srgb2lin(c[1]), srgb2lin(c[2]), a], metallicFactor: 0, roughnessFactor: 0.9 },
      doubleSided: true,
    };
    if (a < 0.999) mat.alphaMode = "BLEND";
    json.materials.push(mat);
    matIndex.set(key, json.materials.length - 1);
    return matIndex.get(key);
  };
  for (const ch of chunks) {
    const primitives = [];
    for (const p of ch.prims) {
      const posBV = pushBV(p.pos, 34962);
      json.accessors.push({ bufferView: posBV, componentType: 5126, count: p.vc, type: "VEC3", min: p.min, max: p.max });
      const posAcc = json.accessors.length - 1;
      const idxBV = pushBV(p.idx, 34963);
      json.accessors.push({ bufferView: idxBV, componentType: p.use16 ? 5123 : 5125, count: p.idx.length, type: "SCALAR" });
      const prim = { attributes: { POSITION: posAcc }, indices: json.accessors.length - 1, mode: 4 };
      const mi = useColors ? materialFor(p.color) : undefined;
      if (mi !== undefined) prim.material = mi;
      primitives.push(prim);
    }
    if (!primitives.length) continue;
    json.meshes.push({ name: ch.name, primitives });
    json.nodes.push({ name: ch.name, mesh: json.meshes.length - 1 });
    json.scenes[0].nodes.push(json.nodes.length - 1);
  }
  if (!json.materials.length) delete json.materials;
  const binPad = (4 - (binLen % 4)) % 4;
  if (binPad) { bin.push(new Uint8Array(binPad)); binLen += binPad; }
  json.buffers.push({ byteLength: binLen });
  let jsonBytes = enc.encode(JSON.stringify(json));
  const jsonPad = (4 - (jsonBytes.length % 4)) % 4;
  if (jsonPad) { const p = new Uint8Array(jsonBytes.length + jsonPad); p.set(jsonBytes); p.fill(0x20, jsonBytes.length); jsonBytes = p; }
  const total = 12 + 8 + jsonBytes.length + (binLen ? 8 + binLen : 0);
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true); dv.setUint32(4, 2, true); dv.setUint32(8, total, true);
  dv.setUint32(12, jsonBytes.length, true); dv.setUint32(16, 0x4e4f534a, true);
  out.set(jsonBytes, 20);
  if (binLen) {
    let o = 20 + jsonBytes.length;
    dv.setUint32(o, binLen, true); dv.setUint32(o + 4, 0x004e4942, true); o += 8;
    for (const p of bin) { out.set(p, o); o += p.length; }
  }
  return out;
}
export function writeGLB(groups, opts = {}) {
  return assembleGLB(groups.map((g) => glbChunk(g, opts)), opts);
}

// ═══ dispatch ═══════════════════════════════════════════════════════════════
export const FORMATS = {
  glb: { ext: "glb", mime: "model/gltf-binary", label: "GLB", colors: true, groups: true },
  obj: { ext: "obj", mime: "text/plain", label: "OBJ", colors: true, groups: true },
  stl: { ext: "stl", mime: "model/stl", label: "STL", colors: false, groups: false },
};

export function encodeGroupChunk(format, group, opts) {
  if (format === "stl") return stlChunk(group, opts);
  if (format === "obj") return objChunk(group, opts);
  if (format === "glb") return glbChunk(group, opts);
  throw new Error(`unknown format: ${format}`);
}
// merge sub-chunks of ONE group (pool splitting) back into one chunk
export function mergeChunks(kind, parts) {
  if (parts.length === 1) return parts[0];
  if (kind === "glb") return { kind, name: parts[0].name, prims: parts.flatMap((p) => p.prims) };
  if (kind === "stl") return { kind, tris: parts.reduce((n, p) => n + p.tris, 0), bytes: concatBytes(parts.map((p) => p.bytes)) };
  if (kind === "obj") {
    const materials = Object.assign({}, ...parts.map((p) => p.materials || {}));
    return { kind, bytes: concatBytes(parts.map((p) => p.bytes)), materials };
  }
  throw new Error(`unknown chunk kind: ${kind}`);
}
// typed arrays inside a chunk, for postMessage transfer lists
export function chunkTransferables(chunk) {
  if (chunk.kind === "glb") return chunk.prims.flatMap((p) => [p.pos.buffer, p.idx.buffer]);
  return [chunk.bytes.buffer];
}
export function assemble(format, chunks, opts = {}) {
  const base = safeName(opts.baseName || "export", "export");
  if (format === "stl") return [{ name: `${base}.stl`, bytes: assembleSTL(chunks), mime: FORMATS.stl.mime }];
  if (format === "glb") return [{ name: `${base}.glb`, bytes: assembleGLB(chunks, opts), mime: FORMATS.glb.mime }];
  if (format === "obj") {
    const mtlFileName = `${base}.mtl`;
    const r = assembleOBJ(chunks, { ...opts, mtlFileName });
    const files = [{ name: `${base}.obj`, bytes: r.obj, mime: FORMATS.obj.mime }];
    if (r.mtl) files.push({ name: mtlFileName, bytes: r.mtl, mime: "text/plain" });
    return files;
  }
  throw new Error(`unknown format: ${format}`);
}
/** single-thread convenience: groups → files */
export function encode(format, groups, opts = {}) {
  const prepared = format === "obj" ? prepareGroups(groups) : groups;
  return assemble(format, prepared.map((g) => encodeGroupChunk(format, g, opts)), opts);
}
