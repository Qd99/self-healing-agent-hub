import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { mkdtemp, mkdir, readFile, writeFile, copyFile, stat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConsoleServer } from "../apps/healing-hub/src/console-server.mjs";
import { createConsoleStore } from "../apps/healing-hub/src/console-store.mjs";
import { createTestingGovernanceService } from "../apps/healing-hub/src/testing-governance-service.mjs";
import { validateWorkbenchRecords } from "../apps/healing-hub/src/workbench-records.mjs";
import { resolvePinnedSources } from "../apps/healing-hub/src/testing-governance-source-adapter.mjs";

const sha = s => createHash("sha256").update(s).digest("hex");
const prefix="/api/healing/workbench/testing-governance";
const project={id:"fixture-desk",repo:"example/desk"}, when="2026-12-01T00:00:00.000Z";
const sample=n=>new URL("../configs/"+n,import.meta.url);
const body="仅供夹具的业务说明 FORMDETAIL418\n不显示这段原文";
const role="contract", sourceKey="field-note";
const section={kind:"fragment",sourceKey,path:"docs/model.md",version:1,
  sourceRole:role,businessKeys:["contract"],date:"unknown",status:"available",
  originBlobRef:"b".repeat(40),originSizeBytes:4800,lineStart:14,lineEnd:15,
  fragmentDigest:sha(body),fragmentBytes:Buffer.byteLength(body)};
const pin={projectId:project.id,repo:project.repo,baselineSha:"c".repeat(40),treeSha:"d".repeat(40)};
const sourcePlan=[{step:4,key:"contract",sourceKeys:[sourceKey],sourceRole:role,mode:"section",
  template:"calendar",priority:1,required:true,keywords:[]},
  {step:3,key:"missing-story",sourceKeys:[],sourceRole:"approved-requirement",mode:"full",
    template:"calendar",priority:1,required:true,keywords:[]}];

// Only valid synthetic manager requests. Invoke the existing Node request
// listener directly; neither a socket nor an actual external service is used.
async function get(server,path) {
  assert.equal(server.listening,false);
  const req=Readable.from([]);Object.assign(req,{url:path,method:"GET",
    headers:{host:"localhost",authorization:"Bearer fixture-manager"}});
  return new Promise((resolve,reject)=>{
    const res=new EventEmitter();
    res.setHeader=()=>{};
    res.writeHead=(code,headers)=>{res.statusCode=code;res.headers=headers;};
    res.end=raw=>{try{const value=JSON.parse(raw);res.emit("finish");resolve({status:res.statusCode,value});}
      catch(e){reject(e);}};
    server.emit("request",req,res);
  });
}
const detail=(id,rev)=>prefix+"?"+new URLSearchParams({batchId:id,revision:String(rev)});
const missingReceipt=v=>v===null || v==="unknown" || v==="not-recorded" ||
  (v!=null && typeof v==="object" && ["unknown","not-recorded"].includes(v.status));

async function fixture(t,seed=true){
  const root=await mkdtemp(join(tmpdir(),"hub-read-test-")),data=join(root,"data"),cfgdir=join(root,"configs");
  const stores=[],servers=[];let externalCalls=0;
  t.after(async()=>{try{
    for(const s of servers)await s.shutdown();
    for(const s of stores)await s.close();
  }finally{await rm(root,{recursive:true,force:true});}});
  await mkdir(cfgdir);await mkdir(data);
  const file="healing-config.example.json", rules="healing-rules.example.json";
  const cfg=JSON.parse(await readFile(sample(file),"utf8"));cfg.project={...cfg.project,...project};
  await writeFile(join(cfgdir,file),JSON.stringify(cfg));
  await copyFile(sample(rules),join(cfgdir,rules));

  function server(){
    const noExternal=async()=>{externalCalls++;throw Error("this local GET must not call an external source");};
    const s=createConsoleServer({rootDir:root,dataDir:data,consoleToken:"fixture-manager",
      integrationsEnv:{HUB_TESTING_GOVERNANCE_ENABLED:"1"},integrationsConfig:{},
      integrationsFetch:noExternal,grafanaFetch:noExternal});servers.push(s);return s;
  }
  const initial={schemaVersion:1,revision:0,configRevisions:{rules:0,monitoring:0},
    tasks:[],workers:[],requests:[],ruleOverrides:[],activity:[],pathPolicies:[],monitoring:null};
  const store=createConsoleStore({dataDir:data,initialState:initial,validate:s=>validateWorkbenchRecords(s.workbenchRecords,s.tasks)});
  stores.push(store);
  let requirementRevision=1;
  const writer=createTestingGovernanceService({store,now:()=>new Date(when),loadInputs:async(scope,ref)=>{
    const r={...pin,requirementRef:ref,revision:requirementRevision,contractHash:sha(ref+"/"+requirementRevision),
      title:"合成需求 "+ref,ruleVersion:"1",asOf:"2026-12-01",allowedPaths:["docs/"],
      budget:{perFileBytes:512,totalReadBytes:512,contextBytes:6}};
    const input=await resolvePinnedSources(r,sourcePlan,{...pin,files:[section],read:async id=>{
      assert.equal(id,sourceKey);return Buffer.from(body);}});
    return {requirementSnapshot:r,sourcePlan,availableSources:input.availableSources,relationKeys:["copy"],budgetBytes:1000};
  }});
  const versions=[];
  if(seed){
    versions.push(await writer.createOrResumeDraft(project,"REQ-A",0,"manual"));
    requirementRevision=2;
    versions.push(await writer.createOrResumeDraft(project,"REQ-A",1,"scan"));
    requirementRevision=1;
    versions.push(await writer.createOrResumeDraft(project,"REQ-B",0,"manual"));
  }
  await store.close();
  const filename=join(data,"console-state.json");
  const disk=async()=>{const info=await stat(filename,{bigint:true});return {digest:sha(await readFile(filename)),
    mtimeNs:info.mtimeNs,ino:info.ino,size:info.size};};
  return {server,versions,disk,externalCalls:()=>externalCalls,root};
}

