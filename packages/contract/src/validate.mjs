import { existingOperations, jenkinsBuildResults, maxJenkinsStages, operations } from "./console-p1.mjs";

const record = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const text = (v) => typeof v === "string";
const nonempty = (v) => text(v) && v.length > 0;
const integer = (v) => Number.isSafeInteger(v) && v >= 0;
const date = (v) => text(v) && Number.isFinite(Date.parse(v));
const one = (v, values) => values.includes(v);
const check = (condition) => {
  if (!condition)
    throw Object.assign(new Error("管理服务返回的数据格式不正确。"), {
      code: "INVALID_RESPONSE",
    });
};

function task(item) {
  check(
    record(item) &&
      record(item.task) &&
      nonempty(item.task.id) &&
      text(item.title) &&
      integer(item.revision),
  );
  check(record(item.task.metadata) && date(item.task.metadata.createdAt));
  check(
    record(item.status) &&
      one(item.status.status, [
        "pending",
        "running",
        "completed",
        "failed",
        "cancelled",
        "skipped",
      ]),
  );
  check(
    Number.isFinite(item.status.progress) &&
      item.status.progress >= 0 &&
      item.status.progress <= 100 &&
      text(item.status.message),
  );
  check(
    record(item.execution) &&
      one(item.execution.phase, ["diagnose", "review", "execute", "done"]) &&
      typeof item.execution.cancelRequested === "boolean",
  );
  if (item.reviewState !== undefined)
    check(one(item.reviewState, ["pending", "approved", "rejected"]));
  if (item.trace !== undefined) {
    check(Array.isArray(item.trace));
    for (const row of item.trace)
      check(record(row) && text(row.id) && text(row.title) && text(row.status));
  }
  if (item.observation !== undefined) {
    check(record(item.observation) && Array.isArray(item.observation.events));
    for (const row of item.observation.events)
      check(
        record(row) &&
          text(row.stage) &&
          text(row.state) &&
          date(row.observedAt),
      );
  }
  if (item.proposal !== undefined)
    check(
      record(item.proposal) &&
        text(item.proposal.id) &&
        text(item.proposal.summary),
    );
  if (item.result !== undefined) {
    check(
      record(item.result) &&
        typeof item.result.success === "boolean" &&
        text(item.result.action),
    );
    if (item.result.error !== undefined)
      check(
        record(item.result.error) &&
          text(item.result.error.code) &&
          text(item.result.error.message),
      );
  }
}

function snapshot(value) {
  check(
    record(value) &&
      value.apiVersion === 1 &&
      value.mode === "live" &&
      integer(value.revision),
  );
  check(
    record(value.project) &&
      ["id", "repo", "defaultBranch"].every((key) =>
        nonempty(value.project[key]),
      ),
  );
  check(
    record(value.auth) &&
      typeof value.auth.required === "boolean" &&
      text(value.auth.actor),
  );
  check(
    record(value.storage) && one(value.storage.status, ["ready", "read-only"]),
  );
  check(
    date(value.generatedAt) &&
      nonempty(value.csrfToken) &&
      record(value.capabilities),
  );
  check(
    Array.isArray(value.tasks) &&
      Array.isArray(value.engines) &&
      Array.isArray(value.activity),
  );
  for (const item of value.tasks) task(item);
  for (const item of value.engines)
    check(record(item) && text(item.id) && text(item.status));
  for (const item of value.activity)
    check(record(item) && text(item.id) && text(item.message) && date(item.at));
}

/** Validate only the fields consumed by P1; permit compatible additions. */
export function validateResponse(operationId, value) {
  check(Object.hasOwn(operations, operationId));
  const shape = operations[operationId].response;
  if (shape === "snapshot") snapshot(value);
  else if (shape === "session") {
    check(record(value) && text(value.message));
    snapshot(value.snapshot);
  } else check(record(value) && text(value.message));
  return value;
}

export const jenkinsWorkspace = Object.freeze({
  parts: Object.freeze(["logs", "report", "artifacts", "parameters"]),
  views: Object.freeze(["summary", "queue", "nodes"]),
  limits: Object.freeze({ builds: 6, artifacts: 100, queue: 50, nodes: 20, slots: 50 }),
  sourceFingerprint: /^[a-f0-9]{64}$/,
  stageId: /^[A-Za-z0-9_-]{1,80}$/,
});

export const isJenkinsArtifactName = (value) =>
  text(value) && value === value.trim() && value !== "." && value !== ".." &&
  /^[\p{L}\p{N}._-][\p{L}\p{N} ._()+-]{0,199}$/u.test(value);

const jenkinsStates = ["ready", "partial", "no-data", "unconfigured", "forbidden", "upstream-error"];
const jenkinsResourceStates = [...jenkinsStates, "not-collected"];
const positiveInteger = (value) => integer(value) && value > 0;
const nullableInteger = (value) => value === null || integer(value);

function jenkinsBinding(value) {
  check(nonempty(value.projectId) && date(value.observedAt) &&
    new Date(value.observedAt).toISOString() === value.observedAt &&
    (value.sourceFingerprint === null || (text(value.sourceFingerprint) &&
      jenkinsWorkspace.sourceFingerprint.test(value.sourceFingerprint))));
}

