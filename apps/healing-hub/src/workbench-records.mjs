/** Bounded append-only workspace ledger; not a trusted execution/authorization gate. */
import { createHash } from "node:crypto";
import { HealingError } from "./console-store.mjs";
const invalid=()=>{throw new HealingError(400,"INVALID_WORKBENCH_RECORD","记录字段无效、过长或缺少证据。");};
const conflict=()=>{throw new HealingError(409,"WORKBENCH_CONFLICT","记录版本已变化，请刷新后重试。");};
const obj=v=>{if(!v||typeof v!=="object"||Array.isArray(v))invalid();return v;};
const fields=(v,keys)=>{obj(v);if(Object.keys(v).some(k=>!keys.includes(k)))invalid();};
const text=(v,max=500,empty=false)=>{
  if(typeof v!=="string"||v.length>max||(!empty&&!v.trim()))invalid();
  // eslint-disable-next-line no-control-regex
  if(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v))invalid();
  if(/(?:gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|authorization\s*[:=]\s*bearer\s+|(?:api[_-]?key|password|token|secret)\s*[:=]\s*\S+)/i.test(v))invalid();
  return v.trim();
};
const integer=(v,min,max)=>{if(!Number.isSafeInteger(v)||v<min||v>max)invalid();return v;};
const one=(v,values)=>{if(!values.includes(v))invalid();return v;};
const hex=(v,n)=>{if(typeof v!=="string"||!new RegExp("^[a-f0-9]{"+n+"}$").test(v))invalid();return v;};
const hash=v=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
const array=(v,max,fn)=>{if(!Array.isArray(v)||v.length>max)invalid();return v.map(fn);};
const nullable=(v,fn)=>v==null?null:fn(v);
const iso=v=>{if(typeof v!=="string"||v.length>40||!Number.isFinite(Date.parse(v)))invalid();return new Date(v).toISOString();};
const url=v=>{let u;try{u=new URL(text(v,1500));}catch{invalid();}if(u.protocol!=="https:"||u.username||u.password||u.search||u.hash)invalid();return u.href;};
const result=v=>one(v,["pass","fail","skip","error","timeout","cancelled","unknown"]);
export const recordKinds = [
  "review",
  "requirement-decision",
  "case-map",
  "test-plan",
  "test-run",
  "knowledge",
  "lesson",
  "evaluation",
  "radar",
];

// Internal-only record. The public workbench import/list kinds remain unchanged.
const governanceKind = "testing-governance-draft";
const persistedKinds = [...recordKinds, governanceKind];

// Order nested JSON members once for the private record envelope. Arrays retain
// their order; the producer's own frozen digests and receipts are preserved.
function snapshotValue(value, depth = 0) {
  if (depth > 12) invalid();
  if (value === null || typeof value === "boolean" || Number.isSafeInteger(value)) return value;
  if (typeof value === "string") { text(value, 6000, true); return value; }
  if (Array.isArray(value)) return array(value, 8192, (v) => snapshotValue(v, depth + 1));
  obj(value);
  const keys = Object.keys(value).sort();
  if (keys.length > 64 || keys.some((k) => !/^[a-zA-Z][a-zA-Z0-9]*$/.test(k) || k === "constructor")) invalid();
  return Object.fromEntries(keys.map((k) => [k, snapshotValue(value[k], depth + 1)]));
}

