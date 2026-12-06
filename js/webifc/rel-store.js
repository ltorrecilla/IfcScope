// ============================================================
// rel-store.js — Model Relationships: persistence (R1)
//
// Per-project record in IndexedDB (liteaeco-rel):
//   roles:   per-scenario role assignments (who is host/wall/pipe/targets)
//   results: per-scenario run output + the clash-set fingerprints it was
//            computed from (staleness detection, same idea as the matrix
//            skip rule in cls-store)
// No DOM here. Consumed by rel-panel.js and rel-engine.js.
// ============================================================

import { fedScopeSuffix } from "./cls-store.js";

export const REL_STORE_BUILD = 2; // v2: federation-scoped record key (project mode)

const DB_NAME = "liteaeco-rel";
const DB_VERSION = 1;
const STORE = "projects";

let store = null; // singleton

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function dbGet(key) {
  try {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readonly");
      const rq = tx.objectStore(STORE).get(key);
      rq.onsuccess = () => resolve(rq.result || null);
      rq.onerror = () => reject(rq.error);
    });
  } catch (err) {
    console.warn("[rel] db read failed", err);
    return null;
  }
}
async function dbPut(key, value) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// default role shapes; model references are FILE NAMES (stable across
// sessions, same identity the clash pairKeys use)
export const REL_SCENARIOS = ["s1", "s2", "s3", "s4", "s5"];
function blankRoles() {
  return {
    // S1: opening usage by discipline (every role holds SEVERAL models)
    s1: { hosts: [], voidClasses: ["IFCOPENINGELEMENT", "IFCBUILDINGELEMENTPROXY", "IFCMEMBER"], targets: [] },
    // S2: inherit attributes (parent = SOURCE of values, child = TARGET)
    s2: { parentModels: [], parentClass: "", props: [], childModels: [], childClass: "" },
    // S4: elements in rooms (IFCSPACE of the room models; geometry run,
    // no clash sets). props = picked room attributes (free pick).
    s4: { roomModels: [], childModels: [], childClasses: [], props: [] },
    // S5: room contents (same geometry run as S4, written onto the rooms).
    // props = picked ELEMENT attributes that label each element in the lists.
    s5: { roomModels: [], childModels: [], childClasses: [], props: [] },
    // S3: MEP wall/opening count check
    s3: {
      pipes: [],
      pipeClasses: [
        "IFCAIRTERMINAL", "IFCAIRTERMINALBOX", "IFCBUILDINGELEMENTPROXY",
        "IFCCABLECARRIERSEGMENT", "IFCCABLESEGMENT", "IFCCOVERING", "IFCDAMPER",
        "IFCDUCTFITTING", "IFCDUCTSEGMENT", "IFCDUCTSILENCER", "IFCFLOWSEGMENT",
        "IFCPIPEFITTING", "IFCPIPESEGMENT",
      ],
      walls: [],
      wallClasses: ["IFCBEAM", "IFCCOLUMN", "IFCSLAB", "IFCWALL"],
      hosts: [],
    },
  };
}

export function initRelStore() {
  if (store) return store;

  let roles = blankRoles();
  let results = {}; // scenario -> { rows, fingerprints, ranAt }
  let settings = { minDepth: 0.005 }; // 5 mm grazing-contact threshold
  let loadedProjectKey = null;
  let saveTimer = null;

  const emit = () => window.dispatchEvent(new CustomEvent("rel-changed"));

  // Project mode: one record per FEDERATION, same scope as cls-store, so
  // roles never carry model names of another federation.
  function projectKey() {
    return (
      (window.__cooProject?.sessionKey?.() ||
        "file:" + (window.__pendingIfcFile?.name || "default")) + fedScopeSuffix()
    );
  }
  function scheduleSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, 800);
  }
  async function saveNow() {
    try {
      await dbPut(projectKey(), {
        roles,
        results,
        settings,
        savedAt: Date.now(),
      });
    } catch (err) {
      console.warn("[rel] persist failed", err);
    }
  }
  async function loadForProject() {
    const key = projectKey();
    if (key === loadedProjectKey) return;
    loadedProjectKey = key;
    const rec = await dbGet(key);
    roles = { ...blankRoles(), ...(rec?.roles || {}) };
    for (const s of REL_SCENARIOS)
      roles[s] = { ...blankRoles()[s], ...(roles[s] || {}) };
    // legacy singular values -> model arrays (and the pre-generic S2:
    // wall = value SOURCE = parent, host/voids = value TARGET = child)
    const one = (v) => (v ? [v] : []);
    const old = rec?.roles || {};
    if (!roles.s1.hosts?.length && old.s1?.host) roles.s1.hosts = one(old.s1.host);
    if (!roles.s2.parentModels?.length) {
      if (old.s2?.parentModel) roles.s2.parentModels = one(old.s2.parentModel);
      else if (old.s2?.wall) {
        roles.s2.parentModels = one(old.s2.wall);
        roles.s2.parentClass = roles.s2.parentClass || "IFCWALL";
      }
    }
    if (!roles.s2.childModels?.length) {
      if (old.s2?.childModel) roles.s2.childModels = one(old.s2.childModel);
      else if (old.s2?.host) {
        roles.s2.childModels = one(old.s2.host);
        roles.s2.childClass = roles.s2.childClass || "IFCOPENINGELEMENT";
      }
    }
    if (!roles.s3.pipes?.length && old.s3?.pipe) roles.s3.pipes = one(old.s3.pipe);
    if (!roles.s3.walls?.length && old.s3?.wall) roles.s3.walls = one(old.s3.wall);
    if (!roles.s3.hosts?.length && old.s3?.host) roles.s3.hosts = one(old.s3.host);
    results = rec?.results || {};
    settings = { minDepth: 0.005, ...(rec?.settings || {}) };
    emit();
  }

  const api = {
    // roles
    getRoles: (scenario) => JSON.parse(JSON.stringify(roles[scenario] || {})),
    setRoles(scenario, patch) {
      if (!roles[scenario]) return false;
      roles[scenario] = { ...roles[scenario], ...patch };
      scheduleSave();
      emit();
      return true;
    },
    // results
    getResult: (scenario) => results[scenario] || null,
    setResult(scenario, { rows, fingerprints }) {
      results[scenario] = { rows, fingerprints, ranAt: Date.now() };
      scheduleSave();
      emit();
    },
    clearResult(scenario) {
      delete results[scenario];
      scheduleSave();
      emit();
    },
    // settings
    getSettings: () => ({ ...settings }),
    setMinDepth(m) {
      const v = Number(m);
      if (!isFinite(v) || v < 0) return false;
      settings.minDepth = v;
      scheduleSave();
      emit();
      return true;
    },
    loadForProject,
    saveNow,
  };

  window.addEventListener("coo-project-changed", () => loadForProject());
  loadForProject();

  store = api;
  window.__relStore = api;
  return api;
}
