import { createHash, timingSafeEqual } from "node:crypto";
import { HealingError } from "./console-store.mjs";
import { isGithubWorkspaceRepo } from "../../../packages/contract/src/validate.mjs";
import { readSecret, readSecretFile } from "./secrets.mjs";

const denied = (status, code, message) => {
  throw new HealingError(status, code, message);
};
const hash = (body) => createHash("sha256").update(body).digest("hex");
function matches(left, right) {
  if (!left || !right) return false;
  return timingSafeEqual(Buffer.from(hash(left)), Buffer.from(hash(right)));
}

export function createIssuePublisher({
  env = process.env,
  fetchImpl = globalThis.fetch,
  drafts,
  workbench,
  consoleToken = "",
  timeoutMs = 8000,
}) {
  const enabled = env.HUB_GITHUB_ISSUE_EDIT_ENABLED === "1";
  const editorToken = enabled
    ? readSecretFile(env, "HUB_GITHUB_ISSUE_EDITOR_TOKEN")
    : "";
  const githubToken = enabled
    ? readSecretFile(env, "HUB_GITHUB_ISSUE_WRITE_TOKEN")
    : "";
  const editorId = env.HUB_GITHUB_ISSUE_EDITOR_ID?.trim();
  const readerToken = enabled ? readSecret(env, "HUB_GITHUB_READ_TOKEN") : "";
  const workerToken = enabled ? readSecret(env, "HEALING_WORKER_TOKEN") : "";
  const available =
    enabled &&
    editorToken.length >= 12 &&
    githubToken.length >= 12 &&
    /^[a-zA-Z0-9_-]{3,80}$/.test(editorId ?? "") &&
    ![consoleToken, workerToken, readerToken, githubToken].some(
      (token) => token && matches(editorToken, token),
    ) &&
    ![consoleToken, workerToken, readerToken].some(
      (token) => token && matches(githubToken, token),
    );
  const check = (identity) => {
    if (!available)
      denied(403, "ISSUE_EDIT_DISABLED", "GitHub Issue 编辑权限尚未配置。");
    if (
      identity?.via !== "session" ||
      !matches(identity.editorToken, editorToken)
    )
      denied(403, "ISSUE_EDITOR_REQUIRED", "此操作需要独立的 Issue 编辑身份。");
  };
  const read = async (project, number) =>
    workbench.issueSource({ project }, number);
  const receipt = (effect) => ({
    state: effect.state,
    requestId: effect.requestId,
    number: effect.number,
    at: effect.at,
    issue: effect.issue ?? null,
  });
  async function confirmSource(project, draft) {
    const current = await read(project, draft.number);
    if (
      current.item.kind !== "issue" ||
      current.item.state !== "open" ||
      current.item.bodyTruncated ||
      current.item.bodyRedacted ||
      current.item.contractHash !== draft.baseHash ||
      Date.parse(current.item.updatedAt) !== Date.parse(draft.baseUpdatedAt)
    )
      denied(
        409,
        "ISSUE_SOURCE_CONFLICT",
        "GitHub 原文已变化或不可完整读取，草稿仍保留；请重新核对差异。",
      );
    return current;
  }
  async function patch(project, number, body) {
    const ctl = new AbortController();
    let rejectDeadline;
    const deadline = new Promise((_, reject) => {
      rejectDeadline = reject;
    });
    const timer = setTimeout(() => {
      ctl.abort();
      rejectDeadline(Error("write timeout"));
    }, timeoutMs);
    try {
      return await Promise.race([
        deadline,
        (async () => {
          const url = `https://api.github.com/repos/${project.repo}/issues/${number}`;
          const response = await fetchImpl(url, {
            method: "PATCH",
            redirect: "error",
            signal: ctl.signal,
            headers: {
              Accept: "application/vnd.github+json",
              "X-GitHub-Api-Version": "2022-11-28",
              "User-Agent": "healing-issue-editor",
              Authorization: `Bearer ${githubToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ body }),
          });
          if (
            [401, 403, 404, 410, 422, 429].includes(response.status) &&
            !response.redirected
          )
            throw Object.assign(Error("GitHub rejected write"), {
              definitelyRejected: true,
            });
          if (
            !response.ok ||
            response.redirected ||
            (response.url &&
              new URL(response.url).origin !== "https://api.github.com")
          )
            throw Error("write not confirmed");
          const length = Number(response.headers.get("content-length"));
          if (length > 131072) throw Error("write response too large");
          let size = 0;
          const chunks = [];
          for await (const part of response.body ?? []) {
            size += part.length;
            if (size > 131072) throw Error("write response too large");
            chunks.push(Buffer.from(part));
          }
          const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (data.number !== number || data.body !== body)
            throw Error("write response does not match");
        })(),
      ]);
    } finally {
      clearTimeout(timer);
      ctl.abort();
    }
  }
  return {
    available: () => Boolean(available),
    async publish(project, identity, body) {
      check(identity);
      if (
        !isGithubWorkspaceRepo(project?.repo) ||
        body?.confirm !== true ||
        Object.keys(body).some(
          (key) =>
            !["number", "draftVersion", "requestId", "confirm"].includes(key),
        )
      )
        denied(400, "INVALID_ISSUE_EDIT", "Issue 提交参数不正确。");
      const previous = await drafts.effect(project, body.requestId);
      if (previous) {
        if (
          previous.number !== body.number ||
          previous.draftVersion !== body.draftVersion
        )
          denied(409, "ISSUE_DRAFT_CONFLICT", "请求标识已用于其他草稿。");
        return receipt(previous);
      }
      const { draft } = await drafts.read(project, body.number);
      if (!draft || draft.version !== body.draftVersion)
        denied(409, "ISSUE_DRAFT_CONFLICT", "草稿不存在或版本已变化。");
      await confirmSource(project, draft);
      const reserved = await drafts.reserve(project, body, editorId);
      if (!reserved.created) return receipt(reserved.effect);
      // No network write can occur before this durable boundary. An interrupted
      // sender stays unknown; a known preflight failure or rejection is separate.
      let attempted = false;
      try {
        await confirmSource(project, draft);
        attempted = true;
        await patch(project, body.number, draft.body);
        const observed = await read(project, body.number);
        if (
          hash(observed.item.body) !== reserved.effect.bodyHash ||
          observed.item.bodyTruncated ||
          observed.item.bodyRedacted
        )
          return receipt(reserved.effect);
        const verified = await drafts.verified(
          project,
          body.requestId,
          observed.item,
        );
        return receipt(verified);
      } catch (error) {
        if (!attempted || error.definitelyRejected)
          return receipt(
            await drafts.finishUnsent(
              project,
              body.requestId,
              attempted ? "rejected" : "not-sent",
            ),
          );
        return receipt(reserved.effect);
      }
    },
    async reconcile(project, identity, requestId) {
      check(identity);
      const effect = await drafts.effect(project, requestId);
      if (!effect)
        denied(404, "ISSUE_EDIT_NOT_FOUND", "未找到此次 Issue 编辑记录。");
      if (effect.state !== "unknown") return receipt(effect);
      try {
        const current = await read(project, effect.number);
        if (
          current.item.kind === "issue" &&
          !current.item.bodyTruncated &&
          !current.item.bodyRedacted &&
          hash(current.item.body) === effect.bodyHash
        ) {
          const verified = await drafts.verified(
            project,
            requestId,
            current.item,
          );
          return receipt(verified);
        }
      } catch {
        /* Unknown outcomes stay unknown. */
      }
      return receipt(effect);
    },
  };
}
