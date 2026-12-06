// ==========================================
// liteAECO - IFC VIEWER: CDE BRIDGE (M1)
// save as js/webifc/coo-cde.js
// ------------------------------------------
// Project-mode entry for the viewer. The hub
// opens ifc-viewer-audit.html?project=<guid>&open=
// <rel>, where <rel> is either a federation
// (.ltf) or a single model (.ifc/.frag) inside
// the linked project folder.
//
// This module resolves that handoff into
// window.__cdeCtx:
//   { guid, handle, manifest, kind, ltf,
//     models: [{path, file, fp, tag, role}],
//     missing: [path], geo, author, localOnly }
// plus folder-side helpers used by main.js in
// steps 2-3: appendEvents, persistGeo,
// sidecarFor, readFragBuffer, writeFrag,
// retainFrags, offsetsEqual.
//
// M3.1: the handoff itself (params, folder
// permission, access level, identity) is
// liteAECO.app.open() from liteaeco-cde-app.js.
// This module keeps what is viewer-specific:
// manifest, .ltf, fingerprints, frags, reports.
//
// Local-only models: an IFC opened from outside
// the watched model folders (project.json) is
// viewed with this browser's cache only. No
// shared frag is read or written, no retention
// runs, and its coordinates never become the
// project offset (ctx.localOnly).
//
// Coordination packs (.ltc, coo-pack.js): an
// .ltc opened from the hub (open=<..>.ltc) or
// handed over from another tab (?pack=<id>)
// becomes a read-only federation ctx. Drops /
// picks of an .ltc are intercepted here.
//
// Project-wide model positions: ctx.poses
// (model.pose log events, reduced by
// js/liteaeco-ltc.js) - read by coo-project.
//
// Depends on window.liteAECO.cde (classic
// script ../js/liteaeco-cde.js, CDE_BUILD >= 15)
// and window.liteAECO.app (classic script
// ../js/liteaeco-cde-app.js), both loaded
// before /src/main.js runs.
//
// Write policy (M3.1):
//   user folders   -> app.writeFile: archive the
//                     old copy, log file.upload,
//                     per-folder upload rights
//   .liteaeco/...  -> raw write, never archived
//   read-only      -> frags allowed (writeFrag),
//                     cache writes via writeFile
//                     (clash snapshots) refused
//
// No params -> resolves null: scratch mode,
// the viewer behaves exactly as today.
// ==========================================

import { packCtxFromFile, receivePackFile, installPackIntercept, ensureLtc } from "./coo-pack.js";

export const CDE_VIEW_BUILD = 2;   // 2: coordination packs (.ltc), project-wide poses (ctx.poses), local-only IFC
const OVERLAY_ID = "coo-cde-overlay";

function t(key, fallback) {
  const d = (typeof window !== "undefined" && window.BASE_PAGE) || {};
  return d[key] || fallback;
}

/* ---------------- overlays ---------------- */
// Self-contained: the viewer has no shared dialog component. One overlay
// at a time; consent resolves a promise so the button click carries the
// user gesture that requestPermission needs.
function overlay(doc, { title, message, confirmLabel, cancelLabel }) {
  return new Promise((resolve) => {
    const old = doc.getElementById(OVERLAY_ID);
    if (old) old.remove();
    const wrap = doc.createElement("div");
    wrap.id = OVERLAY_ID;
    wrap.className = "fixed inset-0 z-[90] flex items-center justify-center";
    wrap.style.background = "rgba(15,23,42,.45)";
    wrap.innerHTML = `
<div class="bg-white rounded-2xl shadow-[0_8px_30px_rgba(0,0,0,0.12)] border border-white w-[400px] overflow-hidden">
  <div class="px-6 py-4 border-b border-slate-100 bg-slate-50/60">
    <h2 class="font-bold text-sm uppercase tracking-widest text-slate-900">${title}</h2>
  </div>
  <div class="p-6"><p class="text-xs text-slate-600 leading-relaxed whitespace-pre-line">${message}</p></div>
  <div class="px-6 py-4 border-t border-slate-100 flex justify-end gap-2 bg-slate-50/60">
    ${cancelLabel ? `<button id="coo-cde-cancel" class="px-3 py-2 text-xs font-bold uppercase tracking-widest text-slate-500 hover:text-slate-800 transition">${cancelLabel}</button>` : ""}
    <button id="coo-cde-ok" class="px-4 py-2 text-xs font-bold uppercase tracking-widest text-white bg-blue-600 hover:bg-blue-700 transition">${confirmLabel}</button>
  </div>
</div>`;
    doc.body.appendChild(wrap);
    wrap.addEventListener("click", (ev) => {
      if (ev.target.closest("#coo-cde-ok")) { wrap.remove(); resolve(true); }
      else if (ev.target.closest("#coo-cde-cancel")) { wrap.remove(); resolve(false); }
    });
  });
}

