// ============================================================
// dxf-engine.js — DXF export orchestrator (PHASE 1 REWRITE)
// ============================================================
// Listens for `dxf-wizard-export` on `document`, receives the wizard's full
// config in event.detail, and runs the per-storey pipeline.
//
// ARCHITECTURE (matches ThatOpen's official TechnicalDrawing recipe,
// verified against EdgeProjector + DrawingEditor sources):
//
//   For each storey:
//     1. ONE EdgeProjector.get() call with ALL included classes merged.
//          farPlane  = cutPlaneZ            (excludes meshes fully above cut)
//          nearPlane = bottomZ - buffer     (caps depth below the floor)
//        Cross-class occlusion now works: the floor slab hides the storey
//        below, walls hide furniture behind them, etc. — exactly like the
//        official DrawingEditor example, which projects the whole model in
//        one call.
//     2. Route every returned line segment to its IFC-class layer using the
//        projector's per-segment `group` attribute + `groups` map
//        (segment → localId → class → wizard layer).
//        Elements that cannot be attributed land on layer "0".
//        Layer "0" is ONLY for unmappable elements — deactivated classes
//        are simply not projected at all.
//     3. -CUT companion layers per splittable class via model.getSection().
//        getSection(plane, ids) IGNORES the ids filter in this Fragments
//        build (see dxf-rooms.js), so each class is isolated by visibility:
//        hide all → show only the class → getSection(plane) → restore.
//     4. Room polygons + labels for IFCSPACE (dxf-rooms.js, unchanged pattern).
//     5. Assemble Drawing (dxf-drawing.js), emit DXF (dxf-output.js).
//
// Deleted from the previous version (root causes of missing/leaked elements):
//   - per-class projection loop          (killed cross-class occlusion)
//   - splittable-vs-not frustum split    (workaround, no longer needed)
//   - SLAB_REVEAL_BUFFER special-casing  (workaround, no longer needed)
//   - "supplement" id-rescue passes      (leaked whole-model ids per storey)
//   - fallbackLayer0 projection bucket   (deactivated classes now excluded)
//   - per-class getSection with ids      (the filter never worked; every
//                                         -CUT layer got the whole building)
//
// THREE-agnostic: the caller passes THREE in via context. The engine never
// imports it. The caller also passes the already-built OBC.Classifier and
// OBC.EdgeProjector instances.
//
// Public API:
//   runDxfExport(config, context) → { ok, filesWritten, errors, warnings, stats }
//   attachListener(context)      → unsubscribe function
// ============================================================

import {
  resolveModelId, indexClassesById,
} from "./dxf-collect.js";
import { projectBucket } from "./dxf-project.js";
import { sectionItems } from "./dxf-section.js";
import { buildRooms } from "./dxf-rooms.js";
import {
  createDrawing, addEdges, addClosedRing, addText, finalizeDrawing, drawingStats,
} from "./dxf-drawing.js";
import { drawingToDxf, downloadDxf } from "./dxf-output.js";
import { facadeViewDir, buildFacadeBasis, facadeNearFar } from "./dxf-facade.js";

const WIZARD_EVENT = "dxf-wizard-export";

// Layer "0" — reserved for elements that cannot be mapped to any class layer
// (no group attribution from the projector, or a class missing from the
// wizard mapping). NOT a dumping ground for deactivated classes.
const UNMAPPED_LAYER_SPEC = { name: "0", color: "#000000", lineweight: -3 };

// How far BELOW the storey floor the projection volume reaches (meters).
// Must cover the floor slab body (top sits at the storey elevation, body
// extends down). Anything deeper is irrelevant: the slab occludes it.
const NEAR_PLANE_DEPTH_BUFFER = 0.5;

// Fallback ceiling for the topmost storey when step1 doesn't carry topZ.
const DEFAULT_TOP_STOREY_HEIGHT_M = 3.5;

// ─── Public: attach the wizard event listener ────────────────────────────────
/**
 * Wire the engine to the wizard's export event. Call this once from main.js
 * after Components / world / model / classifier / projector are ready.
 *
 * @param {object} context  — same fields as runDxfExport's context arg
 * @returns {Function} unsubscribe — call to remove the listener
 */
export function attachListener(context) {
  const handler = async (e) => {
    try {
      const result = await runDxfExport(e.detail, context);
      console.log("[engine] export complete:", result);
    } catch (err) {
      console.error("[engine] export failed:", err);
    }
  };
  document.addEventListener(WIZARD_EVENT, handler);
  return () => document.removeEventListener(WIZARD_EVENT, handler);
}

// ─── Public: run a single export ─────────────────────────────────────────────
/**
 * @param {object} config           — wizard event.detail: { step1, step2, step3, step4 }
 * @param {object} context
 *   @param {object} model          — Fragments VirtualFragmentsModel
 *   @param {object} world          — OBC world
 *   @param {object} THREE          — the THREE module
 *   @param {object} classifier     — OBC.Classifier instance (already attached)
 *   @param {object} projector      — OBC.EdgeProjector instance
 *   @param {Function} [onProgress] — (msg: string, frac: 0..1) => void
 *   @param {boolean}  [skipDownload]  — if true, return drawings without writing files
 *   @param {Function} [syncVisibility]    — flush visibility to the fragments scene
 *   @param {Function} [restoreVisibility] — restore the viewer's preferred state
 *
 * @returns Promise<{ ok, filesWritten, errors, warnings, stats, drawings? }>
 */
