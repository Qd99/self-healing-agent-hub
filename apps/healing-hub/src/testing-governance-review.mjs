/**
 * Internal, offline P1a review model. Both trusted arguments come from the
 * local fixture application, never from HTTP, issue text, or a display DTO.
 * A reviewed design is not an execution intent, test outcome or cleanup receipt.
 */
import { digest } from "./advanced-model.mjs";
import { canonicalWorkbenchPayload, testingGovernanceRecordsForProject } from "./workbench-records.mjs";

const kind = "fixture-case-review-v1";
const fixtureId = "copy-config-level-v1";
// Closed pilot catalog: fingerprints of the entire P0 createCase semantics
// (required, preconditions, ordered steps, expected, evidenceType). A relation
// name or short caseVersion cannot authorize a new assertion mapping.
const compatibleCopySemantics = new Set([
  "438044da696f97d9f075f198430ddf65425b19a05d279ffa20d756460ac73c37", // 副本继承原件，改副本不改原件。
  "98114a64279b42d78576c0e1b951801ce87c730c779659eb7eb3e0b55d25d5c7", // 副本继承原件，修改副本后原件保持原来的 low。
]);

// Versioned local pilot assignments, not production roles. A session label is never a principal.
const localReviewers = { design:"local:design-reviewer", implementation:"local:implementation-reviewer" };
const checks = [
  ["copy-inherits-level", "copy.level.afterCopy", "eq", "low"],
  ["copy-edited-level", "copy.level.afterEdit", "eq", "high"],
  ["original-stays-low", "original.level.afterEdit", "eq", "low"],
];
const nonempty = x => typeof x === "string" && !!x.trim();
const sha = x => typeof x === "string" && /^[a-f0-9]{40}$/.test(x) && !/^0+$/.test(x);
const full = x => typeof x === "string" && /^[a-f0-9]{64}$/.test(x);
const principal = x => typeof x === "string" && /^local:[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(x);
const instant = x => typeof x === "string" && Number.isFinite(Date.parse(x)) && new Date(x).toISOString() === x;
const verdicts = new Set(["pass","changes-required","blocked"]);
const missing = (...gaps) => immutable({ state:"needs-input", gaps });

// Freeze only newly constructed output; no source record/review history is modified.
function immutable(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) immutable(child);
    Object.freeze(value);
  }
  return value;
}

function fromOriginal(source) {
  if (!source || !nonempty(source.title) || source.title.length > 1024 ||
      typeof source.body !== "string" || Buffer.byteLength(source.body) > 65536 ||
      !["open","closed"].includes(source.state)) return null;
  // Same tuple and byte semantics as workbench-connectors.issueContent, BEFORE clean/truncate.
  return digest([source.title,source.body,source.state]);
}

function copyMapping(c, requirement) {
  const { required, preconditions, steps, expected, evidenceType } = c;
  const semantic = digest({required,preconditions,steps,expected,evidenceType});
  const caseId = "case:" + digest([requirement.projectId,requirement.repo,requirement.requirementRef,"copy"]);
  if (c.caseId !== caseId || required !== true || c.semanticDigest !== semantic ||
      c.caseVersion !== Number.parseInt(semantic.slice(0,12),16)+1 ||
      ![preconditions,steps,expected].every(xs => Array.isArray(xs) && xs.length && xs.every(nonempty)) ||
      !nonempty(evidenceType) || c.knowledgeRef?.key !== "copy" ||
      !Number.isSafeInteger(c.knowledgeRef.version) || c.knowledgeRef.version < 1 || !full(c.knowledgeRef.contentDigest)) return null;
  return {caseId,caseVersion:c.caseVersion,semanticDigest:semantic,fixtureId,
    knowledgeRef:{key:"copy",version:c.knowledgeRef.version,contentDigest:c.knowledgeRef.contentDigest},
    assertions:checks.map(([id,operand,operator,expected]) => ({id,operand,operator,expected}))};
}

