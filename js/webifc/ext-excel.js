// ============================================================
// ext-excel.js, external data overlay: Excel I/O
// ============================================================
// The Excel file is the source of truth; this module moves
// state between ExtStore and .xlsx via SheetJS (window.XLSX).
//
// Export layout:
//   Sheet "Data"        flat table: Key | Name | model cols | attrs
//   Sheet "_ext_schema" hidden; A1 = JSON { state, columnMap }
//     columnMap: header -> { kind:'key'|'name'|'model'|'attr', id }
//
// Import paths:
//   A) Our own export (has _ext_schema): FULL RESTORE.
//      store.fromJSON(state) + value merge from Data sheet.
//      Clears undo history (documented in the confirm).
//   B) Foreign Excel (no schema sheet): mapping dialog, pick
//      key column, target discipline/group, columns to import.
//      Creates attributes + merges values by key. Undoable
//      (one step per created attribute + one merge step).
//
// Lives alongside the others under js/ext/.
// ============================================================

// build handshake, bootstrap warns if module versions diverge
// v12: scoped dark interface styling and theme-safe menus.
// v13: files renamed with hyphens (ext-*.js), no behaviour change.
export const EXT_BUILD = 13;

import { rowKey, parseRowKey } from "./ext-store.js";
import { projectInfoRows, appendContactsSheet } from "./coo-excel-info.js";
import { normalizeKey } from "./ext-match.js";

const SCHEMA_SHEET = "_ext_schema";

// Excel refuses cells longer than 32767 characters. Data values are
// clamped with a visible marker; the count is surfaced after export so
// truncation is never silent (CSV export keeps full values).
const CELL_MAX = 32000;
let _truncatedCells = 0;
function clampCellValue(v) {
  if (typeof v !== "string" || v.length <= CELL_MAX) return v;
  _truncatedCells++;
  return v.slice(0, CELL_MAX) + " [TRUNCATED]";
}
const DATA_SHEET = "Data";

// ------------------------------------------------------------
// export
// ------------------------------------------------------------
// modelValues: panel's session cache so read-only model columns
// land in the file too.
// Styled workbook export, same conventions as qcp-audit.downloadXlsx:
// INFO sheet with model + overlay metadata and the full data structure,
// then one sheet per IFC class with a THREE-ROW colored header:
//   row 1 (dark)  = Discipline (or "Match Key" / pset for model columns)
//   row 2 (mid)   = Group (or the pset/property context)
//   row 3 (light) = Attribute / property name
// Alternating blue tones per block, like the qcp table export. Together
// with the INFO structure table this makes the file self-describing -
// import can rebuild disciplines/groups even without the hidden schema.
const HDR_DARK = ["FF1E3A8A", "FF0369A1"];
const HDR_MID = ["FF2563EB", "FF0284C7"];
const HDR_LIGHT = ["FF3B82F6", "FF0EA5E9"];
export const EXPORT_TITLE = "liteAECO Audit - External Data Export";

function paintCell(XLSX, ws, r, c, text, rgb) {
  const addr = XLSX.utils.encode_cell({ r, c });
  if (!ws[addr]) ws[addr] = { t: "s", v: text ?? "" };
  ws[addr].s = {
    fill: { fgColor: { rgb } },
    font: { color: { rgb: "FFFFFFFF" }, bold: true },
  };
}

// ------------------------------------------------------------
// Formula templates. Formulas cannot be re-exported verbatim because
// the export reorders rows and columns, so cell addresses would drift.
// Same-row formulas are translated into tokens at import:
//   column letters -> {k} (match key), {m:<colId>} (model), {a:<attrId>}
//   the source row -> {r}
// and rendered back to real addresses per data row at export.
// Cross-row references, ranges and sheet-qualified refs are unsafe
// under reordering: those columns keep the amber flag, values only.
// ------------------------------------------------------------
const CELL_REF_RX = /(\$?)([A-Z]{1,3})(\$?)(\d+)/g;

function colLetterToIndex(letters) {
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

export function tokenizeFormula(f, srcExcelRow, letterToToken) {
  if (!f) return null;
  if (/[A-Za-z0-9_\]']!/.test(f)) return null; // sheet-qualified ref
  let ok = true;
  const out = String(f).replace(CELL_REF_RX, (m, cAbs, col, rAbs, row) => {
    const tok = letterToToken(colLetterToIndex(col));
    if (!tok) { ok = false; return m; }
    const rowNum = Number(row);
    if (rAbs === "$") return "{" + tok + "}$" + rowNum; // absolute row: literal
    if (rowNum !== srcExcelRow) { ok = false; return m; } // cross-row: unsafe
    return "{" + tok + "}{r}";
  });
  return ok ? out : null;
}

export function renderFormula(tpl, excelRow, tokenToLetter) {
  let ok = true;
  let out = String(tpl).replace(/\{(k|m:[^}]*|a:[^}]*)\}/g, (m, tok) => {
    const L = tokenToLetter(tok);
    if (!L) { ok = false; return m; }
    return L;
  });
  if (!ok) return null;
  return out.replace(/\{r\}/g, String(excelRow));
}

// amber header cell marking a column that held formulas in the imported
// file - dark text on light fill, unlike the white-on-blue header tones
function paintFormulaCell(XLSX, ws, r, c, text) {
  const addr = XLSX.utils.encode_cell({ r, c });
  if (!ws[addr]) ws[addr] = { t: "s", v: text ?? "" };
  ws[addr].s = {
    fill: { fgColor: { rgb: "FFFDE68A" } },
    font: { color: { rgb: "FF78350F" }, bold: true },
  };
}

