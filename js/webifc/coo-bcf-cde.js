// ============================================================
// coo-bcf-cde.js - Issue Management in the project folder (M4)
// ------------------------------------------------------------
// Project mode only (window.__cdeCtx). One standard .bcf per topic in
// the app's issues folder from project.json (apps.model_viewer.issues,
// core build 20), e.g. issues/coordination/<topicGuid>.bcf.
//
//   - open: every .bcf of the folder is loaded into the BCF core
//   - save: a changed topic is written ~1.5 s after the last change,
//           archived once per topic per day (writeSafe "daily")
//   - merge: every save patches the file on disk (js/liteaeco-bcf.js):
//           a field takes the local value only when it was edited here,
//           comments are united, anything else in the file (hub edits,
//           foreign BCF content) stays byte-identical
//   - refresh: on window focus, changed files are re-read (topics with
//           unsaved local edits are left alone: their save merges)
//   - log: bcf.topic.create / update / comment events (hub list, M4 hub
//           viewer) with the federation and model paths of the topic
//   - extras: marker + view context + project model references travel
//           inside the zip as <guid>/liteaeco.json; the model list is
//           ALSO written as standard BCF <Header><File> entries
//
// Rights: upload right on the issues folder. Without it the core refuses
// every change (setWriteGate) and the panels show a banner.
// Scratch mode (no project): nothing here runs, IndexedDB only.
// Needs js/liteaeco-bcf.js (+ js/vendor/index-0.8.3.js, fflate) on the page.
// ============================================================

import { cdeToast } from "./coo-cde.js";
import { t, fmt } from "./coo-bcf-shared.js";

export const BCF_CDE_BUILD = 7; // v7: the project's people (members.xlsx) for "Assigned to" and "Me"; v6: v6: admins reassign an issue's federation (core.setFederation / federations / canReassign); v5: v5: issue links (?topic=guid|number) + scope filter (This federation / All); v4: v4: running issue number per project (<Index>, every app's issues folder); v3: v3: saves through liteAECO.bcf.saveTopic (same path as the hub); v2: files through js/liteaeco-bcf.js
export const BCF_APP = "coordination";
const SAVE_DELAY = 1500;
const REFRESH_MIN_GAP = 5000;

// UI text: page dictionary (lang/<code>/ifc-audit.js), English fallback
export const BCF_CDE_TEXT = {
  noRight: ["bcfNoUploadRight", "You can see the issues of this project but not add or change them: no upload right on the issues folder."],
  refused: ["bcfRefused", "Not saved: no upload right on the issues folder."],
  offerPublish: ["bcfOfferPublish", "issue(s) exist only in this browser. Publish them to the project issues folder?"],
  published: ["bcfPublished", "issue(s) published to the project."],
  saveFailed: ["bcfSaveFailed", "Issue not saved to the project folder:"],
  noFolder: ["bcfNoFolder", "Issues stay in this browser: the project core is older than build 20."],
  noLib: ["bcfNoLib", "Issues stay in this browser: js/liteaeco-bcf.js is not loaded."],
  localOnly: ["bcfLocalOnly", "Publish local issues"],
};
export function bcfText(k, win) {
  const w = win || (typeof window !== "undefined" ? window : {});
  const d = (w && w.BASE_PAGE) || {};
  const [key, fb] = BCF_CDE_TEXT[k];
  return d[key] || fb;
}

// ------------------------------------------------------------
// pure helpers (exported for the harness)
// ------------------------------------------------------------
export function topicFileName(guid) {
  const g = String(guid || "").replace(/[^A-Za-z0-9-]/g, "");
  return g ? g + ".bcf" : null;
}
/* project model references of a topic: context models matched against
 * the federation's models by file name */
