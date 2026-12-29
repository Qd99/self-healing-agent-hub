import { isGithubWorkspaceRepo } from "../../../packages/contract/src/validate.mjs";
import { projectOf } from "./workbench-records.mjs";
import {
  commandFingerprint,
  copy,
  exactFields,
  fail,
  integer,
  invalid,
  object,
  text,
} from "./console-domain.mjs";

export function triggerIssueNumber(input, project) {
  if (!Object.hasOwn(input, "issueBinding")) return;
  const binding = input.issueBinding;
  exactFields(binding, ["projectId", "repo", "number"]);
  if (
    binding.projectId !== project.id ||
    binding.repo !== project.repo ||
    !isGithubWorkspaceRepo(binding.repo) ||
    integer(binding.number) < 1
  )
    invalid();
  return binding.number;
}

export function retryReplayKey(state, project, action, items) {
  if (action !== "retry") return;
  const ids = new Set(items.map((item) => item.id));
  const bound = state.tasks.some(
    ({ task }) => ids.has(task.id) && task.payload.context.issueNumber !== undefined,
  );
  if (bound) return projectOf(project);
}

export function previousRequest(state, id, identity) {
  return state.requests.find(
    (item) => item.id === id && item.actorId === identity.id,
  );
}

export function idempotent(
  state,
  command,
  body,
  identity,
  operation,
  replayKey,
) {
  object(body);
  if (body.requestId === undefined) return operation();
  const id = text(body.requestId, 128);
  const fingerprint = commandFingerprint(command, body);
  const previous = previousRequest(state, id, identity);
  if (previous) {
    if (
      previous.command !== command ||
      previous.fingerprint !== fingerprint ||
      (previous.replayKey && previous.replayKey !== replayKey)
    )
      fail(
        409,
        "IDEMPOTENCY_CONFLICT",
        "此请求标识已用于其他操作或内容，请勿重复使用。",
      );
    return { changed: false, value: copy(previous.result) };
  }
  if (state.requests.length >= 50000)
    fail(503, "STORE_FULL", "请求历史已达到存储上限。");
  const result = operation();
  state.requests.push({
    id,
    actorId: identity.id,
    command,
    fingerprint,
    ...(replayKey && { replayKey }),
    result: copy(result.value),
  });
  return { ...result, changed: true };
}
