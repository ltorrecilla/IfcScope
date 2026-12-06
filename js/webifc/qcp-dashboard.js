// ============================================================
// qcp-dashboard.js — global inspection + scoring + charts
// ============================================================
// Runs the whole model against the loaded rules in one in-memory
// pass and produces a structured report: IDS and QCheck scores,
// per-class metrics, issue lists, and — crucially for the 3D view —
// the set of failing element GlobalIds grouped by severity.
//
// Split in two:
//   runInspection(model, ruleSet, opts)  -> Report   (pure, Node-testable)
//   renderDashboard(report, container, opts)          (builds its own DOM)
//   runAndRender(...)                                  (convenience)
//
// Lives in js/webifc/ next to its siblings.
//
// DEPENDENCIES
//   ./qcp-ifctext.js  parseArgs, decodeIfcString, getPropertiesFromPset
//   ./qcp-rules.js    validateValue
//   ./qcp-relindex.js buildRelIndex, buildGuidCounts, buildUniquenessMaps,
//                     evaluateQcRule, PROPERTY_TARGETED
//
// REPORT SHAPE
//   {
//     ids: {
//       active, score, totalChecks, mismatches, missingValues,
//       missingPsets: string[], missingProps: string[],
//       classMetrics: { [CLASS]: {checks, errors, score} }
//     },
//     qcheck: {
//       active, score, totalChecks, errors, warnings, infos,
//       orphanCount, elevCount,
//       missingPsets: string[], issues: string[], spatialIssues: string[],
//       classMetrics: { [CLASS]: {checks, errors, score} }
//     },
//     failingGuids: { error: string[], warning: string[], info: string[] }
//   }
//
// `failingGuids` is the bridge to qcp-auditviewer: feed a severity
// bucket to the Outliner to highlight non-compliant elements in 3D.
// ============================================================

import { parseArgs, decodeIfcString, getPropertiesFromPset } from "./qcp-ifctext.js";
import { validateValue } from "./qcp-rules.js";
import {
  buildRelIndex,
  buildGuidCounts,
  buildUniquenessMaps,
  evaluateQcRule,
} from "./qcp-relindex.js";

// ------------------------------------------------------------
// Build the all-class element map: { [id]: {className, props} }.
// Same gather as the table but across every class at once.
// ------------------------------------------------------------
function collectElementData(model) {
  const { entities, allRels } = model;
  const elData = {};

  allRels.forEach((relId) => {
    const rel = entities.get(relId);
    if (!rel) return;
    const args = parseArgs(rel.argsString);
    if (args.length < 6) return;

    const relatedIds = args[4]
      .replace(/[()]/g, "")
      .split(",")
      .map((s) => parseInt(s.replace(/[^0-9]/g, "")))
      .filter((n) => !isNaN(n));
    const rootRef = entities.get(parseInt(args[5].replace(/[^0-9]/g, "")));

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
      let psetName = psetArgs.length >= 3 ? decodeIfcString(psetArgs[2].replace(/^'|'$/g, "")) : "";
      if (psetName === "$") psetName = `[Unnamed ${psetEnt.type} #${psetEnt.id}]`;
      const extracted = getPropertiesFromPset(psetEnt, psetName, entities);

      relatedIds.forEach((rId) => {
        const target = entities.get(rId);
        if (!target) return;
        if (!elData[rId]) elData[rId] = { className: target.type, props: {} };
        Object.assign(elData[rId].props, extracted);
      });
    });
  });

  return elData;
}

// Resolve an element's GlobalId (arg #0) — used to bridge to the 3D viewer.
function guidOf(entities, elId, relIndex) {
  if (relIndex && relIndex.globalIds.has(Number(elId))) {
    return relIndex.globalIds.get(Number(elId));
  }
  const ent = entities.get(Number(elId));
  if (!ent) return null;
  const a = parseArgs(ent.argsString);
  if (!a[0] || a[0] === "$") return null;
  const g = a[0].replace(/^'|'$/g, "");
  return /^[0-9A-Za-z_$]{22}$/.test(g) ? g : null;
}

