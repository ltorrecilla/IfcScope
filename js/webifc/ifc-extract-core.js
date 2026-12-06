// ============================================================
// js/webifc/ifc-extract-core.js - IFC subset extractor (pure JS)
// ------------------------------------------------------------
// Copies a subset of an IFC (STEP) file: the selected elements plus
// everything they need to be a valid, georeferenced model. Works on the
// ORIGINAL bytes, line by line: kept lines are copied verbatim, only a
// few are rewritten (relationship lists, stripped ancestor geometry,
// optional new GlobalIds). No web-ifc, no WASM, schema-agnostic
// (IFC2X3 / IFC4 / IFC4X3). Original expressIDs are preserved.
//
//   extractIfcSubset(bytes, ids, opts, hooks) -> { bytes: Uint8Array, stats }
//
// ids:  expressIDs of the selected elements
// opts:
//   guids      string[] | null  GlobalIds aligned with ids (fallback
//                               matching when an id does not resolve)
//   props      true   property sets + quantities (IfcRelDefinesByProperties)
//   materials  true   IfcRelAssociatesMaterial
//   types      true   IfcRelDefinesByType
//   hosts      false  host elements of selected doors / windows
//                     (openings travel with their host, never alone)
//   keepGuids  true   false = fresh GlobalIds on every kept IfcRoot
//   outName    ""     FILE_NAME in the header
// hooks: { onProgress(p 0..1, phase) }
//
// What always comes along:
//   - aggregate parts of selected elements (stair -> flights, ...)
//   - openings of kept hosts (walls keep their holes); a door without
//     its host is exported without its opening
//   - spatial chain up to IfcProject (site, building, storey, space);
//     ancestors that were not selected lose their Representation
//   - styles (IfcStyledItem), layers, material colours, georeferencing
// Relationships kept only when both ends survive; lists are filtered.
// Unknown relationship types are dropped and listed in stats.
// ============================================================

export const IFC_EXTRACT_BUILD = 2; // 2: no orphan openings

const HASH = 35, QUOTE = 39, SEMI = 59, LP = 40, RP = 41, COMMA = 44,
  SLASH = 47, STAR = 42, EQ = 61, NL = 10;

const DEFAULTS = {
  guids: null, props: true, materials: true, types: true,
  hosts: false, keepGuids: true, outName: "",
};

const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
const isDigit = (b) => b >= 48 && b <= 57;
const isSpace = (b) => b === 32 || b === 9 || b === 10 || b === 13;
const isWordChar = (b) =>
  (b >= 65 && b <= 90) || (b >= 97 && b <= 122) || isDigit(b) || b === 95 || b === 45;

// growable Uint32 column (offsets, ids, type indices)
class U32 {
  constructor(n = 1 << 16) { this.a = new Uint32Array(n); this.n = 0; }
  push(v) {
    if (this.n === this.a.length) {
      const b = new Uint32Array(this.a.length * 2);
      b.set(this.a);
      this.a = b;
    }
    this.a[this.n++] = v;
  }
}

// latin1: 1 byte = 1 char, so text round-trips byte-exact
function latin1(bytes, s, e) {
  let out = "";
  for (let i = s; i < e; i += 8192) {
    out += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(e, i + 8192)));
  }
  return out;
}
function toBytes(str) {
  const u = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) u[i] = str.charCodeAt(i) & 255;
  return u;
}

function findCommentEnd(bytes, i, e) {
  while (i < e - 1 && !(bytes[i] === STAR && bytes[i + 1] === SLASH)) i++;
  return Math.min(e, i + 2);
}
function skipTrivia(bytes, i, e) {
  while (i < e) {
    const b = bytes[i];
    if (isSpace(b)) { i++; continue; }
    if (b === SLASH && bytes[i + 1] === STAR) { i = findCommentEnd(bytes, i + 2, e); continue; }
    break;
  }
  return i;
}

