// ============================================================
// dxf-output.js — DXF emission + file download
// ============================================================
// Consumes a finalized Drawing (from dxf-drawing.js) and produces a DXF text
// string, then triggers a browser download. Pure self-contained writer.
//
// Compatibility target: AutoCAD R2000 (AC1015). R2000 renders polylines/curves
// and supports paper-space layouts far better than R12, so we stay on it — but
// R2000 is STRICT: it requires handles + $HANDSEED, the full symbol-table set,
// the BLOCKS section (*Model_Space / *Paper_Space) and an OBJECTS root
// dictionary. The previous writer declared AC1015 while omitting all of that,
// which is exactly why AutoCAD refused the file though lenient viewers opened
// it. This version emits the complete R2000 skeleton.
//
// Emitted sections:
//   HEADER    — $ACADVER=AC1015, $HANDSEED, $INSUNITS, $EXTMIN/$EXTMAX
//   TABLES    — VPORT, LTYPE, LAYER, STYLE, VIEW, UCS, APPID, DIMSTYLE,
//               BLOCK_RECORD  (each entry carries a handle + subclass markers)
//   BLOCKS    — *Model_Space, *Paper_Space
//   ENTITIES  — LINE, LWPOLYLINE, MTEXT  (with handles + owner + subclasses)
//   OBJECTS   — root DICTIONARY + ACAD_GROUP
//
// Public API:
//   drawingToDxf(drawing)  → string
//   downloadDxf(drawing)   → void
// ============================================================
 
const DXF_EOL = "\r\n";
 
// AutoCAD Color Index (ACI) mapping for common colors.
const ACI_LOOKUP = {
  "#FF0000": 1, "#FFFF00": 2, "#00FF00": 3, "#00FFFF": 4,
  "#0000FF": 5, "#FF00FF": 6, "#FFFFFF": 7, "#000000": 7,
  "#808080": 8, "#C0C0C0": 9, "#FF8000": 30, "#FFAA00": 40,
};
 
// DXF $INSUNITS values
const INSUNITS = { mm: 4, m: 6 };
 
// ─── Public: build DXF text ──────────────────────────────────────────────────
export function drawingToDxf(drawing, opts) {
  return buildDxf(drawing, opts).text;
}
 
// Same output, plus the final-pass report: { text, fixes, warnings }.
export function drawingToDxfChecked(drawing, opts) {
  return buildDxf(drawing, opts);
}
 
function buildDxf(drawing, opts = {}) {
  if (!drawing) throw new Error("drawingToDxf: drawing is required");
  if (!drawing.finalized) {
    console.warn("[output] drawingToDxf called on un-finalized drawing — emitting anyway");
  }
 
  const w = new DxfWriter();
 
  // Pre-allocate the handles that are referenced across sections (owners must
  // be known before the records/entities that point at them are written).
  const H = {
    vport: w.handle(), ltype: w.handle(), layer: w.handle(), style: w.handle(),
    view: w.handle(), ucs: w.handle(), appid: w.handle(), dimstyle: w.handle(),
    blockRecord: w.handle(),
    modelBR: w.handle(), paperBR: w.handle(),
    rootDict: w.handle(), acadGroup: w.handle(),
    psDict: w.handle(), psNormal: w.handle(), // ACAD_PLOTSTYLENAME dict + "Normal" placeholder
  };
 
  // Build the body first so every handle is allocated before we write the
  // HEADER (which must carry $HANDSEED = one past the highest handle used).
  const body = new DxfWriter(w); // shares the handle counter with `w`
  emitTables(body, drawing, H);
  emitBlocks(body, H);
  emitEntities(body, drawing, H);
  emitObjects(body, H);
 
  emitHeader(w, drawing, w.peekSeed());
 
  // Collect the raw group-code pairs (never the joined text) so the final
  // pass can still repair values that would corrupt line alignment.
  let chunks = [...w._chunks, ...body._chunks, "0", "EOF"];
  let fixes = [], warnings = [];
  if (opts.finalPass !== false) {
    const r = finalPass(chunks);
    chunks = r.chunks; fixes = r.fixes; warnings = r.warnings;
  }
  const text = chunks.join(DXF_EOL) + DXF_EOL;
  return { text, fixes, warnings };
}
 
