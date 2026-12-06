// ============================================================
// qcp-ifctext.js — IFC STEP text parser (no engine, no DOM)
// ============================================================
// Rapidly tokenizes a raw IFC-SPF (.ifc) file into an in-memory
// entity map WITHOUT loading any 3D geometry. This is the fast
// path behind the audit table: attributes appear in well under a
// second, geometry is never touched.
//
// Ported and cleaned from the IFC_Audit_IDS PoC. All UI/DOM side
// effects (button enabling, status logging, info-card writes) were
// stripped out — this module is pure. Wire those up in the
// integration layer instead.
//
// PUBLIC API
//   tokenizeIFC(text)              -> string[]   statements split on ';'
//   parseArgs(str)                 -> string[]   top-level args, depth-aware
//   decodeIfcString(str)           -> string     \X2\..\X0\ + \X\xx decoding
//   encodeIfcString(str)           -> string     inverse, for re-export
//   extractPropertyValue(valStr)   -> string     unwrap TYPE('value')
//   getPropertiesFromPset(pset, name, entities) -> { "PSET:::PROP": value }
//   parseIfc(text)                 -> Model       the orchestrator
//
// Model shape returned by parseIfc():
//   {
//     entities:       Map<number, {id, type, argsString, raw}>,
//     allRels:        number[],                  // IFCRELDEFINESBYPROPERTIES ids
//     classToPsets:   { ALL_CLASSES:Set<string>, [CLASS]:Set<string> },
//     classInstances: { [CLASS]: Set<number> },  // element ids per class
//     meta:           { modelName, timestamp, schema, application,
//                       person, units, projectName, x, y, z,
//                       coordinationPoint }
//   }
// ============================================================

const QUANTITY_TYPES = [
  "IFCQUANTITYLENGTH",
  "IFCQUANTITYAREA",
  "IFCQUANTITYVOLUME",
  "IFCQUANTITYCOUNT",
  "IFCQUANTITYWEIGHT",
  "IFCQUANTITYTIME",
];

// ------------------------------------------------------------
// Tokenizer — split the file into statements on top-level ';',
// respecting string literals and /* block comments */.
// ------------------------------------------------------------
export function tokenizeIFC(text) {
  const stmts = [];
  let start = 0,
    inString = false,
    inComment = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (!inComment && !inString && char === "/" && text[i + 1] === "*") {
      inComment = true;
      i++;
      continue;
    }
    if (inComment && char === "*" && text[i + 1] === "/") {
      inComment = false;
      i++;
      continue;
    }
    if (!inComment) {
      if (char === "'") inString = !inString;
      else if (char === ";" && !inString) {
        stmts.push(text.substring(start, i));
        start = i + 1;
      }
    }
  }
  if (start < text.length) {
    const remainder = text.substring(start).trim();
    if (remainder) stmts.push(remainder);
  }
  return stmts;
}

// ------------------------------------------------------------
// Argument splitter — splits on top-level ',' only, so nested
// lists ( ... ) and quoted strings stay intact.
// ------------------------------------------------------------
export function parseArgs(str) {
  const args = [];
  let start = 0,
    depth = 0,
    inString = false;
  for (let i = 0; i < str.length; i++) {
    const char = str[i];
    if (char === "'") inString = !inString;
    else if (!inString) {
      if (char === "(") depth++;
      else if (char === ")") depth--;
      else if (char === "," && depth === 0) {
        args.push(str.substring(start, i).trim());
        start = i + 1;
      }
    }
  }
  if (start < str.length) {
    const remainder = str.substring(start).trim();
    if (remainder) args.push(remainder);
  }
  return args;
}

// ------------------------------------------------------------
// IFC string codec. IFC stores non-ASCII as \X2\<hex16..>\X0\
// (UTF-16) or \X\<hex8> (ISO-8859-1). Decode on read, encode on
// write so round-trips through the table stay lossless.
// ------------------------------------------------------------
export function decodeIfcString(str) {
  if (!str || typeof str !== "string") return str;
  // 16-bit unicode runs
  str = str.replace(/\\X2\\(.*?)\\X0\\/g, (m, hexStr) => {
    let res = "";
    for (let i = 0; i < hexStr.length; i += 4) {
      res += String.fromCharCode(parseInt(hexStr.substr(i, 4), 16));
    }
    return res;
  });
  // 8-bit ISO-8859-1
  str = str.replace(/\\X\\([0-9A-Fa-f]{2})/g, (m, hex) =>
    String.fromCharCode(parseInt(hex, 16)),
  );
  return str;
}

