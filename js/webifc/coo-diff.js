// ============================================================
// coo-diff.js — Coordination: model A/B diff engine (Phase 3a)
// ------------------------------------------------------------
// Compares two IFC models by GlobalId:
//   added    — in B, not in A
//   removed  — in A, not in B
//   modified — in both, but the ref-free SIGNATURE differs
//
// Signature design (critical): STEP entity ids (#123) renumber on
// every export, so anything containing references is useless for
// comparison. A signature therefore holds only:
//   - the IFC class
//   - direct string attributes (Name, Description, ObjectType,
//     Tag / LongName) via getDirectAttributes
//   - pset/quantity property VALUES ("Pset:::Prop=value"), sorted
// Geometry / placement changes are NOT detected here (clash /
// geometry comparison is a later phase) — this is an attribute
// and property diff plus existence tracking.
//
// Memory: build a compact signature map per model, then DISCARD
// the parsed text model. Only signatures are held during compare.
// ============================================================

import { parseIfc, parseArgs, getPropertiesFromPset, getDirectAttributes } from "./qcp-ifctext.js";

export const COO_BUILD = 2; // v2: scoped viewer theme

// entity types that carry a GlobalId but are not comparable products
const SKIP_TYPES = new Set([
  "IFCPROJECT",
  "IFCPROPERTYSET",
  "IFCELEMENTQUANTITY",
  "IFCPROPERTYSETDEFINITIONSET",
]);

function isComparable(ent) {
  if (!ent?.type) return false;
  if (ent.type.startsWith("IFCREL")) return false;
  if (SKIP_TYPES.has(ent.type)) return false;
  // must have a plausible GlobalId as first arg (quoted, 22 chars)
  const args = parseArgs(ent.argsString);
  const a0 = args[0];
  return !!(a0 && a0[0] === "'" && a0.length === 24);
}

// ------------------------------------------------------------
// signature map: guid -> { cls, name, sig }
// sig = stable string of direct attrs + pset values (ref-free)
// ------------------------------------------------------------
export function buildSignatures(ifcText) {
  const model = parseIfc(ifcText);
  const { entities, allRels } = model;

  // element id -> ["Pset:::Prop=value", ...] gathered from the rels
  const propLines = new Map();
  for (const relId of allRels) {
    const rel = entities.get(relId);
    if (!rel) continue;
    const args = parseArgs(rel.argsString);
    if (args.length < 6) continue;
    const relatedIds = args[4]
      .replace(/[()]/g, "")
      .split(",")
      .map((s) => parseInt(s.replace(/[^0-9]/g, "")))
      .filter((n) => !isNaN(n));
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
    const lines = [];
    for (const ps of psets) {
      const psArgs = parseArgs(ps.argsString);
      const psName = psArgs[2] ? psArgs[2].replace(/^'|'$/g, "") : "";
      const props = getPropertiesFromPset(ps, psName, entities);
      for (const [k, v] of Object.entries(props)) lines.push(`${k}=${v}`);
    }
    if (!lines.length) continue;
    for (const rid of relatedIds) {
      if (!propLines.has(rid)) propLines.set(rid, []);
      propLines.get(rid).push(...lines);
    }
  }

  const out = new Map(); // guid -> { cls, name, sig, lines }
  for (const [id, ent] of entities) {
    if (!isComparable(ent)) continue;
    const direct = getDirectAttributes(ent);
    const guid = direct["Attributes:::GlobalId"];
    if (!guid) continue;
    const name = direct["Attributes:::Name"] || "";
    const lines = [];
    for (const [k, v] of Object.entries(direct)) {
      if (k === "Attributes:::GlobalId") continue;
      lines.push(`${k}=${v}`);
    }
    lines.push(...(propLines.get(id) || []));
    lines.sort();
    out.set(guid, { cls: ent.type, name, sig: lines.join("\u001E"), lines });
  }
  return out;
}

// ------------------------------------------------------------
// compare two signature maps
// changes per modified element: [{ path, a, b }], capped
// ------------------------------------------------------------
export const DIFF_CHANGE_CAP = 25;