function governanceDraftPayload(p) {
  fields(p, ["knowledgeBudgetBytes", "ledger", "draft"]);
  const { ledger, draft } = p;
  fields(ledger, ["steps", "gaps", "readiness", "sourceDigest", "ledgerDigest"]);
  fields(draft, ["status", "requirement", "knowledgeDigest", "cases", "gaps", "planDigest"]);
  one(ledger.readiness, ["ready", "needs-input"]);
  one(draft.status, ["draft"]);
  for (const h of [ledger.sourceDigest, ledger.ledgerDigest, draft.knowledgeDigest, draft.planDigest]) hex(h, 64);
  if (!Array.isArray(ledger.steps) || ledger.steps.length !== 8 || !Array.isArray(ledger.gaps) ||
      !Array.isArray(draft.cases) || !Array.isArray(draft.gaps)) invalid();
  ledger.steps.forEach((s, i) => {
    if (s?.step !== i + 1 || !Array.isArray(s.items)) invalid();
  });
  const pinned = obj(ledger.steps[0].request), req = obj(draft.requirement);
  for (const key of ["projectId", "repo", "requirementRef", "revision", "contractHash", "baselineSha", "treeSha", "title"]) {
    if (!Object.hasOwn(req, key) || pinned[key] !== req[key]) invalid();
  }
  text(req.projectId, 160); text(req.repo, 300); text(req.requirementRef, 300);
  hex(req.contractHash, 64); hex(req.baselineSha, 40); hex(req.treeSha, 40);
  // Both projections are created inside the service from approved inputs. No
  // catalogue bodies, loader arguments, generic command or upstream reply is saved.
  return { knowledgeBudgetBytes: integer(p.knowledgeBudgetBytes, 0, 6000),
    ledger: snapshotValue(ledger), draft: snapshotValue(draft) };
}

function governanceKey(payload) {
  const r = payload.draft.requirement;
  return "batch:" + hash([r.projectId, r.repo, r.requirementRef]);
}
function governanceScope(payload) {
  const r = payload.draft.requirement;
  return projectOf({ id: r.projectId, repo: r.repo });
}

function lessonTime(value) {
  const canonical = iso(value);
  if (canonical !== value && canonical.replace(".000Z", "Z") !== value)
    invalid();
  return canonical;
}

function lessonPayload(p) {
  fields(p, [
    "title",
    "statement",
    "category",
    "sourceTaskId",
    "sourceRefs",
    "baselineSha",
    "validFrom",
    "validTo",
    "status",
    "reviewNote",
  ]);
  const status = one(p.status, ["candidate", "approved", "rejected"]);
  const sourceRefs = array(p.sourceRefs, 10, url);
  const validFrom = lessonTime(p.validFrom);
  const validTo = p.validTo === null ? null : lessonTime(p.validTo);
  if (!sourceRefs.length || (validTo && validTo <= validFrom)) invalid();
  return {
    title: text(p.title, 200),
    statement: text(p.statement, 5000),
    category: one(p.category, ["lesson", "dead-end"]),
    sourceTaskId: text(p.sourceTaskId, 100),
    sourceRefs,
    baselineSha: hex(p.baselineSha, 40),
    validFrom,
    validTo,
    status,
    reviewNote: text(p.reviewNote ?? "", 2000, status === "candidate"),
  };
}

function validateLesson(payload, scope, previous, task) {
  if (
    !task ||
    task.projectScope !== scope ||
    task.task.payload.context.commitSha !== payload.baselineSha ||
    !["failed", "completed"].includes(task.status.status) ||
    (payload.category === "dead-end" && task.status.status !== "failed")
  )
    invalid();
  if (payload.status !== "candidate") {
    if (
      previous?.status !== "candidate" ||
      hash({
        ...previous,
        status: payload.status,
        reviewNote: payload.reviewNote,
      }) !== hash(payload)
    )
      invalid();
  }
}

