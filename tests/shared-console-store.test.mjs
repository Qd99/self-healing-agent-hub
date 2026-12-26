import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import fs, {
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
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createConsoleServer } from "../apps/healing-hub/src/console-server.mjs";
import { createHealingService } from "../apps/healing-hub/src/console-service.mjs";
import { createConsoleStore } from "../apps/healing-hub/src/console-store.mjs";
import { createIssueDraftStore } from "../apps/healing-hub/src/issue-draft-store.mjs";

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
    rootDir,
    track,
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

test("shared servers serialize draft edits and preserve one pending publication", async (t) => {
  const { rootDir, dataDir, track, service } = await fixture(t);
  async function start() {
    const server = createConsoleServer({
      rootDir,
      dataDir,
      consoleToken: "fixture",
      integrationsEnv: shared,
      integrationsConfig: {},
    });
    track({ close: () => server.shutdown() });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = `http://127.0.0.1:${server.address().port}/api/healing/workbench/issue-draft`;
    return (body) =>
      fetch(body ? url : url + "?number=7", {
        method: body ? "POST" : "GET",
        headers: {
          Authorization: "Bearer fixture",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
  }
  const servers = await Promise.all([start(), start()]);
  const edits = await Promise.all(
    servers.map((request, i) =>
      request({
        number: 7,
        expectedVersion: 0,
        baseHash: "a".repeat(64),
        baseUpdatedAt: "2026-12-01T00:00:00Z",
        body: "edit " + i,
      }),
    ),
  );
  assert.deepEqual(edits.map((r) => r.status).sort(), [200, 409]);
  const { draft } = await edits.find((r) => r.ok).json();
  assert.equal(draft.version, 1);
  const project = (await service().snapshot()).project;
  const stores = servers.map(() =>
    track(createIssueDraftStore({ dataDir, sharedState: true })),
  );
  const input = {
    number: 7,
    draftVersion: draft.version,
    requestId: "8adff75d-8a55-422a-80dd-b89b8aff161e",
  };
  const results = await Promise.all(
    stores.map((store) => store.reserve(project, input, "editor")),
  );
  assert.equal(results.filter((r) => r.created).length, 1);
  await assert.rejects(
    stores[0].reserve(
      project,
      { ...input, requestId: "7ba9d383-c1b3-4a9f-a325-c9e777a833cc" },
      "editor",
    ),
    { code: "ISSUE_DRAFT_CONFLICT" },
  );
  for (const request of servers) {
    const response = await request();
    assert.equal(response.status, 200);
    const current = await response.json();
    assert.deepEqual(current.draft, draft);
    assert.equal(current.pending.requestId, input.requestId);
  }
});

test("drafts remain exclusive by default", async (t) => {
  const { dataDir, track } = await fixture(t);
  const a = track(createIssueDraftStore({ dataDir }));
  const b = track(createIssueDraftStore({ dataDir }));
  const project = { id: "fixture", repo: "owner/repo" };
  await a.read(project, 7);
  await assert.rejects(b.read(project, 7), { code: "STORE_LOCKED" });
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

test("reading legacy state protects against loss without rewriting business data", async (t) => {
  const { store, filename, dataDir } = await fixture(t);
  await store().read();
  assert.deepEqual(await readdir(dataDir), []);
  const legacy = '{ "revision": 5 }';
  await writeFile(filename, legacy);
  assert.equal((await store().read()).revision, 5);
  assert.equal(await readFile(filename, "utf8"), legacy);
  await unlink(filename);
  await assert.rejects(store().transact(changed), { code: "STORE_READ_ERROR" });
  await assert.rejects(readFile(filename), { code: "ENOENT" });
});

for (const fault of ["marker close", "lock check", "lock replacement"]) {
  test(`first save fails safely on ${fault} before rename`, async (t) => {
    const { store, dataDir, filename, lock } = await fixture(t);
    const marker = join(dataDir, "console-state.initialized");
    const { open, lstat } = fs;
    const ioError = Object.assign(new Error(fault), { code: "EIO" });
    let failLockCheck = false;
    t.mock.method(fs, "lstat", async (path, ...args) => {
      if (path === lock && failLockCheck) {
        failLockCheck = false;
        throw ioError;
      }
      return lstat(path, ...args);
    });
    t.mock.method(fs, "open", async (path, ...args) => {
      const handle = await open(path, ...args);
      if (path !== marker) return handle;
      const close = handle.close.bind(handle);
      handle.close = async () => {
        await close();
        if (fault === "marker close") throw ioError;
        if (fault === "lock replacement") await writeFile(lock, "foreign");
        if (fault === "lock check") failLockCheck = true;
      };
      return handle;
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(store().transact(changed), {
        code:
          fault === "lock replacement"
            ? "STORE_LOCK_LOST"
            : "STORE_WRITE_ERROR",
      });
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
    await assert.rejects(readFile(filename), { code: "ENOENT" });
    if (fault === "lock replacement") {
      assert.equal(await readFile(lock, "utf8"), "foreign");
      await unlink(lock);
      await assert.rejects(store().read(), { code: "STORE_READ_ERROR" });
      return;
    }
    assert.equal((await store().transact(changed)).state.revision, 1);
  });
}

test("a failed first rename leaves a new store usable after repair", async (t) => {
  const { store, filename } = await fixture(t);
  await assert.rejects(
    store().transact(async () => {
      await mkdir(filename);
      return changed();
    }),
    { code: "STORE_WRITE_ERROR" },
  );
  await rm(filename, { recursive: true });
  assert.equal((await store().transact(changed)).state.revision, 1);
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
  assert.deepEqual((await readdir(dataDir)).sort(), [
    "console-state.initialized",
    "console-state.json",
  ]);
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

function runService(dataDir, operation) {
  const script = `
    import assert from "node:assert/strict";
    import { createHealingService } from "./apps/healing-hub/src/console-service.mjs";
    const dataDir = process.argv[1];
    const hub = createHealingService({ rootDir: dataDir + "/..", dataDir, integrationsConfig: {} });
    try {
      ${operation}
    } finally {
      await hub.close();
    }
  `;
  return promisify(execFile)(
    process.execPath,
    ["--input-type=module", "--eval", script, dataDir],
    { cwd: new URL("../", import.meta.url), env: shared, timeout: 15000 },
  );
}

test("neither a fresh process nor a previous empty reader can recreate a lost task store", async (t) => {
  const { dataDir, service, filename } = await fixture(t);
  const reader = service();
  assert.deepEqual((await reader.snapshot()).tasks, []);
  const trigger = `hub.trigger(${JSON.stringify(task)}, ${JSON.stringify(actor)})`;
  await runService(dataDir, `await ${trigger};`);
  const backup = filename + ".offline";
  await rename(filename, backup);
  await runService(
    dataDir,
    `await assert.rejects(${trigger}, { code: "STORE_READ_ERROR", status: 503 });`,
  );
  await assert.rejects(reader.trigger(task, actor), {
    code: "STORE_READ_ERROR",
    status: 503,
  });
  await assert.rejects(readFile(filename), { code: "ENOENT" });
  await rename(backup, filename);
  assert.equal((await reader.snapshot()).tasks.length, 1);
});

test("two Node processes commit to both files while a third service stays open", async (t) => {
  const { dataDir, service } = await fixture(t);
  const reader = service();
  const project = await reader.advancedProject();
  const initial = await reader.snapshot();
  await reader.advanced.list(project, "effects");
  const script = `
      const project = await hub.advancedProject();
      for (let i = 0; i < 4; i++) {
        const { taskId } = await hub.trigger(${JSON.stringify(task)}, ${JSON.stringify(actor)});
        await hub.advanced.reserveEffect(project, "test", taskId, {});
      }
  `;
  const run = () => runService(dataDir, script);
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

test("shared release failure after rename preserves the receipt and blocks queued writes", async (t) => {
  const { store, filename, lock } = await fixture(t);
  const writer = store();
  const blocked = t.mock.fn(changed);
  const original = unlink;
  let revisionAtRelease;
  const remove = t.mock.method(fs, "unlink", async (path) => {
    if (path !== lock) return original(path);
    revisionAtRelease = JSON.parse(await readFile(filename, "utf8")).revision;
    throw Object.assign(new Error("cannot unlink"), { code: "EACCES" });
  });
  syncBuiltinESMExports();
  try {
    const committed = writer.transact(() => ({
      changed: true,
      value: "saved",
    }));
    const queued = writer.transact(blocked);
    const [result] = await Promise.all([
      committed,
      assert.rejects(queued, { code: "STORE_WRITE_ERROR", status: 503 }),
    ]);
    assert.equal(revisionAtRelease, 1);
    assert.equal(result.value, "saved");
    assert.equal(result.state.revision, 1);
    assert.equal(result.storage.failure.code, "STORE_CLOSE_ERROR");
    assert.equal(blocked.mock.callCount(), 0);
    assert.equal(JSON.parse(await readFile(lock, "utf8")).pid, process.pid);
  } finally {
    remove.mock.restore();
    syncBuiltinESMExports();
  }
  await unlink(lock);
  await store().transact(changed);
  const view = await writer.inspect();
  assert.equal(view.state.revision, 2);
  assert.equal(view.storage.failure.code, "STORE_CLOSE_ERROR");
  await assert.rejects(writer.transact(blocked), {
    code: "STORE_WRITE_ERROR",
    status: 503,
  });
  assert.equal(blocked.mock.callCount(), 0);
});

test("shared release failure without a commit still rejects the operation", async (t) => {
  const { store, lock, filename } = await fixture(t);
  await assert.rejects(
    store().transact(async () => {
      await writeFile(lock, "foreign");
      return { changed: false };
    }),
    { code: "STORE_LOCK_LOST", status: 503 },
  );
  assert.equal(await readFile(lock, "utf8"), "foreign");
  await assert.rejects(readFile(filename), { code: "ENOENT" });
});

test("shared release failure cannot mask invalid startup state", async (t) => {
  const { store, lock } = await fixture(t);
  const broken = store({
    validate() {
      writeFileSync(lock, "foreign");
      throw new Error("invalid");
    },
  });
  await assert.rejects(broken.read(), { code: "STORE_INVALID" });
  assert.equal(await readFile(lock, "utf8"), "foreign");
});

test("shared release failure preserves the original callback error", async (t) => {
  const { store, lock, filename } = await fixture(t);
  const cause = new Error("aborted");
  await assert.rejects(
    store().transact(async () => {
      await writeFile(lock, "foreign");
      throw cause;
    }),
    (error) => error === cause,
  );
  assert.equal(await readFile(lock, "utf8"), "foreign");
  await assert.rejects(readFile(filename), { code: "ENOENT" });
});

test("exclusive close still reports malformed lock metadata without deleting it", async (t) => {
  const { dataDir, lock } = await fixture(t);
  const store = createConsoleStore({
    dataDir,
    initialState: { revision: 0 },
    validate() {},
  });
  let closing;
  try {
    await store.read();
    await writeFile(lock, "{");
    closing = store.close();
    await assert.rejects(closing, { code: "STORE_CLOSE_ERROR" });
    assert.equal(await readFile(lock, "utf8"), "{");
  } finally {
    if (!closing) await store.close();
  }
});
