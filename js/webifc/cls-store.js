// ============================================================
// cls-store.js — Clash detection: sets, statuses, persistence (C2)
// ------------------------------------------------------------
// A ClashSet is one tested model PAIR (keyed by the sorted file
// name pair) carrying its tolerance, the model fingerprints it
// was run against, and its clash records.
//
// Merge semantics (the workflow core):
//   - re-running a pair merges BY CLASH KEY (guid pair):
//       existing record found again -> geometry refreshed,
//         STATUS SURVIVES (Accepted stays Accepted)
//       record no longer found      -> status = Resolved (kept,
//         greyed in the UI, never deleted)
//       Resolved record reappears   -> status = New (regression)
//   - fingerprints (size + lastModified per model) detect stale
//     results: "model changed — re-run".
//
// Persistence: IndexedDB "liteaeco-cls", one record per project
// (coo-bcf pattern), debounced after every mutation.
//
// Shared decisions (M3.2): every human status/comment change is also a
// PENDING decision until cls-decisions.js publishes it as a
// clash.decision log event. Decisions from the log are replayed with
// replayDecisions() (pure, node-testable):
//   - a clash with a pending local edit is never touched
//   - a vanished clash (store status Resolved) keeps its decision
//     dormant; it applies again when the clash reappears
//   - a human "Resolved" is not replayed onto a re-found clash (the
//     geometry contradicts it); its comment is
// Pure helpers (mergeClashes, setCounts) are node-testable.
// ============================================================

export const CLS_BUILD = 3; // v3: federation-scoped record key (project mode); v2: set.transform (relative pose signature of the run)

export const CLS_STATUSES = ["New", "Active", "Accepted", "Resolved"];

const DB_NAME = "liteaeco-cls";
const DB_VERSION = 2;
const STORE = "projects";
const STORE_EL = "elements"; // packed element boxes, keyed by model fingerprint

// ------------------------------------------------------------
// pure helpers
// ------------------------------------------------------------
// Classes with no clashable 3D body: hidden from the exclusion list and
// ALWAYS skipped by the run, independent of user exclusions.
export const CLS_NON_3D = new Set([
  "IFCANNOTATION",
  "IFCGRID",
  "IFCGRIDAXIS",
  "IFCALIGNMENT",
  "IFCALIGNMENTSEGMENT",
  "IFCREFERENT",
  "IFCVIRTUALELEMENT",
  "IFCPROJECT",
  "IFCPROJECTIONELEMENT",
  "IFCSITEGEOMETRY",
  "IFCBUILDING",
  "IFCBUILDINGSTOREY",
  "IFCSPATIALZONE",
]);
// TRUE 3D element test (mirrors the qcp/ext class dropdowns): fragments
// categories also contain type objects (IFC*TYPE), styles, relationships
// and property definitions - none of those are clashable geometry.
export function isClashableClass(name) {
  const n = String(name || "").toUpperCase();
  if (!n.startsWith("IFC")) return false;
  if (CLS_NON_3D.has(n)) return false;
  if (/TYPE$/.test(n)) return false;      // IFCCOVERINGTYPE etc: type definitions, not instances
  if (/STYLE$/.test(n)) return false;     // presentation styles
  if (/^IFCREL/.test(n)) return false;    // relationships
  if (/^IFCPROPERTY/.test(n)) return false;
  if (/^IFCQUANTITY/.test(n)) return false;
  if (/^IFCELEMENTQUANTITY/.test(n)) return false;
  if (/^IFCMATERIAL/.test(n)) return false;
  if (/^IFCPRESENTATION/.test(n)) return false;
  if (/^IFCGEOMETRIC/.test(n)) return false;
  if (/^IFCREPRESENTATION/.test(n)) return false;
  if (/^IFCCLASSIFICATION/.test(n)) return false;
  if (/^IFCOWNER/.test(n) || /^IFCPERSON/.test(n) || /^IFCORGANIZATION/.test(n)) return false;
  if (/^IFCUNIT/.test(n) || /^IFCSIUNIT/.test(n)) return false;
  return true;
}

export function pairKeyOf(fileA, fileB) {
  return fileA < fileB ? fileA + "\u001F" + fileB : fileB + "\u001F" + fileA;
}
export function splitPairKey(pairKey) {
  const [a, b] = String(pairKey).split("\u001F");
  return { a, b };
}

