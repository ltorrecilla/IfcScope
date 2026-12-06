// ============================================================
// coo-project.js — Coordination: project layer (Phase 2c)
// ------------------------------------------------------------
// A "project" is the container for a federated session: a name,
// the shared georeference offset, and the list of models seen.
// It supplies ONE session key ("project:<name>") so the External
// Data overlay stops being keyed by the first file's name, and it
// persists the project offset so re-loads and fragment caches
// keep a DETERMINISTIC rebase across sessions.
//
// Storage: localStorage["coo_projects"] =
//   { [name]: { name, createdAt, lastOpened, offset:[x,y,z]|null,
//               models: [fileName...], info:{guid,number,title,client,
//               address,type,meId}, contacts:[...], trash:[...],
//               expectedModels:[{fileName,tag}] } }
// localStorage["coo_model_tags"] = { [baseFileName]: "ARC" } (global:
//   discipline choice remembered across sessions and projects)
//
// Model pose in PROJECT MODE (v9): the project log is the truth.
//   window.__cdeCtx.poses = { modelPath: pose | null } (model.pose events,
//   reduced by js/liteaeco-ltc.js; a coordination pack carries its own).
//   poseOf: the logged pose wins; no log entry -> this browser's record.
//   setPose: always this browser's record; an ADMIN also writes model.pose
//   to the project log (project-wide). Others get a one-time notice.
//
// Exposes window.__cooProject; main.js imports and initializes.
// ============================================================

export const COO_BUILD = 9; // v9: project-wide pose (log model.pose, admins write; packs carry it); v8: pose scale (unit fixes) + workbook Scale column, comma decimals read; v7: per-file pose (x,y,z,rot) on expectedModels + workbook columns
const SHARED_TOOL_ID = "ifc-audit";
const TAG_KEY = "coo_model_tags";
// pre-project info edits (dropzone bar before any model load): ONE global
// draft slot, flushed into whichever project opens next, then cleared —
// setInfo used to return false silently and the edits were simply lost
const PENDING_INFO_KEY = "coo_pending_info";
const ME_KEY = "coo_me_hint";

// Shared cross-tool registry (js/project-registry.js, IndexedDB
// "liteaeco-shared"): feature-detected via window.liteAECO?.projects.
// Local localStorage registry stays authoritative for the session; the
// shared store is mirrored on setInfo/ensureGuid and read on open() to
// fill empty fields by guid. Same meta keys: guid, number, title,
// client, address, type.
//
// Shared project-info contract (Responsibility Matrix app, INFO sheet):
//   --- PROJECT --- / Project Number: / Project Title: / Client: /
//   Address: / Project Type: / Project GUID:
// Shared CONTACTS contract: 31 header labels, "-" for empty cells,
// Status column (Active | Archived), RASCI Matrix (Yes | No).
export const CONTACT_HEADERS = [
  "ID", "Employee Code", "Employee Number", "Name", "Company", "Employee Type",
  "Role", "Teams", "Contact Mail", "Contact Phone",
  "Department", "Reporting to", "Manager Mail", "Assistant",
  "Location", "Campus", "Building", "Floor", "Hood",
  "Starting Date", "Percentage", "Cost Center", "Cost / Hour",
  "Skills", "In contact with", "Influence", "Engagement",
  "Meeting participation", "RASCI Matrix", "Comments", "Status",
];
export const PROJECT_INFO_LABELS = {
  number: "Project Number:",
  title: "Project Title:",
  client: "Client:",
  address: "Address:",
  type: "Project Type:",
  guid: "Project GUID:",
};

function newUuid() {
  return crypto.randomUUID ? crypto.randomUUID() : "c" + Math.random().toString(36).slice(2);
}
function readJson(key) {
  try {
    return JSON.parse(localStorage.getItem(key) || "{}") || {};
  } catch {
    return {};
  }
}
function writeJson(key, v) {
  try {
    localStorage.setItem(key, JSON.stringify(v));
  } catch (err) {
    console.warn("[Project] write failed", key, err);
  }
}
const LABEL_EXPECTED = "--- EXPECTED MODELS ---";
const EXPECTED_HEADERS = ["File name", "Discipline", "X (m)", "Y (m)", "Z (m)", "Rotation (deg)", "Scale"];
const POSE_KEYS = ["x", "y", "z", "rot", "scale"];
function hasPoseKeys(m) {
  return !!m && POSE_KEYS.some((k) => m[k] !== undefined && m[k] !== null && m[k] !== "");
}
// numbers from fields / workbooks: "0,005" (comma decimals) reads as 0.005
function poseNum(v) {
  if (typeof v === "number") return v;
  const n = Number(String(v ?? "").trim().replace(",", "."));
  return Number.isFinite(n) ? n : 0;
}
// -> {x,y,z,rot[,scale]} rounded to 1e-6, or null when absent / identity.
// scale (v8) is written only when it is not 1: older projects unchanged.
function normPose(m) {
  if (!hasPoseKeys(m)) return null;
  const r = (v) => Math.round(poseNum(v) * 1e6) / 1e6;
  const p = { x: r(m.x), y: r(m.y), z: r(m.z), rot: r(m.rot) };
  const sRaw = m.scale === undefined || m.scale === null || m.scale === "" ? 1 : poseNum(m.scale);
  const s = sRaw > 0 ? Math.round(sRaw * 1e9) / 1e9 : 1;
  if (s !== 1) p.scale = s;
  return p.x === 0 && p.y === 0 && p.z === 0 && p.rot === 0 && !p.scale ? null : p;
}

