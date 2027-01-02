import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const pub = (name) =>
  readFile(new URL(`../apps/console/public/${name}`, import.meta.url), "utf8");

test("#97/#98/collab share the Hub workbench type scale, no large type", async () => {
  for (const file of ["workspace97.css", "rnd98.css", "collab.css"]) {
    const css = await pub(file);
    assert.match(css, /font-size: 13\.5px; line-height: 1\.55/, file);
    assert.match(css, /background: var\(--nav-active\)/, file);
    assert.match(css, /border-radius: 14px/, file);
    assert.doesNotMatch(css, /font-size: (2[1-9]|1[7-9])px/, file);
  }
  const rnd = await pub("rnd98.css");
  assert.doesNotMatch(rnd, /max-width: 880px/);
  assert.match(rnd, /\.r98-primary \{[^}]*background: var\(--accent\)/);
});

test("decision KPI strip renders only on the overview page", async () => {
  const views = await pub("workspace97-views.js");
  assert.equal(views.match(/\$\{decisionLine\(s\)\}/g).length, 1);
  const overview = views.slice(views.indexOf("renderOverview97"));
  assert.match(overview, /\$\{decisionLine\(s\)\}/);
});

test("sidebar is drag-resizable and chat views auto-collapse to icon rail", async () => {
  const [nav, navCss, app] = await Promise.all([
    pub("navigation.js"),
    pub("navigation.css"),
    pub("app.js"),
  ]);
  assert.match(nav, /data-sidebar-resize/);
  assert.match(nav, /s\.view === "rooms" \|\| s\.view === "dm"/);
  assert.match(navCss, /\.sidebar-resize \{[^}]*cursor: col-resize/);
  assert.match(app, /heal-sidebar-width/);
  assert.match(app, /chatFocusView\(\) && !state\.navExpandedInChat/);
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
