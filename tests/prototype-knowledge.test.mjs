import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import { createRequire } from "node:module";
import { readFile, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve, join } from "node:path";
import { createApiClient } from "../apps/console/public/api-client.js";
import { createDemoSnapshot } from "../apps/console/public/data.js";
import { createKr100Controller } from "../apps/console/public/kr100-controller.js";
import { renderKnowledge100, renderRadar100 } from "../apps/console/public/kr100-views.js";
import { appendWorkbenchRecord, listWorkbenchRecords } from "../apps/healing-hub/src/workbench-records.mjs";

const SHA = "a".repeat(40);
const AT = "2027-01-01T12:00:00.000Z";
const knowledge = { title: "真实知识 <条目>", statement: "经过核对的正文", category: "fact", sourceRefs: ["PR #119"], baselineSha: SHA, status: "candidate", reviewNote: "" };
const radar = { title: "真实候选", sourceUrl: "https://github.com/fixture/source", sourceVersion: "v1", baselineSha: SHA, summary: "调研摘要", decision: "candidate", reason: "已有证据", issueNumber: null };

function setup(view = "knowledge", adjust) {
  const snapshot = createDemoSnapshot(Date.parse(AT));
  snapshot.mode = "live";
  snapshot.csrfToken = "fixture-session";
  const state = { mode: "live", snapshot, view, authRequired: false, pendingAction: "" };
  const db = { workbenchRecords: [] };
  for (const [kind, payload] of [["knowledge", knowledge], ["radar", radar]])
    appendWorkbenchRecord(db, snapshot.project, { kind, key: "fixture-" + kind, expectedVersion: 0, payload }, "fixture", AT);
  const calls = [], messages = [];
  const api = createApiClient({ fetch: async (path, init) => {
    const url = new URL(path, "https://fixture.invalid");
    calls.push({ path: url.pathname, method: init.method, query: Object.fromEntries(url.searchParams), body: init.body && JSON.parse(init.body) });
    assert.equal(url.pathname, "/api/healing/workbench/records");
    const result = init.method === "GET"
      ? listWorkbenchRecords(db.workbenchRecords, snapshot.project, { ...Object.fromEntries(url.searchParams), page: Number(url.searchParams.get("page")), pageSize: Number(url.searchParams.get("pageSize")), history: url.searchParams.get("history") === "1" })
      : appendWorkbenchRecord(db, snapshot.project, JSON.parse(init.body), "fixture", AT).value;
    return new Response(JSON.stringify(adjust ? await adjust(result, calls.at(-1)) : result), { headers: { "Content-Type": "application/json" } });
  } });
  api.setSnapshot(snapshot);
  const controller = createKr100Controller({ state, api, render() {}, toast: (...args) => messages.push(args) });
  const click = (action, value, id) => controller.handleClick({}, { dataset: { action, value, id } });
  return { state, db, calls, messages, controller, click };
}

async function submit(t, controller, id, fields, dataset = {}, value) {
  const NativeFormData = globalThis.FormData;
  t.mock.method(globalThis, "FormData", function () {
    const data = new NativeFormData();
    for (const [key, field] of Object.entries(fields)) data.set(key, field);
    return data;
  });
  try {
    assert.equal(controller.handleSubmit({ preventDefault() {}, target: { id, dataset }, submitter: { value } }), true);
    await tick();
    await tick();
  } finally { t.mock.restoreAll(); }
}

