/**
 * Manually invoked, in-process fixture only. No RPC, filesystem, queue,
 * process launching, or callback/command taken from a plan. An execution
 * receipt here describes this local synthetic model, not a Hub deployment.
 */
import { randomUUID } from "node:crypto";
import { freezePlan } from "./testing-governance-review.mjs";

const fixtureId = "copy-config-level-v1";
const slots = [
  ["copy-inherits-level", "afterCopy", "copy.level.afterCopy", "low"],
  ["copy-edited-level", "afterEdit", "copy.level.afterEdit", "high"],
  ["original-stays-low", "afterEdit", "original.level.afterEdit", "low"],
];
const objectId = s => typeof s === "string" && /^[a-f0-9]{40}$/.test(s) && !/^0+$/.test(s);
const fullDigest = s => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
const sameBuild = (a,b) => objectId(a?.sha) && objectId(a?.tree) && a.sha === b?.sha && a.tree === b?.tree;
const validAttempt = s => typeof s === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,95}$/.test(s);
const validRun = s => typeof s === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(s);
const keysOnly = (o,allowed) => o && typeof o === "object" && !Array.isArray(o) &&
  Object.keys(o).every(k => allowed.includes(k));
const blocked = reason => ({state:"blocked",verdict:"blocked",businessVerdict:"unknown",
  cleanupVerdict:"unknown",reason,checks:[]});

function reviewedCase(plan) {
  if (plan?.state !== "reviewed" || plan.requiredCases?.length !== 1 ||
      !fullDigest(plan.designDigest) || !fullDigest(plan.assertionDigest) ||
      !plan.binding || !/^batch:[a-f0-9]{64}$/.test(plan.binding.batchId) ||
      !Number.isSafeInteger(plan.binding.revision) || plan.binding.revision < 1 ||
      plan.designReview?.stage !== "design" || plan.implementationReview?.stage !== "implementation" ||
      plan.designReview?.verdict !== "pass" || plan.implementationReview?.verdict !== "pass" ||
      plan.designReview.planDigest !== plan.designDigest || plan.implementationReview.planDigest !== plan.designDigest ||
      plan.implementationReview.assertionDigest !== plan.assertionDigest ||
      !sameBuild(plan.implementationReview,plan.implementation)) return null;
  const c = plan.requiredCases[0];
  if (c?.fixtureId !== fixtureId || !/^case:[a-f0-9]{64}$/.test(c.caseId) ||
      !Number.isSafeInteger(c.caseVersion) || c.caseVersion < 1 || !fullDigest(c.semanticDigest) ||
      c.assertions?.length !== slots.length) return null;
  return slots.every(([id,,operand,expected],i) => {
    const a = c.assertions[i];
    return a?.id === id && a.operand === operand && a.operator === "eq" && a.expected === expected;
  }) ? c : null;
}

function binding(plan,c) {
  return {batchId:plan.binding.batchId,revision:plan.binding.revision,designDigest:plan.designDigest,
    assertionDigest:plan.assertionDigest,fixtureId,caseId:c.caseId,caseVersion:c.caseVersion,semanticDigest:c.semanticDigest};
}

const objectIds = attempt => [attempt + "/original", attempt + "/copy"];
function exactPair(xs, ids) {
  return Array.isArray(xs) && xs.length === ids.length && ids.every(id => xs.includes(id));
}
function cleanupVerified(receipt, execution) {
  const ids = objectIds(execution.owner);
  return keysOnly(receipt,["attemptId","runId","owner","created","removed","enumerated","remaining"]) &&
    receipt.attemptId === execution.attemptId && receipt.runId === execution.runId &&
    receipt.owner === execution.owner && receipt.enumerated === true &&
    exactPair(receipt.created,ids) && exactPair(receipt.removed,ids) &&
    Array.isArray(receipt.remaining) && receipt.remaining.length === 0;
}

/**
 * Pure evaluator for local evidence from an already-frozen trusted plan.
 * Does not manufacture observations or accept executable fixture behavior.
 */
