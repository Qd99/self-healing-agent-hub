import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSuperagentService } from "../apps/healing-hub/src/superagent-service.mjs";

async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), "heal-superagent-rooms-"));
  const service = createSuperagentService({ dataDir });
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
  const { rooms } = await service.listRooms();
  const group = rooms.find((room) => room.isDefault);
  return { service, a, b, group };
}

test("register auto-joins default project room with a system message", async (t) => {
  const { service, a, b, group } = await fixture(t);
  assert.equal(group.type, "project");
  assert.deepEqual(new Set(group.memberAgentIds), new Set([a.agent.id, b.agent.id]));
  const { messages } = await service.listMessages(group.id);
  assert.equal(messages.filter((m) => m.type === "system").length, 2);
  assert.ok(messages.some((m) => m.text.includes("Mac Codex 已接入")));
});

test("@single mention dispatches one run with a dispatch confirmation", async (t) => {
  const { service, a, group } = await fixture(t);
  const result = await service.postMessage(
    group.id,
    { text: `@${a.agent.id} 修 #51 切片` },
    "管理员",
  );
  assert.equal(result.runs.length, 1);
  assert.equal(result.runs[0].agentId, a.agent.id);
  assert.equal(result.runs[0].roomId, group.id);
  assert.equal(result.confirmations[0].type, "dispatch");
  assert.equal(result.confirmations[0].runId, result.runs[0].id);
});

test("@multiple mentions dispatch parallel runs; @all broadcasts only", async (t) => {
  const { service, a, b, group } = await fixture(t);
  const parallel = await service.postMessage(
    group.id,
    { text: "并行处理", mentions: [a.agent.id, b.agent.id] },
    "管理员",
  );
  assert.equal(parallel.runs.length, 2);
  const broadcast = await service.postMessage(
    group.id,
    { text: "@all 今天先收尾" },
    "管理员",
  );
  assert.equal(broadcast.runs.length, 0);
  assert.equal(broadcast.confirmations.length, 0);
});

test("dm dispatch and task room binding", async (t) => {
  const { service, a } = await fixture(t);
  const { room: dm } = await service.createRoom(
    { type: "dm", name: "Mac Codex", memberAgentIds: [a.agent.id] },
    "管理员",
  );
  const result = await service.postMessage(
    dm.id,
    { text: "单独任务", mentions: [a.agent.id] },
    "管理员",
  );
  assert.equal(result.runs.length, 1);
  const { room: task } = await service.createRoom(
    { type: "task", name: "#93 房间模型", issueNumber: 93, prNumber: 104 },
    "管理员",
  );
  assert.equal(task.issueNumber, 93);
  assert.equal(task.prNumber, 104);
});

test("run completion and approval auto-broadcast to the room; seq matches events", async (t) => {
  const { service, a, group } = await fixture(t);
  const { runs } = await service.postMessage(
    group.id,
    { text: "做完播报", mentions: [a.agent.id] },
    "管理员",
  );
  const run = runs[0];
  await service.claimRuns(a.nodeCredential);
  await service.reportRun(a.nodeCredential, run.id, { status: "running" });
  await service.reportRun(a.nodeCredential, run.id, { status: "waiting_approval" });
  await service.reportRun(a.nodeCredential, run.id, { status: "running" });
  await service.reportRun(a.nodeCredential, run.id, { status: "completed", progress: "完成" });

  const { messages } = await service.listMessages(group.id);
  assert.ok(messages.some((m) => m.type === "approval" && m.runId === run.id));
  assert.ok(messages.some((m) => m.type === "progress" && m.text.includes("已完成")));

  // Message seq is the room.message event seq: since-pull and SSE agree.
  const { events } = await service.listEvents(0, 10000);
  const messageSeqs = new Set(messages.map((m) => m.seq));
  const eventSeqs = new Set(
    events.filter((e) => e.type === "room.message").map((e) => e.seq),
  );
  assert.deepEqual(messageSeqs, eventSeqs);
  const tail = await service.listMessages(group.id, messages[0].seq);
  assert.ok(tail.messages.every((m) => m.seq > messages[0].seq));
});

test("a DM rejects non-members before storing either the text or any run", async (t) => {
  const { service, a, b } = await fixture(t);
  const { room } = await service.createRoom({ type: "dm", name: "private", memberAgentIds: [a.agent.id] }, "管理员");
  const before = await service.listEvents();
  for (const request of [
    { text: "mixed", mentions: [a.agent.id, b.agent.id] },
    { text: `@${b.agent.id} direct` },
  ]) {
    await assert.rejects(service.postMessage(room.id, request, "管理员"), {code:"ROOM_MEMBER_REQUIRED"});
  }
  await assert.rejects(service.createRun({agentId:b.agent.id, task:"direct run", roomId:room.id}), {code:"ROOM_MEMBER_REQUIRED"});
  await assert.rejects(service.createPlan({goal:"plan",roomId:room.id,nodes:[{key:"other",title:"other",agentId:b.agent.id}]}), {code:"ROOM_MEMBER_REQUIRED"});
  assert.deepEqual(await service.listEvents(), before);
  assert.deepEqual((await service.listMessages(room.id)).messages, []);
  assert.deepEqual((await service.claimRuns(b.nodeCredential)).runs, []);
  const { plan } = await service.createPlan({goal:"local",roomId:room.id,nodes:[{key:"ok",title:"ok"}]});
  assert.equal(plan.nodes[0].agentId, a.agent.id);
});

test("room history starts at the newest window and explicit cursors never skip a page", async (t) => {
  const { service, group } = await fixture(t);
  for (let i=0;i<4;i++) await service.postMessage(group.id,{text:"item-"+i},"管理员");
  const recent = await service.listMessages(group.id, undefined, 2);
  assert.deepEqual(recent.messages.map(m=>m.text), ["item-2","item-3"]);
  const earlier = await service.listMessages(group.id, 0, 2);
  const next = await service.listMessages(group.id, earlier.lastSeq, 2);
  assert.deepEqual(next.messages.map(m=>m.text), ["item-0","item-1"]);
  const events = await service.listEvents(0, 2);
  assert.equal(events.lastSeq, events.events.at(-1).seq);
});
