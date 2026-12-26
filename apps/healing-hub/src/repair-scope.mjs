import { isDeepStrictEqual } from "node:util";
import { allowsEdit } from "../../../packages/framework/src/repair-policy.mjs";
import { projectScope } from "./advanced-model.mjs";
import { commandFingerprint, proposalKind } from "./console-domain.mjs";
import { HealingError } from "./console-store.mjs";
import { repairPolicyFor } from "./repair-policy.mjs";

const code = "REPAIR_SCOPE_DENIED";

export function auditScopeDenial(
  { state, project, identity, at, audit, entry },
  message,
) {
  audit(
    state,
    "repair-action-denied",
    message,
    identity,
    at,
    entry?.task.id,
    "warning",
    "repair.scope.v1",
  );
  state.activity[0].projectScope = entry?.projectScope ?? projectScope(project);
}

export function claimScopeDenied(
  context,
  { registered, repo, branch, body, filters, policy },
) {
  if (policy === undefined || !filters.sourceKinds?.includes("jenkins")) return;
  if (
    policy &&
    body.repairPolicyVersion === 1 &&
    repo === policy.repo &&
    branch === policy.branch
  )
    return;
  const message = policy
    ? "执行器版本、仓库或分支不符合修复策略，未发放租约。"
    : "当前分支尚无已批准的修复策略，未发放租约。";
  // One event per continuous rejected poll sequence. A healthy poll resets it.
  const fingerprint = commandFingerprint("repair.claim-denied", {
    project: projectScope(context.project),
    revision: policy?.revision,
    repo,
    branch,
    version: body.repairPolicyVersion === 1,
  });
  if (registered.lastScopeDenial !== fingerprint) {
    auditScopeDenial(context, message);
    registered.lastScopeDenial = fingerprint;
  }
  return { changed: true, value: { task: null, reason: code, message } };
}

export function binding(project, policy) {
  return commandFingerprint("repair.scope.v1", {
    project: projectScope(project),
    policy,
  });
}

export function denyRepairScope(context) {
  const { state, project, entry, phase, submission } = context;
  if (proposalKind(entry) !== "code-change") return;
  const policy = repairPolicyFor(state, project);
  const { payload } = entry.task;
  const scope = entry.projectScope;
  const diff = submission ? submission.diff : entry.diff;
  const evidence = submission ? submission.evidence : entry.evidence;
  let reason;
  if (scope && scope !== projectScope(project)) {
    reason = "任务所属项目已变更";
  } else if (policy === undefined && !entry.repairBinding) {
    return;
  } else if (
    !policy ||
    payload.repo !== policy.repo ||
    payload.branch !== policy.branch ||
    payload.context.source?.kind !== "jenkins" ||
    entry.routingRule.processor.action !== "create-pr"
  ) {
    reason = "修复目标不在批准范围内";
  } else if (
    phase !== "诊断" &&
    entry.repairBinding !== binding(project, policy)
  ) {
    reason = "修复策略已变更，请重新诊断";
  } else if (
    !entry.safety.requiredChecks?.length ||
    entry.safety.requiredChecks.some(
      (id) => !policy.checks.some((check) => check.id === id),
    )
  ) {
    reason = "检查命令未经批准";
  } else if (
    phase !== "诊断" &&
    (!isDeepStrictEqual(evidence?.testsRun, entry.safety.requiredChecks) ||
      !isDeepStrictEqual(evidence?.checksPass, entry.safety.requiredChecks) ||
      !isDeepStrictEqual(evidence?.checksFail ?? [], []))
  ) {
    reason = "检查证据与批准的必检项不一致";
  } else if (
    phase !== "诊断" &&
    (!Array.isArray(diff) ||
      diff.some((item) => !allowsEdit(policy, item?.path)))
  ) {
    reason = "修改路径不在批准范围内";
  } else if ((phase === "执行" || phase === "审批") && !policy.allowPublish) {
    reason = "修复策略未授权发布";
  } else return;
  const message = phase + "已拒绝，" + reason + "。";
  auditScopeDenial(context, message);
  return { changed: true, value: new HealingError(422, code, message) };
}
