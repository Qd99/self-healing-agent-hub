/**
 * P1c: query a bounded, in-memory snapshot of already recorded local pilot
 * evidence. No dispatch, receipt creation, persistence, retry, or clock.
 * The snapshot is evidence, never authority to select a plan or implementation.
 */
import { digest } from "./advanced-model.mjs";
import { freezePlan } from "./testing-governance-review.mjs";
import { evaluateCopyPilot } from "./testing-governance-pilot.mjs";

const parts = ["intents","associations","executions","cleanups"];
const full = x => typeof x === "string" && /^[a-f0-9]{64}$/.test(x);
const runId = x => typeof x === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(x);
const request = x => typeof x === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(x);
const distinct = xs => [...new Set(xs)].sort();
const sameScope = (r,b) => r && r.projectId === b.projectId && r.repo === b.repo &&
  r.batchId === b.batchId && r.revision === b.revision;
const group = (rows,key) => {
  const index = new Map();
  for (const row of rows) {
    const k = row?.[key];
    if (!index.has(k)) index.set(k,[]);
    index.get(k).push(row);
  }
  return index;
};

// Request identity includes the approved subject but not the eventual run UUID.
function intentFor(plan,id,observed) {
  const b = plan.binding;
  return digest(["copy-readback/v1",b.projectId,b.repo,b.batchId,b.revision,id,
    b.contractHash,b.ledgerDigest,b.knowledgeDigest,b.planDigest,plan.designDigest,plan.assertionDigest,
    observed.sha,observed.tree,plan.requiredCases.map(c => [c.caseId,c.caseVersion,c.semanticDigest,c.fixtureId])]);
}

// Keep every distinct raw digest for inspection. Object member ordering is not
// a disagreement about observations; array/phase order remains significant.
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(Object.keys(value).sort().map(k => [k,canonical(value[k])]));
  return value;
}
function rawVariants(rows) {
  const byDigest = new Map();
  for (const row of rows ?? []) byDigest.set(digest(row),row);
  const digests = distinct([...byDigest.keys()]), versions = new Map();
  for (const h of digests) {
    const row = byDigest.get(h), fingerprint = digest(canonical(row));
    if (!versions.has(fingerprint)) versions.set(fingerprint,[h,row]);
  }
  return {entries:[...versions.values()],digests};
}

function readAttempt(plan,id,execs,cleans,wrongRevision,context) {
  const executions = rawVariants(execs), cleanups = rawVariants(cleans);
  const ev = executions.entries, cl = cleanups.entries;
  const conflict = context.state === "conflict" || wrongRevision || ev.length > 1 || cl.length > 1;
  const alternatives = ev.map(([executionDigest,e]) => {
    const assessed = plan ? evaluateCopyPilot(plan,e,cl.length === 1 ? cl[0][1] : null)
      : {verdict:"unknown",businessVerdict:"unknown",cleanupVerdict:"unverified",checks:[]};
    return {executionDigest,verdict:assessed.verdict,businessVerdict:assessed.businessVerdict,
      cleanupVerdict:assessed.cleanupVerdict,checks:assessed.checks};
  });
  const first = alternatives[0];
  // Preserve an individually established business failure even when a second
  // record conflicts. Do not merge observations or cleanup records into a pass.
  const red = alternatives.find(a => a.businessVerdict === "fail");
  return {runId:id,state:conflict ? "conflict" : first?.verdict === "pass" ? "verified" :
      red ? "failed" : "unknown",
    businessVerdict:red ? "fail" : conflict ? "unknown" : first?.businessVerdict ?? "unknown",
    cleanupVerdict:conflict ? "unverified" : first?.cleanupVerdict ?? "unverified",
    checks:red?.checks ?? (!conflict && first ? first.checks : []), alternatives,
    ...(context.reason ? {reason:context.reason} : {}),
    evidenceDigests:{executions:executions.digests,cleanups:cleanups.digests}};
}

