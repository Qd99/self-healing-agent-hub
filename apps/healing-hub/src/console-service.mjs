import { idempotent, previousRequest } from "./console-requests.mjs";
import { createAdvancedStore } from "./advanced-store.mjs";
import { createTraceQuality } from "./trace-quality.mjs";
import { createWorkbenchService } from "./workbench-service.mjs";
import { createTestRetention } from "./test-retention-service.mjs";
import {
  createObservationBuffer,
  normalizeObservation,
} from "./workbench-observation.mjs";
import { projectOf } from "./workbench-records.mjs";
import { loadHealingIntegrations } from "./healing-integrations.mjs";
import { migrateVerificationPolicy } from "./github-verification.mjs";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createConsoleStore, HealingError } from "./console-store.mjs";
import { loadConsoleConfiguration } from "./console-config.mjs";
import { createDeliveryEvidenceReader } from "./delivery-evidence.mjs";
import {
  createMonitoringService,
  monitoringFor,
  validateMonitoringFindings,
} from "./monitoring-findings.mjs";
import {
  MAX_EVENTS,
  MAX_TASKS,
  PRIORITIES,
  ROUTE_ACTIONS,
  TASK_TYPES,
  activeLease,
  actorIdentity,
  branchName,
  checkConfigRevision,
  checkRevision,
  conflict,
  copy,
  createApprovalGates,
  fail,
  requireRepairBaseline,
  hasSideEffects,
  integer,
  invalid,
  list,
  member,
  object,
  publicTask,
  recordRepairTriage,
  retryAncestors,
  taskFor,
  text,
  validateProposal,
  validateStoredState,
} from "./console-domain.mjs";
import { createCiVerificationService } from "./ci-verification-service.mjs";
import {
  createPathProtection,
  initializePathPolicy,
  pathSnapshot,
  taskSafety,
} from "./protected-paths.mjs";
import { createWorkerProtocol, retireWorkerLeases } from "./worker-protocol.mjs";
import { autoloopOwns, createAutoloopDispatch, requireDocumentReconciliation, requireInferredDocumentReconciliation, scanDocumentReviewReminders, settleInferredDocumentReviewReminders, validateAutoloopDispatches } from "./autoloop-dispatch.mjs";
import { createReportObservation } from "./autoloop-report-observation.mjs";
import {
  createRepairPolicyService,
  validateRepairPolicies,
} from "./repair-policy.mjs";
import { denyRepairScope } from "./repair-scope.mjs";

const defaultRoot = fileURLToPath(new URL("../../../", import.meta.url));

function checkProjectScope(project, expected) {
  if (projectOf(project) !== expected)
    fail(403, "PROJECT_CHANGED", "项目已变化，请重新登录。");
}

