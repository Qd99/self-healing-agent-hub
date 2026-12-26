import {
  commandFingerprint,
  copy,
  fail,
  object,
  text,
} from "./console-domain.mjs";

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
