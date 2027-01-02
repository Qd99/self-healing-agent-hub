import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { NAV_GROUPS, renderSidebar, renderTopbar } from "../apps/console/public/navigation.js";
import { icon } from "../apps/console/public/icons.js";
import { pages, renderShell } from "../apps/console/public/views.js";

const groups = ["overview", "rooms", "trace", "metrics", "knowledge"];
const routes = NAV_GROUPS.flatMap(([, ids]) => ids);
const hash = (id) => "#" + (id === "ai-evaluations" ? "eval" : id);

test("all module links use distinct available icons", () => {
  const html = renderSidebar({ view: "rooms" }, pages);
  const glyphs = routes.map((id) => {
    const glyph = icon(pages[id].icon, 18);
    assert.notEqual(glyph, icon("Circle", 18), id);
    assert.ok(html.includes(`data-nav="${id}">${glyph}`), id);
    return glyph;
  });
  assert.equal(new Set(glyphs).size, routes.length);
});

test("the title and breadcrumb reflect the selected module, including both AI routes", () => {
  for (const view of routes) {
    const html = renderTopbar({ view, snapshot: { project: { repo: "local/<p>" } } }, pages);
    assert.ok(html.includes(`<h1>${pages[view].title}</h1>`), view);
    assert.ok(html.includes(`aria-current="page">${pages[view].title}</span>`), view);
    assert.match(html, /&lt;p&gt;/);
    assert.doesNotMatch(html, /<p>[^<]*<\/a>/);
  }
});

test("the screen shortcut requires a snapshot and an authorized session", () => {
  const project = { defaultBranch: "local/<branch>" };
  const top = (snapshot, authRequired) => renderTopbar({ view: "tasks", snapshot, authRequired }, pages);
  for (const html of [top(null, false), top({ project }, true)]) {
    assert.match(html, /data-action="nav-report"[^>]* disabled/);
    assert.doesNotMatch(html, /默认分支/);
  }
  assert.match(top({ project }, false), /默认分支 · local\/&lt;branch&gt;/);
});

test("moving task controls preserves permission, pending, and failure states", () => {
  const state = {
    view: "tasks", mode: "live", loading: true,
    snapshot: { capabilities: { trigger: true }, tasks: [] },
  };
  const button = (html, action) => {
    const tag = html.match(new RegExp(`<button [^>]*data-action="${action}"[^>]*>`));
    assert.ok(tag, action);
    return tag[0];
  };
  const allowed = renderShell(state);
  assert.match(button(allowed, "refresh"), /aria-busy="true"/);
  assert.doesNotMatch(button(allowed, "new-task"), /disabled/);
  assert.doesNotMatch(button(allowed, "ci-import-open"), /disabled/);
  const denied = renderShell({ ...state, snapshot: { capabilities: { trigger: false } } });
  assert.match(button(denied, "new-task"), /disabled/);
  assert.doesNotMatch(button(denied, "ci-import-open"), /disabled/);
  for (const extra of [{ authRequired: true }, { pendingAction: "pending" }, { snapshot: null }]) {
    const html = renderShell({ ...state, ...extra });
    assert.match(button(html, "new-task"), /disabled/);
    assert.match(button(html, "ci-import-open"), /disabled/);
  }
  assert.match(renderShell({ ...state, loading: false, snapshot: null }), /尚未连接管理服务/);
});

