import { e, formatTime, icon } from "../../shared/view.js";
import { facts as values, linkedRecords } from "./linked-records.js";
import { text } from "../../shared/workspace.js";
import { deliveryLabels } from "../../shared/delivery-model.js";
import { buildEvidence, draftTargets, reconciliationFreshness, releaseEvidence, revisionEvidence, scopedObservation } from "./environment-model.js";

const messages = {
  idle: "尚未读取", unavailable: "当前会话不可读取", loading: "正在读取…", unconfigured: "未配置",
  "invalid-config": "配置不完整或无效", forbidden: "读取未获授权", missing: "读取入口或应用不存在", mismatch: "来源不匹配",
  error: "读取失败", "no-data": "暂无记录", "not-collected": "未采集", partial: "部分采集",
  "upstream-error": "上游读取失败", "source-changed": "来源已变化", "stale-selection": "所选记录已变化",
};
const readMessage = (state) => messages[state] || (state === "ready" ? "已读取" : "尚未读取");
const isSha = (value) => typeof value === "string" && /^[a-f0-9]{40}$/i.test(value);
const shortSha = (value) => isSha(value) ? value.slice(0, 12) : "未提供";
function selector(key, label, options, selected, fallback) {
  return `<label class="dc-field"><span>${e(label)}</span><select id="delivery-${key}" data-delivery-${key} ${options.length ? "" : "disabled"}>
    ${options.length ? options.map(([value, title]) =>
      `<option value="${e(value)}"${value === selected ? " selected" : ""}>${e(title)}</option>`).join("")
      : `<option>${e(fallback)}</option>`}</select></label>`;
}
function popover(id, title, body) {
  return `<section id="${id}" class="dc-popover" popover="auto" role="dialog" aria-labelledby="${id}-title">
    <header><h2 id="${id}-title">${e(title)}</h2><button type="button" id="close-${id}" popovertarget="${id}" popovertargetaction="hide"
      class="dc-button" aria-label="关闭${e(title)}">${icon("X", 16)} 关闭</button></header>${body}
    <footer class="dc-detail-actions"><button type="button" class="dc-button" id="back-${id}" popovertarget="${id}"
      popovertargetaction="hide">返回交付画布</button></footer></section>`;
}
const openProof = (id, label) =>
  `<button type="button" id="open-${id}" class="dc-button" popovertarget="${id}">${e(label)} ${icon("ArrowUpRight", 13)}</button>`;

const ciTones = { passed: "ok", failed: "bad", error: "bad", mismatch: "warn", stale: "warn", pending: "info" };

function overview(app, state, ci, proof, targets) {
  const read = readMessage(state);
  const stats = [
    ["观测修订", shortSha(app?.revision), app?.environment || read],
    ["候选 CI", ci.summary, ci.target, ci.tone],
    ["激活回执", app ? proof.activationLabel : "—",
      proof.activation ? formatTime(proof.activation.activatedAt) : app ? "仅核对所选环境" : read,
      proof.activation ? "ok" : app ? "warn" : ""],
    ["回滚草稿", targets.length || "—", targets.length ? "符合条件的历史记录" : app ? "无可核对记录" : read],
  ];
  return `<div class="dc-tabs" role="radiogroup" aria-label="交付视图">
    ${[["deploys", "部署列表"], ["envs", "环境"], ["gates", "门禁 / 晋级"]].map(([key, label], i) =>
      `<label><input type="radio" name="dc-view" id="dc-${key}" aria-controls="dc-panel-${key}"${i ? "" : " checked"}>${label}</label>`).join("")}
    </div>
    <div class="dc-stats">${stats.map(([label, value, note, tone = ""]) =>
      `<div class="dc-stat" data-tone="${tone}"><span>${label}</span><b>${text(value)}</b><small>${text(note)}</small></div>`).join("")}</div>`;
}

