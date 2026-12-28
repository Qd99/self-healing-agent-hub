import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { mkdir, mkdtemp, readFile, writeFile, copyFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConsoleServer } from "../apps/healing-hub/src/console-server.mjs";
import { createConsoleStore } from "../apps/healing-hub/src/console-store.mjs";
import { createTestingGovernanceService } from "../apps/healing-hub/src/testing-governance-service.mjs";
import { validateWorkbenchRecords } from "../apps/healing-hub/src/workbench-records.mjs";

const scope={id:"fixture-desk",repo:"example/desk"},ref="example/desk#42",base="/api/healing/workbench/testing-governance";
async function get(server,url){
  assert.equal(server.listening,false);
  const req=Readable.from([]);Object.assign(req,{url,method:"GET",headers:{host:"localhost",authorization:"Bearer fixture-manager"}});
  return new Promise((resolve,reject)=>{
    const res=new EventEmitter();res.setHeader=()=>{};res.writeHead=status=>{res.statusCode=status;};
    res.end=text=>{try{resolve({status:res.statusCode,data:JSON.parse(text)});}catch(e){reject(e);}};
    server.emit("request",req,res);
  });
}
test("list and exact-revision detail preserve the same accepted owner/repo#number requirement reference",async t=>{
  const root=await mkdtemp(join(tmpdir(),"hub-read-ref-test-")),data=join(root,"data");
  let store,server;let externalCalls=0;
  t.after(async()=>{try{await server?.shutdown();await store?.close();}finally{await rm(root,{recursive:true,force:true});}});
  const configs=join(root,"configs");await mkdir(configs);
  const cfgFile="healing-config.example.json",rulesFile="healing-rules.example.json";
  const cfg=JSON.parse(await readFile(new URL("../configs/"+cfgFile,import.meta.url),"utf8"));
  cfg.project={...cfg.project,...scope};await writeFile(join(configs,cfgFile),JSON.stringify(cfg));
  await copyFile(new URL("../configs/"+rulesFile,import.meta.url),join(configs,rulesFile));
  store=createConsoleStore({dataDir:data,initialState:{schemaVersion:1,revision:0,configRevisions:{rules:0,monitoring:0},
    tasks:[],workers:[],requests:[],ruleOverrides:[],activity:[],pathPolicies:[],monitoring:null},
    validate:s=>validateWorkbenchRecords(s.workbenchRecords,s.tasks)});
  const writer=createTestingGovernanceService({store,loadInputs:async(p,id)=>({
    requirementSnapshot:{projectId:p.id,repo:p.repo,requirementRef:id,revision:"1",contractHash:"a".repeat(64),
      baselineSha:"b".repeat(40),treeSha:"c".repeat(40),title:"确认标签颜色",asOf:"2026-12-01",
      ruleVersion:"1",allowedPaths:["docs/"],budget:{perFileBytes:512,totalReadBytes:1024,contextBytes:128}},
    sourcePlan:[],availableSources:[],relationKeys:["copy"],budgetBytes:1000})});
  const saved=await writer.createOrResumeDraft(scope,ref,0,"manual");
  assert.equal(saved.revision,1);
  const stored=(await store.read()).workbenchRecords.find(r=>r.key===saved.batchId);
  assert.equal(stored.payload.draft.requirement.requirementRef,ref);
  await store.close();
  const noExternal=async()=>{externalCalls++;throw Error("no external calls in this fixture");};
  server=createConsoleServer({rootDir:root,dataDir:data,consoleToken:"fixture-manager",
    integrationsEnv:{HUB_TESTING_GOVERNANCE_ENABLED:"1"},integrationsConfig:{},integrationsFetch:noExternal,grafanaFetch:noExternal});
  const list=await get(server,base),detail=await get(server,base+"?"+new URLSearchParams({batchId:saved.batchId,revision:"1"}));
  assert.deepEqual([list.status,detail.status],[200,200]);
  const row=list.data.items.find(r=>r.batchId===saved.batchId);
  assert.equal(row.revision,saved.revision);assert.equal(detail.data.revision,saved.revision);
  for(const k of ["sourceDigest","ledgerDigest","knowledgeDigest","planDigest"])assert.equal(detail.data[k],saved[k]);
  assert.equal(externalCalls,0);
  assert.deepEqual([row.requirementRef,detail.data.requirementRef],[ref,ref]);
});