function jenkinsBuilds(value) {
  jenkinsBinding(value);
  check(one(value.state, jenkinsStates) && (value.jobName === null || nonempty(value.jobName)) &&
    Array.isArray(value.items) && value.items.length <= jenkinsWorkspace.limits.builds);
  for (const [i, build] of value.items.entries()) {
    check(record(build) && positiveInteger(build.number) && (i === 0 || value.items[i - 1].number > build.number) &&
      integer(build.timestampMs) && typeof build.building === "boolean" &&
      (build.result === null || one(build.result, jenkinsBuildResults)) && nullableInteger(build.durationMs) &&
      one(build.stagesState, jenkinsResourceStates) && Array.isArray(build.stages) && build.stages.length <= maxJenkinsStages);
    const ids = new Set();
    for (const stage of build.stages) {
      check(record(stage) && text(stage.id) && jenkinsWorkspace.stageId.test(stage.id) && !ids.has(stage.id) &&
        nonempty(stage.name) && stage.name.length <= 200 && stage.name.trim() &&
        text(stage.status) && /^[A-Z][A-Z0-9_]{0,39}$/.test(stage.status) && integer(stage.durationMs));
      ids.add(stage.id);
    }
  }
}

function jenkinsBuildDetail(value) {
  jenkinsBinding(value);
  check(value.sourceFingerprint !== null && one(value.state, jenkinsResourceStates) &&
    positiveInteger(value.buildNumber) && integer(value.timestampMs) && one(value.part, jenkinsWorkspace.parts));
  check(value.part === "logs" ? text(value.stageId) && jenkinsWorkspace.stageId.test(value.stageId) : value.stageId === null);
  const { part, state, metadata, data } = value;
  if (part === "parameters" && state === "ready") {
    check(record(metadata) && nonempty(metadata.jobName) &&
      ((metadata.branch === null && metadata.commitSha === null) ||
        (nonempty(metadata.branch) && text(metadata.commitSha) && /^[a-f0-9]{40}$/.test(metadata.commitSha))));
  } else check(metadata === null);
  if (part === "report" && state === "ready") {
    check(record(data) && integer(data.totalCount) && integer(data.failCount) && integer(data.skipCount) &&
      data.failCount <= data.totalCount - data.skipCount);
  } else if (part === "logs" && one(state, ["ready", "partial"])) {
    check(record(data) && text(data.text) && data.text.length <= 65536 &&
      typeof data.truncated === "boolean" && integer(data.bytes) && data.bytes <= 1048576);
  } else if (part === "artifacts" && one(state, ["ready", "partial", "no-data"])) {
    check(record(data) && Array.isArray(data.names) && data.names.length <= jenkinsWorkspace.limits.artifacts &&
      data.names.every(isJenkinsArtifactName));
  } else check(data === null);
}

function jenkinsRuntime(value) {
  jenkinsBinding(value);
  const { view, queue, nodes } = value;
  check(one(view, jenkinsWorkspace.views));
  if (view === "nodes") check(queue === null);
  else {
    check(record(queue) && one(queue.state, jenkinsResourceStates) && nullableInteger(queue.count) &&
      Array.isArray(queue.items) && queue.items.length <= jenkinsWorkspace.limits.queue);
    for (const item of queue.items)
      check(record(item) && positiveInteger(item.id) && nullableInteger(item.enteredAtMs) &&
        one(item.kind, ["blocked", "stuck", "waiting", "unknown"]));
  }
  if (view === "queue") check(nodes === null);
  else {
    check(record(nodes) && one(nodes.state, jenkinsResourceStates) &&
      ((nodes.total === null && nodes.busy === null) || (integer(nodes.total) && integer(nodes.busy) && nodes.busy <= nodes.total)) &&
      Array.isArray(nodes.items) && nodes.items.length <= jenkinsWorkspace.limits.nodes);
    for (const item of nodes.items) {
      check(record(item) && text(item.label) && /^节点 [1-9]\d*$/.test(item.label) &&
        one(item.state, ["online", "offline", "not-accepting", "unknown"]) &&
        Array.isArray(item.slots) && item.slots.length <= jenkinsWorkspace.limits.slots);
      for (const slot of item.slots)
        check(record(slot) && one(slot.state, ["idle", "busy", "unavailable", "unknown"]) &&
          (slot.buildNumber === null || (slot.state === "busy" && positiveInteger(slot.buildNumber))));
    }
  }
  if (view === "summary") check(queue.items.length === 0 && nodes.items.length === 0);
}

