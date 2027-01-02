/** Prototype-derived Jenkins workspace. Reads are controlled outside this view. */
import { escapeHtml as e, formatDuration } from "./model.js";
import { isJenkinsArtifactName, isJenkinsInput, isJenkinsJobName, isJenkinsPublicOrigin } from "./v20/api/contract.generated.js";
import { icon } from "./icons.js";
import { uiButton, uiSearch, uiSelect } from "./ui.js";
import {
  buildStates, buildStatus, isConfiguredJob, jobOptions, jenkinsAverages, jenkinsMatrix, jenkinsParts,
  jenkinsTabs, measuredDuration, sameBuild, stageStatus, visibleBuilds,
} from "./jenkins-workspace-model.js";

const duration = (ms) => measuredDuration(ms) ? formatDuration(ms) : "—";
const clock = (ms) => Number.isFinite(ms) ? new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Shanghai",
}).format(new Date(ms)) : "—";
const attr = (build, stage) => `data-number="${build.number}" data-timestamp="${build.timestampMs}"${stage ? ` data-stage="${e(stage.id)}"` : ""}`;
const statusIcon = (name, size) => name === "Minus" ? '<span aria-hidden="true">−</span>' : icon(name, size);
const pill = ({ label, tone, icon: name }) => `<span class="jk-status jk-${tone}">${statusIcon(name, 12)}<span>${e(label)}</span></span>`;
const help = (text, state = "") => `<p class="jk-notice" role="status"${state ? ` data-state="${state}"` : ""}>${e(text)}</p>`;
const messages = Object.freeze({
  loading: "正在读取构建记录中…",
  unconfigured: "未配置 Jenkins 来源或只读凭据。",
  forbidden: "Jenkins 读取权限不足。",
  "upstream-error": "读取构建记录失败，请刷新后重试。",
  "no-data": "当前 Job 没有构建记录。",
  "stale-selection": "构建或来源已变化，请刷新记录。",
  "source-changed": "Jenkins 来源刚更新，请刷新记录。",
  stale: "连接异常，显示上次读取的构建记录。",
  partial: "部分阶段尚不可读，以下只显示已观测的数据。",
});
const directoryMessages = Object.freeze({
  loading: "正在读取流水线…",
  partial: "流水线列表不完整",
  "no-data": "没有发现其他流水线",
  forbidden: "无权列出流水线",
  unconfigured: "未配置流水线来源",
  "source-changed": "流水线来源已变更，请刷新",
  "stale-selection": "流水线列表已变化，请刷新",
  "upstream-error": "流水线列表读取失败",
});

function latestStages(work, source) {
  const feed = work.latestStages;
  const texts = {
    loading: "正在读取配置流水线的最近已完成构建阶段…",
    unconfigured: "未配置 Jenkins 来源或只读凭据。",
    "configuration-mismatch": "配置流水线与当前项目仓库或默认分支不匹配。",
    "no-build": "配置流水线尚无已完成构建。",
    forbidden: "无权读取配置流水线阶段。",
    "upstream-error": "阶段摘要读取失败，请刷新重试。",
    "source-changed": "项目或配置来源已变化，请刷新后重读。",
    "stale-selection": "来源已变化，请刷新后重读。",
  };
  const body = feed?.state === "observed" ? `<p>${e(feed.jobName)} · 最近已完成构建 #${e(feed.buildNumber)} ${pill(buildStatus({ result: feed.result }))}</p>
    ${feed.stages.length ? `<ul class="jk-checks" aria-label="配置流水线最近阶段">${feed.stages.map(stage =>
      `<li><span>${e(stage.name)}</span>${pill(stageStatus(stage))}<small>${e(stage.status)} · ${duration(stage.durationMs)}</small></li>`).join("")}</ul>`
      : help("该已完成构建没有阶段记录。")}` : help(texts[feed?.state] ?? "尚未读取阶段摘要。", feed?.state);
  return `<section class="jk-report" aria-label="配置流水线阶段摘要"><h3>配置流水线阶段摘要</h3>
    <p>独立读取固定配置 ${e(source?.jobName || "未配置 Job")} 的最近已完成构建，不代表当前选中构建的阶段、日志或部署验收。</p>
    ${uiButton({ label: work.latestStagesOpen ? "收起阶段摘要" : "读取阶段摘要", action: "jenkins-latest-stages-toggle", attrs: `aria-expanded="${work.latestStagesOpen === true}" aria-controls="jenkins-latest-stages"` })}
    <div id="jenkins-latest-stages" ${work.latestStagesOpen ? "" : "hidden"}>${work.latestStagesOpen ? `${body}
      ${uiButton({ label: "刷新阶段摘要", action: "jenkins-latest-stages-refresh", disabled: feed?.state === "loading" })}` : ""}</div></section>`;
}

