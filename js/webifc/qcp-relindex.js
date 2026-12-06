// ============================================================
// qcp-relindex.js — cross-element index + advanced checks
// ============================================================
// The relationship layer of the audit. Walks the parsed entity map
// once to produce lookup tables (spatial container, hosting, system,
// placement Z, GlobalIds), then evaluates the QCheck rule types that
// cannot be judged from a single cell:
//
//   GuidUniqueness      duplicate GlobalId (model- or class-scoped)
//   Orphan              not contained / aggregated / hosted / in system
//   ElevationAlignment  placement Z outside its declared storey range
//   ForbiddenValues     value on a blocklist (value-level, listed here
//                       because it is an "extended" QCheck type)
//   cross-property      regex over a value resolved through a relation
//
// Pure: no engine, no DOM. Depends only on sibling modules in this
// same folder (js/webifc): parseArgs from qcp-ifctext, translateShorthand
// from qcp-rules.
//
// Lives alongside the others under js/webifc/.
// ============================================================

import { parseArgs } from "./qcp-ifctext.js";
import { translateShorthand } from "./qcp-rules.js";

// Check types that target a Pset+Property value (cell-style). Anything
// outside this set is an element/relationship-level rule.
export const PROPERTY_TARGETED = new Set([
  "required",
  "existence",
  "mandatory",
  "uniqueness",
  "regex",
  "cross-property",
  "forbiddenvalues",
]);

