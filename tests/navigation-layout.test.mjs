import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  NAV_GROUPS,
  renderSidebar,
} from "../apps/console/public/navigation.js";
import { pages } from "../apps/console/public/views.js";

const publicHash = view => "#" + (view === "ai-evaluations" ? "eval" : view);
const routes = [...NAV_GROUPS.flatMap(([, ids]) => ids), "settings"];

test("each sidebar route is the sole current link and the collapsed project keeps its name", () => {
  for (const view of routes) {
    const html = renderSidebar(
      {
        view,
        sidebarCollapsed: true,
        snapshot: { project: { repo: 'org/long-"name"&more' } },
      },
      pages,
    );
    const current = html.match(/<a [^>]*aria-current="page"[^>]*>/g);
    assert.equal(current?.length, 1);
    assert.ok(current[0].includes(`href="${publicHash(view)}"`));
    assert.match(html, /aria-label="当前项目：long-&quot;name&quot;&amp;more"/);
  }
});

// NAV_BROWSER=chrome node --test tests/navigation-layout.test.mjs with local Playwright.
if (process.env.NAV_BROWSER) {
  test("legacy console sidebar in a browser", async (t) => {
    const { chromium } = createRequire(import.meta.url)("playwright");
    const browser = await chromium.launch({
      channel: process.env.NAV_BROWSER,
      ignoreDefaultArgs: ["--hide-scrollbars"],
    });
    t.after(() => browser.close());
    t.diagnostic(`Chrome ${browser.version()}`);
    const page = await browser.newPage({
      reducedMotion: "reduce",
      serviceWorkers: "block",
    });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.setDefaultTimeout(3500);
    const origin = "http://127.0.0.1";
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== origin || !/^\/healing\/[\w./-]*$/.test(url.pathname))
        return route.abort();
      const file = url.pathname.slice("/healing/".length) || "index.html";
      const path = fileURLToPath(
        new URL(`../apps/console/public/${file}`, import.meta.url),
      );
      return route.fulfill({ path });
    });
    await page.goto(`${origin}/healing/?demo=1#overview`);
    const side = page.locator(".sidebar");
    const toggle = page.locator(".sidebar-collapse");
    const open = page.locator(".mobile-menu");
    await side.waitFor();

    const afterLayout = () =>
      page.evaluate(
        () =>
          new Promise((resolve) => {
            const win = globalThis;
            win.requestAnimationFrame(() => win.requestAnimationFrame(resolve));
          }),
      );
    async function check(width, height, collapsed, view) {
      await page.setViewportSize({ width, height });
      if (width <= 650) {
        await open.click();
      } else if (
        (await toggle.getAttribute("aria-expanded")) === String(collapsed)
      ) {
        await toggle.click();
      }
      await side.locator(`[aria-current="page"][data-nav="${view}"]`).waitFor();
      await side.locator(".project-copy b").evaluate((node) => {
        node.textContent = "long-project-".repeat(15);
      });
      await afterLayout();
      const result = await side.evaluate(measure);
      t.diagnostic(`${width}x${height} ${view} ${JSON.stringify(result)}`);
      assert.deepEqual(result.errors, []);
      assert.equal(result.width, collapsed ? 58 : width <= 650 ? width : 204);
      for (const id of routes) {
        const item = side.locator(`[data-nav="${id}"]`);
        await item.focus();
        assert.ok(
          await item.evaluate(hitTest),
          `${id} must be fully reachable`,
        );
      }
    }
    await t.test("full height", () => check(1920, 920, false, "overview"));
    await t.test("reported viewport", () => check(1917, 850, false, "overview"));
    await t.test("laptop", () => check(1366, 768, false, "overview"));
    await t.test("short desktops show all groups above settings", async () => {
      const heights = [760, 759, 757, 740, 720, 700, 680, 660, 659, 640, 620, 600];
      for (const height of heights) {
        await page.setViewportSize({ width: 1366, height });
        await afterLayout();
        const result = await side.evaluate(measure);
        assert.deepEqual(result.errors, [], `height ${height}`);
        assert.ok(result.last <= result.scrollBottom, `height ${height}`);
      }
    });
    await t.test("resizing preserves manual sidebar scrolling", async () => {
      await page.setViewportSize({ width: 1366, height: 520 });
      await afterLayout();
      const list = side.locator(".sidebar-scroll");
      await list.evaluate((node) => { node.scrollTop = node.scrollHeight; });
      await afterLayout();
      const before = await list.evaluate((node) => node.scrollTop);
      assert.ok(before > 0);
      await page.setViewportSize({ width: 1366, height: 480 });
      await afterLayout();
      assert.equal(await list.evaluate((node) => node.scrollTop), before);
    });
    await t.test("collapsed", () => check(1366, 768, true, "overview"));
    await t.test("short rail and last route", async () => {
      await page.setViewportSize({ width: 900, height: 480 });
      await page.goto(`${origin}/healing/?demo=1#radar`);
      await check(900, 480, true, "radar");
      const last = side.locator('[data-nav="radar"]');
      await last.hover();
      await afterLayout();
      const tip = await last.locator(".nav-tooltip").boundingBox();
      const row = await last.boundingBox();
      t.diagnostic(JSON.stringify({ tip, row }));
      assert.ok(tip && tip.x >= 58 && tip.y >= 0 && tip.y + tip.height <= 480);
      assert.equal(tip.y + tip.height / 2, row.y + row.height / 2);
    });
    await t.test("shrinking the rail keeps the active route visible", async () => {
      for (const height of [360, 320, 280, 260, 240, 480, 600, 720, 768]) {
        await page.setViewportSize({ width: 900, height });
        await afterLayout();
        const result = await side.evaluate(measure);
        assert.deepEqual(result.errors, [], `height ${height}`);
        if (height >= 600) assert.ok(result.last <= result.scrollBottom);
      }
    });
    await t.test("drawer keeps the last route across density changes", async () => {
      await page.setViewportSize({ width: 390, height: 660 });
      await open.click();
      await afterLayout();
      const active = side.locator('[aria-current="page"]');
      try {
        for (const height of [660, 659, 640, 600, 240, 480, 660]) {
          await page.setViewportSize({ width: 390, height });
          await afterLayout();
          assert.ok(await active.evaluate(hitTest), `height ${height}`);
          assert.ok((await active.boundingBox()).height >= 42);
          assert.ok(await side.locator(".sidebar-theme").evaluate(hitTest));
        }
      } finally {
        await page.locator(".sidebar-close").click();
      }
    });
    await t.test("narrow drawer after desktop collapse", async () => {
      await check(390, 640, false, "radar");
      for (const view of routes) {
        await side.locator(`[data-nav="${view}"]`).click();
        await page.locator(".sidebar:not(.mobile-open)").waitFor({ state: "attached" });
        assert.equal(await side.getAttribute("aria-modal"), null);
        assert.equal(await open.getAttribute("aria-expanded"), "false");
        assert.equal(await side.boundingBox(), null);
        assert.equal((await page.locator(".shell").boundingBox()).x, 0);
        assert.equal((await page.locator(".mobile-groups").boundingBox()).height, 66);
        assert.equal(new URL(page.url()).hash, publicHash(view));
        await open.click();
        await afterLayout();
        const current = side.locator('[aria-current="page"]');
        assert.equal(await current.getAttribute("data-nav"), view);
        assert.ok(await current.evaluate(hitTest), view);
      }
      await page.locator(".sidebar-close").click();
      await page.setViewportSize({ width: 1366, height: 768 });
      await toggle.waitFor();
      assert.equal(await toggle.getAttribute("aria-expanded"), "false");
      await side.locator(".sidebar-theme").click();
      assert.equal(
        await page.locator("html").getAttribute("data-theme"),
        "dark",
      );
      await check(1366, 768, true, "settings");
    });
    await t.test(
      "short expanded window keeps the selection on resize",
      async () => {
        await toggle.click();
        await side.locator('[data-nav="radar"]').click();
        await check(760, 360, false, "radar");
        await check(320, 568, false, "radar");
      },
    );
    await t.test("navigation still works without ResizeObserver", async () => {
      await page.setViewportSize({ width: 1366, height: 768 });
      await page.addInitScript(() => { delete globalThis.ResizeObserver; });
      await page.reload();
      await side.locator('[data-nav="overview"]').click();
      await side.locator('[data-nav="overview"][aria-current="page"]').waitFor();
      assert.equal(await page.evaluate(() => typeof ResizeObserver), "undefined");
      await page.setViewportSize({ width: 900, height: 480 });
      await page.goto(`${origin}/healing/?demo=1#radar`);
      const active = side.locator('[data-nav="radar"][aria-current="page"]');
      await active.waitFor();
      await afterLayout();
      assert.ok(await active.evaluate(hitTest));
      await page.setViewportSize({ width: 900, height: 320 });
      await afterLayout();
      assert.ok(await active.evaluate(hitTest));
    });
    await t.test("mobile report controls and task actions remain reachable", async () => {
      await page.setViewportSize({ width: 375, height: 812 });
      await page.goto(`${origin}/healing/?demo=1#overview`);
      await page.locator("#report-open").click();
      const pause = page.locator("#report-pause");
      await pause.click();
      assert.equal(await pause.innerText(), "恢复刷新");
      await pause.click();
      assert.equal(await pause.innerText(), "暂停刷新");
      await page.locator("#report-close").click();
      await page.locator("#report-open").waitFor();
      await open.click();
      await page.locator('[data-nav="tasks"]').click();
      for (const action of ["refresh", "ci-import-open", "new-task"]) {
        const button = page.locator(`.page-heading [data-action="${action}"]`);
        assert.ok(await button.isVisible(), action);
        assert.ok(await button.evaluate(hitTest), action);
      }
    });
    await t.test("mobile filter selection stays visible after the view is rebuilt", async (filters) => {
      await page.setViewportSize({ width: 375, height: 812 });
      for (const [view, selector] of [
        ["trace", ".r98-chips button"],
        ["activity", "[data-action=ops99-action-kind]"],
        ["knowledge", ".k100-chips [data-action=kr100-stage]"],
        ["radar", "[data-action=kr100-decision-filter]"],
      ]) {
        await filters.test(view, async () => {
          await page.goto(`${origin}/healing/?demo=1${publicHash(view)}`);
          const choices = page.locator(selector);
          for (const selected of [choices.last(), choices.first()]) {
            await selected.click();
            await afterLayout();
            assert.equal(await selected.getAttribute("aria-pressed"), "true");
            assert.ok(await selected.evaluate(button => {
              const item = button.getBoundingClientRect();
              const bar = button.parentElement.getBoundingClientRect();
              return item.left >= bar.left - 1 && item.right <= bar.right + 1;
            }), "the selected filter must be inside the horizontal list");
          }
        });
      }
    });
    assert.deepEqual(errors, []);
  });
}

