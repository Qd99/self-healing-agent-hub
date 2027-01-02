import { e } from "../../shared/view.js";
import { can, readonlyReason } from "../../shared/can.js";
import {
  buildStatusLabel,
  classifyJenkinsJob,
  formatBuildDuration,
  formatShanghaiTime,
  jenkinsPageModel,
  stageWaterfall,
} from "./model.js";

function riskBadge(jobName) {
  const risk = classifyJenkinsJob(jobName);
  return `<span class="jk-risk is-${e(risk.tone)}">${e(risk.label)}</span>`;
}

function emptyBlock(title, detail, retry = false) {
  return `<div class="muse-empty"><strong>${e(title)}</strong><p>${e(detail)}</p>${
    retry ? `<button class="muse-btn" data-action="refresh">重试</button>` : ""
  }</div>`;
}

function jobBar(model, ui) {
  const chips = [
    `<button class="p3-chip ${model.selectedJob === "all" ? "sel" : ""}" data-action="jenkins-job" data-job="all">全部流水线</button>`,
    ...model.jobs.map(
      (job) =>
        `<button class="p3-chip ${model.selectedJob === job.jobName ? "sel" : ""}" data-action="jenkins-job" data-job="${e(job.jobName)}">${e(job.jobName)} ${riskBadge(job.jobName)}</button>`,
    ),
  ];
  return `<div class="jk-jobs" role="tablist" aria-label="流水线切换">${chips.join("")}</div>
    <div class="p3-toolbar">
      <div class="p3-pills">
        ${["all", "success", "running", "failed"]
          .map((key) => {
            const labels = { all: "全部", success: "成功", running: "运行中", failed: "失败" };
            return `<button class="p3-chip ${ (ui.status || "all") === key ? "sel" : ""}" data-action="jenkins-status" data-status="${key}">${labels[key]}</button>`;
          })
          .join("")}
      </div>
      <label class="jk-search">搜索<input id="v20-jenkins-query" value="${e(ui.query || "")}" placeholder="作业、构建号、分支"></label>
    </div>`;
}

function importedTask(snapshot, jobName, buildNumber) {
  return (snapshot?.tasks ?? []).find((item) => {
    const source = item.task?.payload?.context?.source;
    return source?.kind === "jenkins" && source.buildNumber === buildNumber && (!jobName || source.jobName === jobName);
  });
}

function buildActions(snapshot, row, writable) {
  const imported = importedTask(snapshot, row.jobName, row.number);
  const failed = row.result === "FAILURE" && !row.building;
  return `<div class="p3-acts">
    <button class="muse-btn" data-action="jenkins-select" data-job="${e(row.jobName)}" data-number="${e(row.number)}" data-ts="${e(row.timestampMs)}">查看</button>
    <button class="muse-btn" data-action="jenkins-logs" data-job="${e(row.jobName)}" data-number="${e(row.number)}" data-ts="${e(row.timestampMs)}">日志</button>
    ${
      failed
        ? imported
          ? `<a class="muse-btn" href="#tasks">已建单 · 查看任务</a>`
          : `<button class="muse-btn" data-action="jenkins-import-build" data-job="${e(row.jobName)}" data-number="${e(row.number)}" ${writable ? "" : "disabled"}>导入自愈任务</button>`
        : ""
    }
    <button class="muse-btn" data-action="jenkins-trigger-ask" data-job="${e(row.jobName)}" data-number="${e(row.number)}" ${writable ? "" : "disabled"}>重跑</button>
  </div>`;
}

function buildTable(snapshot, model, writable) {
  if (!model.builds.length)
    return emptyBlock("已接入但当前作业 0 构建", "当前筛选范围内没有构建记录。");
  const rows = model.builds
    .map(
      (row) => `<tr>
        <td>${e(row.jobName)} ${riskBadge(row.jobName)}</td>
        <td>#${e(row.number)}</td>
        <td>${e(formatShanghaiTime(row.timestampMs))}</td>
        <td>${e(row.branch || row.trigger || "未提供")}</td>
        <td>${e(formatBuildDuration(row.durationMs))}</td>
        <td>${e(buildStatusLabel(row))}</td>
        <td>${buildActions(snapshot, row, writable)}</td>
      </tr>`,
    )
    .join("");
  const cards = model.builds
    .map(
      (row) => `<article class="p3-card">
        <strong>${e(row.jobName)} ${riskBadge(row.jobName)}</strong>
        <p>#${e(row.number)} · ${e(buildStatusLabel(row))} · ${e(formatShanghaiTime(row.timestampMs))}</p>
        <p>${e(row.branch || row.trigger || "分支/触发来源未提供")} · ${e(formatBuildDuration(row.durationMs))}</p>
        ${buildActions(snapshot, row, writable)}
      </article>`,
    )
    .join("");
  return `<div class="p3-table-wrap"><table class="p3-table"><thead><tr><th>流水线</th><th>构建</th><th>时间</th><th>分支/来源</th><th>耗时</th><th>状态</th><th>操作</th></tr></thead><tbody>${rows}</tbody></table></div><div class="p3-cards">${cards}</div>`;
}

