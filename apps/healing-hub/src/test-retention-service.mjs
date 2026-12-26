import { join } from "node:path";
import { createConsoleStore, HealingError } from "./console-store.mjs";
import { randomUUID } from "node:crypto";
import {
  projectScope,
  digest,
  hex,
  identifier,
  text as note,
} from "./advanced-model.mjs";
import {
  UUID,
  copy,
  conflict,
  fail,
  integer,
  invalid,
  object,
  text,
  actorIdentity,
} from "./console-domain.mjs";
import {
  checkTest,
  defaultPolicy,
  evaluate,
  exact,
  measure,
  policyFrom,
} from "./test-retention.mjs";

const maxRows = 1000;
const maxBytes = 4 * 1024 * 1024;
function capacity(rows) {
  if (
    rows.length > maxRows ||
    Buffer.byteLength(JSON.stringify(rows)) > maxBytes
  )
    fail(503, "TEST_RETENTION_FULL", "生成测试台账已达容量上限。");
}
function empty() {
  return {
    policy: defaultPolicy,
    pending: null,
    decisions: [],
    requests: new Map(),
  };
}

// The approval history is the authority for both current and past policies.
function projectLedgers(rows = []) {
  if (!Array.isArray(rows)) invalid();
  capacity(rows);
  const scopes = new Map(),
    ids = new Set();
  for (const row of rows) {
    const { scope, type, id, at } = object(row);
    if (!UUID.test(id) || ids.has(id) || new Date(at).toISOString() !== at)
      invalid();
    ids.add(id);
    text(scope, 500);
    const ledger = scopes.get(scope) ?? empty();
    scopes.set(scope, ledger);
    const common = ["scope", "type", "id", "at"];
    if (type === "report") {
      exact(row, [
        ...common,
        "fingerprint",
        "requestId",
        "baselineSha",
        "test",
        "metrics",
        "policyVersion",
      ]);
      hex(row.baselineSha, 40);
      hex(row.fingerprint, 64);
      identifier(row.requestId, 128);
      if (
        ledger.requests.has(row.requestId) ||
        row.policyVersion !== ledger.policy.version
      )
        invalid();
      const verdict = evaluate(row.metrics, ledger.policy);
      checkTest(row.test, verdict.retained);
      const result = {
        id,
        at,
        fingerprint: row.fingerprint,
        baselineSha: row.baselineSha,
        test: { path: row.test.path, sha256: row.test.sha256 },
        metrics: row.metrics,
        policy: ledger.policy,
        ...verdict,
      };
      ledger.decisions.push(result);
      ledger.requests.set(row.requestId, {
        fingerprint: row.fingerprint,
        result,
      });
      continue;
    }
    note(row.reason, 300);
    text(row.actor, 160);
    if (type === "proposal") {
      exact(row, [...common, "reason", "actor", "policy"]);
      exact(row.policy, [
        "version",
        "minNewCoverage",
        "minMutationPercent",
        "maxAddedMs",
      ]);
      if (ledger.pending || row.policy.version !== ledger.policy.version + 1)
        invalid();
      ledger.pending = {
        id,
        at,
        actor: row.actor,
        reason: row.reason,
        policy: policyFrom(row.policy, row.policy.version),
      };
    } else {
      exact(row, [...common, "reason", "actor", "proposalId"]);
      if (
        !ledger.pending ||
        row.proposalId !== ledger.pending.id ||
        !["approve", "reject"].includes(type)
      )
        invalid();
      if (type === "approve") ledger.policy = ledger.pending.policy;
      ledger.pending = null;
    }
  }
  return scopes;
}

function validateTestRetention(state) {
  exact(state, ["revision", "testRetention", "activity"]);
  integer(state.revision);
  const { testRetention: rows, activity } = state;
  if (
    !Array.isArray(rows) ||
    !Array.isArray(activity) ||
    rows.length !== activity.length ||
    state.revision !== rows.length
  )
    invalid();
  projectLedgers(rows);
  for (const [i, event] of activity.entries()) {
    const row = rows[rows.length - 1 - i];
    const { retentionDigest, ...entry } = event;
    if (
      entry.retentionId !== row.id ||
      entry.projectScope !== row.scope ||
      entry.at !== row.at ||
      retentionDigest !== digest([row, entry])
    )
      invalid();
  }
}