export async function runDxfExport(config, context) {
  const t0 = nowMs();
  const {
    model, world, THREE, classifier, projector,
    onProgress, skipDownload, syncVisibility, restoreVisibility,
  } = context || {};
  const errors = [];
  const warnings = [];

  // ── Validate ───────────────────────────────────────────────
  if (!config || !config.step2 || !config.step4) {
    return fail("config missing step2/step4");
  }
  if (!model) return fail("context.model is required");
  if (!world) return fail("context.world is required");
  if (!THREE) return fail("context.THREE is required");
  if (!classifier) return fail("context.classifier is required");
  if (!projector) return fail("context.projector is required");
  if (!config.step2.perClass || Object.keys(config.step2.perClass).length === 0) {
    return fail("step2.perClass is empty — nothing to export");
  }

  // Helper: horizontal plane at a given y (y-up Fragments convention).
  const makePlane = (y) => new THREE.Plane(new THREE.Vector3(0, 1, 0), -y);

  // ── Class index + modelId (once, for all storeys) ──────────
  // EdgeProjector reads geometry directly — no visibility reset is needed
  // for projection. getSection (cut pass) sets its own visibility per class.
  onProgress?.("Indexing IFC classes...", 0);
  const classIndex = await indexClassesById(model);
  if (classIndex.size === 0) {
    return fail("no IFC categories returned by model.getItemsOfCategories");
  }

  const modelId = await resolveModelId(model, classifier);
  if (!modelId) {
    return fail("could not resolve a modelId for modelIdMap");
  }

  // localId → IFC class, restricted to the classes the wizard included.
  // Used to route projected segments to layers. Classes flagged
  // `projection: false` are cut-only — they are skipped here and handled
  // exclusively by the -CUT section pass.
  const includedClasses = Object.keys(config.step2.perClass);
  const classOf = new Map();
  const mergedProjectionIds = [];
  for (const cls of includedClasses) {
    if (cls === "IFCSPACE") continue;           // dxf-rooms.js pipeline handles spaces
    if (config.step2.perClass[cls]?.projection === false) continue;
    const ids = classIndex.get(cls);
    if (!ids || ids.size === 0) continue;
    for (const id of ids) {
      classOf.set(id, cls);
      mergedProjectionIds.push(id);
    }
  }
  if (mergedProjectionIds.length === 0 && !config.step2.perClass.IFCSPACE) {
    return fail("no items in any included IFC class");
  }
  console.log(
    `[engine] merged projection set: ${mergedProjectionIds.length} ids across ` +
    `${includedClasses.length} included class(es)`,
  );

  // Façades ignore the plan include/projection flags — every mapped layer
  // projects ("all layers active"), so roofs etc. that plans skip still appear
  // in elevations. Falls back to perClass for configs without allLayers.
  const facadeLayers = (config.step2.allLayers && Object.keys(config.step2.allLayers).length)
    ? config.step2.allLayers
    : config.step2.perClass;
  const facadeClassOf = new Map();
  const facadeIds = [];
  for (const cls of Object.keys(facadeLayers)) {
    if (cls === "IFCSPACE") continue;
    const ids = classIndex.get(cls);
    if (!ids || ids.size === 0) continue;
    for (const id of ids) {
      facadeClassOf.set(id, cls);
      facadeIds.push(id);
    }
  }

  // ── Storey ranges from step1 (no Z-band bucketing needed) ──
  const storeys = buildStoreyRanges(config.step1 || []);
  const storeyCount = storeys.length;
  const selectedFacades = Array.isArray(config.facades)
    ? config.facades.filter((f) => f && f.selected)
    : [];
  if (storeyCount === 0 && selectedFacades.length === 0) {
    return fail("nothing selected — no floors and no façades");
  }

  // ── Per-storey pipeline ────────────────────────────────────
  const drawings = [];
  const filesWritten = [];
  let totalLines = 0, totalRooms = 0;

  for (let si = 0; si < storeyCount; si++) {
    const storey = storeys[si];
    const storeyProgressBase = si / storeyCount;
    onProgress?.(`Storey ${si + 1}/${storeyCount}: ${storey.name}`, storeyProgressBase);

    if (storey.reason) {
      warnings.push({ storey: storey.name, message: storey.reason });
      continue;
    }

    const filename = pickFilenameForStorey(config.step4, storey.id);
    if (!filename) {
      warnings.push({ storey: storey.name, message: "no filename — skipping" });
      continue;
    }

    let drawing;
    try {
      drawing = await processStorey({
        storey, filename,
        model, world, THREE, projector, makePlane,
        modelId, classIndex, classOf, mergedProjectionIds,
        config,
        onSubProgress: (msg, frac) => {
          onProgress?.(`Storey ${si + 1}/${storeyCount}: ${msg}`,
            storeyProgressBase + frac / storeyCount);
        },
        warnings,
        syncVisibility,
        countRoom: () => { totalRooms++; },
      });
    } catch (err) {
      errors.push({ storey: storey.name, message: String(err?.message || err) });
      continue;
    }

    finalizeDrawing(drawing);
    const s = drawingStats(drawing);
    totalLines += s.lineCount;
    drawings.push(drawing);
  }

  // ── Façade (elevation) pipeline ────────────────────────────
  // Each selected façade → one elevation DXF. Whole-building height, visible
  // edges only (occlusion gives the front elevation). No cut/rooms pass, no
  // plan rotation (the façade basis already aligns the drawing). Drawings land
  // in the same `drawings[]` array, so emit/download handles them uniformly.
  const orientation = config.orientation || { north: { x: 0, z: -1 } };
  for (let fi = 0; fi < selectedFacades.length; fi++) {
    const facade = selectedFacades[fi];
    const label = facade.name || facade.key || `facade ${fi + 1}`;
    onProgress?.(`Façade ${fi + 1}/${selectedFacades.length}: ${label}`,
      0.6 + 0.3 * (fi / Math.max(1, selectedFacades.length)));

    const filename = pickFacadeFilename(config.step4, facade.key);
    if (!filename) {
      warnings.push({ storey: label, message: "no façade filename — skipping" });
      continue;
    }
    if (facadeIds.length === 0) {
      warnings.push({ storey: label, message: "no projectable classes for façade" });
      continue;
    }

    let fdrawing;
    try {
      fdrawing = await processFacade({
        facade, label, filename,
        model, world, THREE, projector,
        modelId, facadeIds, facadeClassOf,
        perClass: facadeLayers,
        orientation, config, warnings,
      });
    } catch (err) {
      errors.push({ storey: label, message: String(err?.message || err) });
      continue;
    }

    finalizeDrawing(fdrawing);
    const fs = drawingStats(fdrawing);
    totalLines += fs.lineCount;
    drawings.push(fdrawing);
  }

  // ── Emit + download ────────────────────────────────────────
  if (!skipDownload) {
    for (let i = 0; i < drawings.length; i++) {
      onProgress?.(`Writing file ${i + 1}/${drawings.length}: ${drawings[i].filename}`,
        0.95 + 0.05 * (i / Math.max(1, drawings.length)));
      try {
        const written = downloadDxf(drawings[i]);
        filesWritten.push(written);
      } catch (err) {
        errors.push({ storey: drawings[i].storeyName, message: "download failed: " + err.message });
      }
    }
  }

  // Let the host app restore its preferred visibility state (the cut pass
  // toggles visibility; everything else leaves it alone).
  if (typeof restoreVisibility === "function") {
    try { await restoreVisibility(); } catch (err) { console.warn("[engine] restoreVisibility threw:", err); }
  }

  onProgress?.(`Done — ${filesWritten.length} file(s) written`, 1.0);

  return {
    ok: errors.length === 0,
    filesWritten,
    errors,
    warnings,
    stats: {
      storeyCount: drawings.length,
      totalLines,
      totalRooms,
      durationMs: Math.round(nowMs() - t0),
    },
    drawings: skipDownload ? drawings : undefined,
  };

  function fail(reason) {
    return {
      ok: false,
      filesWritten: [],
      errors: [{ storey: null, message: reason }],
      warnings,
      stats: { storeyCount: 0, totalLines: 0, totalRooms: 0, durationMs: Math.round(nowMs() - t0) },
    };
  }
}

