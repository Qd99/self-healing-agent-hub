// Knowledge/radar #100 controller: workbench/records history reads and
// append-version writes (promotion review, radar decision, structured
// create). Server validates payloads and expectedVersion; conflicts and
// rejections surface via toast, never silently.
import { initialKr100State, isKr100View, latestByKey } from "./kr100-model.js";

const MAX_PAGES = 4; // 4 x 50 versions; beyond that the UI says truncated

export function createKr100Controller({ state, api, render, toast }) {
  state.kr100 = initialKr100State();
  const k = state.kr100;
  let syncing = "";

  async function readHistory(kind) {
    const items = [];
    let total = 0;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const data = await api.readWorkbench("records",
        { kind, page, pageSize: 50, history: 1 });
      total = data.total ?? items.length;
      items.push(...(data.items || []));
      if (page >= (data.pageCount || 1)) break;
    }
    return { items, total };
  }

  async function load(view) {
    if (view === "knowledge") {
      const [knowledge, evaluations] = await Promise.all([
        readHistory("knowledge"),
        api.readWorkbench("records", { kind: "evaluation", page: 1, pageSize: 20 }),
      ]);
      k.knowledge = knowledge.items;
      k.knowledgeTotal = knowledge.total;
      k.evaluations = evaluations.items || [];
      k.knowledgeState = "ready";
      k.knowledgeError = "";
    } else {
      const radar = await readHistory("radar");
      k.radar = radar.items;
      k.radarTotal = radar.total;
      k.radarState = "ready";
      k.radarError = "";
    }
  }

  async function sync(manual = false) {
    if (!isKr100View(state.view) || state.mode === "demo" || !state.snapshot || state.authRequired)
      return;
    if (syncing) return;
    const view = state.view;
    const loadState = view === "knowledge" ? k.knowledgeState : k.radarState;
    if (!manual && loadState !== "idle" && loadState !== "error") return;
    syncing = view;
    if (view === "knowledge") k.knowledgeState = "loading";
    else k.radarState = "loading";
    render();
    try {
      await load(view);
    } catch (error) {
      if (view === "knowledge") {
        k.knowledgeState = "error";
        k.knowledgeError = error.message || "读取失败";
      } else {
        k.radarState = "error";
        k.radarError = error.message || "读取失败";
      }
    } finally {
      syncing = "";
      render();
    }
  }

  async function save(label, body, done) {
    if (k.busy) return;
    k.busy = label;
    render();
    try {
      const result = await api.saveWorkbenchRecord(body);
      toast(result.duplicate ? "与当前版本相同，未重复追加" : "已追加新版本", "success");
      if (done) done(result);
      await sync(true);
    } catch (error) {
      toast(error?.message || "保存失败", "error");
    } finally {
      k.busy = "";
      render();
    }
  }

  const findLatest = (records, key) =>
    latestByKey(records).find((r) => r.key === key);

  function handleClick(event, button) {
    const action = button?.dataset?.action || "";
    if (!action.startsWith("kr100-")) return false;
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
    const data = new FormData(form);
    const text = (name) => data.get(name)?.toString().trim() || "";

    if (form.id === "kr100-review-form") {
      event.preventDefault();
      const record = findLatest(k.knowledge, form.dataset.key);
      const status = event.submitter?.value || text("status");
      if (!record || !["approved", "rejected", "stale"].includes(status)) return true;
      // Server requires every other field unchanged for review appends.
      void save("review", {
        kind: "knowledge", key: record.key, expectedVersion: record.version,
        payload: { ...record.payload, status, reviewNote: text("reviewNote") },
      }, () => { k.knowledgeKey = record.key; });
      return true;
    }
    if (form.id === "kr100-knowledge-form") {
      event.preventDefault();
      const sourceRefs = text("sourceRefs").split("\n").map((s) => s.trim()).filter(Boolean);
      void save("new-knowledge", {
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
      if (!record) return true;
      const issueRaw = text("issueNumber");
      void save("decision", {
        kind: "radar", expectedVersion: record.version,
        payload: {
          ...record.payload, decision: text("decision"),
          reason: text("reason"),
          issueNumber: issueRaw ? Number(issueRaw) : null,
        },
      }, () => { k.radarKey = record.key; });
      return true;
    }
    if (form.id === "kr100-radar-form") {
      event.preventDefault();
      void save("new-radar", {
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

  return { sync, handleClick, handleSubmit };
}
