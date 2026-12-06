// ==========================================
// liteAECO - IFC VIEWER: COORDINATION PACK (.ltc)
// save as js/webifc/coo-pack.js
// ------------------------------------------
// Opens a coordination pack (js/liteaeco-ltc.js) like any other
// coordination: it builds the same window.__cdeCtx a federation gets
// from coo-cde.js, so main.js loads it unchanged. A pack is READ-ONLY:
//   - models are the packed frags (no IFC, no conversion, no cache write)
//   - nothing is written to a project folder or a project log
//   - clash detection runs; results stay in this session (download works)
//   - disciplines, positions and the journal note come from the pack
//
// Ways in:
//   1. from the hub: ?project=<guid>&open=<...>.ltc   (coo-cde -> packCtxFromFile)
//   2. drop / pick an .ltc in the viewer (no project): the file goes to a
//      NEW tab (?pack=<id>) by postMessage, because main.js boots a
//      coordination once per page. Nothing is uploaded or copied.
//
// Exposes: ensureLtc, packCtxFromFile, receivePackFile, installPackIntercept,
//          PACK_VIEW_BUILD
// ==========================================

import { FRAG_FORMAT_VERSION } from "./ifc-convert.js";

export const PACK_VIEW_BUILD = 1;
const MSG_REQ = "liteaeco-pack-request";
const MSG_FILE = "liteaeco-pack-file";

function t(key, fallback, vars) {
  const d = (typeof window !== "undefined" && window.BASE_PAGE) || {};
  let v = d[key] || fallback;
  if (vars) v = String(v).replace(/\{(\w+)\}/g, (m, x) => (vars[x] != null ? String(vars[x]) : m));
  return v;
}

/* js/liteaeco-ltc.js is a classic script (shared with the hub). Loaded on
 * demand next to js/liteaeco-cde.js, so no page needs a new script tag. */
let ltcLoading = null;
export function ensureLtc(win = window) {
  if (win.liteAECO && win.liteAECO.ltc) return Promise.resolve(win.liteAECO.ltc);
  if (ltcLoading) return ltcLoading;
  ltcLoading = new Promise((resolve, reject) => {
    const doc = win.document;
    const core = [...doc.querySelectorAll("script[src]")].find((s) => /liteaeco-cde\.js(\?|$)/.test(s.getAttribute("src") || ""));
    const src = core ? core.getAttribute("src").replace(/liteaeco-cde\.js(\?.*)?$/, "liteaeco-ltc.js") : "../js/liteaeco-ltc.js";
    const s = doc.createElement("script");
    s.src = src;
    s.onload = () => (win.liteAECO && win.liteAECO.ltc ? resolve(win.liteAECO.ltc) : reject(new Error("liteaeco-ltc.js loaded without API")));
    s.onerror = () => reject(new Error("js/liteaeco-ltc.js could not be loaded"));
    doc.head.appendChild(s);
  }).catch((err) => { ltcLoading = null; throw err; });
  return ltcLoading;
}

function readOnlyError(what) {
  const e = new Error(t("packReadOnly", "A coordination pack is read-only.") + (what ? " (" + what + ")" : ""));
  e.readOnly = true;
  return e;
}

/**
 * Pack file -> coordination ctx (read-only), or null after telling the user.
 *   file:  File / Blob of the .ltc
 *   opts:  { win, alert(msg) -> Promise, toast(msg, kind), source: "hub"|"local", name }
 */
