import { e } from "../../shared/view.js";
import { text } from "../../shared/workspace.js";
import { deliveryLabels, targetFields } from "../../shared/delivery-model.js";

export const facts = (pairs) => `<dl class="dc-facts">${pairs.map(([k, v]) =>
  `<div><dt>${e(k)}</dt><dd>${text(v)}</dd></div>`).join("")}</dl>`;

function runRecord(snapshot, row, jenkins, proof) {
  const { build, builds, jobName, sourceFingerprint } = jenkins;
  const source = snapshot.integrations?.jenkins;
  if (source?.configured && jobName && jobName === source.jobName &&
      sourceFingerprint && sourceFingerprint === source.sourceFingerprint &&
      build && builds?.some((b) => b.number === build.number && b.timestampMs === build.timestampMs)) {
    const result = build.building ? "运行中" : build.result || "结果未知";
    return { title: "Jenkins Run 详情", summary: proof.relation, target: "Jenkins #" + build.number + " · " + result,
      body: facts([["所选 Jenkins Run", jobName + " #" + build.number], ["构建结果", result],
        ["构建时间（毫秒）", build.timestampMs], ["来源指纹", sourceFingerprint], ["SCM 修订", proof.revision],
        ["当前候选 Head", row?.target.headCommitSha], ["候选关联", proof.relation],
        ["所选阶段", jenkins.stage?.name], ["阶段状态", jenkins.stage?.status]]) };
  }
  const result = row?.entry.result;
  if (typeof result?.action === "string" && result.action) {
    return { title: "任务 Run 详情", summary: result.action, target: "任务执行器",
      body: facts([["执行任务", row.entry.task.id], ["执行器", row.entry.engineId], ["执行结果", result.action],
        ["完成时间", result.timings?.completedAt], ["结果提交", row.target.headCommitSha]]) };
  }
  return { summary: "无关联 Run", target: "任务 / Jenkins" };
}

export function linkedRecords(snapshot, row, jenkins, proof) {
  const target = row?.target, receipt = row?.entry.verification;
  const sameRepo = Boolean(target?.repo && target.repo === snapshot.project?.repo);
  const hasPr = sameRepo && Number.isSafeInteger(target.prNumber) && target.prNumber > 0;
  const pr = hasPr ? { title: "PR 详情", summary: "PR #" + target.prNumber, target: "执行器记录",
    body: facts([["目标 PR", target.repo + " #" + target.prNumber], ["候选任务", row.entry.task.id],
      ["候选 Head", target.headCommitSha], ["关联来源", "任务执行结果"], ["PR 开闭状态", "快照未提供"]]) }
    : { summary: "无同仓 PR", target: "未关联" };
  const ci = { summary: deliveryLabels[row?.ci.state] || "未核验", target: "缺少 CI 回执" };
  if (sameRepo && receipt && typeof receipt.status === "string") {
    const github = receipt.provider === "github" && receipt.schemaVersion === 1;
    const bound = github && targetFields.every(([key, , valid]) =>
      valid(target[key]) && target[key] === receipt.target?.[key]);
    const contexts = bound && Array.isArray(receipt.statuses) ? receipt.statuses : [];
    ci.title = "CI 核验详情";
    ci.target = github ? "GitHub" : "未核验来源";
    ci.body = facts([["候选核验结论", ci.summary], ["判定说明", row.ci.reason],
      ["候选任务", row.entry.task.id], ["仓库", target.repo], ["当前候选 Head", target.headCommitSha],
      ["回执来源", receipt.provider], ["回执原始状态", receipt.status], ["核验时间", receipt.checkedAt],
      ["回执目标 Head", receipt.target?.headCommitSha]]) +
      (bound ? facts([["PR 检查", receipt.checks?.pullRequest], ["提交检查", receipt.checks?.commit],
        ["文件检查", receipt.checks?.files], ["CI 检查", receipt.checks?.ci]]) +
        (contexts.length ? contexts.map((item) => facts([["CI context", item?.context],
          ["上游状态", item?.state], ["更新时间", item?.updatedAt]])).join("") : "<p>未提供 CI context 记录。</p>") :
        "<p>回执未绑定当前候选，检查项和 context 未作为本候选证据展示。</p>");
  }
  return { run: runRecord(snapshot, row, jenkins, proof), pr, ci };
}
