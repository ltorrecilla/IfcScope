// ============================================================
// qcp-integrity.js — rules-free "Spatial / Model Integrity" checks
// ============================================================
// A lightweight global pass over the parsed IFC model (no IDS /
// QCheck rules file required). Inspired by the open-source
// model-checker rule set:
//   https://github.com/opensource-construction/model-checker
//
// PUBLIC API
//   runIntegrity(model)               -> IntegrityResult   (pure, Node-testable)
//   renderIntegrity(result, container) -> void             (DOM only)
//
// IntegrityResult = {
//   available: boolean,
//   checks: Check[]
// }
// Check kinds:
//   'name'       -> { value, passed }                         (display a single name)
//   'names'      -> { items:[{name,passed,guid}], passed }    (list of names)
//   'percentage' -> { total, passedCount, percent|null, failing:[{guid,label}] }
//   'amount'     -> { count, items:[{guid,name}] }
// ============================================================

import { parseArgs, decodeIfcString } from "./qcp-ifctext.js";
import { buildRelIndex } from "./qcp-relindex.js";

// i18n: window.t (common.js) with the English text as fallback
const tt = (k, fb, v) =>
  typeof window !== "undefined" && typeof window.t === "function"
    ? window.t(k, fb, v)
    : v ? String(fb).replace(/\{(\w+)\}/g, (m, x) => (v[x] != null ? String(v[x]) : m)) : fb;
// check labels on screen, by check id (the result object keeps English)
const INTEGRITY_LABELS = {
  "project-name": ["qiProjectName", "IfcProject Name filled?"],
  "building-name": ["qiBuildingName", "IfcBuilding Name filled?"],
  "storey-names": ["qiStoreyNames", "IfcBuildingStorey Names filled?"],
  "storey-relation": ["qiStoreyRelation", "Objects related to a Building Storey?"],
  "orphaned": ["qiOrphaned", "Orphaned objects (no container)?"],
  "elevation": ["qiElevation", "Elevation mismatches (object vs storey)?"],
  "object-name": ["qiObjectName", "Objects have a Name?"],
  "type-name": ["qiTypeName", "Objects have a Type Name?"],
  "material-name": ["qiMaterialName", "Objects have a Material Name?"],
  "predefined-type": ["qiPredefinedType", "Predefined Types defined?"],
  "proxies": ["qiProxies", "IfcBuildingElementProxy count"],
};
const checkLabel = (c) => (INTEGRITY_LABELS[c.id] ? tt(INTEGRITY_LABELS[c.id][0], c.label) : c.label);

// Physical "objects" considered for the percentage checks. Mirrors the
// element set used by the open-source model-checker so results line up.
const ELEMENT_TYPES = new Set([
  "IFCAIRTERMINAL", "IFCALARM", "IFCBEAM", "IFCCABLECARRIERFITTING", "IFCCABLECARRIERSEGMENT",
  "IFCCOLUMN", "IFCCOVERING", "IFCCURTAINWALL", "IFCDAMPER", "IFCDOOR", "IFCDUCTFITTING",
  "IFCDUCTSEGMENT", "IFCDUCTSILENCER", "IFCELECTRICAPPLIANCE", "IFCELECTRICDISTRIBUTIONBOARD",
  "IFCFAN", "IFCFIRESUPPRESSIONTERMINAL", "IFCFLOWMETER", "IFCFLOWSEGMENT", "IFCFOOTING",
  "IFCJUNCTIONBOX", "IFCLIGHTFIXTURE", "IFCMEMBER", "IFCOUTLET", "IFCPILE", "IFCPIPEFITTING",
  "IFCPIPESEGMENT", "IFCPUMP", "IFCRAILING", "IFCRAMPFLIGHT", "IFCSLAB", "IFCSTAIRFLIGHT",
  "IFCSWITCHINGDEVICE", "IFCSYSTEMFURNITUREELEMENT", "IFCTANK", "IFCVALVE", "IFCWALL",
  "IFCWASTETERMINAL", "IFCWINDOW", "IFCWALLSTANDARDCASE", "IFCBUILDINGELEMENTPROXY",
]);

