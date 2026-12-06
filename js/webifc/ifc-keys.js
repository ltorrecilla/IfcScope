// ============================================================
// js/webifc/ifc-keys.js - id-independent element keys (mesh cache)
// ------------------------------------------------------------
// A re-export renumbers every #id, so an element is identified by the
// STRUCTURE web-ifc reads to mesh it, not by its id:
//
//   hash(entity) = H(TYPE, its arguments with every #ref replaced by
//                    hash(ref), + hashes of entities that point AT it
//                    and change its look: IfcStyledItem on a geometry
//                    item, IfcMaterialDefinitionRepresentation on a
//                    material)
//
//   key(element) = H(salt, hash(element),
//                    openings   IfcRelVoidsElement      (sorted hashes)
//                    additions  IfcRelProjectsElement   (sorted hashes)
//                    materials  IfcRelAssociatesMaterial (sorted hashes)
//                    type       IfcRelDefinesByType      (+ its materials))
//
//   salt = key format + caller salt (web-ifc version, settings,
//          FRAG_FORMAT_VERSION) + hash(IfcProject) (units, contexts)
//
// Placement chains are plain forward refs, so a moved element (or a new
// project offset patched into the site placement) changes its key.
// IfcOwnerHistory refs hash to a constant: every export rewrites them.
// Left out on purpose (never change a mesh): property sets reached from
// relations, spatial containment, aggregation, space boundaries.
// Unsure -> no key -> the element is meshed live. Never a wrong hit.
//
// Pure: bytes in, keys out. Byte-level STEP scan, no text decode.
// ============================================================

export const IFC_KEYS_VERSION = 1;

const HASH_WORDS = 4; // 128-bit hashes (4 x 32-bit lanes)
const OWNER_HISTORY = "IFCOWNERHISTORY";
const MAX_DEPTH = 100000;

/* ---------------- 128-bit hash (4 murmur3-style lanes) ---------------- */
class Hasher {
  constructor() { this.h = new Uint32Array([0x9e3779b1, 0x85ebca77, 0xc2b2ae3d, 0x27d4eb2f]); this.n = 0; }
  byte(b) {
    const h = this.h;
    for (let i = 0; i < HASH_WORDS; i++) {
      let k = Math.imul(b + 1 + i * 0x100, 0xcc9e2d51);
      k = (k << 15) | (k >>> 17);
      k = Math.imul(k, 0x1b873593);
      let x = h[i] ^ k;
      x = (x << 13) | (x >>> 19);
      h[i] = (Math.imul(x, 5) + 0xe6546b64 + i) >>> 0;
    }
    this.n++;
  }
  word(w) { for (let s = 0; s < 32; s += 8) this.byte((w >>> s) & 0xff); }
  words(arr, off) { for (let i = 0; i < HASH_WORDS; i++) this.word(arr[off + i]); }
  str(s) { for (let i = 0; i < s.length; i++) this.byte(s.charCodeAt(i) & 0xff); this.byte(0); }
  done(out, off) {
    const h = this.h;
    for (let i = 0; i < HASH_WORDS; i++) {
      let x = (h[i] ^ this.n ^ (i * 0x5bd1e995)) >>> 0;
      x ^= x >>> 16; x = Math.imul(x, 0x85ebca6b); x ^= x >>> 13; x = Math.imul(x, 0xc2b2ae35); x ^= x >>> 16;
      out[off + i] = x >>> 0;
    }
  }
}
const hex = (arr, off) => {
  let s = "";
  for (let i = 0; i < HASH_WORDS; i++) s += (arr[off + i] >>> 0).toString(16).padStart(8, "0");
  return s;
};

