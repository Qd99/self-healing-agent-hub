/**
 * Pure domain validation, schema normalization, stored-state integrity checks,
 * and public task projection for the Healing Hub control plane.
 *
 * Stateless and I/O-free: all mutations happen inside console-service or
 * worker-protocol transactions.
 */
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  budgetTriggers,
  validContextLimits,
} from "../../../packages/framework/src/context-budget.mjs";
import {
  hashCandidateV2,
  matchesProtectedPath,
} from "../../../packages/framework/src/candidate.mjs";
import {
  taskPriorities,
  taskTypes,
} from "../../../packages/contract/src/console-p1.mjs";
import { exportMonitoringConfig } from "../../console/public/monitoring-model.js";
import { HealingError } from "./console-store.mjs";
import { normalizeVerificationPolicy } from "./github-verification.mjs";
import { validateWorkbenchRecords } from "./workbench-records.mjs";

export const TASK_TYPES = new Set(Object.keys(taskTypes));
export const PRIORITIES = new Set(Object.keys(taskPriorities));
export const STATUSES = new Set([
  "pending",
  "running",
  "completed",
  "failed",
  "cancelled",
  "skipped",
]);
export const ACTIONS = new Set([
  "committed",
  "pr-created",
  "issue-created",
  "retry",
  "failed",
  "skipped",
]);
export const ROUTE_ACTIONS = new Set([
  "auto-commit",
  "create-pr",
  "create-issue",
  "retry",
]);
export const RESULT_ACTION = {
  "auto-commit": "committed",
  "create-pr": "pr-created",
  "create-issue": "issue-created",
  retry: "retry",
};
export const MAX_TASKS = 10000;
export const MAX_EVENTS = 50000;
export const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const copy = (value) => structuredClone(value);
export const fail = (status, code, message) => {
  throw new HealingError(status, code, message);
};
export const invalid = () =>
  fail(400, "INVALID_REQUEST", "请求字段缺失、格式无效或内容过长。");
export const conflict = (message = "任务已更新，请刷新后重试。") =>
  fail(409, "STATE_CONFLICT", message);

export function object(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  return value;
}

export function text(value, limit = 500, allowEmpty = false) {
  if (
    typeof value !== "string" ||
    value.length > limit ||
    // Reject control characters in persisted text and protocol identifiers.
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)
  )
    invalid();
  const result = value.trim();
  if (!allowEmpty && !result) invalid();
  return result;
}

export function integer(value, maximum = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < 0 || value > maximum) invalid();
  return value;
}

export function list(value, limit, map) {
  if (!Array.isArray(value) || value.length > limit) invalid();
  return value.map(map);
}

const strings = (value, limit = 100, itemLimit = 500) =>
  list(value, limit, (item) => text(item, itemLimit));

export function member(value, accepted) {
  if (!accepted.has(value)) invalid();
  return value;
}

export function actorIdentity(actor) {
  if (typeof actor === "string")
    return { id: text(actor, 160), name: text(actor, 160) };
  const source = object(actor);
  const id = text(source.id ?? source.name, 160);
  return {
    id,
    name: text(source.name ?? source.id, 160),
    ...(source.workerId ? { workerId: text(source.workerId, 120) } : {}),
  };
}

export function safePath(value) {
  const path = text(value, 500);
  if (
    path.startsWith("/") ||
    path.includes("\\") ||
    path.includes(":") ||
    path
      .split("/")
      .some(
        (part) => !part || part === "." || part === ".." || part === ".git",
      ) ||
    /[\r\n]/.test(path)
  )
    invalid();
  return path;
}

