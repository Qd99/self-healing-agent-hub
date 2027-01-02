/**
 * Authenticated Worker lease, heartbeat, proposal, completion, and
 * cancellation-acknowledgment protocol for the Healing Hub control plane.
 */
import { randomUUID } from "node:crypto";
import { autoloopOwns } from "./autoloop-dispatch.mjs";
import {
  MAX_WORKER_RESPONSE_BYTES,
  normalizeCandidateV2,
  validateCandidatePathV2,
} from "../../../packages/framework/src/candidate.mjs";
import { taskProtection } from "./protected-paths.mjs";
import { repairPolicyFor } from "./repair-policy.mjs";
import {
  auditScopeDenial,
  binding,
  claimScopeDenied,
  denyRepairScope,
} from "./repair-scope.mjs";
import { approvedKnowledge, projectScope } from "./advanced-model.mjs";
import {
  ROUTE_ACTIONS,
  actionDiff,
  activeLease,
  branchName,
  budgetLease,
  budgetMessage,
  candidateHash,
  commandFingerprint,
  conflict,
  copy,
  createApprovalGates,
  diagnosticEvidence,
  entryCandidateHash,
  fail,
  failureResult,
  hasRepairBaseline,
  hasSideEffects,
  invalid,
  isNewBudgetReport,
  object,
  proposalKind,
  publicTask,
  readCandidate,
  readDiff,
  readEvidence,
  readResult,
  readTrace,
  recordRepairTriage,
  requiredEvidence,
  retryAncestors,
  taskFor,
  text,
  validateCompletionBinding,
  validatePaths,
  validateSuccessfulResult,
} from "./console-domain.mjs";

function receiptResult(raw, entry, lease, context) {
  const result = readResult(raw, entry, lease, context.at);
  if (result.error?.code === "REPAIR_SCOPE_DENIED")
    auditScopeDenial({ ...context, entry }, result.error.message);
  return result;
}

function refreshWorker(state, entry, actor, at) {
  const lease = entry.lease ?? entry.terminalLease;
  const registered = state.workers.find(
    (item) =>
      item.workerId === lease.workerId &&
      item.actorId === actor.id &&
      item.engineId === entry.engineId,
  );
  if (registered) registered.lastSeenAt = at;
}

function receiptContext(state, id, body, actor, kind) {
  object(body);
  const entry = taskFor(state, id);
  const lease = entry.lease ?? entry.terminalLease;
  if (
    !lease ||
    lease.id !== text(body.leaseId, 100) ||
    lease.actorId !== actor.id ||
    (actor.workerId && actor.workerId !== lease.workerId)
  )
    conflict("执行器回执不属于当前执行器或已知租约。");
  const fingerprint = commandFingerprint(kind, body);
  const previous = entry.receipts?.find(
    (receipt) => receipt.kind === kind && receipt.fingerprint === fingerprint,
  );
  if (previous)
    return { replay: { changed: false, value: copy(previous.response) } };
  if (
    !entry.lease &&
    !(
      ["failed", "cancelled"].includes(entry.status.status) &&
      entry.interruption
    )
  )
    conflict("终态执行结果不能由另一份完成回执覆盖。");
  if ((entry.receipts?.length ?? 0) >= 10)
    fail(
      409,
      "RECEIPT_LIMIT",
      "此任务的回执数量已达上限，请由管理员核对现有证据。",
    );
  return { entry, lease, fingerprint, late: !entry.lease };
}

function rememberReceipt(
  entry,
  kind,
  fingerprint,
  lease,
  result,
  response,
  at,
) {
  if (entry.verification)
    entry.verification = {
      ...entry.verification,
      status: "stale",
      message: "收到新执行回执，请重新核验。",
    };
  delete entry.verificationAttempt;
  entry.terminalLease = copy(lease);
  (entry.receipts ??= []).push({
    kind,
    fingerprint,
    receivedAt: at,
    response: copy(response),
    ...(result ? { result: copy(result) } : {}),
  });
}

function traceOutcome(entry) {
  if (entry.executionPhase === "review") return "proposed";
  if (entry.cancellationRequested || entry.status.status === "cancelled")
    return "cancelled";
  if (entry.status.status === "failed") return "failed";
  return entry.result.action === "skipped" ? "skipped" : "succeeded";
}

