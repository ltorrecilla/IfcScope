// ============================================================
// ext-textsource.js, external data overlay: IFC-text source
// ============================================================
// Drop-in alternative to ExtMatcher (ext-match.js) backed by the
// qcp parsed text model (qcp-ifctext.parseIfc) instead of the
// Fragments model. This is what makes the External Data tab work
// WITHOUT loading the 3D viewer first, same route the qcp
// explorer takes via ensureParsed().
//
// Interface parity with ExtMatcher:
//   ready, listClasses(), listKeyCandidates(cls),
//   buildModelIndex(cls, keyPath, {onProgress}),
//   readModelColumns(localIds, paths)
//
// IFC expressIDs in the text model ARE the fragments localIds,
// so indexes built here stay valid when the viewer loads later.
//
// Key paths use ":::" as the pset/prop separator internally
// (pset names may legally contain dots); display labels use ".".
//
// Lives alongside the others under js/webifc/.
// ============================================================

// build handshake, bootstrap warns if module versions diverge
// v12: scoped dark interface styling and theme-safe menus.
// v13: files renamed with hyphens (ext-*.js), no behaviour change.
export const EXT_BUILD = 13;

import {
  parseArgs,
  decodeIfcString,
  getPropertiesFromPset,
  getDirectAttributes,
  DIRECT_ATTR_PSET,
} from "./qcp-ifctext.js";
import { normalizeKey } from "./ext-match.js";

const SAMPLE_SIZE = 25;

function stripQuotes(s) {
  if (typeof s !== "string") return "";
  return s.startsWith("'") && s.endsWith("'") ? s.slice(1, -1) : s;
}

export class ExtTextSource {
  // model: result of parseIfc(), { entities, allRels, classToPsets, classInstances, meta }
  constructor(model) {
    this.model = model || null;
    this._elemPsets = null; // Map(elemId -> [psetEnt]) lazily built
    this._argsCache = new Map(); // elemId -> parsed args
  }

  get ready() {
    return !!(this.model && this.model.entities && this.model.classInstances);
  }

  // --------------------------------------------------------
  // element -> pset entities index (one pass over allRels,
  // mirrors parseIfc Pass B but keyed by element)
  // --------------------------------------------------------
  _ensureElemPsets() {
    if (this._elemPsets) return this._elemPsets;
    const map = new Map();
    const { entities, allRels } = this.model;
    for (const relId of allRels || []) {
      const rel = entities.get(relId);
      if (!rel) continue;
      const args = parseArgs(rel.argsString);
      if (args.length < 6) continue;
      const relatedStr = args[4];
      const rootRefId = parseInt(args[5].replace(/[^0-9]/g, ""));
      const rootRef = entities.get(rootRefId);
      const psets = [];
      if (rootRef) {
        if (rootRef.type === "IFCPROPERTYSET" || rootRef.type === "IFCELEMENTQUANTITY") {
          psets.push(rootRef);
        } else if (rootRef.type === "IFCPROPERTYSETDEFINITIONSET") {
          const setArgs = parseArgs(rootRef.argsString);
          if (setArgs.length >= 1) {
            setArgs[0]
              .replace(/[()]/g, "")
              .split(",")
              .map((s) => parseInt(s.replace(/[^0-9]/g, "")))
              .filter((n) => !isNaN(n))
              .forEach((id) => {
                const inner = entities.get(id);
                if (inner && (inner.type === "IFCPROPERTYSET" || inner.type === "IFCELEMENTQUANTITY"))
                  psets.push(inner);
              });
          }
        }
      }
      if (!psets.length) continue;
      relatedStr
        .replace(/[()]/g, "")
        .split(",")
        .map((s) => parseInt(s.replace(/[^0-9]/g, "")))
        .filter((n) => !isNaN(n))
        .forEach((elemId) => {
          if (!map.has(elemId)) map.set(elemId, []);
          map.get(elemId).push(...psets);
        });
    }
    this._elemPsets = map;
    return map;
  }

  _args(elemId) {
    if (this._argsCache.has(elemId)) return this._argsCache.get(elemId);
    const ent = this.model.entities.get(elemId);
    const args = ent ? parseArgs(ent.argsString) : [];
    this._argsCache.set(elemId, args);
    return args;
  }

  // products: args[0]=GlobalId, args[2]=Name (same convention qcp table uses)
  _globalId(elemId) {
    return decodeIfcString(stripQuotes(this._args(elemId)[0] || "")) || "";
  }
  _name(elemId) {
    const raw = this._args(elemId)[2];
    if (!raw || raw === "$") return "";
    return decodeIfcString(stripQuotes(raw));
  }

  // all "PSET:::PROP" -> value pairs for one element (per-call, uncached -
  // callers iterate once per element)
  _propsOf(elemId) {
    const psets = this._ensureElemPsets().get(elemId);
    if (!psets) return {};
    const out = {};
    for (const psetEnt of psets) {
      const pArgs = parseArgs(psetEnt.argsString);
      let psetName = pArgs.length >= 3 ? decodeIfcString(stripQuotes(pArgs[2])) : "";
      if (!psetName || psetName === "$") psetName = `[Unnamed ${psetEnt.type} #${psetEnt.id}]`;
      Object.assign(out, getPropertiesFromPset(psetEnt, psetName, this.model.entities));
    }
    return out;
  }