export async function packCtxFromFile(file, opts = {}) {
  const win = opts.win || window;
  const say = opts.alert || ((m) => { win.alert(m); return Promise.resolve(); });
  let L;
  try { L = await ensureLtc(win); }
  catch (err) { await say(t("packNoReader", "The pack reader (js/liteaeco-ltc.js) could not be loaded.")); return null; }

  const r = await L.read(file);
  if (!r.ok) {
    await say(t("packInvalid", "This file is not a valid liteAECO coordination pack.") + "\n" + (r.error || ""));
    return null;
  }
  const m = r.manifest;
  if (m.fragFormatVersion && m.fragFormatVersion !== FRAG_FORMAT_VERSION) {
    await say(t("packOldFormat", "This pack was made with a different version of the viewer. Models may not display correctly; ask the sender for a new pack."));
  }

  let ltf = null;
  try { if (r.has("coordination.ltf")) ltf = await r.json("coordination.ltf"); } catch (e) { ltf = null; }
  let journal = {};
  try { if (r.has("journal.json")) journal = ((await r.json("journal.json")) || {}).models || {}; } catch (e) { journal = {}; }

  // models: the stored bytes are checked against the manifest (CRC-32)
  // before anything is loaded; a damaged model is skipped, not loaded
  const models = [], missing = [], poses = {}, disciplines = {};
  const created = Date.parse(m.createdAt || "") || 0;
  for (const md of m.models) {
    const fileName = L.safeText(md.file || md.name, 200);
    let ok = false;
    try { ok = await r.verify(md.frag); } catch (e) { ok = false; }
    if (!ok) { missing.push(md.name || fileName); continue; }
    const blob = await r.blob(md.frag);
    const f = new File([blob], fileName, { type: "application/octet-stream", lastModified: created });
    const tag = String(md.tag || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12);
    models.push({
      path: fileName, file: f, tag, role: "reference",
      fp: md.fingerprint ? { fp: String(md.fingerprint), size: f.size, headerTimestamp: md.versionDate || null } : null,
      displayName: L.safeText(md.name || fileName, 200),
    });
    if (md.pose) poses[fileName] = L.normPose(md.pose);
    if (tag) disciplines[fileName] = { code: tag };
  }
  if (!models.length) {
    await say(t("packNoModels", "None of the models in this pack could be read.") + (missing.length ? "\n" + missing.join("\n") : ""));
    return null;
  }
  if (missing.length) {
    await say(t("packSomeDamaged", "Some models in this pack are damaged and were skipped:") + "\n" + missing.join("\n"));
  }

  const off = m.projectOffset && typeof m.projectOffset === "object"
    ? { x: Number(m.projectOffset.x) || 0, y: Number(m.projectOffset.y) || 0, z: Number(m.projectOffset.z) || 0 } : null;
  const project = m.project || {};
  const coord = m.coordination || {};
  const packName = L.safeText(opts.name || (file && file.name) || coord.name || "pack", 200);

  const ctx = {
    pack: true, packManifest: m, packSource: opts.source || "local",
    guid: "pack:" + L.safeText(coord.id || packName, 80),
    handle: null,
    manifest: {
      guid: "pack:" + L.safeText(coord.id || packName, 80),
      title: L.safeText(project.title || coord.name || packName, 200),
      number: L.safeText(project.number || "", 80),
      client: "", address: "", type: "",
    },
    kind: "federation", localOnly: false,
    openRel: packName, path: packName, name: packName,
    ltf: ltf || { name: coord.name || packName, id: coord.id || "", models: models.map((x) => ({ path: x.path, tag: x.tag })), clash: {} },
    models, missing, hiddenCount: 0,
    geo: off,
    logState: { disciplines, models: {}, project: {} },
    author: "", me: { author: null },
    level: { see: true, upload: false, reason: "pack" }, readOnly: true, backHref: null,
    isAdmin: false,
    canUpload: () => Promise.resolve(false),
    poses,

    /* journal: the note(s) of the packed version, authors already removed */
    journalFor(fileName) {
      const list = journal[fileName] || journal[(models.find((x) => x.path === fileName) || {}).displayName] || [];
      return Array.isArray(list) ? list.slice(0, 20).map((n) => ({
        date: L.safeText(n && n.date, 40),
        tags: Array.isArray(n && n.tags) ? n.tags.map((x) => L.safeText(x, 20)).slice(0, 8) : [],
        text: L.safeText(n && n.text, 4000),
      })) : [];
    },
    disciplineFor(path) {
      const d = disciplines[path];
      return d && d.code ? d.code : "";
    },
    toast(msg, kind, ms) { if (typeof opts.toast === "function") opts.toast(msg, kind, ms); },

    // ---- read-only: nothing leaves this browser tab ----
    appendEvents() { return Promise.resolve(); },
    persistGeo() { return Promise.resolve(false); },
    sidecarFor() { return Promise.resolve(null); },
    readFragBuffer() { return Promise.reject(readOnlyError("frag cache")); },
    writeFrag() { return Promise.reject(readOnlyError("frag cache")); },
    retainFrags() { return Promise.resolve({ deleted: [] }); },
    writeFile(rel) { return Promise.reject(readOnlyError(rel)); },
    readText() { return Promise.resolve(null); },
    removeFile(rel) { return Promise.reject(readOnlyError(rel)); },
    listFiles() { return Promise.resolve([]); },
    dataFolder() { return null; },
    dataFile() { return null; },
    relationshipsFile() { return null; },
    readFile(rel) { const e = new Error("not in a pack: " + rel); e.name = "NotFoundError"; return Promise.reject(e); },
    hash() { return Promise.resolve(null); },
    issuesFolder() { return null; },          // issues stay in this browser
    issueFolders() { return []; },
    reportsFolder() { return t("packReportsFolder", "coordination pack (read-only)"); },
    rosterFile() { return null; },
    federationsFolder() { return null; },
  };
  win.__cdeCtx = ctx;
  return ctx;
}