// ------------------------------------------------------------
// runInspection — the pure global pass.
// ------------------------------------------------------------
export function runInspection(model, ruleSet, opts = {}) {
  const rulesActive = opts.rulesActive !== false && !!(ruleSet && ruleSet.validationRules);
  const qcheckActive =
    opts.qcheckActive !== false && !!(ruleSet && ruleSet.qcheckRules && ruleSet.qcheckRules.length);

  const validationRules = ruleSet ? ruleSet.validationRules || {} : {};
  const qcheckRules = ruleSet ? ruleSet.qcheckRules || [] : [];

  const { entities } = model;
  const elData = collectElementData(model);

  // failing-element buckets (GlobalId) for the 3D outliner
  const failError = new Set();
  const failWarning = new Set();
  const failInfo = new Set();
  // category split for the 3D outliner: IDS + the 3 QCheck severities
  const idsFail = new Set();
  const qcError = new Set();
  const qcWarning = new Set();
  const qcInfo = new Set();
  const bucketFor = (sev) => (sev === "Warning" ? failWarning : sev === "Info" ? failInfo : failError);

  // ----- IDS -----
  const ids = {
    active: rulesActive,
    score: 100,
    totalChecks: 0,
    mismatches: 0,
    missingValues: 0,
    missingPsets: new Set(),
    missingProps: new Set(),
    classMetrics: {},
  };
  const idsMetric = (cls) => (ids.classMetrics[cls] ||= { checks: 0, errors: 0 });

  if (rulesActive) {
    Object.keys(elData).forEach((elId) => {
      const el = elData[elId];
      const cls = el.className.toUpperCase();
      const rulesForClass = validationRules[cls];
      if (!rulesForClass) return;
      let elFailed = false;

      Object.keys(rulesForClass).forEach((reqPset) => {
        let psetExists = false;
        Object.keys(rulesForClass[reqPset]).forEach((reqProp) => {
          ids.totalChecks++;
          idsMetric(cls).checks++;
          const colKey = `${reqPset}:::${reqProp}`;
          const ruleObj = rulesForClass[reqPset][reqProp];
          const actualKey = Object.keys(el.props).find((k) => k.toUpperCase() === colKey.toUpperCase());

          if (!actualKey) {
            ids.missingProps.add(`[${cls}] ${reqPset} -> ${reqProp}`);
            if (ruleObj.minOccurs === "required") {
              ids.missingValues++;
              idsMetric(cls).errors++;
              elFailed = true;
            }
          } else {
            psetExists = true;
            const val = el.props[actualKey];
            if (!validateValue(val, ruleObj)) {
              const valStr = String(val || "").trim();
              idsMetric(cls).errors++;
              elFailed = true;
              if ((!valStr || valStr === "-") && ruleObj.minOccurs === "required") ids.missingValues++;
              else ids.mismatches++;
            }
          }
        });
        if (!psetExists) ids.missingPsets.add(`[${cls}] (${reqPset})`);
      });

      if (elFailed) {
        const g = guidOf(entities, elId);
        if (g) { failError.add(g); idsFail.add(g); } // IDS failures are treated as errors
      }
    });

    const totalErr = ids.mismatches + ids.missingValues;
    ids.score = ids.totalChecks > 0 ? Math.max(0, Math.round(((ids.totalChecks - totalErr) / ids.totalChecks) * 100)) : 100;
  } else {
    ids.score = 0;
  }

  // ----- QCheck -----
  const qc = {
    active: qcheckActive,
    score: 100,
    totalChecks: 0,
    errors: 0,
    warnings: 0,
    infos: 0,
    orphanCount: 0,
    elevCount: 0,
    missingPsets: new Set(),
    issues: new Set(),
    spatialIssues: new Set(),
    classMetrics: {},
  };
  const qcMetric = (cls) => (qc.classMetrics[cls] ||= { checks: 0, errors: 0 });

  if (qcheckActive) {
    const relIndex = buildRelIndex(entities);
    const guidCounts = buildGuidCounts(entities, relIndex);
    const uniquenessMaps = buildUniquenessMaps(elData, qcheckRules);
    const ctx = { entities, relIndex, elData, guidCounts, uniquenessMaps };

    Object.keys(elData).forEach((elIdStr) => {
      const elId = parseInt(elIdStr, 10);
      const el = elData[elIdStr];
      const elClass = el.className.toUpperCase();

      const applicable = qcheckRules.filter((r) => {
        if (!r.entity) return false;
        const re = r.entity.toUpperCase();
        return re === "IFCROOT" || re === elClass;
      });

      applicable.forEach((rule) => {
        const v = evaluateQcRule(rule, elId, ctx);
        if (v.category === "skip" || !v.counted) {
          if (!v.counted) return;
        }
        qc.totalChecks++;
        qcMetric(elClass).checks++;
        if (!v.failed) return;

        if (v.severity === "Error") qc.errors++;
        else if (v.severity === "Warning") qc.warnings++;
        else qc.infos++;
        qcMetric(elClass).errors++;

        if (v.label) qc.issues.add(v.label);
        if (v.missingPset) qc.missingPsets.add(v.missingPset);
        if (v.category === "orphan") {
          qc.orphanCount++;
          if (v.label) qc.spatialIssues.add(v.label);
        } else if (v.category === "elevation") {
          qc.elevCount++;
          if (v.label) qc.spatialIssues.add(v.label);
        }

        const g = guidOf(entities, elId, relIndex);
        if (g) {
          bucketFor(v.severity).add(g);
          const qb = v.severity === "Warning" ? qcWarning : v.severity === "Info" ? qcInfo : qcError;
          qb.add(g);
        }
      });
    });

    qc.score = qc.totalChecks > 0 ? Math.max(0, Math.round(((qc.totalChecks - qc.errors) / qc.totalChecks) * 100)) : 100;
  } else {
    qc.score = 0;
  }

  // finalize per-class scores + convert sets to sorted arrays
  const finalizeMetrics = (m) => {
    Object.keys(m).forEach((cls) => {
      const x = m[cls];
      x.score = x.checks > 0 ? Math.max(0, Math.round(((x.checks - x.errors) / x.checks) * 100)) : 100;
    });
    return m;
  };
  finalizeMetrics(ids.classMetrics);
  finalizeMetrics(qc.classMetrics);

  const sortedArr = (set) => Array.from(set).sort();

  return {
    ids: {
      ...ids,
      missingPsets: sortedArr(ids.missingPsets),
      missingProps: sortedArr(ids.missingProps),
    },
    qcheck: {
      ...qc,
      missingPsets: sortedArr(qc.missingPsets),
      issues: sortedArr(qc.issues),
      spatialIssues: sortedArr(qc.spatialIssues),
    },
    failingGuids: {
      error: sortedArr(failError),
      warning: sortedArr(failWarning),
      info: sortedArr(failInfo),
    },
    // 4-group split for the 3D outliner (IDS + QCheck severities)
    failingByCategory: {
      ids: sortedArr(idsFail),
      qcError: sortedArr(qcError),
      qcWarning: sortedArr(qcWarning),
      qcInfo: sortedArr(qcInfo),
    },
  };
}