const REG_KEY = "coo_projects";
const MAX_RECENT = 12;

function readReg() {
  try {
    return JSON.parse(localStorage.getItem(REG_KEY) || "{}") || {};
  } catch {
    return {};
  }
}
function writeReg(reg) {
  try {
    localStorage.setItem(REG_KEY, JSON.stringify(reg));
  } catch (err) {
    console.warn("[Project] registry write failed", err);
  }
}

// "0233-GPAG-NCP-AA-AR-02.ifc" -> "0233-GPAG-NCP-AA-AR-02"
function baseName(fileName) {
  return String(fileName || "")
    .replace(/\.[^.]+$/, "")
    .trim() || "Project";
}

function sharedRegistry() {
  const r = typeof window !== "undefined" ? window.liteAECO?.projects : null;
  return r && typeof r.save === "function" ? r : null;
}

/* ---- project-wide pose (v9) ----
 * The project model path of a loaded file name (project mode / pack), or
 * null in scratch mode. Same name first, then the same base name. */
function cdeCtx() {
  return typeof window !== "undefined" ? window.__cdeCtx || null : null;
}
function cdeModelPath(fileName) {
  const ctx = cdeCtx();
  if (!ctx || !Array.isArray(ctx.models) || !fileName) return null;
  const hit = ctx.models.find((md) => md && md.file && md.file.name === fileName)
    || ctx.models.find((md) => md && md.file && baseName(md.file.name) === baseName(fileName));
  return hit ? hit.path : null;
}
let poseNoticeShown = false;

