// viewer-boot.js: start-up coordinator of the IFC Viewer / Audit page.
//
// Role: the one module the page loads before src/main.js. It owns the
// loader-screen log and the shared editor focus guard, then starts the
// feature controllers in a fixed order.
// Contract: loaded once by tools/ifc-viewer-audit.html as a module script,
// placed before main.js so every engine-ready listener exists before the
// first model can load. It runs on import and exports only its build number.
// Order:    1 watchEngineReady (External Data late attach)
//           2 initQcpBoot      (audit; returns audit, ensureParsed)
//           3 startCooLayers   (coordination data layers; main.js reads them)
//           4 initExtBoot      (External Data; optional, may fail)
//           5 initCooSections  (Issues, Clash, Relationships, project block)
//           6 initSessionGuard (leave warning)
// Exposes:  window.log(message, type).
// Rule:     a failed External Data start is reported and never stops 5 and 6.

import { initQcpBoot } from './qcp-boot.js';
import { startCooLayers, initCooSections } from './coo-boot.js';
import { initSessionGuard } from './viewer-session-guard.js';
import { watchEngineReady, initExtBoot, markExtUnavailable } from './ext-boot.js';

export const VIEWER_BOOT_BUILD = 1; // v1: moved out of the page, no behaviour change

const $ = (id) => document.getElementById(id);

// ---- system log (loader screen) ----
const __logSeen = {};
// Append one line to the loader-screen log. Does nothing when the log panel
// is not in the page.
function log(message, type = 'info') {
  const out = $('logOutput'), cont = $('logContainer');
  if (!out || !cont) return;
  cont.classList.remove('hidden'); cont.classList.add('flex');
  const colors = { info: 'text-slate-300', success: 'text-emerald-400', warn: 'text-amber-400', error: 'text-red-400' };
  const t = new Date().toLocaleTimeString();
  const line = document.createElement('div');
  line.className = colors[type] || colors.info;
  line.textContent = `[${t}] ${message}`;
  out.appendChild(line); out.scrollTop = out.scrollHeight;
}
window.log = log;

// Copy every new text of a status element into the log, skipping repeats.
function observeStatus(id, type) {
  const el = $(id); if (!el) return;
  const emit = () => {
    const txt = (el.textContent || '').trim();
    if (txt && txt !== __logSeen[id]) { __logSeen[id] = txt; log(txt, type); }
  };
  emit();
  new MutationObserver(emit).observe(el, { childList: true, characterData: true, subtree: true });
}
observeStatus('ifc-loader-status', 'info');
observeStatus('viewer-status', 'info');

// ---- shared editor focus guard (audit table and coordination editors) ----
// Pointer theme changes preserve pending table and coordination edits.
for (const event of ['pointerdown', 'mousedown']) {
  document.addEventListener(event, (e) => {
    if (e.target?.closest?.('[data-theme-toggle], #theme-toggle') &&
        document.activeElement?.matches?.('[data-viewer-data-theme] .qcp-cell-editor, [data-viewer-coordination-theme] input, [data-viewer-coordination-theme] textarea')) e.preventDefault();
  }, true);
}
// First engine-ready listener: External Data reads this for late attach.
watchEngineReady();
const { audit, ensureParsed } = initQcpBoot({ log });

if (window.lucide && window.lucide.createIcons) window.lucide.createIcons();

// ---- page bootstrap: coordination layers, External Data, leave guard ----
(async function bootPage() {
  // coordination data layers first (main.js reads window.__cooProject)
  startCooLayers();

  // External Data is optional. If it fails to start, say so and carry on:
  // the other sections and the leave guard must not depend on it.
  let extStore = null;
  try {
    ({ extStore } = await initExtBoot({ audit, ensureParsed }));
  } catch (err) {
    console.error('[ext] External Data failed to start; the rest of the page continues.', err);
    log('External Data failed to load. The other sections still work.', 'error');
    markExtUnavailable();
  }

  // ---- Issues, Clash, Relationships sections + project information block ----
  initCooSections();

  // ---- leave guard -------------------------------------------------
  // Central dirty bridge: any module can add/clear a reason. The
  // browser's beforeunload dialog fires while at least one reason is
  // set (refresh, close, or in-tab navigation).
  initSessionGuard({ extStore });
})();
