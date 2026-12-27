import { randomUUID } from "node:crypto";
import { conflict, copy, fail, invalid, requireReconciliation, taskFor, text, UUID } from "./console-domain.mjs";
import { previousRequest } from "./console-requests.mjs";
import { projectOf } from "./workbench-records.mjs";
import {
  confirmsReportBinding,
  normalizeReportObserver,
  reportRunKey,
  validateReportHealth,
  validateReportObservation,
} from "./autoloop-report-observation.mjs";

const engine = "autoloop";
const action = "report";
const maxMappings = 2000;
const maxInFlight = 50;
const statuses = new Set(["intent", "received", "unrouted", "unknown", "completed"]);
const mappingKeys = new Set(["schemaVersion", "dispatchId", "projectScope", "projectId", "taskId", "attempt", "engine", "action", "sourceId", "expectedRule", "eventId", "generation", "engineInstanceId", "sourceSeq", "lastAck", "cursor", "mappingStatus", "createdAt"]);
const observationFields = new Set([...mappingKeys, "ruleDigest", "observation"]);
const terminalFields = new Set([...observationFields, "terminal"]);
const bindingFields = [
  "schemaVersion", "dispatchId", "projectScope", "taskId", "attempt",
  "sourceId", "expectedRule", "generation", "eventId", "engineInstanceId", "ruleDigest",
];
const sameDispatch = (actual, expected) =>
  !!actual && !!expected && bindingFields.every((key) => actual[key] === expected[key]);
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const timestamp = (value) => typeof value === "string" && Number.isFinite(Date.parse(value));
const sourceName = (value) => typeof value === "string" && /^[a-z][a-z0-9-]*$/.test(value);
const eventIdFor = (projectId, dispatchId) => `hub:${projectId}:${dispatchId}`;
const validEventId = (id) => id.isWellFormed() && [...id].length <= 200;

export const autoloopOwns = (type) => type === "doc-outdated";

const reviewDelay = 48 * 60 * 60 * 1000;
const stagedReviewBases = new Map([
  ["legacy-inferred-pending", "legacy-inferred"],
  ["legacy-first-observed-pending", "legacy-first-observed"],
]);

function trustedReviewScope(entry) {
  if (!autoloopOwns(entry.task.type) || typeof entry.projectScope !== "string") return;
  try {
    const pair = JSON.parse(entry.projectScope);
    if (Array.isArray(pair) && pair.length === 2 && typeof pair[0] === "string" && pair[0].trim() &&
        pair[1] === entry.task.payload.repo && projectOf({ id: pair[0], repo: pair[1] }) === entry.projectScope)
      return entry.projectScope;
  } catch {
    return;
  }
}

function newReviewReminder(since, basis) {
  if (timestamp(since))
    return { schemaVersion: 1, requiredSince: new Date(since).toISOString(), basis, warnedAt: null };
}

export function requireInferredDocumentReconciliation(entry, reason, at, now) {
  requireReconciliation(entry, reason, at);
  if (!trustedReviewScope(entry) || entry.documentReviewReminder) return;
  // The loader synthesized updatedAt: creation is not a recorded review fact.
  const actualTimes = [entry.status.completedAt, entry.result?.timings?.completedAt,
    ...(Array.isArray(entry.receipts) ? entry.receipts.map((receipt) => receipt?.receivedAt) : [])];
  const latest = actualTimes.filter(timestamp).reduce((max, value) => Math.max(max, Date.parse(value)), -Infinity);
  entry.documentReviewReminder = Number.isFinite(latest)
    ? newReviewReminder(new Date(latest).toISOString(), "legacy-inferred-pending")
    : newReviewReminder(now().toISOString(), "legacy-first-observed-pending");
}

function stabilizeInferredReviewReminder(reminder) {
  const basis = stagedReviewBases.get(reminder?.basis);
  if (!basis) return false;
  reminder.basis = basis;
  return true;
}

export function settleInferredDocumentReviewReminders(state, project) {
  const scope = projectOf(project);
  let changed = false;
  for (const entry of state.tasks)
    if (trustedReviewScope(entry) === scope && entry.reconciliation?.status === "required")
      changed = stabilizeInferredReviewReminder(entry.documentReviewReminder) || changed;
  return changed;
}