// ------------------------------------------------------------
// buildRelIndex — four-pass sweep over the parsed entities.
// Returns { spatialContainer, aggregationParent, hostingParent,
//           systemAssignments, storeys, placementZ, globalIds, argsCache }
// All keys are numeric IFC entity ids.
// ------------------------------------------------------------
export function buildRelIndex(entities) {
  const argsCache = new Map();
  const argsOf = (id) => {
    if (argsCache.has(id)) return argsCache.get(id);
    const ent = entities.get(id);
    if (!ent) {
      argsCache.set(id, null);
      return null;
    }
    const a = parseArgs(ent.argsString);
    argsCache.set(id, a);
    return a;
  };

  const stripStr = (s) =>
    s && s !== "$" && s !== "*" ? String(s).replace(/^'|'$/g, "") : "";
  const refId = (s) => {
    if (!s) return NaN;
    const m = String(s).match(/#?(\d+)/);
    return m ? parseInt(m[1], 10) : NaN;
  };
  const refList = (s) => {
    if (!s) return [];
    const out = [];
    String(s)
      .replace(/[()]/g, "")
      .split(",")
      .forEach((x) => {
        const n = parseInt(x.replace(/[^0-9]/g, ""), 10);
        if (!isNaN(n)) out.push(n);
      });
    return out;
  };

  const spatialContainer = new Map();
  const aggregationParent = new Map();
  const hostingParent = new Map();
  const systemAssignments = new Map();
  const storeys = new Map();
  const placementZ = new Map();
  const globalIds = new Map();

  // Pass 1: GlobalIds (any IfcRoot-ish) + storey elevations.
  entities.forEach((ent, id) => {
    const a = argsOf(id);
    if (!a || a.length === 0) return;
    const maybeGuid = stripStr(a[0]);
    if (maybeGuid && /^[0-9A-Za-z_$]{22}$/.test(maybeGuid)) {
      globalIds.set(id, maybeGuid);
    }
    if (ent.type === "IFCBUILDINGSTOREY") {
      const name = stripStr(a[2]);
      const elevRaw = a[9] !== undefined ? a[9] : "$";
      const elevation =
        elevRaw !== "$" && !isNaN(parseFloat(elevRaw)) ? parseFloat(elevRaw) : null;
      storeys.set(id, { name: name || `Storey #${id}`, elevation, height: null });
    }
  });

  // Pass 2: relationship entities in one sweep.
  entities.forEach((ent, id) => {
    if (!ent || !ent.type || !ent.type.startsWith("IFCREL")) return;
    const a = argsOf(id);
    if (!a) return;

    if (ent.type === "IFCRELCONTAINEDINSPATIALSTRUCTURE") {
      if (a.length < 6) return;
      const elements = refList(a[4]);
      const struct = refId(a[5]);
      const structEnt = entities.get(struct);
      let storeyMeta = null;
      if (structEnt && structEnt.type === "IFCBUILDINGSTOREY" && storeys.has(struct)) {
        const s = storeys.get(struct);
        storeyMeta = {
          storeyId: struct,
          storeyName: s.name,
          elevation: s.elevation,
          height: s.height,
        };
      } else if (structEnt) {
        storeyMeta = {
          storeyId: struct,
          storeyName:
            stripStr((argsOf(struct) || [])[2]) || `${structEnt.type}#${struct}`,
          elevation: null,
          height: null,
        };
      }
      elements.forEach((eId) => {
        if (storeyMeta) spatialContainer.set(eId, storeyMeta);
      });
    } else if (ent.type === "IFCRELAGGREGATES") {
      if (a.length < 6) return;
      const parent = refId(a[4]);
      refList(a[5]).forEach((cId) => aggregationParent.set(cId, parent));
    } else if (ent.type === "IFCRELFILLSELEMENT") {
      if (a.length < 6) return;
      const opening = refId(a[4]);
      const filler = refId(a[5]);
      if (!isNaN(filler)) hostingParent.set(filler, opening);
    } else if (ent.type === "IFCRELVOIDSELEMENT") {
      if (a.length < 6) return;
      const host = refId(a[4]);
      const opening = refId(a[5]);
      // Promote anything pointing at the opening to point at the host wall.
      hostingParent.forEach((val, key) => {
        if (val === opening) hostingParent.set(key, host);
      });
    } else if (ent.type === "IFCRELASSIGNSTOGROUP") {
      if (a.length < 7) return;
      const objs = refList(a[4]);
      const grp = refId(a[6]);
      const grpEnt = entities.get(grp);
      if (
        grpEnt &&
        (grpEnt.type === "IFCDISTRIBUTIONSYSTEM" ||
          grpEnt.type === "IFCSYSTEM" ||
          grpEnt.type === "IFCBUILDINGSYSTEM")
      ) {
        objs.forEach((o) => systemAssignments.set(o, grp));
      }
    }
  });

  // Pass 3: resolve placement Z by walking IfcLocalPlacement chains.
  const resolveZ = (placementId, depth = 0) => {
    if (depth > 16 || isNaN(placementId)) return 0;
    const placement = entities.get(placementId);
    if (!placement || placement.type !== "IFCLOCALPLACEMENT") return 0;
    const pa = argsOf(placementId);
    if (!pa) return 0;
    const relToId = refId(pa[0]);
    const relPlacementId = refId(pa[1]);
    let z = 0;
    const relPlacement = entities.get(relPlacementId);
    if (relPlacement && relPlacement.type === "IFCAXIS2PLACEMENT3D") {
      const ra = argsOf(relPlacementId);
      if (ra) {
        const locId = refId(ra[0]);
        const loc = entities.get(locId);
        if (loc && loc.type === "IFCCARTESIANPOINT") {
          const la = argsOf(locId);
          if (la && la[0]) {
            const coords = la[0]
              .replace(/[()]/g, "")
              .split(",")
              .map((s) => parseFloat(s));
            if (coords.length >= 3 && !isNaN(coords[2])) z = coords[2];
          }
        }
      }
    }
    if (!isNaN(relToId)) z += resolveZ(relToId, depth + 1);
    return z;
  };
  entities.forEach((ent, id) => {
    if (!ent || !ent.type || !ent.type.startsWith("IFC")) return;
    const a = argsOf(id);
    if (!a || a.length < 6) return;
    const placementId = refId(a[5]); // IfcProduct.ObjectPlacement
    if (!isNaN(placementId)) {
      const p = entities.get(placementId);
      if (p && p.type === "IFCLOCALPLACEMENT") {
        placementZ.set(id, resolveZ(placementId));
      }
    }
  });

  // Pass 4: derive storey heights from sorted elevations.
  const storeyList = Array.from(storeys.entries())
    .filter(([, s]) => s.elevation !== null)
    .sort((a, b) => a[1].elevation - b[1].elevation);
  for (let i = 0; i < storeyList.length; i++) {
    const [, s] = storeyList[i];
    if (s.height === null && i + 1 < storeyList.length) {
      s.height = storeyList[i + 1][1].elevation - s.elevation;
    }
  }

  return {
    spatialContainer,
    aggregationParent,
    hostingParent,
    systemAssignments,
    storeys,
    placementZ,
    globalIds,
    argsCache,
  };
}

// ------------------------------------------------------------
// Precompute helpers (run once per audit, shared across rules).
// ------------------------------------------------------------

// GUID duplicate counters. Returns { byClass: Map<class, Map<guid,n>>,
//                                     model: Map<guid,n> }
export function buildGuidCounts(entities, relIndex) {
  const byClass = new Map();
  const model = new Map();
  relIndex.globalIds.forEach((guid, eId) => {
    const ent = entities.get(eId);
    if (!ent) return;
    model.set(guid, (model.get(guid) || 0) + 1);
    if (!byClass.has(ent.type)) byClass.set(ent.type, new Map());
    const m = byClass.get(ent.type);
    m.set(guid, (m.get(guid) || 0) + 1);
  });
  return { byClass, model };
}

// Per-property duplicate counters for value-level Uniqueness rules.
// elData = { [id]: { className, props:{ "PSET:::PROP": value } } }
// Returns { "PSET:::PROP": { value: count } }.
export function buildUniquenessMaps(elData, qcheckRules) {
  const maps = {};
  qcheckRules
    .filter((r) => r.check_type && r.check_type.toLowerCase() === "uniqueness")
    .forEach((rule) => {
      const psetName = rule.target_pset ? rule.target_pset.toUpperCase() : "";
      const propName = rule.target_property ? rule.target_property.toUpperCase() : "";
      Object.values(elData)
        .filter((el) => el.className.toUpperCase() === rule.entity.toUpperCase())
        .forEach((el) => {
          Object.keys(el.props).forEach((k) => {
            const [kPset, kProp] = k.split(":::");
            if (kPset.toUpperCase() === psetName && kProp.toUpperCase() === propName) {
              const val = String(el.props[k]).trim();
              if (val && val !== "-") {
                if (!maps[k]) maps[k] = {};
                maps[k][val] = (maps[k][val] || 0) + 1;
              }
            }
          });
        });
    });
  return maps;
}

// Resolve a {namespace.Pset.Prop} traversal token for cross-property rules.
// head may be self | contained_in | aggregated_in | host.
function resolveTraversal(elId, token, elData, relIndex) {
  const parts = token.split(".").map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) return "";
  let head, rest;
  if (["self", "contained_in", "aggregated_in", "host"].includes(parts[0])) {
    head = parts[0];
    rest = parts.slice(1);
  } else {
    head = "self";
    rest = parts;
  }

  let targetEl = null;
  const nId = parseInt(elId, 10);
  if (head === "self") {
    targetEl = elData[elId] || null;
  } else if (head === "contained_in") {
    const ctx = relIndex.spatialContainer.get(nId);
    if (ctx && ctx.storeyId !== undefined) targetEl = elData[ctx.storeyId] || null;
  } else if (head === "aggregated_in") {
    const parentId = relIndex.aggregationParent.get(nId);
    if (parentId !== undefined) targetEl = elData[parentId] || null;
  } else if (head === "host") {
    const hostId = relIndex.hostingParent.get(nId);
    if (hostId !== undefined) targetEl = elData[hostId] || null;
  }

  if (!targetEl || rest.length === 0) return "";
  const propTok = rest[rest.length - 1].toUpperCase();
  const psetTok = rest.length >= 2 ? rest[0].toUpperCase() : null;
  const key = Object.keys(targetEl.props).find((k) => {
    const [p, n] = k.split(":::");
    if (n.toUpperCase() !== propTok) return false;
    if (psetTok && p.toUpperCase() !== psetTok) return false;
    return true;
  });
  return key ? String(targetEl.props[key] || "") : "";
}

