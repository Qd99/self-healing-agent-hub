import { escapeHtml as e } from "./model.js";
import { projectTasks } from "./task-model.js";
import { currentWorkspace, liveWorkspace } from "./workspace97-model.js";
import { isGithubWorkspaceRepo } from "./v20/api/contract.generated.js";

export const validIssueNumber = n => Number.isSafeInteger(n) && n > 0;
export const matchesIssueSource = (data, repo) => isGithubWorkspaceRepo(repo) &&
  (!data.sync || data.sync.sourceInstanceId === "github:" + repo);

const dueDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" });
const names = values => Array.isArray(values)
  ? values.filter(value => typeof value === "string" && value.trim()).join("、") : "";

function fields(number, item, message) {
  const due = item?.milestoneDueAt;
  const end = typeof due === "string" && Number.isFinite(Date.parse(due))
    ? dueDate.format(new Date(due)) : "";
  const empty = message ? "—" : "未设置";
  return `${number ? `<strong>Issue #${number} ${message || ""}</strong>` : ""}
    <span>负责人 <b>${e(names(item?.assignees)) || empty}</b></span>
    <span>标签 <b>${e(names(item?.labels)) || empty}</b></span>
    <span>计划开始 <b>未设置</b></span>
    <span title="GitHub 里程碑截止日期（北京时间）">计划截止 <b>${end || empty}</b></span>`;
}

export function taskIssuePlan(state, entry) {
  const number = entry.task.payload?.context?.issueNumber;
  const project = state.snapshot.project;
  if (!validIssueNumber(number) || !liveWorkspace(state) || !isGithubWorkspaceRepo(project.repo) ||
      !projectTasks({ project, tasks: [entry] }).length)
    return `<div class="tp-plan">${fields()}</div>`;
  const cached = currentWorkspace(state, "workspace97")?.issues?.get(number);
  return `<div class="tp-plan" data-task-issue="${number}">${cached || fields(number, null, "读取中")}</div>`;
}

// Only mounted rows participate. Updating just the plan preserves focus and scroll while reads complete.
export function createTaskIssueReader({ state, api }, { get, isCurrent, handleError }) {
  const requests = new Map();
  const visible = new Map();
  let owner;

  async function load(ws, number, signal) {
    const current = () => !signal.aborted && state.view === "tasks" && isCurrent(ws);
    let html;
    try {
      const detail = await api.readWorkbench("github-issue", { number, page: 1 }, { signal });
      if (!current()) return;
      if (detail.item.number !== number || !matchesIssueSource(detail, state.snapshot.project.repo))
        throw new Error("Issue 与当前任务不匹配");
      html = fields(number, detail.item);
    } catch (error) {
      if (!current()) return;
      if (error.status === 401) return handleError(ws, error);
      html = fields(number, null, "读取失败，请刷新");
    }
    requests.delete(number);
    ws.issues.set(number, html);
    // Keep two maximum-size pages, never evicting an issue still on screen.
    if (ws.issues.size > 100)
      ws.issues.delete([...ws.issues.keys()].find(key => !visible.has(key)));
    for (const node of visible.get(number)) node.innerHTML = html;
    pump();
  }

  function pump() {
    for (const number of visible.keys()) {
      if (requests.size >= 4) break;
      if (requests.has(number) || owner.issues.has(number)) continue;
      const controller = new AbortController();
      requests.set(number, controller);
      void load(owner, number, controller.signal);
    }
  }

  return function syncIssues(root, refresh = false) {
    const ws = state.view === "tasks" && liveWorkspace(state) ? get() : null;
    visible.clear();
    if (ws) {
      ws.issues ??= new Map();
      if (refresh) ws.issues.clear();
      for (const node of root.querySelectorAll(".tp-plan[data-task-issue]")) {
        const number = Number(node.dataset.taskIssue);
        if (!validIssueNumber(number)) continue;
        if (!visible.has(number)) visible.set(number, []);
        visible.get(number).push(node);
        if (refresh) node.innerHTML = fields(number, null, "读取中");
      }
    }
    for (const [number, controller] of requests) {
      if (ws !== owner || refresh || !visible.has(number)) {
        controller.abort();
        requests.delete(number);
      }
    }
    owner = ws;
    pump();
  };
}
