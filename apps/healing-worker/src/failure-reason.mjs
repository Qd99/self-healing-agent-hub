import { BUDGET_FAILURES } from "./context-budget.mjs";

const FAILURE_REASONS = new Map([
  ...["Protected file path", "Protected credential file path"].map(
    (message) => [
      message,
      [
        "PROTECTED_PATH",
        "Worker stopped because a protected path was requested.",
      ],
    ],
  ),
  ...BUDGET_FAILURES,
  [
    "REPAIR_SCOPE_DENIED",
    [
      "REPAIR_SCOPE_DENIED",
      "Worker stopped because the repair exceeds the approved project scope.",
    ],
  ],
  [
    "Proposal rejected",
    [
      "PROPOSAL_REJECTED",
      "The Hub definitively rejected this saved proposal; work has stopped without regeneration.",
    ],
  ],
  [
    "Base branch moved",
    [
      "BASE_MOVED",
      "The target branch moved from the fixed source commit; import a new task.",
    ],
  ],
  [
    "Model supplied no changes",
    [
      "MODEL_NO_CANDIDATE",
      "The model returned no candidate changes. Review the reproduced failure and the configured source context.",
    ],
  ],
  [
    "Could not reproduce baseline failure",
    [
      "BASELINE_NOT_REPRODUCED",
      "Trusted checks could not reproduce the source failure; no repair was proposed.",
    ],
  ],
  [
    "Invalid Hub findings require manual triage",
    [
      "TRIAGE_INPUT_INVALID",
      "The Hub findings are invalid or inconsistent with the source. Manual triage is required.",
    ],
  ],
  [
    "Baseline evidence exceeds Hub limit",
    [
      "BASELINE_EVIDENCE_TOO_LARGE",
      "The complete baseline exceeds the Hub evidence limit. Review the required check names.",
    ],
  ],
  [
    "Baseline execution requires manual triage",
    [
      "TRIAGE_MANUAL_REQUIRED",
      "worker.baseline-execution-error.v1: Baseline check execution was abnormal. Manual triage is required. No model was called.",
    ],
  ],
  [
    "Docker check could not start",
    [
      "CHECK_RUNNER_UNAVAILABLE",
      "The Docker check runner could not start; prepare Docker and the pinned image.",
    ],
  ],
  [
    "Candidate required checks failed",
    ["CHECKS_FAILED", "The candidate failed required trusted checks."],
  ],
  [
    "Unregistered required check",
    [
      "CHECK_NOT_CONFIGURED",
      "A required check is missing from the trusted command registry.",
    ],
  ],
  ...[
    "Check modified workspace files or Git metadata",
    "Check changed candidate",
    "Check changed approved candidate",
  ].map((m) => [
    m,
    [
      "CHECK_MODIFIED_WORKSPACE",
      "A check modified workspace files or Git metadata; the candidate was rejected.",
    ],
  ]),
  ...[
    "Approved artifact unavailable",
    "Artifact identity mismatch",
    "Prepared candidate mismatch",
    "Missing, tampered or stale candidate artifact",
    "Candidate artifact content mismatch",
    "Invalid or stale candidate identity",
  ].map((m) => [
    m,
    [
      "CANDIDATE_INVALID",
      "The saved candidate is missing, damaged, or different from the approved proposal; publication was stopped.",
    ],
  ]),
  [
    "Publishing disabled",
    ["PUBLISH_DISABLED", "Publication is disabled in worker configuration."],
  ],
  [
    "Lease is no longer active",
    [
      "LEASE_STOPPED",
      "The lease expired or became uncertain; work was stopped before further publication.",
    ],
  ],
  [
    "Cancellation requested",
    [
      "TASK_CANCELLED",
      "The Hub requested cancellation; active work has stopped.",
    ],
  ],
  [
    "Unsupported claim",
    [
      "CLAIM_UNSUPPORTED",
      "The claimed task does not match the configured repository, branch, source, or action.",
    ],
  ],
]);

export function stopReason(error) {
  if (error?.code === "REPAIR_SCOPE_DENIED") return error.code;
  return FAILURE_REASONS.has(error?.message) ? error.message : "Worker stopped";
}

export function failureReason(error, known) {
  if (known.uncertain || (known.intent && !known.pr))
    return {
      code: "PUBLICATION_UNCERTAIN",
      message:
        "A publication request may have changed GitHub; manual reconciliation is required before retrying.",
      retriable: false,
    };
  if (error?.code === "CONTEXT_BUDGET_BLOCKED_UNCONFIRMED")
    return {
      code: error.code,
      message: "上下文压缩后仍超限，且预算记录未获确认。已停止模型请求。",
      retriable: false,
    };
  const [code, message] = FAILURE_REASONS.get(stopReason(error)) ?? [
    "WORKER_STOPPED",
    "Worker stopped; inspect protected local state and reconcile known publication facts before retrying.",
  ];
  return { code, message, retriable: false };
}
