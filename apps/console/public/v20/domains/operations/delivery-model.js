const nonempty = (value) => typeof value === "string" && value.trim().length > 0;
const positiveInteger = (value) => Number.isSafeInteger(value) && value > 0;
const gitSha = (value) => typeof value === "string" && /^[a-f0-9]{40}$/i.test(value);
const digest = (value) => typeof value === "string" && /^[a-f0-9]{64}$/i.test(value);

export function projectScope(project) {
  return nonempty(project?.id) && nonempty(project?.repo)
    ? JSON.stringify([project.id, project.repo])
    : null;
}

// Mirror the Hub's verificationTarget using independent task facts only.
function currentTarget(entry) {
  const { proposal, result } = entry;
  return {
    repo: entry.task.payload?.repo,
    prNumber: result?.changes?.pr,
    headCommitSha: result?.changes?.commit,
    baseCommitSha: proposal?.candidate?.baseCommitSha,
    expectedTreeSha: proposal?.candidate?.treeSha,
    proposalId: proposal?.id,
    proposalHash: proposal?.contentHash,
    policyHash: entry.deliveryBinding.policyHash,
  };
}

export const targetFields = [
  ["repo", "仓库", nonempty],
  ["prNumber", "PR", positiveInteger],
  ["headCommitSha", "Head SHA", gitSha],
  ["baseCommitSha", "Base SHA", gitSha],
  ["expectedTreeSha", "Tree SHA", gitSha],
  ["proposalId", "候选 ID", nonempty],
  ["proposalHash", "候选内容哈希", digest],
  ["policyHash", "冻结策略哈希", digest],
];

function deliveryActivity(entry, scope) {
  if (!scope || entry.deliveryBinding?.projectScope !== scope) return null;
  const { proposal, result, verification } = entry;
  const changes = result?.changes;
  const files = Array.isArray(changes?.files) ? changes.files.filter(nonempty) : [];
  const issue = positiveInteger(changes?.issue) ? changes.issue : null;
  const hasProposal = nonempty(proposal?.id) && (
    proposal.kind === "code-change" ||
    (proposal.kind === "action" && digest(proposal.contentHash)) ||
    (proposal.kind == null && (proposal.candidate || entry.diff?.length))
  );
  return (
    hasProposal ||
    files.length ||
    issue !== null ||
    positiveInteger(changes?.pr) ||
    nonempty(changes?.commit) ||
    nonempty(verification?.status) ||
    nonempty(verification?.provider)
  ) ? { files, issue } : null;
}

function plausibleTime(checkedAt, entry, generatedAt) {
  // Compare instants on the Hub timeline, independently of the browser clock.
  if (typeof checkedAt !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(checkedAt))
    return false;
  const time = Date.parse(checkedAt);
  if (!Number.isFinite(time)) return false;
  // Date.parse rolls a date such as February 30 into the following month.
  const day = checkedAt.slice(0, 10);
  if (new Date(day).toISOString().slice(0, 10) !== day) return false;
  const priorEvents = [
    entry.task.metadata?.createdAt,
    entry.proposal?.submittedAt,
    entry.result?.timings?.completedAt,
  ];
  return time <= Date.parse(generatedAt) && !priorEvents.some((at) => Date.parse(at) > time);
}

function verificationState(entry, target, generatedAt) {
  const receipt = entry.verification;
  if (!receipt) return { state: "unknown", reason: "缺少 CI 核验回执" };
  if (receipt.provider !== "github" || receipt.schemaVersion !== 1)
    return { state: "unknown", reason: "核验来源或版本未确认" };
  if (["error", "stale", "mismatch"].includes(receipt.status))
    return { state: receipt.status };
  if (!plausibleTime(receipt.checkedAt, entry, generatedAt))
    return { state: "unknown", reason: "核验时间缺失、无效或超出任务与快照的时间范围" };
  if (!receipt.target) return { state: "unknown", reason: "缺少回执目标" };
  if (entry.proposal?.version !== 2 || entry.proposal.candidate?.version !== 2)
    return { state: "unknown", reason: "缺少可供 GitHub 核验的 V2 候选" };
  if (entry.deliveryBinding?.policyOrigin?.status !== "confirmed")
    return { state: "unknown", reason: "当前候选的策略冻结来源未核验" };
  for (const [key, label, valid] of targetFields) {
    if (!valid(target[key]) || !valid(receipt.target[key]))
      return { state: "unknown", reason: label + " 缺失或格式无效" };
    if (target[key] !== receipt.target[key])
      return { state: "stale", reason: label + " 与当前任务不匹配" };
  }
  const checks = receipt.checks;
  if (checks?.pullRequest === "pass" && checks.commit === "pass" && checks.files === "pass") {
    const state = receipt.status;
    if (
      (state === "passed" && checks.ci === "pass") ||
      (state === "failed" && checks.ci === "fail") ||
      (state === "pending" && checks.ci === "pending")
    ) return { state };
  }
  return { state: "unknown", reason: "回执状态与四项检查未能共同确认 CI 结果" };
}

export function retainDeliveryExpansion(snapshot, expanded) {
  const scope = projectScope(snapshot.project);
  return new Set((snapshot.tasks ?? [])
    .filter((entry) => deliveryActivity(entry, scope) && expanded.has(entry.task.id))
    .map((entry) => entry.task.id));
}

export function deliveryList(snapshot, { deliveryQuery = "", deliveryStatus = "all" } = {}) {
  const scope = projectScope(snapshot.project);
  const rawQuery = deliveryQuery.trim().toLowerCase();
  const explicitText = rawQuery.startsWith("text:");
  const query = explicitText ? rawQuery.slice(5).trim() : rawQuery;
  const prMatch = !explicitText && /^#?([1-9]\d*)$/.exec(query);
  const queryPr = prMatch ? Number(prMatch[1]) : null;
  const rows = [];
  let total = 0;
  for (const entry of snapshot.tasks ?? []) {
    const activity = deliveryActivity(entry, scope);
    if (!activity) continue;
    total++;
    const target = currentTarget(entry);
    const ci = verificationState(entry, target, snapshot.generatedAt);
    if (deliveryStatus !== "all" && deliveryStatus !== ci.state) continue;
    if (positiveInteger(queryPr)) {
      if (target.prNumber !== queryPr) continue;
    } else if (query) {
      const fields = [
        entry.title, entry.task.id, target.repo,
        positiveInteger(target.prNumber) ? "#" + target.prNumber : "",
        target.headCommitSha, target.baseCommitSha, target.expectedTreeSha, target.proposalHash,
      ];
      if (!fields.some((value) => nonempty(value) && value.toLowerCase().includes(query))) continue;
    }
    rows.push({ entry, target, ci, activity });
  }
  return { total, rows };
}