/* ---------------- STEP scan ---------------- */
// One pass over the DATA section: for every "#id=TYPE(args);" remember
// the type and the byte range of args. Strings ('...' with '' escape)
// are skipped, so a '#', ';' or ')' inside a string is never structure.
export function scanStep(bytes) {
  const n = bytes.length;
  const ids = [];
  const argStart = [];
  const argEnd = [];
  const types = [];
  const typeNames = [];
  const typeIndex = new Map();
  let maxId = 0;
  let i = 0;
  // skip to DATA;
  const DATA = [68, 65, 84, 65, 59]; // "DATA;"
  for (; i < n - 5; i++) {
    if (bytes[i] === 68 && bytes[i + 1] === 65 && bytes[i + 2] === 84 && bytes[i + 3] === 65 && bytes[i + 4] === 59) { i += 5; break; }
  }
  if (i >= n - 5) i = 0;
  void DATA;
  while (i < n) {
    const c = bytes[i];
    if (c === 35) { // '#' at statement start
      let j = i + 1;
      let id = 0;
      while (j < n && bytes[j] >= 48 && bytes[j] <= 57) { id = id * 10 + (bytes[j] - 48); j++; }
      while (j < n && (bytes[j] === 32 || bytes[j] === 9 || bytes[j] === 13 || bytes[j] === 10)) j++;
      if (bytes[j] !== 61) { i = j; continue; } // not "#id="
      j++;
      while (j < n && (bytes[j] === 32 || bytes[j] === 9 || bytes[j] === 13 || bytes[j] === 10)) j++;
      const t0 = j;
      while (j < n && ((bytes[j] >= 65 && bytes[j] <= 90) || (bytes[j] >= 97 && bytes[j] <= 122) || (bytes[j] >= 48 && bytes[j] <= 57) || bytes[j] === 95)) j++;
      let tname = "";
      for (let k = t0; k < j; k++) tname += String.fromCharCode(bytes[k] >= 97 && bytes[k] <= 122 ? bytes[k] - 32 : bytes[k]);
      while (j < n && bytes[j] !== 40) j++; // '('
      const a0 = j + 1;
      // args until the ')' that closes depth 0, strings skipped
      let depth = 1;
      j = a0;
      while (j < n && depth > 0) {
        const b = bytes[j];
        if (b === 39) { // string
          j++;
          while (j < n) {
            if (bytes[j] === 39) { if (bytes[j + 1] === 39) { j += 2; continue; } break; }
            j++;
          }
        } else if (b === 40) depth++;
        else if (b === 41) depth--;
        j++;
      }
      const a1 = j - 1; // position of the closing ')'
      let ti = typeIndex.get(tname);
      if (ti === undefined) { ti = typeNames.length; typeNames.push(tname); typeIndex.set(tname, ti); }
      ids.push(id); argStart.push(a0); argEnd.push(a1); types.push(ti);
      if (id > maxId) maxId = id;
      while (j < n && bytes[j] !== 59) j++; // ';'
      i = j + 1;
      continue;
    }
    if (c === 39) { // stray string outside a statement: skip it
      i++;
      while (i < n) { if (bytes[i] === 39) { if (bytes[i + 1] === 39) { i += 2; continue; } break; } i++; }
      i++;
      continue;
    }
    i++;
  }
  // id -> row lookup (dense when ids are dense, which STEP files are)
  const row = new Int32Array(maxId + 1).fill(-1);
  for (let r = 0; r < ids.length; r++) row[ids[r]] = r;
  return {
    bytes, count: ids.length, maxId, row,
    argStart: Int32Array.from(argStart), argEnd: Int32Array.from(argEnd), types: Uint16Array.from(types),
    typeNames, typeIndex,
  };
}

