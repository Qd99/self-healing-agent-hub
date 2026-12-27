export const githubWorkspace = Object.freeze({
  pageSize: 20,
  maxPage: 100,
  issueListReadTimeoutMs: 18_000,
  scope: "single-page",
  reviews: Object.freeze([
    "APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED", "PENDING", "unknown",
  ]),
  files: Object.freeze([
    "added", "removed", "modified", "renamed", "copied", "changed", "unchanged", "unknown",
  ]),
  checkStatuses: Object.freeze([
    "queued", "in_progress", "completed", "waiting", "requested", "pending", "unknown",
  ]),
  checkConclusions: Object.freeze([
    "success", "failure", "neutral", "cancelled", "skipped", "timed_out", "action_required", "stale", "startup_failure",
  ]),
});
