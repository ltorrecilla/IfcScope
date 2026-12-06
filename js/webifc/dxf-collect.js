// ============================================================
// dxf-collect.js — storey × IFC-class element buckets (Z-band edition)
// ============================================================
// Cross-references:
//   - storey vertical range [bottomZ, topZ) derived from IFCBUILDINGSTOREY
//     elevations only — IFC containment (IfcRelContainedInSpatialStructure)
//     is IGNORED on purpose. Authors mis-assign it constantly: stair flights
//     stranded on the wrong floor, members never contained, furniture
//     scattered. Geometry is the source of truth.
//   - IFC class membership (via model.getItemsOfCategories)
//   - element AABBs (via model.getItemsBoundingBoxes / getItemBoundingBox)
//   - wizard Step 2 mapping (include / exclude + layer assignment)
//
// An element belongs to storey N when its AABB overlaps the vertical band
// [storey.elevation, nextStorey.elevation). Tall items (curtain walls,
// columns) and items that span floors (stairs, double-height spaces)
// intentionally appear on every storey they intersect.
//
// Produces ready-to-project buckets, one per (storey, class), plus a
// fallback "layer 0" bucket per storey containing excluded classes.
//
// Pure data orchestration. No THREE. No DOM. Async because it calls into
// the model.
//
// Public API:
//   collectStoreyElements({ model, step1, step2 })
//     → { ok, reason?, storeys: StoreyBucket[], stats }
//
// `classifier` is accepted in the args for backwards-compat but is no longer
// used. Callers can stop passing it whenever convenient.
// ============================================================

// ─── Defaults ────────────────────────────────────────────────────────────────
// Classes that get cut at the slicing plane in a floor plan. Mirrors the
// wizard's SPLITTABLE_CUT_CLASSES so the engine knows which buckets are
// candidates for the "-CUT" companion pass.
export const SPLITTABLE_CUT_CLASSES = new Set([
  "IFCWALL", "IFCWALLSTANDARDCASE", "IFCWALLELEMENTEDCASE",
  "IFCCURTAINWALL",
  "IFCCOLUMN", "IFCCOLUMNSTANDARDCASE",
  "IFCSLAB",
  "IFCSTAIR", "IFCSTAIRFLIGHT",
  "IFCBEAM", "IFCBEAMSTANDARDCASE",
  "IFCDOOR",
  "IFCWINDOW",
  "IFCMEMBER",
  "IFCRAILING",
  "IFCPLATE",
  // Tall furniture (wardrobes, shelving) crosses the 1.2 m cut plane —
  // a -CUT layer captures their footprint at cut height.
  "IFCFURNISHINGELEMENT",
  "IFCFURNITURE",
  "IFCSYSTEMFURNITUREELEMENT",
]);

// Classes whose TOP face defines the floor of the storey above them.
// A floor slab between storeys N and N+1 has its top at storey N+1's
// elevation (= N+1's bottomZ); without a downward buffer it would only
// land in storey N's bucket, and storey N+1's plan would be missing its
// own floor.
// COVERINGS are intentionally NOT in this set — hanging ceilings sit
// just below the floor above and a downward buffer here would wrongly
// pull them into the floor's bucket.
const FLOOR_AT_BOTTOM_CLASSES = new Set(["IFCSLAB"]);
const FLOOR_AT_BOTTOM_BUFFER_M = 0.3;

// Fallback ceiling for the topmost storey when step1 doesn't carry `topZ`.
// 3.5 m is a generic story height; the wizard should normally set topZ for us.
const DEFAULT_TOP_STOREY_HEIGHT_M = 3.5;

// Tolerance for elevation comparisons and AABB overlap, in meters.
// Avoids edge-touch ambiguity (slab whose top sits exactly at the next
// storey's elevation should not count as belonging to the floor below).
const EPS = 1e-4;

