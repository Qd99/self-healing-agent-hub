import assert from "node:assert/strict";
import test from "node:test";
import * as server from "../../packages/contract/src/validate.mjs";
import * as browser from "../../apps/console/public/v20/api/contract.generated.js";
import { snapshot } from "../../apps/console/test/helpers/snapshot.mjs";

const instant = "2026-06-01T12:05:06.000Z", oldDate = "Mon, 01 Jun 2026 12:05:06 GMT";
const fingerprint = "a".repeat(64);
const totals = {queued:0,claimed:0,unknown:0,done:1,nothing:0,cancelled:0};
function sample() {
  const health = {status:"online",commit:null,lastSuccessAt:oldDate,lastAttemptAt:null,lastResultAt:instant,reason:null};
  const receipt = {schemaVersion:1,receiptId:"hub-report:"+fingerprint,sourceRunId:1,sourceFinishedAt:oldDate,observedAt:instant,
    checkedCount:2,outdatedCount:0,conclusion:"up-to-date",evidenceSha256:fingerprint};
  const item = {task:{id:"fixture-task",metadata:{createdAt:oldDate}},title:"",revision:0,status:{status:"completed",progress:100,message:""},
    execution:{phase:"done",cancelRequested:false},reviewState:"approved",trace:[],observation:{events:[{stage:"test",state:"observed",observedAt:oldDate}]},
    proposal:{id:"p",summary:""},result:{success:true,action:"none"}};
  return snapshot({generatedAt:oldDate,tasks:[item],extraField:{untouched:true},protectedPathChange:{changeId:fingerprint,previousPaths:["x".repeat(501)],protectedPaths:["x".repeat(500)]},
    autoloopReportObservation:{configured:true,health,reports:[{taskId:item.task.id,sourceSeq:1,status:"observed",lastAttemptAt:null,lastObservedAt:oldDate,reason:null,runs:totals,receipt}]}});
}
const callers = [
  ["snapshot", c=>value=>c.validateResponse("snapshotRead",value), s=>s],
  ["session", c=>value=>c.validateResponse("sessionCreate",value), s=>({message:"",snapshot:s})],
  ["mutation", c=>value=>c.validateExisting("taskCancel",value), s=>({message:"",snapshot:s})],
  ["creation", c=>value=>c.validateExisting("taskCreate",value), s=>({message:"",taskId:"t",snapshot:s})],
  ["bulk", c=>value=>c.validateExisting("taskBulk",value), s=>({message:"",report:{applied:[],skipped:[]},snapshot:s})]
];
const invalid = e => e?.code==="INVALID_RESPONSE" && !e.message.includes("fixture-invalid");
test("snapshot extraction preserves the public validator entry points, not a new browser export",()=>{
  const expected=["githubWorkspace","isGithubWorkspaceRepo","isJenkinsArtifactName","isJenkinsJobName","jenkinsWorkspace","validateExisting","validateResponse"];
  assert.deepEqual(Object.keys(server).sort(),expected.sort());
  for(const key of expected) assert.ok(Object.hasOwn(browser,key));
  for(const key of ["task","reportObservation","snapshot"])assert.equal(Object.hasOwn(browser,key),false);
});
for(const [surface,c] of [["server",server],["browser",browser]]){
  test(surface+" retains original object identity and extension fields through every snapshot envelope",()=>{
    for(const [name,make,wrap] of callers){
      const input=wrap(sample()),before=structuredClone(input);
      assert.strictEqual(make(c)(input),input,name);
      assert.deepEqual(input,before,name);
    }
    for(const n of [0,100]){const input=sample();input.tasks[0].status.progress=n;assert.strictEqual(c.validateResponse("snapshotRead",input),input);}
  });
  test(surface+" rejects malformed nested snapshots through all callers, leaving incompatible evidence untrusted",()=>{
    const mutations=[
      s=>{s.project.repo="";},s=>{s.tasks[0].status.progress=101;},s=>{s.tasks[0].status.progress=-1;},
      s=>{s.tasks[0].execution.cancelRequested="no";},s=>{s.tasks[0].observation.events[0].observedAt="fixture-invalid";},
      s=>{s.tasks[0].proposal.summary=7;},s=>{s.protectedPathChange.protectedPaths=["x".repeat(501)];},
      s=>{s.autoloopReportObservation.reports[0].receipt.conclusion="outdated";},
      s=>{s.autoloopReportObservation.reports[0].sourceSeq=null;},s=>{s.tasks[0].result.error={code:"bad",message:null};}
    ];
    for(const mutate of mutations) for(const [name,make,wrap] of callers){
      const input=sample();mutate(input);assert.throws(()=>make(c)(wrap(input)),invalid,name);
    }
  });
  test(surface+" keeps canonical timestamps for alert history distinct from legacy snapshot dates",()=>{
    const item={project:"fixture",key:"hub-queue",state:"firing",at:instant};
    const value={items:[item],page:1,pageSize:20,total:1,pageCount:1};
    assert.strictEqual(c.validateExisting("alertHistoryRead",value),value);
    assert.throws(()=>c.validateExisting("alertHistoryRead",{...value,items:[{...item,at:oldDate}]}),invalid);
  });
}
