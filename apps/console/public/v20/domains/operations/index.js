import { e, formatTime, status } from "../../shared/view.js";
import {
  field,
  form,
  listTable,
  notConnected,
  panel,
  properties,
  sourceContent,
  submit,
  text,
} from "../../shared/workspace.js";

const when = (value) => e(formatTime(value));
const taskLink = (entry, taskHref) =>
  `<a href="${e(taskHref(entry.task.id))}">${text(entry.title)}</a>`;
const settings = (name, value) => [name, text(value)];
const synced = (flag) =>
  flag ? status("已配置 · 未必已连通", "info") : status("未配置", "warning");

export function renderJenkins(s, { taskHref, can, draft }) {
  const source = s.integrations?.jenkins;
  const rows = s.tasks.filter(
    (x) => x.task.payload?.context?.source?.kind === "jenkins",
  );
  return (
    panel(
      "Jenkins 失败构建导入",
      properties([
        ["连接", synced(source?.configured)],
        settings("Job", source?.jobName),
        settings("分支", source?.branch),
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
            taskLink(item, taskHref),
            text(build.buildNumber),
            text(build.commitSha),
            text(item.verification?.status, "未核验"),
          ];
        }),
        "当前项目没有已导入构建",
      ) + notConnected("现有 API 不提供全量构建、阶段日志、排队与节点列表。"),
    )
  );
}

function runner(source) {
  return sourceContent(source, (value) =>
    properties([
      ["就绪状态", text(value.state)],
      ["阻塞原因", text(value.reason, "无已报告阻塞")],
      ...Object.entries(value.agents || {}).map(([id, state]) => [
        id,
        text(state),
      ]),
    ]),
  );
}
function renderReportObservation(view) {
  if (!view) return "";
  const { health, reports } = view;
  const labels = {
    unknown: "尚未确认", online: "近期健康", stale: "健康回执过期", unavailable: "不可用",
    unbound: "旧绑定 · 不轮询", "not-observed": "尚未观察", observed: "已观察",
    unverified: "未核验",
  };
  const runLabels = {
    queued: "排队", claimed: "已领取", unknown: "未知", done: "done",
    nothing: "nothing", cancelled: "cancelled",
  };
  return panel(
    "Autoloop 只读报告观察",
    properties([
      settings("可信观察配置", view.configured ? "已配置" : "未配置"),
      settings("健康", labels[health.status]),
      settings("上游版本", health.commit),
      ["最后健康回执", when(health.lastSuccessAt)],
      ["最近探测 / 回执", when(health.lastAttemptAt) + " / " + when(health.lastResultAt)],
      settings("提示", health.reason),
    ]) +
      listTable(
        ["报告任务", "收件序号", "观察状态", "最近查询", "有效观察", "上游轮次", "诊断回执"],
        reports.map((report) => [
          text(report.taskId), text(report.sourceSeq),
          text(labels[report.status]) + (report.reason ? `<br>${text(report.reason)}` : ""),
          when(report.lastAttemptAt), when(report.lastObservedAt),
          report.runs
            ? text(Object.entries(runLabels).map(([key, label]) => `${label} ${report.runs[key]}`).join(" · "))
            : text(null),
          report.receipt
            ? `<strong>报告回执已核验</strong><br>${text(report.receipt.outdatedCount + "/" + report.receipt.checkedCount + " 份标记过期")}<br>${text("轮次 " + report.receipt.sourceRunId)} · ${when(report.receipt.observedAt)}<br>${text(report.receipt.evidenceSha256)}`
            : text(null),
        ]),
        "当前项目暂无只读报告",
      ),
    "上游轮次状态不代表任务完成；只有已核验的结构化诊断回执才能确认只读报告完成，不代表代码变更、CI 或部署通过。",
  );
}

function recordedUtcMs(value) {
  const ms = typeof value === "string" ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms)) return NaN;
  const iso = new Date(ms).toISOString();
  return value === iso || value === iso.replace(".000Z", "Z") ? ms : NaN;
}