export function branchName(value) {
  const name = text(value, 200);
  if (
    name.startsWith("-") ||
    /[\s~^:?*[\\]/.test(name) ||
    name.includes("..") ||
    name.includes("@{") ||
    name.endsWith(".") ||
    name
      .split("/")
      .some((part) => !part || part.startsWith(".") || part.endsWith(".lock"))
  )
    invalid();
  return name;
}

export function checkRevision(expected, actual) {
  if (!Number.isSafeInteger(expected) || expected < 0) invalid();
  if (expected !== actual) conflict();
}

export function checkConfigRevision(body, state, resource) {
  if (body.expectedConfigRevision !== undefined)
    checkRevision(body.expectedConfigRevision, state.configRevisions[resource]);
  else checkRevision(body.expectedRevision, state.revision);
}

export function taskFor(state, id) {
  if (typeof id !== "string" || !UUID.test(id))
    fail(404, "TASK_NOT_FOUND", "找不到指定任务。");
  const task = state.tasks.find((entry) => entry.task.id === id);
  if (!task) fail(404, "TASK_NOT_FOUND", "找不到指定任务。");
  return task;
}

export function activeLease(
  state,
  id,
  body,
  actor,
  phase,
  permitCancellation = false,
) {
  object(body);
  const leaseId = text(body.leaseId, 100);
  const entry = taskFor(state, id);
  if (
    !entry.lease ||
    entry.lease.id !== leaseId ||
    entry.lease.actorId !== actor.id ||
    (actor.workerId && actor.workerId !== entry.lease.workerId) ||
    entry.status.status !== "running" ||
    (phase && entry.lease.phase !== phase)
  )
    conflict("执行器租约无效、已过期或不属于当前执行器。");
  if (!permitCancellation && entry.cancellationRequested)
    conflict("任务已请求取消，请确认取消，不再提交执行结果。");
  return entry;
}

const budgetFields = [
  "phase",
  "maxInputTokens",
  "maxMessages",
  "tokens",
  "messages",
  "bytes",
  "failedChecks",
  "files",
];

function exactFields(value, fields) {
  if (
    Object.keys(object(value)).length !== fields.length ||
    fields.some((key) => !Object.hasOwn(value, key))
  )
    invalid();
}

export function budgetLease(state, id, body, identity) {
  exactFields(body, ["leaseId", "workerId", "budget"]);
  if (
    text(body.leaseId, 100) !== body.leaseId ||
    text(body.workerId, 120) !== body.workerId
  )
    invalid();
  const entry = activeLease(state, id, body, identity, "diagnose");
  if (entry.lease.workerId !== body.workerId)
    fail(403, "WORKER_ID_MISMATCH", "预算上报的执行器与租约不一致。");
  if (
    entry.executionPhase !== "diagnose" ||
    entry.task.payload.context.source?.kind !== "jenkins" ||
    entry.routingRule.processor.action !== "create-pr"
  )
    conflict("仅 Jenkins 修复任务的诊断租约可上报上下文预算。");
  return entry;
}

function validateBudget(budget, entry) {
  const log = budget?.phase === "started" && budget.oversizedLog === true;
  exactFields(budget, log ? [...budgetFields, "oversizedLog"] : budgetFields);
  const checks = entry.safety.requiredChecks?.length;
  if (
    !checks ||
    !["started", "compacted", "blocked"].includes(budget.phase) ||
    !validContextLimits(budget) ||
    integer(budget.tokens) < 1 ||
    (log && budget.tokens <= 8192) ||
    budget.bytes !== budget.tokens ||
    integer(budget.failedChecks, checks) < 1
  )
    invalid();
  integer(budget.files, 20);
  if (budget.phase === "started") {
    if (budget.messages !== 2 + checks || !budgetTriggers(budget).length)
      invalid();
    return;
  }
  const outcome =
    budget.tokens > budget.maxInputTokens ? "blocked" : "compacted";
  if (budget.messages !== 2 || budget.phase !== outcome) invalid();
}

export function isNewBudgetReport(entry, reports, budget) {
  validateBudget(budget, entry);
  const previous = reports.find((item) => item.phase === budget.phase);
  if (previous) {
    if (!isDeepStrictEqual(previous, budget))
      conflict("同一预算阶段已记录不同的统计。");
    return false;
  }
  const [started] = reports;
  if (
    budget.phase !== "started" &&
    (reports.length !== 1 ||
      started.maxInputTokens !== budget.maxInputTokens ||
      started.maxMessages !== budget.maxMessages ||
      started.failedChecks !== budget.failedChecks ||
      started.files !== budget.files)
  )
    conflict("预算上报必须与开始记录一致，且只能结束一次。");
  return true;
}

export function budgetMessage(started, budget) {
  const triggers = budgetTriggers(started);
  const limits = triggers.filter((reason) => reason !== "log");
  const reasons = [];
  if (limits.length) reasons.push(`${limits.join("、")} 达到或超过 90%`);
  if (triggers.includes("log"))
    reasons.push("单个失败日志流超过 8192 个 UTF-8 字节");
  const label = {
    started: "开始压缩",
    compacted: "压缩完成",
    blocked: "压缩后仍超出输入上限，已阻止模型请求",
  }[budget.phase];
  const stats = budgetFields.slice(1).map((key) => `${key}=${budget[key]}`);
  if (budget.oversizedLog) stats.push("oversizedLog=true");
  return `上下文预算触发（${reasons.join("，")}），${label}。${stats.join("，")}。`;
}

function validateStoredBudget(lease, entry) {
  if (lease.contextBudget === undefined) return;
  if (lease.phase !== "diagnose" || !lease.contextBudget?.length) invalid();
  const reports = [];
  list(lease.contextBudget, 2, (budget) => {
    if (!isNewBudgetReport(entry, reports, budget)) invalid();
    reports.push(budget);
  });
}

export function createApprovalGates() {
  return [
    {
      id: "code-review",
      title: "代码审阅",
      role: "代码审阅人",
      detail: "审阅候选变更及检查证据。",
      actor: "",
      status: "pending",
    },
    {
      id: "execution-auth",
      title: "执行授权",
      role: "执行授权人",
      detail: "授权执行器执行已审阅的候选方案。",
      actor: "",
      status: "blocked",
    },
  ];
}

function budgetBlocked(lease) {
  return lease?.contextBudget?.at(-1)?.phase === "blocked";
}

export function failureResult(entry, code, message, at) {
  const startedAt = entry.status.startedAt ?? at;
  return {
    taskId: entry.task.id,
    success: false,
    action: "failed",
    logs: [message],
    evidence: copy(
      entry.evidence ?? {
        beforeState: null,
        afterState: null,
        testsRun: [],
        checksPass: [],
        checksFail: [],
      },
    ),
    timings: {
      startedAt,
      completedAt: at,
      durationMs: Math.max(0, Date.parse(at) - Date.parse(startedAt)),
    },
    error: { code, message, retriable: !budgetBlocked(entry.lease) },
  };
}

function safeState(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") return text(value, 4000, true);
  const source = object(value);
  const result = {};
  for (const key of ["commitSha", "branch", "summary", "status"]) {
    if (source[key] !== undefined)
      result[key] = text(source[key], key === "summary" ? 4000 : 200, true);
  }
  return result;
}

export function readEvidence(value) {
  const source = object(value);
  return {
    beforeState: safeState(source.beforeState),
    afterState: safeState(source.afterState),
    testsRun: strings(source.testsRun ?? [], 100, 300),
    checksPass: strings(source.checksPass ?? [], 100, 300),
    checksFail: strings(source.checksFail ?? [], 100, 300),
  };
}

export function requiredEvidence(evidence, safety) {
  const required = safety.requiredChecks ?? [];
  if (
    !evidence.testsRun.length ||
    !evidence.checksPass.length ||
    evidence.checksFail.length ||
    evidence.checksPass.some((check) => !evidence.testsRun.includes(check)) ||
    required.some(
      (check) =>
        !evidence.testsRun.includes(check) ||
        !evidence.checksPass.includes(check),
    )
  )
    fail(
      422,
      "EVIDENCE_REQUIRED",
      "请提供全部必需检查的通过证据，且不能包含失败项。",
    );
}

export function diagnosticEvidence(evidence) {
  const recorded = [...evidence.checksPass, ...evidence.checksFail];
  if (
    !evidence.testsRun.length ||
    !recorded.length ||
    recorded.some((check) => !evidence.testsRun.includes(check))
  )
    fail(
      422,
      "EVIDENCE_REQUIRED",
      "请提供已执行诊断的记录，以及对应的通过或失败结果。",
    );
}

export function proposalKind(entry) {
  return ["auto-commit", "create-pr"].includes(
    entry.routingRule.processor.action,
  )
    ? "code-change"
    : "action";
}

export function actionDiff(value) {
  if (!Array.isArray(value)) invalid();
  if (value.length)
    fail(422, "UNAPPROVED_CHANGE", "此操作方案不得包含代码变更。");
  return [];
}

export function validateProposal(entry) {
  if (proposalKind(entry) === "code-change") {
    requiredEvidence(entry.evidence, entry.safety);
    validatePaths(
      entry.diff.map((item) => item.path),
      entry.safety,
    );
  } else {
    actionDiff(entry.diff);
    diagnosticEvidence(entry.evidence);
  }
}

export function validatePaths(paths, safety) {
  const maximum = safety.maxFilesPerFix ?? 5;
  if (
    !paths.length ||
    paths.length > maximum ||
    new Set(paths).size !== paths.length
  )
    fail(422, "UNSAFE_CHANGE", "候选方案的文件为空、重复或超过允许数量。");
  if (
    paths.some((path) =>
      matchesProtectedPath(path, safety.protectedPaths ?? []),
    )
  )
    fail(422, "PROTECTED_PATH", "候选方案涉及受保护的路径。");
}

export function readDiff(value, safety) {
  let bytes = 0;
  const diff = list(value, 100, (item) => {
    const source = object(item);
    const lines = list(source.lines, 5000, (line) => {
      object(line);
      const content =
        typeof line.content === "string" ? line.content : invalid();
      if (content.length > 20000 || content.includes("\0")) invalid();
      bytes += Buffer.byteLength(content);
      return {
        type: member(line.type, new Set(["context", "add", "remove"])),
        content,
      };
    });
    const additions = integer(source.additions, 100000);
    const deletions = integer(source.deletions, 100000);
    if (
      additions !== lines.filter((line) => line.type === "add").length ||
      deletions !== lines.filter((line) => line.type === "remove").length
    )
      invalid();
    return { path: safePath(source.path), additions, deletions, lines };
  });
  if (bytes > 1024 * 1024) invalid();
  validatePaths(
    diff.map((item) => item.path),
    safety,
  );
  return diff;
}

export function readTrace(value = []) {
  return list(value, 200, (step) => {
    object(step);
    return {
      id: text(step.id, 120),
      ...(step.parentId === undefined
        ? {}
        : { parentId: text(step.parentId, 120) }),
      title: text(step.title, 200),
      kind: member(step.kind, new Set(["agent", "tool", "check"])),
      status: member(
        step.status,
        new Set(["completed", "running", "pending", "failed"]),
      ),
      ...(step.durationMs === undefined
        ? {}
        : { durationMs: integer(step.durationMs, 86400000) }),
      ...(step.detail === undefined
        ? {}
        : { detail: text(step.detail, 4000, true) }),
    };
  });
}

export function candidateHash(diff, evidence) {
  return createHash("sha256")
    .update(JSON.stringify({ diff, evidence }))
    .digest("hex");
}

export function entryCandidateHash(entry) {
  return entry.proposal?.version === 2
    ? hashCandidateV2({
        task: entry.task,
        action: entry.routingRule.processor.action,
        summary: entry.proposal.summary,
        candidate: entry.proposal.candidate,
        diff: entry.diff,
        evidence: entry.evidence,
      })
    : candidateHash(entry.diff, entry.evidence);
}

export function readCandidate(value, entry) {
  const c = object(value),
    context = entry.task.payload.context;
  if (
    c.version !== 2 ||
    context.source?.kind !== "jenkins" ||
    entry.routingRule.processor.action !== "create-pr" ||
    c.baseCommitSha !== context.commitSha ||
    !/^[a-f0-9]{40}$/.test(c.baseCommitSha) ||
    !/^[a-f0-9]{40}$/.test(c.treeSha) ||
    !/^[a-f0-9]{64}$/.test(c.patchSha256) ||
    c.artifactId !== c.patchSha256
  )
    fail(422, "CANDIDATE_MISMATCH", "候选必须绑定固定来源提交与完整产物。");
  return {
    version: 2,
    baseCommitSha: c.baseCommitSha,
    patchSha256: c.patchSha256,
    treeSha: c.treeSha,
    artifactId: c.artifactId,
  };
}

export function validateCompletionBinding(entry, body, lease) {
  if (
    entry.proposal?.version === 2 &&
    lease.phase === "execute" &&
    (body.proposalId !== entry.proposal.id ||
      body.contentHash !== entry.proposal.contentHash)
  )
    fail(422, "CANDIDATE_MISMATCH", "完成回执与已批准候选不匹配。");
}

export function commandFingerprint(command, body) {
  const normalize = (value) => {
    if (Array.isArray(value)) return value.map(normalize);
    if (value && typeof value === "object")
      return Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((key) => [key, normalize(value[key])]),
      );
    return value;
  };
  const payload = { ...body };
  delete payload.requestId;
  let serialized;
  try {
    serialized = JSON.stringify({ command, payload });
    if (Buffer.byteLength(serialized) > 2 * 1024 * 1024) invalid();
    serialized = JSON.stringify(normalize({ command, payload }));
  } catch {
    invalid();
  }
  return createHash("sha256").update(serialized).digest("hex");
}