// Record scope in project mode: a federation (.ltf) keeps its own clash
// record. Scratch mode and single-model project opens stay project-wide.
export const FED_SEP = "|fed:";
export function fedScopeSuffix(win) {
  const w = win || (typeof window !== "undefined" ? window : null);
  const c = w && w.__cdeCtx;
  if (!c || c.kind !== "federation") return "";
  return FED_SEP + String((c.ltf && c.ltf.id) || c.openRel || "federation");
}

export function modelFingerprint(meta) {
  return {
    fileName: meta?.fileName || meta?.name || "",
    size: meta?.size ?? null,
    lastModified: meta?.lastModified ?? null,
  };
}

export function fingerprintsMatch(fp, meta) {
  if (!fp || !meta) return false;
  return (
    fp.fileName === (meta.fileName || meta.name || "") &&
    (fp.size ?? null) === (meta.size ?? null) &&
    (fp.lastModified ?? null) === (meta.lastModified ?? null)
  );
}

// existing: Map(key -> record) | plain object; found: engine clash array
// returns { merged: Map, delta: {added, kept, resolved, revived} }
export function mergeClashes(existing, found) {
  const prev =
    existing instanceof Map
      ? existing
      : new Map(Object.entries(existing || {}));
  const merged = new Map();
  const delta = { added: 0, kept: 0, resolved: 0, revived: 0 };
  const now = Date.now();

  for (const c of found) {
    const old = prev.get(c.key);
    if (!old) {
      merged.set(c.key, {
        ...c,
        status: "New",
        comment: "",
        createdAt: now,
        updatedAt: now,
      });
      delta.added++;
    } else {
      const revived = old.status === "Resolved";
      merged.set(c.key, {
        ...old,
        // geometry refreshed from the new run
        a: c.a,
        b: c.b,
        depth: c.depth,
        volume: c.volume,
        center: c.center,
        method: c.method,
        box: c.box,
        status: revived ? "New" : old.status,
        updatedAt: now,
      });
      revived ? delta.revived++ : delta.kept++;
    }
  }

  // everything not found again is resolved (kept for the record)
  for (const [key, old] of prev) {
    if (merged.has(key)) continue;
    if (old.status !== "Resolved") delta.resolved++;
    merged.set(key, { ...old, status: "Resolved", updatedAt: now });
  }

  return { merged, delta };
}

// sets: iterable of ClashSet; decisions: {clashKey: {status?, comment?}}
// pending: Set|Map of clashKeys with unpublished local edits.
// Returns the number of clashes changed.
export function replayDecisions(sets, decisions, pending) {
  if (!decisions) return 0;
  let changed = 0;
  const now = Date.now();
  for (const set of sets) {
    for (const c of set.clashes.values()) {
      const d = Object.prototype.hasOwnProperty.call(decisions, c.key) ? decisions[c.key] : null;
      if (!d) continue;
      if (pending && pending.has(c.key)) continue;     // unsaved local edit wins
      if (c.status === "Resolved") continue;           // vanished: dormant
      let hit = false;
      if (typeof d.status === "string" && d.status !== "Resolved" &&
        CLS_STATUSES.includes(d.status) && c.status !== d.status) {
        c.status = d.status; hit = true;
      }
      if (typeof d.comment === "string" && (c.comment || "") !== d.comment) {
        c.comment = d.comment; hit = true;
      }
      if (hit) { c.updatedAt = now; changed++; }
    }
  }
  return changed;
}

export function setCounts(set) {
  const counts = { total: 0, New: 0, Active: 0, Accepted: 0, Resolved: 0 };
  for (const c of set.clashes.values()) {
    counts.total++;
    if (counts[c.status] != null) counts[c.status]++;
  }
  counts.open = counts.New + counts.Active;
  return counts;
}

// ------------------------------------------------------------
// serialization
// ------------------------------------------------------------
function serializeSet(set) {
  return { ...set, clashes: [...set.clashes.values()] };
}
function deserializeSet(raw) {
  return {
    ...raw,
    clashes: new Map((raw.clashes || []).map((c) => [c.key, c])),
  };
}