export function requireDocumentReconciliation(entry, reason, at) {
  if (trustedReviewScope(entry) && ["failed", "cancelled"].includes(entry.status.status)) {
    const prior = entry.reconciliation;
    if (prior?.status !== "required")
      entry.documentReviewReminder = newReviewReminder(at, "first-required");
    else if (!entry.documentReviewReminder)
      entry.documentReviewReminder = newReviewReminder(prior.updatedAt, "legacy-updated-at");
    else stabilizeInferredReviewReminder(entry.documentReviewReminder);
  }
  requireReconciliation(entry, reason, at);
}

function validateReviewReminder(entry) {
  const reminder = entry.documentReviewReminder;
  if (reminder === undefined) return;
  const canonical = (value) => timestamp(value) && new Date(value).toISOString() === value;
  if (!autoloopOwns(entry.task.type) || !["required", "resolved"].includes(entry.reconciliation?.status) ||
      !timestamp(entry.reconciliation.updatedAt) || !["failed", "cancelled"].includes(entry.status.status) ||
      !reminder || typeof reminder !== "object" || Array.isArray(reminder) ||
      Object.keys(reminder).length !== 4 || reminder.schemaVersion !== 1 ||
      !canonical(reminder.requiredSince) ||
      !["first-required", "legacy-updated-at", ...stagedReviewBases.values(), ...stagedReviewBases.keys()].includes(reminder.basis) ||
      (reminder.warnedAt !== null && (stagedReviewBases.has(reminder.basis) || !canonical(reminder.warnedAt) ||
        Date.parse(reminder.warnedAt) - Date.parse(reminder.requiredSince) < reviewDelay)))
    invalid();
}

export function scanDocumentReviewReminders(state, project, time, audit) {
  const scope = projectOf(project), at = time.toISOString(), now = time.getTime();
  let changed = false;
  for (const entry of state.tasks) {
    const record = entry.reconciliation;
    if (trustedReviewScope(entry) !== scope || record?.status !== "required" ||
        !["failed", "cancelled"].includes(entry.status.status)) continue;
    if (!entry.documentReviewReminder) {
      const reminder = newReviewReminder(record.updatedAt, "legacy-updated-at");
      if (!reminder) continue;
      entry.documentReviewReminder = reminder;
      changed = true;
    }
    const reminder = entry.documentReviewReminder;
    changed = stabilizeInferredReviewReminder(reminder) || changed;
    if (reminder.warnedAt !== null || now < Date.parse(record.updatedAt) ||
        now - Date.parse(reminder.requiredSince) < reviewDelay) continue;
    const message = "文档任务已待管理员核对满 48 小时，请人工核对；不会自动重派。" + ({
      "legacy-updated-at": "首次时间未知，按旧记录更新时间保守估算。",
      "legacy-inferred": "首次时间未知，按旧回执或终态事实最近时间保守估算。",
      "legacy-first-observed": "首次时间未知且无可信完成时间，按首次本地观察时间保守估算。",
    }[reminder.basis] ?? "");
    audit(state, "autoloop-review-overdue", message, { name: "管理服务" }, at, entry.task.id, "warning");
    state.activity[0].projectScope = scope;
    reminder.warnedAt = at;
    changed = true;
  }
  return changed;
}

function mappings(state) {
  return state.tasks.filter((entry) => entry.engineDispatch !== undefined);
}

function matchesReportRoute(type, rule) {
  return autoloopOwns(type) && rule.match.taskType === type &&
    rule.processor.engine === engine && rule.processor.action === action;
}

const inFlight = (entries) => entries.filter((entry) => entry.engineDispatch?.mappingStatus !== "completed").length;

