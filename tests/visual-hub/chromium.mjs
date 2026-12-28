import assert from "node:assert/strict";
import { projectError, projectLine } from "./diagnostic.mjs";
import os from "node:os";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { createV20Hub } from "./candidate/tests/helpers/v20-hub.mjs";
const root = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { chromium } = require("./driver/package");
const out = process.env.QA_OUTPUT || "/tmp/qa-evidence";
await fs.mkdir(out, { recursive: true });
const report = {
  sha: "09a42d6ba38ab4b3f32b78de65ae974a0f5c2cfc",
  tree: "bf3ffc8f3a5f7dc189cc8718cc2d1c7d4e0dd7f4",
  baseline: "ac7768f91d95f1299d69196d91a862ed87139a0c",
  smoke: { status: "pending", phases: [] },
  matrix: [],
  legacyComparisons: [],
  failures: [],
  checks: [],
  shots: [],
};
const persist = () =>
  fs.writeFile(path.join(out, "result.json"), JSON.stringify(report, null, 2));
const cleanups = [];
const hash = (b) => createHash("sha256").update(b).digest("hex");
const shot = async (page, name) => {
  const buf = await page.screenshot({
    animations: "disabled",
    caret: "hide",
    path: path.join(out, name + ".png"),
  });
  const digest = hash(buf);
  report.shots.push({ name, bytes: buf.length, digest });
  return digest;
};
const clock = () => Date.UTC(2026, 11, 28, 0, 0, 0);
const routes = [
  ["overview", "最近执行"],
  ["tasks", "当前快照 ·"],
  ["requirements", "GitHub 需求与 Pull Requests"],
  ["trace", "已采集的执行事件"],
  ["tests", "独立 QA 作业"],
  ["delivery", "PR 与 CI 核验记录"],
  ["jenkins", "Jenkins 来源未配置"],
  ["monitor", "Prometheus 实测指标"],
  ["healing", "故障指纹"],
  ["workers", "Hub 执行引擎"],
  ["audit", "搜索当前快照"],
  ["knowledge", "评估记录"],
  ["radar", "技术雷达记录"],
  ["settings", null],
];
const entries = { native: "/v20/", default: "/", compat: "/console-v20.html" };
const oldAliases = {
  monitor: "metrics",
  workers: "engines",
  audit: "activity",
};
const cap = Object.create(null),
  palette = new Map();
