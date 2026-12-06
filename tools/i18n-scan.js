#!/usr/bin/env node
// ============================================================
// tools/i18n-scan.js - translation key check for the IFC Viewer / Audit
// ------------------------------------------------------------
// Run from the web root (the folder holding tools/, js/, lang/):
//
//   node tools/i18n-scan.js                 summary for every language
//   node tools/i18n-scan.js --lang de       one language, full lists
//   node tools/i18n-scan.js --snippet       missing English keys as lines
//                                           ready to paste into lang/en/...
//   node tools/i18n-scan.js --json          machine-readable result
//   node tools/i18n-scan.js --pseudo > lang/qa/ifc-viewer-audit.js
//                                           rebuild the [·test·] language
//   --root <dir>   web root (default: current folder)
//   --src a,b,c    files / folders to scan instead of the defaults
//
// Finds keys the code uses:
//   data-i18n="k"  data-i18n-title / -placeholder / -aria / -soft="k"
//   id="ui-some-name"                       -> someName
//   t("k", "English")  tt / txt / i18n / uiText("k", ...)  window.t("k", ...)
//   ["k", "English"]                        key/text pairs (camelCase key)
// and compares them with lang/<code>/ifc-viewer-audit.js (keys also
// present in lang/<code>/global.js count as found).
//
// t("k", "") marks an OPTIONAL key (the caller has its own default): never
// reported missing.
// Keys built at run time (t("iss" + name)) cannot be seen: they show up
// as "unused" in the dictionary. Review that list before deleting.
// Read-only: never writes a file (--pseudo prints to the console).
// ============================================================
// ES module (the repo's package.json has "type": "module")
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const PAGE = "ifc-viewer-audit";
// scanned for keys (relative to the web root); folders are walked recursively
// Adjust to your tree, or pass --src a,b,c. Missing entries are skipped.
const DEFAULT_SOURCES = [
  "tools/ifc-viewer-audit.html",
  "js/webifc",
  "js/ext",
  "js/hub/hub-bcf.js",
  "main.js",
  "js/main.js",
  "src/main.js",
  "src/dxf-wizard.js",
];
const SKIP_DIRS = new Set(["node_modules", "vendor", "dist", "lang", ".git"]);

const args = process.argv.slice(2);
const opt = (name) => args.includes("--" + name);
const val = (name) => { const i = args.indexOf("--" + name); return i >= 0 ? args[i + 1] : null; };
const ROOT = path.resolve(val("root") || process.cwd());
const SOURCES = val("src") ? val("src").split(",") : DEFAULT_SOURCES;

function walk(p, out) {
  if (!fs.existsSync(p)) return out;
  const st = fs.statSync(p);
  if (st.isDirectory()) {
    if (SKIP_DIRS.has(path.basename(p))) return out;
    for (const f of fs.readdirSync(p)) walk(path.join(p, f), out);
  } else if (/\.(js|mjs|html)$/i.test(p)) out.push(p);
  return out;
}

