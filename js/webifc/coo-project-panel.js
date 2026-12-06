// coo-project-panel.js: project information and contacts block of the
// Load Model page.
//
// Role: thin view over window.__cooProject. It owns no data. It wires the
// project fields, the contacts table and the workbook import/export buttons.
// Contract: call initCooProjectPanel() once, after the markup exists.
// Reads:    window.__cooProject, window.XLSX.
// Exposes:  window.__importContactsFile(file), used by the main.js drop path.
// Listens:  coo-contacts-changed, coo-project-changed (for the page lifetime).
// Trap:     every redraw rewrites the fields that do not have focus.

export const COO_PROJECT_PANEL_BUILD = 2; // v2: first field edit with no project open keeps the typed value; v1: moved out of the page, no behaviour change

// Wire the block to the page markup and draw it once.
export function initCooProjectPanel() {
  const $id = (x) => document.getElementById(x);
  const body = $id('proj-info-body');
  const chev = $id('proj-info-chev');
  // Show or hide the optional fields; the chevron follows.
  $id('proj-info-toggle')?.addEventListener('click', () => {
    body.classList.toggle('hidden');
    chev.style.transform = body.classList.contains('hidden') ? '' : 'rotate(180deg)';
  });
  // Escape a value for use inside an HTML attribute.
  const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  // Redraw the project fields, the contact count and the contact rows
  // from the project layer. A field being edited keeps its text.
  function renderContacts() {
    const proj = window.__cooProject;
    const list = proj?.listContacts?.() || [];
    const info = proj?.getInfo?.() || {};
    const rows = $id('proj-contact-rows');
    const empty = $id('proj-contact-empty');
    const count = $id('proj-contact-count');
    if (count) count.textContent = list.length ? `(${list.length} contact${list.length > 1 ? 's' : ''})` : '';
    const fields = [
      ['proj-title', proj?.currentName || info.title || ''],
      ['proj-number', info.number || info.projectNumber || ''],
      ['proj-client', info.client || ''],
      ['proj-address', info.address || ''],
      ['proj-type', info.type || ''],
    ];
    for (const [id, v] of fields) {
      const el = $id(id);
      if (el && document.activeElement !== el) el.value = v;
    }
    // auto-expand once any optional field has data (mirrors RASCI app)
    if ((info.client || info.address || info.type) && body?.classList.contains('hidden')) {
      body.classList.remove('hidden');
      if (chev) chev.style.transform = 'rotate(180deg)';
    }
    if (!rows) return;
    empty?.classList.toggle('hidden', !!list.length);
    rows.innerHTML = list.map((c) => `
      <tr class="border-b border-slate-100 hover:bg-slate-50" data-cid="${esc(c.id)}">
        <td class="py-1 pr-2"><input data-cf="name" value="${esc(c.name)}" class="w-full bg-transparent focus:bg-white focus:outline-none focus:border-b focus:border-blue-400"/></td>
        <td class="py-1 pr-2"><input data-cf="mail" value="${esc(c.mail)}" class="w-full bg-transparent focus:bg-white focus:outline-none focus:border-b focus:border-blue-400"/></td>
        <td class="py-1 pr-2"><input data-cf="company" value="${esc(c.company)}" class="w-full bg-transparent focus:bg-white focus:outline-none focus:border-b focus:border-blue-400"/></td>
        <td class="py-1 pr-2"><input data-cf="role" value="${esc(c.role)}" class="w-full bg-transparent focus:bg-white focus:outline-none focus:border-b focus:border-blue-400"/></td>
        <td class="py-1 pr-2"><input data-cf="teams" value="${esc((c.teams || []).join(', '))}" class="w-full bg-transparent focus:bg-white focus:outline-none focus:border-b focus:border-blue-400"/></td>
        <td class="py-1 text-right"><button data-cdel class="text-slate-300 hover:text-red-500 font-bold">×</button></td>
      </tr>`).join('');
  }
  // Build the change handler that saves one project field. With no
  // project open yet, it opens a default one first.
  const setInfoField = (key) => (e) => {
    if (!window.__cooProject) return;
    // Read the value first: open() redraws the fields and would clear it.
    const value = e.target.value.trim();
    if (!window.__cooProject.currentName) window.__cooProject.open('Project');
    window.__cooProject.setInfo({ [key]: value });
  };
  $id('proj-client')?.addEventListener('change', setInfoField('client'));
  $id('proj-number')?.addEventListener('change', setInfoField('number'));
  $id('proj-address')?.addEventListener('change', setInfoField('address'));
  $id('proj-type')?.addEventListener('change', setInfoField('type'));
  // Title field renames the project (and its stored data follows).
  $id('proj-title')?.addEventListener('change', (e) => {
    const cp = window.__cooProject;
    const v = e.target.value.trim();
    if (!cp) return;
    if (!cp.currentName) { if (v) cp.open(v); return; }
    if (!v || v === cp.currentName) { e.target.value = cp.currentName || ''; return; }
    if (!cp.rename(v)) {
      alert('Cannot rename: a project named "' + v + '" already exists.');
      e.target.value = cp.currentName;
    }
  });
  // Export / import the whole project workbook (INFO + CONTACTS + models)
  $id('proj-export')?.addEventListener('click', () => {
    const cp = window.__cooProject;
    if (!window.XLSX || !cp?.currentName) { alert('No project open yet.'); return; }
    try { cp.exportProjectWorkbook(window.XLSX); }
    catch (err) { alert('Project export failed: ' + (err?.message || err)); }
  });
  $id('proj-import')?.addEventListener('click', () => $id('proj-import-file')?.click());
  $id('proj-import-file')?.addEventListener('change', async (e) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    try {
      if (!window.XLSX) { alert('Excel library not loaded yet.'); return; }
      const cp = window.__cooProject;
      if (!cp.currentName) cp.open(f.name.replace(/\.[^.]+$/, ''));
      const buf = await f.arrayBuffer();
      const wb = window.XLSX.read(buf, { type: 'array' });
      const res = cp.importProjectWorkbook(wb, window.XLSX);
      if (res?.error) { alert(res.error); return; }
      const t = cp.getInfo().title;
      if (t && t !== cp.currentName) cp.rename(t);   // imported title becomes the project
    } catch (err) { alert('Project import failed: ' + (err?.message || err)); }
  });
  $id('proj-contact-add')?.addEventListener('click', () => {
    if (!window.__cooProject?.currentName) window.__cooProject?.open?.('Project');
    window.__cooProject?.upsertContact?.({ name: 'New contact' });
  });
  // Save an edited contact cell. Teams are typed comma-separated.
  $id('proj-contact-rows')?.addEventListener('change', (e) => {
    const tr = e.target.closest('[data-cid]');
    const f = e.target.closest('[data-cf]');
    if (!tr || !f) return;
    const c = (window.__cooProject?.listContacts?.() || []).find((x) => x.id === tr.dataset.cid);
    if (!c) return;
    const key = f.dataset.cf;
    const v = f.value.trim();
    window.__cooProject.upsertContact({
      ...c,
      [key]: key === 'teams' ? v.split(',').map((t) => t.trim()).filter(Boolean) : v,
    });
  });
  // Delete a contact from its row button.
  $id('proj-contact-rows')?.addEventListener('click', (e) => {
    const tr = e.target.closest('[data-cid]');
    if (tr && e.target.closest('[data-cdel]')) window.__cooProject?.removeContact?.(tr.dataset.cid);
  });
  // Read contacts from an Excel file into the project, opening a project
  // named after the file when none is open. Reveals the block on success.
  async function importContactsFile(file) {
    try {
      if (!window.XLSX) { alert('Excel library not loaded yet.'); return; }
      if (!window.__cooProject?.currentName) window.__cooProject?.open?.(file.name.replace(/\.[^.]+$/, ''));
      const buf = await file.arrayBuffer();
      const wb = window.XLSX.read(buf, { type: 'array' });
      const res = window.__cooProject.importContactsFromWorkbook(wb, window.XLSX);
      if (res.error) alert(res.error);
      else {
        body?.classList.remove('hidden');
        if (chev) chev.style.transform = 'rotate(180deg)';
      }
    } catch (err) {
      console.warn('[contacts] import failed', err);
      alert('Contacts import failed: ' + (err?.message || err));
    }
  }
  window.__importContactsFile = importContactsFile;
  $id('proj-contact-import')?.addEventListener('click', () => $id('proj-contact-file')?.click());
  $id('proj-contact-file')?.addEventListener('change', (e) => {
    const f = e.target.files?.[0];
    if (f) importContactsFile(f);
    e.target.value = '';
  });
  window.addEventListener('coo-contacts-changed', renderContacts);
  window.addEventListener('coo-project-changed', renderContacts);
  renderContacts();
}