function jobPicker(work, source) {
  const query = work.jobQuery ?? "";
  const searching = Boolean(query.trim());
  const selected = work.job?.jobName ?? source?.jobName;
  const jobs = jobOptions(work, source);
  const options = jobs.map(({ jobName }) => ({ value: jobName, label: jobName }));
  const count = jobs.length;
  const state = work.jobs?.state;
  const status = directoryMessages[state];
  const noMatch = searching && !count && ["ready", "partial"].includes(state);
  const message = [status, count ? count + " 条可选" : noMatch && "没有匹配的流水线"].filter(Boolean).join(" · ");
  const expanded = searching || work.jobsOpen === true;
  const unique = searching && count === 1;
  if (work.jobUnavailable || !options.some(({ value }) => value === selected)) {
    const label = count ? "请选择流水线" : message || "暂无流水线";
    options.unshift({ value: "", label });
  }
  const choices = expanded ? jobs.map(({ jobName, sourceFingerprint }) => {
    const current = !work.jobUnavailable && jobName === selected;
    return uiButton({
      label: jobName, icon: current ? "CircleCheck" : "Workflow", variant: "ghost",
      type: unique ? "submit" : "button", action: "jenkins-pick-job",
      attrs: `id="jenkins-choice-${e(sourceFingerprint)}" data-job="${e(jobName)}" data-source="${e(sourceFingerprint)}" aria-current="${current}"`,
    });
  }).join("") : "";
  const retry = ["upstream-error", "partial", "forbidden", "no-data"].includes(state)
    ? uiButton({ label: "重试列表", icon: "RefreshCw", action: "jenkins-retry-jobs" }) : "";
  return `<form class="jk-job-picker" role="search" aria-label="选择流水线">
    ${uiSearch({ id: "jenkins-job-search", value: query, label: "搜索流水线路径", placeholder: "按 Job 名称或路径搜索" })}
    ${unique ? "<small>回车切换</small>" : uiButton({
      label: searching ? "选择结果" : expanded ? "收起列表" : "选择流水线", icon: "ChevronDown",
      type: "submit", action: "jenkins-browse-jobs", disabled: !count || !work.jobs,
      attrs: `id="jenkins-browse-jobs" aria-expanded="${expanded}" aria-controls="jenkins-job-results"`,
    })}
    ${uiSelect({ id: "jenkins-build-job", label: "Jenkins 流水线", options,
      value: work.jobUnavailable ? "" : selected, disabled: !count || options.length === 1 })}
    <small role="status">${message} ${retry}</small>
    <div id="jenkins-job-results" data-job-query="${e(query)}" role="group" aria-label="流水线搜索结果" ${choices ? "" : "hidden"}>${choices}</div>
  </form>`;
}

function traceButton(work, build) {
  if (!build || !work.builds?.jobName || !["ready", "partial"].includes(work.builds.state)) return "";
  return uiButton({ label: `全链路 #${build.number}`, action: "jenkins-open-trace", icon: "ArrowUpRight",
    attrs: `data-job="${e(work.builds.jobName)}" data-build="${build.number}"` });
}

