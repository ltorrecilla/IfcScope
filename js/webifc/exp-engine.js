// ============================================================
// exp-engine.js — 3D export orchestrator
// ============================================================
// resolveScope → per-model jobs (optionally per storey) → fetch meshes →
// group → encode → download. One file set per job; no zip (decision:
// always separate files).
//
//   runExport(cfg, hooks) → { files: [{ name, bytes }], stats }
//
// cfg (panel state):
//   modelIds, scope, storeys, classes           → see exp-collect.js
//   format:      "glb" | "obj" | "stl"
//   splitStorey: boolean       one file per storey (scope === "storeys")
//   grouping:    "element" | "class" | "storey" | "none"
//   axes:        "y-up" | "z-up"
//   units:       "m" | "mm"
//   colors:      boolean
//   naming:      "guid" | "name" | "class_name"   (element grouping labels)
//   download:    boolean (default true)
//
// hooks: { onProgress(pct, text), token: { cancelled } }
// ============================================================

import { resolveScope } from "./exp-collect.js";
import { fetchElementMeshes } from "./exp-mesh.js";
import { assemble, FORMATS } from "./exp-writers.js";
import { encodeGroups } from "./exp-pool.js";

export const EXP_ENGINE_BUILD = 4; // 4: names read in batches with progress; meshes released per encode task; task counts in progress
const LABEL_BATCH = 5000;

// ─── naming ─────────────────────────────────────────────────────────────────
function stem(fileName) {
  return String(fileName || "model").replace(/\.(ifc|frag|ifczip)$/i, "");
}
function slug(s, fallback = "x") {
  const n = String(s ?? "").normalize("NFKD").replace(/[^\w.\-]+/g, "_").replace(/^_+|_+$/g, "");
  return n || fallback;
}
function dateTag() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}
function unwrap(v) {
  if (v == null) return null;
  if (typeof v !== "object") return v;
  return unwrap(v.value ?? v.Value ?? v.NominalValue ?? null);
}

// element labels for "element" grouping: guid / name / class_name.
// Read in batches so a big model shows progress and a failing batch only
// loses its own names (fallback: local id).
async function labelsFor(model, localIds, naming, classOf, hooks = {}) {
  const out = new Map();
  if (naming !== "guid" && naming !== "name" && naming !== "class_name") return out;
  for (let s = 0; s < localIds.length; s += LABEL_BATCH) {
    if (hooks.token?.cancelled) return out;
    const ids = localIds.slice(s, s + LABEL_BATCH);
    let data = [];
    try { data = await model.getItemsData(ids, { attributesDefault: true }); } catch { data = []; }
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      const p = data[i] || {};
      const guid = unwrap(p._guid ?? p.GlobalId) || String(id);
      const name = unwrap(p.Name) || "";
      const cls = classOf.get(id) || "IFC";
      let label;
      if (naming === "guid") label = guid;
      else if (naming === "name") label = name || guid;
      else label = `${cls}_${name || guid}`;
      out.set(id, slug(label, String(id)));
    }
    hooks.onProgress?.(Math.round((Math.min(localIds.length, s + LABEL_BATCH) / localIds.length) * 100));
  }
  return out;
}

// ─── grouping ───────────────────────────────────────────────────────────────
function buildGroups(meshes, cfg, ctx) {
  const mode = FORMATS[cfg.format]?.groups ? cfg.grouping || "class" : "none";
  const buckets = new Map();
  const put = (key, mesh) => {
    let b = buckets.get(key);
    if (!b) { b = { name: key, meshes: [] }; buckets.set(key, b); }
    b.meshes.push(mesh);
  };
  for (const m of meshes.values()) {
    const id = m.localId;
    if (mode === "element") put(ctx.labels.get(id) || String(id), m);
    else if (mode === "class") put(ctx.classOf.get(id) || "IFC", m);
    else if (mode === "storey") put(ctx.storeyOf?.get(id) || "no_storey", m);
    else put(ctx.baseName, m);
  }
  const groups = [...buckets.values()];
  if (mode === "class" || mode === "storey") groups.sort((a, b) => a.name.localeCompare(b.name));
  return groups;
}

// ─── jobs ───────────────────────────────────────────────────────────────────
// A job = one output file set. Per model, optionally split per storey.
function planJobs(resolved, cfg) {
  const jobs = [];
  const tag = dateTag();
  for (const r of resolved) {
    if (!r.localIds.length) continue;
    const base = `${slug(stem(r.fileName))}`;
    if (cfg.scope === "storeys" && cfg.splitStorey && r.storeyOf) {
      const byStorey = new Map();
      for (const id of r.localIds) {
        const s = r.storeyOf.get(id) || "no_storey";
        if (!byStorey.has(s)) byStorey.set(s, []);
        byStorey.get(s).push(id);
      }
      for (const [s, ids] of byStorey) {
        jobs.push({ ...r, localIds: ids, baseName: `${base}_${slug(s)}_${tag}`, storey: s });
      }
    } else {
      jobs.push({ ...r, baseName: `${base}_${tag}` });
    }
  }
  return jobs;
}