// ============================================================
//  RENDERER — builds the whole dashboard inside one container.
//  No reliance on pre-existing element IDs. Theme via .qcp-dash-*
//  classes or accept the inline defaults.
// ============================================================
function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// i18n: window.t (common.js) with the English text as fallback
const tt = (k, fb, v) =>
  typeof window !== "undefined" && typeof window.t === "function"
    ? window.t(k, fb, v)
    : v ? String(fb).replace(/\{(\w+)\}/g, (m, x) => (v[x] != null ? String(v[x]) : m)) : fb;

function scoreColor(score) {
  return score >= 90 ? "#10b981" : score >= 60 ? "#f59e0b" : "#ef4444";
}

function collapsibleList(title, items) {
  if (!items || items.length === 0) {
    return `<p class="qcp-dash-empty" style="opacity:.5;font-size:12px;margin:6px 0;">0 ${esc(title)}</p>`; // title is translated by the caller
  }
  return `
    <details class="qcp-dash-details" style="margin:6px 0;">
      <summary style="cursor:pointer;font-size:12px;font-weight:600;user-select:none;">${items.length} ${esc(title)}</summary>
      <textarea readonly class="qcp-dash-list" style="width:100%;height:96px;margin-top:6px;padding:8px;font:11px monospace;background:var(--viewer-data-surface, #f8fafc);border:1px solid var(--viewer-data-border, #e2e8f0);border-radius:4px;resize:none;white-space:pre;">${esc(items.join("\n"))}</textarea>
    </details>`;
}