/* ---------------- local open: hand the file to a new tab ---------------- */
const pending = new Map();   // id -> File (kept while this tab is open)
let listening = false;
function listen(win) {
  if (listening) return;
  listening = true;
  win.addEventListener("message", (e) => {
    if (e.origin !== win.location.origin || !e.data || e.data.type !== MSG_REQ) return;
    const file = pending.get(e.data.id);
    if (file && e.source) e.source.postMessage({ type: MSG_FILE, id: e.data.id, file }, win.location.origin);
  });
}
function newId() {
  return (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2)).replace(/[^a-z0-9-]/gi, "");
}
async function openLocalPack(file, win, toast) {
  let L;
  try { L = await ensureLtc(win); } catch (e) { toast(t("packNoReader", "The pack reader (js/liteaeco-ltc.js) could not be loaded."), "error"); return; }
  if (!(await L.sniff(file))) {
    toast(t("packInvalid", "This file is not a valid liteAECO coordination pack."), "error", 7000);
    return;
  }
  listen(win);
  const id = newId();
  pending.set(id, file);
  const url = win.location.pathname + "?pack=" + encodeURIComponent(id);
  const w = win.open(url, "_blank");
  if (!w) toast(t("packPopupBlocked", "The browser blocked the new tab. Allow popups for this page and try again."), "warn", 8000);
  else toast(t("packOpening", "Opening the coordination pack in a new tab..."), "info", 4000);
}

/* new tab: ask the opener for the file (same origin only). null on timeout. */
export function receivePackFile(id, win = window, ms = 15000) {
  return new Promise((resolve) => {
    const op = win.opener;
    if (!op || !id) { resolve(null); return; }
    let done = false;
    const onMsg = (e) => {
      if (e.origin !== win.location.origin || !e.data || e.data.type !== MSG_FILE || e.data.id !== id) return;
      done = true;
      win.removeEventListener("message", onMsg);
      resolve(e.data.file || null);
    };
    win.addEventListener("message", onMsg);
    try { op.postMessage({ type: MSG_REQ, id }, win.location.origin); } catch (e) { /* opener gone */ }
    win.setTimeout(() => { if (!done) { win.removeEventListener("message", onMsg); resolve(null); } }, ms);
  });
}

/* Drop zone + file picker: an .ltc never reaches the IFC loader. Capture
 * phase on the document runs before main.js's handlers on the page. */
export function installPackIntercept(win = window, toast = () => { }) {
  if (!win || !win.document || win.__ltcIntercept) return;
  win.__ltcIntercept = true;
  const doc = win.document;
  const isPack = (f) => f && /\.ltc$/i.test(f.name || "");
  const pick = (files) => [...(files || [])].find(isPack) || null;
  const allowPicker = () => {
    const inp = doc.getElementById("fileInput");
    if (inp && inp.accept && !/\.ltc/i.test(inp.accept)) inp.accept += ",.ltc";
  };
  if (doc.readyState === "loading") doc.addEventListener("DOMContentLoaded", allowPicker);
  else allowPicker();
  const onFiles = (e, files) => {
    const f = pick(files);
    if (!f) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if ([...files].some((x) => !isPack(x))) toast(t("packOnlyPack", "A coordination pack opens on its own: the other files were ignored."), "warn", 6000);
    openLocalPack(f, win, toast);
  };
  win.addEventListener("drop", (e) => onFiles(e, e.dataTransfer && e.dataTransfer.files), true);
  ["change", "input"].forEach((type) => win.addEventListener(type, (e) => {
    const el = e.target;
    if (!el || el.tagName !== "INPUT" || el.type !== "file") return;
    if (!pick(el.files)) return;
    onFiles(e, el.files);
    try { el.value = ""; } catch (err) { /* read-only in some browsers */ }
  }, true));
}