// ─── Public API ──────────────────────────────────────────────────────────────
/**
 * Build per-storey, per-class element buckets ready for the projector.
 *
 * @param {object} args
 *   @param {object}  model       — Fragments model
 *   @param {Array}   step1       — wizard Step 1 storey selection
 *                                  (id, name, elevationMeters, cutHeightMm,
 *                                   cutPlaneZ, topZ?)
 *   @param {object}  step2       — wizard Step 2 mapping
 *   @param {Set<string>} splittable? — override SPLITTABLE_CUT_CLASSES
 *
 * @returns {Promise<{ ok, reason?, storeys: StoreyBucket[], stats }>}
 *
 * StoreyBucket:
 *   storey         — original step1 entry (with `topZ` filled in if missing)
 *   modelId        — string used as the modelIdMap key
 *   classBuckets[] — { ifcClass, ids, modelIdMap, mapping, splittable }
 *   fallback       — { ids, modelIdMap, layer: "0", classes } | null
 *   reason?        — present only if the storey couldn't be resolved
 */
export async function collectStoreyElements({
  model, step1, step2,
  splittable = SPLITTABLE_CUT_CLASSES,
  // classifier is required ONLY to learn the modelId string used as the key
  // in modelIdMap downstream. We no longer use it for storey membership —
  // membership is geometric (AABB Z-band).
  classifier = null,
}) {
  // ── Validate ────────────────────────────────────────────────
  if (!model || typeof model.getItemsOfCategories !== "function") {
    return fail("model.getItemsOfCategories unavailable");
  }
  if (!Array.isArray(step1) || step1.length === 0) {
    return fail("no storeys selected (step1 empty)");
  }
  if (!step2 || typeof step2.perClass !== "object") {
    return fail("step2.perClass missing");
  }

  // ── Index every IFC class id present in the model ──────────────────
  const classIndex = await indexClassesById(model);
  if (classIndex.size === 0) {
    return fail("no IFC categories returned by model.getItemsOfCategories");
  }

  // ── Compute the id universe we actually care about ─────────────────
  // Avoids fetching AABBs for classes the user didn't include or fall back.
  const includedClasses = Object.keys(step2.perClass);
  const fallbackClasses = Array.isArray(step2.fallbackLayer0)
    ? step2.fallbackLayer0
    : [];
  const allClasses = new Set([...includedClasses, ...fallbackClasses]);

  const idUniverse = new Set();
  for (const cls of allClasses) {
    const ids = classIndex.get(cls);
    if (!ids) continue;
    for (const id of ids) idUniverse.add(id);
  }
  if (idUniverse.size === 0) {
    return fail("no items in any of the included/fallback IFC classes");
  }

  // ── Resolve a modelId once ─────────────────────────────────────────
  // Fragments callbacks expect modelIdMap = { [modelId]: [...ids] } and the
  // KEY must be the model's real identifier — the projector keys off it to
  // look up geometry. Fabricating the key (e.g. "model") makes the projector
  // silently return nothing. We borrow a real key from the classifier.
  const modelId = await resolveModelId(model, classifier);
  if (!modelId) {
    return fail(
      "could not resolve a modelId for modelIdMap. " +
      "Pass `classifier` in context, dxf-collect.js uses it only to read the key.",
    );
  }

  // ── Batch-fetch AABBs for the entire id universe ───────────────────
  const bboxMap = await fetchBoundingBoxes(model, [...idUniverse]);
  if (bboxMap.size === 0) {
    return fail("model returned no bounding boxes — cannot do Z-band collection");
  }

  // ── Compute [bottomZ, topZ) for each storey ────────────────────────
  const allKnownElevations = step1
    .map((s) => s.elevationMeters)
    .filter((e) => e != null && Number.isFinite(e))
    .sort((a, b) => a - b);

  const ranges = step1.map((s) => buildStoreyRange(s, allKnownElevations));

  // ── Per-storey buckets ─────────────────────────────────────────────
  const storeys = [];
  let totalClassBuckets = 0;
  let totalIncludedItems = 0;
  let totalFallbackItems = 0;
  let missingBboxes = 0;
  let multiStoreyItems = 0; // diagnostic: items that landed in 2+ storeys

  const idStoreyHits = new Map(); // id → count, for diagnostics only

  for (const range of ranges) {
    const s = range.storey;
    if (range.bottomZ == null) {
      storeys.push({
        storey: s, modelId: null, classBuckets: [], fallback: null,
        reason: `storey "${s.name}" has no elevation; cannot resolve Z-band`,
      });
      continue;
    }

    const { bottomZ, topZ } = range;
    const usedIds = new Set(); // dedup within this storey only

    // ── Per-class buckets (included classes) ─────────────────────────
    const classBuckets = [];
    const sortedClasses = includedClasses.slice().sort();
    for (const ifcClass of sortedClasses) {
      const mapping = step2.perClass[ifcClass];
      if (!mapping) continue;

      const classIds = classIndex.get(ifcClass);
      if (!classIds || classIds.size === 0) continue;

      const ids = [];
      const lowerBound = FLOOR_AT_BOTTOM_CLASSES.has(ifcClass)
        ? bottomZ - FLOOR_AT_BOTTOM_BUFFER_M
        : bottomZ;
      for (const id of classIds) {
        if (usedIds.has(id)) continue;
        const bb = bboxMap.get(id);
        if (!bb) { missingBboxes++; continue; }
        if (overlapsRange(bb, lowerBound, topZ)) {
          ids.push(id);
          usedIds.add(id);
          idStoreyHits.set(id, (idStoreyHits.get(id) || 0) + 1);
        }
      }
      if (ids.length === 0) continue;
      ids.sort((a, b) => a - b);

      classBuckets.push({
        ifcClass,
        ids,
        modelIdMap: { [modelId]: ids },
        mapping,
        splittable: splittable.has(ifcClass),
      });
      totalIncludedItems += ids.length;
    }

    // ── Fallback bucket (excluded classes onto layer 0) ──────────────
    let fallback = null;
    if (fallbackClasses.length > 0) {
      const fbIds = [];
      const contributingClasses = [];
      for (const ifcClass of fallbackClasses) {
        const classIds = classIndex.get(ifcClass);
        if (!classIds || classIds.size === 0) continue;
        const lowerBound = FLOOR_AT_BOTTOM_CLASSES.has(ifcClass)
          ? bottomZ - FLOOR_AT_BOTTOM_BUFFER_M
          : bottomZ;
        let any = false;
        for (const id of classIds) {
          if (usedIds.has(id)) continue;
          const bb = bboxMap.get(id);
          if (!bb) { missingBboxes++; continue; }
          if (overlapsRange(bb, lowerBound, topZ)) {
            fbIds.push(id);
            usedIds.add(id);
            idStoreyHits.set(id, (idStoreyHits.get(id) || 0) + 1);
            any = true;
          }
        }
        if (any) contributingClasses.push(ifcClass);
      }
      if (fbIds.length > 0) {
        fbIds.sort((a, b) => a - b);
        fallback = {
          ids: fbIds,
          modelIdMap: { [modelId]: fbIds },
          layer: "0",
          classes: contributingClasses,
        };
        totalFallbackItems += fbIds.length;
      }
    }

    totalClassBuckets += classBuckets.length;
    // Re-emit topZ onto the storey so downstream (engine/section/etc.) can
    // use it without re-deriving.
    storeys.push({
      storey: { ...s, topZ, bottomZ },
      modelId,
      classBuckets,
      fallback,
    });
  }

  for (const count of idStoreyHits.values()) {
    if (count > 1) multiStoreyItems++;
  }

  storeys.sort((a, b) => {
    const ea = a.storey?.elevationMeters ?? Number.POSITIVE_INFINITY;
    const eb = b.storey?.elevationMeters ?? Number.POSITIVE_INFINITY;
    return ea - eb;
  });

  return {
    ok: true,
    storeys,
    stats: {
      storeyCount: storeys.length,
      totalClassBuckets,
      totalIncludedItems,
      totalFallbackItems,
      missingBboxes,
      multiStoreyItems,
      idUniverseSize: idUniverse.size,
      bboxesFetched: bboxMap.size,
    },
  };
}

