import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { resolvePinnedSources } from "../apps/healing-hub/src/testing-governance-source-adapter.mjs";
import { buildSourceLedger } from "../apps/healing-hub/src/testing-governance-sources.mjs";
import { createTestingGovernanceService } from "../apps/healing-hub/src/testing-governance-service.mjs";
import { createConsoleStore } from "../apps/healing-hub/src/console-store.mjs";
import { appendWorkbenchRecord, validateWorkbenchRecords } from "../apps/healing-hub/src/workbench-records.mjs";

const H=(a,s)=>createHash(a).update(s).digest("hex"), sha=(s)=>H("sha256",s), n=(s)=>Buffer.byteLength(s);
const blob=(s)=>H("sha1",Buffer.concat([Buffer.from("blob "+n(s)),Buffer.from([0]),Buffer.from(s)]));
const slot=(step,key,sourceKey,mode,sourceRole)=>({step,key,sourceKeys:[sourceKey],mode,sourceRole,priority:1,
  required:true,template:"labels",keywords:mode==="section"?["标签"]:[]});
const full=(id,key,content,sourceRole,extra={})=>({sourceKey:id,path:"docs/"+id+".md",businessKeys:[key],
  version:1,status:"approved",date:"2026-12-01",sourceRole,blobSha:blob(content),byteLength:n(content),
  contentDigest:sha(content),...extra});
const original="docs/contracts.md", excerpt="标签字段为展示名。\n副本保留原有值。";
function fixture({projectId="labels",first=40,origin="d".repeat(40),body=excerpt,path=original}={}) {
  const pin={projectId,repo:"example/"+projectId,baselineSha:"b".repeat(40),treeSha:"c".repeat(40)};
  const index="业务规则索引", ordinary={idx:index,story:"复制标签",decision:"复制保留值",tests:"普通测试目录",history:"曾记录标签顺序"};
  const plan=[slot(2,"index","idx","full","index"),slot(3,"story","story","full","approved-requirement"),
    slot(4,"contract","f-1","section","contract"),slot(5,"decision","decision","full","decision"),
    slot(6,"tests","tests","metadata","test-metadata"),slot(7,"history","history","full","history")];
  const f={kind:"fragment",sourceKey:"f-1",path,version:1,businessKeys:["contract"],sourceRole:"contract",
    status:"approved",date:"2026-12-01",originBlobRef:origin,originSizeBytes:143820,lineStart:first,
    lineEnd:first+body.split("\n").length-1,fragmentBytes:n(body),fragmentDigest:sha(body)};
  const files=[...plan.filter(p=>p.step!==4).map((p)=>full(p.sourceKeys[0],p.key,ordinary[p.sourceKeys[0]],p.sourceRole)),f];
  const request={...pin,requirementRef:"REQ-8",revision:1,contractHash:sha("copy labels"),title:"复制标签",
    ruleVersion:"1",asOf:"2026-12-27",allowedPaths:["docs/"],budget:{perFileBytes:65536,totalReadBytes:65536,
      contextBytes:n(index)+n(ordinary.story)+6}};
  const calls=[],reader={...pin,files,async read(...args){
    assert.equal(args.length,1,"reader accepts one configured id, not a caller-selected range");
    calls.push(args[0]); const data=args[0]==="f-1"?body:ordinary[args[0]];
    assert.equal(typeof data,"string");return Buffer.from(data);
  }};
  async function run() {
    const out=await resolvePinnedSources(request,plan,reader);
    return {out,l:buildSourceLedger(request,plan,out.availableSources)};
  }
  const ordinaryContract=()=>{files[files.indexOf(f)]={...full("f-1","contract",body,"contract"),path};};
  return {request,plan,files,reader,f,calls,run,ordinary,ordinaryContract};
}
const adopted=(l,step)=>l.steps.find(s=>s.step===step).items.filter(i=>i.decision==="adopted");
const missing=(g,step,key)=>g.some(i=>i.step===step&&i.key===key&&i.required);

test("control: ordinary full index and ordinary section keep the existing supported path",async()=>{
  const f=fixture();f.ordinaryContract();const {l}=await f.run();
  assert.equal(l.readiness,"ready");assert.equal(adopted(l,2)[0]?.readState,"full");
  assert.equal(adopted(l,4)[0]?.readState,"section");
});

test("authorized pre-extracted lines keep their original coordinates and only receipt the bytes supplied",async()=>{
  const f=fixture(),{out,l}=await f.run();
  assert.equal(l.readiness,"ready");
  assert.deepEqual(f.calls.filter(k=>k==="f-1"),["f-1"]);
  const r=out.readReceipts.find(x=>x.sourceKey==="f-1");
  assert.equal(r.readState,"section");
  assert.deepEqual([r.originBlobRef,r.originSizeBytes,r.lineStart,r.lineEnd,r.fragmentDigest,r.readBytes],
    [f.f.originBlobRef,f.f.originSizeBytes,40,41,sha(excerpt),n(excerpt)]);
  for(const k of ["projectId","repo","baselineSha","treeSha"])assert.equal(r[k],f.request[k]);
  assert.equal(r.path,original);
  const i=adopted(l,4)[0]; assert.equal(i.readState,"section");
  assert.deepEqual([i.startLine,i.endLine,i.readBytes],[40,41,n(excerpt)]);
  assert.ok(i.injectedBytes>0 && i.injectedBytes<=6 && i.injectedBytes<i.readBytes);
  assert.equal(adopted(l,2)[0].readState,"full");
  assert.equal(out.availableSources.find(s=>s.key==="contract").content,undefined);
});

