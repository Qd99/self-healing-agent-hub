import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePinnedSources } from "../apps/healing-hub/src/testing-governance-source-adapter.mjs";
import { buildSourceLedger } from "../apps/healing-hub/src/testing-governance-sources.mjs";
import { deriveDraft } from "../apps/healing-hub/src/testing-governance-model.mjs";
import { createTestingGovernanceService } from "../apps/healing-hub/src/testing-governance-service.mjs";
import { createConsoleStore } from "../apps/healing-hub/src/console-store.mjs";
import { appendWorkbenchRecord, validateWorkbenchRecords } from "../apps/healing-hub/src/workbench-records.mjs";

// Narrow reader contract: fixed snapshot metadata and a bounded catalogue of
// explicitly approved business documents. Only opaque source keys can be read.
const h = (a, bytes) => createHash(a).update(bytes).digest("hex");
const hash = (s) => h("sha256", s);
const bytes = (s) => Buffer.byteLength(s, "utf8");
const gitBlob = (str) => h("sha1", Buffer.concat([Buffer.from("blob "+bytes(str)+"\0"), Buffer.from(str)]));
const time = "2026-12-01", asOf = "2026-12-27";
const raw = {
  "seed-index": '{"modules":["orders","copy-settings","history"]}',
  feature: "业务故事：复制设置后可单独编辑副本。",
  field: "基础\n显示名称\n复制后的标签保留原有顺序。\n备注",
  decision: "已决定复制副本不改原件。",
  spec: "Ordinary synthetic test metadata only",
  runbook: "曾修复复制标签的显示顺序。",
};
const groups = [
  [2,"index","seed-index","full"], [3,"story","feature","full"], [4,"contract","field","section"],
  [5,"decision","decision","full"], [6,"test","spec","metadata"], [7,"history","runbook","full"],
];
function setup(projectId = "orders") {
  const repo = "example/"+projectId, pin = {projectId, repo, baselineSha:"b".repeat(40), treeSha:"c".repeat(40)};
  const request = { ...pin, requirementRef:"REQ-2", revision:1, title:"复制配置",
    contractHash:hash("settings copy"), allowedPaths:["docs/","tests/"], ruleVersion:"1", asOf,
    budget:{perFileBytes:65536,totalReadBytes:300000,contextBytes:6} };
  const bodies = new Map(Object.entries(raw));
  const descriptors = groups.map(([step,key,sourceKey]) => ({
    sourceKey, businessKeys:[key], version:1, path:step === 6 ? "tests/copy.test.mjs" : step === 2 ? "docs/doc-code-map.json" : "docs/"+sourceKey+".md",
    date:time, status:step === 5 ? "approved" : "available", blobSha:gitBlob(raw[sourceKey]),
    byteLength:bytes(raw[sourceKey]), contentDigest:hash(raw[sourceKey]),
  }));
  const sourcePlan = groups.map(([step,key,sourceKey,mode]) => ({
    key, step, mode, required:true, priority:1, template:"copy", sourceKeys:[sourceKey],
    keywords:mode === "section" ? ["复制"] : [],
  }));
  const calls = [];
  const reader = {...pin, files:descriptors, async read(sourceKey) {
    calls.push(sourceKey);
    const value = bodies.get(sourceKey);
    assert.equal(typeof value, "string", "reader accepts configured source keys only");
    return Buffer.from(value,"utf8");
  }};
  return {request,sourcePlan,reader,bodies,calls};
}
const run = ({request,sourcePlan,reader}) => resolvePinnedSources(request,sourcePlan,reader);
const byKey = (out,k) => out.availableSources.find((e) => e.key === k);
const ledger = (f,out) => buildSourceLedger(f.request, f.sourcePlan, out.availableSources);
const missing = (out,k) => out.gaps.some((g) => g.key === k);
const receipts = (out,id) => out.readReceipts.filter((r) => r.sourceKey === id);

