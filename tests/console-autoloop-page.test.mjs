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

if (process.env.AUTOLOOP_UI_BROWSER === "1") {
  test("Hub header controls remain separate pointer targets and mobile refresh reaches the API", async t => {
    const { createRequire } = await import("node:module");
    const { fileURLToPath } = await import("node:url");
    const { createV20Hub } = await import("./helpers/v20-hub.mjs");
    const { chromium } = createRequire(import.meta.url)("playwright");
    const hub = await createV20Hub(t, { publicDir: fileURLToPath(new URL("../apps/console/public/", import.meta.url)) });
    const browser = await chromium.launch({ executablePath: process.env.HUB_UI_BROWSER_EXECUTABLE,
      headless: true, chromiumSandbox: true });
    t.after(() => browser.close());
    for (const width of [375, 1440]) {
      const context = await browser.newContext({ viewport: { width, height: 812 }, serviceWorkers: "block" });
      const login = await context.request.post(hub.base + "/api/healing/session", {
        headers: { Authorization: "Bearer " + hub.token, Origin: hub.base },
      });
      assert.equal(login.status(), 200);
      const page = await context.newPage();
      await page.goto(hub.base + "/#autoloop");
      await page.locator(".autoloop-workspace").getByText("尚未配置", { exact: true }).waitFor();
      const refresh = page.getByRole("button", { name: "刷新工作台", exact: true });
      for (const control of [refresh, page.getByRole("link", { name: "连接设置", exact: true }).last()]) {
        if (width === 375) {
          const box = await control.boundingBox();
          assert.ok(box.width >= 44 && box.height >= 44, "mobile header controls retain a 44px target");
        }
        assert.equal(await control.evaluate(element => {
          const rect = element.getBoundingClientRect();
          return element.contains(element.ownerDocument.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
        }), true, width + ": header control center must reach that control");
      }
      const nextRead = page.waitForResponse(response =>
        new URL(response.url()).pathname === "/api/healing/workbench/autoloop");
      await refresh.click();
      assert.equal((await nextRead).status(), 422);
      await page.locator("#toast").getByText(/刷新失败/).waitFor();
      assert.equal(new URL(page.url()).hash, "#autoloop");
      assert.equal(await page.locator(".autoloop-workspace").count(), 1);
      await context.close();
    }
  });
}
