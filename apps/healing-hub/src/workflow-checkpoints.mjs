/** Offline report checkpoints: record observations, never authorize or run a stage. */
import { digest } from "./advanced-model.mjs";
import { HealingError } from "./console-store.mjs";

const stages = ["A", "B", "C"];
const template = { id: "offline-report", version: 1, stages: [
  { id: "A", dependsOn: [] }, { id: "B", dependsOn: ["A"] }, { id: "C", dependsOn: ["B"] },
] };
const templateDigest = digest(template);
const maxFacts = 1000;
const invalid = reason => { throw new HealingError(400, "INVALID_CHECKPOINT_FACT", reason); };
const conflict = () => { throw new HealingError(409, "CHECKPOINT_CONFLICT", "同一阶段尝试已有不同事实。"); };
const id = v => typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$/.test(v);
const hex = (v,n) => typeof v === "string" && v.length === n && /^[a-f0-9]+$/.test(v) && !/^0+$/.test(v);
const revision = v => Number.isSafeInteger(v) && v > 0;
const record = v => v !== null && typeof v === "object" && !Array.isArray(v);
const matchScope = (a,b) => a?.project?.id === b.project.id && a.project.repo === b.project.repo && a.workflowId === b.workflowId;
const knownTemplate = t => t?.templateDigest === templateDigest && digest(t.template ?? null) === templateDigest;
const labels = {
  status: ["verified","canceled","cancelled","failed","unknown","pending","blocked","unverified"],
  cleanup: ["verified","unknown","pending","failed","not-applicable"],
  externalEffect: ["none","unknown","pending","confirmed"],
};
const subjectKeys = ["workflowId","stage","attemptId","templateId","templateVersion","templateDigest",
  "inputFingerprint","dependencyFingerprint","outputDigest","status","cleanup","externalEffect"];

function checkSelection(s) {
  if (!id(s?.project?.id) || typeof s.project.repo !== "string" || !/^[a-zA-Z0-9_.-]{1,100}\/[a-zA-Z0-9_.-]{1,100}$/.test(s.project.repo) ||
      !id(s.workflowId) || !record(s.attempts)) invalid("选择的项目或工作流无效。");
}
function observations(state) {
  const rows = state.workflowCheckpoints;
  if (rows === undefined) return [];
  if (!Array.isArray(rows) || rows.length > maxFacts) invalid("阶段事实集合无效。");
  return rows;
}
function selected(rows,s,stage) {
  if (!id(s.attempts[stage])) return [];
  return rows.filter(r => matchScope(r,s) && r.stage === stage && r.attemptId === s.attempts[stage]);
}
function subject(row) {
  return {project:{id:row.project.id, repo:row.project.repo}, ...Object.fromEntries(subjectKeys.map(k => [k,row[k]])),
    evidenceRef:row.evidenceRef,evidenceDigest:row.evidenceDigest};
}
function validSubject(row) {
  return row.templateId === template.id && row.templateVersion === template.version && row.templateDigest === templateDigest &&
    ["inputFingerprint","dependencyFingerprint","outputDigest","evidenceDigest"].every(k => hex(row[k],64)) &&
    typeof row.evidenceRef === "string" && /^fixture:[A-Za-z0-9_.:-]{1,120}$/.test(row.evidenceRef) &&
    Object.entries(labels).every(([k,accepted]) => accepted.includes(row[k]));
}

// Evaluate all independently attested observations for this identity, not just its original reference.
const contradictory = Symbol("conflicting checkpoint evidence");
function proof(row,t) {
  if (!Array.isArray(t?.attestations) || t.attestations.length > maxFacts) return null;
  let pinned = null;
  for (const a of t.attestations) {
    const d = a?.document;
    if (!d || !matchScope(d,row) || d.stage !== row.stage || d.attemptId !== row.attemptId) continue;
    if (d.attestor !== "local:independent-observer" || !record(d.output) ||
        !validSubject({...d,evidenceRef:a.ref,evidenceDigest:a.digest}) ||
        digest(d) !== a.digest || digest(d.output) !== d.outputDigest) continue;
    if (!subjectKeys.every(k => d[k] === row[k])) return contradictory;
    if (a.ref === row.evidenceRef && a.digest === row.evidenceDigest) pinned = d;
  }
  return pinned;
}
function pins(stage,input) {
  if (stage === "C") return [];
  if (stage === "A") return revision(input?.requirementRevision) && hex(input.contractDigest,64)
    ? [input.requirementRevision,input.contractDigest] : null;
  return input && hex(input.candidateSha,40) && hex(input.candidateTree,40) && hex(input.environmentDigest,64) &&
    hex(input.toolDigest,64) && revision(input.policyRevision) && revision(input.approvalRevision)
    ? [input.candidateSha,input.candidateTree,input.environmentDigest,input.toolDigest,input.policyRevision,input.approvalRevision] : null;
}
function dependencies(stage,parent) {
  if (stage === "A") return [];
  if (!parent || !hex(parent.outputDigest,64)) return null;
  return stage === "B" ? [["A",parent.outputDigest]] : [["B",parent.outputDigest,parent.status]];
}
function matchesBinding(row,inputs,deps) {
  return Array.isArray(inputs) && Array.isArray(deps) && digest(deps) === row.dependencyFingerprint &&
    digest([row.stage,inputs,deps]) === row.inputFingerprint;
}
function factIssue(row,t) {
  if (!validSubject(row) || !matchesBinding(row,row.inputPins,row.dependencies)) return "记录缺少可核对的冻结绑定。";
  const doc = proof(row,t);
  if (doc === contradictory) return "同一阶段尝试存在相互矛盾的独立回执；原记录保留。";
  if (!doc || (row.stage === "A" &&
      (doc.output.revision !== row.inputPins[0] || doc.output.contractDigest !== row.inputPins[1])))
    return "无法核对该次记录引用的原始独立证据。";
  return null;
}