export function initCooProjects() {
  let currentName = null;

  const api = {
    get currentName() {
      return currentName;
    },
    current() {
      if (!currentName) return null;
      return readReg()[currentName] || null;
    },
    // session slot key for the External Data overlay (and future modules)
    sessionKey() {
      return currentName ? "project:" + currentName : null;
    },
    open(name) {
      const n = String(name || "").trim();
      if (!n) return null;
      const reg = readReg();
      if (!reg[n]) {
        reg[n] = {
          name: n,
          createdAt: Date.now(),
          lastOpened: Date.now(),
          offset: null,
          models: [],
        };
      } else {
        reg[n].lastOpened = Date.now();
      }
      writeReg(reg);
      currentName = n;
      window.dispatchEvent(
        new CustomEvent("coo-project-changed", { detail: { name: n } }),
      );
      api.hydrateFromShared();
      // pre-project edits win over stored info: they are the user's most
      // recent intent (typed on the dropzone moments ago)
      api.flushPendingInfo();
      return reg[n];
    },
    // apply + clear the global pre-project info draft (no-op when empty)
    flushPendingInfo() {
      const draft = readJson(PENDING_INFO_KEY);
      if (!draft || !Object.keys(draft).length) return false;
      try {
        localStorage.removeItem(PENDING_INFO_KEY);
      } catch { /* best effort */ }
      return api.setInfo(draft);
    },
    // ---------- shared cross-tool registry (window.liteAECO.projects) ----------
    // Mirror current info to the shared store. Fire-and-forget; no-op
    // without the registry script or without any content.
    mirrorToShared() {
      const sr = sharedRegistry();
      if (!sr || !currentName) return Promise.resolve(null);
      const i = api.getInfo();
      const meta = { guid: i.guid, number: i.number, title: i.title, client: i.client, address: i.address, type: i.type };
      return Promise.resolve()
        .then(() => sr.save(meta, SHARED_TOOL_ID))
        .then((rec) => {
          // registry may mint a guid when we had none: keep it
          if (rec && rec.guid && !i.guid) {
            const reg = readReg();
            const p = reg[currentName];
            if (p) { p.info = { ...(p.info || {}), guid: rec.guid }; writeReg(reg); }
          }
          return rec || null;
        })
        .catch((err) => { console.warn("[Project] shared registry save failed", err); return null; });
    },
    // Fill EMPTY local fields from the shared record (matched by guid).
    // Resolves with the applied patch or null.
    hydrateFromShared() {
      const sr = sharedRegistry();
      if (!sr || !currentName) return Promise.resolve(null);
      const guid = api.getInfo().guid;
      if (!guid) return Promise.resolve(null);
      return Promise.resolve()
        .then(() => sr.get(guid))
        .then((rec) => {
          if (!rec) return null;
          const cur = api.getInfo();
          const patch = {};
          ["number", "title", "client", "address", "type"].forEach((k) => {
            const v = String(rec[k] || "").trim();
            if (v && !String(cur[k] || "").trim()) patch[k] = v;
          });
          if (!Object.keys(patch).length) return null;
          const reg = readReg();
          const p = reg[currentName];
          if (!p) return null;
          p.info = { ...(p.info || {}), ...patch };
          writeReg(reg);
          window.dispatchEvent(new CustomEvent("coo-contacts-changed"));
          return patch;
        })
        .catch((err) => { console.warn("[Project] shared registry read failed", err); return null; });
    },
    // Known projects across liteAECO tools, newest first ([] without registry).
    listShared() {
      const sr = sharedRegistry();
      if (!sr) return Promise.resolve([]);
      return Promise.resolve().then(() => sr.list()).catch(() => []);
    },
    // Rename the current project. Re-keys the local registry, migrates the
    // External Data overlay slot, and emits "coo-project-renamed"
    // { oldKey, newKey, oldName, newName } so IndexedDB stores (BCF,
    // clash) can re-key their records. Returns true on success; false
    // when no project is open, the name is empty/unchanged, or taken.
    rename(newName) {
      const n = String(newName || "").trim();
      if (!currentName || !n || n === currentName) return false;
      const reg = readReg();
      if (reg[n]) return false;   // never merge two projects silently
      const p = reg[currentName];
      if (!p) return false;
      const oldName = currentName;
      const oldKey = "project:" + oldName;
      const newKey = "project:" + n;
      delete reg[oldName];
      p.name = n;
      p.lastOpened = Date.now();
      p.info = { ...(p.info || {}) };
      if (p.info.title === oldName) p.info.title = n;   // auto-title follows
      reg[n] = p;
      writeReg(reg);
      currentName = n;
      try {
        const P = "ext_overlay:";
        const v = localStorage.getItem(P + oldKey);
        if (v != null && localStorage.getItem(P + newKey) == null) {
          localStorage.setItem(P + newKey, v);
          localStorage.removeItem(P + oldKey);
        }
      } catch { /* quota / privacy mode */ }
      window.dispatchEvent(new CustomEvent("coo-project-renamed", {
        detail: { oldKey, newKey, oldName, newName: n },
      }));
      window.dispatchEvent(new CustomEvent("coo-project-changed", { detail: { name: n } }));
      window.dispatchEvent(new CustomEvent("coo-contacts-changed"));
      api.mirrorToShared();
      return true;
    },
    // no explicit project yet: find the project this file belongs to.
    // A file belongs to AT MOST one project (noteModel enforces it), so a
    // registry scan over models + expectedModels resolves the owner; only
    // a genuinely unseen file creates a fresh project. This is what keeps
    // number/title stable when a session starts from ANY model of the
    // project, not just the one whose name seeded the registry key.
    ensureFromFile(fileName) {
      // Project mode (opened from the hub): membership is folder residence,
      // decided by coo-cde before any file reaches the viewer. Never derive
      // or switch a project from a file name here.
      if (typeof window !== "undefined" && window.__cdeCtx) return api.current();
      if (currentName) return api.current();
      const base = baseName(fileName);
      const reg = readReg();
      let owner = null;
      for (const p of Object.values(reg)) {
        const inModels = (p.models || []).some((f) => baseName(f) === base);
        const inExpected = (p.expectedModels || []).some(
          (m) => baseName(m.fileName) === base,
        );
        if (!inModels && !inExpected) continue;
        // legacy duplicates (pre-uniqueness records): most recent wins
        if (!owner || (p.lastOpened || 0) > (owner.lastOpened || 0)) owner = p;
      }
      return api.open(owner ? owner.name : base);
    },
    setOffset(v) {
      if (!currentName || !v) return;
      const reg = readReg();
      const p = reg[currentName];
      if (!p) return;
      const arr = [v.x ?? v[0], v.y ?? v[1], v.z ?? v[2]].map(Number);
      // zero vector = explicit clear (used to heal poisoned records)
      p.offset = arr.every((n) => n === 0) ? null : arr;
      writeReg(reg);
    },
    getOffset() {
      const p = api.current();
      const off = p?.offset && p.offset.length === 3 ? p.offset : null;
      if (!off) return null;
      // offsets are METERS; anything beyond ~1e7 m is a unit-blind era
      // record (mm magnitudes) — never hand it out
      if (Math.hypot(off[0], off[1]) > 1e7) return null;
      return off;
    },
    // records the file under the CURRENT project and claims it: a file
    // belongs to at most one project, so it is stripped from every other
    // project's models + expectedModels (heals legacy duplicates too).
    // Also auto-appends to expectedModels (tag from the global tag store),
    // so ensureFromFile resolves this project from ANY of its models.
    noteModel(fileName) {
      if (!currentName || !fileName) return;
      const reg = readReg();
      const p = reg[currentName];
      if (!p) return;
      const base = baseName(fileName);
      let dirty = false;
      if (!p.models.includes(fileName)) {
        p.models.push(fileName);
        dirty = true;
      }
      if (!Array.isArray(p.expectedModels)) p.expectedModels = [];
      if (!p.expectedModels.some((m) => baseName(m.fileName) === base)) {
        p.expectedModels.push({
          fileName,
          tag: String(api.recallTag(fileName) || "").toUpperCase(),
        });
        dirty = true;
      }
      for (const other of Object.values(reg)) {
        if (other === p) continue;
        // Project mode: never strip files from other registry projects.
        // The folder decides membership; local records of other projects
        // are not ours to rewrite.
        if (typeof window !== "undefined" && window.__cdeCtx) break;
        const before =
          (other.models || []).length +
          (other.expectedModels || []).length;
        other.models = (other.models || []).filter(
          (f) => baseName(f) !== base,
        );
        other.expectedModels = (other.expectedModels || []).filter(
          (m) => baseName(m.fileName) !== base,
        );
        if (
          before !==
          other.models.length + other.expectedModels.length
        )
          dirty = true;
      }
      if (dirty) writeReg(reg);
    },
    // ---------- project information (INFO sheet + UI) ----------
    // { guid, number, title, client, address, type } — identical keys
    // and INFO labels in every liteAECO app. guid minted lazily, kept.
    // Registry stays keyed by name (sessionKey contract); projectName
    // + projectNumber are kept as read aliases for older callers.
    getInfo() {
      const p = api.current();
      const i = p?.info || {};
      return {
        guid: i.guid || "",
        number: i.number || i.projectNumber || "",
        title: i.title || currentName || "",
        client: i.client || "",
        address: i.address || "",
        type: i.type || "",
        projectName: currentName || "",
        projectNumber: i.number || i.projectNumber || "",
      };
    },
    ensureGuid() {
      if (!currentName) return "";
      const reg = readReg();
      const p = reg[currentName];
      if (!p) return "";
      if (!p.info) p.info = {};
      if (!p.info.guid) {
        p.info.guid = newUuid();
        writeReg(reg);
        api.mirrorToShared();
      }
      return p.info.guid;
    },
    setInfo(patch) {
      if (!currentName) {
        // no project yet: buffer as the global draft instead of losing it
        const src = { ...(patch || {}) };
        if (src.projectNumber !== undefined && src.number === undefined)
          src.number = src.projectNumber;
        delete src.projectNumber;
        for (const k of Object.keys(src)) src[k] = String(src[k] ?? "").trim();
        writeJson(PENDING_INFO_KEY, { ...readJson(PENDING_INFO_KEY), ...src });
        return true;
      }
      const reg = readReg();
      const p = reg[currentName];
      if (!p) return false;
      const src = { ...(patch || {}) };
      if (src.projectNumber !== undefined && src.number === undefined) src.number = src.projectNumber;
      delete src.projectNumber;
      for (const k of Object.keys(src)) src[k] = String(src[k] ?? "").trim();
      p.info = { ...(p.info || {}), ...src };
      writeReg(reg);
      window.dispatchEvent(new CustomEvent("coo-contacts-changed"));
      api.mirrorToShared();
      return true;
    },
    // INFO sheet AoA -> info patch (shared "--- PROJECT ---" block).
    // Returns the patch or null when no block is present.
    importProjectInfoFromAoA(aoa) {
      if (!Array.isArray(aoa)) return null;
      const get = (label) => {
        const row = aoa.find((r) => r && String(r[0] ?? "").trim() === label);
        const v = row && row[1] != null ? String(row[1]).trim() : "";
        return v === "-" ? "" : v;
      };
      const hasBlock = aoa.some((r) => r && String(r[0] ?? "").trim() === "--- PROJECT ---");
      if (!hasBlock) return null;
      const patch = {};
      for (const [k, label] of Object.entries(PROJECT_INFO_LABELS)) {
        const v = get(label);
        if (v) patch[k] = v;
      }
      // IFC Audit COO_BUILD 1 legacy labels
      if (!patch.title) { const v = get("Project:"); if (v) patch.title = v; }
      if (!patch.number) { const v = get("Project number:"); if (v) patch.number = v; }
      return patch;
    },
    // IDS Generator "Project" sheet (Field | Value rows) -> info patch.
    importProjectInfoFromProjectSheetAoA(aoa) {
      if (!Array.isArray(aoa)) return null;
      const ALIAS = {
        title: "title", project_number: "number", client: "client", address: "address",
        project_type: "type", project_guid: "guid",
      };
      const patch = {};
      let hit = false;
      for (const r of aoa) {
        if (!r) continue;
        const k = ALIAS[String(r[0] ?? "").trim().toLowerCase()];
        if (!k) continue;
        hit = true;
        const v = r[1] != null ? String(r[1]).trim() : "";
        if (v && v !== "-" && !patch[k]) patch[k] = v;
      }
      return hit ? patch : null;
    },
    importProjectInfoFromWorkbook(wb, XLSX) {
      if (!wb || !XLSX) return null;
      let patch = null;
      const wsInfo = wb.Sheets?.["INFO"];
      if (wsInfo) patch = api.importProjectInfoFromAoA(XLSX.utils.sheet_to_json(wsInfo, { header: 1 }));
      if (!patch) {
        const wsProj = wb.Sheets?.["Project"];
        if (wsProj) patch = api.importProjectInfoFromProjectSheetAoA(XLSX.utils.sheet_to_json(wsProj, { header: 1 }));
      }
      if (patch && Object.keys(patch).length) api.setInfo(patch);
      return patch;
    },

    // ---------- contacts (RASCI-app compatible) ----------
    // { id (UUID, preserved), name, mail, phone, company, role,
    //   disciplines[] (codes from __cooDisciplines; Excel column "Teams"),
    //   rasciMatrix ("Yes"|"No"), archived (bool), rawData (31-col row
    //   from import, preserved so unknown columns round-trip) }
    listContacts(opts) {
      const p = api.current();
      const all = (p?.contacts || []).map((c) => ({
        ...c,
        disciplines: [...(c.disciplines || c.teams || [])],
        teams: [...(c.disciplines || c.teams || [])], // legacy read alias
        rawData: Array.isArray(c.rawData) ? [...c.rawData] : null,
      }));
      return opts?.includeArchived ? all : all.filter((c) => !c.archived);
    },
    // merge rule shared with the Responsibility Matrix app: id first,
    // then name + company
    upsertContact(c) {
      // empty name allowed only for an existing record (inline editing)
      if (!currentName || !c || (!c.id && !c.name)) return null;
      const reg = readReg();
      const p = reg[currentName];
      if (!p) return null;
      if (!Array.isArray(p.contacts)) p.contacts = [];
      const rec = {
        id: c.id || newUuid(),
        name: String(c.name || "").trim(),
        mail: String(c.mail || "").trim(),
        phone: String(c.phone || "").trim(),
        company: String(c.company || "").trim(),
        role: String(c.role || "").trim(),
        disciplines: [...new Set((c.disciplines || c.teams || []).map((t) => String(t).trim().toUpperCase()).filter(Boolean))],
        rasciMatrix: c.rasciMatrix === "Yes" ? "Yes" : "No",
        archived: !!c.archived,
      };
      if (Array.isArray(c.rawData)) rec.rawData = [...c.rawData];
      const i = p.contacts.findIndex(
        (x) => x.id === rec.id || (rec.name && x.name === rec.name && (x.company || "") === rec.company),
      );
      if (i >= 0) {
        p.contacts[i] = { ...p.contacts[i], ...rec, id: p.contacts[i].id };
        delete p.contacts[i].teams;
      } else p.contacts.push(rec);
      writeReg(reg);
      window.dispatchEvent(new CustomEvent("coo-contacts-changed"));
      return rec;
    },
    removeContact(id) {
      if (!currentName || !id) return false;
      const reg = readReg();
      const p = reg[currentName];
      if (!p?.contacts) return false;
      const i = p.contacts.findIndex((c) => c.id === id);
      if (i === -1) return false;
      const [gone] = p.contacts.splice(i, 1);
      if (!Array.isArray(p.trash)) p.trash = [];
      p.trash.unshift({ ...gone, deletedAt: Date.now() });
      if (p.trash.length > 200) p.trash.length = 200;
      if (p.info?.meId === id) p.info.meId = "";
      writeReg(reg);
      window.dispatchEvent(new CustomEvent("coo-contacts-changed"));
      return true;
    },
    // contact -> 31-column CONTACTS row. rawData first, managed
    // fields overwritten (same rule as the Responsibility Matrix app).
    contactToRow(c) {
      const n = CONTACT_HEADERS.length;
      const row = Array.isArray(c.rawData) ? [...c.rawData] : new Array(n).fill("-");
      while (row.length < n) row.push("-");
      const d = (v) => (v && String(v).trim() ? String(v).trim() : "-");
      row[0] = d(c.id);
      row[3] = d(c.name);
      row[4] = d(c.company);
      row[6] = d(c.role);
      row[7] = d((c.disciplines || c.teams || []).join(", "));
      row[8] = d(c.mail);
      row[9] = d(c.phone);
      row[28] = c.rasciMatrix === "Yes" ? "Yes" : "No";
      row[30] = c.archived ? "Archived" : "Active";
      return row;
    },
    // CONTACTS sheet of a SheetJS workbook -> contacts. Header-label
    // resolved, UUIDs preserved, Teams split on commas, Status honoured,
    // full row kept as rawData. Also imports the INFO "--- PROJECT ---"
    // block when present.
    importContactsFromWorkbook(wb, XLSX) {
      const ws = wb?.Sheets?.["CONTACTS"];
      if (!ws || !XLSX) return { imported: 0, error: "No CONTACTS sheet found." };
      const infoPatch = api.importProjectInfoFromWorkbook(wb, XLSX);
      const rows = XLSX.utils.sheet_to_json(ws, { header: 1 });
      const hdr = rows[0] || [];
      const ci = (label) => hdr.findIndex((h) => String(h || "").trim() === label);
      const iID = ci("ID"), iName = ci("Name"), iComp = ci("Company"),
        iRole = ci("Role"), iTeams = ci("Teams"), iMail = ci("Contact Mail"),
        iPhone = ci("Contact Phone"), iRasci = ci("RASCI Matrix"), iStat = ci("Status");
      if (iName === -1) return { imported: 0, error: "CONTACTS sheet has no Name column." };
      const clean = (v) => (v && v !== "-" ? String(v).trim() : "");
      let imported = 0;
      let archived = 0;
      for (let r = 1; r < rows.length; r++) {
        const row_ = rows[r];
        if (!row_) continue;
        const at = (i) => (i !== -1 ? row_[i] : "");
        const name = clean(at(iName));
        if (!name) continue;
        const isArch = clean(at(iStat)).toLowerCase() === "archived";
        api.upsertContact({
          id: clean(at(iID)) || undefined,
          name,
          company: clean(at(iComp)),
          role: clean(at(iRole)),
          mail: clean(at(iMail)),
          phone: clean(at(iPhone)),
          disciplines: clean(at(iTeams)).split(",").map((t) => t.trim()).filter(Boolean),
          rasciMatrix: iRasci !== -1 ? (clean(at(iRasci)) === "Yes" ? "Yes" : "No") : "Yes",
          archived: isArch,
          rawData: hdr.length >= CONTACT_HEADERS.length ? row_ : undefined,
        });
        imported++;
        if (isArch) archived++;
      }
      return { imported, archived, info: infoPatch || null };
    },

    // distinct company names (A-Z) for lookups
    listCompanies() {
      const set = new Set();
      for (const c of api.current()?.contacts || []) if (c.company) set.add(String(c.company).trim());
      return [...set].filter(Boolean).sort((a, b) => a.localeCompare(b));
    },

    // ---------- "me" (which contact is the current user) ----------
    getMeId() {
      return api.current()?.info?.meId || "";
    },
    setMe(id) {
      if (!currentName) return false;
      const reg = readReg();
      const p = reg[currentName];
      if (!p) return false;
      if (!p.info) p.info = {};
      p.info.meId = id || "";
      const me = (p.contacts || []).find((c) => c.id === id);
      if (me) writeJson(ME_KEY, { mail: me.mail || "", name: me.name || "" });
      writeReg(reg);
      window.dispatchEvent(new CustomEvent("coo-contacts-changed"));
      return true;
    },
    // after an import: re-find "me" by stored mail/name hint
    autoSelectMe() {
      if (api.getMeId()) return api.getMeId();
      const hint = readJson(ME_KEY);
      if (!hint.mail && !hint.name) return "";
      const list = api.listContacts();
      const hit = list.find((c) => hint.mail && c.mail && c.mail.toLowerCase() === hint.mail.toLowerCase())
        || list.find((c) => hint.name && c.name.toLowerCase() === hint.name.toLowerCase());
      if (hit) api.setMe(hit.id);
      return hit ? hit.id : "";
    },

    // ---------- discipline memory (global, by base file name) ----------
    rememberTag(fileName, tag) {
      const k = baseName(fileName);
      if (!k || k === "Project") return;
      const all = readJson(TAG_KEY);
      const t = String(tag || "").toUpperCase();
      if (t) all[k] = t;
      else delete all[k];
      writeJson(TAG_KEY, all);
    },
    recallTag(fileName) {
      return readJson(TAG_KEY)[baseName(fileName)] || "";
    },

    // ---------- expected models ----------
    listExpectedModels() {
      return (api.current()?.expectedModels || []).map((m) => ({ ...m }));
    },
    setExpectedModels(list) {
      if (!currentName) return false;
      const reg = readReg();
      const p = reg[currentName];
      if (!p) return false;
      // poses survive a rewrite: an incoming entry WITHOUT pose keys (old
      // workbook, setExpectedFromLoaded) keeps the stored pose of the same
      // file; an entry WITH pose keys (even zeros) is authoritative
      const prevPose = new Map(
        (p.expectedModels || []).map((m) => [baseName(m.fileName), normPose(m)]),
      );
      const seen = new Set();
      p.expectedModels = (list || [])
        .map((m) => {
          const fileName = String(m?.fileName || "").trim();
          const e = { fileName, tag: String(m?.tag || "").toUpperCase() };
          const pose = hasPoseKeys(m) ? normPose(m) : prevPose.get(baseName(fileName)) || null;
          return pose ? { ...e, ...pose } : e;
        })
        .filter((m) => m.fileName && !seen.has(m.fileName) && seen.add(m.fileName));
      writeReg(reg);
      window.dispatchEvent(new CustomEvent("coo-contacts-changed"));
      return true;
    },
    // ---------- model pose (repositioning) ----------
    // pose = {x,y,z,rot}: IFC metres + plan rotation (deg) about IFC Z,
    // pivot IFC origin. Stored on the file's expectedModels entry so it
    // travels with the project and its workbook. null = unmoved.
    // Project mode (v9): the project log (ctx.poses) wins over this record.
    poseOf(fileName) {
      const ctx = cdeCtx();
      const path = cdeModelPath(fileName);
      if (ctx && path && ctx.poses && Object.prototype.hasOwnProperty.call(ctx.poses, path)) {
        return ctx.poses[path] ? normPose(ctx.poses[path]) : null;   // null = cleared project-wide
      }
      const base = baseName(fileName);
      const hit = (api.current()?.expectedModels || []).find((m) => baseName(m.fileName) === base);
      return hit ? normPose(hit) : null;
    },
    setPose(fileName, pose) {
      if (!currentName || !fileName) return false;
      const reg = readReg();
      const p = reg[currentName];
      if (!p) return false;
      if (!Array.isArray(p.expectedModels)) p.expectedModels = [];
      const base = baseName(fileName);
      let e = p.expectedModels.find((m) => baseName(m.fileName) === base);
      if (!e) {
        e = { fileName, tag: String(api.recallTag(fileName) || "").toUpperCase() };
        p.expectedModels.push(e);
      }
      const np = normPose(pose);
      for (const k of POSE_KEYS) delete e[k];
      if (np) Object.assign(e, np);
      writeReg(reg);
      api.publishPose(fileName, np);
      window.dispatchEvent(new CustomEvent("coo-contacts-changed"));
      window.dispatchEvent(new CustomEvent("coo-expected-changed", { detail: { fileName, pose: np } }));
      return true;
    },
    /* v9: project mode -> an admin's pose goes to the project log
     * (model.pose, project-wide). Packs and scratch mode: this browser only.
     * Non-admins keep their own view and are told once. */
    publishPose(fileName, np) {
      const ctx = cdeCtx();
      const path = cdeModelPath(fileName);
      if (!ctx || !path || ctx.pack) return false;
      if (!ctx.isAdmin) {
        if (!poseNoticeShown && typeof ctx.toast === "function") {
          poseNoticeShown = true;
          const tt = (k, fb) => (typeof window.t === "function" ? window.t(k, fb) : fb);
          ctx.toast(tt("posLocalOnly", "Position kept on this computer only. Only an admin can move a model for the whole project."), "warn", 7000);
        }
        return false;
      }
      if (!ctx.poses) ctx.poses = {};
      ctx.poses[path] = np || null;
      if (typeof ctx.appendEvents === "function") {
        ctx.appendEvents([{ type: "model.pose", target: path, payload: { pose: np || null } }])
          .catch((err) => console.warn("[pose] project log write failed", err));
      }
      return true;
    },
    // expected list seeded from currently loaded models
    setExpectedFromLoaded() {
      const models = window.__cooModels?.list?.() || [];
      return api.setExpectedModels(models.map((m) => ({ fileName: m.fileName, tag: m.tag })));
    },
    // expected vs loaded: [{fileName, tag, loaded:boolean, loadedTag}]
    expectedStatus() {
      const loaded = window.__cooModels?.list?.() || [];
      const byBase = new Map(loaded.map((m) => [baseName(m.fileName), m]));
      return api.listExpectedModels().map((m) => {
        const hit = byBase.get(baseName(m.fileName));
        return { ...m, loaded: !!hit, loadedTag: hit?.tag || "" };
      });
    },
    expectedModelRows() {
      const list = api.listExpectedModels();
      if (!list.length) return [];
      const rows = [[LABEL_EXPECTED, "", "", "", "", "", ""], [...EXPECTED_HEADERS]];
      for (const m of list) {
        const pose = normPose(m);
        rows.push([
          m.fileName,
          m.tag || "-",
          pose ? pose.x : "",
          pose ? pose.y : "",
          pose ? pose.z : "",
          pose ? pose.rot : "",
          pose ? (pose.scale ?? 1) : "",
        ]);
      }
      rows.push(["", "", "", "", "", "", ""]);
      return rows;
    },
    importExpectedFromAoA(aoa) {
      if (!Array.isArray(aoa)) return null;
      const i0 = aoa.findIndex((r) => r && String(r[0] ?? "").trim() === LABEL_EXPECTED);
      if (i0 === -1) return null;
      // pose columns present only in v7+ workbooks: older files leave the
      // stored pose alone (setExpectedModels preserves when keys are absent)
      const header = (aoa[i0 + 1] || []).map((h) => String(h ?? "").trim().toLowerCase());
      const hasPose = header.length >= 6 && header[2].startsWith("x");
      const out = [];
      for (let i = i0 + 2; i < aoa.length; i++) {
        const r = aoa[i];
        const f = r ? String(r[0] ?? "").trim() : "";
        if (!f || f.startsWith("---")) break;
        const t = String(r[1] ?? "").trim();
        const e = { fileName: f, tag: t === "-" ? "" : t };
        if (hasPose) {
          const num = (v) => (v === "" || v == null ? 0 : poseNum(v));
          Object.assign(e, { x: num(r[2]), y: num(r[3]), z: num(r[4]), rot: num(r[5]) });
          // v8 workbooks: Scale column (absent / empty = 1)
          if (header[6] && header[6].startsWith("scale") && r[6] !== "" && r[6] != null) e.scale = poseNum(r[6]) || 1;
        }
        out.push(e);
      }
      return out;
    },

    // ---------- trash (deleted contacts, recoverable) ----------
    listTrash() {
      return (api.current()?.trash || []).map((c) => ({ ...c }));
    },
    restoreContact(id) {
      if (!currentName || !id) return false;
      const reg = readReg();
      const p = reg[currentName];
      if (!p?.trash) return false;
      const i = p.trash.findIndex((c) => c.id === id);
      if (i === -1) return false;
      const [c] = p.trash.splice(i, 1);
      delete c.deletedAt;
      if (!Array.isArray(p.contacts)) p.contacts = [];
      p.contacts.push(c);
      writeReg(reg);
      window.dispatchEvent(new CustomEvent("coo-contacts-changed"));
      return true;
    },
    purgeTrash() {
      if (!currentName) return false;
      const reg = readReg();
      const p = reg[currentName];
      if (!p) return false;
      p.trash = [];
      writeReg(reg);
      window.dispatchEvent(new CustomEvent("coo-contacts-changed"));
      return true;
    },

    // ---------- project file (INFO + CONTACTS workbook) ----------
    // Full round trip: info block, expected models, contacts incl.
    // archived. Same sheets every liteAECO export carries.
    exportProjectWorkbook(XLSX) {
      if (!XLSX) return null;
      const info = api.getInfo();
      api.ensureGuid();
      const d = (v) => (v && String(v).trim() ? String(v).trim() : "-");
      const me = (api.current()?.contacts || []).find((c) => c.id === api.getMeId());
      const rows = [
        ["www.liteAECO.com"],
        ["Project"],
        [],
        ["--- PROJECT ---", ""],
        [PROJECT_INFO_LABELS.number, d(info.number)],
        [PROJECT_INFO_LABELS.title, d(info.title)],
        [PROJECT_INFO_LABELS.client, d(info.client)],
        [PROJECT_INFO_LABELS.address, d(info.address)],
        [PROJECT_INFO_LABELS.type, d(info.type)],
        [PROJECT_INFO_LABELS.guid, d(api.getInfo().guid)],
        ["Exported by:", me ? me.name + (me.mail ? " <" + me.mail + ">" : "") : "-"],
        ["Export date:", new Date().toISOString().replace("T", " ").slice(0, 16)],
        [],
        ...api.expectedModelRows(),
      ];
      const wb = XLSX.utils.book_new();
      const ws = XLSX.utils.aoa_to_sheet(rows);
      ws["!cols"] = [{ wch: 30 }, { wch: 40 }];
      XLSX.utils.book_append_sheet(wb, ws, "INFO");
      const cRows = [CONTACT_HEADERS.slice()];
      for (const c of api.listContacts({ includeArchived: true })) cRows.push(api.contactToRow(c));
      const wsC = XLSX.utils.aoa_to_sheet(cRows);
      XLSX.utils.book_append_sheet(wb, wsC, "CONTACTS");
      return wb;
    },
    // INFO + CONTACTS (+ expected models) -> current project
    importProjectWorkbook(wb, XLSX) {
      const res = api.importContactsFromWorkbook(wb, XLSX);
      const ws = wb?.Sheets?.["INFO"];
      if (ws && XLSX) {
        const aoa = XLSX.utils.sheet_to_json(ws, { header: 1 });
        const exp = api.importExpectedFromAoA(aoa);
        if (exp) api.setExpectedModels(exp);
        res.expected = exp ? exp.length : 0;
      }
      api.autoSelectMe();
      return res;
    },

    // recent projects, newest first
    list() {
      return Object.values(readReg())
        .sort((a, b) => (b.lastOpened || 0) - (a.lastOpened || 0))
        .slice(0, MAX_RECENT);
    },
  };

  window.__cooProject = api;
  return api;
}
