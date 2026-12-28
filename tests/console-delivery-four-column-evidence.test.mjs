import assert from "node:assert/strict";
import test from "node:test";
import { renderDeliveryPage } from "../apps/console/public/delivery-views.js";
import { renderShell } from "../apps/console/public/views.js";
import { snapshot } from "../apps/console/test/helpers/snapshot.mjs";

const project={id:"fixture",repo:"fixture/paper",defaultBranch:"main"};
const projectScope=JSON.stringify([project.id,project.repo]);
const at="2026-11-29T01:00:00.000Z", before="2026-11-29T00:59:00.000Z", after="2026-11-29T01:01:00.000Z";
const head="a".repeat(40),base="b".repeat(40),tree="c".repeat(40),policy="d".repeat(64),proposalHash="e".repeat(64);
function observation() {
  const candidate={version:2,treeSha:tree,baseCommitSha:base};
  const task={id:"sample-task",metadata:{createdAt:before},payload:{repo:project.repo,branch:"main"}};
  const proposal={id:"proposal-one",kind:"code-change",version:2,contentHash:proposalHash,candidate,submittedAt:before};
  const result={changes:{pr:23,commit:head,files:["ordinary-module"]},timings:{completedAt:before},logs:["fixture-private-log"]};
  const target={repo:project.repo,prNumber:23,headCommitSha:head,baseCommitSha:base,expectedTreeSha:tree,
    proposalId:proposal.id,proposalHash,policyHash:policy};
  return {title:"fixture ordinary delivery",task,proposal,result,deliveryBinding:{projectScope,policyHash:policy},
    verification:{provider:"github",schemaVersion:1,status:"passed",checkedAt:at,target,
      checks:{pullRequest:"pass",commit:"pass",files:"pass",ci:"pass"}}};
}
function state(tasks,overrides={}) {
  return {view:"delivery",mode:"live",theme:"light",loading:false,sidebarCollapsed:false,mobileNav:false,
    snapshot:snapshot({tasks,project,generatedAt:after}),...overrides};
}
const plain=h=>h.replace(/<[^>]+>/g," ").replace(/\s+/g," ").trim();
function cells(h) {
  const body=h.match(/<tbody\b[^>]*>([\s\S]*?)<\/tbody>/)?.[1];
  assert.ok(body,"table data rather than status-only header");
  return plain(body.replace(/<details\b[\s\S]*?<\/details>/g," "));
}
const pass=/CI\s*通过|核验通过|核验已通过|CI\s*已通过/;
const uncertain=/未核验|未确认|未验证|不可核|目标不一致|不一致|过期|需重核|待核验|重新核验/;
test("control: previous delivery table retains four distinct column names",()=>{
  const h=renderDeliveryPage(state([observation()]));
  const thead=h.match(/<thead\b[^>]*>([\s\S]*?)<\/thead>/)?.[1];
  assert.ok(thead); assert.equal([...thead.matchAll(/<th(?:\s|>)/g)].length,4);
  assert.match(plain(thead),/任务/);assert.match(plain(thead),/PR/);assert.match(plain(thead),/提交/);assert.match(plain(thead),/CI/);
});
test("the default and compatible entry mark CI passed only from a fully bound observation",()=>{
  for(const presentation of ["legacy","v20"]){
    const h=renderShell(state([observation()],{presentation}));
    assert.match(cells(h),pass);
    assert.match(h,/<details\b[^>]*>[\s\S]*?<summary\b/);
    assert.match(plain(h),/独立 QA|独立测审|独立测试/);
    assert.match(plain(h),/制品/);assert.match(plain(h),/发布/);
  }
});
test("bare passed string does not count for verified CI in a visible task",()=>{
  const r=observation();r.verification={status:"passed"};
  const h=renderDeliveryPage(state([r]));
  assert.match(cells(h),/fixture ordinary delivery/);
  assert.doesNotMatch(cells(h),/\bpassed\b|CI\s*通过|CI\s*已通过/);
  assert.match(cells(h),uncertain);
});
test("foreign or unbound tasks cannot leak their title even when carrying a PR number",()=>{
  for(const binding of [undefined,{projectScope:JSON.stringify(["other",project.repo]),policyHash:policy},
    {projectScope:JSON.stringify([project.id,"other/repo"]),policyHash:policy}]){
    const r=observation();r.title="fixture-other-project-title";r.deliveryBinding=binding;
    assert.doesNotMatch(renderDeliveryPage(state([r])),/fixture-other-project-title/);
  }
});
test("changing any independently bound expected target does not turn a historical pass into a current pass",()=>{
  for(const fields of [{repo:"other/repo"},{headCommitSha:"f".repeat(40)},{policyHash:"f".repeat(64)},{prNumber:24}]){
    const r=observation();Object.assign(r.verification.target,fields);
    const h=cells(renderDeliveryPage(state([r])));
    assert.match(h,/fixture ordinary delivery/);assert.match(h,uncertain);assert.doesNotMatch(h,pass);
  }
});
test("a receipt with a missing required check, missing target or future timestamp cannot pass",()=>{
  for(const patch of [{checks:{pullRequest:"pass",commit:"pass",ci:"pass"}},{target:null},{checkedAt:"2026-11-29T01:02:00Z"}]){
    const r=observation();Object.assign(r.verification,patch);
    const h=cells(renderDeliveryPage(state([r])));
    assert.doesNotMatch(h,pass);assert.match(h,uncertain);
  }
});
test("read-only detail does not turn the CI result into artifact, release or independent sign-off",()=>{
  const h=renderDeliveryPage(state([observation()]));
  const details=h.match(/<details\b[^>]*>([\s\S]*?)<\/details>/)?.[1];
  assert.ok(details,"each delivery offers an inspectable disclosure");
  const d=plain(details);
  for(const key of ["制品","发布"])assert.match(d,new RegExp(key+".{0,60}(未核验|未验证|缺少|未提供|待核验)"));
  assert.doesNotMatch(d,/fixture-private-log|已部署|已上线|双签通过/);
  assert.doesNotMatch(details,/<form\b|data-command=|href="https?:/);
});
test("no new read is required to project the already-received snapshot",t=>{
  const spy=t.mock.method(globalThis,"fetch",()=>assert.fail("unexpected network read"));
  renderDeliveryPage(state([observation()]));
  assert.equal(spy.mock.callCount(),0);
});
