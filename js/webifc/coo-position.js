// ============================================================
// coo-position.js — Model position panel (repositioning). COO_BUILD 1
//
// Left dock (same geometry/styling as the Clash review dock) opened from
// Additional tools > "Model position" (lucide move-3d). Lets the user move
// and rotate a loaded model so federated models share one coordinate
// frame: numeric fields, a 3D gizmo, "move into view" and a two-point
// plan alignment. All scene work goes through window.__cooPose (main.js);
// persistence goes through window.__cooProject (expectedModels entry of
// the file, exported with the project workbook).
//
// Frame: the panel speaks IFC (metres, plan rotation in degrees about
// IFC Z, pivot = IFC origin). main.js owns the IFC<->scene conversion.
//
// Two-point alignment ("Rotation - 2 points"): pick A then B along an
// edge of the model to move, then C then D along the goal edge. Only the
// plan direction of AB vs CD drives the rotation (never a tilt); A lands
// on C; the elevation difference becomes plain Z translation. If AB and
// CD were clicked in opposite directions the result is offered with a
// "Flip 180" follow-up instead of guessing.
//
// Bridges consumed: __cooPose, __cooModels, __cooProject, XLSX (export).
// Bridges exposed:  __cooTogglePosition(id?) -> boolean (dock open state; id = open on that model).
// ============================================================

export const COO_BUILD = 8; // v8: scoped viewer theme; v7: Scale field + unit-fix presets (pose scale); v6: __cooTogglePosition(id) opens on a given model (far-away notice); v5: claims the shared left-dock slot;  v4: Move - Corner (snapped point-to-point translation), button layout;  v3: face alignment defaults to SAME direction (flip mates); v2: staged edits (persist on Apply only), 2-face alignment, auto-close on section change

// ---------------- pure math (harnessed) ----------------
const DEG = 180 / Math.PI;
function norm180(deg) {
  let d = deg % 360;
  if (d > 180) d -= 360;
  if (d <= -180) d += 360;
  return d;
}
function rot2(x, y, deg) {
  const r = deg / DEG, c = Math.cos(r), s = Math.sin(r);
  return [x * c - y * s, x * s + y * c];
}
/**
 * Two-point plan alignment in IFC terms.
 * pose: current {x,y,z,rot} of the moving model.
 * A,B: points on the moving model (IFC frame, current placement).
 * C,D: points on the target. Returns { pose, dtheta, opposite } or null
 * when a direction is degenerate (points too close in plan).
 */
export function solveTwoPoint(pose, A, B, C, D, { flip = false } = {}) {
  const p = { x: +pose?.x || 0, y: +pose?.y || 0, z: +pose?.z || 0, rot: +pose?.rot || 0 };
  const v1 = [B.x - A.x, B.y - A.y];
  const v2 = [D.x - C.x, D.y - C.y];
  const l1 = Math.hypot(v1[0], v1[1]), l2 = Math.hypot(v2[0], v2[1]);
  if (l1 < 1e-6 || l2 < 1e-6) return null;
  let dtheta = norm180((Math.atan2(v2[1], v2[0]) - Math.atan2(v1[1], v1[0])) * DEG);
  if (flip) dtheta = norm180(dtheta + 180);
  const opposite = (v1[0] * v2[0] + v1[1] * v2[1]) / (l1 * l2) < 0;
  // local (data-space) coordinates of A under the current pose
  const [lx, ly] = rot2(A.x - p.x, A.y - p.y, -p.rot);
  const lz = A.z - p.z;
  const rot = norm180(p.rot + dtheta);
  const [rx, ry] = rot2(lx, ly, rot);
  const r6 = (v) => Math.round(v * 1e6) / 1e6;
  return {
    // scale unchanged: A-p already carries it (s x local), so the solve holds
    pose: { x: r6(C.x - rx), y: r6(C.y - ry), z: r6(C.z - lz), rot: r6(rot), scale: +pose?.scale > 0 ? +pose.scale : 1 },
    dtheta: r6(dtheta),
    opposite,
  };
}