function tabs(values, active, action, prefix, label) {
  return `<div class="jk-tabs" role="tablist" aria-label="${e(label)}">${Object.entries(values).map(([key, text]) =>
    `<button id="${prefix}-${key}" type="button" role="tab" aria-selected="${key === active}" aria-controls="${prefix}-panel" data-action="${action}" data-tab="${key}" class="${key === active ? "is-active" : ""}">${text}</button>`,
  ).join("")}</div>`;
}
function buildRail(items, selection, configuredBranch) {
  return `<aside class="jk-rail" aria-label="构建记录"><header><strong>构建记录</strong><small>最近 ${items.length} 次</small></header>${items.map((build) => {
    const status = buildStatus(build), selected = sameBuild(build, selection);
    return `<button id="jenkins-build-${build.number}" class="jk-build ${selected ? "is-selected" : ""}" type="button" data-action="jenkins-select-build" ${attr(build)} aria-pressed="${selected}" aria-label="构建 #${build.number}，${status.label}">
      <span class="jk-build-mark jk-${status.tone}">${statusIcon(status.icon, 15)}</span><span class="jk-grow">
      <span class="jk-build-line"><strong>#${build.number}</strong><time>${clock(build.timestampMs)}</time></span>
      ${configuredBranch ? `<span class="jk-branch">配置分支 ${e(configuredBranch)}</span>` : ""}
      <span class="jk-ministages" aria-hidden="true">${build.stages.map((stage) => `<i class="jk-${stageStatus(stage).tone}"></i>`).join("") || '<i class="jk-neutral"></i>'}</span>
      <span class="jk-build-line">${pill(status)}<small>${duration(build.durationMs)}</small></span></span></button>`;
  }).join("")}</aside>`;
}
function stageStrip(build, selection) {
  if (!build.stages.length) {
    const text = build.stagesState === "no-data" ? "该构建没有阶段记录。" : "该构建的阶段尚不可读。";
    return help(text);
  }
  return `<div class="jk-pipeline-scroll"><ol class="jk-pipeline" aria-label="Jenkins 阶段">${build.stages.map((stage) => {
    const status = stageStatus(stage), selected = selection?.stageId === stage.id;
    return `<li><button id="jenkins-stage-${build.number}-${e(stage.id)}" type="button" aria-pressed="${selected}" data-action="jenkins-select-stage" ${attr(build, stage)} class="jk-stage jk-${status.tone} ${selected ? "is-selected" : ""}">
      <span class="jk-stage-icon">${statusIcon(status.icon, 16)}</span><strong>${e(stage.name)}</strong><small>${duration(stage.durationMs)}</small>
      <span class="sr-only">${status.label} · ${e(stage.status)}</span></button></li>`;
  }).join("")}</ol></div>`;
}
function originalLink(origin, jobName, number, part, hasReport) {
  if (!isJenkinsPublicOrigin(origin) || !isJenkinsJobName(jobName) || !Number.isSafeInteger(number) || number < 1) return "";
  const path = jobName.split("/").map((name) => "job/" + encodeURIComponent(name) + "/").join("");
  const [suffix, label] = part === "artifacts" ? ["", "查看构建主页"]
    : part === "parameters" ? ["parameters/", "查看原始参数"]
    : hasReport ? ["testReport/", "查看测试报告"] : ["console", "查看完整控制台"];
  return `<div class="jk-original"><a href="${e(origin + "/" + path + number + "/" + suffix)}" target="_blank" rel="noopener noreferrer">${label}${icon("ArrowUpRight", 13)}</a><small>Jenkins 原站需独立登录</small></div>`;
}

function logPanel(detail, stage, following) {
  const { state, data, page, pages, stageFinished, observedAt } = detail;
  const logKey = JSON.stringify([detail.projectId, detail.sourceFingerprint, detail.buildNumber,
    detail.timestampMs, detail.stageId, page ?? 1]);
  const grouped = Number.isSafeInteger(pages) && pages > 1 && Number.isSafeInteger(page) && page >= 1 && page <= pages;
  const move = (label, to) => uiButton({
    label, action: "jenkins-log-page", disabled: to < 1 || to > pages, attrs: `data-page="${to}"`,
  });
  const pager = grouped ? `<nav class="jk-log-pages" aria-label="阶段日志分组">
    ${move("上一组", page - 1)}<span>第 ${page} / ${pages} 组</span>${move("下一组", page + 1)}</nav>` : "";
  const log = ["ready", "partial"].includes(state) && data?.text;
  const truncated = state === "partial" || data?.truncated;
  const tag = !log ? "未采集" : truncated ? "已截断" : "真实阶段日志";
  const copy = log ? `<button type="button" class="jk-copy" aria-live="polite" data-action="jenkins-copy-log">${grouped || truncated ? "复制当前内容" : "复制"}</button>` : "";
  const content = log ? `<pre id="jenkins-log-output" data-log-key="${e(logKey)}" class="jk-console-body" tabindex="0">${e(log)}</pre>`
    : `<div>${icon("Terminal", 21)}<p>${grouped ? "本组没有可读取的日志" : stage ? "该阶段没有可读取的日志" : "暂无可查看的阶段日志"}</p></div>`;
  const follow = stageFinished === false || following
    ? `<button type="button" id="jenkins-log-follow" class="jk-copy" data-action="jenkins-log-follow" aria-pressed="${Boolean(following)}">${following ? "暂停跟随" : "跟随日志"}</button>` : "";
  const observed = observedAt ? ` · 采样于 ${clock(Date.parse(observedAt))}` : "";
  const sampling = following ? "跟随末组 · 每 5 秒采样" : stageFinished === true ? "阶段已结束" : "只读快照";
  return `${pager}<div class="jk-console"><header>${icon("Terminal", 13)}<span>阶段日志</span>
    <span class="jk-console-tag">${tag}</span>${follow}${copy}</header>${content}
    <p class="jk-sample-status" role="status">${sampling}${observed}</p></div>
    ${log && truncated ? help("当前日志已截断，完整输出请在 Jenkins 原站查看。") : ""}`;
}

