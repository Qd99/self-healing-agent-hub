/** Compare a frozen manual plan with local material receipts. This projection grants no authority. */
import { digest, projectScope } from "./advanced-model.mjs";

const id = v => typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$/.test(v);
const version = v => Number.isSafeInteger(v) && v > 0;
const fields = (v,required,optional=[]) => v !== null && typeof v === "object" && !Array.isArray(v) &&
  required.every(k => Object.hasOwn(v,k)) && Object.keys(v).every(k => required.includes(k) || optional.includes(k));
const scope = p => fields(p,["id","repo"]) && id(p.id) && typeof p.repo === "string" &&
  /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(p.repo);
const dense = (v,n) => {
  if (!Array.isArray(v) || v.length > n) return false;
  for (let i=0;i<v.length;i++) if (!Object.hasOwn(v,i)) return false;
  return true;
};
const materialKey = (nodeId,kind) => JSON.stringify([nodeId,kind]);
const unavailable = reason => ({status:"unknown",gapCount:null,edges:[],reason,authorizes:false});

function planNodes(p) {
  if (!fields(p,["project","requirementRevision","planRef","nodes"]) || !scope(p.project) ||
      !version(p.requirementRevision) || !id(p.planRef) || !dense(p.nodes,64) || !p.nodes.length) return null;
  const nodes = new Map();
  for (const n of p.nodes) {
    if (!fields(n,["id","version","role","parents"],["label"]) || !id(n.id) || nodes.has(n.id) ||
        !version(n.version) || !id(n.role) || (n.label !== undefined && (typeof n.label !== "string" || n.label.length > 200)) ||
        !dense(n.parents,64)) return null;
    const seen = new Set();
    for (const edge of n.parents) {
      if (!fields(edge,["nodeId","materialKind"]) || !id(edge.nodeId) || !id(edge.materialKind)) return null;
      const key = materialKey(edge.nodeId,edge.materialKind);
      if (seen.has(key)) return null;
      seen.add(key);
    }
    nodes.set(n.id,n);
  }
  const path = new Set(), done = new Set();
  function visit(nodeId) {
    if (done.has(nodeId)) return true;
    if (!nodes.has(nodeId) || path.has(nodeId)) return false;
    path.add(nodeId);
    if (!nodes.get(nodeId).parents.every(parent => visit(parent.nodeId))) return false;
    path.delete(nodeId); done.add(nodeId); return true;
  }
  return p.nodes.every(n => visit(n.id)) ? nodes : null;
}

function materialStatus(evidence,uncertain) {
  const states = new Set(evidence.map(e => e.status));
  if (states.has("failed") && states.has("provided")) return "conflict";
  if (uncertain || states.has("unknown")) return "unknown";
  if (states.has("failed")) return "recorded-failure";
  return states.has("provided") ? "provided" : "missing";
}

export function describeHandoffGaps(selection,frozenPlan,observations) {
  const nodes = planNodes(frozenPlan);
  if (!nodes || !scope(selection?.project) || projectScope(selection.project) !== projectScope(frozenPlan.project) ||
      selection.requirementRevision !== frozenPlan.requirementRevision || selection.planRef !== frozenPlan.planRef ||
      selection.planDigest !== digest(frozenPlan)) return unavailable("无法核对冻结计划、修订或其显式交接关系。");
  if (!dense(observations,1000)) return unavailable("未提供完整的材料记录集合。");

  // Index only categories actually requested from each particular parent; labels never establish a link.
  const materials = new Map();
  for (const n of nodes.values()) for (const p of n.parents) {
    const key = materialKey(p.nodeId,p.materialKind);
    if (!materials.has(key)) materials.set(key,{receipts:new Map(),uncertain:false});
  }
  const selectedScope = projectScope(selection.project);
  for (const o of observations) {
    if (!scope(o?.project) || projectScope(o.project) !== selectedScope || o.planRef !== selection.planRef ||
        o.planDigest !== selection.planDigest || o.requirementRevision !== selection.requirementRevision ||
        !id(o.nodeId) || !id(o.materialKind) || !nodes.has(o.nodeId) || nodes.get(o.nodeId).version !== o.nodeVersion) continue;
    const bucket = materials.get(materialKey(o.nodeId,o.materialKind));
    if (!bucket) continue;
    if (!id(o.receiptRef)) { bucket.uncertain = true; continue; }
    const status = ["provided","failed"].includes(o.status) ? o.status : "unknown";
    bucket.receipts.set(JSON.stringify([o.receiptRef,status]),{receiptRef:o.receiptRef,status});
  }

  const edges = [];
  for (const child of nodes.values()) for (const spec of child.parents) {
    const parent = nodes.get(spec.nodeId), bucket = materials.get(materialKey(parent.id,spec.materialKind));
    const evidence = [...bucket.receipts.keys()].sort().map(k => ({...bucket.receipts.get(k)}));
    edges.push({from:parent.id,fromVersion:parent.version,fromRole:parent.role,
      to:child.id,toVersion:child.version,toRole:child.role,materialKind:spec.materialKind,
      status:materialStatus(evidence,bucket.uncertain),evidence});
  }
  return {status:"reported",project:{id:selection.project.id,repo:selection.project.repo},planRef:selection.planRef,
    requirementRevision:selection.requirementRevision,planDigest:selection.planDigest,edges,
    gapCount:edges.filter(e => e.status !== "provided").length,authorizes:false};
}
