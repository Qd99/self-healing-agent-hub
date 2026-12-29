import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSuperagentService } from "../apps/healing-hub/src/superagent-service.mjs";

async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), "heal-superagent-plan-"));
  const service = createSuperagentService({ dataDir, masterKey: "test-master" });
  t.after(async () => {
    await service.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const register = async (machineName, agentName, capabilities) => {
    const { pairingCode } = await service.createPairingCode({}, "管理员");
    return service.registerRuntime({
      pairingCode, machineName, agentName, capabilities,
      clis: [{ name: "codex", version: "0.164.0" }],
    });
  };
  const a = await register("Mac", "Mac Codex", { languages: ["typescript"], tools: ["git"] });
  const b = await register("Server", "Server Agent", { languages: ["python"] });
  const { rooms } = await service.listRooms();
  return { service, a, b, group: rooms.find((r) => r.isDefault) };
}

async function completeRun(service, credential, runId) {
  await service.claimRuns(credential);
  await service.reportRun(credential, runId, { status: "running" });
  await service.reportRun(credential, runId, { status: "completed", progress: "done", cost: 1 });
}

test("DAG cycle and missing dependency are rejected", async (t) => {
  const { service } = await fixture(t);
  await assert.rejects(
    service.createPlan({ goal: "x", nodes: [
      { key: "a", title: "A", dependsOn: ["b"] },
      { key: "b", title: "B", dependsOn: ["a"] },
    ] }, "管理员"),
    /环/,
  );
  await assert.rejects(
    service.createPlan({ goal: "x", nodes: [{ key: "a", title: "A", dependsOn: ["nope"] }] }, "管理员"),
    /依赖不存在/,
  );
});

test("capability matching assigns with explained reason; deps unlock in order", async (t) => {
  const { service, a, b, group } = await fixture(t);
  const { plan } = await service.createPlan({ goal: "做功能", nodes: [
    { key: "fe", title: "前端", requiredCapabilities: ["typescript"] },
    { key: "be", title: "后端", requiredCapabilities: ["python"], dependsOn: ["fe"] },
  ] }, "管理员");
  const fe = plan.nodes.find((n) => n.key === "fe");
  const be = plan.nodes.find((n) => n.key === "be");
  assert.equal(fe.agentId, a.agent.id);
  assert.equal(fe.status, "dispatched");
  assert.match(fe.decisionReason, /能力匹配 1\/1/);
  assert.equal(be.status, "pending");
  assert.equal(be.runId, null);

  await completeRun(service, a.nodeCredential, fe.runId);
  const after = await service.getPlan(plan.id);
  const be2 = after.plan.nodes.find((n) => n.key === "be");
  assert.equal(be2.agentId, b.agent.id);
  assert.equal(be2.status, "dispatched");

  await completeRun(service, b.nodeCredential, be2.runId);
  const done = await service.getPlan(plan.id);
  assert.equal(done.plan.status, "completed");
  assert.deepEqual(done.progress, { done: 2, total: 2 });
  const { messages } = await service.listMessages(group.id);
  assert.ok(messages.some((m) => m.type === "conclusion" && m.text.includes("已完成")));
  assert.ok(messages.some((m) => m.type === "dispatch" && m.text.includes("协调者派活")));
});

test("failed node can be reassigned; budget-insufficient agent is skipped", async (t) => {
  const { service, a, b } = await fixture(t);
  await service.putModelConfig(a.agent.id, {
    provider: "p", model: "m", budgetDaily: 0.5, apiKey: "sk-test-1234",
  }, "管理员");
  const { plan } = await service.createPlan({ goal: "贵任务", nodes: [
    { key: "only", title: "只有 TS 能做", requiredCapabilities: ["typescript"], estimatedCost: 5 },
  ] }, "管理员");
  const node = plan.nodes[0];
  assert.equal(node.status, "unassigned");
  assert.match(node.decisionReason, /无可用 Agent/);
  assert.equal(plan.status, "blocked");

  // Reassign to b manually (capability check bypassed for human assignment,
  // budget still enforced) then fail it and retry on b.
  const patched = await service.patchPlanNode(plan.id, "only",
    { action: "reassign", agentId: b.agent.id }, "管理员");
  const node2 = patched.plan.nodes[0];
  assert.equal(node2.status, "dispatched");
  await service.claimRuns(b.nodeCredential);
  await service.reportRun(b.nodeCredential, node2.runId, { status: "running" });
  await service.reportRun(b.nodeCredential, node2.runId, { status: "failed" });
  const failed = await service.getPlan(plan.id);
  assert.equal(failed.plan.nodes[0].status, "failed");
  assert.equal(failed.plan.status, "blocked");

  const retried = await service.patchPlanNode(plan.id, "only", { action: "retry" }, "管理员");
  assert.equal(retried.plan.nodes[0].status, "dispatched");
  assert.notEqual(retried.plan.nodes[0].runId, node2.runId);
});

test("gated node only requests approval, never auto-runs; template split works", async (t) => {
  const { service, group } = await fixture(t);
  const { plan } = await service.createPlan({ goal: "上线", nodes: [
    { key: "deploy", title: "部署到生产", gated: true },
  ] }, "管理员");
  assert.equal(plan.nodes[0].status, "waiting_approval");
  assert.equal(plan.nodes[0].runId, null);
  const { messages } = await service.listMessages(group.id);
  assert.ok(messages.some((m) => m.type === "approval" && m.text.includes("审批请求")));

  const templated = await service.createPlan({ goal: "模板目标", template: "default" }, "管理员");
  assert.deepEqual(templated.plan.nodes.map((n) => n.key), ["analyze", "implement", "verify"]);
  assert.equal(templated.plan.nodes[0].status, "dispatched");
  assert.equal(templated.plan.nodes[1].status, "pending");
});

test("an active plan cannot be reassigned or retried until its run terminates", async (t) => {
  const { service, a, b } = await fixture(t);
  const {plan} = await service.createPlan({goal:"only once",nodes:[{key:"one",title:"work",agentId:a.agent.id}]});
  const id=plan.nodes[0].runId;
  const retry=()=>service.patchPlanNode(plan.id,"one",{action:"retry"},"管理员");
  const reassign=()=>service.patchPlanNode(plan.id,"one",{action:"reassign",agentId:b.agent.id},"管理员");
  for (const phase of ["queued","dispatched","running","waiting_approval","blocked"]) {
    if (phase==="dispatched") await service.claimRuns(a.nodeCredential);
    else if(phase!=="queued") await service.reportRun(a.nodeCredential,id,{status:phase});
    await assert.rejects(retry(),{code:"PLAN_NODE_ACTIVE"});
    await assert.rejects(reassign(),{code:"PLAN_NODE_ACTIVE"});
    assert.equal((await service.getPlan(plan.id)).plan.nodes[0].runId,id);
    assert.equal((await service.listRuns()).runs.length,1);
  }
  await service.reportRun(a.nodeCredential,id,{status:"failed"});
  const attempts=await Promise.allSettled([retry(),reassign()]);
  assert.equal(attempts.filter(r=>r.status==="fulfilled").length,1);
  const runId=(await service.getPlan(plan.id)).plan.nodes[0].runId;
  assert.notEqual(runId,id);
  await service.reportRun(a.nodeCredential,id,{status:"failed",progress:"old result"});
  const active=(await service.getPlan(plan.id)).plan.nodes[0];
  assert.equal(active.status,"dispatched");
  assert.equal(active.result,null);
  assert.equal((await service.listRuns()).runs.length,2);
});

test("revocation cancels only undelivered work and allows exactly one manual reassignment", async (t) => {
  const {service, a, b} = await fixture(t);
  async function assigned(title) {
    const {plan} = await service.createPlan({goal:title,nodes:[{key:"only",title,agentId:a.agent.id}]});
    return plan;
  }
  const taken = await assigned("already delivered");
  assert.equal((await service.claimRuns(a.nodeCredential)).runs[0].id, taken.nodes[0].runId);
  const pending = await assigned("not delivered");
  await service.revokeRuntime(a.runtime.id);
  const {runs}=await service.listRuns();
  assert.equal(runs.find(r=>r.id===pending.nodes[0].runId).status,"cancelled");
  assert.equal(runs.find(r=>r.id===taken.nodes[0].runId).status,"blocked");
  for(const plan of [pending,taken]) {
    const now=(await service.getPlan(plan.id)).plan;
    assert.equal(now.nodes[0].status,"blocked");
    assert.equal(now.status,"blocked");
  }
  const transfer=(plan)=>service.patchPlanNode(plan.id,"only",{action:"reassign",agentId:b.agent.id},"管理员");
  await assert.rejects(transfer(taken),{code:"PLAN_NODE_ACTIVE"});
  await assert.rejects(service.claimRuns(a.nodeCredential),{code:"NODE_AUTH_REQUIRED"});
  const attempted=await Promise.allSettled([transfer(pending),transfer(pending)]);
  assert.equal(attempted.filter(x=>x.status==="fulfilled").length,1);
  const claimed=await service.claimRuns(b.nodeCredential);
  assert.equal(claimed.runs.length,1);
  assert.equal(claimed.runs[0].id,(await service.getPlan(pending.id)).plan.nodes[0].runId);
});