export function validateExisting(action, value) {
  check(Object.hasOwn(existingOperations, action) && record(value));
  switch (existingOperations[action].response) {
    case "mutation":
    case "task-created":
    case "bulk": {
      check(text(value.message));
      snapshot(value.snapshot);
      if (existingOperations[action].response === "task-created")
        check(nonempty(value.taskId));
      if (existingOperations[action].response === "bulk") {
        check(
          record(value.report) &&
            Array.isArray(value.report.applied) &&
            Array.isArray(value.report.skipped),
        );
        check(
          [...value.report.applied, ...value.report.skipped].every(
            (x) => record(x) && text(x.id) && text(x.title),
          ),
        );
      }
      break;
    }
    case "monitor-check":
      check(
        record(value.check) &&
          record(value.monitoring) &&
          integer(value.revision),
      );
      break;
    case "list":
      check(Array.isArray(value.items) && value.items.every(record));
      break;
    case "jenkins-builds":
      jenkinsBuilds(value);
      break;
    case "jenkins-build-detail":
      jenkinsBuildDetail(value);
      break;
    case "jenkins-runtime":
      jenkinsRuntime(value);
      break;
    case "jenkins-stages":
      check(
        one(value.state, ["unconfigured", "configuration-mismatch", "no-build", "observed"]) &&
        nonempty(value.projectId) &&
        ((value.state === "unconfigured" && value.sourceFingerprint === null) ||
          (text(value.sourceFingerprint) && /^[a-f0-9]{64}$/.test(value.sourceFingerprint))),
      );
      if (value.state === "no-build" || value.state === "observed")
        check(nonempty(value.jobName));
      if (value.state === "observed") {
        check(
          integer(value.buildNumber) && value.buildNumber > 0 &&
          one(value.result, jenkinsBuildResults) &&
          Array.isArray(value.stages) && value.stages.length <= maxJenkinsStages,
        );
        for (const stage of value.stages)
          check(
            record(stage) && nonempty(stage.name) && stage.name.length <= 200 && !!stage.name.trim() &&
            text(stage.status) && /^[A-Z][A-Z0-9_]{0,39}$/.test(stage.status) &&
            integer(stage.durationMs),
          );
      }
      break;
    case "github-detail":
      check(
        record(value.item) &&
          integer(value.item.number) &&
          text(value.item.title) &&
          text(value.item.body) &&
          Array.isArray(value.comments) &&
          value.comments.every(record),
      );
      // PR-only projections are optional on issues, but when present they must
      // be well-formed and must keep checks tied to the current head.
      if (Array.isArray(value.item.reviews))
        check(
          value.item.reviews.every(
            (review) =>
              record(review) &&
              text(review.author) &&
              text(review.state) &&
              text(review.body),
          ),
        );
      if (Array.isArray(value.item.files))
        check(
          value.item.files.every(
            (file) => record(file) && text(file.filename) && text(file.status),
          ),
        );
      if (Array.isArray(value.item.checks))
        check(
          value.item.checks.every(
            (run) =>
              record(run) &&
              text(run.name) &&
              text(run.status) &&
              text(run.headSha) &&
              run.headSha === value.item.headSha,
          ),
        );
      if (value.sync !== undefined)
        check(
          record(value.sync) &&
            text(value.sync.sourceInstanceId) &&
            text(value.sync.observedAt) &&
            text(value.sync.scope),
        );
      break;
    case "series":
      check(
        text(value.metric) &&
          text(value.unit) &&
          text(value.namespace) &&
          Array.isArray(value.points),
      );
      check(
        value.points.length <= 241 &&
          value.points.every(
            (p, i, all) =>
              Array.isArray(p) &&
              p.length === 2 &&
              Number.isFinite(p[0]) &&
              (p[1] === null || Number.isFinite(p[1])) &&
              (!i || p[0] > all[i - 1][0]),
          ),
      );
      break;
    case "profiles":
      check(
        typeof value.enabled === "boolean" && Array.isArray(value.profiles),
      );
      break;
    case "job":
      check(nonempty(value.id) && text(value.state));
      break;
    case "runner":
      check(text(value.state));
      break;
    case "feishu":
      check(
        typeof value.online === "boolean" &&
          text(value.bot) &&
          text(value.user),
      );
      break;
    case "autoloop":
      // The Autoloop projection is a snapshot of the live workbench ledger:
      // counts, runs, cards, agents, lines and channels, each explicitly capped.
      check(
        text(value.source) &&
          value.source === "autoloop" &&
          text(value.observedAt) &&
          integer(value.seq) &&
          record(value.totals) &&
          Array.isArray(value.runs) &&
          Array.isArray(value.cards) &&
          Array.isArray(value.agents) &&
          Array.isArray(value.lines) &&
          Array.isArray(value.channels),
      );
      check(value.runs.length <= 120 && value.cards.length <= 200);
      check(value.agents.length <= 60 && value.lines.length <= 60);
      check(
        value.runs.every(
          (row) =>
            record(row) &&
            text(row.state) &&
            text(row.rule) &&
            text(row.agent) &&
            Array.isArray(row.events),
        ),
      );
      check(
        value.cards.every(
          (row) =>
            record(row) &&
            text(row.state) &&
            text(row.title) &&
            Array.isArray(row.options),
        ),
      );
      check(
        value.agents.every(
          (row) =>
            record(row) &&
            text(row.id) &&
            typeof row.online === "boolean" &&
            record(row.totals),
        ),
      );
      break;
    default:
      check(false);
  }
  return value;
}