// top-level arguments of one entity as [start, end) byte ranges
function splitArgs(step, r) {
  const { bytes } = step;
  const out = [];
  let s = step.argStart[r];
  const e = step.argEnd[r];
  let depth = 0;
  let j = s;
  while (j < e) {
    const b = bytes[j];
    if (b === 39) { j++; while (j < e) { if (bytes[j] === 39) { if (bytes[j + 1] === 39) { j += 2; continue; } break; } j++; } }
    else if (b === 40) depth++;
    else if (b === 41) depth--;
    else if (b === 44 && depth === 0) { out.push([s, j]); s = j + 1; }
    j++;
  }
  out.push([s, e]);
  return out;
}
// every #ref inside [s, e), strings skipped
function refsIn(bytes, s, e) {
  const out = [];
  let j = s;
  while (j < e) {
    const b = bytes[j];
    if (b === 39) { j++; while (j < e) { if (bytes[j] === 39) { if (bytes[j + 1] === 39) { j += 2; continue; } break; } j++; } j++; continue; }
    if (b === 35) {
      let k = j + 1;
      let id = 0;
      while (k < e && bytes[k] >= 48 && bytes[k] <= 57) { id = id * 10 + (bytes[k] - 48); k++; }
      if (k > j + 1) out.push(id);
      j = k;
      continue;
    }
    j++;
  }
  return out;
}
function stringArg(bytes, s, e) {
  while (s < e && bytes[s] !== 39) s++;
  let out = "";
  for (let j = s + 1; j < e; j++) {
    if (bytes[j] === 39) { if (bytes[j + 1] === 39) { out += "'"; j++; continue; } break; }
    out += String.fromCharCode(bytes[j]);
  }
  return out;
}

/* ---------------- keyer ---------------- */
/**
 * buildKeyer(bytes, { salt }) -> {
 *   keyOf(id)      element key (hex) or null (no safe key: mesh live)
 *   hashOf(id)     structural hash of any entity (hex) or null
 *   guidOf(id)     GlobalId of a rooted entity (first argument)
 *   typeOf(id)     entity type name
 *   ms             { scan, index }
 * }
 */