function failureGroups(snapshot, model, writable) {
  if (!model.groups.length)
    return emptyBlock("当前没有失败构建", "失败分组只统计真实失败构建，当前范围为零。");
  return model.groups
    .map(
      (group) => `<article class="p3-card">
        <header><b>${e(group.jobName)}</b> ${riskBadge(group.jobName)}</header>
        <ul>${group.items
          .map((row) => {
            const imported = importedTask(snapshot, row.jobName, row.number);
            return `<li>#${e(row.number)} · ${e(formatShanghaiTime(row.timestampMs))}
              ${
                imported
                  ? `<a href="#tasks">已建单</a>`
                  : `<button class="muse-btn" data-action="jenkins-import-build" data-job="${e(row.jobName)}" data-number="${e(row.number)}" ${writable ? "" : "disabled"}>导入自愈任务</button>`
              }</li>`;
          })
          .join("")}</ul>
      </article>`,
    )
    .join("");
}

export function renderJenkinsInspector(snapshot, resources, ui = {}) {
  const selected = ui.selected;
  if (!selected)
    return `<p class="v-muted">选择构建或阶段后，在此查看详情、历史、变更与文件。</p>`;
  const feed = resources.feeds?.[selected.jobName]?.value;
  const build = (feed?.items ?? []).find(
    (item) => item.number === selected.number && item.timestampMs === selected.timestampMs,
  );
  if (!build)
    return `<p class="v-muted">所选构建已不在当前窗口，请重新选择。</p>`;
  const stages = build.stages ?? [];
  const collected = ["ready", "partial"].includes(build.stagesState);
  const bars = collected
    ? stageWaterfall(stages)
        .map(
          (stage) => `<button class="p3-span jk-stage ${ui.stageId === stage.id ? "sel" : ""}" data-action="jenkins-stage" data-job="${e(selected.jobName)}" data-number="${e(selected.number)}" data-ts="${e(selected.timestampMs)}" data-stage="${e(stage.id)}"><span>${e(stage.name)}</span><div class="p3-track"><i class="p3-bar" style="left:${stage.left}%;width:${stage.width}%"></i></div><small>${e(formatBuildDuration(stage.durationMs))}</small></button>`,
        )
        .join("")
    : "";
  const writable = can(snapshot, "importCi");
  const imported = importedTask(snapshot, selected.jobName, selected.number);
  return `<section class="jk-inspector">
    <h2>${e(selected.jobName)} ${riskBadge(selected.jobName)}</h2>
    <p>#${e(build.number)} · ${e(buildStatusLabel(build))} · ${e(formatShanghaiTime(build.timestampMs))}</p>
    <p class="p3-note">分支/来源：${e(build.branch || build.trigger || "未提供")}</p>
    ${
      collected && stages.length
        ? `<div class="p3-waterfall">${bars}</div>`
        : `<div class="muse-empty"><strong>该作业未上报阶段明细</strong><p>Freestyle 或缺少 wfapi 数据时不绘制假阶段。</p></div>`
    }
    <div class="p3-acts">
      <button class="muse-btn" data-action="jenkins-logs" data-job="${e(selected.jobName)}" data-number="${e(selected.number)}" data-ts="${e(selected.timestampMs)}">打开日志</button>
      ${
        build.result === "FAILURE" && !build.building
          ? imported
            ? `<a class="muse-btn" href="#tasks">已建单 · 跳转任务</a>`
            : `<button class="muse-btn" data-action="jenkins-import-build" data-job="${e(selected.jobName)}" data-number="${e(selected.number)}" ${writable ? "" : "disabled"}>导入自愈任务</button>`
          : ""
      }
    </div>
  </section>`;
}