// A pending edit never displaces an approved version. A superseded version
// cannot become current again when its replacement expires.
export function currentLessons(records, scope, at) {
  const effective = new Map();
  for (const r of records ?? []) {
    if (
      r.kind === "lesson" &&
      r.project === scope &&
      r.payload.status === "approved" &&
      r.payload.validFrom <= at &&
      r.at <= at
    )
      effective.set(r.key, r);
  }
  return [...effective.values()].filter(
    (r) => r.payload.validTo === null || at < r.payload.validTo,
  );
}
const mappedCase=v=>{
  fields(v,["productId","caseId","caseVersion","automatedId"]);
  return {productId:integer(v.productId,1,1e9),caseId:integer(v.caseId,1,1e9),caseVersion:integer(v.caseVersion,1,1e9),automatedId:text(v.automatedId,500)};
};
export function normalizeWorkbenchPayload(kind,input){
  const p=obj(input);
  if(kind===governanceKind)return governanceDraftPayload(p);
  if(kind==="lesson")return lessonPayload(p);
  if (kind === "requirement-decision") {
    fields(p, ["issueNumber", "contractHash", "baselineSha", "decision", "note"]);
    return { issueNumber: integer(p.issueNumber, 1, 1e9), contractHash: hex(p.contractHash, 64),
      baselineSha: hex(p.baselineSha, 40), decision: one(p.decision, ["reject", "return", "submit", "resubmit"]), note: text(p.note, 500) };
  }
  if(kind==="review"){
    fields(p,["issueNumber","contractHash","baselineSha","role","verdict","note"]);
    return {issueNumber:integer(p.issueNumber,1,1e9),contractHash:hex(p.contractHash,64),baselineSha:hex(p.baselineSha,40),role:one(p.role,["product","development","testing"]),verdict:one(p.verdict,["pass","changes-required","blocked"]),note:text(p.note,4000)};
  }
  if(kind==="case-map"){
    fields(p,["productId","caseId","caseVersion","automatedId","requirementRef","note"]);
    const {requirementRef,note,...mapping}=p;
    return {...mappedCase(mapping),requirementRef:text(requirementRef??"",300,true),note:text(note??"",1000,true)};
  }
  if(kind==="test-plan"){
    fields(p,["name","environment","commitSha","cases","note"]);
    const cases=array(p.cases,200,mappedCase);
    if(!cases.length||new Set(cases.map(v=>JSON.stringify([v.productId,v.caseId,v.caseVersion,v.automatedId]))).size!==cases.length)invalid();
    return {name:text(p.name,200),environment:text(p.environment,100),commitSha:hex(p.commitSha,40),cases,note:text(p.note??"",1000,true)};
  }
  if(kind==="test-run"){
    fields(p,["runId","framework","commitSha","environment","exitCode","dirty","startedAt","finishedAt","results","planRef"]);
    const startedAt=iso(p.startedAt),finishedAt=iso(p.finishedAt);
    if(finishedAt<startedAt||typeof p.dirty!=="boolean")invalid();
    const results=array(p.results,2000,v=>{
      fields(v,["id","name","result","durationMs","attempt","error"]);
      return{id:text(v.id,500),name:text(v.name,500),result:result(v.result),durationMs:nullable(v.durationMs,x=>integer(x,0,86400000)),attempt:integer(v.attempt??1,1,1000),error:text(v.error??"",200,true)};
    });
    if(new Set(results.map(v=>JSON.stringify([v.id,v.attempt]))).size!==results.length)invalid();
    return {runId:text(p.runId,120),framework:one(p.framework,["node:test","junit","pytest","playwright"]),commitSha:hex(p.commitSha,40),environment:text(p.environment,100),exitCode:nullable(p.exitCode,x=>integer(x,0,255)),dirty:p.dirty,startedAt,finishedAt,results,planRef:text(p.planRef??"",200,true)};
  }
  if(kind==="knowledge"){
    fields(p,["title","statement","category","sourceRefs","baselineSha","status","reviewNote"]);
    const status=one(p.status,["candidate","approved","stale","rejected"]),sourceRefs=array(p.sourceRefs,20,v=>text(v,300));
    if(!sourceRefs.length)invalid();
    return {title:text(p.title,200),statement:text(p.statement,6000),category:one(p.category,["fact","decision","pattern","pitfall","suggestion"]),sourceRefs,baselineSha:hex(p.baselineSha,40),status,reviewNote:text(p.reviewNote??"",2000,status==="candidate")};
  }
  if(kind==="evaluation"){
    fields(p,["title","datasetDigest","policyDigest","baselineConfig","candidateConfig","samples","note"]);
    const samples=array(p.samples,500,v=>{
      fields(v,["caseId","trial","baseline","candidate","baselineLatencyMs","candidateLatencyMs"]);
      return{caseId:text(v.caseId,200),trial:integer(v.trial,1,1000),baseline:result(v.baseline),candidate:result(v.candidate),baselineLatencyMs:nullable(v.baselineLatencyMs,x=>integer(x,0,86400000)),candidateLatencyMs:nullable(v.candidateLatencyMs,x=>integer(x,0,86400000))};
    });
    if(!samples.length||new Set(samples.map(v=>JSON.stringify([v.caseId,v.trial]))).size!==samples.length)invalid();
    return {title:text(p.title,200),datasetDigest:hex(p.datasetDigest,64),policyDigest:hex(p.policyDigest,64),baselineConfig:hex(p.baselineConfig,64),candidateConfig:hex(p.candidateConfig,64),samples,note:text(p.note??"",2000,true)};
  }
  if(kind==="radar"){
    fields(p,["title","sourceUrl","sourceVersion","baselineSha","summary","decision","reason","issueNumber"]);
    return {title:text(p.title,300),sourceUrl:url(p.sourceUrl),sourceVersion:text(p.sourceVersion,200),baselineSha:hex(p.baselineSha,40),summary:text(p.summary,5000),decision:one(p.decision,["candidate","adopt","optimize","implemented","in-progress","reject","insufficient"]),reason:text(p.reason,3000),issueNumber:nullable(p.issueNumber,x=>integer(x,1,1e9))};
  }
  invalid();
}
// Hash the normalized representation used both on append and on ledger restore.
export function canonicalWorkbenchPayload(kind, raw) {
  const payload = normalizeWorkbenchPayload(kind, raw);
  return { payload, digest: hash(payload) };
}

