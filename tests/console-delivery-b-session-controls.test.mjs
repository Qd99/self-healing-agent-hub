import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { existingOperations, operations } from "../packages/contract/src/console-p1.mjs";
import { delivered, project, scope } from "./fixtures/delivery-b-evidence.mjs";
import { openHub } from "./fixtures/delivery-b-http.mjs";

test("current shared session retains both same-project tasks and supports ordinary reads and logout", async (t) => {
  const primary = delivered(1);
  const source = delivered(2, { ...project, repo: "fixture/atlas" });
  source.projectScope = scope(project);
  const h = await openHub(t, { shared: true, tasks: [primary, source] });
  const expectedIds = [primary.task.id, source.task.id].sort();
  const before = await readFile(h.statePath);

  function checkSnapshot(snapshot) {
    assert.deepEqual(snapshot.project, project);
    assert.deepEqual(snapshot.tasks.map((row) => row.task.id).sort(), expectedIds);
  }

  await t.test("login response contains both task IDs", () => checkSnapshot(h.login));
  await t.test("ordinary snapshot response contains both task IDs", async () => {
    const snapshot = await h.get(operations.snapshotRead.path);
    assert.equal(snapshot.status, 200);
    checkSnapshot(snapshot.body);
  });
  await t.test("knowledge page reads the current project's empty record list", async () => {
    const response = await h.get(existingOperations.recordsRead.path + "?kind=knowledge&page=1");
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.items, []);
    assert.equal(response.body.total, 0);
    assert.deepEqual(await readFile(h.statePath), before, "reads preserve stored fixture bytes");
  });
  await t.test("current session can log out with its issued CSRF token", async () => {
    const response = await h.request(operations.sessionDelete.path, {
      method: "DELETE",
      headers: { cookie: h.cookie, "x-heal-csrf": h.csrf },
    });
    assert.equal(response.status, 200);
    assert.equal((await h.get(operations.snapshotRead.path)).status, 401);
  });
  assert.deepEqual(h.outbound, []);
});