export function encodeIfcString(str) {
  if (!str || typeof str !== "string") return str;
  let res = "";
  let inUnicode = false;
  for (let i = 0; i < str.length; i++) {
    const charCode = str.charCodeAt(i);
    if (charCode > 126 || charCode < 32) {
      if (!inUnicode) {
        res += "\\X2\\";
        inUnicode = true;
      }
      res += charCode.toString(16).toUpperCase().padStart(4, "0");
    } else {
      if (inUnicode) {
        res += "\\X0\\";
        inUnicode = false;
      }
      res += str[i];
    }
  }
  if (inUnicode) res += "\\X0\\";
  return res;
}

// Unwrap a STEP value token: IFCLABEL('Foo') -> Foo, 'Bar' -> Bar.
export function extractPropertyValue(valStr) {
  if (!valStr || valStr === "$") return "";
  const match = valStr.match(/^[A-Z0-9_]+\((.*)\)$/);
  let inner = match ? match[1] : valStr;
  if (inner.startsWith("'") && inner.endsWith("'")) {
    inner = inner.substring(1, inner.length - 1);
  }
  return decodeIfcString(inner);
}

// ------------------------------------------------------------
// Direct IFC attributes as a virtual pset named "Attributes".
// These live positionally on the entity itself (IFC EXPRESS arg
// order), not under any IfcPropertySet, so the pset-driven table
// and pickers never saw them (e.g. IFCSPACE.LongName). Common
// classes only, by design:
//   IfcRoot:    0 GlobalId, 2 Name, 3 Description
//   IfcObject:  4 ObjectType (skipped on *TYPE/*STYLE entities,
//               where arg 4 is ApplicableOccurrence)
//   spatial:    7 LongName   IFCPROJECT: 5 LongName, 6 Phase
//   elements:   7 Tag (quoted-string check filters classes whose
//               arg 7 is a list/ref, e.g. IfcGrid.UAxes)
// ------------------------------------------------------------
export const DIRECT_ATTR_PSET = "Attributes";

const SPATIAL_LONGNAME_CLASSES = new Set([
  "IFCSITE",
  "IFCBUILDING",
  "IFCBUILDINGSTOREY",
  "IFCSPACE",
  "IFCSPATIALZONE",
  "IFCEXTERNALSPATIALELEMENT",
  "IFCFACILITY",
  "IFCFACILITYPART",
  "IFCBRIDGE",
  "IFCROAD",
  "IFCRAILWAY",
  "IFCMARINEFACILITY",
]);

// -> { "Attributes:::Name": value, ... } — only filled, quoted-string args.
export function getDirectAttributes(ent) {
  const out = {};
  if (!ent || !ent.argsString) return out;
  const args = parseArgs(ent.argsString);
  const str = (i) => {
    const a = args[i];
    if (!a || a === "$" || a[0] !== "'") return "";
    return decodeIfcString(a.replace(/^'|'$/g, ""));
  };
  const put = (name, v) => {
    if (v !== "") out[`${DIRECT_ATTR_PSET}:::${name}`] = v;
  };
  put("GlobalId", str(0));
  put("Name", str(2));
  put("Description", str(3));
  const isTypeEnt = /(TYPE|STYLE)$/.test(ent.type);
  if (!isTypeEnt) put("ObjectType", str(4));
  if (ent.type === "IFCPROJECT") {
    put("LongName", str(5));
    put("Phase", str(6));
  } else if (SPATIAL_LONGNAME_CLASSES.has(ent.type)) {
    put("LongName", str(7));
  } else {
    put("Tag", str(7));
  }
  return out;
}

