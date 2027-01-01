import { validateExisting } from "./v20/api/contract.generated.js";
import {
  renderAutoloopAgents, renderAutoloopCards, renderAutoloopChannels,
  renderAutoloopOverview, renderAutoloopRuns, renderAutoloopTrace,
} from "./v20/domains/autoloop/index.js";
import { e, empty, formatTime } from "./v20/shared/view.js";
import { panel } from "./v20/shared/workspace.js";
import { createWorkspaceContext } from "./workspace97-controller.js";
import { currentWorkspace, liveWorkspace } from "./workspace97-model.js";

const initial = () => ({ state: "idle", value: null, error: null });

export function createAutoloopWorkspace(options) {
  const { state, api, render } = options;
  const { reset, get, isCurrent, handleError, watch } =
    createWorkspaceContext(options, "autoloopWorkspace", initial);
  let request = 0;

  async function sync(manual = false) {
    const source = get();
    if (state.view !== "autoloop" || !isCurrent(source) ||
        (!manual && ["loading", "ready"].includes(source.state))) return;
    const sequence = ++request;
    const current = () => isCurrent(source) && sequence === request;
    source.state = "loading";
    source.value = source.error = null;
    render();
    try {
      const value = await watch(source, api.callExisting("autoloopRead", { query: {} }));
      if (!current()) return;
      source.value = validateExisting("autoloopRead", value);
      source.state = "ready";
    } catch (error) {
      handleError(source, error, () => {
        if (!current()) return;
        source.value = null;
        source.error = error;
        source.state = error.code === "WORKBENCH_UNCONFIGURED" ? "unconfigured"
          : error.status === 403 ? "forbidden" : error.status === 404 ? "missing" : "error";
      });
    }
    if (current()) render();
  }

  return { sync, reset };
}

export function renderAutoloopWorkspace(state) {
  if (state.view !== "autoloop") return "";
  const source = currentWorkspace(state, "autoloopWorkspace") || initial();
  const content = !liveWorkspace(state)
    ? empty("请先连接管理会话", "Autoloop 只读数据仅在当前登录会话内显示，演示模式不读取。")
    : source.state === "idle" ? empty("尚未读取", "使用页面刷新读取 Autoloop 工作台。")
    : source.state !== "ready" ? renderAutoloopRuns(source)
    : renderAutoloopOverview(source) +
      panel("运行记录", renderAutoloopRuns(source)) +
      panel("人工决策卡片", renderAutoloopCards(source)) +
      panel("执行器心跳", renderAutoloopAgents(source)) +
      renderAutoloopChannels(source) +
      panel("执行事件", renderAutoloopTrace(source));
  const error = liveWorkspace(state) && source.error
    ? `<p class="v-error" role="alert">${e(source.error.code || "读取失败")} · ${e(source.error.message)}</p>` : "";
  const observed = liveWorkspace(state) && source.state === "ready"
    ? `<p class="v-note">快照时间 ${e(formatTime(source.value.observedAt))} · 序号 ${e(source.value.seq)}${source.value.hasMore ? " · 列表已截断，还有更多记录" : ""}</p>` : "";
  return `<section class="autoloop-workspace" aria-labelledby="autoloop-workspace-title">
    <header><h2 id="autoloop-workspace-title">Autoloop 工作台</h2>
      <p class="v-note">只读 · 运行记录、人工决策卡片、执行器心跳与通知通道。使用页面刷新重新读取。</p>${observed}</header>
    ${error}${content}</section>`;
}