test("ordinary authorized list reports a fresh empty workspace without creating a batch",async t=>{
  const f=await fixture(t,false), s=f.server(),r=await get(s,prefix);
  assert.equal(r.status,200);assert.equal(r.value.total,0);assert.deepEqual(r.value.items,[]);
  assert.equal(f.externalCalls(),0);
});

test("pagination lists one latest revision per batch, not every historical record",async t=>{
  const f=await fixture(t),s=f.server();
  const [a1,a2,b1]=f.versions;
  const rows=[];
  for(const page of [1,2]){
    const r=await get(s,prefix+"?page="+page+"&pageSize=1");
    assert.equal(r.status,200);assert.equal(r.value.total,2);
    assert.equal(r.value.page,page);assert.equal(r.value.pageSize,1);
    assert.equal(r.value.items.length,1);rows.push(r.value.items[0]);
  }
  assert.equal(new Set(rows.map(x=>x.batchId)).size,2);
  for(const [expected,ref] of [[a2,"REQ-A"],[b1,"REQ-B"]]){
    const row=rows.find(x=>x.batchId===expected.batchId);
    assert.equal(row.revision,expected.revision);assert.equal(row.requirementRef,ref);
    assert.equal(row.readiness,"needs-input");assert.ok(Number.isSafeInteger(row.gapCount)&&row.gapCount>0);
    assert.equal(row.steps,undefined);
  }
  assert.equal(a1.batchId,a2.batchId);assert.equal(f.externalCalls(),0);
});

test("detail selects the requested immutable revision and its source and plan digests",async t=>{
  const f=await fixture(t),s=f.server(),[a,b]=f.versions;
  assert.notEqual(a.ledgerDigest,b.ledgerDigest);
  for(const expected of [a,b]){
    const r=await get(s,detail(expected.batchId,expected.revision));
    assert.equal(r.status,200);const v=r.value;
    assert.equal(v.batchId,expected.batchId);assert.equal(v.revision,expected.revision);
    assert.equal(v.requirementRef,"REQ-A");
    for(const k of ["sourceDigest","ledgerDigest","knowledgeDigest","planDigest"])assert.equal(v[k],expected[k]);
  }
});

test("detail exposes bounded evidence, relative source and read costs without bodies or implied execution",async t=>{
  const f=await fixture(t),s=f.server(),r=await get(s,detail(f.versions[0].batchId,1));
  assert.equal(r.status,200);const v=r.value;
  assert.deepEqual(v.steps.map(x=>x.step),[1,2,3,4,5,6,7,8]);
  const i=v.steps[3].items.find(x=>x.key==="contract");
  assert.equal(i.decision,"adopted");assert.ok(typeof i.reason==="string"&&i.reason.trim());
  assert.deepEqual([i.sourceKey,i.path,i.readState,i.originBlobRef,i.startLine,i.endLine],
    [sourceKey,"docs/model.md","section",section.originBlobRef,14,15]);
  assert.equal(i.observedDigest,section.fragmentDigest);assert.equal(i.readBytes,section.fragmentBytes);
  assert.ok(i.injectedBytes>0 && i.injectedBytes<=6);
  assert.equal(v.readiness,"needs-input");assert.ok(v.gaps.some(g=>g.step===3 && g.key==="missing-story"));
  const absent=v.steps[2].items.find(i=>i.key==="missing-story");
  assert.ok(absent);assert.equal(absent.readState,"required-unread");
  assert.ok(absent.version==null && absent.startLine==null && absent.endLine==null, "unrecorded is not zero");
  assert.deepEqual(v.steps[6].externalSources.map(x=>[x.key,x.status]).sort(),[
    ["github-pr-issues","not-configured"],["grafana","not-configured"],["zentao-closed-bugs","not-configured"]]);
  assert.ok(missingReceipt(v.executionReceipt));assert.ok(missingReceipt(v.cleanupReceipt));
  const returned=JSON.stringify(v);
  assert.ok(!returned.includes("FORMDETAIL418"));assert.ok(!returned.includes(f.root));assert.equal(f.externalCalls(),0);
});

test("list, detail, repeated reads and cold reopen do not persist any write or contact integrations",async t=>{
  const f=await fixture(t),expected=await f.disk(),url=detail(f.versions[0].batchId,1),s=f.server();
  assert.equal((await get(s,prefix)).status,200);
  const first=await get(s,url);assert.equal(first.status,200);
  assert.deepEqual(await get(s,url),first);await s.shutdown();
  assert.deepEqual(await f.disk(),expected);
  const other=f.server();assert.deepEqual(await get(other,url),first);await other.shutdown();
  assert.deepEqual(await f.disk(),expected);assert.equal(f.externalCalls(),0);
});

test("a missing exact revision is not silently replaced by the latest revision",async t=>{
  const f=await fixture(t),s=f.server(),id=f.versions[0].batchId;
  assert.equal((await get(s,detail(id,2))).status,200);
  const r=await get(s,detail(id,3));assert.equal(r.status,404);
});