function pipeline(row, revision, app, proof, links) {
  const nodes = [
    ["GitPullRequest", "PR · 候选", links.pr.summary, links.pr.target + " · " + shortSha(row?.target.headCommitSha), links.pr.body ? "info" : "", "pr"],
    ["ShieldCheck", "CI · 核验", links.ci.summary, links.ci.target + (links.ci.body ? " · " + shortSha(row?.target.headCommitSha) : ""),
      links.ci.tone, "ci"],
    ["Workflow", "Run · 执行", links.run.summary, links.run.target, proof.matchesCandidate ? "info" : "", "run"],
    ["Box", "制品", proof.artifactLabel, "SHA-256", proof.artifact ? "ok" : ""],
    ["Network", "环境同步", revision.label, app ? app.environment : "Argo CD",
      revision.label === "采样时同步且健康" ? "ok" : ["other", "stale"].includes(revision.state) ? "warn" : ""],
    ["CircleDot", "激活", proof.activationLabel, "目标环境", proof.activation ? "ok" : ""],
  ];
  return `<ol class="dc-pipeline" aria-label="交付证据流水线">${nodes.map(([glyph, label, value, note, tone, kind]) =>
    `<li class="dc-node" data-tone="${tone}"${label === "环境同步" ? ` data-delivery-revision-state="${revision.state}"` : ""}>
      <span class="dc-node-icon">${icon(glyph, 17)}</span><strong>${kind ?
        `<button type="button" id="open-delivery-${kind}" data-delivery-entry="${kind}" class="dc-node-link"
          ${links[kind].body ? `popovertarget="delivery-${kind}"` : "disabled"}>${label} ${links[kind].body ? icon("ChevronRight", 12) : ""}</button>` : label}</strong>
      <span class="dc-node-state">${e(value)}</span><code>${e(note)}</code></li>`).join("")}</ol>`;
}

function topology(app, state, revision) {
  return `<section class="dc-topology"><header><h3>${icon("Network", 16)}环境拓扑</h3>
    ${openProof("delivery-rollback", "回滚草稿")}</header>
    ${app ? `<div class="dc-map">
      <div class="dc-env">环境<b>${text(app.environment)}</b>读取 ${e(formatTime(app.observedAt))}</div>
      <div class="dc-env">Argo CD 应用<b>${text(app.application)}</b>${text(app.sync, "同步未知")} / ${text(app.health, "健康未知")}</div>
      <div class="dc-env">目标命名空间<b>${text(app.destinationNamespace)}</b>${e(revision.label)}</div>
    </div>` : `<p class="dc-placeholder">${icon("Layers", 20)}环境观测 · ${e(readMessage(state))}</p>`}
    <p class="dc-note">PR 合并不等于业务交付。画布只核对交付证据，合并结果和业务验收需单独确认。</p></section>`;
}

function environment(app, state) {
  const resources = app?.resources ?? [];
  return `<section class="dc-panel" id="dc-panel-envs"><h3>环境详情</h3>
    ${app ? `<div class="dc-tree"><strong>${icon("Layers", 15)} ${text(app.application)}</strong>
      <span>命名空间 · <code>${text(app.destinationNamespace)}</code></span>
      <ul>${resources.length ? resources.map((res) =>
        `<li><strong>${text(res.kind)} / ${text(res.name)}</strong><small>${text(res.sync, "同步未知")} · ${text(res.health, "健康未知")}</small></li>`).join("")
        : "<li>未返回该命名空间的资源</li>"}</ul></div>
      ${app.resourcesTruncated ? "<p>资源列表已截断，仅显示已读取的条目。</p>" : ""}
      <p>观测修订 · <code>${text(app.revision)}</code>${app.deploymentPending ? " · 部署操作进行中" : ""}</p>
      <p>对账 ${e(formatTime(app.reconciledAt))} · 读取 ${e(formatTime(app.observedAt))}</p>`
      : `<p class="dc-placeholder">${icon("Layers", 20)}环境观测 · ${e(readMessage(state))}</p>`}
    </section>`;
}

function deployments(app, state) {
  const history = app?.history ?? [];
  const dated = history.filter(item => Number.isSafeInteger(item?.id) && item.id >= 0 &&
    isSha(item.revision) && Date.parse(item.deployedAt) <= Date.parse(app.observedAt))
    .sort((a, b) => Date.parse(b.deployedAt) - Date.parse(a.deployedAt));
  return `<section class="dc-panel" id="dc-panel-deploys"><h3>部署时间线</h3>
    ${dated.length ? `<div class="dc-timeline">${dated.map(item =>
      `<details><summary><b>#${item.id} · ${text(app.application)}</b><code>${shortSha(item.revision)}</code>
        <span>${text(app.environment)}</span><time>${e(formatTime(item.deployedAt))}</time></summary>
        ${values([["Argo CD 部署修订", item.revision], ["部署记录时间", item.deployedAt]])}</details>`).join("")}</div>`
      : `<p>${history.length ? "无可核对的部署记录" : app ? "未返回部署历史" : e(readMessage(state))}</p>`}
    ${history.length !== dated.length ? "<p>部分记录的修订或时间无法核对，已排除。</p>" : ""}
    ${app?.historyTruncated ? "<p>部署历史已截断，仅显示已读取的修订。</p>" : ""}</section>`;
}

