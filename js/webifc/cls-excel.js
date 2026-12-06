// ============================================================
// cls-excel.js — Clash detection: Excel export / import (C5)
import { projectInfoRows, appendContactsSheet } from "./coo-excel-info.js";
export { appendContactsSheet };   // panel needs it for the project-mode dual write
// ------------------------------------------------------------
// Export (styled, ext-excel conventions, needs the style-capable
// SheetJS bundle already loaded by the app):
//   INFO    — project, date, sets overview (pair, tolerance,
//             ranAt, counts, stale note)
//   MATRIX  — models × models lower-triangle grid, open/total
//   CLASHES — one row per clash: pair key, clash key, model /
//             class / GlobalId per side, priority, depth mm,
//             volume, center XYZ, status, comment
//
// Import: reads the CLASHES sheet and applies STATUS + COMMENT
// by (Pair Key, Clash Key) through store.applyImportedStatuses —
// geometry columns are ignored on purpose (the app re-runs are
// the truth; Excel is the review medium).
// ============================================================

import { splitPairKey, pairKeyOf, setCounts, CLS_STATUSES } from "./cls-store.js";
import { sortedPairKey } from "./cls-engine.js";
import { priorityOf } from "./cls-panel.js";

export const CLS_BUILD = 3;

const HDR = "FF1E3A8A"; // header fill (ext dark blue family)
const HDR_FONT = { color: { rgb: "FFFFFFFF" }, bold: true };

function styleHeaderRow(XLSX, ws, cols, r = 0) {
  for (let c = 0; c < cols; c++) {
    const addr = XLSX.utils.encode_cell({ r, c });
    if (!ws[addr]) continue;
    ws[addr].s = { fill: { fgColor: { rgb: HDR } }, font: HDR_FONT };
  }
}

