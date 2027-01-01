import { escapeHtml as e } from "./model.js";
import { mergeCandidate } from "./rnd-governance.js";
import { projectScope } from "./v20/shared/project-scope.js";

const disabled = (s, r) => s.mode !== "live" || s.authRequired || s.authPending || s.pendingAction ||
  r.governancePending || s.snapshot?.storage?.status === "read-only";
const notice = (r, view) => r.governanceNotice && r.governanceView === view ? `<p role="status">${e(r.governanceNotice)}</p>` : "";
const policyValues = p => `<dl class="r98-props"><div><dt>策略版本</dt><dd>v${e(p.version)}</dd></div>
  <div><dt>最少新增覆盖</dt><dd>${e(p.minNewCoverage)} 行与分支</dd></div>
  <div><dt>最低变异分数</dt><dd>${e(p.minMutationPercent)}%</dd></div>
  <div><dt>新增耗时告警</dt><dd>&gt; ${e(p.maxAddedMs)} ms</dd></div></dl>`;
const reason = `<label>原因<input name="reason" required maxlength="300" autocomplete="off"></label>`;
const confirmation = text => `<label class="r98-check"><input type="checkbox" name="confirm" required>${text}</label>`;

export function renderTestRetention(s, r) {
  const ledger = r.retention;
  const blocked = disabled(s, r) || r.retentionState !== "ready" || !r.retentionToken;
  const pending = ledger?.pending;
  const detail = r.retentionDetail;
  return `<section class="r98-card" aria-label="生成测试留存"><h2>生成测试留存</h2>
    <p class="prnd-boundary">独立 QA 提交生成测试证据。此处查询留存结论并审批策略，不上报或执行测试。</p>
    <button type="button" class="r98-btn" data-action="rnd98-retention-refresh" ${s.mode !== "live" || s.authRequired || r.governancePending || r.retentionState === "loading" ? "disabled" : ""}>刷新留存台账</button>
    ${notice(r, "tests")}
    ${s.mode !== "live" ? '<p class="r98-empty">演示模式不读取留存台账</p>'
      : r.retentionState === "loading" ? '<p role="status">正在读取留存台账…</p>'
      : r.retentionState === "error" ? `<p role="alert">留存读取失败：${e(r.retentionError)}</p>`
      : ledger ? `<h3>当前生效策略</h3>${policyValues(ledger.policy)}
        ${pending ? `<section class="r98-block"><h3>待审批提议</h3>${policyValues(pending.policy)}
          <p>提议 ${e(pending.id)} · ${e(pending.actor || "")}</p><p>${e(pending.reason)}</p>
          <p>审批只处理上述提议；批准后策略版本才会增加。当前后端沿用单管理身份，未提供人员分权。</p>
          <form id="rnd98-retention-decision-form" data-context="${e(r.retentionToken)}" class="r98-form">
            <input type="hidden" name="proposalId" value="${e(pending.id)}">
            <label>审批结果<select name="decision" required><option value="">请选择</option><option value="approve">批准</option><option value="reject">驳回</option></select></label>
            ${reason}${confirmation("确认已核对待审阈值、版本和项目")}
            <button type="submit" class="r98-primary" ${blocked ? "disabled" : ""}>提交审批</button></form></section>`
        : `<details class="r98-more"><summary>提议留存策略</summary>
          <form id="rnd98-retention-policy-form" data-context="${e(r.retentionToken)}" class="r98-form">
            <input type="hidden" name="expectedVersion" value="${e(ledger.policy.version)}">
            <label>最少新增覆盖<input name="minNewCoverage" type="number" required min="1" max="40000" step="1" value="${e(ledger.policy.minNewCoverage)}"></label>
            <label>最低变异分数（%）<input name="minMutationPercent" type="number" required min="1" max="100" step="1" value="${e(ledger.policy.minMutationPercent)}"></label>
            <label>新增耗时告警（ms）<input name="maxAddedMs" type="number" required min="0" max="86400000" step="1" value="${e(ledger.policy.maxAddedMs)}"></label>
            ${reason}${confirmation("确认提议上述阈值，等待独立审批操作")}
            <button type="submit" class="r98-primary" ${blocked ? "disabled" : ""}>提交策略提议</button></form></details>`}
        <h3>留存记录</h3>${ledger.decisions.length ? ledger.decisions.map(row =>
          `<button type="button" class="r98-row" data-action="rnd98-retention-detail" data-id="${e(row.id)}">
            <span class="r98-row-name">${e(row.test?.path || row.id)}</span><span>${row.retained === true ? "已留存" : row.retained === false ? "未留存" : "待核"} · ${e(row.at || "")}</span></button>`).join("")
          : '<p class="r98-empty">暂无生成测试留存记录</p>'}`
      : '<p class="r98-empty">尚未读取留存台账</p>'}
    ${r.retentionDetailId ? `<section class="r98-block" aria-label="留存详情"><h3>留存详情 · ${e(r.retentionDetailId)}</h3>
      <button type="button" class="r98-btn" data-action="rnd98-retention-close">关闭详情</button>
      ${r.retentionDetailState === "loading" ? '<p role="status">正在读取详情…</p>'
        : r.retentionDetailState === "error" ? `<p role="alert">${e(r.retentionDetailError)}</p>`
        : detail ? `<p>${detail.retained ? "已留存" : "未留存"} · ${e(detail.test.path)}</p>
          <p>基线 ${e(detail.baselineSha || "未提供")} · 指纹 ${e(detail.fingerprint || "未提供")}</p>
          <p>原因：${e(detail.reasons.length ? detail.reasons.join("、") : "无拒绝原因")}</p>
          <p>耗时告警：${detail.warning === true ? "超过阈值" : detail.warning === false ? "未触发" : "未提供"} · 新增耗时 ${e(detail.addedMs ?? "未提供")} ms</p>
          ${detail.policy ? policyValues(detail.policy) : ""}
          <details><summary>实测指标</summary><pre class="r98-json">${e(JSON.stringify(detail.metrics, null, 2))}</pre></details>
          ${detail.retained && typeof detail.test.content === "string" ? `<details><summary>已留存测试正文</summary><pre class="r98-json">${e(detail.test.content)}</pre></details>`
            : '<p>此记录未提供可查看的测试正文。</p>'}` : ""}</section>` : ""}
  </section>`;
}

