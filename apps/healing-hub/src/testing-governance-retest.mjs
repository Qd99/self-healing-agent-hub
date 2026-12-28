/**
 * Compare two specified, previously recorded local fixture runs. This is a
 * read-only evidence projection, not a defect tracker, test runner or release gate.
 */
import { digest } from "./advanced-model.mjs";
import { freezePlan } from "./testing-governance-review.mjs";
import { evaluateCopyPilot } from "./testing-governance-pilot.mjs";
import { reconcileCopyRequest } from "./testing-governance-reconcile.mjs";

const fixture = "copy-config-level-v1";
const targets = ["copy-inherits-level","copy-edited-level","original-stays-low"];
const run = x => typeof x === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(x);
const request = x => typeof x === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(x);
const scopeMatches = (x,q) => x && x.projectId === q.project?.id && x.repo === q.project?.repo &&
  x.batchId === q.batchId && x.revision === q.revision;
const blank = (ref,reason) => ({requestId:ref?.requestId ?? null,runId:ref?.runId ?? null,
  reason,requestState:"unknown",businessVerdict:"unknown",cleanupVerdict:"unverified",complete:false,
  checks:[],evidenceDigests:{executions:[],cleanups:[]}});

function environment(q,ref,intent,rows) {
  if (!Array.isArray(rows) || rows.length > 1000) return null;
  const records = rows.filter(x => scopeMatches(x,q) && x.requestId === ref.requestId &&
    x.runId === ref.runId && x.intentDigest === intent);
  const first = records[0]?.semantics;
  if (!first || !records.every(({semantics:s}) => s && Object.keys(s).length === 3 &&
    s.fixtureId === fixture && s.model === "in-process-map" && Number.isSafeInteger(s.version) && s.version === 1 &&
    s.version === first.version)) return null;
  // Contract of this fixture model only: no assertion about host/runtime equality.
  return {fixtureId:fixture,model:"in-process-map",version:first.version};
}

function referenced(rows,id,digests) {
  const wanted = new Set(digests), found = new Map();
  for (const row of rows) {
    if (row?.runId !== id) continue;
    const hash = digest(row);
    if (wanted.has(hash)) found.set(hash,row);
  }
  // P1c adjudicates variants. Order only selects a representative of equivalent
  // serialized records; a conflicting request can never support a retest pass.
  return digests.map(h => found.get(h)).filter(Boolean);
}

function readSide(q,ref,input,snapshot,stamp,priorRead) {
  if (!request(ref?.requestId) || !run(ref?.runId)) return blank(ref,"缺少精确的请求与运行标识。");
  const selector = {project:q.project,batchId:q.batchId,revision:q.revision,requestId:ref.requestId};
  const reconciled = priorRead ?? reconcileCopyRequest(selector,input,snapshot);
  const a = reconciled.attempts.find(x => x.runId === ref.runId);
  if (!a || (stamp !== undefined && (stamp !== reconciled.intentDigest || !reconciled.intentDigests.includes(stamp))))
    return blank(ref,"缺少与指定请求及实现匹配的回执或独立签核。");
  const plan = freezePlan(selector,input), c = plan.requiredCases?.[0];
  if (plan.state !== "reviewed" || !c) return blank(ref,"没有该次实现的独立评审依据。");

  const es = referenced(snapshot.executions,ref.runId,a.evidenceDigests.executions);
  const cs = referenced(snapshot.cleanups,ref.runId,a.evidenceDigests.cleanups);
  const unique = reconciled.state !== "conflict" && a.state !== "conflict";
  const judged = unique && es.length ? evaluateCopyPilot(plan,es[0],cs[0]) : null;
  const defs = new Map(c.assertions.map(x => [x.id,x.operator]));
  const env = environment(q,ref,reconciled.intentDigest,input.fixtureEnvironments);
  return {requestId:ref.requestId,runId:ref.runId,intentDigest:reconciled.intentDigest,
    requestState:reconciled.state,scopeBinding:plan.binding,
    sha:plan.implementation.sha,tree:plan.implementation.tree,designDigest:plan.designDigest,
    assertionDigest:plan.assertionDigest,caseId:c.caseId,caseVersion:c.caseVersion,semanticDigest:c.semanticDigest,
    fixtureId:c.fixtureId,environment:env,businessVerdict:a.businessVerdict,cleanupVerdict:a.cleanupVerdict,
    complete:unique && judged?.state === "completed",checks:a.checks.map(x => ({...x,operator:defs.get(x.id)})),
    evidenceDigests:a.evidenceDigests,...(unique ? {} : {reason:"请求或运行的原始记录有冲突。"})};
}