export function retireWorkerLeases(state, time, { audit, markReconciliation }) {
  let changed = false;
  const at = time.toISOString();
  for (const entry of state.tasks) {
    const handoff = autoloopOwns(entry.task.type);
    if (!entry.lease) {
      const message = "旧文档任务未派发，Worker 路由已停用，需人工处理。";
      if (handoff && !entry.engineDispatch && entry.status.status === "pending" &&
          entry.status.message !== message) {
        entry.status.message = message;
        entry.revision += 1;
        changed = true;
      }
      continue;
    }
    if (!handoff && Date.parse(entry.lease.expiresAt) > time.getTime()) continue;
    const message = handoff
      ? "旧 Worker 租约已停止授予新操作，外部执行是否结束未知，请人工核对。"
      : "执行器租约已过期，执行结果未知；请确认外部变更后再重试。";
    entry.result = failureResult(entry, handoff ? "OWNER_HANDOFF" : "LEASE_EXPIRED", message, at);
    entry.status = {
      ...entry.status,
      status: "failed",
      completedAt: at,
      message,
    };
    entry.executionPhase = "done";
    entry.revision += 1;
    entry.terminalLease = copy(entry.lease);
    entry.interruption = handoff ? "owner-handoff" : "lease-expired";
    if (handoff || entry.lease.phase === "execute")
      markReconciliation(
        state,
        entry,
        handoff ? message : "执行租约已过期，外部操作结果需要核对。",
        at,
        { name: "管理服务" },
      );
    delete entry.lease;
    audit(
      state,
      "failed",
      message,
      { name: "管理服务" },
      at,
      entry.task.id,
      "error",
    );
    changed = true;
  }
  return changed;
}