function sampleTime(value) {
  return Number.isFinite(recordedUtcMs(value)) ? when(value) : "未提供";
}

function sampleWorkers(workers) {
  if (!Array.isArray(workers)) return "本次 Worker 资源记录未提供";
  if (!workers.length) return "该次未采到 Worker 资源";
  // Same units and bounds as stored worker-resource observations; zero is a reading, not absence.
  const reading = v => Number.isSafeInteger(v) && v >= 0 && v <= 1e15 ? text(v) : "未提供";
  const visible = workers.slice(0, 50);
  const caption = visible.length === workers.length ? `${visible.length} 条资源观察`
    : `显示前 ${visible.length} 条资源观察，共 ${workers.length} 条`;
  return `<details><summary>${caption}</summary>${listTable(
    ["Worker", "观察时间", "进程 RSS（字节）", "进程累计 CPU（毫秒）"],
    Array.from(visible, w => [
      text(typeof w?.agent === "string" && w.agent.trim() ? w.agent : null),
      sampleTime(w?.at), reading(w?.rssBytes), reading(w?.cpuMs),
    ]),
  )}</details>`;
}

export function renderWorkers(s, r, views = {}) {
  return (
    panel(
      "Hub 执行引擎",
      listTable(
        ["引擎", "提供方", "模型", "状态"],
        s.engines.map((engine) => [
          text(engine.name || engine.id),
          text(engine.provider),
          text(engine.model),
          text(engine.status),
        ]),
        "此项目未登记执行引擎",
      ),
      "状态来自 Hub 真实连接，按引擎聚合，不是逐 Worker 名册。",
    ) +
    renderReportObservation(s.autoloopReportObservation) +
    panel(
      "Autoloop 接单执行器",
      runner(r.runner),
      "来源：同域旧工作台的只读就绪接口。",
    ) +
    panel(
      "Autoloop 执行器名册与心跳",
      views.renderAutoloopAgents?.(r.autoloop),
      "来自 Autoloop 工作台实测快照；在线只表示最近有心跳。",
    ) +
    panel(
      "Autoloop 巡检规则线与通知通道",
      views.renderAutoloopChannels?.(r.autoloop),
      "",
    ) +
    panel(
      "已采集样本",
      sourceContent(r.samples, (data) =>
        listTable(
          ["Hub 采样时间", "Worker 资源观察"],
          data.items.map((row) => [sampleTime(row?.at), sampleWorkers(row?.workers)]),
          "尚无执行器采集样本",
        ),
      ) +
        notConnected(
          "独立 Worker 名册、连接历史和资源槽未有现役完整读取契约。",
        ),
    )
  );
}
export function renderAudit(s, { taskHref, auditQuery = "", autoloop, views = {} } = {}) {
  const q = auditQuery.trim().toLocaleLowerCase();
  const filtered = s.activity.filter(
    (row) =>
      !q ||
      [row.action, row.message, row.actor].some((v) =>
        String(v ?? "")
          .toLocaleLowerCase()
          .includes(q),
      ),
  );
  const filter = `<form class="v-inline" data-local="audit">${field("query", "搜索当前快照", auditQuery)}${submit("筛选")}</form>`;
  return (
    panel(
      "Hub 操作记录",
      filter +
        listTable(
          ["时间", "类型", "操作者", "记录", "任务"],
          filtered
            .slice(0, 100)
            .map((row) => [
              when(row.at),
              text(row.action),
              text(row.actor),
              text(row.message),
              row.taskId
                ? `<a href="${e(taskHref(row.taskId))}">查看任务</a>`
                : text(null),
            ]),
          "当前快照无匹配操作",
        ) +
        `<p class="v-note">显示前 ${Math.min(filtered.length, 100)} 项／当前快照匹配 ${filtered.length} 项。不是跨服务审计全量。</p>`,
    ) +
    panel(
      "Autoloop 执行记录",
      views.renderAutoloopRuns?.(autoloop),
      "来自 Autoloop 工作台的真实执行记录。",
    )
  );
}
export { projectScope, retainDeliveryExpansion } from "./delivery-model.js";
export { renderDelivery } from "./delivery-views.js";
const recordedFailures = new Map([
  ["BASELINE_NOT_REPRODUCED", "基线检查未复现原失败"],
  ["MODEL_NO_CANDIDATE", "未产生候选改动"],
  ["BASE_MOVED", "原基线分支已变化"],
]);

