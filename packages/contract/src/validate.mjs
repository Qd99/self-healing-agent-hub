import { argoEnvironment, existingOperations, jenkinsBuildResults, maxJenkinsStages, operations } from "./console-p1.mjs";

import { record, text, nonempty, integer, positiveInteger, boundedText, one, check, date } from "./response-primitives.mjs";

import { snapshot } from "./console-snapshot-response.mjs";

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

import { isJenkinsArtifactName, isJenkinsJobName, jenkinsWorkspace, validEvidenceFields } from "./jenkins-workspace.mjs";
export { isJenkinsArtifactName, isJenkinsJobName, jenkinsWorkspace };

const jenkinsStates = ["ready", "partial", "no-data", "unconfigured", "forbidden", "upstream-error"];
const jenkinsResourceStates = [...jenkinsStates, "not-collected"];
const nullableInteger = (value) => value === null || integer(value);

import { githubWorkspace } from "./github-workspace.mjs";
export { githubWorkspace };

export const isGithubWorkspaceRepo = (value) =>
  text(value) &&
  /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/.test(value) &&
  ![".", ".."].includes(value.split("/")[1]);

function deliveryReceipts(receipts, repo, observedAt) {
  check(record(receipts) && one(receipts.state, ["ready", "missing", "invalid", "unconfigured"]));
  const { artifact, activation } = receipts;
  if (receipts.state !== "ready") {
    check(artifact === null && activation === null);
    return;
  }
  check(artifact !== null || activation !== null);
  const receipt = (r, instant) => record(r) && r.repo === repo && githubHead(r.headCommitSha) &&
    positiveInteger(r.buildNumber) && integer(r.timestampMs) && text(r.sourceFingerprint) &&
    /^[a-f0-9]{64}$/.test(r.sourceFingerprint) && text(r.digest) && /^sha256:[a-f0-9]{64}$/.test(r.digest) &&
    date(instant) && r.timestampMs <= Date.parse(instant) && Date.parse(instant) <= Date.parse(observedAt);
  if (artifact !== null) check(receipt(artifact, artifact?.producedAt) && positiveInteger(artifact.prNumber) &&
    githubHead(artifact.baseCommitSha) && githubHead(artifact.expectedTreeSha));
  if (activation !== null) check(receipt(activation, activation?.activatedAt) && githubHead(activation.revision) &&
    activation.result === "activated");
}

function deliveryEnvironment(value) {
  check(nonempty(value.projectId) && boundedText(value.projectId, 512) && isGithubWorkspaceRepo(value.repo));
  const id = (name) => text(name) && /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/.test(name);
  if (Object.hasOwn(value, "environments")) {
    const rows = value.environments;
    check(value.environment === undefined && Array.isArray(rows) && rows.length <= argoEnvironment.maxBindings &&
      rows.every(id) && new Set(rows).size === rows.length);
    return;
  }
  const sync = (v) => v === null || one(v, argoEnvironment.sync);
  const health = (v) => v === null || one(v, argoEnvironment.health);
  check([value.environment, value.application, value.applicationNamespace, value.destinationNamespace].every(id) &&
    typeof value.matchesProjectRepo === "boolean" && date(value.observedAt) &&
    typeof value.comparisonVerified === "boolean" && typeof value.deploymentPending === "boolean" &&
    (value.instanceCreatedAt === null || date(value.instanceCreatedAt)) &&
    (value.reconciledAt === null || date(value.reconciledAt)) &&
    sync(value.sync) && health(value.health) && (value.revision === null || githubHead(value.revision)));
  check(Array.isArray(value.resources) && value.resources.length <= argoEnvironment.maxResources &&
    value.resources.every(r => record(r) && text(r.kind) && /^[A-Za-z][A-Za-z0-9]{0,79}$/.test(r.kind) &&
      id(r.name) && r.namespace === value.destinationNamespace && sync(r.sync) && health(r.health)));
  check(Array.isArray(value.history) && value.history.length <= argoEnvironment.maxHistory &&
    value.history.every(h => record(h) && integer(h.id) && githubHead(h.revision) && date(h.deployedAt)));
  if (value.receipts !== undefined) deliveryReceipts(value.receipts, value.repo, value.observedAt);
}

const githubHead = (sha) => text(sha) && /^[a-f0-9]{40}$/i.test(sha);
const boundedGitHubPage = (items, validate) =>
  Array.isArray(items) && items.length <= githubWorkspace.pageSize && items.every(validate);

