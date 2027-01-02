import { createHash } from "node:crypto";
import { jenkinsBuildResults, maxJenkinsStages } from "../../../packages/contract/src/console-p1.mjs";
import { validateExisting } from "../../../packages/contract/src/validate.mjs";
import { isJenkinsJobName, isJenkinsPublicOrigin } from "../../../packages/contract/src/jenkins-workspace.mjs";
import { HealingError } from "./console-store.mjs";
import { createJsonReader, upstreamError } from "./bounded-json.mjs";
import { readSecret } from "./secrets.mjs";
export const rejectUnverifiedSource = () => {
  throw new HealingError(
    422,
    "SCM_PROVENANCE_UNSUPPORTED",
    "构建缺少唯一且一致的 Git 来源，不能导入。",
  );
};
const sha = (value) =>
  typeof value === "string" && /^[a-f0-9]{40}$/i.test(value);

export function expiredBuild(completedAtMs, now) {
  return completedAtMs !== undefined && now - completedAtMs > 24 * 60 * 60 * 1000;
}

function completionTime({ timestamp, duration = 0 }, now) {
  if (timestamp === undefined) return undefined;
  if (
    !Number.isSafeInteger(timestamp) || timestamp < 0 ||
    !Number.isSafeInteger(duration) || duration < 0 ||
    timestamp + duration > now
  )
    throw upstreamError();
  return timestamp + duration;
}

function verifiedGitCommit(build, config, buildNumber) {
  if (!Array.isArray(build.actions)) rejectUnverifiedSource();
  const actions = build.actions.filter(
    (action) => action?._class === "hudson.plugins.git.util.BuildData",
  );
  if (actions.length !== 1) rejectUnverifiedSource();
  const action = actions[0];
  if (
    !Array.isArray(action.remoteUrls) ||
    action.remoteUrls.length !== config.scmRemoteUrls.length ||
    new Set(action.remoteUrls).size !== action.remoteUrls.length ||
    action.remoteUrls.some((url) => !config.scmRemoteUrls.includes(url))
  )
    rejectUnverifiedSource();
  const revision = action.buildsByBranchName?.[config.scmBranch];
  if (revision?.buildNumber !== buildNumber) rejectUnverifiedSource();
  const commit = revision.revision?.SHA1;
  if (!sha(commit)) rejectUnverifiedSource();
  for (const candidate of [revision.revision, revision.marked, action.lastBuiltRevision])
    if (
      !candidate ||
      candidate.SHA1 !== commit ||
      !Array.isArray(candidate.branch) ||
      candidate.branch.length !== 1 ||
      candidate.branch[0]?.name !== config.scmBranch ||
      candidate.branch[0].SHA1 !== commit
    )
      rejectUnverifiedSource();
  return commit.toLowerCase();
}

export function validateJenkinsConfig(config) {
  try {
    const u = new URL(config.baseUrl);
    if (
      config.enabled !== true ||
      !/^https?:$/.test(u.protocol) ||
      (u.protocol === "http:" && config.allowHttp !== true) ||
      u.username ||
      u.password ||
      u.search ||
      u.hash
    )
      return null;
    if (
      !["sourceId", "generation", "repo", "branch", "scmBranch"].every(
        (k) =>
          typeof config[k] === "string" &&
          config[k].trim() &&
          config[k].length <= 200,
      )
    )
      return null;
    if (!/^[\w.-]+\/[\w.-]+$/.test(config.repo)) return null;
    if (
      !Array.isArray(config.jobSegments) ||
      !config.jobSegments.length ||
      config.jobSegments.some(
        (s) =>
          typeof s !== "string" ||
          !s ||
          s === "." ||
          s === ".." ||
          /[\\/\r\n]/.test(s),
      )
    )
      return null;
    if (
      !Array.isArray(config.scmRemoteUrls) ||
      !config.scmRemoteUrls.length ||
      config.scmRemoteUrls.some((s) => typeof s !== "string" || !s)
    )
      return null;
    u.pathname = u.pathname.replace(/\/?$/, "/");
    return { ...config, baseUrl: u.href };
  } catch {
    return null;
  }
}
export function jenkinsJobUrl(baseUrl, segments) {
  return baseUrl + segments.map((segment) => `job/${encodeURIComponent(segment)}/`).join("");
}

