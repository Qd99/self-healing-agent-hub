import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createHealingService } from "../apps/healing-hub/src/console-service.mjs";
import { createConsoleStore } from "../apps/healing-hub/src/console-store.mjs";

const actor = { id: "admin", name: "Admin" };
const task = { title: "Repair lint", type: "lint-error", priority: "high" };
const shared = { HEALING_SHARED_STATE: "1", HUB_ADVANCED_ENABLED: "1" };
const changed = () => ({ changed: true });

async function fixture(t) {
  const rootDir = await mkdtemp(join(tmpdir(), "hub-shared-"));
  const dataDir = join(rootDir, "data");
  const instances = [];
  t.after(async () => {
    try {
      await Promise.all(instances.map((instance) => instance.close()));
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });
  await mkdir(dataDir);
  await mkdir(join(rootDir, "configs"));
  for (const name of [
    "healing-config.example.json",
    "healing-rules.example.json",
  ])
    await copyFile(
      new URL("../configs/" + name, import.meta.url),
      join(rootDir, "configs", name),
    );
  function track(instance) {
    instances.push(instance);
    return instance;
  }
  return {
    filename: join(dataDir, "console-state.json"),
    lock: join(dataDir, "console-state.lock"),
    dataDir,
    service: (integrationsEnv = shared) =>
      track(
        createHealingService({
          rootDir,
          dataDir,
          integrationsEnv,
          integrationsConfig: {},
        }),
      ),
    store: (options = {}) =>
      track(
        createConsoleStore({
          dataDir,
          sharedState: true,
          initialState: { revision: 0 },
          validate: (state) => assert.ok(Number.isSafeInteger(state.revision)),
          ...options,
        }),
      ),
  };
}

test("two services serialize concurrent triggers and see each other's latest revision", async (t) => {
  const { service, filename } = await fixture(t);
  const a = service(),
    b = service();
  const [initial, other] = await Promise.all([a.snapshot(), b.snapshot()]);
  assert.equal(initial.revision, other.revision);
  const results = await Promise.all(
    [a, b, a, b].map((hub, i) =>
      hub.trigger({ ...task, requestId: "req-" + i }, actor),
    ),
  );
  const ids = results.map((result) => result.taskId).sort();
  assert.equal(new Set(ids).size, 4);
  for (const hub of [a, b]) {
    const snapshot = await hub.snapshot();
    assert.equal(snapshot.revision, initial.revision + 4);
    assert.deepEqual(snapshot.tasks.map((entry) => entry.task.id).sort(), ids);
  }
  await a.close();
  await b.trigger(task, actor);
  assert.equal(
    JSON.parse(await readFile(filename, "utf8")).revision,
    initial.revision + 5,
  );
});

test("advanced reservations have one winner and reads see both writers", async (t) => {
  const { service } = await fixture(t);
  const a = service(),
    b = service();
  const project = await a.advancedProject();
  const reserve = (hub, key) =>
    hub.advanced.reserveEffect(project, "test", key, {});
  const results = await Promise.all([reserve(a, "same"), reserve(b, "same")]);
  assert.equal(results.filter((row) => row.created).length, 1);
  assert.equal(results[0].effect.id, results[1].effect.id);
  await Promise.all([reserve(a, "a"), reserve(b, "b")]);
  for (const hub of [a, b])
    assert.equal((await hub.advanced.effectsFor(project, "test")).length, 3);
});

test("unset and non-1 service flags retain exclusive ownership until close", async (t) => {
  const { service } = await fixture(t);
  const env = { HUB_ADVANCED_ENABLED: "1" };
  const a = service(env),
    b = service({ ...env, HEALING_SHARED_STATE: "true" });
  const project = await a.advancedProject();
  await a.snapshot();
  await a.advanced.list(project, "effects");
  await assert.rejects(b.snapshot(), { code: "STORE_LOCKED" });
  await assert.rejects(b.advanced.list(project, "effects"), {
    code: "STORE_LOCKED",
  });
  await a.close();
  const c = service({ ...env, HEALING_SHARED_STATE: "true" });
  await c.snapshot();
  await c.advanced.list(project, "effects");
  const d = service(env);
  await assert.rejects(d.snapshot(), { code: "STORE_LOCKED" });
  await assert.rejects(d.advanced.list(project, "effects"), {
    code: "STORE_LOCKED",
  });
});

test("legacy revisions migrate once on commit across repeated starts and reads", async (t) => {
  const { service, filename } = await fixture(t);
  const first = service();
  await first.trigger(task, actor);
  await first.close();
  const legacy = JSON.parse(await readFile(filename, "utf8"));
  delete legacy.configRevisions;
  await writeFile(filename, JSON.stringify(legacy));
  const a = service(),
    b = service();
  await Promise.all([a.snapshot(), b.snapshot()]);
  assert.equal(await readFile(filename, "utf8"), JSON.stringify(legacy));
  await a.trigger(task, actor);
  await b.trigger(task, actor);
  const saved = JSON.parse(await readFile(filename, "utf8"));
  assert.deepEqual(saved.configRevisions, {
    rules: legacy.revision,
    monitoring: legacy.revision,
  });
  assert.equal(saved.revision, legacy.revision + 2);
});

test("inspect refreshes bytes and invalid or missing documents cannot be overwritten", async (t) => {
  const { store, filename } = await fixture(t);
  const a = store(),
    b = store();
  await a.read();
  await b.transact(changed);
  const committed = await readFile(filename, "utf8");
  const view = await a.inspect();
  assert.equal(view.storage.bytes.used, Buffer.byteLength(committed));
  assert.equal(view.state.revision, 1);
  await writeFile(filename, "{}");
  await assert.rejects(a.transact(changed), { code: "STORE_INVALID" });
  assert.equal(await readFile(filename, "utf8"), "{}");
  await unlink(filename);
  await assert.rejects(a.transact(changed), { code: "STORE_READ_ERROR" });
  await writeFile(filename, committed);
  assert.equal((await a.read()).revision, 1);
});

test("a failed rename rolls back, releases the lock and preserves the failure until recovery", async (t) => {
  const { store, filename, dataDir } = await fixture(t);
  const a = store(),
    b = store();
  await a.transact(changed);
  const backup = filename + ".bak";
  await assert.rejects(
    a.transact(async () => {
      await rename(filename, backup);
      await mkdir(filename);
      return changed();
    }),
    { code: "STORE_WRITE_ERROR" },
  );
  await rm(filename, { recursive: true });
  await rename(backup, filename);
  assert.deepEqual(await readdir(dataDir), ["console-state.json"]);
  const view = await a.inspect();
  assert.equal(view.state.revision, 1);
  assert.equal(view.storage.failure.code, "STORE_WRITE_ERROR");
  await b.transact(changed);
  assert.equal((await a.inspect()).storage.failure, null);
});

test("close drains queued work and rejects new operations even after a callback error", async (t) => {
  const { store, lock } = await fixture(t);
  const a = store(),
    b = store();
  const failed = a.transact(() => {
    throw new Error("aborted");
  });
  const pending = a.transact(changed);
  const closing = a.close();
  await assert.rejects(failed, /aborted/);
  await assert.rejects(a.read(), { code: "STORE_CLOSED" });
  await closing;
  assert.equal((await pending).state.revision, 1);
  await assert.rejects(readFile(lock), { code: "ENOENT" });
  assert.equal((await b.read()).revision, 1);
});

test(
  "shared lock wait is bounded, leaves foreign locks alone and can retry",
  { timeout: 6000 },
  async (t) => {
    const { store, lock } = await fixture(t);
    const a = store();
    await writeFile(lock, "incomplete");
    await assert.rejects(a.read(), { code: "STORE_LOCKED", status: 503 });
    assert.equal(await readFile(lock, "utf8"), "incomplete");
    await unlink(lock);
    assert.equal((await a.read()).revision, 0);
  },
);

test("a replaced lock cannot authorize a commit or be deleted, even with copied metadata", async (t) => {
  const { store, lock, filename } = await fixture(t);
  const a = store();
  await assert.rejects(
    a.transact(async () => {
      await rename(lock, lock + ".old");
      await copyFile(lock + ".old", lock);
      return changed();
    }),
    { code: "STORE_LOCK_LOST" },
  );
  assert.equal(
    await readFile(lock, "utf8"),
    await readFile(lock + ".old", "utf8"),
  );
  await assert.rejects(readFile(filename), { code: "ENOENT" });
});

test("a waiting reader sees the commit of an in-flight async transaction", async (t) => {
  const { store } = await fixture(t);
  const a = store(),
    b = store();
  let started;
  const reading = new Promise((resolve) => {
    started = resolve;
  }).then(() => b.read());
  const writing = a.transact(async () => {
    started();
    await new Promise((resolve) => setTimeout(resolve, 40));
    return changed();
  });
  const [result] = await Promise.all([reading, writing]);
  assert.equal(result.revision, 1);
});

test("changed owner metadata prevents commit and remains untouched", async (t) => {
  const { store, lock, filename } = await fixture(t);
  const a = store();
  const foreign = JSON.stringify({ owner: "another" });
  await assert.rejects(
    a.transact(async () => {
      await writeFile(lock, foreign);
      return changed();
    }),
    { code: "STORE_LOCK_LOST" },
  );
  assert.equal(await readFile(lock, "utf8"), foreign);
  await assert.rejects(readFile(filename), { code: "ENOENT" });
});

test("two Node processes commit to both files while a third service stays open", async (t) => {
  const { dataDir, service } = await fixture(t);
  const reader = service();
  const project = await reader.advancedProject();
  const initial = await reader.snapshot();
  await reader.advanced.list(project, "effects");
  const script = `
    import { createHealingService } from "./apps/healing-hub/src/console-service.mjs";
    const dataDir = process.argv[1];
    const hub = createHealingService({ rootDir: dataDir + "/..", dataDir, integrationsConfig: {} });
    try {
      const project = await hub.advancedProject();
      for (let i = 0; i < 4; i++) {
        const { taskId } = await hub.trigger(${JSON.stringify(task)}, ${JSON.stringify(actor)});
        await hub.advanced.reserveEffect(project, "test", taskId, {});
      }
    } finally {
      await hub.close();
    }
  `;
  const run = () =>
    promisify(execFile)(
      process.execPath,
      ["--input-type=module", "--eval", script, dataDir],
      { cwd: new URL("../", import.meta.url), env: shared, timeout: 15000 },
    );
  await Promise.all([run(), run()]);
  const snapshot = await reader.snapshot();
  const effects = await reader.advanced.effectsFor(project, "test");
  assert.equal(snapshot.revision, initial.revision + 8);
  assert.equal(snapshot.tasks.length, 8);
  assert.deepEqual(
    effects.map((e) => e.key).sort(),
    snapshot.tasks.map((e) => e.task.id).sort(),
  );
});

test("capacity failures preserve the committed revision and release the lock", async (t) => {
  const { store } = await fixture(t);
  const limited = store({ maxBytes: 10 }),
    writer = store();
  await assert.rejects(limited.transact(changed), { code: "STORE_FULL" });
  assert.equal((await limited.inspect()).storage.failure.code, "STORE_FULL");
  assert.equal((await writer.transact(changed)).state.revision, 1);
  await assert.rejects(limited.transact(changed), { code: "STORE_FULL" });
  assert.equal((await writer.read()).revision, 1);
});

test("exclusive close still reports malformed lock metadata without deleting it", async (t) => {
  const { dataDir, lock } = await fixture(t);
  const store = createConsoleStore({
    dataDir,
    initialState: { revision: 0 },
    validate() {},
  });
  await store.read();
  await writeFile(lock, "{");
  await assert.rejects(store.close(), { code: "STORE_CLOSE_ERROR" });
  assert.equal(await readFile(lock, "utf8"), "{");
});
