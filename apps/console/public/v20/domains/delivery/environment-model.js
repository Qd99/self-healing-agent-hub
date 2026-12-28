// Application history and Jenkins build inputs are observations with different
// identities. Neither supplies an immutable artifact or an activation receipt.
const fullSha = (value) => typeof value === "string" && /^[a-f0-9]{40}$/i.test(value);
export const deliveryFreshnessMs = 5 * 60_000;

export function scopedObservation(project, workspace) {
  const app = workspace.observation;
  return workspace.state === "ready" && app && project?.id && project.repo &&
    app.projectId === project.id && app.repo === project.repo &&
    workspace.environments?.includes(workspace.environment) && app.environment === workspace.environment ? app : null;
}

export function reconciliationFreshness(snapshot, app, asOfMs) {
  const read = Date.parse(app?.observedAt), reconciled = Date.parse(app?.reconciledAt);
  if (!Number.isFinite(read) || !Number.isFinite(reconciled) || reconciled > read) return "unknown";
  const asOf = Math.max(read, Date.parse(snapshot.generatedAt) || read, Number.isFinite(asOfMs) ? asOfMs : read);
  return asOf - reconciled > deliveryFreshnessMs ? "stale" : "fresh";
}

export function revisionEvidence(snapshot, row, app, freshness) {
  const unknown = { state: "unknown", label: "未核验" };
  if (!app || !row || row.target.repo !== snapshot.project.repo ||
      !fullSha(row.target.headCommitSha) || !fullSha(app.revision)) return unknown;
  if (app.comparisonVerified !== true) return { state: "unknown", label: "比较来源未核验" };
  if (app.matchesProjectRepo !== true) return { state: "unknown", label: "缺少版本映射" };
  if (app.revision !== row.target.headCommitSha) return { state: "other", label: "其他版本" };
  if (freshness === "unknown") return { state: "unknown", label: "对账时间未核验" };
  if (freshness === "stale") return { state: "stale", label: "对账已过期" };
  return { state: "matched", label: app.sync === "Synced" && app.health === "Healthy" ?
    "采样时同步且健康" : "修订一致" };
}

export function draftTargets(app) {
  if (!fullSha(app?.revision) || !Array.isArray(app.history)) return [];
  const read = Date.parse(app.observedAt);
  const history = app.history.filter((item) => Number.isSafeInteger(item?.id) && item.id >= 0 &&
    fullSha(item.revision) && Date.parse(item.deployedAt) <= read);
  const latest = history.reduce((chosen, item) =>
    !chosen || Date.parse(item.deployedAt) > Date.parse(chosen.deployedAt) ? item : chosen, null);
  if (latest?.revision !== app.revision) return [];
  return history.filter((item) => item.revision !== app.revision && item.id < latest.id &&
    Date.parse(item.deployedAt) < Date.parse(latest.deployedAt)).sort((a, b) => b.id - a.id);
}

export function buildEvidence(snapshot, row, jenkins = {}) {
  const { build, stage, parameters, log, artifacts } = jenkins;
  const source = snapshot.integrations?.jenkins;
  const validPart = (part, name) => source?.configured && source.sourceFingerprint &&
    jenkins.jobName === source.jobName && jenkins.sourceFingerprint === source.sourceFingerprint &&
    build && part?.part === name &&
    part.projectId === snapshot.project?.id && part.sourceFingerprint === source.sourceFingerprint &&
    part.buildNumber === build.number && part.timestampMs === build.timestampMs;
  const metadata = validPart(parameters, "parameters") && parameters.state === "ready" &&
    parameters.metadata?.jobName === jenkins.jobName ? parameters.metadata : null;
  const head = row?.target.headCommitSha, revision = metadata?.commitSha;
  const comparable = metadata && row?.target.repo === snapshot.project?.repo && fullSha(head) && fullSha(revision);
  const input = metadata && parameters.data?.items?.find((item) => item.name === "BUNDLE_SHA")?.value;
  return {
    revision,
    artifacts: validPart(artifacts, "artifacts") &&
      ["ready", "partial", "no-data"].includes(artifacts.state) ? artifacts : null,
    matchesCandidate: Boolean(comparable && revision === head),
    relation: comparable ? (revision === head ? "本候选构建" : "其他版本构建") : "构建修订未核验",
    bundleInput: typeof input === "string" && /^[a-f0-9]{64}$/i.test(input) ? input : null,
    log: validPart(log, "logs") && stage && log.stageId === stage.id &&
      build.stages?.some((item) => item.id === stage.id) && ["ready", "partial"].includes(log.state) ? log : null,
  };
}