export function modelRefs(context, ctx) {
  const list = (ctx && Array.isArray(ctx.models)) ? ctx.models : [];
  const byName = new Map();
  for (const m of list) {
    const p = String((m && m.path) || "");
    if (p) byName.set(p.split("/").pop().toLowerCase(), m);
  }
  const out = [];
  const seen = new Set();
  for (const c of (context && Array.isArray(context.models)) ? context.models : []) {
    const name = String((c && c.fileName) || "");
    const hit = byName.get(name.toLowerCase());
    const path = hit ? String(hit.path) : "";
    const key = (path || name).toLowerCase();
    if (!name || seen.has(key)) continue;
    seen.add(key);
    let discipline = "";
    try { discipline = path && ctx.disciplineFor ? ctx.disciplineFor(path) : (c.tag || ""); } catch { discipline = c.tag || ""; }
    out.push({
      fileName: name,
      path,
      fingerprint: (hit && hit.fp && (hit.fp.fp || hit.fp.fingerprint)) || null,
      discipline: discipline || "",
    });
  }
  return out;
}
export function federationRef(ctx) {
  if (!ctx || ctx.kind !== "federation") return null;
  return { path: ctx.openRel || ctx.path || "", id: (ctx.ltf && ctx.ltf.id) || null, name: (ctx.ltf && ctx.ltf.name) || "" };
}
// ------------------------------------------------------------
// project layer
// ------------------------------------------------------------
export function initBcfCde({ core, ctx, win } = {}) {
  win = win || window;
  if (!core || !ctx) return null;
  const L = win.liteAECO && win.liteAECO.bcf;
  if (!L || typeof L.saveTopic !== "function") {
    console.warn("[bcf-cde] " + bcfText("noLib", win));
    return null;
  }
  const folder = typeof ctx.issuesFolder === "function" ? ctx.issuesFolder() : null;
  if (!folder) {
    console.warn("[bcf-cde] " + bcfText("noFolder", win));
    return null;
  }
  const lsKey = (k) => "liteaeco.bcf." + k + "." + (ctx.guid || "p");
  const lsGet = (k) => { try { return JSON.parse(win.localStorage.getItem(lsKey(k)) || "null"); } catch { return null; } };
  const lsSet = (k, v) => { try { win.localStorage.setItem(lsKey(k), JSON.stringify(v)); } catch { /* quota */ } };

  const st = {
    folder,
    canWrite: false,
    files: new Map(),       // rel -> { size, lastModified, guid }
    byGuid: new Map(),      // guid -> rel
    comments: new Map(),    // guid -> Set(comment guids already in the file)
    dirty: new Map(),       // guid -> Set(fields) ("__new" = never published)
    seen: new Set(lsGet("seen") || []),   // guids ever read from / written to the folder
    timer: null,
    saving: null,
    lastRefresh: 0,
    loaded: null,
    offered: false,
  };
  // a save that failed (offline, no right) stays pending across reloads,
  // with its edited fields and the file stamp it was based on, so the
  // retry merges exactly like the first attempt would have
  const pendingStamp = new Map();   // guid -> {size, lastModified} of the file the edits started from
  const numCache = new Map();   // rel -> { size, lastModified, entries } (numbering)
  const assign = new Map();     // guid -> number to write with the next save
  st.numbers = {};              // guid -> running number (display)
  {
    const saved = lsGet("pending");
    const entries = Array.isArray(saved) ? saved.map((g) => [g, { fields: ["__new"] }]) : Object.entries(saved || {});
    for (const [g, rec] of entries) {
      st.dirty.set(g, new Set((rec && rec.fields) || ["__new"]));
      if (rec && rec.stamp) pendingStamp.set(g, rec.stamp);
      if (rec && Array.isArray(rec.comments)) st.comments.set(g, new Set(rec.comments));
    }
  }
  const persistSeen = () => lsSet("seen", [...st.seen]);
  const persistPending = () => {
    const out = {};
    for (const [g, f] of st.dirty) {
      const rel = st.byGuid.get(g);
      const k = rel && st.files.get(rel);
      out[g] = { fields: [...f], stamp: pendingStamp.get(g) || (k && k.size >= 0 ? { size: k.size, lastModified: k.lastModified } : null),
        comments: [...(st.comments.get(g) || [])] };
    }
    lsSet("pending", out);
  };
  const relOf = (guid) => folder + "/" + topicFileName(guid);

  core.useAuthor(ctx.author);
  core.setWriteGate(() => st.canWrite ? true : bcfText("refused", win));
  const createdHere = new Set();   // new issues of this session: they belong here
  core.onTouch((guid, fields) => {
    if (fields.includes("__new") && !st.seen.has(guid)) createdHere.add(guid);
    const set = st.dirty.get(guid) || new Set();
    for (const f of fields) set.add(f);
    st.dirty.set(guid, set);
    persistPending();
    schedule();
  });

  async function checkRight() {
    try { st.canWrite = !!(await ctx.canUpload(folder)); }
    catch { st.canWrite = false; }
    win.dispatchEvent(new win.CustomEvent("coo-bcf-access", { detail: { canWrite: st.canWrite, folder } }));
    return st.canWrite;
  }

  async function readBytes(rel) {
    const f = await ctx.readFile(rel);
    return { file: f, bytes: new Uint8Array(await f.arrayBuffer()) };
  }
  // read one project file into the core (replaces the topic)
  async function adopt(rel, stamp) {
    const { file, bytes } = await readBytes(rel);
    const pack = L.read(bytes);
    const inFile = L.topics(pack);
    await core.loadTopicBytes(bytes);
    for (const g of inFile) {
      const t = L.topic(pack, g);
      core.adoptExtras(g, t.extras || {});
      st.byGuid.set(g, rel);
      st.seen.add(g);
      st.comments.set(g, new Set(t.comments.map((c) => c.guid)));
    }
    st.files.set(rel, { size: (stamp && stamp.size) ?? file.size, lastModified: (stamp && stamp.lastModified) ?? file.lastModified, guid: inFile[0] || null });
    // the numbering reads the same file: no second read
    numCache.set(rel, { size: st.files.get(rel).size, lastModified: st.files.get(rel).lastModified,
      entries: inFile.map((g) => { const x = L.topic(pack, g); return { guid: g, index: x.index, creationDate: x.creationDate, rel }; }) });
    return inFile;
  }

  async function scan() {
    const list = (await ctx.listFiles(folder)) || [];
    return list.filter((e) => /\.bcf(zip)?$/i.test(e.name || e.path || ""));
  }

  async function loadAll() {
    try { await (core.ready && core.ready()); } catch { /* cache load failed: folder still loads */ }
    await checkRight();
    let list = [];
    try { list = await scan(); } catch (e) { console.warn("[bcf-cde] issues folder not listed", e); }
    let n = 0;
    for (const e of list) {
      const rel = e.path;
      const g0 = String(e.name || rel.split("/").pop()).replace(/\.bcf(zip)?$/i, "");
      if (st.dirty.has(g0) && core.bcf.list.has(g0)) {   // local edits pending: the save merges
        const ps = pendingStamp.get(g0);
        st.files.set(rel, { size: ps ? ps.size : -1, lastModified: ps ? ps.lastModified : -1, guid: g0 });
        st.byGuid.set(g0, rel);
        st.seen.add(g0);
        continue;
      }
      try { await adopt(rel, e); n++; }
      catch (err) { console.warn("[bcf-cde] issue file skipped: " + rel, err); }
    }
    // topics once in the folder and now gone: deleted in the project
    const inFolder = new Set(st.byGuid.keys());
    const gone = core.topics().map((t) => t.guid).filter((g) => st.seen.has(g) && !inFolder.has(g) && !st.dirty.has(g));
    if (gone.length) core.dropTopics(gone);
    persistSeen();
    st.lastRefresh = Date.now();
    console.info(`[bcf-cde] ${n} issue file(s) from ${folder}; write ${st.canWrite ? "yes" : "no"}`);
    win.dispatchEvent(new win.CustomEvent("coo-bcf-project", { detail: { folder, loaded: n, canWrite: st.canWrite } }));
    try { await renumber(); } catch (e) { console.warn("[bcf-cde] numbering failed", e); }
    if (st.dirty.size && st.canWrite) schedule();
    return n;
  }

  async function refresh(force) {
    if (!force && Date.now() - st.lastRefresh < REFRESH_MIN_GAP) return 0;
    st.lastRefresh = Date.now();
    await checkRight();
    let list;
    try { list = await scan(); } catch { return 0; }
    let changed = 0;
    const present = new Set();
    for (const e of list) {
      present.add(e.path);
      const k = st.files.get(e.path);
      const g0 = (k && k.guid) || String(e.name || "").replace(/\.bcf(zip)?$/i, "");
      if (k && k.size === e.size && k.lastModified === e.lastModified) continue;
      if (st.dirty.has(g0)) continue;
      try { await adopt(e.path, e); changed++; } catch (err) { console.warn("[bcf-cde] refresh skipped " + e.path, err); }
    }
    const gone = [];
    for (const [rel, k] of st.files) {
      if (present.has(rel)) continue;
      st.files.delete(rel);
      if (k.guid && !st.dirty.has(k.guid)) { gone.push(k.guid); st.byGuid.delete(k.guid); }
    }
    if (gone.length) core.dropTopics(gone);
    persistSeen();
    try { await renumber(); } catch (e) { console.warn("[bcf-cde] numbering failed", e); }
    return changed + gone.length;
  }

  function schedule() {
    clearTimeout(st.timer);
    st.timer = setTimeout(() => { flush(); }, SAVE_DELAY);
  }

  function extrasFor(guid) {
    const context = core.contextOf(guid) || null;
    // the federation / models an issue belongs to are set when it is FIRST
    // published and never changed by later saves: editing (or numbering) an
    // issue of another federation, or one without that information, from
    // here must not move it to this federation
    const first = !st.seen.has(guid);
    // an admin's reassignment (5g) is written as chosen, "__federation" in the save
    const re = reassigned.has(guid) ? reassigned.get(guid) : undefined;
    return {
      v: 1,
      app: BCF_APP,
      topic: guid,
      savedAt: new Date().toISOString(),
      savedBy: ctx.author || "",
      federation: re !== undefined ? (re ? { path: re.path, id: re.id || null, name: re.name || "" } : null) : first ? federationRef(ctx) : null,
      models: re !== undefined ? (re ? re.models : []) : first ? modelRefs(context, ctx) : [],
      marker: core.markerOf(guid) || null,
      context,
    };
  }

  // ---------------- running number (one sequence per project) ----------------
  // <Index> of every issue file of every app is the master; liteAECO.bcf
  // .numbering gives everyone the same answer from the same files.
  function numberFolders() {
    const all = typeof ctx.issueFolders === "function" ? ctx.issueFolders() : [];
    return all.indexOf(folder) < 0 ? [folder, ...all] : all;
  }
  const listIo = {
    list: (f) => ctx.listFiles(f),
    read: async (r) => {
      try { return (await readBytes(r)).bytes; }
      catch (e) { if (e && e.name === "NotFoundError") return null; throw e; }
    },
  };
  async function renumber() {
    const res = L.numbering(await L.collectNumbers(listIo, numberFolders(), numCache));
    st.numbers = res.numbers;
    core.setNumbers?.(st.numbers);
    // write the missing / duplicate numbers of OUR folder (other apps write theirs)
    if (st.canWrite) {
      let n = 0;
      for (const c of res.changes) {
        if (!st.byGuid.has(c.guid) || !core.bcf.list.has(c.guid)) continue;
        assign.set(c.guid, c.number);
        const set = st.dirty.get(c.guid) || new Set();
        set.add("index");
        st.dirty.set(c.guid, set);
        n++;
      }
      if (n) { persistPending(); schedule(); }
    }
    return res;
  }

  async function saveOne(guid, fields) {
    const topic = core.bcf.list.get(guid);
    if (!topic) { st.dirty.delete(guid); return false; }
    const rel = st.byGuid.get(guid) || relOf(guid);
    // the local version: this topic only, with the model header and app data
    const extras = extrasFor(guid);
    const local = L.read(await core.exportTopicBytes(guid));
    L.only(local, guid);
    L.setHeader(local, guid, extras.models);
    L.setExtras(local, guid, extras);
    // the file on disk is the master: liteAECO.bcf.saveTopic reads it,
    // patches it with what was edited here, writes it and logs
    const io = {
      read: async (r) => {
        try { return (await readBytes(r)).bytes; }
        catch (e) { if (e && e.name === "NotFoundError") return null; throw e; }
      },
      write: (r, bytes, o) => ctx.writeFile(r, bytes, o),
      append: (events) => ctx.appendEvents(events),
    };
    const dirty = new Set(fields || ["__new"]);
    // the number: a pending (re)numbering, or the next free one for a new issue
    let num = assign.get(guid) || null;
    if (!num && !st.numbers[guid]) {
      const r = L.numbering(await L.collectNumbers(listIo, numberFolders(), numCache));
      num = r.numbers[guid] || r.next;
    }
    if (num) { L.setFields(local, guid, { index: num }, null, null); dirty.add("index"); }
    const res = await L.saveTopic(io, { rel, guid, local, dirty, app: BCF_APP, known: st.comments.get(guid) });
    const saved = L.topic(res.pack, guid);
    if (saved.index) {
      st.numbers = Object.assign({}, st.numbers, { [guid]: saved.index });
      core.setNumbers?.(st.numbers);
      numCache.set(rel, { size: -1, lastModified: -1, entries: [{ guid, index: saved.index, creationDate: saved.creationDate, rel }] });
    }
    assign.delete(guid);
    let stamp = { size: res.bytes.length, lastModified: Date.now() };
    try { const f = await ctx.readFile(rel); stamp = { size: f.size, lastModified: f.lastModified }; } catch { /* keep estimate */ }
    st.files.set(rel, Object.assign(stamp, { guid }));
    st.byGuid.set(guid, rel);
    pendingStamp.delete(guid);
    st.seen.add(guid);
    st.comments.set(guid, new Set(res.comments));
    // memory = file: other people's edits merged in become visible here
    reassigned.delete(guid);
    const savedExtras = L.topic(res.pack, guid).extras || {};
    if (res.merged) {
      await core.loadTopicBytes(res.bytes);
      core.adoptExtras(guid, savedExtras);
    } else core.setTopicMeta?.(guid, savedExtras);
    return true;
  }

  // ---------------- the project's people (hub roster, members.xlsx) ----------------
  // "Assigned to" suggestions, filter names and "Me". Read with the shared
  // rules (js/liteaeco-contacts.js); archived people left out. No file / no
  // read right / no library: an empty list, nothing breaks.
  let roster = [], rosterAt = 0, rosterLoading = null;
  async function loadRoster() {
    const C = win.liteAECO && win.liteAECO.contacts;
    const X = win.XLSX;
    const rel = typeof ctx.rosterFile === "function" ? ctx.rosterFile() : null;
    if (!C || typeof C.parseWorkbook !== "function" || !X || !rel) return roster;
    try {
      const f = await ctx.readFile(rel);
      const wb = X.read(new Uint8Array(await f.arrayBuffer()), { type: "array" });
      const res = C.parseWorkbook(wb, X);   // { ok, contacts: [...] }
      const people = res && Array.isArray(res.contacts) ? res.contacts : Array.isArray(res) ? res : [];
      roster = people.filter((p) => p && !p.archived && (p.name || p.mail))
        .map((p) => ({ id: p.id || "", name: p.name || p.mail, mail: p.mail || "", company: p.company || "", role: p.role || "" }));
    } catch (e) {
      if (!e || e.name !== "NotFoundError") console.warn("[bcf-cde] members.xlsx not read", e);
    }
    rosterAt = Date.now();
    core.touchMeta?.("", null);   // re-render: the lists now have the people
    return roster;
  }
  function refreshRoster(force) {
    if (rosterLoading) return rosterLoading;
    if (!force && Date.now() - rosterAt < 60000) return Promise.resolve(roster);
    rosterLoading = loadRoster().finally(() => { rosterLoading = null; });
    return rosterLoading;
  }
  core.contacts = () => roster;
  refreshRoster(true);
  win.addEventListener("focus", () => { refreshRoster(false); });

  // ---------------- reassign an issue's federation (admins, 5g) ----------------
  const reassigned = new Map();   // guid -> federation {path, id, name, models} | null, until saved
  let fedList = null, fedLoading = null;
  async function loadFederations() {
    const dir = typeof ctx.federationsFolder === "function" ? ctx.federationsFolder() : null;
    if (!dir) return [];
    const out = [];
    let files = [];
    try { files = (await ctx.listFiles(dir)) || []; } catch { files = []; }
    for (const f of files.filter((x) => /\.ltf$/i.test(x.name || x.path || ""))) {
      try {
        const j = JSON.parse(await (await ctx.readFile(f.path)).text());
        out.push({ path: f.path, id: j.id || null, name: j.name || String(f.name).replace(/\.ltf$/i, ""),
          models: (j.models || []).filter((m) => m && m.path).map((m) => ({ path: m.path, fileName: String(m.path).split("/").pop(), discipline: m.tag || "" })) });
      } catch { /* unreadable federation: not offered */ }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  }
  core.canReassign = () => !!ctx.isAdmin && st.canWrite;
  core.federations = () => {
    if (!fedList && !fedLoading) fedLoading = loadFederations().then((l) => { fedList = l; fedLoading = null; core.touchMeta?.("", null); });
    return fedList || [];
  };
  core.setFederation = (guid, fedPath) => {
    if (!core.canReassign() || !core.bcf.list.has(guid)) return false;
    const fed = fedPath ? (fedList || []).find((f) => f.path === fedPath) : null;
    if (fedPath && !fed) return false;
    reassigned.set(guid, fed || null);
    core.touchMeta?.(guid, { federation: fed ? { path: fed.path, id: fed.id, name: fed.name } : null, models: fed ? fed.models : [] });
    core.markDirty([guid], ["__federation"]);
    return true;
  };

  // ---------------- scope: "This federation" (or "This model") / "All" ----------------
  // here  = the issue's federation is the opened .ltf (single model: the
  //         model is one of the issue's models); new issues of this session
  // other = another federation / model;  none = no information (only in All)
  const kind = ctx.kind === "federation" ? "federation" : "model";
  const openedRel = String(ctx.openRel || ctx.path || "");
  const norm = (p) => String(p || "").replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
  function scopeOf(guid) {
    const fed = core.federationOf ? core.federationOf(guid) : null;
    const models = core.modelsOf ? core.modelsOf(guid) : [];
    if (!fed && !models.length) return createdHere.has(guid) ? "here" : "none";
    if (kind === "federation") return fed && norm(fed.path) === norm(openedRel) ? "here" : "other";
    return models.some((m) => norm(m) === norm(openedRel)) ? "here" : "other";
  }
  const SCOPE_KEY = "liteaeco.bcf.scope." + (ctx.guid || "p") + "." + norm(openedRel);
  let scopeId = "here";
  try { scopeId = win.localStorage.getItem(SCOPE_KEY) === "all" ? "all" : "here"; } catch { /* private mode */ }
  const scope = {
    event: "coo-bcf-scope-changed",
    options: () => [
      { id: "here", label: kind === "federation" ? t("issScopeHere", "This federation") : t("issScopeModel", "This model") },
      { id: "all", label: t("issScopeAll", "All") },
    ],
    get: () => scopeId,
    set(id) {
      if ((id !== "here" && id !== "all") || id === scopeId) return;
      scopeId = id;
      try { win.localStorage.setItem(SCOPE_KEY, id); } catch { /* private mode */ }
      win.dispatchEvent(new win.CustomEvent("coo-bcf-scope-changed", { detail: { id } }));
    },
    test: (tp) => scopeId === "all" || scopeOf(tp.guid) === "here",
  };

  // ---------------- issue link: ?topic=<guid or number> ----------------
  // opened once the models are loaded (main.js "coo-cde-models-loaded") AND
  // the issues are read; then the link leaves the address bar (a reload
  // does not jump again)
  function clearTopicParam() {
    try {
      const u = new URL(win.location.href);
      if (!u.searchParams.has("topic")) return;
      u.searchParams.delete("topic");
      win.history.replaceState(win.history.state, "", u.pathname + u.search + u.hash);
    } catch { /* no history API */ }
  }
  function resolveTopic(q) {
    q = String(q || "").trim();
    if (core.bcf.list.has(q)) return q;
    if (/^#?\d+$/.test(q)) {
      const n = Number(q.replace("#", ""));
      return Object.keys(st.numbers).find((g) => st.numbers[g] === n && core.bcf.list.has(g)) || null;
    }
    return null;
  }
  function watchTopicLink(loadedP) {
    let q = null;
    try { q = new URLSearchParams(win.location.search).get("topic"); } catch { q = null; }
    if (!q) return;
    let modelsIn = !!win.__cdeModelsLoaded, issuesIn = false, done = false;
    const tryOpen = () => {
      if (done || !modelsIn || !issuesIn) return;
      done = true;
      clearTopicParam();
      const guid = resolveTopic(q);
      if (!guid) {
        win.dispatchEvent(new win.CustomEvent("coo-bcf-notice", { detail: { message: fmt(t("issTopicMissing", "Issue {n} not found or not visible to you."), { n: q }) } }));
        return;
      }
      if (scopeOf(guid) !== "here") scope.set("all");   // a linked issue is always listed
      setTimeout(() => win.dispatchEvent(new win.CustomEvent("coo-bcf-open-topic", { detail: { guid } })), 50);
    };
    win.addEventListener("coo-cde-models-loaded", () => { modelsIn = true; tryOpen(); });
    loadedP.then(() => { issuesIn = true; tryOpen(); });
  }

  async function flush() {
    if (st.saving) { schedule(); return st.saving; }
    if (!st.dirty.size) return 0;
    if (!st.canWrite) { persistPending(); return 0; }
    st.saving = (async () => {
      let n = 0;
      for (const guid of [...st.dirty.keys()]) {
        const fields = st.dirty.get(guid);
        st.dirty.delete(guid);   // edits during this save re-add it
        try { if (await saveOne(guid, fields)) n++; }
        catch (err) {
          console.warn("[bcf-cde] save failed " + guid, err);
          const again = st.dirty.get(guid) || new Set();
          for (const f of fields) again.add(f);
          st.dirty.set(guid, again);
          if (err && err.readOnly) st.canWrite = false;
          win.dispatchEvent(new win.CustomEvent("coo-bcf-notice", { detail: { message: bcfText("saveFailed", win) + " " + (err && err.message || err) } }));
        }
      }
      persistPending();
      persistSeen();
      return n;
    })();
    try { return await st.saving; } finally { st.saving = null; }
  }

  // topics only in this browser (created before M4 or offline)
  function localOnly() {
    return core.topics().map((t) => t.guid).filter((g) => !st.byGuid.has(g) && !st.seen.has(g) && !st.dirty.has(g));
  }
  async function publishLocal(guids) {
    const list = guids || localOnly();
    if (!list.length || !st.canWrite) return 0;
    core.markDirty(list, ["__new"]);
    clearTimeout(st.timer);
    await flush();
    const ok = list.filter((g) => st.byGuid.has(g)).length;
    win.dispatchEvent(new win.CustomEvent("coo-bcf-notice", { detail: { message: ok + " " + bcfText("published", win), tone: "ok" } }));
    return ok;
  }
  // asked when an issue panel opens, once per session; "no" is remembered
  async function offerPublish(confirmFn) {
    if (st.offered || !st.canWrite) return 0;
    await st.loaded;
    const list = localOnly();
    if (!list.length) return 0;
    if (lsGet("declined") === list.length) return 0;
    st.offered = true;
    const ask = confirmFn || ((m) => win.confirm(m));
    if (!(await ask(list.length + " " + bcfText("offerPublish", win)))) { lsSet("declined", list.length); return 0; }
    return publishLocal(list);
  }

  // one toast per notice (core refusals, save failures, publish result);
  // repeated refusals within a few seconds show once
  let lastNotice = "", lastAt = 0;
  win.addEventListener("coo-bcf-notice", (e) => {
    const m = (e.detail && e.detail.message) || "";
    if (!m || (m === lastNotice && Date.now() - lastAt < 4000)) return;
    lastNotice = m; lastAt = Date.now();
    try { cdeToast(m, (e.detail && e.detail.tone) || "warn", 5000, win.document); } catch { /* no DOM */ }
  });
  win.addEventListener("focus", () => { refresh(false).catch((e) => console.warn("[bcf-cde] refresh failed", e)); });
  win.addEventListener("beforeunload", () => { if (st.dirty.size) persistPending(); });

  const api = {
    BUILD: BCF_CDE_BUILD,
    folder,
    get canWrite() { return st.canWrite; },
    ready: () => st.loaded,
    refresh: () => refresh(true),
    flush: () => { clearTimeout(st.timer); return flush(); },
    localOnly,
    publishLocal,
    offerPublish,
    pending: () => [...st.dirty.keys()],
    numberOf: (g) => st.numbers[g] || null,
    renumber: () => renumber(),
    fileOf: (g) => st.byGuid.get(g) || null,
    contacts: () => roster,
    refreshRoster: () => refreshRoster(true),
    scope,
    scopeOf,
  };
  st.loaded = loadAll().catch((e) => { console.warn("[bcf-cde] load failed", e); return 0; });
  watchTopicLink(st.loaded);
  win.__cooBcfCde = api;
  return api;
}

/* Wire the project layer once both the BCF core and the project context
 * exist (either may come first: the core waits for the engine, the
 * context for the folder handoff). */
export function attachBcfCde(core, win) {
  win = win || window;
  if (!core) return;
  let done = false;
  const tryAttach = () => {
    if (done || !win.__cdeCtx) return false;
    done = true;
    try { initBcfCde({ core, ctx: win.__cdeCtx, win }); }
    catch (e) { console.warn("[bcf-cde] init failed", e); }
    return true;
  };
  if (tryAttach()) return;
  for (const ev of ["coo-project-changed", "coo-models-changed"]) win.addEventListener(ev, tryAttach);
  let n = 0;
  const poll = () => { if (!tryAttach() && ++n < 60) setTimeout(poll, 1000); };
  setTimeout(poll, 1000);
}
