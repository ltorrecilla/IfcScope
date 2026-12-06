// ============================================================
// coo-bcf-shared.js - what the 3D viewer and the Project Hub share for
// issues, WITHOUT the 3D engine (M4 step 3d)
// ------------------------------------------------------------
//   - value lists: taken from js/liteaeco-bcf.js when the page loaded it
//     (plain script, runs before any module), else the same fallback
//   - t(): UI text from the page dictionary (window.BASE_PAGE), English
//     fallback; fmt() fills {name} placeholders
//   - createTopicQueries(): search / dashboard / closed rule over any
//     topic list: the viewer core (coo-bcf.js) and the hub's file core
//     (js/hub/hub-bcf-core.js) give the same answers
// Imports nothing: the hub bundle must never reach coo-bcf.js (engine).
// ============================================================

const LIB = (typeof window !== "undefined" && window.liteAECO && window.liteAECO.bcf) || null;

export const BCF_SHARED_BUILD = 2; // 2: search by running number (numberOf)
export const BCF_STATUSES = (LIB && LIB.STATUSES) || ["Active", "In Progress", "In Review", "Done", "Closed"];
export const BCF_TYPES = (LIB && LIB.TYPES) || ["Conflict", "Coordination", "Comment", "Design", "Defect", "Request", "Requirement", "Decision", "Task"];
export const BCF_PRIORITIES = (LIB && LIB.PRIORITIES) || ["Low", "Normal", "Major", "Critical"];
export const BCF_STAGES = (LIB && LIB.STAGES) || ["Design", "Tender", "Construction", "Handover", "Operation"];
export const BCF_CLOSED = (LIB && LIB.CLOSED) || ["Done", "Closed"];
// label catalogue fallback; pages with common.js use liteAECO.disciplines
export const BCF_DISCIPLINES = [
  "ARC", "STR", "ELE", "HVAC", "SAN", "MEP", "VOID", "FUR", "INT",
  "FAC", "FND", "LAN", "PRO", "LAB", "ICT", "SEC",
];

// vars (optional): {name} placeholders, same as fmt()
export function t(key, fallback, vars) {
  const d = (typeof window !== "undefined" && window.BASE_PAGE) || {};
  const v = d[key] || fallback;
  return vars ? fmt(v, vars) : v;
}
export function fmt(s, vals) {
  return String(s).replace(/\{(\w+)\}/g, (m, k) => (vals && vals[k] != null ? String(vals[k]) : m));
}

// numberOf(guid) -> the project running number (or null): "42" / "#42"
// find that issue, and the number is part of the free-text search too
export function createTopicQueries(getTopics, numberOf) {
  const num = (tp) => (typeof numberOf === "function" ? numberOf(tp.guid) : null);
  const CLOSED = new Set(BCF_CLOSED);
  const isClosed = (topic) => CLOSED.has(topic && topic.status);
  function commentsOf(topic) {
    const c = topic && topic.comments;
    if (!c) return [];
    return typeof c.values === "function" ? [...c.values()] : [...c];
  }
  // search across title/description/assignee/status/type/labels; optional status filter
  function query({ search = "", status = "", sort = "created-desc" } = {}) {
    const q = String(search).trim().toLowerCase();
    let list = getTopics();
    if (status) list = list.filter((tp) => tp.status === status);
    const exact = /^#?\d+$/.test(q) ? Number(q.replace("#", "")) : null;
    if (exact !== null) list = list.filter((tp) => num(tp) === exact);
    else if (q)
      list = list.filter((tp) =>
        `${num(tp) || ""} ${tp.title} ${tp.description || ""} ${tp.assignedTo || ""} ${tp.status} ${tp.type || ""} ${[...(tp.labels || [])].join(" ")}`
          .toLowerCase().includes(q));
    const time = (d) => (d ? new Date(d).getTime() : 0);
    list.sort((a, b) => (sort === "due-asc" ? time(a.dueDate) - time(b.dueDate) : time(b.creationDate) - time(a.creationDate)));
    return list;
  }
  // counters + cumulative created/closed series since the first CreationDate
  // (daily buckets; closed uses ModifiedDate of closed topics)
  function dashboard(nowMs) {
    const list = getTopics();
    const counts = { total: list.length, open: 0, inProgress: 0, closed: 0, overdue: 0 };
    const now = nowMs || Date.now();
    for (const tp of list) {
      if (isClosed(tp)) counts.closed++;
      else if (tp.status === "In Progress" || tp.status === "In Review") counts.inProgress++;
      else counts.open++;
      if (!isClosed(tp) && tp.dueDate && new Date(tp.dueDate).getTime() < now) counts.overdue++;
    }
    const created = list.map((tp) => new Date(tp.creationDate).getTime()).filter((n) => isFinite(n) && n > 0).sort((a, b) => a - b);
    const closed = list.filter(isClosed).map((tp) => new Date(tp.modifiedDate || tp.creationDate).getTime())
      .filter((n) => isFinite(n) && n > 0).sort((a, b) => a - b);
    if (!created.length) return { counts, timeline: [] };
    const DAY = 86400000;
    const start = Math.floor(created[0] / DAY) * DAY;
    const end = Math.floor(now / DAY) * DAY;
    const timeline = [];
    let ci = 0, xi = 0;
    for (let d = start; d <= end; d += DAY) {
      while (ci < created.length && created[ci] < d + DAY) ci++;
      while (xi < closed.length && closed[xi] < d + DAY) xi++;
      timeline.push({ t: d, created: ci, closed: xi });
    }
    return { counts, timeline };
  }
  return { isClosed, commentsOf, query, dashboard };
}