export function hasSideEffects(result) {
  const changes = result?.changes;
  return Boolean(
    changes?.files?.length ||
    changes?.commit !== undefined ||
    changes?.pr !== undefined ||
    changes?.issue !== undefined,
  );
}

export function readResult(value, entry, lease, at) {
  const source = object(value);
  if (typeof source.success !== "boolean") invalid();
  if (
    budgetBlocked(lease) &&
    (source.success || source.error?.retriable === true)
  )
    fail(
      422,
      "EVIDENCE_REQUIRED",
      "上下文预算已阻止模型请求，只能报告不可重试的失败。",
    );
  const action = member(source.action, ACTIONS);
  if (
    (source.success && action === "failed") ||
    (!source.success && !["failed", "skipped"].includes(action))
  )
    invalid();
  const evidence = readEvidence(source.evidence ?? {});
  const logs = list(source.logs ?? [], 1000, (line) => text(line, 4000, true));
  if (
    logs.reduce((size, line) => size + Buffer.byteLength(line), 0) >
    1024 * 1024
  )
    invalid();
  let changes;
  if (source.changes !== undefined) {
    const change = object(source.changes);
    changes = { files: list(change.files ?? [], 100, safePath) };
    if (change.commit !== undefined) {
      if (
        typeof change.commit !== "string" ||
        !/^[0-9a-f]{40,64}$/i.test(change.commit)
      )
        invalid();
      changes.commit = change.commit;
    }
    for (const key of ["pr", "issue"]) {
      if (change[key] === undefined) continue;
      const value = integer(change[key]);
      if (!value) invalid();
      changes[key] = value;
    }
  }
  const startedAt = entry.status.startedAt ?? lease.claimedAt;
  const result = {
    taskId: entry.task.id,
    success: source.success,
    action,
    ...(changes ? { changes } : {}),
    logs,
    evidence,
    timings: {
      startedAt,
      completedAt: at,
      durationMs: Math.max(0, Date.parse(at) - Date.parse(startedAt)),
    },
  };
  if (!source.success) {
    const error = source.error ? object(source.error) : {};
    result.error = {
      code: text(error.code ?? "WORKER_FAILED", 120),
      message: text(error.message ?? "执行器已报告失败。", 1000),
      retriable: error.retriable === true,
    };
    if (result.error.code === "REPAIR_SCOPE_DENIED") {
      result.logs = [];
      result.evidence = readEvidence({});
      result.error.message = "执行器已拒绝超出修复策略的操作。";
      result.error.retriable = false;
    }
  }
  return result;
}