// ─── Internals ───────────────────────────────────────────────────────────────

function fail(reason) {
  return { ok: false, reason, storeys: [], stats: emptyStats() };
}

function emptyStats() {
  return {
    storeyCount: 0,
    totalClassBuckets: 0,
    totalIncludedItems: 0,
    totalFallbackItems: 0,
    missingBboxes: 0,
    multiStoreyItems: 0,
    idUniverseSize: 0,
    bboxesFetched: 0,
  };
}

// Returns { bottomZ, topZ, storey }. topZ falls back to the next storey's
// elevation, or to bottomZ + DEFAULT_TOP_STOREY_HEIGHT_M when there is none.
function buildStoreyRange(s, sortedElevations) {
  if (s.elevationMeters == null || !Number.isFinite(s.elevationMeters)) {
    return { storey: s, bottomZ: null, topZ: null };
  }
  const bottomZ = s.elevationMeters;

  // Honour topZ if the wizard computed it for us.
  if (s.topZ != null && Number.isFinite(s.topZ) && s.topZ > bottomZ + EPS) {
    return { storey: s, bottomZ, topZ: s.topZ };
  }

  const next = sortedElevations.find((e) => e > bottomZ + EPS);
  const topZ = next != null ? next : bottomZ + DEFAULT_TOP_STOREY_HEIGHT_M;
  return { storey: s, bottomZ, topZ };
}

