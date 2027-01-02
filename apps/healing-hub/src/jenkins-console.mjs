import { stripVTControlCharacters } from "node:util";
import { isJenkinsJobName, jenkinsWorkspace } from "../../../packages/contract/src/jenkins-workspace.mjs";
import { HealingError } from "./console-store.mjs";
import { jenkinsJobUrl } from "./jenkins-source.mjs";

export const consoleTextLimit = 65536;
const fingerprint = jenkinsWorkspace.sourceFingerprint;

const badQuery = () =>
  new HealingError(400, "BAD_REQUEST", "Jenkins 控制台日志查询参数无效。");

function normalizedNumber(value) {
  const number =
    typeof value === "string" && /^(0|[1-9]\d*)$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

export function parseJenkinsConsoleQuery(params) {
  const query = Object.fromEntries(params);
  if (Object.keys(query).length !== params.size) throw badQuery();
  const number = normalizedNumber(query.number);
  const timestampMs = normalizedNumber(query.timestampMs);
  const start = query.start === undefined ? 0 : normalizedNumber(query.start);
  if (
    typeof query.projectId !== "string" ||
    !query.projectId.trim() ||
    typeof query.source !== "string" ||
    !fingerprint.test(query.source) ||
    !number ||
    timestampMs === null ||
    start === null
  )
    throw badQuery();
  if (query.job !== undefined && !isJenkinsJobName(query.job)) throw badQuery();
  const allowed = new Set(["projectId", "source", "number", "timestampMs", "job", "start"]);
  if (Object.keys(query).some((key) => !allowed.has(key))) throw badQuery();
  return {
    projectId: query.projectId,
    source: query.source,
    number,
    timestampMs,
    start,
    ...(query.job ? { job: query.job } : {}),
  };
}

const stripTags = (value) =>
  value
    .replace(/<span class="timestamp">[\s\S]*?<\/span>/g, "")
    .replace(/<span style="display: none">[\s\S]*?<\/span>/g, "")
    .replace(/<[^<>]*>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\r\n?/g, "\n");

export function sanitizeJenkinsConsole(text, connection) {
  const plain = stripVTControlCharacters(stripTags(String(text ?? "")));
  const clean = connection?.redactCredentials ? connection.redactCredentials(plain) : plain;
  return clean
    .replace(/-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY-----|$)/g, "[REDACTED]")
    .replace(/\b(?:gh[pousr]_|github_pat_|glpat-|xox[baprs]-|sk-)[\w-]{10,}/g, "[REDACTED]")
    .replace(/(https?:\/\/)[^\s/@]+@/gi, "$1[REDACTED]@")
    .replace(/(https?:\/\/[^\s?#]+)\?[^\s]*/gi, "$1?[REDACTED]")
    .replace(
      /(?:authorization|cookie|api[_-]?key|password|passwd|token|secret|private[_-]?key|credential|access[_-]?key|signature)["']?\s*[:=][^\n]*/gi,
      "[REDACTED]",
    )
    .replace(
      /(?:\b(?:bearer|basic)\s+|--(?:password|token|secret|user)\s+|\b(?:docker|podman)\s+login\b|\bcurl\b[^\n]*?\s-u\s+)[^\n]+/gi,
      "[REDACTED]",
    );
}

async function readBoundedText(fetchImpl, url, headers, origin, maxBytes) {
  const target = new URL(url);
  if (target.origin !== origin || target.username || target.password)
    throw new HealingError(400, "INVALID_REQUEST", "Jenkins 日志目标无效。");
  const response = await fetchImpl(target.href, {
    method: "GET",
    headers: { ...headers, Accept: "text/plain" },
    redirect: "error",
  });
  if (response.status === 401 || response.status === 403)
    return { state: "forbidden" };
  if (response.status === 404) return { state: "not-collected" };
  if (!response.ok) return { state: "upstream-error" };
  const reader = response.body?.getReader?.();
  const chunks = [];
  let bytes = 0;
  let truncated = false;
  if (reader) {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const buf = Buffer.from(value);
      if (bytes + buf.length > maxBytes) {
        chunks.push(buf.subarray(0, maxBytes - bytes));
        bytes = maxBytes;
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(buf);
      bytes += buf.length;
    }
  } else {
    const buf = Buffer.from(await response.arrayBuffer());
    truncated = buf.length > maxBytes;
    chunks.push(buf.subarray(0, maxBytes));
    bytes = Math.min(buf.length, maxBytes);
  }
  return { state: truncated ? "partial" : "ready", text: Buffer.concat(chunks).toString("utf8"), bytes, truncated };
}

export async function readJenkinsConsole({
  connection,
  catalog,
  query,
  fetchImpl = globalThis.fetch,
  clock = () => new Date(),
}) {
  const jobName = query.job ?? connection.jobName;
  const binding = {
    projectId: connection.binding.projectId,
    sourceFingerprint: query.source,
    observedAt: new Date(clock()).toISOString(),
  };
  const empty = (state) => ({
    ...binding,
    state,
    jobName,
    buildNumber: query.number,
    timestampMs: query.timestampMs,
    start: query.start,
    data: null,
  });
  if (!connection.openReader || !connection.baseUrl) return empty("unconfigured");
  if (query.projectId !== connection.binding.projectId) throw new HealingError(409, "JENKINS_SELECTION_STALE", "Jenkins 构建选择已过期，请刷新构建列表。");
  if (query.job) {
    if (!catalog || !["ready", "partial"].includes(catalog.state))
      return empty(catalog?.state === "forbidden" ? "forbidden" : "upstream-error");
    const item = (catalog.items ?? []).find((entry) => entry.jobName === jobName);
    if (!item) throw new HealingError(400, "BAD_REQUEST", "Jenkins 工作区查询参数无效。");
    if (item.sourceFingerprint !== query.source)
      throw new HealingError(409, "JENKINS_SELECTION_STALE", "Jenkins 构建选择已过期，请刷新构建列表。");
    if (jobName !== connection.jobName && !connection.catalogEvidence)
      return empty("forbidden");
  } else if (query.source !== connection.binding.sourceFingerprint) {
    throw new HealingError(409, "JENKINS_SELECTION_STALE", "Jenkins 构建选择已过期，请刷新构建列表。");
  }
  const jobUrl = jenkinsJobUrl(connection.baseUrl, jobName.split("/"));
  const startQuery = query.start > 0 ? `?start=${query.start}` : "";
  const headers = {};
  const reader = connection.openReader();
  try {
    let identity;
    try {
      identity = await reader.get(
        `${jobUrl}${query.number}/api/json?tree=${encodeURIComponent("number,timestamp")}`,
      );
    } catch (error) {
      if (error.upstreamStatus === 401 || error.upstreamStatus === 403) return empty("forbidden");
      if (error.upstreamStatus === 404) return empty("not-collected");
      throw error;
    }
    if (identity.data?.number !== query.number || identity.data?.timestamp !== query.timestampMs)
      throw new HealingError(409, "JENKINS_SELECTION_STALE", "Jenkins 构建选择已过期，请刷新构建列表。");
    const origin = new URL(connection.baseUrl).origin;
    const fetchText = connection.authorizedFetch
      ? (url, options) => connection.authorizedFetch(url, options)
      : fetchImpl;
    const result = await readBoundedText(
      fetchText,
      `${jobUrl}${query.number}/consoleText${startQuery}`,
      headers,
      origin,
      consoleTextLimit,
    );
    if (result.state !== "ready" && result.state !== "partial") return empty(result.state);
    const text = sanitizeJenkinsConsole(result.text, connection);
    const bytes = Buffer.byteLength(text, "utf8");
    return {
      ...binding,
      state: result.truncated ? "partial" : text.trim() ? "ready" : "no-data",
      jobName,
      buildNumber: query.number,
      timestampMs: query.timestampMs,
      start: query.start,
      data: {
        text,
        truncated: result.truncated,
        bytes,
        truncateAt: result.truncated ? query.start + result.bytes : null,
        nextStart: result.truncated ? query.start + result.bytes : null,
      },
    };
  } finally {
    reader.close();
  }
}
