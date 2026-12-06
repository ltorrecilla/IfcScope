// ============================================================
// js/webifc/ifc-preview.js - load preview boxes for IFC -> .frag
// ------------------------------------------------------------
// While a first conversion runs, the viewer shows one box per storey
// (spatial container) that grows as the meshers deliver elements.
// Everything here is cheap by design:
//   - element box: the mesher already holds every buffer; the LOCAL box
//     of a geometry is computed once per (gid, content hash), then its 8
//     corners are moved by the element transform (no per-vertex work
//     per element)
//   - storeys: ONE web-ifc pass over IfcRelContainedInSpatialStructure
//     and IfcRelAggregates in the first mesher (no text scan, no parse)
//   - transport: only the CHANGED storey boxes, 6 numbers each, at most
//     every 250 ms
// Pure: no DOM, no THREE. Output never touches the frag (byte-identical).
// ============================================================

import * as WEBIFC from "web-ifc";

export const IFC_PREVIEW_BUILD = 1;

const NO_GROUP = -1;

/** Empty box: [minX, minY, minZ, maxX, maxY, maxZ]. */
export function emptyBox() {
  return [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
}

function boxValid(b) {
  return b && b[0] <= b[3] && b[1] <= b[4] && b[2] <= b[5] && b.every(Number.isFinite);
}

function unionInto(dst, b) {
  if (b[0] < dst[0]) dst[0] = b[0];
  if (b[1] < dst[1]) dst[1] = b[1];
  if (b[2] < dst[2]) dst[2] = b[2];
  if (b[3] > dst[3]) dst[3] = b[3];
  if (b[4] > dst[4]) dst[4] = b[4];
  if (b[5] > dst[5]) dst[5] = b[5];
}

/** Local box of web-ifc vertex data (x, y, z, nx, ny, nz per vertex). */
export function localBoxOf(v) {
  const b = emptyBox();
  for (let i = 0; i + 2 < v.length; i += 6) {
    const x = v[i], y = v[i + 1], z = v[i + 2];
    if (x < b[0]) b[0] = x;
    if (y < b[1]) b[1] = y;
    if (z < b[2]) b[2] = z;
    if (x > b[3]) b[3] = x;
    if (y > b[4]) b[4] = y;
    if (z > b[5]) b[5] = z;
  }
  return b;
}

/** Grow `dst` by local box `lb` moved by a column-major 4x4 `m`. */
export function growByTransformed(dst, lb, m) {
  if (!boxValid(lb)) return;
  for (let c = 0; c < 8; c++) {
    const x = c & 1 ? lb[3] : lb[0];
    const y = c & 2 ? lb[4] : lb[1];
    const z = c & 4 ? lb[5] : lb[2];
    const wx = m[0] * x + m[4] * y + m[8] * z + m[12];
    const wy = m[1] * x + m[5] * y + m[9] * z + m[13];
    const wz = m[2] * x + m[6] * y + m[10] * z + m[14];
    if (wx < dst[0]) dst[0] = wx;
    if (wy < dst[1]) dst[1] = wy;
    if (wz < dst[2]) dst[2] = wz;
    if (wx > dst[3]) dst[3] = wx;
    if (wy > dst[4]) dst[4] = wy;
    if (wz > dst[5]) dst[5] = wz;
  }
}

/**
 * Box of a cached element (mesh pack hit): refs [[gid, t16, color, hash]]
 * and geoms [[gid, hash, vertexData, indices]].
 */
export function boxOfCachedElement(refs, geoms) {
  const local = new Map();
  for (const [gid, ch, v] of geoms || []) local.set(gid + ":" + ch, v);
  const b = emptyBox();
  for (const [gid, t, , ch] of refs || []) {
    const v = local.get(gid + ":" + ch);
    if (v) growByTransformed(b, localBoxOf(v), t);
  }
  return boxValid(b) ? b : null;
}

/**
 * Element -> storey (spatial container) for the ids the importer meshes.
 * Elements not contained directly (curtain wall plates, stair flights,
 * assembly parts) inherit the container of their aggregate parent.
 * Elements contained in an IfcSpace go to the space's storey.
 * Returns { ids: Int32Array, groups: Int32Array } (same order).
 */
export function readSpatialGroups(api, modelID, meshIds) {
  const container = new Map(); // element -> spatial structure id
  const parent = new Map(); // part -> aggregate parent
  const list = (type) => {
    const out = [];
    try {
      const v = api.GetLineIDsWithType(modelID, type);
      for (let i = 0; i < v.size(); i++) out.push(v.get(i));
    } catch { /* type absent */ }
    return out;
  };
  const ref = (x) => (x && typeof x === "object" ? x.value : x);
  for (const id of list(WEBIFC.IFCRELCONTAINEDINSPATIALSTRUCTURE)) {
    const rel = api.GetLine(modelID, id);
    const s = ref(rel?.RelatingStructure);
    if (s == null) continue;
    for (const e of rel.RelatedElements || []) {
      const eid = ref(e);
      if (eid != null && !container.has(eid)) container.set(eid, s);
    }
  }
  for (const id of list(WEBIFC.IFCRELAGGREGATES)) {
    const rel = api.GetLine(modelID, id);
    const p = ref(rel?.RelatingObject);
    if (p == null) continue;
    for (const c of rel.RelatedObjects || []) {
      const cid = ref(c);
      if (cid != null && !parent.has(cid)) parent.set(cid, p);
    }
  }
  // spaces fold into their storey (spaces are aggregated by the storey)
  const spaceOf = new Map();
  const groupOfStructure = (s) => {
    if (spaceOf.has(s)) return spaceOf.get(s);
    let g = s;
    try {
      if (api.GetLineType(modelID, s) === WEBIFC.IFCSPACE) {
        let p = parent.get(s);
        for (let d = 0; p != null && d < 4; d++) {
          if (api.GetLineType(modelID, p) !== WEBIFC.IFCSPACE) { g = p; break; }
          p = parent.get(p);
        }
      }
    } catch { /* keep s */ }
    spaceOf.set(s, g);
    return g;
  };
  const ids = new Int32Array(meshIds.length);
  const groups = new Int32Array(meshIds.length);
  for (let i = 0; i < meshIds.length; i++) {
    const id = meshIds[i];
    let cur = id;
    let s = container.get(cur);
    for (let d = 0; s == null && d < 8; d++) {
      cur = parent.get(cur);
      if (cur == null) break;
      s = container.get(cur);
    }
    ids[i] = id;
    groups[i] = s == null ? NO_GROUP : groupOfStructure(s);
  }
  return { ids, groups };
}

/**
 * Coordinator side: element boxes in, storey boxes out.
 *   add(id, box)          one element box (any order, before or after spatial)
 *   setSpatial(ids, grp)  the mesher's element -> storey map
 *   flush(force)          emit the changed storey boxes now
 * emit(boxes): boxes = [[groupId, minX, minY, minZ, maxX, maxY, maxZ], ...]
 * Until the storey map arrives, boxes wait (they are few: the first
 * tasks). If it never arrives, everything is one group.
 */
export function createPreviewAccumulator(emit, everyMs = 250) {
  let groupOf = null;
  const pending = [];
  const boxes = new Map(); // group -> box
  const dirty = new Set();
  let last = 0;
  let timer = null;
  const clock = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
  const put = (id, b) => {
    const g = groupOf ? (groupOf.get(id) ?? NO_GROUP) : NO_GROUP;
    let cur = boxes.get(g);
    if (!cur) { cur = emptyBox(); boxes.set(g, cur); }
    unionInto(cur, b);
    dirty.add(g);
  };
  const flush = (force) => {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!force && !groupOf && pending.length) return; // wait for storeys
    if (!groupOf) { for (const [id, b] of pending) put(id, b); pending.length = 0; }
    if (!dirty.size) return;
    const out = [];
    for (const g of dirty) {
      const b = boxes.get(g);
      if (boxValid(b)) out.push([g, b[0], b[1], b[2], b[3], b[4], b[5]]);
    }
    dirty.clear();
    last = clock();
    if (out.length) { try { emit(out); } catch { /* UI only */ } }
  };
  const schedule = () => {
    if (timer) return;
    const wait = Math.max(0, everyMs - (clock() - last));
    timer = setTimeout(() => { timer = null; flush(false); }, wait);
  };
  return {
    add(id, b) {
      if (!boxValid(b)) return;
      if (!groupOf) pending.push([id, b]);
      else put(id, b);
      schedule();
    },
    setSpatial(ids, groups) {
      groupOf = new Map();
      for (let i = 0; i < ids.length; i++) groupOf.set(ids[i], groups[i]);
      for (const [id, b] of pending) put(id, b);
      pending.length = 0;
      schedule();
    },
    flush,
    dispose() { if (timer) clearTimeout(timer); timer = null; boxes.clear(); pending.length = 0; },
  };
}