// Half-open overlap: maxY > bottomZ && minY < topZ.
// Excludes the slab at storey N+1 from storey N's plan (its minY = topZ).
function overlapsRange(bb, bottomZ, topZ) {
  const minV = extractVertical(bb.min, bb);
  const maxV = extractVertical(bb.max, bb, /*pickMax*/true);
  if (!Number.isFinite(minV) || !Number.isFinite(maxV)) return false;
  return maxV > bottomZ + EPS && minV < topZ - EPS;
}

// Pulls the vertical (Y, drop=1) component out of a min/max corner.
// Accepts {x,y,z}, [x,y,z], or fragment-style boxes where the whole bbox is
// flat-packed. Returns NaN for non-finite values (e.g. ±Infinity from an
// uninitialised Box3) so the overlap test treats them as "skip".
function extractVertical(comp) {
  if (comp == null) return NaN;
  let v = NaN;
  if (Array.isArray(comp)) v = Number(comp[1]);
  else if (typeof comp === "object" && "y" in comp) v = Number(comp.y);
  return Number.isFinite(v) ? v : NaN;
}

// Builds Map<className, Set<localId>> for every IFC class with items in the
// model. Mirrors the wizard's class discovery so we see the same universe.
export async function indexClassesById(model) {
  const out = new Map();
  let raw;
  try {
    raw = await model.getItemsOfCategories([/^IFC/i]);
  } catch (err) {
    console.warn("[collect] getItemsOfCategories failed:", err?.message || err);
    return out;
  }

  for (const [name, ids] of Object.entries(raw || {})) {
    const upper = String(name).toUpperCase();
    if (!Array.isArray(ids)) continue;
    const set = new Set();
    for (const id of ids) {
      const n = Number(id);
      if (Number.isFinite(n)) set.add(n);
    }
    if (set.size > 0) out.set(upper, set);
  }
  return out;
}

