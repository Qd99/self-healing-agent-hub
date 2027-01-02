import test from "node:test";
import assert from "node:assert/strict";
import { mountMuse } from "../public/v20/app/muse-main.js";
import { memoryStorage, snapshot } from "./helpers/snapshot.mjs";

function eventTarget() {
  const events = new Map();
  return {
    events,
    addEventListener(type, handler) {
      events.set(type, handler);
    },
    removeEventListener(type) {
      events.delete(type);
    },
    fire(type, target, properties = {}) {
      return events.get(type)?.({
        target,
        preventDefault() {},
        stopPropagation() {},
        ...properties,
      });
    },
  };
}

test("Muse shell keeps login, refresh hooks and 17-route navigation", async () => {
  const doc = {
    activeElement: null,
    documentElement: { dataset: {} },
    getElementById: () => null,
  };
  const root = {
    ...eventTarget(),
    innerHTML: "",
    ownerDocument: doc,
    querySelector: () => null,
  };
  const host = {
    ...eventTarget(),
    location: { hash: "#approvals", search: "" },
    localStorage: memoryStorage(),
    matchMedia: () => ({ matches: false }),
    history: { replaceState(_s, _t, url) { host.location.hash = url; } },
  };
  const api = {
    read: async () => snapshot({ tasks: [], engines: [], capabilities: { approve: true } }),
    login: async () => snapshot({ tasks: [], engines: [] }),
    logout: async () => {},
    clear() {},
    invalidateReads() {},
    mutateExisting: async () => ({ snapshot: snapshot() }),
  };
  const app = mountMuse({ root, host, api, storage: memoryStorage() });
  await app.ready;
  assert.match(root.innerHTML, /data-route="approvals"/);
  assert.match(root.innerHTML, /data-route="chat"/);
  assert.match(root.innerHTML, /data-action="refresh"/);
  assert.match(root.innerHTML, /当前没有审批单/);
  assert.match(root.innerHTML, /未配置 SLA \/ 默认人工审批（fail-closed）/);
  assert.doesNotMatch(root.innerHTML, /APR-231/);
  host.location.hash = "#settings";
  await host.fire("hashchange");
  assert.match(root.innerHTML, /全局配置/);
  app.dispose();
});

test("theme toggle labels the target mode in light and dark", async () => {
  const doc = {
    activeElement: null,
    documentElement: { dataset: {} },
    getElementById: () => null,
  };
  const root = {
    ...eventTarget(),
    innerHTML: "",
    ownerDocument: doc,
    querySelector: () => null,
  };
  const host = {
    ...eventTarget(),
    location: { hash: "#approvals", search: "" },
    localStorage: memoryStorage({ "heal-muse-theme": "dark" }),
    matchMedia: () => ({ matches: false }),
    history: { replaceState(_s, _t, url) { host.location.hash = url; } },
  };
  const api = {
    read: async () => snapshot({ tasks: [], engines: [], capabilities: { approve: true } }),
    login: async () => snapshot({ tasks: [], engines: [] }),
    logout: async () => {},
    clear() {},
    invalidateReads() {},
  };
  const app = mountMuse({ root, host, api, storage: memoryStorage() });
  await app.ready;
  assert.equal(doc.documentElement.dataset.theme, "dark");
  assert.match(root.innerHTML, /data-action="theme"[^>]*>浅色</);
  await root.fire("click", {
    closest: (selector) =>
      selector === "[data-action]" ? { dataset: { action: "theme" } } : null,
  });
  assert.equal(doc.documentElement.dataset.theme, "light");
  assert.match(root.innerHTML, /data-action="theme"[^>]*>深色</);
  app.dispose();
});

test("signed-out Muse shell still renders the compatible login form", async () => {
  const doc = {
    activeElement: null,
    documentElement: { dataset: {} },
    getElementById: () => null,
  };
  const root = {
    ...eventTarget(),
    innerHTML: "",
    ownerDocument: doc,
    querySelector: () => null,
  };
  const host = {
    ...eventTarget(),
    location: { hash: "#overview", search: "" },
    localStorage: memoryStorage(),
    matchMedia: () => ({ matches: false }),
  };
  const api = {
    read: async () => {
      throw Object.assign(new Error(), { code: "AUTH_REQUIRED", status: 401 });
    },
    login: async () => snapshot(),
    logout: async () => {},
    clear() {},
    invalidateReads() {},
  };
  const app = mountMuse({ root, host, api, storage: memoryStorage() });
  await app.ready;
  assert.match(root.innerHTML, /id="v20-login-form"/);
  app.dispose();
});