export function validateAutoloopDispatches(state) {
  validateReportHealth(state);
  const entries = mappings(state);
  if (entries.length > maxMappings || inFlight(entries) > maxInFlight) invalid();
  const dispatchIds = new Set(), sequences = new Set(), completedRuns = new Set();
  for (const entry of entries) {
    const m = entry.engineDispatch;
    const completed = m?.mappingStatus === "completed";
    const keys = m?.schemaVersion !== 2 ? mappingKeys : completed ? terminalFields : observationFields;
    if (!m || typeof m !== "object" || Array.isArray(m) ||
        Object.keys(m).length !== keys.size || Object.keys(m).some((key) => !keys.has(key)) ||
        ![1, 2].includes(m.schemaVersion) || typeof m.dispatchId !== "string" || !UUID.test(m.dispatchId) ||
        dispatchIds.has(m.dispatchId) || !autoloopOwns(entry.task.type) ||
        entry.engineId !== engine || !matchesReportRoute(entry.task.type, entry.routingRule) ||
        typeof m.projectId !== "string" || !m.projectId.trim() ||
        m.projectScope !== projectOf({ id: m.projectId, repo: entry.task.payload.repo }) ||
        m.projectScope !== entry.projectScope || m.taskId !== entry.task.id ||
        m.attempt !== entry.task.payload.context.retryCount ||
        m.engine !== engine || m.action !== action || !sourceName(m.sourceId) ||
        typeof m.expectedRule !== "string" || !m.expectedRule.trim() ||
        m.eventId !== eventIdFor(m.projectId, m.dispatchId) || !validEventId(m.eventId) ||
        (m.schemaVersion === 1 && (m.generation !== 1 || m.engineInstanceId !== null)) || m.cursor !== null ||
        !timestamp(m.createdAt) || !statuses.has(m.mappingStatus) || entry.lease ||
        entry.terminalLease || entry.proposal || entry.result || entry.cancellationRequested)
      invalid();
    if (m.schemaVersion === 2) validateReportObservation(m);
    const pending = ["intent", "received"].includes(m.mappingStatus);
    if (completed) {
      if (m.schemaVersion !== 2 || entry.status.status !== "completed" || entry.status.progress !== 100 ||
          entry.status.completedAt !== m.terminal.observedAt || entry.executionPhase !== "done" || entry.reconciliation)
        invalid();
      const runKey = reportRunKey(m, m.terminal.sourceRunId);
      if (completedRuns.has(runKey)) invalid();
      completedRuns.add(runKey);
    } else if (pending ? entry.status.status !== "pending" || entry.executionPhase !== "diagnose" :
        entry.status.status !== "failed" || entry.executionPhase !== "done" || !entry.reconciliation) invalid();
    dispatchIds.add(m.dispatchId);
    if (m.sourceSeq === null) {
      if (m.lastAck !== null || ["received", "unrouted", "completed"].includes(m.mappingStatus)) invalid();
    } else {
      const key = JSON.stringify([m.sourceId, m.sourceSeq]);
      if (!positive(m.sourceSeq) || sequences.has(key) ||
          !m.lastAck || Object.keys(m.lastAck).length !== 4 || m.lastAck.event !== m.sourceSeq ||
          typeof m.lastAck.duplicate !== "boolean" || !timestamp(m.lastAck.receivedAt) ||
          !["received", "unrouted", "unknown"].includes(m.lastAck.routing) ||
          m.mappingStatus === "intent" ||
          (m.mappingStatus !== "unknown" && m.lastAck.routing !== (completed ? "received" : m.mappingStatus)))
        invalid();
      sequences.add(key);
    }
  }
  for (const entry of state.tasks) {
    validateReviewReminder(entry);
    if ((entry.engineId === engine || entry.routingRule?.processor?.action === action) &&
        entry.engineDispatch === undefined) invalid();
  }
}

function ticketFor(entry) {
  return {
    mapping: copy(entry.engineDispatch),
    event: {
      id: entry.engineDispatch.eventId,
      type: entry.task.type,
      subject: entry.task.id,
      summary: entry.title,
      detail: [...entry.task.payload.errorDetails.message].slice(0, 4000).join(""),
    },
  };
}

function parseAck(response, expectedRule) {
  if (!response || !positive(response.event) ||
      typeof response.duplicate !== "boolean" ||
      !Array.isArray(response.routed) || !response.routed.every((rule) => typeof rule === "string") ||
      (response.paused !== undefined && (!Array.isArray(response.paused) ||
        !response.paused.every((rule) => typeof rule === "string"))))
    return null;
  const routing = response.routed.length === 0 ? "unrouted" :
    response.routed.length === 1 && response.routed[0] === expectedRule &&
      !response.paused?.length ? "received" : "unknown";
  return { event: response.event, duplicate: response.duplicate, routing };
}

