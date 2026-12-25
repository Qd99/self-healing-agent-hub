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

function policyFor(state, repo) {
  return state.pathPolicies.find(
    (policy) => policy.repo === repo.toLowerCase(),
  );
}

export function initializePathPolicy(state, config) {
  const repo = config.project.repo.toLowerCase();
  if (policyFor(state, repo)) return false;
  // Tasks are newest first. An upgrade must not silently adopt an edited file
  // over the most recent policy that this repository actually used.
  const latest = state.tasks.find(
    (entry) => entry.task.payload.repo.toLowerCase() === repo,
  );
  state.pathPolicies.push({
    repo,
    revision: 0,
    protectedPaths:
      (latest ? latest.safety : config.safety).protectedPaths ?? [],
  });
  return true;
}

function pendingChange(config, policy) {
  const protectedPaths = config.safety.protectedPaths ?? [];
  if (
    !policy ||
    (protectedPaths.length === policy.protectedPaths.length &&
      protectedPaths.every((path) => policy.protectedPaths.includes(path)))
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

function effectivePaths(policy, frozen = []) {
  return [
    ...new Set([
      ...MANDATORY_EDIT_PATHS,
      ...frozen,
      ...(policy?.protectedPaths ?? []),
    ]),
  ];
}

export function pathSnapshot(state, config) {
  const policy = policyFor(state, config.project.repo);
  const change = pendingChange(config, policy);
  return {
    safety: {
      ...config.safety,
      protectedPaths: effectivePaths(policy),
    },
    ...(change ? { protectedPathChange: change } : {}),
  };
}

export function taskSafety(state, config, retryOf) {
  const policy = policyFor(
    state,
    retryOf?.task.payload.repo ?? config.project.repo,
  );
  if (!policy && !retryOf) conflict("保护清单尚未初始化，请刷新后重试。");
  return {
    ...config.safety,
    protectedPaths: (policy ?? retryOf.safety).protectedPaths ?? [],
  };
}

// Only live decisions overlay current rules. Never rewrite the policy used
// to verify an existing proposal's identity when reading historical state.
export function taskProtection(state, entry) {
  return effectivePaths(
    policyFor(state, entry.task.payload.repo),
    entry.safety.protectedPaths,
  );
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
    if (!Array.isArray(diff) || diff.length > 100) return;
    const patterns = taskProtection(state, entry);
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
        validateCandidatePathV2(blocked.path);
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
