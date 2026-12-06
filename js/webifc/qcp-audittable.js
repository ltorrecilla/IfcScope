// ============================================================
// qcp-audittable.js — Tabulator audit grid controller
// ============================================================
// The primary UI: a fast, editable, virtual-scrolled attribute
// table with live validation coloring. Encapsulated as a class so
// it carries its own state instead of leaning on a fixed HTML
// layout. The integration shell wires toolbar buttons to the
// public methods; this module owns everything else.
//
// Lives in js/webifc/ next to its siblings.
//
// DEPENDENCIES
//   ./qcp-ifctext.js  parseArgs, decode/encodeIfcString, getPropertiesFromPset
//   ./qcp-rules.js    validateValue
//   Tabulator         globalThis.Tabulator (CDN) or opts.Tabulator
//
// PUBLIC API
//   new QcpAuditTable(mountEl, opts)
//   .setModel(model)                  // parsed Model from qcp-ifctext
//   .setRules(ruleSet, {rulesActive, qcheckActive})
//   .setEditable(bool)
//   .load(className, targetPsets=['ALL'])   // gather + render
//   .setFilter(colKey, valueSet) / .clearFilters()
//   .setSort(colKey)                  // cycles asc/desc
//   .setSearch(str)
//   .setFilterIssuesOnly(bool)
//   .undo() / .redo()
//   .isDirty()                        // any pending edits/deletions
//   .getModifiedIfc()                 // -> string (replayed original)
//   .getExportRows()                  // -> array of plain row objects
//   .destroy()
//
// OPTIONS (all optional)
//   Tabulator           Tabulator constructor
//   onDirty()           fired when edits make the model dirty
//   onHistoryChange({canUndo,canRedo})
//   onSelectionChange({rows, cols, active})
//   selectionColor      cell-select tint (CSS color), default '#dbeafe'
//   maxHistory          default 100
//
// REQUIRED CSS (define in the shell's stylesheet):
//   .qcp-cell-invalid .qcp-cell-qc-error .qcp-cell-qc-warn
//   .qcp-cell-qc-info .qcp-cell-locked
//   .pset-alt-a .pset-alt-b (+ matching .pset-hdr-alt-*)
// (Inline fallbacks are also applied, so the table is legible
//  even before the stylesheet is added.)
// ============================================================

import {
  parseArgs,
  decodeIfcString,
  encodeIfcString,
  getPropertiesFromPset,
  getDirectAttributes,
  DIRECT_ATTR_PSET,
} from "./qcp-ifctext.js";
import { validateValue } from "./qcp-rules.js";

// Funnel icon for the Excel-style per-column header filter.
const FUNNEL_SVG =
  '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M2 3.5h12L9.2 9v4.2L6.8 14.5V9z"/></svg>';

// ------------------------------------------------------------
// Edit-protection heuristics. Locked columns are read-only:
// system columns, base quantities, dimensional and standard
// psets, and properties with structural meaning.
// ------------------------------------------------------------
const SECURITY_BLACKLIST = {
  systemCols: ["_hash", "_globalId", "_model", "_elementName"],
  exactPsets: ["IfcRelDefinesByType", "BaseQuantities", "Attributes"],
  psetPatterns: [/^Qto_/i, /Common$/i, /Dimensions$/i, /Constraints$/i],
  exactProperties: [
    "Length",
    "Width",
    "Height",
    "Thickness",
    "GrossVolume",
    "NetVolume",
    "GrossArea",
    "NetArea",
    "CrossSectionArea",
    "IsExternal",
  ],
  propertyPatterns: [/storey/i, /level/i, /opening\s*id/i, /layer/i, /omniclass/i],
};

export function isColumnLocked(colKey) {
  if (!colKey) return false;
  if (SECURITY_BLACKLIST.systemCols.includes(colKey)) return true;
  if (colKey.includes(":::")) {
    const [pset, prop] = colKey.split(":::");
    if (SECURITY_BLACKLIST.exactPsets.some((p) => p.toLowerCase() === pset.toLowerCase()))
      return true;
    if (SECURITY_BLACKLIST.psetPatterns.some((rx) => rx.test(pset))) return true;
    if (SECURITY_BLACKLIST.exactProperties.some((p) => p.toLowerCase() === prop.toLowerCase()))
      return true;
    if (SECURITY_BLACKLIST.propertyPatterns.some((rx) => rx.test(prop))) return true;
  }
  return false;
}

export function isPsetLocked(psetName) {
  if (!psetName) return false;
  if (SECURITY_BLACKLIST.exactPsets.some((p) => p.toLowerCase() === psetName.toLowerCase()))
    return true;
  if (SECURITY_BLACKLIST.psetPatterns.some((rx) => rx.test(psetName))) return true;
  return false;
}

// Inline validation styles — applied directly to cell elements so they
// survive Tabulator's virtual-scroll DOM recycling.
const VALIDATION_STYLES = {
  "qcp-cell-invalid": "background-color:var(--viewer-data-invalid, #fee2e2);",
  "qcp-cell-qc-error": "background-color:var(--viewer-data-qc-error, #dbeafe);",
  "qcp-cell-qc-warn": "background-color:var(--viewer-data-qc-warn, #fffbeb);",
  "qcp-cell-qc-info": "background-color:var(--viewer-data-qc-info, #f0f9ff);",
  "qcp-cell-locked": "cursor:not-allowed;font-style:italic;",
};

