import { request } from "node:http";
import { isAbsolute } from "node:path";
import { Readable } from "node:stream";
import {
  intakeId,
  intakeMaxBytes,
  intakePath,
  parseIntakeQuery,
} from "../../../packages/contract/src/intake.mjs";
import {
  isGithubWorkspaceRepo,
  validateIntakePage,
} from "../../../packages/contract/src/validate.mjs";
import { createJsonReader, upstreamError } from "./bounded-json.mjs";
import { HealingError } from "./console-store.mjs";

const origin = "http://intake.invalid";
const bad = () =>
  new HealingError(400, "INTAKE_BAD_QUERY", "接单查询参数无效或游标已失效。");
const unconfigured = () =>
  new HealingError(422, "WORKBENCH_UNCONFIGURED", "项目接单来源未配置。");

function unixFetch(socketPath) {
  return (url, { signal }) =>
    new Promise((resolve, reject) => {
      const target = new URL(url);
      if (target.origin !== origin || target.pathname !== intakePath) {
        reject(upstreamError());
        return;
      }
      const req = request(
        {
          socketPath,
          path: target.pathname + target.search,
          method: "GET",
          agent: false,
          signal,
          maxHeaderSize: 8192,
          headers: { Accept: "application/json" },
        },
        (res) => {
          // The bounded reader owns timeout, stream cancellation and byte limits.
          if (res.statusCode !== 200) {
            res.destroy();
            resolve(new Response(null, { status: res.statusCode }));
            return;
          }
          if (
            !/^application\/json(?:;|$)/i.test(
              res.headers["content-type"] ?? "",
            )
          ) {
            res.destroy();
            reject(upstreamError());
            return;
          }
          resolve(
            new Response(Readable.toWeb(res), {
              status: 200,
              headers: res.headers,
            }),
          );
        },
      );
      req.on("error", reject);
      req.end();
    });
}

export function createIntakeConnector({ env, issueSource, intakeBuilds }) {
  const socket = env.HUB_INTAKE_SOCKET;
  const projectId = env.HUB_INTAKE_PROJECT;
  const repo = env.HUB_INTAKE_REPO;
  const instance = env.HUB_INTAKE_INSTANCE;
  let repoId;
  try {
    repoId = parseIntakeQuery(
      new URLSearchParams({ issueNumber: env.HUB_INTAKE_REPO_ID }),
    ).issueNumber;
  } catch {
    /* Invalid configuration stays off. */
  }
  const configured =
    typeof socket === "string" &&
    isAbsolute(socket) &&
    Buffer.byteLength(socket) < 104 &&
    !socket.includes("\0") &&
    typeof projectId === "string" &&
    intakeId.test(projectId) &&
    typeof instance === "string" &&
    intakeId.test(instance) &&
    isGithubWorkspaceRepo(repo) &&
    repoId !== undefined;
  return {
    async read(project, params) {
      if (!configured) throw unconfigured();
      if (project.id !== projectId || project.repo !== repo)
        throw new HealingError(
          403,
          "INTAKE_SCOPE_DENIED",
          "该项目没有获准的接单来源。",
        );
      let query;
      try {
        query = parseIntakeQuery(params);
      } catch {
        throw bad();
      }
      const reader = createJsonReader({
        fetchImpl: unixFetch(socket),
        origin,
        maxBytes: intakeMaxBytes,
        maxTimeoutMs: 2500,
        classifyHttpStatus: (status) => status === 400,
      });
      let page;
      try {
        const url = new URL(intakePath, origin);
        url.search = new URLSearchParams(query).toString();
        page = validateIntakePage((await reader.get(url)).data, {
          source: true,
        });
        if (
          page.project !== projectId ||
          page.instance !== instance ||
          page.repoId !== repoId ||
          page.items.length > query.limit ||
          (query.issueNumber !== undefined &&
            page.items.some((item) => item.issueNumber !== query.issueNumber))
        )
          throw upstreamError();
      } catch (error) {
        if (error.upstreamStatus === 400) throw bad();
        throw upstreamError();
      } finally {
        reader.close();
      }
      if (query.issueNumber === undefined) {
        if (!page.items.some((item) => item.kind === "ciBuildObservation"))
          return page;
        const trusted = await intakeBuilds(project);
        const items = page.items.flatMap((item) => {
          if (item.kind !== "ciBuildObservation") return [item];
          const { buildDigest, ...safe } = item;
          const match = trusted.get(buildDigest);
          return match?.jobName === item.jobName &&
            match.buildNumber === item.buildNumber
            ? [safe]
            : [];
        });
        return { ...page, items }; // Keep the cursor even if every candidate was filtered out here.
      }
      const { item } = await issueSource({ project }, query.issueNumber, {
        repositoryId: repoId,
      });
      return { ...page, currentVersion: item.contractHash };
    },
  };
}
