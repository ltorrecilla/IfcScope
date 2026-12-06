// ============================================================
// rel-file.js - Model Relationships: the derived project file
// ------------------------------------------------------------
// Results of Model relationships are shown in External Data (data
// discipline COO, columns flagged system: "rel", read-only) but stored in
// their OWN files, ONE PER USE CASE, so a run only ever rewrites its own
// results (a browser that lacks another use case's rows can not wipe them):
//   <coordination folder>/data/<coordination>_Relationships_<Suffix>.xlsx
// overwritten after every run of that use case, old copy archived.
// External Data never saves them (ext-excel.withoutSystemData).
//
// Layout: one sheet per group + IFC class
//   GlobalId | Model | <result columns> | <helper columns>
// plus a hidden REL_META sheet (JSON) that maps sheets back to class,
// data discipline, group and columns, so the viewer can read it back.
// Pure: no DOM, no I/O.
// ============================================================

export const REL_META_SHEET = "REL_META";
export const REL_SYSTEM = "rel";

// use case -> External Data group written by its run -> file suffix
// helpers: calculation columns of the use case. Kept and saved, but shown
// AFTER the results: hidden by default in the grid, collapsed under
// "Details" in the 3D panel. Strings match a column name, regexes a pattern.
export const REL_USE_CASES = [
  { scenario: "s1", group: "S1 Opening usage", suffix: "OpeningUsage", helpers: ["HitCount", "ClashRefs"] },
  { scenario: "s3", group: "S3 Pipe check", suffix: "WallOpeningCheck", helpers: ["WallHits", "OpeningHits", "ClashRefs"] },
  { scenario: "s2", group: "Inherit attributes", suffix: "InheritAttributes", helpers: ["Parent", "ValueConflict", "ClashRefs"] },
  { scenario: "s4", group: "S4 Inherit from rooms", suffix: "InheritFromRooms", helpers: ["RoomGUID", "AllRooms", "RoomCount"] },
  { scenario: "s5", group: "S5 Inject into rooms", suffix: "InjectIntoRooms", helpers: [/ count$/] },
];
export function useCaseOf(scenario) {
  return REL_USE_CASES.find((u) => u.scenario === scenario) || null;
}
/** true when column `name` of relationships group `group` is a helper */
export function isRelHelper(group, name) {
  const uc = REL_USE_CASES.find((u) => u.group === group);
  const n = String(name || "");
  return !!uc && (uc.helpers || []).some((h) => (h instanceof RegExp ? h.test(n) : h === n));
}
/** results first (their order kept), helpers last */
export function orderRelColumns(group, columns, helpers = null) {
  const isH = (n) => (Array.isArray(helpers) ? helpers.includes(n) : isRelHelper(group, n));
  const cols = [...new Set(columns || [])];
  return { ordered: [...cols.filter((n) => !isH(n)), ...cols.filter(isH)], helpers: cols.filter(isH) };
}

function sheetName(base, used) {
  let n = String(base || "Sheet").replace(/[\\/?*[\]:]/g, " ").replace(/\s+/g, " ").trim().slice(0, 31) || "Sheet";
  let k = 2;
  while (used.has(n.toUpperCase())) {
    const suf = " " + k++;
    n = n.slice(0, 31 - suf.length) + suf;
  }
  used.add(n.toUpperCase());
  return n;
}

/** Relationship blocks currently in the ext store state:
 *  [{ifcClass, discipline, group, columns[], rows[{guid, modelFileName, values}]}] */
