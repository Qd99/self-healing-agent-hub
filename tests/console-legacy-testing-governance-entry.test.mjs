import test from "node:test";
import assert from "node:assert/strict";
import { renderShell } from "../apps/console/public/views.js";
import { initialWorkbench, workbenchScope } from "../apps/console/public/workbench-model.js";
import { parseRoute } from "../apps/console/public/v20/app/routes.js";
import { workspaceRequests } from "../apps/console/public/v20/app/workspace-resources.js";
import { snapshot } from "../apps/console/test/helpers/snapshot.mjs";

const expected=[["zentao","禅道用例"],["case-map","用例映射"],["test-plan","测试计划"],["test-run","执行报告"],["advanced-jobs","独立执行"],["advanced-evidence","质量门禁"],["advanced-effects","禅道回写"]];
const destination="./v20/#tests?record=unattended";
const plain=h=>h.replace(/<[^>]*>/g," ").replace(/\s+/g," ").trim();
function state(presentation="legacy", s={}, overrides={}) {
  const snap=snapshot({project:{id:"paper",repo:"paper/qa",defaultBranch:"main"},auth:{required:true,actor:"fixture-qa"},capabilities:{testingGovernanceRead:true},...s});
  const state={presentation,view:"tests",mode:"live",snapshot:snap,theme:"light",loading:false,refreshing:false,authRequired:false,authPending:false,error:null,...overrides};
  state.workbench={...initialWorkbench("tests"),scope:workbenchScope(state)};
  return state;
}
const entries=html=>[...html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)].filter(([,attrs])=>attrs.includes('href="'+destination+'"'));
function tabGroup(html) {
  const match=html.match(/<div\b[^>]*\brole="group"[^>]*aria-label="业务工作区"[^>]*>([\s\S]*?)<\/div>/);
  assert.ok(match,"original seven-choice group");
  return match[1];
}
function tabs(group) {
  return [...group.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].map(([,a,s])=>[a.match(/data-tab="([^"]+)"/)?.[1],plain(s)]);
}
test("control: default and compatible test workspaces still show the same seven ordered tab IDs",()=>{
  for(const presentation of ["legacy","v20"]) assert.deepEqual(tabs(tabGroup(renderShell(state(presentation)))),expected);
});
test("the eligible old shells expose exactly one normal anchor outside those seven choices",()=>{
  for(const presentation of ["legacy","v20"]){
    const s=state(presentation);s.workbench.tab="case-map";
    const html=renderShell(s), group=tabGroup(html), found=entries(html);
    assert.equal(found.length,1,"eligible live old shell must expose the separate entry");
    assert.match(plain(found[0][2]),/无人值守测试/);
    assert.doesNotMatch(found[0][1],/data-(?:action|command)=|tabindex="-1"|aria-disabled="true"|download=/);
    assert.doesNotMatch(group,/unattended|无人值守/);
    assert.deepEqual(tabs(group),expected);
    assert.match(group,/<button[^>]*data-tab="case-map"[^>]*aria-pressed="true"/);
    assert.equal(s.workbench.tab,"case-map");
  }
});
test("the fixed href reaches the same local opt-in anchor at the default and compatibility document paths",()=>{
  for(const [presentation,documentPath] of [["legacy","https://fixture.invalid/index.html"],["v20","https://fixture.invalid/console-v20.html"]]){
    const [a]=entries(renderShell(state(presentation)));assert.ok(a,"separate native entry");
    const href=a[1].match(/href="([^"]+)"/)[1], url=new URL(href,documentPath);
    assert.equal(url.origin,new URL(documentPath).origin);assert.equal(url.pathname,"/v20/");
    assert.equal(parseRoute(url.hash).record,"unattended");
    assert.equal(url.search,"");
  }
});
test("demo, pending authentication, stale snapshot, loading and refresh never imply current live capability",()=>{
  for(const presentation of ["legacy","v20"]){
    for(const overrides of [{mode:"demo"},{loading:true},{refreshing:true},{authPending:true},{authRequired:true},{error:"last read failed"}])
      assert.equal(entries(renderShell(state(presentation,{},overrides))).length,0);
    for(const s of [{mode:"demo"},{auth:{required:false,actor:"fixture-qa"}},{auth:{required:true,actor:" "}},
      {project:{id:"",repo:"paper/qa"}},{project:{id:"paper",repo:" "}}]){
      assert.equal(entries(renderShell(state(presentation,s))).length,0);
    }
  }
});
test("strictly boolean opt-in is required; an absent or unknown capability has no link",()=>{
  for(const c of [{},{testingGovernanceRead:false},{testingGovernanceRead:null},{testingGovernanceRead:"true"},{testingGovernanceRead:1}]){
    const s=state("legacy",{capabilities:c}),html=renderShell(s);
    assert.equal(entries(html).length,0);assert.deepEqual(tabs(tabGroup(html)),expected);
  }
});
test("a stale workbench from a different project cannot supply a cross-shell entry",()=>{
  const s=state();s.workbench.scope=JSON.stringify(["live","other","other/qa",null]);
  assert.equal(entries(renderShell(s)).length,0);
});
test("old render is display-only and does not prefetch the target; original native read gate remains authoritative",t=>{
  const fake=t.mock.method(globalThis,"fetch",()=>assert.fail("unexpected request from old renderer"));
  const s=state(),html=renderShell(s);assert.equal(entries(html).length,1);
  assert.equal(fake.mock.callCount(),0);
  const route=parseRoute(new URL(destination,"https://fixture.invalid/").hash);
  assert.deepEqual(workspaceRequests(route,s.snapshot).map(x=>[x.action,x.query]),[["testingGovernanceRead",{page:1,pageSize:20}]]);
  assert.deepEqual(workspaceRequests(route,{...s.snapshot,capabilities:{testingGovernanceRead:false}}),[]);
});