function supersedingDeployment(app, activated) {
  if (app.deploymentPending === true) return "部署操作进行中";
  if (Date.parse(app.instanceCreatedAt) > activated) return "激活回执已过期";
  // History is optional. Use only observed, project-bound deployments to
  // disqualify receipts from an earlier deployment, even of the same SHA.
  let latest;
  for (const item of app.history || []) {
    if (!Number.isSafeInteger(item?.id) || !fullSha(item.revision) || !Number.isFinite(Date.parse(item.deployedAt))) continue;
    if (Date.parse(item.deployedAt) > activated) return "激活回执已过期";
    if (!latest || item.id > latest.id) latest = item;
  }
  return latest && latest.revision !== app.revision ? "部署修订不匹配" : null;
}

export function releaseEvidence(row, app, jenkins, buildProof, revision, freshness) {
  const receipts = app?.receipts;
  const source = { unconfigured: "回执源未配置", missing: "缺少回执", invalid: "回执无效" }[receipts?.state];
  const output = { artifactLabel: source || "缺少制品回执", activationLabel: source || "缺少激活回执" };
  if (receipts?.state !== "ready") return output;
  const { artifact, activation } = receipts;
  if (activation) output.activationLabel = "激活未核验";
  if (!artifact) return output;
  const { target } = row || {};
  const { build, sourceFingerprint } = jenkins;
  const sameBuild = (receipt) => receipt.sourceFingerprint === sourceFingerprint &&
    receipt.buildNumber === build?.number && receipt.timestampMs === build?.timestampMs;
  const produced = Date.parse(artifact.producedAt);
  const valid = buildProof.matchesCandidate && build.building === false && build.result === "SUCCESS" &&
    typeof sourceFingerprint === "string" && /^[a-f0-9]{64}$/.test(sourceFingerprint) &&
    Number.isSafeInteger(build.number) && build.number > 0 && Number.isSafeInteger(build.timestampMs) &&
    target.repo === artifact.repo && Number.isSafeInteger(target.prNumber) && target.prNumber > 0 &&
    target.prNumber === artifact.prNumber && ["headCommitSha", "baseCommitSha", "expectedTreeSha"]
      .every((key) => fullSha(target[key]) && target[key] === artifact[key]) &&
    sameBuild(artifact) && /^sha256:[a-f0-9]{64}$/.test(artifact.digest) &&
    produced >= build.timestampMs && produced <= Date.parse(app.observedAt);
  if (!valid) return { ...output, artifactLabel: "制品回执未匹配" };
  Object.assign(output, { artifact, artifactLabel: "制品已核验" });
  if (!activation) return output;
  const activated = Date.parse(activation.activatedAt);
  // A trusted environment-bound release can map the candidate to a different
  // GitOps repository revision. The revision string alone cannot do this.
  const gitOps = app.matchesProjectRepo === false && fullSha(app.revision);
  const active = app.comparisonVerified === true && (revision.state === "matched" || gitOps) && freshness === "fresh" &&
    app.sync === "Synced" && app.health === "Healthy" &&
    activation.result === "activated" && activation.repo === target.repo &&
    activation.headCommitSha === artifact.headCommitSha && activation.revision === app.revision &&
    activation.digest === artifact.digest && sameBuild(activation) &&
    produced <= activated && activated <= Date.parse(app.reconciledAt);
  if (!active) return output;
  const reason = supersedingDeployment(app, activated);
  return reason ? { ...output, activationLabel: reason } :
    { ...output, activation, mapped: gitOps, activationLabel: gitOps ? "发布回执映射且已激活" : "已激活" };
}
