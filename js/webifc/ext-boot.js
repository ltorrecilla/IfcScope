// ext-boot.js: page controller of External Data (Excel-backed attributes).
//
// Role: loads the ext-* modules, checks that their builds match, creates the
// store, panel, info panel and filter, attaches loaded models, and wires the
// External Data section and its dock under the 3D viewer.
// Contract: two calls, each once.
//   watchEngineReady()   at page start, before any model can load.
//   initExtBoot(...)     async; resolves once the section is wired.
// Inputs:   audit, ensureParsed (from qcp-boot): the text-only route and the
//           Excel INFO sheet need the parsed IFC text.
// Returns:  { extStore }; the leave guard wraps its dirty callback.
//           { extStore: null } when the page has no External Data markup.
// Failure:  initExtBoot rejects when an ext-* module fails to load. The page
//           catches that, calls markExtUnavailable() and carries on.
// Exposes:  window.__extOverlay { store, panel, info, filter },
//           __extHideSection(), __extIsDocked(), __extExportInfo(),
//           __extEngineDetail (latest qcp-engine-ready detail).
// Reads:    window.__pendingIfcFile, qcpAudit, __cooProject, Tabulator;
//           localStorage ext_overlay:<slot> (one-time slot adoption).
// State:    private: extDocked and the four instances. Others ask
//           __extIsDocked().
// Listens:  qcp-engine-ready, coo-active-model, nav and dock button clicks,
//           window pointer events (dock resize); one MutationObserver on the
//           three built-in sections. All for the page lifetime.
// Rule:     every ext-* file shares one EXT_BUILD, this one included.
//           Replace them together.

import { setScrollLock, enterAuditLayout, hideAppSections, hideAuditPeers, isVisible } from './viewer-layout.js';

export const EXT_BUILD = 13; // 13: files renamed with hyphens (ext-*.js), no behaviour change. 12: ext-boot.js joins the set at its current value. A failed start no longer stops the page (markExtUnavailable).

const $ = (id) => document.getElementById(id);
// UI text: window.t from common.js (current language, English fallback)
const i18n = (key, fallback, vars) => (typeof window.t === 'function' ? window.t(key, fallback, vars) : fallback);

// Remember the latest loaded model, so External Data can attach to a model
// that finished loading before initExtBoot did.
export function watchEngineReady() {
  window.addEventListener('qcp-engine-ready', (e) => { window.__extEngineDetail = e.detail || {}; });
}

// Keep the External Data buttons disabled and say why. Called by the page when
// initExtBoot rejects. The page's nav unlock skips buttons flagged this way,
// and the title key survives a language change.
export function markExtUnavailable() {
  const why = i18n('navExternalUnavailable',
    'External Data failed to load. Reload the page. If it persists, replace all ext_ files together.');
  for (const id of ['nav-external', 'ext-btn-dock']) {
    const btn = $(id);
    if (!btn) continue;
    btn.dataset.unavailable = '1';
    btn.dataset.i18nTitle = 'navExternalUnavailable';
    btn.title = why;
    btn.disabled = true;
  }
}

