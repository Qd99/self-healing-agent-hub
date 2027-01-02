import { initialKr100State, isKr100View, latestByKey, RADAR_DECISIONS } from "./kr100-model.js";
import { canWrite } from "./workbench-view-kit.js";
import { createWorkspaceContext } from "./workspace97-controller.js";

const MAX_PAGES = 4; // 4 x 50 versions; beyond that the UI says truncated

export function createKr100Controller(options) {
  const { state, api, render, toast } = options;
  const { reset, get, isCurrent, handleError, watch } = createWorkspaceContext(options, "kr100", initialKr100State);
  const requests = { knowledge: 0, radar: 0 };

  async function readHistory(k, kind, current) {
    const items = [];
    let total = 0;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const data = await api.readWorkbench("records",
        { kind, page, pageSize: 50, history: 1 });
      if (!current()) return;
      total = data.total ?? items.length;
      items.push(...(data.items || []));
      if (page >= (data.pageCount || 1)) break;
    }
    return { items, total };
  }

  async function sync(manual = false) {
    const k = get();
    const view = state.view;
    if (!isCurrent(k) || !isKr100View(view)) return;
    const status = view + "State";
    if (!manual && ["loading", "ready"].includes(k[status])) return;
    const request = ++requests[view];
    const current = () => isCurrent(k) && request === requests[view];
    k[status] = "loading";
    k[view + "Error"] = "";
    if (view === "knowledge") { k.evaluationState = "loading"; k.evaluationError = ""; }
    render();
    const history = watch(k, readHistory(k, view, current)).then(data => {
      if (!current()) return;
      k[view] = data.items;
      k[view + "Total"] = data.total;
      k[status] = "ready";
      render();
    }, error => {
      if (current()) { k[status] = "error"; k[view + "Error"] = error.message || "读取失败"; render(); }
      throw error;
    });
    const evaluations = view === "knowledge" && watch(k, api.readWorkbench("records",
      { kind: "evaluation", page: 1, pageSize: 20 })).then(data => {
      if (!current()) return;
      k.evaluations = data.items || [];
      k.evaluationState = "ready";
      render();
    }, error => {
      if (current()) { k.evaluationState = "error"; k.evaluationError = error.message || "评估读取失败"; render(); }
      throw error;
    });
    // Each resource reports independently; watch still observes a late sibling 401.
    try { await Promise.all([history, evaluations]); } catch { /* Reported above. */ }
  }

  async function save(k, label, body, done) {
    if (k.busy || !isCurrent(k) || !canWrite(state)) return;
    k.busy = label;
    render();
    try {
      const result = await api.saveWorkbenchRecord(body);
      if (!isCurrent(k)) return;
      toast(result.duplicate ? "与当前版本相同，未重复追加" : "已追加新版本", "success");
      done?.();
      if (state.view === body.kind) await sync(true);
      else k[body.kind + "State"] = "idle";
    } catch (error) {
      handleError(k, error, () => toast(error?.message || "保存失败", "error"));
    } finally {
      k.busy = "";
      if (isCurrent(k)) render();
    }
  }

  const findLatest = (records, key) =>
    latestByKey(records).find((r) => r.key === key);

  function handleClick(event, button) {
    const action = button?.dataset?.action || "";
    if (!action.startsWith("kr100-")) return false;
    if (!isKr100View(state.view)) return false;
    const k = get();
    const id = button.dataset.id || "";
    const value = button.dataset.value || "";
    if (action === "kr100-tab") {
      const choices = state.view === "knowledge" ? ["entries", "reviews", "lifecycle"] : ["candidates", "pipeline"];
      if (choices.includes(value)) k[state.view === "knowledge" ? "knowledgeTab" : "radarTab"] = value;
    } else if (action === "kr100-layout" && ["list", "cards"].includes(value)) k.layout = value;
    else if (action === "kr100-workbench-toggle") { event.preventDefault?.(); k.workbenchOpen = !k.workbenchOpen; }
    else if (action === "kr100-refresh") { void sync(true); return true; }
    else if (action === "kr100-stage") { k.stage = value || "all"; k.knowledgeTab = "entries"; }
    else if (action === "kr100-knowledge") k.knowledgeKey = id;
    else if (action === "kr100-knowledge-close") k.knowledgeKey = "";
    else if (action === "kr100-new-knowledge") k.showNewKnowledge = !k.showNewKnowledge;
    else if (action === "kr100-decision-filter") { k.decision = value || "all"; k.radarTab = "candidates"; }
    else if (action === "kr100-radar" || action === "kr100-radar-decision") {
      k.radarKey = id;
      k.radarDraftDecision = action === "kr100-radar-decision" && RADAR_DECISIONS.some(([v]) => v === value) ? value : "";
    }
    else if (action === "kr100-radar-close") k.radarKey = "";
    else if (action === "kr100-new-radar") k.showNewRadar = !k.showNewRadar;
    render();
    return true;
  }

  function handleSubmit(event) {
    const form = event.target;
    if (!form.id?.startsWith("kr100-")) return false;
    event.preventDefault();
    const k = get();
    if (!isCurrent(k) || !canWrite(state) || k.busy) return true;
    const data = new FormData(form);
    const text = (name) => data.get(name)?.toString().trim() || "";

    if (form.id === "kr100-review-form") {
      const record = findLatest(k.knowledge, form.dataset.key);
      const status = event.submitter?.value || text("status");
      if (state.view !== "knowledge" || !data.get("confirm") || !record ||
          Number(form.dataset.version) !== record.version || k.knowledgeKey !== record.key || k.knowledgeState !== "ready" ||
          !["approved", "rejected", "stale"].includes(status)) return true;
      // Server requires every other field unchanged for review appends.
      void save(k, "review", {
        kind: "knowledge", key: record.key, expectedVersion: record.version,
        payload: { ...record.payload, status, reviewNote: text("reviewNote") },
      });
      return true;
    }
    if (form.id === "kr100-knowledge-form") {
      const sourceRefs = text("sourceRefs").split("\n").map((s) => s.trim()).filter(Boolean);
      if (state.view !== "knowledge" || !k.showNewKnowledge) return true;
      void save(k, "new-knowledge", {
        kind: "knowledge", key: text("key"), expectedVersion: 0,
        payload: {
          title: text("title"), statement: text("statement"),
          category: text("category"), sourceRefs,
          baselineSha: text("baselineSha"), status: "candidate", reviewNote: "",
        },
      }, () => { k.showNewKnowledge = false; k.stage = "candidate"; });
      return true;
    }
    if (form.id === "kr100-decision-form") {
      const record = findLatest(k.radar, form.dataset.key);
      if (state.view !== "radar" || !data.get("confirm") || !record ||
          Number(form.dataset.version) !== record.version || k.radarKey !== record.key || k.radarState !== "ready" ||
          !RADAR_DECISIONS.some(([value]) => value === text("decision"))) return true;
      const issueRaw = text("issueNumber");
      void save(k, "decision", {
        kind: "radar", expectedVersion: record.version,
        payload: {
          ...record.payload, decision: text("decision"),
          reason: text("reason"),
          issueNumber: issueRaw ? Number(issueRaw) : null,
        },
      });
      return true;
    }
    if (form.id === "kr100-radar-form") {
      if (state.view !== "radar" || !k.showNewRadar) return true;
      void save(k, "new-radar", {
        kind: "radar", expectedVersion: 0,
        payload: {
          title: text("title"), sourceUrl: text("sourceUrl"),
          sourceVersion: text("sourceVersion"), baselineSha: text("baselineSha"),
          summary: text("summary"), decision: "candidate",
          reason: text("reason"), issueNumber: null,
        },
      }, () => { k.showNewRadar = false; k.decision = "candidate"; });
      return true;
    }
    return false;
  }

  return { reset, sync, handleClick, handleSubmit };
}
