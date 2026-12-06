// viewer-layout.js: layout helpers shared by the page's own sections
// (Quality Report, Attributes Explorer, External Data, Issues, Clash,
// Relationships).
//
// Role: main.js owns the built-in sections (Load Model, 3D Viewer, Structure
// Inspector) and the shell layout. These helpers hide them and set the
// full-width layout the same way main.js does, so main.js can restore both.
// State:  none. Every call reads and writes the DOM directly.
// Reads:  window.__extHideSection (optional hook of the External Data boot).
// Trap:   never set inline display on the 3D Viewer or Structure Inspector;
//         main.js shows them through the `hidden` class only.

export const VIEWER_LAYOUT_BUILD = 2; // v2: hideAuditPeers moved in from the page; v1: moved out of the page, no behaviour change

const $ = (id) => document.getElementById(id);
// Add and remove class lists on an element; a missing element is ignored.
const cls = (el, add, rem) => { if (!el) return; if (rem) el.classList.remove(...rem); if (add) el.classList.add(...add); };

// The element that scrolls the page content (parent of the content wrapper).
function scrollEl() { const w = $('main-content-wrapper'); return w ? w.parentElement : null; }
// Lock or unlock page scrolling. Sections with their own scroll area lock it.
export function setScrollLock(lock) {
  const s = scrollEl(); if (!s) return;
  if (lock) { s.classList.remove('overflow-y-auto'); s.classList.add('overflow-hidden'); }
  else { s.classList.add('overflow-y-auto'); s.classList.remove('overflow-hidden'); }
}
// Replicates main.js setLayoutForFullscreen() exactly (audit views are full-width).
export function enterAuditLayout() {
  const w = $('main-content-wrapper'), a = $('app-container');
  cls(w, ['p-0', 'items-start', 'min-h-0'], ['p-4', 'md:p-6', 'flex-col', 'items-center', 'justify-start', 'pt-12']);
  cls(a, ['flex-1', 'min-w-0', 'min-h-0', 'max-w-full', 'h-full'], ['max-w-7xl', 'shrink-0']);
}
// Hide main.js's sections using main.js's own mechanism, so showSection() can restore them.
export function hideAppSections() {
  const intro = $('top-intro-section'); if (intro) intro.style.display = 'none';
  const viewer = $('viewer-3d-section'); if (viewer) { viewer.classList.add('hidden'); viewer.classList.remove('flex'); }
  const tree = $('tree-inspector-section'); if (tree) { tree.classList.add('hidden'); tree.classList.remove('flex'); }
  if (window.__extHideSection) window.__extHideSection();
}
// Hide the audit views (Quality Report, Attributes Explorer and its toolbar)
// without touching the nav buttons. Used by the sections that replace them.
export function hideAuditPeers() {
  ['quality-report-section', 'editorSection', 'compact-toolbar'].forEach((id) => {
    const el = $(id); if (!el) return;
    el.style.display = 'none'; el.classList.add('hidden'); el.classList.remove('flex');
  });
}
// True when an element is shown by both mechanisms: no `hidden` class and no
// inline display:none.
export const isVisible = (el) => !!el && !el.classList.contains('hidden') && el.style.display !== 'none';
