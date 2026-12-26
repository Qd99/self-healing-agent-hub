import {
  DEFAULT_CONTEXT_BUDGET,
  budgetTriggers,
} from "../../../packages/framework/src/context-budget.mjs";

// Log strings are escaped twice, first as task JSON and then as message content.
function logBytes(text) {
  return Buffer.byteLength(JSON.stringify(JSON.stringify(text))) - 6;
}

function excerpt(text, bytes, tail = false) {
  let result = "";
  for (const point of tail ? [...text].reverse() : text) {
    bytes -= logBytes(point);
    if (bytes < 0) break;
    result = tail ? point + result : result + point;
  }
  return result;
}

function summarize(text, limit) {
  const edge = Math.floor(limit / 4);
  const head = excerpt(text, edge);
  const tail = excerpt(text, edge, true);
  const diagnostics = new Set();
  const causes = new Set();
  const frames = new Set();
  for (const line of text.split(/\r\n|[\r\n]/)) {
    if (/^\s*PASS\b/i.test(line)) continue;
    const location = line.match(
      /(?:^|[\s(])[^\s()]{1,500}\.\w{1,16}(?:\(\d+,\d+\)|:\d+(?::\d+)?)/,
    );
    // Ignore status counts, not assertions such as "expected 0 errors, got 1".
    const cause = /^\s*at\s/.test(line)
      ? -1
      : line
          .replace(/\b0\s+(?:errors?|failures?)\b/gi, (value) =>
            " ".repeat(value.length),
          )
          .search(
            /\b(?:\w*Error|\w*Exception|fail(?:ed|ure)?|fatal|assert|expected|panic)\b|错误|失败/i,
          );
    if (cause < 0 && !location) continue;
    const group = cause < 0 ? frames : location ? diagnostics : causes;
    if (group.size === 3) continue;
    const index = location?.index ?? cause;
    const prefixRoom = Math.min(540, limit / 20);
    const prefix =
      cause >= 0 && cause < index
        ? excerpt(line.slice(cause, index), prefixRoom)
        : excerpt(line.slice(0, index), prefixRoom, true);
    group.add(prefix + line.slice(index));
    if (diagnostics.size === 3) break;
  }
  const details = [...diagnostics, ...causes, ...frames].slice(0, 3);
  if (!details.length) return head + "[truncated]" + tail;
  const room =
    limit -
    logBytes(head + "…\n\n…" + tail) -
    (details.length - 1) * logBytes("\n");
  const snippets = details.map((line) => excerpt(line, room / details.length));
  return head + "…\n" + snippets.join("\n") + "\n…" + tail;
}

export function boundedCheckLog(output) {
  const text = String(output ?? "");
  return Buffer.byteLength(text) <= 8192 ? text : summarize(text, 8192);
}

function compact(failures, available) {
  const logs = [];
  for (const check of failures) {
    for (const key of ["stdout", "stderr"]) {
      if (typeof check[key] !== "string" || !check[key]) continue;
      const size = logBytes(check[key]);
      available += size;
      logs.push({ check, key, size });
    }
  }
  // Keep short logs intact and divide the remaining space among longer streams.
  logs.sort((a, b) => a.size - b.size);
  for (const [i, { check, key, size }] of logs.entries()) {
    const share = Math.floor(available / (logs.length - i));
    const limit = Math.max(64, Math.min(8192, share));
    if (size > limit) check[key] = summarize(check[key], limit);
    available -= logBytes(check[key]);
  }
}

export async function prepareModelBody(
  request,
  checkCount,
  limits,
  onContextBudget,
) {
  const { maxInputTokens: configured, maxMessages } = {
    ...DEFAULT_CONTEXT_BUDGET,
    ...limits,
  };
  const maxInputTokens = Math.min(
    configured,
    DEFAULT_CONTEXT_BUDGET.maxInputTokens,
  );
  const body = JSON.stringify(request);
  const bytes = Buffer.byteLength(body);
  const messages = 2 + checkCount;
  const snapshot = JSON.parse(body);
  const input = JSON.parse(snapshot.messages[1].content);
  const failures = input.failures ?? [];
  const oversizedLog = failures.some(
    ({ stdout, stderr }) =>
      Buffer.byteLength(stdout ?? "") > 8192 ||
      Buffer.byteLength(stderr ?? "") > 8192,
  );
  if (
    !budgetTriggers({
      tokens: bytes,
      messages,
      maxInputTokens,
      maxMessages,
      oversizedLog,
    }).length
  )
    return body;

  // Work on the measured snapshot across both asynchronous audit writes.
  const failedChecks = failures.filter((check) => check.exitCode !== 0).length;
  const files = input.context?.length ?? 0;
  async function audit(phase, tokens, messages) {
    try {
      await onContextBudget({
        phase,
        ...(phase === "started" && oversizedLog ? { oversizedLog } : {}),
        maxInputTokens,
        maxMessages,
        tokens,
        messages,
        bytes: tokens,
        failedChecks,
        files,
      });
    } catch {
      const error = new Error("Context budget audit failed");
      if (phase === "blocked")
        error.code = "CONTEXT_BUDGET_BLOCKED_UNCONFIRMED";
      throw error;
    }
  }

  await audit("started", bytes, messages);
  compact(failures, maxInputTokens - bytes);
  snapshot.messages[1].content = JSON.stringify(input);
  const summary = JSON.stringify(snapshot);
  const tokens = Buffer.byteLength(summary);
  const blocked = !(tokens <= maxInputTokens && maxMessages >= 2);
  await audit(blocked ? "blocked" : "compacted", tokens, 2);
  if (blocked) throw new Error("Context budget exceeded");
  return summary;
}

export const BUDGET_FAILURES = [
  [
    "Context budget exceeded",
    [
      "CONTEXT_BUDGET_EXCEEDED",
      "上下文压缩后仍超出预算，已停止模型请求。请缩小检查输出或上下文范围。",
    ],
  ],
  [
    "Model context byte limit exceeded",
    [
      "CONTEXT_BUDGET_EXCEEDED",
      "指定的上下文文件超过 128 KiB，已停止模型请求，请减少文件。",
    ],
  ],
  [
    "Context budget audit failed",
    [
      "CONTEXT_BUDGET_AUDIT_FAILED",
      "上下文预算记录未获确认，已停止模型请求。请核对 Hub 版本和租约。",
    ],
  ],
];