export function createWorkerProtocol({
  leaseMs,
  traceQuality,
  integrationsEnv,
  advanced,
  workerMutation,
  denyProtectedEdit,
  monitoringFor,
  audit,
  history,
  cancelFlow,
  markReconciliation,
}) {
  async function finishRun(id, body, actor, operation) {
    if (!traceQuality.enabled) return workerMutation(actor, operation);
    let queuedScope;
    const response = await workerMutation(
      actor,
      (state, config, identity, time) => {
        const entry = taskFor(state, id);
        const lease = entry.lease ?? entry.terminalLease;
        const outcome = operation(state, config, identity, time);
        // A terminal lease may accept more evidence, but only its first
        // receipt contributes a sample. Proposals end a separate lease.
        if (
          lease &&
          outcome.changed &&
          !entry.lease &&
          entry.projectScope &&
          (entry.executionPhase === "review" || entry.receipts?.length === 1)
        ) {
          queuedScope = entry.projectScope;
          traceQuality.enqueue(state, {
            scope: queuedScope,
            taskId: id,
            taskType: entry.task.type,
            workerId: lease.workerId,
            phase: lease.phase,
            leaseId: lease.id,
            retryCount: entry.task.payload.context.retryCount,
            result: traceOutcome(entry),
            qualityTrace: body.qualityTrace,
          });
        }
        return outcome;
      },
    );
    await traceQuality.flushAfterReceipt(queuedScope);
    return response;
  }

  return {
    async claim(body, actor) {
      let project;
      const response = await workerMutation(
        actor,
        async (state, config, identity, time) => {
          project = config.project;
          object(body);
          const engineId = text(body.engineId, 120);
          const workerId = text(body.workerId, 120);
          if (identity.workerId && identity.workerId !== workerId)
            fail(403, "WORKER_ID_MISMATCH", "执行器标识与认证身份不匹配。");
          if (!config.engines.some((engine) => engine.id === engineId))
            fail(422, "ENGINE_UNAVAILABLE", "指定引擎尚未配置。");
          const repo =
            body.repo === undefined ? undefined : text(body.repo, 200);
          const branch =
            body.branch === undefined ? undefined : branchName(body.branch);
          if (repo && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo))
            invalid();
          const filters = {};
          for (const key of [
            "actions",
            "sourceKinds",
            "candidateVersions",
            "phases",
          ])
            if (body[key] !== undefined) {
              if (
                !Array.isArray(body[key]) ||
                !body[key].length ||
                body[key].length > 20
              )
                invalid();
              filters[key] = body[key];
            }
          if (
            filters.actions?.some((v) => !ROUTE_ACTIONS.has(v)) ||
            filters.sourceKinds?.some((v) => v !== "jenkins") ||
            filters.candidateVersions?.some((v) => ![1, 2].includes(v)) ||
            filters.phases?.some((v) => !["diagnose", "execute"].includes(v))
          )
            invalid();
          const at = time.toISOString();
          let registered = state.workers.find(
            (item) =>
              item.workerId === workerId &&
              item.actorId === identity.id &&
              item.engineId === engineId,
          );
          if (registered) registered.lastSeenAt = at;
          else {
            if (state.workers.length >= 1000)
              fail(503, "STORE_FULL", "执行器注册记录已达到存储上限。");
            registered = {
              workerId,
              actorId: identity.id,
              engineId,
              lastSeenAt: at,
            };
            state.workers.push(registered);
            audit(
              state,
              "worker-connected",
              "已认证的执行器已注册到引擎。",
              identity,
              at,
            );
          }
          const policy = repairPolicyFor(state, project);
          const scope = { state, project, identity, at, audit };
          const denied = claimScopeDenied(scope, {
            registered,
            repo,
            branch,
            body,
            filters,
            policy,
          });
          if (denied) return denied;
          delete registered.lastScopeDenial;
          const owner = projectScope(project);
          const candidates = [...state.tasks]
            .reverse()
            .filter(
              (task) =>
                !autoloopOwns(task.task.type) &&
                task.engineId === engineId &&
                (!task.projectScope || task.projectScope === owner) &&
                (repo === undefined || task.task.payload.repo === repo) &&
                (branch === undefined || task.task.payload.branch === branch) &&
                (!filters.actions ||
                  filters.actions.includes(
                    task.routingRule.processor.action,
                  )) &&
                (!filters.sourceKinds ||
                  filters.sourceKinds.includes(
                    task.task.payload.context.source?.kind,
                  )) &&
                (!filters.candidateVersions ||
                  filters.candidateVersions.includes(
                    task.task.payload.context.source?.kind === "jenkins"
                      ? 2
                      : 1,
                  )) &&
                (!filters.phases ||
                  filters.phases.includes(task.executionPhase)) &&
                (task.task.payload.context.source?.kind !== "jenkins" ||
                  (body.triageVersion === 1 &&
                    filters.candidateVersions?.includes(2))) &&
                (task.proposal?.version !== 2 ||
                  task.executionPhase !== "execute" ||
                  (task.proposalSubmission?.workerId === workerId &&
                    task.proposalSubmission?.actorId === identity.id)) &&
                task.status.status === "pending" &&
                !task.lease &&
                !task.cancellationRequested &&
                !retryAncestors(state, task).some(
                  (parent) => parent.reconciliation?.status === "required",
                ) &&
                (task.executionPhase === "diagnose" ||
                  (task.executionPhase === "execute" &&
                    task.reviewState === "approved" &&
                    task.approvalFlow?.gates.every(
                      (gate) => gate.status === "approved",
                    ))),
            );
          let entry;
          for (const candidate of candidates) {
            if (candidate.task.payload.repo !== config.project.repo) continue;
            const executing = candidate.executionPhase === "execute";
            if (executing || proposalKind(candidate) === "code-change") {
              if (
                policy !== undefined &&
                !filters.sourceKinds?.includes("jenkins") &&
                candidate.task.payload.context.source?.kind === "jenkins" &&
                proposalKind(candidate) === "code-change"
              )
                continue;
              const denial =
                (executing
                  ? denyProtectedEdit(state, candidate, identity, at, "执行")
                  : undefined) ??
                denyRepairScope({
                  ...scope,
                  entry: candidate,
                  phase: executing ? "执行" : "诊断",
                });
              if (denial) {
                const { code, message } = denial.value;
                candidate.result = failureResult(candidate, code, message, at);
                candidate.status = {
                  ...candidate.status,
                  status: "failed",
                  completedAt: at,
                  message,
                };
                candidate.executionPhase = "done";
                candidate.revision += 1;
                continue;
              }
            }
            if (
              candidate.executionPhase === "execute" &&
              !hasRepairBaseline(candidate, candidate.evidence)
            ) {
              const message =
                "旧候选缺少有效分诊或基线复现证据，未发放执行租约，请人工核对后重试。";
              candidate.result = failureResult(
                candidate,
                "TRIAGE_MANUAL_REQUIRED",
                message,
                at,
              );
              candidate.status = {
                ...candidate.status,
                status: "failed",
                completedAt: at,
                message,
              };
              candidate.executionPhase = "done";
              candidate.revision += 1;
              audit(
                state,
                "repair-triage",
                message,
                identity,
                at,
                candidate.task.id,
                "warning",
                "jenkins.unverified-baseline.v1",
              );
              continue;
            }
            if (
              candidate.task.payload.context.source &&
              candidate.executionPhase === "diagnose"
            ) {
              // Older queued builds have verified provenance but no triage record.
              if (!candidate.findings) {
                recordRepairTriage(state, candidate, identity, at, audit);
                if (candidate.status.status === "failed")
                  candidate.revision += 1;
              }
              if (
                candidate.findings?.[0]?.repairability !==
                "requires-reproduction"
              ) {
                continue;
              }
            }
            if (
              candidate.executionPhase === "execute" &&
              candidate.proposal?.version === 2 &&
              integrationsEnv.HUB_QA_GATE_REQUIRED === "1"
            ) {
              if (
                (await advanced.gate(config.project, candidate)).verdict !==
                "pass"
              )
                continue;
            }
            entry = candidate;
            break;
          }
          if (!entry) {
            const incompatible =
              filters.sourceKinds?.includes("jenkins") &&
              body.triageVersion !== 1;
            return {
              changed: true,
              value: {
                task: null,
                ...(incompatible
                  ? {
                      reason: "TRIAGE_VERSION_REQUIRED",
                      message: "Jenkins 修复需要支持分诊版本 1 的执行器。",
                    }
                  : {}),
              },
            };
          }
          const repairPolicy =
            proposalKind(entry) === "code-change" ? policy : undefined;
          if (repairPolicy && entry.executionPhase === "diagnose")
            entry.repairBinding = binding(project, repairPolicy);
          entry.lease = {
            id: randomUUID(),
            phase: entry.executionPhase,
            workerId,
            actorId: identity.id,
            claimedAt: at,
            expiresAt: new Date(time.getTime() + leaseMs).toISOString(),
          };
          entry.status = {
            ...entry.status,
            status: "running",
            startedAt: entry.status.startedAt ?? at,
            message:
              entry.executionPhase === "execute"
                ? "执行器正在执行已批准的候选方案。"
                : "执行器正在诊断任务。",
          };
          entry.revision += 1;
          audit(
            state,
            "running",
            entry.status.message,
            identity,
            at,
            entry.task.id,
          );
          const value = {
            task: publicTask(entry),
            lease: {
              id: entry.lease.id,
              phase: entry.lease.phase,
              expiresAt: entry.lease.expiresAt,
            },
            context: {
              ...(traceQuality.enabled ? { qualityTraceVersion: 1 } : {}),
              safety: {
                ...copy(entry.safety),
                ...taskProtection(state, entry),
                ...(repairPolicy ? { repairPolicy } : {}),
              },
              rule: copy(entry.routingRule),
              monitoring: monitoringFor(config, state),
              ...(entry.lease.phase === "execute" &&
              entry.proposal?.version === 2 &&
              integrationsEnv.HUB_QA_GATE_REQUIRED === "1"
                ? { qaGateRequired: true }
                : {}),
              ...(entry.lease.phase === "diagnose" &&
              integrationsEnv.HUB_KNOWLEDGE_INJECTION === "1"
                ? {
                    knowledge: approvedKnowledge(
                      state.workbenchRecords,
                      config.project,
                      entry.task.payload.context.commitSha,
                      [
                        entry.title,
                        entry.task.type,
                        ...(entry.task.payload.files || []),
                      ].join(" "),
                      undefined,
                      { at, taskScope: entry.projectScope },
                    ),
                  }
                : {}),
            },
          };
          if (
            Buffer.byteLength(JSON.stringify(value)) > MAX_WORKER_RESPONSE_BYTES
          )
            fail(
              413,
              "CLAIM_TOO_LARGE",
              "领取响应超过执行器上限，未签发租约。",
            );
          return { changed: true, value };
        },
      );
      if (advanced.enabled && response.task && response.context?.knowledge) {
        if (project?.repo === response.task.task.payload.repo)
          void advanced
            .recordKnowledge(
              project,
              response.task.task.id,
              response.lease.id,
              response.context.knowledge,
            )
            .catch(() => {});
      }
      return response;
    },

    heartbeat(id, body, actor) {
      return workerMutation(actor, (state, config, identity, time) => {
        const entry = activeLease(state, id, body, identity, undefined, true);
        entry.lease.expiresAt = new Date(
          time.getTime() + leaseMs,
        ).toISOString();
        refreshWorker(state, entry, identity, time.toISOString());
        // Lease renewals do not invalidate a human task action's revision.
        return {
          changed: true,
          value: {
            message: "执行器租约已续期。",
            taskId: id,
            cancelRequested: entry.cancellationRequested,
            lease: {
              id: entry.lease.id,
              phase: entry.lease.phase,
              expiresAt: entry.lease.expiresAt,
            },
          },
        };
      });
    },

    contextBudget(id, body, actor) {
      return workerMutation(actor, (state, config, identity, time) => {
        const entry = budgetLease(state, id, body, identity);
        const { budget } = body;
        const reports = (entry.lease.contextBudget ??= []);
        const changed = isNewBudgetReport(entry, reports, budget);
        const value = { taskId: id, phase: budget.phase };
        if (!changed) return { changed, value };
        reports.push(copy(budget));
        audit(
          state,
          `context-budget-${budget.phase}`,
          budgetMessage(reports[0], budget),
          identity,
          time.toISOString(),
          id,
          budget.phase === "blocked" ? "warning" : "info",
          undefined,
          budget,
        );
        return { changed, value };
      });
    },

    proposal(id, body, actor) {
      return finishRun(id, body, actor, (state, config, identity, time) => {
        object(body);
        const existing = taskFor(state, id);
        if (body.submissionId !== undefined && existing.proposalSubmission) {
          const previous = existing.proposalSubmission;
          if (
            previous.submissionId === body.submissionId &&
            previous.actorId === identity.id &&
            (body.workerId === undefined ||
              previous.workerId === body.workerId) &&
            (!identity.workerId || identity.workerId === previous.workerId) &&
            previous.leaseId === body.leaseId
          ) {
            if (previous.fingerprint !== commandFingerprint("proposal", body))
              fail(
                409,
                "IDEMPOTENCY_CONFLICT",
                "此候选提交标识已用于不同内容。",
              );
            return { changed: false, value: copy(previous.response) };
          }
        }
        const entry = activeLease(state, id, body, identity, "diagnose");
        const reports = entry.lease.contextBudget;
        if (reports && reports.at(-1).phase !== "compacted")
          fail(
            422,
            "EVIDENCE_REQUIRED",
            "上下文预算检查未通过，不能提交候选。",
          );
        const candidate =
          body.candidate === undefined
            ? undefined
            : readCandidate(body.candidate, entry);
        if (entry.task.payload.context.source?.kind === "jenkins" && !candidate)
          fail(422, "CANDIDATE_MISMATCH", "Jenkins 来源需要 v2 候选。");
        if (candidate) {
          text(body.submissionId, 128);
          if (
            body.workerId !== undefined &&
            body.workerId !== entry.lease.workerId
          )
            fail(403, "WORKER_ID_MISMATCH", "候选提交的执行器与租约不一致。");
        }
        const kind = proposalKind(entry);
        if (kind === "code-change") {
          const denial = denyProtectedEdit(
            state,
            entry,
            identity,
            time.toISOString(),
            "提交",
            body,
          );
          if (denial) return denial;
          const outOfScope = denyRepairScope({
            state,
            project: config.project,
            entry,
            identity,
            at: time.toISOString(),
            audit,
            phase: "提交",
            submission: body,
          });
          if (outOfScope) return outOfScope;
        }
        let summary, diff, evidence;
        if (candidate) {
          try {
            ({ summary, diff, evidence } = normalizeCandidateV2(body));
            for (const item of diff) validateCandidatePathV2(item.path);
          } catch {
            invalid();
          }
          validatePaths(
            diff.map((item) => item.path),
            entry.safety,
          );
        } else {
          // v1 keeps its existing normalization and protocol behavior.
          summary = text(body.summary, 4000);
          diff =
            kind === "code-change"
              ? readDiff(body.diff, entry.safety)
              : actionDiff(body.diff);
          evidence = readEvidence(body.evidence);
        }
        if (kind === "code-change") requiredEvidence(evidence, entry.safety);
        else diagnosticEvidence(evidence);
        if (!hasRepairBaseline(entry, evidence))
          fail(
            422,
            "EVIDENCE_REQUIRED",
            "候选缺少有效分诊、基线复现证据或失败数与预算不符。",
          );
        const trace = readTrace(body.trace);
        const at = time.toISOString();
        refreshWorker(state, entry, identity, at);
        entry.diff = diff;
        entry.task.payload.files = diff.map((item) => item.path);
        entry.evidence = evidence;
        entry.proposal = {
          id: randomUUID(),
          kind,
          summary,
          submittedAt: at,
          contentHash: candidateHash(diff, evidence),
          ...(candidate ? { version: 2, candidate } : {}),
        };
        entry.proposal.contentHash = entryCandidateHash(entry);
        const response = {
          message: "已收到候选方案，等待代码审阅。",
          taskId: id,
          ...(candidate
            ? {
                proposal: {
                  id: entry.proposal.id,
                  version: 2,
                  contentHash: entry.proposal.contentHash,
                  candidate: copy(candidate),
                },
              }
            : {}),
        };
        if (candidate)
          entry.proposalSubmission = {
            submissionId: body.submissionId,
            actorId: identity.id,
            workerId: entry.lease.workerId,
            leaseId: entry.lease.id,
            fingerprint: commandFingerprint("proposal", body),
            response: copy(response),
          };
        entry.trace.push(...trace, {
          id: randomUUID(),
          title: "候选方案已校验",
          kind: "check",
          status: "completed",
          detail:
            kind === "code-change"
              ? "管理服务已校验必需检查证据、文件数量及保护路径。"
              : "管理服务已记录诊断证据，并确认操作方案不包含代码变更。",
        });
        entry.approvalFlow = {
          schemaVersion: 1,
          source: "server",
          round: 1,
          status: "pending",
          checks: {
            plan: { status: "completed", detail: summary, at },
            quality: {
              status: "completed",
              detail:
                kind === "code-change"
                  ? "执行器已回传全部必需检查的通过证据。"
                  : "诊断证据已记录，无代码变更，不代表检查通过。",
              at,
            },
            safety: {
              status: "completed",
              detail:
                kind === "code-change"
                  ? "管理服务已校验文件数量及保护路径。"
                  : "管理服务已确认操作方案不包含代码变更。",
              at,
            },
          },
          gates: createApprovalGates(),
          history: [],
        };
        history(
          entry,
          "submitted",
          "code-review",
          "候选方案已提交审批。",
          identity,
          at,
        );
        entry.reviewState = "pending";
        entry.executionPhase = "review";
        entry.status = {
          ...entry.status,
          status: "pending",
          message: "已收到候选方案，等待代码审阅。",
        };
        entry.revision += 1;
        delete entry.lease;
        audit(
          state,
          "proposal",
          "执行器已提交通过校验的候选方案，等待两级审批。",
          identity,
          at,
          id,
        );
        return {
          changed: true,
          value: response,
        };
      });
    },

    complete(id, body, actor) {
      return finishRun(id, body, actor, (state, config, identity, time) => {
        const context = receiptContext(state, id, body, identity, "complete");
        if (context.replay) return context.replay;
        const { entry, lease, fingerprint, late } = context;
        validateCompletionBinding(entry, body, lease);
        const at = time.toISOString();
        const result = receiptResult(body.result, entry, lease, {
          state,
          project: config.project,
          identity,
          at,
          audit,
        });
        const interrupted = late || entry.cancellationRequested;
        // Interrupted reports record facts only; they never authorize or resume an action.
        if (!interrupted) validateSuccessfulResult(result, entry, lease);
        const diagnosticFailure =
          !interrupted &&
          lease.phase === "diagnose" &&
          entry.findings &&
          !result.success;
        const manualTriage =
          diagnosticFailure && result.error.code === "TRIAGE_MANUAL_REQUIRED";
        const invalidTriage =
          diagnosticFailure && result.error.code === "TRIAGE_INPUT_INVALID";
        const reproduced =
          diagnosticFailure && hasRepairBaseline(entry, result.evidence);
        refreshWorker(state, entry, identity, at);
        entry.result = result;
        if (!late) {
          entry.status = {
            ...entry.status,
            status: entry.cancellationRequested
              ? "cancelled"
              : result.success
                ? result.action === "skipped"
                  ? "skipped"
                  : "completed"
                : "failed",
            completedAt: at,
            progress:
              !interrupted && result.success ? 100 : entry.status.progress,
            message: entry.cancellationRequested
              ? "执行已中断，回执已保存，请核对外部操作。"
              : result.success
                ? "执行器已报告执行成功。"
                : result.error.code === "PROTECTED_PATH"
                  ? "执行器报告已拦截受保护的路径。"
                  : "执行器已报告失败。",
          };
        } else {
          entry.status.message =
            "已补录迟到回执，任务终态保持不变，请核对外部操作。";
        }
        if (invalidTriage)
          entry.status.message = "执行器报告分诊输入与任务不符，请人工核对。";
        if (manualTriage)
          entry.status.message =
            "执行器报告基线检查异常，未生成候选，请人工核对运行环境。";
        if (
          (interrupted && lease.phase === "execute") ||
          (!result.success && lease.phase === "execute") ||
          (interrupted && hasSideEffects(result)) ||
          (!result.success && hasSideEffects(result))
        ) {
          markReconciliation(
            state,
            entry,
            "执行中断或失败，外部操作结果需要核对。",
            at,
            identity,
          );
        }
        entry.executionPhase = "done";
        entry.revision += 1;
        if (entry.cancellationRequested && !late)
          cancelFlow(entry, identity, at);
        const response = { message: entry.status.message, taskId: id };
        rememberReceipt(
          entry,
          "complete",
          fingerprint,
          lease,
          result,
          response,
          at,
        );
        delete entry.lease;
        audit(
          state,
          late ? "late-result" : entry.status.status,
          entry.status.message,
          identity,
          at,
          id,
          entry.reconciliation?.status === "required"
            ? "warning"
            : result.success
              ? "success"
              : "error",
          manualTriage
            ? "worker.baseline-execution-error.v1"
            : invalidTriage
              ? "worker.invalid-triage-input.v1"
              : reproduced
                ? "worker.baseline-reproduced.v1"
                : undefined,
        );
        return { changed: true, value: response };
      });
    },

    acknowledgeCancellation(id, body, actor) {
      return finishRun(id, body, actor, (state, config, identity, time) => {
        const context = receiptContext(state, id, body, identity, "cancelled");
        if (context.replay) return context.replay;
        const { entry, lease, fingerprint, late } = context;
        if (body.result !== undefined)
          validateCompletionBinding(entry, body, lease);
        if (!entry.cancellationRequested) conflict("此任务尚未请求取消。");
        const at = time.toISOString();
        const result =
          body.result === undefined
            ? undefined
            : receiptResult(body.result, entry, lease, {
                state,
                project: config.project,
                identity,
                at,
                audit,
              });
        refreshWorker(state, entry, identity, at);
        if (result) entry.result = result;
        else if (!entry.result)
          entry.result = failureResult(
            entry,
            "CANCELLED",
            "执行器已确认停止，未提供执行回执。",
            at,
          );
        if (!late) {
          entry.status = {
            ...entry.status,
            status: "cancelled",
            completedAt: at,
            message: "执行器已确认取消。",
          };
          cancelFlow(entry, identity, at);
        } else entry.status.message = "已补录取消确认，任务终态保持不变。";
        if (
          (!late || result) &&
          (lease.phase === "execute" || hasSideEffects(result))
        )
          markReconciliation(
            state,
            entry,
            "执行器已停止，请核对取消前可能发生的外部操作。",
            at,
            identity,
          );
        entry.executionPhase = "done";
        entry.revision += 1;
        const response = { message: entry.status.message, taskId: id };
        rememberReceipt(
          entry,
          "cancelled",
          fingerprint,
          lease,
          result,
          response,
          at,
        );
        delete entry.lease;
        audit(
          state,
          "cancelled",
          entry.status.message,
          identity,
          at,
          id,
          "warning",
        );
        return { changed: true, value: response };
      });
    },
  };
}
