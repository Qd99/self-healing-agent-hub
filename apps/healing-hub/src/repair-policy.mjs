import { randomUUID } from "node:crypto";
import { validateRepairPolicy } from "../../../packages/framework/src/repair-policy.mjs";
import { digest, projectScope } from "./advanced-model.mjs";
import {
  UUID,
  checkRevision,
  conflict,
  copy,
  fail,
  integer,
  invalid,
  text,
} from "./console-domain.mjs";
import { exact } from "./test-retention.mjs";

function checkedPolicy(value) {
  try {
    return validateRepairPolicy(value);
  } catch {
    invalid();
  }
}

// GitHub aliases share management and leases. Authorization binds the exact reviewed spelling.
function sameRepo(left, right) {
  return left.toLowerCase() === right.toLowerCase();
}

function matchesTarget(policy, project) {
  return (
    policy.repo === project.repo && policy.branch === project.defaultBranch
  );
}

export function validateRepairPolicies({ repairPolicies = [] }) {
  if (!Array.isArray(repairPolicies)) invalid();
  const scopes = new Set();
  const ids = new Set();
  for (const row of repairPolicies) {
    exact(row, ["projectId", "repo", "active", "pending"]);
    const { projectId, repo, active, pending } = row;
    if (text(projectId) !== projectId || text(repo, 200) !== repo) invalid();
    const scope = projectScope({ id: projectId, repo: repo.toLowerCase() });
    if (scopes.has(scope)) invalid();
    scopes.add(scope);
    if (active !== null && checkedPolicy(active).repo !== repo) invalid();
    if (pending !== null) {
      exact(pending, ["id", "policy"]);
      const { id, policy } = pending;
      if (
        typeof id !== "string" ||
        !UUID.test(id) ||
        ids.has(id) ||
        !sameRepo(checkedPolicy(policy).repo, repo) ||
        policy.revision !== (active?.revision ?? 0) + 1
      )
        invalid();
      ids.add(id);
    }
  }
}

// The row survives rejection and default-branch changes. Only its absence is legacy mode.
function findRow(state, project) {
  return state.repairPolicies?.find(
    (row) => row.projectId === project.id && sameRepo(row.repo, project.repo),
  );
}

export function repairPolicyFor(state, project) {
  const row = findRow(state, project);
  if (!row) return undefined;
  return row.active && matchesTarget(row.active, project)
    ? copy(row.active)
    : null;
}

function requireIdle(state, project) {
  if (
    state.tasks.some(
      ({ lease, task, projectScope: owner }) =>
        lease &&
        task.payload.context.source?.kind === "jenkins" &&
        sameRepo(task.payload.repo, project.repo) &&
        (owner === undefined ||
          owner === projectScope({ id: project.id, repo: task.payload.repo })),
    )
  )
    conflict("Jenkins 修复任务仍持有租约，暂不能切换策略。");
}

function denyScope() {
  fail(403, "REPAIR_SCOPE_DENIED", "修复策略与当前项目、仓库或分支不符。");
}

export function createRepairPolicyService({
  store,
  loadConfig,
  mutate,
  audit,
}) {
  function write({ projectId, repo, reason }, actor, change) {
    text(reason, 300);
    return mutate(
      actor,
      (state, { project }, identity, time) => {
        if (projectId !== project.id || repo !== project.repo) denyScope();
        const row = findRow(state, project);
        const { action, policy, value } = change(state, project, row);
        audit(
          state,
          action,
          `v${policy.revision} · ${digest(policy)}`,
          identity,
          time.toISOString(),
        );
        state.activity[0].projectScope = projectScope(project);
        return { changed: true, value: copy(value) };
      },
      false,
    );
  }

  return {
    async read() {
      const { project } = await loadConfig();
      const row = findRow(await store.read(), project);
      return copy({
        active: row?.active ?? null,
        pending: row?.pending ?? null,
      });
    },

    async propose(body, actor) {
      exact(body, [
        "projectId",
        "repo",
        "branch",
        "expectedRevision",
        "checks",
        "prepareDigest",
        "writePaths",
        "allowPublish",
        "reason",
      ]);
      const { projectId, repo, expectedRevision, reason, ...fields } =
        copy(body);
      const policy = checkedPolicy({
        revision: integer(expectedRevision) + 1,
        repo,
        ...fields,
      });
      return write(
        { projectId, repo, reason },
        actor,
        (state, project, row) => {
          if (!matchesTarget(policy, project)) denyScope();
          checkRevision(expectedRevision, row?.active?.revision ?? 0);
          if (row?.pending) conflict("已有待审批的修复策略。");
          if (!row) {
            requireIdle(state, project);
            row = { projectId, repo, active: null, pending: null };
            (state.repairPolicies ??= []).push(row);
          }
          row.pending = { id: randomUUID(), policy };
          return {
            action: "repair-policy-proposed",
            policy,
            value: row.pending,
          };
        },
      );
    },

    async decide(body, actor) {
      exact(body, ["projectId", "repo", "id", "decision", "reason"]);
      const { id, decision } = body;
      if (
        typeof id !== "string" ||
        !UUID.test(id) ||
        !["approve", "reject"].includes(decision)
      )
        invalid();
      return write(body, actor, (state, project, row) => {
        if (row?.pending?.id !== id) conflict("修复策略提议已失效。");
        const { policy } = row.pending;
        const approve = decision === "approve";
        if (approve) {
          if (!matchesTarget(policy, project)) denyScope();
          requireIdle(state, project);
          row.repo = policy.repo;
          row.active = policy;
        }
        row.pending = null;
        return {
          action: approve ? "repair-policy-approved" : "repair-policy-rejected",
          policy,
          value: { id, decision, policy: row.active },
        };
      });
    },
  };
}