const testStage = /\b(?:gates?|tests?|testing|junit|verify|checks?|lint|e2e|qa)\b|门禁|测试|单测|校验|检查|验证|回归/i;

function reportPanel(detail, build, stage) {
  if (detail.state === "ready" && detail.data) {
    const { totalCount, failCount, skipCount } = detail.data;
    const counts = [["通过", totalCount - failCount - skipCount], ["总数", totalCount], ["失败", failCount], ["跳过", skipCount]];
    return `<section class="jk-report"><h4>构建级报告 · #${build.number}</h4><dl>${counts.map(([label, count]) =>
      `<div><dt>${label}</dt><dd>${e(count)}</dd></div>`).join("")}</dl>${help("JUnit 汇总覆盖整个构建，不区分阶段。")}</section>`;
  }
  if (!["not-collected", "no-data"].includes(detail.state)) return help("暂时无法核对测试报告。");
  const checks = build.stages.filter(({ name }) => testStage.test(name));
  const rows = checks.length ? checks : stage ? [stage] : [];
  return `<section class="jk-report"><h4>该构建未发布测试报告</h4>
    <p>构建 #${build.number} 没有 JUnit 汇总，阶段成功不代表测试通过。</p>
    ${rows.length ? `<ul class="jk-checks" aria-label="${checks.length ? "门禁与测试阶段" : "当前阶段"}">${rows.map((item) =>
      `<li><span>${e(item.name)}</span>${pill(stageStatus(item))}<small>${duration(item.durationMs)}</small>
        ${uiButton({ label: "查看日志", action: "jenkins-stage-log", attrs: `${attr(build, item)} aria-label="查看日志 · ${e(item.name)}"` })}</li>`,
    ).join("")}</ul>` : help("暂无可核对的阶段记录。")}</section>`;
}

function artifactPanel({ state, data }, build) {
  if (state === "no-data") return `<div class="jk-evidence-empty">${icon("PackageCheck", 20)}<strong>该构建没有归档产物</strong></div>`;
  if (!["ready", "partial"].includes(state)) return help("暂时无法核对归档产物。");
  const names = data.names.filter(isJenkinsArtifactName);
  const partial = state === "partial" || names.length < data.names.length;
  return `<section class="jk-artifacts"><h4>构建 #${build.number} 的归档产物 · ${partial ? "已显示 " : ""}${names.length} 件</h4>
    ${names.map((name) => `<p>${icon("PackageCheck", 14)}<code>${e(name)}</code></p>`).join("")}
    ${partial ? help("列表不完整，仅展示可读取的安全文件名。") : ""}</section>`;
}

