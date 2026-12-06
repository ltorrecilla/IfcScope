// ============================================================
// js/webifc/ifc-extract.js - IFC subset export, main-thread side
// ------------------------------------------------------------
// Spawns ifc-extract.worker.js, handles progress / cancel, delivers the
// result (download or project folder). Used by the 3D Export panel's IFC
// tab; the console probe stays for field tests.
//
//   extractInWorker(bytes, ids, opts, { onProgress, token })
//     -> Promise<{ bytes: Uint8Array, stats }>
//   bytes is TRANSFERRED to the worker (pass a fresh ArrayBuffer).
//   token.cancelled = true terminates the worker and rejects.
//
//   runIfcExport(cfg, { onProgress(pct 0..100, text), token })
//     -> { files: [{ name, bytes, rel? }], stats }
//   cfg: exp-panel state (modelIds, scope, storeys, classes) plus
//     ifcProps, ifcMaterials, ifcTypes, ifcHosts, ifcKeepGuids,
//     ifcDest: "download" | "project"
//   One IFC per model. Project folder: same folder as the source model,
//   never overwrites (numeric suffix), falls back to download when the
//   folder is read-only for this person.
//
//   ifcExportName(fileName, cfg) -> "<model>_<scope>_<yyyymmdd>.ifc"
//
// Console probe (active model):
//   await __ifcExtractProbe()                     visible elements
//   await __ifcExtractProbe("selection")          current selection
//   await __ifcExtractProbe("visible", { hosts: true, props: false })
// ============================================================

import { resolveScope } from "./exp-collect.js";
import { cdeToast } from "./coo-cde.js";

export const IFC_EXTRACT_RUNNER_BUILD = 2; // 2: runIfcExport (panel), project folder save

export function extractInWorker(bytes, ids, opts = {}, hooks = {}) {
  return new Promise((resolve, reject) => {
    let w;
    try {
      w = new Worker(new URL("./ifc-extract.worker.js", import.meta.url), { type: "module" });
    } catch (err) {
      reject(err);
      return;
    }
    const token = hooks.token || { cancelled: false };
    const reqId = Math.random().toString(36).slice(2);
    let settled = false;
    const finish = (fn, v) => {
      if (settled) return;
      settled = true;
      clearInterval(poll);
      try { w.terminate(); } catch { /* gone */ }
      fn(v);
    };
    const poll = setInterval(() => {
      if (token.cancelled) finish(reject, new Error("Export cancelled."));
    }, 100);
    w.addEventListener("error", (ev) => {
      ev.preventDefault?.();
      finish(reject, new Error(ev?.message || "IFC extract worker crashed (out of memory?)"));
    });
    w.addEventListener("message", (ev) => {
      const m = ev.data || {};
      if (m.type === "ready") {
        w.postMessage({ type: "extract", id: reqId, bytes, ids: Array.from(ids), opts }, [bytes]);
        return;
      }
      if (m.id !== reqId) return;
      if (m.type === "progress") { try { hooks.onProgress?.(m.p, m.phase); } catch { /* UI only */ } }
      else if (m.type === "done") finish(resolve, { bytes: new Uint8Array(m.ifc), stats: m.stats });
      else if (m.type === "error") finish(reject, new Error(m.message || "IFC extraction failed"));
    });
  });
}

// ─── naming ─────────────────────────────────────────────────────────────────
function dateTag() {
  const d = new Date(), p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}
