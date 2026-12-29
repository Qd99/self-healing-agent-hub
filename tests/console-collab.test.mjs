import test from "node:test";
import assert from "node:assert/strict";
import {
  toggleMention, mergeMessages, pairingSecondsLeft, formatCountdown, pairingCommand,
  initialCollabState,
} from "../apps/console/public/collab-model.js";
import { renderRoomsPage, renderAgentsPage, renderDmPage } from "../apps/console/public/collab-views.js";
import { NAV_GROUPS } from "../apps/console/public/navigation.js";

test("collab nav group sits between workspace and R&D", () => {
  assert.deepEqual(NAV_GROUPS[1], ["协作", ["rooms", "agents", "dm"]]);
});

test("mention toggle and message merge dedupe by id in seq order", () => {
  assert.deepEqual(toggleMention([], "a1"), ["a1"]);
  assert.deepEqual(toggleMention(["a1"], "a1"), []);
  const merged = mergeMessages(
    [{ id: "m2", seq: 2 }, { id: "m1", seq: 1 }],
    [{ id: "m2", seq: 2, text: "new" }, { id: "m3", seq: 3 }],
  );
  assert.deepEqual(merged.map((m) => m.id), ["m1", "m2", "m3"]);
  assert.equal(merged[1].text, "new");
});

test("pairing countdown and command", () => {
  const now = Date.parse("2026-12-28T10:00:00Z");
  assert.equal(pairingSecondsLeft("2026-12-28T10:15:00Z", now), 900);
  assert.equal(pairingSecondsLeft("2026-12-28T09:00:00Z", now), 0);
  assert.equal(formatCountdown(900), "15:00");
  assert.match(pairingCommand("abc", "https://hub.example"), /heal-agent pair --hub https:\/\/hub\.example --code abc/);
});

function stateWith(collab) {
  return { mode: "live", collab: { ...initialCollabState(), loaded: true, roomsLoaded: true, ...collab } };
}

test("rooms page renders messages, mentions and empty state", () => {
  const html = renderRoomsPage(stateWith({
    rooms: [{ id: "room-1", type: "project", name: "项目群聊", memberAgentIds: [] }],
    agents: [{ id: "agent-1", name: "Mac Codex", status: "online", costTotal: 1, runtime: {} }],
    selectedRoom: "room-1",
    messagesByRoom: { "room-1": [{ id: "m1", seq: 1, type: "approval", sender: "system", text: "需要审批 <x>", createdAt: "2026-12-28T10:00:00Z" }] },
  }));
  assert.match(html, /项目群聊/);
  assert.match(html, /@Mac Codex/);
  assert.match(html, /需要审批 &lt;x&gt;/);
  assert.match(renderRoomsPage(stateWith({})), /暂无房间/);
});

test("agents page pairing box and dm empty state", () => {
  assert.match(renderAgentsPage(stateWith({})), /生成配对码/);
  assert.match(renderDmPage(stateWith({})), /暂无房间/);
});