test("reads named pinned ordinary documents, not bodies of discovered test files", async () => {
  const f = setup(), out = await run(f);
  assert.equal(ledger(f,out).readiness,"ready");
  assert.deepEqual(out.gaps,[]);
  assert.equal(byKey(out,"story").content,raw.feature);
  assert.equal(byKey(out,"story").contentDigest, hash(raw.feature));
  const story = receipts(out,"feature").find((r) => r.readBytes > 0);
  assert.equal(story.readBytes,bytes(raw.feature));
  assert.equal(story.blobSha,gitBlob(raw.feature));
  assert.ok(f.calls.includes("feature"));
  assert.equal(f.calls.includes("spec"),false);
  assert.equal(byKey(out,"test").content,undefined);
});

test("whole-file scanning, selected located lines and injected context have distinct costs", async () => {
  const f = setup(), out = await run(f), selected = byKey(out,"contract");
  assert.equal(selected.content,undefined);
  assert.ok(selected.section.startLine <= 3 && selected.section.endLine >= 3);
  assert.deepEqual(selected.section.text, raw.field.split("\n").slice(selected.section.startLine-1, selected.section.endLine).join("\n"));
  assert.match(selected.section.text,/复制/);
  assert.ok(bytes(selected.section.text) < bytes(raw.field));
  const cost = receipts(out,"field").reduce((n,r) => n+r.readBytes,0);
  assert.equal(cost, bytes(raw.field));
  const l = ledger(f,out);
  const excerpt = l.steps[3].items.find((e) => e.key === "contract");
  assert.equal(excerpt.readState,"section");
  assert.equal(excerpt.readBytes,bytes(selected.section.text));
  const injected = l.steps.flatMap((s) => s.items).reduce((n,i) => n+i.injectedBytes,0);
  assert.ok(injected <= f.request.budget.contextBytes && injected < cost);
});

test("an explicit business-key match outranks a secondary literal keyword match", async () => {
  const f = setup(), p = f.sourcePlan.find((e) => e.key === "story");
  p.sourceKeys = ["field","feature"]; p.keywords = ["复制"];
  const out = await run(f);
  assert.equal(byKey(out,"story").path,"docs/feature.md");
});

test("a short literal Chinese keyword locates evidence even without a matching business key", async () => {
  const f = setup(), p = f.sourcePlan.find((e) => e.key === "contract");
  p.sourceKeys = ["seed-index","field"];
  f.reader.files.find((m) => m.sourceKey === "field").businessKeys=[];
  const out = await run(f);
  assert.equal(byKey(out,"contract").path,"docs/field.md");
  assert.match(byKey(out,"contract").section.text,/复制/);
});

test("only declared documents are covered; an index does not invent a module mapping", async () => {
  const f = setup();
  f.sourcePlan.push({step:4,key:"shipping",sourceKeys:[],keywords:["配送"],mode:"full",
    required:true,priority:2,template:"copy"});
  const out = await run(f);
  assert.ok(missing(out,"shipping"));
  assert.equal(byKey(out,"shipping")?.content,undefined);
  assert.equal(ledger(f,out).readiness,"needs-input");
  assert.equal(f.calls.includes("shipping"),false);
});

test("a large source is known only by metadata; 64 KiB policy prevents a reader call", async () => {
  const f = setup(), d = f.reader.files.find((m) => m.sourceKey === "runbook");
  // Descriptor-size example; no large file is created, fetched or reconstructed.
  d.byteLength = 4231048; d.blobSha="d".repeat(40); d.contentDigest="e".repeat(64);
  f.bodies.delete("runbook");
  const out = await run(f);
  assert.equal(f.calls.includes("runbook"),false);
  assert.equal(byKey(out,"history")?.content,undefined);
  assert.ok(missing(out,"history"));
  assert.equal(ledger(f,out).readiness,"needs-input");
  assert.equal(receipts(out,"runbook").reduce((n,r) => n + r.readBytes,0),0);
});

test("whole-file cost is enforced before scanning a section against the aggregate budget", async () => {
  const f = setup();
  f.request.budget.totalReadBytes = bytes(raw["seed-index"]) + bytes(raw.feature) + bytes(raw.field) - 1;
  const out = await run(f);
  assert.equal(f.calls.includes("field"),false);
  assert.ok(missing(out,"contract"));
  assert.equal(ledger(f,out).readiness,"needs-input");
});