function escapeHtml(unsafe) {
  if (unsafe === undefined || unsafe === null) return "";
  return String(unsafe)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

// i18n: window.t (common.js) with the English text as fallback
const tt = (k, fb, v) =>
  typeof window !== "undefined" && typeof window.t === "function"
    ? window.t(k, fb, v)
    : v ? String(fb).replace(/\{(\w+)\}/g, (m, x) => (v[x] != null ? String(v[x]) : m)) : fb;

export class QcpAuditTable {
  constructor(mountEl, opts = {}) {
    this.mountEl = mountEl;
    this.Tabulator = opts.Tabulator || globalThis.Tabulator;
    if (!this.Tabulator) {
      throw new Error("QcpAuditTable needs Tabulator (globalThis.Tabulator or opts.Tabulator).");
    }
    this.onDirty = opts.onDirty || (() => { });
    this.onHistoryChange = opts.onHistoryChange || (() => { });
    this.onSelectionChange = opts.onSelectionChange || (() => { });
    this.onRowActivate = opts.onRowActivate || (() => { });
    this.onMultiSelect = opts.onMultiSelect || null; // (guids[]) checkbox set -> 3D
    this.selectionColor = opts.selectionColor || "#dbeafe";
    this.maxHistory = opts.maxHistory || 100;

    this.model = null;
    this.ruleSet = null;
    this.validationRules = null;
    this.qcheckRules = [];
    this.rulesActive = true;
    this.qcheckActive = true;
    this.editable = false;

    this.grid = null;
    this._checked = new Set();    // _hash values checked in the selection column
    this._federated = false;      // multi-model merged view: read-only
    this._suppressSel = false;    // loop guard for own 3D pushes
    this._masterCheck = null;
    this.state = {
      className: null,
      columns: [],
      data: [],
      filteredData: [],
      filters: {},
      sort: { col: null, dir: "asc" },
      globalSearch: "",
      filterIssuesOnly: false,
      focusGuids: null,
      _uniquenessMaps: {},
    };

    this.history = [];
    this.historyIndex = -1;
    this.modifications = new Map(); // propId -> rewritten statement
    this.toDelete = new Set();

    this.sel = { start: null, end: null, active: null };
  }

  // ---------------- configuration ----------------
  setModel(model) {
    this.model = model;
    this._resetEdits();
  }

  setRules(ruleSet, { rulesActive = true, qcheckActive = true } = {}) {
    this.ruleSet = ruleSet || null;
    this.validationRules = ruleSet ? ruleSet.validationRules : null;
    this.qcheckRules = ruleSet ? ruleSet.qcheckRules || [] : [];
    this.rulesActive = rulesActive;
    this.qcheckActive = qcheckActive;
    if (this.state.className) this._draw();
  }

  setEditable(bool) {
    if (this._federated) bool = false; // merged multi-model view: no single IFC to replay edits into
    this.editable = !!bool;
    if (!this.editable) { this._activeCell = null; this._hideFillHandle(); }
    if (this.state.className) this._draw();
    this._emitHistory();
  }

  // ---------------- data gathering ----------------
  load(className, targetPsets = ["ALL"]) {
    if (!this.model || !className) return;
    this._federated = false;
    this._buildTableData(className, targetPsets);
    this._draw();
  }

  // Federated view (multi-model scope): plain merged row snapshots, one
  // part per model, each row tagged with its model label in "_model".
  // READ-ONLY by design: edits replay into ONE model's IFC text, a mixed
  // table has no single text to replay into.
  loadFederated(className, parts) {
    if (!className || !Array.isArray(parts)) return;
    this._federated = true;
    this.editable = false;
    this._activeCell = null;
    this._hideFillHandle();
    this._resetEdits();

    this.state.className = className;
    this._checked.clear();
    this.state.columns = ["_hash", "_globalId", "_model", "_elementName"];
    this.state.data = [];
    this.state.filters = {};
    this.state.sort = { col: null, dir: "asc" };

    const propKeys = new Set();
    for (const part of parts) for (const k of part.propKeys) propKeys.add(k);
    const attrPrefix = DIRECT_ATTR_PSET + ":::";
    const sortedProps = Array.from(propKeys).sort((a, b) => {
      const aA = a.startsWith(attrPrefix);
      const bA = b.startsWith(attrPrefix);
      if (aA !== bA) return aA ? -1 : 1;
      return a.localeCompare(b);
    });
    this.state.columns.push(...sortedProps);

    let index = 1;
    for (const part of parts) {
      for (const row of part.rows) {
        this.state.data.push({ ...row, _model: part.label, _hash: index++ });
      }
    }
    this._draw();
  }

  // Pure per-model row extraction: reads ONE parsed text model, returns
  // { rows, propKeys } with NO table-state side effects. Used by the
  // single-model path (via _buildTableData) and by the federation layer,
  // which parses scoped models SEQUENTIALLY (one in memory at a time) and
  // keeps only these plain snapshots.
  gatherClassRows(model, className, targetPsetsArray) {
    const { entities, allRels } = model;
    const elementMap = {};
    const propKeys = new Set();

    allRels.forEach((relId) => {
      const rel = entities.get(relId);
      const args = parseArgs(rel.argsString);
      if (args.length < 6) return;
      const relatedStr = args[4];
      const rootRefId = parseInt(args[5].replace(/[^0-9]/g, ""));
      const rootRef = entities.get(rootRefId);

      const psetsToCheck = [];
      if (rootRef) {
        if (rootRef.type === "IFCPROPERTYSET" || rootRef.type === "IFCELEMENTQUANTITY") {
          psetsToCheck.push(rootRef);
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
                  psetsToCheck.push(inner);
              });
          }
        }
      }

      psetsToCheck.forEach((psetEnt) => {
        const psetArgs = parseArgs(psetEnt.argsString);
        let psetName =
          psetArgs.length >= 3 ? decodeIfcString(psetArgs[2].replace(/^'|'$/g, "")) : "";
        if (psetName === "$") psetName = `[Unnamed ${psetEnt.type} #${psetEnt.id}]`;

        if (!targetPsetsArray.includes("ALL") && !targetPsetsArray.includes(psetName)) return;

        const extractedProps = getPropertiesFromPset(psetEnt, psetName, entities);

        relatedStr
          .replace(/[()]/g, "")
          .split(",")
          .map((s) => parseInt(s.replace(/[^0-9]/g, "")))
          .filter((n) => !isNaN(n))
          .forEach((rId) => {
            const relObj = entities.get(rId);
            if (!relObj || relObj.type !== className) return;
            const objArgs = parseArgs(relObj.argsString);
            const globalId =
              objArgs.length >= 1 && objArgs[0] !== "$"
                ? decodeIfcString(objArgs[0].replace(/^'|'$/g, ""))
                : "[No GUID]";
            const elName =
              objArgs.length >= 3 && objArgs[2] !== "$"
                ? decodeIfcString(objArgs[2].replace(/^'|'$/g, ""))
                : "[Unnamed]";
            if (!elementMap[rId]) {
              elementMap[rId] = { _globalId: globalId, _elementName: elName, _elementId: rId };
            }
            Object.keys(extractedProps).forEach((k) => {
              propKeys.add(k);
              elementMap[rId][k] = extractedProps[k];
            });
          });
      });
    });

    // Virtual "Attributes" pset — direct IFC attributes read
    // positionally from each element entity (read-only columns).
    // Iterates classInstances, not the rels loop, so it also works
    // when "Attributes" is the only selected pset.
    if (
      targetPsetsArray.includes("ALL") ||
      targetPsetsArray.includes(DIRECT_ATTR_PSET)
    ) {
      const ids = (model.classInstances || {})[className] || new Set();
      ids.forEach((rId) => {
        const relObj = entities.get(rId);
        if (!relObj || relObj.type !== className) return;
        const direct = getDirectAttributes(relObj);
        if (!elementMap[rId]) {
          const objArgs = parseArgs(relObj.argsString);
          const globalId =
            objArgs.length >= 1 && objArgs[0] !== "$"
              ? decodeIfcString(objArgs[0].replace(/^'|'$/g, ""))
              : "[No GUID]";
          const elName =
            objArgs.length >= 3 && objArgs[2] !== "$"
              ? decodeIfcString(objArgs[2].replace(/^'|'$/g, ""))
              : "[Unnamed]";
          elementMap[rId] = { _globalId: globalId, _elementName: elName, _elementId: rId };
        }
        Object.keys(direct).forEach((k) => {
          propKeys.add(k);
          elementMap[rId][k] = direct[k];
        });
      });
    }

    return { rows: Object.values(elementMap), propKeys };
  }

  _buildTableData(className, targetPsetsArray) {
    this.state.className = className;
    this._checked.clear(); // new row universe: checkbox selection resets
    this.state.columns = ["_hash", "_globalId", "_elementName"];
    this.state.data = [];
    this.state.filters = {};
    this.state.sort = { col: null, dir: "asc" };

    const { rows, propKeys } = this.gatherClassRows(this.model, className, targetPsetsArray);

    // Attributes group first, then real psets A-Z.
    const attrPrefix = DIRECT_ATTR_PSET + ":::";
    const sortedProps = Array.from(propKeys).sort((a, b) => {
      const aA = a.startsWith(attrPrefix);
      const bA = b.startsWith(attrPrefix);
      if (aA !== bA) return aA ? -1 : 1;
      return a.localeCompare(b);
    });
    this.state.columns.push(...sortedProps);

    let index = 1;
    rows.forEach((el) => {
      el._hash = index++;
      this.state.data.push(el);
    });
  }

  // ---------------- validation ----------------
  _buildUniquenessMaps() {
    const maps = {};
    if (!this.qcheckActive || !this.state.className) {
      this.state._uniquenessMaps = maps;
      return;
    }
    const cls = this.state.className.toUpperCase();
    this.qcheckRules
      .filter((r) => r.check_type && r.check_type.toLowerCase() === "uniqueness")
      .filter((r) => (r.entity || "").toUpperCase() === cls)
      .forEach((rule) => {
        const pUp = (rule.target_pset || "").toUpperCase();
        const prUp = (rule.target_property || "").toUpperCase();
        this.state.columns.forEach((colKey) => {
          if (!colKey.includes(":::")) return;
          const [p, pr] = colKey.split(":::");
          if ((pUp ? p.toUpperCase() === pUp : true) && pr.toUpperCase() === prUp) {
            this.state.data.forEach((row) => {
              const v = String(row[colKey] || "").trim();
              if (v && v !== "-") {
                if (!maps[colKey]) maps[colKey] = {};
                maps[colKey][v] = (maps[colKey][v] || 0) + 1;
              }
            });
          }
        });
      });
    this.state._uniquenessMaps = maps;
  }

  // Returns { cls:'' (css class), title:'' }. cls is one of the
  // VALIDATION_STYLES keys, or '' for a valid cell.
  _computeCellValidation(row, colKey) {
    if (!colKey.includes(":::")) return { cls: "", title: "" };
    if (isColumnLocked(colKey))
      return { cls: "qcp-cell-locked", title: tt("qcpProtected", "Protected value (read-only)") };

    const val = row[colKey];
    const [pset, prop] = colKey.split(":::");
    let cls = "";
    let title = "";
    let qcSeverity = 0;
    let qcTitle = "";

    // ----- IDS -----
    const classRules =
      this.rulesActive && this.validationRules && this.state.className
        ? this.validationRules[this.state.className.toUpperCase()]
        : null;
    if (classRules) {
      const rule = (classRules[pset.toUpperCase()] || {})[prop.toUpperCase()] || null;
      if (rule && !validateValue(val, rule)) {
        cls = "qcp-cell-invalid";
        let err = tt("qcpInvalid", "Invalid value.") + " ";
        if (rule.enums && rule.enums.length > 0) err += tt("qcpOneOf", "One of: {list}.", { list: rule.enums.join(", ") }) + " ";
        if (rule.pattern) err += tt("qcpMustMatch", "Must match pattern.") + " ";
        if (rule.min !== null) err += tt("qcpMin", "Min: {n}.", { n: rule.min }) + " ";
        if (rule.max !== null) err += tt("qcpMax", "Max: {n}.", { n: rule.max }) + " ";
        if (rule.minOccurs === "required" && (!val || val === "-")) err += tt("qcpRequired", "Required.") + " ";
        if (rule.maxOccurs === "prohibited" && val && val !== "-") err += tt("qcpProhibited", "Prohibited.") + " ";
        title = err;
      }
    }

    // ----- QCheck cell-level subset -----
    if (this.qcheckActive && this.qcheckRules.length > 0 && this.state.className) {
      const clsUp = this.state.className.toUpperCase();
      const psetUp = pset.toUpperCase();
      const propUp = prop.toUpperCase();
      const applicable = this.qcheckRules.filter((r) => {
        if ((r.entity || "").toUpperCase() !== clsUp) return false;
        const mp = r.target_property && r.target_property.toUpperCase() === propUp;
        const ms = r.target_pset ? r.target_pset.toUpperCase() === psetUp : true;
        return mp && ms;
      });

      for (const r of applicable) {
        const valStr = String(val || "").trim();
        const isEmpty = !valStr || valStr === "-";
        let failed = false;
        let msg = "";
        const t = String(r.check_type || "").trim().toLowerCase();

        if (t === "required" || t === "existence" || t === "mandatory") {
          if (isEmpty) {
            failed = true;
            msg = r.description || tt("qcpValueRequired", "Value is required.");
          }
        } else if (t === "uniqueness") {
          const umap = this.state._uniquenessMaps[colKey];
          if (!isEmpty && umap && umap[valStr] > 1) {
            failed = true;
            msg = r.description || tt("qcpDuplicate", "Duplicate value found.");
          }
        } else if (t === "regex") {
          try {
            if (!new RegExp(r.formula_or_pattern).test(valStr)) {
              failed = true;
              msg = r.description || tt("qcpNoMatch", "Does not match pattern.");
            }
          } catch (e) {
            /* pass */
          }
        } else if (t === "allowedvalues") {
          const list = Array.isArray(r.allowed_values) ? r.allowed_values : [];
          if (!isEmpty && !list.some((v) => String(v).toLowerCase() === valStr.toLowerCase())) {
            failed = true;
            msg = r.description || tt("qcpMustBeOneOf", "Must be one of: {list}", { list: list.join(", ") });
          }
        } else if (t === "range") {
          const n = parseFloat(valStr);
          if (!isEmpty && (isNaN(n) || (r.min != null && n < r.min) || (r.max != null && n > r.max))) {
            failed = true;
            msg = r.description || tt("qcpBetween", "Must be between {min} and {max}.", { min: r.min, max: r.max });
          }
        } else if (t === "forbiddenvalues") {
          if (!isEmpty) {
            const list = Array.isArray(r.forbidden_values) ? r.forbidden_values : [];
            const cs = !!r.case_sensitive;
            const mode = r.match_mode || "exact";
            const sub = cs ? valStr : valStr.toLowerCase();
            for (const f of list) {
              const c2 = cs ? String(f) : String(f).toLowerCase();
              if (mode === "contains" ? sub.includes(c2) : sub === c2) {
                failed = true;
                msg = r.description || tt("qcpForbidden", "Value is forbidden.");
                break;
              }
            }
          }
        }

        if (failed) {
          const sev = r.severity || "Error";
          const lv = sev === "Error" ? 3 : sev === "Warning" ? 2 : 1;
          if (lv > qcSeverity) qcSeverity = lv;
          qcTitle += `[QCheck ${sev}] ${msg} `;
        }
      }
    }

    if (cls && qcSeverity > 0) {
      title = (title ? title + " | " : "") + qcTitle;
    } else if (qcSeverity > 0) {
      cls = qcSeverity === 3 ? "qcp-cell-qc-error" : qcSeverity === 2 ? "qcp-cell-qc-warn" : "qcp-cell-qc-info";
      title = qcTitle;
    }
    return { cls, title };
  }

  // ---------------- rendering ----------------
  _buildColumns() {
    const psetKeys = Array.from(new Set(this.state.columns.slice(3).map((c) => c.split(":::")[0])));
    const psetAlt = {};
    psetKeys.forEach((p, i) => (psetAlt[p] = i % 2 === 0 ? "a" : "b"));

    // Excel-style header: label + funnel icon that opens a value filter popup.
    const hf = (cell, params) => {
      const field = cell.getColumn().getField();
      const wrap = document.createElement("div");
      wrap.className = "qcp-hf-head";
      const lbl = document.createElement("span");
      lbl.className = "qcp-hf-label";
      lbl.innerHTML = (params && params.label) || "";
      wrap.appendChild(lbl);
      const icon = document.createElement("span");
      icon.className = "qcp-hf-icon" + (this.state.filters[field] ? " qcp-hf-active" : "");
      icon.innerHTML = FUNNEL_SVG;
      icon.title = "Filter";
      icon.addEventListener("mousedown", (ev) => ev.stopPropagation());
      icon.addEventListener("click", (ev) => { ev.stopPropagation(); this._openHeaderFilter(field, icon); });
      wrap.appendChild(icon);
      return wrap;
    };

    const cols = [
      {
        title: "",
        field: "_sel",
        width: 34,
        frozen: true,
        headerSort: false,
        hozAlign: "center",
        headerHozAlign: "center",
        cssClass: "qcp-col-sel",
        titleFormatter: () => {
          const box = document.createElement("input");
          box.type = "checkbox";
          box.title = "Check / uncheck all visible rows";
          this._masterCheck = box;
          this._syncMasterCheck();
          box.addEventListener("click", (e) => {
            e.stopPropagation();
            this._toggleAllChecks(box.checked);
          });
          return box;
        },
        formatter: (cell) => {
          const hash = cell.getData()._hash;
          const box = document.createElement("input");
          box.type = "checkbox";
          box.checked = this._checked.has(hash);
          box.addEventListener("click", (e) => {
            e.stopPropagation();
            if (box.checked) this._checked.add(hash);
            else this._checked.delete(hash);
            this._syncMasterCheck();
            this._pushCheckedTo3D();
          });
          return box;
        },
      },
      {
        title: "#",
        field: "_hash",
        width: 50,
        frozen: true,
        headerHozAlign: "center",
        hozAlign: "center",
        cssClass: "qcp-col-hash",
        formatter: (cell) => String(cell.getValue()),
      },
      {
        title: "Global ID",
        field: "_globalId",
        width: 180,
        frozen: true,
        cssClass: "qcp-col-globalid",
        titleFormatter: hf,
        titleFormatterParams: { label: "Global ID" },
        formatter: (cell) =>
          `<span style="font-family:monospace;font-size:11px;color:var(--viewer-data-secondary, #475569);">${escapeHtml(cell.getValue() || "")}</span>`,
      },
    ];

    // federated view: which model each row belongs to (system column)
    const hasModelCol = this.state.columns.includes("_model");
    if (hasModelCol) {
      cols.push({
        title: "Model",
        field: "_model",
        width: 150,
        frozen: true,
        cssClass: "qcp-col-globalid",
        titleFormatter: hf,
        titleFormatterParams: { label: "Model" },
        formatter: (cell) =>
          `<span style="font-family:monospace;font-size:11px;color:var(--viewer-data-secondary, #475569);">${escapeHtml(String(cell.getValue() || "").replace(/\.(ifc|frag|frags)$/i, ""))}</span>`,
      });
    }

    this.state.columns.slice(hasModelCol ? 4 : 3).forEach((colKey) => {
      const [pset, prop] = colKey.split(":::");
      const alt = psetAlt[pset] || "a";
      const locked = isColumnLocked(colKey);
      cols.push({
        title: `${escapeHtml(prop)} (${escapeHtml(pset)})`,
        field: colKey,
        width: 170,
        cssClass: `pset-alt-${alt}`,
        titleFormatter: hf,
        titleFormatterParams: {
          label: `${escapeHtml(prop)}<br><span style="font-size:10px;color:var(--viewer-data-muted, #94a3b8);">${escapeHtml(pset)}</span>`,
        },
        formatter: (cell) => {
          const v = cell.getValue();
          if (v === undefined || v === null || v === "")
            return '<span style="color:var(--viewer-data-muted, #cbd5e1);">-</span>';
          return escapeHtml(String(v));
        },
        editor: locked ? false : this.editable ? (cell, onRendered, success, cancel) => this._cellEditor(cell, onRendered, success, cancel) : false,
        cellEdited: (cell) => this._onCellEdited(cell, colKey),
      });
    });
    return cols;
  }

  // ---------------- Excel-style header value filter ----------------
  _openHeaderFilter(field, anchorEl) {
    this._closeHeaderFilter();
    const doc = document;
    const values = this.getColumnValues(field);
    const active = this.state.filters[field]; // Set of allowed values, or undefined (= all)

    const pop = doc.createElement("div");
    pop.className = "qcp-hf-pop";
    pop.dataset.viewerTheme = "";
    pop.dataset.viewerDataTheme = "";

    const search = doc.createElement("input");
    search.type = "text"; search.placeholder = tt("extSearchValues", "Search values..."); search.className = "qcp-hf-search";
    pop.appendChild(search);

    const allRow = doc.createElement("label");
    allRow.className = "qcp-hf-item qcp-hf-all";
    const allCb = doc.createElement("input"); allCb.type = "checkbox"; allCb.checked = true;
    allRow.appendChild(allCb);
    const allTxt = doc.createElement("span"); allTxt.className = "qcp-hf-val"; allTxt.textContent = tt("extSelectAll", "(Select all)");
    allRow.appendChild(allTxt);
    pop.appendChild(allRow);

    const list = doc.createElement("div"); list.className = "qcp-hf-list";
    const items = [];
    values.forEach((v) => {
      const item = doc.createElement("label"); item.className = "qcp-hf-item";
      const cb = doc.createElement("input"); cb.type = "checkbox";
      cb.checked = active ? active.has(v) : true;
      item.appendChild(cb);
      const span = doc.createElement("span"); span.className = "qcp-hf-val"; span.textContent = v; span.title = v;
      item.appendChild(span);
      list.appendChild(item);
      items.push({ cb, v, item });
    });
    pop.appendChild(list);

    const syncAll = () => {
      const vis = items.filter((x) => x.item.style.display !== "none");
      const checked = vis.filter((x) => x.cb.checked).length;
      allCb.checked = vis.length > 0 && checked === vis.length;
      allCb.indeterminate = checked > 0 && checked < vis.length;
    };
    syncAll();
    allCb.addEventListener("change", () => {
      items.forEach((x) => { if (x.item.style.display !== "none") x.cb.checked = allCb.checked; });
    });
    items.forEach((x) => x.cb.addEventListener("change", syncAll));
    search.addEventListener("input", () => {
      const q = search.value.toLowerCase();
      items.forEach((x) => { x.item.style.display = x.v.toLowerCase().includes(q) ? "" : "none"; });
      syncAll();
    });

    const btns = doc.createElement("div"); btns.className = "qcp-hf-btns";
    const clearBtn = doc.createElement("button"); clearBtn.type = "button"; clearBtn.className = "qcp-hf-btn"; clearBtn.textContent = tt("extClear", "Clear");
    const applyBtn = doc.createElement("button"); applyBtn.type = "button"; applyBtn.className = "qcp-hf-btn qcp-hf-apply"; applyBtn.textContent = tt("extApply", "Apply");
    btns.appendChild(clearBtn); btns.appendChild(applyBtn);
    pop.appendChild(btns);

    clearBtn.addEventListener("click", () => { this.setFilter(field, null); this._closeHeaderFilter(); });
    applyBtn.addEventListener("click", () => {
      const checked = items.filter((x) => x.cb.checked).map((x) => x.v);
      if (checked.length === items.length) this.setFilter(field, null);
      else this.setFilter(field, new Set(checked));
      this._closeHeaderFilter();
    });

    doc.body.appendChild(pop);
    const r = anchorEl.getBoundingClientRect();
    const pw = 248;
    let left = r.left;
    if (left + pw > window.innerWidth) left = window.innerWidth - pw - 8;
    pop.style.top = (r.bottom + 4) + "px";
    pop.style.left = Math.max(8, left) + "px";

    this._hfPop = pop;
    setTimeout(() => {
      this._hfOutside = (ev) => { if (ev.target?.closest?.("[data-theme-toggle], #theme-toggle")) return; if (this._hfPop && !this._hfPop.contains(ev.target) && ev.target !== anchorEl) this._closeHeaderFilter(); };
      this._hfEsc = (ev) => { if (ev.key === "Escape") this._closeHeaderFilter(); };
      doc.addEventListener("mousedown", this._hfOutside);
      doc.addEventListener("keydown", this._hfEsc);
    }, 0);
    try { search.focus(); } catch (e) { /* ignore */ }
  }

  _closeHeaderFilter() {
    if (this._hfPop) { try { this._hfPop.remove(); } catch (e) { } this._hfPop = null; }
    if (this._hfOutside) { document.removeEventListener("mousedown", this._hfOutside); this._hfOutside = null; }
    if (this._hfEsc) { document.removeEventListener("keydown", this._hfEsc); this._hfEsc = null; }
  }

  _applyRowValidationStyles(row) {
    // keep selection visible across virtual re-renders
    const rowEl = row.getElement();
    if (rowEl) {
      const sel = this._selRows || null;
      if (sel && sel.has(row.getData()._hash)) rowEl.classList.add("qcp-row-selected");
      else rowEl.classList.remove("qcp-row-selected");
    }
    const data = row.getData();
    const active = this.rulesActive || this.qcheckActive;
    row.getCells().forEach((cell) => {
      const field = cell.getColumn().getField();
      if (!field || !field.includes(":::")) return;
      const el = cell.getElement();
      if (!el) return;
      // always clear previous validation paint (so toggling never leaves residue)
      ["background", "background-color", "color", "font-weight", "outline", "outline-offset", "font-style", "cursor"].forEach(
        (p) => el.style.removeProperty(p),
      );
      el.removeAttribute("title");
      if (!active) return;
      const { cls, title } = this._computeCellValidation(data, field);
      if (cls) {
        (VALIDATION_STYLES[cls] || "").split(";").forEach((part) => {
          const idx = part.indexOf(":");
          if (idx === -1) return;
          const prop = part.slice(0, idx).trim();
          const val = part.slice(idx + 1).trim();
          if (prop && val) el.style.setProperty(prop, val, "important");
        });
        if (title) el.setAttribute("title", title);
      }
    });
  }

  _draw() {
    // 1. filter + search
    this.state.filteredData = this.state.data.filter((row) => {
      // focus filter (3D selection -> show only these elements)
      if (this.state.focusGuids && !this.state.focusGuids.has(row._globalId)) return false;
      for (const colKey in this.state.filters) {
        const cellVal = row[colKey] !== undefined && row[colKey] !== "" ? row[colKey] : "(Empty)";
        if (!this.state.filters[colKey].has(cellVal)) return false;
      }
      if (this.state.globalSearch) {
        let match = false;
        for (let i = 1; i < this.state.columns.length; i++) {
          const v = row[this.state.columns[i]];
          if (v !== undefined && String(v).toLowerCase().includes(this.state.globalSearch)) {
            match = true;
            break;
          }
        }
        if (!match) return false;
      }
      return true;
    });

    // 2. sort
    if (this.state.sort.col) {
      const col = this.state.sort.col;
      const dir = this.state.sort.dir === "asc" ? 1 : -1;
      this.state.filteredData.sort((a, b) => {
        const vA = a[col] != null ? a[col] : "";
        const vB = b[col] != null ? b[col] : "";
        if (col === "_hash") return (Number(vA) - Number(vB)) * dir;
        return String(vA).localeCompare(String(vB), undefined, { numeric: true, sensitivity: "base" }) * dir;
      });
    }

    // 3. uniqueness precompute
    this._buildUniquenessMaps();

    // 4. issues-only filter
    if (this.state.filterIssuesOnly) {
      this.state.filteredData = this.state.filteredData.filter((row) => {
        for (let i = 3; i < this.state.columns.length; i++) {
          const { cls } = this._computeCellValidation(row, this.state.columns[i]);
          if (cls && cls !== "qcp-cell-locked") return true;
        }
        return false;
      });
    }

    // 5. mount Tabulator
    const gridH = Math.max(this.mountEl.clientHeight || 0, 400);
    this.mountEl.style.height = gridH + "px";

    if (this.grid) {
      this.grid.setColumns(this._buildColumns());
      this.grid.setData(this.state.filteredData).then(() => {
        this.grid.getRows().forEach((r) => this._applyRowValidationStyles(r));
      });
    } else {
      this.grid = new this.Tabulator(this.mountEl, {
        index: "_hash",
        // Property/pset names can contain dots (e.g. "Tuerblatt_Material.BS").
        // Tabulator treats a dot in `field` as a nested-data path, so it would
        // look for row["…Material"]["BS"] — which doesn't exist — and that
        // aborts the whole table render. Disabling nested parsing makes every
        // field a literal flat key, so dotted names work.
        nestedFieldSeparator: false,
        data: this.state.filteredData,
        columns: this._buildColumns(),
        layout: "fitDataFill",
        height: gridH + "px",
        renderHorizontal: "virtual",
        renderVertical: "virtual",
        virtualDomBuffer: 600,
        movableColumns: true,
        resizableColumns: "header",
        selectable: false,
        columnDefaults: { tooltip: false, headerTooltip: false },
        rowFormatter: (row) => this._applyRowValidationStyles(row),
      });
      this.grid.on("cellClick", (e, cell) => this._onCellClick(e, cell));
      try { this.mountEl.style.position = "relative"; } catch (e) { }
      this.grid.on("renderComplete", () => { this._positionFillHandle(); this._syncMasterCheck(); });
      this.grid.on("dataProcessed", () => this._syncMasterCheck());
      this.grid.on("scrollVertical", () => this._positionFillHandle());
      this.grid.on("scrollHorizontal", () => this._positionFillHandle());
    }
  }

  // ---------------- selection ----------------
  _onCellClick(e, cell) {
    const colKey = cell.getColumn().getField();
    const colIdx = this.state.columns.indexOf(colKey);
    const hash = cell.getData()._hash;
    const rowIdx = this.state.filteredData.findIndex((r) => r._hash === hash);
    if (colIdx === -1 || rowIdx === -1) return;
    if (e.shiftKey && this.sel.start) {
      this.sel.end = { r: rowIdx, c: colIdx };
    } else {
      this.sel.start = { r: rowIdx, c: colIdx };
      this.sel.end = { r: rowIdx, c: colIdx };
      this.sel.active = { r: rowIdx, c: colIdx };
    }
    this.onSelectionChange({ ...this.sel });
    // visual row highlight (persisted across virtual re-render via rowFormatter)
    this._selRows = new Set([cell.getData()._hash]);
    this._markSelectedRow();
    // remember the active editable cell so the fill handle can anchor to it
    const def = cell.getColumn().getDefinition();
    if (this.editable && def && def.editor) {
      this._activeCell = { hash: cell.getData()._hash, colKey };
      this._positionFillHandle();
    } else {
      this._activeCell = null;
      this._hideFillHandle();
    }
    // 3D selection sync: surface the clicked row's GlobalId.
    // Skip while editing — selecting in 3D fits the camera and steals focus
    // from the open cell editor, which would close it before you can type.
    if (this.editable) return;
    const gid = cell.getData()._globalId;
    if (gid) this.onRowActivate(gid, cell.getData()._model || null);
  }

  // ---------------- Excel-style cell editor (Enter = down, Tab = right) ----------------
  _cellEditor(cell, onRendered, success, cancel) {
    // anchor the selection box + fill handle to the cell being edited
    if (this.editable) {
      this._activeCell = { hash: cell.getData()._hash, colKey: cell.getColumn().getField() };
      setTimeout(() => this._positionFillHandle(), 0);
    }
    const input = document.createElement("input");
    input.type = "text";
    input.className = "qcp-cell-editor";
    const cur = cell.getValue();
    input.value = cur === undefined || cur === null ? "" : String(cur);
    onRendered(() => { try { input.focus(); input.select(); } catch (e) { } });

    let done = false;
    const commit = () => { if (done) return; done = true; success(input.value); };
    input.addEventListener("blur", () => commit());
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault(); done = true; success(input.value);
        this._editAdjacent(cell, e.shiftKey ? "up" : "down");
      } else if (e.key === "Tab") {
        e.preventDefault(); done = true; success(input.value);
        this._editAdjacent(cell, e.shiftKey ? "left" : "right");
      } else if (e.key === "Escape") {
        e.preventDefault(); done = true; cancel();
      }
    });
    return input;
  }

  // Move to an adjacent cell and open its editor (Excel-like navigation).
  _editAdjacent(cell, dir) {
    if (!this.grid) return;
    const field = cell.getColumn().getField();
    const row = cell.getRow();
    let target = null;
    try {
      if (dir === "down") { const r = row.getNextRow(); if (r) target = r.getCell(field); }
      else if (dir === "up") { const r = row.getPrevRow(); if (r) target = r.getCell(field); }
      else {
        const cells = row.getCells();
        const idx = cells.findIndex((c) => c.getColumn().getField() === field);
        const step = dir === "right" ? 1 : -1;
        for (let i = idx + step; i >= 0 && i < cells.length; i += step) {
          const d = cells[i].getColumn().getDefinition();
          if (d && d.editor) { target = cells[i]; break; }
        }
      }
    } catch (e) { /* ignore */ }
    if (target) setTimeout(() => { try { target.edit(true); } catch (e) { } }, 0);
  }

  // ---------------- Excel-style fill handle ----------------
  _ensureOverlay() {
    if (!this._selBox) {
      const b = document.createElement("div");
      b.className = "qcp-sel-box";
      b.style.display = "none";
      try { this.mountEl.appendChild(b); } catch (e) { }
      this._selBox = b;
    }
    if (!this._fillHandle) {
      const h = document.createElement("div");
      h.className = "qcp-fill-handle";
      h.title = tt("extFillTip", "Drag to fill - double-click to fill to end");
      h.style.display = "none";
      h.addEventListener("mousedown", (e) => this._onFillDragStart(e));
      h.addEventListener("dblclick", (e) => { e.preventDefault(); e.stopPropagation(); this._fillToEnd(); });
      try { this.mountEl.appendChild(h); } catch (e) { }
      this._fillHandle = h;
    }
    return this._fillHandle;
  }

  _cellElFor(hash, colKey) {
    if (!this.grid) return null;
    try {
      const row = this.grid.getRows().find((r) => r.getData()._hash === hash);
      if (!row) return null;
      const cell = row.getCell(colKey);
      return cell ? cell.getElement() : null;
    } catch (e) { return null; }
  }

  _activeCellEl() {
    return this._activeCell ? this._cellElFor(this._activeCell.hash, this._activeCell.colKey) : null;
  }

  // Position the selection box (border) and fill handle over a rectangle that
  // spans from the active cell to an optional `toHash` (during fill drag).
  _positionFillHandle(toHash = null) {
    if (!this._activeCell || !this.editable) { this._hideFillHandle(); return; }
    this._ensureOverlay();
    const srcEl = this._activeCellEl();
    if (!srcEl) { this._hideFillHandle(); return; }
    const host = this.mountEl.getBoundingClientRect();
    const a = srcEl.getBoundingClientRect();
    let top = a.top, bottom = a.bottom;
    const left = a.left, right = a.right;
    if (toHash != null) {
      const tEl = this._cellElFor(toHash, this._activeCell.colKey);
      if (tEl) { const t = tEl.getBoundingClientRect(); top = Math.min(top, t.top); bottom = Math.max(bottom, t.bottom); }
    }
    // hide if fully scrolled out of the holder
    if (bottom < host.top || top > host.bottom) { this._hideFillHandle(); return; }
    const size = 8;
    this._selBox.style.display = "block";
    this._selBox.style.left = (left - host.left) + "px";
    this._selBox.style.top = (top - host.top) + "px";
    this._selBox.style.width = (right - left) + "px";
    this._selBox.style.height = (bottom - top) + "px";
    this._fillHandle.style.display = "block";
    this._fillHandle.style.left = (right - host.left - size) + "px";
    this._fillHandle.style.top = (bottom - host.top - size) + "px";
  }

  _hideFillHandle() {
    if (this._fillHandle) this._fillHandle.style.display = "none";
    if (this._selBox) this._selBox.style.display = "none";
  }

  _onFillDragStart(e) {
    e.preventDefault(); e.stopPropagation();
    if (!this._activeCell) return;
    const colKey = this._activeCell.colKey;
    const data = this.state.filteredData;
    const srcIdx = data.findIndex((r) => r._hash === this._activeCell.hash);
    if (srcIdx === -1) return;
    const sv = data[srcIdx][colKey];
    const value = sv === undefined || sv === null ? "" : String(sv);

    let lastIdx = srcIdx;
    this._lastX = e.clientX;
    const idxAt = (y) => {
      const el = document.elementFromPoint(this._lastX, y);
      const rowEl = el && el.closest ? el.closest(".tabulator-row") : null;
      if (!rowEl) return null;
      for (const r of this.grid.getRows()) {
        if (r.getElement() === rowEl) return data.findIndex((d) => d._hash === r.getData()._hash);
      }
      return null;
    };
    const preview = (toIdx) => {
      const lo = Math.min(srcIdx, toIdx), hi = Math.max(srcIdx, toIdx);
      this.grid.getRows().forEach((r) => {
        const i = data.findIndex((d) => d._hash === r.getData()._hash);
        const el = r.getElement();
        if (i >= lo && i <= hi && i !== srcIdx) el.classList.add("qcp-fill-preview");
        else el.classList.remove("qcp-fill-preview");
      });
      // expand the selection box + move the handle to the current target row
      this._positionFillHandle(data[toIdx] ? data[toIdx]._hash : null);
    };
    const move = (ev) => {
      this._lastX = ev.clientX;
      const idx = idxAt(ev.clientY);
      if (idx != null && idx !== -1) { lastIdx = idx; preview(idx); }
    };
    const up = () => {
      document.removeEventListener("mousemove", move);
      document.removeEventListener("mouseup", up);
      this.grid.getRows().forEach((r) => r.getElement().classList.remove("qcp-fill-preview"));
      const lo = Math.min(srcIdx, lastIdx), hi = Math.max(srcIdx, lastIdx);
      const targets = [];
      for (let i = lo; i <= hi; i++) if (i !== srcIdx) targets.push(data[i]._hash);
      if (targets.length) this._fillCells(colKey, value, targets);
      this._positionFillHandle(); // collapse box back to the source cell
    };
    document.addEventListener("mousemove", move);
    document.addEventListener("mouseup", up);
  }

  _fillToEnd() {
    if (!this._activeCell) return;
    const colKey = this._activeCell.colKey;
    const data = this.state.filteredData;
    const srcIdx = data.findIndex((r) => r._hash === this._activeCell.hash);
    if (srcIdx === -1) return;
    const sv = data[srcIdx][colKey];
    const value = sv === undefined || sv === null ? "" : String(sv);
    const targets = [];
    for (let i = srcIdx + 1; i < data.length; i++) targets.push(data[i]._hash);
    if (targets.length) this._fillCells(colKey, value, targets);
  }

  // Fill `value` into the given rows of one column, recording each as an edit.
  _fillCells(colKey, value, targetHashes) {
    if (!colKey || !colKey.includes(":::")) return; // only property columns are editable
    const changes = [];
    targetHashes.forEach((hash) => {
      const row = this.state.data.find((r) => r._hash === hash);
      if (!row) return;
      const oldVal = row[colKey] !== undefined ? String(row[colKey]) : "";
      if (String(value) === oldVal) return;
      row[colKey] = String(value);
      this._commitEdit(row, colKey, String(value));
      changes.push({ hash, colKey, oldVal, newVal: String(value) });
    });
    if (changes.length) { this._pushHistory(changes); this._applyCellUpdates(changes); }
  }

  // Push fill edits into the grid in place (updateData by _hash, no
  // setData/setColumns) so the user's scroll position — both the row and the
  // current column — is preserved. Uniqueness depends on the whole column, so
  // it is recomputed and validation styles reapplied to the active rows.
  _applyCellUpdates(changes) {
    if (!this.grid || !changes || !changes.length) return Promise.resolve();
    const byHash = new Map();
    changes.forEach((c) => {
      const u = byHash.get(c.hash) || { _hash: c.hash };
      u[c.colKey] = c.newVal;
      byHash.set(c.hash, u);
    });
    this._buildUniquenessMaps();
    return this.grid
      .updateData(Array.from(byHash.values()))
      .then(() => {
        this.grid.getRows().forEach((r) => {
          r.reformat();
          this._applyRowValidationStyles(r);
        });
        this._positionFillHandle();
      })
      .catch(() => { });
  }

  // ---------------- checkbox multi-selection ----------------
  _visibleHashes() {
    try { return this.grid.getRows("active").map((r) => r.getData()._hash); }
    catch (e) { return []; }
  }
  _toggleAllChecks(on) {
    const hashes = this._visibleHashes(); // respects current filters
    if (on) hashes.forEach((h) => this._checked.add(h));
    else hashes.forEach((h) => this._checked.delete(h));
    this._repaintChecks();
    this._pushCheckedTo3D();
  }
  _repaintChecks() {
    if (!this.grid) return;
    try {
      this.grid.getRows("active").forEach((r) => {
        const c = r.getCell("_sel");
        const box = c && c.getElement().querySelector("input");
        if (box) box.checked = this._checked.has(r.getData()._hash);
      });
    } catch (e) { /* grid mid-render */ }
    this._syncMasterCheck();
  }
  _syncMasterCheck() {
    const box = this._masterCheck;
    if (!box) return;
    const hashes = this._visibleHashes();
    const n = hashes.filter((h) => this._checked.has(h)).length;
    box.checked = n > 0 && n === hashes.length;
    box.indeterminate = n > 0 && n < hashes.length;
  }
  _pushCheckedTo3D() {
    this._syncMasterCheck();
    if (typeof this.onMultiSelect !== "function") return;
    // checked hashes -> GlobalIds via the currently loaded rows
    const want = this._checked;
    const guids = [];
    for (const row of this.state.data) {
      if (want.has(row._hash) && row._globalId) guids.push(row._globalId);
    }
    this._suppressSel = true;
    try { this.onMultiSelect(guids); }
    finally { setTimeout(() => (this._suppressSel = false), 0); }
  }
  // 3D selection cleared: clear highlight + checkboxes together
  clearExternalSelection() {
    this._selRows = new Set();
    if (this._checked.size) { this._checked.clear(); this._repaintChecks(); }
    this._markSelectedRow();
  }

  _markSelectedRow() {
    if (!this.grid) return;
    const sel = this._selRows || new Set();
    try {
      this.grid.getRows().forEach((row) => {
        const el = row.getElement();
        if (!el) return;
        if (sel.has(row.getData()._hash)) el.classList.add("qcp-row-selected");
        else el.classList.remove("qcp-row-selected");
      });
    } catch (e) { /* ignore */ }
  }

  // Highlight + scroll to one row by GlobalId (3D -> table sync).
  selectByGlobalId(guid) { return this.selectByGlobalIds([guid]); }

  // Highlight every row whose GlobalId is in the list, scroll to the first.
  // Does NOT hide other rows. Returns true if at least one matched.
  selectByGlobalIds(guids) {
    if (!this.grid || !guids || !guids.length) return false;
    const want = new Set(guids);
    try {
      const rows = this.grid.getRows();
      const matches = rows.filter((r) => want.has(r.getData()._globalId));
      if (!matches.length) return false;
      this._selRows = new Set(matches.map((r) => r.getData()._hash));
      // FULL mirror into the checkbox column (own pushes are loop-guarded)
      if (!this._suppressSel) {
        const keys = this._selRows;
        let same = keys.size === this._checked.size;
        if (same) for (const k of keys) if (!this._checked.has(k)) { same = false; break; }
        if (!same) { this._checked = new Set(keys); this._repaintChecks(); }
      }
      this._markSelectedRow();
      try { matches[0].scrollTo(); } catch (e) { /* ignore */ }
      return true;
    } catch (e) { return false; }
  }

  // ---------------- editing ----------------
  _onCellEdited(cell, colKey) {
    const newVal = String(cell.getValue() || "");
    // Tabulator was initialised on state.filteredData, whose row objects are the
    // SAME references as state.data (filtering keeps references). Tabulator has
    // already mutated that shared object by the time this fires, so reading the
    // old value from the row would give newVal → oldVal===newVal → the edit was
    // silently dropped (no model commit, no undo history). Ask Tabulator for the
    // value it tracked BEFORE this edit instead.
    const oldVal = String(cell.getOldValue() ?? "");
    const hash = cell.getData()._hash;
    const row = this.state.data.find((r) => r._hash === hash);
    if (!row) return;
    if (newVal === oldVal) return;

    row[colKey] = newVal;
    this._commitEdit(row, colKey, newVal);
    this._pushHistory([{ hash, colKey, oldVal, newVal }]);

    setTimeout(() => {
      cell.getRow().reformat();
      this._applyRowValidationStyles(cell.getRow());
    }, 0);
  }

  // Writes the new value into the model's entity text (modifications map).
  _commitEdit(row, colKey, newVal) {
    if (!colKey.includes(":::")) return;
    const [psetName, propName] = colKey.split(":::");
    const propId = this._findPropertyEntityId(row._elementId, psetName, propName);
    if (propId == null) return;
    if (this._updatePropertyEntity(propId, newVal)) this.onDirty();
  }

  _findPropertyEntityId(elementId, psetName, propName) {
    const { entities, allRels } = this.model;
    let foundId = null;
    allRels.forEach((relId) => {
      const rel = entities.get(relId);
      const args = parseArgs(rel.argsString);
      if (args.length < 6) return;
      const relatedIds = args[4]
        .replace(/[()]/g, "")
        .split(",")
        .map((s) => parseInt(s.replace(/[^0-9]/g, "")))
        .filter((n) => !isNaN(n));
      if (!relatedIds.includes(parseInt(elementId))) return;

      const rootRef = entities.get(parseInt(args[5].replace(/[^0-9]/g, "")));
      const psetsToCheck = [];
      if (rootRef) {
        if (rootRef.type === "IFCPROPERTYSET" || rootRef.type === "IFCELEMENTQUANTITY")
          psetsToCheck.push(rootRef);
        else if (rootRef.type === "IFCPROPERTYSETDEFINITIONSET") {
          parseArgs(rootRef.argsString)[0]
            .replace(/[()]/g, "")
            .split(",")
            .map((s) => parseInt(s.replace(/[^0-9]/g, "")))
            .filter((n) => !isNaN(n))
            .forEach((id) => {
              const inner = entities.get(id);
              if (inner) psetsToCheck.push(inner);
            });
        }
      }

      psetsToCheck.forEach((psetEnt) => {
        const pArgs = parseArgs(psetEnt.argsString);
        const pName = pArgs[2] ? pArgs[2].replace(/^'|'$/g, "") : "";
        if (pName !== psetName) return;
        const propIdsStr =
          psetEnt.type === "IFCPROPERTYSET" && pArgs.length >= 5
            ? pArgs[4]
            : psetEnt.type === "IFCELEMENTQUANTITY" && pArgs.length >= 6
              ? pArgs[5]
              : "";
        if (!propIdsStr) return;
        propIdsStr
          .replace(/[()]/g, "")
          .split(",")
          .map((s) => parseInt(s.replace(/[^0-9]/g, "")))
          .filter((n) => !isNaN(n))
          .forEach((pId) => {
            const propEnt = entities.get(pId);
            if (!propEnt) return;
            const innerArgs = parseArgs(propEnt.argsString);
            if (innerArgs[0] && innerArgs[0].replace(/^'|'$/g, "") === propName) foundId = pId;
          });
      });
    });
    return foundId;
  }

  _updatePropertyEntity(propId, newVal) {
    const propEnt = this.model.entities.get(propId);
    if (!propEnt) return false;
    const args = parseArgs(propEnt.argsString);
    const encoded = encodeIfcString(String(newVal));

    const writeAt = (idx) => {
      const valArg = args[idx];
      const match = valArg.match(/^([A-Z0-9_]+)\((.*)\)$/);
      let type = "",
        oldInner = valArg,
        hasQuotes = false;
      if (match) {
        type = match[1];
        oldInner = match[2];
        hasQuotes = oldInner.startsWith("'") && oldInner.endsWith("'");
      } else {
        hasQuotes = oldInner.startsWith("'") && oldInner.endsWith("'");
      }
      const cleanOld = decodeIfcString(hasQuotes ? oldInner.slice(1, -1) : oldInner);
      if (cleanOld === String(newVal)) return false;
      const newInner = hasQuotes ? `'${encoded}'` : encoded;
      args[idx] = type ? `${type}(${newInner})` : newInner;
      this.modifications.set(propId, `#${propEnt.id}= ${propEnt.type}(${args.join(",")});`);
      return true;
    };

    // Write a value into a previously-empty ($) nominal value, inferring an
    // IfcValue wrapper type so it round-trips as valid IFC.
    const writeEmpty = (idx) => {
      const v = String(newVal).trim();
      if (v === "") return false; // empty -> still nothing to write
      let typed;
      if (/^-?\d+$/.test(v)) typed = `IFCINTEGER(${v})`;
      else if (/^-?\d*\.\d+([eE][+-]?\d+)?$/.test(v)) typed = `IFCREAL(${v})`;
      else if (/^(true|\.t\.)$/i.test(v)) typed = `IFCBOOLEAN(.T.)`;
      else if (/^(false|\.f\.)$/i.test(v)) typed = `IFCBOOLEAN(.F.)`;
      else typed = `IFCLABEL('${encodeIfcString(v)}')`;
      args[idx] = typed;
      this.modifications.set(propId, `#${propEnt.id}= ${propEnt.type}(${args.join(",")});`);
      return true;
    };

    if (propEnt.type === "IFCPROPERTYSINGLEVALUE" && args.length >= 3) {
      if (args[2] === "$") return writeEmpty(2);
      return writeAt(2);
    }
    if (
      ["IFCQUANTITYLENGTH", "IFCQUANTITYAREA", "IFCQUANTITYVOLUME", "IFCQUANTITYCOUNT", "IFCQUANTITYWEIGHT", "IFCQUANTITYTIME"].includes(
        propEnt.type,
      ) &&
      args.length >= 4
    ) {
      return writeAt(3);
    }
    return false;
  }

  // ---------------- history ----------------
  _pushHistory(changes) {
    if (!changes || changes.length === 0) return;
    if (this.historyIndex < this.history.length - 1) {
      this.history.splice(this.historyIndex + 1);
    }
    this.history.push(changes);
    if (this.history.length > this.maxHistory) this.history.shift();
    else this.historyIndex++;
    this._emitHistory();
  }

  _applyChanges(changes, direction) {
    const rowMap = new Map();
    this.state.data.forEach((r) => rowMap.set(r._hash, r));
    changes.forEach((change) => {
      const row = rowMap.get(change.hash);
      if (!row) return;
      const val = direction === "undo" ? change.oldVal : change.newVal;
      row[change.colKey] = val;
      this._commitEdit(row, change.colKey, val);
      this._updateCellDOM(change.hash, change.colKey, val);
    });
  }

  _updateCellDOM(hash, colKey, val) {
    if (!this.grid) return;
    const trow = this.grid.getRows().find((r) => r.getData()._hash === hash);
    if (!trow) return;
    const update = { _hash: hash };
    update[colKey] = val;
    this.grid.updateData([update]).then(() => {
      trow.reformat();
      this._applyRowValidationStyles(trow);
    });
  }

  undo() {
    if (this.historyIndex < 0) return;
    this._applyChanges(this.history[this.historyIndex], "undo");
    this.historyIndex--;
    this._emitHistory();
  }

  redo() {
    if (this.historyIndex >= this.history.length - 1) return;
    this._applyChanges(this.history[this.historyIndex + 1], "redo");
    this.historyIndex++;
    this._emitHistory();
  }

  _emitHistory() {
    this.onHistoryChange({
      canUndo: this.editable && this.historyIndex >= 0,
      canRedo: this.editable && this.historyIndex < this.history.length - 1,
    });
  }

  // ---------------- filter / sort / search controls ----------------
  setFilter(colKey, valueSet) {
    if (!valueSet || valueSet.size === 0) delete this.state.filters[colKey];
    else this.state.filters[colKey] = valueSet;
    this._draw();
  }

  clearFilters() {
    this.state.filters = {};
    this.state.focusGuids = null;
    this.state.globalSearch = "";
    this._selRows = new Set();
    // reset any active funnel indicators immediately
    try {
      this.mountEl.querySelectorAll(".qcp-hf-icon.qcp-hf-active").forEach((el) => el.classList.remove("qcp-hf-active"));
    } catch (e) { /* ignore */ }
    this._draw();
  }

  // 3D-selection focus: show only rows whose GlobalId is in the set (null clears).
  setFocusGuids(guids) {
    this.state.focusGuids = guids && guids.length ? new Set(guids) : null;
    this._draw();
  }

  setSort(colKey) {
    if (this.state.sort.col === colKey) {
      this.state.sort.dir = this.state.sort.dir === "asc" ? "desc" : "asc";
    } else {
      this.state.sort = { col: colKey, dir: "asc" };
    }
    this._draw();
  }

  setSearch(str) {
    this.state.globalSearch = String(str || "").toLowerCase();
    this._draw();
  }

  setFilterIssuesOnly(bool) {
    this.state.filterIssuesOnly = !!bool;
    this._draw();
  }

  // Distinct values for a column (for building a filter menu).
  getColumnValues(colKey) {
    const out = new Set();
    this.state.data.forEach((row) => {
      const v = row[colKey] !== undefined && row[colKey] !== "" ? row[colKey] : "(Empty)";
      out.add(v);
    });
    return Array.from(out).sort();
  }

  // ---------------- export ----------------
  isDirty() {
    return this.modifications.size > 0 || this.toDelete.size > 0;
  }

  getModifiedIfc() {
    if (!this.model) return null;
    const meta = this.model.meta || {};
    const stmts = this.model.statements;

    const COMMENT = [
      "/******************************************************",
      "* IFC Operations with liteAECO.com",
      "* Action: IFC Audited. Values and attributes were changed",
      "******************************************************/",
    ].join("\n");

    // apply edits/deletions to a single DATA statement -> line string (or null)
    const applyMods = (raw) => {
      const s = raw.trim();
      if (s === "") return null;
      if (s.startsWith("#")) {
        const eq = s.indexOf("=");
        if (eq !== -1) {
          const id = parseInt(s.substring(1, eq).trim());
          if (!isNaN(id)) {
            if (this.toDelete.has(id)) return null;
            if (this.modifications.has(id)) return this.modifications.get(id);
          }
        }
      }
      return s + (s.endsWith(";") ? "" : ";");
    };

    // ---- split original tokens into header / data, if available ----
    let headerLines = null;
    let dataLines = null;
    if (stmts && stmts.length) {
      const dataIdx = stmts.findIndex((t) => t.trim().toUpperCase() === "DATA");
      if (dataIdx !== -1) {
        headerLines = stmts
          .slice(0, dataIdx)
          .map((t) => t.trim())
          .filter((t) => t !== "")
          .map((t) => t + ";");
        dataLines = [];
        for (let i = dataIdx + 1; i < stmts.length; i++) {
          const up = stmts[i].trim().toUpperCase();
          if (up === "ENDSEC" || up === "END-ISO-10303-21" || up === "") continue;
          const line = applyMods(stmts[i]);
          if (line) dataLines.push(line);
        }
      }
    }

    // ---- ensure a valid header (must contain FILE_SCHEMA for web-ifc) ----
    if (!headerLines || !headerLines.some((l) => /FILE_SCHEMA/i.test(l))) {
      const schema = (meta.schema || "IFC4").replace(/[()'\s]/g, "") || "IFC4";
      const name = String(meta.modelName || "model").replace(/'/g, "");
      const ts = String(meta.timestamp || new Date().toISOString()).replace(/'/g, "");
      const app = String(meta.application || "liteAECO").replace(/'/g, "");
      headerLines = [
        "ISO-10303-21;",
        "HEADER;",
        "FILE_DESCRIPTION(('ViewDefinition [CoordinationView]'),'2;1');",
        `FILE_NAME('${name}','${ts}',(''),(''),'${app}','liteAECO','');`,
        `FILE_SCHEMA(('${schema}'));`,
        "ENDSEC;",
      ];
    }

    // ---- rebuild DATA body from the entity map if tokens were unavailable ----
    if (!dataLines) {
      dataLines = [];
      if (this.model.entities && this.model.entities.size) {
        const ids = [...this.model.entities.keys()].sort((a, b) => a - b);
        for (const id of ids) {
          if (this.toDelete.has(id)) continue;
          if (this.modifications.has(id)) { dataLines.push(this.modifications.get(id)); continue; }
          const e = this.model.entities.get(id);
          if (e) dataLines.push(`#${id}= ${e.type}(${e.argsString});`);
        }
      }
    }

    if (!dataLines.length) return null;

    return [
      ...headerLines,
      COMMENT,
      "DATA;",
      ...dataLines,
      "ENDSEC;",
      "END-ISO-10303-21;",
    ].join("\n") + "\n";
  }

  // Rows as plain objects with friendly keys (pset/prop split kept as-is).
  getExportRows() {
    return this.state.filteredData.map((row) => {
      const o = { "#": row._hash, GlobalId: row._globalId, Name: row._elementName };
      this.state.columns.slice(3).forEach((c) => {
        o[c] = row[c] !== undefined ? row[c] : "";
      });
      return o;
    });
  }

  // Recompute height after the mount becomes visible / resizes (e.g. when
  // the explorer view is shown). Uses the parent container's height.
  resize() {
    if (!this.grid || !this.mountEl) return;
    const parent = this.mountEl.parentElement;
    const h = Math.max((parent && parent.clientHeight) || this.mountEl.clientHeight || 0, 400);
    this.mountEl.style.height = h + "px";
    try {
      this.grid.setHeight(h + "px");
    } catch (e) {
      /* ignore */
    }
  }

  // ---------------- lifecycle ----------------
  _resetEdits() {
    this.modifications = new Map();
    this.toDelete = new Set();
    this.history = [];
    this.historyIndex = -1;
    this._emitHistory();
  }

  destroy() {
    if (this.grid) {
      try {
        this.grid.destroy();
      } catch (e) {
        /* ignore */
      }
      this.grid = null;
    }
  }
}
