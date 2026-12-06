// ============================================================
// rel-engine.js — Model Relationships: pure logic (R2)
//
// No DOM, no persistence, no geometry. Input: the clash sets stored by
// cls-store (guid pairs + metadata). Output: guid-indexed relationship
// structures and, in later phases, the three scenario evaluators.
// Everything here is headless-testable.
// ============================================================

import { pairKeyOf, splitPairKey } from "./cls-store.js";

export { pairKeyOf, splitPairKey };

// countable = the clash still exists physically. Resolved means the
// geometry no longer intersects; Accepted still intersects, so it counts.
export function isCountableClash(c, minDepth = 0) {
  if (!c) return false;
  if (c.status === "Resolved") return false;
  if (minDepth > 0 && !(Number(c.depth) >= minDepth)) return false;
  return true;
}

// ------------------------------------------------------------
// guid index: for one clash set (one model pair), map each side's guid
// to its countable clashes with a light record per hit:
//   { num, key, depth, status, other: { guid, name, cls } }
// Output shape per set: { pairKey, a: Map, b: Map }
// ------------------------------------------------------------
export function indexClashSet(set, { minDepth = 0 } = {}) {
  const a = new Map();
  const b = new Map();
  const push = (map, guid, rec) => {
    if (!guid) return;
    if (!map.has(guid)) map.set(guid, []);
    map.get(guid).push(rec);
  };
  const clashes =
    set?.clashes instanceof Map ? [...set.clashes.values()] : set?.clashes || [];
  for (const c of clashes) {
    if (!isCountableClash(c, minDepth)) continue;
    const base = { num: c.num, key: c.key, depth: c.depth, status: c.status };
    push(a, c.a?.guid, {
      ...base,
      selfCls: String(c.a?.cls || "").toUpperCase(),
      selfName: c.a?.name || "",
      other: { guid: c.b?.guid, name: c.b?.name, cls: c.b?.cls },
    });
    push(b, c.b?.guid, {
      ...base,
      selfCls: String(c.b?.cls || "").toUpperCase(),
      selfName: c.b?.name || "",
      other: { guid: c.a?.guid, name: c.a?.name, cls: c.a?.cls },
    });
  }
  return {
    pairKey: set?.pairKey || "",
    // explicit side names when the set carries them (stored since the
    // side-order fix); legacy sets fall back to pairKey order in sideOf
    sideA: set?.sideA || "",
    sideB: set?.sideB || "",
    a, b,
  };
}

// index MANY sets at once: Map(pairKey -> indexed set)
export function buildGuidIndex(sets, opts = {}) {
  const out = new Map();
  for (const s of sets || []) {
    const idx = indexClashSet(s, opts);
    if (idx.pairKey) out.set(idx.pairKey, idx);
  }
  return out;
}

// which side of an indexed pair belongs to a given model file name;
// returns the Map(guid -> hits) or null when the model is not in the pair
export function sideOf(indexedSet, fileName) {
  if (!indexedSet) return null;
  // clash records keep the RUN order, which the set names explicitly;
  // pairKey order is only a legacy fallback (pre-fix records)
  if (indexedSet.sideA || indexedSet.sideB) {
    if (indexedSet.sideA === fileName) return indexedSet.a;
    if (indexedSet.sideB === fileName) return indexedSet.b;
    return null;
  }
  const { a, b } = splitPairKey(indexedSet.pairKey);
  if (a === fileName) return indexedSet.a;
  if (b === fileName) return indexedSet.b;
  return null;
}

// ------------------------------------------------------------
// prerequisites: each scenario declares the matrix pairs it needs.
// The panel compares them against the pairs that actually have a stored
// clash set and reports the missing ones instead of running silently.
// ------------------------------------------------------------
// every role can hold SEVERAL models (projects with several buildings);
// singular legacy values are accepted transparently
export function asModels(v) {
  return Array.isArray(v) ? v.filter(Boolean) : v ? [v] : [];
}
function crossPairs(listA, listB) {
  const out = new Set();
  for (const a of asModels(listA))
    for (const b of asModels(listB))
      if (a && b && a !== b) out.add(pairKeyOf(a, b));
  return [...out];
}
export function requiredPairsS1(roles) {
  return crossPairs(roles?.hosts ?? roles?.host, roles?.targets);
}
export function requiredPairsS2(roles) {
  return crossPairs(
    roles?.parentModels ?? roles?.parentModel,
    roles?.childModels ?? roles?.childModel,
  );
}
export function requiredPairsS3(roles) {
  const pipes = roles?.pipes ?? roles?.pipe;
  return [
    ...crossPairs(pipes, roles?.walls ?? roles?.wall),
    ...crossPairs(pipes, roles?.hosts ?? roles?.host),
  ];
}

