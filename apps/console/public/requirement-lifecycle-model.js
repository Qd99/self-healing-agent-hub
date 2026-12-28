import { workbenchScope } from "./workbench-model.js";

export function boundActivity(item, project) {
  const a = item?.activity;
  return a &&
    project?.id &&
    project.repo &&
    a.projectId === project.id &&
    a.repo === project.repo &&
    a.issueNumber === item.number &&
    Array.isArray(a.threads)
    ? a
    : null;
}

export function decisionOf(item, project) {
  const record = item.requirementDecision,
    p = record?.payload;
  return record?.kind === "requirement-decision" &&
    record.project === JSON.stringify([project?.id, project?.repo]) &&
    p?.issueNumber === item.number &&
    p.contractHash === item.contractHash &&
    p.baselineSha === item.baselineSha &&
    ["reject", "return", "submit", "resubmit"].includes(p.decision)
    ? record
    : null;
}

export function decisionBinding(s, w) {
  const item = w?.detail?.item,
    project = s.snapshot?.project;
  if (
    !item ||
    !project ||
    s.mode !== "live" ||
    s.authRequired ||
    s.authPending ||
    s.stale ||
    s.error ||
    s.loading ||
    s.refreshing ||
    s.pendingAction ||
    !s.snapshot.csrfToken || !s.snapshot.auth?.actor ||
    !s.snapshot.capabilities?.approve ||
    s.snapshot.storage?.status === "read-only" ||
    w.scope !== workbenchScope(s) ||
    w.tab !== "github-issues" ||
    w.loading ||
    w.error ||
    w.githubReadError ||
    !w.data?.items?.some((row) => row.number === item.number) ||
    item.number !== Number(w.selected) ||
    w.detail.source !== "github" ||
    w.detail.sync?.sourceInstanceId !== "github:" + project.repo ||
    item.kind !== "issue" ||
    item.state !== "open" ||
    item.bodyRedacted !== false ||
    item.bodyTruncated !== false ||
    !/^[a-f0-9]{64}$/.test(item.contractHash) ||
    !/^[a-f0-9]{40}$/.test(item.baselineSha) ||
    !Object.hasOwn(item, "requirementDecision") ||
    (item.requirementDecision !== null && (!decisionOf(item, project) || item.requirementDecision.actor !== s.snapshot.auth.actor))
  )
    return null;
  return {
    projectId: project.id,
    repo: project.repo,
    issueNumber: item.number,
    contractHash: item.contractHash,
    baselineSha: item.baselineSha,
    expectedVersion: item.requirementDecision?.version ?? 0,
  };
}
