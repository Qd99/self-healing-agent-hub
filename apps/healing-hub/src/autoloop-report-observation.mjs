import { createHash, randomUUID } from "node:crypto";
import { invalid, UUID } from "./console-domain.mjs";
import { projectOf } from "./workbench-records.mjs";

const bindingKeys = [
  "projectScope", "sourceId", "expectedRule", "engineInstanceId", "generation", "ruleDigest",
];
const runStates = ["queued", "claimed", "unknown", "done", "nothing", "cancelled"];
const healthPeriod = 30000, eventPeriod = 10000, reminderPeriod = 60000;
const reasons = {
  binding: "未能确认当前来源、账本实例和规则配置。",
  response: "只读响应与预期协议或路由不符。",
  connection: "只读请求未能完成。",
};
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const nonnegative = (n) => Number.isSafeInteger(n) && n >= 0;
const timestamp = (value) => typeof value === "string" && Number.isFinite(Date.parse(value));
const uuid = (value) => typeof value === "string" && UUID.test(value);
const nonempty = (value) => typeof value === "string" && !!value.trim();
const keys = (value, expected) => !!value && typeof value === "object" &&
  !Array.isArray(value) && Object.keys(value).length === expected.length &&
  expected.every((key) => Object.hasOwn(value, key));
const validCommit = (value) => typeof value === "string" && /^(?:dev|[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
const validRuns = (value) => keys(value, runStates) && runStates.every((state) => nonnegative(value[state]));
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const validDigest = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const canonicalTime = (value) => timestamp(value) && new Date(value).toISOString() === value;
const receiptIdFor = (eventId, taskId) => "hub-report:" + sha256(JSON.stringify([eventId, taskId]));
const conclusionFor = (outdatedCount) => outdatedCount ? "outdated" : "up-to-date";
export const reportRunKey = (mapping, runId) => JSON.stringify([mapping.engineInstanceId, runId]);

function validScope(scope) {
  if (typeof scope !== "string") return false;
  try {
    const pair = JSON.parse(scope);
    return Array.isArray(pair) && pair.length === 2 && pair.every(nonempty) &&
      JSON.stringify(pair) === scope;
  } catch {
    return false;
  }
}

function validBinding(binding) {
  return keys(binding, bindingKeys) && validScope(binding.projectScope) &&
    typeof binding.sourceId === "string" && /^[a-z][a-z0-9-]*$/.test(binding.sourceId) &&
    nonempty(binding.expectedRule) && uuid(binding.engineInstanceId) &&
    positive(binding.generation) && validDigest(binding.ruleDigest);
}

export function sameReportBinding(actual, expected) {
  return !!actual && !!expected &&
    bindingKeys.every((key) => actual[key] === expected[key]);
}

function boundMapping(mapping, binding) {
  return mapping?.schemaVersion === 2 && sameReportBinding(mapping, binding);
}

function conflictsWithGeneration(state, binding) {
  const current = state.autoloopReportHealth?.binding;
  return current?.projectScope === binding.projectScope &&
    current.generation >= binding.generation && !sameReportBinding(current, binding);
}

// The adapter supplies independent current identity; a health commit, rule name,
// or outcome from the vendor API is not sufficient to attest the ledger.
export function normalizeReportObserver(report) {
  const observer = report?.observe;
  if (observer === undefined) return null;
  if (!observer || !validBinding(observer.binding) ||
      observer.binding.sourceId !== report.sourceId ||
      observer.binding.expectedRule !== report.expectedRule ||
      typeof observer.attest !== "function" || typeof observer.read !== "function")
    throw new TypeError("Invalid Autoloop report observation adapter.");
  return { binding: Object.freeze({ ...observer.binding }), attest: observer.attest, read: observer.read };
}

export async function confirmsReportBinding(observer, signal) {
  try {
    if (signal.aborted) return false;
    const actual = await observer.attest({ signal });
    return !signal.aborted && validBinding(actual) && sameReportBinding(actual, observer.binding);
  } catch {
    return false;
  }
}

function validateRecord(record, validValue) {
  if (!keys(record, ["attempt", "result", "lastSuccess"]) ||
      !keys(record.attempt, ["id", "at"]) || !uuid(record.attempt.id) ||
      !timestamp(record.attempt.at)) invalid();
  const { attempt, result, lastSuccess } = record;
  if (result !== null && (!keys(result, ["id", "at", "reason"]) ||
      !uuid(result.id) || !timestamp(result.at) ||
      (result.reason !== null && (typeof result.reason !== "string" || !Object.hasOwn(reasons, result.reason))) ||
      (result.id === attempt.id ? Date.parse(result.at) < Date.parse(attempt.at) :
        Date.parse(result.at) > Date.parse(attempt.at)))) invalid();
  if (lastSuccess !== null && (!keys(lastSuccess, ["at", "value"]) ||
      !timestamp(lastSuccess.at) || !validValue(lastSuccess.value) || !result ||
      Date.parse(lastSuccess.at) > Date.parse(result.at))) invalid();
  if (result?.reason === null && result.at !== lastSuccess?.at) invalid();
}

function validateTerminal(mapping) {
  const receipt = mapping.terminal;
  const observed = mapping.observation;
  if (!keys(receipt, ["schemaVersion", "receiptId", "sourceRunId", "sourceFinishedAt",
      "conclusion", "checkedCount", "outdatedCount", "evidenceSha256", "observedAt"]) ||
      receipt.schemaVersion !== 1 || receipt.receiptId !== receiptIdFor(mapping.eventId, mapping.taskId) ||
      !positive(receipt.sourceRunId) || !canonicalTime(receipt.sourceFinishedAt) ||
      !positive(receipt.checkedCount) || !nonnegative(receipt.outdatedCount) ||
      receipt.outdatedCount > receipt.checkedCount || receipt.conclusion !== conclusionFor(receipt.outdatedCount) ||
      !validDigest(receipt.evidenceSha256) || !canonicalTime(receipt.observedAt) ||
      observed?.result?.reason !== null || observed.result.id !== observed.attempt.id ||
      observed.result.at !== receipt.observedAt || observed.lastSuccess?.at !== receipt.observedAt ||
      !runStates.every((state) => observed.lastSuccess.value[state] === (state === "done" ? 1 : 0))) invalid();
}

export function validateReportObservation(mapping) {
  const binding = Object.fromEntries(bindingKeys.map((key) => [key, mapping[key]]));
  if (!validBinding(binding)) invalid();
  if (mapping.observation !== null) {
    if (!positive(mapping.sourceSeq)) invalid();
    validateRecord(mapping.observation, validRuns);
  }
  if (mapping.mappingStatus === "completed") validateTerminal(mapping);
}

export function validateReportHealth(state) {
  const health = state.autoloopReportHealth;
  if (health === undefined) return;
  if (!keys(health, ["binding", "observation"]) || !validBinding(health.binding)) invalid();
  validateRecord(health.observation, validCommit);
}

function reserve(record, time, period) {
  const ms = time.getTime();
  if (record && (ms - Date.parse(record.attempt.at) < period ||
      (record.result && ms < Date.parse(record.result.at)))) return null;
  return {
    ...record,
    attempt: { id: randomUUID(), at: time.toISOString() },
    result: record?.result ?? null,
    lastSuccess: record?.lastSuccess ?? null,
  };
}

function accept(record, attempted, result, time) {
  if (!record || record.attempt.id !== attempted.id || record.attempt.at !== attempted.at ||
      record.result?.id === attempted.id || time.getTime() < Date.parse(attempted.at)) return false;
  const at = time.toISOString();
  record.result = { id: attempted.id, at, reason: result.reason };
  if (result.reason === null) record.lastSuccess = { at, value: result.value };
  return true;
}

function checkedOutcome(raw, seq, expectedRule) {
  if (!raw || raw.event !== seq || !Array.isArray(raw.routed) ||
      raw.routed.length !== 1 || raw.routed[0] !== expectedRule ||
      !Array.isArray(raw.paused) || raw.paused.length ||
      !Array.isArray(raw.runs)) return null;
  const ids = new Set(), counts = Object.fromEntries(runStates.map((state) => [state, 0]));
  for (const row of raw.runs) {
    if (!row || !positive(row.run) || ids.has(row.run) || row.rule !== expectedRule ||
        !runStates.includes(row.state) || !nonnegative(row.attempts)) return null;
    ids.add(row.run);
    counts[row.state]++;
  }
  return counts;
}

// Native Result.events links only newly emitted events of this run. No free
// text, run status alone or receipt from a different original event is proof.
function checkedReceipt(raw, item) {
  if (raw.runs.length !== 1) return null;
  const [run] = raw.runs;
  if (run.state !== "done" || run.error !== null || !canonicalTime(run.finishedAt) ||
      !Array.isArray(run.events) || run.events.length !== 1) return null;
  const [event] = run.events;
  const receiptId = receiptIdFor(item.eventId, item.taskId);
  if (!event || event.id !== receiptId || event.type !== "hub.doc-report.receipt.v1" ||
      event.subject !== item.taskId || typeof event.detail !== "string" || [...event.detail].length > 4000)
    return null;
  let detail;
  try { detail = JSON.parse(event.detail); } catch { return null; }
  if (!keys(detail, ["schemaVersion", "eventId", "taskId", "conclusion", "documents"]) ||
      detail.schemaVersion !== 1 || detail.eventId !== item.eventId || detail.taskId !== item.taskId ||
      !Array.isArray(detail.documents) || !detail.documents.length) return null;
  for (const [index, doc] of detail.documents.entries()) {
    if (!keys(doc, ["documentIdSha256", "contentSha256", "outdated"]) ||
        !validDigest(doc.documentIdSha256) || !validDigest(doc.contentSha256) ||
        typeof doc.outdated !== "boolean" ||
        (index > 0 && detail.documents[index - 1].documentIdSha256 >= doc.documentIdSha256))
      return null;
  }
  const documents = detail.documents.map(({ documentIdSha256, contentSha256, outdated }) => ({
    documentIdSha256, contentSha256, outdated,
  }));
  const outdatedCount = documents.filter((doc) => doc.outdated).length;
  const conclusion = conclusionFor(outdatedCount);
  const canonical = { schemaVersion: 1, eventId: item.eventId, taskId: item.taskId, conclusion, documents };
  if (event.detail !== JSON.stringify(canonical)) return null;
  return {
    schemaVersion: 1, receiptId, sourceRunId: run.run, sourceFinishedAt: run.finishedAt,
    conclusion, checkedCount: documents.length, outdatedCount, evidenceSha256: sha256(JSON.stringify(documents)),
  };
}

async function readOne(observer, item, signal) {
  try {
    if (signal.aborted) return { reason: "connection" };
    const raw = await observer.read(item.seq === null ? "/healthz" : `/v1/events/${item.seq}`,
      { method: "GET", signal });
    const value = item.seq === null
      ? (raw?.ok === true && validCommit(raw.commit) ? raw.commit : null)
      : checkedOutcome(raw, item.seq, observer.binding.expectedRule);
    return value === null ? { reason: "response" } : {
      reason: null, value,
      ...(item.seq === null ? {} : { receipt: checkedReceipt(raw, item) }),
    };
  } catch {
    return { reason: "connection" };
  }
}

async function readBatch(observer, items, signal, aborted, currentProject) {
  const failed = (reason) => items.map(() => ({ reason }));
  return Promise.race([aborted.then(() => failed("connection")), (async () => {
    if (!await confirmsReportBinding(observer, signal)) return failed("binding");
    if (await currentProject() !== observer.binding.projectScope || signal.aborted) return null;
    const results = await Promise.all(items.map((item) => readOne(observer, item, signal)));
    return await confirmsReportBinding(observer, signal) ? results : failed("binding");
  })()]);
}

function rolledBack(record, time) {
  return !!record && (time.getTime() < Date.parse(record.attempt.at) ||
    (record.result && time.getTime() < Date.parse(record.result.at)));
}

function healthView(configured, record, time) {
  const success = record?.lastSuccess, result = record?.result;
  const age = success ? time.getTime() - Date.parse(success.at) : null;
  let status = "unknown";
  if (configured && !rolledBack(record, time) && age !== null) {
    if (age >= 300000) status = "unavailable";
    else if (age >= 90000) status = "stale";
    else if (result?.reason === null) status = "online";
  }
  return {
    status, commit: success?.value ?? null, lastSuccessAt: success?.at ?? null,
    lastAttemptAt: record?.attempt.at ?? null, lastResultAt: result?.at ?? null,
    reason: !configured ? "当前项目未配置可信只读观察。" :
      rolledBack(record, time) ? "本地时钟回退，观察时间未确认。" :
      result?.reason ? reasons[result.reason] : !success ? "尚无有效健康回执。" : null,
  };
}

function reportView(mapping, binding, time) {
  const bound = boundMapping(mapping, binding);
  const record = bound ? mapping.observation : null;
  const result = record?.result, success = record?.lastSuccess;
  const rollback = rolledBack(record, time);
  const status = mapping.schemaVersion === 1 ? "unbound" : !bound || rollback ? "unverified" :
    result?.reason === "connection" ? "unavailable" : result?.reason ? "unverified" :
    result && record.attempt.id === result.id ? "observed" : "not-observed";
  return {
    taskId: mapping.taskId, sourceSeq: mapping.sourceSeq, status,
    lastAttemptAt: record?.attempt.at ?? null, lastObservedAt: success?.at ?? null,
    reason: !bound ? "此报告没有当前可信观察绑定。" :
      rollback ? "本地时钟回退，观察时间未确认。" :
      result?.reason ? reasons[result.reason] : mapping.sourceSeq === null ? "未确认收件序号。" : null,
    runs: result?.reason === "binding" || rollback ? null : success?.value ?? null,
    ...(mapping.terminal ? { receipt: mapping.terminal } : {}),
  };
}

function completeReport(state, entry, receipt, time, audit) {
  const mapping = entry.engineDispatch;
  if (!receipt || mapping.mappingStatus !== "received" || entry.reconciliation) return;
  const runKey = reportRunKey(mapping, receipt.sourceRunId);
  if (state.tasks.some((row) => row.engineDispatch?.terminal &&
      reportRunKey(row.engineDispatch, row.engineDispatch.terminal.sourceRunId) === runKey)) return;
  const at = time.toISOString();
  mapping.terminal = { ...receipt, observedAt: at };
  mapping.mappingStatus = "completed";
  const message = "已核验只读文档报告。此回执不代表代码变更或部署通过。";
  entry.status = { ...entry.status, status: "completed", progress: 100, completedAt: at, message };
  entry.executionPhase = "done";
  entry.revision += 1;
  audit(state, "autoloop-report-completed", message, { name: "管理服务" }, at, entry.task.id);
  state.activity[0].projectScope = mapping.projectScope;
}

export function createReportObservation(observer, { store, loadConfig, now, audit, scanDocumentReviewReminders }) {
  const binding = observer?.binding;
  const interval = observer ? eventPeriod : reminderPeriod;
  let running, runningMaintenance, controller, timer, storageCheck, closed = false;
  let maintenanceWait = 0, lastMaintenanceAt, pendingMaintenance;
  async function currentProject() {
    return projectOf((await loadConfig()).project);
  }
  async function observe(signal, aborted) {
    if (await currentProject() !== binding.projectScope || signal.aborted) return;
    // An unverified declaration may not acquire a different health binding.
    const trusted = await Promise.race([aborted.then(() => false), confirmsReportBinding(observer, signal)]);
    if (closed) return;
    const { value: items } = await store.transact(async (state) => {
      const items = [];
      if (await currentProject() !== binding.projectScope || closed || conflictsWithGeneration(state, binding))
        return { changed: false, value: items };
      const time = now();
      const previous = state.autoloopReportHealth;
      const same = sameReportBinding(previous?.binding, binding);
      const health = same || (trusted && !signal.aborted)
        ? reserve(same ? previous.observation : null, time, healthPeriod) : null;
      if (health) {
        state.autoloopReportHealth = { binding, observation: health };
        items.push({ seq: null, attempt: health.attempt });
      }
      for (const entry of state.tasks) {
        const mapping = entry.engineDispatch;
        if (!boundMapping(mapping, binding) || !positive(mapping.sourceSeq) || mapping.mappingStatus === "completed") continue;
        const next = reserve(mapping.observation, time, eventPeriod);
        if (!next) continue;
        mapping.observation = next;
        items.push({ seq: mapping.sourceSeq, dispatchId: mapping.dispatchId, eventId: mapping.eventId,
          taskId: mapping.taskId, taskAttempt: mapping.attempt, attempt: next.attempt });
      }
      return { changed: items.length > 0, value: items };
    });
    if (!items.length || closed || await currentProject() !== binding.projectScope) return;
    const results = !trusted || signal.aborted
      ? items.map(() => ({ reason: signal.aborted ? "connection" : "binding" }))
      : await readBatch(observer, items, signal, aborted, currentProject);
    if (!results || closed) return;
    await store.transact(async (state) => {
      if (await currentProject() !== binding.projectScope || closed || conflictsWithGeneration(state, binding))
        return { changed: false };
      const time = now();
      let changed = false;
      for (const [index, item] of items.entries()) {
        let record, entry;
        if (item.seq === null) {
          const health = state.autoloopReportHealth;
          if (sameReportBinding(health?.binding, binding)) record = health.observation;
        } else {
          entry = state.tasks.find((row) => row.task.id === item.taskId);
          const mapping = entry?.engineDispatch;
          if (boundMapping(mapping, binding) && mapping.mappingStatus !== "completed" &&
              mapping.dispatchId === item.dispatchId && mapping.eventId === item.eventId &&
              mapping.attempt === item.taskAttempt && mapping.sourceSeq === item.seq)
            record = mapping.observation;
        }
        if (accept(record, item.attempt, results[index], time)) {
          changed = true;
          if (entry) completeReport(state, entry, results[index].receipt, time, audit);
        }
      }
      return { changed };
    });
  }

  async function maintain() {
    // A newly listening idle service has nothing to remind until its first
    // real task write. Do not race request path checks by creating its store.
    if (!await store.hasPersistedState() || closed) {
      maintenanceWait = reminderPeriod;
      return;
    }
    await store.transact(async (state) => {
      const { project } = await loadConfig();
      const time = now(), ms = time.getTime();
      if (closed || (lastMaintenanceAt !== undefined && ms < lastMaintenanceAt)) return { changed: false };
      const changed = scanDocumentReviewReminders(state, project, time, audit);
      return { changed, value: ms };
    }).then(({ value }) => {
      if (value !== undefined) lastMaintenanceAt = value;
    });
    maintenanceWait = reminderPeriod;
  }

  async function runTick(maintenance, checkStorage, observeReports) {
    if (checkStorage) await checkStorage();
    if (closed) return;
    if (maintenance) await maintain();
    runningMaintenance = false;
    if (closed || !observer || !observeReports) return;
    const active = controller = new AbortController();
    const { signal } = active;
    const aborted = new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    const deadline = setTimeout(() => active.abort(), eventPeriod);
    try {
      await observe(signal, aborted);
    } finally {
      clearTimeout(deadline);
      active.abort();
      controller = undefined;
    }
  }

  function queueMaintenance() {
    if (!pendingMaintenance) {
      let resolve;
      const promise = new Promise((done) => { resolve = done; });
      pendingMaintenance = { promise, resolve };
    }
    return pendingMaintenance.promise;
  }
  function beginTick(maintenance, observeReports = true) {
    if (closed) return Promise.resolve();
    if (running)
      return maintenance && (pendingMaintenance || !runningMaintenance) ? queueMaintenance() : running;
    runningMaintenance = maintenance;
    running = runTick(maintenance, storageCheck, observeReports).finally(() => {
      running = undefined;
      const pending = pendingMaintenance;
      pendingMaintenance = undefined;
      if (pending) pending.resolve(closed ? undefined : beginTick(true, false));
    });
    return running;
  }
  return {
    tick: () => beginTick(true),
    start(checkStorage) {
      if (closed || timer) return;
      storageCheck = checkStorage;
      const scheduledTick = () => {
        maintenanceWait = Math.max(0, maintenanceWait - interval);
        if (running) {
          if (maintenanceWait === 0) void queueMaintenance().catch(() => {});
          return;
        }
        void beginTick(maintenanceWait === 0).catch(() => {});
      };
      scheduledTick();
      timer = setInterval(scheduledTick, interval);
      timer.unref();
    },
    async close() {
      closed = true;
      clearInterval(timer);
      controller?.abort();
      await running?.catch(() => {});
    },
    snapshot(state, scope, time) {
      const active = binding?.projectScope === scope && !conflictsWithGeneration(state, binding) ? binding : null;
      const reports = state.tasks.filter((entry) => entry.projectScope === scope && entry.engineDispatch)
        .map((entry) => reportView(entry.engineDispatch, active, time));
      if (!active && !reports.length) return undefined;
      const previous = state.autoloopReportHealth;
      const health = sameReportBinding(previous?.binding, active) ? previous.observation : null;
      return { configured: !!active, health: healthView(!!active, health, time), reports };
    },
  };
}