test("knowledge and radar expose prototype tabs and white list semantics without fabricated scores", async () => {
  const h = setup();
  await h.controller.sync();
  const html = renderKnowledge100(h.state);
  assert.match(html, /role="tablist"[^>]*aria-label="知识库视图"/);
  for (const label of ["条目", "晋升评审", "生命周期", "评估实验", "独立评估", "版本 diff"]) assert.ok(html.includes(label), label);
  assert.match(html, /真实知识 &lt;条目&gt;/);
  assert.ok(html.includes(">证据</th>"));
  assert.match(html, /aria-selected="true"[^>]*>条目/);
  h.click("kr100-tab", "reviews");
  assert.equal(h.state.kr100.knowledgeTab, "reviews");
  h.click("kr100-layout", "cards");
  assert.equal(h.state.kr100.layout, "cards");
  h.click("kr100-workbench-toggle");
  assert.match(renderKnowledge100(h.state), /k100-fold" open/);
  h.state.view = "radar";
  await h.controller.sync();
  const radarHtml = renderRadar100(h.state);
  for (const label of ["候选评分", "采纳流水线", "自动调研", "未采集"]) assert.ok(radarHtml.includes(label), label);
  assert.doesNotMatch(radarHtml, /下一轮.*09:00|评分[^<]*9[0-9]/);
  h.click("kr100-tab", "pipeline");
  assert.equal(h.state.kr100.radarTab, "pipeline");
  h.click("kr100-decision-filter", "candidate");
  assert.equal(h.state.kr100.radarTab, "candidates");
  assert.equal(h.state.kr100.decision, "candidate");
  assert.ok(h.calls.every(c => c.method === "GET"));
});

test("records use the real client and ledger for create, review, retire and radar decisions", async t => {
  const h = setup();
  await h.controller.sync();
  assert.deepEqual(h.calls.map(c => c.query.kind).sort(), ["evaluation", "knowledge"]);
  h.click("kr100-new-knowledge");
  await submit(t, h.controller, "kr100-knowledge-form", { key: "new-fact", ...knowledge, sourceRefs: "PR #119\nfile:fixture" });
  assert.equal(h.db.workbenchRecords.at(-1).key, "new-fact");
  const candidate = h.state.kr100.knowledge.find(r => r.key === "new-fact");
  h.click("kr100-knowledge", "", candidate.key);
  await submit(t, h.controller, "kr100-review-form", { reviewNote: "核对证据后批准", confirm: "on" }, { key: candidate.key, version: String(candidate.version) }, "approved");
  assert.equal(h.db.workbenchRecords.at(-1).payload.status, "approved");
  const approved = h.state.kr100.knowledge.find(r => r.key === candidate.key);
  await submit(t, h.controller, "kr100-review-form", { reviewNote: "适用条件已变化", confirm: "on" }, { key: approved.key, version: String(approved.version) }, "stale");
  assert.equal(h.db.workbenchRecords.at(-1).payload.status, "stale");
  h.state.view = "radar";
  await h.controller.sync();
  const row = h.state.kr100.radar[0];
  h.click("kr100-radar-decision", "adopt", row.key);
  assert.equal(h.state.kr100.radarDraftDecision, "adopt");
  await submit(t, h.controller, "kr100-decision-form", { decision: "adopt", reason: "人工采纳", issueNumber: "12", confirm: "on" }, { key: row.key, version: String(row.version) });
  assert.equal(h.db.workbenchRecords.at(-1).payload.decision, "adopt");
  assert.equal(h.db.workbenchRecords.at(-1).payload.issueNumber, 12);
  assert.ok(h.calls.filter(c => c.method === "POST").every(c => Number.isSafeInteger(c.body.expectedVersion)));
  h.click("kr100-new-radar");
  await submit(t, h.controller, "kr100-radar-form", { ...radar, sourceVersion: "v2" });
  assert.equal(h.db.workbenchRecords.at(-1).payload.sourceVersion, "v2");
  assert.equal(h.db.workbenchRecords.at(-1).payload.decision, "candidate");
});

test("stale or unconfirmed review forms never authorize a newly read version", async t => {
  const h = setup();
  await h.controller.sync();
  const record = h.state.kr100.knowledge[0];
  h.click("kr100-knowledge", "", record.key);
  const fields = { reviewNote: "批准", confirm: "on" };
  await submit(t, h.controller, "kr100-review-form", fields, { key: record.key, version: "0" }, "approved");
  await submit(t, h.controller, "kr100-review-form", { reviewNote: "批准" }, { key: record.key, version: "1" }, "approved");
  assert.equal(h.calls.filter(c => c.method === "POST").length, 0);
  h.state.snapshot.storage = { status: "read-only" };
  await submit(t, h.controller, "kr100-review-form", fields, { key: record.key, version: "1" }, "approved");
  assert.equal(h.calls.filter(c => c.method === "POST").length, 0);
});

test("evaluation read failure keeps knowledge entries and exposes retry without a false empty state", async () => {
  const h = setup("knowledge", (_result, call) => {
    if (call.query.kind === "evaluation") throw new Error("评估读取失败");
    return _result;
  });
  await h.controller.sync();
  await tick();
  assert.equal(h.state.kr100.knowledgeState, "ready");
  assert.equal(h.state.kr100.knowledge.length, 1);
  assert.equal(h.state.kr100.evaluationState, "error");
  assert.match(renderKnowledge100(h.state), /评估读取失败/);
});

test("evaluation failure releases sync while knowledge waits, and its late 401 still expires the session", async () => {
  const pending = Promise.withResolvers();
  const snapshot = { ...createDemoSnapshot(), mode: "live" };
  const state = { mode: "live", snapshot, view: "knowledge", pendingAction: "" };
  const auth = [];
  const controller = createKr100Controller({ state, render() {}, toast() {},
    requireAuthentication(error) { auth.push(error); state.authRequired = true; },
    api: { readWorkbench(_, { kind }) {
      return kind === "evaluation" ? Promise.reject(Error("评估离线")) : pending.promise;
    } },
  });
  let finished = false;
  const sync = controller.sync().then(() => { finished = true; });
  await tick();
  assert.equal(finished, true, "a failed read must not wait for an unrelated pending response");
  assert.equal(state.kr100.evaluationState, "error");
  assert.equal(state.kr100.knowledgeState, "loading");
  const expired = Object.assign(Error("expired"), { status: 401 });
  pending.reject(expired);
  await sync;
  await tick();
  assert.deepEqual(auth, [expired]);
  assert.equal(state.kr100.knowledgeState, "idle");
  assert.deepEqual(state.kr100.knowledge, []);
});

test("a retry after an evaluation error supersedes pending knowledge without stale pagination", async () => {
  const pending = Promise.withResolvers();
  let histories = 0;
  const pages = [];
  const snapshot = { ...createDemoSnapshot(), mode: "live" };
  const state = { mode: "live", snapshot, view: "knowledge", pendingAction: "" };
  const controller = createKr100Controller({ state, render() {}, toast() {},
    api: { readWorkbench(_, { kind, page }) {
      if (kind === "evaluation") return Promise.reject(Error("评估离线"));
      pages.push(page);
      return ++histories === 1 ? pending.promise : Promise.resolve({ items: [{ key: "new" }], total: 1 });
    } },
  });
  await controller.sync();
  await controller.sync(true);
  await tick();
  assert.equal(state.kr100.knowledgeState, "ready");
  assert.deepEqual(state.kr100.knowledge, [{ key: "new" }]);
  pending.resolve({ items: [{ key: "old" }], pageCount: 5 });
  await tick();
  assert.deepEqual(state.kr100.knowledge, [{ key: "new" }]);
  assert.deepEqual(pages, [1, 1]);
  assert.equal(state.kr100.evaluationState, "error");
});

test("same-project relogin clears pending knowledge before late reads complete", async () => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const h = setup("knowledge", async (result, call) => {
    if (call.query.kind === "knowledge") await pending;
    return result;
  });
  const first = h.controller.sync();
  await tick();
  h.state.snapshot.csrfToken = "new-fixture-session";
  h.click("kr100-tab", "entries");
  release();
  await first;
  assert.deepEqual(h.state.kr100.knowledge, []);
  assert.equal(h.state.kr100.knowledgeState, "idle");
});

