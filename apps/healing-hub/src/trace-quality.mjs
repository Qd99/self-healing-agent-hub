import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { bad, digest, hex, projectScope } from "./advanced-model.mjs";
import { actorIdentity } from "./console-domain.mjs";
import { createConsoleStore, HealingError } from "./console-store.mjs";
import { qualityPolicy, scoreTrace } from "./trace-score.mjs";

const link = (run) => ({
  runId: run.id,
  url: "/api/healing/advanced/trace-quality?runId=" + run.id,
});

function audit(state, item, action, details = {}) {
  state.activity.push({ scope: item.scope, at: item.at, action, ...details });
}

const modelStep = ({ stage }) => stage === "model" || stage === "model-usage";

function failedStage(run) {
  if (run.truncated || run.usage || run.steps.some(modelStep)) return;
  // Baseline processes may return normally but fail to reproduce the CI error.
  const step = run.steps.findLast(
    ({ stage }) => stage !== "worker" && stage !== "worker-resource",
  );
  if (
    step &&
    (step.state === "error" ||
      (run.result === "failed" &&
        (step.state === "start" ||
          (step.stage === "baseline-checks" && step.state === "returned")))) &&
    ["base-check", "checkout", "prepare", "baseline-checks"].includes(
      step.stage,
    )
  )
    return step.stage;
}

const groupFor = ({ scope, taskType, phase }, model) =>
  digest([scope, taskType, phase, model]);

const windowKey = (run) => run.group + ":" + run.policyId;

function indexLedger(state, batch) {
  const latest = new Map(state.tasks.map((task) => [task.group, task]));
  const policies = new Set(state.policies.map((row) => row.id));
  const runs = new Map();
  const windows = new Map();
  for (const run of batch) {
    const key = windowKey(run);
    if (!windows.has(key)) windows.set(key, { times: new Set(), rows: [] });
    windows.get(key).times.add(Date.parse(run.at));
  }
  for (const run of state.runs) {
    runs.set(run.id, run);
    const window = windows.get(windowKey(run));
    if (!window) continue;
    // A monitoring task can close mid-batch. Its entire history then predates closure.
    const last = latest.get(run.group);
    if (
      !last ||
      (last.status === "closed" && run.sequence > last.closedSequence)
    )
      window.rows.push(run);
  }
  return { latest, policies, runs, windows };
}

