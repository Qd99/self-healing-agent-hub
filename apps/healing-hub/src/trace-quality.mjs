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
  // Worker reports an interrupted tool as tool/start followed by worker/error.
  const step = run.steps.findLast(
    ({ stage }) => stage !== "worker" && stage !== "worker-resource",
  );
  if (
    step &&
    (step.state === "error" ||
      (step.state === "start" && run.result === "failed")) &&
    ["base-check", "checkout", "prepare", "baseline-checks"].includes(
      step.stage,
    )
  )
    return step.stage;
}

function coversFailure(state, task, run) {
  const modelIndex = run.steps.findIndex(modelStep);
  return task.evidence.every(({ runId }) => {
    const stage = failedStage(state.runs.findLast((row) => row.id === runId));
    if (!stage) return run.group === task.group;
    const index = run.steps.findLastIndex((step) => step.stage === stage);
    return (
      index >= 0 &&
      run.steps[index].state === "returned" &&
      (modelIndex < 0 || index < modelIndex) &&
      !run.steps.some((step) => step.stage === stage && step.state === "error")
    );
  });
}

function recover(state, last, run, policy) {
  const now = Date.parse(run.at);
  const healthy =
    run.score !== null &&
    run.score >= policy.minScore &&
    ["proposed", "succeeded"].includes(run.result) &&
    !run.truncated;
  if (
    last.model === null &&
    (healthy || last.group !== run.group) &&
    !coversFailure(state, last, run)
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

function advance(state, run, policy) {
  const last = state.tasks.findLast((task) => task.group === run.group);
  const now = Date.parse(run.at);
  if (run.model !== null) {
    const pending = state.tasks.findLast(
      (task) =>
        task.model === null &&
        task.status === "monitoring" &&
        task.scope === run.scope &&
        task.taskType === run.taskType &&
        task.phase === run.phase,
    );
    if (pending) recover(state, pending, run, policy);
  }
  if (last && last.status !== "closed") {
    recover(state, last, run, policy);
    return;
  }
  const rows = state.runs.filter(
    (row) =>
      row.group === run.group &&
      row.policyId === run.policyId &&
      Date.parse(row.at) >= now - policy.windowMs &&
      (!last || row.sequence > last.closedSequence),
  );
  const failures = rows.filter((row) => row.result === "failed");
  const scored = rows.filter((row) => row.score !== null);
  const average = scored.length
    ? scored.reduce((sum, row) => sum + row.score, 0) / scored.length
    : null;
  const clustered = failures.length >= policy.failureCount;
  if (
    !clustered &&
    !(scored.length >= policy.minRuns && average < policy.minScore)
  )
    return;
  if (last && now - Date.parse(last.closedAt) < policy.cooldownMs) {
    audit(state, run, "cooldown", { taskId: last.id, runId: run.id });
    return;
  }
  const representative = clustered
    ? failures
    : scored.filter((row) => row.score < policy.minScore);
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
    failures: failures.length,
    samples: rows.length,
    policyId: run.policyId,
    evidence: representative.slice(-3).map(link),
  };
  state.tasks.push(task);
  audit(state, run, "opened", { taskId: task.id, runId: run.id });
}

function append(state, run, policy) {
  if (state.runs.some((row) => row.id === run.id)) return false;
  if (!state.policies.some((row) => row.id === run.policyId))
    state.policies.push({ id: run.policyId, policy });
  run.sequence = state.runs.length + 1;
  state.runs.push(run);
  audit(state, run, "scored", { runId: run.id, score: run.score });
  advance(state, run, policy);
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
      group: digest([scope, taskType, phase, grade.model]),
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
  async function transact(operation) {
    const delivered = new Set();
    const outcome = await store.transact(async (state) => {
      const pending = (await primary?.read())?.pendingTraceScores;
      let changed = false;
      for (const run of pending?.runs ?? []) {
        if (append(state, run, pending.policies[run.policyId])) changed = true;
        delivered.add(run.id);
      }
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
      const run = score(input);
      await transact((state) => ({ changed: append(state, run, policy) }));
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
