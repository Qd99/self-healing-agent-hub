import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createConsoleStore } from "../apps/healing-hub/src/console-store.mjs";
import { appendWorkbenchRecord, validateWorkbenchRecords } from "../apps/healing-hub/src/workbench-records.mjs";
import { buildSourceLedger } from "../apps/healing-hub/src/testing-governance-sources.mjs";
import { deriveDraft } from "../apps/healing-hub/src/testing-governance-model.mjs";
import { createTestingGovernanceService } from "../apps/healing-hub/src/testing-governance-service.mjs";

const hash = (s) => createHash("sha256").update(s).digest("hex");
const scope = { id: "demo", repo: "example/demo" };
const ref = "REQ-7", when = "2026-12-27T08:00:00.000Z", baseline = "b".repeat(40);
const keys = ["sourceDigest", "ledgerDigest", "knowledgeDigest", "planDigest"];
function inputs() {
  const r = {
    projectId: scope.id, repo: scope.repo, requirementRef: ref, revision: "1",
    title: "复制标签", contractHash: hash("copy"), baselineSha: baseline, treeSha: "c".repeat(40),
    asOf: "2026-12-27", ruleVersion: "1", allowedPaths: ["docs/"],
    budget: { perFileBytes: 512, totalReadBytes: 4096, contextBytes: 2048 },
  };
  const sourcePlan = ["index", "story", "contract", "decision", "tests", "history"]
    .map((key, i) => ({ key, step: i+2, required: true, priority: 1,
      template: "copy-setting", mode: i === 4 ? "metadata" : "full" }));
  const availableSources = sourcePlan.map(({key, step}) => ({
    key, version: 1, projectId: r.projectId, repo: r.repo, baselineSha: r.baselineSha, treeSha: r.treeSha,
    path: "docs/" + key + ".md", date: "2026-12-01", status: step === 5 ? "approved" : "available",
    content: key, contentDigest: hash(key), byteLength: Buffer.byteLength(key),
  }));
  return { requirementSnapshot: r, sourcePlan, availableSources, relationKeys: ["copy"], budgetBytes: 6000 };
}
async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), "hub-v3-resume-test-"));
  const source = inputs(), instances = [];
  t.after(async () => {
    try { for (const s of instances) await s.close(); }
    finally { await rm(dataDir, { recursive: true, force: true }); }
  });
  function open(extra = {}) {
    const store = createConsoleStore({
      dataDir, initialState: { revision: 0, activity: [], tasks: [], requests: [] },
      validate: (s) => validateWorkbenchRecords(s.workbenchRecords, s.tasks), ...extra,
    });
    instances.push(store);
    const service = createTestingGovernanceService({ store, now: () => new Date(when),
      loadInputs: async (p, refId) => {
        assert.deepEqual(p, scope); assert.equal(refId, ref);
        return structuredClone(source);
      },
    });
    return { store, call: (v, trigger) => service.createOrResumeDraft(scope, ref, v, trigger) };
  }
  const first = open();
  const rule = { title: "保存副本", statement: "复制后副本和原件的标签相同。",
    category: "pattern", sourceRefs: ["fixture:rules/copy"], baselineSha: baseline };
  for (const [expectedVersion, status, actor] of [[0,"candidate","author"],[1,"approved","reviewer"]]) {
    await first.store.transact((s) => appendWorkbenchRecord(s,scope,{kind:"knowledge", key:"copy", expectedVersion,
      payload:{ ...rule, status, reviewNote: status === "approved" ? "确认业务约定" : "" }}, actor, when));
  }
  return { ...first, open, source, rule };
}
const versions = (s) => s.workbenchRecords.filter((r) => r.kind !== "knowledge");
const receipt = (v) => Object.fromEntries(["batchId", "revision", "readiness", ...keys].map((k) => [k, v[k]]));
function editStory(f) {
  const row = f.source.availableSources.find((r) => r.key === "story");
  const content = "更新后的故事";
  Object.assign(row, { version: row.version + 1, content, contentDigest: hash(content), byteLength: Buffer.byteLength(content) });
}

test("first request persists the pinned source and knowledge receipts beside older records", async (t) => {
  const f = await fixture(t), before = await f.store.read();
  const local = buildSourceLedger(f.source.requirementSnapshot, f.source.sourcePlan, f.source.availableSources);
  const draft = deriveDraft(f.source.requirementSnapshot, ["copy"], { records: before.workbenchRecords, budgetBytes: 6000 });
  const v = await f.call(0, "manual");
  assert.ok(typeof v.batchId === "string" && v.batchId.length > 0);
  assert.equal(v.revision, 1); assert.equal(v.duplicate, false); assert.equal(v.readiness, "ready");
  assert.deepEqual(keys.map((k) => v[k]), [local.sourceDigest, local.ledgerDigest, draft.knowledgeDigest, draft.planDigest]);
  for (const k of keys) assert.match(v[k], /^[a-f0-9]{64}$/);
  const after = await f.store.read();
  assert.deepEqual(after.workbenchRecords.filter((r) => r.kind === "knowledge"), before.workbenchRecords);
  assert.deepEqual(versions(after).map((r) => r.version), [1]);
});