// clash sets stored before the explicit-side fix cannot distinguish which
// model a clash side belongs to; direction-sensitive analyses must ask for
// a Force re-run of those pairs instead of guessing
export function pairsMissingSideInfo(sets, pairKeys) {
  const want = new Set(pairKeys || []);
  const out = [];
  for (const s of sets || []) {
    if (!want.has(s.pairKey)) continue;
    if (!s.sideA && !s.sideB) out.push(s.pairKey);
  }
  return out;
}

// required pairKeys that have NO stored clash set yet
export function missingPairs(requiredKeys, sets) {
  const have = new Set((sets || []).map((s) => s.pairKey));
  return (requiredKeys || []).filter((k) => !have.has(k));
}

// fingerprints of the sets a result was computed from: a result is stale
// when any underlying set changed (re-run, import, status edits excluded
// on purpose: status changes do not move geometry)
export function setFingerprints(sets, pairKeys) {
  const want = new Set(pairKeys || []);
  const out = {};
  for (const s of sets || []) {
    if (!want.has(s.pairKey)) continue;
    out[s.pairKey] = `${s.ranAt || 0}:${s.clashes?.size ?? (s.clashes?.length || 0)}`;
  }
  return out;
}
export function isResultStale(result, sets) {
  if (!result?.fingerprints) return true;
  const current = setFingerprints(sets, Object.keys(result.fingerprints));
  for (const [k, v] of Object.entries(result.fingerprints))
    if (current[k] !== v) return true;
  return false;
}

