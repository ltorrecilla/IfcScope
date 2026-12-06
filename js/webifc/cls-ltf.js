// ==========================================
// liteAECO - CLASH <-> FEDERATION PRESET (M2, step 4 shared disciplines)
// save as js/webifc/cls-ltf.js
// ------------------------------------------
// Pure mapping between the .ltf clash block
// (discipline pairs; the .ltf field is `tag`)
// and the clash panel's session state
// (file-name pairKeys). No DOM, no I/O: the
// panel applies/collects, coo-cde writes.
//
// .ltf side                   panel side
//   clash.pairs [{a,b}]    ->  every file combination of
//                              discipline a x discipline b
//   clash.pairs [{a,b}]    <-  a discipline pair is stored only
//                              when EVERY combination is ticked;
//                              partial selections are reported
//   tolerance (mm)         <-> [data-tol] input (mm)
//   excludedClasses        <-> excludedCls set
//   skipClassPairs         <-> [data-skipcls] checkbox
//
// Shared disciplines: several models may carry the same discipline
// (campus: one ARC per building). Same-discipline file pairs
// (ARC-B1 x ARC-B2) can run but are never stored (schema: a != b).
// Pairs whose disciplines have no loaded model here are kept as they
// are on save (hidden or missing models cannot be edited from here).
//
// Per-pair tolerance overrides exist in the schema but the engine
// runs ONE tolerance per run: they surface as a note, never silently,
// and are preserved on save.
// ==========================================

import { pairKeyOf, splitPairKey } from "./cls-store.js";

const base = (p) => String(p || "").split("/").pop();
const disc = (t) => String(t || "").toUpperCase();
const dkey = (a, b) => (a < b ? a + "|" + b : b + "|" + a);

/** discipline -> [fileName] (every model of it). available: optional
 *  iterable of loaded file names; models not loaded are left out. */
export function ltfDisciplineMap(ltfModels, available) {
  const avail = available ? new Set([...available].map(String)) : null;
  const m = new Map();
  for (const md of ltfModels || []) {
    const d = disc(md?.tag);
    const f = base(md?.path);
    if (!d || !f) continue;
    if (avail && !avail.has(f)) continue;
    const list = m.get(d) || [];
    if (!list.includes(f)) list.push(f);
    m.set(d, list);
  }
  return m;
}

/** fileName -> discipline (inverse, for collecting the UI back). */
export function ltfFileDisciplineMap(ltfModels) {
  const m = new Map();
  for (const md of ltfModels || []) {
    const d = disc(md?.tag);
    const f = base(md?.path);
    if (d && f && !m.has(f)) m.set(f, d);
  }
  return m;
}

/** file names used by more than one .ltf model path (different folders).
 *  The viewer identifies models by file name: those collapse into one. */
export function basenameCollisions(ltfModels) {
  const paths = new Map();
  for (const md of ltfModels || []) {
    const f = base(md?.path);
    if (!f) continue;
    const s = paths.get(f) || new Set();
    s.add(String(md.path));
    paths.set(f, s);
  }
  return [...paths].filter(([, s]) => s.size > 1).map(([f]) => f);
}

/** every file pairKey of discipline a x discipline b (never a file with itself) */
function combos(dmap, a, b) {
  const out = [];
  for (const fa of dmap.get(a) || [])
    for (const fb of dmap.get(b) || []) if (fa !== fb) out.push(pairKeyOf(fa, fb));
  return [...new Set(out)];
}

/**
 * .ltf clash block -> panel preset.
 * Returns { toleranceMm, pairKeys, disciplinePairs, excludedClasses,
 *           skipClassPairs, notes }. Never throws.
 */
