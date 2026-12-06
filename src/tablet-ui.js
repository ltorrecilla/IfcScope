// Tablet presentation only. The engine injects actions; never import main.js.
// v5: interface theme switches preserve open tool sheets.
export const TABLET_UI_BUILD = 5;
export const TABLET_MODE_KEY = "liteaeco.viewer.tablet";

export function initTabletUI({ actions, win = window, doc = document }) {
  const toggle = doc.getElementById("tablet-mode-toggle");
  const container = doc.getElementById("three-container");
  if (!toggle || !container) return null;
  const root = doc.documentElement;
  const t = (key, fallback) => win.t?.(key, fallback) || fallback;
  let enabled = false;
  let menu = null;
  let busy = false;
  let actionError = "";
  const cleanup = [];
  const on = (el, event, fn, options) => {
    el.addEventListener(event, fn, options);
    cleanup.push(() => el.removeEventListener(event, fn, options));
  };
  const make = (tag, className, parent) => {
    const el = doc.createElement(tag);
    el.className = className;
    parent?.appendChild(el);
    return el;
  };
  const labels = [];
  const label = (el, key, fallback) => {
    labels.push({ el, key, fallback });
    el.textContent = t(key, fallback);
  };
  const toolbar = make("div", "tablet-toolbar", container);
  toolbar.id = "tablet-toolbar";
  toolbar.setAttribute("role", "toolbar");
  const sheet = make("section", "tablet-tools-sheet", container);
  sheet.id = "tablet-tools-sheet";
  sheet.hidden = true;
  sheet.setAttribute("aria-labelledby", "tablet-tools-title");
  const header = make("div", "tablet-sheet-header", sheet);
  const heading = make("h2", "", header);
  heading.id = "tablet-tools-title";
  const close = make("button", "tablet-close", header);
  close.type = "button";
  label(close, "tabletClose", "Close");
  const body = make("div", "tablet-sheet-body", sheet);
  const hint = make("div", "tablet-tool-hint", container);
  hint.hidden = true;
  const hintText = make("span", "", hint);
  hintText.setAttribute("role", "status");
  const done = make("button", "tablet-action", hint);
  done.type = "button";
  label(done, "tabletDone", "Done");
  const buttons = new Map();
  const tools = [
    ["fit", "focus", "tabletFit", "Fit"],
    ["measure", "ruler", "tabletMeasure", "Measure"],
    ["section", "scissors", "tabletSection", "Section"],
    ["information", "info", "tabletInformation", "Information"],
    ["classifier", "layers-2", "tabletClassifier", "Classifier"],
    ["resetFilters", "eye-off", "tabletResetFilters", "Reset all filters"],
    ["resetView", "house", "tabletResetView", "Reset view"],
    ["settings", "settings", "tabletSettings", "Settings"],
  ];
  for (const [id, icon, key, fallback] of tools) {
    const button = make("button", "tablet-toolbar-button", toolbar);
    button.type = "button";
    button.dataset.tabletAction = id;
    const symbol = make("i", "", button);
    symbol.dataset.lucide = icon;
    symbol.setAttribute("aria-hidden", "true");
    label(make("span", "", button), key, fallback);
    buttons.set(id, button);
    if (id === "measure" || id === "section") {
      button.setAttribute("aria-controls", sheet.id);
      button.setAttribute("aria-expanded", "false");
    }
    on(button, "click", () => {
      if (id === "measure" || id === "section") {
        const next = menu === id ? null : id;
        actions.closePanels();
        openMenu(next);
      } else {
        openMenu(null);
        run(id);
      }
    });
  }
  function openMenu(next) {
    menu = next;
    sheet.hidden = !next;
    if (next) renderMenu();
    sync();
  }
  function renderMenu() {
    // Replaced controls own their listeners; don't retain them in cleanup.
    body.replaceChildren();
    heading.textContent = menu === "measure"
      ? t("tabletMeasure", "Measure") : t("tabletSection", "Section");
    const icons = {
      distance: "ruler", auto: "hammer", axis: "axis-3d",
      plane: "square-mouse-pointer", horizontal: "square-centerline-dashed-vertical", box: "box",
      clearMeasurements: "trash-2", clearSections: "trash-2",
    };
    const add = (id, key, fallback, keepOpen = false) => {
      const b = doc.createElement("button");
      b.type = "button";
      b.className = "tablet-action";
      b.dataset.tabletCommand = id;
      const icon = make("i", "", b);
      icon.dataset.lucide = icons[id];
      icon.setAttribute("aria-hidden", "true");
      make("span", "", b).textContent = t(key, fallback);
      b.addEventListener("click", () => run(id, keepOpen));
      body.appendChild(b);
    };
    if (menu === "measure") {
      add("distance", "v3dMeasureDistance", "Measure distance");
      add("auto", "v3dAutoDimension", "Auto dimension");
      add("axis", "v3dAxisMeasure", "3-axis measure");
      add("clearMeasurements", "tabletClearMeasurements", "Clear measurements", true);
    } else {
      add("plane", "v3dSectionPlane", "Section plane");
      add("horizontal", "v3dHorizontalSection", "Horizontal section", true);
      add("box", "v3dSectionBox", "Section box");
      const row = make("label", "tablet-section-height", body);
      const title = make("span", "", row);
      title.textContent = t("tabletSectionHeight", "Section height");
      const range = make("input", "", row);
      range.type = "range";
      range.min = "0";
      range.max = "100";
      range.step = "0.5";
      range.dataset.tabletHeight = "";
      const value = make("output", "", row);
      range.addEventListener("change", () => actions.commitSectionHeight?.());
      range.addEventListener("input", () => {
        actions.setSectionHeight(Number(range.value));
        value.textContent = range.value + "%";
      });
      add("clearSections", "tabletClearSections", "Clear sections", true);
    }
    win.lucide?.createIcons?.();
    sync();
  }
  async function run(id, keepOpen = false) {
    if (busy || !actions.getState().ready) return;
    busy = true;
    actionError = "";
    sync();
    if (!keepOpen) openMenu(null);
    try {
      await actions.run(id);
    } catch (error) {
      console.warn("[Tablet] action failed:", error);
      actionError = t("tabletActionFailed", "Action failed. Please try again.");
    } finally {
      busy = false;
    }
    sync();
  }
  function sync() {
    const s = actions.getState();
    for (const [id, button] of buttons) {
      button.disabled = busy || !s.ready;
      const active = menu === id || !!s.active[id];
      button.setAttribute("aria-pressed", String(active));
      if (id === "measure" || id === "section")
        button.setAttribute("aria-expanded", String(menu === id));
    }
    sheet.querySelectorAll("[data-tablet-command]").forEach(b => {
      b.disabled = busy || !s.ready;
      b.setAttribute("aria-pressed", String(!!s.active[b.dataset.tabletCommand]));
    });
    const range = sheet.querySelector("[data-tablet-height]");
    if (range) {
      range.disabled = s.height == null || busy;
      if (doc.activeElement !== range) range.value = String(s.height ?? 50);
      range.nextElementSibling.textContent = Math.round(Number(range.value)) + "%";
    }
    hint.hidden = !enabled || (!s.tool && !actionError);
    if (actionError) hintText.textContent = actionError;
    else if (s.tool) hintText.textContent = s.tool === "distance"
      ? t("tabletPickPoints", "Tap two model points to measure.")
      : s.tool === "plane" ? t("tabletPickSection", "Tap a face to place a section.")
      : t("tabletPickFace", "Tap a face to measure.");
    done.disabled = busy;
    toolbar.setAttribute("aria-label", t("tabletTools", "Tablet viewer tools"));
  }
  function translate() {
    for (const { el, key, fallback } of labels) el.textContent = t(key, fallback);
    for (const [id, , key, fallback] of tools) {
      const button = buttons.get(id);
      button.title = t(key, fallback);
      button.setAttribute("aria-label", button.title);
    }
    const text = enabled ? t("tabletWebapp", "Webapp mode") : t("tabletMode", "Tablet mode");
    toggle.querySelector(".tablet-mode-label").textContent = text;
    toggle.title = text;
    toggle.setAttribute("aria-label", text);
    if (menu) renderMenu();
    sync();
  }
  function setMode(value, persist = true) {
    const next = !!value;
    if (next === enabled && root.classList.contains("viewer-tablet") === next) return;
    actions.prepareMode(next);
    enabled = next;
    actionError = "";
    root.classList.toggle("viewer-tablet", enabled);
    toggle.setAttribute("aria-pressed", String(enabled));
    openMenu(null);
    if (persist) {
      try { win.localStorage.setItem(TABLET_MODE_KEY, enabled ? "1" : "0"); } catch { /* optional */ }
    }
    actions.modeChanged(enabled);
    translate();
    win.requestAnimationFrame(() => win.dispatchEvent(new win.Event("resize")));
  }
  on(toggle, "click", () => setMode(!enabled));
  on(close, "click", () => { const previous = menu; openMenu(null); buttons.get(previous)?.focus(); });
  on(done, "click", () => { actionError = ""; actions.finishTool(); sync(); });
  on(doc, "keydown", (e) => {
    if (!enabled || e.key !== "Escape") return;
    if (menu) { e.stopPropagation(); openMenu(null); }
    else if (actions.getState().tool) { e.stopPropagation(); actions.finishTool(); sync(); }
  }, true);
  on(doc, "languageLoaded", translate);
  on(doc, "pointerdown", (e) => {
    if (e.target?.closest?.("[data-theme-toggle], #theme-toggle")) return;
    if (menu && !sheet.contains(e.target) && !toolbar.contains(e.target)) openMenu(null);
  });
  for (const el of [toolbar, sheet, hint]) actions.shield(el);
  for (const id of ["nav-setup", "nav-viewer"])
    on(doc.getElementById(id), "click", () => {
      if (!enabled) return;
      openMenu(null);
      actions.finishTool();
      actions.closePanels();
      sync();
    });
  const classifier = doc.getElementById("classifier-popup-content");
  if (classifier) on(classifier, "click", (event) => {
    if (!enabled || event.target.closest("button, input, select, label, a")) return;
    const row = event.target.closest(".classifier-row");
    const input = row?.querySelector("input[type=checkbox]");
    // Reuse the existing change handler; the whole row is a touch target.
    if (input && !input.disabled) input.click();
  });
  const observer = new win.MutationObserver(sync);
  for (const id of ["v3d-btn-measure", "v3d-btn-autodim", "v3d-btn-axismeasure", "v3d-btn-clip",
    "v3d-btn-section-down", "v3d-btn-clipbox", "prop-popup", "classifier-popup", "settings-popup"]) {
    const el = doc.getElementById(id);
    if (el) observer.observe(el, { attributes: true, attributeFilter: ["active", "class"] });
  }
  for (const event of ["qcp-engine-ready", "coo-models-changed"]) on(win, event, sync);
  // Measure the rendered toolbar, including wrapped rows and safe-area padding.
  const resizeToolbar = new win.ResizeObserver(() => {
    const height = toolbar.getBoundingClientRect().height;
    if (height > 0) root.style.setProperty("--tablet-toolbar-height", `${height}px`);
  });
  resizeToolbar.observe(toolbar);
  let saved = false;
  try { saved = win.localStorage.getItem(TABLET_MODE_KEY) === "1"; } catch { /* optional */ }
  translate();
  if (saved) setMode(true, false);
  win.lucide?.createIcons?.();
  return {
    setMode, sync,
    destroy() {
      setMode(false, false);
      observer.disconnect();
      resizeToolbar.disconnect();
      root.style.removeProperty("--tablet-toolbar-height");
      cleanup.forEach(fn => fn());
      toolbar.remove(); sheet.remove(); hint.remove();
    },
  };
}

// A gesture stays a drag even when it returns to its starting point.
// Multi-touch remains suppressed until every finger has lifted.
export function createTapTracker(threshold = 8) {
  const pointers = new Set();
  let candidate = null;
  return {
    down(e) {
      pointers.add(e.pointerId);
      candidate = pointers.size === 1 && e.button === 0
        ? { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false } : null;
    },
    move(e) {
      if (candidate?.id === e.pointerId &&
          Math.hypot(e.clientX - candidate.x, e.clientY - candidate.y) > (e.pointerType === "mouse" ? 4 : threshold))
        candidate.moved = true;
    },
    up(e) {
      this.move(e);
      const tap = pointers.size === 1 && candidate?.id === e.pointerId && !candidate.moved;
      pointers.delete(e.pointerId);
      candidate = null;
      return !!tap;
    },
    cancel(e) { pointers.delete(e.pointerId); candidate = null; },
  };
}