// ------------------------------------------------------------
// classes ACTUALLY CLASHING between two model groups: feeds the
// parent/child class dropdowns so only meaningful choices appear.
// Returns [{ name, count }] where count = distinct clashing elements of
// that class on the "models" side, sorted by count.
// ------------------------------------------------------------
export function clashingClasses(sets, models, otherModels, { minDepth = 0 } = {}) {
  const mine = new Set(asModels(models));
  const others = new Set(asModels(otherModels));
  if (!mine.size || !others.size) return [];
  const guidsByCls = new Map(); // cls -> Set(model + guid)
  for (const s of sets || []) {
    const sa = s.sideA || splitPairKey(s.pairKey).a;
    const sb = s.sideB || splitPairKey(s.pairKey).b;
    let myFile = null;
    if (mine.has(sa) && others.has(sb)) myFile = sa;
    else if (mine.has(sb) && others.has(sa)) myFile = sb;
    else continue;
    const idx = indexClashSet(s, { minDepth });
    const side = sideOf(idx, myFile);
    if (!side) continue;
    for (const [guid, hits] of side) {
      const cls = hits[0]?.selfCls || "";
      if (!cls) continue;
      if (!guidsByCls.has(cls)) guidsByCls.set(cls, new Set());
      guidsByCls.get(cls).add(myFile + "\u0000" + guid);
    }
  }
  return [...guidsByCls.entries()]
    .map(([name, set]) => ({ name, count: set.size }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

// ------------------------------------------------------------
// Scenario 1: opening usage by discipline
// For every void guid of the host model: which target disciplines clash
// with it. Inputs are pre-indexed sets (buildGuidIndex with minDepth
// already applied) plus the role assignment and a fileName->discipline map.
// voidClasses filters the HOST side by clash-recorded class when known;
// an empty filter accepts every host element that appears in the sets.
// Returns rows ready for the ext_ writer.
// ------------------------------------------------------------
export function evaluateScenario1({ roles, guidIndex, disciplineOf = {} }) {
  const hosts = asModels(roles?.hosts ?? roles?.host);
  const targets = asModels(roles?.targets);
  if (!hosts.length || !targets.length) return { rows: [], pairKeys: [] };
  const voidClasses = new Set(
    (roles.voidClasses || []).map((c) => String(c).toUpperCase()).filter(Boolean),
  );

  // (host, void guid) -> { disciplines:Set, hits:number, refs:Set, cls }
  const acc = new Map();
  const pairKeys = [];
  for (const host of hosts) {
    for (const target of targets) {
      if (!target || target === host) continue;
      const pk = pairKeyOf(host, target);
      const idx = guidIndex.get(pk);
      if (!idx) continue;
      pairKeys.push(pk);
      const side = sideOf(idx, host);
      if (!side) continue;
      const disc = String(disciplineOf[target] || "").toUpperCase() || target;
      for (const [guid, hits] of side) {
        for (const h of hits) {
          if (voidClasses.size && h.selfCls && !voidClasses.has(h.selfCls)) continue;
          const key = host + "\u0000" + guid;
          if (!acc.has(key))
            acc.set(key, { host, guid, disciplines: new Set(), hits: 0, refs: new Set(), cls: h.selfCls || "" });
          const a = acc.get(key);
          if (!a.cls && h.selfCls) a.cls = h.selfCls;
          a.disciplines.add(disc);
          a.hits++;
          if (h.num) a.refs.add("#" + h.num);
        }
      }
    }
  }

  const rows = [...acc.values()].map((a) => ({
    modelFileName: a.host,
    guid: a.guid,
    cls: a.cls || "",
    values: {
      UsedBy: [...a.disciplines].sort().join(", "),
      HitCount: a.hits,
      ClashRefs: [...a.refs].sort((x, y) =>
        Number(x.slice(1)) - Number(y.slice(1)),
      ).join(", "),
    },
  }));
  return { rows, pairKeys: [...new Set(pairKeys)] };
}

// ------------------------------------------------------------
// Scenario 3: pipe wall/opening count check
// Per pipe guid: N = distinct walls it clashes, M = distinct openings it
// traverses. N == M writes Pass, anything else Fail (missing opening when
// N > M, opening without a wall behind it when M > N). Pipes touching
// neither walls nor openings never appear in the clash data and are
// intentionally not listed.
// ------------------------------------------------------------
export function evaluateScenario3({ roles, guidIndex }) {
  const pipes = asModels(roles?.pipes ?? roles?.pipe);
  const walls = asModels(roles?.walls ?? roles?.wall);
  const hosts = asModels(roles?.hosts ?? roles?.host);
  if (!pipes.length || !walls.length || !hosts.length)
    return { rows: [], pairKeys: [] };
  const pipeClasses = new Set(
    (roles.pipeClasses || []).map((c) => String(c).toUpperCase()).filter(Boolean),
  );
  // structural classes that count as "wall" hits (beams, columns, slabs,
  // walls by default); empty = every class on the ARC side counts
  const wallClasses = new Set(
    (roles.wallClasses || []).map((c) => String(c).toUpperCase()).filter(Boolean),
  );

  const pairKeys = new Set();
  const rows = [];
  for (const pipe of pipes) {
    // union the pipe's hits across EVERY wall model / EVERY void model
    const wallHits = new Map(); // pipe guid -> hits
    const voidHits = new Map();
    const gather = (others, into, otherClassFilter = null) => {
      for (const other of others) {
        if (!other || other === pipe) continue;
        const pk = pairKeyOf(pipe, other);
        const idx = guidIndex.get(pk);
        if (!idx) continue;
        pairKeys.add(pk);
        const side = sideOf(idx, pipe);
        if (!side) continue;
        for (const [guid, hits] of side) {
          const use = otherClassFilter?.size
            ? hits.filter((h) => otherClassFilter.has(String(h.other?.cls || "").toUpperCase()))
            : hits;
          if (!use.length) continue;
          if (!into.has(guid)) into.set(guid, []);
          // prefix the opposing guid with its model: distinct counts must
          // not collapse identical guids from two different buildings
          into.get(guid).push(...use.map((h) => ({ ...h, otherKey: other + "\u0000" + (h.other?.guid || "") })));
        }
      }
    };
    gather(walls, wallHits, wallClasses);
    gather(hosts, voidHits);

    const guids = new Set([...wallHits.keys(), ...voidHits.keys()]);
    for (const guid of guids) {
      const wHits = wallHits.get(guid) || [];
      const vHits = voidHits.get(guid) || [];
      const cls = wHits[0]?.selfCls || vHits[0]?.selfCls || "";
      if (pipeClasses.size && cls && !pipeClasses.has(cls)) continue;
      const wallsSet = new Set();
      const voidsSet = new Set();
      const refs = new Set();
      for (const h of wHits) {
        if (h.other?.guid) wallsSet.add(h.otherKey);
        if (h.num) refs.add(h.num);
      }
      for (const h of vHits) {
        if (h.other?.guid) voidsSet.add(h.otherKey);
        if (h.num) refs.add(h.num);
      }
      const N = wallsSet.size;
      const M = voidsSet.size;
      rows.push({
        modelFileName: pipe,
        guid,
        cls,
        values: {
          WallHits: N,
          OpeningHits: M,
          Check: N === M ? "Pass" : "Fail",
          ClashRefs: [...refs].sort((a, b) => a - b).map((n) => "#" + n).join(", "),
        },
      });
    }
  }
  return { rows, pairKeys: [...pairKeys] };
}

// ------------------------------------------------------------
// Scenario 2 association: child element -> clashing parent element(s)
// Generic inheritance link: any child class in the child model adopts
// attributes from any parent class it clashes with in the parent model
// (wall -> opening is just the classic case). Returns, per child guid,
// the parent guids and clash refs. Property reading happens in the panel.
// ------------------------------------------------------------
export function evaluateScenario2Assoc({ roles, guidIndex }) {
  const parents = asModels(roles?.parentModels ?? roles?.parentModel);
  const children = asModels(roles?.childModels ?? roles?.childModel);
  if (!parents.length || !children.length) return { assoc: [], pairKeys: [] };
  const wantChild = String(roles.childClass || "").toUpperCase();
  const wantParent = String(roles.parentClass || "").toUpperCase();

  const pairKeys = new Set();
  const acc = new Map(); // childModel + guid -> entry
  for (const child of children) {
    for (const parent of parents) {
      if (!parent || parent === child) continue;
      const pk = pairKeyOf(parent, child);
      const idx = guidIndex.get(pk);
      if (!idx) continue;
      pairKeys.add(pk);
      const side = sideOf(idx, child);
      if (!side) continue;
      for (const [guid, hits] of side) {
        for (const h of hits) {
          if (wantChild && h.selfCls && h.selfCls !== wantChild) continue;
          const otherCls = String(h.other?.cls || "").toUpperCase();
          if (wantParent && otherCls && otherCls !== wantParent) continue;
          if (!h.other?.guid) continue;
          const key = child + "\u0000" + guid;
          if (!acc.has(key))
            acc.set(key, { childModel: child, guid, cls: h.selfCls || "", parents: new Map(), refs: new Set() });
          const e = acc.get(key);
          if (!e.cls && h.selfCls) e.cls = h.selfCls;
          // parent reference keeps ITS model: property reads happen per model
          e.parents.set(parent + "\u0000" + h.other.guid, { model: parent, guid: h.other.guid });
          if (h.num) e.refs.add(h.num);
        }
      }
    }
  }

  const assoc = [...acc.values()].map((e) => ({
    childModel: e.childModel,
    guid: e.guid,
    cls: e.cls,
    parents: [...e.parents.values()],
    refs: [...e.refs].sort((a, b) => a - b).map((n) => "#" + n),
  }));
  return { assoc, pairKeys: [...pairKeys] };
}

// ------------------------------------------------------------
// S4 Elements in rooms (pure part). The geometry run (rel-rooms.js)
// yields one hit per verified room/element contact or containment:
//   { roomModel, roomGuid, roomLocalId, childModel, childGuid, childCls,
//     volume, part: box of the element part inside the room (room space),
//     point: the element's bottom centre (room space) }
// Scene units are meters, Y is up.
// ------------------------------------------------------------
export function bottomCentre(box) {
  const h = Math.max(0, box.max.y - box.min.y);
  return {
    x: (box.min.x + box.max.x) / 2,
    y: box.min.y + Math.min(0.05, h / 2), // just above the base: never ON the floor face
    z: (box.min.z + box.max.z) / 2,
  };
}
export function pointInBox(p, b, eps = 0.02) {
  return !!p && !!b && p.x >= b.min.x - eps && p.x <= b.max.x + eps &&
    p.y >= b.min.y - eps && p.y <= b.max.y + eps && p.z >= b.min.z - eps && p.z <= b.max.z + eps;
}
// element key -> { childModel, guid, cls, rooms[{model, guid, localId, volume, holdsPoint}], main }
// main room: the room whose element part holds the bottom centre (largest
// volume wins a tie); none holds it -> the room with the largest volume.
export function assignRooms(hits) {
  const byEl = new Map();
  for (const h of hits || []) {
    if (!h || !h.childGuid || !h.roomGuid) continue;
    const k = h.childModel + "\u0000" + h.childGuid;
    if (!byEl.has(k)) byEl.set(k, { childModel: h.childModel, guid: h.childGuid, cls: h.childCls || "", rooms: new Map() });
    const e = byEl.get(k);
    const rk = h.roomModel + "\u0000" + h.roomGuid;
    const prev = e.rooms.get(rk);
    const holds = pointInBox(h.point, h.part);
    const vol = Number(h.volume) || 0;
    if (!prev) e.rooms.set(rk, { model: h.roomModel, guid: h.roomGuid, localId: h.roomLocalId, volume: vol, holdsPoint: holds });
    else { prev.volume = Math.max(prev.volume, vol); prev.holdsPoint = prev.holdsPoint || holds; }
  }
  for (const e of byEl.values()) {
    const rooms = [...e.rooms.values()].sort((a, b) => b.volume - a.volume || (a.guid < b.guid ? -1 : 1));
    e.main = rooms.find((r) => r.holdsPoint) || rooms[0] || null;
    // main first, the others by overlap
    e.rooms = e.main ? [e.main, ...rooms.filter((r) => r !== e.main)] : rooms;
  }
  return byEl;
}
// rows per IFC class for ExtPanel.writeSystemRows. children: every child
// element considered [{model, guid, cls}] (elements in no room included).
// roomValue(model, localId, path) -> value of a picked room attribute.
export function roomRows({ children, assigned, props = [], roomValue }) {
  const shortName = (p) => (String(p).includes(":::") ? String(p).slice(String(p).indexOf(":::") + 3) : String(p));
  const cols = props.map(shortName);
  const byCls = new Map();
  let inRoom = 0, noRoom = 0;
  const seen = new Set();
  for (const c of children || []) {
    if (!c || !c.guid) continue;
    const k = c.model + "\u0000" + c.guid;
    if (seen.has(k)) continue;
    seen.add(k);
    const e = assigned.get(k);
    const values = {};
    if (e && e.main) {
      inRoom++;
      values.RoomGUID = e.main.guid;
      props.forEach((p, i) => {
        const v = roomValue(e.main.model, e.main.localId, p);
        values[cols[i]] = v == null ? "" : v;
      });
      values.AllRooms = e.rooms.map((r) => {
        const v = props.length ? roomValue(r.model, r.localId, props[0]) : "";
        return v !== "" && v != null ? String(v) : r.guid;
      }).join(", ");
      values.RoomCount = e.rooms.length;
    } else {
      noRoom++;
      values.RoomGUID = "(no room)";
      cols.forEach((n) => { values[n] = ""; });
      values.AllRooms = "";
      values.RoomCount = 0;
    }
    const cls = c.cls || (e && e.cls) || "IFCBUILDINGELEMENTPROXY";
    if (!byCls.has(cls)) byCls.set(cls, []);
    byCls.get(cls).push({ modelFileName: c.model, guid: c.guid, values });
  }
  return { byCls, columns: ["RoomGUID", ...cols, "AllRooms", "RoomCount"], inRoom, noRoom };
}

// ------------------------------------------------------------
// S5 Room contents (pure part): the S4 hits read per ROOM. Every room the
// element touches counts it. One count + one list column per child class;
// every room gets a row (count 0 when empty) so rooms stay filterable.
// label(model, localId, guid) -> element label (picked attributes, else GUID)
// ------------------------------------------------------------
export function roomContentRows({ roomList, hits, classes, label }) {
  const clsList = [...new Set((classes || []).map((c) => String(c).toUpperCase()).filter(Boolean))];
  const columns = [];
  for (const c of clsList) columns.push(c + " count", c + " list");
  const byRoom = new Map(); // roomKey -> Map(cls -> Map(elementKey -> label))
  for (const h of hits || []) {
    if (!h || !h.roomGuid || !h.childGuid) continue;
    const cls = String(h.childCls || "").toUpperCase();
    if (!clsList.includes(cls)) continue;
    const rk = h.roomModel + "\u0000" + h.roomGuid;
    if (!byRoom.has(rk)) byRoom.set(rk, new Map());
    const m = byRoom.get(rk);
    if (!m.has(cls)) m.set(cls, new Map());
    const ek = h.childModel + "\u0000" + h.childGuid;
    if (!m.get(cls).has(ek)) {
      const l = label(h.childModel, h.childLocalId, h.childGuid);
      m.get(cls).set(ek, l !== "" && l != null ? String(l) : h.childGuid);
    }
  }
  const rows = [];
  let withContent = 0;
  const seen = new Set();
  for (const r of roomList || []) {
    const rk = r.model + "\u0000" + r.guid;
    if (!r.guid || seen.has(rk)) continue;
    seen.add(rk);
    const m = byRoom.get(rk);
    const values = {};
    let any = false;
    for (const c of clsList) {
      const labels = m && m.get(c) ? [...m.get(c).values()].sort((a, b) => a.localeCompare(b)) : [];
      values[c + " count"] = labels.length;
      values[c + " list"] = labels.join(", ");
      if (labels.length) any = true;
    }
    if (any) withContent++;
    rows.push({ modelFileName: r.model, guid: r.guid, values });
  }
  return { rows, columns, withContent, empty: rows.length - withContent };
}
