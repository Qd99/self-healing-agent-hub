import { workerReading } from "./reading.js";
import { e, formatTime } from "../../shared/view.js";
import { panel, properties, listTable, sourceContent, notConnected, text } from "../../shared/workspace.js";
import { runner } from "../../shared/runner-view.js";
import { recordedUtcMs } from "../../shared/recorded-utc.js";
const when = (value) => e(formatTime(value));
const settings = (name, value) => [name, text(value)];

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

function sampleTime(value) {
  return Number.isFinite(recordedUtcMs(value)) ? when(value) : "未提供";
}

function sampleWorkers(workers, sampledAt) {
  if (!Array.isArray(workers)) return "本次 Worker 资源记录未提供";
  if (!workers.length) return "该次未采到 Worker 资源";
  // Same units and bounds as stored worker-resource observations; zero is a reading, not absence.
  const visible = workers.slice(0, 50);
  const caption = visible.length === workers.length ? `${visible.length} 条资源观察`
    : `显示前 ${visible.length} 条资源观察，共 ${workers.length} 条`;
  return `<details><summary>${caption}</summary>${listTable(
    ["Worker", "观察时间", "进程 RSS（字节）", "进程累计 CPU（毫秒）"],
    Array.from(visible, w => {
      const item = workerReading(w, sampledAt);
      const missing = item.valid ? "未提供" : "未核验（观测与采样时刻不符）";
      return [text(item.agent?.trim() ? item.agent : null), sampleTime(w?.at),
        text(item.rss, missing), text(item.cpu, missing)];
    }),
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
          data.items.map((row) => [sampleTime(row?.at), sampleWorkers(row?.workers, recordedUtcMs(row?.at))]),
          data.total > 0 ? "本页未返回采集样本" : "尚无执行器采集样本",
        ),
      ) +
        notConnected(
          "独立 Worker 名册、连接历史和资源槽未有现役完整读取契约。",
        ),
    )
  );
}
