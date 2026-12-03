import { createServer } from "node:http";
import { lstat } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import {
  intakeMaxBytes,
  intakePath,
  parseIntakeQuery,
} from "../../packages/contract/src/intake.mjs";

/** Private read service; no shared HTTP handler or process lifecycle with Autoloop. */
export async function listenIntake(source, socketPath) {
  if (
    typeof socketPath !== "string" ||
    !isAbsolute(socketPath) ||
    Buffer.byteLength(socketPath) >= 104 ||
    socketPath.includes("\0")
  )
    throw new Error("接单 socket 路径无效。");
  const parent = await lstat(dirname(socketPath));
  if (
    !parent.isDirectory() ||
    parent.mode & 0o027 ||
    (parent.uid !== 0 && parent.uid !== process.getuid?.())
  )
    throw new Error("接单 socket 需要可信且不可由调用方写入的运行目录。");
  try {
    await lstat(socketPath);
    throw new Error("接单 socket 路径已被占用，未删除任何现有文件。");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const reply = (response, status, body, headers = {}) => {
    const bytes = Buffer.from(JSON.stringify(body));
    response.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "content-length": bytes.length,
      Connection: "close",
      ...headers,
    });
    response.end(bytes);
  };
  const server = createServer(
    { maxHeaderSize: 4096, requestTimeout: 3000, headersTimeout: 2500 },
    (request, response) => {
      const url = request.url ?? "";
      if (url !== intakePath && !url.startsWith(intakePath + "?"))
        return reply(response, 404, { error: { code: "INTAKE_NOT_FOUND" } });
      if (request.method !== "GET")
        return reply(
          response,
          405,
          { error: { code: "INTAKE_METHOD" } },
          { Allow: "GET" },
        );
      if (
        url.length > 512 ||
        url.includes("#") ||
        request.headers["transfer-encoding"] ||
        (request.headers["content-length"] &&
          request.headers["content-length"] !== "0")
      )
        return reply(response, 400, { error: { code: "INTAKE_BAD_QUERY" } });
      let page;
      try {
        page = source.read(
          parseIntakeQuery(new URLSearchParams(url.slice(intakePath.length))),
        );
      } catch (error) {
        const code =
          error.code === "INTAKE_BAD_QUERY"
            ? "INTAKE_BAD_QUERY"
            : "INTAKE_UNAVAILABLE";
        return reply(response, code === "INTAKE_BAD_QUERY" ? 400 : 503, {
          error: { code },
        });
      }
      if (Buffer.byteLength(JSON.stringify(page)) > intakeMaxBytes)
        return reply(response, 503, { error: { code: "INTAKE_TOO_LARGE" } });
      reply(response, 200, page);
    },
  );
  server.maxConnections = 16;
  server.setTimeout(3000, (socket) => socket.destroy());
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    // Set restrictive mode at bind time, not in a later chmod window.
    const mask = process.umask(0o117);
    try {
      server.listen(socketPath, () => {
        server.off("error", reject);
        resolve();
      });
    } finally {
      process.umask(mask);
    }
  });
  let closing;
  return {
    close() {
      if (!closing) {
        closing = new Promise((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
        server.closeAllConnections();
      }
      return closing;
    },
  };
}
