import test from "node:test";
import assert from "node:assert/strict";
import { pages, renderShell } from "../apps/console/public/views.js";
import { createDemoSnapshot } from "../apps/console/public/data.js";
import { parseConsoleRoute } from "../apps/console/public/console-route.js";
import { shellSearchItems } from "../apps/console/public/prototype-shell.js";

test("Autoloop has its own Hub route, navigation, search and refresh action", () => {
  assert.equal(parseConsoleRoute("#autoloop", pages).view, "autoloop");
  const state = { mode: "live", view: "autoloop", theme: "light", days: 7,
    snapshot: { ...createDemoSnapshot(), mode: "live" }, shellTabs: ["autoloop"] };
  const html = renderShell(state);
  assert.match(html, /href="#autoloop"[^>]*data-nav="autoloop"/);
  assert.match(html, /<h1>Autoloop<\/h1>/);
  assert.match(html, /aria-labelledby="autoloop-workspace-title"/);
  assert.match(html, /data-action="refresh"/);
  assert.doesNotMatch(html, /collab-pairing/);
  assert.equal(shellSearchItems(state, pages, "autoloop")[0].view, "autoloop");
  const busy = renderShell({ ...state, autoloopWorkspace: { state: "loading" } })
    .match(/<button [^>]*data-action="refresh"[^>]*>/)?.[0] || "";
  assert.match(busy, /aria-busy="true"/);
});
