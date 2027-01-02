import { createHash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { stripVTControlCharacters } from "node:util";
import {
  jenkinsBuildResults,
  maxJenkinsStages,
} from "../../../packages/contract/src/console-p1.mjs";
import {
  isJenkinsArtifactName,
  isJenkinsJobName,
  jenkinsWorkspace,
} from "../../../packages/contract/src/validate.mjs";
import { upstreamError } from "./bounded-json.mjs";
import { isJenkinsInput } from "../../../packages/contract/src/jenkins-workspace.mjs";
import { jenkinsJobUrl } from "./jenkins-source.mjs";
import { HealingError } from "./console-store.mjs";

const joinedRead = channel("healing.jenkins.workspace.join");

const {
  parts,
  views,
  limits,
  sourceFingerprint,
  stageId: stageIdPattern,
} = jenkinsWorkspace;
const buildsTree = `builds[number,building,result,timestamp,duration]{0,${limits.builds}}`;
const windowTree = `builds[number,timestamp]{0,${limits.builds}}`;
const reportTree = "totalCount,failCount,skipCount";
const artifactsTree = `artifacts[fileName]{0,${limits.artifacts + 1}}`;
const revisionTree = "SHA1,branch[name,SHA1]";
const scmFields = `remoteUrls,lastBuiltRevision[${revisionTree}],buildsByBranchName[buildNumber,revision[${revisionTree}],marked[${revisionTree}]]`;
const inputFields = `parameters[_class,name,value]{0,${limits.parameters + 1}}`;
const queueTree = `items[id,task[url],inQueueSince,blocked,buildable,stuck]{0,${limits.queue + 1}}`;
const nodesTree = `computer[displayName,offline,temporarilyOffline,acceptingTasks,numExecutors,executors[idle,currentExecutable[number,url]]{0,${limits.slots + 1}}]{0,${limits.nodes + 1}}`;
const windowTtlMs = 15_000;
const maxCachedWindows = 4;
const maxActiveReads = 3;

const natural = (value) => Number.isSafeInteger(value) && value >= 0;
function normalizedNumber(value) {
  const number =
    typeof value === "string" && /^(0|[1-9]\d*)$/.test(value)
      ? Number(value)
      : value;
  return natural(number) ? number : null;
}

const badQuery = () =>
  new HealingError(400, "BAD_REQUEST", "Jenkins 工作区查询参数无效。");
const staleSelection = () =>
  new HealingError(
    409,
    "JENKINS_SELECTION_STALE",
    "Jenkins 构建选择已过期，请刷新构建列表。",
  );

export function parseJenkinsWorkspaceQuery(operation, params) {
  const query = Object.fromEntries(params);
  if (Object.keys(query).length !== params.size) throw badQuery();
  if (Object.hasOwn(query, "job") && !Object.hasOwn(query, "source")) throw badQuery();
  return validatedQuery(operation, query);
}

function validatedQuery(operation, query) {
  if (!query || typeof query !== "object" || Array.isArray(query)) throw badQuery();
  const { job, ...fields } = query;
  const selection = {};
  if (Object.hasOwn(query, "job")) {
    if (operation === "jenkinsJobsRead" || !isJenkinsJobName(job)) throw badQuery();
    selection.job = job;
    if (operation !== "jenkinsBuildDetailRead" && Object.hasOwn(fields,"source")) {
      if (typeof fields.source !== "string" || !sourceFingerprint.test(fields.source)) throw badQuery();
      selection.source = fields.source;
      delete fields.source;
    }
  }
  if (operation === "jenkinsBuildDetailRead" && fields.part === "logs" && Object.hasOwn(fields, "page")) {
    const page = normalizedNumber(fields.page);
    if (!page || page > limits.logPages) throw badQuery();
    selection.page = page;
    delete fields.page;
  }
  const keys = Object.keys(fields);
  if (operation === "jenkinsJobsRead" || operation === "jenkinsBuildsRead") {
    if (keys.length) throw badQuery();
    return selection;
  }
  if (operation === "jenkinsRuntimeRead") {
    if (keys.length !== 1 || !views.includes(fields.view)) throw badQuery();
    return { ...selection, view: fields.view };
  }
  const { projectId, source, part, stageId = null } = fields;
  const number = normalizedNumber(fields.number);
  const timestampMs = normalizedNumber(fields.timestampMs);
  if (
    operation !== "jenkinsBuildDetailRead" ||
    keys.length !== (Object.hasOwn(fields, "stageId") ? 6 : 5) ||
    !parts.includes(part) ||
    typeof projectId !== "string" || !projectId.trim() ||
    typeof source !== "string" || !sourceFingerprint.test(source) ||
    !number || timestampMs === null ||
    (part === "logs"
      ? typeof stageId !== "string" || !stageIdPattern.test(stageId)
      : stageId !== null)
  )
    throw badQuery();
  return { ...selection, projectId, source, number, timestampMs, part, stageId };
}

async function get(reader, url, tree) {
  return (
    await reader.get(tree ? `${url}?tree=${encodeURIComponent(tree)}` : url)
  ).data;
}

function failureState(error) {
  if (error.upstreamStatus === 401 || error.upstreamStatus === 403)
    return "forbidden";
  if (error.upstreamStatus === 404 || error.code === "UPSTREAM_UNAVAILABLE")
    return "upstream-error";
  throw error;
}

// One bounded tree shares the reader deadline, byte limit and request budget
// with the selected build. No directory URL or link is ever followed.
const catalogLimit = 500;
const catalogDepth = 8;
const catalogTree = Array.from({ length: catalogDepth }).reduce(
  (children) => `jobs[name,_class${children ? "," + children : ""}]{0,${catalogLimit + 1}}`,
  "",
);
const containers = new Set([
  "com.cloudbees.hudson.plugins.folder.Folder",
  "jenkins.branch.OrganizationFolder",
  "org.jenkinsci.plugins.workflow.multibranch.WorkflowMultiBranchProject",
]);
const jobClasses = new Set([
  "org.jenkinsci.plugins.workflow.job.WorkflowJob",
  "hudson.model.FreeStyleProject",
  "hudson.matrix.MatrixProject",
  "hudson.maven.MavenModuleSet",
]);

function fingerprintFor(connection, jobName) {
  const source = connection.binding.sourceFingerprint;
  if (!source || jobName === connection.jobName) return source;
  return createHash("sha256")
    .update(JSON.stringify(["jenkins.workspace.job.v1", source, jobName]))
    .digest("hex");
}

async function readCatalog(reader, connection) {
  const items = [];
  let partial = false;
  function visit(rows, prefix, depth) {
    if (!Array.isArray(rows) || depth > catalogDepth) {
      partial = true;
      return;
    }
    const unique = new Map();
    for (const row of rows.slice(0, catalogLimit + 1)) {
      const name = row?.name;
      if (!isJenkinsJobName(name) || name.includes("/")) {
        partial = true;
        continue;
      }
      unique.set(name, unique.has(name) ? null : row);
    }
    if (rows.length > catalogLimit) partial = true;
    for (const [name, row] of unique) {
      if (items.length >= catalogLimit) {
        partial = true;
        break;
      }
      const jobName = prefix + name;
      if (!row || !isJenkinsJobName(jobName)) {
        partial = true;
      } else if (containers.has(row._class)) {
        visit(row.jobs, jobName + "/", depth + 1);
      } else if (jobClasses.has(row._class) && !Object.hasOwn(row, "jobs")) {
        items.push({ jobName, sourceFingerprint: fingerprintFor(connection, jobName) });
      } else {
        partial = true;
      }
    }
  }
  try {
    const data = await get(reader, connection.baseUrl + "api/json", catalogTree);
    if (!Array.isArray(data?.jobs)) throw upstreamError();
    visit(data.jobs, "", 1);
    return { state: partial ? "partial" : items.length ? "ready" : "no-data", items };
  } catch (error) {
    return { state: failureState(error), items: [] };
  }
}

function buildIdentity(build) {
  const number = normalizedNumber(build?.number);
  const timestampMs = build?.timestamp;
  if (!number || !natural(timestampMs)) throw upstreamError();
  return { number, timestampMs };
}

function projectWindow(data, metadataOnly) {
  if (!Array.isArray(data?.builds) || data.builds.length > limits.builds)
    throw upstreamError();
  const seen = new Set();
  return data.builds
    .map((build) => {
      const identity = buildIdentity(build);
      if (seen.has(identity.number)) throw upstreamError();
      seen.add(identity.number);
      if (metadataOnly) return identity;
      const { building, result, duration } = build;
      if (
        typeof building !== "boolean" ||
        (result !== null && !jenkinsBuildResults.includes(result)) ||
        (duration != null && !natural(duration))
      )
        throw upstreamError();
      return { ...identity, building, result, durationMs: duration ?? null };
    })
    .sort((a, b) => b.number - a.number);
}

function projectStages(run) {
  if (!Array.isArray(run?.stages) || run.stages.length > maxJenkinsStages)
    throw upstreamError();
  const seen = new Set();
  return run.stages.map((stage) => {
    const id = natural(stage?.id) ? String(stage.id) : stage?.id;
    const { name, status, durationMillis, startTimeMillis } = stage ?? {};
    if (
      typeof id !== "string" ||
      !stageIdPattern.test(id) ||
      seen.has(id) ||
      typeof name !== "string" ||
      !name.trim() ||
      name.length > 200 ||
      /\p{Cc}/u.test(name) ||
      typeof status !== "string" ||
      !/^[A-Z][A-Z0-9_]{0,39}$/.test(status) ||
      !natural(durationMillis)
    )
      throw upstreamError();
    seen.add(id);
    return {
      id, name, status, durationMs: durationMillis,
      ...(natural(startTimeMillis) ? { startTimeMillis } : {}),
    };
  });
}

async function projectBuildStages(reader, jobUrl, builds) {
  const runsByNumber = new Map(builds.map(({ number }) => [number, undefined]));
  try {
    const runs = await get(reader, jobUrl + "wfapi/runs");
    if (!Array.isArray(runs)) throw upstreamError();
    for (const run of runs) {
      const number = normalizedNumber(run?.id);
      if (runsByNumber.has(number))
        runsByNumber.set(
          number,
          runsByNumber.get(number) === undefined ? run : null,
        );
    }
  } catch (error) {
    const stagesState =
      error.upstreamStatus === 404 ? "not-collected" : failureState(error);
    return builds.map((build) => ({ ...build, stagesState, stages: [] }));
  }
  return builds.map((build) => {
    const run = runsByNumber.get(build.number);
    if (run === undefined)
      return { ...build, stagesState: "not-collected", stages: [] };
    try {
      const stages = projectStages(run);
      return {
        ...build,
        stagesState: stages.length ? "ready" : "no-data",
        stages,
      };
    } catch (error) {
      return { ...build, stagesState: failureState(error), stages: [] };
    }
  });
}

function detailResult(query, state, { metadata = null, data = null } = {}) {
  const { number: buildNumber, timestampMs, part, stageId } = query;
  return { state, buildNumber, timestampMs, stageId, part, metadata, data };
}

function projectArtifacts(build, query) {
  if (!Array.isArray(build.artifacts)) throw upstreamError();
  const names = build.artifacts
    .slice(0, limits.artifacts)
    .map((artifact) => artifact?.fileName)
    .filter(isJenkinsArtifactName);
  const state =
    names.length < build.artifacts.length
      ? "partial"
      : names.length
        ? "ready"
        : "no-data";
  return detailResult(query, state, { data: { names } });
}

function buildInputs(build) {
  if (!Array.isArray(build.actions)) throw upstreamError();
  const params = build.actions
    .filter((action) => action?._class === "hudson.model.ParametersAction")
    .flatMap((action) => {
      if (!Array.isArray(action.parameters)) throw upstreamError();
      return action.parameters;
    });
  // A clipped action may contain another value for an otherwise unique input.
  if (params.length > limits.parameters) return { items: [], hidden: null };
  const seen = new Set(), duplicates = new Set();
  for (const param of params) {
    if (seen.has(param?.name)) duplicates.add(param?.name);
    seen.add(param?.name);
  }
  const items = [];
  for (const param of params) {
    const { name, value, _class } = param ?? {};
    const expected = typeof value === "boolean" ? "hudson.model.BooleanParameterValue" : "hudson.model.StringParameterValue";
    if (!duplicates.has(name) && _class === expected && isJenkinsInput(name, value)) items.push({ name, value });
  }
  return { items, hidden: params.length - items.length };
}

const logTextLimit = 65536;
const stageFlowLimit = 3;
const stripTags = (value) =>
  value
    .replace(/<span class="timestamp">[\s\S]*?<\/span>/g, "")
    .replace(/<span style="display: none">[\s\S]*?<\/span>/g, "")
    .replace(/<[^<>]*>/g, "")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&")
    .replace(/\r\n?/g, "\n");
function stageNodeId(stage) {
  const href = stage?._links?.self?.href;
  if (typeof href !== "string") return null;
  const match = /\/execution\/node\/(\d+)\/wfapi\/describe$/.exec(href);
  return match ? match[1] : null;
}
function sanitizeLog(text, connection) {
  const plain = stripVTControlCharacters(stripTags(text));
  const clean = connection.redactCredentials ? connection.redactCredentials(plain) : plain;
  return clean
    .replace(/-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY-----|$)/g, "[REDACTED]")
    .replace(/\b(?:gh[pousr]_|github_pat_|glpat-|xox[baprs]-|sk-)[\w-]{10,}/g, "[REDACTED]")
    .replace(/(https?:\/\/)[^\s/@]+@/gi, "$1[REDACTED]@")
    .replace(/(https?:\/\/[^\s?#]+)\?[^\s]*/gi, "$1?[REDACTED]")
    .replace(/(?:authorization|cookie|api[_-]?key|password|passwd|token|secret|private[_-]?key|credential|access[_-]?key|signature)["']?\s*[:=][^\n]*/gi, "[REDACTED]")
    .replace(/(?:\b(?:bearer|basic)\s+|--(?:password|token|secret|user)\s+|\b(?:docker|podman)\s+login\b|\bcurl\b[^\n]*?\s-u\s+)[^\n]+/gi, "[REDACTED]");
}

async function projectLogs(reader, connection, buildUrl, query, stage, stages) {
  const stageId = stageNodeId(stage);
  if (!stageId) return detailResult(query, "not-collected");
  if (stageId !== query.stageId) throw staleSelection();
  let describe;
  try {
    describe = await get(reader, buildUrl + "execution/node/" + stageId + "/wfapi/describe");
  } catch (error) {
    if (error.upstreamStatus === 404) return detailResult(query, "not-collected");
    throw error;
  }
  if (describe?.id != null && String(describe.id) !== stageId) throw staleSelection();
  const flows = describe?.stageFlowNodes ?? [];
  if (!Array.isArray(flows)) throw upstreamError();
  const stageIds = new Set(stages.map(({ id }) => id));
  if (flows.some((flow) => stageIds.has(String(flow?.id)))) throw staleSelection();
  const page = query.page ?? 1;
  const pages = Math.ceil(flows.length / stageFlowLimit);
  if (pages > limits.logPages) throw upstreamError();
  if (page > Math.max(1, pages)) throw staleSelection();
  const range = pages > 1 ? { page, pages } : {};
  let truncated = false;
  const chunks = [];
  for (const flow of flows.slice((page - 1) * stageFlowLimit, page * stageFlowLimit)) {
    const id = normalizedNumber(flow?.id);
    if (!id || typeof flow?.name !== "string") throw upstreamError();
    const descriptor = await get(reader, buildUrl + "execution/node/" + id + "/wfapi/log");
    if (descriptor?.nodeId != null && normalizedNumber(descriptor.nodeId) !== id) throw staleSelection();
    if (descriptor?.hasMore === true) truncated = true;
    if (!descriptor?.text) continue;
    if (typeof descriptor.text !== "string") throw upstreamError();
    const cleaned = sanitizeLog("[" + flow.name + "]\n" + descriptor.text, connection);
    chunks.push(cleaned);
  }
  const output = chunks.join("\n\n");
  if (!output.trim()) return { ...detailResult(query, "not-collected"), ...range };
  const text = output.slice(0, logTextLimit);
  truncated ||= text.length < output.length;
  return {
    ...detailResult(query, truncated ? "partial" : "ready", {
      data: { text, truncated, bytes: Buffer.byteLength(text, "utf8") },
    }),
    ...range,
  };
}

async function projectReport(reader, buildUrl, query) {
  try {
    const report = await get(
      reader,
      buildUrl + "testReport/api/json",
      reportTree,
    );
    const { totalCount, failCount, skipCount } = report ?? {};
    if (
      ![totalCount, failCount, skipCount].every(natural) ||
      failCount > totalCount - skipCount
    )
      throw upstreamError();
    return detailResult(query, "ready", {
      data: { totalCount, failCount, skipCount },
    });
  } catch (error) {
    if (error.upstreamStatus === 404)
      return detailResult(query, "not-collected");
    throw error;
  }
}

// Upstream URLs are used only as identity evidence. Compare the whole path and
// origin, keeping escaped path separators distinct from Job path separators.
function normalizedReference(value, baseUrl) {
  if (
    typeof value !== "string" ||
    value !== value.trim() ||
    /[\\\p{Cc}]/u.test(value) ||
    /\/(?:\.|%2e){1,2}(?:\/|$)/i.test(value) ||
    !/^(https?:\/\/|\/(?!\/)|job\/)/i.test(value)
  )
    return null;
  try {
    const url = new URL(value, baseUrl);
    if (url.username || url.password || url.search || url.hash) return null;
    const segments = url.pathname
      .replace(/\/$/, "")
      .split("/")
      .map(decodeURIComponent);
    if (segments.some((segment) => /[\\/\p{Cc}]/u.test(segment))) return null;
    return url.origin + segments.map(encodeURIComponent).join("/") + "/";
  } catch {
    return null;
  }
}

const queueResult = (state, count = null, items = []) => ({
  state,
  count,
  items,
});
const nodesResult = (state, busy = null, total = null, items = []) => ({
  state,
  busy,
  total,
  items,
});

function queueKind(item) {
  if (item.blocked === true) return "blocked";
  if (item.stuck === true) return "stuck";
  if (item.buildable === true) return "waiting";
  return "unknown";
}

async function readQueue(reader, connection, clock) {
  try {
    const data = await get(
      reader,
      connection.baseUrl + "queue/api/json",
      queueTree,
    );
    if (!Array.isArray(data?.items)) throw upstreamError();
    const job = normalizedReference(connection.jobUrl, connection.baseUrl);
    const now = Number(new Date(clock()));
    const seen = new Set();
    const items = [];
    let partial = data.items.length > limits.queue;
    for (const item of data.items.slice(0, limits.queue)) {
      const target = normalizedReference(item?.task?.url, connection.baseUrl);
      if (!target || !job) {
        partial = true;
        continue;
      }
      if (target !== job) continue;
      const id = normalizedNumber(item.id);
      if (!id || seen.has(id)) {
        partial = true;
        continue;
      }
      seen.add(id);
      const enteredAtMs =
        natural(item.inQueueSince) && item.inQueueSince <= now
          ? item.inQueueSince
          : null;
      items.push({ id, enteredAtMs, kind: queueKind(item) });
    }
    if (partial) return queueResult("partial", null, items);
    return queueResult(items.length ? "ready" : "no-data", items.length, items);
  } catch (error) {
    return queueResult(failureState(error));
  }
}

function nodeState(node) {
  if (node?.offline === true) return "offline";
  if (node?.offline !== false) return "unknown";
  if (node.temporarilyOffline === true) return "not-accepting";
  if (node.temporarilyOffline !== false) return "unknown";
  // Jenkins 2.x omits acceptingTasks from /computer/api/json. Only an explicit
  // false is evidence that the node refuses work; absence is not unknown.
  if (node.acceptingTasks === false) return "not-accepting";
  return "online";
}

function executorSlot(executor, state, baseUrl, job) {
  if (executor?.idle === false) {
    const executable = executor.currentExecutable;
    const number = normalizedNumber(executable?.number);
    const ownBuild =
      job &&
      number &&
      normalizedReference(executable.url, baseUrl) === `${job}${number}/`;
    return { state: "busy", buildNumber: ownBuild ? number : null };
  }
  if (
    executor?.idle !== true ||
    executor.currentExecutable != null ||
    state === "unknown"
  )
    return { state: "unknown", buildNumber: null };
  return {
    state: state === "online" ? "idle" : "unavailable",
    buildNumber: null,
  };
}

const nodeSortKey = (node) =>
  typeof node?.displayName === "string" ? node.displayName : "";
async function readNodes(reader, connection) {
  try {
    const data = await get(
      reader,
      connection.baseUrl + "computer/api/json",
      nodesTree,
    );
    if (!Array.isArray(data?.computer)) throw upstreamError();
    const job = normalizedReference(connection.jobUrl, connection.baseUrl);
    let partial = data.computer.length > limits.nodes;
    let busy = 0;
    let total = 0;
    const items = data.computer
      .slice(0, limits.nodes)
      .sort((a, b) => nodeSortKey(a).localeCompare(nodeSortKey(b), "en"))
      .map((node, i) => {
        const state = nodeState(node);
        const executors = Array.isArray(node?.executors) ? node.executors : [];
        const slots = executors
          .slice(0, limits.slots)
          .map((slot) => executorSlot(slot, state, connection.baseUrl, job));
        if (
          state === "unknown" ||
          !Array.isArray(node?.executors) ||
          node.numExecutors !== executors.length ||
          executors.length > limits.slots ||
          slots.some((slot) => slot.state === "unknown")
        )
          partial = true;
        if (state === "online") {
          total += slots.length;
          busy += slots.filter((slot) => slot.state === "busy").length;
        }
        return { label: `节点 ${i + 1}`, state, slots };
      });
    if (partial) return nodesResult("partial", null, null, items);
    return nodesResult(items.length ? "ready" : "no-data", busy, total, items);
  } catch (error) {
    return nodesResult(failureState(error));
  }
}

async function readRuntime(reader, connection, view, clock) {
  const [queue, nodes] = await Promise.all([
    view === "nodes"
      ? null
      : readQueue(reader, connection, clock),
    view === "queue"
      ? null
      : connection.capacityApproved
        ? readNodes(reader, connection)
        : nodesResult("unconfigured"),
  ]);
  return {
    view,
    queue: view === "summary" ? { ...queue, items: [] } : queue,
    nodes: view === "summary" ? { ...nodes, items: [] } : nodes,
  };
}

export function createJenkinsWorkspaceRead(clock, assertCurrentConnection) {
  const active = new Map();
  const windows = new Map();
  const now = () => Number(new Date(clock()));

  function cachedWindow(scope) {
    const cached = windows.get(scope);
    if (!cached) return null;
    windows.delete(scope);
    const age = now() - cached.readAt;
    if (age < 0 || age >= windowTtlMs) return null;
    windows.set(scope, cached);
    return cached.builds;
  }

  async function readWindow(reader, { scope, jobUrl }, metadataOnly) {
    try {
      const builds = projectWindow(
        await get(
          reader,
          jobUrl + "api/json",
          metadataOnly ? windowTree : buildsTree,
        ),
        metadataOnly,
      );
      windows.delete(scope);
      windows.set(scope, {
        readAt: now(),
        builds: new Map(
          builds.map(({ number, timestampMs }) => [number, timestampMs]),
        ),
      });
      if (windows.size > maxCachedWindows)
        windows.delete(windows.keys().next().value);
      return builds;
    } catch (error) {
      windows.delete(scope);
      throw error;
    }
  }

  async function readBuilds(reader, connection) {
    const { jobName, jobUrl } = connection;
    try {
      const builds = await readWindow(reader, connection, false);
      if (!builds.length) return { state: "no-data", jobName, items: [] };
      const items = await projectBuildStages(reader, jobUrl, builds);
      if (connection.eventIdForBuild) {
        for (const item of items) item.eventId = connection.eventIdForBuild(item.number);
      }
      const complete = items.every(
        ({ stagesState }) =>
          stagesState === "ready" || stagesState === "no-data",
      );
      return { state: complete ? "ready" : "partial", jobName, items };
    } catch (error) {
      return { state: failureState(error), jobName, items: [] };
    }
  }

  async function readDetail(reader, connection, query) {
    const { number, timestampMs, part, stageId } = query;
    const { scope, jobUrl, jobName } = connection;
    try {
      const cached = cachedWindow(scope);
      const foundTimestamp = cached
        ? cached.get(number)
        : (await readWindow(reader, connection, true)).find(
            (build) => build.number === number,
          )?.timestampMs;
      if (foundTimestamp !== timestampMs) throw staleSelection();
      // The import SCM policy applies only to the configured Job.
      if (part === "parameters" && !connection.verifiedScm && !connection.catalogEvidence)
        return detailResult(query, "not-collected");
      const buildUrl = `${jobUrl}${number}/`;
      const actions = ["_class"];
      if (connection.verifiedScm) actions.push(scmFields);
      if (connection.catalogEvidence) actions.push(inputFields);
      const fields = [
        "number,timestamp",
        part === "artifacts"
          ? artifactsTree
          : part === "parameters"
            ? `actions[${actions.join(",")}]`
            : null,
      ];
      const build = await get(
        reader,
        buildUrl + "api/json",
        fields.filter(Boolean).join(","),
      );
      const identity = buildIdentity(build);
      if (identity.number !== number || identity.timestampMs !== timestampMs) {
        windows.delete(scope);
        throw staleSelection();
      }
      if (part === "report")
        return await projectReport(reader, buildUrl, query);
      if (part === "artifacts") return projectArtifacts(build, query);
      if (part === "parameters")
        return detailResult(query, "ready", {
          metadata: { jobName, branch: null, commitSha: null, ...connection.verifiedScm?.(build, number) },
          data: connection.catalogEvidence ? buildInputs(build) : null,
        });
      const run = await get(reader, buildUrl + "wfapi/describe");
      const runNumber = normalizedNumber(run?.id);
      if (!runNumber) throw upstreamError();
      const stages = projectStages(run);
      const rawStage = Array.isArray(run.stages)
        ? run.stages.find((entry) => String(entry?.id) === stageId)
        : null;
      if (runNumber !== number || !rawStage) throw staleSelection();
      const log = await projectLogs(reader, connection, buildUrl, query, rawStage, stages);
      // Sample the selected stage in the same identity-checked read as the log.
      if (["IN_PROGRESS", "PAUSED_PENDING_INPUT"].includes(rawStage.status)) log.stageFinished = false;
      else if (["SUCCESS", "FAILED", "FAILURE", "UNSTABLE", "ABORTED"].includes(rawStage.status)) log.stageFinished = true;
      return log;
    } catch (error) {
      return detailResult(query, failureState(error));
    }
  }

  return async function readWorkspace(connection, operation, input = {}) {
    const query = validatedQuery(operation, input);
    const { scope, capacityApproved, scmScope, openReader } = connection;
    const jobName = query.job ?? connection.jobName;
    const binding = {
      projectId: connection.binding.projectId,
      sourceFingerprint: fingerprintFor(connection, jobName),
    };
    const catalog = operation === "jenkinsJobsRead";
    const detail = operation === "jenkinsBuildDetailRead";
    const runtime = operation === "jenkinsRuntimeRead";
    if (query.job && query.source && query.source !== binding.sourceFingerprint)
      throw staleSelection();
    const respond = (result) => ({
      ...binding,
      ...(detail && connection.publicOrigin ? { publicOrigin: connection.publicOrigin } : {}),
      observedAt: new Date(clock()).toISOString(),
      ...result,
    });
    if (
      detail &&
      (query.projectId !== binding.projectId ||
        query.source !== binding.sourceFingerprint)
    )
      throw staleSelection();
    function unavailable(state) {
      if (catalog) return respond({ state, items: [] });
      if (detail) return respond(detailResult(query, state));
      if (!runtime) return respond({ state, jobName, items: [] });
      const { view } = query;
      return respond({
        view,
        queue: view === "nodes" ? null : queueResult(state),
        nodes: view === "queue" ? null : nodesResult(capacityApproved ? state : "unconfigured"),
      });
    }
    if (!openReader || (runtime && query.view === "nodes" && !capacityApproved))
      return unavailable("unconfigured");

    // Approval changes and SCM policy changes must not join a previously authorized projection.
    const key = JSON.stringify([
      scope,
      operation,
      query,
      runtime && query.view !== "queue" && capacityApproved,
      detail && query.part === "parameters" && scmScope,
    ]);
    if (active.has(key)) {
      joinedRead.publish(operation);
      return active.get(key);
    }
    if (active.size >= maxActiveReads)
      throw new HealingError(
        429,
        "JENKINS_WORKSPACE_BUSY",
        "Jenkins 工作区正在读取，请稍后重试。",
      );
    const reader = openReader();
    const pending = (async () => {
      try {
        let target = connection;
        if (catalog || query.job) {
          const directory = await readCatalog(reader, connection);
          if (catalog) return respond(directory);
          if (directory.state === "forbidden" || directory.state === "upstream-error")
            return unavailable(directory.state);
          const item = directory.items.find((entry) => entry.jobName === jobName);
          if (!item) throw badQuery();
          await assertCurrentConnection(connection, query);
          if (jobName !== connection.jobName) {
            if (detail && query.part === "logs" && !connection.catalogEvidence)
              return respond(detailResult(query, "forbidden"));
            target = {
              ...connection,
              verifiedScm: null,
              eventIdForBuild: null,
              jobName,
              jobUrl: jenkinsJobUrl(connection.baseUrl, item.jobName.split("/")),
              scope: JSON.stringify([scope, item.sourceFingerprint]),
            };
          }
        }
        const result = runtime
          ? await readRuntime(reader, target, query.view, clock)
          : detail
            ? await readDetail(reader, target, query)
            : await readBuilds(reader, target);
        return respond(result);
      } finally {
        reader.close();
        active.delete(key);
      }
    })();
    active.set(key, pending);
    return pending;
  };
}