function healingStatus(entry) {
  const state = entry.status?.status;
  if (state !== "failed") return text(state);
  const result = entry.result;
  const hasFields = (value, keys) => value !== null && typeof value === "object" &&
    !Array.isArray(value) && keys.every((key) => Object.hasOwn(value, key));
  const code = hasFields(entry, ["task", "result"]) && hasFields(entry.task, ["id"]) &&
    typeof entry.task.id === "string" && entry.task.id.trim().length > 0 &&
    hasFields(result, ["taskId", "success", "action", "error"]) && result.taskId === entry.task.id &&
    result.success === false && result.action === "failed" && hasFields(result.error, ["code"])
    ? result.error.code : null;
  const reason = recordedFailures.has(code) ? `${recordedFailures.get(code)}（${code}）` : "未提供可识别的原因";
  return `${text(state)}<small>记录原因：${e(reason)}</small>`;
}

function sourceObservationMs(value) {
  if (typeof value !== "string" || (value.length !== 20 && value.length !== 24))
    return NaN;
  return recordedUtcMs(value);
}

function sourceDeliveries({ task, triggerEvent: event }) {
  const payload = task.payload;
  const context = payload?.context;
  const source = context?.source;
  if (task.type !== "ci-failure" || source?.kind !== "jenkins" || context.retryOf !== undefined)
    return "";

  // Only the original import owns a delivery receipt. Retry tasks share the source.
  const present = (value) => typeof value === "string" && value.trim() !== "";
  const digest = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
  if (
    context.retryCount !== 0 || source.result !== "FAILURE" ||
    ![source.sourceId, source.generation, source.jobName, source.buildUrl, source.repo, source.branch].every(present) ||
    !Number.isSafeInteger(source.buildNumber) || source.buildNumber < 1 ||
    source.repo !== payload.repo || source.branch !== payload.branch ||
    source.buildUrl !== context.ciJobUrl || source.commitSha !== context.commitSha ||
    typeof source.commitSha !== "string" || !/^[0-9a-f]{40}$/.test(source.commitSha) ||
    !digest(source.eventId) || !digest(event?.fingerprint) ||
    !Number.isSafeInteger(event.count) || event.count < 1 ||
    event.firstSeenAt !== source.observedAt ||
    !(sourceObservationMs(event.lastSeenAt) >= sourceObservationMs(event.firstSeenAt))
  ) return "<small>来源投递记录未提供</small>";

  return `<details><summary>本来源已记录${event.count}次投递（含首次）</summary><small>首次观测：${when(event.firstSeenAt)} · 最近观测：${when(event.lastSeenAt)}</small></details>`;
}

export function renderHealing(s, { taskHref, autoloop, views = {} } = {}) {
  const rows = s.tasks;
  return (
    panel(
      "已登记的修复任务",
      listTable(
        ["任务", "类型", "当前状态", "外部结果"],
        rows
          .slice(0, 100)
          .map((x) => [
            taskLink(x, taskHref) + sourceDeliveries(x),
            text(x.task.type),
            healingStatus(x),
            text(x.reconciliation?.status, "无核对记录"),
          ]),
        "当前项目没有修复任务",
      ),
    ) +
    panel(
      "Autoloop 待处理事项",
      views.renderAutoloopCards?.(autoloop),
      "人工决策项；不等于 Hub 审批，也不代表已恢复。",
    ) +
    notConnected(
      "故障指纹、故障合并、恢复历史及独立复诊没有对应的现役读取接口。任务完成不等于已恢复。",
    )
  );
}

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
function renderPathChange(change, can) {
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