test("manual followed by scan yields the same batch revision, not a second draft", async (t) => {
  const f = await fixture(t), one = await f.call(0, "manual"), replay = await f.call(1, "scan");
  assert.equal(replay.duplicate, true);
  assert.deepEqual(receipt(replay), receipt(one));
  assert.equal(versions(await f.store.read()).length, 1);
});

test("cold reopen recovers the existing batch, unchanged old ledger and full receipt", async (t) => {
  const f = await fixture(t), first = await f.call(0, "manual");
  const saved = await f.store.read();
  await f.store.close();
  const reopened = f.open();
  assert.deepEqual(await reopened.store.read(), saved);
  const again = await reopened.call(1, "scan");
  assert.equal(again.duplicate, true);
  assert.deepEqual(receipt(again), receipt(first));
  assert.deepEqual(versions(await reopened.store.read()), versions(saved));
});

test("new source and requirement snapshots append revisions without replacing history", async (t) => {
  const f = await fixture(t), a = await f.call(0, "manual"), old1 = versions(await f.store.read());
  editStory(f);
  const b = await f.call(1, "scan");
  assert.equal(b.batchId, a.batchId); assert.equal(b.revision, 2); assert.equal(b.duplicate, false);
  assert.notEqual(b.sourceDigest, a.sourceDigest); assert.notEqual(b.ledgerDigest, a.ledgerDigest);
  const old2 = versions(await f.store.read());
  assert.deepEqual(old2.slice(0,1), old1);
  Object.assign(f.source.requirementSnapshot, { revision: "2", contractHash: hash("new copy contract") });
  const c = await f.call(2, "manual");
  assert.equal(c.batchId, a.batchId); assert.equal(c.revision, 3); assert.equal(c.duplicate, false);
  assert.equal(c.sourceDigest, b.sourceDigest); assert.notEqual(c.ledgerDigest, b.ledgerDigest);
  const rows = versions(await f.store.read());
  assert.deepEqual(rows.map((r) => r.version), [1,2,3]); assert.deepEqual(rows.slice(0,2), old2);
});

test("newly approved knowledge and a new rule version each create exactly one revision", async (t) => {
  const f = await fixture(t), a = await f.call(0, "manual");
  for (const [expectedVersion,status] of [[2,"candidate"],[3,"approved"]]) {
    await f.store.transact((s) => appendWorkbenchRecord(s, scope, { kind:"knowledge", key:"copy", expectedVersion,
      payload:{ ...f.rule, statement: "副本保留标签，改副本不会影响原件。", status,
        reviewNote:status === "approved" ? "确认更新" : "" }}, status === "approved" ? "reviewer" : "author", when));
  }
  const b = await f.call(1, "scan");
  assert.equal(b.revision, 2); assert.equal(b.batchId, a.batchId);
  assert.notEqual(b.knowledgeDigest, a.knowledgeDigest); assert.notEqual(b.planDigest, a.planDigest);
  f.source.requirementSnapshot.ruleVersion = "2";
  const c = await f.call(2, "manual"); assert.equal(c.revision, 3); assert.equal(c.batchId, a.batchId);
  assert.notEqual(c.ledgerDigest, b.ledgerDigest);
  const d = await f.call(3,"scan"); assert.equal(d.duplicate, true); assert.deepEqual(receipt(c), receipt(d));
  assert.deepEqual(versions(await f.store.read()).map((r) => r.version), [1,2,3]);
});

test("two simultaneous ordinary requests with the same inputs create one revision", async (t) => {
  const f = await fixture(t);
  const [a,b] = await Promise.all([f.call(0, "manual"), f.call(0,"scan")]);
  assert.deepEqual([a.duplicate,b.duplicate].sort(), [false,true]);
  assert.deepEqual(receipt(a), receipt(b)); assert.equal(versions(await f.store.read()).length, 1);
});

test("store capacity refusal leaves the durable old state intact, then a normal retry succeeds", async (t) => {
  const f = await fixture(t), one = await f.call(0,"manual"), saved = await f.store.read();
  const used = (await f.store.inspect()).storage.bytes.used;
  await f.store.close();
  editStory(f);
  const limited = f.open({maxBytes:used});
  await assert.rejects(limited.call(1, "scan"), (e) => ["STORE_FULL","WORKBENCH_FULL"].includes(e.code));
  assert.deepEqual(await limited.store.read(), saved);
  await limited.store.close();
  const recovered = f.open();
  assert.deepEqual(await recovered.store.read(), saved);
  const next = await recovered.call(1, "scan");
  assert.equal(next.batchId, one.batchId); assert.equal(next.revision, 2);
  assert.deepEqual(versions(await recovered.store.read()).map((v) => v.version), [1,2]);
});