function gates(row, proof, revision, ci) {
  return `<section class="dc-panel" id="dc-panel-gates"><h3>门禁 / 晋级</h3>
    ${values([["候选 CI", ci.summary], ["判定依据", row?.ci.reason || ci.target],
      ["独立 QA / Review", "任务快照未核验"], ["制品", proof.artifactLabel],
      ["环境修订", revision.label], ["激活", proof.activationLabel],
      ["晋级与回滚", "执行已禁用，需另行授权"]])}</section>`;
}

function terminal(jenkins, proof) {
  const { build, builds = [], stage, jobName } = jenkins;
  const log = proof.log, sample = log?.data?.text;
  const selects = selector("build", "构建", builds.map((b) => [String(b.number), "#" + b.number]), String(build?.number),
    readMessage(jenkins.state)) + selector("stage", "阶段", (build?.stages ?? []).map((s) => [s.id, s.name]),
      stage?.id, "无阶段记录");
  return `<section class="dc-card dc-terminal"><header><h3>${icon("Terminal", 16)}阶段日志</h3>
    <a class="dc-link" href="#jenkins">Jenkins ${icon("ArrowUpRight", 13)}</a></header>
    <div class="dc-selects">${selects}</div>
    ${build ? `<p><code>${text(jobName)} #${text(build.number)}</code> · ${e(proof.relation)}</p>` : ""}
    ${sample ? `<pre class="dc-log" tabindex="0" aria-label="所选构建的阶段日志">${e(sample)}</pre>
      <p>采样 ${e(formatTime(log.observedAt))}${log.page ? ` · 第 ${text(log.page)} / ${text(log.pages)} 组` : ""}
      ${log.data.truncated || log.state === "partial" ? " · 已截断" : ""}</p>` :
      `<p class="dc-placeholder">${icon("Terminal", 18)}阶段日志 · ${e(readMessage(jenkins.logState || jenkins.state))}${log ? " · 无可读内容" : ""}</p>`}
    </section>`;
}

function evidenceDetail(row, proof, jenkins, app, revision) {
  const names = proof.artifacts?.data?.names;
  return popover("delivery-proof", "交付证据详情", values([
    ["候选任务", row?.entry.task.id], ["仓库", row?.target.repo], ["候选 Head", row?.target.headCommitSha],
    ["候选 Base", row?.target.baseCommitSha], ["候选 Tree", row?.target.expectedTreeSha],
    ["GitHub CI", deliveryLabels[row?.ci.state] || "未核验"], ["构建 Job", jenkins.jobName],
    ["所选构建", jenkins.build?.number], ["构建结果", jenkins.build?.building ? "运行中" : jenkins.build?.result], ["构建 SCM 修订", proof.revision],
    ["构建来源指纹", jenkins.sourceFingerprint], ["构建输入 BUNDLE_SHA", proof.bundleInput],
    ["构建归档文件", names ? (names.join("、") || "无归档文件") + (proof.artifacts.state === "partial" ? " · 部分采集" : "") : "未采集"],
    ["产出制品 digest", proof.artifact?.digest || proof.artifactLabel],
    ["制品产生时间", proof.artifact?.producedAt], ["Argo CD 应用", app?.application], ["目标环境", app?.environment],
    ["应用观测修订", app?.revision], ["修订核对", revision.label], ["对账时间", app?.reconciledAt],
    ["应用观测时间", app?.observedAt], ["新鲜度窗口", "最近对账须在服务端采样的 5 分钟内"],
    ["激活回执", proof.activationLabel], ["激活时间", proof.activation?.activatedAt],
  ]));
}
function rollbackDetail(app, targets, state) {
  const history = targets.map((item) => `<details><summary>历史 #${text(item.id)} · ${e(shortSha(item.revision))}
    · ${e(formatTime(item.deployedAt))}</summary>${values([
      ["草稿目标修订", item.revision], ["部署记录时间", item.deployedAt],
    ])}</details>`).join("");
  return popover("delivery-rollback", "回滚草稿", values([
    ["来源", "Argo CD 部署历史"], ["应用", app?.application], ["目标环境", app?.environment],
    ["目标命名空间", app?.destinationNamespace], ["当前观测修订", app?.revision], ["观测时间", app?.observedAt],
  ]) + (history || `<p>${app ? "缺少可与当前观测版本核对的更早部署记录。" : e(readMessage(state))}</p>`) +
    (app?.historyTruncated ? "<p>部署历史已截断，仅显示已读取的修订。</p>" : "") +
    '<p class="dc-draft-note">仅供核对。执行同步或回滚需另行授权。</p><button class="dc-button" type="button" disabled>执行回滚已禁用</button>');
}

export function renderDeliveryCanvas(snapshot, rows, workspace = {}) {
  const row = rows.find(({ entry }) => entry.task.id === workspace.candidateId) || rows[0];
  const app = scopedObservation(snapshot.project, workspace);
  const jenkins = workspace.jenkins || {};
  const build = buildEvidence(snapshot, row, jenkins);
  const freshness = reconciliationFreshness(snapshot, app, workspace.asOfMs);
  const direct = revisionEvidence(snapshot, row, app, freshness);
  const state = workspace.state === "ready" && !app ? "mismatch" : workspace.state || "idle";
  const release = releaseEvidence(row, app, jenkins, build, direct, freshness);
  const proof = app ? { ...build, ...release } :
    { ...build, artifactLabel: readMessage(state), activationLabel: readMessage(state) };
  const revision = proof.mapped ? { state: "mapped", label: "发布回执映射" } : direct;
  const context = [snapshot.project?.id, snapshot.project?.repo, snapshot.auth?.actor, row?.entry.task.id,
    row?.target.headCommitSha, workspace.environment, app?.revision, jenkins.sourceFingerprint,
    jenkins.build?.number, jenkins.build?.timestampMs, jenkins.stage?.id];
  const links = linkedRecords(snapshot, row, jenkins, proof);
  links.ci.tone = ciTones[row?.ci.state] || "";
  const targets = draftTargets(app);
  return `<section class="delivery-canvas" data-delivery-context="${e(JSON.stringify(context))}" aria-labelledby="delivery-canvas-title">
    ${overview(app, state, links.ci, proof, targets)}
    <div class="dc-surface" aria-label="交付证据画布"><header class="dc-toolbar">
    <div class="dc-title">${icon("Workflow", 16)}<h2 id="delivery-canvas-title">交付流水线</h2></div>
    <div class="dc-context"><span>${icon("GitBranch", 14)} ${text(snapshot.project?.repo, "仓库未配置")}</span>
      <h3>${text(row?.entry.title, "暂无候选任务")}</h3></div>
    <div class="dc-controls">${selector("candidate", "候选任务", rows.map(({ entry }) => [entry.task.id, entry.title]),
      row?.entry.task.id, "暂无候选任务")}
    ${selector("environment", "环境", (workspace.environments ?? []).map((env) => [env, env]), workspace.environment, readMessage(state))}
    <button type="button" id="delivery-read" class="dc-button" data-action="delivery-read" ${["unavailable", "loading"].includes(state) ? "disabled" : ""}>
      ${icon("RefreshCw", 14)} ${state === "loading" ? "读取中…" : state === "idle" ? "读取证据" : "刷新证据"}</button>
    ${openProof("delivery-proof", "证据详情")}</div></header>
    ${pipeline(row, revision, app, proof, links)}
    ${topology(app, state, revision)}</div>
    ${deployments(app, state)}${environment(app, state)}${gates(row, proof, revision, links.ci)}
    ${terminal(jenkins, proof)}
    ${Object.entries(links).map(([key, record]) => record.body ? popover("delivery-" + key, record.title, record.body) : "").join("")}
    ${evidenceDetail(row, proof, jenkins, app, revision)}${rollbackDetail(app, targets, state)}</section>`;
}
