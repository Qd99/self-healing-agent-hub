import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import test from "node:test";
import { renderShell } from "../apps/console/public/views.js";
import { initialWorkbench, workbenchScope } from "../apps/console/public/workbench-model.js";
import { mountConsole } from "../apps/console/public/v20/app/main.js";
import { createV20Client } from "../apps/console/public/v20/api/client.js";
import { snapshot, memoryStorage, json } from "../apps/console/test/helpers/snapshot.mjs";
import { appendWorkbenchRecord, listWorkbenchRecords } from "../apps/healing-hub/src/workbench-records.mjs";

const project = { id: "fixture-qa", repo: "fixture/book", defaultBranch: "main" };
const at = "2026-01-05T03:00:00.000Z";
const source = { source: "github", observedAt: at, sync: { sourceInstanceId: "github:" + project.repo, scope: "single-page", observedAt: at, rateLimit: null } };
const issue = { kind: "issue", number: 7, title: "Fixture requirement", body: "Fixture body", state: "open", author:"fixture", updatedAt:at, comments:0, labels:[], contractHash:"a".repeat(64), baselineSha:"b".repeat(40), bodyRedacted:false, bodyTruncated:false };
const detail = () => ({ ...source, item:{...issue}, comments:[], page:1, hasMore:false });
const page = () => ({ ...source, items:[{...issue}], page:1, hasMore:false });
const snap = () => snapshot({ project, auth:{required:true,actor:"Fixture manager"} });
const roles = ["product","development","testing"];
const NOTE = "FIXTURE-NOTE-DO-NOT-PROJECT";
const ACTOR = "FIXTURE-OPERATOR-DO-NOT-PROJECT";

function ledger(count, scope = project) {
  const db={workbenchRecords:[]};
  for (const role of roles.slice(0,count)) {
    appendWorkbenchRecord(db, scope, {kind:"review",expectedVersion:0,payload:{role,verdict:"pass",note:NOTE,issueNumber:7,contractHash:issue.contractHash,baselineSha:issue.baselineSha}}, ACTOR, at);
  }
  const read=(history)=>listWorkbenchRecords(db.workbenchRecords,scope,{kind:"review",issueNumber:7,history,page:1,pageSize:20,contractHash:issue.contractHash,baselineSha:issue.baselineSha});
  return {current:read(false),history:read(true)};
}
const unknown = /未核|未确认|待核|无法|不一致|不完整|未完整|读取失败|未提供|未取得|未读取|尚未/;
const ratio = /(?:^|[^\d])([0-3])\s*\/\s*3(?:[^\d]|$)/;
const plain = html => html.replace(/<[^>]+>/g," ").replace(/\s+/g," ").trim();
function summary(html) {
  const section=html.match(/<section\b[^>]*\bdata-review-coverage\b[^>]*>([\s\S]*?)<\/section>/i);
  assert.ok(section,"user-visible role coverage summary is present");
  assert.doesNotMatch(section[1], new RegExp(NOTE+"|"+ACTOR));
  assert.doesNotMatch(section[1], /<(?:button|form|input|textarea)\b/i);
  return plain(section[1]);
}
const countIs=(html,count)=>assert.equal(summary(html).match(ratio)?.[1],String(count));
const unread=html=>{ const s=summary(html); assert.doesNotMatch(s,ratio); assert.match(s,unknown); };

function classic(version, {d=detail(),current=ledger(1).current,stale=false}={}) {
  const state={mode:"live",view:"requirements",presentation:version,authRequired:false,stale,loading:false,refreshing:false,snapshot:snap()};
  state.workbench={...initialWorkbench("requirements"),scope:workbenchScope(state),tab:"github-issues",selected:"7",data:page(),detail:d,reviews:current,requirementSection:"reviews",loadedAt:1};
  return renderShell(state);
}
const shells=["classic","v20"];

function events(){return {addEventListener(){},removeEventListener(){}};}
async function native(t,{d=detail(),current=ledger(1).current,history=ledger(1).history}={}){
  const requests=[];
  const api=createV20Client({fetch:async(path,init)=>{
    const url=new URL(path,"https://fixture.invalid");
    const id=url.pathname.split("/").at(-1);
    assert.equal(init.method,"GET");
    requests.push(id==="records" ? (url.searchParams.get("history")==="1"?"history":"current") : id);
    if(id==="snapshot")return json(snap());
    if(id==="github-issues")return json(page());
    if(id==="github-issue")return json(d);
    if(id==="records")return json(url.searchParams.get("history")==="1"?history:current);
    throw Error("unexpected data read");
  }});
  const storage=memoryStorage();
  const root={...events(),innerHTML:"",ownerDocument:{activeElement:null,documentElement:{dataset:{}}, getElementById:()=>null},querySelector:()=>null,querySelectorAll:()=>[],contains:()=>false};
  const dialog={...events(),open:false,showModal(){},close(){}};
  const app=mountConsole({root,detailDialog:dialog,host:{...events(),localStorage:storage,matchMedia:()=>({matches:false}),location:{hash:"#requirements?record=issues%3Aopen%3A1%3A7%3A1"}},storage,api});
  t.after(()=>app.dispose());
  await app.ready;await tick();await tick();await tick();
  return {html:root.innerHTML,requests};
}