function baselineFor(q,trusted,snapshot) {
  const ref = q.baseline, archive = trusted?.implementationHistory;
  if (!request(ref?.requestId) || !run(ref?.runId) || !Array.isArray(archive) || archive.length > 1000)
    return blank(ref,"缺少基线运行的受信历史上下文。");
  const contexts = archive.filter(x => scopeMatches(x,q) && x.requestId === ref.requestId);
  const results = new Map();
  for (const entry of contexts) {
    // Only use the separate trusted archive for A's approvals and inspected
    // build. Never fall back to B's reviews if A's are missing.
    const input = {...trusted,implementationHistory:[],implementation:entry.implementation,
      observedImplementation:entry.observedImplementation,reviews:entry.reviews ?? []};
    for (const k of ["original","authorId","reviewers"]) if (Object.hasOwn(entry,k)) input[k] = entry[k];
    if (typeof entry.intentDigest !== "string" || !/^[a-f0-9]{64}$/.test(entry.intentDigest))
      return blank(ref,"基线历史上下文缺少意图摘要。");
    const side = readSide(q,ref,input,snapshot,entry.intentDigest);
    results.set(digest(side),side);
  }
  return results.size === 1 ? results.values().next().value :
    blank(ref,results.size ? "基线历史上下文存在分歧。" : "没有该基线请求的独立签核上下文。");
}

const definition = side => side.checks.map(x => [x.id,x.phase,x.operand,x.operator,x.expected]);
export function compareCopyRetest(query,trusted,snapshot) {
  const q = query ?? {};
  const current = reconcileCopyRequest({project:q.project,batchId:q.batchId,revision:q.revision,
    requestId:q.candidate?.requestId},trusted,snapshot);
  const candidate = readSide(q,q.candidate,trusted,snapshot,undefined,current);
  const baseline = baselineFor(q,trusted,snapshot);
  if (!baseline.evidenceDigests.executions.length && !baseline.evidenceDigests.cleanups.length) {
    // Unconfirmed digests remain inspectable, but no unsigned observation is
    // promoted to a baseline defect or used to change the candidate verdict.
    const historical = current.history.find(h => h.requestId === baseline.requestId && h.runId === baseline.runId);
    if (historical) baseline.evidenceDigests = historical.evidenceDigests;
  }
  const targetAssertionId = targets.includes(q.targetAssertionId) ? q.targetAssertionId : null;
  const result = (state,reason) => ({scope:"local-synthetic-fixture",humanDecision:"pending",
    state,reason,targetAssertionId,baseline,candidate});
  if (!targetAssertionId || !baseline.complete || !candidate.complete)
    return result("needs-evidence","两侧均须有明确的目标断言、完整的同次观测、独立签核和清理回执。");
  if (!baseline.environment || !candidate.environment)
    return result("needs-evidence","缺少与指定运行绑定且无分歧的本地夹具环境语义。");
  if (baseline.requestId === candidate.requestId || baseline.runId === candidate.runId ||
      baseline.sha === candidate.sha || baseline.tree === candidate.tree)
    return result("not-comparable","重复请求、重读同一运行或构建内容未变，不能视作新实现的复验。");
  // Each author-specific designDigest is independently reviewed in readSide.
  // Compare the frozen source binding and business assertions, not authorship.
  if (["caseId","caseVersion","semanticDigest","fixtureId","assertionDigest"].some(k => baseline[k] !== candidate[k]) ||
      digest(baseline.scopeBinding) !== digest(candidate.scopeBinding) ||
      digest(definition(baseline)) !== digest(definition(candidate)) || digest(baseline.environment) !== digest(candidate.environment))
    return result("not-comparable","比较对象、用例、完整断言定义或离线夹具环境语义已改变。");
  const old = baseline.checks.find(c => c.id === targetAssertionId), next = candidate.checks.find(c => c.id === targetAssertionId);
  if (!old?.observed || !next?.observed) return result("needs-evidence","缺少目标断言的实际观测。");
  if (old.verdict !== "fail") return result("no-baseline-defect","原运行未观察到该目标断言失败。");
  if (next.verdict === "fail") return result("retest-failed","候选实现的同一目标断言仍然失败。");
  if (candidate.checks.some(c => c.verdict === "fail")) return result("retest-failed","目标断言已通过，但候选有其他必测断言失败。");
  if (candidate.requestState !== "verified" || !candidate.checks.every(c => c.observed && c.verdict === "pass"))
    return result("needs-evidence","候选运行尚未取得完整的通过证据。");
  return result("retest-passed","该离线夹具在候选修订上复验通过，待人工判断。");
}
