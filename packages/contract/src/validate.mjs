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

function reportObservation(view) {
  const nullableDate = (v) => v === null || date(v);
  const nullableText = (v) => v === null || text(v);
  check(record(view) && typeof view.configured === "boolean" && record(view.health));
  const h = view.health;
  check(
    one(h.status, ["unknown", "online", "stale", "unavailable"]) &&
      nullableText(h.commit) && nullableDate(h.lastSuccessAt) &&
      nullableDate(h.lastAttemptAt) && nullableDate(h.lastResultAt) && nullableText(h.reason),
  );
  check(Array.isArray(view.reports));
  for (const row of view.reports) {
    check(
      record(row) && nonempty(row.taskId) &&
        (row.sourceSeq === null || (integer(row.sourceSeq) && row.sourceSeq > 0)) &&
        one(row.status, ["unbound", "not-observed", "observed", "unavailable", "unverified"]) &&
        nullableDate(row.lastAttemptAt) && nullableDate(row.lastObservedAt) && nullableText(row.reason),
    );
    check(row.runs === null || (record(row.runs) &&
      ["queued", "claimed", "unknown", "done", "nothing", "cancelled"].every((key) => integer(row.runs[key]))));
    if (row.receipt !== undefined) {
      const r = row.receipt;
      check(row.sourceSeq !== null && record(r) && r.schemaVersion === 1 &&
        text(r.receiptId) && /^hub-report:[a-f0-9]{64}$/.test(r.receiptId) &&
        integer(r.sourceRunId) && r.sourceRunId > 0 && date(r.sourceFinishedAt) && date(r.observedAt) &&
        integer(r.checkedCount) && r.checkedCount > 0 && integer(r.outdatedCount) && r.outdatedCount <= r.checkedCount &&
        r.conclusion === (r.outdatedCount ? "outdated" : "up-to-date") &&
        text(r.evidenceSha256) && /^[a-f0-9]{64}$/.test(r.evidenceSha256));
    }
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
  if (value.autoloopReportObservation !== undefined) reportObservation(value.autoloopReportObservation);
  if (value.protectedPathChange !== undefined) {
    const change = value.protectedPathChange;
    check(
      record(change) && text(change.changeId) && /^[a-f0-9]{64}$/.test(change.changeId),
    );
    // Frozen task snapshots predate the limits for newly proposed rules.
    check(Array.isArray(change.previousPaths) && change.previousPaths.every(nonempty));
    check(
      Array.isArray(change.protectedPaths) &&
        change.protectedPaths.length <= 1000 &&
        change.protectedPaths.every((path) => nonempty(path) && path.length <= 500),
    );
  }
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

import { isJenkinsArtifactName, isJenkinsJobName, jenkinsWorkspace, validEvidenceFields } from "./jenkins-workspace.mjs";
export { isJenkinsArtifactName, isJenkinsJobName, jenkinsWorkspace };

const jenkinsStates = ["ready", "partial", "no-data", "unconfigured", "forbidden", "upstream-error"];
const jenkinsResourceStates = [...jenkinsStates, "not-collected"];
const positiveInteger = (value) => integer(value) && value > 0;
const nullableInteger = (value) => value === null || integer(value);

const deliverySha = (v) => text(v) && /^[a-f0-9]{40}$/i.test(v);
const deliveryDigest = (v) => text(v) && /^[a-f0-9]{64}$/.test(v);
const exactKeys = (v, keys) => record(v) && Object.keys(v).length === keys.length &&
  keys.every((key) => Object.hasOwn(v, key));
function validDeliveryPolicyBinding(binding) {
  const origin = binding?.policyOrigin;
  if (!exactKeys(origin, ["status", "recordRef", "frozenRevision", "reasonCode"])) return false;
  if (origin.status === "confirmed") return deliveryDigest(binding.policyHash) &&
    nonempty(origin.recordRef) && origin.recordRef.length <= 160 && positiveInteger(origin.frozenRevision) &&
    origin.reasonCode === null;
  return origin.status === "unverified" && origin.recordRef === null && origin.frozenRevision === null &&
    binding.policyHash === null && ["policy-origin-missing", "policy-origin-unresolved"].includes(origin.reasonCode);
}
export const isDeliveryBuildRef = (v) => exactKeys(v, ["sourceFingerprint", "jobName", "buildNumber"]) &&
  deliveryDigest(v.sourceFingerprint) && isJenkinsJobName(v.jobName) && positiveInteger(v.buildNumber);
export const isDeliveryName = (v) => nonempty(v) && v.length <= 128 && v === v.trim() && !/[\p{Cc}\p{Cs}]/u.test(v);
export const isDeliveryRevision = (v) =>
  (exactKeys(v, ["gitRevision"]) && deliverySha(v.gitRevision)) ||
  (exactKeys(v, ["chartVersion", "chartSha256"]) && deliveryDigest(v.chartSha256) &&
    text(v.chartVersion) && v.chartVersion.length <= 100 &&
    /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(v.chartVersion));

function delivery(value) {
  check(value.mode === "live" && value.view === "delivery" && value.storage?.status === "read-only" &&
    value.auth?.required === true && text(value.auth.actor) && nonempty(value.csrfToken) &&
    integer(value.revision) && date(value.generatedAt) && record(value.project) &&
    ["id", "repo", "defaultBranch"].every((key) => nonempty(value.project[key])) &&
    Array.isArray(value.tasks) && value.tasks.length <= 10000);
  const scope = JSON.stringify([value.project.id, value.project.repo]);
  let normalizedRows;
  for (const [i, row] of value.tasks.entries()) {
    task(row);
    const ev = row.deliveryEvidence;
    const payload = row.task.payload;
    const binding = row.deliveryBinding;
    // The preceding wire format has exactly these two keys. A present but
    // invalid origin is a current-format error, not a legacy downgrade.
    const previous = exactKeys(binding, ["projectScope", "policyHash"]) &&
      (binding.policyHash === null || deliveryDigest(binding.policyHash));
    check(binding?.projectScope === scope && (previous || validDeliveryPolicyBinding(binding)) && nonempty(payload?.repo) &&
      payload.repo.length <= 200 && payload.repo.trim().length > 0 &&
      (payload.context?.source === undefined || payload.context.source?.repo === payload.repo) &&
      exactKeys(ev, ["mode", "artifacts", "environments", "reasons"]) && ev.mode === "fixture" &&
      [ev.artifacts, ev.environments, ev.reasons].every((a) => Array.isArray(a) && a.length <= 64) &&
      ev.reasons.every((s) => text(s) && /^[a-z-]{1,48}$/.test(s)));
    for (const a of ev.artifacts)
      check(exactKeys(a, ["ref", "productSha", "treeSha", "packagerSha", "runtimeSha256", "checkedAt"]) &&
        isDeliveryBuildRef(a.ref) && [a.productSha, a.treeSha, a.packagerSha].every(deliverySha) &&
        deliveryDigest(row.deliveryBinding.policyHash) && a.productSha === row.result?.changes?.commit &&
        a.treeSha === row.proposal?.candidate?.treeSha && deliveryDigest(a.runtimeSha256) &&
        a.checkedAt === value.generatedAt);
    for (const env of ev.environments) {
      const { target, runtime } = env;
      check(exactKeys(env, ["environment", "application", "target", "runtime"]) &&
        isDeliveryName(env.environment) && isDeliveryName(env.application) &&
        exactKeys(target, ["state", "ref", "revision", "selectedAt"]) && target.state === "selected" &&
        isDeliveryBuildRef(target.ref) && isDeliveryRevision(target.revision) && date(target.selectedAt) &&
        Date.parse(target.selectedAt) <= Date.parse(value.generatedAt));
      const artifacts = ev.artifacts.filter((a) => Object.keys(target.ref).every((k) => a.ref[k] === target.ref[k]));
      check(artifacts.length === 1);
      check((exactKeys(runtime, ["state"]) && runtime.state === "unverified") ||
        (exactKeys(runtime, ["state", "revision", "runtimeSha256", "observedAt"]) &&
          runtime.state === "verified" && isDeliveryRevision(runtime.revision) &&
          Object.keys(target.revision).every((k) => runtime.revision[k] === target.revision[k]) &&
          runtime.runtimeSha256 === artifacts[0].runtimeSha256 && date(runtime.observedAt) &&
          Date.parse(runtime.observedAt) >= Date.parse(target.selectedAt) &&
          Date.parse(runtime.observedAt) <= Date.parse(value.generatedAt)));
    }
    // Check all original fields and receipt relationships before projecting
    // the old row. Preserve independent task facts and the original CI receipt.
    if (previous) {
      normalizedRows ??= value.tasks.slice();
      normalizedRows[i] = { ...row,
        deliveryBinding: { projectScope: binding.projectScope, policyHash: null,
          policyOrigin: { status: "unverified", recordRef: null, frozenRevision: null,
            reasonCode: "policy-origin-missing" } },
        deliveryEvidence: { ...ev, artifacts: [], environments: [],
          reasons: ev.reasons.length ? ev.reasons : ["candidate-unbound"] },
      };
    }
  }
  return normalizedRows ? { ...value, tasks: normalizedRows } : value;
}

import { githubWorkspace } from "./github-workspace.mjs";
export { githubWorkspace };

export const isGithubWorkspaceRepo = (value) =>
  text(value) &&
  /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/.test(value) &&
  ![".", ".."].includes(value.split("/")[1]);

const githubHead = (sha) => text(sha) && /^[a-f0-9]{40}$/i.test(sha);
const boundedText = (value, limit) => text(value) && value.length <= limit;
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

export function validateExisting(action, value) {
  check(Object.hasOwn(existingOperations, action) && record(value));
  switch (existingOperations[action].response) {
    case "delivery":
      return delivery(value);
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