function errorOverlay(doc, message) {
  return overlay(doc, {
    title: t("cdeNoticeTitle", "Project"),
    message,
    confirmLabel: t("btnOk", "OK"),
  });
}

/* ---------------- path helpers ---------------- */
function splitRel(rel) {
  return String(rel || "").split("/").filter((s) => s.length);
}

async function getFileByRel(root, rel) {
  const parts = splitRel(rel);
  const name = parts.pop();
  let dir = root;
  for (const p of parts) dir = await dir.getDirectoryHandle(p, { create: false });
  return dir.getFileHandle(name, { create: false });
}

async function resolveFile(root, rel) {
  const fh = await getFileByRel(root, rel);
  return fh.getFile();   // a real File: name, size, lastModified, slice()
}

/* Project-mode toast (same role as the RASCI autosave toast): short,
 * bottom-right, auto-dismissing, one at a time. kind: info|ok|warn|error.
 * Shared by shared-results loading (M3.1) and decision autosave (M3.2). */
const TOAST_ID = "cde-toast";
export function cdeToast(message, kind = "info", ms = 5000, doc = (typeof document !== "undefined" ? document : null)) {
  if (!doc || !doc.body) return null;
  const tones = {
    info: "bg-slate-900 text-white",
    ok: "bg-emerald-600 text-white",
    warn: "bg-amber-500 text-white",
    error: "bg-red-600 text-white",
  };
  const old = doc.getElementById(TOAST_ID);
  if (old) old.remove();
  const el = doc.createElement("div");
  el.id = TOAST_ID;
  el.setAttribute("role", "status");
  el.className = "fixed bottom-4 right-4 z-[95] px-4 py-2.5 rounded-lg shadow-lg text-xs font-semibold "
    + (tones[kind] || tones.info) + " transition-opacity duration-300";
  el.textContent = message;
  doc.body.appendChild(el);
  const view = doc.defaultView || (typeof window !== "undefined" ? window : null);
  if (view && ms > 0) {
    view.setTimeout(() => { el.style.opacity = "0"; }, ms);
    view.setTimeout(() => { el.remove(); }, ms + 400);
  }
  return el;
}

export function offsetsEqual(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  const n = (v) => Math.round(Number(v) || 0);
  return n(a.x) === n(b.x) && n(a.y) === n(b.y) && n(a.z) === n(b.z);
}

/* ---------------- write policy ---------------- */
const CACHE_PREFIX = ".liteaeco/";
export function isCachePath(rel) {
  return String(rel || "").replace(/^\/+/, "").startsWith(CACHE_PREFIX);
}

function readOnlyError(rel) {
  const e = new Error("read-only for this person: " + rel);
  e.readOnly = true;
  return e;
}

/* app.writeFile hashes + verifies a File/Blob; callers pass ArrayBuffer,
 * typed arrays or strings. */
export function asBlob(data, name) {
  if (data && typeof data === "object" && typeof data.arrayBuffer === "function" && typeof data.size === "number") return data;
  const parts = [data == null ? "" : data];
  if (typeof File === "function") return new File(parts, name || "file");
  return new Blob(parts);
}

async function rawWrite(root, rel, data) {
  const parts = splitRel(rel);
  const name = parts.pop();
  let dir = root;
  for (const p of parts) dir = await dir.getDirectoryHandle(p, { create: true });
  const fh = await dir.getFileHandle(name, { create: true });
  const w = await fh.createWritable();
  await w.write(data);
  await w.close();
}