if (process.env.NAV_BROWSER) {
  test("the production shell renders the five groups and the full module list offline", async (t) => {
    const { chromium } = createRequire(import.meta.url)("playwright");
    const browser = await chromium.launch({
      channel: process.env.NAV_BROWSER,
      ignoreDefaultArgs: ["--hide-scrollbars"],
    });
    t.after(() => browser.close());
    t.diagnostic(`Chromium ${browser.version()}`);
    for (const width of [1280, 375]) {
      const mobile = width === 375;
      const height = mobile ? 812 : 800;
      for (const theme of ["light", "dark"]) {
        await t.test(`${width}x${height} ${theme}`, async (t) => {
          const page = await browser.newPage({
            viewport: { width, height },
            offline: true,
            hasTouch: mobile,
            locale: "zh-CN",
            serviceWorkers: "block",
            reducedMotion: "reduce",
          });
          t.after(() => page.close());
          page.setDefaultTimeout(4000);
          const errors = [];
          page.on("pageerror", (error) => errors.push(error.message));
          await page.route("**/*", (route) => {
            const request = route.request();
            const url = new URL(request.url());
            if (request.method() !== "GET" || url.origin !== "http://127.0.0.1" ||
              !/^\/healing\/[\w./-]*\.(js|mjs|css|html|svg)$/.test(url.pathname)) {
              errors.push("unexpected request");
              return route.abort();
            }
            const path = fileURLToPath(new URL("../apps/console/public/" +
              url.pathname.slice("/healing/".length), import.meta.url));
            return route.fulfill({ path });
          });
          await page.goto("http://127.0.0.1/healing/index.html?demo=1#tasks", { timeout: 15000 });
          const side = page.locator(".sidebar");
          const open = page.locator(".mobile-menu");
          const tabs = page.locator(".mobile-groups");
          const title = page.locator(".topbar h1");
          await side.waitFor({ state: "attached" });
          if (theme === "dark") {
            if (mobile) await open.tap();
            await side.locator(".sidebar-theme").click();
            if (mobile) await page.keyboard.press("Escape");
          }
          assert.equal(await page.locator("html").getAttribute("data-theme"), theme);
          const layout = await page.evaluate(() => {
            const box = (selector) => {
              const r = globalThis.document.querySelector(selector)?.getBoundingClientRect();
              return r && [r.x, r.y, r.width, r.height];
            };
            return {
              side: box(".sidebar"), shell: box(".shell"), tabs: box(".mobile-groups"),
              top: box(".topbar"), title: box(".topbar h1, .page-heading h1"),
            };
          });
          t.diagnostic(JSON.stringify(layout));
          if (mobile) {
            assert.equal(layout.shell[0], 0);
            assert.equal(layout.title[0], 14);
            assert.equal(layout.title[3], 20.25);
            assert.deepEqual(layout.tabs, [0, height - 66, width, 66]);
            await open.tap();
            const visible = await side.locator(".sidebar-scroll [data-nav]").evaluateAll(nodes =>
              nodes.filter(node => {
                const r = node.getBoundingClientRect();
                return r.top >= 52 && r.bottom <= 746;
              }).map(node => node.dataset.nav),
            );
            assert.deepEqual(visible, routes.slice(0, 9));
            await side.locator(".sidebar-close").tap();
            assert.deepEqual(await tabs.locator("a").allTextContents(), NAV_GROUPS.map(([label]) => label));
            assert.deepEqual(await tabs.locator("a").evaluateAll((links) => links.map((a) => a.hash)), groups.map(hash));
            for (const id of groups) {
              await tabs.locator(`a[href="${hash(id)}"]`).tap();
              assert.equal(new URL(page.url()).hash, hash(id));
              assert.equal(await title.innerText(), pages[id].title);
            }
            await open.tap();
            assert.equal(await side.getAttribute("aria-modal"), "true");
            assert.equal(await open.getAttribute("aria-expanded"), "true");
            assert.equal(await side.getAttribute("role"), "dialog");
            assert.equal(await page.locator(".shell").evaluate((node) => node.inert), true);
            assert.ok(await side.locator(".sidebar-close:focus").count());
            const menu = await side.locator(".sidebar-scroll").boundingBox();
            t.diagnostic(JSON.stringify({ menu }));
            assert.deepEqual(menu, { x: 0, y: 52, width, height: height - 52 - 66 });
            await side.locator("a").first().focus();
            await page.keyboard.press("Shift+Tab");
            assert.ok(await tabs.locator("a:last-child:focus").count());
            await page.keyboard.press("Tab");
            assert.ok(await side.locator(".brand a:focus").count());
            await page.keyboard.press("Escape");
            assert.ok(await page.locator(".mobile-menu:focus").count());
            assert.equal(await page.locator(".shell").evaluate((node) => node.inert), false);
            assert.equal(new URL(page.url()).hash, "#knowledge");
          } else {
            assert.equal(layout.side[2], 204);
            assert.equal(layout.shell[0], 204);
            assert.ok(Math.abs(layout.top[3] - 74.67) < 0.01);
            assert.equal(layout.title[0], 224);
            assert.equal(layout.title[1], 26.5);
            assert.equal(await tabs.isVisible(), false);
            await resize(page, side);
          }
          for (const [label, ids] of NAV_GROUPS) {
            for (const id of ids) {
              if (mobile) await open.tap();
              const item = side.locator(`[data-nav="${id}"]`);
              if (mobile) await item.tap();
              else await item.click();
              assert.equal(new URL(page.url()).hash, hash(id));
              assert.equal(await title.innerText(), pages[id].title);
              assert.equal(await title.evaluate((node) => globalThis.getComputedStyle(node).fontSize), mobile ? "15px" : "15.5px");
              assert.equal(await page.locator(".breadcrumb-current").innerText(), pages[id].title);
              assert.ok(await page.locator(".topbar [data-action=nav-report]").isVisible(), id);
              assert.equal(await side.locator("[aria-current=page]").getAttribute("data-nav"), id);
              for (const selector of ["html", "#app"]) {
                const overflow = await page.locator(selector).evaluate((node) => node.scrollWidth - node.clientWidth);
                assert.ok(overflow <= 0, `${id}: ${selector} overflow ${overflow}`);
              }
              if (mobile) {
                assert.equal(await tabs.locator("[aria-current]").innerText(), label);
                assert.equal(await side.isVisible(), false);
                assert.equal(await page.locator("#app").evaluate(node => node.scrollTop), 0, id);
                const bars = page.locator('nav[aria-label="主操作"]:visible, #wb-refresh:visible, .af-decision-actions:visible');
                for (const bar of await bars.all()) {
                  const position = await bar.evaluate(node => globalThis.getComputedStyle(node).position);
                  if (position !== "fixed") {
                    await bar.evaluate(node => node.scrollIntoView({ block: "center" }));
                  }
                  const rect = await bar.boundingBox();
                  const name = await bar.evaluate(node => node.id || node.className);
                  const info = `${id} ${name} ${position} ${JSON.stringify(rect)}`;
                  assert.ok(rect.y >= 52 && rect.y + rect.height <= height - 66, info);
                  if (position === "fixed") assert.equal(rect.y + rect.height, height - 66, info);
                  assert.ok(await bar.evaluate(node => {
                    const r = node.getBoundingClientRect();
                    return node.contains(node.ownerDocument.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
                  }), info);
                }
              } else {
                const expected = ["rooms", "dm"].includes(id) ? 58 : 204;
                assert.equal((await side.boundingBox()).width, expected, id);
                assert.equal(await side.locator("[role=separator]").getAttribute("aria-valuenow"), String(expected));
              }
            }
          }
          t.diagnostic("19 routes");
          if (mobile) {
            await open.tap();
            assert.equal(await tabs.locator("a").count(), 5);
            await tabs.locator('a[href="#overview"]').tap();
            assert.equal(new URL(page.url()).hash, "#overview");
            assert.equal(await side.isVisible(), false);
            await tabs.locator('a[href="#trace"]').tap();
          }
          await page.locator(".topbar [data-action=nav-report]").click();
          assert.equal(await tabs.isVisible(), false);
          await page.locator("#report-close").click();
          await page.locator(".topbar-settings").click();
          await page.locator('html[data-view="settings"]').waitFor();
          assert.equal(await title.innerText(), pages.settings.title);
          await page.locator(".breadcrumb a").click();
          await page.locator('html[data-view="overview"]').waitFor();
          if (mobile) await open.tap();
          await side.locator('[data-nav="settings"]').click();
          assert.equal(new URL(page.url()).hash, "#settings");
          assert.equal(await title.innerText(), pages.settings.title);
          assert.deepEqual(errors, []);
        });
      }
    }
  });
}

async function resize(page, side) {
  const handle = side.locator("[role=separator]");
  const box = await handle.boundingBox();
  await page.mouse.move(box.x + 2, box.y + 90);
  await page.mouse.down();
  await page.mouse.move(box.x + 42, box.y + 90);
  await page.mouse.up();
  assert.equal((await side.boundingBox()).width, 244);
  await handle.focus();
  for (const [key, width] of [["Home", 58], ["ArrowRight", 160], ["End", 360], ["ArrowLeft", 344]]) {
    await page.keyboard.press(key);
    assert.equal((await side.boundingBox()).width, width);
    assert.equal(await handle.getAttribute("aria-valuenow"), String(width));
  }
  const start = await handle.boundingBox();
  await page.mouse.move(start.x + 2, 90);
  await page.mouse.down();
  await page.mouse.move(start.x - 138, 90);
  await page.mouse.up();
  await page.reload();
  await side.waitFor();
  assert.equal((await side.boundingBox()).width, 204);
}
