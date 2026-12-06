// ============================================================
// rel-rooms.js - Model Relationships S4 "Elements in rooms": geometry run
// ------------------------------------------------------------
// Rooms (IFCSPACE) never enter clash runs (cls-engine excludes them, the
// clash lists would drown). S4 runs the SAME engine separately, with rooms
// allowed, and keeps nothing as a clash set:
//   collect rooms of every room model + the picked classes of every child
//   model -> box phase -> geometry phase (contact or full containment,
//   parts thinner than the minimum depth ignored) -> one hit per room and
//   element, with the element part inside the room and the element's bottom
//   centre, both in the ROOM model's data space.
// Several room models and several child models are allowed; a model can be
// both (rooms and doors of one architectural model).
// Engine functions are injected, so the orchestration is node-testable.
// ============================================================

import { bottomCentre } from "./rel-engine.js";

function worldMatrix(model) {
  const o = model && model.object;
  if (!o || !o.matrixWorld) return null;
  try { o.updateMatrixWorld && o.updateMatrixWorld(true); } catch (e) { /* detached */ }
  return [...o.matrixWorld.elements];
}

async function classNames(model) {
  try { return Object.keys((await model.getItemsOfCategories([/^IFC/i])) || {}).map((n) => String(n).toUpperCase()); }
  catch (e) { return []; }
}

/**
 * roles: { roomModels[], childModels[], childClasses[] } (file names)
 * modelOf(fileName) -> fragments model or null
 * engine: { collectClashElements, runPairClash, pairTransform, applyMat4Point, CLS_EXCLUDED_CLASSES }
 * Returns { hits[], children[{model, guid, cls, localId}], rooms (count),
 *           roomList[{model, guid, localId}], missing[] }.
 */
export async function runRoomsScenario({ roles, modelOf, engine, minDepth = 0.005, onProgress = () => { }, token = {} }) {
  const tolerance = Math.max(0.001, Number(minDepth) || 0);
  const missing = [];
  const roomSets = [];
  let rooms = 0;
  const roomList = [];
  for (const f of roles.roomModels || []) {
    const model = modelOf(f);
    if (!model) { missing.push(f); continue; }
    onProgress(`Reading rooms of ${f}…`);
    // everything but IFCSPACE is excluded: only the rooms are collected
    const all = await classNames(model);
    const excl = new Set(all.filter((c) => c !== "IFCSPACE"));
    const items = (await engine.collectClashElements(model, { excludeClasses: excl })).filter((it) => it.cls === "IFCSPACE");
    rooms += items.length;
    for (const it of items) if (it.guid) roomList.push({ model: f, guid: it.guid, localId: it.localId });
    if (items.length) roomSets.push({ file: f, model, items });
    if (token.cancelled) return { cancelled: true, hits: [], children: [], rooms, roomList, missing };
  }
  const want = new Set((roles.childClasses || []).map((c) => String(c).toUpperCase()).filter(Boolean));
  const childSets = [];
  const children = [];
  for (const f of roles.childModels || []) {
    const model = modelOf(f);
    if (!model) { missing.push(f); continue; }
    onProgress(`Reading elements of ${f}…`);
    const all = await classNames(model);
    const excl = new Set([...engine.CLS_EXCLUDED_CLASSES, ...all.filter((c) => want.size && !want.has(c))]);
    excl.add("IFCSPACE");
    const items = await engine.collectClashElements(model, { excludeClasses: excl });
    if (items.length) childSets.push({ file: f, model, items, byLocal: new Map(items.map((it) => [it.localId, it])) });
    for (const it of items) if (it.guid) children.push({ model: f, guid: it.guid, cls: it.cls, localId: it.localId });
    if (token.cancelled) return { cancelled: true, hits: [], children, rooms, roomList, missing };
  }

  const hits = [];
  let n = 0;
  const total = roomSets.length * childSets.length;
  for (const R of roomSets) {
    for (const C of childSets) {
      n++;
      const head = `Rooms ${R.file} × ${C.file} (${n}/${total})`;
      // B (children) -> A (rooms) data space
      const T = engine.pairTransform(worldMatrix(R.model), worldMatrix(C.model));
      const res = await engine.runPairClash(R.items, C.items, {
        tolerance, token, transform: T,
        onProgress: (p) => onProgress(`${head}: box phase ${p}%`),
        narrow: { modelA: R.model, modelB: C.model, onProgress: (p) => onProgress(`${head}: geometry check ${p}%`) },
      });
      if (token.cancelled || (res && res.cancelled)) return { cancelled: true, hits, children, rooms, roomList, missing };
      for (const c of (res && res.clashes) || []) {
        if (c.a.cls !== "IFCSPACE") continue;
        const child = C.byLocal.get(c.b.localId);
        if (!child || !child.guid) continue;
        const bc = bottomCentre(child.box);
        const p = T ? engine.applyMat4Point(T, bc.x, bc.y, bc.z) : bc;
        hits.push({
          roomModel: R.file, roomGuid: c.a.guid, roomLocalId: c.a.localId,
          childModel: C.file, childGuid: child.guid, childCls: child.cls, childLocalId: child.localId,
          volume: c.volume, part: c.box, point: Array.isArray(p) ? { x: p[0], y: p[1], z: p[2] } : p,
          method: c.method || "",
        });
      }
    }
  }
  return { cancelled: false, hits, children, rooms, roomList, missing };
}
