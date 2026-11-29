import { HealingError } from "./console-store.mjs";
export const upstreamError = () =>
  new HealingError(
    502,
    "UPSTREAM_UNAVAILABLE",
    "上游读取未能完成，请检查服务配置与权限。",
  );

class UpstreamHttpError extends Error {
  constructor(status) {
    super(`Upstream HTTP ${status}`);
    this.upstreamStatus = status;
  }
}

/** One budget/deadline covers the entire logical read, including every page. */
export function createJsonReader({
  fetchImpl = globalThis.fetch,
  origin,
  headers = {},
  timeoutMs = 10000,
  classifyHttpStatus = false,
}) {
  let count = 0,
    total = 0;
  const controller = new AbortController();
  const budgetMs = Math.min(timeoutMs, 10000);
  const expiresAt = performance.now() + budgetMs;
  const expired = () =>
    controller.signal.aborted || performance.now() >= expiresAt;
  let rejectDeadline;
  const deadline = new Promise((_, reject) => {
    rejectDeadline = reject;
  });
  const timer = setTimeout(() => {
    controller.abort();
    rejectDeadline(upstreamError());
  }, budgetMs);
  deadline.catch(() => {});
  async function get(url) {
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
            headers,
            redirect: "error",
            signal: controller.signal,
          });
          const redirected =
            response.redirected ||
            (response.url && new URL(response.url).origin !== origin);
          const inactive = expired();
          if (
            inactive ||
            redirected ||
            !response.ok ||
            Number(response.headers.get("content-length")) > 262144
          ) {
            if (classifyHttpStatus) {
              void response.body?.cancel().catch(() => {});
              if (
                !inactive &&
                !redirected &&
                [401, 403, 404].includes(response.status)
              )
                throw new UpstreamHttpError(response.status);
            }
            throw upstreamError();
          }
          const chunks = [];
          let bytes = 0;
          for await (const chunk of response.body ?? []) {
            bytes += chunk.length;
            total += chunk.length;
            if (bytes > 262144 || total > 1048576) {
              controller.abort();
              throw upstreamError();
            }
            chunks.push(Buffer.from(chunk));
          }
          if (expired()) throw upstreamError();
          return {
            data: JSON.parse(Buffer.concat(chunks).toString("utf8")),
            link: response.headers.get("link"),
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
