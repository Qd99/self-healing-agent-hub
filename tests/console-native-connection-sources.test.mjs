import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as settled } from "node:timers/promises";
import { renderConnectionSettings } from "../apps/console/public/connection-views.js";
import { renderShell } from "../apps/console/public/views.js";
import { mountConsole } from "../apps/console/public/v20/app/main.js";
import { workspaceRequests } from "../apps/console/public/v20/app/workspace-resources.js";
import { createV20Client } from "../apps/console/public/v20/api/client.js";
import { json, snapshot, memoryStorage } from "../apps/console/test/helpers/snapshot.mjs";

const toText = html => html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
const service = (html, title) => {
  const start = html.indexOf("<h3>" + title + "</h3>");
  assert.ok(start >= 0, "missing legacy service " + title);
  const next = html.indexOf('<div class="cs-service">', start);
  return html.slice(start, next < 0 ? undefined : next);
};
function state(overrides={}) {
  return { mode: "live", view:"settings", theme:"light", loading:false, snapshot: snapshot(), ...overrides };
}
const src = (j, ci) => snapshot({integrations:{
  jenkins:j === undefined ? {} : {configured:j}, verification:ci === undefined ? {} : {configured:ci},
}});
const eventTarget = () => {
  const handlers = new Map();
  return { addEventListener(k,f) {handlers.set(k,f);}, removeEventListener(k) {handlers.delete(k);},
    fire(k,target) {return handlers.get(k)?.({target,preventDefault(){}});} };
};
async function native(t,s) {
  const calls = [];
  const root={...eventTarget(),ownerDocument:{activeElement:null,documentElement:{dataset:{}},getElementById:()=>null},
    querySelector:()=>null,querySelectorAll:()=>[],contains:()=>false,innerHTML:""};
  const host={...eventTarget(),location:{hash:"#settings"},matchMedia:()=>({matches:false}),localStorage:memoryStorage()};
  const api=createV20Client({fetch: async(raw,opts)=>{
    const path=new URL(raw,"http://fixture.invalid").pathname;
    calls.push([opts.method,path]);
    if(path==="/api/healing/snapshot")return json(s);
    if(path==="/api/feishu/channel" || path==="/api/console/runner")return json({error:{code:"FORBIDDEN",message:"fixture unavailable"}},403);
    throw Error("unexpected synthetic request: "+opts.method+" "+path);
  }});
  const app=mountConsole({root,host,api,storage:memoryStorage(),detailDialog:{...eventTarget(),open:false}});
  t.after(()=>app.dispose());await app.ready;await settled();await settled();
  return {html:root.innerHTML,calls};
}
async function summary(s,sourceState="ready") {
  const {renderConnectionSources}=await import("../apps/console/public/v20/domains/settings/index.js");
  return renderConnectionSources(s,sourceState);
}
function nativeRow(html,href) {
  // Each independent service must have an accessible list/table row, with its own link and status.
  const rows = html.match(/<li\b[^>]*>[\s\S]*?<\/li>|<tr\b[^>]*>[\s\S]*?<\/tr>/g) ?? [];
  const match=rows.filter(row=>row.includes('href="'+href+'"'));
  assert.equal(match.length,1,"a unique row for "+href);
  return toText(match[0]);
}
test("control: legacy settings retains the Jenkins build entry",()=>{
  assert.match(service(renderConnectionSettings(state()),"Jenkins"),/data-view="jenkins"/);
});
test("legacy and compatibility GitHub CI entries navigate to delivery rather than Jenkins",()=>{
  for(const presentation of ["legacy","v20"]){
    const h=renderShell(state({presentation}));
    assert.match(service(h,"Jenkins"),/data-view="jenkins"/);
    assert.match(service(h,"GitHub CI 核验"),/data-view="delivery"/);
    assert.doesNotMatch(service(h,"GitHub CI 核验"),/data-view="jenkins"/);
  }
});
test("native settings mounts the two summaries through the existing route and without new reads or writes",async t=>{
  const {html,calls}=await native(t,src(true,false));
  // Inspect main content, not sidebar links to unrelated sections.
  const body=html.slice(html.indexOf("<main "));
  for(const href of ["#jenkins","#delivery","../#settings"]) assert.ok(body.includes('href="'+href+'"'),href);
  assert.match(body,/Jenkins/);assert.match(body,/GitHub CI/);
  assert.deepEqual(calls.map(x=>x.join(" ")).sort(),["GET /api/console/runner","GET /api/feishu/channel","GET /api/healing/snapshot"]);
});
test("configured and explicitly unconfigured are independent, and neither means connected or CI passed",async()=>{
  for(const [j,ci] of [[true,false],[false,true]]) {
    const html=await summary(src(j,ci));
    const a=nativeRow(html,"#jenkins"),b=nativeRow(html,"#delivery");
    assert.match(a,/Jenkins/);assert.match(b,/GitHub CI/);
    assert.match(a,j?/已配置/:/未配置/);assert.match(b,ci?/已配置/:/未配置/);
    assert.match(j?a:b,/未验证|未核验|未实测/);
    assert.doesNotMatch(a+b,/已连通|CI 已通过|核验通过/);
  }
});
test("absent, null, and nonboolean source declarations remain unknown, not unconfigured",async()=>{
  for(const value of [undefined,null,"true",1]) {
    const html=await summary(src(value,true)); const row=nativeRow(html,"#jenkins");
    assert.match(row,/未提供|未知/);
    assert.doesNotMatch(row,/已配置|未配置/);
    assert.match(nativeRow(html,"#delivery"),/已配置/);
  }
});
test("loading, stale and forbidden render without carrying previous positive configuration claims",async()=>{
  const seen=[];
  for(const [st,word] of [["loading",/读取中|正在读取|加载/],["stale",/陈旧|过期|本次未核实|未核实|未确认/],["forbidden",/无权|权限/]]){
    const html=await summary(src(true,true),st);
    assert.match(toText(html),word);
    assert.doesNotMatch(toText(html),/已配置|已连通|核验通过/);seen.push(toText(html));
  }
  assert.equal(new Set(seen).size,3);
});
test("the service summaries disclose only fixed navigation and configuration metadata",async()=>{
  const s=src(true,false);
  Object.assign(s.integrations.jenkins,{jobName:"fixture-private-job",sourceId:"fixture-ref",baseUrl:"https://fixture.invalid/private-opaque"});
  Object.assign(s.integrations.verification,{repo:"fixture-private/project",message:"fixture-private-message",token:"fixture-private-sentinel"});
  const html=await summary(s);
  assert.doesNotMatch(html,/fixture-private|fixture-ref|fixture\.invalid|private-opaque|<input|<form|data-command=|data-action=/);
  const hrefs=[...html.matchAll(/href="([^"]+)"/g)].map(m=>m[1]).sort();
  assert.deepEqual(hrefs,["#delivery","#jenkins","../#settings"].sort());
});
test("existing settings read plan stays isolated from display-only sources",()=>{
  assert.deepEqual(workspaceRequests({page:"settings"},src(true,true)).map(x=>x.action),["runnerRead","feishuRead"]);
});