export function buildClashWorkbook(store, XLSX, { projectName = "", cde = null } = {}) {
  const wb = XLSX.utils.book_new();
  const sets = store.listSets();

  // ---------- INFO ----------
  const pairHeader = ["Pair", "Tolerance (mm)", "Engine", "Class-pair skips", "Last run", "Total", "New", "Active", "Accepted", "Resolved"];
  const info = [
    ["liteAECO — Clash Detection Export"],
    // Project mode: row 2 is the sniffable identifier (same contract as
    // "Org Chart Data"), followed by the federation identity. The hub and
    // any later session can tell WHAT this report is and WHICH exact
    // model versions produced it, independent of the file name.
    ...(cde ? [["Clash Report"], ["Federation:", cde.federationName || "", cde.federationId || ""]] : []),
    ...projectInfoRows(),
    [],
    pairHeader,
  ];
  // header row index depends on projectInfoRows() length (client / number
  // rows are optional): compute it, never hardcode it
  const pairHeaderRow = info.length - 1;
  for (const s of sets) {
    const { a, b } = splitPairKey(s.pairKey);
    const c = setCounts(s);
    info.push([
      a + "  ×  " + b,
      Math.round((s.tolerance || 0) * 1000),
      "v" + (s.engine || 1),
      s.skipPairs ? "yes" : "no",
      s.ranAt ? new Date(s.ranAt).toISOString() : "",
      c.total, c.New, c.Active, c.Accepted, c.Resolved,
    ]);
  }

  // MODELS: the file IDENTITY each result was produced from. Size and the
  // file date are what tells a reviewer (or a later session) whether the
  // model has been updated since the run — the same fingerprint the app
  // uses to flag a pair as stale.
  const seen = new Map();
  for (const s of sets) {
    for (const fp of [s.modelA, s.modelB]) {
      if (!fp?.fileName || seen.has(fp.fileName)) continue;
      seen.set(fp.fileName, { fp, ranAt: s.ranAt });
    }
  }
  info.push([], ["Models used in these results"]);
  info.push(["File name", "Size (bytes)", "File date", "Tested on"]);
  const modelHeaderRow = info.length - 1;
  for (const [name, { fp, ranAt }] of seen) {
    info.push([
      name,
      fp.size ?? "",
      fp.lastModified ? new Date(fp.lastModified).toISOString() : "",
      ranAt ? new Date(ranAt).toISOString() : "",
    ]);
  }

  // Project mode: content fingerprints of the models this report was
  // built on (the id the whole CDE uses). A later scan compares these
  // against the current versions -> "built on older models".
  let fpHeaderRow = -1;
  if (cde && Array.isArray(cde.fingerprints) && cde.fingerprints.length) {
    info.push([], ["Model fingerprints (report built on)"]);
    info.push(["Path", "Tag", "Fingerprint"]);
    fpHeaderRow = info.length - 1;
    for (const f of cde.fingerprints) info.push([f.path || "", f.tag || "", f.fp || ""]);
  }

  const wsInfo = XLSX.utils.aoa_to_sheet(info);
  wsInfo["!cols"] = [{ wch: 70 }, { wch: 14 }, { wch: 8 }, { wch: 16 }, { wch: 22 }, { wch: 8 }, { wch: 8 }, { wch: 8 }, { wch: 10 }, { wch: 10 }];
  styleHeaderRow(XLSX, wsInfo, pairHeader.length, pairHeaderRow);
  styleHeaderRow(XLSX, wsInfo, 4, modelHeaderRow);
  if (fpHeaderRow >= 0) styleHeaderRow(XLSX, wsInfo, 3, fpHeaderRow);
  XLSX.utils.book_append_sheet(wb, wsInfo, "INFO");

  // ---------- MATRIX (lower triangle, open/total) ----------
  const names = [...new Set(sets.flatMap((s) => {
    const { a, b } = splitPairKey(s.pairKey);
    return [a, b];
  }))].sort();
  const matrix = [["", ...names]];
  for (let i = 0; i < names.length; i++) {
    const row = [names[i]];
    for (let j = 0; j < names.length; j++) {
      if (j >= i) { row.push(""); continue; }
      const set = sets.find((s) => {
        const { a, b } = splitPairKey(s.pairKey);
        return (a === names[i] && b === names[j]) || (a === names[j] && b === names[i]);
      });
      row.push(set ? (() => { const c = setCounts(set); return `${c.open}/${c.total}`; })() : "");
    }
    matrix.push(row);
  }
  const wsMx = XLSX.utils.aoa_to_sheet(matrix);
  wsMx["!cols"] = [{ wch: 45 }, ...names.map(() => ({ wch: 14 }))];
  styleHeaderRow(XLSX, wsMx, names.length + 1, 0);
  XLSX.utils.book_append_sheet(wb, wsMx, "MATRIX");

  // ---------- CLASHES ----------
  const header = [
    "ID", "Status", "Comment",
    "Model A", "Class A", "Name A", "Type A", "Level A", "GlobalId A",
    "Model B", "Class B", "Name B", "Type B", "Level B", "GlobalId B",
    "Priority", "Depth (mm)", "Volume (m3)",
    "Center X", "Center Y", "Center Z",
    "Method",
    "Pair Key", "Clash Key", // technical, kept for exact re-import; last so reviewers see people-facing columns first
  ];
  const rows = [header];
  for (const s of sets) {
    const { a, b } = splitPairKey(s.pairKey);
    for (const c of s.clashes.values()) {
      rows.push([
        c.num || "", c.status || "New", c.comment || "",
        a, c.a.cls || "", c.a.name || "", c.a.type || "", c.a.storey || "", c.a.guid || "",
        b, c.b.cls || "", c.b.name || "", c.b.type || "", c.b.storey || "", c.b.guid || "",
        priorityOf(c.depth),
        Math.round((c.depth || 0) * 1000),
        Number((c.volume || 0).toFixed(4)),
        Number((c.center?.[0] ?? 0).toFixed(3)),
        Number((c.center?.[1] ?? 0).toFixed(3)),
        Number((c.center?.[2] ?? 0).toFixed(3)),
        c.method === "tri" ? "geometry" : "box only",
        s.pairKey, c.key,
      ]);
    }
  }
  const wsCl = XLSX.utils.aoa_to_sheet(rows);
  wsCl["!cols"] = [
    { wch: 7 }, { wch: 10 }, { wch: 40 },
    { wch: 30 }, { wch: 16 }, { wch: 26 }, { wch: 20 }, { wch: 12 }, { wch: 24 },
    { wch: 30 }, { wch: 16 }, { wch: 26 }, { wch: 20 }, { wch: 12 }, { wch: 24 },
    { wch: 9 }, { wch: 11 }, { wch: 11 },
    { wch: 10 }, { wch: 10 }, { wch: 10 },
    { wch: 10 },
    { wch: 55 }, { wch: 48 },
  ];
  // Status column: data validation dropdown so reviewers pick valid values
  if (rows.length > 1) {
    wsCl["!dataValidation"] = [{
      sqref: "B2:B" + rows.length,
      type: "list", allowBlank: true, formula1: '"' + CLS_STATUSES.join(",") + '"',
    }];
  }
  wsCl["!autofilter"] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: Math.max(0, rows.length - 1), c: header.length - 1 } }) };
  wsCl["!freeze"] = { xSplit: 3, ySplit: 1 };
  styleHeaderRow(XLSX, wsCl, header.length, 0);
  XLSX.utils.book_append_sheet(wb, wsCl, "CLASHES");

  return wb;
}