export function validateSuccessfulResult(result, entry, lease) {
  if (!result.success) return;
  const { action, changes, evidence } = result;
  if (action === "skipped") {
    if (hasSideEffects(result))
      fail(422, "UNAPPROVED_CHANGE", "跳过的操作不得包含外部变更。");
    return;
  }
  if (lease.phase !== "execute")
    conflict("成功的操作必须来自已批准的执行租约。");
  if (action !== RESULT_ACTION[entry.routingRule.processor.action])
    fail(422, "ACTION_MISMATCH", "完成的操作与路由授权不一致。");
  const allowed = {
    committed: new Set(["commit"]),
    "pr-created": new Set(["pr", "commit"]),
    "issue-created": new Set(["issue"]),
    retry: new Set(),
  }[action];
  if (
    ["commit", "pr", "issue"].some(
      (key) => changes?.[key] !== undefined && !allowed.has(key),
    )
  )
    fail(422, "UNAPPROVED_CHANGE", "完成结果包含路由未授权的外部产物。");
  if (proposalKind(entry) === "code-change")
    requiredEvidence(evidence, entry.safety);
  else {
    diagnosticEvidence(evidence);
    if (changes?.files.length)
      fail(422, "UNAPPROVED_CHANGE", "操作结果不得包含未经授权的代码变更。");
  }
  if (
    (action === "committed" && !changes?.commit) ||
    (action === "pr-created" &&
      (!changes?.pr ||
        (entry.proposal?.version === 2 &&
          !/^[a-f0-9]{40}$/.test(changes?.commit ?? "")))) ||
    (action === "issue-created" && !changes?.issue)
  )
    invalid();
  if (["committed", "pr-created"].includes(action)) {
    const files = changes?.files ?? [];
    const approved = new Set(entry.diff.map((item) => item.path));
    if (
      !files.length ||
      files.length !== approved.size ||
      new Set(files).size !== files.length ||
      files.some((path) => !approved.has(path))
    )
      fail(
        422,
        "UNAPPROVED_CHANGE",
        "完成结果必须准确列明已批准方案的全部文件，且不能重复。",
      );
  }
}