// ─── download ───────────────────────────────────────────────────────────────
export async function downloadFiles(files, delayMs = 350) {
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const blob = new Blob([f.bytes], { type: f.mime || "application/octet-stream" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = f.name;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    // revoke after the browser has picked the blob up
    setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 4000);
    if (i < files.length - 1) await new Promise((r) => setTimeout(r, delayMs));
  }
}

// ─── run ────────────────────────────────────────────────────────────────────
export async function runExport(cfg, hooks = {}) {
  const token = hooks.token || { cancelled: false };
  const progress = (pct, text) => hooks.onProgress?.(Math.max(0, Math.min(100, pct)), text);
  const t0 = performance.now();
  const stats = { jobs: 0, elements: 0, tris: 0, bytes: 0, files: [], skipped: [], ms: { fetch: 0, names: 0, encode: 0, assemble: 0, download: 0 } };

  progress(0, "Resolving scope…");
  const resolved = await resolveScope({ ...cfg, needStoreys: cfg.grouping === "storey" });
  const jobs = planJobs(resolved, cfg);
  if (!jobs.length) throw new Error("Nothing to export for this scope.");

  const totalEl = jobs.reduce((n, j) => n + j.localIds.length, 0);
  let doneEl = 0;
  const files = [];

  for (let ji = 0; ji < jobs.length; ji++) {
    if (token.cancelled) break;
    const job = jobs[ji];
    const jobLabel = `${ji + 1}/${jobs.length} ${job.baseName}`;

    let t = performance.now();
    const { meshes, stats: ms } = await fetchElementMeshes(job.model, job.localIds, {
      token,
      onProgress: (p) => {
        const pct = ((doneEl + (job.localIds.length * p) / 100) / totalEl) * 90;
        progress(pct, `Reading geometry ${jobLabel} · ${p}%`);
      },
    });
    stats.ms.fetch += performance.now() - t;
    doneEl += job.localIds.length;
    if (token.cancelled) break;
    if (!meshes.size) { stats.skipped.push(job.baseName); continue; }
    const base = (doneEl / totalEl) * 90;

    t = performance.now();
    let labels = new Map();
    if (cfg.grouping === "element" && FORMATS[cfg.format].groups) {
      progress(base, `Reading names ${jobLabel}…`);
      labels = await labelsFor(job.model, [...meshes.keys()], cfg.naming || "class_name", job.classOf, {
        token,
        onProgress: (p) => progress(base, `Reading names ${jobLabel} · ${p}%`),
      });
      if (token.cancelled) break;
    }
    stats.ms.names += performance.now() - t;

    progress(base, `Encoding ${jobLabel}…`);
    t = performance.now();
    const groups = buildGroups(meshes, cfg, {
      labels, classOf: job.classOf, storeyOf: job.storeyOf, baseName: job.baseName,
    });
    const elementCount = meshes.size;
    meshes.clear(); // groups → encode tasks hold the meshes; each is released once encoded
    const wopts = { axes: cfg.axes, units: cfg.units, colors: cfg.colors !== false, baseName: job.baseName };
    const chunks = await encodeGroups(cfg.format, groups, wopts, {
      token,
      onProgress: (p, info) => progress(90 + (p / 100) * 5,
        `Encoding ${jobLabel} · ${p}%${info ? ` · ${info.tasksDone}/${info.tasks} tasks` : ""}`),
    });
    stats.ms.encode += performance.now() - t;
    progress(95, `Assembling ${jobLabel}…`);
    await new Promise((r) => setTimeout(r, 0));
    t = performance.now();
    const out = assemble(cfg.format, chunks, wopts);
    chunks.length = 0;
    stats.ms.assemble += performance.now() - t;
    for (const f of out) { files.push(f); stats.bytes += f.bytes.length; }
    stats.jobs++;
    stats.elements += elementCount;
    stats.tris += ms.tris;
    stats.files.push(...out.map((f) => f.name));
  }

  if (token.cancelled) throw new Error("Export cancelled.");
  if (cfg.download !== false && files.length) {
    progress(98, `Downloading ${files.length} file(s)…`);
    const t = performance.now();
    await downloadFiles(files);
    stats.ms.download = performance.now() - t;
  }
  for (const k of Object.keys(stats.ms)) stats.ms[k] = Math.round(stats.ms[k]);
  stats.ms.total = Math.round(performance.now() - t0);
  progress(100, `Done · ${stats.elements} elements · ${stats.tris.toLocaleString()} tris · ${(stats.bytes / 1048576).toFixed(1)} MB`);
  console.info("[exp] export done", stats);
  return { files, stats };
}

// ─── console probe ──────────────────────────────────────────────────────────
if (typeof window !== "undefined") {
  window.__expExportProbe = async (over = {}) => {
    const list = window.__cooModels?.list?.() || [];
    const cfg = {
      modelIds: list.map((m) => m.id),
      scope: "selection",
      storeys: [], classes: null, splitStorey: false,
      format: "glb", grouping: "class", axes: "y-up", units: "m", colors: true, naming: "class_name",
      download: true,
      ...over,
    };
    return runExport(cfg, { onProgress: (p, t) => console.log(`[exp] ${p.toFixed(0)}% ${t}`) });
  };
}
