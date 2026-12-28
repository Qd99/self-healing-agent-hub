import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSuperagentService } from "../apps/healing-hub/src/superagent-service.mjs";

const KEY_A = "sk-test-alpha-1234567890";
const KEY_B = "sk-test-beta-0987654321";

async function fixture(t, { masterKey = "test-master-key" } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), "heal-superagent-model-"));
  const service = createSuperagentService({ dataDir, masterKey });
  t.after(async () => {
    await service.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const register = async (machineName, agentName) => {
    const { pairingCode } = await service.createPairingCode({}, "管理员");
    return service.registerRuntime({
      pairingCode,
      machineName,
      agentName,
      clis: [{ name: "codex", version: "0.164.0" }],
    });
  };
  const a = await register("MacBook Pro", "Mac Codex");
  const b = await register("Server-1", "Server DeepSeek");
  return { service, a, b, dataDir };
}

async function storedText(dataDir) {
  let text = "";
  for (const name of await readdir(join(dataDir, "superagent"), { recursive: true })) {
    if (typeof name === "string" && name.endsWith(".json"))
      text += await readFile(join(dataDir, "superagent", name), "utf8");
  }
  return text;
}

test("key is encrypted at rest, masked in API, plaintext only to owning node", async (t) => {
  const { service, a, b, dataDir } = await fixture(t);
  const { config } = await service.putModelConfig(a.agent.id, {
    provider: "openai",
    model: "gpt-test",
    params: { temperature: 0.2, contextLimit: 128000, toolPermissions: ["read"] },
    budgetPerRun: 5,
    budgetDaily: 20,
    freeTier: false,
    apiKey: KEY_A,
  }, "管理员");
  assert.equal(config.keyMasked, "••••7890");
  assert.ok(config.keyFingerprint);
  assert.equal(config.keyCipher, undefined);
  assert.equal(config.keyStatus, "active");
  assert.ok(!(await storedText(dataDir)).includes(KEY_A), "明文 Key 不得落盘");
  const { events } = await service.listEvents(0);
  assert.ok(!JSON.stringify(events).includes(KEY_A), "明文 Key 不得进事件");
  const own = await service.nodeModelConfig(a.nodeCredential);
  assert.equal(own.config.apiKey, KEY_A);
  assert.equal(own.config.model, "gpt-test");
  const other = await service.nodeModelConfig(b.nodeCredential);
  assert.equal(other.config, null, "节点只能拿自己的配置");
});

test("rotate replaces key; revoke stops dispatch with alert event", async (t) => {
  const { service, a } = await fixture(t);
  await service.putModelConfig(a.agent.id, {
    provider: "openai", model: "gpt-test", apiKey: KEY_A,
  }, "管理员");
  const rotated = await service.rotateModelKey(a.agent.id, { apiKey: KEY_B }, "管理员");
  assert.equal(rotated.config.keyMasked, "••••4321");
  assert.equal((await service.nodeModelConfig(a.nodeCredential)).config.apiKey, KEY_B);
  await service.revokeModelKey(a.agent.id, "管理员");
  assert.equal((await service.nodeModelConfig(a.nodeCredential)).config.apiKey, null);
  await assert.rejects(
    service.createRun({ agentId: a.agent.id, task: "修 bug" }, "管理员"),
    (error) => error.code === "MODEL_KEY_REVOKED",
  );
  const { events } = await service.listEvents(0);
  assert.ok(events.some((e) => e.type === "model.key_revoked"));
  assert.ok(events.some((e) => e.type === "budget.rejected"));
});

test("budget gate rejects over-estimate and over-daily dispatch; usage aggregates", async (t) => {
  const { service, a } = await fixture(t);
  await service.putModelConfig(a.agent.id, {
    provider: "deepseek", model: "deepseek-test",
    budgetPerRun: 2, budgetDaily: 3, freeTier: true, apiKey: KEY_A,
  }, "管理员");
  await assert.rejects(
    service.createRun({ agentId: a.agent.id, task: "大任务", estimatedCost: 5 }, "管理员"),
    (error) => error.code === "BUDGET_EXCEEDED",
  );
  const { run } = await service.createRun(
    { agentId: a.agent.id, task: "小任务", estimatedCost: 1 }, "管理员");
  assert.equal(run.provider, "deepseek");
  assert.equal(run.model, "deepseek-test");
  await service.claimRuns(a.nodeCredential);
  await service.reportRun(a.nodeCredential, run.id, { status: "running" });
  await service.reportRun(a.nodeCredential, run.id, { status: "completed", cost: 2.5 });
  await assert.rejects(
    service.createRun({ agentId: a.agent.id, task: "再来", estimatedCost: 1 }, "管理员"),
    (error) => error.code === "BUDGET_EXCEEDED",
  );
  const { usage } = await service.agentUsage(a.agent.id);
  assert.equal(usage.costTotal, 2.5);
  assert.equal(usage.dailySpend, 2.5);
  assert.equal(usage.byModel["deepseek/deepseek-test"], 2.5);
  assert.equal(usage.freeTier, true);
});

test("storing a key without a master key fails closed", async (t) => {
  const { service, a } = await fixture(t, { masterKey: "" });
  await assert.rejects(
    service.putModelConfig(a.agent.id, {
      provider: "openai", model: "gpt-test", apiKey: KEY_A,
    }, "管理员"),
    (error) => error.code === "MASTER_KEY_MISSING",
  );
  const { config } = await service.getModelConfig(a.agent.id);
  assert.equal(config, null);
});