function keyFor(kind,p,key){
  if(kind===governanceKind)return governanceKey(p);
  if(kind==="lesson" && (typeof key !== "string" || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(key)))invalid();
  if(kind==="requirement-decision")return [p.issueNumber,p.contractHash,p.baselineSha].join(":");
  if(kind==="review")return [p.issueNumber,p.contractHash,p.baselineSha,p.role].join(":");
  if(kind==="case-map")return [p.productId,p.caseId,p.caseVersion].join(":");
  if(kind==="test-run")return p.runId;
  if(kind==="radar")return hash([p.sourceUrl,p.sourceVersion]);
  return text(key,120);
}
export const projectOf = (p) => JSON.stringify([p.id, p.repo]);
export function testingGovernanceRecordsForProject(records, project) {
  const scope = projectOf(project);
  return (records ?? []).filter((r) => r.kind === governanceKind && r.project === scope);
}
const MAX_RECORDS = 1000,
  MAX_BYTES = 4 * 1024 * 1024;
export function parseRequirementRejection(body) {
  fields(body, ["requestId", "projectId", "repo", "note", "items"]);
  const items = array(body.items, 10, (item) => {
    fields(item, ["issueNumber", "contractHash", "baselineSha", "expectedVersion"]);
    return {
      issueNumber: integer(item.issueNumber, 1, 1e9),
      contractHash: hex(item.contractHash, 64),
      baselineSha: hex(item.baselineSha, 40),
      expectedVersion: integer(item.expectedVersion, 1, MAX_RECORDS),
    };
  });
  if (!items.length || new Set(items.map((item) => item.issueNumber)).size !== items.length) invalid();
  return { requestId: text(body.requestId, 128), projectId: text(body.projectId, 160),
    repo: text(body.repo, 300), note: text(body.note, 500), items };
}

const reviewScope = (project, payload) =>
  JSON.stringify([project, payload.issueNumber, payload.contractHash, payload.baselineSha]);
const isNegativeDecision = (kind, payload) =>
  kind === "requirement-decision" && ["reject", "return"].includes(payload.decision);