export function presetFromLtf(clash, ltfModels, available) {
  const out = {
    toleranceMm: 10,
    pairKeys: [],
    disciplinePairs: 0,
    excludedClasses: [],
    skipClassPairs: false,
    notes: [],
  };
  for (const f of basenameCollisions(ltfModels)) {
    out.notes.push("several models are named " + f + " (different folders); the viewer treats them as one model");
  }
  if (!clash || typeof clash !== "object") return out;
  if (Number.isFinite(clash.tolerance) && clash.tolerance > 0) out.toleranceMm = clash.tolerance;
  out.skipClassPairs = !!clash.skipClassPairs;
  out.excludedClasses = Array.isArray(clash.excludedClasses)
    ? clash.excludedClasses.map((c) => String(c).toUpperCase()).filter(Boolean)
    : [];
  const dmap = ltfDisciplineMap(ltfModels, available);
  const seen = new Set();
  for (const p of Array.isArray(clash.pairs) ? clash.pairs : []) {
    const a = disc(p?.a), b = disc(p?.b);
    const pks = a && b && a !== b ? combos(dmap, a, b) : [];
    if (!pks.length) {
      out.notes.push("discipline pair " + (p?.a || "?") + " x " + (p?.b || "?") + " has no loaded models in this federation");
      continue;
    }
    out.disciplinePairs++;
    for (const pk of pks) if (!seen.has(pk)) { seen.add(pk); out.pairKeys.push(pk); }
    if (Number.isFinite(p?.tolerance) && p.tolerance !== clash.tolerance) {
      out.notes.push("per-pair tolerance " + p.tolerance + " mm on " + p.a + " x " + p.b +
        " is not supported by the engine run; the global " + out.toleranceMm + " mm applies");
    }
  }
  return out;
}

/**
 * Panel state -> .ltf clash block.
 * ui: { toleranceMm, pairKeys, excludedClasses, skipClassPairs }
 * available: loaded file names; prevClash: the .ltf clash block on disk.
 * Returns { clash, noDiscipline[], sameDiscipline[], partial[{a,b,ticked,total}],
 *           kept, skippedPairs[] (all reasons, for older callers) }.
 */
export function clashBlockFromUi(ui, ltfModels, available, prevClash) {
  const fileDisc = ltfFileDisciplineMap(ltfModels);
  const dmap = ltfDisciplineMap(ltfModels, available);
  const ticked = new Set(ui?.pairKeys || []);
  const noDiscipline = [], sameDiscipline = [], partial = [];
  const groups = new Map();   // "A|B" -> [a, b]
  for (const pk of ticked) {
    const { a, b } = splitPairKey(pk);
    const da = fileDisc.get(a), db = fileDisc.get(b);
    if (!da || !db) { noDiscipline.push(a + " x " + b); continue; }
    if (da === db) { sameDiscipline.push(a + " x " + b); continue; }
    const k = dkey(da, db);
    if (!groups.has(k)) groups.set(k, da < db ? [da, db] : [db, da]);
  }
  // existing pair objects keep their extra fields (per-pair tolerance)
  const prevPairs = new Map();
  for (const p of Array.isArray(prevClash?.pairs) ? prevClash.pairs : []) {
    const a = disc(p?.a), b = disc(p?.b);
    if (a && b && a !== b && !prevPairs.has(dkey(a, b))) prevPairs.set(dkey(a, b), p);
  }
  const pairs = [];
  const stored = new Set();
  const push = (k, a, b) => {
    if (stored.has(k)) return;
    stored.add(k);
    const prev = prevPairs.get(k);
    pairs.push(prev ? Object.assign({}, prev, { a, b }) : { a, b });
  };
  for (const [k, [a, b]] of [...groups].sort((x, y) => (x[0] < y[0] ? -1 : 1))) {
    const all = combos(dmap, a, b);
    const n = all.filter((pk) => ticked.has(pk)).length;
    if (all.length && n === all.length) push(k, a, b);
    else partial.push({ a, b, ticked: n, total: all.length });
  }
  // pairs this viewer cannot see (a discipline with no loaded model) stay
  let kept = 0;
  for (const [k, p] of prevPairs) {
    const a = disc(p.a), b = disc(p.b);
    if (dmap.has(a) && dmap.has(b)) continue;
    const before = stored.size;
    push(k, a, b);
    if (stored.size > before) kept++;
  }
  const tol = Number(ui?.toleranceMm);
  return {
    clash: {
      tolerance: Number.isFinite(tol) && tol > 0 ? tol : 10,
      pairs,
      excludedClasses: (ui?.excludedClasses || []).map((c) => String(c).toUpperCase()).filter(Boolean),
      skipClassPairs: !!ui?.skipClassPairs,
    },
    noDiscipline, sameDiscipline, partial, kept,
    skippedPairs: [...noDiscipline, ...sameDiscipline, ...partial.map((p) => p.a + " x " + p.b)],
  };
}
