// Public links carry only named, non-sensitive choices. Project identifiers, free
// text, namespaces, record keys, form drafts and credentials never enter the URL.
import { workbenchTabs } from "./workbench-model.js";

export const linkedView = view => ["tests", "ai-evaluations", "metrics", "ai-metrics"].includes(view);
const legacyPanel = view => view === "tests";
const rules = {
  evaluation: [["samples", "detailFilter", ["all", "regression", "other"]]],
  "test-run": [["samples", "detailFilter", ["all", "pass", "fail", "skip", "error", "timeout", "cancelled", "unknown"]]],
  metrics: [["metric", "metric", ["cpu", "memory", "restarts"]], ["range", "range", ["1h", "15m", "6h"]]],
  alerts: [["status", "status", ["all", "firing", "pending", "unknown"]]],
  "advanced-samples": [["metric", "advancedMetric", ["p95Ms", "rssBytes", "requests", "serverErrors", "cpuMs"]]],
  "advanced-evaluations": [["window", "workerDays", ["all", "1", "7"]]],
  "advanced-jobs": [["result", "advancedResult", ["all", "pass", "fail", "skip", "error", "timeout", "cancelled", "unknown"]]],
};

export function parseConsoleRoute(hash, pages) {
  const [raw, query] = hash.replace(/^#/, "").split("?", 2);
  const aliases = { eval: "ai-evaluations", chat: "rooms", engine: "engines" };
  const name = Object.hasOwn(aliases, raw) ? aliases[raw] : raw;
  const view = Object.hasOwn(pages, name) ? name : "overview";
  const params = new URLSearchParams(query);
  const route = { view, workbench: {}, expanded: false };
  if (!linkedView(view)) return route;
  const tabs = workbenchTabs[view];
  const requestedTab = params.get("tab");
  const tab = tabs.find(([id]) => id === requestedTab)?.[0] ?? tabs[0][0];
  route.workbench.tab = tab;
  route.expanded = legacyPanel(view) && requestedTab === tab;
  if (view === "metrics") route.costDays = ["1", "7", "30"].includes(params.get("days")) ? Number(params.get("days")) : 7;
  if (view === "tests") route.testResult = ["pass", "fail", "skip"].includes(params.get("outcome")) ? params.get("outcome") : "all";
  if (route.expanded || !legacyPanel(view)) {
    for (const [key, field, choices] of rules[tab] || []) {
      if (choices.includes(params.get(key))) route.workbench[field] = params.get(key);
    }
  }
  return route;
}

export function consoleHref(s) {
  const view = s.view;
  if (!linkedView(view)) return "#" + view;
  const p = new URLSearchParams();
  const w = s.workbench?.view === view ? s.workbench : s.consoleRoute?.workbench;
  const tab = w?.tab ?? workbenchTabs[view][0][0];
  if (view === "metrics" && [1, 30].includes(s.ops99?.rangeDays)) p.set("days", s.ops99.rangeDays);
  if (view === "tests" && ["pass", "fail", "skip"].includes(s.rnd98?.resultFilter)) p.set("outcome", s.rnd98.resultFilter);
  if ((s.consoleRoute?.expanded || !legacyPanel(view)) && workbenchTabs[view].some(([id]) => id === tab)) {
    if (legacyPanel(view) || tab !== workbenchTabs[view][0][0]) p.set("tab", tab);
    for (const [key, field, choices] of rules[tab] || [])
      if (choices.includes(w?.[field]) && w[field] !== choices[0]) p.set(key, w[field]);
  }
  return "#" + (view === "ai-evaluations" ? "eval" : view) + (p.size ? "?" + p.toString() : "");
}

// Keep free text and namespaces in this document only. The history entry gets
// an opaque key, so revisiting a tab restores its local filters without copying
// project information into a link or the browser's persisted session state.
export function createFilterHistory(history) {
  const entries = new Map();
  const documentId = Date.now().toString(36);
  let nextId = 0;
  return {
    save(w) {
      if (!w || !linkedView(w.view)) return;
      const filters = { query: w.query, namespace: w.namespace, advancedCaseQuery: w.advancedCaseQuery };
      let id = history.state?.consoleFilterId;
      if (!id && !Object.values(filters).some(Boolean)) return;
      if (!id) {
        id = documentId + "-" + ++nextId;
        history.replaceState({ ...history.state, consoleFilterId: id }, "");
      }
      entries.set(id, { view: w.view, tab: w.tab, scope: w.scope, filters });
    },
    restore(w) {
      const entry = entries.get(history.state?.consoleFilterId);
      if (entry && entry.view === w.view && entry.tab === w.tab && entry.scope === w.scope) return entry.filters;
    },
    clear() { entries.clear(); },
  };
}