function hitTest(node) {
  const r = node.getBoundingClientRect();
  return [r.top + 1, r.bottom - 1].every((y) =>
    node.contains(node.ownerDocument.elementFromPoint(r.x + r.width / 2, y)),
  );
}

function measure(side) {
  const errors = [];
  const get = (selector) => side.querySelector(selector);
  const style = (node) => side.ownerDocument.defaultView.getComputedStyle(node);
  const rect = (node) => node.getBoundingClientRect();
  const center = (r) => r.x + r.width / 2;
  const scroll = get(".sidebar-scroll");
  const frame = rect(scroll);
  const width = rect(side).width;
  const collapsed = width === 58;
  const mobile = side.classList.contains("mobile-open");
  const range = side.ownerDocument.createRange();
  range.selectNodeContents(get(".brand-copy").firstChild);
  const textTop = range.getBoundingClientRect().top;
  range.selectNodeContents(get(".brand-dot"));
  const dotDelta = range.getBoundingClientRect().top - textTop;
  if (dotDelta || (!collapsed && !rect(get(".brand-copy")).width))
    errors.push("heal.");
  const project = get(".project-copy b");
  if (
    !collapsed &&
    (project.clientWidth === 0 ||
      project.scrollWidth <= project.clientWidth ||
      style(project).textOverflow !== "ellipsis")
  )
    errors.push("long project");
  const items = [...side.querySelectorAll("[data-nav]")];
  const last = rect(items.at(-2)).bottom;
  const settings = rect(items.at(-1)).top;
  const iconX = center(rect(get(".nav-item svg")));
  if (collapsed && iconX !== width / 2) errors.push("rail center");
  if (!mobile && center(rect(get(".sidebar-theme"))) !== iconX)
    errors.push("theme alignment");
  if (collapsed && center(rect(get(".project-avatar"))) !== iconX)
    errors.push("avatar");
  for (const item of items) {
    const icon = rect(item.querySelector("svg"));
    const row = rect(item);
    if (icon.y + icon.height / 2 !== row.y + row.height / 2)
      errors.push("icon alignment");
    if (mobile && item.dataset.nav === "settings") {
      if (!hitTestHeader(item) || center(icon) !== center(row))
        errors.push("settings alignment");
      continue;
    }
    const label = rect(item.querySelector(".nav-copy"));
    if (
      center(icon) !== iconX ||
      (collapsed ? label.width : label.x - icon.right !== 11)
    )
      errors.push(item.dataset.nav);
  }
  const current = get('[aria-current="page"]');
  const active = rect(current);
  if (
    scroll.contains(current) &&
    (active.top < frame.top || active.bottom > frame.bottom)
  )
    errors.push("active clipped");
  if (
    !current.matches(".active") ||
    style(current).backgroundColor === style(side).backgroundColor ||
    style(current).backgroundColor === "rgba(0, 0, 0, 0)"
  )
    errors.push("active background");
  function hitTestHeader(node) {
    const r = rect(node);
    return r.top >= 0 && r.bottom <= frame.top && r.width >= 44 && r.height >= 44 &&
      node.contains(node.ownerDocument.elementFromPoint(center(r), r.y + r.height / 2));
  }
  if (mobile) {
    const controls = [get(".brand a"), get(".project-switch"), items.at(-1), get(".sidebar-theme"), get(".sidebar-close")];
    for (const [index, control] of controls.entries()) {
      const r = rect(control);
      if (r.bottom > frame.top || (index && r.left < rect(controls[index - 1]).right))
        errors.push("header overlap");
    }
    if (!hitTestHeader(get(".sidebar-theme")) || !hitTestHeader(get(".sidebar-close")))
      errors.push("header controls");
    const footer = rect(get(".mobile-groups"));
    if (frame.x || frame.width !== width || frame.top !== 52 || frame.bottom !== footer.top ||
        footer.height !== 66 || footer.bottom !== rect(side).bottom)
      errors.push("menu bounds");
    const tabs = [...get(".mobile-groups").children];
    if (tabs.length !== 5 || tabs.some((tab) => rect(tab).height < 44 ||
        rect(tab).top - footer.top < 6 || footer.bottom - rect(tab).bottom < 6))
      errors.push("footer spacing");
  } else {
    if (
      rect(get(".project-switch")).bottom > frame.top ||
      rect(get(".brand")).bottom > rect(get(".project-switch")).top ||
      rect(items.at(-1)).bottom > rect(get(".sidebar-tools")).top
    )
      errors.push("overlap");
    if (
      frame.bottom > settings ||
      rect(get(".sidebar-tools")).bottom > rect(side).bottom
    )
      errors.push("footer overlap");
    if (
      settings - frame.bottom < 6 ||
      rect(side).bottom - rect(get(".sidebar-tools")).bottom < 6
    )
      errors.push("footer spacing");
  }
  if (rect(side).height >= 768 && !mobile && last > frame.bottom)
    errors.push("last clipped");
  if (scroll.scrollWidth > scroll.clientWidth || side.scrollWidth > width)
    errors.push("horizontal overflow");
  if (
    scroll.scrollHeight > scroll.clientHeight &&
    style(scroll).scrollbarWidth === "none"
  )
    errors.push("hidden scrollbar");
  return {
    width,
    dotDelta,
    last,
    settings,
    scrollBottom: frame.bottom,
    errors,
  };
}