export function renderJenkinsLogDrawer(resources, ui = {}) {
  if (!ui.logOpen) return "";
  const detail = resources.detail;
  const part = ui.part || "logs";
  const selected = ui.selected;
  const feed = selected ? resources.feeds?.[selected.jobName]?.value : null;
  const build = (feed?.items ?? []).find(
    (item) => item.number === selected?.number && item.timestampMs === selected?.timestampMs,
  );
  const stages = build?.stages ?? [];
  let body = `<p class="p3-note">正在读取构建详情…</p>`;
  if (detail?.state === "error" || detail?.state === "forbidden")
    body = `<div class="muse-banner is-error" role="alert">${e(detail.error || "读取失败")}${
      detail.state === "forbidden" ? "。非默认作业需要开启 catalogEvidence 才能读取日志或参数。" : ""
    } <button class="muse-btn" data-action="jenkins-logs-retry">重试</button></div>`;
  else if (detail?.value?.state === "forbidden")
    body = emptyBlock("无权读取该构建详情", "非默认作业因 catalogEvidence 未开启返回 forbidden。");
  else if ((part === "logs" || part === "console") && detail?.value) {
    const value = detail.value;
    const text = value.data?.text || "";
    const truncated = value.data?.truncated || value.state === "partial";
    body = `${truncated ? `<p class="p3-note">日志已截断，截断位置 ${e(value.data?.truncateAt ?? value.data?.bytes ?? 0)} 字节，当前窗口 ${e(value.data?.bytes ?? 0)} 字节。</p>` : ""}
        ${value.pages ? `<p class="p3-note">第 ${e(value.page)} / ${e(value.pages)} 页</p>
          <div class="p3-acts">
            <button class="muse-btn" data-action="jenkins-log-page" data-page="${e((value.page || 1) - 1)}" ${value.page > 1 ? "" : "disabled"}>上一页</button>
            <button class="muse-btn" data-action="jenkins-log-page" data-page="${e((value.page || 1) + 1)}" ${value.page < value.pages ? "" : "disabled"}>下一页</button>
          </div>` : ""}
        ${value.data?.nextStart != null ? `<button class="muse-btn" data-action="jenkins-console-more" data-start="${e(value.data.nextStart)}">继续读取后续日志</button>` : ""}
        ${value.state === "not-collected" && part === "logs" ? `<p class="p3-note">该作业未上报阶段明细，已尝试构建级 consoleText 兜底。</p>` : ""}
        <pre class="p3-log">${e(text)}</pre>
        <button class="muse-btn" data-action="jenkins-log-copy">复制日志</button>`;
    if (!text && value.state === "not-collected")
      body = emptyBlock("该作业未上报阶段明细", "当前构建没有可读取的阶段日志，也没有构建级 consoleText。");
    else if (!text && value.state === "no-data")
      body = emptyBlock("当前没有日志内容", "上游返回了空日志。");
  } else if (detail?.value?.state === "not-collected")
    body = emptyBlock("该作业未上报阶段明细", "当前构建没有可读取的阶段日志。");
  else if (detail?.value) {
    const value = detail.value;
    if (part === "report") {
      const data = value.data;
      body = data
        ? `<p>总计 ${e(data.totalCount)} · 失败 ${e(data.failCount)} · 跳过 ${e(data.skipCount)}</p>`
        : emptyBlock("没有测试报告", "该构建未上报 report。");
    } else if (part === "artifacts") {
      const names = value.data?.names ?? [];
      body = names.length ? `<ul>${names.map((name) => `<li>${e(name)}</li>`).join("")}</ul>` : emptyBlock("没有产物", "该构建未上报 artifacts。");
    } else {
      const items = value.data?.items ?? [];
      body = items.length
        ? `<ul>${items.map((item) => `<li>${e(item.name)} = ${e(String(item.value))}</li>`).join("")}</ul>`
        : emptyBlock("没有可展示参数", "参数未采集或当前作业未开启证据读取。");
    }
  }
  return `<div class="muse-overlay jk-drawer-wrap" data-action="jenkins-logs-close">
    <aside class="jk-drawer" role="dialog" aria-label="构建日志" data-action="jenkins-logs-keep">
      <header><h2>构建详情</h2><button class="muse-btn" data-action="jenkins-logs-close">关闭</button></header>
      <div class="p3-pills">
        ${["logs", "console", "report", "artifacts", "parameters"]
          .map((key) => `<button class="p3-chip ${part === key ? "sel" : ""}" data-action="jenkins-part" data-part="${key}">${{ logs: "阶段日志", console: "构建日志", report: "报告", artifacts: "产物", parameters: "参数" }[key]}</button>`)
          .join("")}
      </div>
      ${
        part === "logs" && stages.length
          ? `<div class="p3-pills">${stages
              .map((stage) => `<button class="p3-chip ${ui.stageId === stage.id ? "sel" : ""}" data-action="jenkins-stage" data-stage="${e(stage.id)}">${e(stage.name)}</button>`)
              .join("")}</div>`
          : ""
      }
      ${body}
    </aside>
  </div>`;
}