export function renderTraceMerged(s, r) {
  const rows = (r.quality?.tasks || []).filter(task => task.scope === projectScope(s.snapshot?.project));
  const intent = r.mergeIntent;
  const selected = intent && mergeCandidate(s, r, intent.id);
  return `<section class="r98-card" aria-label="轨迹质量修复回执"><h2>轨迹质量修复回执</h2>
    <p class="prnd-boundary">管理员核实真实合并后记录提交；后端未连接 GitHub 自动验真。记录后继续监测，恢复窗口通过前业务待验。</p>
    ${notice(r, "trace")}
    ${s.mode !== "live" ? '<p class="r98-empty">演示模式不读取质量任务</p>' : r.qualityState === "error" ? `<p role="alert">${e(r.qualityError)}</p>`
      : r.qualityState === "loading" ? '<p role="status">正在读取质量任务…</p>'
      : rows.length ? rows.map(task => `<section class="r98-block"><h3>${e(task.title)}</h3>
        <p>${e(task.id)} · ${{ open: "待修复", monitoring: "监测中 · 业务待验", closed: "后端已关闭" }[task.status] || "状态待核"}</p>
        ${task.merge ? `<p>合并提交 ${e(task.merge.commitSha)} · ${e(task.merge.at || "")}</p>` : ""}
        ${(task.evidence || []).map(item => `<a class="prnd-link" href="/api/healing/advanced/trace-quality?runId=${e(encodeURIComponent(item.runId))}">运行证据 ${e(item.runId)}</a>`).join(" · ")}
        ${task.status === "open" ? `<button type="button" class="r98-btn" data-action="rnd98-merge-open" data-id="${e(task.id)}" ${disabled(s, r) ? "disabled" : ""}>记录真实合并</button>` : ""}</section>`).join("")
      : '<p class="r98-empty">暂无当前项目的轨迹质量修复任务</p>'}
    ${selected ? `<form id="rnd98-merge-form" class="r98-form" data-context="${e(intent.token)}">
      <h3>确认 ${e(selected.title)}</h3><p>项目 ${e(s.snapshot.project.id)} · ${e(s.snapshot.project.repo)}</p>
      <input type="hidden" name="qualityTaskId" value="${e(selected.id)}">
      <label>真实合并 commit SHA<input name="commitSha" required pattern="[a-f0-9]{40}" minlength="40" maxlength="40" autocomplete="off"></label>
      ${confirmation("确认此提交已合入当前项目目标仓库，并对应上述质量任务")}
      <div class="r98-actions"><button type="submit" class="r98-primary" ${disabled(s, r) ? "disabled" : ""}>提交合并回执</button>
      <button type="button" class="r98-btn" data-action="rnd98-merge-cancel">取消确认</button></div></form>` : ""}
  </section>`;
}