function slug(s, fallback = "x") {
  const n = String(s ?? "").normalize("NFC").replace(/[\\/:*?"<>|\s]+/g, "_").replace(/_+/g, "_").replace(/^_+|_+$/g, "");
  return n || fallback;
}
function scopeTag(cfg) {
  if (cfg.scope === "storeys") {
    const st = cfg.storeys || [];
    return st.length === 1 ? slug(st[0], "storey") : "storeys";
  }
  if (cfg.scope === "selection") return "selection";
  if (cfg.scope === "visible") return "visible";
  return Array.isArray(cfg.classes) ? "classes" : "all";
}
export function ifcExportName(fileName, cfg) {
  const stem = String(fileName || "model").replace(/\.(ifc|frag|ifczip)$/i, "");
  return `${stem}_${scopeTag(cfg)}_${dateTag()}.ifc`;
}
function uniqueName(name, taken) {
  if (!taken.has(name.toLowerCase())) return name;
  const stem = name.replace(/\.ifc$/i, "");
  for (let i = 2; i < 1000; i++) {
    const n = `${stem}_${i}.ifc`;
    if (!taken.has(n.toLowerCase())) return n;
  }
  return `${stem}_${Date.now()}.ifc`;
}

// ─── delivery ───────────────────────────────────────────────────────────────
function download(bytes, name) {
  const url = URL.createObjectURL(new Blob([bytes], { type: "application/x-step" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 4000);
}
async function downloadAll(files) {
  for (let i = 0; i < files.length; i++) {
    download(files[i].bytes, files[i].name);
    if (i < files.length - 1) await new Promise((r) => setTimeout(r, 350));
  }
}

// CDE model record for a loaded File (same identity main.js uses)
function cdeModelForFile(ctx, file) {
  if (!ctx || !Array.isArray(ctx.models) || !file) return null;
  return ctx.models.find((m) => m.file === file)
    || ctx.models.find((m) => m.file && m.file.name === file.name && m.file.size === file.size)
    || null;
}

// -> { rel } saved, or { reason } when it must fall back to download
async function saveToProject(ctx, f, cfg) {
  const md = cdeModelForFile(ctx, f.source);
  if (!md) return { reason: "model is not part of the project" };
  if (ctx.readOnly) return { reason: "view-only access" };
  const parts = String(md.path).split("/").filter(Boolean);
  parts.pop();
  const folder = parts.join("/");
  if (typeof ctx.canUpload === "function") {
    let can = false;
    try { can = await ctx.canUpload(folder); } catch { can = false; }
    if (!can) return { reason: "no upload right in " + (folder || "/") };
  }
  let taken = new Set();
  try { taken = new Set((await ctx.listFiles(folder)).map((e) => String(e.name).toLowerCase())); } catch { /* empty */ }
  const name = uniqueName(f.name, taken);
  const rel = folder ? `${folder}/${name}` : name;
  try {
    await ctx.writeFile(rel, f.bytes);
  } catch (err) {
    return { reason: err?.readOnly ? "folder is read-only" : (err?.message || String(err)) };
  }
  ctx.appendEvents?.([{
    type: "model.extract", target: rel,
    payload: {
      source: md.path,
      sourceFingerprint: md.fp?.fp || null,
      elements: f.stats.selected,
      byClass: f.stats.byClass,
      scope: cfg.scope,
      storeys: cfg.scope === "storeys" ? cfg.storeys || [] : null,
      classes: Array.isArray(cfg.classes) ? cfg.classes : null,
      options: f.options,
    },
  }])?.catch?.((e) => console.warn("[ifc-extract] log event failed", e));
  return { rel, name };
}

// ─── panel runner ───────────────────────────────────────────────────────────
export async function runIfcExport(cfg, hooks = {}) {
  const token = hooks.token || { cancelled: false };
  const progress = (pct, text) => hooks.onProgress?.(Math.max(0, Math.min(100, pct)), text);
  const t0 = performance.now();
  const coo = window.__cooModels;

  progress(0, "Resolving scope…");
  const resolved = (await resolveScope(cfg)).filter((r) => r.localIds.length);
  if (!resolved.length) throw new Error("Nothing to export for this scope.");

  const options = {
    props: cfg.ifcProps !== false,
    materials: cfg.ifcMaterials !== false,
    types: cfg.ifcTypes !== false,
    hosts: !!cfg.ifcHosts,
    keepGuids: cfg.ifcKeepGuids !== false,
  };
  const files = [];
  const n = resolved.length;
  for (let i = 0; i < n; i++) {
    if (token.cancelled) break;
    const job = resolved[i];
    const source = coo?.raw?.(job.modelId)?.file;
    if (!source || !/\.ifc$/i.test(source.name || "")) {
      throw new Error(`${job.fileName}: no IFC source (loaded from .frag).`);
    }
    const label = n > 1 ? ` ${i + 1}/${n}` : "";
    progress((i / n) * 95, `Reading ${source.name}…`);
    let bytes;
    try { bytes = await source.arrayBuffer(); }
    catch { throw new Error(`${source.name}: the source file can no longer be read (moved or changed on disk?). Reload the model.`); }
    let guids = null;
    try { guids = await job.model.getGuidsByLocalIds(job.localIds); } catch { guids = null; }
    const name = ifcExportName(source.name, cfg);
    const res = await extractInWorker(bytes, job.localIds, { ...options, guids, outName: name }, {
      token,
      onProgress: (p, phase) => progress(((i + p) / n) * 95, `${phase}${label} · ${Math.round(p * 100)}%`),
    });
    files.push({ name, bytes: res.bytes, stats: res.stats, source, options, modelId: job.modelId });
  }
  if (token.cancelled) throw new Error("Export cancelled.");

  // deliver
  const ctx = window.__cdeCtx;
  const toProject = cfg.ifcDest === "project" && !!ctx;
  const saved = [], fallback = [];
  progress(96, toProject ? "Saving to project folder…" : `Downloading ${files.length} file(s)…`);
  if (toProject) {
    for (const f of files) {
      const r = await saveToProject(ctx, f, cfg);
      if (r.rel) { f.rel = r.rel; f.name = r.name; saved.push(r.rel); }
      else fallback.push({ f, reason: r.reason });
    }
    if (fallback.length) {
      await downloadAll(fallback.map((x) => x.f));
      const why = [...new Set(fallback.map((x) => x.reason))].join("; ");
      cdeToast(`Not saved to the project (${why}). Downloaded instead.`, "warn", 7000);
    }
    if (saved.length) cdeToast(`Saved: ${saved.map((r) => r.split("/").pop()).join(", ")}`, "ok");
  } else {
    await downloadAll(files);
  }

  const stats = {
    files: files.map((f) => f.rel || f.name),
    saved, downloaded: toProject ? fallback.length : files.length,
    elements: files.reduce((a, f) => a + f.stats.selected, 0),
    missing: files.reduce((a, f) => a + f.stats.missing, 0),
    dangling: files.reduce((a, f) => a + f.stats.dangling, 0),
    bytes: files.reduce((a, f) => a + f.stats.bytesOut, 0),
    perFile: files.map((f) => ({ name: f.name, ...f.stats })),
    ms: Math.round(performance.now() - t0),
  };
  const where = saved.length && !fallback.length ? " · saved to project" : saved.length ? " · partly saved" : "";
  const warn = stats.dangling ? ` · ${stats.dangling} broken reference(s), see console` : stats.missing ? ` · ${stats.missing} not found` : "";
  progress(100, `Done · ${stats.elements} elements · ${(stats.bytes / 1048576).toFixed(1)} MB${where}${warn}`);
  if (stats.dangling) console.warn("[ifc-extract] dangling references: please report", stats.perFile);
  console.info("[ifc-extract] export done", stats);
  return { files, stats };
}

// ─── console probe ──────────────────────────────────────────────────────────
if (typeof window !== "undefined") {
  window.__ifcExtractProbe = async (scope = "visible", opts = {}) => {
    const coo = window.__cooModels;
    const act = coo?.list?.().find((m) => m.active);
    if (!act) throw new Error("No active model.");
    const raw = coo.raw(act.id);
    const file = raw?.file;
    if (!file || !/\.ifc$/i.test(file.name)) throw new Error("Active model has no IFC source (loaded from .frag?).");

    const [r] = await resolveScope({ modelIds: [act.id], scope, classes: null, storeys: [] });
    const ids = r?.localIds || [];
    if (!ids.length) throw new Error(`Nothing in scope "${scope}".`);
    let guids = null;
    try { guids = await raw.model.getGuidsByLocalIds(ids); } catch { guids = null; }

    const outName = `${file.name.replace(/\.ifc$/i, "")}_subset_${dateTag()}.ifc`;
    console.log(`[ifc-extract] ${ids.length} elements from ${file.name}…`);
    let lastLog = -10;
    const res = await extractInWorker(await file.arrayBuffer(), ids, { ...opts, guids, outName }, {
      onProgress: (p, phase) => {
        const pct = Math.round(p * 100);
        if (pct - lastLog >= 10 || pct === 100) { lastLog = pct; console.log(`[ifc-extract] ${pct}% ${phase}`); }
      },
    });
    download(res.bytes, outName);
    const s = res.stats;
    console.log(`[ifc-extract] ${outName}: ${(s.bytesOut / 1048576).toFixed(2)} MB, ` +
      `${s.keptEntities.toLocaleString()} / ${s.sourceEntities.toLocaleString()} entities, ${s.ms.total} ms`);
    console.table(s.byClass);
    console.log("[ifc-extract] stats", s);
    if (s.dangling) console.warn(`[ifc-extract] ${s.dangling} dangling reference(s): please report.`);
    return s;
  };
}