// ------------------------------------------------------------
// Pull "PSET:::PROP" -> value pairs out of one IfcPropertySet or
// IfcElementQuantity entity. `entities` is the parsed Map.
// ------------------------------------------------------------
export function getPropertiesFromPset(psetEnt, psetName, entities) {
  const props = {};
  const args = parseArgs(psetEnt.argsString);
  // IfcPropertySet.HasProperties is arg #4; IfcElementQuantity.Quantities is arg #5.
  const propIdsStr =
    psetEnt.type === "IFCPROPERTYSET" && args.length >= 5
      ? args[4]
      : psetEnt.type === "IFCELEMENTQUANTITY" && args.length >= 6
        ? args[5]
        : "";
  if (!propIdsStr) return props;

  propIdsStr
    .replace(/[()]/g, "")
    .split(",")
    .map((s) => parseInt(s.replace(/[^0-9]/g, "")))
    .filter((n) => !isNaN(n))
    .forEach((pId) => {
      const propEnt = entities.get(pId);
      if (!propEnt) return;
      const pArgs = parseArgs(propEnt.argsString);
      if (propEnt.type === "IFCPROPERTYSINGLEVALUE" && pArgs.length >= 3) {
        const key = `${psetName}:::${pArgs[0].replace(/^'|'$/g, "")}`;
        props[key] = extractPropertyValue(pArgs[2]);
      } else if (QUANTITY_TYPES.includes(propEnt.type) && pArgs.length >= 4) {
        const key = `${psetName}:::${pArgs[0].replace(/^'|'$/g, "")}`;
        props[key] = extractPropertyValue(pArgs[3]);
      }
    });
  return props;
}