export function requireReconciliation(entry, reason, at) {
  entry.reconciliation = {
    status: "required",
    reason,
    updatedAt: at,
    ...(entry.reconciliation?.history
      ? { history: copy(entry.reconciliation.history) }
      : {}),
  };
}

// Follow the complete retry chain; a resolved immediate parent cannot hide an
// unresolved earlier execution. The visited set also bounds corrupt cycles.
export function retryAncestors(state, entry) {
  const ancestors = [];
  const visited = new Set([entry.task.id]);
  let id = entry.task.payload.context.retryOf;
  while (id && !visited.has(id)) {
    visited.add(id);
    const parent = state.tasks.find((item) => item.task.id === id);
    if (!parent) break;
    ancestors.push(parent);
    id = parent.task.payload.context.retryOf;
  }
  return ancestors;
}

// A verified build establishes CI failure, not a code defect. Only local
// reproduction can turn this into a candidate for model-assisted repair.
function repairFindings(entry) {
  const source = entry.task.payload.context.source;
  if (!source) return;
  const { eventId, buildNumber, commitSha, result } = source;
  const checks = entry.safety.requiredChecks;
  const ready =
    Array.isArray(checks) &&
    checks.length > 0 &&
    new Set(checks).size === checks.length &&
    checks.every((check) => typeof check === "string" && check.trim());
  return [
    {
      ruleId: ready ? "jenkins.verified-failure.v1" : "jenkins.no-checks.v1",
      type: "ci-failure",
      evidence: { eventId, buildNumber, commitSha, result },
      confidence: ready ? "high" : "low",
      repairability: ready ? "requires-reproduction" : "manual",
    },
  ];
}

export function hasRepairBaseline(entry, evidence) {
  const source = entry.task.payload.context.source;
  if (!source) return true;
  if (evidence?.beforeState?.commitSha !== source.commitSha) return false;
  if (entry.findings?.[0]?.repairability !== "requires-reproduction")
    return false;
  let checks;
  try {
    checks = JSON.parse(evidence?.beforeState?.summary);
  } catch {
    return false;
  }
  const required = entry.safety.requiredChecks;
  if (
    !Array.isArray(checks) ||
    checks.length !== required.length ||
    !checks.every(
      (check, index) =>
        check?.id === required[index] &&
        Number.isInteger(check.exitCode) &&
        check.exitCode >= 0 &&
        check.exitCode < 125,
    )
  )
    return false;
  const failures = checks.filter((check) => check.exitCode !== 0).length;
  const expectedFailures = entry.lease?.contextBudget?.[0].failedChecks;
  return (
    failures > 0 &&
    (expectedFailures === undefined || failures === expectedFailures)
  );
}