/**
 * Two-face plan alignment: the source face normal ends up pointing the
 * SAME direction as the target face normal. flip mates them (opposite,
 * flush walls) instead. A,C: picked points; n1,n2: unit normals (IFC
 * frame). Near-horizontal faces (plan projection < 0.2) are rejected —
 * a floor cannot drive a plan rotation.
 */
export function solveTwoFace(pose, A, n1, C, n2, { flip = false } = {}) {
  if (!n1 || !n2) return null;
  const p1 = [n1.x, n1.y], p2 = [n2.x, n2.y];
  const l1 = Math.hypot(p1[0], p1[1]), l2 = Math.hypot(p2[0], p2[1]);
  if (l1 < 0.2 || l2 < 0.2) return null;
  let dtheta = norm180((Math.atan2(p2[1], p2[0]) - Math.atan2(p1[1], p1[0])) * DEG);
  if (flip) dtheta = norm180(dtheta + 180);
  const p = { x: +pose?.x || 0, y: +pose?.y || 0, z: +pose?.z || 0, rot: +pose?.rot || 0 };
  const [lx, ly] = rot2(A.x - p.x, A.y - p.y, -p.rot);
  const lz = A.z - p.z;
  const rot = norm180(p.rot + dtheta);
  const [rx, ry] = rot2(lx, ly, rot);
  const r6 = (v) => Math.round(v * 1e6) / 1e6;
  return {
    pose: { x: r6(C.x - rx), y: r6(C.y - ry), z: r6(C.z - lz), rot: r6(rot), scale: +pose?.scale > 0 ? +pose.scale : 1 },
    dtheta: r6(dtheta),
    opposite: false,
  };
}

// ---------------- panel ----------------
const NUM = (v) => {
  const n = Number(String(v ?? "").replace(",", "."));
  return Number.isFinite(n) ? n : 0;
};
// i18n: window.t (common.js) with the English text as fallback
const tt = (k, fb, v) =>
  typeof window !== "undefined" && typeof window.t === "function"
    ? window.t(k, fb, v)
    : v ? String(fb).replace(/\{(\w+)\}/g, (m, x) => (v[x] != null ? String(v[x]) : m)) : fb;
const escH = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = (v) => (Math.abs(v) < 1e-9 ? "0" : String(Math.round(v * 1000) / 1000));