test("a full-file requirement is not met by an approved section only",async()=>{
  const f=fixture();f.plan[2].mode="full";
  const {out,l}=await f.run();
  assert.ok(missing(l.gaps,4,"contract"));assert.equal(l.readiness,"needs-input");
  assert.deepEqual(adopted(l,4),[]);assert.ok(out.readReceipts.every(r=>r.sourceKey!=="f-1"||r.readState!=="verified-full"));
});

test("512-byte section cap is inclusive and independent from the larger ordinary file policy",async()=>{
  const exact=fixture({body:"标签"+"x".repeat(512-n("标签"))});
  const one=await exact.run();
  assert.equal(adopted(one.l,4)[0]?.readBytes,512);
  const big=fixture({body:"标签"+"x".repeat(513-n("标签"))}), two=await big.run();
  assert.equal(big.calls.includes("f-1"),false);
  assert.ok(missing(two.l.gaps,4,"contract"));
});

test("having a section receipt does not grant an over-budget read of the original document",async()=>{
  const f=fixture();
  f.plan.push(slot(4,"full-contract","original","full","contract"));
  f.reader.files.push({ ...full("original","full-contract","unused descriptor seed","contract"),
    path:original,byteLength:f.f.originSizeBytes,blobSha:f.f.originBlobRef,contentDigest:"a".repeat(64) });
  const {out,l}=await f.run();
  assert.equal(f.calls.includes("original"),false);
  assert.ok(missing(out.gaps,4,"full-contract"));assert.ok(missing(l.gaps,4,"full-contract"));
  assert.equal(adopted(l,4).find(i=>i.key==="contract")?.readState,"section");
});

test("valid changes to scope, origin blob, locator, or excerpt change the frozen evidence identity",async()=>{
  const a=await fixture().run();
  for(const args of [{projectId:"second"},{origin:"e".repeat(40)},{first:51},{path:"docs/field-notes.md"},
    {body:"标签可换名。\n副本保留原有值。"}]) {
    const b=await fixture(args).run();
    assert.equal(b.l.readiness,"ready");
    assert.notEqual(b.l.sourceDigest,a.l.sourceDigest);
    assert.notEqual(b.l.ledgerDigest,a.l.ledgerDigest);
  }
});

test("a UI design note is not the missing approved product requirement",async()=>{
  const f=fixture();
  f.ordinaryContract();
  const design=f.files.find(e=>e.sourceKey==="story");
  design.sourceRole="ui-design";
  const {l}=await f.run();
  assert.deepEqual(adopted(l,3),[]);
  assert.ok(missing(l.gaps,3,"story"));
  assert.equal(l.readiness,"needs-input");
});

test("two different approved decisions for the same rule/version are an unresolved claim, not a chosen conclusion",async()=>{
  const f=fixture(), p=f.plan.find(e=>e.step===5);
  f.ordinaryContract();f.ordinary.alternative="副本不保留值";
  p.sourceKeys.push("alternative");
  f.files.push(full("alternative","decision","副本不保留值","decision"));
  const {l}=await f.run();
  assert.deepEqual(adopted(l,5),[]);
  assert.ok(missing(l.gaps,5,"decision"));
});

test("cold reopening a draft preserves its section origin, position and evidence digests",async(t)=>{
  const f=fixture(),{out,l}=await f.run(), dir=await mkdtemp(join(tmpdir(),"hub-v3-section-test-")),stores=[];
  t.after(async()=>{try{for(const s of stores)await s.close();}finally{await rm(dir,{recursive:true,force:true});}});
  const scope={id:f.request.projectId,repo:f.request.repo},at="2026-12-27T00:00:00.000Z";
  function open(){
    const store=createConsoleStore({dataDir:dir,initialState:{revision:0,activity:[],tasks:[],requests:[]},
      validate:s=>validateWorkbenchRecords(s.workbenchRecords,s.tasks)});
    stores.push(store);
    const api=createTestingGovernanceService({store,now:()=>new Date(at),loadInputs:async()=>({
      requirementSnapshot:f.request,sourcePlan:f.plan,availableSources:out.availableSources,relationKeys:["copy"],budgetBytes:6000})});
    return {store,call:(v,tr)=>api.createOrResumeDraft(scope,f.request.requirementRef,v,tr)};
  }
  const a=open();
  for(const [v,status] of [[0,"candidate"],[1,"approved"]]){
    await a.store.transact(s=>appendWorkbenchRecord(s,scope,{kind:"knowledge",key:"copy",expectedVersion:v,
      payload:{title:"复制",statement:"复制保留值",category:"pattern",sourceRefs:["fixture:copy"],
        baselineSha:f.request.baselineSha,status,reviewNote:v?"已确认":""}},v?"reviewer":"author",at));
  }
  const first=await a.call(0,"manual");assert.equal(first.readiness,"ready");
  await a.store.close();const b=open();
  const saved=(await b.store.read()).workbenchRecords.find(r=>r.key===first.batchId).payload.ledger;
  const i=adopted(saved,4)[0];assert.equal(i.originBlobRef,f.f.originBlobRef);
  assert.equal(i.originSizeBytes,f.f.originSizeBytes);assert.equal(i.observedDigest,f.f.fragmentDigest);
  assert.deepEqual([i.path,i.startLine,i.endLine],[original,40,41]);
  assert.equal(saved.sourceDigest,l.sourceDigest);assert.equal(saved.ledgerDigest,l.ledgerDigest);
  assert.deepEqual(await b.call(1,"scan"),{...first,duplicate:true});
});