// Passed directly to createConsoleStore().transact(next => ...). No timestamps or writes on replay.
export function appendCheckpointFact(next,selection,observation,trusted) {
  checkSelection(selection);
  const stage = observation?.stage;
  if (!stages.includes(stage) || !matchScope(observation,selection) || !id(observation.attemptId) ||
      observation.attemptId !== selection.attempts[stage]) invalid("事实与所选阶段尝试不一致。");
  const rows = observations(next), previous = selected(rows,selection,stage), fact = subject(observation);
  if (previous.length) {
    if (previous.length !== 1 || digest(subject(previous[0])) !== digest(fact)) conflict();
    return {changed:false,value:{recorded:false}};
  }
  if (!knownTemplate(trusted) || !validSubject(fact)) invalid("缺少已冻结的模板、指纹或证据引用。");
  const parentStage = template.stages[stages.indexOf(stage)].dependsOn[0];
  const parents = parentStage ? selected(rows,selection,parentStage) : [];
  if (parentStage && (parents.length !== 1 || factIssue(parents[0],trusted))) invalid("缺少所选上游尝试的可核对事实。");
  fact.inputPins = pins(stage,trusted.input);
  fact.dependencies = dependencies(stage,parents[0]);
  if (factIssue(fact,trusted)) invalid("输入、依赖或独立证据与所报事实不一致。");
  if (rows.length >= maxFacts) throw new HealingError(503,"CHECKPOINT_FULL","阶段事实已达上限。");
  (next.workflowCheckpoints ??= []).push(fact);
  return {changed:true,value:{recorded:true}};
}

function current(row,parent,prior,t) {
  if (!knownTemplate(t)) return ["unknown","未识别的冻结模板版本或摘要。"];
  const issue = factIssue(row,t);
  if (issue) return ["unknown",issue];
  if (row.status !== "verified" || row.cleanup !== "verified" || row.externalEffect !== "none")
    return ["blocked","阶段未验证、清理不确定或外部效果未排除；不重放。"];
  if (prior && prior.eligibility !== "eligible") return [prior.eligibility,"所选上游阶段当前不可复用。"];
  const inputs = pins(row.stage,t.input), deps = dependencies(row.stage,parent);
  if (!inputs || !deps) return ["unknown","当前输入或依赖不完整。"];
  return matchesBinding(row,inputs,deps)
    ? ["eligible","独立证据、当前输入和上游输出均与该次事实一致。"]
    : ["stale","当前绑定已改变；历史事实保留。"];
}

// Read-only projection for an existing ConsoleStore.read() snapshot. It returns metadata, never actions.
export function inspectCheckpointFacts(snapshot,selection,trusted) {
  checkSelection(selection);
  const rows = observations(snapshot), result = [];
  let parent = null;
  for (const stage of stages) {
    const exact = selected(rows,selection,stage), row = exact.length === 1 ? exact[0] : null;
    const [eligibility,reason] = row ? current(row,parent,result.at(-1),trusted) :
      ["unknown",exact.length ? "同一尝试存在多条事实。" : "未找到所选尝试的事实。"];
    result.push({stage,attemptId:selection.attempts[stage] ?? null,historicalStatus:row?.status ?? "unknown",
      evidenceRef:row?.evidenceRef ?? null,evidenceDigest:row?.evidenceDigest ?? null,eligibility,reason});
    parent = row;
  }
  return {stages:result};
}
