// ============================================================
// exp-pool.js — encode groups in parallel across module workers
// ============================================================
//   encodeGroups(format, groups, opts, hooks) → chunks[] (group order)
//
// Groups are cut into tasks of ~TASK_TRIS triangles (big groups split,
// small groups packed together) and run largest-first over N workers
// (hardwareConcurrency - 1, capped at 6).
//
// Robustness (build 5):
//   - meshes are COPIED to the worker, not transferred, so a failed task
//     can be retried; the pool drops its own reference once a task is done
//   - watchdog: a task with no message for SILENCE_MS is treated as a dead
//     worker (a worker killed for memory may never fire "error")
//   - "messageerror" is handled like "error"
//   - a failed/stalled worker is terminated and replaced, never reused
//   - retry ladder: 1st failure → split the task in two on fresh workers,
//     2nd failure → encode inline on the main thread, then give up
//   - progress counts triangles inside running tasks (worker heartbeats)
//
// NOTE: consumes `groups` — their mesh lists are emptied once planned, so
// meshes can be garbage-collected task by task.
// ============================================================

import { encodeGroupChunk, prepareGroups, mergeChunks } from "./exp-writers.js";

export const EXP_POOL_BUILD = 5; // 5: watchdog, worker replacement, retry ladder, packed tasks, live progress
const TASK_TRIS = 250_000;  // target triangles per task
const TASK_GROUPS = 400;    // max groups packed into one task (element grouping)
const SILENCE_MS = 30_000;  // no message from a busy worker for this long → dead
const MAX_ATTEMPTS = 2;     // worker attempts before inline encoding

let _slots = null;
let _broken = false;

function poolSize() {
  const hc = typeof navigator !== "undefined" && navigator.hardwareConcurrency;
  return Math.max(1, Math.min(6, (hc || 4) - 1));
}
function spawn() {
  // Vite bundles the worker (with exp-writers.js) ONLY for this exact form:
  // new Worker(new URL("./exp-worker.js", import.meta.url), { type: "module" }).
  // A URL made first and passed later was copied as a plain file without
  // its imports: the file was missing from dist/ and every export ran inline.
  return new Worker(new URL("./exp-worker.js", import.meta.url), { type: "module" });
}
function ensurePool() {
  if (_broken) return null;
  if (_slots) return _slots;
  try {
    _slots = Array.from({ length: poolSize() }, () => ({ w: spawn() }));
    return _slots;
  } catch (err) {
    console.warn("[exp-pool] workers unavailable, encoding inline:", err?.message || err);
    _broken = true;
    return null;
  }
}
// kill a worker and put a fresh one in its slot; false if workers can no longer be made
function replaceWorker(slot) {
  try { slot.w.terminate(); } catch { /* already gone */ }
  try { slot.w = spawn(); return true; }
  catch (err) { console.warn("[exp-pool] cannot respawn worker:", err?.message || err); slot.w = null; return false; }
}
export function releasePool() {
  for (const s of _slots || []) { try { s.w?.terminate(); } catch { /* */ } }
  _slots = null;
}

function meshTris(m) { return m.indices.length / 3; }
function meshVerts(m) { return m.positions.length / 3; }

// ─── planning ───────────────────────────────────────────────────────────────
// item = one piece of one group: { gi, ord, span, tris, group }
// ord/span order the pieces of a group (a retry split halves the span).
function planItems(prepared) {
  const items = [];
  prepared.forEach((g, gi) => {
    let cur = [], curTris = 0, sub = 0, vBase = g.vBase ?? 1;
    const flush = (force) => {
      if (!cur.length && !force) return;
      items.push({ gi, ord: sub, span: 1, tris: curTris,
        group: { name: g.name, objName: g.objName, vBase, omitHeader: sub > 0, meshes: cur } });
      for (const m of cur) vBase += meshVerts(m);
      cur = []; curTris = 0; sub++;
    };
    for (const m of g.meshes) {
      cur.push(m);
      curTris += meshTris(m);
      if (curTris >= TASK_TRIS) flush();
    }
    if (cur.length || !sub) flush(true);
  });
  return items;
}
// pack small items together so element grouping is not one message per element
function packTasks(items) {
  const tasks = [];
  let cur = null;
  for (const it of items) {
    if (!cur || cur.tris + it.tris > TASK_TRIS || cur.items.length >= TASK_GROUPS) {
      cur = { items: [], tris: 0, attempt: 0 };
      tasks.push(cur);
    }
    cur.items.push(it);
    cur.tris += it.tris;
  }
  return tasks;
}
// split a failed task in two. Several items → halve the list; one item →
// halve its meshes (OBJ: 2nd half continues the vertex numbering).
function splitTask(task) {
  const next = task.attempt + 1;
  const mk = (items) => ({ items, tris: items.reduce((n, i) => n + i.tris, 0), attempt: next });
  if (task.items.length > 1) {
    const h = Math.ceil(task.items.length / 2);
    return [mk(task.items.slice(0, h)), mk(task.items.slice(h))];
  }
  const it = task.items[0];
  const ms = it.group.meshes;
  if (ms.length < 2) return [mk([it])];
  const h = Math.ceil(ms.length / 2);
  const a = ms.slice(0, h), b = ms.slice(h);
  const span = it.span / 2;
  let vb = it.group.vBase ?? 1;
  for (const m of a) vb += meshVerts(m);
  const piece = (meshes, ord, vBase, omitHeader) => ({
    gi: it.gi, ord, span, tris: meshes.reduce((n, m) => n + meshTris(m), 0),
    group: { ...it.group, vBase, omitHeader, meshes },
  });
  return [
    mk([piece(a, it.ord, it.group.vBase, it.group.omitHeader)]),
    mk([piece(b, it.ord + span, vb, true)]),
  ];
}
function encodeInline(format, task, opts) {
  return task.items.map((it) => encodeGroupChunk(format, it.group, opts));
}

