import test from "node:test";
import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { createHash } from "node:crypto";
import { digest } from "../apps/healing-hub/src/workbench-connectors.mjs";
import { buildSourceLedger } from "../apps/healing-hub/src/testing-governance-sources.mjs";
import { deriveDraft } from "../apps/healing-hub/src/testing-governance-model.mjs";
import { appendTestingGovernanceDraft,appendWorkbenchRecord,canonicalWorkbenchPayload } from "../apps/healing-hub/src/workbench-records.mjs";

const url=new URL("../apps/healing-hub/src/testing-governance-challenge.mjs",import.meta.url);
const exists=await access(url).then(()=>true,e=>{if(e.code==="ENOENT")return false;throw e;});
const api=exists?await import(url):{};
const project={id:"local-requirements",repo:"example/requirements"},ref=project.repo+"#23";
const asOf="2026-12-27",date="2026-12-20",at=date+"T00:00:00.000Z",sha="b".repeat(40),tree="c".repeat(40);
const ids=["precondition","expectedResult","cleanup"],labels=["用户前置状态","可观察预期","临时数据清理"];
const values=["用户已选择个人草稿","列表出现副本且显示为草稿","删除本次创建的副本"];
const full=v=>labels.map((k,i)=>k+"："+v[i]).join("\n"),raw=s=>createHash("sha256").update(s).digest("hex");
const tplPath="docs/test-template.json",reqPath="docs/approved-requirement.md";
function deepFreeze(x){if(x&&typeof x==="object"&&!Object.isFrozen(x)){Object.values(x).forEach(deepFreeze);Object.freeze(x);}return x;}
function backing({creates=true,approved=true}={}){
  const state={workbenchRecords:[],tasks:[]};
  // Template semantics are in the exact source bytes AND the existing reviewed knowledge statement;
  // there is no detached createsTemporaryData truth in preview input.
  const statement=JSON.stringify({kind:"requirement-challenge/v1",fields:ids,createsTemporaryData:creates});
  for(const [n,status] of approved?[[0,"candidate"],[1,"approved"]]:[[0,"candidate"]]){
    appendWorkbenchRecord(state,project,{kind:"knowledge",key:"template",expectedVersion:n,payload:{
      title:"本地结构化需求模板",statement,category:"pattern",status,baselineSha:sha,sourceRefs:[tplPath],
      reviewNote:n?"对照本地模板全文核对":""}},n?"local:reviewer":"local:author",at);
  }
  return {state,statement};
}
function fixture(body,{base=backing(),revision=1,mode="full",docStatus="approved",expiry,conflict=false,contextBytes=4096}={}){
  const original={title:"复制个人草稿",body,state:"open"};
  const contractHash=digest([original.title,original.body,original.state]);
  const request={projectId:project.id,repo:project.repo,requirementRef:ref,revision:String(revision),contractHash,baselineSha:sha,treeSha:tree,
    title:original.title,asOf,ruleVersion:"challenge-1",allowedPaths:["docs/"],budget:{perFileBytes:2048,totalReadBytes:8192,contextBytes}};
  const specs=["template","approved-requirement","contract","decision","tests","history"].map((key,i)=>({
    key,step:i+2,mode:i===1?mode:i===4?"metadata":"full",required:true,priority:1,template:"requirement-challenge",
    ...(i===1?{sourceRole:"approved-requirement"}:{})}));
  const sources=specs.map(({key,step})=>{
    const content=step===2?base.statement:step===3?body:"普通本地记录 "+key;
    const path=step===2?tplPath:step===3?reqPath:"docs/"+key+".md";
    return {key,step,projectId:project.id,repo:project.repo,baselineSha:sha,treeSha:tree,
      path,version:step===2?2:revision,date,status:step===2||step===5?"approved":step===3?docStatus:"available",
      content,contentDigest:raw(content),byteLength:Buffer.byteLength(content),
      ...(step===3?{sourceRole:"approved-requirement",...(expiry?{effectiveTo:expiry}:{}),
        ...(mode==="section"?{section:{startLine:1,endLine:1,text:body.split("\n")[0]}}:{})}:{})};
  });
  if(conflict){const other=body+"\n附录：本修订同时有另一份说明。";sources.push({...sources[1],version:revision+1,
    content:other,byteLength:Buffer.byteLength(other),contentDigest:raw(other)});}
  const ledger=buildSourceLedger(request,specs,sources);
  const draft=deriveDraft(request,["template"],{records:base.state.workbenchRecords,budgetBytes:6000});
  const row=appendTestingGovernanceDraft(base.state,project,{ledger,draft,knowledgeBudgetBytes:6000},revision-1,"manual",at).value.record;
  return {selection:{project,batchId:row.key,revision:row.version},trusted:{records:base.state.workbenchRecords,original,sources},ledger,draft,row,contractHash};
}
function preview(f,delta={}){
  const args=deepFreeze(structuredClone([f.selection,{...f.trusted,...delta}])),before=JSON.stringify(args);
  assert.equal(typeof api.previewRequirementChallenge,"function","missing P3a offline draft feature: previewRequirementChallenge");
  const r=api.previewRequirementChallenge(...args);assert.equal(JSON.stringify(args),before);
  assert.equal(r.mode,"draft-only");assert.ok(Array.isArray(r.comments)&&r.comments.length<=3);
  assert.equal(new Set(r.comments.map(c=>c.field)).size,r.comments.length);
  assert.deepEqual(r.fields.map(x=>x.field),ids);
  for(const x of r.fields)assert.ok(["present","missing","not-applicable","unknown"].includes(x.status));
  assert.ok(Array.isArray(r.sourceDecisions));
  for(const s of r.sourceDecisions){assert.ok(["adopted","rejected","unknown"].includes(s.decision));assert.ok(s.reason?.trim());}
  return r;
}
const statuses=r=>r.fields.map(x=>x.status);
function verifiedSource(r,key){
  const x=r.sourceDecisions.find(s=>s.key===key&&s.decision==="adopted");
  assert.ok(x,"expected an adopted full source: "+key);assert.equal(x.date,date);return x;
}
test("P3a control: exact original, real two-version approved template and P0 full-text ledger are independently traceable",()=>{
  const f=fixture(full(values)),k=f.trusted.records.find(x=>x.kind==="knowledge"&&x.version===2);
  assert.equal(k.payload.status,"approved");assert.equal(k.digest,canonicalWorkbenchPayload("knowledge",k.payload).digest);
  assert.equal(f.ledger.steps.length,8);assert.equal(f.ledger.readiness,"ready");
  assert.deepEqual(f.ledger.steps[6].externalSources.map(x=>x.status),["not-configured","not-configured","not-configured"]);
  assert.equal(f.ledger.steps[0].request.contractHash,digest([f.trusted.original.title,f.trusted.original.body,"open"]));
  for(const n of [1,2]){const s=f.ledger.steps[n].items[0];assert.equal(s.decision,"adopted");
    assert.equal(s.readState,"full");assert.equal(s.contentDigest,s.observedDigest);}
  assert.equal(f.draft.cases[0].knowledgeRef.contentDigest,k.digest);
});
test("P3a completed fields and explicitly justified nonapplicability produce no draft questions",()=>{
  const a=preview(fixture(full(values)));assert.deepEqual(statuses(a),["present","present","present"]);assert.deepEqual(a.comments,[]);
  const b=preview(fixture(full([values[0],values[1],"不适用（原因：本故事只查看既有副本）"])));
  assert.deepEqual(statuses(b),["present","present","not-applicable"]);assert.deepEqual(b.comments,[]);
});
test("P3a one explicit blank asks only for that observation; exact full source and line remain inspectable",()=>{
  const f=fixture(full([values[0],"",values[2]])),r=preview(f);assert.deepEqual(statuses(r),["present","missing","present"]);
  assert.deepEqual(r.comments.map(c=>c.field),["expectedResult"]);
  const c=r.comments[0];assert.ok(typeof c.commentId==="string"&&c.commentId.length>0);
  assert.equal(c.line,2);assert.match(c.question,/[？?]$/u);assert.ok(c.question.length<=160);
  assert.ok(!c.question.includes(values[0])&&!c.question.includes(values[2]));
  const a=verifiedSource(r,"approved-requirement"),b=verifiedSource(r,"template");
  assert.deepEqual([a.path,a.version,a.contentDigest],[reqPath,1,raw(f.trusted.original.body)]);
  assert.deepEqual([b.path,b.version,b.contentDigest],[tplPath,2,raw(f.trusted.sources[0].content)]);
  assert.equal(r.contractHash,f.contractHash);assert.equal(r.asOf,asOf);
});
test("P3a three explicit placeholders produce at most one ordered, reproducible draft question for each field",()=>{
  const f=fixture(full(["","TBD","待补"])),a=preview(f);
  assert.deepEqual(statuses(a),["missing","missing","missing"]);assert.deepEqual(a.comments.map(c=>c.field),ids);
  assert.deepEqual(a.comments.map(c=>c.line),[1,2,3]);assert.equal(new Set(a.comments.map(c=>c.commentId)).size,3);
  assert.deepEqual(preview(f,{sources:[...f.trusted.sources].reverse()}),a);
});
test("P3a cleanup applicability is conditional on the approved pinned template, not text containing the word cleanup",()=>{
  const body=full([values[0],values[1],""]),noTemp=fixture(body,{base:backing({creates:false})});
  const r=preview(noTemp);assert.equal(r.fields[2].status,"not-applicable");assert.deepEqual(r.comments,[]);
  const pending=fixture(body,{base:backing({approved:false})}),p=preview(pending);
  assert.equal(p.fields[2].status,"unknown");assert.deepEqual(p.comments,[]);
  const f=fixture(body),without=f.trusted.sources.filter(x=>x.key!=="template");
  const u=preview(f,{sources:without});assert.equal(u.fields[2].status,"unknown");assert.deepEqual(u.comments,[]);
});
test("P3a unlabeled prose and duplicate labeled claims are unknown, not a definitive omission",()=>{
  const a=preview(fixture("用户已能看到个人草稿；至于怎么看出复制成功还有待讨论。"));assert.deepEqual(statuses(a),["unknown","unknown","unknown"]);assert.deepEqual(a.comments,[]);
  const b=preview(fixture(full([values[0],"",values[2]])+"\n可观察预期：在列表中展示副本"));
  assert.equal(b.fields[1].status,"unknown");assert.deepEqual(b.comments,[]);
});
test("P3a an open issue, a snippet, metadata, expired or conflicting sources cannot substantiate missing fields",()=>{
  const body=full(["","TBD",""]);
  for(const opts of [{docStatus:"available"},{mode:"section"},{mode:"metadata"},{expiry:"2026-12-21"},{conflict:true}]){
    const f=fixture(body,opts),r=preview(f);assert.deepEqual(r.comments,[]);assert.deepEqual(statuses(r),["unknown","unknown","unknown"]);
    assert.ok(!r.sourceDecisions.some(x=>x.key==="approved-requirement"&&x.decision==="adopted"),"not adopted as full challenge authority");
  }
});
test("P3a exact batch revisions use their own original; absent or different full bytes never inherit the other's gaps",()=>{
  const base=backing(),a=fixture(full(["",values[1],values[2]]),{base}),b=fixture(full([values[0],"",values[2]]),{base,revision:2});
  assert.equal(a.selection.batchId,b.selection.batchId);assert.notEqual(a.contractHash,b.contractHash);
  const old=preview(a,{records:b.trusted.records}),now=preview(b);
  assert.deepEqual(old.comments.map(c=>c.field),["precondition"]);assert.deepEqual(now.comments.map(c=>c.field),["expectedResult"]);
  assert.notEqual(old.comments[0].commentId,now.comments[0].commentId);
  for(const original of [null,a.trusted.original]){const r=preview(b,{original});assert.deepEqual(r.comments,[]);
    assert.deepEqual(statuses(r),["unknown","unknown","unknown"]);}
});