// rowStatus(cls, storageKey) -> "in model" | "not in model" | "model not
// loaded" | "" (M3.3): a read-only system column, ignored on every import.
export const STATUS_HEADER = "Model status";
// Derived data (attributes flagged system, e.g. Model relationships) lives
// in its own project file: it never goes into the External Data workbook,
// neither the sheets nor the hidden schema. Rows left with only derived
// values are dropped; a list or data discipline that only held derived data
// is dropped too. Returns the SAME object when there is nothing to strip.
export function withoutSystemData(state) {
  const sys = new Set((state.attributes || []).filter((a) => a && a.system).map((a) => a.id));
  if (!sys.size) return state;
  const out = JSON.parse(JSON.stringify(state));
  out.attributes = out.attributes.filter((a) => !sys.has(a.id));
  for (const [cls, list] of Object.entries(out.lists || {})) {
    let lost = 0;
    for (const [sk, row] of Object.entries(list.rows || {})) {
      const vals = row.values || {};
      let hadSys = false;
      for (const id of Object.keys(vals)) if (sys.has(id)) { hadSys = true; delete vals[id]; }
      if (hadSys && !Object.values(vals).some((v) => v !== "" && v != null)) { delete list.rows[sk]; lost++; }
    }
    if (lost && !Object.keys(list.rows || {}).length) delete out.lists[cls];
  }
  const usedD = new Set(out.attributes.map((a) => a.disciplineId));
  const usedG = new Set(out.attributes.map((a) => a.groupId));
  const sysD = new Set(state.attributes.filter((a) => sys.has(a.id)).map((a) => a.disciplineId));
  const sysG = new Set(state.attributes.filter((a) => sys.has(a.id)).map((a) => a.groupId));
  out.disciplines = (out.disciplines || []).filter((d) => usedD.has(d.id) || !sysD.has(d.id));
  out.groups = (out.groups || []).filter((g) => usedG.has(g.id) || !sysG.has(g.id));
  if (out.activeClass && !out.lists[out.activeClass]) out.activeClass = Object.keys(out.lists)[0] || out.activeClass;
  return out;
}

export function buildWorkbook(store, XLSX, opts = {}) {
  const real = store.state;
  const view = withoutSystemData(real);
  if (view === real) return buildWorkbookRaw(store, XLSX, opts);
  // synchronous build on a stripped view; the live state is restored at once
  store.state = view;
  try { return buildWorkbookRaw(store, XLSX, opts); }
  finally { store.state = real; }
}