// ---- small arg helpers ----------------------------------------------------
function strArg(a, i) {
  const v = a[i];
  if (v == null) return "";
  const t = String(v).trim();
  if (t === "$" || t === "*" || t === "") return "";
  return decodeIfcString(t.replace(/^'|'$/g, ""));
}
function refIds(a, i) {
  const v = a[i] == null ? "" : String(a[i]);
  return (v.match(/#(\d+)/g) || []).map((s) => parseInt(s.slice(1), 10));
}
function firstRef(a, i) {
  const r = refIds(a, i);
  return r.length ? r[0] : null;
}
// Trailing enum token (.STANDARD., .NOTDEFINED., ...) = PredefinedType when present.
function trailingEnum(a) {
  for (let i = a.length - 1; i >= 0; i--) {
    const t = String(a[i] == null ? "" : a[i]).trim();
    if (t === "$") continue;
    return /^\.([A-Z0-9_]+)\.$/.test(t) ? RegExp.$1 : null;
  }
  return null;
}

// ------------------------------------------------------------
// runIntegrity — pure global pass over the parsed model.
// ------------------------------------------------------------
export function runIntegrity(model) {
  const result = { available: false, checks: [] };
  if (!model || !model.entities || typeof model.entities.forEach !== "function") return result;

  const entities = model.entities;

  const elements = [];                 // {id, type, guid, name, args}
  const storeys = [];                  // {id, guid, name}
  let project = null, building = null;
  const elementToContainer = new Map(); // elementId -> relating spatial id
  const childToParent = new Map();      // childId -> parentId (IfcRelAggregates)
  const elementToType = new Map();      // elementId -> type entity id
  const elementToMaterial = new Map();  // elementId -> material entity id
  const typeNameById = new Map();       // typeId -> name
  const storeyIds = new Set();
  const proxies = [];                   // {guid, name}

  entities.forEach((ent) => {
    const t = ent.type;
    const a = parseArgs(ent.argsString);

    if (ELEMENT_TYPES.has(t)) {
      const guid = strArg(a, 0) || null;
      const el = { id: ent.id, type: t, guid, name: strArg(a, 2), args: a };
      elements.push(el);
      if (t === "IFCBUILDINGELEMENTPROXY") proxies.push({ guid, name: el.name });
      return;
    }

    switch (t) {
      case "IFCPROJECT":
        if (!project) project = { name: strArg(a, 2) };
        break;
      case "IFCBUILDING":
        if (!building) building = { name: strArg(a, 2) };
        break;
      case "IFCBUILDINGSTOREY":
        storeys.push({ id: ent.id, guid: strArg(a, 0) || null, name: strArg(a, 2) });
        storeyIds.add(ent.id);
        break;
      case "IFCRELCONTAINEDINSPATIALSTRUCTURE": {
        const relating = firstRef(a, 5);
        refIds(a, 4).forEach((eid) => elementToContainer.set(eid, relating));
        break;
      }
      case "IFCRELAGGREGATES": {
        const parent = firstRef(a, 4);
        refIds(a, 5).forEach((cid) => childToParent.set(cid, parent));
        break;
      }
      case "IFCRELDEFINESBYTYPE": {
        const typeId = firstRef(a, 5);
        refIds(a, 4).forEach((eid) => elementToType.set(eid, typeId));
        break;
      }
      case "IFCRELASSOCIATESMATERIAL": {
        const matId = firstRef(a, 5);
        refIds(a, 4).forEach((eid) => elementToMaterial.set(eid, matId));
        break;
      }
      default:
        break;
    }

    // Any *Type entity (IfcWallType, IfcDoorType, ...) — Name is arg #2.
    if (/TYPE$/.test(t) && !t.startsWith("IFCREL")) typeNameById.set(ent.id, strArg(a, 2));
  });

  // resolve an element's containing spatial structure (direct or via parent chain)
  const containerOf = (id) => {
    let cur = id, hops = 0;
    while (cur != null && hops < 32) {
      if (elementToContainer.has(cur)) return elementToContainer.get(cur);
      cur = childToParent.has(cur) ? childToParent.get(cur) : null;
      hops++;
    }
    return null;
  };

  const label = (el) => `[${el.type}] ${el.guid || "#" + el.id}`;

  // Resolve a material *name* reachable from any material entity:
  // IfcMaterialLayerSetUsage -> LayerSet -> Layer -> IfcMaterial, plus lists,
  // profiles and constituent sets. Recurses through IFCMATERIAL* refs and
  // falls back to a name-like string attribute. Memoized + cycle-guarded.
  const matNameCache = new Map();
  const resolveMaterialName = (id, depth) => {
    if (id == null || depth > 12) return "";
    if (matNameCache.has(id)) return matNameCache.get(id);
    const ent = entities.get(id);
    if (!ent || !ent.type) return "";
    matNameCache.set(id, ""); // cycle guard
    const a = parseArgs(ent.argsString);
    let name = "";
    if (ent.type === "IFCMATERIAL") {
      name = strArg(a, 0);
    } else if (ent.type.startsWith("IFCMATERIAL")) {
      // prefer a concrete IfcMaterial reached through nested material refs
      for (let i = 0; i < a.length && !name; i++) {
        for (const rid of refIds(a, i)) {
          const re = entities.get(rid);
          if (re && re.type && re.type.startsWith("IFCMATERIAL")) {
            name = resolveMaterialName(rid, depth + 1);
            if (name) break;
          }
        }
      }
      // fallback: a set/layer/profile name string on this entity
      if (!name) {
        for (let i = 0; i < a.length; i++) {
          const s = strArg(a, i);
          if (s) { name = s; break; }
        }
      }
    }
    matNameCache.set(id, name);
    return name;
  };

  // Material name for an element: direct association, else inherited from its type.
  const materialNameForElement = (el) => {
    const direct = elementToMaterial.get(el.id);
    let nm = direct != null ? resolveMaterialName(direct, 0) : "";
    if (nm) return nm;
    const tId = elementToType.get(el.id);
    if (tId != null) {
      const viaType = elementToMaterial.get(tId);
      if (viaType != null) nm = resolveMaterialName(viaType, 0);
    }
    return nm;
  };

  // builder for a percentage check
  const pct = (id, lbl, subset, predicate) => {
    let passedCount = 0;
    const failing = [];
    subset.forEach((el) => {
      if (predicate(el)) passedCount++;
      else failing.push({ guid: el.guid || null, label: label(el) });
    });
    const total = subset.length;
    return {
      id, label: lbl, kind: "percentage",
      total, passedCount,
      percent: total > 0 ? Math.round((passedCount / total) * 100) : null,
      failing,
    };
  };

  const checks = [];

  // 1) IfcProject Name
  checks.push({
    id: "project-name", label: "IfcProject Name filled?", kind: "name",
    value: project ? project.name : "", passed: !!(project && project.name),
  });

  // 2) IfcBuilding Name
  checks.push({
    id: "building-name", label: "IfcBuilding Name filled?", kind: "name",
    value: building ? building.name : "", passed: !!(building && building.name),
  });

  // 3) IfcBuildingStorey Names
  checks.push({
    id: "storey-names", label: "IfcBuildingStorey Names filled?", kind: "names",
    items: storeys.map((s) => ({ name: s.name, guid: s.guid, passed: !!s.name })),
    passed: storeys.length > 0 && storeys.every((s) => !!s.name),
  });

  // 4) Objects related to a spatial structure (storey)
  checks.push(pct("storey-relation", "Objects related to a Building Storey?", elements,
    (el) => containerOf(el.id) != null));

  // 4b) Orphaned objects — no spatial container (direct or inherited).
  {
    const orphans = elements.filter((el) => containerOf(el.id) == null);
    checks.push({
      id: "orphaned", label: "Orphaned objects (no container)?", kind: "amount",
      count: orphans.length,
      items: orphans.map((el) => ({ guid: el.guid, name: label(el) })),
    });
  }

  // 4c) Elevation mismatches — object placement Z outside its storey band.
  // Rules-free, reusing the shared relation/placement index.
  {
    let relIndex = null;
    try { relIndex = buildRelIndex(entities); } catch (e) { relIndex = null; }
    const mismatches = [];
    let checkable = 0;
    if (relIndex) {
      const TOL = 0.5;
      elements.forEach((el) => {
        const z = relIndex.placementZ.get(el.id);
        const sc = relIndex.spatialContainer.get(el.id);
        if (z === undefined || !sc || sc.elevation === null || sc.elevation === undefined) return;
        checkable++;
        const height = sc.height !== null && sc.height !== undefined ? sc.height : 5.0;
        const minZ = sc.elevation - TOL;
        const maxZ = sc.elevation + height + TOL;
        if (z < minZ || z > maxZ) {
          mismatches.push({
            guid: el.guid,
            name: `${label(el)} → Z=${z.toFixed(2)} outside ${sc.storeyName} [${minZ.toFixed(2)}…${maxZ.toFixed(2)}]`,
          });
        }
      });
    }
    checks.push({
      id: "elevation", label: "Elevation mismatches (object vs storey)?", kind: "amount",
      count: mismatches.length,
      items: mismatches,
      na: checkable === 0, // no resolvable placements/elevations -> not checkable
    });
  }

  // 5) Objects have a Name
  checks.push(pct("object-name", "Objects have a Name?", elements,
    (el) => !!el.name));

  // 6) Objects have a Type Name (related type name, or inline ObjectType)
  checks.push(pct("type-name", "Objects have a Type Name?", elements, (el) => {
    const tId = elementToType.get(el.id);
    const typeNm = tId != null ? typeNameById.get(tId) : "";
    if (typeNm) return true;
    return !!strArg(el.args, 4); // ObjectType attribute as fallback
  }));

  // 7) Objects have a Material Name (direct or via layer-set / type inheritance)
  checks.push(pct("material-name", "Objects have a Material Name?", elements,
    (el) => !!materialNameForElement(el)));

  // 8) Predefined Type defined (only for elements that carry one)
  const withPredef = elements
    .map((el) => ({ el, pdt: trailingEnum(el.args) }))
    .filter((x) => x.pdt != null);
  {
    let passedCount = 0;
    const failing = [];
    withPredef.forEach(({ el, pdt }) => {
      const ok = pdt !== "NOTDEFINED" && pdt !== "USERDEFINED";
      if (ok) passedCount++;
      else failing.push({ guid: el.guid || null, label: `${label(el)} → .${pdt}.` });
    });
    const total = withPredef.length;
    checks.push({
      id: "predefined-type", label: "Predefined Types defined?", kind: "percentage",
      total, passedCount,
      percent: total > 0 ? Math.round((passedCount / total) * 100) : null,
      failing,
    });
  }

  // 9) IfcBuildingElementProxy amount
  checks.push({
    id: "proxies", label: "IfcBuildingElementProxy count", kind: "amount",
    count: proxies.length,
    items: proxies.map((p) => ({ guid: p.guid, name: p.name })),
  });

  result.available = true;
  result.checks = checks;
  return result;
}

// ------------------------------------------------------------
// renderIntegrity — paint the result into a container (DOM).
// ------------------------------------------------------------
export function renderIntegrity(result, container) {
  if (typeof document === "undefined" || !container) return;
  if (!result || !result.available) {
    container.innerHTML = `<p class="text-[12px] text-slate-500 italic">${tt("qiRunInspection", "Run inspection to view model integrity.")}</p>`;
    return;
  }

  const esc = (s) => String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const toneText = (p) => (p == null ? "text-slate-400" : p >= 90 ? "text-emerald-600" : p >= 60 ? "text-amber-600" : "text-red-600");
  const toneBar = (p) => (p == null ? "bg-slate-300" : p >= 90 ? "bg-emerald-500" : p >= 60 ? "bg-amber-500" : "bg-red-500");

  // clickable element line (jumps to 3D when the audit instance is available)
  const elemLine = (guid, text) => {
    const t = esc(text);
    if (guid) {
      return `<button type="button" onclick="window.qcpAudit&&window.qcpAudit.focusGuid&&window.qcpAudit.focusGuid('${esc(guid)}')" class="block w-full text-left text-[11px] font-mono text-slate-600 hover:text-accent hover:underline truncate">${t}</button>`;
    }
    return `<span class="block text-[11px] font-mono text-slate-500 truncate">${t}</span>`;
  };

  const MAX_LIST = 200;
  const failingBlock = (failing) => {
    if (!failing.length) return `<p class="text-[11px] text-emerald-600 mt-1">${esc(tt("qiAllPassed", "All passed."))}</p>`;
    const shown = failing.slice(0, MAX_LIST).map((f) => elemLine(f.guid, f.label)).join("");
    const more = failing.length > MAX_LIST ? `<p class="text-[11px] text-slate-400 mt-1">${esc(tt("qiAndMore", "…and {n} more", { n: failing.length - MAX_LIST }))}</p>` : "";
    return `<div class="mt-1 space-y-0.5 max-h-40 overflow-y-auto scrollbar-thin pr-1">${shown}${more}</div>`;
  };

  const rowName = (c) => {
    const ok = c.passed;
    const val = c.value ? esc(c.value) : "—";
    return `
      <div class="flex items-center justify-between gap-2 text-[12px] py-1 border-b border-slate-100">
        <div class="flex items-center gap-1.5 min-w-0">
          <i data-lucide="${ok ? "check" : "x"}" class="w-3.5 h-3.5 ${ok ? "text-emerald-500" : "text-red-500"} shrink-0"></i>
          <span class="text-slate-700 truncate">${esc(checkLabel(c))}</span>
        </div>
        <span class="font-semibold ${ok ? "text-slate-800" : "text-red-600"} truncate max-w-[150px]" title="${val}">${val}</span>
      </div>`;
  };

  const rowNames = (c) => {
    const ok = c.passed;
    const head = esc(tt("qiNStoreys", "{n} storey(s)", { n: c.items.length }));
    const body = c.items.length
      ? c.items.map((s) => `
          <div class="flex items-center gap-1.5 text-[11px] truncate">
            <i data-lucide="${s.passed ? "check" : "x"}" class="w-3 h-3 ${s.passed ? "text-emerald-500" : "text-red-500"} shrink-0"></i>
            <span class="truncate ${s.passed ? "text-slate-600" : "text-red-600"}">${s.name ? esc(s.name) : esc(tt("qiUnnamed", "(unnamed)"))}</span>
          </div>`).join("")
      : `<p class="text-[11px] text-red-600">${esc(tt("qiNoStoreys", "No building storeys found."))}</p>`;
    return `
      <details class="group border-b border-slate-100">
        <summary class="flex items-center justify-between gap-2 text-[12px] py-1 cursor-pointer select-none list-none [&::-webkit-details-marker]:hidden">
          <div class="flex items-center gap-1.5 min-w-0">
            <i data-lucide="chevron-right" class="w-3.5 h-3.5 text-slate-400 transition-transform group-open:rotate-90 shrink-0"></i>
            <span class="text-slate-700 truncate">${esc(checkLabel(c))}</span>
          </div>
          <span class="font-semibold ${ok ? "text-emerald-600" : "text-red-600"} shrink-0">${head}</span>
        </summary>
        <div class="pl-5 pb-2 space-y-0.5 max-h-40 overflow-y-auto scrollbar-thin pr-1">${body}</div>
      </details>`;
  };

  const rowPct = (c) => {
    const p = c.percent;
    const pctLabel = p == null ? "N/A" : `${p}%`;
    return `
      <details class="group border-b border-slate-100">
        <summary class="flex items-center justify-between gap-2 text-[12px] py-1 cursor-pointer select-none list-none [&::-webkit-details-marker]:hidden">
          <div class="flex items-center gap-1.5 min-w-0">
            <i data-lucide="chevron-right" class="w-3.5 h-3.5 text-slate-400 transition-transform group-open:rotate-90 shrink-0"></i>
            <span class="text-slate-700 truncate">${esc(checkLabel(c))}</span>
          </div>
          <span class="font-bold ${toneText(p)} shrink-0">${pctLabel}</span>
        </summary>
        <div class="pl-5 pb-2">
          <div class="w-full bg-slate-200 rounded-full h-1.5 mb-1.5"><div class="${toneBar(p)} h-1.5 rounded-full transition-all" style="width:${p == null ? 0 : p}%"></div></div>
          <p class="text-[11px] text-slate-500">${esc(tt("qiPassed", "{p}/{n} passed", { p: c.passedCount, n: c.total }))}${c.failing.length ? " · " + esc(tt("qiFailing", "{n} failing", { n: c.failing.length })) : ""}</p>
          ${c.total > 0 ? failingBlock(c.failing) : `<p class="text-[11px] text-slate-400 mt-1">${esc(tt("qiNoApplicable", "No applicable objects."))}</p>`}
        </div>
      </details>`;
  };

  const rowAmount = (c) => {
    if (c.na) {
      return `
        <div class="flex items-center justify-between gap-2 text-[12px] py-1 border-b border-slate-100">
          <div class="flex items-center gap-1.5 min-w-0">
            <i data-lucide="minus" class="w-3.5 h-3.5 text-slate-400 shrink-0"></i>
            <span class="text-slate-700 truncate">${esc(checkLabel(c))}</span>
          </div>
          <span class="font-bold text-slate-400 shrink-0">N/A</span>
        </div>`;
    }
    const has = c.count > 0;
    const color = has ? "text-amber-600" : "text-emerald-600";
    if (!has) {
      return `
        <div class="flex items-center justify-between gap-2 text-[12px] py-1 border-b border-slate-100">
          <div class="flex items-center gap-1.5 min-w-0">
            <i data-lucide="check" class="w-3.5 h-3.5 text-emerald-500 shrink-0"></i>
            <span class="text-slate-700 truncate">${esc(checkLabel(c))}</span>
          </div>
          <span class="font-bold ${color} shrink-0">0</span>
        </div>`;
    }
    const list = c.items.slice(0, MAX_LIST)
      .map((p) => elemLine(p.guid, `${p.name || tt("qiUnnamed", "(unnamed)")}  ${p.guid || ""}`)).join("");
    const more = c.items.length > MAX_LIST ? `<p class="text-[11px] text-slate-400 mt-1">${esc(tt("qiAndMore", "…and {n} more", { n: c.items.length - MAX_LIST }))}</p>` : "";
    return `
      <details class="group border-b border-slate-100">
        <summary class="flex items-center justify-between gap-2 text-[12px] py-1 cursor-pointer select-none list-none [&::-webkit-details-marker]:hidden">
          <div class="flex items-center gap-1.5 min-w-0">
            <i data-lucide="chevron-right" class="w-3.5 h-3.5 text-slate-400 transition-transform group-open:rotate-90 shrink-0"></i>
            <span class="text-slate-700 truncate">${esc(checkLabel(c))}</span>
          </div>
          <span class="font-bold ${color} shrink-0">${c.count}</span>
        </summary>
        <div class="pl-5 pb-2 space-y-0.5 max-h-40 overflow-y-auto scrollbar-thin pr-1">${list}${more}</div>
      </details>`;
  };

  const rows = result.checks.map((c) => {
    if (c.kind === "name") return rowName(c);
    if (c.kind === "names") return rowNames(c);
    if (c.kind === "percentage") return rowPct(c);
    if (c.kind === "amount") return rowAmount(c);
    return "";
  }).join("");

  container.innerHTML = `
    <p class="text-[10.5px] font-bold text-slate-400 uppercase tracking-wide mb-1">${esc(tt("qiHeading", "Model Integrity · no rules required"))}</p>
    <div class="flex flex-col">${rows}</div>`;

  if (typeof window !== "undefined" && window.lucide && window.lucide.createIcons) window.lucide.createIcons();
}