export function requireRepairBaseline(entry) {
  if (!hasRepairBaseline(entry, entry.evidence))
    fail(
      422,
      "EVIDENCE_REQUIRED",
      "候选缺少同一提交的分诊或基线复现证据，请拒绝后重新诊断。",
    );
}

export function recordRepairTriage(state, entry, actor, at, audit) {
  const findings = repairFindings(entry);
  if (!findings) return;
  entry.findings = findings;
  const [finding] = findings;
  const manual = finding.repairability === "manual";
  const message = manual
    ? "缺少可用的复现检查，请人工核对检查配置后重试。"
    : "已核实 Jenkins 失败构建和提交，等待执行器复现。";
  if (manual) {
    entry.status = {
      ...entry.status,
      status: "failed",
      completedAt: at,
      message,
    };
    entry.executionPhase = "done";
    entry.result = failureResult(entry, "TRIAGE_MANUAL_REQUIRED", message, at);
  }
  audit(
    state,
    "repair-triage",
    message,
    actor,
    at,
    entry.task.id,
    manual ? "warning" : "info",
    finding.ruleId,
  );
}

export function triggerFingerprint({ sourceId, eventId, commitSha, result }) {
  return commandFingerprint("jenkins.failure.v1", {
    sourceId,
    eventId,
    commitSha,
    result,
  });
}

function validateTrigger(entry, originalEvents) {
  const { source, retryOf } = entry.task.payload.context;
  if (!source || retryOf) {
    if (entry.triggerEvent !== undefined) invalid();
    return;
  }
  if (originalEvents.has(source.eventId)) invalid();
  originalEvents.add(source.eventId);
  if (entry.triggerEvent === undefined) return;
  const event = object(entry.triggerEvent);
  if (
    Object.keys(event).length !== 4 ||
    event.fingerprint !== triggerFingerprint(source) ||
    integer(event.count) < 1 ||
    event.firstSeenAt !== source.observedAt ||
    typeof event.lastSeenAt !== "string" ||
    !(Date.parse(event.lastSeenAt) >= Date.parse(event.firstSeenAt))
  )
    invalid();
}

