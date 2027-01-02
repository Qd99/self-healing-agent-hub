import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const pub = (name) =>
  readFile(new URL(`../apps/console/public/${name}`, import.meta.url), "utf8");

test("workspace, R&D and collaboration retain the prototype type scale and restrained surfaces", async () => {
  for (const [file, page, lineHeight] of [
    ["workspace97.css", "ws97-page", "1.5"],
    ["rnd98.css", "r98-page", "1.55"],
    ["collab.css", "collab-page", "1.5"],
  ]) {
    const css = await pub(file);
    assert.match(css, new RegExp(`\\.${page} \\{[^}]*font-size: 13\\.5px;\\s*line-height: ${lineHeight.replace(".", "\\.")};`), file);
    assert.doesNotMatch(css, /font-size: (2[1-9]|1[7-9])px/, file);
  }
  const workspace = await pub("workspace97.css");
  assert.match(workspace, /\.ws97-card \{[^}]*border: 0; border-radius: 0;[^}]*background: transparent; box-shadow: none;/);
  assert.match(workspace, /\.ws97-page \.tp-tabs button\[aria-pressed="true"\] \{[^}]*background: var\(--subtle\); color: var\(--ink\); font-weight: 600;/);
  const collab = await pub("collab.css");
  assert.match(collab, /\.collab-room:hover,\s*\.collab-room\.is-on \{[^}]*background: var\(--nav-active\);/);
  assert.match(collab, /\.collab-page \.btn \{[^}]*border-radius: 8px;\s*box-shadow: none;\s*background: transparent;/);
  const [shell, tokens] = await Promise.all([pub("prototype-shell.css"), pub("ui.css")]);
  assert.match(shell, /body \{ font-size: 13\.5px; line-height: 1\.5;/);
  assert.match(tokens, /--ui-card-radius: 12px;/);
  const rnd = await pub("rnd98.css");
  assert.doesNotMatch(rnd, /max-width: 880px/);
  assert.match(rnd, /\.prnd-page \.r98-card, \.prnd-page \.r98-more \{[^}]*border: 0; border-radius: 0;[^}]*background: transparent; box-shadow: none;/);
  assert.match(rnd, /\.prnd-page \.r98-primary \{[^}]*background: var\(--ink\); color: var\(--paper\);/);
});

test("decision KPI strip renders only on the overview page", async () => {
  const views = await pub("workspace97-views.js");
  assert.equal(views.match(/\$\{decisionLine\(s\)\}/g).length, 1);
  const overview = views.slice(views.indexOf("renderOverview97"));
  assert.match(overview, /\$\{decisionLine\(s\)\}/);
});

test("sidebar is drag-resizable and chat preserves the user's explicit navigation choice", async () => {
  const [nav, navCss, app] = await Promise.all([
    pub("navigation.js"),
    pub("navigation.css"),
    pub("app.js"),
  ]);
  assert.match(nav, /data-sidebar-resize/);
  assert.match(nav, /const collapsed = s\.sidebarCollapsed/);
  assert.match(navCss, /\.sidebar-resize \{[^}]*cursor: col-resize/);
  assert.match(app, /heal-sidebar-width/);
  assert.match(app, /const sidebarEffectivelyCollapsed = \(\) => state\.sidebarCollapsed/);
  assert.match(app, /addEventListener\("pointerdown"/);
  assert.match(app, /addEventListener\("dblclick"/);
  // Icon rail keeps every module one click away (nav links still rendered).
  assert.match(nav, /data-nav="\$\{id\}"/);
});

import { overviewStats } from "../apps/console/public/workspace97-model.js";
import { createDemoSnapshot } from "../apps/console/public/data.js";

test("overview reports derive 7-day trend, failures and cost ranking", () => {
  const now = Date.parse("2026-12-28T10:00:00Z");
  const st = overviewStats(createDemoSnapshot(now),
    { loaded: true, agents: [{ id: "a1", name: "Mac Codex", costTotal: 6.42 }] }, now);
  assert.equal(st.days.length, 7);
  assert.ok(st.week.total > 0);
  assert.ok(st.total >= st.week.total);
  assert.ok(Object.values(st.statusCounts).reduce((a, b) => a + b, 0) === st.total);
  assert.equal(st.costRanking[0].label, "Mac Codex");
});