// Load External Data, build it, and wire its section and dock.
export async function initExtBoot({ audit, ensureParsed }) {
  const mount = $('ext-panel-mount');
  const navExt = $('nav-external');
  if (!mount || !navExt) return { extStore: null };

  const mods = await Promise.all([
    import('./ext-store.js'),
    import('./ext-panel.js'),
    import('./ext-infopanel.js'),
    import('./ext-filter.js'),
    // checked for version consistency only (loaded transitively anyway)
    import('./ext-match.js'),
    import('./ext-textsource.js'),
    import('./ext-excel.js'),
    import('./ext-manage.js'),
  ]);
  const [{ ExtStore }, { ExtPanel }, { ExtInfoPanel }, { ExtFilter }] = mods;
  // stale-file guard: mixed module versions cause data corruption
  // (e.g. an old panel writing flat rows into the per-class store)
  const builds = [...mods.map((m) => m.EXT_BUILD ?? 0), EXT_BUILD];
  console.info('[ext] build set', builds.join('/'),
    '(store/panel/info/filter/match/text/excel/manage/boot) - all must match');
  if (new Set(builds).size > 1 || builds.some((b) => !b)) {
    console.error('[ext] MODULE VERSION MISMATCH', builds,
      '- replace ALL ext-*.js files together, then hard-reload (Ctrl+Shift+R).');
    alert('External Data: mixed ext-*.js file versions detected (' + builds.join('/') +
      '). Replace all ext_ files together and hard-reload.');
  }

  const extStore = new ExtStore({ modelKey: '' });
  const extPanel = new ExtPanel({ mountEl: mount, Tabulator: window.Tabulator, store: extStore });
  const extInfo = new ExtInfoPanel({ store: extStore, panel: extPanel });
  const extFilter = new ExtFilter({ store: extStore, panel: extPanel });
  extPanel.setInfoPanel(extInfo);
  window.__extOverlay = { store: extStore, panel: extPanel, info: extInfo, filter: extFilter };

  // coordination: new merges/edits are attributed to the ACTIVE model
  window.addEventListener('coo-active-model', (e) => {
    const name = e.detail?.file?.name;
    if (name && extStore.getModel(name)) extStore.setActiveModel(name);
  });

  // project selector dropdown removed: the project is renamed via the
  // "Project title" field in the Project information block below.

  // per-MODEL identity: the loaded IFC/frag file name
  function modelKeyOf(detail, model) {
    return (window.__pendingIfcFile && window.__pendingIfcFile.name) ||
      (window.qcpAudit && window.qcpAudit.fileName) ||
      (detail && (detail.modelKey || detail.fileName)) ||
      (model && (model.modelId || model.id)) || 'model';
  }
  // SESSION slot: the project when one is open, else the file name.
  // One-time adoption: an existing per-file slot is copied into the
  // project slot so pre-project overlays survive the migration.
  function modelSessionKey(detail, model) {
    const fileKey = modelKeyOf(detail, model);
    if (window.__cooProject && !window.__cooProject.currentName)
      window.__cooProject.ensureFromFile(fileKey);
    const projKey = window.__cooProject && window.__cooProject.sessionKey();
    if (!projKey) return fileKey;
    try {
      const P = 'ext_overlay:';
      if (!localStorage.getItem(P + projKey) && localStorage.getItem(P + fileKey)) {
        localStorage.setItem(P + projKey, localStorage.getItem(P + fileKey));
        console.info('[Project] adopted overlay slot "' + fileKey + '" into "' + projKey + '"');
      }
    } catch (e) { /* quota / privacy mode: keep going */ }
    return projKey;
  }
  function useModel(detail) {
    const model = detail && detail.model;
    if (!model) return;
    extPanel.attachModel(model, modelKeyOf(detail, model), { sessionKey: modelSessionKey(detail, model) });
    navExt.disabled = false;
    navExt.removeAttribute('disabled');
    navExt.removeAttribute('title');
  }
  if (window.__extEngineDetail) useModel(window.__extEngineDetail);
  window.addEventListener('qcp-engine-ready', (e) => useModel(e.detail || {}));

  // nav switch, same show/hide contract as showExplorer()
  async function showExternal() {
    if (navExt.disabled) return;
    // No fragments model yet (3D viewer not opened)? Take the same
    // route the qcp explorer takes: parse the IFC text and feed the
    // panel a text source. ExpressIDs match fragments localIds, so
    // everything stays valid if the viewer loads later.
    if (!extPanel.hasSource) {
      if (!(await ensureParsed())) return;
      extPanel.attachTextModel(audit.model, modelKeyOf(null, null), { sessionKey: modelSessionKey(null, null) });
    }
    hideAppSections();
    enterAuditLayout();
    setScrollLock(true);
    hideAuditPeers();
    if (window.__issuesHideSection) window.__issuesHideSection();
    if (window.__clsHideSection) window.__clsHideSection();
    if (window.__relHideSection) window.__relHideSection();
    const es = $('externalSection');
    es.classList.remove('hidden', 'ext-dock'); es.classList.add('flex'); es.style.display = 'flex';
    // leaving dock mode: reassemble toolbar+grid inside the tab mount
    if (extDocked) {
      extDocked = false;
      const b = $('ext-btn-dock'); if (b) b.classList.remove('active');
    }
    $('ext-dock-top').classList.add('hidden');
    extPanel.dockLayout(false);
    ['nav-setup', 'nav-tree', 'nav-viewer', 'nav-quality', 'nav-explorer']
      .forEach((id) => $(id) && $(id).classList.remove('active'));
    navExt.classList.add('active');
    requestAnimationFrame(() => extPanel.redraw());
    if (window.lucide) window.lucide.createIcons();
  }
  navExt.addEventListener('click', showExternal);

  // hide our section when a built-in tab reappears (mirror qcp observer),
  // UNLESS it is intentionally docked under the visible 3D viewer
  const builtins = ['top-intro-section', 'viewer-3d-section', 'tree-inspector-section']
    .map((id) => $(id)).filter(Boolean);
  if (builtins.length && 'MutationObserver' in window) {
    const obs = new MutationObserver(() => {
      const anyVisible = builtins.some((el) => isVisible(el));
      if (!anyVisible) return;
      if (extDocked && isVisible($('viewer-3d-section'))) { applyExtDock(); return; }
      hideExternalSection();
    });
    builtins.forEach((el) => obs.observe(el, { attributes: true, attributeFilter: ['class', 'style'] }));
  }
  // returning to any peer audit tab also hides us
  ['nav-quality', 'nav-explorer'].forEach((id) => $(id) &&
    $(id).addEventListener('click', () => hideExternalSection()));

  function hideExternalSection() {
    const es = $('externalSection'), top = $('ext-dock-top');
    extPanel.dockLayout(false);
    if (top) top.classList.add('hidden');
    if (es) { es.classList.remove('ext-dock'); es.style.display = 'none'; es.classList.add('hidden'); es.classList.remove('flex'); }
    navExt.classList.remove('active');
    // dropping out of dock too, so the viewer button doesn't stay lit
    extDocked = false;
    if (extDockBtn) extDockBtn.classList.remove('active');
  }
  // let the built-in tab switchers (defined before this IIFE) hide us.
  // Wrapped: an error in panel plumbing must never break tab navigation.
  window.__extHideSection = () => {
    try { hideExternalSection(); } catch (err) { console.warn('[ext] hide failed', err); }
  };
  window.__extIsDocked = () => extDocked;

  // model metadata for the Excel INFO sheet. The qcp audit only has
  // meta after parsing the IFC text, parse on demand so exports from
  // the fragments-only route still carry Schema/Application/Person/etc.
  window.__extExportInfo = async () => {
    try {
      if (!audit.model) await ensureParsed();
    } catch (err) { console.warn('[ext] export-info parse failed', err); }
    const f = window.__pendingIfcFile;
    let fileSize = audit.fileSize || '';
    if (!fileSize && f && typeof audit._formatBytes === 'function') {
      try { fileSize = audit._formatBytes(f.size); } catch (e) { /* ignore */ }
    }
    return {
      fileName: audit.fileName || (f && f.name) || '',
      fileSize,
      meta: (audit.model && audit.model.meta) || {},
    };
  };

  // ============ 3D VIEWER: DOCKED EXTERNAL DATA PANEL ============
  // Same mechanics as the qcp explorer dock (qcp-btn-explorer-dock):
  // section pinned below the viewer at var(--ext-dock-h), drag handle
  // on the top edge, viewer button with active state.
  let extDocked = false;
  const extDockBtn = $('ext-btn-dock');

  async function applyExtDock() {
    if (!extPanel.hasSource) {
      if (!(await ensureParsed())) { extDocked = false; extDockBtn && extDockBtn.classList.remove('active'); return; }
      extPanel.attachTextModel(audit.model, modelKeyOf(null, null), { sessionKey: modelSessionKey(null, null) });
    }
    const es = $('externalSection'), top = $('ext-dock-top');
    if (!es || !top) return;
    // toolbar pinned above the viewer, grid+status docked below it
    top.classList.remove('hidden');
    es.classList.remove('hidden'); es.classList.add('flex', 'ext-dock'); es.style.display = 'flex';
    extPanel.dockLayout(true, top, es);
  }
  function clearExtDock() {
    const es = $('externalSection'), top = $('ext-dock-top');
    extPanel.dockLayout(false); // move nodes back into the tab mount
    if (top) top.classList.add('hidden');
    if (es) { es.classList.remove('ext-dock'); es.style.display = 'none'; es.classList.add('hidden'); es.classList.remove('flex'); }
    requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
  }

  if (extDockBtn) extDockBtn.addEventListener('click', () => {
    if (navExt.disabled) return;
    extDocked = !extDocked;
    extDockBtn.classList.toggle('active', extDocked);
    if (extDocked) {
      // one bottom panel at a time: undock the qcp explorer if active
      const qcpBtn = $('qcp-btn-explorer-dock');
      if (qcpBtn && qcpBtn.classList.contains('active')) qcpBtn.click();
      if (isVisible($('viewer-3d-section'))) applyExtDock();
    } else {
      clearExtDock();
    }
  });
  // and the reverse: docking the qcp explorer undocks us
  $('qcp-btn-explorer-dock') && $('qcp-btn-explorer-dock').addEventListener('click', () => {
    if ($('qcp-btn-explorer-dock').classList.contains('active') && extDocked) {
      extDocked = false;
      extDockBtn && extDockBtn.classList.remove('active');
      clearExtDock();
    }
  });

  // drag-to-resize (mirror of the qcp dock resizer)
  (function () {
    const handle = $('ext-dock-resizer'), es = $('externalSection');
    if (!handle || !es) return;
    let startY = 0, startH = 0, dragging = false;
    handle.addEventListener('pointerdown', (e) => {
      if (!es.classList.contains('ext-dock')) return;
      dragging = true; startY = e.clientY; startH = es.getBoundingClientRect().height;
      try { handle.setPointerCapture(e.pointerId); } catch (_) { }
      e.preventDefault();
    });
    window.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const h = Math.max(160, Math.min(window.innerHeight * 0.85, startH + (startY - e.clientY)));
      es.style.setProperty('--ext-dock-h', h + 'px');
    });
    window.addEventListener('pointerup', (e) => {
      if (!dragging) return;
      dragging = false;
      try { handle.releasePointerCapture(e.pointerId); } catch (_) { }
      requestAnimationFrame(() => extPanel.redraw());
    });
  })();

  return { extStore };
}
