/** Static descriptions of existing evidence. No stage handlers, gate verdicts or execution authority. */
import { digest } from "./advanced-model.mjs";

const reportId = "offline-report";
// Reference to the exact checkpoint v1 descriptor. Its graph is supplied by the caller, not recreated here.
const reportDigest = "73c10a5424f54277ee7823c4ceac3c1ea7888c51313aa2d467244f8e10e8186c";
const stage = (id,dependsOn,owner,inputEvidence,outputEvidence) => ({id,dependsOn,owner,inputEvidence,outputEvidence});
const gates = (qa,review) => [["qa",qa],["review",review]].map(([role,stageId]) =>
  ({id:role+"-evidence",stageId,role,required:true,independentOf:"author"}));

const feature = {
  id:"feature-development",version:1,purpose:"对照冻结需求、候选记录和独立测审证据，描述交付摘要所需资料。",
  stages:[
    stage("requirement",[],"product","requirement-revision","frozen-contract"),
    stage("candidate",["requirement"],"author","frozen-contract","candidate-identity"),
    stage("qa-evidence",["candidate"],"qa","candidate-identity","acceptance-receipt"),
    stage("review-evidence",["candidate"],"review","candidate-identity","independent-review"),
    stage("summary",["qa-evidence","review-evidence"],"product","qa-and-review-evidence","delivery-summary"),
  ],
  gates:gates("qa-evidence","review-evidence"),
};
const bug = {
  id:"bug-fix",version:1,purpose:"对照已记录的普通业务失败与新候选的同语义复验资料，留待人工判断。",
  stages:[
    stage("prior-failure",[],"qa","existing-failure-report","observed-baseline"),
    stage("candidate",["prior-failure"],"author","observed-baseline","candidate-identity"),
    stage("retest-evidence",["prior-failure","candidate"],"qa","comparable-reports","observation-comparison"),
    stage("review-evidence",["candidate"],"review","candidate-identity","independent-review"),
    stage("human-summary",["retest-evidence","review-evidence"],"product","comparison-and-review","human-decision-note"),
  ],
  gates:gates("retest-evidence","review-evidence"),
};
const fixed = new Map([bug,feature].map(d => [d.id,d]));
const name = v => typeof v === "string" && /^[A-Za-z][A-Za-z0-9-]{0,63}$/.test(v);
const shape = (o,keys) => o !== null && typeof o === "object" && !Array.isArray(o) &&
  Object.keys(o).length === keys.length && keys.every(k => Object.hasOwn(o,k));
// Array.every/map skip unfilled positions. A recorded dependency or human gate must occupy its own slot.
function dense(v,max) {
  if (!Array.isArray(v) || v.length > max) return false;
  for (let i=0;i<v.length;i++) if (!Object.hasOwn(v,i)) return false;
  return true;
}
const known = (id,v) => v === 1 && (fixed.has(id) || id === reportId);

export function listWorkflowTemplates() {
  return [...fixed.keys(),reportId].map(id => ({id,version:1}));
}

/** Structural validity is not approval; the lookup below separately pins exact content. */
export function validateWorkflowTemplateDescriptor(d) {
  if (!shape(d,["id","version","purpose","stages","gates"]) || !known(d.id,d.version) ||
      typeof d.purpose !== "string" || !d.purpose.trim() || d.purpose.length > 300 ||
      !dense(d.stages,32) || d.stages.length < 2 ||
      !dense(d.gates,2) || d.gates.length !== 2) return false;
  const historical = d.id === reportId, by = new Map();
  for (const s of d.stages) {
    if (!shape(s,historical ? ["id","dependsOn"] : ["id","dependsOn","owner","inputEvidence","outputEvidence"]) ||
        !name(s.id) || by.has(s.id) || !dense(s.dependsOn,d.stages.length-1) ||
        !s.dependsOn.every(name) || new Set(s.dependsOn).size !== s.dependsOn.length) return false;
    if (!historical && (!["product","author","qa","review"].includes(s.owner) || !name(s.inputEvidence) || !name(s.outputEvidence))) return false;
    by.set(s.id,s);
  }
  const done = new Set(), path = new Set();
  function acyclic(id) {
    if (done.has(id)) return true;
    if (!by.has(id) || path.has(id)) return false;
    path.add(id);
    if (!by.get(id).dependsOn.every(acyclic)) return false;
    path.delete(id); done.add(id); return true;
  }
  if (!d.stages.some(s => s.dependsOn.length) || !d.stages.every(s => acyclic(s.id))) return false;
  if (!d.gates.every(g => shape(g,["id","stageId","role","required","independentOf"]) &&
      name(g.id) && by.has(g.stageId) && ["qa","review"].includes(g.role) &&
      (historical || by.get(g.stageId).owner === g.role) && g.required === true && g.independentOf === "author")) return false;
  return ["role","stageId","id"].every(k => new Set(d.gates.map(g => g[k])).size === d.gates.length);
}

const unresolved = state => ({state,descriptor:null,evidenceState:"unknown",authorizes:false});
const resolved = (d,extra={}) => ({state:"known",descriptor:structuredClone(d),digest:digest(d),
  evidenceState:"unknown",authorizes:false,...extra});

export function describeWorkflowTemplate(id,version,frozenRef) {
  if (!known(id,version)) return unresolved("unknown");
  if (id === reportId && frozenRef === undefined) return unresolved("unknown");
  const definition = fixed.get(id);
  if (frozenRef !== undefined) {
    const supplied = frozenRef?.template, expected = definition ? digest(definition) : reportDigest;
    if (!supplied || typeof frozenRef.templateDigest !== "string") return unresolved("unknown");
    if (supplied.id !== id || supplied.version !== version || frozenRef.templateDigest !== expected) return unresolved("conflict");
    if (definition ? !validateWorkflowTemplateDescriptor(supplied) :
        !shape(supplied,["id","version","stages"]) || !dense(supplied.stages,3) || supplied.stages.length !== 3 ||
        !supplied.stages.every(s => shape(s,["id","dependsOn"]) && name(s.id) && dense(s.dependsOn,supplied.stages.length-1) && s.dependsOn.every(name)))
      return unresolved("conflict");
    if (digest(supplied) !== expected) return unresolved("conflict");
    if (!definition) {
      // Catalog annotations only; they do not reinterpret the original checkpoint facts.
      const d = {id,version,purpose:"查看已有离线报告和摘要的证据要求，不执行检查点。",
        stages:supplied.stages,gates:gates(supplied.stages[1].id,supplied.stages[2].id)};
      return resolved(d,{sourceDigest:expected});
    }
  }
  return resolved(definition);
}
