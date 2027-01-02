import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { resolvePinnedSources } from "../apps/healing-hub/src/testing-governance-source-adapter.mjs";
import { buildSourceLedger } from "../apps/healing-hub/src/testing-governance-sources.mjs";

const sha = (a, s) => createHash(a).update(s).digest("hex");
const pin = {projectId:"fixture-orders",repo:"example/orders",baselineSha:"b".repeat(40),treeSha:"c".repeat(40)};
const request = { ...pin,requirementRef:"REQ-17",revision:"2",title:"查看订单",
  contractHash:"a".repeat(64),ruleVersion:"1",asOf:"2026-12-12",allowedPaths:["docs/"],
  budget:{perFileBytes:256,totalReadBytes:1024,contextBytes:512} };
const file = (sourceKey,key,version,content,meta={}) => {
  const n = Buffer.byteLength(content);
  return {sourceKey,businessKeys:[key],version,path:"docs/"+sourceKey+".md",byteLength:n,
    contentDigest:sha("sha256",content),blobSha:sha("sha1",Buffer.concat([Buffer.from("blob "+n+"\0"),Buffer.from(content)])),
    date:"2026-12-01",status:"approved",...meta};
};
const slot = (step,key,mode,sourceKeys,keywords=[]) =>
  ({step,key,mode,sourceKeys,keywords,required:true,template:"orders",priority:1});
function reader(files,bodies) {
  const calls = [];
  return {calls, impl:{...pin,files,async read(id) {
    calls.push(id);
    const text=bodies[id]; assert.equal(typeof text,"string","must be a fixture with readable ordinary text");
    return Buffer.from(text,"utf8");
  }}};
}
const findGaps = (out,step,key) => out.gaps.filter(g=>g.step === step && g.key === key);
const adopted = (l,n) => l.steps.find(s=>s.step === n).items.filter(i=>i.decision === "adopted");

test("a future large ADR remains visible metadata without preventing today's small approved rule", async () => {
  const key = "display-order", body = "按建单日期排序。";
  const v1 = file("ordering-v1",key,1,body);
  // The second revision exists in the pinned manifest, is not yet effective
  // and has no body in this fixture. Both revisions describe the same rule.
  const v2 = {sourceKey:"ordering-v2",businessKeys:[key],version:2,path:"docs/ordering-v2.md",
    byteLength:4096,contentDigest:"d".repeat(64),blobSha:"e".repeat(40),
    status:"approved",date:"2026-12-01",effectiveFrom:"2027-01-01",supersedes:[1]};
  const plan=[slot(5,key,"full",[v1.sourceKey,v2.sourceKey])];
  const r=reader([v1,v2],{[v1.sourceKey]:body});
  const out=await resolvePinnedSources(request,plan,r.impl), l=buildSourceLedger(request,plan,out.availableSources);
  assert.deepEqual(r.calls,[v1.sourceKey]);
  assert.ok(out.availableSources.some(e=>e.key===key && e.version===2 && e.content==null));
  assert.deepEqual(findGaps(out,5,key), [], "a future unread revision is not a gap in today's source");
  assert.deepEqual(adopted(l,5).map(e=>e.version),[1]);
  assert.deepEqual(findGaps(l,5,key),[]);
});

test("one specification supports two legitimate read modes without inventing duplicate versions or extra I/O", async () => {
  const key="order-spec", body="订单详情\n显示客户名称。\n接口字段 label 是展示名称。\n保存后刷新。";
  const doc=file("order-guide",key,1,body);
  const plan=[slot(3,key,"full",[doc.sourceKey]),slot(4,key,"section",[doc.sourceKey],["接口字段"])];
  const r=reader([doc],{[doc.sourceKey]:body});
  const out=await resolvePinnedSources(request,plan,r.impl), l=buildSourceLedger(request,plan,out.availableSources);
  assert.deepEqual(r.calls,[doc.sourceKey],"both views share one pinned document read");
  assert.equal(out.readReceipts.reduce((n,e)=>n+e.readBytes,0),Buffer.byteLength(body));
  assert.deepEqual(out.gaps,[]);
  const story=adopted(l,3), spec=adopted(l,4);
  assert.deepEqual(story.map(i=>[i.version,i.readState]),[[1,"full"]]);
  assert.deepEqual(spec.map(i=>[i.version,i.readState,i.startLine,i.endLine]),[[1,"section",3,3]]);
  assert.deepEqual(findGaps(l,3,key),[]); assert.deepEqual(findGaps(l,4,key),[]);
});
