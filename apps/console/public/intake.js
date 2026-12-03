import { escapeHtml as e } from "./model.js";
import { uiButton } from "./ui.js";
import { workbenchScope } from "./workbench-model.js";
import { repoLink, time as formatDate } from "./workbench-view-kit.js";

const runLabels = Object.freeze({
  queued: "待领取",
  retrying: "待重试",
  claimed: "已领取",
  unknown: "轮次状态未知",
  stopping: "停止中",
  done: "本轮结束",
  nothing: "本轮无需处理",
  cancelled: "本轮已终止",
});
function scopeOf(state) {
  const project = state.snapshot?.project;
  if (
    state.mode !== "live" ||
    !project ||
    state.authRequired ||
    state.authPending ||
    state.pendingAction === "session-logout"
  )
    return null;
  const w = state.workbench;
  let issueNumber, version;
  if (state.view === "requirements") {
    const item = w?.detail?.item;
    if (
      w?.scope !== workbenchScope(state) ||
      w.tab !== "github-issues" ||
      w.requirementSection !== "intake" ||
      w.githubReadError ||
      !Number.isSafeInteger(item?.number) ||
      item.number < 1 ||
      String(item.number) !== String(w.selected)
    )
      return null;
    issueNumber = item.number;
    version = item.contractHash;
  } else if (state.view !== "tasks" || !state.taskIntake) return null;
  return {
    project,
    issueNumber,
    version,
    key: JSON.stringify([
      project.id,
      project.repo,
      state.view,
      issueNumber,
      version,
    ]),
  };
}

export function createIntakeController({ state, api, render }) {
  let request;
  function reset() {
    request?.abort();
    request = undefined;
    state.intake = null;
  }
  async function sync({ refresh = false, next = false } = {}) {
    const scope = scopeOf(state);
    if (state.intake?.key !== scope?.key || !scope) reset();
    if (!scope) return;
    const previous = state.intake;
    if (previous?.phase === "loading" || (previous && !next && !refresh))
      return;
    const cursor = next ? previous?.value?.nextCursor : undefined;
    if (next && !cursor) return;
    const controller = new AbortController();
    request = controller;
    const current = () =>
      request === controller &&
      !controller.signal.aborted &&
      scope.key === scopeOf(state)?.key;
    state.intake = { key: scope.key, phase: "loading" };
    render();
    try {
      const value = await api.readIntake(
        {
          ...(scope.issueNumber === undefined
            ? {}
            : { issueNumber: scope.issueNumber }),
          ...(cursor ? { cursor } : {}),
        },
        { signal: controller.signal },
      );
      if (!current()) return;
      if (
        value.project !== scope.project.id ||
        (scope.issueNumber !== undefined &&
          value.items.some((item) => item.issueNumber !== scope.issueNumber)) ||
        (cursor && value.instance !== previous.value.instance)
      )
        throw new Error("接单数据来源已变更。");
      state.intake = { key: scope.key, phase: "ready", value };
    } catch (error) {
      if (!current()) return;
      state.intake = {
        key: scope.key,
        phase:
          error.status === 422
            ? "unconfigured"
            : error.status === 401 || error.status === 403
              ? "denied"
              : "unavailable",
      };
    } finally {
      if (current()) {
        request = undefined;
        render();
      }
    }
  }
  function handleClick(button) {
    if (!button || button.disabled) return false;
    if (
      button.dataset.action === "intake-task-section" &&
      state.view === "tasks"
    ) {
      state.taskIntake = button.dataset.value === "intake";
      render();
      void sync();
      return true;
    }
    if (
      button.dataset.action === "intake-refresh" ||
      button.dataset.action === "intake-next"
    ) {
      void sync(
        button.dataset.action === "intake-next"
          ? { next: true }
          : { refresh: true },
      );
      return true;
    }
    return false;
  }
  return { sync, reset, handleClick };
}