export function compareSignatures(sigA, sigB) {
  const added = [];
  const removed = [];
  const modified = [];
  let unchanged = 0;

  for (const [guid, b] of sigB) {
    const a = sigA.get(guid);
    if (!a) {
      added.push({ guid, cls: b.cls, name: b.name });
      continue;
    }
    if (a.sig === b.sig) {
      unchanged++;
      continue;
    }
    // line-level delta: "path=value" strings; capped for sanity
    const mapOf = (lines) => {
      const m = new Map();
      for (const l of lines) {
        const i = l.indexOf("=");
        m.set(l.slice(0, i), l.slice(i + 1));
      }
      return m;
    };
    const ma = mapOf(a.lines);
    const mb = mapOf(b.lines);
    const changes = [];
    const paths = new Set([...ma.keys(), ...mb.keys()]);
    for (const p of paths) {
      const va = ma.has(p) ? ma.get(p) : null;
      const vb = mb.has(p) ? mb.get(p) : null;
      if (va !== vb) {
        changes.push({ path: p, a: va, b: vb });
        if (changes.length >= DIFF_CHANGE_CAP) break;
      }
    }
    modified.push({
      guid,
      cls: b.cls,
      name: b.name || a.name,
      changes,
      truncated: changes.length >= DIFF_CHANGE_CAP,
    });
  }

  for (const [guid, a] of sigA) {
    if (!sigB.has(guid)) removed.push({ guid, cls: a.cls, name: a.name });
  }

  const byCls = (arr) => {
    const m = {};
    for (const e of arr) m[e.cls] = (m[e.cls] || 0) + 1;
    return m;
  };

  return {
    added,
    removed,
    modified,
    counts: {
      added: added.length,
      removed: removed.length,
      modified: modified.length,
      unchanged,
    },
    byClass: {
      added: byCls(added),
      removed: byCls(removed),
      modified: byCls(modified),
    },
  };
}

// ------------------------------------------------------------
// full pipeline for two File objects (memory-conscious: one
// parsed model at a time, only signatures retained)
// ------------------------------------------------------------
export async function diffModelFiles(fileA, fileB, { onProgress } = {}) {
  onProgress?.(`Parsing A: ${fileA.name}`);
  const sigA = buildSignatures(await fileA.text());
  onProgress?.(`Parsing B: ${fileB.name}`);
  const sigB = buildSignatures(await fileB.text());
  onProgress?.("Comparing…");
  const report = compareSignatures(sigA, sigB);
  report.a = { fileName: fileA.name, elements: sigA.size };
  report.b = { fileName: fileB.name, elements: sigB.size };
  onProgress?.("");
  return report;
}

// ============================================================
// Phase 3b — diff UI + viewer visualization
// ------------------------------------------------------------
// Dialog: pick model A and B (any-vs-any) from the loaded models,
// run the engine on their File objects, render the report, and
// paint the scene: BOTH models ghosted (transparent), modified
// yellow (A and B versions), removed red (A only), added green
// (B only). Painting uses model.highlight(ids, materialDef) —
// the same API the classifier uses — and clears via
// resetHighlight. Talks to main.js through window.__cooModels.
// ============================================================

// Materials come from the viewer bridge: the highlight API needs a real
// THREE.Color, so hex literals here would render OPAQUE (no ghosting).
const ghostMat = () =>
  window.__cooModels?.ghostMaterial?.(0.05) || {
    color: "#ffffff", opacity: 0.05, transparent: true,
    renderedFaces: 1, depthTest: true, depthWrite: false,
  };
const solidMat = (hex) =>
  window.__cooModels?.material?.({
    color: hex, opacity: 1, transparent: false,
    renderedFaces: 1, depthTest: true, depthWrite: true,
  }) || { color: hex, opacity: 1, transparent: false, renderedFaces: 1 };
const COLOR_ADDED = "#16a34a";
const COLOR_REMOVED = "#dc2626";
const COLOR_MODIFIED = "#eab308";