function githubPage(value) {
  if (value.page !== undefined)
    check(positiveInteger(value.page) && value.page <= githubWorkspace.maxPage);
  if (value.hasMore !== undefined) check(typeof value.hasMore === "boolean");
  if (value.sync === undefined) return;
  const { sync } = value;
  check(
    record(sync) && text(sync.sourceInstanceId) && sync.sourceInstanceId.startsWith("github:") &&
    isGithubWorkspaceRepo(sync.sourceInstanceId.slice(7)) && date(sync.observedAt) &&
    sync.scope === githubWorkspace.scope &&
    (value.observedAt === undefined || date(value.observedAt)) &&
    (sync.rateLimited === undefined || typeof sync.rateLimited === "boolean"),
  );
  const { rateLimit } = sync;
  check(rateLimit === null || (record(rateLimit) && integer(rateLimit.remaining) &&
    integer(rateLimit.resetAt) && rateLimit.resetAt <= 8.64e15));
}

function githubResource(rows, state, hasMore, validate, states = ["ready", "unavailable"]) {
  if (rows !== undefined) check(boundedGitHubPage(rows, validate));
  if (state !== undefined)
    check(one(state, states) && Array.isArray(rows) && (state === "ready" || !rows.length));
  if (hasMore !== undefined)
    check(typeof hasMore === "boolean" && (!hasMore || state === "ready"));
}

function githubDetail(value) {
  const { item } = value;
  check(record(item) && positiveInteger(item.number) && text(item.title) && text(item.body) &&
    boundedGitHubPage(value.comments, record));
  if (item.headSha !== undefined) check(item.headSha === null || githubHead(item.headSha));
  // Optional fields preserve older readers, but a supplied field must validate.
  githubResource(item.reviews, item.reviewsState, item.reviewsHasMore, (row) =>
    record(row) && boundedText(row.author, 100) && one(row.state, githubWorkspace.reviews) &&
    boundedText(row.body, 4000) && boundedText(row.submittedAt, 80));
  githubResource(item.files, item.filesState, item.filesHasMore, (row) =>
    record(row) && boundedText(row.filename, 400) && one(row.status, githubWorkspace.files) &&
    nullableInteger(row.additions) && nullableInteger(row.deletions));
  githubResource(item.checks, item.checksState, item.checksTruncated, (row) =>
    record(row) && boundedText(row.name, 200) && one(row.status, githubWorkspace.checkStatuses) &&
    (row.conclusion === null || one(row.conclusion, githubWorkspace.checkConclusions)) &&
    githubHead(row.headSha) && row.headSha === item.headSha,
  ["ready", "unavailable", "unbound"]);
  if (item.checksState === "ready") check(githubHead(item.headSha));
  if (item.checksTotal !== undefined && item.checksTotal !== null)
    check(item.checksState === "ready" && integer(item.checksTotal) &&
      item.checksTotal >= item.checks.length &&
      item.checksTruncated === (item.checksTotal > item.checks.length));
  githubPage(value);
}

const jenkinsFingerprint = (value) => text(value) && jenkinsWorkspace.sourceFingerprint.test(value);
const jenkinsObservedAt = (value) => date(value) && new Date(value).toISOString() === value;

function jenkinsBinding(value) {
  check(nonempty(value.projectId) && jenkinsObservedAt(value.observedAt) &&
    (value.sourceFingerprint === null || jenkinsFingerprint(value.sourceFingerprint)));
}

function jenkinsJobs({ projectId, sourceFingerprint, observedAt, state, items }) {
  check(nonempty(projectId) && projectId.trim() && one(state, jenkinsStates) &&
    (jenkinsFingerprint(sourceFingerprint) || (state === "unconfigured" && sourceFingerprint === null)) &&
    (observedAt === undefined || jenkinsObservedAt(observedAt)) &&
    Array.isArray(items) && (one(state, ["ready", "partial"]) || items.length === 0));
  const names = new Set();
  const fingerprints = new Set();
  for (const item of items) {
    check(record(item) && isJenkinsJobName(item.jobName) && !names.has(item.jobName) &&
      jenkinsFingerprint(item.sourceFingerprint) && !fingerprints.has(item.sourceFingerprint));
    names.add(item.jobName);
    fingerprints.add(item.sourceFingerprint);
  }
}