// ─── Public: trigger download ────────────────────────────────────────────────
export function downloadDxf(drawing) {
  const { text, fixes, warnings } = drawingToDxfChecked(drawing);
  if (fixes.length) console.info("[output] final pass repaired:\n  - " + fixes.join("\n  - "));
  if (warnings.length) console.warn("[output] final pass warnings:\n  - " + warnings.join("\n  - "));
  const filename = sanitizeFilename(drawing.filename || "drawing.dxf");
  if (typeof document !== "undefined" && typeof URL !== "undefined" && URL.createObjectURL) {
    const blob = new Blob([text], { type: "application/dxf" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  } else {
    console.warn("[output] downloadDxf called outside a browser environment; skipping click");
  }
  return filename;
}
 
function sanitizeFilename(s) {
  return String(s).replace(/[\/\\:*?"<>|]/g, "_").replace(/\s+/g, " ").trim() || "drawing.dxf";
}
 
// ─── DXF section: HEADER ─────────────────────────────────────────────────────
function emitHeader(w, drawing, handseed) {
  w.pair(0, "SECTION");
  w.pair(2, "HEADER");
 
  w.pair(9, "$ACADVER");
  w.pair(1, "AC1015");                  // AutoCAD 2000 / R2000
 
  // Highest handle + 1. Required by R2000; AutoCAD rejects the file without it.
  w.pair(9, "$HANDSEED");
  w.pair(5, handseed);
 
  const units = drawing.outputConfig?.units;
  w.pair(9, "$INSUNITS");
  w.pair(70, INSUNITS[units] != null ? INSUNITS[units] : 0);
 
  const bb = drawing.bbox || [0, 0, 0, 0];
  w.pair(9, "$EXTMIN");
  w.pair(10, num(bb[0])); w.pair(20, num(bb[1])); w.pair(30, "0.0");
  w.pair(9, "$EXTMAX");
  w.pair(10, num(bb[2])); w.pair(20, num(bb[3])); w.pair(30, "0.0");
 
  w.pair(0, "ENDSEC");
}
 
// ─── DXF section: TABLES ─────────────────────────────────────────────────────
function emitTables(w, drawing, H) {
  w.pair(0, "SECTION");
  w.pair(2, "TABLES");
 
  const bb = drawing.bbox || [0, 0, 1000, 1000];
  const cx = (num0(bb[0]) + num0(bb[2])) / 2;
  const cy = (num0(bb[1]) + num0(bb[3])) / 2;
  const vh = Math.max(num0(bb[3]) - num0(bb[1]), 1) * 1.2;
 
  // ── VPORT ──────────────────────────────────────────────────────────
  tableStart(w, "VPORT", H.vport, 1);
  w.pair(0, "VPORT");
  w.pair(5, w.handle());
  w.pair(330, H.vport);
  w.pair(100, "AcDbSymbolTableRecord");
  w.pair(100, "AcDbViewportTableRecord");
  w.pair(2, "*ACTIVE");
  w.pair(70, 0);
  w.pair(10, "0.0"); w.pair(20, "0.0");
  w.pair(11, "1.0"); w.pair(21, "1.0");
  w.pair(12, num(cx)); w.pair(22, num(cy));
  w.pair(13, "0.0"); w.pair(23, "0.0");
  w.pair(14, "10.0"); w.pair(24, "10.0");
  w.pair(15, "10.0"); w.pair(25, "10.0");
  w.pair(16, "0.0"); w.pair(26, "0.0"); w.pair(36, "1.0");
  w.pair(17, "0.0"); w.pair(27, "0.0"); w.pair(37, "0.0");
  w.pair(40, num(vh));
  w.pair(41, "1.7"); w.pair(42, "50.0"); w.pair(43, "0.0"); w.pair(44, "0.0");
  w.pair(50, "0.0"); w.pair(51, "0.0");
  w.pair(71, 0); w.pair(72, 100); w.pair(73, 1); w.pair(74, 3);
  w.pair(75, 0); w.pair(76, 0); w.pair(77, 0); w.pair(78, 0);
  w.pair(0, "ENDTAB");
 
  // ── LTYPE ──────────────────────────────────────────────────────────
  tableStart(w, "LTYPE", H.ltype, 3);
  for (const [name, desc] of [["ByBlock", ""], ["ByLayer", ""], ["CONTINUOUS", "Solid line"]]) {
    w.pair(0, "LTYPE");
    w.pair(5, w.handle());
    w.pair(330, H.ltype);
    w.pair(100, "AcDbSymbolTableRecord");
    w.pair(100, "AcDbLinetypeTableRecord");
    w.pair(2, name);
    w.pair(70, 0);
    w.pair(3, desc);
    w.pair(72, 65);
    w.pair(73, 0);
    w.pair(40, "0.0");
  }
  w.pair(0, "ENDTAB");
 
  // ── LAYER ──────────────────────────────────────────────────────────
  const layers = [...drawing.layers.values()];
  const hasZero = layers.some((L) => L.name === "0");
  tableStart(w, "LAYER", H.layer, layers.length + (hasZero ? 0 : 1));
  if (!hasZero) emitLayer(w, { name: "0", color: "#000000", lineweight: -3 }, H.layer, H.psNormal);
  for (const L of layers) emitLayer(w, L, H.layer, H.psNormal);
  w.pair(0, "ENDTAB");
 
  // ── STYLE ──────────────────────────────────────────────────────────
  tableStart(w, "STYLE", H.style, 1);
  w.pair(0, "STYLE");
  w.pair(5, w.handle());
  w.pair(330, H.style);
  w.pair(100, "AcDbSymbolTableRecord");
  w.pair(100, "AcDbTextStyleTableRecord");
  w.pair(2, "STANDARD");
  w.pair(70, 0);
  w.pair(40, "0.0");
  w.pair(41, "1.0");
  w.pair(50, "0.0");
  w.pair(71, 0);
  w.pair(42, "2.5");
  w.pair(3, "txt");        // SHX font — always present in AutoCAD
  w.pair(4, "");
  w.pair(0, "ENDTAB");
 
  // ── VIEW (empty) ───────────────────────────────────────────────────
  tableStart(w, "VIEW", H.view, 0);
  w.pair(0, "ENDTAB");
 
  // ── UCS (empty) ────────────────────────────────────────────────────
  tableStart(w, "UCS", H.ucs, 0);
  w.pair(0, "ENDTAB");
 
  // ── APPID (ACAD) ───────────────────────────────────────────────────
  tableStart(w, "APPID", H.appid, 1);
  w.pair(0, "APPID");
  w.pair(5, w.handle());
  w.pair(330, H.appid);
  w.pair(100, "AcDbSymbolTableRecord");
  w.pair(100, "AcDbRegAppTableRecord");
  w.pair(2, "ACAD");
  w.pair(70, 0);
  w.pair(0, "ENDTAB");
 
  // ── DIMSTYLE (STANDARD) — note the 105 handle quirk ────────────────
  w.pair(0, "TABLE");
  w.pair(2, "DIMSTYLE");
  w.pair(5, H.dimstyle);
  w.pair(330, 0);
  w.pair(100, "AcDbSymbolTable");
  w.pair(70, 1);
  w.pair(100, "AcDbDimStyleTable");
  w.pair(71, 1);
  w.pair(0, "DIMSTYLE");
  w.pair(105, w.handle());             // DIMSTYLE records use 105, not 5
  w.pair(330, H.dimstyle);
  w.pair(100, "AcDbSymbolTableRecord");
  w.pair(100, "AcDbDimStyleTableRecord");
  w.pair(2, "STANDARD");
  w.pair(70, 0);
  w.pair(0, "ENDTAB");
 
  // ── BLOCK_RECORD ───────────────────────────────────────────────────
  tableStart(w, "BLOCK_RECORD", H.blockRecord, 2);
  for (const [name, h] of [["*Model_Space", H.modelBR], ["*Paper_Space", H.paperBR]]) {
    w.pair(0, "BLOCK_RECORD");
    w.pair(5, h);
    w.pair(330, H.blockRecord);
    w.pair(100, "AcDbSymbolTableRecord");
    w.pair(100, "AcDbBlockTableRecord");
    w.pair(2, name);
    w.pair(70, 0);
  }
  w.pair(0, "ENDTAB");
 
  w.pair(0, "ENDSEC");
}
 
function tableStart(w, name, handle, count) {
  w.pair(0, "TABLE");
  w.pair(2, name);
  w.pair(5, handle);
  w.pair(330, 0);
  w.pair(100, "AcDbSymbolTable");
  w.pair(70, count);
}
 
function emitLayer(w, L, tableHandle, psHandle) {
  w.pair(0, "LAYER");
  w.pair(5, w.handle());
  w.pair(330, tableHandle);
  w.pair(100, "AcDbSymbolTableRecord");
  w.pair(100, "AcDbLayerTableRecord");
  w.pair(2, L.name);
  w.pair(70, 0);
  w.pair(62, colorToAci(L.color));
  w.pair(6, "CONTINUOUS");
  if (L.lineweight != null) w.pair(370, L.lineweight); // R2000 lineweight
  w.pair(390, psHandle); // PlotStyleName handle — REQUIRED by R2000; AutoCAD rejects the LAYER table without it
}
 
// ─── DXF section: BLOCKS ─────────────────────────────────────────────────────
function emitBlocks(w, H) {
  w.pair(0, "SECTION");
  w.pair(2, "BLOCKS");
  emitBlock(w, "*Model_Space", H.modelBR, 0);
  emitBlock(w, "*Paper_Space", H.paperBR, 1);
  w.pair(0, "ENDSEC");
}
 
function emitBlock(w, name, ownerBR, flags) {
  w.pair(0, "BLOCK");
  w.pair(5, w.handle());
  w.pair(330, ownerBR);
  w.pair(100, "AcDbEntity");
  w.pair(8, "0");
  w.pair(100, "AcDbBlockBegin");
  w.pair(2, name);
  w.pair(70, flags);
  w.pair(10, "0.0"); w.pair(20, "0.0"); w.pair(30, "0.0");
  w.pair(3, name);
  w.pair(1, "");
  w.pair(0, "ENDBLK");
  w.pair(5, w.handle());
  w.pair(330, ownerBR);
  w.pair(100, "AcDbEntity");
  w.pair(8, "0");
  w.pair(100, "AcDbBlockEnd");
}
 
// ─── DXF section: ENTITIES ───────────────────────────────────────────────────
function emitEntities(w, drawing, H) {
  w.pair(0, "SECTION");
  w.pair(2, "ENTITIES");
  const owner = H.modelBR;
  for (const line of drawing.lines) emitLine(w, line, owner);
  for (const pl of drawing.polylines) emitPolyline(w, pl, owner);
  for (const t of drawing.texts) emitMText(w, t, owner);
  w.pair(0, "ENDSEC");
}
 
function entityHead(w, type, layer, owner, subclass) {
  w.pair(0, type);
  w.pair(5, w.handle());
  w.pair(330, owner);
  w.pair(100, "AcDbEntity");
  w.pair(8, layer);
  w.pair(100, subclass);
}
 
function emitLine(w, line, owner) {
  entityHead(w, "LINE", line.layer, owner, "AcDbLine");
  w.pair(10, num(line.a[0])); w.pair(20, num(line.a[1])); w.pair(30, "0.0");
  w.pair(11, num(line.b[0])); w.pair(21, num(line.b[1])); w.pair(31, "0.0");
}
 
function emitPolyline(w, pl, owner) {
  entityHead(w, "LWPOLYLINE", pl.layer, owner, "AcDbPolyline");
  w.pair(90, pl.points.length);
  w.pair(70, pl.closed ? 1 : 0);
  for (const p of pl.points) {
    w.pair(10, num(p[0]));
    w.pair(20, num(p[1]));
  }
}
 
function emitMText(w, t, owner) {
  entityHead(w, "MTEXT", t.layer, owner, "AcDbMText");
  w.pair(10, num(t.position.x)); w.pair(20, num(t.position.y)); w.pair(30, "0.0");
  w.pair(40, num(t.height));
  w.pair(41, num(t.height * 6));
  w.pair(71, attachmentCodeFor(t.align));
  w.pair(7, "STANDARD");
  const body = t.lines.map(escapeMtext).join("\\P");
  emitTextChunks(w, body);
}
 
function escapeMtext(s) {
  return String(s).replace(/\\/g, "\\\\").replace(/\{/g, "\\{").replace(/\}/g, "\\}");
}
 
function attachmentCodeFor(align) {
  switch (align) {
    case "top-left": return 1;
    case "top-center": return 2;
    case "top-right": return 3;
    case "middle-left": return 4;
    case "center":
    case "middle-center": return 5;
    case "middle-right": return 6;
    case "bottom-left": return 7;
    case "bottom-center": return 8;
    case "bottom-right": return 9;
    default: return 5;
  }
}
 
function emitTextChunks(w, body) {
  const CHUNK = 250;
  if (body.length <= CHUNK) { w.pair(1, body); return; }
  let i = 0;
  while (i + CHUNK < body.length) { w.pair(3, body.substr(i, CHUNK)); i += CHUNK; }
  w.pair(1, body.substr(i));
}
 
// ─── DXF section: OBJECTS ────────────────────────────────────────────────────
// R2000 requires the named-object (root) dictionary. ACAD_GROUP is the one
// child dictionary AutoCAD always expects to exist.
function emitObjects(w, H) {
  w.pair(0, "SECTION");
  w.pair(2, "OBJECTS");
 
  w.pair(0, "DICTIONARY");
  w.pair(5, H.rootDict);
  w.pair(330, 0);
  w.pair(100, "AcDbDictionary");
  w.pair(281, 1);
  w.pair(3, "ACAD_GROUP");
  w.pair(350, H.acadGroup);
  w.pair(3, "ACAD_PLOTSTYLENAME");
  w.pair(350, H.psDict);
 
  w.pair(0, "DICTIONARY");
  w.pair(5, H.acadGroup);
  w.pair(330, H.rootDict);
  w.pair(100, "AcDbDictionary");
  w.pair(281, 1);
 
  // Plot-style-name dictionary (ACDBDICTIONARYWDFLT) + "Normal" placeholder.
  // Every layer's 390 handle points at the placeholder; without this object
  // those references dangle and AutoCAD rejects the drawing.
  w.pair(0, "ACDBDICTIONARYWDFLT");
  w.pair(5, H.psDict);
  w.pair(330, H.rootDict);
  w.pair(100, "AcDbDictionary");
  w.pair(281, 1);
  w.pair(3, "Normal");
  w.pair(350, H.psNormal);
  w.pair(100, "AcDbDictionaryWithDefault");
  w.pair(340, H.psNormal);
 
  w.pair(0, "ACDBPLACEHOLDER");
  w.pair(5, H.psNormal);
  w.pair(330, H.psDict);
 
  w.pair(0, "ENDSEC");
}
 
// ─── Color helpers ───────────────────────────────────────────────────────────
function colorToAci(hex) {
  return ACI_LOOKUP[String(hex).toUpperCase()] || 7;
}
 
function hexToTrueColor(hex) {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex));
  if (!m) return 0;
  return (parseInt(m[1], 16) << 16) | (parseInt(m[2], 16) << 8) | parseInt(m[3], 16);
}
 
// ─── Number formatting ───────────────────────────────────────────────────────
function num(v) {
  if (!Number.isFinite(v)) return "0.0";
  const r = Math.round(v * 1e6) / 1e6;
  if (Math.abs(r) < 1e-6) return "0.0";
  return r.toFixed(6).replace(/\.?0+$/, "");
}
 
function num0(v) {
  return Number.isFinite(v) ? v : 0;
}
 
// ============================================================
// Final pass: validate & repair the group-code stream
// ============================================================
// Runs after every section is emitted but BEFORE the pairs are joined into
// text. Operating on the pair array (instead of re-parsing the finished text)
// is the whole point: a value containing a newline is still repairable here,
// whereas once joined it shifts every following line and silently corrupts the
// entire file — AutoCAD then reports a confusing error at an unrelated line.

const CONTROL_RE = /[\u0000-\u001F\u007F]/g;
// Characters AutoCAD rejects in symbol names (layers, blocks, linetypes).
const NAME_ILLEGAL_RE = /[<>/\\":;?*|,='`]/g;

const FP_SUBCLASS = {
  LINE: "AcDbLine", LWPOLYLINE: "AcDbPolyline", MTEXT: "AcDbMText",
  TEXT: "AcDbText", CIRCLE: "AcDbCircle", ARC: "AcDbArc", POINT: "AcDbPoint",
};
// Structural code-0 values that are not entities.
const FP_STRUCT = new Set(["SECTION", "ENDSEC", "TABLE", "ENDTAB", "BLOCK", "ENDBLK", "EOF"]);

function sanitizeSymbolName(s) {
  let out = String(s == null ? "" : s)
    .replace(CONTROL_RE, " ")
    .replace(NAME_ILLEGAL_RE, "_")
    .replace(/\s+/g, " ")
    .trim();
  if (out.length > 255) out = out.slice(0, 255);
  return out || "0";
}

// Group codes whose value must be a number. Handle-valued codes (5, 105, 330,
// 347, 360, 390) and string codes (0-9, 100, 102) are deliberately excluded.
function isNumericCode(code) {
  const n = Number(code);
  if (!Number.isFinite(n)) return false;
  return (n >= 10 && n <= 59) || (n >= 60 && n <= 79) || (n >= 90 && n <= 99) ||
         (n >= 110 && n <= 149) || (n >= 160 && n <= 179) || (n >= 210 && n <= 239) ||
         (n >= 270 && n <= 299) || (n >= 370 && n <= 389) || (n >= 1010 && n <= 1059);
}

function hexHandle(n) { return n.toString(16).toUpperCase(); }

/**
 * Validate and repair a flat [code, value, code, value, ...] chunk array.
 * Returns { chunks, fixes, warnings }. `fixes` are repairs that were applied;
 * `warnings` are things worth surfacing that were not silently changed.
 */
function finalPass(chunks) {
  const fixes = [];
  const warnings = [];

  // ---- to tuples --------------------------------------------------------
  const P = [];
  for (let i = 0; i + 1 < chunks.length; i += 2) {
    P.push([String(chunks[i]).trim(), chunks[i + 1] == null ? "" : String(chunks[i + 1])]);
  }
  if (chunks.length % 2 !== 0) warnings.push("Odd chunk count — a trailing group code had no value.");

  // ---- 1. value hygiene -------------------------------------------------
  // Strip control characters (newlines above all) and repair non-finite
  // numbers. Must run first: everything below assumes a stable pair stream.
  let ctrlFixed = 0, numFixed = 0;
  for (const p of P) {
    const cleaned = p[1].replace(CONTROL_RE, " ").replace(/[ \t]+/g, " ");
    if (cleaned !== p[1]) { p[1] = cleaned; ctrlFixed++; }
    if (isNumericCode(p[0]) && !Number.isFinite(Number(p[1]))) { p[1] = "0.0"; numFixed++; }
  }
  if (ctrlFixed) fixes.push(`Stripped control characters from ${ctrlFixed} value(s) (would have broken pair alignment).`);
  if (numFixed) fixes.push(`Replaced ${numFixed} non-finite numeric value(s) with 0.`);

  // ---- 2. symbol-name legality -----------------------------------------
  // Layer names (code 2 in a LAYER record) and entity layer refs (code 8) are
  // put through the same pure function, so both sides stay consistent.
  let nameFixed = 0;
  {
    let section = null, table = null, inLayerRec = false;
    for (let i = 0; i < P.length; i++) {
      const [c, v] = P[i];
      if (c === "0") {
        const V = v.toUpperCase();
        if (V === "SECTION") { section = P[i + 1] && P[i + 1][0] === "2" ? P[i + 1][1].toUpperCase() : null; }
        else if (V === "ENDSEC") { section = null; table = null; }
        else if (V === "TABLE") { table = P[i + 1] && P[i + 1][0] === "2" ? P[i + 1][1].toUpperCase() : null; }
        else if (V === "ENDTAB") { table = null; }
        inLayerRec = (section === "TABLES" && table === "LAYER" && V === "LAYER");
        continue;
      }
      if (inLayerRec && c === "2") {
        const s = sanitizeSymbolName(v);
        if (s !== v) { P[i][1] = s; nameFixed++; }
        inLayerRec = false; // only the first code 2 is the record name
      } else if (c === "8" && (section === "ENTITIES" || section === "BLOCKS")) {
        const s = sanitizeSymbolName(v);
        if (s !== v) { P[i][1] = s; nameFixed++; }
      }
    }
  }
  if (nameFixed) fixes.push(`Sanitized ${nameFixed} symbol name(s) containing characters AutoCAD rejects.`);

  // ---- 3. entity structure & degeneracy --------------------------------
  // Backfills subclass markers, recomputes LWPOLYLINE vertex counts, and drops
  // entities that are geometrically meaningless (AutoCAD flags these).
  const dropRanges = [];
  let markerFixed = 0, countFixed = 0;
  const dropped = { LWPOLYLINE: 0, LINE: 0, MTEXT: 0, TEXT: 0 };
  {
    let section = null;
    for (let i = 0; i < P.length; i++) {
      const [c, v] = P[i];
      if (c !== "0") continue;
      const V = v.toUpperCase();
      if (V === "SECTION") { section = P[i + 1] && P[i + 1][0] === "2" ? P[i + 1][1].toUpperCase() : null; continue; }
      if (V === "ENDSEC") { section = null; continue; }
      if (FP_STRUCT.has(V)) continue;
      if (section !== "ENTITIES" && section !== "BLOCKS") continue;

      let end = i + 1;
      while (end < P.length && P[end][0] !== "0") end++;
      const tags = P.slice(i, end);
      const has = (cc, vv) => tags.some(([a, b]) => a === cc && b.trim() === vv);
      const firstVal = (cc) => { const t = tags.find(([a]) => a === cc); return t ? t[1] : null; };

      // subclass markers (defensive — the emitters already write them)
      const sub = FP_SUBCLASS[V];
      if (sub && (!has("100", "AcDbEntity") || !has("100", sub))) { markerFixed++; }

      let drop = false;
      if (V === "LWPOLYLINE") {
        const nVerts = tags.filter(([a]) => a === "10").length;
        const idx90 = tags.findIndex(([a]) => a === "90");
        if (idx90 >= 0 && String(nVerts) !== tags[idx90][1].trim()) { P[i + idx90][1] = String(nVerts); countFixed++; }
        if (nVerts < 2) { drop = true; dropped.LWPOLYLINE++; }
      } else if (V === "LINE") {
        const x1 = Number(firstVal("10")), y1 = Number(firstVal("20"));
        const x2 = Number(firstVal("11")), y2 = Number(firstVal("21"));
        if (x1 === x2 && y1 === y2) { drop = true; dropped.LINE++; }
      } else if (V === "MTEXT" || V === "TEXT") {
        const h = Number(firstVal("40"));
        const body = (firstVal("1") || "") + tags.filter(([a]) => a === "3").map(([, b]) => b).join("");
        if (!Number.isFinite(h) || h <= 0 || body.trim() === "") { drop = true; dropped[V]++; }
      }
      if (drop) dropRanges.push([i, end]);
      i = end - 1;
    }
  }
  if (markerFixed) warnings.push(`${markerFixed} entity/entities were missing a subclass marker.`);
  if (countFixed) fixes.push(`Corrected the vertex count (code 90) on ${countFixed} LWPOLYLINE(s).`);
  for (const [t, n] of Object.entries(dropped)) {
    if (n) fixes.push(`Dropped ${n} degenerate ${t} entit${n === 1 ? "y" : "ies"}.`);
  }
  for (let k = dropRanges.length - 1; k >= 0; k--) P.splice(dropRanges[k][0], dropRanges[k][1] - dropRanges[k][0]);

  // ---- 4. referential integrity: every referenced layer must exist ------
  {
    const defined = new Set();
    const referenced = new Set();
    let layerTabHandle = null, layerEndtabIdx = -1, layerTab70Idx = -1, psHandle = "0";
    let section = null, table = null, inLayerRec = false, layerRecCount = 0;

    for (let i = 0; i < P.length; i++) {
      const [c, v] = P[i];
      if (c === "0") {
        const V = v.toUpperCase();
        if (V === "SECTION") section = P[i + 1] && P[i + 1][0] === "2" ? P[i + 1][1].toUpperCase() : null;
        else if (V === "ENDSEC") { section = null; table = null; }
        else if (V === "TABLE") {
          table = P[i + 1] && P[i + 1][0] === "2" ? P[i + 1][1].toUpperCase() : null;
          if (table === "LAYER") {
            for (let j = i + 1; j < P.length && P[j][0] !== "0"; j++) {
              if (P[j][0] === "5" && layerTabHandle == null) layerTabHandle = P[j][1];
              if (P[j][0] === "70") layerTab70Idx = j;
            }
          }
        } else if (V === "ENDTAB") { if (table === "LAYER") layerEndtabIdx = i; table = null; }
        inLayerRec = (section === "TABLES" && table === "LAYER" && V === "LAYER");
        if (inLayerRec) layerRecCount++;
        continue;
      }
      if (inLayerRec && c === "2") { defined.add(v); inLayerRec = false; }
      if (c === "390" && psHandle === "0") psHandle = v;
      if (c === "8" && (section === "ENTITIES" || section === "BLOCKS")) referenced.add(v);
    }

    const missing = [...referenced].filter((n) => !defined.has(n));
    if (missing.length && layerEndtabIdx >= 0) {
      let maxH = 0x100;
      for (const [c, v] of P) {
        if (c === "5" || c === "105") { const n = parseInt(v, 16); if (Number.isFinite(n) && n > maxH) maxH = n; }
      }
      const rec = [];
      for (const name of missing) {
        rec.push(["0", "LAYER"], ["5", hexHandle(++maxH)], ["330", layerTabHandle == null ? "0" : layerTabHandle],
                 ["100", "AcDbSymbolTableRecord"], ["100", "AcDbLayerTableRecord"], ["2", name],
                 ["70", "0"], ["62", "7"], ["6", "CONTINUOUS"], ["370", "-3"], ["390", psHandle]);
      }
      P.splice(layerEndtabIdx, 0, ...rec);
      if (layerTab70Idx >= 0) P[layerTab70Idx][1] = String(layerRecCount + missing.length);
      fixes.push(`Added ${missing.length} LAYER record(s) referenced by entities but absent from the table: ${missing.join(", ")}.`);
    } else if (missing.length) {
      warnings.push(`${missing.length} layer(s) referenced by entities are not defined and the LAYER table could not be located.`);
    }
  }

  // ---- 5. handle integrity + $HANDSEED ---------------------------------
  {
    const seen = new Set();
    let maxH = 0x100, dupes = 0, sec = null;
    for (let i = 0; i < P.length; i++) {
      const p = P[i];
      // $HANDSEED in the HEADER is itself written as a code 5; scanning it
      // as a handle would make the seed chase its own value.
      if (p[0] === "0") {
        const V = p[1].toUpperCase();
        if (V === "SECTION") sec = P[i + 1] && P[i + 1][0] === "2" ? P[i + 1][1].toUpperCase() : null;
        else if (V === "ENDSEC") sec = null;
        continue;
      }
      if (sec === "HEADER") continue;
      if (p[0] !== "5" && p[0] !== "105") continue;
      let n = parseInt(p[1], 16);
      if (!Number.isFinite(n) || n <= 0) n = NaN;
      if (Number.isNaN(n) || seen.has(p[1])) { dupes++; p[1] = hexHandle(++maxH); }
      seen.add(p[1]);
      const m = parseInt(p[1], 16);
      if (Number.isFinite(m) && m > maxH) maxH = m;
    }
    if (dupes) fixes.push(`Reassigned ${dupes} duplicate or invalid handle(s).`);
    const iSeed = P.findIndex(([c, v]) => c === "9" && v === "$HANDSEED");
    if (iSeed >= 0 && P[iSeed + 1] && P[iSeed + 1][0] === "5") {
      const cur = parseInt(P[iSeed + 1][1], 16);
      if (!Number.isFinite(cur) || cur <= maxH) {
        P[iSeed + 1][1] = hexHandle(maxH + 1);
        fixes.push("Raised $HANDSEED above the highest handle in use.");
      }
    } else {
      warnings.push("$HANDSEED not found in HEADER.");
    }
  }

  // ---- 6. structural balance + terminator ------------------------------
  {
    let depth = 0, tab = 0, eof = 0;
    for (const [c, v] of P) {
      if (c !== "0") continue;
      const V = v.toUpperCase();
      if (V === "SECTION") depth++;
      else if (V === "ENDSEC") depth--;
      else if (V === "TABLE") tab++;
      else if (V === "ENDTAB") tab--;
      else if (V === "EOF") eof++;
    }
    while (tab > 0) { P.push(["0", "ENDTAB"]); tab--; fixes.push("Closed an unterminated TABLE."); }
    while (depth > 0) { P.push(["0", "ENDSEC"]); depth--; fixes.push("Closed an unterminated SECTION."); }
    if (depth < 0 || tab < 0) warnings.push("More ENDSEC/ENDTAB markers than opening tags.");
    if (eof === 0) { P.push(["0", "EOF"]); fixes.push("Appended the missing EOF marker."); }
    else if (eof > 1) warnings.push(`${eof} EOF markers present.`);
  }

  // ---- flatten ----------------------------------------------------------
  const out = [];
  for (const [c, v] of P) { out.push(c); out.push(v); }
  return { chunks: out, fixes, warnings };
}

// ─── DxfWriter: group-code-pair writer with a shared hex handle counter ───────
class DxfWriter {
  constructor(shareFrom) {
    this._chunks = [];
    // Share the handle counter with another writer so handles stay globally
    // unique across HEADER/body writers.
    this._seed = shareFrom ? shareFrom._seed : { v: 0x100 };
  }
  handle() {
    const h = this._seed.v.toString(16).toUpperCase();
    this._seed.v += 1;
    return h;
  }
  peekSeed() {
    return this._seed.v.toString(16).toUpperCase();
  }
  pair(code, value) {
    this._chunks.push(String(code));
    this._chunks.push(value == null ? "" : String(value));
  }
  toString() {
    return this._chunks.join(DXF_EOL) + (this._chunks.length ? DXF_EOL : "");
  }
}
 
// ============================================================
// Self-test
// ============================================================
export function _testOutput() {
  let pass = 0, fail = 0;
  const ok = (cond, label) => {
    if (cond) { pass++; console.log(`[output] ${label}: PASS`); }
    else { fail++; console.log(`[output] ${label}: FAIL`); }
  };
  const includes = (txt, needle) => txt.indexOf(needle) !== -1;
  const countSubstr = (txt, needle) => {
    let n = 0, i = 0;
    while ((i = txt.indexOf(needle, i)) !== -1) { n++; i += needle.length; }
    return n;
  };
 
  const makeDrawing = (overrides = {}) => ({
    storeyName: "GF", filename: "test.dxf", finalized: true,
    bbox: [0, 0, 1000, 1000],
    transform: { shiftX: 0, shiftY: 0, scale: 1 },
    outputConfig: { units: "mm", origin: "storey", mode: "model" },
    layers: new Map([
      ["0", { name: "0", color: "#000000", lineweight: -3 }],
      ["A-WALL", { name: "A-WALL", color: "#FF0000", lineweight: 25 }],
      ["A-AREA", { name: "A-AREA", color: "#FF00FF", lineweight: 13 }],
    ]),
    lines: [
      { layer: "A-WALL", a: [0, 0], b: [100, 0] },
      { layer: "A-WALL", a: [100, 0], b: [100, 100] },
    ],
    polylines: [
      { layer: "A-AREA", points: [[0, 0], [50, 0], [50, 50], [0, 50]], closed: true },
    ],
    texts: [
      { layer: "A-AREA", position: { x: 25, y: 25 }, lines: ["101 Conf", "24.56 m²"], height: 200, align: "center" },
    ],
    ...overrides,
  });
 
  {
    const dxf = drawingToDxf(makeDrawing());
    ok(dxf.length > 100, "returns substantial text");
    ok(includes(dxf, "AC1015"), "declares R2000 (AC1015)");
    ok(includes(dxf, "$HANDSEED"), "has $HANDSEED");
    ok(includes(dxf, "\r\nHEADER\r\n"), "HEADER section");
    ok(includes(dxf, "\r\nTABLES\r\n"), "TABLES section");
    ok(includes(dxf, "\r\nBLOCKS\r\n"), "BLOCKS section");
    ok(includes(dxf, "\r\nENTITIES\r\n"), "ENTITIES section");
    ok(includes(dxf, "\r\nOBJECTS\r\n"), "OBJECTS section");
    ok(includes(dxf, "*Model_Space"), "model space block");
    ok(includes(dxf, "BLOCK_RECORD"), "block record table");
    ok(dxf.trim().endsWith("EOF"), "ends with EOF");
  }
  {
    const dxf = drawingToDxf(makeDrawing());
    ok(countSubstr(dxf, "\r\nLINE\r\n") === 2, "2 LINE entities");
    ok(countSubstr(dxf, "\r\nLWPOLYLINE\r\n") === 1, "1 LWPOLYLINE");
    ok(countSubstr(dxf, "\r\nMTEXT\r\n") === 1, "1 MTEXT");
    ok(includes(dxf, "101 Conf\\P24.56 m²"), "MTEXT lines joined by \\P");
  }
  {
    // Handle uniqueness + $HANDSEED sanity (walk code/value pairs by index).
    const dxf = drawingToDxf(makeDrawing());
    const lines = dxf.split("\r\n");
    if (lines[lines.length - 1] === "") lines.pop();
    const handles = [];
    let seedVal = null, seedIdx = -1;
    for (let i = 0; i < lines.length; i += 2) {
      const code = lines[i], val = lines[i + 1];
      if (code === "9" && val === "$HANDSEED") { seedVal = lines[i + 3]; seedIdx = i + 2; continue; }
      if (i === seedIdx) continue; // the $HANDSEED value itself
      if (code === "5" || code === "105") handles.push(val);
    }
    ok(handles.length > 5, "handles present on records/entities");
    ok(new Set(handles).size === handles.length, "all handles unique");
    const maxUsed = Math.max(...handles.map((h) => parseInt(h, 16)));
    ok(parseInt(seedVal, 16) > maxUsed, "$HANDSEED greater than every used handle");
  }
  {
    ok(colorToAci("#FF0000") === 1, "red → ACI 1");
    ok(hexToTrueColor("#00FF00") === 0x00FF00, "green true color");
    ok(num(1.5) === "1.5", "num(1.5)");
    ok(num(0) === "0.0", "num(0)");
    ok(sanitizeFilename("a/b:c.dxf") === "a_b_c.dxf", "sanitize filename");
    ok(attachmentCodeFor("center") === 5, "center → 5");
    ok(escapeMtext("a{b}") === "a\\{b\\}", "mtext escape");
  }
 
  console.log(`[output] ${pass}/${pass + fail} tests passed`);
  return { pass, fail };
}