function escH(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

async function allLocalIds(model) {
  const cats = await model.getItemsOfCategories([/^IFC/i]);
  return Object.values(cats || {}).flat();
}

async function guidsToLocal(model, guids) {
  if (!guids.length) return [];
  try {
    if (typeof model.getLocalIdsByGuids === "function") {
      const res = await model.getLocalIdsByGuids(guids);
      return (res || []).filter((v) => v !== null && v !== undefined);
    }
  } catch (err) {
    console.warn("[coo-diff] getLocalIdsByGuids failed", err);
  }
  return [];
}

// tracked painted state for a clean reset
let _painted = null; // { entries: [{model, ids}] }

export async function clearDiffPaint() {
  if (!_painted) return;
  for (const { model, ids } of _painted.entries) {
    try {
      if (typeof model.resetHighlight === "function") await model.resetHighlight(ids);
    } catch (err) { console.warn("[coo-diff] resetHighlight failed", err); }
  }
  _painted = null;
  window.__cooModels?.refresh?.();
}

export async function paintDiff(report, idA, idB) {
  const bridge = window.__cooModels;
  const recA = bridge?.raw?.(idA);
  const recB = bridge?.raw?.(idB);
  if (!recA?.model || !recB?.model) return false;
  await clearDiffPaint();

  const mA = recA.model, mB = recB.model;
  const allA = await allLocalIds(mA);
  const allB = await allLocalIds(mB);

  const modGuids = report.modified.map((e) => e.guid);
  const [remIds, addIds, modA, modB] = await Promise.all([
    guidsToLocal(mA, report.removed.map((e) => e.guid)),
    guidsToLocal(mB, report.added.map((e) => e.guid)),
    guidsToLocal(mA, modGuids),
    guidsToLocal(mB, modGuids),
  ]);

  const H = async (model, ids, mat) => {
    if (!ids.length || typeof model.highlight !== "function") return;
    try { await model.highlight(ids, mat); }
    catch (err) { console.warn("[coo-diff] highlight failed", err); }
  };

  // ghost everything first, then the colored buckets replace on top
  const ghost = ghostMat();
  await H(mA, allA, ghost);
  await H(mB, allB, ghost);
  await H(mA, remIds, solidMat(COLOR_REMOVED));
  await H(mB, addIds, solidMat(COLOR_ADDED));
  await H(mA, modA, solidMat(COLOR_MODIFIED));
  await H(mB, modB, solidMat(COLOR_MODIFIED));

  _painted = { entries: [ { model: mA, ids: allA }, { model: mB, ids: allB } ] };
  bridge.refresh?.();
  return true;
}

// ------------------------------------------------------------
// dialog
// ------------------------------------------------------------
// i18n: window.t (common.js) with the English text as fallback
const tt = (k, fb, v) =>
  typeof window !== "undefined" && typeof window.t === "function"
    ? window.t(k, fb, v)
    : v ? String(fb).replace(/\{(\w+)\}/g, (m, x) => (v[x] != null ? String(v[x]) : m)) : fb;

export function openDiffDialog() {
  const bridge = window.__cooModels;
  const models = bridge?.list?.() || [];
  if (models.length < 2) {
    alert(tt("diffNeedTwo", "Load at least two models (IFC Coordination mode) to compare."));
    return;
  }
  document.getElementById("coo-diff-dialog")?.remove();

  const opts = (sel) =>
    models
      .map(
        (m, i) =>
          `<option value="${escH(m.id)}" ${i === (sel === "a" ? 0 : 1) ? "selected" : ""}>${escH(m.fileName)}${m.tag ? " [" + m.tag + "]" : ""}</option>`,
      )
      .join("");

  const dlg = document.createElement("div");
  dlg.id = "coo-diff-dialog";
  dlg.setAttribute("data-viewer-theme", "");
  dlg.setAttribute("data-viewer-data-theme", "");
  dlg.setAttribute("data-viewer-coordination-theme", "");
  dlg.className = "fixed inset-0 z-[200] flex items-center justify-center bg-slate-900/40";
  dlg.innerHTML = `
    <div class="bg-white rounded-xl shadow-2xl w-[720px] max-w-[95vw] max-h-[88vh] flex flex-col">
      <div class="flex items-center justify-between px-4 py-3 border-b border-slate-100 shrink-0">
        <div class="text-sm font-bold text-slate-700">${escH(tt("diffTitle", "Compare models"))}</div>
        <button data-close class="w-6 h-6 flex items-center justify-center rounded text-slate-400 hover:text-slate-700">&times;</button>
      </div>
      <div class="px-4 py-3 flex items-center gap-2 border-b border-slate-100 shrink-0 text-xs">
        <span class="font-semibold text-slate-500">A</span>
        <select data-a class="flex-1 min-w-0 bg-white border border-slate-300 rounded p-1 text-xs">${opts("a")}</select>
        <span class="text-slate-400">${escH(tt("diffVs", "vs"))}</span>
        <span class="font-semibold text-slate-500">B</span>
        <select data-b class="flex-1 min-w-0 bg-white border border-slate-300 rounded p-1 text-xs">${opts("b")}</select>
        <button data-run class="px-3 py-1.5 rounded bg-blue-600 text-white font-semibold hover:bg-blue-700">${escH(tt("diffCompare", "Compare"))}</button>
      </div>
      <div data-status class="px-4 py-1 text-[11px] text-slate-400 shrink-0"></div>
      <div data-results class="flex-1 min-h-0 overflow-y-auto px-4 py-3 hidden"></div>
      <div class="px-4 py-2 border-t border-slate-100 shrink-0 flex items-center justify-between text-xs">
        <span class="text-slate-400">${escH(tt("diffLegend", "Yellow = changed · Red = removed (only in A) · Green = new (only in B)"))}</span>
        <button data-clear class="px-2 py-1 rounded border border-slate-300 text-slate-600 hover:bg-slate-50" disabled>${escH(tt("diffClear3d", "Clear 3D colors"))}</button>
      </div>
    </div>`;
  document.body.appendChild(dlg);

  const $q = (s) => dlg.querySelector(s);
  const close = () => { dlg.remove(); };
  $q("[data-close]").addEventListener("click", close);
  dlg.addEventListener("click", (e) => { if (e.target === dlg) close(); });
  document.addEventListener("keydown", function esc(e) {
    if (e.key === "Escape") { close(); document.removeEventListener("keydown", esc); }
  });
  $q("[data-clear]").addEventListener("click", async () => {
    await clearDiffPaint();
    $q("[data-clear]").disabled = true;
  });

  let lastReport = null;
  $q("[data-run]").addEventListener("click", async () => {
    const idA = $q("[data-a]").value;
    const idB = $q("[data-b]").value;
    if (idA === idB) { $q("[data-status]").textContent = tt("diffPickTwo", "Pick two different models."); return; }
    const recA = bridge.raw(idA), recB = bridge.raw(idB);
    if (!recA?.file || !recB?.file) {
      $q("[data-status]").textContent = tt("diffNoFile", "File contents unavailable for one of the models (loaded from .frag?).");
      return;
    }
    $q("[data-run]").disabled = true;
    try {
      const report = await diffModelFiles(recA.file, recB.file, {
        onProgress: (t) => { $q("[data-status]").textContent = t; },
      });
      lastReport = report;
      renderResults($q("[data-results]"), report, idA, idB);
      $q("[data-results]").classList.remove("hidden");
      $q("[data-status]").textContent =
        tt("diffCounts", "{a} elements in A, {b} in B.", { a: report.a.elements, b: report.b.elements });
      const ok = await paintDiff(report, idA, idB);
      $q("[data-clear]").disabled = !ok;
    } catch (err) {
      console.error("[coo-diff] compare failed", err);
      $q("[data-status]").textContent = tt("diffFailed", "Compare failed: {msg}", { msg: err?.message || err });
    } finally {
      $q("[data-run]").disabled = false;
    }
  });

  const LIST_CAP = 500;
  function renderResults(host, r, idA, idB) {
    const pill = (label, n, cls) =>
      `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold ${cls}">${label} ${n}</span>`;
    const section = (title, arr, kind, color) => {
      const rows = arr.slice(0, LIST_CAP).map((e, i) => `
        <div class="flex items-center gap-2 px-2 py-1 text-xs border-b border-slate-50 hover:bg-slate-50 cursor-pointer"
          data-kind="${kind}" data-i="${i}">
          <span class="w-2 h-2 rounded-full shrink-0" style="background:${color}"></span>
          <span class="text-[10px] text-slate-400 shrink-0 w-28 truncate">${escH(e.cls)}</span>
          <span class="flex-1 min-w-0 truncate font-medium text-slate-700">${escH(e.name || tt("diffUnnamed", "(unnamed)"))}</span>
          ${kind === "modified" ? `<span class="text-[10px] text-slate-400 shrink-0">${escH(tt("diffNChanges", "{n} change(s)", { n: e.changes.length + (e.truncated ? "+" : "") }))}</span>` : ""}
        </div>
        ${kind === "modified" ? `<div class="hidden pl-8 pr-2 pb-1" data-detail="${i}">${changesTable(e)}</div>` : ""}`);
      return `
      <details class="mb-2" ${arr.length && arr.length < 60 ? "open" : ""}>
        <summary class="text-xs font-bold text-slate-600 cursor-pointer select-none py-1">
          ${escH(title)} (${arr.length}${arr.length > LIST_CAP ? ", " + escH(tt("diffShowing", "showing {n}", { n: LIST_CAP })) : ""})
        </summary>
        <div class="rounded border border-slate-100">${rows.join("") || `<p class="text-slate-400 italic text-xs px-2 py-2">${escH(tt("diffNone", "None."))}</p>`}</div>
      </details>`;
    };
    const changesTable = (e) => `
      <table class="w-full text-[10px] text-slate-600">
        ${e.changes.map((c) => `
          <tr class="border-b border-slate-50">
            <td class="py-0.5 pr-2 font-medium">${escH(String(c.path).replace(":::", " // "))}</td>
            <td class="py-0.5 pr-2 text-red-600 line-through">${escH(c.a ?? "—")}</td>
            <td class="py-0.5 text-emerald-700">${escH(c.b ?? "—")}</td>
          </tr>`).join("")}
        ${e.truncated ? `<tr><td colspan="3" class="text-slate-400 italic py-0.5">${escH(tt("diffMoreChanges", "…more changes not shown"))}</td></tr>` : ""}
      </table>`;

    host.innerHTML = `
      <div class="flex items-center gap-2 mb-3 flex-wrap">
        ${pill(escH(tt("diffAdded", "Added")), r.counts.added, "bg-emerald-100 text-emerald-700")}
        ${pill(escH(tt("diffRemoved", "Removed")), r.counts.removed, "bg-red-100 text-red-700")}
        ${pill(escH(tt("diffModified", "Modified")), r.counts.modified, "bg-amber-100 text-amber-700")}
        ${pill(escH(tt("diffUnchanged", "Unchanged")), r.counts.unchanged, "bg-slate-100 text-slate-500")}
      </div>
      ${section(tt("diffAddedB", "Added (only in B)"), r.added, "added", "#16a34a")}
      ${section(tt("diffRemovedA", "Removed (only in A)"), r.removed, "removed", "#dc2626")}
      ${section(tt("diffModified", "Modified"), r.modified, "modified", "#eab308")}`;

    host.onclick = async (ev) => {
      const row = ev.target.closest("[data-kind]");
      if (!row) return;
      const kind = row.dataset.kind;
      const i = Number(row.dataset.i);
      const entry = r[kind][i];
      if (!entry) return;
      if (kind === "modified") {
        const det = host.querySelector(`[data-detail="${i}"]`);
        det?.classList.toggle("hidden");
      }
      // zoom: removed lives only in A, everything else prefers B
      const modelId = kind === "removed" ? idA : idB;
      const rec = bridge.raw(modelId);
      if (!rec?.model) return;
      const ids = await guidsToLocal(rec.model, [entry.guid]);
      if (ids.length) bridge.focus(modelId, ids);
    };
  }
}

// expose for coo-models' footer button
if (typeof window !== "undefined") {
  window.__cooDiff = { openDiffDialog, paintDiff, clearDiffPaint };
}