test("legacy and compatible views summarize one current role and disclose unread history",()=>{
  for(const v of shells){
    const html=classic(v);countIs(html,1);
    assert.match(summary(html),/开发/);assert.match(summary(html),/测试/);
    assert.match(summary(html),/历史[^。；]{0,25}(未|尚未|不)/);
  }
});
test("three shells report count zero only for a checked complete empty ledger",async(t)=>{
  const input=ledger(0);
  for(const v of shells)countIs(classic(v,input),0);
  countIs((await native(t,input)).html,0);
  for(const v of shells)unread(classic(v,{current:null}));
});
test("three roles recorded by one actor are not independent signoff or authorization",async(t)=>{
  const input=ledger(3);
  for(const html of [...shells.map(v=>classic(v,input)),(await native(t,input)).html]){
    countIs(html,3);assert.match(summary(html),/不[^。]{0,40}(独立|通过|授权)|仅[^。]{0,15}记录/);
  }
});
test("foreign-scope same version does not count or populate the classic current opinion cards",async(t)=>{
  const input=ledger(1,{...project,id:"fixture-other"});
  for(const html of shells.map(v=>classic(v,input))){
    assert.doesNotMatch(html,new RegExp(NOTE+"|"+ACTOR));unread(html);
  }
  unread((await native(t,input)).html);
});
test("a complete page needs unique roles and exact identity, not a count of delivered rows",()=>{
  for(const alter of [
    c=>({...c,total:2,items:[...c.items,...c.items]}),
    c=>({...c,total:2,pageSize:1,pageCount:2}),
    c=>({...c,items:[{...c.items[0],key:"wrong-key"}]}),
    c=>({...c,items:[{...c.items[0],payload:{...c.items[0].payload,baselineSha:"c".repeat(40)}}]}),
  ])for(const v of shells)unread(classic(v,{current:alter(ledger(1).current)}));
});
test("closed, truncated, alternate Issue source and stale snapshots cannot yield a current ratio",()=>{
  const mutations=[d=>{d.item.state="closed";},d=>{d.item.bodyTruncated=true;},d=>{d.item.bodyRedacted=true;},d=>{d.sync={...d.sync,sourceInstanceId:"github:fixture/other"};},d=>{d.item.number=8;}];
  for(const mutate of mutations)for(const v of shells){const d=detail();mutate(d);unread(classic(v,{d}));}
  for(const v of shells)assert.doesNotMatch(plain(classic(v,{stale:true})),ratio);
});
test("native rejects a newer observed historical version without declaring a ratio",async(t)=>{
  const input=ledger(1);input.history.items=input.history.items.map(r=>({...r,version:r.version+1}));
  unread((await native(t,input)).html);
});
test("native valid summary comes from existing five reads, adds no transport and no actor/note",async t=>{
  const {html,requests}=await native(t,ledger(2));countIs(html,2);
  assert.deepEqual(requests.sort(),["current","github-issue","github-issues","history","snapshot"]);
  assert.match(summary(html),/测试/);
});
test("negative control: neither missing ledger nor invalid response adds a write or action",async t=>{
  const input=ledger(1);input.current={...input.current,total:2,pageSize:1,pageCount:2};
  const {html,requests}=await native(t,input);
  assert.ok(requests.every(name=>["current","history","github-issues","github-issue","snapshot"].includes(name)));
  assert.doesNotMatch(plain(html),/开发已授权|系统批准上线/);
});

test("current records absent from an explicitly complete history do not earn coverage",async t=>{
  for(const setup of ["empty","older-only","same-version-different-digest"]){
    const input=ledger(1);
    if(setup==="empty")input.history=ledger(0).history;
    if(setup==="older-only")input.current.items=input.current.items.map(r=>({...r,version:r.version+1}));
    if(setup==="same-version-different-digest")input.history.items=input.history.items.map(r=>({...r,digest:"c".repeat(64)}));
    const view=await native(t,input);
    unread(view.html);
    assert.equal(view.requests.length,5);
  }
});
test("only a complete historical sequence can contradict absent rows, and an exact match is checkable",async t=>{
  const two=ledger(2);
  const onePageOfTwo={...two.history,items:two.history.items.slice(0,1),page:1,pageCount:2,pageSize:1};
  const incomplete=await native(t,{...two,history:onePageOfTwo});
  countIs(incomplete.html,2);
  assert.match(summary(incomplete.html),/本次读取的历史页|未交叉核对|仅[^。]{0,25}历史页/);
  const full=await native(t,two);
  countIs(full.html,2);
  assert.match(summary(full.html),/比对|核对/);
});