test("P3a ordinary document: hidden template examples alone are not authored requirement fields",()=>{
  const body=["<!-- 表单作者的示例，不属于需求正文",full(["","TBD","待补"]),"-->","本故事描述如何复制个人草稿。"].join("\n");
  const f=fixture(body),r=preview(f);assert.equal(f.ledger.steps[2].items[0].readState,"full");
  assert.deepEqual({statuses:statuses(r),questions:r.comments.map(c=>c.field)},
    {statuses:["unknown","unknown","unknown"],questions:[]},"hidden examples are not visible requirement fields");
});
test("P3a ordinary document: one visible blank keeps its real source line beside a hidden example",()=>{
  const body=["<!-- 表单示例","可观察预期：TBD","-->",full([values[0],"",values[2]])].join("\n");
  const r=preview(fixture(body));
  assert.deepEqual({statuses:statuses(r),questions:r.comments.map(c=>[c.field,c.line])},
    {statuses:["present","missing","present"],questions:[["expectedResult",5]]},"only the visible line 5 is a field");
});
test("P3a ordinary document: verified full read is distinct from the size of the context excerpt",()=>{
  const body=full([values[0],"",values[2]]),base=backing(),cap=Buffer.byteLength(base.statement)+3;
  const f=fixture(body,{base,contextBytes:cap}),req=f.ledger.steps[2].items[0],source=f.trusted.sources.find(s=>s.key==="approved-requirement");
  assert.equal(req.readState,"full");assert.equal(req.readBytes,Buffer.byteLength(body));
  assert.ok(req.injectedBytes>0&&req.injectedBytes<req.readBytes);assert.equal(req.contentDigest,raw(source.content));
  assert.equal(req.observedDigest,req.contentDigest);assert.notEqual(req.contextDigest,req.contentDigest);
  for(const mode of ["section","metadata"]){
    const other=fixture(body,{mode,contextBytes:cap});assert.equal(other.ledger.steps[2].items[0].readState,mode);
    const unknown=preview(other);assert.deepEqual(statuses(unknown),["unknown","unknown","unknown"]);assert.deepEqual(unknown.comments,[]);
  }
  const noRaw=preview(f,{sources:f.trusted.sources.filter(s=>s.key!=="approved-requirement")});
  assert.deepEqual(statuses(noRaw),["unknown","unknown","unknown"]);assert.deepEqual(noRaw.comments,[]);
  const r=preview(f);
  assert.deepEqual({statuses:statuses(r),questions:r.comments.map(c=>[c.field,c.line])},
    {statuses:["present","missing","present"],questions:[["expectedResult",2]]},"full source was read and supplied despite shorter context injection");
  assert.equal(verifiedSource(r,"approved-requirement").contentDigest,req.contentDigest);
});

test("P3a visible inline code marker cannot hide the following actual blank field",()=>{
  const body=["用户前置状态：编辑器显示字面标记 `<!--`。","可观察预期：","临时数据清理：删除本次创建的副本"].join("\n");
  const f=fixture(body),item=f.ledger.steps[2].items[0];assert.equal(item.decision,"adopted");
  assert.equal(item.readState,"full");assert.equal(item.observedDigest,raw(body));
  const r=preview(f);assert.deepEqual({statuses:statuses(r),questions:r.comments.map(c=>[c.field,c.line])},
    {statuses:["present","missing","present"],questions:[["expectedResult",2]]},"line 2 is visible after a literal inline-code marker");
});