function buildWorkbookRaw(store, XLSX, { modelValues = null, info = null, cde = null, rowStatus = null } = {}) {
  const st = store.state;
  _truncatedCells = 0;
  const wb = XLSX.utils.book_new();

  const today = new Date();
  const p2 = (n) => String(n).padStart(2, "0");
  const formattedDate = `${today.getFullYear()}.${p2(today.getMonth() + 1)}.${p2(today.getDate())} - ${p2(today.getHours())}:${p2(today.getMinutes())}`;

  // ---- INFO sheet (same block layout as the qcp table export) ----
  const meta = info?.meta || {};
  const infoData = [
    [EXPORT_TITLE, ""],
    ["www.ltorrecilla.com", ""],
    ["Luis Torrecilla (Switzerland)", ""],
    ["", ""],
    // project identity + model/discipline table (shared across ALL exports)
    ...projectInfoRows(),
    ["Property", "Value"],
    ["Model Name", info?.fileName || st.modelKey || ""],
    ...((st.models || []).length > 1
      ? [[
          "Model Scope",
          Array.isArray(st.modelScope) && st.modelScope.length
            ? st.modelScope.join(", ")
            : "All models",
        ]]
      : []),
    ["Current Date", formattedDate],
    ["File Size", info?.fileSize || ""],
    ["IFC Schema", meta.schema || ""],
    ["IFC Timestamp", meta.timestamp || ""],
    ["IFC Application", meta.application || ""],
    // Project mode: the model's content fingerprint - the id the whole CDE
    // uses. Ext data is MODEL-scoped: any federation containing this exact
    // version can trust the rows; a changed fingerprint means re-check.
    ...(cde ? [["Model Path", cde.modelPath || ""], ["Model Fingerprint", cde.fingerprint || ""]] : []),
    ["IFC Person", meta.person || ""],
    ["", ""],
    ["External Data", ""],
  ];
  const extHeaderRow = infoData.length - 1;
  for (const [cls, list] of Object.entries(st.lists || {})) {
    infoData.push([
      "Class " + cls,
      Object.keys(list.rows).length + " rows - key " + (list.keyAttribute || "-").replace(":::", "//"),
    ]);
  }
  infoData.push(["", ""]);
  // v6: Linked Models block - one row per model in the registry, so a
  // file re-imported elsewhere reports which models it was built against.
  const linkedHeaderRow = infoData.length;
  infoData.push(["Linked Models", "Details"]);
  const fmtSize = (n) =>
    n == null ? "-" : n > 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.round(n / 1024) + " KB";
  const fmtDate = (t) => (t ? new Date(t).toLocaleString() : "-");
  for (const mdl of st.models || []) {
    infoData.push([
      mdl.fileName || mdl.id,
      `size ${fmtSize(mdl.size)} | schema ${mdl.schema || "-"} | linked ${fmtDate(mdl.linkedAt)}`,
    ]);
  }
  if (!(st.models || []).length) infoData.push(["(none)", ""]);
  infoData.push(["", ""]);
  // Data Structure table: one row per group, listing every attribute.
  // v5: INFO lists the global disciplines and groups; the full attribute
  // structure lives on its own "Attributes" tab (machine-readable).
  const structHeaderRow = infoData.length;
  infoData.push(["Disciplines", "Groups"]);
  const maxLen = Math.max(st.disciplines.length, st.groups.length);
  for (let i = 0; i < maxLen; i++) {
    infoData.push([st.disciplines[i]?.name || "", st.groups[i]?.name || ""]);
  }
  const wsInfo = XLSX.utils.aoa_to_sheet(infoData);
  wsInfo["!cols"] = [{ wch: 35 }, { wch: 35 }, { wch: 70 }];
  paintCell(XLSX, wsInfo, 4, 0, "Property", HDR_DARK[0]);
  paintCell(XLSX, wsInfo, 4, 1, "Value", HDR_DARK[0]);
  paintCell(XLSX, wsInfo, extHeaderRow, 0, "External Data", HDR_DARK[0]);
  paintCell(XLSX, wsInfo, extHeaderRow, 1, "", HDR_DARK[0]);
  paintCell(XLSX, wsInfo, linkedHeaderRow, 0, "Linked Models", HDR_DARK[0]);
  paintCell(XLSX, wsInfo, linkedHeaderRow, 1, "Details", HDR_DARK[0]);
  paintCell(XLSX, wsInfo, structHeaderRow, 0, "Disciplines", HDR_DARK[0]);
  paintCell(XLSX, wsInfo, structHeaderRow, 1, "Groups", HDR_DARK[0]);
  XLSX.utils.book_append_sheet(wb, wsInfo, "INFO");

  // ---- "Attributes" tab: one row per attribute with its full linkage ----
  const attrAoa = [["Attribute", "IFC Class", "Discipline", "Group", "Formula"]];
  for (const { attr, discipline, group } of store.listAttributes()) {
    attrAoa.push([
      attr.name, attr.ifcClass, discipline?.name || "", group?.name || "",
      attr.formula || (attr.hasFormula ? "yes" : ""),
    ]);
  }
  const wsAttrs = XLSX.utils.aoa_to_sheet(attrAoa);
  wsAttrs["!cols"] = [{ wch: 30 }, { wch: 18 }, { wch: 25 }, { wch: 25 }, { wch: 10 }];
  for (let c = 0; c < 5; c++) paintCell(XLSX, wsAttrs, 0, c, attrAoa[0][c], HDR_DARK[0]);
  XLSX.utils.book_append_sheet(wb, wsAttrs, "Attributes");

  // ---- one sheet per class, positional column maps for re-import ----
  // v4: attribute columns are PER CLASS, each sheet carries only the
  // attributes that belong to its IFC class.
  const columnMaps = {};
  const usedSheetNames = new Set(["INFO", "Attributes", SCHEMA_SHEET]);
  for (const [cls, list] of Object.entries(st.lists || {})) {
    const sheetName = sanitizeSheetName(cls || "DATA", usedSheetNames);
    usedSheetNames.add(sheetName);

    // columns: [{kind, id, ctx, name}], ctx paints row 1, name row 2
    // three header rows: r1 discipline / origin, r2 group / pset, r3 name
    const keyPath = list.keyAttribute || "Key";
    const kSep = keyPath.indexOf(":::");
    const columns = [{
      kind: "key", id: null,
      r1: "Match Key",
      r2: kSep === -1 ? "" : keyPath.slice(0, kSep),
      r3: kSep === -1 ? keyPath : keyPath.slice(kSep + 3),
    }];
    // v6: with several linked models the sheet needs the model per row to
    // rebuild composite identity on import; single-model files stay clean
    const multiModel = (st.models || []).length > 1;
    if (multiModel) {
      columns.push({ kind: "modelid", id: null, r1: "IFC Model", r2: "", r3: "Model" });
    }
    if (typeof rowStatus === "function") {
      columns.push({ kind: "status", id: null, r1: STATUS_HEADER, r2: "", r3: "Status" });
    }
    for (const mc of list.modelColumns || []) {
      const s = String(mc.name);
      const i = s.indexOf(":::");
      columns.push({
        kind: "model", id: mc.id,
        r1: "Model",
        r2: i === -1 ? "" : s.slice(0, i),
        r3: i === -1 ? s : s.slice(i + 3),
      });
    }
    for (const { attr, discipline, group } of store.listAttributes(cls)) {
      columns.push({
        kind: "attr", id: attr.id, hasFormula: !!(attr.hasFormula || attr.formula),
        r1: discipline?.name || "-", r2: group?.name || "-", r3: attr.name,
      });
    }

    const headerRow1 = columns.map((c) => c.r1);
    const headerRow2 = columns.map((c) => c.r2);
    const headerRow3 = columns.map((c) => c.r3);
    const aoa = [headerRow1, headerRow2, headerRow3];

    // v6: rows are stored under composite keys; the sheet shows the plain
    // match key (plus the model column when several models are linked)
    // model scope: the sheet mirrors the grid, out-of-scope rows are
    // excluded from the export (they stay safe in the browser session)
    const scopeSet =
      Array.isArray(st.modelScope) && st.modelScope.length
        ? new Set(st.modelScope.map(String))
        : null;
    const entries = Object.entries(list.rows)
      .map(([sk, row]) => ({
        sk,
        row,
        key: row.key ?? parseRowKey(sk).key,
        modelId: row.modelId || parseRowKey(sk).modelId,
      }))
      .filter((e) => !scopeSet || scopeSet.has(String(e.modelId)))
      .sort(
        (a, b) =>
          String(a.key).localeCompare(String(b.key), undefined, { numeric: true }) ||
          String(a.modelId).localeCompare(String(b.modelId)),
      );
    for (const e of entries) {
      const mv = modelValues ? modelValues.get(e.sk) : null;
      aoa.push(
        columns.map((c) => {
          if (c.kind === "key") return clampCellValue(e.key);
          if (c.kind === "modelid") return clampCellValue(e.modelId);
          if (c.kind === "status") return rowStatus(cls, e.sk) || "";
          if (c.kind === "model") return clampCellValue(mv ? mv[c.id] ?? "" : "");
          return clampCellValue(e.row.values[c.id] ?? "");
        }),
      );
    }
    const ws = XLSX.utils.aoa_to_sheet(aoa);

    // re-emit formulas: attributes carrying a tokenized template get a
    // live formula per data row (cached value kept for non-Excel viewers).
    // A template referencing a column missing from THIS sheet renders
    // null and the column stays value-only.
    {
      const tokenToLetter = (tok) => {
        for (let i = 0; i < columns.length; i++) {
          const c = columns[i];
          if (tok === "k" && c.kind === "key") return XLSX.utils.encode_col(i);
          if (c.kind === "model" && tok === "m:" + c.id) return XLSX.utils.encode_col(i);
          if (c.kind === "attr" && tok === "a:" + c.id) return XLSX.utils.encode_col(i);
        }
        return null;
      };
      for (let ci = 0; ci < columns.length; ci++) {
        const col = columns[ci];
        if (col.kind !== "attr") continue;
        const attr = store.getAttribute(col.id);
        if (!attr?.formula) continue;
        for (let r = 0; r < entries.length; r++) {
          const excelRow = 3 + r + 1; // 3 header rows, 1-based
          const f = renderFormula(attr.formula, excelRow, tokenToLetter);
          if (!f) break; // unresolvable on this sheet: keep values only
          const addr = XLSX.utils.encode_cell({ r: 3 + r, c: ci });
          if (!ws[addr]) ws[addr] = { t: "s", v: "" };
          ws[addr].f = f;
        }
      }
    }

    // paint: alternating tone pairs per discipline/group block,
    // key column always the main dark like qcp's frozen columns
    const blocks = [...new Set(columns.map((c) => c.r1 + "|" + c.r2))];
    for (let c = 0; c < columns.length; c++) {
      const isKey = columns[c].kind === "key";
      const ci = blocks.indexOf(columns[c].r1 + "|" + columns[c].r2) % HDR_DARK.length;
      paintCell(XLSX, ws, 0, c, headerRow1[c], isKey ? HDR_DARK[0] : HDR_DARK[ci]);
      paintCell(XLSX, ws, 1, c, headerRow2[c], isKey ? HDR_MID[0] : HDR_MID[ci]);
      // formula columns: amber name cell so users see where to re-apply
      // formulas (export writes computed values, not formulas)
      if (columns[c].hasFormula) paintFormulaCell(XLSX, ws, 2, c, headerRow3[c]);
      else paintCell(XLSX, ws, 2, c, headerRow3[c], isKey ? HDR_LIGHT[0] : HDR_LIGHT[ci]);
    }
    ws["!cols"] = columns.map((c, i) => ({ wch: i === 0 ? 25 : 20 }));

    XLSX.utils.book_append_sheet(wb, ws, sheetName);
    columnMaps[cls] = {
      sheetName,
      headerRows: 3,
      columns: columns.map((c) => ({ kind: c.kind, id: c.id })),
    };
  }

  // hidden schema sheet: full state + per-class positional column maps
  const schemaJson = JSON.stringify({ state: store.toJSON(), columnMaps });
  // Excel hard limit: 32767 chars per CELL. Large sessions overflow the
  // single-cell schema ("Text length must not exceed 32767 characters"),
  // so the JSON is chunked down column A and re-joined on import.
  const SCHEMA_CHUNK = 30000;
  const schemaAoa = [];
  for (let i = 0; i < schemaJson.length; i += SCHEMA_CHUNK)
    schemaAoa.push([schemaJson.slice(i, i + SCHEMA_CHUNK)]);
  if (!schemaAoa.length) schemaAoa.push([""]);
  const wsSchema = XLSX.utils.aoa_to_sheet(schemaAoa);
  XLSX.utils.book_append_sheet(wb, wsSchema, SCHEMA_SHEET);
  wb.Workbook = wb.Workbook || {};
  wb.Workbook.Sheets = wb.Workbook.Sheets || [];
  const idx = wb.SheetNames.indexOf(SCHEMA_SHEET);
  wb.Workbook.Sheets[idx] = { ...(wb.Workbook.Sheets[idx] || {}), Hidden: 1 };

  wb.__extTruncatedCells = _truncatedCells;
  return wb;
}