// ─── run ────────────────────────────────────────────────────────────────────
export async function encodeGroups(format, groups, opts, hooks = {}) {
  const prepared = format === "obj" ? prepareGroups(groups) : groups;
  const items = planItems(prepared);
  for (const g of groups) g.meshes = [];   // only tasks hold meshes from here on
  for (const g of prepared) g.meshes = [];
  const tasks = packTasks(items);
  const totalTris = tasks.reduce((n, t) => n + t.tris, 0) || 1;
  const totalTasks = tasks.length;
  const pieces = prepared.map(() => []);    // gi → [{ ord, chunk }]
  let doneTris = 0, doneTasks = 0;
  const live = new Map();                   // task → tris done inside a running worker
  const stats = { retries: 0, splits: 0, inline: 0, replaced: 0 };
  const t0 = performance.now();

  let lastPct = -1, lastAt = 0;
  const report = (force) => {
    let running = 0;
    for (const v of live.values()) running += v;
    const pct = Math.min(99, Math.floor(((doneTris + running) / totalTris) * 100));
    const now = performance.now();
    if (!force && pct === lastPct && now - lastAt < 500) return;
    lastPct = pct; lastAt = now;
    hooks.onProgress?.(pct, { tasksDone: doneTasks, tasks: totalTasks });
  };
  const finish = (task, chunks) => {
    task.items.forEach((it, k) => pieces[it.gi].push({ ord: it.ord, chunk: chunks[k] }));
    doneTris += task.tris;
    doneTasks++;
    for (const it of task.items) it.group.meshes = null; // release
    task.items = [];
    live.delete(task);
    report(true);
  };
  const cancelled = () => !!hooks.token?.cancelled;

  const slots = ensurePool();
  if (!slots || tasks.length === 1) {
    for (const task of tasks) {
      if (cancelled()) throw new Error("Export cancelled.");
      finish(task, encodeInline(format, task, opts));
      await new Promise((r) => setTimeout(r, 0));
    }
  } else {
    // largest first: keeps the tail short. Retried halves go to the front.
    const queue = tasks.slice().sort((a, b) => b.tris - a.tris);
    const timings = [];
    let seq = 0, postMs = 0, fatal = null, inFlight = 0;
    const running = new Set(); // { slot, abort }

    // one task on one worker → { chunks } | { fail: reason }
    const runOn = (slot, task) => new Promise((resolve) => {
      const w = slot.w;
      const id = ++seq;
      const tStart = performance.now();
      let timer = null, settled = false;
      const done = (r) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        w.removeEventListener("message", onMsg);
        w.removeEventListener("error", onErr);
        w.removeEventListener("messageerror", onMsgErr);
        running.delete(entry);
        resolve(r);
      };
      const arm = () => { clearTimeout(timer); timer = setTimeout(() => done({ fail: `no answer for ${SILENCE_MS / 1000} s` }), SILENCE_MS); };
      const onMsg = (e) => {
        const d = e.data;
        if (d?.id !== id) return;
        if (d.type === "progress") { live.set(task, d.tris || 0); arm(); report(); return; }
        if (d.type === "error") { done({ fail: d.error }); return; }
        if (d.type === "done") {
          timings.push({ task: `${task.items[0]?.group.name ?? "?"}${task.items.length > 1 ? ` +${task.items.length - 1}` : ""}`, groups: task.items.length, tris: d.tris, ms: d.ms, wall: Math.round(performance.now() - tStart) });
          done({ chunks: d.chunks });
        }
      };
      const onErr = (err) => { err?.preventDefault?.(); done({ fail: err?.message || "worker error" }); };
      const onMsgErr = () => done({ fail: "answer could not be read" });
      const entry = { slot, abort: () => done({ fail: "cancelled" }) };
      running.add(entry);
      w.addEventListener("message", onMsg);
      w.addEventListener("error", onErr);
      w.addEventListener("messageerror", onMsgErr);
      arm();
      try {
        const tp = performance.now();
        w.postMessage({ id, format, groups: task.items.map((i) => i.group), opts });
        postMs += performance.now() - tp;
      } catch (err) {
        done({ fail: `post failed: ${err?.message || err}` });
      }
    });

    const handleFail = async (slot, task, reason) => {
      const label = `${task.items[0]?.group.name ?? "?"} (${task.items.length} group(s), ${task.tris.toLocaleString()} tris)`;
      console.warn(`[exp-pool] task ${label} failed on attempt ${task.attempt + 1}: ${reason} → worker replaced`);
      live.delete(task);
      stats.replaced++;
      if (!replaceWorker(slot)) slot.dead = true;
      if (task.attempt + 1 < MAX_ATTEMPTS) {
        const halves = splitTask(task);
        stats.retries++;
        if (halves.length > 1) stats.splits++;
        queue.unshift(...halves);
        console.info(`[exp-pool] retrying ${label} as ${halves.length} task(s)`);
        return;
      }
      console.warn(`[exp-pool] encoding ${label} on the main thread`);
      stats.inline++;
      await new Promise((r) => setTimeout(r, 0));
      try { finish(task, encodeInline(format, task, opts)); }
      catch (err) { fatal = new Error(`Encoding failed for ${task.items[0]?.group.name ?? "a group"}: ${err?.message || err}`); }
    };

    // cancel: stop running tasks right away (terminate their workers)
    const cancelPoll = setInterval(() => {
      if (!cancelled()) return;
      for (const r of [...running]) { r.abort(); replaceWorker(r.slot); }
    }, 250);

    // a lane with an empty queue waits while others run: a failed task
    // comes back as two halves that idle lanes should pick up
    const lanes = slots.map(async (slot) => {
      while (!fatal && !slot.dead) {
        if (cancelled()) return;
        if (!queue.length) {
          if (!inFlight) return;
          await new Promise((r) => setTimeout(r, 50));
          continue;
        }
        const task = queue.shift();
        inFlight++;
        try {
          const r = await runOn(slot, task);
          if (cancelled()) return;
          if (r.chunks && r.chunks.length === task.items.length) finish(task, r.chunks);
          else await handleFail(slot, task, r.fail || "incomplete answer");
        } finally { inFlight--; }
      }
    });
    try { await Promise.all(lanes); } finally { clearInterval(cancelPoll); }
    if (cancelled()) throw new Error("Export cancelled.");
    if (fatal) throw fatal;
    // every lane dead but work left → finish inline
    while (queue.length) {
      const task = queue.shift();
      stats.inline++;
      finish(task, encodeInline(format, task, opts));
      await new Promise((r) => setTimeout(r, 0));
    }
    const enc = timings.reduce((n, x) => n + x.ms, 0);
    const retry = stats.retries || stats.inline ? ` · retries ${stats.retries} (split ${stats.splits}) · inline ${stats.inline} · workers replaced ${stats.replaced}` : "";
    console.info(`[exp-pool] ${totalTasks} tasks (${items.length} pieces, ${totalTris.toLocaleString()} tris) on ${slots.length} workers · ${Math.round(performance.now() - t0)} ms wall · in-worker encode ${enc} ms total · postMessage ${Math.round(postMs)} ms${retry}`);
    // per-task table only on demand: localStorage.setItem("exp.debug", "1")
    try { if (localStorage.getItem("exp.debug")) console.table(timings.sort((a, b) => b.wall - a.wall).slice(0, 8)); } catch { /* private mode */ }
  }

  // merge pieces back into one chunk per group, group order preserved
  let kind = null;
  for (const ps of pieces) if (ps.length) { kind = ps[0].chunk.kind; break; }
  return pieces.map((ps) => {
    if (!ps.length) throw new Error("A group was not encoded.");
    ps.sort((a, b) => a.ord - b.ord);
    return mergeChunks(kind, ps.map((p) => p.chunk));
  });
}
