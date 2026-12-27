import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import test from "node:test";
import { mountConsole } from "../apps/console/public/v20/app/main.js";
import { createV20Client } from "../apps/console/public/v20/api/client.js";
import { deferred, memoryStorage } from "../apps/console/test/helpers/snapshot.mjs";
import { operations } from "../packages/contract/src/console-p1.mjs";
import { bindingFor, buildPair, delivered, facts, observation, runtimeBytes, runtimeHash, selection, sha256 } from "./fixtures/delivery-b-evidence.mjs";
import { deliveryPath, openHub } from "./fixtures/delivery-b-http.mjs";

function events() {
  const handlers = new Map();
  return {
    addEventListener(name, fn) { handlers.set(name, fn); },
    removeEventListener(name) { handlers.delete(name); },
    fire(name, target) { return handlers.get(name)?.({ target, preventDefault() {} }); },
  };
}

test("restored delivery uses its scoped GET, filters locally and discards late success after refresh or revocation", { timeout: 10000 }, async (t) => {
  const h = await openHub(t, { shared: true });
  const entry = delivered(), first = buildPair(bindingFor(entry)), requests = [];
  h.input = { ...facts(first), targets: [selection(first)], observations: [observation(first)] };
  let hold;
  const api = createV20Client({ fetch: async (path, init) => {
    requests.push([init.method, path]);
    const gate = hold;
    hold = null;
    const r = await h.request(path, { method: init.method,
      headers: { ...Object.fromEntries(new Headers(init.headers)), cookie: h.cookie } });
    if (gate) {
      gate.received.resolve(r);
      await gate.release.promise;
    }
    return Response.json(r.body, { status: r.status, headers: r.headers });
  } });
  let detail, markup = "";
  const root = {
    ...events(), ownerDocument: { activeElement: null, documentElement: { dataset: {} } },
    contains: (el) => el === detail, querySelector: () => null,
    querySelectorAll: (selector) => detail && selector.includes("data-delivery-id") && (!selector.includes("[open]") || detail.open) ? [detail] : [],
    get innerHTML() { return markup; },
    set innerHTML(value) {
      markup = value;
      const m = /<details\b[^>]*data-delivery-id="([^"]+)"([^>]*)>/.exec(value);
      detail = m && { dataset: { deliveryId: m[1] }, open: /\bopen\b/.test(m[2]), tagName: "DETAILS",
        matches: (selector) => selector.includes("data-delivery-id"), closest(selector) { return this.matches(selector) ? this : null; } };
    },
  };
  const host = { ...events(), location: { hash: "#delivery" }, localStorage: memoryStorage() };
  const app = mountConsole({ root, host, detailDialog: { ...events(), open: false }, api, storage: memoryStorage() });
  t.after(() => app.dispose());
  const click = (action) => root.fire("click", { closest: (s) => s === "[data-action]" ? { dataset: { action } } : null });
  await app.ready;
  assert.deepEqual(requests, [["GET", deliveryPath]], "first business read with an existing cookie");
  assert.ok(markup.includes(runtimeHash));
  const NativeFormData = globalThis.FormData;
  globalThis.FormData = class extends NativeFormData {
    constructor(form) { super(); this.append("deliveryQuery", form.query); }
  };
  t.after(() => { globalThis.FormData = NativeFormData; });
  detail.open = true;
  await root.fire("toggle", detail);
  await root.fire("submit", { dataset: { local: "delivery" }, query: "no-paper-match" });
  assert.equal(detail, null);
  await click("clear-delivery");
  assert.equal(detail.dataset.deliveryId, entry.task.id);
  assert.deepEqual(requests, [["GET", deliveryPath]], "expand, filter and clear are local");

  async function deliverOldLast(update, checkCurrent) {
    const gate = { received: deferred(), release: deferred() };
    hold = gate;
    const old = click("refresh");
    try {
      const reply = await gate.received.promise;
      assert.equal(reply.status, 200, "actually captured a successful old response");
      await update();
      await click("refresh");
      checkCurrent();
    } finally {
      gate.release.resolve();
      await old;
    }
    checkCurrent();
  }
  const newer = sha256(runtimeBytes(true));
  await deliverOldLast(async () => {
    const state = await h.state();
    state.tasks[0].result.changes.commit = "cd".repeat(20);
    state.tasks[0].revision++;
    state.revision++;
    await writeFile(h.statePath, JSON.stringify(state));
    const next = buildPair(bindingFor(state.tasks[0]), { buildNumber: 42, runtime: runtimeBytes(true) });
    h.input = { ...facts(next), targets: [selection(next, "paper-west")], observations: [] };
  }, () => {
    assert.ok(markup.includes(newer) && markup.includes("paper-west"));
    assert.ok(!markup.includes(runtimeHash) && !markup.includes("paper-east"));
  });
  await deliverOldLast(async () => {
    const revoked = await h.request(operations.sessionDelete.path, { method: "DELETE",
      headers: { cookie: h.cookie, "x-heal-csrf": h.csrf } });
    assert.equal(revoked.status, 200);
  }, () => {
    assert.match(markup, /id="v20-login-form"/);
    assert.ok(!markup.includes(newer));
  });
  assert.deepEqual(requests, Array.from({ length: 5 }, () => ["GET", deliveryPath]));
  assert.deepEqual(h.outbound, []);
});