// an .ltc dropped or picked anywhere in the viewer opens as a pack (new tab)
if (typeof window !== "undefined" && window.document) {
  installPackIntercept(window, (m, k, ms) => cdeToast(m, k, ms));
}

/* ---------------- main entry ---------------- */
/**
 * Resolve the hub handoff. Returns the ctx (also set on window.__cdeCtx)
 * or null for scratch mode and for every failed handoff. opts are
 * injectable for the harness:
 *   { search, win, doc }
 */
export async function initCdeViewer(opts = {}) {
  const win = opts.win || (typeof window !== "undefined" ? window : null);
  const doc = opts.doc || (win && win.document);
  if (!win || !doc) return null;

  let params;
  try { params = new URLSearchParams(opts.search !== undefined ? opts.search : win.location.search); }
  catch { return null; }
  // coordination pack handed over by another viewer tab (no project folder)
  const packId = params.get("pack");
  if (packId && !params.get("project")) {
    const file = await receivePackFile(packId, win);
    if (!file) {
      await errorOverlay(doc, t("packGone", "The coordination pack is no longer available. Open it again from the viewer."));
      return null;
    }
    return packCtxFromFile(file, {
      win, source: "local", name: file.name,
      alert: (m) => errorOverlay(doc, m), toast: (m, k, ms) => cdeToast(m, k, ms, doc),
    });
  }
  if (!params.get("project") || !params.get("open")) return null;   // scratch mode

  const cde = win.liteAECO && win.liteAECO.cde;
  if (!cde || !cde.ltf || !cde.fingerprintIfc || !cde.identity || !cde.identity.whoAmI || !cde.files) {
    console.warn("[CDE] js/liteaeco-cde.js missing or older than build 15; opening in scratch mode.");
    return null;
  }
  const app = win.liteAECO.app;
  if (!app || typeof app.open !== "function") {
    console.warn("[CDE] js/liteaeco-cde-app.js not loaded; opening in scratch mode.");
    return null;
  }

  // ---- handoff: folder, permission, access, identity ----
  // app.open returns null (no params), {error} (reported / redirected),
  // or the base ctx. Everything but a ctx is scratch mode here.
  let base = null;
  try {
    base = await app.open({
      confirm: (fileName) => overlay(doc, {
        title: t("cdeOpenTitle", "Open project"),
        message: t("cdeOpenPrompt", "Open the project folder to load:") + "\n" + fileName,
        confirmLabel: t("btnOpen", "Open"),
        cancelLabel: t("btnCancel", "Cancel"),
      }),
      alert: (msg) => { errorOverlay(doc, msg); },
      text: {
        noHandle: t("cdeNoHandle", "This project has no linked folder on this machine.\nOpen it from the Project Hub first."),
        noAccess: t("cdeNoAccess", "Folder access was not granted."),
        readOnly: t("cdeReadOnly", ""),   // empty: keep the app helper's text
      },
    });
  } catch (e) {
    console.error("[CDE] handoff failed", e);
    base = null;
  }
  if (!base || base.error) return null;
  const guid = base.guid;
  const openRel = base.path;
  const handle = base.handle;
  const me = base.me || { author: null };
  const readOnly = !!base.readOnly;

  // ---- coordination pack inside the project: read-only, like a local pack ----
  if (/\.ltc$/i.test(openRel)) {
    let file = null;
    try { file = await base.readFile(openRel); } catch (e) { file = null; }
    if (!file) {
      await errorOverlay(doc, t("packUnreadable", "The coordination pack could not be read (folder syncing?)."));
      return null;
    }
    const pctx = await packCtxFromFile(file, {
      win, source: "hub", name: splitRel(openRel).pop(),
      alert: (m) => errorOverlay(doc, m), toast: (m, k, ms) => cdeToast(m, k, ms, doc),
    });
    if (pctx) pctx.backHref = base.backHref;
    return pctx;
  }

  // ---- manifest ----
  const manifest = await cde.readManifest(handle);
  if (!manifest || manifest.__readError) {
    await errorOverlay(doc, t("cdeManifestError",
      "project.json could not be read. The folder may still be syncing - try again in a moment."));
    return null;
  }

  // ---- what was opened ----
  const isLtf = /\.ltf$/i.test(openRel);
  let ltf = null;
  let wanted = [];   // [{path, tag, role}]
  if (isLtf) {
    const res = await cde.ltf.read(handle, openRel);
    if (!res.ok) {
      const reason = res.absent ? t("cdeLtfAbsent", "The federation file was not found.")
        : res.readError ? t("cdeLtfReadError", "The federation file could not be read (folder syncing?).")
          : t("cdeLtfInvalid", "This is not a valid liteAECO federation file.") + "\n" + (res.errors || []).join("; ");
      await errorOverlay(doc, reason);
      return null;
    }
    ltf = res.ltf;
    if (ltf.project && ltf.project !== guid) {
      console.warn("[CDE] .ltf belongs to project", ltf.project, "but was opened under", guid, "- continuing with the folder's project.");
    }
    wanted = (ltf.models || []).map((m) => ({ path: m.path, tag: m.tag || "", role: m.role || "reference" }));
  } else {
    wanted = [{ path: openRel, tag: "", role: "working" }];
  }

  // ---- access per federation member ----
  // app.open checked the opened path only. A visible .ltf may reference a
  // model in a folder this person may not see: never load it, never name it.
  const hidden = [];
  if (isLtf && cde.access && typeof cde.access.levelForMe === "function") {
    const visible = [];
    for (const w of wanted) {
      let lvl = null;
      try { lvl = await cde.access.levelForMe(handle, guid, w.path); } catch (e) { lvl = null; }
      if (lvl && lvl.see === false) hidden.push(w.path);
      else visible.push(w);
    }
    wanted = visible;
  }
  const hiddenNote = hidden.length
    ? "\n" + t("cdeSomeHidden", "Models in folders you cannot open were skipped:") + " " + hidden.length
    : "";

  // ---- resolve files + fingerprints ----
  const models = [];
  const missing = [];
  for (const w of wanted) {
    let file = null;
    try { file = await resolveFile(handle, w.path); } catch (e) { file = null; }
    if (!file) { missing.push(w.path); continue; }
    let fp = null;
    try { fp = await cde.fingerprintIfc(handle, w.path); } catch (e) { fp = null; }
    models.push({ path: w.path, file, fp, tag: w.tag, role: w.role });
  }
  if (!models.length) {
    await errorOverlay(doc, t("cdeNoModels",
      "None of the referenced model files were found in the project folder.")
      + (missing.length ? "\n" + missing.join("\n") : "") + hiddenNote);
    return null;
  }
  if (missing.length || hidden.length) {
    await errorOverlay(doc, (missing.length
      ? t("cdeSomeMissing", "Some models of this federation were not found and will be skipped:")
        + "\n" + missing.join("\n")
      : "") + hiddenNote);
  }

  // ---- log state (trusted, from whoAmI): geo + known versions ----
  const logState = me.state || null;
  const geo = (logState && logState.project && logState.project.geo && logState.project.geo.offset) || null;
  const author = me.author || "device:unknown";

  // ---- project-wide model positions (model.pose, admins write) ----
  // The core reducer ignores this event type: js/liteaeco-ltc.js reduces it.
  let poses = {};
  try {
    const L = await ensureLtc(win);
    poses = L.reducePoses((await cde.readLog(handle)).events);
  } catch (e) {
    console.warn("[CDE] model positions not read; this browser's own positions apply", e);
  }

  // ---- local-only model ----
  // Shared frags and the project offset belong to the watched model folders
  // (project.json). An IFC opened from anywhere else in the project is viewed
  // with this browser's cache only: nothing is written to .liteaeco/cache,
  // and its coordinates never become the project offset.
  const watchedFolders = (cde.paths && typeof cde.paths.modelFolders === "function" ? cde.paths.modelFolders(manifest) : [])
    .map((f) => String((f && f.path) || "").replace(/^\/+|\/+$/g, "")).filter(Boolean);
  const inWatched = (rel) => watchedFolders.some((b) => rel === b || String(rel).indexOf(b + "/") === 0);
  const localOnly = !isLtf && !inWatched(openRel);
  if (localOnly) console.info("[CDE] " + openRel + " is outside the model folders: local cache only, nothing shared.");

  // ---- ctx ----
  let session = null;
  const ctx = {
    guid, handle, manifest,
    kind: isLtf ? "federation" : "model", localOnly,
    openRel, path: openRel, name: base.name,
    ltf, models, missing, hiddenCount: hidden.length,
    geo: geo ? { x: Number(geo.x) || 0, y: Number(geo.y) || 0, z: Number(geo.z) || 0 } : null,
    logState, author, me,
    level: base.level, readOnly, backHref: base.backHref,
    // admin per the hub's access snapshot on this browser (false when unknown)
    isAdmin: !!(base.level && base.level.reason === "admin"),
    canUpload: base.canUpload,
    poses,
    toast(msg, kind, ms) { cdeToast(msg, kind, ms, doc); },

    /* Project-wide discipline of a model path: the log (model.discipline,
     * core build 18) first, the .ltf tag copy second, "" when neither. */
    disciplineFor(path) {
      const d = ctx.logState && ctx.logState.disciplines && ctx.logState.disciplines[path];
      if (d && d.code) return String(d.code);
      const m = (ctx.ltf && Array.isArray(ctx.ltf.models) ? ctx.ltf.models : []).find((x) => x && x.path === path);
      return m && m.tag ? String(m.tag).toUpperCase() : "";
    },

    /* append events through one session per viewer window */
    async appendEvents(events) {
      if (!events || !events.length) return;
      if (!session) session = cde.session(handle);
      await session.append(author, "ifc_audit", events);
    },

    /* project-level georef offset: first writer wins, later calls no-op.
     * A log event, not a file: allowed read-only (shared frags depend on it).
     * Returns true when THIS call persisted the offset. */
    async persistGeo(offset, byModelPath) {
      if (ctx.geo || ctx.localOnly) return false;   // a local-only file never sets the project offset
      const off = { x: Math.round(Number(offset.x) || 0), y: Math.round(Number(offset.y) || 0), z: Math.round(Number(offset.z) || 0) };
      await ctx.appendEvents([{
        type: "project.geo", target: null,
        payload: { offset: off, source: "derived", byModel: byModelPath || null },
      }]);
      ctx.geo = off;
      return true;
    },

    /* usable sidecar for a fingerprint (frag + sidecar present) or null.
     * Local-only models never use the shared cache. */
    sidecarFor(fp) { return ctx.localOnly ? Promise.resolve(null) : cde.frags.exists(handle, fp); },

    async readFragBuffer(fp) {
      const file = await resolveFile(handle, cde.frags.rel(fp, "frag"));
      return file.arrayBuffer();
    },

    /* frag FIRST, sidecar LAST (commit marker). meta joins the sidecar.
     * Allowed read-only: the shared cache saves everyone a conversion.
     * Refused for local-only models (nothing shared for the team). */
    async writeFrag(fp, buffer, meta) {
      if (ctx.localOnly) throw new Error("local-only model: shared frag not written");
      await rawWrite(handle, cde.frags.rel(fp, "frag"), buffer);
      const sc = Object.assign({}, meta || {});
      await cde.frags.writeSidecar(handle, fp, sc);
      return sc;
    },

    retainFrags() { return ctx.localOnly ? Promise.resolve({ deleted: [] }) : cde.frags.retain(handle, 2); },

    /* Write into the project folder; data: string, ArrayBuffer, view, Blob.
     *   .liteaeco/...  raw (caches), refused read-only
     *   anything else  app.writeFile: per-folder upload right, old copy
     *                  archived, logged as file.upload
     * Returns rel. */
    async writeFile(rel, data, opts) {
      if (isCachePath(rel)) {
        if (readOnly) throw readOnlyError(rel);
        await rawWrite(handle, rel, data);
        return rel;
      }
      const name = splitRel(rel).pop();
      await base.writeFile(rel, asBlob(data, name), opts);   // opts.archive "daily" (core build 20)
      return rel;
    },

    /* Text read from the project folder. null = absent; throws only on a
     * real read error (locked / syncing), so callers can tell the two apart. */
    async readText(rel) {
      let fh;
      try { fh = await getFileByRel(handle, rel); }
      catch (e) { if (e && e.name === "NotFoundError") return null; throw e; }
      return (await fh.getFile()).text();
    },

    /* Cache retention only. User files are never deleted from the viewer. */
    async removeFile(rel) {
      if (!isCachePath(rel)) throw new Error("removeFile: only .liteaeco/ paths: " + rel);
      if (readOnly) throw readOnlyError(rel);
      const parts = splitRel(rel);
      const name = parts.pop();
      let dir = handle;
      for (const p of parts) dir = await dir.getDirectoryHandle(p, { create: false });
      await dir.removeEntry(name);
    },

    /* [{path, name, size, lastModified}] directly inside rel (no recursion). */
    async listFiles(rel) {
      try { return (await cde.scanFolder(handle, rel, 1)).filter((e) => e.path.split("/").length === splitRel(rel).length + 1); }
      catch (e) { return []; }
    },

    /* M3.3 external data: one file per federation, next to the federations
     * folder (manifest, so a renumbered folder follows its config).
     * dataFile() is null outside federation mode. */
    dataFolder() {
      // project.json, else the core's default (core build 21): no path kept here
      const fed = cde.paths.appFolder(manifest, "model_viewer", "federations");
      return String(fed).replace(/\/+$/, "") + "/data";
    },
    dataFile() {
      if (!isLtf) return null;
      const baseName = splitRel(openRel).pop().replace(/\.ltf$/i, "");
      return ctx.dataFolder() + "/" + baseName + "_ExternalData.xlsx";
    },
    /* derived Model relationships results, same folder, one file per
     * federation AND use case: <coordination>_Relationships_<suffix>.xlsx */
    relationshipsFile(suffix) {
      const d = ctx.dataFile();
      if (!d) return null;
      const tag = String(suffix || "").replace(/[^A-Za-z0-9-]/g, "");
      return d.replace(/_ExternalData\.xlsx$/, tag ? "_Relationships_" + tag + ".xlsx" : "_Relationships.xlsx");
    },
    /* project file as File (throws NotFoundError when absent) and its hash */
    readFile(rel) { return base.readFile(rel); },
    hash(rel, mode) { return base.hash(rel, mode); },

    /* M4: BCF topics of this app, one .bcf per topic. project.json only
     * (apps.model_viewer.issues, core build 20); null on an older core,
     * then issues stay in this browser. */
    issuesFolder() {
      const f = cde.paths && typeof cde.paths.issuesFolder === "function" ? cde.paths.issuesFolder(manifest, "model_viewer") : null;
      return f || null;
    },

    /* M4 numbering: every app's issues folder declared in project.json
     * (one running number across all of them). */
    issueFolders() {
      if (!cde.paths || typeof cde.paths.issuesFolder !== "function") return [];
      const apps = (manifest && manifest.apps) || {};
      const out = [];
      for (const a of Object.keys(apps)) {
        if (!apps[a] || typeof apps[a].issues !== "string" || !apps[a].issues) continue;
        const f = cde.paths.issuesFolder(manifest, a);
        if (f && out.indexOf(f) < 0) out.push(f);
      }
      return out;
    },

    /* Where federation-scoped reports live (manifest, v2 default). */
    reportsFolder() {
      return cde.paths.appFolder(manifest, "model_viewer", "reports");
    },
    /* the project's people (hub roster): <admin folder>/members.xlsx */
    rosterFile() {
      return cde.paths.folder(manifest, "admin") + "/members.xlsx";
    },

    /* M4 5g: where the federations (.ltf) live (issue reassignment) */
    federationsFolder() {
      return cde.paths.appFolder(manifest, "model_viewer", "federations");
    },
  };

  win.__cdeCtx = ctx;
  return ctx;
}