// ------------------------------------------------------------
// IndexedDB (coo-bcf pattern)
// ------------------------------------------------------------
function openDb() {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE))
        req.result.createObjectStore(STORE);
      if (!req.result.objectStoreNames.contains(STORE_EL))
        req.result.createObjectStore(STORE_EL);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
  });
}
async function dbGet(key, storeName = STORE) {
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    const tx = db.transaction(storeName, "readonly").objectStore(storeName).get(key);
    tx.onsuccess = () => resolve(tx.result || null);
    tx.onerror = () => resolve(null);
  });
}
async function dbDel(key, storeName = STORE) {
  const db = await openDb();
  if (!db) return;
  return new Promise((res) => {
    const tx = db.transaction(storeName, "readwrite");
    tx.objectStore(storeName).delete(key);
    tx.oncomplete = () => res();
    tx.onerror = () => res();
  });
}
async function dbKeys(storeName = STORE) {
  const db = await openDb();
  if (!db) return [];
  return new Promise((resolve) => {
    const rq = db.transaction(storeName, "readonly").objectStore(storeName).getAllKeys();
    rq.onsuccess = () => resolve(rq.result || []);
    rq.onerror = () => resolve([]);
  });
}
async function dbPut(key, value, storeName = STORE) {
  const db = await openDb();
  if (!db) return false;
  return new Promise((resolve) => {
    const tx = db.transaction(storeName, "readwrite").objectStore(storeName).put(value, key);
    tx.onsuccess = () => resolve(true);
    tx.onerror = () => resolve(false);
  });
}

// ------------------------------------------------------------
// element cache: collecting 70k boxes per model is the expensive
// part of a run. Packed into typed arrays (~24 bytes/box instead
// of a fat JS object) and keyed by the model FINGERPRINT, so a
// given model version is collected once — ever, across sessions.
// A re-exported model has a new fingerprint and simply misses.
// ------------------------------------------------------------
export function elementFpKey(meta, offset) {
  // v3: key bound to the ACTIVE PROJECT OFFSET, mirroring the fragments
  // cache. Boxes are collected from fragments whose coordinates depend on
  // the offset the file was converted with; entries collected under a
  // different (auto-derived) offset live in a displaced frame and produce
  // phantom overlaps against correctly-framed models. Binding the key
  // makes such entries miss and recollect. Offset rounded to mm so float
  // noise cannot fragment the key space.
  const fp = modelFingerprint(meta);
  const off =
    Array.isArray(offset) && offset.length === 3
      ? offset.map((v) => (Math.round(v * 1000) / 1000).toString()).join(",")
      : "none";
  return `v3::${fp.fileName}::${fp.size}::${fp.lastModified}::off:${off}`;
}

export function packItems(items) {
  const n = items.length;
  const ids = new Int32Array(n);
  const boxes = new Float32Array(n * 6);
  const clsIdx = new Int16Array(n);
  const storeyIdx = new Int16Array(n);
  const clsDict = [], storeyDict = [];
  const clsMap = new Map(), storeyMap = new Map();
  const guids = new Array(n), names = new Array(n), types = new Array(n);
  const dict = (map, arr, v) => {
    let i = map.get(v);
    if (i === undefined) { i = arr.length; arr.push(v); map.set(v, i); }
    return i;
  };
  for (let i = 0; i < n; i++) {
    const it = items[i];
    ids[i] = it.localId;
    const b = it.box;
    boxes[i * 6] = b.min.x; boxes[i * 6 + 1] = b.min.y; boxes[i * 6 + 2] = b.min.z;
    boxes[i * 6 + 3] = b.max.x; boxes[i * 6 + 4] = b.max.y; boxes[i * 6 + 5] = b.max.z;
    clsIdx[i] = dict(clsMap, clsDict, it.cls || "");
    storeyIdx[i] = dict(storeyMap, storeyDict, it.storey || "");
    guids[i] = it.guid || "";
    names[i] = it.name || "";
    types[i] = it.type || "";
  }
  return {
    n, ids, boxes, clsIdx, clsDict, storeyIdx, storeyDict,
    guids: guids.join("\u001F"),
    names: names.join("\u001F"),
    types: types.join("\u001F"),
  };
}