// ─── Per-storey pipeline ─────────────────────────────────────────────────────
async function processStorey({
  storey, filename, model, world, THREE, projector, makePlane,
  modelId, classIndex, classOf, mergedProjectionIds,
  config, onSubProgress, warnings, syncVisibility, countRoom,
}) {
  const perClass = config.step2.perClass;
  const cutSplitEnabled = config.step2.cutSplitEnabled !== false;

  // Projection volume for this storey. farPlane caps at the cut plane
  // (meshes fully above are excluded); nearPlane reaches just below the
  // floor so the slab body is captured and occludes the storeys beneath.
  const farPlane = storey.cutPlaneZ;
  const nearPlane = storey.bottomZ - NEAR_PLANE_DEPTH_BUFFER;

  console.log(
    `[engine] storey "${storey.name}": bottomZ=${storey.bottomZ}, topZ=${storey.topZ}, ` +
    `cutPlaneZ=${storey.cutPlaneZ} → projection [near=${nearPlane}, far=${farPlane}]`,
  );

  const drawing = createDrawing({
    storeyName: storey.name,
    filename,
    outputConfig: config.step4,
  });

  // Classes with an active cut mapping from the wizard — drives the -CUT
  // pass and the progress step count. Gate is the MAPPING, not a hardcoded
  // class set: any class the wizard gives a cut entry (walls, slabs,
  // furniture, ...) gets sectioned.
  const cutClasses = cutSplitEnabled
    ? Object.keys(perClass).filter(
      (cls) =>
        cls !== "IFCSPACE" &&
        perClass[cls]?.cut &&
        perClass[cls].cut.include !== false &&
        classIndex.get(cls)?.size > 0,
    )
    : [];

  const totalSteps =
    1 +                                          // whole-storey projection
    cutClasses.length +                          // one section per cut class
    (perClass.IFCSPACE ? 1 : 0);                 // rooms pass
  let stepDone = 0;
  const tick = (label) => {
    stepDone++;
    onSubProgress?.(label, Math.min(1, stepDone / Math.max(1, totalSteps)));
  };

  // ── 1: ONE projection for the whole storey ────────────────────────────
  if (mergedProjectionIds.length > 0) {
    tick(`project storey (${mergedProjectionIds.length} candidate ids)`);
    const proj = await projectBucket(
      model, projector, world,
      { [modelId]: mergedProjectionIds },
      {
        drop: 1,
        includeHidden: true,   // hidden edges always exported, fused into main layers
        configureWith: {
          projectionDirection: new THREE.Vector3(0, -1, 0),
          nearPlane,
          farPlane,
        },
      },
    );

    if (proj.ok) {
      routeProjectedEdges({
        drawing, proj, classOf, perClass, warnings, storeyName: storey.name,
      });
    } else {
      warnings.push({
        storey: storey.name,
        message: `storey projection failed: ${proj.reason}`,
      });
    }
  } else {
    tick("project storey (no non-space classes included)");
  }

  // ── 2: -CUT companion layers ──────────────────────────────────────────
  // One getSection per class WITH the class's id list. In this Fragments
  // build the ids filter on getSection works for regular categories (the
  // pre-rewrite exporter relied on it); only IFCSPACE needs the visibility
  // dance (handled in the rooms pass below). No visibility toggling here —
  // getSection ignores visibility for regular classes, and toggling cost
  // frames per class for nothing.
  if (cutClasses.length > 0) {
    const cutPlane = makePlane(storey.cutPlaneZ);
    for (const cls of cutClasses) {
      tick(`section ${cls}`);
      const ids = [...classIndex.get(cls)].map(Number);

      const sect = await sectionItems(model, cutPlane, ids, { drop: 1 });

      if (sect.ok && sect.edges?.length) {
        addEdges(drawing, sect.edges, layerSpecFrom(perClass[cls].cut));
      } else if (!sect.ok && !/no plane intersection/.test(sect.reason || "")) {
        warnings.push({
          storey: storey.name,
          message: `cut section failed for ${cls}: ${sect.reason}`,
        });
      }
    }
  }

  // ── 3: Room polygons + labels (IFCSPACE) ──────────────────────────────
  // Polygon drawing is INDEPENDENT of Step 3 (label config). Step 3 only
  // governs whether labels are emitted.
  const spaceMapping = perClass.IFCSPACE?.projection !== false ? perClass.IFCSPACE : null;
  const spaceIds = spaceMapping ? [...(classIndex.get("IFCSPACE") || [])].map(Number) : [];

  if (spaceMapping && spaceIds.length === 0) {
    warnings.push({
      storey: storey.name,
      message: "IFCSPACE is included in Step 2 but the model has no IFCSPACE items.",
    });
  }

  if (spaceMapping && spaceIds.length > 0) {
    tick(`rooms (${spaceIds.length})`);
    const labelsEnabled = !!config.step3?.enabled;

    // IFCSPACE is hidden by default — isolate by visibility so getSection
    // returns clean space caps (same constraint as the cut pass).
    if (typeof model?.setVisible === "function") {
      await model.setVisible(undefined, false);
      await model.setVisible(spaceIds, true);
      if (typeof syncVisibility === "function") await syncVisibility();
      await nextFrame();
      await new Promise((r) => setTimeout(r, 150));
    }

    try {
      const rooms = await buildRooms({
        model,
        spaceIds,
        THREE,
        config: {
          selection: (labelsEnabled && config.step3?.selection) || {},
          format: (labelsEnabled && config.step3?.format) || {},
        },
        planeYOffset: 0.1,
        simplifyTolerance: 0.02,
        minAreaFilter: 0.5,
        drop: 1,
        storeyZBand: {
          bottomZ: storey.bottomZ,
          topZ: storey.topZ,
        },
      });

      const spaceLayer = layerSpecFrom(spaceMapping);
      const labelLayer = {
        name: spaceMapping.labelLayer || (spaceMapping.layer + "-IDEN"),
        color: spaceMapping.labelColor || spaceMapping.color,
        lineweight: spaceMapping.labelLineweight ?? spaceMapping.lineweight ?? -3,
      };

      let placed = 0, skipped = 0;
      const firstReasons = [];
      for (const room of rooms) {
        if (!room.ok) {
          skipped++;
          // Out-of-band skips are expected — the id list carries every
          // IFCSPACE in the model; dxf-rooms.js filters by Z-band.
          if (room.reason !== "outside storey Z-band") {
            if (firstReasons.length < 3) firstReasons.push(`#${room.id}: ${room.reason}`);
            warnings.push({
              storey: storey.name,
              message: `room ${room.id} skipped: ${room.reason}`,
            });
          }
          continue;
        }
        addClosedRing(drawing, room.outer, spaceLayer);
        for (const h of room.holes) addClosedRing(drawing, h, spaceLayer);
        if (labelsEnabled && room.labelLines.length) {
          addText(drawing, room.labelPoint, room.labelLines, labelLayer, {
            height: config.step3?.format?.labelHeight ?? 0.30,
            align: config.step3?.format?.labelAlign ?? "middle-left",
          });
        }
        placed++;
        countRoom?.();
      }

      console.log(
        `[engine] storey "${storey.name}": rooms placed ${placed}/${rooms.length}` +
        (skipped > 0 ? ` (skipped ${skipped}; first: ${firstReasons.join(" | ")})` : "") +
        (labelsEnabled ? "" : " — labels disabled (Step 3 off)"),
      );
      if (placed === 0 && rooms.length > 0) {
        warnings.push({
          storey: storey.name,
          message:
            `All ${rooms.length} IFCSPACE item(s) failed to produce polygons. ` +
            `First reasons: ${firstReasons.join(" | ") || "n/a"}.`,
        });
      }
    } finally {
      // Restore full visibility for the next storey.
      if (typeof model?.setVisible === "function") {
        try {
          await model.setVisible(undefined, true);
          if (typeof syncVisibility === "function") await syncVisibility();
        } catch (err) {
          console.warn("[engine] rooms pass: visibility restore failed:", err);
        }
      }
    }
  }

  return drawing;
}