// Excel sheet names: max 31 chars, no \\ / ? * [ ] : , and must be unique
function sanitizeSheetName(name, used) {
  let s = String(name).replace(/[\\\/\?\*\[\]:]/g, "_").slice(0, 31) || "DATA";
  let out = s, i = 2;
  while (used.has(out)) out = (s.slice(0, 28) + "_" + i++);
  return out;
}

export function exportToFile(store, XLSX, opts = {}) {
  const wb = buildWorkbook(store, XLSX, opts);
  const today = new Date();
  const p2 = (n) => String(n).padStart(2, "0");
  const yyyymmdd = `${today.getFullYear()}${p2(today.getMonth() + 1)}${p2(today.getDate())}`;
  const base = (store.state.modelKey || "model").replace(/\.[^.]+$/, "");
  const fname = opts.filename || `${yyyymmdd}_${base}_ExternalData.xlsx`;
  appendContactsSheet(wb, XLSX);
  XLSX.writeFile(wb, fname, { compression: true });
  // project federation mode: a download is not a save to the project file
  if (opts.markSaved !== false) store.markSaved();
  // wb returned for the project-mode dual write (folder copy)
  return { fname, truncated: wb.__extTruncatedCells || 0, wb };
}

// M3.3 project data file: same workbook as the download, as bytes for
// ctx.writeFile (archive old copy, folder rights, file.upload log)
export function projectWorkbookBuffer(store, XLSX, opts = {}) {
  const wb = buildWorkbook(store, XLSX, opts);
  appendContactsSheet(wb, XLSX);
  const buf = XLSX.write(wb, { bookType: "xlsx", type: "array", compression: true });
  return { buf, truncated: wb.__extTruncatedCells || 0 };
}