// ─── index ──────────────────────────────────────────────────────────────────
// One pass over the file: every "#id = TYPE( ... );" in the DATA section.
function indexStep(bytes, onProgress) {
  const n = bytes.length;
  const starts = new U32(), ends = new U32(), ids = new U32(), types = new U32(), args = new U32();
  const typeNames = [];
  const typeIndex = new Map();
  let inData = false, dataStmt = -1, maxId = 0, stmtStart = 0, inStr = false;
  const step = Math.max(1, Math.floor(n / 200));
  let next = step;

  for (let i = 0; i < n; i++) {
    const b = bytes[i];
    if (inStr) { if (b === QUOTE) inStr = false; continue; }
    if (b === QUOTE) { inStr = true; continue; }
    if (b === SLASH && bytes[i + 1] === STAR) { i = findCommentEnd(bytes, i + 2, n) - 1; continue; }
    if (b !== SEMI) {
      if (i >= next) { onProgress(i / n); next += step; }
      continue;
    }
    const s = skipTrivia(bytes, stmtStart, i);
    stmtStart = i + 1;
    if (s >= i) continue;
    if (bytes[s] === HASH) {
      if (!inData) continue;
      let j = s + 1, id = 0;
      while (j < i && isDigit(bytes[j])) { id = id * 10 + (bytes[j] - 48); j++; }
      j = skipTrivia(bytes, j, i);
      if (bytes[j] !== EQ) continue;
      j = skipTrivia(bytes, j + 1, i);
      const tStart = j;
      while (j < i && isWordChar(bytes[j])) j++;
      const name = j > tStart ? latin1(bytes, tStart, j).toUpperCase() : "(COMPLEX)";
      j = skipTrivia(bytes, j, i);
      if (bytes[j] !== LP) continue;
      let t = typeIndex.get(name);
      if (t === undefined) { t = typeNames.length; typeNames.push(name); typeIndex.set(name, t); }
      starts.push(s); ends.push(i); ids.push(id); types.push(t); args.push(j);
      if (id > maxId) maxId = id;
    } else {
      let j = s;
      while (j < i && isWordChar(bytes[j])) j++;
      const word = latin1(bytes, s, j).toUpperCase();
      if (word === "DATA") { inData = true; if (dataStmt < 0) dataStmt = s; }
      else if (word === "ENDSEC" && inData) inData = false;
    }
  }

  const count = ids.n;
  let lookup;
  if (maxId < 5e7) {
    const idx = new Int32Array(maxId + 1).fill(-1);
    for (let k = 0; k < count; k++) idx[ids.a[k]] = k;
    lookup = (id) => (id >= 0 && id <= maxId ? idx[id] : -1);
  } else {
    const m = new Map();
    for (let k = 0; k < count; k++) m.set(ids.a[k], k);
    lookup = (id) => m.get(id) ?? -1;
  }
  return {
    bytes, count, dataStmt, typeNames, lookup,
    starts: starts.a, ends: ends.a, ids: ids.a, types: types.a, args: args.a,
  };
}

// ─── argument helpers ───────────────────────────────────────────────────────
// top-level argument ranges [s, e) of entry k; .close = index of the outer ")"
function splitArgs(X, k) {
  const b = X.bytes, s = X.args[k], e = X.ends[k];
  const out = [];
  let depth = 0, inStr = false, a = s + 1;
  for (let i = s; i < e; i++) {
    const c = b[i];
    if (inStr) { if (c === QUOTE) inStr = false; continue; }
    if (c === QUOTE) { inStr = true; continue; }
    if (c === LP) { depth++; continue; }
    if (c === RP) {
      depth--;
      if (depth === 0) { out.push([a, i]); out.close = i; return out; }
      continue;
    }
    if (c === COMMA && depth === 1) { out.push([a, i]); a = i + 1; }
  }
  out.close = e;
  return out;
}

// every "#123" outside strings in buf[s, e)
function refsIn(buf, s, e, cb) {
  let inStr = false;
  for (let i = s; i < e; i++) {
    const b = buf[i];
    if (inStr) { if (b === QUOTE) inStr = false; continue; }
    if (b === QUOTE) { inStr = true; continue; }
    if (b !== HASH) continue;
    let v = 0, j = i + 1;
    while (j < e && isDigit(buf[j])) { v = v * 10 + (buf[j] - 48); j++; }
    if (j > i + 1) cb(v);
    i = j - 1;
  }
}
function argIds(X, rng) {
  const out = [];
  if (rng) refsIn(X.bytes, rng[0], rng[1], (id) => out.push(id));
  return out;
}
function argRef(X, rng) {
  let r = -1;
  if (rng) refsIn(X.bytes, rng[0], rng[1], (id) => { if (r < 0) r = id; });
  return r;
}
const listStr = (ids) => "(" + ids.map((i) => "#" + i).join(",") + ")";

