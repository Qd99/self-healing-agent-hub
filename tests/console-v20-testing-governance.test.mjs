import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as settled } from "node:timers/promises";
import { mountConsole } from "../apps/console/public/v20/app/main.js";
import { createV20Client } from "../apps/console/public/v20/api/client.js";
import { workbenchTabs } from "../apps/console/public/workbench-model.js";
import { snapshot, deferred, json, memoryStorage } from "../apps/console/test/helpers/snapshot.mjs";

// Only transport and browser surfaces are simulated here. The actual modern
// shell, router, client, resource loading and HTML renderers are exercised.
const endpoint="/api/healing/workbench/testing-governance", entry="#tests?record=unattended";
const apiPrefix="/api/healing";
const legacy=["/advanced/jobs","/advanced/evidence","/advanced/effects","/workbench/zentao","/workbench/records"].map(p=>apiPrefix+p);
const headings=["独立 QA 作业","证据与副作用","测试报告","禅道用例"];
const project={id:"ui",repo:"qa/mobile",defaultBranch:"main"};
const listScope={projectId:project.id,repo:project.repo};
const ref="qa/mobile#91", id="batch:"+"a".repeat(64);
const row={batchId:id,revision:3,requirementRef:ref,readiness:"needs-input",gapCount:1};
function list(q){
  const page=Number(q.page||1),pageSize=Number(q.pageSize||20),total=pageSize+1;
  const items=page===1?[row,...Array.from({length:pageSize-1},(_,i)=>({...row,
    batchId:"batch:"+(i+1).toString(16).padStart(64,"0"),requirementRef:"REQ-"+(100+i)}))]
    :[{...row,batchId:"batch:"+"b".repeat(64),revision:2,requirementRef:"REQ-NEXT-321"}];
  return {...listScope,items,total,page,pageSize};
}
function detail(){
  const steps=Array.from({length:8},(_,n)=>({step:n+1,items:[]}));
  const src={key:"index",version:1,sourceKey:"ui-index",path:"docs/ui-index.md",decision:"adopted",reason:"已核对索引",
    readState:"full",readBytes:83,injectedBytes:18,startLine:null,endLine:null,blobSha:"b".repeat(40),executionState:"not-run"};
  steps[1].items=[src];
  steps[3].items=[{...src,key:"contract",sourceKey:"contract-note",kind:"fragment",path:"docs/ui-contract.md",
    reason:"仅采纳已登记段落",readState:"section",startLine:17,endLine:19,readBytes:71,injectedBytes:12,
    originBlobRef:"c".repeat(40),originSizeBytes:734,fragmentDigest:"d".repeat(64)}];
  steps[6].externalSources=["zentao-closed-bugs","github-pr-issues","grafana"].map(key=>({key,status:"not-configured"}));
  steps[7].adoptions=[{step:2,key:"index",version:1,decision:"adopted",reason:"已核对索引"}];
  return {...row,projectId:"ui",repo:"qa/mobile",baselineSha:"e".repeat(40),treeSha:"f".repeat(40),
    contractHash:"e".repeat(64),asOf:"2026-12-27",requirementRevision:4,ruleVersion:"1",
    sourceDigest:"1".repeat(64),ledgerDigest:"2".repeat(64),knowledgeDigest:"3".repeat(64),planDigest:"4".repeat(64),
    steps,gaps:[{step:3,key:"story",required:true,reason:"尚缺模块验收约定"}],cases:[],executionReceipt:null,cleanupReceipt:null};
}
function events(){
  const f=new Map();return {addEventListener:(k,v)=>f.set(k,v),removeEventListener:k=>f.delete(k),
    fire:(k,o={})=>f.get(k)?.({target:o,preventDefault(){}})};
}
const idle=async()=>{await settled();await settled();};
const txt=s=>s.replace(/<[^>]*>/g," ").replace(/\s+/g," ").trim();
const controls=html=>Array.from(html.matchAll(/<(a|button)\b([^>]*)>([\s\S]*?)<\/\1>/gi),m=>{
  const attrs=Object.fromEntries(Array.from(m[2].matchAll(/([\w:-]+)="([^"]*)"/g),x=>[x[1],x[2].replace(/&amp;/g,"&")]));
  return {tag:m[1],attrs,label:txt(m[3])+" "+(attrs["aria-label"]||"")+" "+(attrs.title||"")};
});

const nativeAttrs=source=>Object.fromEntries(Array.from(source.matchAll(/([\w:-]+)="([^"]*)"/g),m=>[m[1],m[2].replace(/&amp;/g,"&")]));
const nativeOptions=html=>Array.from(html.matchAll(/<select\b([^>]*)>([\s\S]*?)<\/select>/gi),m=>{
  const selectAttrs=nativeAttrs(m[1]);return Array.from(m[2].matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/gi),o=>{
    const oa=nativeAttrs(o[1]);return {tag:"option",attrs:selectAttrs,optionAttrs:oa,value:oa.value??txt(o[2]),label:txt(o[2])};
  });
}).flat();

async function mounted(t,{flag,hash="#tests",response}={}){
  const log=[],snap=snapshot({project,
    capabilities:flag===undefined?{}:{testingGovernanceRead:flag}});
  const root={...events(),innerHTML:"",ownerDocument:{activeElement:null,documentElement:{dataset:{}},getElementById:()=>null},
    contains:()=>false,querySelector:()=>null,querySelectorAll:()=>[]};
  const host={...events(),location:{hash},localStorage:memoryStorage(),matchMedia:()=>({matches:false})};
  const dialog={...events(),innerHTML:"",open:false,showModal(){this.open=true;},close(){this.open=false;}};
  const api=createV20Client({fetch:async(path,init)=>{
    const u=new URL(path,"http://fixture.invalid"),q=Object.fromEntries(u.searchParams);
    const rec={path:u.pathname,method:init.method,q};log.push(rec);
    if(init.method!=="GET")return json({error:{message:"只读测试"}},405);
    if(rec.path===apiPrefix+"/snapshot")return json(snap);
    if(rec.path===endpoint)return response?response(q):json(q.batchId?detail():list(q));
    if(legacy.includes(rec.path))return json({items:[],total:0,page:Number(q.page||1),pageSize:20,pageCount:1,hasMore:false});
    return json({error:{code:"NOT_FOUND",message:"无此业务资料"}},404);
  }});
  const app=mountConsole({root,detailDialog:dialog,host,api,storage:memoryStorage()});t.after(()=>app.dispose());
  await app.ready;await idle();
  const select=async(hash)=>{host.location.hash=hash;host.fire("hashchange");await idle();};
  const html=()=>root.innerHTML;
  const main=()=>html().match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)?.[1]??"";
  async function activate(c){
    assert.ok(c,"expected visible navigation control");
    if(c.tag==="option"){
      const ds=attrs=>Object.fromEntries(Object.entries(attrs).filter(([k])=>k.startsWith("data-")).map(([k,v])=>[k.slice(5).replace(/-([a-z])/g,(_,x)=>x.toUpperCase()),v]));
      const option={value:c.value,textContent:c.label,dataset:ds(c.optionAttrs),getAttribute:k=>c.optionAttrs[k]??null};
      const el={tagName:"SELECT",id:c.attrs.id??"",name:c.attrs.name??"",value:c.value,selectedOptions:[option],dataset:ds(c.attrs),
        getAttribute:k=>c.attrs[k]??null,closest(selector){const k=selector.match(/\[([\w-]+)/)?.[1];return k&&Object.hasOwn(c.attrs,k)?el:null;}};
      root.fire("input",el);root.fire("change",el);await idle();return;
    }
    if(c.tag==="a"&&c.attrs.href){await select(new URL(c.attrs.href,"http://fixture.invalid/v20/").hash);return;}
    const dataset=Object.fromEntries(Object.entries(c.attrs).filter(([k])=>k.startsWith("data-")).map(([k,v])=>[
      k.slice(5).replace(/-([a-z])/g,(_,x)=>x.toUpperCase()),v]));
    const node={dataset,tagName:c.tag.toUpperCase(),disabled:false,getAttribute:k=>c.attrs[k]??null,
      closest(selector){const k=selector.match(/\[([\w-]+)/)?.[1];return k&&Object.hasOwn(c.attrs,k)?node:null;}};
    root.fire("click",node);await idle();
  }
  async function pageFilter(value) {
    const attrs=Array.from(main().matchAll(/<input\b([^>]*)>/gi),m=>nativeAttrs(m[1]))
      .find(a=>/本页|当前页/.test((a["aria-label"]??"")+" "+(a.placeholder??""))||a.type==="search");
    assert.ok(attrs,"local current-page search input");
    const ds=Object.fromEntries(Object.entries(attrs).filter(([k])=>k.startsWith("data-")).map(([k,v])=>
      [k.slice(5).replace(/-([a-z])/g,(_,x)=>x.toUpperCase()),v]));
    const node={tagName:"INPUT",type:attrs.type??"text",id:attrs.id??"",name:attrs.name??"",value,dataset:ds,
      getAttribute:k=>attrs[k]??null,closest(s){const k=s.match(/\[([\w-]+)/)?.[1];return k&&Object.hasOwn(attrs,k)?node:null;}};
    root.fire("input",node);await idle();
  }
  return {log,html,main,select,activate,pageFilter,hash:()=>host.location.hash,all:()=>[...controls(main()),...nativeOptions(main())],idle};
}
const data=h=>h.log.filter(r=>r.path!==apiPrefix+"/snapshot");
const noWrites=h=>assert.ok(h.log.every(r=>r.method==="GET"));
function oldPage(h,page){
  const html=h.main(),idx=headings.map(label=>html.indexOf(label));
  assert.ok(idx.every((n,i)=>n>=0&&(i===0||n>idx[i-1])));
  const reads=data(h);assert.deepEqual(reads.map(r=>r.path).sort(),[...legacy].sort());
  assert.ok(reads.every(r=>Number(r.q.page)===page));noWrites(h);
}
const governanceOnly=h=>{const reads=data(h);assert.ok(reads.length>0);assert.ok(reads.every(r=>r.path===endpoint));noWrites(h);};

test("legacy seven tabs and default modern numeric pagination stay unchanged when capability is absent or off",async t=>{
  assert.deepEqual(workbenchTabs.tests,[["zentao","禅道用例"],["case-map","用例映射"],["test-plan","测试计划"],
    ["test-run","执行报告"],["advanced-jobs","独立执行"],["advanced-evidence","质量门禁"],["advanced-effects","禅道回写"]]);
  for(const [flag,hash,page] of [[undefined,"#tests",1],[false,"#tests?record=2",2]]){
    const h=await mounted(t,{flag,hash});oldPage(h,page);assert.ok(!h.html().includes("无人值守测试"));
  }
});

test("when enabled the existing page keeps four panels and five requests and adds exactly one ordinary main-content link",async t=>{
  const h=await mounted(t,{flag:true});oldPage(h,1);
  const links=h.all().filter(c=>c.tag==="a"&&/无人值守测试/.test(c.label));
  assert.equal(links.length,1);assert.equal(new URL(links[0].attrs.href,"http://fixture.invalid/v20/").hash,entry);
  assert.equal(controls(h.html()).filter(c=>/无人值守测试/.test(c.label)).length,1);
  h.log.length=0;await h.activate(links[0]);governanceOnly(h);assert.match(h.main(),/qa\/mobile#91/);
});

test("direct governance deep link reads only the saved local list and no old sources",async t=>{
  const h=await mounted(t,{flag:true,hash:entry});governanceOnly(h);
  assert.equal(data(h).length,1);assert.equal(data(h).filter(r=>!r.q.batchId).length,1);
  assert.match(txt(h.main()),/qa\/mobile#91/);
  assert.match(txt(h.main()),/待补|缺口|需补|待输入|资料不足|needs-input/i);
  assert.doesNotMatch(h.main(),/独立 QA 作业|data-command=/);
});

test("an empty local ledger, pending request and a failed request have different observable states",async t=>{
  const pending=deferred();t.after(()=>pending.resolve(json({...listScope,items:[],total:0,page:1,pageSize:20})));
  const h=await mounted(t,{flag:true,hash:entry,response:()=>pending.promise});
  assert.match(txt(h.main()),/正在|读取中|加载中/);
  pending.resolve(json({...listScope,items:[],total:0,page:1,pageSize:20}));await h.idle();governanceOnly(h);
  assert.match(txt(h.main()),/暂无|没有|尚无|无已保存/);
  const failed=await mounted(t,{flag:true,hash:entry,response:()=>json({error:{code:"READ_FAILED",message:"读取未完成"}},503)});
  governanceOnly(failed);assert.match(txt(failed.main()),/读取失败|加载失败|无法读取|读取未完成|暂不可用/);
});

test("a selected list row loads its exact saved revision and presents evidence without a fabricated run verdict",async t=>{
  const h=await mounted(t,{flag:true,hash:entry});
  const c=h.all().find(c=>c.label.includes(ref))??h.all().find(c=>/查看|详情/.test(c.label));
  await h.activate(c);
  assert.ok(h.log.some(r=>r.path===endpoint&&r.q.batchId===id&&r.q.revision==="3"));governanceOnly(h);
  const panels=[h.main()];
  for(const name of localTabs){await flip(h,name);panels.push(h.main());}
  const out=txt(panels.join(" "));
  for(const value of ["c".repeat(40),"d".repeat(64),"e".repeat(40),"f".repeat(40),"e".repeat(64),
    ...["1","2","3","4"].map(ch=>ch.repeat(64))]) assert.ok(out.includes(value),"complete evidence fingerprint is reachable: "+value);
  for(const label of ["docs/ui-index.md","docs/ui-contract.md","尚缺模块验收约定","71","12","17","19"])
    assert.ok(out.includes(label), "missing projected evidence: "+label);
  const markup=panels.join(" ");
  const eightItems=[...markup.matchAll(/<ol\b[^>]*>([\s\S]*?)<\/ol>/gi)]
    .some(m=>(m[1].match(/<li\b/gi)||[]).length===8);
  const explicitSteps=[...markup.matchAll(/data-(?:[\w-]*-)?step="([1-8])"/g)].map(m=>m[1]);
  assert.ok(eightItems||explicitSteps.join("").includes("12345678")||
    [1,2,3,4,5,6,7,8].every(n=>new RegExp("第\\s*"+n+"\\s*步|步骤\\s*"+n+"(?:\\D|$)").test(out)),
    "all eight evidence steps must be distinguishable");
  assert.match(out,/全文/);assert.match(out,/片段|节选/);
  assert.match(out,/禅道|zentao/i);assert.match(out,/GitHub/i);assert.match(out,/Grafana/i);
  assert.match(out,/未配置|not-configured/);assert.match(out,/执行/);assert.match(out,/清理/);
  assert.match(out,/未取得|未记录|无回执|未知/);assert.doesNotMatch(out,/测试已通过|执行成功|CI 已通过|清理成功/);
  const back=h.all().find(c=>/清除选择|取消选择|清空选择|请选择批次|选择批次|不选择批次|返回列表|返回批次|收起详情|回到列表/.test(c.label));
  await h.activate(back);assert.match(txt(h.main()),/qa\/mobile#91/);assert.ok(!h.main().includes("docs/ui-contract.md"));
});

test("next page is local pagination and a late response cannot replace the old tests page after return",async t=>{
  const pending=deferred();t.after(()=>pending.resolve(json(list({page:2,pageSize:20}))));
  const h=await mounted(t,{flag:true,hash:entry,response:q=>q.page==="2"?pending.promise:json(list(q))});
  const next=h.all().find(c=>/下一页|下页|下一批|Next/i.test(c.label));
  await h.activate(next);assert.ok(data(h).some(r=>r.path===endpoint&&r.q.page==="2"));governanceOnly(h);
  await h.select("#tests");pending.resolve(json(list({page:2,pageSize:20})));await h.idle();
  for(const title of headings)assert.ok(h.main().includes(title));assert.ok(!h.main().includes("REQ-NEXT-321"));noWrites(h);
});

test("a disabled direct link cannot quietly load the governance endpoint",async t=>{
  const h=await mounted(t,{flag:false,hash:entry});
  assert.equal(data(h).some(r=>r.path===endpoint),false);assert.ok(!h.main().includes("qa/mobile#91"));noWrites(h);
});

const exact=(n=3,page=1,batch=id)=>entry+(page===1?"":"&page="+page)+"&batchId="+encodeURIComponent(batch)+"&revision="+n;
const pagesAndRevisions=h=>data(h).map(x=>x.q).sort((a,b)=>Number(!!a.batchId)-Number(!!b.batchId));
const localTabs=[/待补|资料状态|缺口/,/八步|依据/,/执行回执|用例与回执|运行回执/];
async function flip(h,re){
  const before=h.log.length,hash=h.hash(),c=h.all().find(c=>c.attrs.role==="tab"&&re.test(c.label));
  assert.ok(c,"C local evidence panel control "+re);await h.activate(c);
  assert.equal(h.hash(),hash,"evidence tabs do not change route");
  assert.equal(h.log.length,before,"local evidence tabs must not fetch again");
}
test("C starts with one current list page, an empty selection prompt and no detail prefetch",async t=>{
  const h=await mounted(t,{flag:true,hash:entry});
  governanceOnly(h);assert.deepEqual(pagesAndRevisions(h),[{page:"1",pageSize:"20"}]);
  assert.ok(h.all().some(c=>c.label.includes(ref)));
  assert.match(txt(h.main()),/选择.{0,12}批次|尚未选择|未选择批次/);
  assert.ok(!h.main().includes("docs/ui-index.md"));
});
test("C deep link reads the source page plus the exact historical revision, without auto-paging",async t=>{
  const h=await mounted(t,{flag:true,hash:exact(2,2),response:q=>json(q.batchId
    ?{...detail(),revision:2,gaps:[{key:"old",reason:"历史版本二独有的资料说明",required:true,step:3}]}:list(q))});
  governanceOnly(h);assert.deepEqual(pagesAndRevisions(h),[{page:"2",pageSize:"20"},{batchId:id,revision:"2"}]);
  assert.match(txt(h.main()),/REQ-NEXT-321/);assert.match(gapRowParts(h.main(),"old","历史版本二独有的资料说明").raw,/历史版本二独有的资料说明/);
  const back=h.all().find(c=>/清除选择|取消选择|清空选择|请选择批次|选择批次|不选择批次|返回列表|返回批次|收起详情|回到列表/.test(c.label));
  await h.activate(back);assert.equal(h.hash(),entry+"&page=2");
  assert.match(txt(h.main()),/REQ-NEXT-321/);assert.doesNotMatch(txt(h.main()),/历史版本二独有的资料说明/);
});
test("C keeps a healthy list selectable when the exact detail is still pending or unavailable",async t=>{
  const gate=deferred(),failed=()=>json({error:{code:"READ_FAILED",message:"该版本暂未读取成功"}},503);
  t.after(()=>gate.resolve(failed()));
  const h=await mounted(t,{flag:true,hash:exact(),response:q=>q.batchId?gate.promise:json(list(q))});
  assert.ok(h.all().some(c=>c.label.includes("REQ-100")),"independent list renders before detail settles");
  assert.match(txt(h.main()),/正在|读取中|加载中/);gate.resolve(failed());await h.idle();
  assert.ok(h.all().some(c=>c.label.includes("REQ-100")));assert.match(txt(h.main()),/读取失败|加载失败|无法读取|暂未读取成功|暂不可用/);
  governanceOnly(h);
});
test("C retains exact detail when the companion list alone fails",async t=>{
  const h=await mounted(t,{flag:true,hash:exact(),response:q=>q.batchId?json(detail()):json({error:{code:"READ_FAILED",message:"批次列表暂未取得"}},503)});
  assert.deepEqual(pagesAndRevisions(h),[{page:"1",pageSize:"20"},{batchId:id,revision:"3"}]);
  assert.match(txt(h.main()),/尚缺模块验收约定/);
  assert.match(txt(h.main()),/读取失败|加载失败|无法读取|暂未取得|暂不可用/);governanceOnly(h);
});
test("C keeps the last legitimate selection when a slower previous row finally responds",async t=>{
  const first=deferred(),second="batch:"+"b".repeat(64),old={...detail(),gaps:[{key:"old",reason:"首批次的迟到回执",required:true,step:4}]};
  t.after(()=>first.resolve(json(old)));
  const h=await mounted(t,{flag:true,hash:entry,response:q=>!q.batchId?json(list(q)):q.batchId===id?first.promise:
    json({...detail(),batchId:second,revision:2,requirementRef:"REQ-NEXT-321",gaps:[{key:"fresh",reason:"新批次独有资料",required:true,step:4}]})});
  await h.select(exact());await h.select(exact(2,2,second));await h.idle();
  assert.match(txt(h.main()),/新批次独有资料/);first.resolve(json(old));await h.idle();
  assert.match(txt(h.main()),/新批次独有资料/);assert.doesNotMatch(txt(h.main()),/首批次的迟到回执/);
  assert.ok(h.all().some(c=>c.label.includes("REQ-NEXT-321")));governanceOnly(h);
  const name=nativeAttrs(h.main().match(/<article\b([^>]*)>/i)?.[1]??"")["aria-label"]??"";
  assert.ok(name.includes("REQ-NEXT-321")&&/版本\s*2|v2/.test(name)&&!name.includes(ref),"current accessible identity is the second record at revision 2, not the late first record");
});
test("C navigating to another page deselects detail and does not prefetch another revision",async t=>{
  const h=await mounted(t,{flag:true,hash:exact()});
  const next=h.all().find(c=>/下一页|下页|下一批|Next/i.test(c.label));assert.ok(next);
  h.log.length=0;await h.activate(next);assert.equal(h.hash(),entry+"&page=2");governanceOnly(h);
  assert.deepEqual(pagesAndRevisions(h),[{page:"2",pageSize:"20"}]);assert.match(txt(h.main()),/REQ-NEXT-321/);
  assert.doesNotMatch(txt(h.main()),/尚缺模块验收约定/);
});

function c2Sample() {
  const v=detail();v.gapCount=3;v.steps[3].items=[];
  v.gaps=[
    {step:3,key:"story",required:true,reason:"尚缺模块验收约定"},
    {step:5,key:"decision",required:true,reason:"未找到适用决定"},
    {relationKey:"copy",reason:"合成复制规则待核对"},
  ];
  v.cases=[1,2].map(i=>({caseId:"case:"+String(i).repeat(64),caseVersion:i,semanticDigest:String(i+2).repeat(64),
    relationKey:i===1?"copy":"query",knowledgeRef:{key:i===1?"copy":"query",version:i,contentDigest:String(i+4).repeat(64)}}));
  return v;
}
const tabsOnly=h=>h.all().filter(c=>c.attrs.role==="tab");
const numbers=s=>Array.from(s.matchAll(/[0-9]+/g),m=>Number(m[0]));
test("C2 top controls explicitly identify the current-page filter and batch switching",async t=>{
  const h=await mounted(t,{flag:true,hash:entry});
  governanceOnly(h);assert.deepEqual(pagesAndRevisions(h),[{page:"1",pageSize:"20"}]);
  const s=h.main();
  assert.match(s,/本页.{0,20}(?:筛选|匹配|搜索)|(?:筛选|匹配|搜索).{0,20}本页/);
  assert.ok(/<select\b|role="(?:combobox|listbox)"|aria-haspopup="(?:listbox|dialog|menu|true)"/.test(s),"operable compact batch chooser");
  assert.ok(!s.includes("docs/ui-contract.md"),"do not silently auto-select a detail");
  assert.ok(!s.includes("返回列表"),"the compact toolbar, not a duplicate list-return link, owns selection");
});
test("C2 counters reflect exact gaps, recorded evidence slots and separate execution receipts",async t=>{
  const v=c2Sample(),h=await mounted(t,{flag:true,hash:exact(),response:q=>json(q.batchId?v:list(q))});
  const tabs=tabsOnly(h),by=re=>tabs.find(c=>re.test(c.label));assert.equal(tabs.length,3);
  // Ignore accessible-name duplication while requiring the numerical values of each distinct tab.
  assert.ok(numbers(by(/待补|资料状态|缺口/).label).includes(3),"three actual recorded gaps");
  assert.match(by(/八步|依据/).label,/4\s*\/\s*8/,"frozen request, real index item, not-configured tracking slot and adoption slot = four recorded positions, not stages passed");
  assert.ok(numbers(by(/执行回执|用例与回执|运行回执/).label).includes(0),"no receipts even though there are two saved design cases");
  const before=h.log.length,hash=h.hash();
  await h.activate(by(/执行回执|用例与回执|运行回执/));
  const out=txt(h.main());
  for(const c of v.cases) assert.ok(out.includes(c.caseId),"saved case identity remains available despite no run");
  assert.match(out,/执行/);assert.match(out,/清理/);assert.doesNotMatch(out,/已执行成功|已清理成功|本批测试已通过/);
  assert.equal(h.log.length,before);assert.equal(h.hash(),hash);
});
test("C2 local gap explanation preserves original reason and source key without an external link",async t=>{
  const v=c2Sample(),h=await mounted(t,{flag:true,hash:exact(),response:q=>json(q.batchId?v:list(q))});
  const before=h.log.length,hash=h.hash();const inspect=h.all().filter(c=>/查看|依据|详情|定位|说明|原因/.test(c.label)&&c.attrs.role!=="tab");
  const fold=Array.from(h.main().matchAll(/<summary\b[^>]*>([\s\S]*?)<\/summary>/gi),m=>txt(m[1])).filter(s=>/查看|依据|详情|定位|说明|原因/.test(s));
  assert.ok(inspect.length+fold.length>=3,"each recorded gap has a local explanation control");
  for(const control of inspect) if(control.attrs.href) assert.ok(!/^(?:https?:|\/\/)/i.test(control.attrs.href),"no unconfigured external destination");
  const out=txt(h.main());for(const item of v.gaps){assert.ok(out.includes(item.reason));assert.ok(out.includes(item.key??item.relationKey));}
  assert.equal(h.log.length,before);assert.equal(h.hash(),hash);
});

test("C2 filtering only this page does not throw away a legitimate historical selection or change the server total",async t=>{
  const v={...detail(),revision:2,gaps:[{key:"story",step:3,required:true,reason:"历史修订二正在阅读的约定"}]};
  const h=await mounted(t,{flag:true,hash:exact(2),response:q=>q.batchId?json(v):json(list(q))});
  const hash=h.hash(),before=h.log.length;await h.pageFilter("REQ-101");
  const out=txt(h.main());assert.match(gapRowParts(h.main(),"story","历史修订二正在阅读的约定").raw,/历史修订二正在阅读的约定/);assert.match(out,/REQ-101/);
  assert.ok(!h.all().some(c=>c.label.includes("REQ-115")),"nonmatching current-page entry is not a selectable match");
  assert.ok(!/共\s*1\s*个批次/.test(out),"one filtered match is not a new server total");
  assert.equal(h.hash(),hash);assert.equal(h.log.length,before);noWrites(h);
  await h.pageFilter("");assert.match(txt(h.main()),/REQ-115/);assert.match(gapRowParts(h.main(),"story","历史修订二正在阅读的约定").raw,/历史修订二正在阅读的约定/);
  assert.equal(h.hash(),hash);assert.equal(h.log.length,before);
});
test("C2 no invented zero counts for a selected detail that is still loading",async t=>{
  const gate=deferred();t.after(()=>gate.resolve(json(c2Sample())));
  const h=await mounted(t,{flag:true,hash:exact(),response:q=>q.batchId?gate.promise:json(list(q))});
  assert.match(txt(h.main()),/正在|加载中|读取中|—/);
  for(const c of tabsOnly(h)) assert.doesNotMatch(c.label,/(?:^|\D)0(?:\D|$)/,"unread detail is not a 0-count receipt");
  gate.resolve(json(c2Sample()));await h.idle();const ready=tabsOnly(h);
  assert.ok(ready.some(c=>/4\s*\/\s*8/.test(c.label)),"counts become measurable only after the exact detail arrives");
});

test("C2 known Step 3 gap says where to check without claiming a path; unmapped gap stays neutral",async t=>{
  const v=detail();v.gaps=[
    {step:3,key:"story",required:true,reason:"未取得已登记的 approved-requirement 来源"},
    {relationKey:"unmapped-key",reason:"合成资料尚不齐全"}];
  v.gapCount=v.gaps.length;const h=await mounted(t,{flag:true,hash:exact(),response:q=>json(q.batchId?v:list(q))});
  const entries=[...h.main().matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/g)].map(m=>m[1]);
  const primary=li=>txt(li.replace(/<details\b[\s\S]*?<\/details>/gi,""));
  const known=entries.find(s=>txt(s).includes(v.gaps[0].reason));
  const other=entries.find(s=>txt(s).includes(v.gaps[1].reason));
  assert.ok(known&&other,"the two raw causes stay reachable in the local evidence of the respective gap");
  assert.ok(gapRowParts(h.main(),"story",v.gaps[0].reason).raw.includes("story"));
  assert.ok(gapRowParts(h.main(),"unmapped-key",v.gaps[1].reason).raw.includes("unmapped-key"));
  assert.match(known,/<summary[^>]*>[\s\S]*?查看/);assert.match(other,/<summary[^>]*>[\s\S]*?查看/);
  const k=primary(known),u=primary(other);assert.match(k,/产品|需求/);
  assert.ok(/核对|对照|查阅|检查|确认|查看/.test(k)&&/冻结.{0,8}需求|需求原文/.test(k)&&/产品.{0,8}(?:资料|需求|文档|记录)/.test(k),
    "visible next step must guide the reader to the frozen requirement and authorized product material, not merely translate the missing key: "+k);
  assert.doesNotMatch(k+u,/docs\/|https?:\/\/|已补齐|已完成审核/);
  assert.doesNotMatch(u,/冻结需求|产品文档|架构决定|已定位文件|岗位负责人/,"unknown gap has no invented remedy/source/owner");
  noWrites(h);
});

function gapRowParts(markup,key,reason) {
  // Markup reachability: real Chrome separately operates each native disclosure.
  for(const m of markup.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)){
    const row=m[1],folds=[...row.matchAll(/<details\b([^>]*)>([\s\S]*?)<\/details>/gi)];
    for(const fold of folds){
      const summary=fold[2].match(/<summary\b[^>]*>([\s\S]*?)<\/summary>/i);
      if(!summary || !/查看/.test(txt(summary[1])))continue;
      const raw=txt(fold[2].replace(summary[0],""));
      if(raw.includes(reason)&&raw.includes(key))return {row,raw,summary:txt(summary[1]),attrs:fold[1],
        compact:txt(row.replace(fold[0],summary[0]).replace(/<span\b[^>]*class="[^"]*sr-only[^"]*"[^>]*>[\s\S]*?<\/span>/gi,""))};
    }
  }
  assert.fail("exact revision must put both original reason and key into 查看 for this gap: "+key);
}
const compactText=html=>txt(html.replace(/<[^>]+\bclass="[^"]*(?:sr-only|visually-hidden)[^"]*"[^>]*>[\s\S]*?<\/[^>]+>/gi,""));
test("C3 shows one route heading only on the enabled unattended page and preserves adjacent ordinary header",async t=>{
  const h=await mounted(t,{flag:true,hash:exact()});
  const hs=[...h.main().matchAll(/<h([1-6])\b([^>]*)>([\s\S]*?)<\/h\1>/gi)]
    .filter(m=>!/\bhidden\b|sr-only|visually-hidden/.test(m[2])).map(m=>({level:m[1],s:compactText(m[3])}));
  assert.ok(hs.some(x=>x.level==="1"&&/无人值守测试/.test(x.s)),"the one route title belongs to the existing page heading");
  assert.equal(hs.filter(x=>/无人值守测试/.test(x.s)).length,1);
  assert.ok(!hs.some(x=>x.s===ref||/^(缺少的资料|资料缺口|精确修订.*只读)$/.test(x.s)),"no second card title or gap section heading");
  assert.doesNotMatch(txt(h.main()),/独立 QA、测试用例与报告|查看已保存的测试批次、资料缺口与回执/);
  assert.ok(h.all().some(c=>/刷新/.test(c.label)),"real refresh stays available");
  await h.select("#tests");assert.match(h.main(),/<h1\b[^>]*>\s*测试\s*<\/h1>/);assert.match(txt(h.main()),/独立 QA、测试用例与报告/);
});
test("C3 concise gap rows keep original reason and key exclusively inside their own closed 查看",async t=>{
  const v=detail();v.gaps=[{step:3,key:"story",required:true,reason:"合成旧版批准需求原始说明逐字保留"},
    {relationKey:"neutral-source-flag",reason:"合成供应约定三段信息尚待核实"}];v.gapCount=v.gaps.length;
  const h=await mounted(t,{flag:true,hash:exact(),response:q=>json(q.batchId?v:list(q))});
  for(const [i,g] of v.gaps.entries()){
    const row=gapRowParts(h.main(),g.key??g.relationKey,g.reason);
    assert.doesNotMatch(row.attrs,/\bopen\b/);assert.ok(!row.compact.includes(g.reason),"default row is not the raw explanation: "+g.reason);
    assert.ok(!row.compact.includes(g.key??g.relationKey));assert.match(row.compact,/查看/);
    if(i===0){assert.match(row.compact,/核对|查阅|对照/);assert.match(row.compact,/冻结.{0,5}需求|需求原文/);assert.match(row.compact,/产品文档|产品资料/);}
    else{assert.match(row.compact,/核对.{0,4}原始记录|查阅.{0,4}原始记录/);assert.doesNotMatch(row.compact,/产品文档|架构决策|负责人|docs\//);}
  }
});
test("C3 off-page historical revision has a single visible requirement identity and a keyboard focus target",async t=>{
  const v={...detail(),revision:2,requirementRef:"qa/mobile#91"};
  const h=await mounted(t,{flag:true,hash:exact(2,2),response:q=>json(q.batchId?v:list(q))});
  assert.deepEqual(pagesAndRevisions(h),[{page:"2",pageSize:"20"},{batchId:id,revision:"2"}]);
  const html=h.main();
  // Only the selected option is visible while the top picker is closed. A
  // hidden fallback in the raw footer is not a visible identity.
  const optBody=[...html.matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/gi)].filter(m=>/\bselected\b/.test(m[1])).map(m=>txt(m[2])).join(" ");
  const summary=html.match(/<dl\b[^>]*(?:gov-strip|批次摘要)[^>]*>([\s\S]*?)<\/dl>/i)?.[1]??"";
  const visible=optBody+" "+compactText(summary);
  assert.equal(visible.split(v.requirementRef).length-1,1,"the exact requirement identity belongs once in selected control or summary, not a duplicate card heading or hidden footer");
  assert.match(visible,/版本\s*2|v2|修订\s*2/);
  assert.ok(/<[^>]+id="gov-detail-title"[^>]*tabindex="-1"|<[^>]+tabindex="-1"[^>]*id="gov-detail-title"/i.test(html),"existing focus handoff still has a native target");
});
test("C3 local 查看 belongs to the requested revision, never an older row substituted by latest",async t=>{
  const originals={2:"历史修订二专属原始记录",3:"当前修订三专属原始记录"};
  const h=await mounted(t,{flag:true,hash:exact(2,2),response:q=>q.batchId?json({...detail(),revision:Number(q.revision),
    gaps:[{step:3,key:"story",required:true,reason:originals[q.revision]}]}):json(list(q))});
  for(const [rev,other] of [[2,3],[3,2]]){
    if(rev===3)await h.select(exact(3));
    const row=gapRowParts(h.main(),"story",originals[rev]);
    assert.ok(!row.compact.includes(originals[rev]));assert.ok(row.raw.includes(originals[rev]));
    assert.ok(!h.main().includes(originals[other]));
  }
  governanceOnly(h);
});

test("C3 gap ordinals label the recorded rows in order for five gaps and beyond nine",async t=>{
  const base=[
    {step:3,key:"story",reason:"当前修订的产品资料原始原因",required:true},
    {step:5,key:"decision",reason:"当前修订的决策资料原始原因",required:true},
    {step:6,key:"tests",reason:"当前修订的用例资料原始原因",required:true},
    {step:7,key:"history",reason:"当前修订的历史资料原始原因",required:true},
    {relationKey:"copy",reason:"当前修订的复制资料原始原因"},
  ];
  for(const gaps of [base,[...base,...Array.from({length:6},(_,i)=>({
    step:3,key:"additional-story-"+String.fromCharCode(97+i),reason:"追加资料原始原因"+String.fromCharCode(97+i),required:true}))]]){
    const v={...detail(),gaps,gapCount:gaps.length};
    const h=await mounted(t,{flag:true,hash:exact(),response:q=>json(q.batchId?v:list(q))});
    const o=gaps.map(g=>gapRowParts(h.main(),g.key??g.relationKey,g.reason));
    // Compare ordinal and identity on the same actual rendered row, not just an unrelated count elsewhere.
    assert.ok(o.every((r,i)=>i===0||h.main().indexOf(o[i-1].row)<h.main().indexOf(r.row)));
    for(const [i,r] of o.entries()){
      assert.doesNotMatch(r.attrs,/\bopen\b/);assert.ok(!r.compact.includes(gaps[i].reason));
      assert.match(r.summary,/查看/);assert.match(r.compact,/核对|查阅|对照/);
    }
    assert.doesNotMatch(txt(h.main()),/精确修订\s*·\s*只读/);
    assert.deepEqual(o.map(r=>r.compact.match(/(?:^|\s)([0-9]{2,})(?=\s|[.、:：])/u)?.[1]??null),
      gaps.map((_,i)=>String(i+1).padStart(2,"0")),"ordinal and row identity must follow this selected revision, including 10 and 11");
    governanceOnly(h);
  }
});
