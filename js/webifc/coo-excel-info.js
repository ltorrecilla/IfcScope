// ============================================================
// coo-excel-info.js — shared INFO + CONTACTS sheets for EVERY
// Excel export leaving the app (overlay, clash report, boards).
//
// appendInfoAndContacts(wb, XLSX): appends
//   INFO:     project name/client/number, export date, model table
//             (file name, discipline, size, schema)
//   CONTACTS: RASCI-app compatible 31 columns (CONTACT_HEADERS) so
//             the file re-imports into the Responsibility Matrix app
//             losslessly (rawData preserved, Status honoured).
// ============================================================

import { CONTACT_HEADERS, PROJECT_INFO_LABELS } from "./coo-project.js";

export const COO_BUILD = 4;

function fmtSize(bytes) {
  const n = Number(bytes);
  if (!isFinite(n) || n <= 0) return "";
  if (n < 1024 * 1024) return (n / 1024).toFixed(0) + " KB";
  return (n / (1024 * 1024)).toFixed(1) + " MB";
}

// AoA block for embedding at the TOP of an exporter's existing INFO
// sheet: project identity + the loaded model table with disciplines
export function projectInfoRows() {
  const proj = window.__cooProject;
  const info = proj?.getInfo?.() || {};
  if (proj?.ensureGuid && (info.number || info.title || info.client || info.address || info.type)) {
    info.guid = proj.ensureGuid() || info.guid;
  }
  const models = window.__cooModels?.list?.() || [];
  const d = (v) => (v && String(v).trim() ? String(v).trim() : "-");
  // shared block: identical labels and order in every liteAECO app
  const rows = [
    ["--- PROJECT ---", ""],
    [PROJECT_INFO_LABELS.number, d(info.number)],
    [PROJECT_INFO_LABELS.title, d(info.title)],
    [PROJECT_INFO_LABELS.client, d(info.client)],
    [PROJECT_INFO_LABELS.address, d(info.address)],
    [PROJECT_INFO_LABELS.type, d(info.type)],
    [PROJECT_INFO_LABELS.guid, d(info.guid)],
    ["", ""],
  ];
  const meId = proj?.getMeId?.() || "";
  const me = meId ? (proj?.listContacts?.() || []).find((c) => c.id === meId) : null;
  rows.push(["Exported by:", me ? me.name + (me.mail ? " <" + me.mail + ">" : "") : "-"]);
  rows.push(["Export date:", new Date().toISOString().replace("T", " ").slice(0, 16)]);
  rows.push(["", ""]);
  for (const r of proj?.expectedModelRows?.() || []) rows.push(r);
  rows.push(["Models in project", ""]);
  rows.push(["File name", "Discipline | Size | Schema"]);
  for (const m of models) {
    rows.push([
      m.fileName || "",
      [String(m.tag || "-").toUpperCase(), fmtSize(m.size) || "-", m.schema || "-"].join(" | "),
    ]);
  }
  if (!models.length) rows.push(["(no models loaded)", ""]);
  rows.push(["", ""]);
  return rows;
}

// CONTACTS sheet: RASCI-app compatible (header-label import on their side)
export function appendContactsSheet(wb, XLSX) {
  if (!wb || !XLSX || wb.Sheets["CONTACTS"]) return wb;
  const proj = window.__cooProject;
  const contacts = proj?.listContacts?.({ includeArchived: true }) || [];
  const toRow = proj?.contactToRow
    ? (c) => proj.contactToRow(c)
    : (c) => {
        const row = new Array(CONTACT_HEADERS.length).fill("-");
        row[0] = c.id || "-"; row[3] = c.name || "-"; row[4] = c.company || "-";
        row[6] = c.role || "-"; row[7] = (c.disciplines || c.teams || []).join(", ") || "-"; row[8] = c.mail || "-";
        row[28] = "No"; row[30] = "Active";
        return row;
      };
  const cRows = [CONTACT_HEADERS.slice()];
  for (const c of contacts) cRows.push(toRow(c));
  const wsC = XLSX.utils.aoa_to_sheet(cRows);
  wsC["!cols"] = CONTACT_HEADERS.map((h, i) => {
    if (i === 0) return { wch: 38 };
    if (i === 3) return { wch: 24 };
    if (i === 8 || i === 12) return { wch: 28 };
    if (i === 4 || i === 6 || i === 7) return { wch: 22 };
    return { wch: Math.max(10, h.length + 2) };
  });
  XLSX.utils.book_append_sheet(wb, wsC, "CONTACTS");
  return wb;
}