function independent(stage, id, p) {
  return principal(id) && id !== p.authorId && id === p.reviewers[stage] &&
    (stage === "design" || id !== p.designReview?.principalId);
}

function applies(receipt, p) {
  if (!receipt || receipt.kind !== kind || !["design","implementation"].includes(receipt.stage) ||
      !verdicts.has(receipt.verdict) || !instant(receipt.at) || receipt.planDigest !== p.designDigest ||
      !independent(receipt.stage,receipt.principalId,p)) return false;
  if (receipt.stage === "design") return true;
  return p.designReview?.verdict === "pass" && p.implementation &&
    receipt.designReviewRef === digest(p.designReview) && receipt.at >= p.designReview.at &&
    receipt.sha === p.implementation.sha && receipt.tree === p.implementation.tree &&
    receipt.assertionDigest === p.assertionDigest;
}

// Select the last applicable decision in the supplied append-order history.
// A later negative design decision also clears any dependent implementation approval.
function reviewProjection(plan, history) {
  for (const receipt of history) {
    if (!applies(receipt,plan)) continue;
    const {stage,verdict,at,principalId,planDigest} = receipt;
    const copy = {kind,stage,verdict,at,principalId,planDigest};
    if (stage === "design") {
      if (plan.designReview && (at < plan.designReview.at || digest(copy) === digest(plan.designReview))) continue;
      plan.designReview = copy;
      plan.implementationReview = null;
    } else {
      if (plan.implementationReview && at < plan.implementationReview.at) continue;
      plan.implementationReview = {...copy,designReviewRef:receipt.designReviewRef,
        sha:receipt.sha,tree:receipt.tree,assertionDigest:receipt.assertionDigest};
    }
  }
  return plan.designReview?.verdict !== "pass" ? "needs-design-review" :
    plan.implementationReview?.verdict !== "pass" ? "needs-implementation-review" : "reviewed";
}

