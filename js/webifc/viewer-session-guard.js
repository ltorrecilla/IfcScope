// viewer-session-guard.js: leave guard of the IFC Viewer / Audit page.
//
// Role: owns the list of reasons the session must not be lost, and warns
// before the tab is refreshed, closed or navigated away.
// Contract: call initSessionGuard({ extStore }) once, after the External Data
// panel is built (the panel installs its own dirty callback first).
// Input:    extStore, the External Data store; its dirty callback is wrapped.
//           May be null when External Data failed to start.
// Exposes:  window.__appDirty { set(reason), clear(reason), any(), list() }.
// Reads:    window.__cooModels (once, for models loaded before the guard).
// Listens:  beforeunload, qcp-engine-ready, coo-active-model, document click
//           (capture), for the page lifetime.
// Reasons:  'model' (a model is loaded), 'ext' (unsaved External Data edits);
//           other modules add their own through window.__appDirty.

export const SESSION_GUARD_BUILD = 3; // v3: works without an External Data store; v2: a plain model load (no active-model switch) now counts as a reason; v1: moved out of the page, no behaviour change

// Install the dirty bridge, the leave warning and the nav-link protection.
export function initSessionGuard({ extStore }) {
  const reasons = new Set();
  window.__appDirty = {
    set(reason) { if (reason) reasons.add(String(reason)); },
    clear(reason) { reasons.delete(String(reason)); },
    any() { return reasons.size > 0; },
    list() { return [...reasons]; },
  };
  window.addEventListener('beforeunload', (e) => {
    if (window.__appDirty.any()) { e.preventDefault(); e.returnValue = ''; }
  });
  // reasons: a loaded model is itself worth a warning (reload = full re-import).
  // A load announces itself with qcp-engine-ready; coo-active-model only fires
  // when the active model switches, so listening to it alone missed plain loads.
  const noteModelLoaded = () => window.__appDirty.set('model');
  window.addEventListener('qcp-engine-ready', noteModelLoaded);
  window.addEventListener('coo-active-model', noteModelLoaded);
  // unexported External Data edits. ExtPanel owns _cb.onDirtyChange
  // (saved badge), so wrap whatever is installed instead of replacing;
  // ExtPanel wires its callback during construction, which has already
  // happened by the time this runs.
  // No store (External Data failed to start): the guard still protects the model.
  if (extStore) (function tapExtDirty() {
    const cb = extStore._cb || (extStore._cb = {});
    const prev = cb.onDirtyChange;
    cb.onDirtyChange = (d) => {
      window.__appDirty[d ? 'set' : 'clear']('ext');
      if (prev) prev(d);
    };
    if (extStore.dirty) window.__appDirty.set('ext');
  })();
  // top navigation links (injected by common.js) open in a NEW TAB once
  // anything is loaded, so a stray click can no longer discard the session
  function retargetNavLinks() {
    if (!window.__appDirty.any()) return;
    document.querySelectorAll('nav a[href]').forEach((a) => {
      const href = a.getAttribute('href') || '';
      if (!href || href.startsWith('#') || href.startsWith('javascript:')) return;
      if (a.target !== '_blank') {
        a.target = '_blank';
        a.rel = a.rel ? a.rel + ' noopener' : 'noopener';
      }
    });
  }
  window.addEventListener('qcp-engine-ready', retargetNavLinks);
  window.addEventListener('coo-active-model', retargetNavLinks);
  // a model loaded before the guard started still counts
  if (window.__cooModels?.list?.().length) { noteModelLoaded(); retargetNavLinks(); }
  // nav may be injected after our first pass and dropdowns re-render:
  // capture-phase safety net catches anchors we have not retargeted yet
  document.addEventListener('click', (e) => {
    if (!window.__appDirty.any()) return;
    const a = e.target && e.target.closest && e.target.closest('nav a[href]');
    if (!a) return;
    const href = a.getAttribute('href') || '';
    if (!href || href.startsWith('#') || href.startsWith('javascript:')) return;
    if (a.target !== '_blank') {
      a.target = '_blank';
      a.rel = a.rel ? a.rel + ' noopener' : 'noopener';
    }
  }, true);
}