export function validateStoredState(state) {
  object(state);
  validateWorkbenchRecords(state.workbenchRecords, state.tasks);
  if (state.schemaVersion !== 1) invalid();
  integer(state.revision);
  object(state.configRevisions);
  integer(state.configRevisions.rules);
  integer(state.configRevisions.monitoring);
  const repos = new Set();
  list(state.pathPolicies, 1000, (policy) => {
    object(policy);
    const repo = text(policy.repo, 200);
    if (repo.toLowerCase() !== policy.repo || repos.has(repo)) invalid();
    repos.add(repo);
    integer(policy.revision);
    strings(policy.protectedPaths, 1000, 500);
  });
  const originalEvents = new Set();
  if (state.jenkinsRecoveries !== undefined) {
    for (const [scope, build] of Object.entries(
      object(state.jenkinsRecoveries),
    )) {
      if (!/^[a-f0-9]{64}$/.test(scope) || integer(build) < 1) invalid();
    }
  }
  list(state.tasks, MAX_TASKS, (entry) => {
    object(entry);
    if (!UUID.test(entry.task?.id)) invalid();
    integer(entry.revision);
    if (entry.revision < 1 || entry.status?.taskId !== entry.task.id) invalid();
    member(entry.status.status, STATUSES);
    member(entry.task.type, TASK_TYPES);
    member(entry.task.priority, PRIORITIES);
    text(entry.title, 200);
    text(entry.engineId, 120);
    object(entry.task.payload);
    text(entry.task.payload.repo, 200);
    branchName(entry.task.payload.branch);
    integer(entry.task.payload.context?.retryCount, 10000);
    const source = entry.task.payload.context.source;
    if (source) {
      object(source);
      if (
        source.kind !== "jenkins" ||
        source.result !== "FAILURE" ||
        source.repo !== entry.task.payload.repo ||
        source.branch !== entry.task.payload.branch ||
        source.commitSha !== entry.task.payload.context.commitSha ||
        source.buildUrl !== entry.task.payload.context.ciJobUrl ||
        !/^[a-f0-9]{40}$/.test(source.commitSha) ||
        !/^[a-f0-9]{64}$/.test(source.eventId) ||
        !Number.isFinite(Date.parse(source.observedAt))
      )
        invalid();
      for (const key of ["sourceId", "generation", "jobName", "buildUrl"])
        text(source[key], 2000);
      integer(source.buildNumber);
      if (source.buildNumber < 1) invalid();
    }
    validateTrigger(entry, originalEvents);
    if (
      entry.verificationPolicy &&
      normalizeVerificationPolicy(entry.verificationPolicy)?.policyHash !==
        entry.verificationPolicy.policyHash
    )
      invalid();
    object(entry.task.metadata);
    if (!Number.isFinite(Date.parse(entry.task.metadata.createdAt))) invalid();
    if (!Array.isArray(entry.trace) || !Array.isArray(entry.diff)) invalid();
    object(entry.routingRule);
    object(entry.safety);
    if (
      entry.findings !== undefined &&
      !isDeepStrictEqual(entry.findings, repairFindings(entry))
    )
      invalid();
    member(
      entry.executionPhase,
      new Set(["diagnose", "review", "execute", "done"]),
    );
    if (typeof entry.cancellationRequested !== "boolean") invalid();
    if (entry.lease) {
      object(entry.lease);
      if (!UUID.test(entry.lease.id) || entry.status.status !== "running")
        invalid();
      member(entry.lease.phase, new Set(["diagnose", "execute"]));
      text(entry.lease.workerId, 120);
      text(entry.lease.actorId, 160);
      if (!Number.isFinite(Date.parse(entry.lease.expiresAt))) invalid();
      validateStoredBudget(entry.lease, entry);
    } else if (entry.status.status === "running") invalid();
    if (entry.interruption !== undefined)
      member(entry.interruption, new Set(["cancelled", "lease-expired"]));
    if (entry.blockedByReconciliation) {
      const blocked = object(entry.blockedByReconciliation);
      if (
        !UUID.test(blocked.taskId) ||
        !Number.isFinite(Date.parse(blocked.at))
      )
        invalid();
      text(blocked.reason, 500);
    }
    if (entry.terminalLease) {
      const lease = object(entry.terminalLease);
      if (!UUID.test(lease.id)) invalid();
      member(lease.phase, new Set(["diagnose", "execute"]));
      text(lease.actorId, 160);
      text(lease.workerId, 120);
      validateStoredBudget(lease, entry);
      if (
        !Number.isFinite(Date.parse(lease.claimedAt)) ||
        !Number.isFinite(Date.parse(lease.expiresAt))
      )
        invalid();
    }
    if (entry.receipts)
      list(entry.receipts, 10, (receipt) => {
        object(receipt);
        member(receipt.kind, new Set(["complete", "cancelled"]));
        if (
          !/^[0-9a-f]{64}$/.test(receipt.fingerprint) ||
          !Number.isFinite(Date.parse(receipt.receivedAt))
        )
          invalid();
        object(receipt.response);
        if (receipt.result) object(receipt.result);
      });
    if (entry.reconciliation) {
      const record = object(entry.reconciliation);
      member(record.status, new Set(["required", "resolved"]));
      text(record.reason, 500);
      if (!Number.isFinite(Date.parse(record.updatedAt))) invalid();
      const validateResolution = (resolution) => {
        object(resolution);
        member(resolution.outcome, new Set(["no-changes", "changes-recorded"]));
        text(resolution.note, 1000);
        text(resolution.actor, 160);
        if (!Number.isFinite(Date.parse(resolution.at))) invalid();
      };
      if (record.status === "resolved") validateResolution(record.resolution);
      if (record.history) list(record.history, 100, validateResolution);
    }
    if (entry.approvalFlow) {
      const flow = object(entry.approvalFlow);
      if (
        flow.schemaVersion !== 1 ||
        flow.source !== "server" ||
        flow.round < 1
      )
        invalid();
      integer(flow.round, 10000);
      member(
        flow.status,
        new Set(["pending", "approved", "rejected", "cancelled"]),
      );
      object(flow.checks);
      list(flow.gates, 2, (gate) => object(gate));
      if (
        flow.gates.length !== 2 ||
        flow.gates[0].id !== "code-review" ||
        flow.gates[1].id !== "execution-auth"
      )
        invalid();
      list(flow.history, 10000, (item) => object(item));
      if (
        !entry.evidence ||
        !entry.proposal ||
        !UUID.test(entry.proposal.id) ||
        (entry.proposal.kind !== undefined &&
          entry.proposal.kind !== proposalKind(entry)) ||
        entry.proposal.contentHash !== entryCandidateHash(entry)
      )
        invalid();
      if (entry.proposal.version === 2)
        readCandidate(entry.proposal.candidate, entry);
      validateProposal(entry);
    }
  });
  const tasksById = new Map(state.tasks.map((entry) => [entry.task.id, entry]));
  if (tasksById.size !== state.tasks.length) invalid();
  const pendingBudgets = new Map();
  for (const [id, entry] of tasksById) {
    const lease = entry.lease ?? entry.terminalLease;
    if (lease?.phase === "diagnose")
      pendingBudgets.set(id, lease.contextBudget?.slice() ?? []);
  }
  list(state.activity, MAX_EVENTS, (item) => {
    object(item);
    if (item.action === "lesson-record" || item.action === "lesson-conflict")
      text(item.projectScope, 500);
    text(item.action, 120);
    // Activity is newest first. Only a retained claim proves the entire
    // diagnosis is still in history; otherwise compare the retained suffix.
    const reports = pendingBudgets.get(item.taskId);
    if (reports && item.action === "running") {
      if (reports.length) invalid();
      pendingBudgets.delete(item.taskId);
    }
    if (
      item.contextBudget !== undefined ||
      (reports && item.action.startsWith("context-budget-"))
    ) {
      const entry = tasksById.get(item.taskId);
      if (
        !entry ||
        item.action !== "context-budget-" + item.contextBudget?.phase
      )
        invalid();
      validateBudget(item.contextBudget, entry);
      if (reports && !isDeepStrictEqual(reports.pop(), item.contextBudget))
        invalid();
    }
    if (!UUID.test(item.id) || !Number.isFinite(Date.parse(item.at))) invalid();
    text(item.message, 500);
    text(item.actor, 160);
  });
  list(state.ruleOverrides, 10000, (item) => {
    text(item.id, 120);
    if (typeof item.enabled !== "boolean") invalid();
  });
  list(state.workers, 1000, (item) => {
    text(item.workerId, 120);
    text(item.engineId, 120);
    text(item.actorId, 160);
    if (!Number.isFinite(Date.parse(item.lastSeenAt))) invalid();
  });
  list(state.requests, 50000, (item) => {
    text(item.id, 128);
    text(item.actorId, 160);
    text(item.command, 200);
    if (!/^[0-9a-f]{64}$/.test(item.fingerprint)) invalid();
    object(item.result);
  });
  if (state.monitoring !== null && !exportMonitoringConfig(state.monitoring))
    invalid();
}