// GlobalId of an IfcRoot entry (first argument), without a full split
function fastGuid(X, k) {
  const b = X.bytes, e = X.ends[k];
  const i = skipTrivia(b, X.args[k] + 1, e);
  if (b[i] !== QUOTE) return null;
  let j = i + 1;
  while (j < e && b[j] !== QUOTE) j++;
  return j - i - 1 === 22 ? latin1(b, i + 1, j) : null;
}

// ─── GlobalId generation (IFC base64, 22 chars) ─────────────────────────────
const B64 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_$";
function newIfcGuid() {
  const r = new Uint8Array(16);
  crypto.getRandomValues(r);
  r[6] = (r[6] & 0x0f) | 0x40;
  r[8] = (r[8] & 0x3f) | 0x80;
  let n = 0n;
  for (const x of r) n = (n << 8n) | BigInt(x);
  let s = "";
  for (let i = 21; i >= 0; i--) s += B64[Number((n >> BigInt(6 * i)) & 63n)];
  return s;
}

// ─── header ─────────────────────────────────────────────────────────────────
function stepString(s) {
  let out = "";
  for (const ch of String(s || "")) {
    const c = ch.codePointAt(0);
    if (c === 39) out += "''";
    else if (c === 92) out += "\\\\";
    else if (c >= 32 && c <= 126) out += ch;
    else if (c <= 0xffff) out += "\\X2\\" + c.toString(16).toUpperCase().padStart(4, "0") + "\\X0\\";
    else out += "\\X4\\" + c.toString(16).toUpperCase().padStart(8, "0") + "\\X0\\";
  }
  return out;
}
function rewriteHeader(head, outName) {
  if (!outName) return head;
  const re = /FILE_NAME\s*\(\s*'(?:[^']|'')*'\s*,\s*'(?:[^']|'')*'/i;
  const stamp = new Date().toISOString().slice(0, 19);
  return head.replace(re, `FILE_NAME('${stepString(outName)}','${stamp}'`);
}

// ─── relationship table ─────────────────────────────────────────────────────
// Argument positions are identical in IFC2X3, IFC4 and IFC4X3.
const REL_SPECS = {
  IFCRELCONTAINEDINSPATIALSTRUCTURE: { kind: "contain", list: 4, one: 5 },
  IFCRELREFERENCEDINSPATIALSTRUCTURE: { kind: "listToOne", list: 4, one: 5 },
  IFCRELAGGREGATES: { kind: "aggregate", one: 4, list: 5 },
  IFCRELNESTS: { kind: "oneToList", one: 4, list: 5 },
  IFCRELCOVERSBLDGELEMENTS: { kind: "oneToList", one: 4, list: 5 },
  IFCRELCOVERSSPACES: { kind: "oneToList", one: 4, list: 5 },
  IFCRELDEFINESBYTYPE: { kind: "define", list: 4, one: 5, opt: "types" },
  IFCRELDEFINESBYPROPERTIES: { kind: "define", list: 4, one: 5, opt: "props" },
  IFCRELASSOCIATESMATERIAL: { kind: "define", list: 4, one: 5, opt: "materials" },
  IFCRELASSOCIATESCLASSIFICATION: { kind: "define", list: 4, one: 5 },
  IFCRELASSOCIATESDOCUMENT: { kind: "define", list: 4, one: 5 },
  IFCRELASSOCIATESLIBRARY: { kind: "define", list: 4, one: 5 },
  IFCRELVOIDSELEMENT: { kind: "void", a: 4, b: 5 },   // host, opening
  IFCRELFILLSELEMENT: { kind: "fill", a: 4, b: 5 },   // opening, filler
  IFCRELCONNECTSPATHELEMENTS: { kind: "pair", a: 5, b: 6 },
  IFCRELCONNECTSELEMENTS: { kind: "pair", a: 5, b: 6 },
  IFCRELCONNECTSWITHREALIZINGELEMENTS: { kind: "pair", a: 5, b: 6 },
};
function relSpec(name) {
  if (REL_SPECS[name]) return REL_SPECS[name];
  if (name.startsWith("IFCRELSPACEBOUNDARY")) return { kind: "pair", a: 4, b: 5 };
  return null;
}

// ─── extract ────────────────────────────────────────────────────────────────
export function extractIfcSubset(input, selectedIds, options = {}, hooks = {}) {
  const t0 = now();
  const o = { ...DEFAULTS, ...options };
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  let lastPct = -1, lastPhase = "";
  const progress = (p, phase) => {
    const pct = Math.round(p * 100);
    if (pct === lastPct && phase === lastPhase) return;
    lastPct = pct; lastPhase = phase;
    hooks.onProgress?.(Math.max(0, Math.min(1, p)), phase);
  };
  const ms = {};

  // 1. index ------------------------------------------------------------------
  let t = now();
  const X = indexStep(bytes, (p) => progress(p * 0.45, "Indexing"));
  if (X.dataStmt < 0 || !X.count) throw new Error("Not a readable IFC file: no DATA section.");
  const { lookup, typeNames, types } = X;
  const typeOfK = (k) => typeNames[types[k]];
  ms.index = now() - t;

  // 2. relationships ----------------------------------------------------------
  t = now();
  progress(0.46, "Reading relationships");
  const specByType = typeNames.map((n) => (n.startsWith("IFCREL") ? relSpec(n) || "skip" : null));
  const skippedRel = new Map();
  const rels = [];
  const containByChild = new Map(), aggByChild = new Map(), aggByParent = new Map();
  const voidsByHost = new Map(), voidsByOpening = new Map(), fillsByFiller = new Map();
  const pushMap = (m, key, v) => { const a = m.get(key); if (a) a.push(v); else m.set(key, [v]); };

  for (let k = 0; k < X.count; k++) {
    const spec = specByType[types[k]];
    if (!spec) continue;
    if (spec === "skip") {
      const nm = typeOfK(k);
      skippedRel.set(nm, (skippedRel.get(nm) || 0) + 1);
      continue;
    }
    const a = splitArgs(X, k);
    const r = { k, spec };
    if (spec.list !== undefined) {
      r.list = argIds(X, a[spec.list]);
      r.one = argRef(X, a[spec.one]);
      r.listArg = spec.list;
    } else {
      r.a = argRef(X, a[spec.a]);
      r.b = argRef(X, a[spec.b]);
    }
    rels.push(r);
    if (spec.kind === "contain") for (const c of r.list) containByChild.set(c, r.one);
    else if (spec.kind === "aggregate") {
      for (const c of r.list) { aggByChild.set(c, r.one); pushMap(aggByParent, r.one, c); }
    } else if (spec.kind === "void") { pushMap(voidsByHost, r.a, r.b); voidsByOpening.set(r.b, r.a); }
    else if (spec.kind === "fill") fillsByFiller.set(r.b, r.a);
  }
  ms.relations = now() - t;

  // 3. resolve the selection (expressID, GlobalId fallback) --------------------
  t = now();
  progress(0.55, "Resolving selection");
  const ids = Array.from(selectedIds || []).map(Number);
  const guids = Array.isArray(o.guids) ? o.guids : null;
  const sel = new Set();
  let byGuid = null, mismatched = 0, missing = 0;
  for (let i = 0; i < ids.length; i++) {
    const g = guids ? guids[i] : null;
    const k = lookup(ids[i]);
    if (k >= 0 && (!g || fastGuid(X, k) === g)) { sel.add(ids[i]); continue; }
    mismatched++;
    if (g) {
      if (!byGuid) {
        byGuid = new Map();
        for (let kk = 0; kk < X.count; kk++) {
          const gg = fastGuid(X, kk);
          if (gg) byGuid.set(gg, kk);
        }
      }
      const kk = byGuid.get(g);
      if (kk !== undefined) { sel.add(X.ids[kk]); continue; }
    }
    missing++;
  }
  if (!sel.size) throw new Error(`None of the ${ids.length} selected elements were found in the IFC file.`);

  // 4. kept objects -----------------------------------------------------------
  const P = new Set();
  // selection + aggregate parts (stair -> flights, curtain wall -> plates)
  const stack = [...sel];
  while (stack.length) {
    const id = stack.pop();
    if (P.has(id)) continue;
    P.add(id);
    for (const c of aggByParent.get(id) || []) if (!P.has(c)) stack.push(c);
  }
  // doors / windows: optionally their host (the opening follows the host
  // below). A lone opening without its host is an orphan that other
  // viewers flag as unreferenced, so openings never travel on their own.
  let openingsAdded = 0, hostsAdded = 0;
  if (o.hosts) {
    for (const id of [...P]) {
      const opening = fillsByFiller.get(id);
      if (opening === undefined) continue;
      const host = voidsByOpening.get(opening);
      if (host !== undefined && !P.has(host)) { P.add(host); hostsAdded++; }
    }
  }
  // kept hosts keep their holes
  for (const id of [...P]) {
    for (const op of voidsByHost.get(id) || []) {
      if (!P.has(op)) { P.add(op); openingsAdded++; }
    }
  }
  // spatial chain up to the project
  const ancestors = new Set();
  for (const id of [...P]) {
    let cur = id, guard = 0;
    while (guard++ < 64) {
      const parent = containByChild.has(cur) ? containByChild.get(cur) : aggByChild.get(cur);
      if (parent === undefined || parent < 0) break;
      if (P.has(parent)) break; // already kept: its own chain is (or will be) walked
      P.add(parent);
      ancestors.add(parent);
      cur = parent;
    }
  }
  const projects = [];
  for (let k = 0; k < X.count; k++) if (typeOfK(k) === "IFCPROJECT") { projects.push(k); P.add(X.ids[k]); }

  // 5. edits ------------------------------------------------------------------
  const edits = new Map(); // k -> Map(argIndex -> text)
  const setEdit = (k, i, text) => {
    let m = edits.get(k);
    if (!m) { m = new Map(); edits.set(k, m); }
    m.set(i, text);
  };
  // ancestors are shells: keep placement, drop geometry (site terrain, ...)
  for (const id of ancestors) {
    const k = lookup(id);
    if (k < 0 || typeOfK(k) === "IFCPROJECT") continue;
    if (splitArgs(X, k).length > 6) setEdit(k, 6, "$");
  }

  // relationships: both ends must survive, lists filtered
  const keptRels = [];
  let relsEdited = 0;
  const keepListRel = (r, filtered) => {
    if (filtered.length !== r.list.length) { setEdit(r.k, r.listArg, listStr(filtered)); relsEdited++; }
    keptRels.push(r.k);
  };
  const keptTypes = new Set();
  if (o.types) {
    for (const r of rels) {
      if (r.spec.opt !== "types") continue;
      const f = r.list.filter((id) => P.has(id));
      if (!f.length) continue;
      keepListRel(r, f);
      if (r.one >= 0) keptTypes.add(r.one);
    }
  }
  const owner = (id) => P.has(id) || keptTypes.has(id);
  for (const r of rels) {
    const { kind, opt } = r.spec;
    if (opt === "types") continue;
    if (kind === "contain" || kind === "listToOne" || kind === "aggregate" || kind === "oneToList") {
      if (!P.has(r.one)) continue;
      const f = r.list.filter((id) => P.has(id));
      if (f.length) keepListRel(r, f);
    } else if (kind === "define") {
      if (opt && !o[opt]) continue;
      const f = r.list.filter(owner);
      if (f.length) keepListRel(r, f);
    } else if (P.has(r.a) && P.has(r.b)) {
      keptRels.push(r.k);
    }
  }
  ms.select = now() - t;

  // 6. forward closure --------------------------------------------------------
  t = now();
  progress(0.6, "Collecting dependencies");
  const b = X.bytes;
  const keep = new Uint8Array(X.count);
  const queue = [];
  let danglingSource = 0;
  const mark = (k) => { if (k >= 0 && !keep[k]) { keep[k] = 1; queue.push(k); } };
  const forEachRef = (k, cb) => {
    const e = edits.get(k);
    if (!e) { refsIn(b, X.args[k], X.ends[k], cb); return; }
    const a = splitArgs(X, k);
    for (let i = 0; i < a.length; i++) {
      if (e.has(i)) { const u = toBytes(e.get(i)); refsIn(u, 0, u.length, cb); }
      else refsIn(b, a[i][0], a[i][1], cb);
    }
  };
  const drain = () => {
    while (queue.length) {
      const k = queue.pop();
      forEachRef(k, (id) => {
        const kk = lookup(id);
        if (kk >= 0) mark(kk); else danglingSource++;
      });
    }
  };
  for (const id of P) mark(lookup(id));
  for (const k of keptRels) mark(k);
  for (const k of projects) mark(k);
  drain();

  // 7. inverse pass: styles, layers, material colours, georeferencing ---------
  progress(0.7, "Collecting styles");
  const keptId = (id) => { const k = lookup(id); return k >= 0 && keep[k] === 1; };
  for (let k = 0; k < X.count; k++) {
    if (keep[k]) continue;
    const nm = typeOfK(k);
    if (nm === "IFCSTYLEDITEM") {
      const item = argRef(X, splitArgs(X, k)[0]);
      if (item >= 0 && keptId(item)) mark(k);
    } else if (nm === "IFCPRESENTATIONLAYERASSIGNMENT" || nm === "IFCPRESENTATIONLAYERWITHSTYLE") {
      const a = splitArgs(X, k);
      const items = argIds(X, a[2]);
      const f = items.filter(keptId);
      if (!f.length) continue;
      if (f.length !== items.length) setEdit(k, 2, listStr(f));
      mark(k);
    } else if (nm === "IFCMATERIALDEFINITIONREPRESENTATION") {
      const m = argRef(X, splitArgs(X, k)[3]);
      if (m >= 0 && keptId(m)) mark(k);
    } else if (nm === "IFCMAPCONVERSION" || nm === "IFCMAPCONVERSIONSCALED" || nm === "IFCRIGIDOPERATION") {
      const src = argRef(X, splitArgs(X, k)[0]);
      if (src >= 0 && keptId(src)) mark(k);
    }
  }
  drain();
  ms.closure = now() - t;

  // 8. fresh GlobalIds (optional) ---------------------------------------------
  if (!o.keepGuids) {
    for (let k = 0; k < X.count; k++) {
      if (keep[k] && fastGuid(X, k)) setEdit(k, 0, `'${newIfcGuid()}'`);
    }
  }

  // 9. write: size pass, then copy pass ---------------------------------------
  t = now();
  progress(0.75, "Writing");
  const head = toBytes(rewriteHeader(latin1(b, 0, X.dataStmt), o.outName));
  const dataOpen = toBytes("DATA;\n");
  const tail = toBytes("ENDSEC;\nEND-ISO-10303-21;\n");
  const built = new Map();
  const buildEdited = (k, e) => {
    const a = splitArgs(X, k);
    let s = latin1(b, X.starts[k], X.args[k] + 1);
    for (let i = 0; i < a.length; i++) {
      if (i) s += ",";
      s += e.has(i) ? e.get(i) : latin1(b, a[i][0], a[i][1]);
    }
    s += latin1(b, a.close, X.ends[k] + 1);
    return toBytes(s);
  };

  let size = head.length + dataOpen.length + tail.length;
  let keptCount = 0, dangling = 0;
  const step = Math.max(1, Math.floor(X.count / 50));
  for (let k = 0; k < X.count; k++) {
    if (!keep[k]) continue;
    keptCount++;
    const e = edits.get(k);
    if (e) { const u = buildEdited(k, e); built.set(k, u); size += u.length + 1; }
    else size += X.ends[k] - X.starts[k] + 2;
    forEachRef(k, (id) => { if (!keptId(id)) dangling++; });
    if (k % step === 0) progress(0.75 + (k / X.count) * 0.12, "Checking references");
  }

  const out = new Uint8Array(size);
  let off = 0;
  out.set(head, off); off += head.length;
  out.set(dataOpen, off); off += dataOpen.length;
  for (let k = 0; k < X.count; k++) {
    if (!keep[k]) continue;
    const u = built.get(k);
    if (u) { out.set(u, off); off += u.length; }
    else { const s = X.starts[k], e = X.ends[k] + 1; out.set(b.subarray(s, e), off); off += e - s; }
    out[off++] = NL;
    if (k % step === 0) progress(0.87 + (k / X.count) * 0.12, "Writing");
  }
  out.set(tail, off); off += tail.length;
  ms.write = now() - t;

  // 10. stats -----------------------------------------------------------------
  const byClass = {};
  for (const id of sel) {
    const k = lookup(id);
    const nm = k >= 0 ? typeOfK(k) : "?";
    byClass[nm] = (byClass[nm] || 0) + 1;
  }
  for (const key of Object.keys(ms)) ms[key] = Math.round(ms[key]);
  ms.total = Math.round(now() - t0);
  progress(1, "Done");

  return {
    bytes: off === out.length ? out : out.subarray(0, off),
    stats: {
      build: IFC_EXTRACT_BUILD,
      requested: ids.length,
      selected: sel.size,
      idMode: mismatched ? "guid-fallback" : "express",
      mismatched,
      missing,
      byClass,
      keptObjects: P.size,
      ancestors: ancestors.size,
      openingsAdded,
      hostsAdded,
      relsKept: keptRels.length,
      relsEdited,
      relTypesDropped: Object.fromEntries(skippedRel),
      sourceEntities: X.count,
      keptEntities: keptCount,
      dangling,
      danglingSource,
      bytesIn: bytes.length,
      bytesOut: off,
      ms,
    },
  };
}