export function freezePlan(selection, trusted) {
  const {project,batchId,revision} = selection ?? {};
  if (!nonempty(project?.id) || !nonempty(project?.repo) || !/^batch:[a-f0-9]{64}$/.test(batchId ?? "") ||
      !Number.isSafeInteger(revision) || revision < 1 || revision > 1000 || !Array.isArray(trusted?.records))
    return missing("缺少精确的项目、批次或修订。");
  const matches = testingGovernanceRecordsForProject(trusted.records,project)
    .filter(r => r.key === batchId && r.version === revision);
  if (matches.length !== 1) return missing("没有唯一匹配的批次修订。");

  const row = matches[0];
  // Reuse the persisted envelope's validator and canonical ordering. P0's own
  // digests are preserved; they must not be recomputed in storage field order.
  let normalized;
  try {
    normalized = canonicalWorkbenchPayload(row.kind,row.payload);
  } catch (error) {
    if (error.code !== "INVALID_WORKBENCH_RECORD") throw error;
    return missing("保存的批次载荷缺少必要证据。");
  }
  if (normalized.digest !== row.digest) return missing("保存的批次载荷与摘要不一致。");
  const {ledger,draft} = normalized.payload, req = draft.requirement;
  const gaps = [];
  if (req.projectId !== project.id || req.repo !== project.repo ||
      batchId !== "batch:" + digest([req.projectId,req.repo,req.requirementRef]))
    gaps.push("需求与选定批次不一致。");
  if (fromOriginal(trusted.original) !== req.contractHash) gaps.push("缺少与冻结需求匹配的完整原文。");
  if (ledger.readiness !== "ready" || ledger.gaps.some(g => g.required) || draft.gaps.length)
    gaps.push("来源台账或用例草稿仍有必需资料缺口。");
  if (!principal(trusted.authorId)) gaps.push("没有稳定的本地设计作者。");
  const requiredCases = [];
  for (const c of draft.cases) {
    if (c.required === false) continue;
    if (c.relationKey !== "copy") { gaps.push("未映射的必测关系：" + c.relationKey); continue; }
    const mapped = copyMapping(c,req);
    if (!mapped) gaps.push("复制用例的身份、知识或语义摘要不一致。");
    else if (!compatibleCopySemantics.has(mapped.semanticDigest))
      gaps.push("该复制用例的完整语义未登记匹配的固定夹具：" + mapped.caseId);
    else requiredCases.push(mapped);
  }
  if (!requiredCases.length) gaps.push("没有已映射的必测用例。");
  if (new Set(requiredCases.map(c => c.caseId)).size !== requiredCases.length) gaps.push("必测用例身份重复。");
  const history = trusted.reviews ?? [];
  if (!Array.isArray(history) || history.length > 1000) gaps.push("本地评审历史无效。");
  if (gaps.length) {
    // Keep the required set traceable even when this fixture cannot cover it.
    // Do not attach runnable assertions to an incomplete plan.
    const refs = draft.cases.filter(c => c.required !== false).map(c => ({
      caseId:c.caseId, caseVersion:c.caseVersion, semanticDigest:c.semanticDigest, relationKey:c.relationKey,
    }));
    return immutable({state:"needs-input", binding:{batchId,revision}, requiredCases:refs, gaps});
  }

  const authorId = trusted.authorId;
  const assigned = Object.hasOwn(trusted,"reviewers") ? trusted.reviewers : localReviewers;
  const reviewers = {design:principal(assigned?.design) ? assigned.design : null,
    implementation:principal(assigned?.implementation) ? assigned.implementation : null};
  const binding = {projectId:project.id,repo:project.repo,batchId,revision,recordDigest:row.digest,
    requirementRef:req.requirementRef,requirementRevision:req.revision,contractHash:req.contractHash,
    baselineSha:req.baselineSha,treeSha:req.treeSha,sourceDigest:ledger.sourceDigest,ledgerDigest:ledger.ledgerDigest,
    knowledgeDigest:draft.knowledgeDigest,planDigest:draft.planDigest,
    trace:ledger.steps.map(s => ({step:s.step,digest:digest(s)}))};
  const assertionDigest = digest(requiredCases.map(c => [c.caseId,c.caseVersion,c.semanticDigest,c.fixtureId,c.assertions]));
  const designDigest = digest(["fixture-case-design-v1",binding,requiredCases,assertionDigest,authorId]);
  const impl = trusted.implementation;
  const implementation = sha(impl?.sha) && sha(impl?.tree) ? {sha:impl.sha,tree:impl.tree} : null;
  const plan = {binding,requiredCases,assertionDigest,designDigest,authorId,reviewers,implementation,
    designReview:null,implementationReview:null,gaps:[]};
  plan.state = reviewProjection(plan,history);
  return immutable(plan);
}

export function recordCaseReview(plan, decision, trusted) {
  const {stage,verdict,planDigest} = decision ?? {}, {principalId,at} = trusted ?? {};
  if (!plan || plan.state === "needs-input" || !["design","implementation"].includes(stage) ||
      !verdicts.has(verdict) || !instant(at) || !full(plan.designDigest) ||
      planDigest !== plan.designDigest || !independent(stage,principalId,plan)) return null;
  const receipt = {kind,stage,verdict,at,principalId,planDigest};
  if (stage === "implementation") {
    if (plan.designReview?.verdict !== "pass" || !plan.implementation || at < plan.designReview.at ||
        decision.sha !== plan.implementation.sha || decision.tree !== plan.implementation.tree ||
        decision.assertionDigest !== plan.assertionDigest) return null;
    Object.assign(receipt,{designReviewRef:digest(plan.designReview),sha:decision.sha,tree:decision.tree,assertionDigest:plan.assertionDigest});
  }
  return immutable(receipt);
}
