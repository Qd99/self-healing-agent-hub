import { record, text, nonempty, integer, one, check, date } from "./response-primitives.mjs";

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

export { snapshot };