function jenkinsBuilds(value) {
  jenkinsBinding(value);
  check(one(value.state, jenkinsStates) && (value.jobName === null || nonempty(value.jobName)) &&
    Array.isArray(value.items) && value.items.length <= jenkinsWorkspace.limits.builds);
  for (const [i, build] of value.items.entries()) {
    check(record(build) && positiveInteger(build.number) && (i === 0 || value.items[i - 1].number > build.number) &&
      integer(build.timestampMs) && typeof build.building === "boolean" &&
      (build.eventId === undefined || jenkinsFingerprint(build.eventId)) &&
      (build.result === null || one(build.result, jenkinsBuildResults)) && nullableInteger(build.durationMs) &&
      one(build.stagesState, jenkinsResourceStates) && Array.isArray(build.stages) && build.stages.length <= maxJenkinsStages);
    const ids = new Set();
    for (const stage of build.stages) {
      check(record(stage) && text(stage.id) && jenkinsWorkspace.stageId.test(stage.id) && !ids.has(stage.id) &&
        nonempty(stage.name) && stage.name.length <= 200 && stage.name.trim() &&
        (stage.startTimeMillis === undefined || integer(stage.startTimeMillis)) &&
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
  check(validEvidenceFields(value));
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
  } else if (part !== "parameters" || state !== "ready") check(data === null);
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

import { governanceResponse } from "./testing-governance-response.mjs";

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
    case "alert-history": {
      // The native view is explicitly limited to the first local ledger page.
      const { items, page, total, pageSize, pageCount } = value;
      const keys = ["hub-queue", "hub-long-queue", "hub-store-read-only", "worker-no-online-engine",
        "jenkins-last-build-failed", "jenkins-read-unavailable"];
      check(page === 1 && pageSize === 20 && integer(total) && total <= 2000 &&
        pageCount === Math.max(1, Math.ceil(total / pageSize)) && Array.isArray(items) &&
        items.length === Math.min(total, pageSize));
      for (const row of items) check(record(row) && nonempty(row.project) && row.project.length <= 4096 &&
        one(row.key, keys) && one(row.state, ["firing", "resolved"]) &&
        date(row.at) && new Date(row.at).toISOString() === row.at);
      break;
    }
    case "list":
      check(Array.isArray(value.items) && value.items.every(record));
      break;
    case "delivery-environment":
      deliveryEnvironment(value);
      break;
    case "testing-governance":
      governanceResponse(value);
      break;
    case "jenkins-jobs":
      jenkinsJobs(value);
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
    case "issue-edit-status":
      check(typeof value.enabled === "boolean");
      break;
    case "issue-draft":
      check(value.draft === null || (record(value.draft) && positiveInteger(value.draft.number) && positiveInteger(value.draft.version) &&
        boundedText(value.draft.body,24000) && text(value.draft.baseHash) && /^[a-f0-9]{64}$/.test(value.draft.baseHash) &&
        date(value.draft.baseUpdatedAt) && date(value.draft.savedAt)));
      if(value.pending!==undefined&&value.pending!==null)
        check(record(value.pending)&&value.pending.state==="unknown"&&text(value.pending.requestId)&&positiveInteger(value.pending.number));
      break;
    case "issue-publication":
      check(one(value.state,["unknown","verified","not-sent","rejected"])&&text(value.requestId)&&positiveInteger(value.number)&&date(value.at));
      if(value.state==="verified")
        check(record(value.issue)&&value.issue.number===value.number&&boundedText(value.issue.body,24000)&&one(value.issue.state,["open","closed"])&&date(value.issue.updatedAt));
      else check(value.issue===null);
      break;
    case "github-list":
      check(boundedGitHubPage(value.items, (item) =>
        record(item) && positiveInteger(item.number) && text(item.title) &&
        (item.headSha === undefined || item.headSha === null || githubHead(item.headSha))));
      githubPage(value);
      break;
    case "github-detail":
      githubDetail(value);
      break;
    case "panel-catalog":
      check(nonempty(value.namespace) && record(value.dashboard) && nonempty(value.dashboard.uid) &&
        Array.isArray(value.dashboards) && value.dashboards.includes(value.dashboard.uid) &&
        Array.isArray(value.datasources) && Array.isArray(value.panels) &&
        value.panels.every(p => record(p) && Number.isSafeInteger(p.id) &&
          p.id > 0 && text(p.title) && typeof p.canEmbed === "boolean"));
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
