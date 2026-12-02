import { HealingError } from "./console-store.mjs";
export const upstreamError = () =>
  new HealingError(
    502,
    "UPSTREAM_UNAVAILABLE",
    "上游读取未能完成，请检查服务配置与权限。",
  );

class UpstreamHttpError extends Error {
  constructor(status, headers) {
    super(`Upstream HTTP ${status}`);
    this.upstreamStatus = status;
    this.rateLimit = readRateLimit(headers);
    this.rateLimitHint =
      /^0{1,9}$/.test(headers.get("x-ratelimit-remaining") ?? "") ||
      /^\d{1,9}$/.test(headers.get("retry-after") ?? "");
  }
}

/** The default budget every read shares unless a caller declares a larger one. */
export const defaultMaxBytes = 262144;

/**
 * Upstream quota headers are advisory metadata, not content. Only the two
 * numeric GitHub-style fields are exposed, and a malformed pair reads as
 * "unknown" instead of a fabricated zero.
 */
function readRateLimit(headers) {
  const remaining = headers.get("x-ratelimit-remaining");
  const reset = headers.get("x-ratelimit-reset");
  if (!/^\d{1,9}$/.test(remaining ?? "") || !/^\d{1,12}$/.test(reset ?? ""))
    return null;
  return { remaining: Number(remaining), resetAt: Number(reset) * 1000 };
}

/**
 * One budget/deadline covers the entire logical read, including every page.
 *
 * `maxBytes` is declared per caller rather than raised globally. Some upstream
 * pages are legitimately larger than the default — a GitHub issue list of 20
 * carries up to 65536 characters of body per issue — and those call sites say
 * so explicitly instead of the whole service inheriting a looser limit.
 */
export function createJsonReader({
  fetchImpl = globalThis.fetch,
  origin,
  headers = {},
  maxTimeoutMs = 10_000,
  timeoutMs = maxTimeoutMs,
  classifyHttpStatus = false,
  maxBytes = defaultMaxBytes,
}) {
  let count = 0,
    total = 0;
  if (!Number.isSafeInteger(maxTimeoutMs) || maxTimeoutMs < 1)
    throw new TypeError("maxTimeoutMs must be a positive safe integer.");
  const controller = new AbortController();
  const budgetMs = Math.min(timeoutMs, maxTimeoutMs);
  const expiresAt = performance.now() + budgetMs;
  const expired = () =>
    controller.signal.aborted || performance.now() >= expiresAt;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1)
    throw new TypeError("maxBytes must be a positive safe integer.");
  // The whole-read total never falls below one maximum-size page, so a single
  // page at the declared limit is still readable.
  const totalLimit = Math.max(1048576, maxBytes);
  let rejectDeadline;
  const deadline = new Promise((_, reject) => {
    rejectDeadline = reject;
  });
  const timer = setTimeout(() => {
    controller.abort();
    rejectDeadline(upstreamError());
  }, budgetMs);
  deadline.catch(() => {});
  async function get(url, { etag } = {}) {
    try {
      const target = new URL(url);
      if (
        expired() ||
        target.origin !== origin ||
        target.username ||
        target.password ||
        ++count > 8
      )
        throw upstreamError();
      return await Promise.race([
        deadline,
        (async () => {
          const response = await fetchImpl(target.href, {
            method: "GET",
            headers: etag ? { ...headers, "If-None-Match": etag } : headers,
            redirect: "error",
            signal: controller.signal,
          });
          const redirected =
            response.redirected ||
            (response.url && new URL(response.url).origin !== origin);
          const inactive = expired();
          if (!inactive && !redirected && etag && response.status === 304)
            return {
              notModified: true,
              rateLimit: readRateLimit(response.headers),
            };
          if (
            inactive ||
            redirected ||
            !response.ok ||
            Number(response.headers.get("content-length")) > maxBytes
          ) {
            if (classifyHttpStatus) {
              void response.body?.cancel().catch(() => {});
              if (
                !inactive &&
                !redirected &&
                (typeof classifyHttpStatus === "function"
                  ? classifyHttpStatus(response.status)
                  : [401, 403, 404].includes(response.status))
              )
                throw new UpstreamHttpError(response.status, response.headers);
            }
            throw upstreamError();
          }
          const chunks = [];
          let bytes = 0;
          for await (const chunk of response.body ?? []) {
            bytes += chunk.length;
            total += chunk.length;
            if (bytes > maxBytes || total > totalLimit) {
              controller.abort();
              throw upstreamError();
            }
            chunks.push(Buffer.from(chunk));
          }
          if (expired()) throw upstreamError();
          return {
            data: JSON.parse(Buffer.concat(chunks).toString("utf8")),
            link: response.headers.get("link"),
            etag: response.headers.get("etag"),
            rateLimit: readRateLimit(response.headers),
          };
        })(),
      ]);
    } catch (error) {
      if (classifyHttpStatus && error instanceof UpstreamHttpError) throw error;
      throw upstreamError();
    }
  }
  return {
    get,
    close() {
      clearTimeout(timer);
      controller.abort();
    },
  };
}