export function createJenkinsSource(
  raw,
  {
    fetchImpl = globalThis.fetch,
    env = process.env,
    clock = () => new Date(),
    timeoutMs,
  } = {},
) {
  const config = validateJenkinsConfig(raw);
  const jobUrl = config && jenkinsJobUrl(config.baseUrl, config.jobSegments);
  const jobName = config && config.jobSegments.join("/");
  const eventIdForBuild = (buildNumber) => createHash("sha256")
    .update(JSON.stringify({
      baseUrl: config.baseUrl,
      jobSegments: config.jobSegments,
      generation: config.generation,
      buildNumber,
    }))
    .digest("hex");
  // Shared with the management snapshot; no credential or secret reference is included.
  const sourceFingerprint = config && createHash("sha256").update(JSON.stringify([
    config.sourceId, config.generation, config.repo, config.branch, jobUrl,
  ])).digest("hex");
  const scmScope = config && createHash("sha256").update(JSON.stringify([
    config.scmBranch, [...config.scmRemoteUrls].sort(),
  ])).digest("hex");
  const matchesProject = (project) => config.repo === project.repo && config.branch === project.defaultBranch;
  const catalogEvidence = config?.catalogEvidence === "read";
  const publicOrigin = isJenkinsPublicOrigin(config?.publicOrigin) ? config.publicOrigin : null;
  const readScope = (project, headers) => createHash("sha256").update(JSON.stringify([
    project.id, sourceFingerprint, headers.Authorization ?? null, catalogEvidence, publicOrigin,
  ])).digest("hex");
  function requestHeaders(onCredential) {
    const headers = { Accept: "application/json" };
    if (config.usernameEnv || config.tokenEnv) {
      const user = readSecret(env, config.usernameEnv), token = readSecret(env, config.tokenEnv);
      if (!user || !token) return null;
      headers.Authorization = "Basic " + Buffer.from(`${user}:${token}`).toString("base64");
      onCredential?.(token, headers.Authorization.slice(6));
    }
    return headers;
  }
  const readerFor = (headers, budget = timeoutMs, classifyHttpStatus = false) => createJsonReader({
    fetchImpl, origin: new URL(jobUrl).origin, headers, timeoutMs: budget, classifyHttpStatus,
  });
  async function readJobBuild(reader, field, targetUrl = jobUrl) {
    const tree = encodeURIComponent(
      field === "lastStableBuild"
        ? "lastStableBuild[number,building,result,timestamp,duration]"
        : "lastCompletedBuild[number,building,result]",
    );
    const { data } = await reader.get(`${targetUrl}api/json?tree=${tree}`);
    const build = data?.[field];
    if (build === null) return null;
    if (build?.building !== false || !Number.isSafeInteger(build.number) ||
      build.number < 1 || !jenkinsBuildResults.includes(build.result))
      throw upstreamError();
    return build;
  }
  function buildHeaders({ sourceId, buildNumber, jobName: requestedJob }) {
    if (!config || sourceId !== config.sourceId)
      throw new HealingError(422, "SOURCE_UNAVAILABLE", "Jenkins 来源未配置或不匹配。");
    if (!Number.isSafeInteger(buildNumber) || buildNumber < 1)
      throw new HealingError(400, "INVALID_REQUEST", "构建编号必须为正整数。");
    if (requestedJob !== undefined && requestedJob !== jobName && !isJenkinsJobName(requestedJob))
      throw new HealingError(400, "INVALID_REQUEST", "作业名无效。");
    const headers = requestHeaders();
    if (!headers)
      throw new HealingError(422, "SOURCE_UNAVAILABLE", "Jenkins 读取凭据未配置。");
    return headers;
  }
  function resolveImportTarget(body) {
    const requested = body.jobName;
    if (requested === undefined || requested === jobName)
      return { jobUrl, jobName, eventIdForBuild };
    const segments = requested.split("/");
    return {
      jobUrl: jenkinsJobUrl(config.baseUrl, segments),
      jobName: requested,
      eventIdForBuild: (buildNumber) =>
        createHash("sha256")
          .update(
            JSON.stringify({
              baseUrl: config.baseUrl,
              jobSegments: segments,
              generation: config.generation,
              buildNumber,
            }),
          )
          .digest("hex"),
    };
  }
  return {
    sourceFingerprint,
    scmScope,
    validateImport(body) {
      buildHeaders(body);
    },
    triggerConfig() {
      if (!config) return null;
      return {
        baseUrl: config.baseUrl,
        usernameEnv: config.usernameEnv,
        tokenEnv: config.tokenEnv,
      };
    },
    workspaceConnection(project) {
      const binding = { projectId: project.id, sourceFingerprint };
      if (!config || !matchesProject(project)) return { binding, jobName: null };
      const credentials = [];
      const headers = requestHeaders((...values) => credentials.push(...values));
      if (!headers) return { binding, jobName };
      return {
        binding, jobName, jobUrl, baseUrl: config.baseUrl,
        catalogEvidence, publicOrigin,
        redactCredentials(text) {
          for (const value of credentials) text = text.replaceAll(value, "[REDACTED]");
          return text;
        },
        eventIdForBuild,
        scope: readScope(project, headers),
        capacityApproved: config.runtimeProjection === "capacity",
        scmScope,
        openReader: () => readerFor(headers, 5000, true),
        authorizedFetch: (url, options = {}) =>
          fetchImpl(url, {
            ...options,
            headers: { ...headers, ...(options.headers || {}) },
            redirect: "error",
          }),
        verifiedScm(build, number) {
          try {
            const commitSha = verifiedGitCommit(build, config, number);
            return { branch: config.scmBranch, commitSha };
          } catch {
            return { branch: null, commitSha: null };
          }
        },
      };
    },
    async readLatestStages(project, runRead = (_key, read) => read()) {
      const binding = { projectId: project.id, sourceFingerprint };
      if (!config) return { ...binding, state: "unconfigured" };
      if (!matchesProject(project)) return { ...binding, state: "configuration-mismatch" };
      const headers = requestHeaders();
      if (!headers) return { ...binding, state: "unconfigured" };
      // A credential rotation or configuration change cannot join an older read.
      return runRead(readScope(project, headers), async () => {
        const reader = readerFor(headers, timeoutMs ?? 5000);
        try {
          const build = await readJobBuild(reader, "lastCompletedBuild");
          if (build === null) return { ...binding, state: "no-build", jobName };
          const { data: run } = await reader.get(`${jobUrl}${build.number}/wfapi/describe`);
          if ((run?.id !== build.number && run?.id !== String(build.number)) ||
            !Array.isArray(run.stages) || run.stages.length > maxJenkinsStages)
            throw upstreamError();
          const stages = run.stages.map((stage) => ({
            name: stage?.name, status: stage?.status, durationMs: stage?.durationMillis,
          }));
          try {
            return validateExisting("jenkinsStagesRead", {
              ...binding, state: "observed", jobName, buildNumber: build.number, result: build.result, stages,
            });
          } catch {
            throw upstreamError();
          }
        } finally {
          reader.close();
        }
      });
    },
    async readBuild(body) {
      const headers = buildHeaders(body);
      const { buildNumber } = body;
      const target = resolveImportTarget(body);
      const buildUrl = `${target.jobUrl}${buildNumber}/`;
      const reader = readerFor(headers);
      try {
        const { data: b } = await reader.get(buildUrl + "api/json");
        if (b?.number !== buildNumber)
          throw new HealingError(
            502,
            "BUILD_NUMBER_MISMATCH",
            "Jenkins 返回的构建编号与请求不一致，不能导入。",
          );
        if (typeof b.building !== "boolean") rejectUnverifiedSource();
        if (b.building)
          throw new HealingError(
            409,
            "BUILD_RUNNING",
            "构建仍在运行，请完成后再导入。",
          );
        if (!jenkinsBuildResults.includes(b.result)) rejectUnverifiedSource();
        if (b.result !== "FAILURE") {
          if (b.result === "SUCCESS") completionTime(b, new Date(clock()).getTime());
          return { outcome: "ignored", result: b.result };
        }
        const commitSha = verifiedGitCommit(b, config, buildNumber);
        const observedAt = new Date(clock());
        const read = {
          outcome: "created",
          source: {
            kind: "jenkins",
            sourceId: config.sourceId,
            eventId: target.eventIdForBuild(buildNumber),
            generation: config.generation,
            jobName: target.jobName,
            buildNumber,
            buildUrl,
            repo: config.repo,
            branch: config.branch,
            commitSha,
            result: "FAILURE",
            observedAt: observedAt.toISOString(),
          },
        };
        const completedAtMs = completionTime(b, observedAt.getTime());
        if (completedAtMs === undefined) return read;
        if (expiredBuild(completedAtMs, observedAt.getTime()))
          return { ...read, completedAtMs, recoveredBy: null, expiredAtRead: true };
        // Jenkins lastSuccessfulBuild also accepts UNSTABLE.
        const last = await readJobBuild(reader, "lastStableBuild", target.jobUrl);
        if (last && (last.result !== "SUCCESS" || last.number === buildNumber))
          throw upstreamError();
        if (last) completionTime(last, new Date(clock()).getTime());
        return {
          ...read,
          completedAtMs,
          recoveredBy: last && last.number > buildNumber ? last.number : null,
          ...(last && last.number < buildNumber ? { priorStableBuild: last.number } : {}),
        };
      } finally {
        reader.close();
      }
    },
  };
}
