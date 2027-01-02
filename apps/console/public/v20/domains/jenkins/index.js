import { e, empty, formatDuration, formatTime, status } from "../../shared/view.js";
import { field, form, listTable, panel, properties, sourceContent, submit, text } from "../../shared/workspace.js";

const readState = {
  "no-data": "暂无构建", unconfigured: "尚未配置 Jenkins 来源",
  forbidden: "无权读取 Jenkins 构建", "upstream-error": "Jenkins 上游读取失败",
};
const stageState = {
  "not-collected": "尚未采集阶段", "no-data": "没有阶段记录", unconfigured: "阶段来源未配置",
  forbidden: "无权读取阶段", "upstream-error": "阶段读取失败",
};
const results = { SUCCESS: "成功", FAILURE: "失败", ABORTED: "已终止", UNSTABLE: "不稳定", NOT_BUILT: "未构建" };

function stages(row) {
  if (!["ready", "partial"].includes(row.stagesState))
    return empty(stageState[row.stagesState] || "阶段状态未确认");
  const partial = row.stagesState === "partial" ? '<p class="v-note">阶段仅部分采集。</p>' : "";
  return partial + listTable(["阶段", "状态", "耗时"], row.stages.map((s) => [
    text(s.name), text(s.status), text(formatDuration(s.durationMs)),
  ]), "没有阶段记录");
}

function build(row) {
  const date = new Date(row.timestampMs);
  const time = Number.isFinite(date.getTime()) ? formatTime(date.toISOString()) : "未提供";
  const result = row.building ? "构建中" : results[row.result] ?? row.result ?? "未提供结果";
  return `<details class="v-disclosure"><summary><strong>#${text(row.number)}</strong> · ${text(result)} · 构建时间 ${e(time)}</summary>${stages(row)}</details>`;
}

function renderJenkinsBuilds(snapshot, resource) {
  const j = snapshot.integrations?.jenkins;
  // The composition layer validates the fixed source before requesting this feed.
  // Recheck its identity against the current snapshot before displaying any rows.
  const binding = j?.configured && snapshot.project?.id && j.jobName && j.sourceFingerprint
    && [snapshot.project.id, j.jobName, j.sourceFingerprint];
  const body = !binding || resource?.state === "unbound" ? empty(snapshot.integrations?.jenkins?.configured
    ? "当前项目的 Jenkins 来源尚未核对" : "尚未配置 Jenkins 来源") : sourceContent(resource, (feed) => {
    if (feed.projectId !== binding[0] || feed.jobName !== binding[1] || feed.sourceFingerprint !== binding[2])
      return empty("Jenkins 来源已变化，请刷新后核对");
    if (!["ready", "partial"].includes(feed.state)) return empty(readState[feed.state] || "构建状态未确认");
    const head = `<p class="v-current">Job：${text(feed.jobName)} · 读取时间 ${e(formatTime(feed.observedAt))}</p>`;
    const partial = feed.state === "partial" ? '<p class="v-note">仅取得部分构建或阶段信息。</p>' : "";
    return head + partial + (feed.items.length ? feed.items.map(build).join("") : empty("暂无构建"));
  });
  return panel("最近构建", body, "当前项目配置的 Job · 只读",
    '<a href="../#jenkins">完整 Jenkins 视图</a>');
}

export function renderJenkins(s, { taskHref, can, draft, jenkinsBuilds }) {
  const source = s.integrations?.jenkins;
  const rows = s.tasks.filter(
    (x) => x.task.payload?.context?.source?.kind === "jenkins",
  );
  return (
    renderJenkinsBuilds(s, jenkinsBuilds) + panel(
      "Jenkins 失败构建导入",
      properties([
        ["连接", source?.configured ? status("已配置 · 未必已连通", "info") : status("未配置", "warning")],
        ["Job", text(source?.jobName)],
        ["分支", text(source?.branch)],
      ]) +
        (can("jenkinsImport") && source?.configured && source.sourceId
          ? form(
              "jenkinsImport",
              `<input type="hidden" name="sourceId" value="${e(source.sourceId)}">` +
                field("buildNumber", "失败构建号", draft.buildNumber, {
                  required: true,
                  max: 12,
                }) +
                submit("导入失败构建"),
            )
          : `<p class="v-note">${e(source?.message || "当前项目尚未启用 Jenkins 导入。")}</p>`),
      "只导入已结束的失败构建，不触发 Jenkins job。",
    ) +
    panel(
      "已导入的任务",
      listTable(
        ["任务", "构建号", "失败提交", "核验"],
        rows.map((item) => {
          const build = item.task.payload.context.source;
          return [
            `<a href="${e(taskHref(item.task.id))}">${text(item.title)}</a>`,
            text(build.buildNumber),
            text(build.commitSha),
            text(item.verification?.status, "未核验"),
          ];
        }),
        "当前项目没有已导入构建",
      ),
    )
  );
}
export { loadJenkins, loadJenkinsDetail, loadJenkinsConsole, importJenkins, triggerJenkins } from "./controller.js";
export {
  renderJenkinsPage,
  renderJenkinsInspector,
  renderJenkinsConfirm,
} from "./views.js";
export { jenkinsPageModel, classifyJenkinsJob } from "./model.js";