export function buildKeyer(bytes, opts = {}) {
  const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
  const t0 = now();
  const step = scanStep(bytes);
  const tScan = now();
  const { row, types, typeIndex } = step;
  // row -> id
  const ids_ = new Int32Array(step.count);
  for (let id = 0; id <= step.maxId; id++) { const r = row[id]; if (r >= 0) ids_[r] = id; }
  const T = (name) => typeIndex.get(name);
  const ownerType = T(OWNER_HISTORY);

  // reverse indexes, only for the relations that change a mesh
  const push = (m, k, v) => { const a = m.get(k); if (a) a.push(v); else m.set(k, [v]); };
  const voids = new Map(); // host -> opening ids
  const projects = new Map(); // host -> addition ids
  const styled = new Map(); // geometry item -> styled item ids
  const matOf = new Map(); // object -> material ids
  const typeOfObj = new Map(); // object -> type id
  const matRep = new Map(); // material -> material definition representation ids
  const refArg = (r, idx) => { const a = splitArgs(step, r)[idx]; if (!a) return []; return refsIn(step.bytes, a[0], a[1]); };
  const tRV = T("IFCRELVOIDSELEMENT");
  const tRP = T("IFCRELPROJECTSELEMENT");
  const tSI = T("IFCSTYLEDITEM");
  const tRAM = T("IFCRELASSOCIATESMATERIAL");
  const tRDT = T("IFCRELDEFINESBYTYPE");
  const tMDR = T("IFCMATERIALDEFINITIONREPRESENTATION");
  const tProj = T("IFCPROJECT");
  let projectId = 0;
  for (let r = 0; r < step.count; r++) {
    const t = types[r];
    if (t === tRV) { const h = refArg(r, 4)[0], o = refArg(r, 5)[0]; if (h && o) push(voids, h, o); }
    else if (t === tRP) { const h = refArg(r, 4)[0], o = refArg(r, 5)[0]; if (h && o) push(projects, h, o); }
    else if (t === tSI) { const item = refArg(r, 0)[0]; if (item) push(styled, item, rowId(r)); }
    else if (t === tRAM) { const objs = refArg(r, 4), m = refArg(r, 5)[0]; if (m) for (const o of objs) push(matOf, o, m); }
    else if (t === tRDT) { const objs = refArg(r, 4), ty = refArg(r, 5)[0]; if (ty) for (const o of objs) typeOfObj.set(o, ty); }
    else if (t === tMDR) { const m = refArg(r, 3)[0]; if (m) push(matRep, m, rowId(r)); }
    else if (t === tProj && !projectId) projectId = rowId(r);
  }
  function rowId(r) { return ids_[r]; }
  const tIndex = now();

  // structural hashes, memoised. Iterative DFS (no stack overflow on
  // long chains); a ref back into the current path hashes to a constant.
  const memo = new Map(); // id -> offset into hashes
  let hashes = new Uint32Array(1 << 16);
  let used = 16; // offsets < 16 are the constants below
  const alloc = () => {
    if (used + HASH_WORDS > hashes.length) { const n = new Uint32Array(hashes.length * 2); n.set(hashes); hashes = n; }
    const off = used; used += HASH_WORDS; return off;
  };
  const CONST = { owner: 1, missing: 2, cycle: 3 };
  const constHash = new Uint32Array(16);
  for (const [k, v] of Object.entries(CONST)) { const h = new Hasher(); h.str("const:" + k); h.done(constHash, v * HASH_WORDS - HASH_WORDS); }
  const constOff = (v) => v * HASH_WORDS - HASH_WORDS;

  // refs whose hash is excluded from an entity (cycle-by-design back refs)
  const skipArg = new Map([[tSI, 0], [tMDR, 3]]);
  // reverse attachments hashed INTO an entity
  const attached = (id) => {
    const t = types[row[id]];
    if (t === tMDR || t === tSI) return null;
    const a = styled.get(id);
    const b = matRep.get(id);
    if (!a && !b) return null;
    return (a || []).concat(b || []);
  };

  const onPath = new Set();
  function hashEntity(root) {
    if (memo.has(root)) return memo.get(root);
    // frame: { id, refs, i, deps }
    const stack = [];
    const enter = (id) => {
      const r = id <= step.maxId ? row[id] : -1;
      if (r < 0) return { id, done: constOff(CONST.missing), fixed: true };
      if (types[r] === ownerType) return { id, done: constOff(CONST.owner), fixed: true };
      const skip = skipArg.get(types[r]);
      let refs;
      if (skip !== undefined) {
        const args = splitArgs(step, r);
        refs = [];
        args.forEach((a, k) => { if (k !== skip) for (const x of refsIn(step.bytes, a[0], a[1])) refs.push(x); });
      } else refs = refsIn(step.bytes, step.argStart[r], step.argEnd[r]);
      const att = attached(id);
      return { id, r, refs, att: att ? att.slice() : null, i: 0, a: 0, child: [], attChild: [] };
    };
    let top = enter(root);
    if (top.fixed) return top.done;
    onPath.add(root);
    stack.push(top);
    while (stack.length) {
      if (stack.length > MAX_DEPTH) throw new Error("structure too deep");
      const f = stack[stack.length - 1];
      // children first
      let next = null;
      if (f.i < f.refs.length) { next = f.refs[f.i++]; f.pending = "ref"; }
      else if (f.att && f.a < f.att.length) { next = f.att[f.a++]; f.pending = "att"; }
      if (next !== null) {
        let off;
        if (memo.has(next)) off = memo.get(next);
        else if (onPath.has(next)) off = constOff(CONST.cycle);
        else {
          const g = enter(next);
          if (g.fixed) off = g.done;
          else { onPath.add(next); stack.push(g); continue; }
        }
        (f.pending === "ref" ? f.child : f.attChild).push(off);
        continue;
      }
      // all children hashed: hash this entity
      const h = new Hasher();
      h.str(step.typeNames[types[f.r]]);
      // arguments: bytes outside strings minus whitespace; each #ref
      // replaced by its child hash, in order
      const b = step.bytes;
      const s = step.argStart[f.r], e = step.argEnd[f.r];
      const skip = skipArg.get(types[f.r]);
      const argRanges = skip !== undefined ? splitArgs(step, f.r) : null;
      let ci = 0;
      let argNo = 0;
      let depth = 0;
      for (let j = s; j < e; j++) {
        const c = b[j];
        if (c === 39) { // string: hashed verbatim
          h.byte(39); j++;
          while (j < e) { if (b[j] === 39) { if (b[j + 1] === 39) { h.byte(39); h.byte(39); j += 2; continue; } break; } h.byte(b[j]); j++; }
          h.byte(39);
          continue;
        }
        if (c === 32 || c === 9 || c === 10 || c === 13) continue;
        if (c === 40) depth++;
        else if (c === 41) depth--;
        else if (c === 44 && depth === 0) argNo++;
        if (c === 35) {
          let k = j + 1;
          while (k < e && b[k] >= 48 && b[k] <= 57) k++;
          if (argRanges && argNo === skip) { h.byte(35); h.byte(0); j = k - 1; continue; } // back ref: shape only
          const off = f.child[ci++];
          h.byte(35);
          if (off >= 0 && off < 16) h.words(constHash, off); else h.words(hashes, off);
          j = k - 1;
          continue;
        }
        h.byte(c);
      }
      if (f.attChild.length) {
        // attachments: order-free (sorted by hash)
        const list = f.attChild.map((off) => (off < 16 ? hex(constHash, off) : hex(hashes, off))).sort();
        h.str("att");
        for (const x of list) h.str(x);
      }
      const off = alloc();
      h.done(hashes, off);
      memo.set(f.id, off);
      onPath.delete(f.id);
      stack.pop();
      if (stack.length) {
        const p = stack[stack.length - 1];
        (p.pending === "ref" ? p.child : p.attChild).push(off);
      }
    }
    return memo.get(root);
  }
  const hexOf = (off) => (off < 16 ? hex(constHash, off) : hex(hashes, off));


  const salt = (() => {
    const h = new Hasher();
    h.str("ifc-keys:" + IFC_KEYS_VERSION);
    h.str(String(opts.salt || ""));
    if (projectId) { try { h.str(hexOf(hashEntity(projectId))); } catch { h.str("no-project"); } }
    const out = new Uint32Array(HASH_WORDS);
    h.done(out, 0);
    return hex(out, 0);
  })();

  function keyOf(id) {
    try {
      if (id > step.maxId || row[id] < 0) return null;
      const h = new Hasher();
      h.str(salt);
      h.str(hexOf(hashEntity(id)));
      const group = (label, list) => {
        if (!list || !list.length) return;
        const hs = list.map((x) => hexOf(hashEntity(x))).sort();
        h.str(label);
        for (const x of hs) h.str(x);
      };
      group("voids", voids.get(id));
      group("projects", projects.get(id));
      group("materials", matOf.get(id));
      const ty = typeOfObj.get(id);
      if (ty) {
        h.str("type");
        h.str(hexOf(hashEntity(ty)));
        group("typeMaterials", matOf.get(ty));
      }
      const out = new Uint32Array(HASH_WORDS);
      h.done(out, 0);
      return hex(out, 0);
    } catch {
      return null; // unsure -> mesh live
    }
  }
  function hashOf(id) {
    try { return id <= step.maxId && row[id] >= 0 ? hexOf(hashEntity(id)) : null; } catch { return null; }
  }
  function guidOf(id) {
    const r = id <= step.maxId ? row[id] : -1;
    if (r < 0) return null;
    const a = splitArgs(step, r)[0];
    return a ? stringArg(step.bytes, a[0], a[1]) || null : null;
  }
  function typeOf(id) {
    const r = id <= step.maxId ? row[id] : -1;
    return r < 0 ? null : step.typeNames[types[r]];
  }
  // every entity id reachable by forward refs from id (geometry id remap)
  function closureIds(id) {
    const seen = new Set();
    const todo = [id];
    while (todo.length) {
      const x = todo.pop();
      if (seen.has(x) || x > step.maxId || row[x] < 0) continue;
      seen.add(x);
      if (types[row[x]] === ownerType) continue;
      for (const y of refsIn(step.bytes, step.argStart[row[x]], step.argEnd[row[x]])) if (!seen.has(y)) todo.push(y);
    }
    return seen;
  }
  return {
    keyOf, hashOf, guidOf, typeOf, closureIds, salt,
    count: step.count,
    ms: { scan: Math.round(tScan - t0), index: Math.round(tIndex - tScan) },
    idsOfType: (name) => {
      const t = T(name);
      if (t === undefined) return [];
      const out = [];
      for (let r = 0; r < step.count; r++) if (types[r] === t) out.push(ids_[r]);
      return out;
    },
  };
}