export function validateWorkbenchRecords(records, tasks = []) {
  if (records === undefined) return;
  if (
    !Array.isArray(records) ||
    records.length > MAX_RECORDS ||
    Buffer.byteLength(JSON.stringify(records)) > MAX_BYTES
  )
    invalid();
  const versions = new Map();
  const reviewed = new Set();
  const sources = new Map(tasks.map((entry) => [entry.task.id, entry]));
  for (const r of records) {
    fields(r, [
      "kind",
      "project",
      "key",
      "version",
      "payload",
      "digest",
      "actor",
      "at",
      "reviewStage",
    ]);
    one(r.kind, persistedKinds);
    text(r.project, 500);
    text(r.key, 300);
    integer(r.version, 1, MAX_RECORDS);
    text(r.actor, 160);
    iso(r.at);
    const { payload: p, digest } = canonicalWorkbenchPayload(r.kind, r.payload);
    if (digest !== r.digest || keyFor(r.kind, p, r.key) !== r.key) invalid();
    if (r.kind === "review") reviewed.add(reviewScope(r.project, p));
    if (Object.hasOwn(r, "reviewStage") &&
        (!isNegativeDecision(r.kind, p) || r.reviewStage !== (reviewed.has(reviewScope(r.project, p)) ? "three" : "review"))) invalid();
    if (r.kind === governanceKind && r.project !== governanceScope(p)) invalid();
    const id = JSON.stringify([r.project, r.kind, r.key]),
      previous = versions.get(id);
    if (r.version !== (previous?.version ?? 0) + 1) invalid();
    if (r.kind === "lesson") {
      if (hash(r.payload) !== r.digest || iso(r.at) !== r.at) invalid();
      validateLesson(
        p,
        r.project,
        previous?.payload,
        sources.get(p.sourceTaskId),
      );
    }
    versions.set(id, r);
  }
}
export function appendWorkbenchRecord(state, project, body, actor, at) {
  // Ordinary imports never acquire the internal governance writer's ability.
  return appendRecord(state, project, body, actor, at, recordKinds);
}

export function appendTestingGovernanceDraft(state, project, payload, expectedVersion, trigger, at) {
  one(trigger, ["manual", "scan"]);
  return appendRecord(state, project, { kind: governanceKind, payload, expectedVersion },
    "governance:" + trigger, at, [governanceKind]);
}

export function assertWorkbenchHeadroom(state, capacity, eventLimitReached = false) {
  if (eventLimitReached || Buffer.byteLength(JSON.stringify({ ...state, revision: state.revision + 1 })) > Math.floor(capacity * 0.85)) {
    throw new HealingError(503, "WORKBENCH_FULL", "工作区导入会侵占任务存储预留空间，已拒绝此次记录。");
  }
}