export function renderJenkinsConfirm(modal, busy) {
  if (!modal) return "";
  const risk = classifyJenkinsJob(modal.jobName).key === "prod";
  return `<div class="muse-overlay" data-action="jenkins-trigger-cancel">
    <div class="muse-modal jk-confirm ${risk ? "is-prod" : ""}" role="dialog" aria-labelledby="jenkins-confirm-title">
      <h2 id="jenkins-confirm-title">${risk ? "生产高风险二次确认" : "确认触发构建"}</h2>
      <p>作业 <b>${e(modal.jobName)}</b> ${riskBadge(modal.jobName)}</p>
      <p>分支/参数 <b>${e(modal.branch || modal.parametersText || "未指定")}</b></p>
      ${modal.buildNumber ? `<p>重跑构建 <b>#${e(modal.buildNumber)}</b></p>` : ""}
      <p class="p3-note">${risk ? "该作业具有生产发布特征，确认后才会向 Jenkins 发送写请求。取消不会发请求。" : "确认后才会携带 CSRF 与 requestId 提交。取消不会发请求。"}</p>
      <div class="p3-acts">
        <button class="muse-btn" data-action="jenkins-trigger-cancel">取消</button>
        <button class="muse-btn ${risk ? "jk-danger" : "primary"}" data-action="jenkins-trigger-confirm" ${busy ? "disabled" : ""}>确认执行</button>
      </div>
    </div>
  </div>`;
}

export function renderJenkinsPage(snapshot, resources, ui = {}) {
  const model = jenkinsPageModel(snapshot, resources, ui);
  const writable = can(snapshot, "importCi") && model.configured;
  const reason = readonlyReason(snapshot);
  let body;
  if (!model.configured || (resources.jobs?.state === "unconfigured" && resources.builds?.state === "unconfigured"))
    body = emptyBlock("未接入 Jenkins 数据源", "尚未配置 Jenkins 来源。");
  else if (resources.jobs?.state === "error" || resources.jobs?.state === "forbidden" || resources.builds?.state === "error" || resources.builds?.state === "forbidden")
    body = `<div class="muse-banner is-error" role="alert">${e(resources.jobs?.error || resources.builds?.error || "请求失败")} ${
      resources.jobs?.state === "forbidden" || resources.builds?.state === "forbidden" ? "（403）" : ""
    } <button class="muse-btn" data-action="refresh">重试</button></div>`;
  else body = `${jobBar(model, ui)}<section class="p3-panel"><h2>构建列表</h2>${buildTable(snapshot, model, writable)}</section>`;
  const triggerJob = model.selectedJob !== "all" ? model.selectedJob : model.jobs[0]?.jobName;
  return `<section class="p3-page jk-page">
    <header class="p2-head"><div><h1>Jenkins</h1><p class="p3-lede">多流水线观测、失败导入与安全触发。日志与阶段名一律转义。</p></div>
      ${triggerJob ? `<button class="muse-btn primary" data-action="jenkins-trigger-ask" data-job="${e(triggerJob)}" ${writable ? "" : "disabled"}>触发构建</button>` : ""}
    </header>
    ${reason ? `<div class="muse-banner is-warn">${e(reason)}</div>` : ""}
    ${ui.notice ? `<div class="muse-banner ${ui.noticeError ? "is-error" : ""}" role="status">${e(ui.notice)}</div>` : ""}
    <div class="p3-kpis">
      <div class="p3-kpi"><span>流水线数</span><b>${e(model.kpis.pipelines)}</b><small>${e(model.selectedJob === "all" ? "全部流水线" : model.selectedJob)}</small></div>
      <div class="p3-kpi"><span>最近构建</span><b>${e(model.kpis.latest)}</b><small>当前范围</small></div>
      <div class="p3-kpi"><span>运行中</span><b>${e(model.kpis.running)}</b><small>真实构建</small></div>
      <div class="p3-kpi"><span>失败待处置</span><b>${e(model.kpis.failed)}</b><small>可导入自愈</small></div>
    </div>
    ${body}
    <section class="p3-panel"><h2>失败分组</h2>${
      !model.configured ? emptyBlock("未接入 Jenkins 数据源", "没有失败构建可聚合。") : failureGroups(snapshot, model, writable)
    }</section>
    <section class="p3-panel">
      <h2>导入失败构建</h2>
      <form id="v20-jenkins-import" class="p3-form">
        <input type="hidden" name="sourceId" value="${e(model.source?.sourceId || "")}">
        <input type="hidden" name="jobName" value="${e(model.selectedJob !== "all" ? model.selectedJob : model.source?.jobName || "")}">
        <label>失败构建号<input name="buildNumber" value="${e(ui.buildNumber || "")}" ${writable ? "" : "disabled"}></label>
        <button class="muse-btn primary" type="submit" ${writable ? "" : "disabled"}>导入失败构建</button>
      </form>
      <p class="p3-note">同一动作复用 requestId；进行中的双击会被锁定。${writable ? "" : "当前为只读或无权导入。"}</p>
    </section>
    ${renderJenkinsLogDrawer(resources, ui)}
  </section>`;
}