// ------------------------------------------------------------
// parseIfc — the orchestrator. Pure: returns a Model, no DOM.
// ------------------------------------------------------------
export function parseIfc(text) {
  const statements = tokenizeIFC(text);
  const entities = new Map();
  const allRels = [];
  const classToPsets = { ALL_CLASSES: new Set() };
  const classInstances = {};
  const meta = {
    modelName: "",
    timestamp: "",
    schema: "",
    application: "",
    person: "Unknown",
    units: "Unknown",
    projectName: "",
    x: "0.000",
    y: "0.000",
    z: "0.000",
    coordinationPoint: "",
  };

  // --- Pass A: header + entity registration -------------------
  for (let i = 0; i < statements.length; i++) {
    const stmt = statements[i].trim();
    if (!stmt) continue;

    if (stmt.startsWith("FILE_NAME")) {
      const inner = stmt.substring(stmt.indexOf("(") + 1, stmt.lastIndexOf(")"));
      const a = parseArgs(inner);
      if (a.length > 0) meta.modelName = a[0].replace(/'/g, "");
      if (a.length > 1) meta.timestamp = a[1].replace(/'/g, "");
    } else if (stmt.startsWith("FILE_SCHEMA")) {
      const inner = stmt.substring(stmt.indexOf("(") + 1, stmt.lastIndexOf(")"));
      const a = parseArgs(inner);
      if (a.length > 0) meta.schema = a[0].replace(/[()']/g, "");
    }

    if (!stmt.startsWith("#")) continue;

    const firstParen = stmt.indexOf("(");
    const lastParen = stmt.lastIndexOf(")");
    if (firstParen === -1 || lastParen === -1) continue;

    const leftPart = stmt.substring(0, firstParen).trim();
    const eqIndex = leftPart.indexOf("=");
    if (eqIndex === -1) continue;

    const idStr = leftPart.substring(0, eqIndex).trim();
    const typeStr = leftPart.substring(eqIndex + 1).trim();
    if (!idStr.startsWith("#")) continue;

    const id = parseInt(idStr.substring(1));
    const type = typeStr.toUpperCase();
    const argsString = stmt.substring(firstParen + 1, lastParen);
    entities.set(id, { id, type, argsString, raw: stmt });

    // Header-ish metadata harvested inline (cheap, one pass).
    if (type === "IFCRELDEFINESBYPROPERTIES") {
      allRels.push(id);
    } else if (type === "IFCAPPLICATION") {
      const a = parseArgs(argsString);
      if (a.length >= 3) meta.application = a[2].replace(/^'|'$/g, "");
    } else if (type === "IFCPERSON") {
      const a = parseArgs(argsString);
      if (a.length >= 3) {
        const given = a[2] !== "$" ? a[2].replace(/^'|'$/g, "") : "";
        const family = a[1] !== "$" ? a[1].replace(/^'|'$/g, "") : "";
        const fullName = `${given} ${family}`.trim();
        if (fullName && meta.person === "Unknown") meta.person = fullName;
      }
    } else if (type === "IFCSITE") {
      const a = parseArgs(argsString);
      if (a.length >= 12) {
        const elevRaw = a[11] !== "$" ? a[11] : "0";
        const elevNum = parseFloat(elevRaw);
        const elevFmt = !isNaN(elevNum) ? elevNum.toFixed(3) : "0.000";
        meta.x = a[9] !== "$" ? a[9] : "0.000";
        meta.y = a[10] !== "$" ? a[10] : "0.000";
        meta.z = elevFmt;
        meta.coordinationPoint = `Lat: ${meta.x}, Long: ${meta.y}, Elev: ${elevFmt}`;
      }
    } else if (type === "IFCPROJECT") {
      const a = parseArgs(argsString);
      if (a.length >= 6 && a[5] !== "$") {
        meta.projectName = a[5].replace(/^'|'$/g, "");
      } else if (a.length >= 3 && a[2] !== "$") {
        meta.projectName = a[2].replace(/^'|'$/g, "");
      } else {
        meta.projectName = "Unnamed Project";
      }
    } else if (type === "IFCSIUNIT") {
      const a = parseArgs(argsString);
      if (a.length >= 4 && a[1] === ".LENGTHUNIT.") {
        const prefix = a[2];
        const name = a[3];
        if (name === ".METRE.") {
          meta.units =
            prefix === ".MILLI."
              ? "Millimeters"
              : prefix === ".CENTI."
                ? "Centimeters"
                : "Meters";
        } else if (name === ".FOOT.") meta.units = "Feet";
        else if (name === ".INCH.") meta.units = "Inches";
      }
    }
  }

  // --- Pass B: resolve pset links into class indexes ----------
  allRels.forEach((relId) => {
    const rel = entities.get(relId);
    const args = parseArgs(rel.argsString);
    if (args.length < 6) return;

    const relatedStr = args[4];
    const psetRefStr = args[5];
    const rootRefId = parseInt(psetRefStr.replace(/[^0-9]/g, ""));
    const rootRef = entities.get(rootRefId);
    const psetsToCheck = [];

    if (rootRef) {
      if (
        rootRef.type === "IFCPROPERTYSET" ||
        rootRef.type === "IFCELEMENTQUANTITY"
      ) {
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
              if (
                inner &&
                (inner.type === "IFCPROPERTYSET" ||
                  inner.type === "IFCELEMENTQUANTITY")
              ) {
                psetsToCheck.push(inner);
              }
            });
        }
      }
    }

    psetsToCheck.forEach((pset) => {
      const psetArgs = parseArgs(pset.argsString);
      if (psetArgs.length < 3) return;
      let psetName = decodeIfcString(psetArgs[2].replace(/^'|'$/g, ""));
      if (psetName === "$") psetName = `[Unnamed ${pset.type} #${pset.id}]`;
      classToPsets.ALL_CLASSES.add(psetName);

      relatedStr
        .replace(/[()]/g, "")
        .split(",")
        .map((s) => parseInt(s.replace(/[^0-9]/g, "")))
        .filter((n) => !isNaN(n))
        .forEach((rId) => {
          const obj = entities.get(rId);
          if (!obj) return;
          if (!classToPsets[obj.type]) classToPsets[obj.type] = new Set();
          classToPsets[obj.type].add(psetName);
          if (!classInstances[obj.type]) classInstances[obj.type] = new Set();
          classInstances[obj.type].add(rId);
        });
    });
  });

  // Every class exposes the virtual "Attributes" pset (direct
  // IFC attributes); pickers list it alongside real psets.
  classToPsets.ALL_CLASSES.add(DIRECT_ATTR_PSET);
  for (const cls of Object.keys(classInstances)) {
    if (!classToPsets[cls]) classToPsets[cls] = new Set();
    classToPsets[cls].add(DIRECT_ATTR_PSET);
  }

  return { entities, allRels, classToPsets, classInstances, meta };
}