// CSV fallback: the ACTIVE class as one plain table, full cell values
// (no 32767 limit), UTF-8 BOM for umlauts. Used when the xlsx write
// fails and available as the size-safe alternative.
export function exportCsv(store, { modelValues = null } = {}) {
  const st = store.state;
  const cls = st.activeClass;
  const list = store.listFor(cls);
  if (!cls || !list) return null;
  const columns = [{ kind: "key", label: st.lists[cls]?.keyAttribute || "Key" }];
  columns.push({ kind: "modelid", label: "Model" });
  for (const mc of list.modelColumns || [])
    columns.push({ kind: "model", id: mc.id, label: mc.label || mc.id });
  for (const { attr, discipline, group } of store.listAttributes(cls)) {
    columns.push({
      kind: "attr", id: attr.id,
      label: [discipline?.name, group?.name, attr.name].filter(Boolean).join(" / "),
    });
  }
  const esc = (v) => {
    const s = v == null ? "" : String(v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const scopeSet =
    Array.isArray(st.modelScope) && st.modelScope.length
      ? new Set(st.modelScope.map(String))
      : null;
  const lines = [columns.map((c) => esc(c.label)).join(",")];
  const entries = Object.entries(list.rows)
    .map(([sk, row]) => ({
      sk, row,
      key: row.key ?? parseRowKey(sk).key,
      modelId: row.modelId || parseRowKey(sk).modelId,
    }))
    .filter((e) => !scopeSet || scopeSet.has(String(e.modelId)))
    .sort((a, b) =>
      String(a.key).localeCompare(String(b.key), undefined, { numeric: true }) ||
      String(a.modelId).localeCompare(String(b.modelId)));
  for (const e of entries) {
    const mv = modelValues ? modelValues.get(e.sk) : null;
    lines.push(columns.map((c) => {
      if (c.kind === "key") return esc(e.key);
      if (c.kind === "modelid") return esc(e.modelId);
      if (c.kind === "model") return esc(mv ? mv[c.id] ?? "" : "");
      return esc(e.row.values[c.id] ?? "");
    }).join(","));
  }
  const today = new Date();
  const p2 = (n) => String(n).padStart(2, "0");
  const yyyymmdd = `${today.getFullYear()}${p2(today.getMonth() + 1)}${p2(today.getDate())}`;
  const base = (st.modelKey || "model").replace(/\.[^.]+$/, "");
  const fname = `${yyyymmdd}_${base}_${cls}_ExternalData.csv`;
  const blob = new Blob(["﻿" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = fname;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 0);
  return { fname, rows: entries.length };
}

export async function parseWorkbookFile(file, XLSX) {
  const buf = await file.arrayBuffer();
  const wb = XLSX.read(buf, { type: "array" });

  // schema sheet? (chunked down column A since the 32767-per-cell fix;
  // a legacy single A1 cell is just a one-chunk join)
  let schema = null;
  if (wb.SheetNames.includes(SCHEMA_SHEET)) {
    try {
      const sh = wb.Sheets[SCHEMA_SHEET];
      const parts = [];
      for (let r = 0; ; r++) {
        const cell = sh[XLSX.utils.encode_cell({ r, c: 0 })];
        if (!cell || cell.v == null || cell.v === "") break;
        parts.push(String(cell.v));
      }
      if (parts.length) schema = JSON.parse(parts.join(""));
    } catch (err) {
      console.warn("[ext] schema sheet unreadable, will try header recovery", err);
    }
  }
  // own export with the hidden schema stripped (re-saved by another tool)?
  // The INFO title identifies it; the 3-row headers carry the structure.
  let ownStripped = false;
  let infoModelName = "";
  if (wb.SheetNames.includes("INFO")) {
    const a1 = wb.Sheets["INFO"]["A1"];
    const isOurs = !!(a1 && String(a1.v).startsWith("liteAECO Audit - External Data Export"));
    ownStripped = !schema && isOurs;
    if (isOurs) {
      // read "Model Name" from the INFO Property/Value block so imports can
      // verify the Excel belongs to the loaded model
      const aoaInfo = XLSX.utils.sheet_to_json(wb.Sheets["INFO"], { header: 1, defval: "" });
      const row = aoaInfo.find((r) => String(r[0]).trim() === "Model Name");
      if (row) infoModelName = String(row[1] || "").trim();
    }
  }
  // v5 exports carry an "Attributes" tab (Attribute | IFC Class |
  // Discipline | Group) - the exact structure for recovery imports
  let attributesTab = null;
  if (wb.SheetNames.includes("Attributes")) {
    const aoaA = XLSX.utils.sheet_to_json(wb.Sheets["Attributes"], { header: 1, defval: "" });
    const hdr = (aoaA[0] || []).map((x) => String(x).trim());
    if (hdr[0] === "Attribute" && hdr[1] === "IFC Class") attributesTab = aoaA.slice(1);
  }

  // v3: read EVERY visible sheet (one per class in our own exports)
  const sheets = [];
  for (const name of wb.SheetNames) {
    if (name === SCHEMA_SHEET) continue;
    if ((name === "INFO" || name === "Attributes") && (schema || ownStripped)) continue; // our metadata sheets
    const ws = wb.Sheets[name];
    const aoa = XLSX.utils.sheet_to_json(ws, { header: 1, defval: "" });
    if (!aoa.length) continue;
    // formula detection: SheetJS keeps cell.f next to the computed value.
    // Columns holding formulas are flagged so the schema can remember them.
    const formulaCols = new Set();
    const formulaTemplates = {}; // colIdx -> { f, srcExcelRow }
    const range = ws["!ref"] ? XLSX.utils.decode_range(ws["!ref"]) : null;
    if (range) {
      for (let c = range.s.c; c <= range.e.c; c++) {
        for (let r = range.s.r; r <= range.e.r; r++) {
          const cell = ws[XLSX.utils.encode_cell({ r, c })];
          if (cell && cell.f) {
            formulaCols.add(c);
            formulaTemplates[c] = { f: String(cell.f), srcExcelRow: r + 1 };
            break;
          }
        }
      }
    }
    const headers = aoa[0].map((hdr) => String(hdr).trim());
    const rows = [];
    for (let i = 1; i < aoa.length; i++) {
      const r = {};
      let any = false;
      for (let j = 0; j < headers.length; j++) {
        const v = aoa[i][j];
        r[headers[j]] = v;
        if (v !== "" && v != null) any = true;
      }
      if (any) rows.push(r);
    }
    sheets.push({ name, headers, rows, aoa, formulaCols, formulaTemplates });
  }
  if (!sheets.length) throw new Error("No data sheet found in the file.");

  // back-compat: first sheet fields (foreign import dialog uses these)
  const first = sheets[0];
  return { headers: first.headers, rows: first.rows, schema, ownStripped, infoModelName, attributesTab, sheetName: first.name, sheets };
}

// ------------------------------------------------------------
// import path A, own export: full restore + value merge
// ------------------------------------------------------------
// flag store attributes whose sheet column contained formulas; positions
// come from the per-class column map (schema) or the recovery colMap
function markFormulaAttrs(store, marks) {
  let changed = false;
  for (const a of store.state.attributes) {
    const m = marks.get(a.id);
    const has = m !== undefined;
    const tpl = typeof m === "string" ? m : null;
    if (!!a.hasFormula !== has) { a.hasFormula = has; changed = true; }
    if ((a.formula || null) !== tpl) { a.formula = tpl || undefined; changed = true; }
  }
  if (changed) store.saveSession();
}

export function importOwnExport(store, parsed) {
  const { schema, sheets } = parsed;
  if (!schema?.state) throw new Error("File has no valid overlay schema.");

  const ok = store.fromJSON(schema.state);
  if (!ok) throw new Error("Schema version mismatch, cannot import.");

  let merged = 0;

  const formulaMarks = new Map(); // attrId -> template string | true (flag only)

  if (schema.columnMaps) {
    // v3+ export: positional column maps, two header rows
    for (const [cls, map] of Object.entries(schema.columnMaps)) {
      const list = store.listFor(cls);
      // match the tab by name: the stored sheet name first, then the class
      // name itself (case-insensitive), users rename tabs in Excel
      const norm = (x) => String(x || "").trim().toUpperCase();
      const sheet =
        (sheets || []).find((s) => s.name === map.sheetName) ||
        (sheets || []).find((s) => norm(s.name) === norm(map.sheetName)) ||
        (sheets || []).find((s) => norm(s.name) === norm(cls));
      if (!list || !sheet || !Array.isArray(map.columns)) continue;
      const headerRows = map.headerRows ?? 2;
      const keyCol = map.columns.findIndex((c) => c.kind === "key");
      if (keyCol === -1) continue;
      // v6: optional model column; single-model files fall back to the
      // (only) registered model or the active one
      const midCol = map.columns.findIndex((c) => c.kind === "modelid");
      const fallbackMid =
        (store.state.models || [])[0]?.id || store.state.activeModelId || "";
      // remember which attribute columns carried Excel formulas, and
      // translate same-row formulas into re-exportable templates
      if (sheet.formulaCols) {
        const letterToToken = (idx) => {
          const col = map.columns[idx];
          if (!col) return null;
          if (col.kind === "key") return "k";
          if (col.kind === "model") return "m:" + col.id;
          if (col.kind === "attr") return "a:" + col.id;
          return null;
        };
        map.columns.forEach((col, c) => {
          if (col.kind !== "attr" || !sheet.formulaCols.has(c)) return;
          const src = sheet.formulaTemplates?.[c];
          const tpl = src ? tokenizeFormula(src.f, src.srcExcelRow, letterToToken) : null;
          formulaMarks.set(col.id, tpl || true);
        });
      }
      const aoa = sheet.aoa || [];
      for (let r = headerRows; r < aoa.length; r++) {
        const rowArr = aoa[r] || [];
        const key = normalizeKey(rowArr[keyCol]);
        if (key === "") continue;
        const values = {};
        for (let c = 0; c < map.columns.length; c++) {
          const col = map.columns[c];
          if (col.kind !== "attr") continue;
          const v = rowArr[c];
          if (v !== "" && v != null) values[col.id] = v;
        }
        const mid =
          (midCol !== -1 && String(rowArr[midCol] || "").trim()) || fallbackMid;
        const sk = rowKey(mid, key);
        const cur = list.rows[sk];
        if (cur) Object.assign(cur.values, values);
        else list.rows[sk] = { modelId: mid, key, globalId: "", localId: null, values };
        merged++;
      }
    }
  } else if (schema.columnMap) {
    // legacy v2 export: single sheet, header-name column map
    const list = store.active || store.listFor(store.state.activeClass, true);
    const keyHeader = Object.keys(schema.columnMap).find(
      (hdr) => schema.columnMap[hdr].kind === "key",
    );
    const sheet = (sheets || [])[0];
    if (list && sheet && keyHeader) {
      const fallbackMid =
        (store.state.models || [])[0]?.id || store.state.activeModelId || "";
      for (const r of sheet.rows) {
        const key = normalizeKey(r[keyHeader]);
        if (key === "") continue;
        const values = {};
        for (const [hdr, map] of Object.entries(schema.columnMap)) {
          if (map.kind !== "attr") continue;
          const v = r[hdr];
          if (v !== "" && v != null) values[map.id] = v;
        }
        const sk = rowKey(fallbackMid, key);
        const cur = list.rows[sk];
        if (cur) Object.assign(cur.values, values);
        else list.rows[sk] = { modelId: fallbackMid, key, globalId: "", localId: null, values };
        merged++;
      }
    }
  }
  store.saveSession();
  markFormulaAttrs(store, formulaMarks);

  // v6 verification: the models this file was built against, so the
  // panel can report which of them are currently loaded (per-model overlap)
  const modelsInFile = (store.state.models || []).map((m) => ({
    id: m.id,
    fileName: m.fileName || m.id,
  }));
  return { merged, modelsInFile };
}

// ------------------------------------------------------------
// recovery import, own export whose hidden schema sheet was
// stripped (e.g. re-saved by another tool). Rebuilds disciplines,
// groups and attributes from the three visible header rows:
//   row 1 = Discipline (comma-separated when shared) | "Match Key" | "Model"
//   row 2 = Group / pset
//   row 3 = Attribute / property name
// Sheet names are the IFC classes. Replaces the store state.
// ------------------------------------------------------------
export function importFromHeaders(store, parsed) {
  const { sheets, attributesTab } = parsed;
  if (!sheets?.length) throw new Error("No data sheets to recover from.");

  // v6 fresh state built natively: recovered rows get composite keys.
  // Model ids come from the sheet's "IFC Model" column when present
  // (multi-model exports), else everything is attributed to the session
  // model. The registry is rebuilt from the ids encountered.
  const sessionMid = store.state.modelKey || "model_1";
  const fresh = {
    schemaVersion: 6,
    modelKey: store.state.modelKey,
    models: [],
    activeModelId: sessionMid,
    activeClass: "",
    lists: {},
    disciplines: [],
    groups: [],
    attributes: [],
  };
  const modelIds = new Set();
  const ensureModel = (id) => {
    const mid = String(id || "").trim() || sessionMid;
    if (!modelIds.has(mid)) {
      modelIds.add(mid);
      fresh.models.push({ id: mid, fileName: mid, size: null, schema: null, linkedAt: null });
    }
    return mid;
  };
  let seq = 0;
  const gid = (p) => p + "_rec" + (++seq).toString(36);
  const discByName = new Map();
  const groupByName = new Map();
  const ensureDisc = (name) => {
    const n = String(name || "Recovered").trim() || "Recovered";
    if (!discByName.has(n)) {
      const d = { id: gid("disc"), name: n };
      discByName.set(n, d);
      fresh.disciplines.push(d);
    }
    return discByName.get(n);
  };
  const ensureGroup = (name) => {
    const n = String(name || "Group").trim() || "Group";
    if (!groupByName.has(n)) {
      const g = { id: gid("grp"), name: n };
      groupByName.set(n, g);
      fresh.groups.push(g);
    }
    return groupByName.get(n);
  };
  // attribute lookup by (class|disc|group|name) - fed by the Attributes
  // tab when present, extended lazily from the sheet headers otherwise
  const attrByKey = new Map();
  const ensureAttr = (cls, discName, groupName, name) => {
    const key = cls + "|" + discName + "|" + groupName + "|" + name;
    if (!attrByKey.has(key)) {
      const a = {
        id: gid("att"),
        name,
        type: "string",
        ifcClass: cls,
        disciplineId: ensureDisc(discName).id,
        groupId: ensureGroup(groupName).id,
      };
      attrByKey.set(key, a);
      fresh.attributes.push(a);
    }
    return attrByKey.get(key);
  };

  // v5 files: the Attributes tab IS the structure - rebuild it verbatim
  if (attributesTab) {
    for (const r of attributesTab) {
      const name = String(r[0] || "").trim();
      const cls = String(r[1] || "").trim().toUpperCase();
      if (!name || !cls) continue;
      const a = ensureAttr(cls, String(r[2] || "").trim(), String(r[3] || "").trim(), name);
      const fx = String(r[4] || "").trim();
      if (fx) {
        a.hasFormula = true;
        if (fx.toLowerCase() !== "yes") a.formula = fx; // tokenized template
      }
    }
  }

  let recoveredRows = 0;
  for (const sheet of sheets) {
    const aoa = sheet.aoa || [];
    if (aoa.length < 3) continue;
    const [r1, r2, r3] = aoa;
    const cls = sheet.name.toUpperCase();
    const list = { keyAttribute: "", modelColumns: [], rows: {} };

    const colMap = []; // {kind, id}
    for (let c = 0; c < r3.length; c++) {
      const top = String(r1[c] ?? "").trim();
      const mid = String(r2[c] ?? "").trim();
      const name = String(r3[c] ?? "").trim();
      if (!name) { colMap.push({ kind: "skip" }); continue; }
      if (top === "Match Key") {
        list.keyAttribute = mid ? mid + ":::" + name : name;
        colMap.push({ kind: "key" });
      } else if (top === "IFC Model") {
        // v6 multi-model export: per-row model identity
        colMap.push({ kind: "modelid" });
      } else if (top === STATUS_HEADER) {
        // M3.3 system column, derived from the model, never data
        colMap.push({ kind: "skip" });
      } else if (top === "Model") {
        const id = mid ? mid + ":::" + name : name;
        list.modelColumns.push({ id, name: id });
        colMap.push({ kind: "model", id });
      } else {
        // r1 = discipline, r2 = group, r3 = attribute (v5 headers)
        const attr = ensureAttr(cls, top, mid, name);
        if (sheet.formulaCols && sheet.formulaCols.has(c)) {
          attr.hasFormula = true;
          const srcT = sheet.formulaTemplates?.[c];
          if (srcT) {
            const letterToToken = (idx) => {
              const cm = colMap[idx];
              if (!cm) return null;
              if (cm.kind === "key") return "k";
              if (cm.kind === "model") return "m:" + cm.id;
              if (cm.kind === "attr") return "a:" + cm.id;
              return null;
            };
            const tpl = tokenizeFormula(srcT.f, srcT.srcExcelRow, letterToToken);
            if (tpl) attr.formula = tpl;
          }
        }
        colMap.push({ kind: "attr", id: attr.id });
      }
    }

    const keyCol = colMap.findIndex((c) => c.kind === "key");
    if (keyCol === -1) continue;
    const midCol = colMap.findIndex((c) => c.kind === "modelid");
    for (let r = 3; r < aoa.length; r++) {
      const rowArr = aoa[r] || [];
      const key = normalizeKey(rowArr[keyCol]);
      if (key === "") continue;
      const values = {};
      for (let c = 0; c < colMap.length; c++) {
        if (colMap[c].kind !== "attr") continue;
        const v = rowArr[c];
        if (v !== "" && v != null) values[colMap[c].id] = v;
      }
      const mid = ensureModel(midCol !== -1 ? rowArr[midCol] : sessionMid);
      list.rows[rowKey(mid, key)] = { modelId: mid, key, globalId: "", localId: null, values };
      recoveredRows++;
    }
    fresh.lists[cls] = list;
    if (!fresh.activeClass) fresh.activeClass = cls;
  }

  if (!Object.keys(fresh.lists).length)
    throw new Error("Could not recover any class sheet from the headers.");
  if (!fresh.models.length) ensureModel(sessionMid);
  store.fromJSON(fresh);
  return { merged: recoveredRows, recovered: true };
}

// ------------------------------------------------------------
// import path B, foreign Excel: mapping result applier
// mapping: {
//   keyHeader, groupId,
//   columns: [{ header, attrId|null, newName|null }]  // attrId => existing
// }
// v2: attributes live on global groups; the dialog's discipline
// selector only filters which groups are offered.
// ------------------------------------------------------------
export function importForeign(store, parsed, mapping) {
  const { rows } = parsed;
  const { keyHeader, groupId, columns } = mapping;

  // create missing attributes (each add is one undo step)
  const headerToAttr = {};
  for (const c of columns) {
    if (c.attrId) headerToAttr[c.header] = c.attrId;
    else if (c.newName) {
      const id = store.addAttribute({
        name: c.newName,
        ifcClass: store.state.activeClass,
        disciplineId: mapping.disciplineId,
        groupId,
      });
      if (id) {
        headerToAttr[c.header] = id;
        const colIdx = parsed.headers.indexOf(c.header);
        if (colIdx !== -1 && parsed.sheets?.[0]?.formulaCols?.has(colIdx)) {
          const a = store.getAttribute(id);
          if (a) {
            a.hasFormula = true;
            const srcT = parsed.sheets[0].formulaTemplates?.[colIdx];
            if (srcT) {
              const letterToToken = (idx) => {
                const hdr = parsed.headers[idx];
                if (hdr === undefined) return null;
                if (hdr === mapping.keyHeader) return "k";
                const aid = headerToAttr[hdr];
                return aid ? "a:" + aid : null;
              };
              const tpl = tokenizeFormula(srcT.f, srcT.srcExcelRow, letterToToken);
              if (tpl) a.formula = tpl;
            }
            store.saveSession();
          }
        }
      }
    }
  }

  // merge values by key. v6: the same match key may exist once per linked
  // model; a foreign sheet has no model column, so its values apply to
  // EVERY row carrying that key. One mergeRows call per model.
  const keyToModels = new Map(); // matchKey -> [modelId]
  for (const [sk, row] of Object.entries(store.active?.rows || {})) {
    const { modelId, key } = { modelId: row.modelId, key: row.key };
    const k = key ?? sk;
    if (!keyToModels.has(k)) keyToModels.set(k, []);
    keyToModels.get(k).push(modelId);
  }
  const perModel = new Map(); // modelId -> rowsIn
  const excelKeys = [];
  let applied = 0;
  for (const r of rows) {
    const key = normalizeKey(r[keyHeader]);
    if (key === "") continue;
    excelKeys.push(key);
    const values = {};
    for (const [hdr, attrId] of Object.entries(headerToAttr)) {
      const v = r[hdr];
      if (v !== "" && v != null) values[attrId] = v;
    }
    if (!Object.keys(values).length) continue;
    // merge only onto existing (linked) rows; unmatched keys are
    // reported via the match report, not silently added
    const mids = keyToModels.get(key);
    if (!mids) continue;
    for (const mid of mids) {
      if (!perModel.has(mid)) perModel.set(mid, {});
      perModel.get(mid)[key] = { modelId: mid, values };
    }
    applied++;
  }
  for (const [, rowsIn] of perModel) {
    if (Object.keys(rowsIn).length) store.mergeRows(rowsIn, "rows:excel-import");
  }
  return { excelKeys, applied };
}

// ------------------------------------------------------------
// foreign-import mapping dialog
// ------------------------------------------------------------
// i18n: window.t (common.js) with the English text as fallback.
// Only the dialog is translated: sheet names and headers of the
// exported workbook are a shared file format and stay English.
const tt = (k, fb, v) =>
  typeof window !== "undefined" && typeof window.t === "function"
    ? window.t(k, fb, v)
    : v ? String(fb).replace(/\{(\w+)\}/g, (m, x) => (v[x] != null ? String(v[x]) : m)) : fb;
function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function h(html) {
  const t = document.createElement("template");
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
}
const BTN =
  "px-2 py-1 text-xs font-semibold rounded border border-slate-300 bg-white text-slate-600 hover:bg-slate-50 disabled:opacity-40";
const SEL =
  "bg-white border border-slate-300 text-slate-800 text-xs rounded p-1 outline-none shadow-sm";

export function openImportDialog(store, parsed, onApply) {
  const st = store.state;
  const dlg = h(`
    <div data-viewer-theme data-viewer-data-theme class="fixed inset-0 z-[200] flex items-center justify-center bg-slate-900/40">
      <div class="bg-white rounded-xl shadow-2xl w-[560px] max-w-[95vw] max-h-[85vh] flex flex-col p-4 gap-3">
        <div class="flex items-center justify-between border-b border-slate-100 pb-2 shrink-0">
          <h3 class="text-sm font-bold text-slate-800">${esc(tt("extImpTitle", "Import Excel, map columns"))}</h3>
          <button data-x class="text-slate-400 hover:text-slate-700">✕</button>
        </div>
        <div class="grid grid-cols-3 gap-2 text-xs shrink-0">
          <label class="flex flex-col gap-1 font-semibold text-slate-500">${esc(tt("extImpKeyColumn", "Key column"))}
            <select data-key class="${SEL}"></select>
          </label>
          <label class="flex flex-col gap-1 font-semibold text-slate-500">${esc(tt("extDiscipline", "Discipline"))}
            <select data-disc class="${SEL}"></select>
          </label>
          <label class="flex flex-col gap-1 font-semibold text-slate-500">${esc(tt("extGroup", "Group"))}
            <select data-group class="${SEL}"></select>
          </label>
        </div>
        <div class="text-[11px] font-semibold text-slate-500 shrink-0">${esc(tt("extImpColumnsHint", "Columns to import (created as new attributes, or mapped to existing by identical name):"))}</div>
        <div data-cols class="flex-1 min-h-[120px] overflow-auto scrollbar-thin border border-slate-100 rounded-lg p-1 flex flex-col text-xs"></div>
        <div class="flex justify-between items-center pt-2 border-t border-slate-100 shrink-0">
          <span data-info class="text-[11px] text-slate-400 italic">${esc(tt("extImpRowsInSheet", "{n} rows in sheet", { n: parsed.rows.length }))}</span>
          <div class="flex gap-2">
            <button data-cancel class="${BTN}">${esc(tt("btnCancel", "Cancel"))}</button>
            <button data-apply class="${BTN} !bg-blue-600 !text-white !border-blue-600 hover:!bg-blue-700">${esc(tt("extImpImport", "Import"))}</button>
          </div>
        </div>
      </div>
    </div>
  `);
  const el = (s) => dlg.querySelector(s);
  const close = () => dlg.remove();
  el("[data-x]").addEventListener("click", close);
  el("[data-cancel]").addEventListener("click", close);

  // key column options, preselect a header matching the store key attribute
  const keySel = el("[data-key]");
  keySel.innerHTML = parsed.headers
    .map((hdr) => `<option value="${esc(hdr)}">${esc(hdr)}</option>`)
    .join("");
  const curKey = store.active?.keyAttribute || "";
  const guess = parsed.headers.find(
    (hdr) => hdr.toLowerCase() === String(curKey).toLowerCase() ||
             String(curKey).toLowerCase().endsWith("." + hdr.toLowerCase()),
  );
  if (guess) keySel.value = guess;

  // discipline / group selectors
  const discSel = el("[data-disc]");
  const groupSel = el("[data-group]");
  const fillDiscs = () => {
    discSel.innerHTML = st.disciplines
      .map((d) => `<option value="${esc(d.id)}">${esc(d.name)}</option>`)
      .join("") || `<option value="" disabled selected>${esc(tt("extImpCreateFirst", "- create one first -"))}</option>`;
    fillGroups();
  };
  const fillGroups = () => {
    // v5: groups are global - every discipline shares the same list
    groupSel.innerHTML = st.groups
      .map((g) => `<option value="${esc(g.id)}">${esc(g.name)}</option>`)
      .join("") || `<option value="" disabled selected>${esc(tt("extImpNoGroups", "- no groups -"))}</option>`;
  };
  discSel.addEventListener("change", fillGroups);
  fillDiscs();

  // column checkboxes
  const colsEl = el("[data-cols]");
  const existingByName = new Map(
    store.listAttributes().map((x) => [x.attr.name.toLowerCase(), x.attr.id]),
  );
  const renderCols = () => {
    colsEl.innerHTML = "";
    for (const hdr of parsed.headers) {
      if (hdr === keySel.value) continue;
      const existing = existingByName.get(hdr.toLowerCase());
      colsEl.appendChild(
        h(`<label class="flex items-center gap-2 px-1.5 py-1 hover:bg-slate-50 rounded">
             <input type="checkbox" value="${esc(hdr)}" checked/>
             <span class="flex-1 truncate">${esc(hdr)}</span>
             <span class="text-[10px] ${existing ? "text-blue-600 font-semibold" : "text-slate-400"}">${esc(existing ? tt("extImpExisting", "→ existing attribute") : tt("extImpNew", "new"))}</span>
           </label>`),
      );
    }
  };
  keySel.addEventListener("change", renderCols);
  renderCols();

  el("[data-apply]").addEventListener("click", () => {
    if (!discSel.value || !groupSel.value) {
      el("[data-info]").textContent = tt("extImpPickFirst", "Pick a discipline and group first (create them via Disciplines).");
      el("[data-info]").className = "text-[11px] font-semibold text-amber-600";
      return;
    }
    const cols = [...colsEl.querySelectorAll("input:checked")].map((i) => {
      const hdr = i.value;
      const attrId = existingByName.get(hdr.toLowerCase()) || null;
      return { header: hdr, attrId, newName: attrId ? null : hdr };
    });
    const mapping = {
      keyHeader: keySel.value,
      disciplineId: discSel.value,
      groupId: groupSel.value,
      columns: cols,
    };
    close();
    onApply(mapping);
  });

  document.body.appendChild(dlg);
  return dlg;
}