// ─── Edge routing: segment → localId → class → layer ─────────────────────────
function routeProjectedEdges({ drawing, proj, classOf, perClass, warnings, storeyName }) {
  // layerName → { spec, segs }
  const buckets = new Map();
  const push = (spec, seg) => {
    let b = buckets.get(spec.name);
    if (!b) { b = { spec, segs: [] }; buckets.set(spec.name, b); }
    b.segs.push(seg);
  };

  const route = (edges, items, hidSuffix) => {
    let unmapped = 0;
    for (let i = 0; i < edges.length; i++) {
      const localId = items ? items[i] : null;
      const cls = localId != null ? classOf.get(localId) : undefined;
      const mapping = cls ? perClass[cls] : undefined;
      if (mapping) {
        const spec = layerSpecFrom(mapping);
        push(hidSuffix ? { ...spec, name: spec.name + hidSuffix } : spec, edges[i]);
      } else {
        unmapped++;
        push(
          hidSuffix
            ? { ...UNMAPPED_LAYER_SPEC, name: UNMAPPED_LAYER_SPEC.name + hidSuffix }
            : UNMAPPED_LAYER_SPEC,
          edges[i],
        );
      }
    }
    return unmapped;
  };

  const unmappedVisible = route(proj.edges, proj.edgeItems, "");
  let unmappedHidden = 0;
  if (proj.hiddenEdges?.length) {
    // Fused: hidden edges land on the same layer as the class's visible
    // edges (DOOR-HID no longer exists — everything is DOOR).
    unmappedHidden = route(proj.hiddenEdges, proj.hiddenEdgeItems, "");
  }

  for (const { spec, segs } of buckets.values()) {
    addEdges(drawing, segs, spec);
  }

  if (!proj.edgeItems) {
    warnings.push({
      storey: storeyName,
      message:
        "Projector returned no per-item group attribution — all projected edges " +
        "were placed on layer 0. Update @thatopen/components to a version whose " +
        "EdgeProjector emits the `group` attribute.",
    });
  } else if (unmappedVisible + unmappedHidden > 0) {
    console.log(
      `[engine] storey "${storeyName}": ${unmappedVisible + unmappedHidden} ` +
      `segment(s) could not be mapped to a class layer → layer 0`,
    );
  }
}