export function renderIntakeTaskTabs(state) {
  return `<div class="ui-tabs" role="group" aria-label="任务数据来源">${[
    ["tasks", "自愈任务"],
    ["intake", "接单"],
  ]
    .map(([value, label]) => {
      const active = Boolean(state.taskIntake) === (value === "intake");
      return `<button class="ui-tab${active ? " is-active" : ""}" type="button" data-action="intake-task-section" data-value="${value}" aria-pressed="${active}">${label}</button>`;
    })
    .join("")}</div>`;
}

function renderFact(fact, currentVersion) {
  const at = e(formatDate(fact.at));
  if (fact.kind === "historicalAnswer")
    return `<li>历史答复 · 需求版本未核验 · 事件 #${e(fact.id)} · ${at}</li>`;
  if (fact.kind === "historicalReview") {
    const reviewStatus =
      fact.state === "open-delivered"
        ? "待飞书答复"
        : fact.state === "open-unconfirmed"
          ? "未确认飞书送达"
          : "已记录评审卡";
    return `<li>历史评审 · ${reviewStatus} · <code>${e(fact.reviewSha.slice(0, 12))}</code> · ${at}</li>`;
  }
  const version = currentVersion
    ? fact.version === currentVersion
      ? "当前版本"
      : "历史版本"
    : "已记录版本";
  const label =
    fact.kind === "event"
      ? `事件 #${e(fact.id)} · 已收件`
      : `轮次 #${e(fact.id)} · ${e(runLabels[fact.state] || "状态未知")}`;
  return `<li>${label} · ${version} <code>${e(fact.version.slice(0, 12))}</code> · ${at}</li>`;
}

export function renderIntake(state) {
  const scope = scopeOf(state);
  const result = scope && state.intake?.key === scope.key ? state.intake : null;
  const refresh = uiButton({ label: "刷新", action: "intake-refresh" });
  let body;
  if (state.mode !== "live") body = "演示模式不读取实际接单数据。";
  else if (!scope) body = "尚未取得当前项目或所选需求，无法读取接单数据。";
  else if (!result || result.phase === "loading") body = "正在读取接单回执…";
  else if (result.phase === "unconfigured")
    body = `项目接单来源未配置。 ${refresh}`;
  else if (result.phase === "denied")
    body = `请使用获准的网页会话读取接单。 ${refresh}`;
  else if (result.phase !== "ready")
    body = `数据源不可用，无法确认接单情况。 ${refresh}`;
  else {
    const page = result.value;
    const version =
      scope.issueNumber && scope.version === page.currentVersion
        ? page.currentVersion
        : null;
    const items = page.items
      .map((item) => {
        if (item.kind === "ciBuildObservation")
          return `<li><strong>Jenkins ${e(item.jobName)} #${e(item.buildNumber)}</strong> · 告警事件 #${e(item.id)} · 同构建告警佐证 · 未绑定自愈任务 · ${e(formatDate(item.at))}</li>`;
        const { issueNumber, facts } = item;
        const link = repoLink(
          scope.project.repo,
          `Issue #${issueNumber}`,
          `/issues/${issueNumber}`,
        );
        return `<li><strong>${link || `Issue #${e(issueNumber)}`}</strong><ul>${facts.map((fact) => renderFact(fact, version)).join("")}</ul></li>`;
      })
      .join("");
    body = `<p>覆盖有限 · ${e(formatDate(page.observedAt))}${page.truncated ? " · 仅展示已读窗口" : ""}</p>${scope.issueNumber && !version ? "<p>当前需求版本未对齐，请刷新需求后再核对。</p>" : ""}${items ? `<ul>${items}</ul>` : "<p>本页无可核验记录，不代表未接单。</p>"}${refresh}${page.nextCursor ? uiButton({ label: "下一页", action: "intake-next" }) : ""}`;
  }
  return `<section class="ui-card wb-panel" aria-label="接单进度"><h3>接单进度</h3><div role="region" aria-label="只读接单回执">${body}</div></section>`;
}