function ensureDock() {
  let el = document.getElementById("coo-pos-dock");
  if (el) return el;
  el = document.createElement("div");
  el.id = "coo-pos-dock";
  el.setAttribute("data-viewer-theme", "");
  el.setAttribute("data-viewer-data-theme", "");
  el.setAttribute("data-viewer-coordination-theme", "");
  el.className = "clash-nav-popup closed";
  el.innerHTML = `
    <div class="properties-popup-header shrink-0">
      <span class="text-sm font-bold text-slate-800" data-i18n="posTitle">${escH(tt("posTitle", "Model position"))}</span>
      <button data-close title="${escH(tt("posClose", "Close"))}" data-i18n-title="posClose" class="text-slate-400 hover:text-slate-700 text-lg leading-none">&times;</button>
    </div>
    <div class="px-3 py-2 border-b border-slate-100 shrink-0 space-y-2 text-[11px]">
      <label class="block">
        <span class="text-slate-500 font-medium" data-i18n="posModel">${escH(tt("posModel", "Model"))}</span>
        <select data-model class="mt-0.5 w-full px-2 py-1.5 border border-slate-200 rounded text-xs bg-white"></select>
      </label>
      <div class="flex rounded border border-slate-200 overflow-hidden w-max" title="${escH(tt("posGizmoTip", "Gizmo mode"))}" data-i18n-title="posGizmoTip">
        <button data-gmode="translate" class="px-2 py-0.5" data-i18n="posMove">${escH(tt("posMove", "Move"))}</button>
        <button data-gmode="rotate" class="px-2 py-0.5 border-l border-slate-200" data-i18n="posRotate">${escH(tt("posRotate", "Rotate"))}</button>
      </div>
      <div class="grid grid-cols-4 gap-1.5">
        ${["x", "y", "z"].map((k) => `
        <label class="flex flex-col gap-0.5 min-w-0">
          <span class="text-slate-500">${k.toUpperCase()} (m)</span>
          <input data-f="${k}" type="number" step="0.001" class="w-full px-1.5 py-1 border border-slate-200 rounded text-right text-xs">
        </label>`).join("")}
        <label class="flex flex-col gap-0.5 min-w-0">
          <span class="text-slate-500" data-i18n="posRotZ">${escH(tt("posRotZ", "Rot Z (°)"))}</span>
          <input data-f="rot" type="number" step="0.01" class="w-full px-1.5 py-1 border border-slate-200 rounded text-right text-xs">
        </label>
      </div>
      <div class="flex items-end gap-1.5">
        <label class="flex flex-col gap-0.5 w-24 shrink-0">
          <span class="text-slate-500" data-i18n="posScale">${escH(tt("posScale", "Scale"))}</span>
          <input data-f="scale" type="number" step="any" min="0" class="w-full px-1.5 py-1 border border-slate-200 rounded text-right text-xs">
        </label>
        <select data-scale-preset class="flex-1 min-w-0 px-1.5 py-1 border border-slate-200 rounded text-xs bg-white" title="${escH(tt("posScaleTip", "Wrong length unit in the file: scale the model about its IFC origin"))}" data-i18n-title="posScaleTip">
          <option value="">${escH(tt("posScaleUnit", "Unit fix…"))}</option>
          <option value="1">×1</option>
          <option value="0.001">×0.001 (mm → m)</option>
          <option value="0.01">×0.01 (cm → m)</option>
          <option value="0.1">×0.1 (dm → m)</option>
          <option value="10">×10</option>
          <option value="100">×100</option>
          <option value="1000">×1000 (m → mm)</option>
          <option value="0.3048">×0.3048 (ft → m)</option>
          <option value="0.0254">×0.0254 (in → m)</option>
        </select>
      </div>
      <div class="flex items-center gap-1.5">
        <button data-apply class="flex-1 px-2 py-1.5 rounded border border-blue-300 text-blue-700 font-semibold hover:bg-blue-50" data-i18n="posApply">${escH(tt("posApply", "Apply"))}</button>
        <button data-reset class="flex-1 px-2 py-1.5 rounded border border-red-300 text-red-700 font-semibold hover:bg-red-50" title="${escH(tt("posResetTip", "Back to the model's native placement"))}" data-i18n-title="posResetTip" data-i18n="posReset">${escH(tt("posReset", "Reset"))}</button>
      </div>
      <div class="flex items-center gap-1.5">
        <button data-view class="w-full px-2 py-1.5 rounded border border-slate-300 text-slate-600 hover:bg-slate-50" title="${escH(tt("posViewTip", "Place this model beside the main model, on the same base level, on the right as seen from the camera. Then refine with Move - Corner."))}" data-i18n-title="posViewTip" data-i18n="posView">${escH(tt("posView", "Place next to main model"))}</button>
      </div>
      <div class="flex items-center gap-1.5">
        <button data-corner class="flex-1 px-2 py-1.5 rounded border border-teal-300 text-teal-700 font-semibold hover:bg-teal-50" title="${escH(tt("posCornerTip", "Pick a corner on this model, then the goal corner. Translation only; corners snap while hovering."))}" data-i18n-title="posCornerTip" data-i18n="posCorner">${escH(tt("posCorner", "Move - Corner"))}</button>
        <button data-twopt class="flex-1 px-2 py-1.5 rounded border border-teal-300 text-teal-700 font-semibold hover:bg-teal-50" title="${escH(tt("posTwoPtTip", "Pick a face on this model, then the goal face. The model rotates in plan so the faces align; the picked points meet. Vertical-ish faces only."))}" data-i18n-title="posTwoPtTip" data-i18n="posTwoPt">${escH(tt("posTwoPt", "Align - 2 faces"))}</button>
      </div>
      <div class="flex items-center gap-1.5">
        <div data-hint class="flex-1 text-slate-600 min-h-[16px]"></div>
        <button data-flip class="hidden px-2 py-1 rounded border border-amber-300 text-amber-700 font-semibold hover:bg-amber-50" title="${escH(tt("posFlipTip", "Rotate the result by 180° (align facing walls instead of parallel ones)"))}" data-i18n-title="posFlipTip" data-i18n="posFlip">${escH(tt("posFlip", "Flip 180"))}</button>
        <button data-pickcancel class="hidden px-2 py-1 rounded border border-slate-300 text-slate-600 hover:bg-slate-50" data-i18n="btnCancel">${escH(tt("btnCancel", "Cancel"))}</button>
      </div>
    </div>
    <div class="px-3 py-2 shrink-0 text-[11px]">
      <button data-export class="w-full px-2 py-1.5 rounded border border-slate-300 text-slate-600 hover:bg-slate-50" title="${escH(tt("posExportTip", "Project workbook: INFO, EXPECTED MODELS (with X Y Z Rotation), CONTACTS"))}" data-i18n-title="posExportTip" data-i18n="posExport">${escH(tt("posExport", "Export project configuration file"))}</button>
      <p class="mt-2 text-slate-400 leading-snug" data-i18n="posFooter">${escH(tt("posFooter", "Moves are previews until Apply. Apply stores the position in the project (re-applied on load); closing the panel discards unsaved moves. Clash results of moved pairs rerun automatically."))}</p>
    </div>`;
  document.body.appendChild(el);
  return el;
}

