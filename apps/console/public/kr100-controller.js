// Knowledge/radar #100 controller: workbench/records history reads and
// append-version writes (promotion review, radar decision, structured
// create). Server validates payloads and expectedVersion; conflicts and
// rejections surface via toast, never silently.
import { initialKr100State, isKr100View, latestByKey } from "./kr100-model.js";
import { canWrite } from "./workbench-view-kit.js";
import { createWorkspaceContext } from "./workspace97-controller.js";

const MAX_PAGES = 4; // 4 x 50 versions; beyond that the UI says truncated

export function createKr100Controller(options) {
  const { state, api, render, toast } = options;
  const { reset, get, isCurrent, handleError, watch } = createWorkspaceContext(options, "kr100", initialKr100State);

  async function readHistory(k, kind) {
    const items = [];
    let total = 0;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const data = await api.readWorkbench("records",
        { kind, page, pageSize: 50, history: 1 });
      if (!isCurrent(k)) return;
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
    if (k[status] === "loading" || (!manual && k[status] === "ready")) return;
    k[status] = "loading";
    k[view + "Error"] = "";
    render();
    try {
      const [history, evaluations] = await Promise.all([
        watch(k, readHistory(k, view)),
        view === "knowledge" && watch(k, api.readWorkbench("records",
          { kind: "evaluation", page: 1, pageSize: 20 })),
      ]);
      if (!isCurrent(k)) return;
      k[view] = history.items;
      k[view + "Total"] = history.total;
      if (view === "knowledge") k.evaluations = evaluations.items || [];
      k[status] = "ready";
    } catch (error) {
      if (!isCurrent(k)) return;
      k[status] = "error";
      k[view + "Error"] = error.message || "读取失败";
    }
    render();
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
    const k = get();
    const id = button.dataset.id || "";
    const value = button.dataset.value || "";
    if (action === "kr100-stage") k.stage = value || "all";
    else if (action === "kr100-knowledge") k.knowledgeKey = id;
    else if (action === "kr100-knowledge-close") k.knowledgeKey = "";
    else if (action === "kr100-new-knowledge") k.showNewKnowledge = !k.showNewKnowledge;
    else if (action === "kr100-decision-filter") k.decision = value || "all";
    else if (action === "kr100-radar") k.radarKey = id;
    else if (action === "kr100-radar-close") k.radarKey = "";
    else if (action === "kr100-new-radar") k.showNewRadar = !k.showNewRadar;
    render();
    return true;
  }

  function handleSubmit(event) {
    const form = event.target;
    if (!form.id?.startsWith("kr100-")) return false;
    const k = get();
    const data = new FormData(form);
    const text = (name) => data.get(name)?.toString().trim() || "";

    if (form.id === "kr100-review-form") {
      event.preventDefault();
      const record = findLatest(k.knowledge, form.dataset.key);
      const status = event.submitter?.value || text("status");
      if (!record || k.knowledgeKey !== record.key || k.knowledgeState !== "ready" ||
          !["approved", "rejected", "stale"].includes(status)) return true;
      // Server requires every other field unchanged for review appends.
      void save(k, "review", {
        kind: "knowledge", key: record.key, expectedVersion: record.version,
        payload: { ...record.payload, status, reviewNote: text("reviewNote") },
      });
      return true;
    }
    if (form.id === "kr100-knowledge-form") {
      event.preventDefault();
      const sourceRefs = text("sourceRefs").split("\n").map((s) => s.trim()).filter(Boolean);
      if (!k.showNewKnowledge) return true;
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
      event.preventDefault();
      const record = findLatest(k.radar, form.dataset.key);
      if (!record || k.radarKey !== record.key || k.radarState !== "ready") return true;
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
      event.preventDefault();
      if (!k.showNewRadar) return true;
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