export function unpackItems(p) {
  const out = new Array(p.n);
  const guids = p.guids ? p.guids.split("\u001F") : [];
  const names = p.names ? p.names.split("\u001F") : [];
  const types = p.types ? p.types.split("\u001F") : [];
  for (let i = 0; i < p.n; i++) {
    out[i] = {
      localId: p.ids[i],
      guid: guids[i] || null,
      cls: p.clsDict[p.clsIdx[i]] || "",
      name: names[i] || "",
      type: types[i] || "",
      storey: p.storeyDict ? p.storeyDict[p.storeyIdx?.[i]] || "" : "",
      box: {
        min: { x: p.boxes[i * 6], y: p.boxes[i * 6 + 1], z: p.boxes[i * 6 + 2] },
        max: { x: p.boxes[i * 6 + 3], y: p.boxes[i * 6 + 4], z: p.boxes[i * 6 + 5] },
      },
    };
  }
  return out;
}

export async function cachedElementsGet(meta, offset) {
  try {
    const rec = await dbGet(elementFpKey(meta, offset), STORE_EL);
    return rec ? unpackItems(rec) : null;
  } catch (e) {
    return null;
  }
}
export async function cachedElementsPut(meta, offset, items) {
  try {
    return await dbPut(elementFpKey(meta, offset), packItems(items), STORE_EL);
  } catch (e) {
    return false;
  }
}

// ------------------------------------------------------------
// store singleton
// ------------------------------------------------------------
let store = null;

export function getClsStore() {
  return store;
}