// ─── Storey ranges from step1 ────────────────────────────────────────────────
// step1 entries: { id, name, elevationMeters, cutHeightMm, cutPlaneZ, topZ? }.
// topZ falls back to the next selected storey's elevation, then to a default
// storey height. Entries without elevation are flagged with `reason`.
function buildStoreyRanges(step1) {
  const EPS = 1e-4;
  const elevations = step1
    .map((s) => s.elevationMeters)
    .filter((e) => e != null && Number.isFinite(e))
    .sort((a, b) => a - b);

  const out = step1.map((s) => {
    if (s.elevationMeters == null || !Number.isFinite(s.elevationMeters)) {
      return {
        id: s.id, name: s.name,
        bottomZ: null, topZ: null, cutPlaneZ: null,
        reason: `storey "${s.name}" has no elevation; cannot place a cut plane`,
      };
    }
    const bottomZ = s.elevationMeters;
    let topZ = s.topZ;
    if (topZ == null || !Number.isFinite(topZ) || topZ <= bottomZ + EPS) {
      const next = elevations.find((e) => e > bottomZ + EPS);
      topZ = next != null ? next : bottomZ + DEFAULT_TOP_STOREY_HEIGHT_M;
    }
    const cutPlaneZ = s.cutPlaneZ != null && Number.isFinite(s.cutPlaneZ)
      ? s.cutPlaneZ
      : bottomZ + (Number(s.cutHeightMm) || 1200) / 1000;
    return { id: s.id, name: s.name, bottomZ, topZ, cutPlaneZ };
  });

  out.sort((a, b) => {
    const ea = a.bottomZ ?? Number.POSITIVE_INFINITY;
    const eb = b.bottomZ ?? Number.POSITIVE_INFINITY;
    return ea - eb;
  });
  return out;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────
function layerSpecFrom(mapping) {
  return {
    name: mapping.layer,
    color: mapping.color,
    lineweight: typeof mapping.lineweight === "number" ? mapping.lineweight : -3,
  };
}

function pickFilenameForStorey(step4, storeyId) {
  if (!Array.isArray(step4?.filenames)) return null;
  const match = step4.filenames.find((f) => f.storeyIds.includes(storeyId));
  return match?.file || null;
}

function pickFacadeFilename(step4, facadeKey) {
  if (!Array.isArray(step4?.facadeFilenames)) return null;
  const match = step4.facadeFilenames.find((f) => f.facadeKey === facadeKey);
  return match?.file || null;
}

// ─── Per-façade pipeline (elevation) ─────────────────────────────────────────
// Projects the merged class set along the façade's horizontal view direction.
// EdgeProjector returns world-3D visible edges; the façade basis flattens them
// onto the elevation plane via the `to2D` hook (u = P·right, v = world Y).
async function processFacade({
  facade, label, filename, model, world, THREE, projector,
  modelId, facadeIds, facadeClassOf, perClass,
  orientation, config, warnings,
}) {
  const dir = facadeViewDir(orientation.north, facade.alphaDeg);   // {x,y,z}
  const basis = buildFacadeBasis(dir);
  const range = facadeNearFar();                                   // null in 3a → ±∞

  // Façades always min-shift to (0,0) and never apply the plan rotation.
  const facadeOutputConfig = { ...config.step4, rotateDeg: 0, origin: "storey" };
  const drawing = createDrawing({
    storeyName: label,
    filename,
    outputConfig: facadeOutputConfig,
  });

  const proj = await projectBucket(
    model, projector, world,
    { [modelId]: facadeIds },
    {
      drop: 1,
      includeHidden: false,        // elevation = visible edges only
      to2D: basis.to2D,            // flatten world-3D onto the façade plane
      configureWith: {
        projectionDirection: new THREE.Vector3(dir.x, dir.y, dir.z),
        nearPlane: range ? range.near : -Infinity,
        farPlane: range ? range.far : Infinity,
      },
    },
  );

  if (proj.ok) {
    routeProjectedEdges({ drawing, proj, classOf: facadeClassOf, perClass, warnings, storeyName: label });
  } else {
    warnings.push({ storey: label, message: `façade projection failed: ${proj.reason}` });
  }
  return drawing;
}

function nextFrame() {
  return new Promise((r) => {
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => r());
    else setTimeout(r, 16);
  });
}