const kebabToCamel = (s) => s.replace(/-([a-z0-9])/gi, (g) => g[1].toUpperCase());
const unq = (s) => s.replace(/\\(["'`\\])/g, "$1").replace(/\\n/g, "\n");

function scanFile(file, used) {
  const src = fs.readFileSync(file, "utf8");
  const rel = path.relative(ROOT, file).replace(/\\/g, "/");
  const add = (key, fallback) => {
    if (!used.has(key)) used.set(key, { files: new Set(), fallback: null });
    const u = used.get(key);
    u.files.add(rel);
    if (fallback && !u.fallback && !/\$\{/.test(fallback)) u.fallback = fallback;
    if (fallback === "") u.optional = true;
  };
  let m;
  const reAttr = /data-i18n(?:-title|-placeholder|-aria|-soft)?\s*=\s*["'`]([A-Za-z][\w]*)["'`]/g;
  while ((m = reAttr.exec(src))) add(m[1]);
  const reUi = /\bid\s*=\s*["'`]ui-([a-z0-9-]+)["'`]/gi;
  while ((m = reUi.exec(src))) add(kebabToCamel(m[1]));
  const reT = /(?<![\w$])(?:window\.)?(?:tt?|txt|i18n|uiText)\(\s*(["'`])([A-Za-z][\w]*)\1(?:\s*,\s*(["'`])((?:\\.|(?!\3)[^\\])*)\3)?/g;
  while ((m = reT.exec(src))) add(m[2], m[4] !== undefined ? unq(m[4]) : null);
  const rePair = /\[\s*(["'])([a-z][a-z0-9]*[A-Z][\w]*)\1\s*,\s*(["'`])((?:\\.|(?!\3)[^\\])*)\3\s*\]/g;
  while ((m = rePair.exec(src))) {
    if (/^[a-z_$][\w$]*$/.test(m[4])) continue;   // ["getModelId", "getId"]: code, not text
    add(m[2], unq(m[4]));
  }
}

function loadDict(file, varName) {
  if (!fs.existsSync(file)) return null;
  const sandbox = { window: {} };
  try {
    vm.runInNewContext(fs.readFileSync(file, "utf8"), sandbox, { filename: file });
  } catch (e) {
    console.error("Cannot read " + file + ": " + e.message);
    return null;
  }
  return sandbox.window[varName] || null;
}

// ---- 1. keys used by the code ----
const used = new Map();
const files = SOURCES.flatMap((s) => walk(path.join(ROOT, s), []));
if (!files.length) {
  console.error("No source files found under " + ROOT + ". Run from the web root or pass --root <dir>.");
  process.exit(1);
}
files.forEach((f) => scanFile(f, used));

// ---- 2. dictionaries ----
const langDir = path.join(ROOT, "lang");
const langs = (val("lang") ? val("lang").split(",") : fs.existsSync(langDir) ? fs.readdirSync(langDir) : [])
  .filter((c) => fs.existsSync(path.join(langDir, c, PAGE + ".js")));
// English first: it is the reference the others are compared with
langs.sort((a, b) => (a === "en" ? -1 : b === "en" ? 1 : a.localeCompare(b)));
if (langs[0] !== "en") langs.unshift("en");

const result = { root: ROOT, files: files.length, used: used.size, languages: {} };
const en = loadDict(path.join(langDir, "en", PAGE + ".js"), "PAGE_I18N") || {};
for (const code of langs) {
  const page = loadDict(path.join(langDir, code, PAGE + ".js"), "PAGE_I18N") || {};
  const glob = loadDict(path.join(langDir, code, "global.js"), "GLOBAL_I18N") || {};
  const has = (k) => Object.prototype.hasOwnProperty.call(page, k) || Object.prototype.hasOwnProperty.call(glob, k);
  // t("k", "") = optional override (the caller keeps its own default text)
  const missing = [...used.keys()].filter((k) => !has(k) && !used.get(k).optional).sort();
  const unused = Object.keys(page).filter((k) => !used.has(k)).sort();
  const notInEnglish = code === "en" ? [] : Object.keys(page).filter((k) => !(k in en)).sort();
  result.languages[code] = { keys: Object.keys(page).length, missing, unused, notInEnglish };
}

// ---- 3. report ----
if (opt("json")) {
  const out = { ...result, usedKeys: Object.fromEntries([...used].map(([k, u]) => [k, { files: [...u.files], fallback: u.fallback }])) };
  console.log(JSON.stringify(out, null, 2));
  process.exit(0);
}
if (opt("pseudo")) {
  // test language: node tools/i18n-scan.js --pseudo > lang/qa/ifc-viewer-audit.js
  const L = ["// lang/qa/ifc-viewer-audit.js - TEST pseudo-language (not for users).",
    "// Every English text wrapped as [\u00b7text\u00b7]. In the browser console:",
    "//   loadLanguage(\"qa\", window.pageScriptPrefix)",
    "// Text on screen WITHOUT the marks is not translatable yet.",
    "// Regenerate: node tools/i18n-scan.js --pseudo > lang/qa/ifc-viewer-audit.js",
    "window.PAGE_I18N = {"];
  for (const [k, v] of Object.entries(en)) {
    if (typeof v === "function") L.push(`    ${k}: (...a) => "[\u00b7" + window.EN_PAGE.${k}(...a) + "\u00b7]",`);
    else L.push(`    ${k}: ${JSON.stringify("[\u00b7" + v + "\u00b7]")},`);
  }
  L.push("};");
  console.log(L.join("\n"));
  process.exit(0);
}
if (opt("snippet")) {
  for (const k of result.languages.en.missing) {
    const u = used.get(k);
    console.log(`    ${k}: ${JSON.stringify(u.fallback || "TODO")},`);
  }
  process.exit(0);
}
const full = !!val("lang") || opt("verbose");
console.log(`Scanned ${files.length} file(s) under ${ROOT}: ${used.size} key(s) used.`);
for (const [code, r] of Object.entries(result.languages)) {
  console.log(`\n[${code}] ${r.keys} key(s): ${r.missing.length} missing, ${r.unused.length} not used by the code` +
    (r.notInEnglish.length ? `, ${r.notInEnglish.length} not in English` : ""));
  if (!full && code !== "en") continue;
  if (r.missing.length) {
    console.log("  missing:");
    r.missing.forEach((k) => {
      const u = used.get(k);
      console.log(`    ${k}${u.fallback ? `  (English in code: ${JSON.stringify(u.fallback)})` : ""}  <- ${[...u.files].join(", ")}`);
    });
  }
  if (r.unused.length) console.log("  not used by the code (check run-time keys first):\n    " + r.unused.join("\n    "));
  if (r.notInEnglish.length) console.log("  not in English:\n    " + r.notInEnglish.join("\n    "));
}