// ------------------------------------------------------------
// evaluateQcRule — judge ONE rule against ONE element.
//
// ctx = {
//   entities,        // parsed Map (for GuidUniqueness)
//   relIndex,        // buildRelIndex output
//   elData,          // { [id]: {className, props} }
//   guidCounts,      // buildGuidCounts output (only if a GuidUniqueness rule exists)
//   uniquenessMaps,  // buildUniquenessMaps output (only if a Uniqueness rule exists)
// }
//
// Returns a normalized verdict the dashboard aggregates:
//   {
//     counted:  bool,    // include in the score denominator
//     failed:   bool,
//     severity: 'Error'|'Warning'|'Info',
//     label:    string|null,
//     category: 'value'|'missing'|'guid'|'orphan'|'elevation'|'skip',
//     missingPset: string|null
//   }
// category 'skip' means not applicable — ignore entirely.
// ------------------------------------------------------------
export function evaluateQcRule(rule, elId, ctx) {
  const { relIndex, elData, guidCounts, uniquenessMaps, entities } = ctx;
  const el = elData[elId] || elData[String(elId)];
  if (!el) return SKIP;
  const elClass = el.className.toUpperCase();
  const severity = rule.severity || "Error";
  const cType = String(rule.check_type || "").trim().toLowerCase();
  const cTypeOriginal = String(rule.check_type || "").trim();

  // ---------- value-targeted rules ----------
  if (PROPERTY_TARGETED.has(cType)) {
    const psetName = rule.target_pset ? rule.target_pset.toUpperCase() : "";
    const propName = rule.target_property ? rule.target_property.toUpperCase() : "";
    const actualPropKey = Object.keys(el.props).find((k) => {
      const [kPset, kProp] = k.split(":::");
      const matchProp = kProp.toUpperCase() === propName;
      const matchPset = psetName ? kPset.toUpperCase() === psetName : true;
      return matchProp && matchPset;
    });

    if (!actualPropKey) {
      // ForbiddenValues is permissive on absence — skip, don't count.
      if (cType === "forbiddenvalues") return SKIP;
      const lbl = psetName
        ? `(${rule.target_pset}) -> ${rule.target_property}`
        : rule.target_property;
      return {
        counted: true,
        failed: true,
        severity,
        label: `[${elClass}] ${lbl}`,
        category: "missing",
        missingPset: psetName ? `[${elClass}] (${rule.target_pset})` : null,
      };
    }

    const valStr = String(el.props[actualPropKey] || "").trim();
    const isEmpty = !valStr || valStr === "-";
    let failed = false;

    if (cType === "required" || cType === "existence" || cType === "mandatory") {
      if (isEmpty) failed = true;
    } else if (cType === "uniqueness") {
      const umap = uniquenessMaps || {};
      if (!isEmpty && umap[actualPropKey] && umap[actualPropKey][valStr] > 1) failed = true;
    } else if (cType === "regex") {
      try {
        if (!new RegExp(rule.formula_or_pattern).test(valStr)) failed = true;
      } catch (e) {
        /* invalid pattern → treat as pass */
      }
    } else if (cType === "cross-property") {
      let pattern = rule.formula_or_pattern || "";
      let resolved = pattern.replace(/\{([^}]+)\}/g, (m, p1) => {
        const r = resolveTraversal(elId, p1.trim(), elData, relIndex);
        return r.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); // escape resolved literal
      });
      resolved = translateShorthand(resolved);
      try {
        if (!new RegExp(resolved).test(valStr)) failed = true;
      } catch (e) {
        /* invalid pattern → pass */
      }
    } else if (cType === "forbiddenvalues") {
      if (!isEmpty) {
        const list = Array.isArray(rule.forbidden_values) ? rule.forbidden_values : [];
        const trim = rule.trim_whitespace !== false;
        const cs = !!rule.case_sensitive;
        const mode = rule.match_mode || "exact";
        const subject = trim ? valStr.trim() : valStr;
        const subjectN = cs ? subject : subject.toLowerCase();
        for (const f of list) {
          const cand = trim ? String(f).trim() : String(f);
          const candN = cs ? cand : cand.toLowerCase();
          const hit = mode === "contains" ? subjectN.includes(candN) : subjectN === candN;
          if (hit) {
            failed = true;
            break;
          }
        }
      }
    }

    return {
      counted: true,
      failed,
      severity,
      label: failed ? `[${elClass}] ${rule.target_property} = "${valStr}"` : null,
      category: "value",
      missingPset: null,
    };
  }

  // ---------- GuidUniqueness ----------
  if (cTypeOriginal === "GuidUniqueness") {
    const guid = relIndex.globalIds.get(elId) || relIndex.globalIds.get(Number(elId));
    if (!guid) {
      return verdict(true, severity, `[${elClass}] Element #${elId} has no GlobalId`, "guid");
    }
    const useClass = String(rule.scope || "").toLowerCase() === "class";
    const counter = useClass
      ? (guidCounts && guidCounts.byClass.get(el.className)) || new Map()
      : (guidCounts && guidCounts.model) || new Map();
    if ((counter.get(guid) || 0) > 1) {
      return verdict(true, severity, `[${elClass}] Duplicate GlobalId "${guid}"`, "guid");
    }
    return verdict(false, severity, null, "guid");
  }

  // ---------- Orphan ----------
  if (cTypeOriginal === "Orphan") {
    const mode = String(rule.orphan_mode || "spatial").toLowerCase();
    const nId = Number(elId);
    let isOrphan = false;
    if (mode === "spatial") isOrphan = !relIndex.spatialContainer.has(nId);
    else if (mode === "hierarchical") isOrphan = !relIndex.aggregationParent.has(nId);
    else if (mode === "hosting") isOrphan = !relIndex.hostingParent.has(nId);
    else if (mode === "system") isOrphan = !relIndex.systemAssignments.has(nId);
    if (isOrphan) {
      return verdict(
        true,
        severity,
        `[${elClass}] Element #${elId} orphan (${mode})`,
        "orphan",
      );
    }
    return verdict(false, severity, null, "orphan");
  }

  // ---------- ElevationAlignment ----------
  if (cTypeOriginal === "ElevationAlignment") {
    const nId = Number(elId);
    const ctxStorey = relIndex.spatialContainer.get(nId);
    const z = relIndex.placementZ.get(nId);
    const tolBelow = isFinite(rule.tolerance_below) ? rule.tolerance_below : 0.5;
    const tolAbove = isFinite(rule.tolerance_above) ? rule.tolerance_above : 0.5;
    const pat = rule.storey_pattern || "";

    if (z === undefined) {
      return verdict(true, severity, `[${elClass}] #${elId} has no resolvable placement Z`, "elevation");
    }
    if (!ctxStorey || ctxStorey.elevation === null || ctxStorey.elevation === undefined) {
      return verdict(
        true,
        severity,
        `[${elClass}] #${elId} not contained in a storey with a known elevation`,
        "elevation",
      );
    }
    let patOk = true;
    if (pat) {
      try {
        patOk = new RegExp(pat).test(ctxStorey.storeyName || "");
      } catch (e) {
        patOk = true;
      }
    }
    if (!patOk) return SKIP; // storey didn't match pattern → exclude from score
    const minZ = ctxStorey.elevation - tolBelow;
    const height =
      ctxStorey.height !== null && ctxStorey.height !== undefined ? ctxStorey.height : 5.0;
    const maxZ = ctxStorey.elevation + height + tolAbove;
    if (z < minZ || z > maxZ) {
      return verdict(
        true,
        severity,
        `[${elClass}] #${elId} Z=${z.toFixed(3)} outside ${ctxStorey.storeyName} [${minZ.toFixed(3)}…${maxZ.toFixed(3)}]`,
        "elevation",
      );
    }
    return verdict(false, severity, null, "elevation");
  }

  return SKIP; // unknown type
}

const SKIP = Object.freeze({
  counted: false,
  failed: false,
  severity: "Info",
  label: null,
  category: "skip",
  missingPset: null,
});

function verdict(failed, severity, label, category) {
  return { counted: true, failed, severity, label, category, missingPset: null };
}