  // direct IFC attributes as "Attributes:::X" pairs (per-call)
  _directOf(elemId) {
    const ent = this.model.entities.get(elemId);
    return ent ? getDirectAttributes(ent) : {};
  }

  // path forms: "Name" | "GlobalId" | "Attributes:::X" | "Pset:::Prop"
  _readPath(elemId, path, propsMaybe) {
    if (path === "Name") return this._name(elemId);
    if (path === "GlobalId") return this._globalId(elemId);
    if (path.startsWith(DIRECT_ATTR_PSET + ":::")) {
      const v = this._directOf(elemId)[path];
      return v === undefined || v === "" ? null : v;
    }
    if (!path.includes(":::")) {
      // plain legacy path from a fragments-built session (e.g. "Tag")
      const v = this._directOf(elemId)[`${DIRECT_ATTR_PSET}:::${path}`];
      return v === undefined || v === "" ? null : v;
    }
    const props = propsMaybe || this._propsOf(elemId);
    const v = props[path];
    return v === undefined || v === "" ? null : v;
  }

  // --------------------------------------------------------
  // interface: classes
  // --------------------------------------------------------
  async listClasses() {
    if (!this.ready) return [];
    const ci = this.model.classInstances || {};
    return Object.keys(ci)
      .map((name) => ({ name: name.toUpperCase(), count: ci[name].size }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  _classIds(className) {
    const ci = this.model.classInstances || {};
    // classInstances keys are raw entity types (already uppercase in parseIfc)
    const set = ci[className] || ci[className.toUpperCase()];
    return set ? [...set] : [];
  }

  // --------------------------------------------------------
  // interface: key candidates, {path, label, fillRatio}
  // --------------------------------------------------------
  async listKeyCandidates(className) {
    if (!this.ready) return [];
    const ids = this._classIds(className);
    if (!ids.length) return [];
    const sample = ids.slice(0, SAMPLE_SIZE);

    const fill = new Map(); // path -> filled count
    const bump = (path, has) => {
      if (!fill.has(path)) fill.set(path, 0);
      if (has) fill.set(path, fill.get(path) + 1);
    };
    for (const id of sample) {
      const props = this._propsOf(id);
      bump("Name", !!this._name(id));
      bump("GlobalId", !!this._globalId(id));
      // direct attributes; Name/GlobalId stay as the plain legacy paths
      const direct = this._directOf(id);
      for (const key of Object.keys(direct)) {
        if (key === `${DIRECT_ATTR_PSET}:::Name`) continue;
        if (key === `${DIRECT_ATTR_PSET}:::GlobalId`) continue;
        bump(key, direct[key] !== "");
      }
      for (const key of Object.keys(props)) bump(key, props[key] !== "");
    }
    const out = [];
    for (const [path, n] of fill) {
      if (!n) continue;
      out.push({
        path,
        label: path.replace(":::", "."),
        fillRatio: Math.round((n / sample.length) * 100) / 100,
      });
    }
    out.sort((a, b) => b.fillRatio - a.fillRatio || a.label.localeCompare(b.label));
    return out;
  }

  // --------------------------------------------------------
  // interface: model index (same result shape as ExtMatcher)
  // --------------------------------------------------------
  async buildModelIndex(className, keyPath, { onProgress } = {}) {
    if (!this.ready) throw new Error("Text model not loaded.");
    const ids = this._classIds(className);
    const byKey = new Map();
    const guidToLocal = new Map();
    const dupMap = new Map();
    const missingKey = [];

    const needsPsetProps =
      keyPath.includes(":::") && !keyPath.startsWith(DIRECT_ATTR_PSET + ":::");
    for (let i = 0; i < ids.length; i++) {
      const localId = ids[i];
      const props = needsPsetProps ? this._propsOf(localId) : null;
      const globalId = this._globalId(localId);
      if (globalId) guidToLocal.set(globalId, localId);

      const key = normalizeKey(this._readPath(localId, keyPath, props));
      if (key === "") {
        missingKey.push(localId);
      } else if (byKey.has(key)) {
        if (!dupMap.has(key)) dupMap.set(key, [byKey.get(key).localId]);
        dupMap.get(key).push(localId);
      } else {
        byKey.set(key, { localId, globalId, name: this._name(localId) });
      }
      if (onProgress && i % 500 === 0) onProgress(i / ids.length);
    }
    if (onProgress) onProgress(1);

    const duplicates = [...dupMap.entries()].map(([key, localIds]) => ({ key, localIds }));
    return { byKey, guidToLocal, duplicates, missingKey, total: ids.length };
  }

  // --------------------------------------------------------
  // interface: read-only model columns
  // --------------------------------------------------------
  async readModelColumns(localIds, paths) {
    const out = new Map();
    if (!this.ready || !localIds.length || !paths.length) return out;
    const needsProps = paths.some(
      (p) => p.includes(":::") && !p.startsWith(DIRECT_ATTR_PSET + ":::"),
    );
    for (const id of localIds) {
      const props = needsProps ? this._propsOf(id) : null;
      const vals = {};
      for (const p of paths) vals[p] = this._readPath(id, p, props);
      out.set(id, vals);
    }
    return out;
  }
}