// Returns the modelId string that the projector / EdgeProjector expects as
// the modelIdMap key. Strategy:
//   1. Ask the classifier for ANY existing classification's modelIdMap and
//      lift its first key — this is always the engine's real model id.
//   2. If no classification exists yet, briefly run byIfcBuildingStorey just
//      to populate one (idempotent, the engine does this anyway downstream).
//   3. Fall back to model.modelId / model.uuid / model.id strings.
//   4. Return null on total failure (caller surfaces a clear error).
export async function resolveModelId(model, classifier) {
  // ── Try existing classifier state ──────────────────────────────
  if (classifier?.list && typeof classifier.list.entries === "function") {
    for (const [, groups] of classifier.list) {
      if (!groups || typeof groups.values !== "function") continue;
      for (const groupData of groups.values()) {
        const key = await firstKeyOf(groupData);
        if (key) return key;
      }
    }
  }

  // ── Force-build the FLOORS classification just to extract a key ──
  if (classifier && typeof classifier.byIfcBuildingStorey === "function") {
    try {
      classifier.list?.delete?.("FLOORS");
      await classifier.byIfcBuildingStorey({ classificationName: "FLOORS" });
      const floors = classifier.list?.get?.("FLOORS");
      if (floors && typeof floors.values === "function") {
        for (const groupData of floors.values()) {
          const key = await firstKeyOf(groupData);
          if (key) return key;
        }
      }
    } catch (err) {
      console.warn("[collect] byIfcBuildingStorey for modelId lookup failed:", err?.message || err);
    }
  }

  // ── Last-resort string fields on the model itself ──────────────
  if (typeof model?.modelId === "string" && model.modelId) return model.modelId;
  if (typeof model?.id === "string" && model.id) return model.id;
  if (typeof model?.uuid === "string" && model.uuid) return model.uuid;

  for (const fn of ["getModelId", "getId"]) {
    if (typeof model?.[fn] === "function") {
      try {
        const v = await model[fn]();
        if (typeof v === "string" && v) return v;
      } catch { /* ignore */ }
    }
  }

  return null;
}

// Returns the first key in groupData's modelIdMap, or null. The classifier
// can hand us either a thenable (groupData.get()) or a raw map; handle both.
async function firstKeyOf(groupData) {
  if (!groupData) return null;
  let map = null;
  if (typeof groupData.get === "function") {
    try { map = await groupData.get(); } catch { return null; }
  } else if (groupData.map) {
    map = groupData.map;
  } else if (typeof groupData === "object") {
    map = groupData;
  }
  if (!map || typeof map !== "object") return null;
  const keys = Object.keys(map);
  return keys.length > 0 ? keys[0] : null;
}

// Batched AABB fetch. Tries the APIs this app's models actually expose, in
// order of empirical reliability:
//   1. model.getBoxes(ids)               ← Fragments default; used by main.js
//   2. model.getItemsBoundingBoxes(ids)  ← alternate batched API
//   3. model.getItemBoundingBox(id)      ← per-id fallback
async function fetchBoundingBoxes(model, ids) {
  const out = new Map();
  if (!ids.length) return out;

  // Path 1 — Fragments `getBoxes(ids)`. Returns an array of Box3-like objects
  // ({min,max} OR THREE.Box3 with .isBox3) aligned with the input ids order.
  if (typeof model.getBoxes === "function") {
    try {
      const raw = await model.getBoxes(ids);
      const arr = Array.isArray(raw) ? raw : [raw];
      for (let i = 0; i < ids.length; i++) {
        const b = arr[i];
        if (!b) continue;
        // Skip empty / sentinel boxes (no geometry for this item).
        if (typeof b.isEmpty === "function" && b.isEmpty()) continue;
        out.set(ids[i], b);
      }
      if (out.size > 0) return out;
    } catch (err) {
      console.warn("[collect] model.getBoxes failed:", err?.message || err);
    }
  }

  // Path 2 — alternate batched API used by some engine versions.
  if (typeof model.getItemsBoundingBoxes === "function") {
    try {
      const result = await model.getItemsBoundingBoxes(ids);
      ingestBoundingBoxes(result, ids, out);
      if (out.size > 0) return out;
    } catch (err) {
      console.warn("[collect] getItemsBoundingBoxes failed:", err?.message || err);
    }
  }

  // Path 3 — per-id fallback. Slow; only reached when the batched paths fail.
  if (typeof model.getItemBoundingBox === "function") {
    for (const id of ids) {
      try {
        const b = await model.getItemBoundingBox(id);
        if (b) out.set(id, b);
      } catch { /* skip */ }
    }
    return out;
  }

  return out;
}

function ingestBoundingBoxes(result, ids, out) {
  if (!result) return;
  if (result instanceof Map) {
    for (const [k, v] of result) out.set(Number(k), v);
    return;
  }
  if (Array.isArray(result)) {
    for (let i = 0; i < ids.length; i++) {
      if (result[i]) out.set(ids[i], result[i]);
    }
    return;
  }
  if (typeof result === "object") {
    for (const [k, v] of Object.entries(result)) out.set(Number(k), v);
  }
}