export function relationshipBlocks(state) {
  const attrs = (state.attributes || []).filter((a) => a && a.system === REL_SYSTEM);
  const dName = new Map((state.disciplines || []).map((d) => [d.id, d.name]));
  const gName = new Map((state.groups || []).map((g) => [g.id, g.name]));
  const byKey = new Map();
  for (const a of attrs) {
    const k = a.ifcClass + "\u001f" + a.groupId;
    if (!byKey.has(k)) byKey.set(k, { ifcClass: a.ifcClass, discipline: dName.get(a.disciplineId) || "COO", group: gName.get(a.groupId) || "", attrs: [] });
    byKey.get(k).attrs.push(a);
  }
  const out = [];
  for (const b of byKey.values()) {
    const list = (state.lists || {})[b.ifcClass];
    const rows = [];
    for (const row of Object.values((list && list.rows) || {})) {
      const vals = row.values || {};
      if (!b.attrs.some((a) => vals[a.id] !== undefined && vals[a.id] !== "")) continue;
      const values = {};
      for (const a of b.attrs) values[a.name] = vals[a.id] ?? "";
      rows.push({ guid: row.globalId || row.key, modelFileName: row.modelId || "", values });
    }
    if (!rows.length) continue;
    const { ordered, helpers } = orderRelColumns(b.group, b.attrs.map((a) => a.name),
      b.attrs.some((a) => a.relHelper) ? b.attrs.filter((a) => a.relHelper).map((a) => a.name) : null);
    out.push({ ifcClass: b.ifcClass, discipline: b.discipline, group: b.group, columns: ordered, helpers, rows });
  }
  return out.sort((x, y) => (x.group + x.ifcClass < y.group + y.ifcClass ? -1 : 1));
}

/** workbook with the relationship results (only the groups listed in
 *  opts.groups when given, i.e. one use case); null when there are none */
export function buildRelationshipsWorkbook(state, XLSX, info = {}, opts = {}) {
  const only = Array.isArray(opts.groups) ? new Set(opts.groups) : null;
  const blocks = relationshipBlocks(state).filter((b) => !only || only.has(b.group));
  if (!blocks.length) return null;
  const wb = XLSX.utils.book_new();
  const used = new Set([REL_META_SHEET.toUpperCase()]);
  const meta = { version: 2, federation: info.federation || "", generatedAt: info.generatedAt || new Date().toISOString(), author: info.author || "", sheets: [] };
  for (const b of blocks) {
    const name = sheetName(b.group + " " + b.ifcClass, used);
    const aoa = [["GlobalId", "Model", ...b.columns]];
    for (const r of b.rows) aoa.push([r.guid, r.modelFileName, ...b.columns.map((c) => r.values[c] ?? "")]);
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws["!cols"] = [{ wch: 24 }, { wch: 28 }, ...b.columns.map(() => ({ wch: 16 }))];
    XLSX.utils.book_append_sheet(wb, ws, name);
    meta.sheets.push({ sheet: name, ifcClass: b.ifcClass, discipline: b.discipline, group: b.group, columns: b.columns, helpers: b.helpers || [] });
  }
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([[JSON.stringify(meta)]]), REL_META_SHEET);
  wb.Workbook = wb.Workbook || {};
  wb.Workbook.Sheets = wb.SheetNames.map((n) => ({ name: n, Hidden: n === REL_META_SHEET ? 1 : 0 }));
  return { wb, blocks: blocks.length, rows: blocks.reduce((n, b) => n + b.rows.length, 0) };
}

/** bytes of the file -> blocks for ExtPanel.writeSystemRows. [] when the
 *  file carries no REL_META (not a relationships file). */
export function readRelationshipsWorkbook(buf, XLSX) {
  const wb = XLSX.read(buf, { type: "array" });
  const ms = wb.Sheets[REL_META_SHEET];
  if (!ms) return [];
  let meta = null;
  try { meta = JSON.parse(String((ms.A1 && ms.A1.v) || "")); } catch { return []; }
  const out = [];
  for (const s of (meta && meta.sheets) || []) {
    const ws = wb.Sheets[s.sheet];
    if (!ws || !s.ifcClass || !Array.isArray(s.columns)) continue;
    const aoa = XLSX.utils.sheet_to_json(ws, { header: 1, defval: "" });
    const head = aoa[0] || [];
    const idx = s.columns.map((c) => head.indexOf(c));
    const rows = [];
    for (const r of aoa.slice(1)) {
      if (!r[0]) continue;
      const values = {};
      s.columns.forEach((c, i) => { if (idx[i] >= 0) values[c] = r[idx[i]]; });
      rows.push({ guid: String(r[0]), modelFileName: String(r[1] || ""), values });
    }
    // v1 files carry no helper list: the use case table decides
    if (rows.length) out.push({ ifcClass: s.ifcClass, discipline: s.discipline || "COO", group: s.group, columns: s.columns, helpers: Array.isArray(s.helpers) ? s.helpers : null, rows });
  }
  return out;
}