function nowMs() {
  return typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
}

// ============================================================
// Self-test (orchestration with heavily mocked dependencies)
// ============================================================
export async function _testEngine() {
  let pass = 0, fail = 0;
  const ok = (cond, label) => {
    if (cond) { pass++; console.log(`[engine] ${label}: PASS`); }
    else { fail++; console.log(`[engine] ${label}: FAIL`); }
  };

  // 1. Missing config → fail
  {
    const r = await runDxfExport(null, {});
    ok(!r.ok && /config missing/.test(r.errors[0].message), "missing config → fail");
  }

  // 2. Missing context fields → fail with reason
  {
    const r = await runDxfExport(
      { step1: [], step2: { perClass: { IFCWALL: {} } }, step4: {} },
      { model: {}, world: {}, /* no THREE */ },
    );
    ok(!r.ok && /THREE/.test(r.errors[0].message), "missing THREE → fail");
  }

  // Shared mocks --------------------------------------------------------
  const mockTHREE = {
    Plane: function (n, c) { this.normal = n; this.constant = c; },
    Vector3: function (x, y, z) { this.x = x; this.y = y; this.z = z; },
  };
  const mockClassifier = {
    list: new Map(),
    byIfcBuildingStorey: async function () {
      this.list.set("FLOORS", new Map([
        ["Ground", { get: async () => ({ "model-key": [1, 2, 3] }) }],
      ]));
    },
  };

  // Projection: 2 segments. Segment 0 from wall id 1, segment 1 from door id 3.
  const positions = new Float32Array([
    0, 0.5, 0, 5, 0.5, 0,
    5, 0.5, 0, 5, 0.5, 3,
  ]);
  const groupAttr = new Float32Array([0, 0, 1, 1]);
  const mockProjector = {
    config: {},
    nearPlane: -Infinity,
    farPlane: Infinity,
    projectionDirection: { copy() { } },
    get: async () => ({
      visible: { attributes: { position: { array: positions }, group: { array: groupAttr } } },
      hidden: { attributes: { position: { array: new Float32Array() } } },
      groups: {
        0: { modelId: "model-key", localId: 1 },
        1: { modelId: "model-key", localId: 3 },
      },
    }),
  };

  // 3. Happy path — one projection, edges routed per class layer
  {
    const mockModel = {
      getItemsOfCategories: async () => ({ IFCWALL: [1, 2], IFCDOOR: [3] }),
    };
    const config = {
      step1: [{ id: 100, name: "Ground", elevationMeters: 0, cutHeightMm: 1200, cutPlaneZ: 1.2, topZ: 3 }],
      step2: {
        cutSplitEnabled: false,
        perClass: {
          IFCWALL: { layer: "A-WALL", color: "#FF0000", lineweight: 25 },
          IFCDOOR: { layer: "A-DOOR", color: "#00FF00", lineweight: 25 },
        },
      },
      step3: { enabled: false, selection: {}, format: {} },
      step4: {
        units: "m", origin: "storey", mode: "model",
        hiddenLines: false,
        filenames: [{ file: "ground.dxf", storeyIds: [100] }],
      },
    };

    const r = await runDxfExport(config, {
      model: mockModel, world: { _: 1 }, THREE: mockTHREE,
      classifier: mockClassifier, projector: mockProjector,
      skipDownload: true,
    });
    ok(r.ok, `happy: ok (errors: ${JSON.stringify(r.errors)})`);
    ok(r.stats.storeyCount === 1, "happy: 1 storey processed");
    const d = r.drawings?.[0];
    ok(d?.finalized === true, "happy: drawing finalized");
    const wallLines = d?.lines.filter((l) => l.layer === "A-WALL") || [];
    const doorLines = d?.lines.filter((l) => l.layer === "A-DOOR") || [];
    ok(wallLines.length === 1, `happy: 1 wall segment routed (got ${wallLines.length})`);
    ok(doorLines.length === 1, `happy: 1 door segment routed (got ${doorLines.length})`);
    // Frustum check: projector got the right bounds
    ok(mockProjector.farPlane === 1.2, `happy: farPlane = cutPlaneZ (got ${mockProjector.farPlane})`);
    ok(Math.abs(mockProjector.nearPlane - (0 - 0.5)) < 1e-9,
      `happy: nearPlane = bottomZ - buffer (got ${mockProjector.nearPlane})`);
  }

  // 4. Unattributed edges → layer 0 only (no fallback bucket for excluded classes)
  {
    const noGroupProjector = {
      config: {}, projectionDirection: { copy() { } },
      get: async () => ({
        visible: { attributes: { position: { array: positions } } }, // no group attr
      }),
    };
    const mockModel = {
      getItemsOfCategories: async () => ({ IFCWALL: [1], IFCFURNISHINGELEMENT: [11, 12] }),
    };
    const config = {
      step1: [{ id: 1, name: "GF", elevationMeters: 0, cutHeightMm: 1200, cutPlaneZ: 1.2 }],
      step2: {
        // Furniture deliberately EXCLUDED — must NOT appear anywhere.
        perClass: { IFCWALL: { layer: "A-WALL", color: "#FF0000", lineweight: 25 } },
        fallbackLayer0: ["IFCFURNISHINGELEMENT"], // legacy field — engine ignores it
      },
      step3: { enabled: false },
      step4: { units: "m", origin: "storey", mode: "model", filenames: [{ file: "gf.dxf", storeyIds: [1] }] },
    };
    const r = await runDxfExport(config, {
      model: mockModel, world: {}, THREE: mockTHREE,
      classifier: mockClassifier, projector: noGroupProjector,
      skipDownload: true,
    });
    ok(r.ok, "no-group: export ok");
    const d = r.drawings[0];
    const layer0 = d.lines.filter((l) => l.layer === "0");
    ok(layer0.length === 2, `no-group: unattributed edges → layer 0 (got ${layer0.length})`);
    ok(r.warnings.some((w) => /group attribution/.test(w.message)),
      "no-group: warning surfaced");
  }

  // 5. Cut pass: per-class ids passed to getSection, routed to the cut layer
  {
    const sectionCalls = [];
    const mockModel = {
      getItemsOfCategories: async () => ({ IFCWALL: [1, 2] }),
      getSection: async (plane, ids) => {
        sectionCalls.push(ids ? [...ids] : null);
        return {
          buffer: new Float32Array([
            0, 1.2, 0, 1, 1.2, 0, 1, 1.2, 1, 0, 1.2, 1,
          ]),
          index: 4,
          fillsIndices: [0, 1, 2, 0, 2, 3],
        };
      },
    };
    const config = {
      step1: [{ id: 1, name: "GF", elevationMeters: 0, cutHeightMm: 1200, cutPlaneZ: 1.2 }],
      step2: {
        cutSplitEnabled: true,
        perClass: {
          IFCWALL: {
            layer: "A-WALL", color: "#FF0000", lineweight: 25,
            cut: { include: true, layer: "A-WALL-CUT", color: "#FF0000", lineweight: 50 },
          },
        },
      },
      step3: { enabled: false },
      step4: { units: "m", origin: "storey", mode: "model", filenames: [{ file: "gf.dxf", storeyIds: [1] }] },
    };
    const r = await runDxfExport(config, {
      model: mockModel, world: {}, THREE: mockTHREE,
      classifier: mockClassifier, projector: mockProjector,
      skipDownload: true,
    });
    ok(r.ok, "cut: export ok");
    const cutLines = r.drawings[0].lines.filter((l) => l.layer === "A-WALL-CUT");
    ok(cutLines.length === 4, `cut: 4 section edges on -CUT layer (got ${cutLines.length})`);
    ok(sectionCalls.length === 1, "cut: one getSection per cut class");
    ok(Array.isArray(sectionCalls[0]) &&
      sectionCalls[0].includes(1) && sectionCalls[0].includes(2) &&
      sectionCalls[0].length === 2,
      "cut: getSection received exactly the class ids");
  }

  // 6. Furniture cut honored when wizard provides a cut mapping;
  //    cut.include === false suppresses the pass.
  {
    const sectionClasses = [];
    const mockModel = {
      getItemsOfCategories: async () => ({
        IFCFURNISHINGELEMENT: [21, 22],
        IFCDOOR: [31],
      }),
      getSection: async (plane, ids) => {
        sectionClasses.push([...ids]);
        return {
          buffer: new Float32Array([0, 1.2, 0, 1, 1.2, 0, 0, 1.2, 1]),
          index: 3,
          fillsIndices: [0, 1, 2],
        };
      },
    };
    const config = {
      step1: [{ id: 1, name: "GF", elevationMeters: 0, cutHeightMm: 1200, cutPlaneZ: 1.2 }],
      step2: {
        cutSplitEnabled: true,
        perClass: {
          IFCFURNISHINGELEMENT: {
            layer: "A-FURN", color: "#00AAFF", lineweight: 13,
            cut: { include: true, layer: "A-FURN-CUT", color: "#00AAFF", lineweight: 25 },
          },
          IFCDOOR: {
            layer: "A-DOOR", color: "#00FF00", lineweight: 25,
            cut: { include: false, layer: "A-DOOR-CUT", color: "#00FF00", lineweight: 50 },
          },
        },
      },
      step3: { enabled: false },
      step4: { units: "m", origin: "storey", mode: "model", filenames: [{ file: "gf.dxf", storeyIds: [1] }] },
    };
    const r = await runDxfExport(config, {
      model: mockModel, world: {}, THREE: mockTHREE,
      classifier: mockClassifier, projector: mockProjector,
      skipDownload: true,
    });
    ok(r.ok, "furn-cut: export ok");
    const furnCut = r.drawings[0].lines.filter((l) => l.layer === "A-FURN-CUT");
    ok(furnCut.length > 0, `furn-cut: furniture footprint on A-FURN-CUT (got ${furnCut.length})`);
    ok(sectionClasses.length === 1 && sectionClasses[0].includes(21),
      "furn-cut: only furniture sectioned (door cut.include=false respected)");
    const doorCut = r.drawings[0].lines.filter((l) => l.layer === "A-DOOR-CUT");
    ok(doorCut.length === 0, "furn-cut: no edges on suppressed A-DOOR-CUT");
  }

  // 7. Cut-only class (projection: false): sectioned, never projected.
  //    Hidden edges fuse into the visible layer (no -HID).
  {
    let projectedIds = null;
    const sectionClasses = [];
    const cutOnlyProjector = {
      projectionDirection: { copy() { } },
      nearPlane: 0, farPlane: 0,
      get: async (idMap) => {
        projectedIds = [...Object.values(idMap)[0]];
        return {
          visible: {
            attributes: {
              position: { array: new Float32Array([0, 0.5, 0, 5, 0.5, 0]) },
              group: { array: new Float32Array([0, 0]) },
            },
          },
          hidden: {
            attributes: {
              position: { array: new Float32Array([0, 0.5, 2, 5, 0.5, 2]) },
              group: { array: new Float32Array([0, 0]) },
            },
          },
          groups: { 0: { modelId: "model-key", localId: 1 } },
        };
      },
    };
    const mockModel = {
      getItemsOfCategories: async () => ({ IFCWALL: [1], IFCSLAB: [41, 42] }),
      getSection: async (plane, ids) => {
        sectionClasses.push([...ids]);
        return {
          buffer: new Float32Array([0, 1.2, 0, 1, 1.2, 0, 0, 1.2, 1]),
          index: 3,
          fillsIndices: [0, 1, 2],
        };
      },
    };
    const config = {
      step1: [{ id: 1, name: "GF", elevationMeters: 0, cutHeightMm: 1200, cutPlaneZ: 1.2 }],
      step2: {
        cutSplitEnabled: true,
        perClass: {
          IFCWALL: { projection: true, layer: "A-WALL", color: "#FF0000", lineweight: 25 },
          // Cut-only: main unchecked in the wizard, cut layer kept on.
          IFCSLAB: {
            projection: false, layer: "A-SLAB", color: "#888888", lineweight: 25,
            cut: { include: true, layer: "A-SLAB-CUT", color: "#888888", lineweight: 50 },
          },
        },
      },
      step3: { enabled: false },
      step4: { units: "m", origin: "storey", mode: "model", filenames: [{ file: "gf.dxf", storeyIds: [1] }] },
    };
    const r = await runDxfExport(config, {
      model: mockModel, world: {}, THREE: mockTHREE,
      classifier: mockClassifier, projector: cutOnlyProjector,
      skipDownload: true,
    });
    ok(r.ok, "cut-only: export ok");
    ok(Array.isArray(projectedIds) && projectedIds.length === 1 && projectedIds.includes(1),
      `cut-only: slab ids excluded from projection (projected: ${JSON.stringify(projectedIds)})`);
    const d = r.drawings[0];
    ok(d.lines.filter((l) => l.layer === "A-SLAB").length === 0,
      "cut-only: nothing on the slab's main layer");
    ok(d.lines.filter((l) => l.layer === "A-SLAB-CUT").length > 0,
      "cut-only: slab section on A-SLAB-CUT");
    ok(sectionClasses.length === 1 && sectionClasses[0].includes(41),
      "cut-only: getSection received slab ids");
    // Hidden fusion: visible + hidden wall segments both on A-WALL, none on A-WALL-HID
    const wall = d.lines.filter((l) => l.layer === "A-WALL");
    const wallHid = d.lines.filter((l) => l.layer === "A-WALL-HID");
    ok(wall.length === 2, `fuse: visible + hidden both on A-WALL (got ${wall.length})`);
    ok(wallHid.length === 0, "fuse: no -HID layer emitted");
  }

  // 8. Façade pipeline: a selected façade produces a drawing with routed edges
  {
    const mockModel = {
      getItemsOfCategories: async () => ({ IFCWALL: [1, 2], IFCDOOR: [3] }),
    };
    const config = {
      step1: [],   // façade-only export
      orientation: { north: { x: 0, z: -1 }, source: "world", planMode: "original" },
      facades: [{ key: "N", name: "North", alphaDeg: 0, selected: true }],
      step2: {
        cutSplitEnabled: false,
        perClass: {
          IFCWALL: { layer: "A-WALL", color: "#FF0000", lineweight: 25 },
          IFCDOOR: { layer: "A-DOOR", color: "#00FF00", lineweight: 25 },
        },
        allLayers: {
          IFCWALL: { projection: true, layer: "A-WALL", color: "#FF0000", lineweight: 25 },
          IFCDOOR: { projection: true, layer: "A-DOOR", color: "#00FF00", lineweight: 25 },
          IFCROOF: { projection: true, layer: "A-ROOF", color: "#FFAA00", lineweight: 25 },
        },
      },
      step3: { enabled: false, selection: {}, format: {} },
      step4: {
        units: "m", origin: "storey", mode: "model",
        filenames: [],
        facadeFilenames: [{ file: "north.dxf", facadeKey: "N" }],
      },
    };
    const r = await runDxfExport(config, {
      model: mockModel, world: {}, THREE: mockTHREE,
      classifier: mockClassifier, projector: mockProjector,
      skipDownload: true,
    });
    ok(r.ok, "façade: export ok");
    ok(r.drawings.length === 1, `façade: 1 drawing (got ${r.drawings.length})`);
    ok(r.drawings[0].lines.length > 0, `façade: edges routed (got ${r.drawings[0]?.lines.length})`);
    ok(r.drawings[0].lines.some((l) => l.layer === "A-WALL"),
      "façade: wall edges on A-WALL");
  }

  console.log(`[engine] ${pass}/${pass + fail} tests passed`);
  return { pass, fail };
}