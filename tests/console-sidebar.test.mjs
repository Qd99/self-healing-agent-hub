import assert from "node:assert/strict";
import test from "node:test";
import { memoryStorage } from "../apps/console/test/helpers/snapshot.mjs";

// Boot the real demo shell and dispatch its document and window events.
async function sidebar(t) {
  const listeners = new Map();
  const node = { addEventListener() {}, focus() {} };
  const app = { ...node, querySelectorAll: () => [] };
  const style = new Map();
  const root = { dataset: {}, style: { setProperty: style.set.bind(style) } };
  const win = Object.assign(new EventTarget(), {
    matchMedia: () => ({ ...node, matches: false }),
    scrollTo() {},
  });
  const globals = {
    location: { hash: "#overview", search: "?demo=1" },
    history: { state: null },
    Element: class {},
    localStorage: memoryStorage(),
    window: win,
    document: {
      documentElement: root,
      body: { classList: { add() {}, remove() {}, toggle() {} } },
      addEventListener(name, fn, capture) {
        if (!capture) listeners.set(name, fn);
      },
      querySelector(selector) {
        if (selector === "#app") return app;
        if (selector === ".af-canvas-scroll") return null;
        return { ...node };
      },
      querySelectorAll: () => [],
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else delete globalThis[key];
    });
    Object.defineProperty(globalThis, key, { value, configurable: true });
  }
  t.mock.method(globalThis, "setInterval", () => {});
  t.mock.method(globalThis, "fetch", () => assert.fail("unexpected demo request"));
  await import(`../apps/console/public/app.js?sidebar=${encodeURIComponent(t.name)}`);
  const handle = { closest: (selector) => selector === "[data-sidebar-resize]" };
  return {
    go(view) {
      globals.location.hash = "#" + view;
      win.dispatchEvent(new Event("hashchange"));
      assert.equal(root.dataset.view, view);
    },
    drag(clientX, { button = 0, isPrimary = true, end = "pointerup" } = {}) {
      listeners.get("pointerdown")({
        target: handle,
        pointerId: 1, button, isPrimary,
        clientX: Number.parseInt(style.get("--sidebar"), 10),
        preventDefault() {},
      });
      for (const type of ["pointermove", end])
        win.dispatchEvent(Object.assign(new Event(type), { clientX, pointerId: 1 }));
    },
    click() {
      const button = { dataset: { action: "sidebar-toggle" } };
      const target = { closest: (s) => s === "[data-action]" ? button : null };
      listeners.get("click")({ target });
    },
    dblclick() {
      listeners.get("dblclick")({ target: handle });
    },
    check(width) {
      assert.equal(style.get("--sidebar"), `${width}px`);
      assert.equal(root.dataset.sidebar, width === 64 ? "collapsed" : "expanded");
      const toggle = app.innerHTML.match(/<button [^>]*data-action="sidebar-toggle"[^>]*>/);
      assert.ok(toggle?.[0].includes(`aria-expanded="${width !== 64}"`));
    },
  };
}

test("secondary and cancelled drags never change the saved sidebar width", async (t) => {
  const nav = await sidebar(t);
  nav.drag(220);
  nav.check(220);
  for (const options of [{ button: 2 }, { isPrimary: false }, { end: "pointercancel" }]) {
    nav.drag(80, options);
    nav.check(220);
  }
});

for (const view of ["rooms", "dm"]) {
  for (const action of ["click", "dblclick"]) {
    test(`${view}: one ${action} expands a drag-collapsed sidebar`, async (t) => {
      const nav = await sidebar(t);
      nav.drag(160);
      nav.check(160);
      nav.drag(90);
      nav.check(64);
      nav.go(view);
      nav.check(64);
      nav[action]();
      nav.check(160);
      nav.go("overview");
      nav.check(160);
      nav.go(view);
      nav.check(160);
    });
  }
}

test("leaving chat without expanding keeps a manual desktop collapse", async (t) => {
  const nav = await sidebar(t);
  nav.drag(90);
  nav.check(64);
  nav.go("rooms");
  nav.check(64);
  nav.go("overview");
  nav.check(64);
  nav.click();
  nav.check(232);
});

test("chat keeps the single expanded sidebar and preserves explicit collapse across modules", async (t) => {
  const nav = await sidebar(t);
  nav.check(232);
  nav.go("rooms");
  nav.check(232);
  nav.click();
  nav.check(64);
  nav.click();
  nav.check(232);
  nav.go("overview");
  nav.check(232);
});
