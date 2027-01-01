import test from "node:test";
import assert from "node:assert/strict";
import { visitShellTab, closeShellTab, renderShellTabs, shellSearchItems, renderShellStatus } from "../apps/console/public/prototype-shell.js";
import { parseConsoleRoute } from "../apps/console/public/console-route.js";

const pages = { overview: { title: "概览", icon: "Layers" }, rooms: { title: "群聊", icon: "MessageSquare" }, agents: { title: "Agents", icon: "Bot" }, engines: { title: "引擎", icon: "Cpu" } };

test("visited tabs retain valid routes and closing one cannot leave the active page absent", () => {
  const tabs = visitShellTab(["overview", "unknown", "overview"], "rooms", pages);
  assert.deepEqual(tabs, ["overview", "rooms"]);
  assert.deepEqual(closeShellTab(tabs, "rooms", "rooms"), { tabs: ["overview"], view: "overview" });
  assert.deepEqual(closeShellTab(tabs, "overview", "rooms"), { tabs: ["rooms"], view: "rooms" });
  assert.deepEqual(closeShellTab(["rooms"], "rooms", "rooms"), { tabs: ["rooms"], view: "rooms" });
  assert.match(renderShellTabs({ view: "rooms", shellTabs: tabs }, pages), /aria-current="page"/);
});

test("prototype aliases resolve to the existing controllers without inventing routes", () => {
  assert.equal(parseConsoleRoute("#chat", pages).view, "rooms");
  assert.equal(parseConsoleRoute("#engine", pages).view, "engines");
  assert.equal(parseConsoleRoute("#unknown", pages).view, "overview");
});

test("search only includes agents and rooms belonging to the current authenticated snapshot", () => {
  const snapshot = { project: { id: "a" } };
  const collab = { matchesSnapshot: value => value === snapshot, agents: [{ id: "agent", name: "Codex" }], rooms: [{ id: "room", name: "项目群聊", type: "project" }] };
  const s = { snapshot, collab };
  assert.equal(shellSearchItems(s, pages, "codex")[0].id, "agent");
  assert.equal(shellSearchItems(s, pages, "项目群聊")[0].view, "rooms");
  for (const blocked of [{ authRequired: true }, { authPending: true }, { snapshot: { project: { id: "b" } } }])
    assert.deepEqual(shellSearchItems({ ...s, ...blocked }, pages, "codex"), []);
});

test("status never invents live agent counts and escapes displayed project fields", () => {
  const snapshot = { project: { repo: "fixture/<script>" } };
  const collab = { matchesSnapshot: value => value === snapshot, loaded: true, stream: "live", agents: [{ status: "idle" }, { status: "offline" }] };
  const html = renderShellStatus({ mode: "live", snapshot, collab });
  assert.ok(html.includes("1/2"));
  assert.match(html, /SSE 已连接/);
  assert.ok(html.includes("fixture/&lt;script&gt;"));
  assert.doesNotMatch(renderShellStatus({ mode: "live", snapshot }), /Agent <b>/);
  const signedOut = renderShellStatus({ mode: "live", snapshot, collab, authRequired: true });
  assert.ok(!signedOut.includes("1/2") && !signedOut.includes("fixture/"));
});