export function createTestRetention({
  dataDir,
  loadConfig,
  audit,
  now,
  enabled,
  sharedState,
  maxBytes: limit = maxBytes,
}) {
  const budget = Math.min(maxBytes, limit);
  const store = createConsoleStore({
    dataDir: join(dataDir, "test-retention"),
    initialState: { revision: 0, testRetention: [], activity: [] },
    sharedState,
    maxBytes: budget,
    validate: validateTestRetention,
  });
  function requireEnabled() {
    if (!enabled) fail(403, "ADVANCED_DISABLED", "高级工作区未启用。");
  }
  async function write(body, actor, operation) {
    requireEnabled();
    const identity = actorIdentity(actor);
    const { projectId, repo } = object(body);
    const result = await store.transact(async (state) => {
      const { project } = await loadConfig();
      if (projectId !== project.id || repo !== project.repo)
        conflict("项目已变更，请重新读取留存策略。");
      const scope = projectScope(project);
      const rows = state.testRetention;
      const scopes = projectLedgers(rows);
      const ledger = scopes.get(scope) ?? empty();
      const at = now().toISOString();
      function record(fields, action, message, warning = false) {
        const row = { scope, id: randomUUID(), at, ...fields };
        rows.push(row);
        audit(
          state,
          action,
          message,
          identity,
          at,
          undefined,
          warning ? "warning" : "info",
        );
        const event = state.activity[0];
        event.projectScope = scope;
        event.retentionId = row.id;
        event.retentionDigest = digest([row, event]);
        // Reserve one row and the largest decision with its audit for each pending review.
        let pending = [...scopes.values()].filter((s) => s.pending).length;
        if (fields.type === "proposal") pending++;
        if (fields.type === "approve" || fields.type === "reject") pending--;
        const bytes = Buffer.byteLength(
          JSON.stringify({ ...state, revision: state.revision + 1 }),
        );
        if (rows.length + pending > maxRows || bytes + pending * 8192 > budget)
          fail(
            503,
            "TEST_RETENTION_FULL",
            "生成测试台账已达上限，需保留待审批操作空间。",
          );
        return row;
      }
      return operation(ledger, record, identity);
    });
    return copy(result.value);
  }
  return {
    close: store.close,
    async withActivity(snapshot) {
      if (!enabled) return snapshot;
      const scope = projectScope(snapshot.project);
      try {
        const { activity } = await store.read();
        const events = activity
          .filter((event) => event.projectScope === scope)
          .map(({ id, at, action, message, actor, level, retentionId }) => ({
            id,
            at,
            action,
            message,
            actor,
            level,
            retentionId,
          }));
        if (events.length)
          snapshot.activity = [...events, ...snapshot.activity].sort((a, b) =>
            b.at.localeCompare(a.at),
          );
      } catch (error) {
        if (!(error instanceof HealingError)) throw error;
        snapshot.testRetentionError = error.code;
      }
      return snapshot;
    },
    async read(id) {
      requireEnabled();
      const { project } = await loadConfig();
      const scope = projectScope(project);
      const { testRetention: rows = [] } = await store.read();
      const { policy, pending, decisions } =
        projectLedgers(rows).get(scope) ?? empty();
      if (id === undefined)
        return { policy, pending, decisions: decisions.reverse() };
      const result = decisions.find((r) => r.id === id);
      if (!result) fail(404, "TEST_NOT_FOUND", "留存记录不存在。");
      return { ...result, test: rows.find((r) => r.id === id).test };
    },
    async submit(body) {
      requireEnabled();
      const { fingerprint, metrics } = measure(body);
      const { requestId, baselineSha, policyVersion } = body;
      const test = copy(body.test);
      return write(
        body,
        { id: "qa-retention", name: "独立 QA" },
        (ledger, record) => {
          const previous = ledger.requests.get(requestId);
          if (previous) {
            if (previous.fingerprint !== fingerprint)
              conflict("留存请求标识已绑定其他证据。");
            return { changed: false, value: previous.result };
          }
          const { policy } = ledger;
          if (policyVersion !== policy.version)
            conflict("留存策略已更新，请重新核对。");
          const verdict = evaluate(metrics, policy);
          const summary = { path: test.path, sha256: test.sha256 };
          const action = verdict.retained ? "test-retained" : "test-discarded";
          const message = `生成测试 ${test.sha256.slice(0, 12)} · 策略 v${policy.version} · ${verdict.retained ? "留存" : verdict.reasons.join("、")} · 新覆盖 ${metrics.newLines} 行、${metrics.newBranches} 分支，新增杀死 ${metrics.newKills}/${metrics.survivors}，耗时变化 ${verdict.addedMs} ms${verdict.warning ? "，超过告警阈值" : ""}。`;
          const { id, at } = record(
            {
              type: "report",
              requestId,
              fingerprint,
              baselineSha,
              policyVersion,
              metrics,
              test: verdict.retained ? test : summary,
            },
            action,
            message,
            verdict.warning || !verdict.retained,
          );
          return {
            changed: true,
            value: {
              id,
              at,
              fingerprint,
              baselineSha,
              test: summary,
              metrics,
              policy,
              ...verdict,
            },
          };
        },
      );
    },
    async propose(body, actor) {
      exact(body, [
        "projectId",
        "repo",
        "expectedVersion",
        "minNewCoverage",
        "minMutationPercent",
        "maxAddedMs",
        "reason",
      ]);
      const policy = policyFrom(
        body,
        integer(body.expectedVersion, maxRows) + 1,
      );
      const reason = note(body.reason, 300);
      return write(body, actor, (ledger, record, identity) => {
        if (ledger.pending || body.expectedVersion !== ledger.policy.version)
          conflict("策略已更新或存在待审批的更改。");
        const { id, at } = record(
          { type: "proposal", actor: identity.name, reason, policy },
          "test-policy-proposed",
          `提交生成测试留存策略 v${policy.version}，等待审批。`,
        );
        return {
          changed: true,
          value: { id, at, policy, reason, actor: identity.name },
        };
      });
    },
    async decide(body, actor) {
      exact(body, ["projectId", "repo", "id", "decision", "reason"]);
      const { decision, id } = body;
      if (!["approve", "reject"].includes(decision) || !UUID.test(id))
        invalid();
      const reason = note(body.reason, 300);
      return write(body, actor, ({ pending, policy }, record, identity) => {
        if (!pending || pending.id !== id) conflict("该策略提议已失效。");
        const approve = decision === "approve";
        record(
          { type: decision, proposalId: id, reason, actor: identity.name },
          approve ? "test-policy-approved" : "test-policy-rejected",
          `已${approve ? "批准" : "驳回"}生成测试留存策略 v${pending.policy.version} · 新增覆盖 ≥ ${pending.policy.minNewCoverage}，变异分数 ≥ ${pending.policy.minMutationPercent}%，耗时告警 > ${pending.policy.maxAddedMs} ms。`,
        );
        return {
          changed: true,
          value: { id, decision, policy: approve ? pending.policy : policy },
        };
      });
    },
  };
}