const legacyMarkers = {
  overview: ["#home-tasks-title", "最近任务"],
  tasks: ['.tl-workspace [aria-label="按任务状态筛选"]', "运行中"],
  requirements: [".rw-workspace .rw-rail", "需求列表"],
  trace: ["#trace-runs-heading", "运行记录"],
  tests: [".wb-reading", "禅道用例目录"],
  delivery: ["#delivery-verification-title", "PR 与 CI 核验记录"],
  jenkins: [".jenkins-toolbar", "失败构建与修复核验"],
  metrics: [".wb-workspace", "服务性能"],
  healing: ["#healing-attention-title", "需要处理的任务"],
  engines: ["[data-worker-observations]", "本地资源采样"],
  activity: [".adm-list-summary", "条操作记录"],
  knowledge: [".wb-workspace", "独立评估"],
  radar: [".wb-workspace", "技术候选"],
  settings: [".cs-list-heading", "服务连接"],
};
const checkpoint = (val) => {
  report.checks.push(val);
};
let browser;
const started = performance.now();
async function phase(name) {
  report.smoke.phases.push({
    name,
    elapsedMs: Math.round(performance.now() - started),
  });
  await persist();
}
async function flag(file) {
  try {
    const raw = (await fs.readFile(file, "utf8")).trim();
    return /^\d+$/.test(raw) ? BigInt(raw) > 0n : "unknown";
  } catch {
    return "unknown";
  }
}
async function browserPreflight() {
  await phase("container-preflight");
  assert.notEqual(process.getuid(), 0, "container must not be root");
  const ifaces = Object.keys(os.networkInterfaces());
  assert(ifaces.length === 1 && ifaces[0] === "lo", "only loopback is allowed");
  const status = await fs.readFile("/proc/self/status", "utf8");
  assert(/^Seccomp:\s+2$/m.test(status), "container seccomp filter missing");
  assert(
    !(await fs.access("/var/run/docker.sock").then(
      () => true,
      () => false,
    )),
    "Docker socket present",
  );
  report.smoke.environment = {
    nonRoot: true,
    networkOnlyLoopback: true,
    dockerSocketAbsent: true,
    seccompFiltered: true,
    noNewPrivileges: /^NoNewPrivs:\s+1$/m.test(status),
    effectiveCapsZero: /^CapEff:\s+0+$/m.test(status),
    // Read-only advertised OS policy: these values do not prove that any syscall was denied.
    unprivilegedUsernsConfigured: await flag(
      "/proc/sys/kernel/unprivileged_userns_clone",
    ),
    apparmorUsernsRestrictionConfigured: await flag(
      "/proc/sys/kernel/apparmor_restrict_unprivileged_userns",
    ),
    positiveUserNamespaceCapacity: await flag(
      "/proc/sys/user/max_user_namespaces",
    ),
  };
  assert(
    report.smoke.environment.noNewPrivileges &&
      report.smoke.environment.effectiveCapsZero,
    "container hardening not in effect",
  );
  await phase("browser-launch");
  browser = await chromium.launch({
    channel: "chromium",
    headless: true,
    chromiumSandbox: true,
  });
  await phase("local-blank-page");
  const pp = await browser.newPage();
  await pp.goto("about:blank");
  await pp.setContent("<main>isolated browser smoke</main>");
  assert(
    await pp.getByText("isolated browser smoke", { exact: true }).isVisible(),
    "blank smoke document was not painted",
  );
  await phase("browser-sandbox-check");
  await pp.goto("chrome://sandbox");
  const s = await pp.locator("body").innerText();
  report.sandbox = {
    seccompBpf: /Seccomp.BPF sandbox\s+Yes/i.test(s),
    namespaceOrSuid:
      /(?:SUID sandbox|Namespace sandbox|PID namespaces)\s+Yes/i.test(s),
  };
  assert(
    /Seccomp.BPF sandbox\s+Yes/i.test(s) &&
      /(?:SUID sandbox|Namespace sandbox|PID namespaces)\s+Yes/i.test(s),
    "browser sandbox flags did not verify",
  );
  await pp.goto("chrome://version");
  const cmd = await pp.locator("#command_line").innerText();
  assert(
    !/(?:--no-sandbox|--disable-setuid-sandbox|--disable-seccomp-filter-sandbox)(?:\s|$)/.test(
      cmd,
    ),
    "browser sandbox disabled",
  );
  report.browser = browser.version();
  assert.match(report.browser, /^140\.0\.7339\.186$/);
  await pp.close();
  report.smoke.status = "passed";
  await phase("smoke-complete");
  checkpoint(
    "Verified nonroot, network=none/loopback only, container seccomp, isolated browser Chromium sandbox and revision",
  );
}
async function fixture(tree) {
  const hub = await createV20Hub(
    { after: (f) => cleanups.push(f) },
    {
      publicDir: path.join(root, tree, "apps/console/public"),
      clock,
      integrationsConfig: {},
      integrationsEnv: {},
      integrationsFetch: async () => {
        throw Error("no external integrations in browser QA");
      },
    },
  );
  const { cookie } = await hub.login();
  const [name, ...value] = cookie.split("=");
  return {
    base: hub.base,
    cookie: { name, value: value.join("="), url: hub.base, httpOnly: true },
  };
}
async function makePage(env, viewport, theme) {
  const context = await browser.newContext({
    viewport,
    colorScheme: theme,
    deviceScaleFactor: 1,
    locale: "zh-CN",
    timezoneId: "Asia/Shanghai",
    serviceWorkers: "block",
    acceptDownloads: false,
  });
  await context.addCookies([env.cookie]);
  await context.addInitScript((t) => {
    localStorage.setItem("heal-theme", t);
    localStorage.setItem("heal-v20-theme", t);
  }, theme);
  const page = await context.newPage();
  page.setDefaultTimeout(4000);
  await page.clock.setFixedTime(new Date(clock()));
  const issues = [];
  page.on("pageerror", (e) =>
    issues.push({ type: "pageerror", error: projectError(e) }),
  );
  page.on("console", (msg) => {
    if (msg.type() === "error")
      issues.push({
        type: "console",
        lines: msg
          .text()
          .split(/\r\n|\n|\r/)
          .map((line) => projectLine(line, false)),
      });
  });
  await page.route("**/*", (r) => {
    const u = new URL(r.request().url());
    if (u.origin !== env.base) {
      issues.push("attempted off-origin request");
      return r.abort();
    }
    return r.continue();
  });
  return { context, page, issues };
}
async function stable(page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((r) =>
      requestAnimationFrame(() => requestAnimationFrame(r)),
    );
  });
}
async function waitReady(page, kind, id, sentinel) {
  if (kind === "native") {
    await page.waitForFunction(
      (route) =>
        document
          .querySelector('.v-sidebar a[aria-current="page"]')
          ?.getAttribute("href") ===
          "#" + route &&
        document
          .querySelector(".v-top-actions")
          ?.innerText.includes("真实快照"),
      id,
    );
    if (sentinel)
      await page.waitForFunction(
        (text) => document.querySelector("#v20-main")?.innerText.includes(text),
        sentinel,
      );
    else
      await page
        .locator('#v20-main a[href="/models"]')
        .first()
        .waitFor({ state: "attached" });
  } else {
    await page.waitForFunction(
      (route) =>
        document.documentElement.dataset.view === route &&
        document.querySelector(
          '[data-nav="' + route + '"][aria-current="page"]',
        ) &&
        !document.querySelector(".skeleton-block") &&
        !document.querySelector("#main-content #session-form") &&
        (document.querySelector("#main-content")?.innerText || "").length > 30,
      id,
    );
    const [selector, text] = legacyMarkers[id];
    await page.waitForFunction(
      ({ selector, text }) => {
        const m = document.querySelector("#main-content");
        return (
          !m?.querySelector(".connection-unavailable,#session-form") &&
          m?.querySelector(selector)?.innerText?.includes(text)
        );
      },
      { selector, text },
    );
    if (["radar", "knowledge"].includes(id))
      await page.waitForFunction(() =>
        document
          .querySelector("#main-content")
          ?.innerText.includes("版本化记录"),
      );
    if (id === "metrics")
      await page
        .locator("#main-content .wm-panel #wb-namespace")
        .waitFor({ state: "attached" });
  }
  await stable(page);
}
async function layout(page, theme, viewport) {
  const val = await page.evaluate(() => ({
    theme: document.documentElement.dataset.theme,
    w: window.innerWidth,
    h: window.innerHeight,
    sw: document.documentElement.scrollWidth,
    palette: [
      document.body,
      document.querySelector("aside"),
      document.querySelector("main"),
    ].map(
      (el) =>
        el && [
          getComputedStyle(el).color,
          getComputedStyle(el).backgroundColor,
        ],
    ),
    main: document.querySelector("main")?.getBoundingClientRect().toJSON(),
    text: (document.querySelector("main")?.innerText || "").length,
  }));
  assert.equal(val.theme, theme);
  assert.equal(val.w, viewport.width);
  assert.equal(val.h, viewport.height);
  assert(
    val.sw <= val.w + 1,
    "horizontal document overflow: " + val.sw + " > " + val.w,
  );
  assert(
    val.main && val.main.width > 0 && val.text > 25,
    "missing visible page content",
  );
  return val;
}
async function routeMatrix(env, kind, viewport, theme) {
  const { context, page, issues } = await makePage(env, viewport, theme);
  try {
    await page.goto(env.base + entries[kind] + "#overview", {
      waitUntil: "domcontentloaded",
    });
    for (const [route, sentinel] of routes) {
      const id = kind === "native" ? route : oldAliases[route] || route;
      const key = [kind, viewport.width, theme, id].join("-");
      const entry = { key };
      report.matrix.push(entry);
      const from = issues.length;
      try {
        const nav = page
          .locator(
            kind === "native"
              ? '.v-sidebar a[href="#' + id + '"]'
              : '[data-nav="' + id + '"]',
          )
          .first();
        if (kind !== "native" && viewport.width === 375) {
          const menu = page.locator('[data-action="open-nav"]');
          if (
            (await menu.isVisible()) &&
            (await menu.getAttribute("aria-expanded")) !== "true"
          )
            await menu.click();
        }
        await nav.focus();
        await nav.press("Enter");
        await waitReady(page, kind, id, sentinel);
        entry.layout = await layout(page, theme, viewport);
        const paletteKey = [kind, viewport.width, id].join("/");
        const colors = JSON.stringify(entry.layout.palette);
        if (theme === "light") palette.set(paletteKey, colors);
        else {
          assert(palette.has(paletteKey));
          assert.notEqual(
            colors,
            palette.get(paletteKey),
            "dark palette matches light",
          );
        }
        entry.shot = await shot(page, "route-" + key);
        entry.issues = issues.slice(from);
        assert.deepEqual(entry.issues, []);
        entry.pass = true;
      } catch (e) {
        entry.pass = false;
        entry.issue = projectError(e);
        report.failures.push({ key, reason: entry.issue });
        await shot(page, "failed-" + key).catch(() => {});
      }
    }
    if (issues.length)
      report.failures.push({
        key: kind + "/" + viewport.width + "/" + theme,
        reason: "browser issues",
        issues: [...new Set(issues)],
      });
  } finally {
    await context.close();
    await persist();
  }
}
async function workbench(env, tree, kind, viewport, theme) {
  const { page, context, issues } = await makePage(env, viewport, theme);
  const key = [kind, viewport.width, theme].join("-");
  try {
    await page.goto(env.base + entries[kind] + "#overview", {
      waitUntil: "domcontentloaded",
    });
    await waitReady(page, kind, "overview");
    await layout(page, theme, viewport);
    const metrics = {};
    const capture = async (state) => {
      await stable(page);
      metrics[state] = await shot(
        page,
        "workbench-" + tree + "-" + key + "-" + state,
      );
    };
    await capture("base");
    const card = page
      .locator("#main-content :is(.ui-metric,article,section,.card)")
      .first();
    await card.hover();
    await capture("hover");
    if (viewport.width > 375) {
      const toggle = page.locator('[data-action="sidebar-toggle"]');
      await toggle.focus();
      await toggle.press("Enter");
      await page.waitForFunction(
        () => document.documentElement.dataset.sidebar === "collapsed",
      );
      await capture("collapsed");
      await toggle.focus();
      await capture("focus");
    } else {
      const open = page.locator('[data-action="open-nav"]');
      assert(await open.isVisible(), "mobile navigation control missing");
      {
        await open.focus();
        await open.press("Enter");
        await page.locator('#primary-navigation[aria-modal="true"]').waitFor();
        await capture("mobile-nav");
        await page.locator('[data-action="close-nav"]').first().click();
        await page.waitForFunction(
          () => !document.body.classList.contains("nav-overlay-open"),
        );
        await layout(page, theme, viewport);
      }
    }
    assert.deepEqual(issues, []);
    const expected =
      viewport.width === 375
        ? ["base", "hover", "mobile-nav"]
        : ["base", "hover", "collapsed", "focus"];
    assert.deepEqual(
      Object.keys(metrics).sort(),
      expected.sort(),
      "interaction states incomplete",
    );
    if (tree === "baseline") cap[key] = metrics;
    else {
      assert.deepEqual(
        Object.keys(cap[key] || {}).sort(),
        expected.sort(),
        "baseline interaction states incomplete",
      );
      const diff = expected.filter((k) => cap[key]?.[k] !== metrics[k]);
      report.legacyComparisons.push({ key, equal: diff.length === 0, diff });
      assert.deepEqual(diff, [], "before/after screenshots differ");
    }
  } catch (e) {
    report.failures.push({
      key: "workbench-" + tree + "-" + key,
      reason: projectError(e),
    });
  } finally {
    await context.close();
    await persist();
  }
}
try {
  await browserPreflight();
  // The reporter acknowledges strict redaction before any synthetic session is created.
  assert.equal(typeof process.send, "function", "missing isolated supervisor");
  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("diagnostic handoff timed out")),
      5000,
    );
    process.once("message", (message) => {
      clearTimeout(timer);
      if (message?.event === "fixture-boundary-ack") resolve();
      else reject(new Error("bad diagnostic handoff"));
    });
    process.send({ event: "no-more-boot-logs" });
  });
  process.disconnect();
  const cand = await fixture("candidate"),
    prev = await fixture("baseline");
  for (const viewport of [
    { width: 1280, height: 800 },
    { width: 375, height: 812 },
  ])
    for (const theme of ["light", "dark"]) {
      for (const kind of ["native", "default", "compat"])
        await routeMatrix(cand, kind, viewport, theme);
      for (const kind of ["default", "compat"])
        for (const tree of ["baseline", "candidate"])
          await workbench(
            tree === "baseline" ? prev : cand,
            tree,
            kind,
            viewport,
            theme,
          );
    }
  assert.equal(report.matrix.length, 168);
  assert.equal(report.legacyComparisons.length, 8);
  assert.equal(report.failures.length, 0, "visual or interaction failures");
  report.decision = "PASS";
} catch (e) {
  report.decision =
    report.smoke.status === "passed" ? "FAIL_OR_INCOMPLETE" : "HOLD_ENV";
  if (report.smoke.status !== "passed") report.smoke.status = "blocked";
  report.fatal = projectError(e, report.smoke.status !== "passed");
  process.exitCode = 1;
} finally {
  // No product fixture is created on smoke failure. Release the private IPC even on launch errors.
  if (process.connected) process.disconnect();
  try {
    await browser?.close();
    for (const f of cleanups.reverse()) await f();
  } catch (error) {
    report.cleanupError = projectError(error);
    if (report.decision === "PASS") report.decision = "FAIL_OR_INCOMPLETE";
    process.exitCode = 1;
  }
  await persist();
}