function parameterPanel({ state, data, metadata }, build, jobName) {
  const rows = (entries) => `<dl class="jk-parameters">${entries.map(([name, value]) =>
    `<div><dt>${e(name)}</dt><dd><code>${e(value)}</code></dd></div>`).join("")}</dl>`;
  const inputs = state === "ready" ? data : null;
  const items = inputs?.items.filter(({ name, value }) => isJenkinsInput(name, value)) ?? [];
  const showHidden = Number.isSafeInteger(inputs?.hidden) && inputs.hidden >= 0;
  return `<section class="jk-inputs"><h4>构建参数${showHidden ? `<small>已隐藏 ${inputs.hidden} 项</small>` : ""}</h4>
    ${items.length ? rows(items.map(({ name, value }) => [name, value === "" ? "空字符串" : value]))
      : inputs?.hidden === null ? help("参数数量超出读取上限，无法确认同名参数的取值，本次不展示输入值。")
      : help(inputs ? "没有可展示的参数。" : "当前未提供参数明细。")}
    <p>凭据不展示。${items.some(({ name }) => name === "CANDIDATE_SHA") ? "候选 SHA 仅为构建输入，实际提交以源码核验为准。" : ""}</p>
    <h4>构建来源</h4>${rows([
      ["Job", metadata?.jobName ?? jobName], ["Build", `#${build.number}`],
      ["构建分支", metadata?.branch ?? "未核实"], ["GIT_SHA", metadata?.commitSha ?? "未核实"],
    ])}</section>`;
}

function evidence(work, build, stage) {
  const detail = work.detail;
  const part = work.part ?? "logs";
  let body;
  if (!detail || detail.state === "loading") body = help("正在读取选中构建的证据…");
  else if (detail.state === "forbidden") body = help(
    part === "logs" ? "无权查看此流水线的原始日志。仍可查看构建阶段、历史和测试报告。" : `无权查看当前构建的${jenkinsParts[part]}。`,
    "forbidden",
  );
  else if (["stale-selection", "source-changed"].includes(detail.state)) body = help("构建或来源已变化，请刷新后重新选择。");
  else if (detail.state === "upstream-error") body = help("读取构建证据失败，请刷新重试。", "upstream-error");
  else if (detail.state === "unconfigured") body = help(messages.unconfigured, "unconfigured");
  else {
    if (part === "logs") body = logPanel(detail, stage, work.following);
    else if (part === "report") body = reportPanel(detail, build, stage);
    else if (part === "artifacts") body = artifactPanel(detail, build);
    else body = parameterPanel(detail, build, work.builds.jobName);
    body += originalLink(detail.publicOrigin, work.builds.jobName, build.number, part,
      part === "report" && detail.state === "ready" && detail.data);
  }
  return `<section class="jk-evidence"><div class="jk-section-heading"><h3>${e(stage?.name ?? "构建证据")}</h3>${stage ? pill(stageStatus(stage)) : ""}<small>${stage ? duration(stage.durationMs) : ""}</small></div>
    ${tabs(jenkinsParts, part, "jenkins-detail-tab", "jenkins-detail", "Jenkins 构建证据")}
    <div id="jenkins-detail-panel" role="tabpanel" aria-labelledby="jenkins-detail-${part}" class="jk-evidence-body">${body}</div></section>`;
}
function buildDetail(work, build) {
  const metadata = work.detail?.metadata ?? work.meta?.metadata;
  const stage = build.stages.find(({ id }) => id === work.selection?.stageId);
  const commit = metadata?.commitSha;
  return `<section class="jk-read" aria-label="选中构建"><header class="jk-buildtop"><div>
    <p>${e(work.builds.jobName ?? "Jenkins")}${metadata?.branch ? ` / ${e(metadata.branch)}` : ""}</p><h2>Build #${build.number}</h2>
    <div class="jk-metadata"><span>${icon("Clock3", 12)}${clock(build.timestampMs)}</span><span>耗时 ${duration(build.durationMs)}</span><code title="${e(commit ?? "构建提交未核实")}">${commit ? e(commit.slice(0, 12)) : "SHA 待核实"}</code></div></div>${pill(buildStatus(build))}</header>
    ${stageStrip(build, work.selection)}${evidence(work, build, stage)}
    <footer class="jk-proof"><span>SHA 核验：${commit ? "来源已核对" : "待真实确认"}</span><span>部署：未核验 · 未读取发布回执</span></footer></section>`;
}
function trend(items, work, stagesTotal = false) {
  const selected = work.selection;
  const ordered = [...items].reverse();
  const values = ordered.map((build) => stagesTotal
    ? build.stagesState === "ready" && build.stages.length && build.stages.every((s) => measuredDuration(s.durationMs))
      ? build.stages.reduce((sum, s) => sum + s.durationMs, 0) : null
    : build.durationMs);
  const max = Math.max(1, ...values.filter(measuredDuration));
  return `<section class="jk-trend"><div class="jk-section-heading"><h3>${stagesTotal ? "阶段耗时趋势" : "构建耗时趋势"}</h3>${uiButton({ label: "阶段历史", action: "jenkins-workspace-tab", icon: "Activity", attrs: 'data-tab="history"', variant: "ghost" })}</div>
    <div class="jk-trend-plot" role="group" aria-label="${stagesTotal ? "阶段耗时合计" : "构建耗时"}">${ordered.map((build, i) => {
      const value = values[i], status = buildStatus(build);
      const desc = `#${build.number} · ${status.label} · ${duration(value)}${build.building ? "（运行中，临时值）" : ""}`;
      return `<button type="button" class="jk-trend-point ${sameBuild(build, selected) ? "is-selected" : ""}" data-action="jenkins-select-build" ${attr(build)} aria-label="${e(desc)}">
        <span class="jk-tooltip" role="tooltip">${e(desc)}</span><span class="jk-trend-well"><i class="jk-bar jk-${status.tone}" style="height:${measuredDuration(value) ? (value / max * 100).toFixed(3) : 0}%"></i>${!measuredDuration(value) ? '<small>—</small>' : ""}</span><small>#${build.number}</small></button>`;
    }).join("")}</div><p class="jk-caption">${stagesTotal ? "已记录阶段耗时合计，不是构建墙钟时间。" : "Jenkins 构建总耗时。"}运行中为临时值。</p>
    <details class="jk-chart-table"><summary>查看耗时数据表</summary><table><caption class="sr-only">构建耗时数据</caption><thead><tr><th>构建</th><th>状态</th><th>耗时</th></tr></thead><tbody>${ordered.map((build, i) => `<tr><th>#${build.number}</th><td>${buildStatus(build).label}</td><td>${duration(values[i])}</td></tr>`).join("")}</tbody></table></details></section>`;
}
function averages(items) {
  const rows = jenkinsAverages(items), max = Math.max(1, ...rows.map((row) => row.durationMs));
  return `<section class="jk-averages"><h3>成功构建的阶段均值</h3>${rows.length ? rows.map((row) => `<div class="jk-average"><span title="${e(row.name)}">${e(row.name)}</span><i><em style="width:${(row.durationMs / max * 100).toFixed(2)}%"></em></i><span>${duration(row.durationMs)}</span><small class="jk-avg-sample">${row.samples} 样本</small></div>`).join("") : help("当前窗口没有成功样本，不推算阶段均值。")}</section>`;
}
function history(work, items) {
  const { columns, rows } = jenkinsMatrix(items);
  return `<section class="jk-history"><div class="jk-section-heading"><h3>构建阶段历史</h3><small>${items.length} 条 · 点击查看阶段</small></div><div class="jk-matrix-wrap"><table class="jk-matrix"><caption class="sr-only">构建与阶段矩阵</caption><thead><tr><th scope="col">Build / 时间</th>${columns.map((col) => `<th scope="col">${e(col.label)}</th>`).join("")}</tr></thead><tbody>${rows.map(({ build, cells }) => `<tr><th scope="row"><strong>#${build.number}</strong> ${pill(buildStatus(build))}<time>${clock(build.timestampMs)}</time></th>${cells.map((stage) => {
    if (!stage) return '<td><span class="jk-missing">— <span class="sr-only">无阶段证据</span></span></td>';
    const status = stageStatus(stage);
    return `<td><button class="jk-cell jk-${status.tone} ${sameBuild(build, work.selection) && work.selection.stageId === stage.id ? "is-selected" : ""}" type="button" data-action="jenkins-history-cell" ${attr(build, stage)} aria-label="#${build.number} · ${e(stage.name)} · ${status.label} · ${duration(stage.durationMs)}">${statusIcon(status.icon, 14)}<span>${duration(stage.durationMs)}</span><span class="jk-tooltip">${e(stage.name)} · ${status.label}</span></button></td>`;
  }).join("")}</tr>`).join("")}</tbody></table></div>
    <div class="jk-analytics">${trend(items, work, true)}<section><h3>选中构建</h3>${help(work.selection ? `#${work.selection.buildNumber} · 点选阶段单元格查看详情。` : "请选择一个构建和阶段。")}${uiButton({ label: "查看流水线", action: "jenkins-workspace-tab", icon: "Terminal", attrs: 'data-tab="overview"' })}</section></div></section>`;
}
function runtimeNotice(view, value) {
  if (value?.state === "loading" || !value) return help("正在读取 Jenkins 运行状态…");
  if (Object.hasOwn(messages, value.state)) return help(messages[value.state], value.state);
  return help(`${view}读取失败，请刷新后重试。`);
}
function queuePane(work) {
  const response = work.runtime?.queue, queue = response?.queue;
  if (!queue) return runtimeNotice("队列", response);
  if (queue.state === "forbidden") return help("队列读取权限不足。");
  if (queue.state === "unconfigured") return help("队列来源未配置。");
  if (queue.state === "upstream-error") return help("读取队列失败，请刷新后重试。");
  const kinds = { blocked: "阻塞", stuck: "长时间等待", waiting: "可调度／等待执行", unknown: "原因未提供" };
  const rows = queue.items ?? [], now = Date.parse(response.observedAt);
  const waiting = (item) => item.enteredAtMs !== null && Number.isFinite(now) && now >= item.enteredAtMs ? duration(now - item.enteredAtMs) : "—";
  return `<section class="jk-split jk-runtime"><aside class="jk-rail"><header><strong>等待状态</strong></header>${rows.length ? rows.map((item) => `<div class="jk-queue-item">${pill({ label: kinds[item.kind] ?? kinds.unknown, tone: "warning", icon: "Clock3" })}<small>队列 #${item.id} · ${waiting(item)}</small></div>`).join("") : help(queue.state === "partial" ? "队列读取不完整，不能判定为空。" : "当前 Job 队列为空。")}</aside><section class="jk-read"><h3>构建队列</h3>${queue.state === "partial" ? help("队列读取不完整，只显示确认属于当前 Job 的记录。") : ""}
    ${rows.length ? `<table class="jk-runtime-table"><thead><tr><th>Job / 队列</th><th>排队时长</th><th>状态</th></tr></thead><tbody>${rows.map((item) => `<tr><th>${e(work.job?.jobName ?? work.builds?.jobName ?? "当前 Job")} / #${item.id}</th><td>${waiting(item)}</td><td>${e(kinds[item.kind] ?? kinds.unknown)}</td></tr>`).join("")}</tbody></table>` : help(queue.state === "no-data" ? "当前 Job 队列为空。" : "尚无完整队列证据。")}
    ${uiButton({ label: "查看节点与执行器", icon: "Cpu", action: "jenkins-workspace-tab", attrs: 'data-tab="nodes"' })}${help("仅显示当前流水线的排队记录。")}</section></section>`;
}
function nodesPane(work) {
  const response = work.runtime?.nodes, nodes = response?.nodes;
  if (!nodes) return runtimeNotice("节点", response);
  if (nodes.state === "unconfigured") return help("节点容量读取未启用。需要服务端明确授权只读容量。", "unconfigured");
  if (nodes.state === "forbidden") return help("节点与执行器读取权限不足。");
  if (nodes.state === "upstream-error") return help("读取节点与执行器失败，请刷新后重试。");
  const states = { online: ["在线", "success"], offline: ["离线", "neutral"], "not-accepting": ["不接收任务", "warning"], unknown: ["状态未知", "neutral"] };
  return `<section class="jk-node-surface"><div class="jk-section-heading"><h3>节点与执行器</h3><small>当前 Jenkins 读取身份可见</small></div>${nodes.state === "partial" ? help("节点读取不完整，总容量未知。") : ""}${(nodes.items ?? []).map((node) => {
    const [label, tone] = states[node.state] ?? states.unknown;
    return `<div class="jk-node-row"><strong>${icon("Cpu", 15)}${e(node.label)}</strong>${pill({ label, tone, icon: node.state === "online" ? "CircleCheck" : "Circle" })}<div class="jk-slots">${node.slots.map((slot) => `<span class="jk-slot ${slot.state === "idle" ? "is-idle" : ""}">${slot.state === "busy" ? Number.isSafeInteger(slot.buildNumber) ? `Build #${slot.buildNumber}` : "忙碌 · 其他任务" : slot.state === "idle" ? "空闲" : slot.state === "unavailable" ? "不可调度" : "未知"}</span>`).join("")}</div><small>${node.slots.filter((s) => s.state === "busy").length} / ${node.slots.length}</small></div>`;
  }).join("") || help(nodes.state === "no-data" ? "没有可见的执行节点。" : "尚无可核对的节点记录。")}${help("离线及不接收任务的节点不计可调度容量。节点名称已匿名。")}</section>`;
}
function workspace({ tab, body, controls = "", loading = false, reading = false }) {
  return `<section class="jk-prototype" aria-label="Jenkins 构建工作区">
    <div class="jk-top-actions">${uiButton({ label: "刷新记录", icon: "RefreshCw", action: "refresh", loading })}${uiButton({ label: "连接设置", icon: "Settings2", action: "navigate", attrs: 'data-view="settings"' })}</div>
    ${tabs(jenkinsTabs, tab, "jenkins-workspace-tab", "jenkins-workspace", "Jenkins 视图")}
    ${controls}
    <div id="jenkins-workspace-panel" role="tabpanel" aria-busy="${reading}" aria-labelledby="jenkins-workspace-${tab}">${body}</div></section>`;
}

export function renderJenkinsBuildWorkspace(state) {
  if (state.mode === "demo") {
    const tab = state.jenkinsDemoTab ?? "overview";
    return workspace({ tab, body: help(`演示模式未接入 Jenkins，无法查看${jenkinsTabs[tab]}。`) });
  }
  const work = state.jenkinsWorkspace ?? { tab: "overview", part: "logs", builds: null, runtime: {} };
  const feed = work.builds, items = visibleBuilds(feed?.items, work.ciBuildFilters);
  const selected = items.find((build) => sameBuild(build, work.selection));
  const source = state.snapshot?.integrations?.jenkins;
  const configured = isConfiguredJob(work.job, source);
  const current = isBuildView(work.tab) ? feed : work.runtime?.[work.tab];
  const loading = current?.state === "loading" || work.jobs?.state === "loading";
  const summary = isBuildView(work.tab) ? work.runtime?.summary : current;
  const waiting = Number.isSafeInteger(summary?.queue?.count) ? summary.queue.count : "未知";
  const slots = Number.isSafeInteger(summary?.nodes?.busy) && Number.isSafeInteger(summary?.nodes?.total) ? `${summary.nodes.busy} / ${summary.nodes.total}` : "未采集";
  const connected = ["ready", "partial", "no-data"].includes(isBuildView(work.tab) ? feed?.state : current?.[work.tab]?.state);
  const jobName = work.job?.jobName ?? feed?.jobName ?? source?.jobName;
  const reading = current?.state === "loading";
  const status = reading ? "读取中…" : connected ? "已读取" : "未读取";
  const capacity = [
    work.tab !== "nodes" && `当前 Job 队列 ${waiting}`,
    work.tab !== "queue" && `可见 Executor 已占用 ${slots}`,
  ].filter(Boolean).join(" · ");
  let body;
  if (work.jobUnavailable) body = help(["ready", "no-data"].includes(work.jobs.state)
    ? "当前流水线已不在可用列表中，请刷新或选择其他流水线。"
    : directoryMessages[work.jobs.state] ?? "当前流水线不可用，请刷新列表后重试。");
  else if (work.tab === "queue") body = queuePane(work);
  else if (work.tab === "nodes") body = nodesPane(work);
  else if (!items.length) body = help(items.length === 0 && feed?.items?.length ? "没有匹配的构建。调整搜索或状态筛选。" : messages[feed?.state] ?? "正在读取构建记录中…", feed?.state);
  else if (work.tab === "history") body = history(work, items);
  else body = `<div class="jk-split">${buildRail(items, work.selection, configured ? source.branch : null)}${selected ? buildDetail(work, selected) : help("请选择一条构建记录。")}</div><div class="jk-analytics">${trend(items, work)}${averages(items)}</div>`;
  const controls = `${jobPicker(work, source)}
    <div class="jk-subline"><span class="jk-job-current" role="status">${pill({ label: status, tone: connected ? "success" : "neutral", icon: "Circle" })}
      · ${configured ? "配置来源" : "只读"} · <strong>${e(jobName ?? "未配置 Job")}</strong>${current?.observedAt ? ` · ${clock(Date.parse(current.observedAt))}` : ""}</span>
      <span>${capacity}</span>${isBuildView(work.tab) ? traceButton(work, selected) : ""}</div>
    ${isBuildView(work.tab) ? `<div class="jk-toolbar"><div>${uiSearch({ id: "jenkins-build-search", value: work.ciBuildFilters?.query ?? "", label: "搜索构建号", placeholder: "搜索构建号" })}${uiSelect({ id: "jenkins-build-status", label: "构建状态", value: work.ciBuildFilters?.status ?? "all", options: [{ value: "all", label: "全部状态" }, ...Object.entries(buildStates).map(([value, [label]]) => ({ value, label }))] })}${uiButton({ label: "重置", action: "jenkins-build-reset", variant: "ghost" })}</div><span class="jk-window">${items.length} 个构建 · 最近窗口</span></div>` : ""}
    ${isBuildView(work.tab) && (feed?.state === "stale" || feed?.state === "partial") ? help(messages[feed.state]) : ""}${work.selectionNotice ? help(work.selectionNotice) : ""}`;
  return workspace({ tab: work.tab, body: body + latestStages(work, source), controls, loading, reading });
}
function isBuildView(tab) { return tab === "overview" || tab === "history"; }