/** Persistent control plane. Only authenticated workers provide execution evidence. */
export function createHealingService({
  rootDir = defaultRoot,
  dataDir,
  clock = () => new Date(),
  leaseMs = 60000,
  maxBytes,
  integrationsConfig,
  integrationsFetch = globalThis.fetch,
  integrationsEnv = process.env,
  grafanaWebhookSecret = "",
  autoloopReport,
  deliveryEvidenceProvider,
  managementIdentity = () => undefined,
} = {}) {
  const root = resolve(rootDir);
  const reportDispatch = createAutoloopDispatch(autoloopReport, { markReconciliation, audit });
  let recoveredReports = false;
  const advanced = createAdvancedStore({
    dataDir: dataDir ?? join(root, ".healing"),
    env: integrationsEnv,
    clock,
  });
  const observations = createObservationBuffer();
  let observing = 0;
  const sessionScope = () => managementIdentity()?.projectScope;
  const mutationScopes = new WeakMap();
  async function loadConfig() {
    const config = await loadConsoleConfiguration(root);
    const expected = sessionScope();
    if (expected !== undefined) checkProjectScope(config.project, expected);
    return config;
  }
  const integrations = () =>
    loadHealingIntegrations({
      rootDir: root,
      config: integrationsConfig,
      fetchImpl: integrationsFetch,
      env: integrationsEnv,
      clock,
    });
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1 || leaseMs > 3600000)
    throw new TypeError(
      "leaseMs must be a positive duration of at most one hour.",
    );
  const store = createConsoleStore({
    sharedState: integrationsEnv.HEALING_SHARED_STATE === "1",
    dataDir: dataDir ?? join(root, ".healing"),
    maxBytes,
    initialState: {
      schemaVersion: 1,
      revision: 0,
      configRevisions: { rules: 0, monitoring: 0 },
      tasks: [],
      activity: [],
      ruleOverrides: [],
      workers: [],
      requests: [],
      monitoring: null,
    },
    validate(state) {
      validateStoredState(state);
      validateMonitoringFindings(state);
      validateAutoloopDispatches(state);
      validateRepairPolicies(state);
    },
    assertWritable(state) {
      if (
        state.tasks.length >= MAX_TASKS ||
        state.activity.length >= MAX_EVENTS ||
        state.requests.length >= 50000 ||
        state.workers.length >= 1000
      )
        fail(503, "STORE_FULL", "持久状态已达到容量上限。");
    },
    migrate(state) {
      if (state && state.pathPolicies === undefined) state.pathPolicies = [];
      if (state && state.configRevisions === undefined)
        state.configRevisions = {
          rules: state.revision,
          monitoring: state.revision,
        };
      for (const entry of state?.tasks ?? []) {
        if (entry.verificationPolicy) {
          const stored = entry.verificationPolicy;
          const compatible = migrateVerificationPolicy(stored);
          // Preserve the actual old policy before a compatibility conversion.
          // This is historical data, never an import receipt.
          if ((!compatible || compatible.hashDerivedByMigration) &&
              stored.hashDerivedByMigration === undefined && !Object.hasOwn(entry, "legacyVerificationPolicy"))
            entry.legacyVerificationPolicy = stored;
          entry.verificationPolicy = compatible;
        }
      }
      for (const entry of state?.tasks ?? []) {
        if (!["failed", "cancelled"].includes(entry.status?.status)) continue;
        // Repair terminal retries saved by the older hold path without reopening
        // gates or altering recorded approvals and proposal evidence.
        if (
          entry.status.status === "cancelled" &&
          entry.blockedByReconciliation &&
          (entry.reviewState !== undefined ||
            ["pending", "approved"].includes(entry.approvalFlow?.status))
        )
          cancelFlow(
            entry,
            { name: "管理服务" },
            entry.status.completedAt ?? entry.blockedByReconciliation.at,
            { allowFullHistory: true },
          );
        const expired =
          (!entry.receipts?.length &&
            entry.result?.error?.code === "LEASE_EXPIRED") ||
          state.activity?.some(
            (event) =>
              event.taskId === entry.task.id &&
              event.action === "failed" &&
              event.message ===
                "执行器租约已过期，执行结果未知；请确认外部变更后再重试。",
          );
        if (!entry.interruption) {
          if (expired) entry.interruption = "lease-expired";
          else if (entry.cancellationRequested)
            entry.interruption = "cancelled";
        }
        // Old stores have no retained lease. Infer uncertainty from saved facts,
        // never manufacture a lease or reinterpret an ordinary failed receipt.
        const executedCancellation =
          !entry.blockedByReconciliation &&
          entry.cancellationRequested &&
          (entry.terminalLease?.phase === "execute" ||
            entry.approvalFlow?.gates.every(
              (gate) => gate.status === "approved",
            ));
        // A retained diagnosis lease proves this expiry did not execute. Legacy
        // entries without a retained phase still require conservative review.
        const uncertainExpiry =
          expired && entry.terminalLease?.phase !== "diagnose";
        if (
          !entry.reconciliation &&
          (hasSideEffects(entry.result) ||
            uncertainExpiry ||
            executedCancellation)
        ) {
          requireInferredDocumentReconciliation(
            entry,
            "旧任务记录含外部变更或未知执行结果，请先核对。",
            entry.status.completedAt ?? entry.task.metadata.createdAt,
            now,
          );
        }
      }
      for (const entry of state?.tasks ?? []) {
        if (entry.reconciliation?.status === "required")
          holdRetryDescendants(state, entry, entry.reconciliation.updatedAt);
      }
    },
  });
  const now = () => {
    const value = new Date(clock());
    if (!Number.isFinite(value.getTime()))
      throw new TypeError("clock must provide a valid time.");
    return value;
  };
  const reportObservation = createReportObservation(reportDispatch.observer, { store, loadConfig, now, audit, scanDocumentReviewReminders });
  function audit(
    state,
    action,
    message,
    actor,
    at,
    taskId,
    level = "info",
    ruleId,
    contextBudget,
  ) {
    if (state.activity.length >= MAX_EVENTS)
      fail(503, "STORE_FULL", "操作记录已达到存储上限。");
    const scope = !taskId ? mutationScopes.get(state) ?? sessionScope() : undefined;
    state.activity.unshift({
      id: randomUUID(),
      at,
      action,
      message,
      actor: actor.name,
      level,
      ...(scope === undefined ? {} : { projectScope: scope }),
      ...(taskId ? { taskId } : {}),
      ...(ruleId ? { ruleId } : {}),
      ...(contextBudget ? { contextBudget: copy(contextBudget) } : {}),
    });
  }
  function holdRetryDescendants(
    state,
    origin,
    at,
    actor = { name: "管理服务" },
  ) {
    const held = [];
    for (const entry of state.tasks) {
      if (
        !["pending", "running"].includes(entry.status.status) ||
        !retryAncestors(state, entry).includes(origin) ||
        entry.blockedByReconciliation
      )
        continue;
      const reason = `来源任务 ${origin.task.id} 的外部结果需要重新核对，重试任务已停止，须核对后手动重试。`;
      entry.blockedByReconciliation = { taskId: origin.task.id, reason, at };
      entry.cancellationRequested = true;
      entry.status.message = reason;
      if (!entry.lease) {
        entry.status.status = "cancelled";
        entry.status.completedAt = at;
        entry.executionPhase = "done";
        cancelFlow(entry, actor, at, { allowFullHistory: true });
      } else entry.interruption = "cancelled";
      entry.revision += 1;
      held.push(entry);
    }
    return held;
  }

  function markReconciliation(state, entry, reason, at, actor) {
    requireDocumentReconciliation(entry, reason, at);
    for (const held of holdRetryDescendants(state, entry, at, actor))
      audit(
        state,
        "retry-interrupted",
        held.status.message,
        actor,
        at,
        held.task.id,
        "warning",
      );
  }
  function rulesFor(config, state) {
    return config.rules.map((rule) => ({
      ...copy(rule),
      enabled:
        state.ruleOverrides.find((item) => item.id === rule.id)?.enabled ??
        rule.enabled,
    }));
  }
  function storageFor(state, stored) {
    const usage = {
      bytes: stored.bytes,
      tasks: { used: state.tasks.length, limit: MAX_TASKS },
      activity: { used: state.activity.length, limit: MAX_EVENTS },
      requests: { used: state.requests.length, limit: 50000 },
      workers: { used: state.workers.length, limit: 1000 },
    };
    const full = Object.values(usage).some(({ used, limit }) => used >= limit);
    const reason = full ? "STORE_FULL" : (stored.failure?.code ?? null);
    return {
      status: reason ? "read-only" : "ready",
      reason,
      message: reason
        ? `${full ? "持久状态已达到容量上限。" : stored.failure.message}当前显示最后成功保存的状态；租约过期等变更可能尚未保存。请备份导出并恢复存储容量或可写权限。`
        : "持久状态可写。",
      usage,
    };
  }
  function snapshotFor(config, state, time, stored, scoped = Boolean(managementIdentity())) {
    const scope = projectOf(config.project);
    const tasks = scoped ? state.tasks.filter((entry) => entry.projectScope === scope) : state.tasks;
    const taskIds = scoped ? new Set(tasks.map((entry) => entry.task.id)) : null;
    const reportView = reportObservation.snapshot(state, scope, time);
    const storage = storageFor(state, stored);
    const paths = pathSnapshot(state, config);
    const writable = storage.status === "ready";
    const liveWorkers = state.workers.filter(
      (item) => time.getTime() - Date.parse(item.lastSeenAt) <= leaseMs,
    );
    return {
      apiVersion: 1,
      mode: "live",
      revision: state.revision,
      configRevisions: copy(state.configRevisions),
      storage,
      generatedAt: time.toISOString(),
      configSource: config.configSource,
      rulesSource: config.rulesSource,
      rulesVersion: config.rulesVersion,
      project: copy(config.project),
      ...paths,
      triggers: copy(config.triggers),
      integrations: copy(config.integrations.snapshot),
      ...(reportView ? { autoloopReportObservation: reportView } : {}),
      capabilities: {
        importCi: writable && config.integrations.snapshot.jenkins.configured,
        verifyResult:
          writable && config.integrations.snapshot.verification.configured,
        trigger: writable && config.triggers.manual?.enabled !== false,
        cancel: writable,
        retry: writable,
        approve: writable,
        ...(paths.protectedPathChange
          ? { approveProtectedPaths: writable }
          : {}),
        updateRules: writable,
        updateMonitoring: writable,
        reconcile: writable,
      },
      engines: config.engines.map((engine) => {
        const connected = liveWorkers.some(
          (item) => item.engineId === engine.id,
        );
        return {
          ...copy(engine),
          implemented: connected,
          status: connected
            ? tasks.some(
                (entry) =>
                  entry.engineId === engine.id &&
                  entry.status.status === "running",
              )
              ? "running"
              : "idle"
            : "unavailable",
          message: connected
            ? "已认证的执行器近期已连接管理服务。"
            : "此引擎暂无已认证的在线执行器。",
        };
      }),
      rules: rulesFor(config, state),
      rulesOverridden: state.ruleOverrides.length > 0,
      monitoring: monitoringFor(config, state),
      monitoringSource: state.monitoring === null ? "configuration" : "saved",
      tasks: tasks.map((entry) => {
        const observation = observations.read(entry.task.id);
        return {
          ...publicTask(entry),
          ...(observation.events.length ? { observation } : {}),
        };
      }),
      activity: copy(
        state.activity.filter(
          (event) =>
            (event.projectScope === undefined || event.projectScope === scope) &&
            (!scoped || (event.taskId ? taskIds.has(event.taskId) : event.projectScope === scope)),
        ),
      ),
    };
  }
  function history(entry, decision, nodeId, comment, actor, at) {
    const flow = entry.approvalFlow;
    if (flow.history.length >= 10000)
      fail(503, "STORE_FULL", "审批历史已达到存储上限。");
    flow.history.push({
      id: randomUUID(),
      round: flow.round,
      nodeId,
      decision,
      actor: actor.name,
      at,
      comment,
    });
  }
  function cancelFlow(entry, actor, at, { allowFullHistory = false } = {}) {
    if (!entry.approvalFlow) return;
    const flow = entry.approvalFlow;
    const nodeId =
      flow.gates.find((gate) => gate.status === "pending")?.id ?? "execute";
    flow.status = "cancelled";
    for (const gate of flow.gates)
      if (gate.status === "pending") gate.status = "blocked";
    // Retry safety transitions must not need an extra approval-history slot.
    // At capacity, their stop marker/status (and live audit) retain the reason.
    if (!allowFullHistory || flow.history.length < 10000)
      history(entry, "cancelled", nodeId, "任务已取消。", actor, at);
    delete entry.reviewState;
  }
  async function refreshState(time, config) {
    const failedAcks = reportDispatch.pendingAckFailures();
    const outcome = await store.transact(async (state) => {
      if (sessionScope() !== undefined) await loadConfig();
      let changed = initializePathPolicy(state, config);
      changed = reportDispatch.recover(state, time.toISOString(), !recoveredReports, failedAcks) || changed;
      changed = retireWorkerLeases(state, time, { audit, markReconciliation }) || changed;
      changed = settleInferredDocumentReviewReminders(state, config.project) || changed;
      return { changed };
    });
    recoveredReports = true;
    reportDispatch.clearAckFailures(outcome.state, failedAcks);
    return outcome;
  }
  async function mutate(actor, operation, includeSnapshot = true) {
    const identity = actorIdentity(actor);
    const config = await loadConfig();
    config.integrations = await integrations();
    const time = now();
    await refreshState(time, config);
    const outcome = await store.transact(async (state) => {
      mutationScopes.set(state, projectOf(config.project));
      if (sessionScope() === undefined) return operation(state, config, identity, time);
      await loadConfig();
      const result = operation(state, config, identity, time);
      if (!result?.then) return result;
      const settled = await result;
      await loadConfig();
      return settled;
    });
    // A denial with an audit record must commit before the API returns the error.
    if (outcome.value instanceof HealingError) throw outcome.value;
    return {
      ...outcome.value,
      ...(includeSnapshot
        ? {
            snapshot: await testRetention.withActivity(
              snapshotFor(config, outcome.state, time, outcome.storage),
            ),
          }
        : {}),
    };
  }
  const workerMutation = (actor, operation) => mutate(actor, operation, false);
  async function replayRequest(body, actor, matches) {
    const identity = actorIdentity(actor);
    const id = text(body.requestId, 128);
    const { state, storage } = await store.inspect();
    const previous = previousRequest(state, id, identity);
    if (!previous) return;
    if (previous.result.taskId && sessionScope() !== undefined) managementTask(state, previous.result.taskId);
    const config = await loadConfig();
    config.integrations = await integrations();
    if (!matches(previous, state, config)) return;
    return {
      ...previous.result,
      snapshot: snapshotFor(config, state, now(), storage),
    };
  }
  function route(config, state, type, retryCount) {
    const rule = rulesFor(config, state).find((item) => {
      if (
        !item.enabled ||
        (item.match.taskType && item.match.taskType !== type)
      )
        return false;
      return Object.entries(item.match["context.retryCount"] ?? {}).every(
        ([operator, value]) =>
          ({
            $lt: retryCount < value,
            $lte: retryCount <= value,
            $gt: retryCount > value,
            $gte: retryCount >= value,
            $eq: retryCount === value,
          })[operator] === true,
      );
    });
    if (!rule)
      fail(422, "NO_MATCHING_RULE", "没有已启用的路由规则匹配此任务。");
    if (reportDispatch.route(type, rule)) return rule;
    if (
      !config.engines.some((engine) => engine.id === rule.processor.engine) ||
      !ROUTE_ACTIONS.has(rule.processor.action)
    )
      fail(422, "INVALID_ROUTE", "匹配规则使用了不支持的引擎或操作。");
    return rule;
  }
  function newTask(state, config, input, actor, at, retryOf, trustedSource) {
    if (state.tasks.length >= MAX_TASKS)
      fail(503, "STORE_FULL", "任务记录已达到存储上限。");
    object(input);
    const title = text(input.title, 200);
    const type = member(input.type, TASK_TYPES);
    const priority = member(input.priority, PRIORITIES);
    const description = text(input.description ?? title, 10000, true);
    const branch = branchName(input.branch ?? config.project.defaultBranch);
    const retryCount = retryOf
      ? retryOf.task.payload.context.retryCount + 1
      : 0;
    integer(retryCount, 10000);
    const rule = route(config, state, type, retryCount);
    if (
      retryOf?.task.payload.context.source &&
      rule.processor.action !== "create-pr"
    )
      fail(422, "INVALID_ROUTE", "Jenkins 修复重试需要 create-pr 路由。");
    const id = randomUUID();
    const entry = {
      projectScope: retryOf ? retryOf.projectScope : projectOf(config.project),
      task: {
        id,
        type,
        priority,
        payload: {
          repo:
            retryOf?.task.payload.repo ??
            trustedSource?.repo ??
            config.project.repo,
          branch,
          files: [],
          errorDetails: { message: description },
          context: {
            retryCount,
            ...(retryOf ? { retryOf: retryOf.task.id } : {}),
            ...((retryOf?.task.payload.context.source ?? trustedSource)
              ? {
                  source: copy(
                    retryOf?.task.payload.context.source ?? trustedSource,
                  ),
                  commitSha: (
                    retryOf?.task.payload.context.source ?? trustedSource
                  ).commitSha,
                  ciJobUrl: (
                    retryOf?.task.payload.context.source ?? trustedSource
                  ).buildUrl,
                }
              : {}),
          },
        },
        metadata: {
          triggeredBy: "manual",
          triggeredAt: at,
          source: actor.id,
          createdAt: at,
        },
      },
      revision: 1,
      title,
      engineId: rule.processor.engine,
      status: {
        taskId: id,
        status: "pending",
        progress: 0,
        message: "已加入队列，等待已认证的执行器领取。",
      },
      trace: [
        {
          id: randomUUID(),
          title: "已接收任务",
          kind: "agent",
          status: "completed",
          detail: "任务已保存到持久队列。",
        },
      ],
      diff: [],
      routingRule: copy(rule),
      safety: taskSafety(state, config, retryOf),
      ...(retryOf?.verificationPolicy
        ? { verificationPolicy: copy(retryOf.verificationPolicy) }
        : trustedSource && config.integrations.policy
          ? { verificationPolicy: copy(config.integrations.policy) }
          : {}),
      executionPhase: "diagnose",
      cancellationRequested: false,
    };
    if (autoloopOwns(type)) reportDispatch.prepare(state, config.project, entry);
    state.tasks.unshift(entry);
    audit(
      state,
      retryOf ? "retry" : "trigger",
      retryOf ? "已创建重试任务，原记录已保留。" : "已创建任务并保存到队列。",
      actor,
      at,
      id,
    );
    recordRepairTriage(state, entry, actor, at, audit);
    return entry;
  }
  function managementTask(state, id) {
    const entry = taskFor(state, id);
    const scope = sessionScope();
    if (scope !== undefined && entry.projectScope !== scope)
      fail(404, "TASK_NOT_FOUND", "找不到指定任务。");
    return entry;
  }
  // Receipts predate project binding. Validate the referenced tasks on replay too.
  function scopedRequest(state, command, body, identity, operation, key) {
    const result = idempotent(state, command, body, identity, operation, key);
    if (result.value.taskId && sessionScope() !== undefined) managementTask(state, result.value.taskId);
    return result;
  }
  function actionOn(state, config, entry, action, body, actor, time) {
    object(body);
    const id = entry.task.id;
    checkRevision(body.expectedRevision, entry.revision);
    const at = time.toISOString();
    if (entry.engineDispatch || (action === "retry" && autoloopOwns(entry.task.type)))
      conflict(entry.engineDispatch?.mappingStatus === "completed"
        ? "只读报告已核验，不可重派或撤回。"
        : "只读报告的外部运行结果尚无可信接管或撤回路径，请人工核对。");
    if (action === "retry") {
      if (!["failed", "cancelled"].includes(entry.status.status))
        conflict("只有失败或已取消的任务可以重试。");
      if (
        [entry, ...retryAncestors(state, entry)].some(
          (item) => item.reconciliation?.status === "required",
        )
      )
        fail(
          409,
          "RECONCILIATION_REQUIRED",
          "请先核对外部执行结果，再创建重试任务。",
        );
      const next = newTask(
        state,
        config,
        {
          title: entry.title,
          type: entry.task.type,
          priority: entry.task.priority,
          description: entry.task.payload.errorDetails.message,
          branch: entry.task.payload.branch,
        },
        actor,
        at,
        entry,
      );
      entry.revision += 1;
      return { message: "重试任务已创建。", taskId: next.task.id };
    }
    if (action !== "cancel") invalid();
    if (
      !["pending", "running"].includes(entry.status.status) ||
      entry.cancellationRequested
    )
      conflict("当前状态下无法取消此任务。");
    entry.revision += 1;
    if (entry.lease) {
      entry.cancellationRequested = true;
      entry.interruption = "cancelled";
      entry.status.message = "已请求取消，等待执行器确认。";
    } else {
      entry.status = {
        ...entry.status,
        status: "cancelled",
        completedAt: at,
        message: "任务已在执行前取消。",
      };
      entry.executionPhase = "done";
      cancelFlow(entry, actor, at);
    }
    audit(state, "cancel", entry.status.message, actor, at, id, "warning");
    return { message: entry.status.message, taskId: id };
  }
  const { registerBuild, ...ciVerification } = createCiVerificationService({
    idempotent: scopedRequest,
    managementTask,
    replayRequest,
    clock: now,
    loadConfig,
    integrations,
    mutate,
    newTask,
    audit,
  });
  const { approveProtectedPaths, denyProtectedEdit } = createPathProtection({
    audit,
    mutate,
  });
  const traceQuality = createTraceQuality({
    primary: store,
    dataDir: dataDir ?? join(root, ".healing"),
    env: integrationsEnv,
    clock: now,
    enabled: advanced.enabled,
  });
  const workerProtocol = createWorkerProtocol({
    traceQuality,
    leaseMs,
    integrationsEnv,
    advanced,
    workerMutation,
    denyProtectedEdit,
    monitoringFor,
    audit,
    history,
    cancelFlow,
    markReconciliation,
  });
  const testRetention = createTestRetention({
    dataDir: dataDir ?? join(root, ".healing"),
    maxBytes,
    loadConfig,
    audit,
    now,
    enabled: advanced.enabled,
    sharedState: integrationsEnv.HEALING_SHARED_STATE === "1",
  });
  return {
    advanced,
    testRetention,
    reportObservation,
    traceQuality,
    repairPolicy: createRepairPolicyService({
      store,
      loadConfig,
      mutate,
      audit,
    }),
    async advancedProject() {
      return (await loadConfig()).project;
    },
    async enqueueAdvanced(body) {
      object(body);
      const config = await loadConfig(),
        p = advanced.profiles().find((x) => x.id === body.profile);
      if (!p) fail(422, "ADVANCED_PROFILE_UNAVAILABLE", "执行配置未启用。");
      let binding = null;
      if (p.kind === "red-green") {
        const entry = managementTask(await store.read(), body.taskId);
        if (
          entry.task.payload.repo !== config.project.repo ||
          entry.proposal?.version !== 2 ||
          !entry.proposal.candidate ||
          !entry.approvalFlow
        )
          fail(422, "ADVANCED_CANDIDATE_REQUIRED", "需要当前项目的 v2 候选。");
        binding = {
          taskId: entry.task.id,
          proposalId: entry.proposal.id,
          contentHash: entry.proposal.contentHash,
          baseSha: entry.proposal.candidate.baseCommitSha,
          treeSha: entry.proposal.candidate.treeSha,
          patchSha256: entry.proposal.candidate.patchSha256,
          round: entry.approvalFlow.round,
        };
      }
      return advanced.enqueue(
        config.project,
        body.profile,
        binding,
        body.requestId,
      );
    },
    async checkAdvancedGate(id, body, actor) {
      const state = await store.read(),
        entry = activeLease(state, id, body, actorIdentity(actor), "execute");
      if (autoloopOwns(entry.task.type)) conflict("旧文档任务不再获得 Worker 执行授权。");
      if (Date.parse(entry.lease.expiresAt) <= now().getTime())
        conflict("执行器租约已过期。");
      const config = await loadConfig();
      if (entry.task.payload.repo !== config.project.repo)
        conflict("任务仓库已变化。");
      return advanced.gate(config.project, entry);
    },
    async observe(id, body, actor) {
      object(body);
      const event = normalizeObservation(body.event);
      if (observing >= 4) fail(429, "OBSERVATION_BUSY", "观测缓冲繁忙。");
      observing++;
      try {
        const identity = actorIdentity(actor),
          state = await store.read(),
          time = now();
        const entry = activeLease(state, id, body, identity, undefined, true);
        if (
          entry.lease.workerId !== body.workerId ||
          Date.parse(entry.lease.expiresAt) <= time.getTime()
        )
          conflict("执行器租约无效或已过期。");
        const accepted = observations.add(
          id,
          entry.lease,
          event,
          time.toISOString(),
        );
        let durable = false;
        if (advanced.enabled) {
          try {
            const config = await loadConfig();
            if (config.project.repo === entry.task.payload.repo) {
              await advanced.persistWorker(
                config.project,
                id,
                entry.lease,
                event,
                time.toISOString(),
              );
              durable = true;
            }
          } catch {
            /* Observability failure cannot mutate the authoritative task. */
          }
        }
        return { accepted, completeness: "partial", durable };
      } finally {
        observing--;
      }
    },
    ...createWorkbenchService({
      store,
      loadConfig,
      now,
      mutate,
      audit,
      maxBytes,
      dataDir: dataDir ?? join(root, ".healing"),
    }),
    ...ciVerification,
    async readDelivery(projectScope) {
      const { project } = await loadConfig();
      checkProjectScope(project, projectScope);
      const state = await store.readCommitted();
      const generatedAt = now().toISOString();
      const evidence = createDeliveryEvidenceReader(deliveryEvidenceProvider, generatedAt);
      const tasks = [];
      for (const entry of state.tasks) {
        if (entry.projectScope !== projectScope) continue;
        const row = publicTask(entry);
        tasks.push({ ...row, deliveryEvidence: await evidence(entry, row) });
      }
      checkProjectScope((await loadConfig()).project, projectScope);
      return { view: "delivery", mode: "live", project, revision: state.revision, generatedAt,
        storage: { status: "read-only" }, tasks };
    },
    async snapshot(projectScope) {
      const config = await loadConfig();
      if (projectScope !== undefined) checkProjectScope(config.project, projectScope);
      config.integrations = await integrations();
      const time = now();
      let outcome;
      try {
        outcome = await refreshState(time, config);
      } catch (error) {
        if (!["STORE_FULL", "STORE_WRITE_ERROR"].includes(error.code))
          throw error;
        // Read the committed state, never the discarded expiry transaction.
        outcome = await store.inspect();
      }
      const data = await testRetention.withActivity(
        snapshotFor(config, outcome.state, time, outcome.storage, projectScope !== undefined || Boolean(managementIdentity())),
      );
      if (projectScope !== undefined) checkProjectScope((await loadConfig()).project, projectScope);
      return data;
    },
    async trigger(body, actor) {
      let ticket;
      const result = await mutate(actor, (state, config, identity, time) =>
        scopedRequest(state, "trigger", body, identity, () => {
          if (config.triggers.manual?.enabled === false)
            fail(403, "TRIGGER_DISABLED", "手动创建任务已停用。");
          const entry = newTask(state, config, body, identity, time.toISOString());
          ticket = reportDispatch.ticket(entry);
          return {
            changed: true,
            value: { message: "任务已创建。", taskId: entry.task.id },
          };
        }, reportDispatch.replayKey(state, config.project, body, identity)),
      );
      if (!ticket) return result;
      const ack = await reportDispatch.send(ticket, async () => projectOf((await loadConfig()).project));
      try {
        return await mutate(actor, (state, config, identity, time) => ({
          changed: reportDispatch.acknowledge(state, config.project, ticket, ack, identity, time.toISOString()),
          value: { message: result.message, taskId: result.taskId },
        }));
      } catch (error) {
        reportDispatch.rememberAckFailure(ticket);
        throw error;
      }
    },
    taskAction(id, action, body, actor) {
      return mutate(actor, (state, config, identity, time) => {
        const entry = managementTask(state, id);
        return scopedRequest(state, `${action}:${id}`, body, identity, () => ({
          changed: true,
          value: actionOn(state, config, entry, action, body, identity, time),
        }));
      });
    },
    reconcile(id, body, actor) {
      return mutate(actor, (state, config, identity, time) => {
        const entry = managementTask(state, id);
        const docTask = autoloopOwns(entry.task.type);
        const docScope = docTask ? entry.projectScope : undefined;
        if (docTask && docScope !== projectOf(config.project))
          conflict("文档任务核对不属于当前项目。");
        const message = docTask
          ? `核对结论已保存；${entry.engineDispatch ? "只读报告" : "旧文档任务"}仍不可重派，待后续核验。`
          : "核对结论已保存，可按实际情况重新尝试。";
        const response = scopedRequest(state, `reconcile:${id}`, body, identity, () => {
          checkRevision(body.expectedRevision, entry.revision);
          if (
            !["failed", "cancelled"].includes(entry.status.status) ||
            entry.reconciliation?.status !== "required"
          )
            conflict("当前任务没有待核对的外部执行结果。");
          const outcome = member(
            body.outcome,
            new Set(["no-changes", "changes-recorded"]),
          );
          const note = text(body.note, 1000);
          if (
            outcome === "no-changes" &&
            (hasSideEffects(entry.result) ||
              entry.receipts?.some((receipt) => hasSideEffects(receipt.result)))
          )
            fail(
              422,
              "RECONCILIATION_MISMATCH",
              "已有回执记录外部变更，请选择已记录变更并说明核对结果。",
            );
          const at = time.toISOString();
          const resolution = { outcome, note, actor: identity.name, at };
          const previous = entry.reconciliation.history ?? [];
          if (previous.length >= 100)
            fail(409, "RECONCILIATION_LIMIT", "核对记录已达到上限。");
          entry.reconciliation = {
            ...entry.reconciliation,
            status: "resolved",
            updatedAt: at,
            resolution,
            history: [...previous, copy(resolution)],
          };
          entry.revision += 1;
          audit(
            state,
            "reconciled",
            "管理员已记录外部执行结果核对结论。",
            identity,
            at,
            id,
          );
          return {
            changed: true,
            value: {
              taskId: id,
              message,
            },
          };
        }, docScope);
        if (docTask) response.value.message = message;
        return response;
      });
    },
    bulk(body, actor) {
      object(body);
      member(body.type, new Set(["cancel", "retry"]));
      const items = list(body.items, 100, (item) => {
        object(item);
        return { id: text(item.id, 100), revision: integer(item.revision) };
      });
      if (
        !items.length ||
        new Set(items.map((item) => item.id)).size !== items.length
      )
        invalid();
      return mutate(actor, (state, config, identity, time) => {
        const targets = new Map(state.tasks.map((entry) => [entry.task.id, entry]));
        const scope = sessionScope();
        if (scope !== undefined && items.some(({ id }) => targets.has(id) && targets.get(id).projectScope !== scope))
          fail(404, "TASK_NOT_FOUND", "找不到指定任务。");
        return scopedRequest(state, "bulk", body, identity, () => {
          const report = {
            type: body.type,
            requested: items.length,
            applied: [],
            skipped: [],
          };
          for (const item of items) {
            const entry = targets.get(item.id);
            const title = entry?.title ?? item.id;
            try {
              const result = actionOn(
                state,
                config,
                entry ?? taskFor(state, item.id),
                body.type,
                { expectedRevision: item.revision },
                identity,
                time,
              );
              report.applied.push({
                id: item.id,
                title,
                ...(body.type === "retry" ? { newId: result.taskId } : {}),
              });
            } catch (error) {
              if (!(error instanceof HealingError) || error.status >= 500)
                throw error;
              report.skipped.push({
                id: item.id,
                title,
                reason: error.message,
                code: error.code,
              });
            }
          }
          return {
            changed: report.applied.length > 0,
            value: {
              message: `已处理 ${report.applied.length} 项任务，跳过 ${report.skipped.length} 项。`,
              report,
            },
          };
        });
      });
    },
    decide(id, body, actor) {
      return mutate(actor, async (state, config, identity, time) => {
        object(body);
        const entry = managementTask(state, id);
        checkRevision(body.expectedRevision, entry.revision);
        const decision = member(
          body.decision,
          new Set(["approve", "reject", "resubmit"]),
        );
        if (autoloopOwns(entry.task.type) && decision !== "reject")
          conflict("旧文档修改方案不再获得执行授权。");
        const flow = entry.approvalFlow;
        if (
          !flow ||
          !Number.isSafeInteger(body.round) ||
          body.round !== flow.round
        )
          conflict("审批轮次已变化，或当前没有可处理的审批。");
        const comment = text(body.comment ?? "", 500, decision === "approve");
        const at = time.toISOString();
        if (decision !== "reject") {
          const denial =
            denyProtectedEdit(state, entry, identity, at, "审批") ??
            denyRepairScope({
              state,
              entry,
              project: config.project,
              identity,
              at,
              audit,
              phase: "审批",
            });
          if (denial) return denial;
        }
        validateProposal(entry);
        if (decision === "resubmit") {
          if (flow.status !== "rejected" || entry.status.status !== "cancelled")
            conflict("只有已拒绝的方案可以重新发起审批。");
          requireRepairBaseline(entry);
          flow.round += 1;
          flow.status = "pending";
          flow.gates = createApprovalGates();
          entry.reviewState = "pending";
          entry.status.status = "pending";
          entry.executionPhase = "review";
          entry.cancellationRequested = false;
          delete entry.status.completedAt;
          history(entry, "resubmitted", "code-review", comment, identity, at);
        } else {
          if (
            flow.status !== "pending" ||
            entry.reviewState !== "pending" ||
            entry.status.status !== "pending" ||
            entry.executionPhase !== "review"
          )
            conflict("此任务当前没有待处理的审批关卡。");
          const index = flow.gates.findIndex(
            (gate) => gate.status === "pending",
          );
          if (
            index < 0 ||
            flow.gates[index].id !== body.nodeId ||
            flow.gates
              .slice(0, index)
              .some((gate) => gate.status !== "approved")
          )
            conflict("审批节点已变化或尚未解锁。");
          if (decision === "approve") requireRepairBaseline(entry);
          if (
            decision === "approve" &&
            index === flow.gates.length - 1 &&
            entry.proposal?.version === 2 &&
            integrationsEnv.HUB_QA_GATE_REQUIRED === "1"
          ) {
            const result = await advanced.gate(config.project, entry);
            if (result.verdict !== "pass")
              fail(
                422,
                "QA_GATE_BLOCKED",
                result.reason || "独立 QA 门禁未通过。",
              );
          }
          const gate = flow.gates[index];
          gate.status = decision === "approve" ? "approved" : "rejected";
          gate.actor = identity.name;
          gate.decidedAt = at;
          gate.comment = comment;
          history(
            entry,
            decision === "approve" ? "approved" : "rejected",
            gate.id,
            comment,
            identity,
            at,
          );
          if (decision === "reject") {
            flow.status = "rejected";
            for (const later of flow.gates.slice(index + 1))
              later.status = "blocked";
            entry.reviewState = "rejected";
            entry.status.status = "cancelled";
            entry.status.completedAt = at;
            entry.executionPhase = "done";
          } else if (index === 0) flow.gates[1].status = "pending";
          else {
            flow.status = "approved";
            entry.reviewState = "approved";
            entry.executionPhase = "execute";
          }
        }
        entry.revision += 1;
        entry.status.message =
          decision === "reject"
            ? "候选方案已拒绝，后续执行已阻止。"
            : flow.status === "approved"
              ? "候选方案已通过审批，等待执行器领取。"
              : "等待下一项审批决定。";
        audit(
          state,
          decision === "resubmit" ? "resubmit-approval" : `${decision}-gate`,
          entry.status.message,
          identity,
          at,
          id,
          decision === "reject" ? "warning" : "info",
        );
        return {
          changed: true,
          value: { message: entry.status.message, taskId: id },
        };
      });
    },
    approveProtectedPaths,
    toggleRule(id, body, actor) {
      return mutate(actor, (state, config, identity, time) => {
        object(body);
        checkConfigRevision(body, state, "rules");
        if (typeof body.enabled !== "boolean") invalid();
        if (!config.rules.some((rule) => rule.id === id))
          fail(404, "RULE_NOT_FOUND", "找不到指定规则。");
        const current = state.ruleOverrides.find((item) => item.id === id);
        if (current) current.enabled = body.enabled;
        else state.ruleOverrides.push({ id, enabled: body.enabled });
        state.configRevisions.rules += 1;
        audit(
          state,
          "toggle-rule",
          body.enabled ? "已启用路由规则。" : "已停用路由规则。",
          identity,
          time.toISOString(),
          undefined,
          "info",
          id,
        );
        return { changed: true, value: { message: "路由规则已保存。" } };
      });
    },
    ...createMonitoringService({
      store, loadConfig, integrations, mutate, registerBuild, audit,
      env: integrationsEnv, secret: grafanaWebhookSecret, now, maxBytes,
    }),
    ...workerProtocol,
    close: async () => {
      await reportObservation.close();
      await Promise.all([
        store.close(),
        advanced.close(),
        testRetention.close(),
        traceQuality.close(),
      ]);
    },
  };
}
