/**
 * Low-level HTTP transport, JSON response/body framing, and symlink-safe
 * static asset security primitives for the Healing Hub console server.
 */
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  relative,
  resolve,
  sep,
} from "node:path";
import { ConsoleError } from "./console-config.mjs";

const mediaTypes = new Map([
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
  [".ico", "image/x-icon"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
]);

export function json(response, status, value, headers = {}) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });
  response.end(body);
}

export function fail(response, status, code, message, headers) {
  json(response, status, { error: { code, message } }, headers);
}

export function pathname(request) {
  let path;
  try {
    // Inspect the original path before a URL parser can normalize away '..'.
    path = decodeURIComponent((request.url ?? "/").split("?")[0]);
  } catch {
    throw new ConsoleError(400, "BAD_REQUEST", "Malformed request path.");
  }
  if (path.includes("\0"))
    throw new ConsoleError(400, "BAD_REQUEST", "Malformed request path.");
  if (
    !path.startsWith("/") ||
    path.includes("\\") ||
    path.split("/").some((part) => part.startsWith("."))
  ) {
    throw new ConsoleError(404, "NOT_FOUND", "Resource not found.");
  }
  return path;
}

export function withinDirectory(root, path) {
  const difference = relative(root, path);
  return (
    difference === "" ||
    (difference !== ".." &&
      !difference.startsWith(`..${sep}`) &&
      !isAbsolute(difference))
  );
}

// Storage may not exist yet. Resolve the nearest existing ancestor so a
// symlinked parent cannot place new private state beneath the public tree.
export async function canonicalPath(path) {
  const remaining = [];
  let current = resolve(path);
  for (;;) {
    try {
      return resolve(await realpath(current), ...remaining);
    } catch (error) {
      if (error.code !== "ENOENT")
        throw new ConsoleError(
          500,
          "STORAGE_PATH_INVALID",
          "无法验证服务目录，请检查路径与权限。",
        );
      try {
        await lstat(current);
        throw new ConsoleError(
          500,
          "STORAGE_PATH_INVALID",
          "服务目录包含失效的符号链接。",
        );
      } catch (present) {
        if (present.code !== "ENOENT") throw present;
      }
      const parent = dirname(current);
      if (parent === current)
        throw new ConsoleError(
          500,
          "STORAGE_PATH_INVALID",
          "无法验证服务目录。",
        );
      remaining.unshift(basename(current));
      current = parent;
    }
  }
}

export async function staticFile(
  request,
  response,
  publicDir,
  path,
  privateDir,
) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    fail(
      response,
      405,
      "METHOD_NOT_ALLOWED",
      "Use GET or HEAD for console assets.",
      { Allow: "GET, HEAD" },
    );
    return;
  }
  const candidate = resolve(
    publicDir,
    `.${path === "/" ? "/index.html" : path}`,
  );
  const type = mediaTypes.get(extname(candidate).toLowerCase());
  if (!type) throw new ConsoleError(404, "NOT_FOUND", "Resource not found.");
  try {
    const [root, file] = await Promise.all([
      realpath(publicDir),
      realpath(candidate),
    ]);
    const within = relative(root, file);
    if (
      !within ||
      isAbsolute(within) ||
      withinDirectory(privateDir, file) ||
      within.split(sep).some((part) => part.startsWith(".")) ||
      !mediaTypes.has(extname(file).toLowerCase())
    ) {
      throw new ConsoleError(404, "NOT_FOUND", "Resource not found.");
    }
    if (!(await stat(file)).isFile())
      throw new ConsoleError(404, "NOT_FOUND", "Resource not found.");
    const body = await readFile(file);
    response.writeHead(200, {
      "Content-Type": type,
      "Content-Length": body.length,
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
    });
    response.end(request.method === "HEAD" ? undefined : body);
  } catch (error) {
    if (error instanceof ConsoleError) throw error;
    if (["ENOENT", "ENOTDIR", "EACCES", "ELOOP"].includes(error.code)) {
      throw new ConsoleError(404, "NOT_FOUND", "Resource not found.");
    }
    throw error;
  }
}

export function requireMethod(request, method) {
  const allowed = Array.isArray(method) ? method : [method];
  if (!allowed.includes(request.method))
    throw Object.assign(
      new ConsoleError(
        405,
        "METHOD_NOT_ALLOWED",
        `Use ${allowed.join(" or ")} for this endpoint.`,
      ),
      { allow: allowed.join(", ") },
    );
}

/** Drain rejected requests, but never buffer unbounded or indefinitely slow JSON. */
export function readBody(request) {
  const maxBytes = 1024 * 1024;
  if (
    !/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] || "")
  ) {
    request.resume();
    throw new ConsoleError(
      415,
      "JSON_REQUIRED",
      "请使用 application/json 提交请求。",
    );
  }
  if (Number(request.headers["content-length"]) > maxBytes) {
    request.resume();
    throw new ConsoleError(413, "BODY_TOO_LARGE", "请求内容超过 1 MiB 限制。");
  }
  return new Promise((resolveBody, reject) => {
    let size = 0;
    const chunks = [];
    const timer = setTimeout(
      () => finish(new ConsoleError(408, "BODY_TIMEOUT", "请求内容读取超时。")),
      15_000,
    );
    function finish(error, value) {
      clearTimeout(timer);
      request.off("data", onData);
      request.off("end", onEnd);
      request.off("error", onError);
      request.off("aborted", onAborted);
      if (error) {
        request.resume();
        reject(error);
      } else resolveBody(value);
    }
    function onData(chunk) {
      size += chunk.length;
      if (size > maxBytes)
        finish(
          new ConsoleError(413, "BODY_TOO_LARGE", "请求内容超过 1 MiB 限制。"),
        );
      else chunks.push(chunk);
    }
    function onError() {
      finish(new ConsoleError(400, "BODY_READ_ERROR", "无法读取请求内容。"));
    }
    function onAborted() {
      finish(new ConsoleError(400, "BODY_ABORTED", "请求已中断。"));
    }
    function onEnd() {
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!value || typeof value !== "object" || Array.isArray(value))
          throw new Error();
        finish(null, value);
      } catch {
        finish(
          new ConsoleError(400, "INVALID_JSON", "请求必须是有效的 JSON 对象。"),
        );
      }
    }
    request.on("data", onData);
    request.once("end", onEnd);
    request.once("error", onError);
    request.once("aborted", onAborted);
  });
}