function scoreCard(label, sec, active, extraCounters, lists) {
  const pct = active ? `${sec.score}%` : "N/A";
  const col = active ? scoreColor(sec.score) : "#94a3b8";
  const width = active ? sec.score : 0;
  return `
    <div class="qcp-dash-card" style="flex:1;min-width:240px;padding:14px;border:1px solid var(--viewer-data-border, #e2e8f0);border-radius:8px;background:var(--viewer-data-surface, #fff);">
      <div style="display:flex;justify-content:space-between;align-items:baseline;">
        <span style="font-weight:700;font-size:13px;">${esc(label)}</span>
        <span style="font-weight:700;font-size:18px;color:${col};">${pct}</span>
      </div>
      <div style="height:8px;background:var(--viewer-data-inset, #f1f5f9);border-radius:999px;margin:8px 0;overflow:hidden;">
        <div style="height:100%;width:${width}%;background:${col};border-radius:999px;transition:width .3s;"></div>
      </div>
      ${active ? extraCounters : `<p style="font-size:12px;color:var(--viewer-data-muted, #94a3b8);font-style:italic;">${esc(tt("qrNotLoaded", "Not loaded."))}</p>`}
      ${active ? lists : ""}
    </div>`;
}

function classBars(metrics, onJumpAttr) {
  const keys = Object.keys(metrics).sort();
  if (keys.length === 0) return `<p style="font-size:12px;color:var(--viewer-data-muted, #94a3b8);font-style:italic;">${esc(tt("qrNoClassMetrics", "No class metrics."))}</p>`;
  return keys
    .map((cls) => {
      const m = metrics[cls];
      const col = scoreColor(m.score);
      return `
      <div style="margin:6px 2px;">
        <div style="display:flex;justify-content:space-between;font-size:11px;font-weight:700;">
          <span class="qcp-dash-classname" ${onJumpAttr ? `data-qcp-class="${esc(cls)}" style="cursor:pointer;"` : ""}>${esc(cls)}</span>
          <span style="color:${col};">${m.score}%</span>
        </div>
        <div style="height:6px;background:var(--viewer-data-inset, #e2e8f0);border-radius:999px;margin-top:3px;overflow:hidden;">
          <div style="height:100%;width:${m.score}%;background:${col};border-radius:999px;"></div>
        </div>
      </div>`;
    })
    .join("");
}

export function renderDashboard(report, container, opts = {}) {
  if (!container) return;
  const { ids, qcheck } = report;

  const idsCounters = `
    <div style="display:flex;gap:12px;font-size:12px;margin-top:4px;">
      <span style="color:var(--viewer-data-error, #ef4444);">${esc(tt("qrNMismatches", "{n} Mismatches", { n: ids.mismatches }))}</span>
      <span style="color:var(--viewer-data-warning, #f59e0b);">${esc(tt("qrNMissingValues", "{n} Missing Values", { n: ids.missingValues }))}</span>
    </div>`;
  const idsLists = collapsibleList(tt("qrMissingPsets", "Missing Psets"), ids.missingPsets) + collapsibleList(tt("qrMissingProps", "Missing Properties"), ids.missingProps);

  const qcCounters = `
    <div style="display:flex;gap:12px;font-size:12px;margin-top:4px;flex-wrap:wrap;">
      <span style="color:var(--viewer-data-error, #ef4444);">${esc(tt("qrNErrors", "{n} Errors", { n: qcheck.errors }))}</span>
      <span style="color:var(--viewer-data-warning, #f59e0b);">${esc(tt("qrNWarnings", "{n} Warnings", { n: qcheck.warnings }))}</span>
      <span style="color:#38bdf8;">${esc(tt("qrNInfo", "{n} Info", { n: qcheck.infos }))}</span>
      <span style="color:var(--viewer-data-muted, #64748b);">${esc(tt("qrNOrphans", "{n} orphans", { n: qcheck.orphanCount }))}</span>
      <span style="color:var(--viewer-data-muted, #64748b);">${esc(tt("qrNElevation", "{n} elevation", { n: qcheck.elevCount }))}</span>
    </div>`;
  const qcLists =
    collapsibleList(tt("qrMissingPsets", "Missing Psets"), qcheck.missingPsets) +
    collapsibleList(tt("qrIssues", "Issues"), qcheck.issues) +
    collapsibleList(tt("qrSpatialErrors", "Spatial Errors"), qcheck.spatialIssues);

  container.innerHTML = `
    <div class="qcp-dash" style="display:flex;flex-direction:column;gap:14px;">
      <div style="display:flex;gap:14px;flex-wrap:wrap;">
        ${scoreCard(tt("qrIdsCompliance", "IDS Compliance"), ids, ids.active, idsCounters, idsLists)}
        ${scoreCard(tt("qrQcheckQuality", "QCheck Quality"), qcheck, qcheck.active, qcCounters, qcLists)}
      </div>
      <div style="display:flex;gap:14px;flex-wrap:wrap;">
        <div style="flex:1;min-width:240px;">
          <h4 style="font-size:12px;font-weight:700;margin:0 0 6px;">${esc(tt("qrIdsByClass", "IDS by class"))}</h4>
          ${classBars(ids.classMetrics, opts.onJumpToClass ? "1" : "")}
        </div>
        <div style="flex:1;min-width:240px;">
          <h4 style="font-size:12px;font-weight:700;margin:0 0 6px;">${esc(tt("qrQcheckByClass", "QCheck by class"))}</h4>
          ${classBars(qcheck.classMetrics, opts.onJumpToClass ? "1" : "")}
        </div>
      </div>
    </div>`;

  if (opts.onJumpToClass) {
    container.querySelectorAll("[data-qcp-class]").forEach((el) => {
      el.addEventListener("click", () => opts.onJumpToClass(el.getAttribute("data-qcp-class")));
    });
  }
}