// ============================================================
// Self-test
// ============================================================
// Run from console:  (await import("./js/webifc/dxf-collect.js"))._testCollect()
// ============================================================

export async function _testCollect() {
  let pass = 0, fail = 0;
  const ok = (cond, label) => {
    if (cond) { pass++; console.log(`[collect] ${label}: PASS`); }
    else { fail++; console.log(`[collect] ${label}: FAIL`); }
  };

  // Mock model. Two storeys (elev 0 and 3). Items + AABBs:
  //   1: IFCWALL          minY=0, maxY=3      (full height ground, also tall)
  //   2: IFCWALL          minY=3, maxY=6      (first floor only)
  //   3: IFCCURTAINWALL   minY=0, maxY=6      (multi-storey — both floors)
  //   4: IFCDOOR          minY=0.1, maxY=2.1  (ground only)
  //   5: IFCDOOR          minY=3.1, maxY=5.1  (first only)
  //   6: IFCFURNISHINGEL  minY=0.0, maxY=0.8  (ground only)
  //   7: IFCSTAIRFLIGHT   minY=0.2, maxY=3.2  (spans both — KEY case)
  //   8: IFCMEMBER        minY=2.6, maxY=3.4  (straddles slab — both)
  //   9: IFCWALL          minY=null           (no bbox — should be skipped)
  const bboxes = {
    1: { min: { y: 0 }, max: { y: 3 } },
    2: { min: { y: 3 }, max: { y: 6 } },
    3: { min: { y: 0 }, max: { y: 6 } },
    4: { min: { y: 0.1 }, max: { y: 2.1 } },
    5: { min: { y: 3.1 }, max: { y: 5.1 } },
    6: { min: { y: 0.0 }, max: { y: 0.8 } },
    7: { min: { y: 0.2 }, max: { y: 3.2 } },
    8: { min: { y: 2.6 }, max: { y: 3.4 } },
  };

  const mockModel = {
    // No modelId / id on the model on purpose — force the classifier path.
    getItemsOfCategories: async () => ({
      IFCWALL: [1, 2, 9],
      IFCCURTAINWALL: [3],
      IFCDOOR: [4, 5],
      IFCFURNISHINGELEMENT: [6],
      IFCSTAIRFLIGHT: [7],
      IFCMEMBER: [8],
    }),
    // Real Fragments models expose `getBoxes(ids)` — an array of Box3-like
    // objects aligned with `ids`. Items lacking geometry come back as null.
    getBoxes: async (ids) => ids.map((id) => bboxes[id] || null),
  };

  // Mock classifier — returns a modelIdMap with the real engine's key
  // ("real-model-key-abc") so we can prove dxf-collect.js uses that and not a
  // fabricated string.
  const mockClassifier = {
    list: new Map(),
    byIfcBuildingStorey: async function () {
      this.list.set("FLOORS", new Map([
        ["Ground", { get: async () => ({ "real-model-key-abc": [1, 4, 6] }) }],
        ["First", { get: async () => ({ "real-model-key-abc": [2, 5] }) }],
      ]));
    },
  };

  const step1 = [
    { id: 101, name: "Ground", elevationMeters: 0, cutHeightMm: 1200, cutPlaneZ: 1.2 },
    { id: 102, name: "First", elevationMeters: 3, cutHeightMm: 1200, cutPlaneZ: 4.2 },
  ];
  const step2 = {
    presetName: "AIA",
    cutSplitEnabled: true,
    perClass: {
      IFCWALL: { layer: "A-WALL", color: "#FF0000", lineweight: 25 },
      IFCCURTAINWALL: { layer: "A-WALL", color: "#FF0000", lineweight: 25 },
      IFCDOOR: { layer: "A-DOOR", color: "#00FF00", lineweight: 25 },
      IFCSTAIRFLIGHT: { layer: "A-G-STRS", color: "#FFFF00", lineweight: 25 },
      IFCMEMBER: { layer: "S-G-FRAM", color: "#FF8000", lineweight: 25 },
    },
    fallbackLayer0: ["IFCFURNISHINGELEMENT"],
  };

  // 1. Happy path
  {
    const r = await collectStoreyElements({ model: mockModel, classifier: mockClassifier, step1, step2 });
    ok(r.ok, "happy: ok");
    ok(r.storeys.length === 2, `happy: 2 storeys (got ${r.storeys.length})`);

    // The modelIdMap key MUST be the classifier's real key, never "model".
    const groundBucket = r.storeys[0].classBuckets[0];
    ok(
      groundBucket && Object.keys(groundBucket.modelIdMap)[0] === "real-model-key-abc",
      `modelIdMap key matches classifier (got "${Object.keys(groundBucket?.modelIdMap || {})[0]}")`,
    );

    const ground = r.storeys[0];
    const first = r.storeys[1];

    // topZ inferred from the other storey
    ok(ground.storey.topZ === 3, `ground topZ = 3 (got ${ground.storey.topZ})`);
    ok(first.storey.topZ === 3 + DEFAULT_TOP_STOREY_HEIGHT_M, `first topZ = 3 + default (got ${first.storey.topZ})`);

    // Walls: ground gets id 1; first gets id 2. Curtain wall id 3 in both.
    const gWalls = bucketIds(ground, "IFCWALL");
    const fWalls = bucketIds(first, "IFCWALL");
    ok(gWalls.includes(1) && !gWalls.includes(2), "ground walls: 1 in, 2 out");
    ok(fWalls.includes(2) && !fWalls.includes(1), "first walls: 2 in, 1 out");

    const gCurtain = bucketIds(ground, "IFCCURTAINWALL");
    const fCurtain = bucketIds(first, "IFCCURTAINWALL");
    ok(gCurtain.includes(3), "curtain wall in ground");
    ok(fCurtain.includes(3), "curtain wall ALSO in first (multi-storey)");

    // Doors
    ok(bucketIds(ground, "IFCDOOR").includes(4), "door 4 on ground");
    ok(bucketIds(first, "IFCDOOR").includes(5), "door 5 on first");

    // Stair flight in BOTH (key fix)
    ok(bucketIds(ground, "IFCSTAIRFLIGHT").includes(7), "stair flight on ground");
    ok(bucketIds(first, "IFCSTAIRFLIGHT").includes(7), "stair flight ALSO on first");

    // Member straddling slab → both
    ok(bucketIds(ground, "IFCMEMBER").includes(8), "member on ground");
    ok(bucketIds(first, "IFCMEMBER").includes(8), "member also on first");

    // Furniture on layer 0 fallback, ground only
    ok(ground.fallback?.ids?.includes(6), "furniture in ground fallback");
    ok(!first.fallback?.ids?.includes(6), "furniture NOT in first fallback");

    // Splittable flags propagate
    const gStairBucket = ground.classBuckets.find((b) => b.ifcClass === "IFCSTAIRFLIGHT");
    ok(gStairBucket?.splittable === true, "stair flight splittable=true");

    // Item without bbox is silently skipped. Counter increments once per
    // (storey, attempt), so 1 missing item × 2 storeys = 2 increments.
    ok(r.stats.missingBboxes === 2, `2 missing-bbox attempts (got ${r.stats.missingBboxes})`);
    ok(r.stats.multiStoreyItems >= 3, `>=3 multi-storey items (got ${r.stats.multiStoreyItems})`);
  }

  // 2. Empty step1
  {
    const r = await collectStoreyElements({ model: mockModel, classifier: mockClassifier, step1: [], step2 });
    ok(!r.ok && /no storeys/.test(r.reason), "empty step1 → fail");
  }

  // 3. Missing model
  {
    const r = await collectStoreyElements({ model: null, classifier: mockClassifier, step1, step2 });
    ok(!r.ok && /getItemsOfCategories/.test(r.reason), "missing model → reason");
  }

  // 4. Storey with no elevation
  {
    const orphan = [{ id: 9, name: "Mystery", elevationMeters: null, cutHeightMm: 1200, cutPlaneZ: null }];
    const r = await collectStoreyElements({ model: mockModel, classifier: mockClassifier, step1: orphan, step2 });
    ok(r.ok, "no-elev storey: collect still ok");
    ok(/no elevation/.test(r.storeys[0].reason || ""), "no-elev storey: reason set");
  }

  // 5. Honours explicit topZ from wizard
  {
    const customStep1 = [
      { id: 1, name: "GF", elevationMeters: 0, topZ: 2.5, cutHeightMm: 1200, cutPlaneZ: 1.2 },
      { id: 2, name: "1F", elevationMeters: 3, cutHeightMm: 1200, cutPlaneZ: 4.2 },
    ];
    const r = await collectStoreyElements({ model: mockModel, classifier: mockClassifier, step1: customStep1, step2 });
    ok(r.storeys[0].storey.topZ === 2.5, `explicit topZ honoured (got ${r.storeys[0].storey.topZ})`);
    // Stair flight (0.2..3.2) crosses 2.5; door 5 (3.1..5.1) is above the gap
    // → door 5 in 1F only.
    ok(bucketIds(r.storeys[0], "IFCSTAIRFLIGHT").includes(7), "stair still on GF with custom topZ");
  }

  // 6. Missing classifier AND no model string id → clean failure
  {
    const noKeyModel = { ...mockModel }; // already has no modelId/id/uuid
    const r = await collectStoreyElements({ model: noKeyModel, classifier: null, step1, step2 });
    ok(!r.ok && /modelId/.test(r.reason), `no classifier + no model id → fail (got "${r.reason}")`);
  }

  // 7. Falls back to model.modelId when no classifier is supplied
  {
    const keyedModel = { ...mockModel, modelId: "fallback-key-xyz" };
    const r = await collectStoreyElements({ model: keyedModel, classifier: null, step1, step2 });
    ok(r.ok, "no classifier + model.modelId → ok");
    const key = Object.keys(r.storeys[0].classBuckets[0]?.modelIdMap || {})[0];
    ok(key === "fallback-key-xyz", `fallback uses model.modelId (got "${key}")`);
  }

  // 8. Box3-like with .isEmpty() — empty boxes must be skipped, not treated
  //    as bbox at origin.
  {
    const emptyBox3 = {
      isBox3: true,
      isEmpty: () => true,
      min: { x: Infinity, y: Infinity, z: Infinity },
      max: { x: -Infinity, y: -Infinity, z: -Infinity },
    };
    const modelWithEmpties = {
      ...mockModel,
      getBoxes: async (ids) => ids.map((id) => bboxes[id] || emptyBox3),
    };
    const r = await collectStoreyElements({ model: modelWithEmpties, classifier: mockClassifier, step1, step2 });
    ok(r.ok, "empty Box3: collect ok");
    // The previously-missing id 9 is now an empty box — must NOT be assigned.
    const groundWalls = bucketIds(r.storeys[0], "IFCWALL");
    const firstWalls = bucketIds(r.storeys[1], "IFCWALL");
    ok(!groundWalls.includes(9) && !firstWalls.includes(9), "empty Box3: id 9 skipped");
  }

  // 9. ±Infinity min/max — defensive guard against uninitialised Box3s that
  //    don't implement isEmpty().
  {
    const infBox = {
      min: { x: Infinity, y: Infinity, z: Infinity },
      max: { x: -Infinity, y: -Infinity, z: -Infinity },
    };
    const modelWithInf = {
      ...mockModel,
      getBoxes: async (ids) => ids.map((id) => bboxes[id] || infBox),
    };
    const r = await collectStoreyElements({ model: modelWithInf, classifier: mockClassifier, step1, step2 });
    ok(r.ok, "infinite Box3: collect ok");
    const groundWalls = bucketIds(r.storeys[0], "IFCWALL");
    ok(!groundWalls.includes(9), "infinite Box3: id 9 skipped");
  }

  console.log(`[collect] ${pass}/${pass + fail} tests passed`);
  return { pass, fail };
}

function bucketIds(storeyBucket, ifcClass) {
  const b = storeyBucket.classBuckets.find((x) => x.ifcClass === ifcClass);
  return b ? b.ids : [];
}