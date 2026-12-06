/* ==========================================================================
 * liteAECO PROJECT REGISTRY  ->  save as js/project-registry.js
 * --------------------------------------------------------------------------
 * Cross-tool project metadata store. All liteAECO tools are served from the
 * same origin, so they share this IndexedDB ("liteaeco-shared"). Any tool
 * can upsert the project it is working on and offer a picker of known
 * projects.
 *
 * Usage: include AFTER common.js in each tool that should participate:
 *   <script src="../js/common.js"></script>
 *   <script src="../js/project-registry.js"></script>
 * Tools feature-detect window.liteAECO?.projects, so tools without this
 * script (and older cached pages) keep working unchanged.
 *
 * Shared meta schema (identical to the "--- PROJECT ---" INFO-sheet block):
 *   { schemaVersion, guid, number, title, client, address, type }
 * plus registry bookkeeping: { updatedAt, tools: [toolId, ...] }
 *
 * API (all Promise-based, safe to call before DB is open):
 *   liteAECO.projects.save(meta, toolId)  -> upsert by guid (mints guid if missing)
 *   liteAECO.projects.get(guid)           -> meta | null
 *   liteAECO.projects.list()              -> [meta] newest first
 *   liteAECO.projects.remove(guid)
 * Degrades to no-ops (resolved with null/[]) where IndexedDB is unavailable.
 * ========================================================================= */
(function () {
    window.liteAECO = window.liteAECO || {};
    if (window.liteAECO.projects) return;   // already installed

    var DB_NAME = "liteaeco-shared";
    var STORE = "projects";
    var dbPromise = null;

    function openDB() {
        if (dbPromise) return dbPromise;
        dbPromise = new Promise(function (resolve) {
            if (!("indexedDB" in window)) return resolve(null);
            var req = indexedDB.open(DB_NAME, 1);
            req.onupgradeneeded = function (e) {
                var db = e.target.result;
                if (!db.objectStoreNames.contains(STORE)) {
                    db.createObjectStore(STORE, { keyPath: "guid" });
                }
            };
            req.onsuccess = function () { resolve(req.result); };
            req.onerror = function () { resolve(null); };
        });
        return dbPromise;
    }

    function tx(mode, fn) {
        return openDB().then(function (db) {
            if (!db) return null;
            return new Promise(function (resolve) {
                var t = db.transaction(STORE, mode);
                var store = t.objectStore(STORE);
                var out = fn(store);
                t.oncomplete = function () { resolve(out && out.__result !== undefined ? out.__result : out); };
                t.onerror = function () { resolve(null); };
            });
        });
    }

    window.liteAECO.projects = {
        save: function (meta, toolId) {
            meta = meta || {};
            if (!meta.guid) {
                var hasContent = meta.number || meta.title || meta.client || meta.address || meta.type;
                if (!hasContent) return Promise.resolve(null);   // nothing to register yet
                meta.guid = (crypto.randomUUID ? crypto.randomUUID() :
                    "g-" + Date.now() + "-" + Math.random().toString(36).slice(2));
            }
            var self = this;
            return this.get(meta.guid).then(function (existing) {
                var tools = (existing && existing.tools) || [];
                if (toolId && tools.indexOf(toolId) === -1) tools.push(toolId);
                var record = {
                    schemaVersion: 1,
                    guid: meta.guid,
                    number: meta.number || "",
                    title: meta.title || "",
                    client: meta.client || "",
                    address: meta.address || "",
                    type: meta.type || "",
                    startDate: meta.startDate || (existing && existing.startDate) || "",
                    // Machine-independent folder NAME (not path): shown on
                    // unlinked rows so the user knows which folder to re-pick.
                    folderName: meta.folderName || (existing && existing.folderName) || "",
                    tools: tools,
                    updatedAt: new Date().toISOString()
                };
                return tx("readwrite", function (store) { store.put(record); return record; });
            });
        },
        get: function (guid) {
            if (!guid) return Promise.resolve(null);
            return openDB().then(function (db) {
                if (!db) return null;
                return new Promise(function (resolve) {
                    var req = db.transaction(STORE, "readonly").objectStore(STORE).get(guid);
                    req.onsuccess = function () { resolve(req.result || null); };
                    req.onerror = function () { resolve(null); };
                });
            });
        },
        list: function () {
            return openDB().then(function (db) {
                if (!db) return [];
                return new Promise(function (resolve) {
                    var req = db.transaction(STORE, "readonly").objectStore(STORE).getAll();
                    req.onsuccess = function () {
                        var all = req.result || [];
                        all.sort(function (a, b) { return (b.updatedAt || "").localeCompare(a.updatedAt || ""); });
                        resolve(all);
                    };
                    req.onerror = function () { resolve([]); };
                });
            });
        },
        remove: function (guid) {
            if (!guid) return Promise.resolve(null);
            return tx("readwrite", function (store) { store.delete(guid); });
        }
    };
})();