export function evaluateCopyPilot(plan,executionReceipt,cleanupReceipt) {
  const c = reviewedCase(plan), a = executionReceipt;
  // A single isolated observation without an explicit run ID can still expose a
  // real failure. It cannot certify that a particular manual invocation passed.
  const hasRun = !!a && Object.hasOwn(a,"runId");
  if (!c || !validAttempt(a?.attemptId) || (hasRun && !validRun(a.runId)) ||
      a.owner !== (hasRun ? a.runId : a.attemptId) ||
      !sameBuild(a,plan.implementation) ||
      !Object.entries(binding(plan,c)).every(([k,v]) => a[k] === v))
    return blocked("缺少与本次已审核计划匹配的执行依据。");

  const observed = Array.isArray(a.observations) ? a.observations : [];
  // No replacement, duplicate, skipped, out-of-order or extra observation
  // can turn the three-step contract green. Retain any unambiguous true red.
  const checks = slots.map(([id,phase,operand],i) => {
    const expected = c.assertions[i].expected;
    const rows = observed.filter(r => r?.id === id), o = rows[0];
    const valid = rows.length === 1 && keysOnly(o,["id","phase","operand","actual","observed"]) &&
      o.phase === phase && o.operand === operand && o.observed === true && ["low","high"].includes(o.actual);
    return {id,phase,operand,expected,actual:valid ? o.actual : null,observed:valid,
      verdict:!valid ? "incomplete" : o.actual === expected ? "pass" : "fail"};
  });
  const complete = keysOnly(a,[...Object.keys(binding(plan,c)),"sha","tree","attemptId","runId","owner","observations","issue"]) &&
    a.issue == null && observed.length === slots.length &&
    slots.every(([id],i) => observed[i]?.id === id && checks[i].observed);
  const businessVerdict = checks.some(r => r.verdict === "fail") ? "fail" : complete ? "pass" : "incomplete";
  const cleanupVerdict = cleanupVerified(cleanupReceipt,a) ? "verified" : "unverified";
  const verdict = businessVerdict === "fail" ? "fail" :
    hasRun && businessVerdict === "pass" && cleanupVerdict === "verified" ? "pass" : "incomplete";
  return {state:hasRun && complete && cleanupVerdict === "verified" ? "completed" : "incomplete",
    verdict,businessVerdict,cleanupVerdict,checks,executionReceipt:a,cleanupReceipt:cleanupReceipt ?? null};
}

export function runCopyPilot(selection,trusted) {
  const stop = reason => ({...blocked(reason),createdCount:0,executionReceipt:null,cleanupReceipt:null});
  if (!keysOnly(selection,["project","batchId","revision"]) ||
      !keysOnly(trusted,["records","original","authorId","reviewers","reviews","implementation","observedImplementation","attemptId"]) ||
      !validAttempt(trusted.attemptId)) return stop("本地试点输入不完整或不受支持。");
  const plan = freezePlan(selection,trusted), c = reviewedCase(plan);
  // The trusted caller must independently inspect the loaded fixture and
  // supply its observed identity, not substitute the reviewed snapshot.
  const actual = trusted.observedImplementation;
  if (!c || !sameBuild(actual,plan.implementation) || actual === trusted.implementation)
    return stop("计划未完成独立评审，或本地实现未核实。");

  // attemptId is a caller correlation and may legitimately repeat. Mint an
  // execution identity only after all gates; replaying evidence never mints one.
  const attemptId = trusted.attemptId, runId = randomUUID(), owner = runId;
  const [originalId,copyId] = objectIds(owner);
  const objects = new Map(), created = [], removed = [], observations = [];
  let cleanup, issue = null;
  const put = (id,config) => { objects.set(id,{owner,config}); created.push(id); };
  function observe(n,id) {
    const [key,phase,operand] = slots[n];
    const row = objects.get(id);
    observations.push({id:key,phase,operand,observed:row?.owner === owner,
      actual:row?.owner === owner ? row.config.level : null});
  }
  try {
    put(originalId,{level:"low"});
    put(copyId,{...objects.get(originalId).config});
    observe(0,copyId);
    objects.get(copyId).config.level = "high";
    observe(1,copyId);
    observe(2,originalId);
  } catch {
    issue = "local-fixture-interrupted"; // Leave unmade observations missing, not successful.
  } finally {
    for (const id of created) {
      if (objects.get(id)?.owner === owner && objects.delete(id)) removed.push(id);
    }
    // Separate post-removal enumeration, not a copy of the removal result.
    const remaining = [...objects.entries()].filter(([,v]) => v.owner === owner).map(([id]) => id);
    cleanup = {attemptId,runId,owner,created,removed,enumerated:true,remaining};
  }
  const execution = {...binding(plan,c),sha:actual.sha,tree:actual.tree,attemptId,runId,owner,observations,...(issue ? {issue} : {})};
  return {...evaluateCopyPilot(plan,execution,cleanup),createdCount:created.length};
}
