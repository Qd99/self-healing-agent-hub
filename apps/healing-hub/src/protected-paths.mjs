import {
  MANDATORY_EDIT_PATHS,
  isProtectedEditPath,
  validateCandidatePathV2,
} from "../../../packages/framework/src/candidate.mjs";
import {
  commandFingerprint,
  conflict,
  invalid,
  object,
} from "./console-domain.mjs";
import { HealingError } from "./console-store.mjs";

function savedPolicy(state, repo) {
  return state.pathPolicies.find(
    (policy) => policy.repo === repo.toLowerCase(),
  );
}

// Before the first approval the newest frozen task is the legacy baseline,
// including for read-only snapshots and retries initiated from another repo.
function policyFor(state, repository) {
  const repo = repository.toLowerCase();
  const saved = savedPolicy(state, repo);
  if (saved) return saved;
  const latest = state.tasks.find(
    (entry) => entry.task.payload.repo.toLowerCase() === repo,
  );
  if (!latest) return;
  return {
    repo,
    revision: 0,
    protectedPaths: [...new Set(latest.safety.protectedPaths ?? [])],
  };
}

export function initializePathPolicy(state, config) {
  const repo = config.project.repo.toLowerCase();
  if (policyFor(state, repo)) return false;
  state.pathPolicies.push({
    repo,
    revision: 0,
    protectedPaths: config.safety.protectedPaths ?? [],
  });
  return true;
}

function pendingChange(config, policy) {
  const protectedPaths = config.safety.protectedPaths ?? [];
  if (!policy) return;
  const previous = new Set(policy.protectedPaths);
  const proposed = new Set(protectedPaths);
  if (
    previous.size === proposed.size &&
    protectedPaths.every((path) => previous.has(path))
  )
    return;
  return {
    changeId: commandFingerprint("protected-paths", {
      projectId: config.project.id,
      policy,
      protectedPaths,
    }),
    previousPaths: policy.protectedPaths,
    protectedPaths,
  };
}

function effectivePaths(patterns = []) {
  return [...new Set([...MANDATORY_EDIT_PATHS, ...patterns])];
}

export function pathSnapshot(state, config) {
  const policy = policyFor(state, config.project.repo);
  const change = pendingChange(config, policy);
  return {
    safety: {
      ...config.safety,
      protectedPaths: effectivePaths(policy?.protectedPaths),
    },
    ...(change ? { protectedPathChange: change } : {}),
  };
}

export function taskSafety(state, config, retryOf) {
  const policy = policyFor(
    state,
    retryOf?.task.payload.repo ?? config.project.repo,
  );
  if (!policy) conflict("保护清单尚未初始化，请刷新后重试。");
  return {
    ...config.safety,
    protectedPaths: policy.protectedPaths,
  };
}

// Only live decisions overlay current rules. Never rewrite the policy used
// to verify an existing proposal's identity when reading historical state.
function taskPatterns(state, entry) {
  const current = policyFor(state, entry.task.payload.repo);
  return [
    ...new Set([
      ...(entry.safety.protectedPaths ?? []),
      ...(current?.protectedPaths ?? []),
    ]),
  ];
}

export function taskProtection(state, entry) {
  const configured = taskPatterns(state, entry);
  return {
    protectedPaths: effectivePaths(configured),
    editOnlyPaths: MANDATORY_EDIT_PATHS.filter(
      (path) => !configured.includes(path),
    ),
  };
}

export function createPathProtection({ audit, mutate }) {
  function approveProtectedPaths(body, actor) {
    return mutate(actor, (state, config, identity, time) => {
      object(body);
      if (Object.keys(body).some((key) => key !== "changeId")) invalid();
      const policy = policyFor(state, config.project.repo);
      const change = pendingChange(config, policy);
      if (!change || change.changeId !== body.changeId)
        conflict("保护清单已变化或已处理，请重新核对。");
      policy.protectedPaths = change.protectedPaths;
      policy.revision += 1;
      if (!savedPolicy(state, policy.repo)) state.pathPolicies.push(policy);
      const message = `已批准 ${policy.repo} 保护清单第 ${policy.revision} 版，变更 ${change.changeId}。`;
      audit(
        state,
        "approve-protected-paths",
        message,
        identity,
        time.toISOString(),
      );
      return { changed: true, value: { message } };
    });
  }

  function denyProtectedEdit(state, entry, actor, at, phase, submission) {
    const diff = submission ? submission.diff : entry.diff;
    if (!Array.isArray(diff)) return;
    if (diff.length > 100) {
      const message = "候选方案超过 100 个文件，已拒绝。";
      audit(
        state,
        "proposal-limit-denied",
        message,
        actor,
        at,
        entry.task.id,
        "warning",
      );
      return {
        changed: true,
        value: new HealingError(400, "INVALID_REQUEST", message),
      };
    }
    const patterns = taskPatterns(state, entry);
    const blocked = diff.find(
      (item) =>
        typeof item?.path === "string" &&
        item.path.length <= 500 &&
        isProtectedEditPath(item.path.trim(), patterns),
    );
    if (!blocked) return;
    const message = `候选方案涉及受保护的路径，已阻止${phase}。`;
    audit(
      state,
      "protected-path-denied",
      message,
      actor,
      at,
      entry.task.id,
      "warning",
    );
    // Keep the v2 protocol's invalid-path response, including .git components.
    if (submission?.candidate) {
      try {
        for (const item of diff) validateCandidatePathV2(item?.path);
      } catch {
        return {
          changed: true,
          value: new HealingError(400, "INVALID_REQUEST", "候选方案路径无效。"),
        };
      }
    }
    return {
      changed: true,
      value: new HealingError(422, "PROTECTED_PATH", message),
    };
  }

  return { approveProtectedPaths, denyProtectedEdit };
}