test("an absent configured document, unknown date, and unconfigured trackers stay distinct", async () => {
  const f = setup();
  f.reader.files = f.reader.files.filter((e) => e.sourceKey !== "runbook");
  delete f.reader.files.find((e) => e.sourceKey === "feature").date;
  const out = await run(f), l = ledger(f,out);
  assert.ok(missing(out,"history"));
  assert.equal(l.steps[2].items.find((i) => i.key === "story").date,"unknown");
  assert.deepEqual(l.steps[6].externalSources.map((e) => [e.key,e.status]).sort(),[
    ["github-pr-issues","not-configured"],["grafana","not-configured"],["zentao-closed-bugs","not-configured"]
  ]);
  assert.equal(f.calls.includes("runbook"),false);
});

test("reordering the fixed catalogue and source plan replays identical evidence", async () => {
  const a = setup(), b = setup(); b.reader.files.reverse(); b.sourcePlan.reverse();
  const x = await run(a), y = await run(b);
  assert.deepEqual(y,x);
  assert.deepEqual(b.calls,a.calls);
});

test("one template serves two pinned projects; an unavailable matching snapshot stays unread", async () => {
  const a = setup(), b = setup("notes");
  assert.equal(ledger(a,await run(a)).readiness,"ready");
  const out = await run(b);
  assert.equal(ledger(b,out).readiness,"ready");
  assert.ok(out.availableSources.every((r) => r.projectId === "notes" && r.repo === "example/notes"));
  const absent = setup("new-project"); absent.reader = { ...absent.reader, ...{repo:"example/previous"} };
  const gap = await run(absent);
  assert.equal(absent.calls.length,0);
  assert.equal(ledger(absent,gap).readiness,"needs-input");
});

test("adapter output drives the existing service and the same receipt survives cold reopen", async (t) => {
  const f = setup(), out = await run(f), l = ledger(f,out);
  const dataDir = await mkdtemp(join(tmpdir(),"hub-v3-adapter-test-")), stores=[];
  t.after(async () => {
    try { for (const s of stores) await s.close(); }
    finally { await rm(dataDir,{recursive:true,force:true}); }
  });
  const scope = {id:f.request.projectId,repo:f.request.repo}, at = asOf+"T00:00:00.000Z";
  function open() {
    const store = createConsoleStore({dataDir,initialState:{revision:0,activity:[],tasks:[],requests:[]},
      validate:s=>validateWorkbenchRecords(s.workbenchRecords,s.tasks)});
    stores.push(store);
    const api = createTestingGovernanceService({store,now:()=>new Date(at),loadInputs:async()=>({
      requirementSnapshot:f.request,sourcePlan:f.sourcePlan,availableSources:out.availableSources,
      relationKeys:["copy"],budgetBytes:6000,
    })});
    return {store, call:(version,trigger)=>api.createOrResumeDraft(scope,f.request.requirementRef,version,trigger)};
  }
  const a = open();
  for (const [v,status] of [[0,"candidate"],[1,"approved"]]) {
    await a.store.transact(s=>appendWorkbenchRecord(s,scope,{kind:"knowledge",key:"copy",expectedVersion:v,
      payload:{title:"复制",statement:"副本继承标签",category:"pattern",sourceRefs:["fixture:copy"],
        baselineSha:f.request.baselineSha,status,reviewNote:v ? "已确认" : ""}},v ? "reviewer" : "author",at));
  }
  const d = deriveDraft(f.request,["copy"],{records:(await a.store.read()).workbenchRecords,budgetBytes:6000});
  const first = await a.call(0,"manual");
  assert.equal(first.readiness,"ready");
  assert.deepEqual([first.sourceDigest,first.ledgerDigest,first.knowledgeDigest,first.planDigest],
    [l.sourceDigest,l.ledgerDigest,d.knowledgeDigest,d.planDigest]);
  await a.store.close(); const b = open(); const next = await b.call(1,"scan");
  assert.deepEqual(next,{...first,duplicate:true});
});