export function publicTask(entry) {
  // Nothing from the private lease or routing/safety control state is spread.
  const task = entry.task;
  const policy = normalizeVerificationPolicy(entry.verificationPolicy);
  return {
    deliveryBinding: {
      projectScope: entry.projectScope ?? null,
      policyHash:
        policy && policy.policyHash === entry.verificationPolicy.policyHash
          ? policy.policyHash
          : null,
    },
    task: {
      id: task.id,
      type: task.type,
      priority: task.priority,
      payload: {
        repo: task.payload.repo,
        branch: task.payload.branch,
        files: copy(task.payload.files),
        errorDetails: { message: task.payload.errorDetails.message },
        context: {
          retryCount: task.payload.context.retryCount,
          ...(task.payload.context.source
            ? {
                source: copy(task.payload.context.source),
                commitSha: task.payload.context.commitSha,
                ciJobUrl: task.payload.context.ciJobUrl,
              }
            : {}),
          ...(task.payload.context.retryOf
            ? { retryOf: task.payload.context.retryOf }
            : {}),
        },
      },
      metadata: {
        triggeredBy: task.metadata.triggeredBy,
        triggeredAt: task.metadata.triggeredAt,
        source: task.metadata.source,
        createdAt: task.metadata.createdAt,
      },
    },
    revision: entry.revision,
    title: entry.title,
    engineId: entry.engineId,
    ...(entry.findings ? { findings: copy(entry.findings) } : {}),
    ...(entry.triggerEvent ? { triggerEvent: copy(entry.triggerEvent) } : {}),
    status: copy(entry.status),
    trace: copy(entry.trace),
    diff: copy(entry.diff),
    execution: {
      phase: entry.executionPhase,
      cancelRequested: entry.cancellationRequested,
      ...(entry.blockedByReconciliation
        ? { blockedByReconciliation: copy(entry.blockedByReconciliation) }
        : {}),
      ...(entry.lease
        ? {
            workerId: entry.lease.workerId,
            leaseExpiresAt: entry.lease.expiresAt,
          }
        : {}),
    },
    ...(entry.reviewState ? { reviewState: entry.reviewState } : {}),
    ...(entry.approvalFlow ? { approvalFlow: copy(entry.approvalFlow) } : {}),
    ...(entry.evidence ? { evidence: copy(entry.evidence) } : {}),
    ...(entry.proposal
      ? { proposal: { ...copy(entry.proposal), kind: proposalKind(entry) } }
      : {}),
    ...(entry.verification ? { verification: copy(entry.verification) } : {}),
    ...(entry.result ? { result: copy(entry.result) } : {}),
    ...(entry.reconciliation
      ? { reconciliation: copy(entry.reconciliation) }
      : {}),
    ...(entry.receipts?.length
      ? {
          resultReceipts: entry.receipts.map((receipt) => ({
            kind: receipt.kind,
            receivedAt: receipt.receivedAt,
            ...(receipt.result ? { result: copy(receipt.result) } : {}),
          })),
        }
      : {}),
  };
}
