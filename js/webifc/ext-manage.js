// ============================================================
// ext-manage.js, external data overlay: schema manager dialog
// ============================================================
// v5 flat model. Modal with three panes:
//   Disciplines - global list, add/rename/reorder/delete
//   Groups      - global list, shared by every discipline, same ops
//   Attributes  - each attribute is created against ONE IFC class,
//                 one discipline and one group, picked in the form
//                 at the top of the pane. Rows can be renamed,
//                 relinked (class/discipline/group) or deleted.
// Deleting a discipline or group deletes its attributes (and their
// values) - the dialog says so before doing it. Every action routes
// through ExtStore CRUD, so everything is undoable from the toolbar.
//
// Usage:  openManageDialog(store, { activeClass })
// Lives alongside the others under js/webifc/.
// ============================================================

// build handshake, bootstrap warns if module versions diverge
// v12: scoped dark interface styling and theme-safe menus.
// v13: files renamed with hyphens (ext-*.js), no behaviour change.
export const EXT_BUILD = 13;

// i18n: window.t (common.js) with the English text as fallback
const tt = (k, fb, v) =>
  typeof window !== "undefined" && typeof window.t === "function"
    ? window.t(k, fb, v)
    : v ? String(fb).replace(/\{(\w+)\}/g, (m, x) => (v[x] != null ? String(v[x]) : m)) : fb;

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function h(html) {
  const t = document.createElement("template");
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
}

const BTN =
  "px-2 py-0.5 text-[11px] font-semibold rounded border border-slate-300 bg-white text-slate-600 hover:bg-slate-50 disabled:opacity-40";
const IBTN =
  "p-0.5 rounded text-slate-400 hover:text-slate-700 hover:bg-slate-100 disabled:opacity-30 disabled:hover:bg-transparent";
// lucide icon button
function iconBtn(icon, title, fn, disabled) {
  const b = h(`<button class="${IBTN}" title="${esc(title)}"${disabled ? " disabled" : ""}><i data-lucide="${esc(icon)}" class="w-3.5 h-3.5"></i></button>`);
  b.addEventListener("click", fn);
  return b;
}
const SEL =
  "border border-slate-300 rounded px-1 py-0.5 text-[11px] bg-white text-slate-700 outline-none min-w-0";
const INPUT =
  "flex-1 min-w-0 border border-slate-300 rounded px-1.5 py-0.5 text-[11px] outline-none focus:border-blue-400";