export function initClsStore() {
  if (store) return store;

  const sets = new Map(); // pairKey -> ClashSet
  let settings = { excludedClasses: [], exclDefaultsApplied: false, clashSeq: 0 }; // project-level run settings
  let loadedProjectKey = null;
  let saveTimer = null;

  const emit = () => window.dispatchEvent(new CustomEvent("cls-changed"));

  // ---- shared decisions (M3.2) ----
  // clashKey -> {clashKey, pairKey, num, status?, comment?}
  const pending = new Map();
  let decisions = null;   // last map from the log, re-applied after runs/loads
  function markPending(pairKey, c, field, value) {
    const cur = pending.get(c.key) || { clashKey: c.key, pairKey, num: c.num || 0 };
    cur[field] = value;
    pending.set(c.key, cur);
  }
  const emitPending = () => window.dispatchEvent(new CustomEvent("cls-decisions-pending", { detail: { count: pending.size } }));
  function reapply() {
    return decisions ? replayDecisions(sets.values(), decisions, pending) : 0;
  }

  // Project mode: one record per FEDERATION ("project:<name>|fed:<ltf id>").
  // Federations of the same project never share pairs, numbers or settings.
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
        sets: [...sets.values()].map(serializeSet),
        settings,
        savedAt: Date.now(),
      });
    } catch (err) {
      console.warn("[cls] persist failed", err);
    }
  }
  async function loadForProject() {
    const key = projectKey();
    if (key === loadedProjectKey) return;
    loadedProjectKey = key;
    sets.clear();
    const rec = await dbGet(key);
    settings = { excludedClasses: [], exclDefaultsApplied: false, clashSeq: 0, ...(rec?.settings || {}) };
    for (const raw of rec?.sets || []) {
      const s = deserializeSet(raw);
      sets.set(s.pairKey, s);
    }
    // legacy records: clashes saved before numbering get IDs now, in a
    // stable order (creation time, then key), continuing the sequence
    {
      let maxNum = settings.clashSeq || 0;
      const missing = [];
      for (const s of sets.values())
        for (const c of s.clashes.values()) {
          if (c.num) maxNum = Math.max(maxNum, c.num);
          else missing.push(c);
        }
      if (missing.length) {
        missing.sort((x, y) => (x.createdAt || 0) - (y.createdAt || 0) || String(x.key).localeCompare(String(y.key)));
        for (const c of missing) c.num = ++maxNum;
        settings.clashSeq = maxNum;
        scheduleSave();
      } else {
        settings.clashSeq = maxNum;
      }
    }
    if (reapply()) scheduleSave();
    emit();
  }
  // Project rename: the in-memory state is already the current project;
  // only the persistence key changed. Adopt the new key synchronously
  // (so the follow-up "coo-project-changed" load is a no-op), then move
  // the stored record old -> new in the background.
  window.addEventListener("coo-project-renamed", (e) => {
    const { oldKey, newKey } = e.detail || {};
    if (!oldKey || !newKey) return;
    // federation records carry a suffix: re-key the project record AND
    // every federation record of the renamed project
    if (loadedProjectKey === oldKey) loadedProjectKey = newKey;
    else if (loadedProjectKey && loadedProjectKey.startsWith(oldKey + FED_SEP))
      loadedProjectKey = newKey + loadedProjectKey.slice(oldKey.length);
    (async () => {
      try {
        const keys = (await dbKeys()).filter((k) => k === oldKey || String(k).startsWith(oldKey + FED_SEP));
        for (const k of keys) {
          const nk = newKey + String(k).slice(oldKey.length);
          const rec = await dbGet(k);
          if (rec && !(await dbGet(nk))) {
            await dbPut(nk, rec);
            await dbDel(k);
          }
        }
      } catch (err) {
        console.warn("[cls-store] rename re-key failed", err);
      }
    })();
  });
  // The latest project load, awaitable: loadForProject() CLEARS the sets
  // first, so anything that ingests into the store (shared snapshots)
  // must wait for it, or its work is wiped a moment later.
  let loading = loadForProject();
  window.addEventListener("coo-project-changed", () => { loading = loadForProject(); });

  const api = {
    ready: () => loading,
    listSets: () => [...sets.values()],
    getSet: (pairKey) => sets.get(pairKey) || null,
    pairKeyOf,
    splitPairKey,

    // project-level settings
    getSettings: () => ({ ...settings, excludedClasses: [...settings.excludedClasses] }),
    setExcludedClasses(list) {
      settings.excludedClasses = [...new Set((list || []).map(String))].sort();
      // any write settles the defaults question for this project: the
      // seed must never override a later user choice (even "clear all")
      settings.exclDefaultsApplied = true;
      scheduleSave();
      emit();
    },

    // wipe every stored pair for this project (Force re-run "clear all")
    clearAll() {
      sets.clear();
      scheduleSave();
      emit();
    },

    // batch status change (one save, one emit) — filter-wide accept
    setStatusMany(rows, status) {
      if (!CLS_STATUSES.includes(status)) return 0;
      let n = 0;
      const now = Date.now();
      for (const r of rows || []) {
        const c = sets.get(r.pairKey)?.clashes.get(r.clashKey);
        if (!c || c.status === "Resolved" || c.status === status) continue;
        c.status = status;
        c.updatedAt = now;
        markPending(r.pairKey, c, "status", status);
        n++;
      }
      if (n) { scheduleSave(); emit(); emitPending(); }
      return n;
    },

    // record a finished engine run for a pair
    mergeRun(metaA, metaB, runResult) {
      const fpA = modelFingerprint(metaA);
      const fpB = modelFingerprint(metaB);
      const pairKey = pairKeyOf(fpA.fileName, fpB.fileName);
      const prev = sets.get(pairKey);
      const { merged, delta } = mergeClashes(
        prev?.clashes || new Map(),
        runResult.clashes || [],
      );
      const set = {
        pairKey,
        // fingerprints stored in pair-key order for stable comparison
        modelA: fpA.fileName <= fpB.fileName ? fpA : fpB,
        modelB: fpA.fileName <= fpB.fileName ? fpB : fpA,
        // clash records keep RUN order (c.a belongs to sideA): consumers
        // like Model Relationships must map sides by THESE, not by the
        // sorted pairKey (run order follows the locale-sorted matrix)
        sideA: fpA.fileName,
        sideB: fpB.fileName,
        tolerance: runResult.tolerance,
        engine: runResult.engine || 1,
        skipPairs: runResult.skipPairs || "",
        // relative pose B -> A of the run ("" = unmoved); the panel's
        // skip-unchanged rule compares it so a repositioned model reruns
        transform: runResult.transform || "",
        excluded: [...settings.excludedClasses],
        ranAt: Date.now(),
        stats: runResult.stats || null,
        clashes: merged,
      };
      // tracking IDs: every clash gets a permanent project-wide number
      // the first time it appears; re-found clashes keep theirs
      for (const c of merged.values()) {
        if (!c.num) c.num = ++settings.clashSeq;
      }
      sets.set(pairKey, set);
      replayDecisions([set], decisions, pending);   // re-found clashes get the team's decisions
      scheduleSave();
      emit();
      return { pairKey, delta, counts: setCounts(set) };
    },

    /* Shared results (project mode, M3): adopt sets decoded from a folder
     * snapshot. Per pair, the NEWER run wins, so a local run made after
     * the snapshot is never overwritten by an older shared one. clashSeq
     * only ever grows, so tracking numbers never collide across machines.
     * Returns the number of sets adopted. */
    ingestSets(incoming, { clashSeq = 0 } = {}) {
      let adopted = 0;
      for (const s of incoming || []) {
        if (!s || !s.pairKey || !(s.clashes instanceof Map || Array.isArray(s.clashes))) continue;
        const local = sets.get(s.pairKey);
        if (local && (local.ranAt || 0) >= (s.ranAt || 0)) continue;
        const clashes = s.clashes instanceof Map ? s.clashes : new Map(s.clashes.map((c) => [c.key, c]));
        sets.set(s.pairKey, { ...s, clashes });
        for (const c of clashes.values()) if ((c.num || 0) > (settings.clashSeq || 0)) settings.clashSeq = c.num;
        adopted++;
      }
      if (clashSeq > (settings.clashSeq || 0)) settings.clashSeq = clashSeq;
      if (adopted) { reapply(); scheduleSave(); emit(); }
      return adopted;
    },

    /* Serialized sets + seq, the input of the shared snapshot. */
    snapshotSource() {
      return { sets: [...sets.values()].map(serializeSet), clashSeq: settings.clashSeq || 0 };
    },

    setStatus(pairKey, clashKey, status) {
      const set = sets.get(pairKey);
      const c = set?.clashes.get(clashKey);
      if (!c || !CLS_STATUSES.includes(status)) return false;
      if (c.status === status) return true;
      c.status = status;
      c.updatedAt = Date.now();
      markPending(pairKey, c, "status", status);
      scheduleSave();
      emit();
      emitPending();
      return true;
    },
    setComment(pairKey, clashKey, comment) {
      const set = sets.get(pairKey);
      const c = set?.clashes.get(clashKey);
      if (!c) return false;
      const next = String(comment || "");
      if ((c.comment || "") === next) return true;
      c.comment = next;
      c.updatedAt = Date.now();
      markPending(pairKey, c, "comment", next);
      scheduleSave();
      emit();
      emitPending();
      return true;
    },

    counts: (pairKey) => {
      const set = sets.get(pairKey);
      return set ? setCounts(set) : null;
    },

    // stale when the loaded file's fingerprint differs from the run's
    isStale(pairKey, metaByFileName) {
      const set = sets.get(pairKey);
      if (!set) return false;
      const curA = metaByFileName?.[set.modelA.fileName];
      const curB = metaByFileName?.[set.modelB.fileName];
      if (!curA || !curB) return false; // model not loaded: no verdict
      return (
        !fingerprintsMatch(set.modelA, curA) ||
        !fingerprintsMatch(set.modelB, curB)
      );
    },

    // Excel import (C5): apply status/comment by pairKey + clashKey
    applyImportedStatuses(rows) {
      let applied = 0, unknown = 0;
      for (const r of rows || []) {
        const set = sets.get(r.pairKey);
        const c = set?.clashes.get(r.clashKey);
        if (!c) { unknown++; continue; }
        // only real changes become decisions (one event per changed clash)
        if (r.status && CLS_STATUSES.includes(r.status) && c.status !== r.status) {
          c.status = r.status;
          markPending(r.pairKey, c, "status", r.status);
        }
        if (r.comment != null && (c.comment || "") !== String(r.comment)) {
          c.comment = String(r.comment);
          markPending(r.pairKey, c, "comment", c.comment);
        }
        c.updatedAt = Date.now();
        applied++;
      }
      if (applied) { scheduleSave(); emit(); if (pending.size) emitPending(); }
      return { applied, unknown };
    },

    /* ---- shared decisions (M3.2), driven by cls-decisions.js ---- */
    pendingCount: () => pending.size,
    // hand the unpublished edits to the publisher; they leave the queue
    takePending() {
      const out = [...pending.values()].map((d) => ({ ...d }));
      pending.clear();
      return out;
    },
    // publish failed: put them back unless a newer local edit replaced them
    restorePending(items) {
      for (const it of items || []) {
        if (!it || !it.clashKey) continue;
        const cur = pending.get(it.clashKey);
        pending.set(it.clashKey, cur ? { ...it, ...cur } : { ...it });
      }
      if (pending.size) emitPending();
    },
    // decisions map from the log (state.clash.decisions): keep + replay
    applyDecisions(map) {
      decisions = map || null;
      const n = reapply();
      if (n) { scheduleSave(); emit(); }
      return n;
    },

    saveNow,
  };

  store = api;
  window.__clsStore = api;
  return api;
}
