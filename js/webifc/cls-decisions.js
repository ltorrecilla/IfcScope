// ============================================================
// cls-decisions.js - shared clash decisions (M3.2)
// ------------------------------------------------------------
// Human status/comment changes are project-wide: each one becomes a
// clash.decision event in the project log (core build 17), keyed by
// the sorted GUID pair, so every coordinator sees the same decision
// on the same clash, whatever federation or run found it.
//
//   edit -> store pending -> 2 s quiet (or Ctrl+S) -> one append batch
//   open  -> replay decisions from ctx.logState
//   focus -> re-read the log (throttled 10 s) and replay
//
// Replay rules live in cls-store.replayDecisions (pending edits win,
// vanished clashes keep a dormant decision, "Resolved" is not replayed).
// See-only: edits stay local, nothing is published.
// ============================================================

import { cdeToast } from "./coo-cde.js";

export const FLUSH_MS = 2000;
export const REFRESH_MS = 10000;
const DIRTY_REASON = "clash-decisions";

// pending items -> log events
export function decisionEvents(items, federationId) {
  const out = [];
  for (const it of items || []) {
    if (!it || !it.clashKey) continue;
    const payload = { pairKey: it.pairKey || "", num: it.num || 0, federationId: federationId || "" };
    let any = false;
    if (typeof it.status === "string") { payload.status = it.status; any = true; }
    if (typeof it.comment === "string") { payload.comment = it.comment; any = true; }
    if (any) out.push({ type: "clash.decision", target: it.clashKey, payload });
  }
  return out;
}

/**
 * store: cls-store api. opts (injectable for the harness):
 *   { win, doc, log(text, cls), toast(msg, kind), setTimeout, clearTimeout, now }
 */
export function initClsDecisions(store, opts = {}) {
  const win = opts.win || window;
  const doc = opts.doc || (win && win.document);
  const log = opts.log || (() => { });
  const toast = opts.toast || ((m, k) => cdeToast(m, k));
  const setT = opts.setTimeout || ((f, ms) => setTimeout(f, ms));
  const clearT = opts.clearTimeout || ((h) => clearTimeout(h));
  const now = opts.now || (() => Date.now());

  const ctxOf = () => {
    const c = win.__cdeCtx;
    return c && typeof c.appendEvents === "function" ? c : null;
  };
  const dirty = (on) => {
    const d = win.__appDirty;
    if (d) d[on ? "set" : "clear"](DIRTY_REASON);
  };

  let timer = null;
  let flushing = null;
  let warnedReadOnly = false;
  let lastRefresh = 0;

  function schedule() {
    if (timer) clearT(timer);
    timer = setT(() => { timer = null; flush(); }, FLUSH_MS);
  }

  function onPending() {
    const ctx = ctxOf();
    if (!ctx) return;                 // scratch mode: local only, as before
    if (ctx.readOnly) {
      store.takePending();            // see-only: never published, team state may replace it
      if (!warnedReadOnly) {
        warnedReadOnly = true;
        log("[federation] Clash decisions not shared: view-only access.", "text-amber-600");
      }
      return;
    }
    dirty(true);
    schedule();
  }

  async function flush() {
    if (flushing) return flushing;
    const ctx = ctxOf();
    if (!ctx || ctx.readOnly) return 0;
    if (timer) { clearT(timer); timer = null; }
    const items = store.takePending();
    if (!items.length) { dirty(false); return 0; }
    flushing = (async () => {
      try {
        const events = decisionEvents(items, (ctx.ltf && ctx.ltf.id) || "");
        await ctx.appendEvents(events);
        toast(`${events.length} clash decision(s) saved`, "info");
        return events.length;
      } catch (err) {
        store.restorePending(items);
        log("[federation] clash decisions not saved: " + (err?.message || err) +
          ". Retrying on the next change or Ctrl+S.", "text-red-600");
        return 0;
      } finally {
        flushing = null;
        if (store.pendingCount()) { dirty(true); } else dirty(false);
      }
    })();
    const n = await flushing;
    // edits made while the batch was in flight: next quiet period
    if (n && store.pendingCount() && !timer) schedule();
    return n;
  }

  // open: decisions already in the trusted state from the handoff
  async function applyFromCtx() {
    const ctx = ctxOf();
    if (!ctx) return 0;
    await store.ready();
    const map = ctx.logState && ctx.logState.clash ? ctx.logState.clash.decisions : null;
    return store.applyDecisions(map || null);
  }

  // focus: re-read the log (other coordinators may have decided)
  async function refresh(force = false) {
    const ctx = ctxOf();
    const cde = win.liteAECO && win.liteAECO.cde;
    if (!ctx || !cde || typeof cde.loadStateTrusted !== "function") return 0;
    const t = now();
    if (!force && t - lastRefresh < REFRESH_MS) return 0;
    lastRefresh = t;
    let st;
    try { st = await cde.loadStateTrusted(ctx.handle, ctx.guid); }
    catch (err) { console.warn("[cls] decision refresh failed", err); return 0; }
    if (!st) return 0;
    ctx.logState = st;
    const n = store.applyDecisions((st.clash && st.clash.decisions) || null);
    if (n) log(`[federation] ${n} clash decision(s) updated from the team.`, "text-blue-600");
    return n;
  }

  win.addEventListener("cls-decisions-pending", onPending);
  win.addEventListener("keydown", (e) => {
    if (!(e.ctrlKey || e.metaKey) || String(e.key).toLowerCase() !== "s") return;
    if (!ctxOf()) return;             // scratch mode: leave the browser default
    e.preventDefault();
    flush();
  });
  win.addEventListener("focus", () => { refresh().catch(() => { }); });
  if (doc && doc.addEventListener) {
    doc.addEventListener("visibilitychange", () => {
      if (doc.visibilityState === "hidden") flush();          // best effort before a tab switch
      else refresh().catch(() => { });
    });
  }

  // the panel can open before the handoff finished: apply once the ctx exists
  let applied = false;
  const tryApply = () => {
    if (applied || !ctxOf()) return Promise.resolve(0);
    applied = true;
    return applyFromCtx().then((n) => { lastRefresh = now(); return n; })
      .catch((err) => { applied = false; console.warn("[cls] decisions apply failed", err); return 0; });
  };
  win.addEventListener("coo-models-changed", () => { tryApply(); });
  const ready = tryApply();
  return { flush, refresh, ready, pendingCount: () => store.pendingCount() };
}