export function reconcileCopyRequest(query,trusted,snapshot) {
  const plan = freezePlan(query,trusted), required = plan.requiredCases?.length ?? 0;
  const needs = reason => ({state:"needs-input",reason,attempts:[],history:[],intentDigests:[],
    coverage:{required,verified:0,additionalMapped:0}});
  if (!request(query?.requestId) || !snapshot || !parts.every(k => Array.isArray(snapshot[k]) && snapshot[k].length <= 1000))
    return needs("缺少有效的请求标识或有界只读快照。");
  const actual = trusted?.observedImplementation;
  if (plan.state !== "reviewed" || required !== 1 || plan.requiredCases[0].fixtureId !== "copy-config-level-v1" ||
      !actual || actual === trusted.implementation || actual.sha !== plan.implementation?.sha ||
      actual.tree !== plan.implementation?.tree) return needs("缺少匹配的必测用例、评审或独立实现身份。");

  const b = plan.binding;
  const intents = group(snapshot.intents.filter(r => sameScope(r,b) && request(r.requestId)),"requestId");
  const scopedLinks = snapshot.associations.filter(r => sameScope(r,b) && request(r.requestId));
  const links = group(scopedLinks,"requestId"), owners = new Map();
  for (const link of scopedLinks) {
    if (!runId(link.runId)) continue;
    if (!owners.has(link.runId)) owners.set(link.runId,new Set());
    owners.get(link.runId).add(JSON.stringify([link.requestId,link.intentDigest]));
  }
  const executions = group(snapshot.executions,"runId"), cleanups = group(snapshot.cleanups,"runId");
  const archive = trusted.implementationHistory ?? [];
  const validArchive = Array.isArray(archive) && archive.length <= 1000;
  const historical = group(validArchive ? archive.filter(r => sameScope(r,b) && request(r.requestId)) : [],"requestId");
  const verifiedContext = {plan,state:"reviewed"};
  const unavailable = {plan:null,state:"unknown",reason:"缺少与历史意图匹配的独立实现身份与签核。"};
  const ambiguous = {plan:null,state:"conflict",reason:"历史意图或其可信实现依据存在冲突。"};

  function historicalContext(id,stamp,currentStamp) {
    if (!validArchive) return unavailable;
    const rows = (historical.get(id) ?? []).filter(r => r.intentDigest === stamp);
    if (!rows.length) return stamp === currentStamp ? verifiedContext : unavailable;
    // Re-freeze exactly this revision from trusted inputs, never from receipt
    // contents. Never borrow the current implementation reviews for an old one.
    const contexts = new Map();
    for (const h of rows) {
      const input = {...trusted,implementation:h.implementation,observedImplementation:h.observedImplementation,reviews:h.reviews ?? []};
      for (const k of ["original","authorId","reviewers"]) if (Object.hasOwn(h,k)) input[k] = h[k];
      const old = freezePlan(query,input), observed = h.observedImplementation;
      const usable = old.state === "reviewed" && old.requiredCases?.length === 1 &&
        old.requiredCases[0].fixtureId === "copy-config-level-v1" && observed && observed !== h.implementation &&
        observed.sha === old.implementation?.sha && observed.tree === old.implementation?.tree &&
        intentFor(old,id,observed) === stamp;
      const identity = digest([old.state,old.designDigest,old.implementation?.sha,old.implementation?.tree,
        observed?.sha,observed?.tree,old.designReview,old.implementationReview,!!usable]);
      contexts.set(identity,usable ? {state:"reviewed",plan:old} : unavailable);
    }
    return contexts.size === 1 ? contexts.values().next().value : ambiguous;
  }

  function evidence(id,context) {
    const all = executions.get(id) ?? [];
    const same = all.filter(e => e.batchId === b.batchId && e.revision === b.revision);
    const wrongRevision = same.length !== all.length;
    return readAttempt(context.plan,id,same,wrongRevision ? [] : cleanups.get(id),wrongRevision,context);
  }
  function readOne(id,current = false) {
    const currentStamp = intentFor(plan,id,actual);
    const statements = intents.get(id) ?? [], edges = links.get(id) ?? [];
    const intentDigests = distinct(statements.map(s => s.intentDigest).filter(full));
    const declared = new Set(intentDigests);
    const bound = edges.filter(e => declared.has(e.intentDigest) && runId(e.runId));
    const byRun = group(bound,"runId"), ids = distinct([...byRun.keys()]);
    const contextByStamp = new Map();
    function contextFor(stamp) {
      if (current) return stamp === currentStamp ? verifiedContext : unavailable;
      if (!contextByStamp.has(stamp)) contextByStamp.set(stamp,historicalContext(id,stamp,currentStamp));
      return contextByStamp.get(stamp);
    }
    const attempts = ids.map(r => {
      const stamps = distinct(byRun.get(r).map(x => x.intentDigest));
      return evidence(r,stamps.length === 1 ? contextFor(stamps[0]) : ambiguous);
    });
    const intentDigest = current ? currentStamp : intentDigests.length === 1 ? intentDigests[0] : null;
    const conflict = statements.some(s => !full(s.intentDigest)) || intentDigests.length > 1 ||
      (current && intentDigests.some(d => d !== currentStamp)) ||
      (statements.length > 0 && bound.length !== edges.length) || ids.length > 1 ||
      ids.some(r => owners.get(r)?.size > 1) || attempts.some(a => a.state === "conflict");
    const state = conflict ? "conflict" : !declared.has(intentDigest) ? "unknown" : attempts[0]?.state ?? "unknown";
    return {requestId:id,state,intentDigest,intentDigests,attempts,
      coverage:{required,verified:state === "verified" ? 1 : 0,additionalMapped:0}};
  }
  const answer = readOne(query.requestId,true);
  answer.history = [];
  for (const id of distinct([...intents.keys()])) {
    if (id === query.requestId) continue;
    const item = readOne(id);
    for (const a of item.attempts)
      answer.history.push({requestId:id,requestState:item.state,...a});
  }
  return answer;
}
