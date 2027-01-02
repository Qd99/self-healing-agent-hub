import { runner } from "../../shared/runner-view.js";
import { e, formatTime, status } from "../../shared/view.js";
import {
  field,
  form,
  listTable,
  panel,
  properties,
  sourceContent,
  submit,
  text,
} from "../../shared/workspace.js";

const when = (value) => e(formatTime(value));
const settings = (name, value) => [name, text(value)];
const synced = (flag) =>
  flag ? status("已配置 · 未必已连通", "info") : status("未配置", "warning");

function monitorFields(m, draft) {
  const get = (key, value) => draft[key] ?? value;
  return (
    field("baseUrl", "Grafana 根地址", get("baseUrl", m?.grafana?.baseUrl), {
      required: true,
      type: "url",
      max: 500,
    }) +
    field(
      "dashboardUid",
      "Dashboard UID",
      get("dashboardUid", m?.grafana?.dashboardUid),
      { required: true },
    ) +
    field(
      "dashboardSlug",
      "Dashboard Slug",
      get("dashboardSlug", m?.grafana?.dashboardSlug),
    ) +
    field("orgId", "组织 ID（可选）", get("orgId", m?.grafana?.orgId), {
      type: "number",
    }) +
    field(
      "namespaceVariable",
      "命名空间变量",
      get("namespaceVariable", m?.grafana?.namespaceVariable || "namespace"),
      { required: true },
    ) +
    field(
      "datasourceVariable",
      "数据源变量",
      get("datasourceVariable", m?.grafana?.datasourceVariable || "datasource"),
      { required: true },
    ) +
    field(
      "datasourceUid",
      "Prometheus 数据源 UID",
      get("datasourceUid", m?.datasource?.uid),
      { required: true },
    ) +
    field(
      "datasourceName",
      "Prometheus 数据源名称",
      get("datasourceName", m?.datasource?.name),
      { required: true },
    ) +
    field(
      "namespaces",
      "允许的命名空间（逗号分隔）",
      get("namespaces", m?.namespaces?.join(", ")),
      { required: true, max: 1000 },
    )
  );
}
export function renderPathChange(change, can) {
  if (!change) return "";
  const { changeId, previousPaths, protectedPaths } = change;
  const difference = (paths, other) =>
    paths.filter((path) => !other.includes(path))
      .map((path) => `<code>${e(path)}</code>`).join("<br>") || "无";
  return panel(
    "待审批的保护清单",
    properties([
      ["新增规则", difference(protectedPaths, previousPaths)],
      ["移除规则", difference(previousPaths, protectedPaths)],
    ]) +
      (can("protectedPathsApprove")
        ? form("protectedPathsApprove",
            `<input type="hidden" name="changeId" value="${e(changeId)}">` +
            submit("批准保护清单变更"))
        : ""),
    "仅更改项目追加的规则。审批前继续沿用当前清单，内置保护始终生效。",
  );
}

export function renderSettings(s, r, { can, draft, monitoringCheck }) {
  const m = s.monitoring;
  const monitoring = panel(
    "监控连接",
    properties([
      ["配置", synced(m?.configured)],
      settings("地址", m?.grafana?.baseUrl),
      settings("数据源", m?.datasource?.uid),
    ]) +
      (can("monitoringUpdate")
        ? `<details${draft.baseUrl !== undefined ? " open" : ""}><summary>编辑监控配置</summary>${form("monitoringUpdate", `<input type="hidden" name="configRevision" value="${e(draft.configRevision ?? s.configRevisions?.monitoring ?? "")}">` + monitorFields(m, draft) + submit("保存监控配置"))}${draft.baseUrl !== undefined ? '<button type="button" class="v-button" data-action="discard-monitor-draft">放弃草稿并读取当前配置</button>' : ""}</details>`
        : "") +
      (can("monitoringCheck")
        ? form("monitoringCheck", submit("检查已保存的连接"))
        : "") +
      (monitoringCheck
        ? `<p class="v-note">${text(monitoringCheck.status)} · ${text(monitoringCheck.message)} · ${when(monitoringCheck.checkedAt)}</p>`
        : ""),
    "只读连接检查区分已配置与已连通；凭据由服务端管理。",
  );
  const rules = panel(
    "规则与安全",
    listTable(
      ["规则", "状态", "操作"],
      (s.rules ?? []).map((rule) => [
        text(rule.name || rule.id),
        rule.enabled === true ? status("启用", "success") : status("停用"),
        can("ruleUpdate") && typeof rule.enabled === "boolean"
          ? form(
              "ruleUpdate",
              `<input type="hidden" name="enabled" value="${!rule.enabled}"><input type="hidden" name="configRevision" value="${e(s.configRevisions?.rules ?? "")}">` +
                submit(rule.enabled ? "停用" : "启用"),
              rule.id,
            )
          : text(null, "只读"),
      ]),
      "暂无路由规则",
    ) +
      properties([
        ["最大修复文件数", text(s.safety?.maxFilesPerFix)],
        ["必需检查", text(s.safety?.requiredChecks?.join("，"))],
        ["保护路径", text(s.safety?.protectedPaths?.join("，"))],
      ]),
  );
  return (
    panel(
      "现有服务入口",
      `<div class="v-actions"><a class="v-button" href="/models">模型配置</a><a class="v-button" href="/console">Autoloop 工作台</a><a class="v-button" href="/settings/feishu">旧版飞书授权</a></div><p class="v-note">保留独立服务和原鉴权；V20 不转发模型或飞书管理凭据。</p>`,
    ) +
    panel(
      "飞书与 Autoloop",
      sourceContent(r.feishu, (value) =>
        properties([
          [
            "通道",
            value.online
              ? status("在线", "success")
              : status("未在线", "warning"),
          ],
          ["机器人身份", text(value.bot)],
          ["用户身份", text(value.user)],
        ]),
      ) + runner(r.runner),
    ) +
    monitoring +
    rules +
    renderPathChange(s.protectedPathChange, can)
  );
}