// Convenience: run + render in one call. Returns the report.
export function runAndRender(model, ruleSet, container, opts = {}) {
  const report = runInspection(model, ruleSet, opts);
  renderDashboard(report, container, opts);
  return report;
}

// ============================================================
//  fillQualityReport — populate the PoC's STATIC dashboard board
//  (#quality-report-section) by element id, matching the original
//  updateQualityCharts look exactly. Use this instead of
//  renderDashboard when the static board markup is present.
//
//  ctx = { meta, ruleSet, fileName, rulesFileName }
//  Per-class bar names call window.jumpToClass(cls) (set by the shell).
// ============================================================
export function fillQualityReport(report, ctx = {}) {
  if (typeof document === "undefined") return;
  const g = (id) => document.getElementById(id);
  const setText = (el, v) => { if (el) el.textContent = v; };
  const meta = ctx.meta || {};
  const ruleSet = ctx.ruleSet || null;
  const ids = report.ids;
  const qc = report.qcheck;

  // ---- Project Information card ----
  // Precedence: coo project title (window bridge) > rules-file title > IFC header.
  const projEl = g("qr-project-name");
  if (projEl) {
    let cooTitle = "";
    try {
      const cp = typeof window !== "undefined" ? window.__cooProject : null;
      cooTitle = cp && typeof cp.getInfo === "function" ? String(cp.getInfo()?.title || "").trim() : "";
    } catch { cooTitle = ""; }
    const name = cooTitle || (ruleSet && ruleSet.projectTitle) || meta.projectName || "-";
    projEl.textContent = name; projEl.title = name;
  }
  setText(g("qr-file-name"), ctx.fileName || meta.modelName || "-");
  setText(g("qr-schema"), meta.schema || "-");
  setText(g("qr-person"), meta.person || "-");
  const rfEl = g("qr-rules-file-name");
  if (rfEl) { const n = ctx.rulesFileName || (ruleSet ? ruleSet.format : "-"); rfEl.textContent = n; rfEl.title = n; }
  setText(g("qr-rule-type"), ruleSet ? ruleSet.format : tt("qrNone", "None"));
  setText(g("qr-unique-specs"), ruleSet ? ruleSet.uniqueSpecsCount : 0);
  setText(g("qr-unique-reqs"), ruleSet ? ruleSet.uniqueReqsCount : 0);
  setText(g("qr-qcheck-rules"), ruleSet ? ruleSet.qcheckRules.length : 0);

  // ---- collapsible list (details + readonly textarea), matching PoC ----
  const renderCollapsible = (title, arr, colorClass) => {
    if (!arr || arr.length === 0) {
      return `<p class="font-semibold ${colorClass} mt-2 opacity-50 text-[12px] pl-4">0 ${esc(title)}</p>`;
    }
    const txt = esc(arr.join("\n"));
    return `
      <details class="mt-2 group">
        <summary class="font-semibold ${colorClass} cursor-pointer hover:opacity-70 transition-opacity select-none list-none outline-none flex items-center text-[12px] [&::-webkit-details-marker]:hidden">
          <i data-lucide="chevron-right" class="w-4 h-4 text-center mr-0.5 transition-transform group-open:rotate-90"></i>
          ${arr.length} ${esc(title)}
        </summary>
        <textarea readonly class="w-full h-24 mt-2 p-2.5 text-[11px] font-mono bg-slate-50 border border-slate-200 rounded shadow-inner resize-none outline-none focus:border-accent text-slate-800 whitespace-pre scrollbar-thin">${txt}</textarea>
      </details>`;
  };

  const tone = (score) => (score >= 90 ? "emerald-500" : score >= 60 ? "amber-500" : "red-500");

  // ---- IDS Compliance card ----
  const idsBar = g("qr-ids-bar"), idsPct = g("qr-ids-percent-text"), idsErrText = g("qr-ids-errors-text"), idsLists = g("qr-ids-lists");
  if (!ids.active) {
    if (idsBar) idsBar.style.width = "0%";
    if (idsPct) { idsPct.textContent = "N/A"; idsPct.className = "text-xl font-bold text-slate-800/40"; }
    if (idsErrText) idsErrText.classList.add("hidden");
    if (idsLists) idsLists.innerHTML = `<p class="text-[12px] text-slate-500 italic">${esc(tt("qrNoIdsRules", "No IDS rules loaded."))}</p>`;
  } else {
    const c = tone(ids.score);
    if (idsBar) { idsBar.style.width = `${ids.score}%`; idsBar.className = `h-2.5 rounded-full transition-all duration-1000 ease-out bg-${c}`; }
    if (idsPct) { idsPct.textContent = `${ids.score}%`; idsPct.className = `text-xl font-bold text-${c}`; }
    if (idsErrText) idsErrText.classList.remove("hidden");
    setText(g("qr-ids-mismatches"), tt("qrNMismatches", "{n} Mismatches", { n: ids.mismatches }));
    setText(g("qr-ids-missing-vals"), tt("qrNMissingValues", "{n} Missing Values", { n: ids.missingValues }));
    if (idsLists) idsLists.innerHTML =
      renderCollapsible(tt("qrMissingPsets", "Missing Psets"), ids.missingPsets, "text-slate-800") +
      renderCollapsible(tt("qrMissingProps", "Missing Properties"), ids.missingProps, "text-slate-800");
  }

  // ---- QCheck Validation card ----
  const qcBar = g("qr-qcheck-bar"), qcPct = g("qr-qcheck-percent-text"), qcErrText = g("qr-qc-errors-text"), qcLists = g("qr-qcheck-lists");
  if (!qc.active) {
    if (qcBar) qcBar.style.width = "0%";
    if (qcPct) { qcPct.textContent = "N/A"; qcPct.className = "text-xl font-bold text-blue-900/40"; }
    if (qcErrText) qcErrText.classList.add("hidden");
    if (qcLists) qcLists.innerHTML = `<p class="text-[12px] text-blue-400 italic">${esc(tt("qrNoQcheckRules", "No QCheck rules loaded."))}</p>`;
  } else {
    if (qcBar) qcBar.style.width = `${qc.score}%`;
    if (qcPct) { qcPct.textContent = `${qc.score}%`; qcPct.className = "text-xl font-bold text-blue-900"; }
    if (qcErrText) qcErrText.classList.remove("hidden");
    setText(g("qr-qc-errors"), tt("qrNErrors", "{n} Errors", { n: qc.errors }));
    setText(g("qr-qc-warns"), tt("qrNWarnings", "{n} Warnings", { n: qc.warnings }));
    setText(g("qr-qc-infos"), tt("qrNInfo", "{n} Info", { n: qc.infos }));
    if (qcLists) qcLists.innerHTML =
      renderCollapsible(tt("qrMissingPsets", "Missing Psets"), qc.missingPsets, "text-blue-900") +
      renderCollapsible(tt("qrMissingProps", "Missing Properties"), qc.issues, "text-blue-900");
  }

  // ---- Spatial Integrity card ----
  setText(g("qc-orphan-count"), qc.active ? qc.orphanCount : 0);
  setText(g("qc-elev-count"), qc.active ? qc.elevCount : 0);
  const spatial = g("qc-spatial-lists");
  if (spatial) {
    if (qc.active && qc.spatialIssues.length > 0) {
      spatial.innerHTML = renderCollapsible(tt("qrSpatialErrors", "Spatial Errors"), qc.spatialIssues, "text-red-600");
    } else {
      spatial.innerHTML = `<p class="text-[12px] text-emerald-600 italic mt-2">${esc(tt("qrNoSpatial", "No spatial issues detected."))}</p>`;
    }
  }

  // ---- per-class bars (ISSUES / COMPLETE split), matching PoC ----
  const renderClassBars = (metrics, containerId, active, emptyMsg) => {
    const container = g(containerId);
    if (!container) return;
    if (!active) { container.innerHTML = `<p class="text-[12px] text-slate-500 italic">${esc(emptyMsg)}</p>`; return; }
    const keys = Object.keys(metrics);
    if (keys.length === 0) { container.innerHTML = `<p class="text-[12px] text-slate-500 italic">${esc(tt("qrNoApplicableRules", "No rules applicable to the loaded elements."))}</p>`; return; }

    let issuesHtml = "", completeHtml = "", issuesCount = 0, completeCount = 0;
    keys.sort().forEach((cls) => {
      const m = metrics[cls];
      if (m.checks <= 0) return;
      const score = Math.max(0, Math.round(((m.checks - m.errors) / m.checks) * 100));
      const barColor = score >= 90 ? "bg-emerald-500" : score >= 60 ? "bg-amber-500" : "bg-red-500";
      const textColor = score >= 90 ? "text-emerald-600" : score >= 60 ? "text-amber-600" : "text-red-600";
      const bar = `
        <div class="flex flex-col mb-2 px-1">
          <div class="flex justify-between items-center mb-1">
            <span class="text-[11px] font-bold text-slate-700 cursor-pointer hover:text-accent hover:underline transition-colors truncate pr-2" onclick="window.jumpToClass && window.jumpToClass('${cls}')">${esc(cls)}</span>
            <span class="text-[11px] font-bold ${textColor}">${score}%</span>
          </div>
          <div class="w-full bg-slate-200 rounded-full h-1.5"><div class="${barColor} h-1.5 rounded-full" style="width:${score}%"></div></div>
        </div>`;
      if (score < 100) { issuesHtml += bar; issuesCount++; } else { completeHtml += bar; completeCount++; }
    });

    let html = "";
    if (issuesCount > 0) html += `
      <details class="group mb-2" open>
        <summary class="font-semibold text-red-600 cursor-pointer hover:opacity-70 transition-opacity select-none list-none outline-none flex items-center text-[12px] mb-2 border-b border-slate-100 pb-1 [&::-webkit-details-marker]:hidden">
          <i data-lucide="chevron-right" class="w-4 h-4 text-center mr-1 transition-transform group-open:rotate-90"></i> ${esc(tt("qrIssuesCaps", "ISSUES"))}
          <span class="ml-auto bg-red-100 text-red-700 py-0.5 px-2 rounded-full text-[11px]">${issuesCount}</span>
        </summary>
        <div class="mt-1">${issuesHtml}</div>
      </details>`;
    if (completeCount > 0) html += `
      <details class="group">
        <summary class="font-semibold text-emerald-600 cursor-pointer hover:opacity-70 transition-opacity select-none list-none outline-none flex items-center text-[12px] mb-2 border-b border-slate-100 pb-1 [&::-webkit-details-marker]:hidden">
          <i data-lucide="chevron-right" class="w-4 h-4 text-center mr-1 transition-transform group-open:rotate-90"></i> ${esc(tt("qrCompleteCaps", "COMPLETE"))}
          <span class="ml-auto bg-emerald-100 text-emerald-700 py-0.5 px-2 rounded-full text-[11px]">${completeCount}</span>
        </summary>
        <div class="mt-1">${completeHtml}</div>
      </details>`;
    container.innerHTML = html || `<p class="text-[12px] text-slate-500 italic">${esc(tt("qrNoIssues", "No issues."))}</p>`;
  };

  renderClassBars(ids.classMetrics, "qr-class-bars", ids.active, tt("qrRunInspectionToCalculate", "Run inspection to calculate scores by class."));
  renderClassBars(qc.classMetrics, "qr-qcheck-class-bars", qc.active, tt("qrRunInspectionToCalculate", "Run inspection to calculate scores by class."));

  if (typeof window !== "undefined" && window.lucide && window.lucide.createIcons) window.lucide.createIcons();
}