/** An explicitly injected source boundary only. No environment tokens or network adapter. */
export function createAutoloopDispatch(report, { markReconciliation, audit }) {
  const configured = report !== undefined;
  if (configured && (!report || !sourceName(report.sourceId) ||
      typeof report.expectedRule !== "string" || !report.expectedRule.trim() ||
      typeof report.postEvent !== "function"))
    throw new TypeError("Invalid Autoloop report adapter.");
  const adapter = configured ? {
    sourceId: report.sourceId, expectedRule: report.expectedRule, postEvent: report.postEvent,
  } : null;
  const observer = normalizeReportObserver(report);
  const ackFailures = new Map();

  function uncertain(state, entry, status, at, actor, message) {
    entry.engineDispatch.mappingStatus = status;
    entry.status = { ...entry.status, status: "failed", completedAt: at, message };
    entry.executionPhase = "done";
    entry.revision += 1;
    markReconciliation(state, entry, message, at, actor);
    audit(state, "autoloop-dispatch-unknown", message, actor, at, entry.task.id, "warning");
  }

  return {
    observer,
    route(type, rule) {
      if (!autoloopOwns(type) && rule.processor.engine !== engine &&
          rule.processor.action !== action) return false;
      if (!matchesReportRoute(type, rule))
        fail(422, "INVALID_ROUTE", "仅文档过期任务可使用明确的 Autoloop 只读报告路由。");
      if (!adapter)
        fail(422, "AUTOLOOP_REPORT_UNAVAILABLE", "Autoloop 只读报告派发尚未配置。");
      return true;
    },

    replayKey(state, project, body, actor) {
      if (!autoloopOwns(body?.type)) return undefined;
      if (typeof body.requestId !== "string" || !body.requestId.trim())
        fail(422, "REPORT_REQUEST_ID_REQUIRED", "只读报告须提供请求标识。");
      const scope = projectOf(project);
      const prior = previousRequest(state, text(body.requestId, 128), actor);
      if (prior?.command === "trigger" && prior.result?.taskId &&
          taskFor(state, prior.result.taskId).projectScope !== scope)
        conflict("报告请求不属于当前项目。");
      return scope;
    },

    prepare(state, project, entry) {
      if (entry.projectScope !== projectOf(project))
        conflict("任务归属未确认，不能建立新的报告派发。");
      if (observer && observer.binding.projectScope !== entry.projectScope)
        fail(422, "INVALID_REPORT_BINDING", "当前项目与可信报告观察绑定不一致。");
      const entries = mappings(state);
      if (entries.length >= maxMappings || inFlight(entries) >= maxInFlight)
        fail(429, "AUTOLOOP_BACKPRESSURE", "只读报告待核对数量已达上限。");
      const dispatchId = randomUUID();
      const eventId = eventIdFor(project.id, dispatchId);
      if (!validEventId(eventId))
        fail(422, "INVALID_REPORT_EVENT_ID", "项目标识不能构成有效的 Autoloop 事件编号。");
      entry.engineDispatch = {
        schemaVersion: observer ? 2 : 1,
        dispatchId,
        projectScope: entry.projectScope,
        projectId: project.id,
        taskId: entry.task.id,
        attempt: entry.task.payload.context.retryCount,
        engine,
        action,
        sourceId: adapter.sourceId,
        expectedRule: adapter.expectedRule,
        eventId,
        generation: observer?.binding.generation ?? 1,
        engineInstanceId: observer?.binding.engineInstanceId ?? null,
        ...(observer ? { ruleDigest: observer.binding.ruleDigest, observation: null } : {}),
        sourceSeq: null,
        lastAck: null,
        cursor: null,
        mappingStatus: "intent",
        createdAt: entry.task.metadata.createdAt,
      };
      entry.status.message = "已保存只读报告意图，尚未确认外部收件。";
    },

    ticket(entry) {
      return entry.engineDispatch ? ticketFor(entry) : null;
    },

    async send(ticket, currentScope) {
      const controller = new AbortController();
      let timer, posted = false;
      try {
        // Match the existing Autoloop connector's ten-second transport deadline.
        const deadline = new Promise((resolve) => {
          timer = setTimeout(() => {
            controller.abort();
            resolve(null);
          }, 10000);
        });
        const response = await Promise.race([
          deadline,
          Promise.resolve().then(async () => {
            const { signal } = controller;
            if (observer && (!await confirmsReportBinding(observer, signal) ||
                await currentScope() !== ticket.mapping.projectScope || signal.aborted)) return null;
            posted = true;
            const received = await adapter.postEvent(copy(ticket.event), { signal });
            if (observer && !await confirmsReportBinding(observer, signal)) return null;
            return received;
          }),
        ]);
        if (observer && !posted) return { notSent: true };
        if (controller.signal.aborted) return null;
        return parseAck(response, ticket.mapping.expectedRule);
      } catch {
        return observer && !posted ? { notSent: true } : null;
      } finally {
        clearTimeout(timer);
        controller.abort();
      }
    },

    rememberAckFailure(ticket) {
      const identity = Object.fromEntries(bindingFields.map((key) => [key, ticket.mapping[key]]));
      ackFailures.set(identity.dispatchId, identity);
    },

    pendingAckFailures() {
      return [...ackFailures.values()];
    },

    recover(state, at, startup, failed) {
      if (!startup && !failed.length) return false;
      const failedById = new Map(failed.map((identity) => [identity.dispatchId, identity]));
      let changed = false;
      for (const entry of mappings(state)) {
        const m = entry.engineDispatch;
        if (m.mappingStatus !== "intent" ||
            (!startup && !sameDispatch(m, failedById.get(m.dispatchId)))) continue;
        uncertain(state, entry, "unknown", at, { name: "管理服务" },
          "已保存的报告意图缺少确认回执，外部结果需要人工核对；未重新派发。");
        changed = true;
      }
      return changed;
    },

    clearAckFailures(state, failed) {
      for (const identity of failed) {
        if (ackFailures.get(identity.dispatchId) !== identity) continue;
        const current = state.tasks.find((entry) => entry.task.id === identity.taskId)?.engineDispatch;
        if (!sameDispatch(current, identity) || current.mappingStatus !== "intent")
          ackFailures.delete(identity.dispatchId);
      }
    },

    acknowledge(state, project, ticket, ack, actor, at) {
      const expected = ticket.mapping;
      const entry = state.tasks.find((item) => item.task.id === expected.taskId);
      const m = entry?.engineDispatch;
      if (!sameDispatch(m, expected) || !["intent", "unknown"].includes(m.mappingStatus) ||
          m.sourceSeq !== null) return false;
      const notSent = ack?.notSent === true;
      if (notSent) ack = null;
      const collision = ack && mappings(state).some((item) => item !== entry &&
        item.engineDispatch.sourceId === m.sourceId && item.engineDispatch.sourceSeq === ack.event);
      if (projectOf(project) !== m.projectScope || collision) ack = null;
      if (ack) {
        m.sourceSeq = ack.event;
        m.lastAck = { ...ack, receivedAt: at };
      }
      // A recovered/unknown mapping cannot be promoted by a late acknowledgement.
      if (m.mappingStatus === "unknown") {
        if (!ack) return false;
        entry.revision += 1;
        return true;
      }
      if (ack?.routing === "received") {
        m.mappingStatus = "received";
        entry.status.message = "已确认 Autoloop 收件，运行结果尚未核验。";
        entry.revision += 1;
        audit(state, "autoloop-report-received", entry.status.message, actor, at, entry.task.id);
      } else {
        uncertain(state, entry, ack?.routing === "unrouted" ? "unrouted" : "unknown", at, actor,
          notSent ? "未确认可信报告绑定，本次未发送；需要人工核对，未重新派发。" :
            "Autoloop 收件或报告路由未确认，外部结果需要人工核对；未重新派发。");
      }
      return true;
    },
  };
}