export function initCooPosition() {
  if (window.__cooTogglePosition) return window.__cooTogglePosition;
  const dock = ensureDock();
  const $ = (s) => dock.querySelector(s);
  const sel = $("[data-model]");
  const hint = $("[data-hint]");
  const flipBtn = $("[data-flip]");
  const cancelBtn = $("[data-pickcancel]");
  let currentId = null;
  let gmode = "translate";
  let lastAlign = null; // { A, n1, C, n2, basePose } for Flip 180
  let picking = false;
  let baseline = null; // persisted pose of currentId when selected (discard target)

  const posesDiffer = (a, b) => {
    if (!a || !b) return !!a !== !!b;
    const sc = (p) => (+p.scale > 0 ? +p.scale : 1);
    return ["x", "y", "z", "rot"].some((k) => Math.abs((+a[k] || 0) - (+b[k] || 0)) > 1e-6) || Math.abs(sc(a) - sc(b)) > 1e-9;
  };
  // unsaved preview -> back to the last persisted pose
  const discardStaged = () => {
    if (!currentId || !baseline) return;
    const now = window.__cooPose?.get?.(currentId);
    if (now && posesDiffer(now, baseline)) window.__cooPose?.stage?.(currentId, baseline);
  };

  const isOpen = () => !dock.classList.contains("closed");
  const setHint = (t) => { hint.textContent = t || ""; };
  const syncBtn = () => {
    const b = document.getElementById("coo-btn-position");
    if (b) b.toggleAttribute("active", isOpen());
  };
  const models = () => window.__cooModels?.list?.() || [];

  function renderModels() {
    const list = models();
    const prev = currentId;
    sel.innerHTML = "";
    for (const m of list) {
      const o = document.createElement("option");
      o.value = m.id;
      o.textContent = `[${m.tag || "-"}] - ${m.fileName || m.id}`;
      sel.appendChild(o);
    }
    if (!list.length) { currentId = null; return; }
    const keep = list.find((m) => m.id === prev) || list.find((m) => m.active) || list[0];
    currentId = keep.id;
    sel.value = currentId;
  }
  function renderFields() {
    const p = currentId ? window.__cooPose?.get?.(currentId) : null;
    for (const k of ["x", "y", "z", "rot", "scale"]) {
      const inp = $(`[data-f="${k}"]`);
      const v = k === "scale" ? (p ? (+p.scale > 0 ? +p.scale : 1) : null) : p?.[k];
      if (inp && document.activeElement !== inp) inp.value = p ? (k === "scale" ? String(v) : fmt(v)) : "";
      if (inp) inp.disabled = !p;
    }
    const sp = $("[data-scale-preset]");
    if (sp) { sp.value = ""; sp.disabled = !p; }
    dock.querySelectorAll("[data-apply],[data-reset],[data-view],[data-twopt],[data-corner]")
      .forEach((b) => { b.disabled = !currentId; });
  }
  function renderGmode() {
    dock.querySelectorAll("[data-gmode]").forEach((b) => {
      const on = b.dataset.gmode === gmode;
      b.classList.toggle("bg-slate-800", on);
      b.classList.toggle("text-white", on);
    });
  }
  function readFields() {
    const p = {};
    for (const k of ["x", "y", "z", "rot"]) p[k] = NUM($(`[data-f="${k}"]`)?.value);
    const s = NUM($(`[data-f="scale"]`)?.value);
    p.scale = s > 0 ? s : 1;
    return p;
  }
  function attachGizmo() {
    if (!isOpen()) return;
    window.__cooPose?.gizmo?.(currentId || null, gmode);
  }
  function selectModel(id) {
    discardStaged(); // switching models drops the previous model's preview
    currentId = id || null;
    baseline = currentId ? window.__cooPose?.get?.(currentId) : null;
    if (sel.value !== String(currentId || "")) sel.value = currentId || "";
    lastAlign = null;
    flipBtn.classList.add("hidden");
    renderFields();
    attachGizmo();
  }

  // ---- open / close ----
  const open = () => {
    document.getElementById("nav-viewer")?.click();
    // one left panel at a time: closes Settings / Clash review if open.
    // NOTE: claim BEFORE removing "closed" — showSection (triggered by the
    // nav click above) closes the current dock holder, so claiming first
    // would get this panel closed by its own opening sequence.
    window.__leftDock?.claim?.("position", close);
    dock.classList.remove("closed");
    renderModels();
    baseline = currentId ? window.__cooPose?.get?.(currentId) : null;
    renderGmode();
    renderFields();
    attachGizmo();
    setHint(currentId ? tt("posHintPreview", "Moves are previews. Apply to save.") : tt("posHintLoad", "Load a model first."));
    syncBtn();
  };
  const close = () => {
    if (picking) cancelPick();
    discardStaged(); // only Apply persists; leaving the panel reverts
    dock.classList.add("closed");
    window.__cooPose?.gizmo?.(null);
    window.__leftDock?.release?.("position");
    renderFields();
    syncBtn();
  };
  // leaving the viewer (any other module/section) closes and discards
  const viewerSection = document.getElementById("viewer-3d-section");
  if (viewerSection && "MutationObserver" in window) {
    const hiddenNow = () =>
      viewerSection.classList.contains("hidden") ||
      viewerSection.style.display === "none";
    new window.MutationObserver(() => {
      if (isOpen() && hiddenNow()) close();
    }).observe(viewerSection, { attributes: true, attributeFilter: ["class", "style"] });
  }
  // id: open (or stay open) on that model, e.g. from the far-away notice
  window.__cooTogglePosition = (id) => {
    if (id) {
      if (!isOpen()) open();
      if (models().some((m) => m.id === id) && currentId !== id) selectModel(id);
      setHint(tt("posHintPreview", "Moves are previews. Apply to save."));
      return true;
    }
    if (isOpen()) { close(); return false; }
    open();
    return true;
  };

  // ---- two-point alignment ----
  function cancelPick() {
    picking = false;
    window.__cooPose?.pickCancel?.();
    cancelBtn.classList.add("hidden");
    setHint(tt("posHintAlignCancelled", "Alignment cancelled."));
    attachGizmo();
  }
  async function twoFace() {
    if (!currentId || picking) return;
    const pose = window.__cooPose;
    if (!pose?.pickPoints) { setHint(tt("posHintNoPick", "Picking unavailable.")); return; }
    picking = true;
    lastAlign = null;
    flipBtn.classList.add("hidden");
    cancelBtn.classList.remove("hidden");
    try {
      setHint(tt("posHintPickFace", "Pick a face on the model to move."));
      const [srcHit] = await pose.pickPoints(1);
      if (!picking) return;
      setHint(tt("posHintGoalFace", "Pick the goal face."));
      const [dstHit] = await pose.pickPoints(1);
      if (!picking) return;
      if (!srcHit?.normal || !dstHit?.normal) { setHint(tt("posHintNoNormal", "No face normal at that pick, try again.")); return; }
      const basePose = pose.get(currentId);
      lastAlign = { A: srcHit.ifc, n1: srcHit.normal, C: dstHit.ifc, n2: dstHit.normal, basePose };
      applyAlign(false);
    } catch (err) {
      if (picking) setHint(err?.message === "escape" ? tt("posHintAlignCancelled", "Alignment cancelled.") : tt("posHintAlignFailed", "Alignment failed: {msg}", { msg: err?.message || err }));
    } finally {
      picking = false;
      cancelBtn.classList.add("hidden");
      attachGizmo();
    }
  }
  async function moveCorner() {
    if (!currentId || picking) return;
    const pose = window.__cooPose;
    if (!pose?.pickPoints) { setHint(tt("posHintNoPick", "Picking unavailable.")); return; }
    picking = true;
    lastAlign = null;
    flipBtn.classList.add("hidden");
    cancelBtn.classList.remove("hidden");
    try {
      setHint(tt("posHintPickCorner", "Pick a corner on the model to move (corners snap)."));
      const [srcHit] = await pose.pickPoints(1, { snap: true });
      if (!picking) return;
      setHint(tt("posHintGoalCorner", "Pick the goal corner."));
      const [dstHit] = await pose.pickPoints(1, { snap: true });
      if (!picking) return;
      const base = pose.get(currentId);
      const r6 = (v) => Math.round(v * 1e6) / 1e6;
      pose.stage(currentId, {
        x: r6(base.x + (dstHit.ifc.x - srcHit.ifc.x)),
        y: r6(base.y + (dstHit.ifc.y - srcHit.ifc.y)),
        z: r6(base.z + (dstHit.ifc.z - srcHit.ifc.z)),
        rot: base.rot,
        scale: base.scale,
      });
      renderFields();
      setHint(tt("posHintCornerMoved", "Corner moved onto the goal (preview). Apply to save."));
    } catch (err) {
      if (picking) setHint(err?.message === "escape" ? tt("posHintMoveCancelled", "Move cancelled.") : tt("posHintMoveFailed", "Move failed: {msg}", { msg: err?.message || err }));
    } finally {
      picking = false;
      cancelBtn.classList.add("hidden");
      attachGizmo();
    }
  }
  function applyAlign(flip) {
    if (!lastAlign || !currentId) return;
    const { A, n1, C, n2, basePose } = lastAlign;
    const res = solveTwoFace(basePose, A, n1, C, n2, { flip });
    if (!res) { setHint(tt("posHintHorizontal", "Faces too horizontal for a plan rotation, pick vertical faces.")); return; }
    window.__cooPose.stage(currentId, res.pose); // preview; Apply saves
    renderFields();
    setHint(tt("posHintRotated", "Rotated {deg}° to align the faces (preview). Apply to save.", { deg: fmt(res.dtheta) }));
    flipBtn.classList.remove("hidden");
    flipBtn.dataset.flipped = flip ? "1" : "";
  }

  // ---- wiring ----
  $("[data-close]").addEventListener("click", close);
  sel.addEventListener("change", () => selectModel(sel.value));
  dock.querySelectorAll("[data-gmode]").forEach((b) => b.addEventListener("click", () => {
    gmode = b.dataset.gmode;
    renderGmode();
    window.__cooPose?.gizmoMode?.(gmode);
  }));
  $("[data-apply]").addEventListener("click", () => {
    if (!currentId) return;
    const p = window.__cooPose?.set?.(currentId, readFields()); // persists
    baseline = p || readFields();
    renderFields();
    setHint(tt("posHintSaved", "Position saved to the project."));
  });
  $("[data-reset]").addEventListener("click", () => {
    if (!currentId) return;
    window.__cooPose?.stage?.(currentId, { x: 0, y: 0, z: 0, rot: 0, scale: 1 }); // preview
    renderFields();
    setHint(tt("posHintNative", "Native placement (preview). Apply to save."));
  });
  $("[data-view]").addEventListener("click", () => {
    if (!currentId) return;
    const r = window.__cooPose?.moveIntoView?.(currentId);
    renderFields();
    setHint(r ? tt("posHintInView", "Placed next to the main model (preview). Refine with Move - Corner, then Apply.") : tt("posHintNothing", "Nothing to align to yet."));
  });
  // unit fix: preview the scale (Apply saves), position kept
  $("[data-scale-preset]").addEventListener("change", (e) => {
    const v = Number(e.target.value);
    if (!currentId || !(v > 0)) return;
    const cur = window.__cooPose?.get?.(currentId) || {};
    window.__cooPose?.stage?.(currentId, { ...cur, scale: v });
    renderFields();
    setHint(tt("posHintScaled", "Scaled ×{s} (preview). Apply to save.", { s: v }));
  });
  $("[data-twopt]").addEventListener("click", twoFace);
  $("[data-corner]").addEventListener("click", moveCorner);
  cancelBtn.addEventListener("click", cancelPick);
  flipBtn.addEventListener("click", () => applyAlign(flipBtn.dataset.flipped !== "1"));
  dock.querySelectorAll("[data-f]").forEach((inp) => inp.addEventListener("keydown", (e) => {
    if (e.key === "Enter") $("[data-apply]").click();
  }));
  $("[data-export]").addEventListener("click", () => {
    const cp = window.__cooProject;
    const XLSX = window.XLSX;
    if (!XLSX || !cp?.currentName) { setHint(tt("posHintNoProject", "No project open yet.")); return; }
    try {
      const wb = cp.exportProjectWorkbook(XLSX);
      if (!wb) { setHint(tt("posHintExportFailed", "Export failed.")); return; }
      const info = cp.getInfo?.() || {};
      const stem = String(info.number || cp.currentName || "project").replace(/[^\w.-]+/g, "_");
      XLSX.writeFile(wb, `${stem}_project.xlsx`);
      setHint(tt("posHintExported", "Project configuration exported."));
    } catch (err) {
      setHint(tt("posHintExportFailedMsg", "Export failed: {msg}", { msg: err?.message || err }));
    }
  });

  // live + committed pose changes from the gizmo / other callers
  window.addEventListener("coo-pose-live", (e) => {
    if (!isOpen() || !e.detail || e.detail.id !== currentId) return;
    const p = e.detail.pose;
    for (const k of ["x", "y", "z", "rot"]) {
      const inp = $(`[data-f="${k}"]`);
      if (inp && document.activeElement !== inp) inp.value = fmt(p[k]);
    }
  });
  window.addEventListener("coo-pose-changed", () => { if (isOpen()) renderFields(); });
  window.addEventListener("coo-models-changed", () => {
    if (!isOpen()) return;
    renderModels();
    renderFields();
    attachGizmo();
  });

  return window.__cooTogglePosition;
}

if (typeof window !== "undefined" && typeof document !== "undefined" && !window.__cooPositionNoAuto) {
  try { initCooPosition(); } catch (err) { console.warn("[coo] position panel init failed", err); }
}