if (process.env.KR_BROWSER === "1") {
  test("knowledge and radar browser paths retain forms, tabs and evaluation/research access at desktop and phone widths", { timeout: 60000 }, async () => {
    const { chromium } = createRequire(import.meta.url)(process.env.KR_PLAYWRIGHT_MODULE || "playwright");
    const root = fileURLToPath(new URL("../apps/console/public/", import.meta.url));
    const browser = await chromium.launch({ executablePath: process.env.KR_BROWSER_EXECUTABLE, headless: true, chromiumSandbox: true,
      env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR }, args: ["--disable-background-networking", "--disable-component-update", "--disable-sync", "--no-first-run", "--host-resolver-rules=MAP * ~NOTFOUND"] });
    try {
      for (const width of [1440, 375]) for (const theme of ["light", "dark"]) for (const view of ["knowledge", "radar"]) {
        const h = setup(view);
        const context = await browser.newContext({ viewport: { width, height: 900 }, offline: true, serviceWorkers: "block", locale: "zh-CN", timezoneId: "Asia/Shanghai" });
        const errors = [], writes = [], reads = [];
        await context.route("**/*", async route => {
          const request = route.request(), url = new URL(request.url());
          if (url.origin !== "http://127.0.0.1") return route.abort();
          if (url.pathname === "/api/healing/workbench/records") {
            const params = Object.fromEntries(url.searchParams);
            const value = request.method() === "GET"
              ? listWorkbenchRecords(h.db.workbenchRecords, h.state.snapshot.project, { ...params, page: Number(params.page || 1), pageSize: Number(params.pageSize || 20), history: params.history === "1" })
              : appendWorkbenchRecord(h.db, h.state.snapshot.project, request.postDataJSON(), "browser-fixture", AT).value;
            if (request.method() !== "GET") writes.push(request.postDataJSON());
            return route.fulfill({ json: value });
          }
          if (url.pathname === "/api/healing/advanced/profiles") {
            reads.push(url.pathname);
            return route.fulfill({ json: { enabled: false, profiles: [], qaRequired: false } });
          }
          if (url.pathname === "/fixture") return route.fulfill({ contentType: "text/html", body: `<!doctype html><html data-theme="${theme}"><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/ui.css"><link rel="stylesheet" href="/kr100.css"><style>body{margin:0;background:var(--surface)}main{margin-left:232px;padding:70px 32px 40px}@media(max-width:900px){main{margin-left:0;padding:16px}}</style></head><body><main id="fixture"></main><script type="module">
            import {createApiClient} from '/api-client.js';
            import {createKr100Controller} from '/kr100-controller.js';
            import {createWorkbenchController} from '/workbench-controller.js';
            import {renderKnowledge100,renderRadar100} from '/kr100-views.js';
            const state=${JSON.stringify(h.state)};window.fixtureState=state;
            const api=createApiClient();api.setSnapshot(state.snapshot);
            const root=document.querySelector('#fixture');
            const render=()=>{root.innerHTML=state.view==='knowledge'?renderKnowledge100(state):renderRadar100(state)};
            const options={state,api,render,toast(){},requireAuthentication(){state.authRequired=true;render()}};
            const main=createKr100Controller(options);
            const workbench=createWorkbenchController({...options,runMutation:async(key,write,handlers={})=>{try{const value=await write();handlers.onSuccess?.(value);return value}catch(error){handlers.onError?.(error);return null}}});
            root.addEventListener('click',event=>{const button=event.target.closest('[data-action]');if(!main.handleClick(event,button))workbench.handleClick(event,button)});
            root.addEventListener('submit',event=>{if(!main.handleSubmit(event))workbench.handleSubmit(event)});
            root.addEventListener('input',event=>workbench.handleInput(event));
            root.addEventListener('change',event=>workbench.handleChange(event));
            render();await Promise.all([main.sync(),workbench.sync(true)]);
          </script></body></html>` });
          const file = resolve(root, "." + url.pathname);
          if (!file.startsWith(root) || ![".js", ".css"].some(ext => file.endsWith(ext))) return route.abort();
          return route.fulfill({ contentType: file.endsWith(".css") ? "text/css" : "text/javascript", body: await readFile(file) });
        });
        const page = await context.newPage();
        page.setDefaultTimeout(5000);
        page.on("pageerror", error => errors.push(error.message));
        await page.goto("http://127.0.0.1/fixture");
        await page.locator(".k100-panel:visible .k100-open").first().waitFor();
        assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth > globalThis.innerWidth), false);
        if (process.env.KR_CAPTURE_DIR) {
          await mkdir(process.env.KR_CAPTURE_DIR, { recursive: true });
          await page.screenshot({ path: join(process.env.KR_CAPTURE_DIR, width + "-" + theme + "-" + view + ".png"), animations: "disabled" });
        }
        await page.locator('[data-action="kr100-tab"]').nth(1).click();
        assert.equal(await page.locator('.k100-tabs [aria-selected="true"]').textContent(), view === "knowledge" ? "晋升评审" : "采纳流水线");
        if (view === "radar") await page.locator('[data-action="kr100-decision-filter"][data-value="all"]').click();
        await page.locator(".k100-panel:visible .k100-open").first().click();
        const formId = view === "knowledge" ? "#kr100-review-form" : "#kr100-decision-form";
        await page.locator(formId + " textarea").fill("浏览器核对证据");
        await page.locator(formId + ' input[name="confirm"]').check();
        await page.locator(formId + (view === "knowledge" ? ' button[value="approved"]' : ' button[type="submit"]')).click();
        await page.waitForFunction(view => globalThis.fixtureState.kr100.busy === "" && globalThis.fixtureState.kr100[view + "State"] === "ready", view);
        assert.equal(writes.length, 1);
        assert.equal(writes[0].expectedVersion, 1);
        await page.locator('.k100-drawer [data-action$="-close"]').click();
        await page.locator('.k100-fold > summary').click();
        await page.locator('[data-action="wb-tab"][data-value="' + (view === "knowledge" ? "evaluation" : "advanced-radar") + '"]').click();
        assert.equal(await page.locator(".k100-fold").getAttribute("open"), "");
        if (view === "knowledge") await page.locator('[data-action="wb-tab"][data-value="advanced-evaluations"]').click();
        await page.waitForFunction(() => globalThis.fixtureState.workbench?.advancedProfiles?.enabled === false);
        assert.ok(reads.length > 0);
        assert.deepEqual(errors, []);
        assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth > globalThis.innerWidth), false);
        await context.close();
      }
    } finally { await browser.close(); }
  });
}