export function openManageDialog(store) {
  const classes = () => Object.keys(store.state.lists || {});
  // form state for the attribute pane
  const form = {
    cls: store.state.activeClass || classes()[0] || "",
    disc: store.state.disciplines[0]?.id || "",
    group: store.state.groups[0]?.id || "",
    search: "",
  };
  let editingId = null; // attribute row in inline-edit mode

  const dlg = h(`
    <div data-viewer-theme data-viewer-data-theme class="fixed inset-0 z-[200] flex items-center justify-center bg-slate-900/40">
      <div class="bg-white rounded-md shadow-2xl w-[860px] max-w-[95vw] h-[660px] max-h-[88vh] flex flex-col p-4 gap-3">
        <div class="flex items-center justify-between border-b border-slate-100 pb-2 shrink-0">
          <h3 class="text-sm font-bold text-slate-800" data-i18n="extMgTitle">${esc(tt("extMgTitle", "Data Structure, disciplines, groups & attributes"))}</h3>
          <button data-x class="text-slate-400 hover:text-slate-700">&#10005;</button>
        </div>
        <div data-body class="flex-1 min-h-0 grid grid-cols-[1fr_1fr_1.7fr] gap-3"></div>
        <div class="flex justify-between items-center pt-2 border-t border-slate-100 shrink-0">
          <span class="text-[11px] text-slate-400 italic" data-i18n="extMgFooter">${esc(tt("extMgFooter", "Disciplines and groups are shared by all IFC classes. Attributes belong to one class. All changes are undoable from the toolbar."))}</span>
          <button data-close class="${BTN}" data-i18n="extClose">${esc(tt("extClose", "Close"))}</button>
        </div>
      </div>
    </div>
  `);
  const body = dlg.querySelector("[data-body]");
  const onLang = () => { if (dlg.isConnected) render(); };
  const close = () => { dlg.remove(); document.removeEventListener("languageLoaded", onLang); };
  dlg.querySelector("[data-x]").addEventListener("click", close);
  dlg.querySelector("[data-close]").addEventListener("click", close);
  dlg.addEventListener("mousedown", (e) => { if (e.target === dlg) close(); });
  // language switch while open: header/footer follow data-i18n, panes re-render
  document.addEventListener("languageLoaded", onLang);

  // ----------------------------------------------------------
  // simple pane (Disciplines / Groups): list + add
  // ----------------------------------------------------------
  function simplePane({ title, items, deleteWarning, onAdd, onRename, onDelete, onMove, addPlaceholder }) {
    const col = h(`
      <div class="flex flex-col min-h-0 border border-slate-200 rounded-lg overflow-hidden">
        <div class="px-2 py-1.5 bg-slate-50 border-b border-slate-200 text-[11px] font-bold text-slate-600 shrink-0">${esc(title)}</div>
        <div data-list class="flex-1 min-h-0 overflow-y-auto scrollbar-thin"></div>
      </div>
    `);
    const list = col.querySelector("[data-list]");
    items.forEach((it, i) => {
      const row = h(`
        <div class="flex items-center gap-1 px-2 h-7 shrink-0 border-b border-slate-50 group">
          <span class="flex-1 min-w-0 truncate text-xs text-slate-700" title="${esc(it.name)}">${esc(it.name)}</span>
          <span data-tools class="hidden group-hover:flex items-center gap-0.5 shrink-0"></span>
        </div>
      `);
      const tools = row.querySelector("[data-tools]");
      tools.appendChild(iconBtn("chevron-up", tt("extMgMoveUp", "Move up"), () => { onMove(it.id, "up"); render(); }, i === 0));
      tools.appendChild(iconBtn("chevron-down", tt("extMgMoveDown", "Move down"), () => { onMove(it.id, "down"); render(); }, i === items.length - 1));
      tools.appendChild(iconBtn("pencil", tt("extMgRename", "Rename"), () => {
        const n = window.prompt(tt("extMgNewName", "New name:"), it.name);
        if (n && n.trim()) { onRename(it.id, n.trim()); render(); }
      }));
      tools.appendChild(iconBtn("trash-2", deleteWarning, () => {
        if (window.confirm(tt("extMgCfDelete", "Delete \"{name}\"?", { name: it.name }) + "\n\n" + deleteWarning)) { onDelete(it.id); render(); }
      }));
      list.appendChild(row);
    });
    if (!items.length)
      list.appendChild(h(`<p class="text-[11px] text-slate-400 italic text-center py-4">${esc(tt("extMgEmpty", "Empty"))}</p>`));

    const footer = h(`
      <div class="p-1.5 border-t border-slate-100 flex gap-1 shrink-0">
        <input data-add-input class="${INPUT}" placeholder="${esc(addPlaceholder)}" />
        <button data-add-btn class="${BTN}">${esc(tt("loadAdd", "Add"))}</button>
      </div>
    `);
    const inp = footer.querySelector("[data-add-input]");
    const doAdd = () => {
      const v = inp.value.trim();
      if (!v) return;
      onAdd(v);
      render();
    };
    footer.querySelector("[data-add-btn]").addEventListener("click", doAdd);
    inp.addEventListener("keydown", (e) => { if (e.key === "Enter") doAdd(); });
    col.appendChild(footer);
    return col;
  }

  // ----------------------------------------------------------
  // attributes pane: form (class / discipline / group / name) + list
  // ----------------------------------------------------------
  function attrPane() {
    const st = store.state;
    const clsList = classes();
    if (form.cls && !clsList.includes(form.cls)) form.cls = clsList[0] || "";
    if (!st.disciplines.some((d) => d.id === form.disc)) form.disc = st.disciplines[0]?.id || "";
    if (!st.groups.some((g) => g.id === form.group)) form.group = st.groups[0]?.id || "";

    const col = h(`
      <div class="flex flex-col min-h-0 border border-slate-200 rounded-lg overflow-hidden">
        <div class="px-2 py-1.5 bg-slate-50 border-b border-slate-200 text-[11px] font-bold text-slate-600 shrink-0">${esc(tt("extMgAttributes", "Attributes"))}</div>
        <div class="p-1.5 border-b border-slate-100 flex flex-col gap-1 shrink-0 bg-slate-50/50">
          <div class="flex gap-1 items-center">
            <span class="text-[10px] font-semibold text-slate-400 w-14 shrink-0">${esc(tt("vfltIfcClass", "IFC class"))}</span>
            <select data-f-cls class="${SEL} flex-1">${clsList.map((c) => `<option value="${esc(c)}"${c === form.cls ? " selected" : ""}>${esc(c)}</option>`).join("") || `<option value="">${esc(tt("extMgLinkClassFirst", "- link a class first -"))}</option>`}</select>
          </div>
          <div class="flex gap-1 items-center">
            <span class="text-[10px] font-semibold text-slate-400 w-14 shrink-0">${esc(tt("extDiscipline", "Discipline"))}</span>
            <select data-f-disc class="${SEL} flex-1">${st.disciplines.map((d) => `<option value="${esc(d.id)}"${d.id === form.disc ? " selected" : ""}>${esc(d.name)}</option>`).join("") || `<option value="">${esc(tt("extMgAddDisciplineOpt", "- add a discipline -"))}</option>`}</select>
          </div>
          <div class="flex gap-1 items-center">
            <span class="text-[10px] font-semibold text-slate-400 w-14 shrink-0">${esc(tt("extGroup", "Group"))}</span>
            <select data-f-grp class="${SEL} flex-1">${st.groups.map((g) => `<option value="${esc(g.id)}"${g.id === form.group ? " selected" : ""}>${esc(g.name)}</option>`).join("") || `<option value="">${esc(tt("extMgAddGroupOpt", "- add a group -"))}</option>`}</select>
          </div>
          <div class="flex gap-1 items-center">
            <input data-f-name class="${INPUT}" placeholder="${esc(tt("extMgNewAttribute", "New attribute name"))}" />
            <button data-f-add class="${BTN}">${esc(tt("extMgAddAttribute", "Add attribute"))}</button>
          </div>
        </div>
        <div class="px-1.5 py-1 border-b border-slate-100 flex gap-1 items-center shrink-0">
          <i data-lucide="search" class="w-3.5 h-3.5 text-slate-400 shrink-0"></i>
          <input data-f-search class="${INPUT}" placeholder="${esc(tt("extMgSearchAttrs", "Search attributes (name, class, discipline, group)"))}" value="${esc(form.search)}" />
        </div>
        <div data-list class="flex-1 min-h-0 overflow-y-auto scrollbar-thin"></div>
      </div>
    `);
    const searchInp = col.querySelector("[data-f-search]");
    searchInp.addEventListener("input", () => {
      form.search = searchInp.value;
      renderAttrList(col.querySelector("[data-list]"));
    });
    col.querySelector("[data-f-cls]").addEventListener("change", (e) => (form.cls = e.target.value));
    col.querySelector("[data-f-disc]").addEventListener("change", (e) => (form.disc = e.target.value));
    col.querySelector("[data-f-grp]").addEventListener("change", (e) => (form.group = e.target.value));
    const nameInp = col.querySelector("[data-f-name]");
    const doAdd = () => {
      const name = nameInp.value.trim();
      if (!name) return;
      if (!form.cls) { window.alert(tt("extMgAlertClass", "Link an IFC class in the table first.")); return; }
      if (!form.disc) { window.alert(tt("extMgAlertDiscipline", "Add a discipline first.")); return; }
      if (!form.group) { window.alert(tt("extMgAlertGroup", "Add a group first.")); return; }
      const id = store.addAttribute({ name, ifcClass: form.cls, disciplineId: form.disc, groupId: form.group });
      if (id) { nameInp.value = ""; render(); }
    };
    col.querySelector("[data-f-add]").addEventListener("click", doAdd);
    nameInp.addEventListener("keydown", (e) => { if (e.key === "Enter") doAdd(); });

    renderAttrList(col.querySelector("[data-list]"));
    return col;
  }

  // attribute list (filtered by form.search); called on render + on typing
  function renderAttrList(list) {
    list.innerHTML = "";
    const q = form.search.trim().toLowerCase();
    const all = store.listAttributes();
    const rows = !q ? all : all.filter(({ attr, discipline, group }) =>
      attr.name.toLowerCase().includes(q) ||
      attr.ifcClass.toLowerCase().includes(q) ||
      (discipline?.name || "").toLowerCase().includes(q) ||
      (group?.name || "").toLowerCase().includes(q),
    );
    rows.forEach(({ attr, discipline, group }, i) => {
      if (editingId === attr.id) {
        list.appendChild(editRow(attr));
        return;
      }
      const row = h(`
        <div class="flex items-center gap-1 px-2 h-7 shrink-0 border-b border-slate-50 group">
          <span class="min-w-0 truncate text-xs text-slate-700 font-medium" title="${esc(attr.name)}">${esc(attr.name)}</span>
          <span class="text-[9px] font-bold text-slate-500 border border-slate-300 rounded px-1 shrink-0" title="${esc(tt("vfltIfcClass", "IFC class"))}">${esc(attr.ifcClass)}</span>
          <span class="text-[9px] text-blue-500 border border-blue-200 rounded px-1 shrink-0 truncate max-w-[80px]" title="${esc(tt("extDiscipline", "Discipline"))}">${esc(discipline?.name || "?")}</span>
          <span class="text-[9px] text-emerald-600 border border-emerald-200 rounded px-1 shrink-0 truncate max-w-[80px]" title="${esc(tt("extGroup", "Group"))}">${esc(group?.name || "?")}</span>
          <span class="flex-1"></span>
          <span data-tools class="hidden group-hover:flex items-center gap-0.5 shrink-0"></span>
        </div>
      `);
      const tools = row.querySelector("[data-tools]");
      // reorder only makes sense on the unfiltered list
      tools.appendChild(iconBtn("chevron-up", tt("extMgMoveUp", "Move up"), () => { store.moveAttribute(attr.id, "up"); render(); }, !!q || i === 0));
      tools.appendChild(iconBtn("chevron-down", tt("extMgMoveDown", "Move down"), () => { store.moveAttribute(attr.id, "down"); render(); }, !!q || i === rows.length - 1));
      tools.appendChild(iconBtn("pencil", tt("extMgRelinkTip", "Rename or relink class / discipline / group"), () => { editingId = attr.id; render(); }));
      tools.appendChild(iconBtn("trash-2", tt("extMgDeleteAttrTip", "Deletes the attribute and its values everywhere"), () => {
        if (window.confirm(tt("extMgCfDeleteAttr", "Delete attribute \"{name}\"?\n\nIts values are removed from all rows. Undoable from the toolbar.", { name: attr.name }))) {
          store.deleteAttribute(attr.id); render();
        }
      }));
      list.appendChild(row);
    });
    if (!rows.length)
      list.appendChild(h(`<p class="text-[11px] text-slate-400 italic text-center py-4">${esc(q ? tt("extMgNoMatch", "No attributes match the search.") : tt("extMgNoAttrs", "No attributes yet - use the form above."))}</p>`));
    if (window.lucide?.createIcons) window.lucide.createIcons();
  }

  // inline editor for one attribute row
  function editRow(attr) {
    const st = store.state;
    const clsList = classes();
    const row = h(`
      <div class="flex flex-col gap-1 px-2 py-1.5 border-b border-slate-100 bg-blue-50/40">
        <input data-e-name class="${INPUT}" value="${esc(attr.name)}" />
        <div class="flex gap-1">
          <select data-e-cls class="${SEL} flex-1">${clsList.map((c) => `<option value="${esc(c)}"${c === attr.ifcClass ? " selected" : ""}>${esc(c)}</option>`).join("")}</select>
          <select data-e-disc class="${SEL} flex-1">${st.disciplines.map((d) => `<option value="${esc(d.id)}"${d.id === attr.disciplineId ? " selected" : ""}>${esc(d.name)}</option>`).join("")}</select>
          <select data-e-grp class="${SEL} flex-1">${st.groups.map((g) => `<option value="${esc(g.id)}"${g.id === attr.groupId ? " selected" : ""}>${esc(g.name)}</option>`).join("")}</select>
        </div>
        <div class="flex gap-1 justify-end">
          <button data-e-cancel class="${BTN}">${esc(tt("btnCancel", "Cancel"))}</button>
          <button data-e-ok class="${BTN}">${esc(tt("extSave", "Save"))}</button>
        </div>
      </div>
    `);
    row.querySelector("[data-e-cancel]").addEventListener("click", () => { editingId = null; render(); });
    row.querySelector("[data-e-ok]").addEventListener("click", () => {
      store.updateAttribute(attr.id, {
        name: row.querySelector("[data-e-name]").value.trim() || attr.name,
        ifcClass: row.querySelector("[data-e-cls]").value,
        disciplineId: row.querySelector("[data-e-disc]").value,
        groupId: row.querySelector("[data-e-grp]").value,
      });
      editingId = null;
      render();
    });
    return row;
  }

  // ----------------------------------------------------------
  function render() {
    body.innerHTML = "";
    const delWarn = tt("extMgDeleteWarn", "Its attributes and their values are deleted everywhere. Undoable from the toolbar.");
    body.appendChild(simplePane({
      title: tt("extMgDisciplines", "Disciplines"),
      items: store.state.disciplines,
      deleteWarning: delWarn,
      onAdd: (n) => store.addDiscipline(n),
      onRename: (id, n) => store.renameDiscipline(id, n),
      onDelete: (id) => store.deleteDiscipline(id),
      onMove: (id, dir) => store.moveDiscipline(id, dir),
      addPlaceholder: tt("extMgNewDiscipline", "New discipline"),
    }));
    body.appendChild(simplePane({
      title: tt("extMgGroupsShared", "Groups (shared)"),
      items: store.state.groups,
      deleteWarning: delWarn,
      onAdd: (n) => store.addGroup(n),
      onRename: (id, n) => store.renameGroup(id, n),
      onDelete: (id) => store.deleteGroup(id),
      onMove: (id, dir) => store.moveGroup(id, dir),
      addPlaceholder: tt("extMgNewGroup", "New group"),
    }));
    body.appendChild(attrPane());
    if (window.lucide?.createIcons) window.lucide.createIcons();
  }

  render();
  document.body.appendChild(dlg);
}
