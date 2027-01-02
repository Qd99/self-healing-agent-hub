import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSuperagentService, PAIRING_CODE_TTL_MS } from "../apps/healing-hub/src/superagent-service.mjs";
import { assertRunTransition } from "../apps/healing-hub/src/superagent-model.mjs";

async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), "heal-superagent-"));
  let now = Date.parse("2026-12-28T09:00:00Z");
  const service = createSuperagentService({ dataDir, clock: () => now });
  t.after(async () => {
    await service.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  return { service, dataDir, advance: (ms) => { now += ms; } };
}

const registration = (pairingCode) => ({
  pairingCode,
  machineName: "MacBook Pro",
  os: "macOS",
  daemonVersion: "0.1.0",
  agentName: "Mac Codex",
  clis: [{ name: "codex", version: "0.164.0" }],
  capabilities: { languages: ["javascript"], tools: ["git"] },
});

test("pairing registers a runtime and agent and issues a node credential", async (t) => {
  const { service, dataDir } = await fixture(t);
  const { pairingCode, expiresAt } = await service.createPairingCode({ label: "Mac" }, "管理员");
  assert.equal(Date.parse(expiresAt), Date.parse("2026-12-28T09:00:00Z") + PAIRING_CODE_TTL_MS);
  const result = await service.registerRuntime(registration(pairingCode));
  assert.equal(result.runtime.machineName, "MacBook Pro");
  assert.equal(result.runtime.pairingStatus, "paired");
  assert.equal(result.agent.name, "Mac Codex");
  assert.equal(result.agent.runtimeId, result.runtime.id);
  assert.ok(result.nodeCredential.length >= 32);
  assert.equal(result.runtime.credentialHash, undefined);

  const verified = await service.authenticateNode(result.nodeCredential);
  assert.equal(verified.id, result.runtime.id);
  const beat = await service.heartbeat(result.nodeCredential);
  assert.equal(beat.runtimeId, result.runtime.id);

  const listed = await service.listAgents();
  assert.equal(listed.agents.length, 1);
  assert.equal(listed.agents[0].runtime.id, result.runtime.id);

  // Plaintext secrets never reach disk.
  const files = await readdir(join(dataDir, "superagent"));
  const stateFile = files.find((name) => name.endsWith(".json"));
  const persisted = await readFile(join(dataDir, "superagent", stateFile), "utf8");
  assert.ok(!persisted.includes(pairingCode));
  assert.ok(!persisted.includes(result.nodeCredential));
});

test("pairing code cannot be reused", async (t) => {
  const { service } = await fixture(t);
  const { pairingCode } = await service.createPairingCode({}, "管理员");
  await service.registerRuntime(registration(pairingCode));
  await assert.rejects(
    () => service.registerRuntime(registration(pairingCode)),
    (error) => error.code === "PAIRING_CODE_INVALID" && error.status === 401,
  );
});

test("expired pairing code is rejected", async (t) => {
  const { service, advance } = await fixture(t);
  const { pairingCode } = await service.createPairingCode({}, "管理员");
  advance(PAIRING_CODE_TTL_MS + 1);
  await assert.rejects(
    () => service.registerRuntime(registration(pairingCode)),
    (error) => error.code === "PAIRING_CODE_EXPIRED" && error.status === 401,
  );
});

test("revoked runtime credential no longer verifies", async (t) => {
  const { service } = await fixture(t);
  const { pairingCode } = await service.createPairingCode({}, "管理员");
  const { runtime, nodeCredential } = await service.registerRuntime(registration(pairingCode));
  const revoked = await service.revokeRuntime(runtime.id);
  assert.equal(revoked.runtime.pairingStatus, "revoked");
  await assert.rejects(
    () => service.authenticateNode(nodeCredential),
    (error) => error.code === "NODE_AUTH_REQUIRED",
  );
  await assert.rejects(
    () => service.heartbeat(nodeCredential),
    (error) => error.code === "NODE_AUTH_REQUIRED",
  );
  const listed = await service.listAgents();
  assert.equal(listed.agents[0].status, "offline");
});

test("run state machine rejects illegal transitions", () => {
  assert.equal(assertRunTransition("queued", "dispatched"), "dispatched");
  assert.equal(assertRunTransition("running", "waiting_approval"), "waiting_approval");
  assert.equal(assertRunTransition("blocked", "queued"), "queued");
  for (const [from, to] of [
    ["queued", "running"],
    ["queued", "completed"],
    ["completed", "running"],
    ["failed", "queued"],
    ["cancelled", "dispatched"],
    ["dispatched", "completed"],
  ]) {
    assert.throws(
      () => assertRunTransition(from, to),
      (error) => error.code === "RUN_TRANSITION_REJECTED",
      `${from} -> ${to}`,
    );
  }
  assert.throws(
    () => assertRunTransition("bogus", "queued"),
    (error) => error.code === "INVALID_SUPERAGENT",
  );
});

test("invalid registration payloads are rejected", async (t) => {
  const { service } = await fixture(t);
  const { pairingCode } = await service.createPairingCode({}, "管理员");
  await assert.rejects(
    () => service.registerRuntime({ pairingCode, machineName: "" }),
    (error) => error.code === "INVALID_SUPERAGENT",
  );
  await assert.rejects(
    () => service.registerRuntime({ ...registration(pairingCode), role: "root" }),
    (error) => error.code === "INVALID_SUPERAGENT",
  );
  // Failed attempts do not consume the code.
  const ok = await service.registerRuntime(registration(pairingCode));
  assert.equal(ok.agent.role, "executor");
});