function appendRecord(state, project, body, actor, at, allowedKinds) {
  fields(body, [
    "kind",
    "key",
    "expectedVersion",
    "payload",
    "requestId",
    ...(["lesson", "requirement-decision"].includes(body.kind) ? ["projectId", "repo"] : []),
  ]);
  if (
    ["lesson", "requirement-decision"].includes(body.kind) &&
    (!project.id ||
      !project.repo ||
      project.id !== body.projectId ||
      project.repo !== body.repo)
  )
    invalid();
  const kind = one(body.kind, allowedKinds),
    { payload, digest } = canonicalWorkbenchPayload(kind, body.payload),
    key = keyFor(kind, payload, body.key);
  const scope = projectOf(project),
    records = state.workbenchRecords ?? [];
  const previous = records.findLast(
    (r) => r.project === scope && r.kind === kind && r.key === key,
  );
  const expected = integer(body.expectedVersion, 0, MAX_RECORDS);
  if (kind === governanceKind) {
    if (scope !== governanceScope(payload)) invalid();
    if (expected > (previous?.version ?? 0)) conflict();
  }
  const replay =
    ["lesson", "requirement-decision"].includes(kind)
      ? records.find(
          (r) =>
            r.project === scope &&
            r.kind === kind &&
            r.key === key &&
            r.version === expected + 1,
        )
      : previous;
  if (replay?.digest === digest && (kind !== "requirement-decision" || replay.actor === actor))
    return { changed: false, value: { record: replay, duplicate: true } };
  if (expected !== (previous?.version ?? 0)) conflict();
  if (kind === "requirement-decision") {
    const pending = ["submit", "resubmit"].includes(previous?.payload.decision);
    if (previous && previous.actor !== actor) throw new HealingError(403, "REQUIREMENT_ACTOR", "当前管理身份不能处理这条申请。");
    if ((payload.decision === "submit" && previous) ||
        (payload.decision === "resubmit" && (!previous || pending))) conflict();
  }
  if (kind === "lesson")
    validateLesson(
      payload,
      scope,
      previous?.payload,
      state.tasks.find((entry) => entry.task.id === payload.sourceTaskId),
    );
  if (kind === "test-run" && previous) conflict();
  if (kind === "knowledge" && payload.status !== "candidate") {
    if (!previous) invalid();
    const prior = previous.payload;
    if (
      ["title", "statement", "category", "baselineSha", "sourceRefs"].some(
        (k) => JSON.stringify(prior[k]) !== JSON.stringify(payload[k]),
      )
    )
      invalid();
    if (payload.status === "approved" && prior.status !== "candidate")
      invalid();
  }
  const record = {
    kind,
    project: scope,
    key,
    version: (previous?.version ?? 0) + 1,
    payload,
    digest,
    actor: text(actor, 160),
    at: iso(at),
  };
  if (isNegativeDecision(kind, payload)) {
    const target = reviewScope(scope, payload);
    record.reviewStage = records.some((r) => r.kind === "review" && reviewScope(r.project, r.payload) === target)
      ? "three" : "review";
  }
  const next = [...records, record];
  if (
    next.length > MAX_RECORDS ||
    Buffer.byteLength(JSON.stringify(next)) > MAX_BYTES
  )
    throw new HealingError(503, "WORKBENCH_FULL", "工作区记录已达容量上限。");
  state.workbenchRecords = next;
  return { changed: true, value: { record, duplicate: false } };
}
export function listWorkbenchRecords(
  records,
  project,
  {
    kind,
    key,
    page = 1,
    pageSize = 20,
    history = false,
    issueNumber,
    contractHash,
    baselineSha,
  } = {},
  at = new Date().toISOString(),
) {
  one(kind, recordKinds);
  integer(page, 1, 100000);
  integer(pageSize, 1, 50);
  if (issueNumber !== undefined) integer(issueNumber, 1, 1e9);
  if (contractHash !== undefined) hex(contractHash, 64);
  if (baselineSha !== undefined) hex(baselineSha, 40);
  const rows =
    kind === "lesson" && !history
      ? currentLessons(records, projectOf(project), at)
      : (records ?? []);
  let matching = rows.filter(
    (r) =>
      r.project === projectOf(project) &&
      r.kind === kind &&
      (!key || r.key === key) &&
      (issueNumber === undefined || r.payload.issueNumber === issueNumber) &&
      (contractHash === undefined || r.payload.contractHash === contractHash) &&
      (baselineSha === undefined || r.payload.baselineSha === baselineSha),
  );
  if (!history) {
    const latest = new Map();
    for (const r of matching) latest.set(r.key, r);
    matching = [...latest.values()];
  }
  matching.sort((a, b) => b.at.localeCompare(a.at) || b.version - a.version);
  const total = matching.length,
    pageCount = Math.max(1, Math.ceil(total / pageSize)),
    current = Math.min(page, pageCount);
  return {
    items: matching.slice((current - 1) * pageSize, current * pageSize),
    total,
    page: current,
    pageSize,
    pageCount,
    history,
  };
}