export function exportClashWorkbook(store, XLSX, opts = {}) {
  const wb = buildClashWorkbook(store, XLSX, opts);
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}`;
  const name = `${stamp}_${opts.projectName ? opts.projectName + "_" : ""}clash-report.xlsx`;
  appendContactsSheet(wb, XLSX);
  XLSX.writeFile(wb, name, { compression: true });
  return name;
}

// ------------------------------------------------------------
// import: CLASHES sheet -> [{pairKey, clashKey, status, comment}]
// ------------------------------------------------------------
// CSV fallback for low-memory machines: same columns as the CLASHES
// sheet, written as text (no cell objects), UTF-8 BOM for umlauts.
export function exportClashCsv(store) {
  const header = [
    "ID", "Status", "Comment",
    "Model A", "Class A", "Name A", "Type A", "Level A", "GlobalId A",
    "Model B", "Class B", "Name B", "Type B", "Level B", "GlobalId B",
    "Priority", "Depth (mm)", "Volume (m3)", "Center X", "Center Y", "Center Z", "Method",
    "Pair Key", "Clash Key",
  ];
  const escCsv = (v) => {
    const t = v == null ? "" : String(v);
    return /[",\n\r]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t;
  };
  const parts = [header.map(escCsv).join(",")];
  let rows = 0;
  for (const s of store.listSets()) {
    const { a, b } = splitPairKey(s.pairKey);
    for (const c of s.clashes.values()) {
      parts.push([
        c.num || "", c.status || "New", c.comment || "",
        a, c.a.cls || "", c.a.name || "", c.a.type || "", c.a.storey || "", c.a.guid || "",
        b, c.b.cls || "", c.b.name || "", c.b.type || "", c.b.storey || "", c.b.guid || "",
        priorityOf(c.depth), Math.round((c.depth || 0) * 1000), Number((c.volume || 0).toFixed(4)),
        Number((c.center?.[0] ?? 0).toFixed(3)), Number((c.center?.[1] ?? 0).toFixed(3)), Number((c.center?.[2] ?? 0).toFixed(3)),
        c.method === "tri" ? "geometry" : "box only",
        s.pairKey, c.key,
      ].map(escCsv).join(","));
      rows++;
    }
  }
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, "0");
  const fname = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}_clash-report.csv`;
  const blob = new Blob(["\uFEFF" + parts.join("\r\n")], { type: "text/csv;charset=utf-8" });
  const aEl = document.createElement("a");
  aEl.href = URL.createObjectURL(blob);
  aEl.download = fname;
  document.body.appendChild(aEl);
  aEl.click();
  setTimeout(() => { URL.revokeObjectURL(aEl.href); aEl.remove(); }, 0);
  return { fname, rows };
}

export async function importClashWorkbook(store, XLSX, file) {
  const wb = XLSX.read(await file.arrayBuffer(), { type: "array" });
  const ws = wb.Sheets["CLASHES"];
  if (!ws) throw new Error('Sheet "CLASHES" not found in the file.');
  const aoa = XLSX.utils.sheet_to_json(ws, { header: 1, defval: "" });
  if (!aoa.length) return { applied: 0, unknown: 0, unchanged: 0, invalidStatus: 0 };

  const head = aoa[0].map((h) => String(h).trim().toLowerCase());
  const col = (label) => head.indexOf(label.toLowerCase());
  const iPair = col("Pair Key");
  const iKey = col("Clash Key");
  const iStatus = col("Status");
  const iComment = col("Comment");
  const iMA = col("Model A"), iMB = col("Model B");
  const iGA = col("GlobalId A"), iGB = col("GlobalId B");
  const canExact = iPair >= 0 && iKey >= 0;
  const canByGuid = iMA >= 0 && iMB >= 0 && iGA >= 0 && iGB >= 0;
  if (!canExact && !canByGuid)
    throw new Error("CLASHES sheet needs either Pair Key + Clash Key, or Model A/B + GlobalId A/B columns.");
  if (iStatus < 0 && iComment < 0)
    throw new Error("CLASHES sheet has neither a Status nor a Comment column: nothing to import.");

  // status matched case-insensitively ("accepted" -> "Accepted"); anything
  // else is reported, not silently dropped
  const statusByLower = new Map(CLS_STATUSES.map((s) => [s.toLowerCase(), s]));
  const rows = [];
  let invalidStatus = 0;
  for (let r = 1; r < aoa.length; r++) {
    const line = aoa[r];
    // exact keys first (technical columns), GUID fallback second: a sheet
    // edited or re-typed in Excel may have lost the separator control
    // character inside Pair Key / Clash Key
    let pairKey = canExact ? String(line[iPair] || "").trim() : "";
    let clashKey = canExact ? String(line[iKey] || "").trim() : "";
    if ((!pairKey || !clashKey || !store.getSet(pairKey)?.clashes?.has(clashKey)) && canByGuid) {
      const ma = String(line[iMA] || "").trim(), mb = String(line[iMB] || "").trim();
      const ga = String(line[iGA] || "").trim(), gb = String(line[iGB] || "").trim();
      if (ma && mb && ga && gb) {
        pairKey = pairKeyOf(ma, mb);
        clashKey = sortedPairKey(ga, gb);
      }
    }
    if (!pairKey || !clashKey) continue;
    let status;
    if (iStatus >= 0) {
      const raw = String(line[iStatus] || "").trim();
      if (raw) {
        status = statusByLower.get(raw.toLowerCase());
        if (!status) invalidStatus++;
      }
    }
    rows.push({
      pairKey,
      clashKey,
      status,
      comment: iComment >= 0 ? String(line[iComment] || "") : undefined,
    });
  }
  const res = store.applyImportedStatuses(rows);
  return { ...res, invalidStatus };
}
