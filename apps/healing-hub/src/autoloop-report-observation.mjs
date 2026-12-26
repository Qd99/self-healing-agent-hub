import { randomUUID } from "node:crypto";
import { invalid, UUID } from "./console-domain.mjs";
import { projectOf } from "./workbench-records.mjs";

const bindingKeys = [
  "projectScope", "sourceId", "expectedRule", "engineInstanceId", "generation", "ruleDigest",
];
const runStates = ["queued", "claimed", "unknown", "done", "nothing", "cancelled"];
const healthPeriod = 30000, eventPeriod = 10000;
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
    positive(binding.generation) && typeof binding.ruleDigest === "string" &&
    /^[a-f0-9]{64}$/.test(binding.ruleDigest);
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

export function validateReportObservation(mapping) {
  const binding = Object.fromEntries(bindingKeys.map((key) => [key, mapping[key]]));
  if (!validBinding(binding)) invalid();
  if (mapping.observation !== null) {
    if (!positive(mapping.sourceSeq)) invalid();
    validateRecord(mapping.observation, validRuns);
  }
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

async function readOne(observer, item, signal) {
  try {
    if (signal.aborted) return { reason: "connection" };
    const raw = await observer.read(item.seq === null ? "/healthz" : `/v1/events/${item.seq}`,
      { method: "GET", signal });
    const value = item.seq === null
      ? (raw?.ok === true && validCommit(raw.commit) ? raw.commit : null)
      : checkedOutcome(raw, item.seq, observer.binding.expectedRule);
    return value === null ? { reason: "response" } : { reason: null, value };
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
  };
}

export function createReportObservation(observer, { store, loadConfig, now }) {
  const binding = observer?.binding;
  let running, controller, timer, closed = false;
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
        if (!boundMapping(mapping, binding) || !positive(mapping.sourceSeq)) continue;
        const next = reserve(mapping.observation, time, eventPeriod);
        if (!next) continue;
        mapping.observation = next;
        items.push({ seq: mapping.sourceSeq, dispatchId: mapping.dispatchId,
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
        let record;
        if (item.seq === null) {
          const health = state.autoloopReportHealth;
          if (sameReportBinding(health?.binding, binding)) record = health.observation;
        } else {
          const mapping = state.tasks.find((entry) => entry.task.id === item.taskId)?.engineDispatch;
          if (boundMapping(mapping, binding) && mapping.dispatchId === item.dispatchId &&
              mapping.attempt === item.taskAttempt && mapping.sourceSeq === item.seq)
            record = mapping.observation;
        }
        changed = accept(record, item.attempt, results[index], time) || changed;
      }
      return { changed };
    });
  }

  function tick() {
    if (closed || !observer) return Promise.resolve();
    if (running) return running;
    const active = controller = new AbortController();
    const { signal } = active;
    const aborted = new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    const deadline = setTimeout(() => active.abort(), eventPeriod);
    running = observe(signal, aborted).finally(() => {
      clearTimeout(deadline);
      active.abort();
      controller = running = undefined;
    });
    return running;
  }
  const scheduledTick = () => { void tick().catch(() => {}); };
  return {
    tick,
    start() {
      if (closed || !observer || timer) return;
      scheduledTick();
      timer = setInterval(scheduledTick, eventPeriod);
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