// Receipt order determines which runs are visible, but clocks can move back.
// A Fenwick tree counts contributions to the batch's sorted window ends.
// A run at t contributes to every end <= t + windowMs, including ties.
function windowStats(window, policy) {
  const ends = [...window.times].sort((a, b) => a - b);
  const buckets = ends.map(() => ({
    samples: 0,
    failures: 0,
    scored: 0,
    sum: 0,
  }));
  function upperBound(time) {
    let lo = 0,
      hi = ends.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (ends[mid] <= time) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  function add(row, at) {
    const end = upperBound(at + policy.windowMs);
    for (let i = end; i > 0; i -= i & -i) {
      const bucket = buckets[i - 1];
      bucket.samples++;
      if (row.result === "failed") bucket.failures++;
      if (row.score !== null) {
        bucket.scored++;
        bucket.sum += row.score;
      }
    }
  }
  for (const row of window.rows) add(row, Date.parse(row.at));
  return (run, now) => {
    window.rows.push(run);
    add(run, now);
    let samples = 0,
      failures = 0,
      scored = 0,
      sum = 0;
    for (let i = upperBound(now); i > 0 && i <= ends.length; i += i & -i) {
      const bucket = buckets[i - 1];
      samples += bucket.samples;
      failures += bucket.failures;
      scored += bucket.scored;
      sum += bucket.sum;
    }
    return { samples, failures, scored, average: scored ? sum / scored : null };
  };
}

function coversFailure(index, task, run) {
  const modelIndex = run.steps.findIndex(modelStep);
  return task.evidence.every(({ runId }) => {
    const stage = failedStage(index.runs.get(runId));
    if (!stage) return run.group === task.group;
    const position = run.steps.findLastIndex((step) => step.stage === stage);
    return (
      position >= 0 &&
      run.steps[position].state === "returned" &&
      (modelIndex < 0 || position < modelIndex) &&
      !run.steps.some((step) => step.stage === stage && step.state === "error")
    );
  });
}

function recover(state, index, last, run, policy) {
  const now = Date.parse(run.at);
  const healthy =
    run.score !== null &&
    run.score >= policy.minScore &&
    ["proposed", "succeeded"].includes(run.result) &&
    !run.truncated;
  if (
    last.model === null &&
    (healthy || last.group !== run.group) &&
    !coversFailure(index, last, run)
  )
    return;
  if (!healthy) {
    last.recovery = null;
    audit(state, run, "alert", { taskId: last.id, runId: run.id });
    return;
  }
  if (last.status !== "monitoring") return;
  // Prior observations cannot certify a new policy. A quiet interval is not a sample.
  if (
    !last.recovery ||
    last.recovery.policyId !== run.policyId ||
    now - Date.parse(last.recovery.lastAt) > policy.windowMs
  ) {
    last.recovery = { since: run.at, count: 0, policyId: run.policyId };
  }
  const progress = last.recovery;
  progress.count++;
  progress.lastAt = run.at;
  if (
    progress.count >= policy.minRuns &&
    now - Date.parse(progress.since) >= policy.windowMs
  ) {
    last.status = "closed";
    last.closedAt = run.at;
    last.closedSequence = run.sequence;
    last.alert = "resolved";
    last.recoveredBy = link(run);
    audit(state, run, "closed", { taskId: last.id, runId: run.id });
  }
}

function advance(state, index, run, policy) {
  const last = index.latest.get(run.group);
  const now = Date.parse(run.at);
  if (run.model !== null) {
    const pending = index.latest.get(groupFor(run, null));
    if (pending?.status === "monitoring")
      recover(state, index, pending, run, policy);
  }
  if (last && last.status !== "closed") {
    recover(state, index, last, run, policy);
    return;
  }
  const window = index.windows.get(windowKey(run));
  window.include ??= windowStats(window, policy);
  const { samples, failures, scored, average } = window.include(run, now);
  const clustered = failures >= policy.failureCount;
  if (!clustered && !(scored >= policy.minRuns && average < policy.minScore))
    return;
  if (last && now - Date.parse(last.closedAt) < policy.cooldownMs) {
    audit(state, run, "cooldown", { taskId: last.id, runId: run.id });
    return;
  }
  // Evidence is only needed once, when this group opens a task.
  const representative = window.rows.filter(
    (row) =>
      Date.parse(row.at) >= now - policy.windowMs &&
      (clustered
        ? row.result === "failed"
        : row.score !== null && row.score < policy.minScore),
  );
  const task = {
    id: randomUUID(),
    scope: run.scope,
    group: run.group,
    status: "open",
    alert: "firing",
    title: "修复 " + run.taskType + " 的 " + run.phase + " 轨迹质量退化",
    model: run.model,
    taskType: run.taskType,
    phase: run.phase,
    openedAt: run.at,
    trigger: clustered ? "cluster" : "score",
    average,
    failures,
    samples,
    policyId: run.policyId,
    evidence: representative.slice(-3).map(link),
  };
  state.tasks.push(task);
  index.latest.set(task.group, task);
  audit(state, run, "opened", { taskId: task.id, runId: run.id });
}

function append(state, index, run, policy) {
  if (index.runs.has(run.id)) return false;
  index.runs.set(run.id, run);
  if (!index.policies.has(run.policyId)) {
    index.policies.add(run.policyId);
    state.policies.push({ id: run.policyId, policy });
  }
  run.sequence = state.runs.length + 1;
  state.runs.push(run);
  audit(state, run, "scored", { runId: run.id, score: run.score });
  advance(state, index, run, policy);
  return true;
}

function clearDelivered(state, delivered) {
  const pending = state.pendingTraceScores;
  if (!pending) return { changed: false };
  const remaining = pending.runs.filter((run) => !delivered.has(run.id));
  if (remaining.length === pending.runs.length) return { changed: false };
  if (!remaining.length) delete state.pendingTraceScores;
  else {
    pending.runs = remaining;
    const needed = new Set(remaining.map((run) => run.policyId));
    for (const id of Object.keys(pending.policies))
      if (!needed.has(id)) delete pending.policies[id];
  }
  return { changed: true };
}

export function createTraceQuality({ dataDir, enabled, env, clock, primary }) {
  const policy = qualityPolicy(env.HUB_TRACE_QUALITY_JSON);
  const policyId = digest(policy);
  const store = createConsoleStore({
    dataDir: join(dataDir, "trace-quality"),
    // Reopen the Hub ledger per operation so a failed first open is retryable.
    sharedState: Boolean(primary) || env.HEALING_SHARED_STATE === "1",
    initialState: {
      schemaVersion: 1,
      revision: 0,
      runs: [],
      tasks: [],
      activity: [],
      policies: [],
    },
    validate(state) {
      if (
        state.schemaVersion !== 1 ||
        !Number.isSafeInteger(state.revision) ||
        ![state.runs, state.tasks, state.activity, state.policies].every(
          Array.isArray,
        )
      )
        bad();
    },
  });
  const requireEnabled = () => {
    if (!enabled)
      throw new HealingError(403, "ADVANCED_DISABLED", "轨迹质量评估未启用。");
  };
  const missing = () => {
    throw new HealingError(404, "TRACE_NOT_FOUND", "当前项目中未找到该记录。");
  };
  const stamp = () => new Date(clock()).toISOString();
  const missed = new Map();
  function score(input) {
    const {
      scope,
      taskId,
      taskType,
      workerId,
      phase,
      leaseId,
      retryCount,
      result,
    } = input;
    const grade = scoreTrace(policy, input);
    return {
      id: digest([scope, taskId, leaseId]),
      scope,
      taskId,
      taskType,
      workerId,
      phase,
      attempt: digest(leaseId).slice(0, 24),
      group: groupFor(input, grade.model),
      at: stamp(),
      result,
      retryCount,
      policyId,
      ...grade,
    };
  }

  // Take the primary snapshot under the ledger lock. Concurrent flushes and
  // merges see one committed prefix, even if a worker lost its ACK or crashed
  // between the ledger commit and cleanup. Never wait on the ledger in a
  // primary transaction.
  async function transact(operation, direct) {
    const delivered = new Set();
    const outcome = await store.transact(async (state) => {
      const pending = (await primary?.read())?.pendingTraceScores;
      const queued = pending?.runs ?? [];
      const batch = direct ? [...queued, direct] : queued;
      const index = batch.length ? indexLedger(state, batch) : null;
      let changed = false;
      for (const run of queued) {
        if (append(state, index, run, pending.policies[run.policyId]))
          changed = true;
        delivered.add(run.id);
      }
      if (direct && append(state, index, direct, policy)) changed = true;
      const result = operation?.(state);
      return { changed: changed || result?.changed, value: result?.value };
    });
    if (delivered.size) {
      // The ledger has committed. A pending copy is safe to drain again by run ID.
      try {
        await primary.transact((state) => clearDelivered(state, delivered));
      } catch {
        const affected = new Set(
          outcome.state.runs
            .filter((run) => delivered.has(run.id))
            .map((run) => run.scope),
        );
        for (const scope of affected)
          missed.set(scope, (missed.get(scope) ?? 0) + 1);
      }
    }
    return outcome;
  }

  return {
    enabled,
    close: store.close,
    enqueue(state, input) {
      const pending = (state.pendingTraceScores ??= { runs: [], policies: {} });
      pending.policies[policyId] ??= policy;
      pending.runs.push(score(input));
    },
    async flushAfterReceipt(scope) {
      try {
        await transact();
      } catch {
        // The receipt is committed. Leave undelivered scores in primary storage.
        if (scope) missed.set(scope, (missed.get(scope) ?? 0) + 1);
      }
    },
    async record(input) {
      requireEnabled();
      await transact(undefined, score(input));
    },
    async read(project, runId) {
      requireEnabled();
      const { state } = await transact();
      const visible = (item) => item.scope === projectScope(project);
      if (runId !== undefined) {
        const run = state.runs.find((row) => visible(row) && row.id === runId);
        if (!run) missing();
        return {
          run,
          policy: state.policies.find((row) => row.id === run.policyId)?.policy,
        };
      }
      return {
        policy,
        policyId,
        missedSinceStartup: missed.get(projectScope(project)) ?? 0,
        runs: state.runs.filter(visible).slice(-100),
        tasks: state.tasks.filter(visible),
        activity: state.activity.filter(visible).slice(-500),
      };
    },
    async merged(project, body, actor) {
      requireEnabled();
      if (
        !body ||
        Object.keys(body).length !== 4 ||
        typeof body.id !== "string"
      )
        bad();
      if (body.projectId !== project.id || body.repo !== project.repo)
        throw new HealingError(403, "PROJECT_MISMATCH", "项目或仓库不匹配。");
      const commitSha = hex(body.commitSha, 40);
      const scope = projectScope(project);
      const outcome = await transact((state) => {
        const task = state.tasks.find(
          (item) => item.scope === scope && item.id === body.id,
        );
        if (!task) missing();
        if (task.merge?.commitSha === commitSha)
          return { changed: false, value: { task } };
        if (task.status !== "open")
          throw new HealingError(
            409,
            "TRACE_MERGE_CONFLICT",
            "已记录其他合并提交。",
          );
        const at = stamp();
        task.merge = { commitSha, at, actor: actorIdentity(actor).name };
        task.status = "monitoring";
        audit(state, { scope, at }, "merged", {
          taskId: task.id,
          ...task.merge,
        });
        return { changed: true, value: { task } };
      });
      return outcome.value;
    },
  };
}
