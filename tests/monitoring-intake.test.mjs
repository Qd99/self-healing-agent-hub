import assert from "node:assert/strict";
import test from "node:test";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createV20Hub } from "./helpers/v20-hub.mjs";

const hook = "/api/healing/webhooks/grafana";
const path = "/api/healing/monitoring/findings";
const start = "2026-12-27T01:00:00.000Z";
const end = "2026-12-27T01:01:00.000Z";
const clock = () => Date.parse(end) + 60000;
const active = {
  status: "firing",
  fingerprint: "a5c43f2b822023ab",
  startsAt: start,
  labels: {
    namespace: "api",
    alertname: "CPUHigh",
    severity: "critical",
    private: "sensitive-label",
  },
  annotations: { summary: "sensitive-note" },
  generatorURL: "https://private.invalid",
};
const resolved = { ...active, status: "resolved", endsAt: end };
const monitoring = {
  grafana: { baseUrl: "https://grafana.invalid", dashboardUid: "dash" },
  datasource: { type: "prometheus", uid: "prom" },
  namespaces: ["api", "db", "outside"],
};

async function fixture(t, env = {}) {
  const dir = await mkdtemp(join(tmpdir(), "alert-key-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const key = randomBytes(32).toString("hex");
  const file = join(dir, "key");
  await writeFile(file, key, { mode: 0o600 });
  const integrationsEnv = {
    HUB_GRAFANA_WEBHOOK_SECRET_FILE: file,
    HUB_GRAFANA_WEBHOOK_PROJECT_ID: "your-project-id",
    HUB_GRAFANA_WEBHOOK_REPO: "owner/repo-name",
    HUB_GRAFANA_WEBHOOK_NAMESPACES: "api,db",
    ...env,
  };
  const hub = await createV20Hub(t, { clock, integrationsEnv });
  const fileName = join(hub.rootDir, "configs/healing-config.json");
  const config = JSON.parse(
    await readFile(join(hub.rootDir, "configs/healing-config.example.json")),
  );
  const configure = (changes = {}) =>
    writeFile(fileName, JSON.stringify({ ...config, monitoring, ...changes }));
  await configure();
  const headers = { Authorization: "Bearer " + hub.token };
  const send = (alerts, secret = key, groupKey = "sensitive-group") => {
    const body = { groupKey, alerts };
    const stamp = String(clock() / 1000);
    const signature = createHmac("sha256", secret)
      .update(stamp + ":" + JSON.stringify(body))
      .digest("hex");
    return hub.request(hook, {
      method: "POST",
      body,
      headers: {
        "X-Grafana-Alerting-Signature": signature,
        "X-Grafana-Alerting-Timestamp": stamp,
      },
    });
  };
  const list = async (ns = "api", page = 1) => {
    const r = await hub.request(path + "?namespace=" + ns + "&page=" + page, {
      headers,
    });
    assert.equal(r.status, 200);
    return r.json();
  };
  return {
    ...hub,
    send,
    key,
    list,
    configure,
    headers,
    stateFile: join(hub.rootDir, "data/console-state.json"),
  };
}

test("Grafana ingress requires a dedicated signature; the management ledger is not a machine endpoint", async (t) => {
  const h = await fixture(t);
  for (const secret of [h.token, h.workerToken, "wrong"]) {
    assert.equal((await h.send([active], secret)).status, 401);
  }
  assert.equal(
    (
      await h.request(hook, {
        method: "POST",
        body: { alerts: [active] },
        headers: h.headers,
      })
    ).status,
    401,
  );
  assert.equal((await h.request(hook)).status, 405);
  for (const token of [h.workerToken, h.key, "invalid"]) {
    assert.equal(
      (
        await h.request(path + "?namespace=api", {
          headers: { Authorization: "Bearer " + token },
        })
      ).status,
      401,
    );
  }
  assert.equal((await h.list()).total, 0);
  assert.equal((await h.list()).enabled, true);
  const off = await fixture(t, { HUB_GRAFANA_WEBHOOK_SECRET_FILE: "" });
  assert.equal((await off.send([active])).status, 404);
  assert.equal((await off.list()).enabled, false);
});

test("webhook configuration cannot reuse the console credential", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "wrong-key-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const consoleToken = randomBytes(32).toString("hex");
  const key = join(dir, "file");
  await writeFile(key, consoleToken);
  const hub = await createV20Hub(t, {
    consoleToken,
    integrationsEnv: { HUB_GRAFANA_WEBHOOK_SECRET_FILE: key },
  });
  const r = await hub.request(hook, { method: "POST", body: {} });
  assert.equal(r.status, 404);
});

test("group delivery is atomic, namespace scoped, project pinned and safe to replay", async (t) => {
  const h = await fixture(t);
  const db = { ...active, labels: { ...active.labels, namespace: "db" } };
  for (const namespace of ["outside", "unknown"]) {
    assert.equal(
      (await h.send([active, { ...db, labels: { ...db.labels, namespace } }]))
        .status,
      403,
    );
    assert.equal((await h.list()).total, 0);
  }
  assert.equal(
    (await h.send([active, { ...db, startsAt: "bad" }])).status,
    400,
  );
  assert.equal((await h.list()).total, 0);
  const replies = await Promise.all(
    Array.from({ length: 5 }, () => h.send([active, db])),
  );
  for (const reply of replies) {
    assert.equal(reply.status, 200);
    assert.deepEqual(await reply.json(), { accepted: 2 });
  }
  const api = await h.list(),
    other = await h.list("db");
  assert.equal(api.total, 1);
  assert.equal(other.total, 1);
  const row = api.items[0];
  assert.notEqual(row.id, other.items[0].id);
  assert.equal(row.groupKeyHash, other.items[0].groupKeyHash);
  assert.equal(row.deliveries, 5);
  assert.equal(
    row.events.reduce((sum, e) => sum + e.count, 0),
    5,
  );
  assert.equal(row.taskId, null);
  assert.equal(row.status, "firing");
  const disk = await readFile(h.stateFile, "utf8");
  assert.doesNotMatch(disk, /sensitive-|private\.invalid/);
  assert.ok(!disk.includes(h.key));
  const snap = await (
    await h.request("/api/healing/snapshot", { headers: h.headers })
  ).json();
  assert.deepEqual(snap.tasks, []);
  assert.ok(!JSON.stringify(snap).includes(h.key));
  await h.configure({ project: { ...snap.project, repo: "owner/changed" } });
  assert.equal((await h.list()).total, 0);
  assert.equal((await h.send([active])).status, 403);
  await h.configure({ monitoring: { ...monitoring, namespaces: ["db"] } });
  assert.equal((await h.send([active])).status, 403);
  assert.equal(
    (await h.request(path + "?namespace=api", { headers: h.headers })).status,
    403,
  );
});

test("one active fingerprint survives group changes; resolution, late delivery and recurrence remain separate", async (t) => {
  const h = await fixture(t);
  const post = async (row, group) =>
    assert.equal((await h.send([row], h.key, group)).status, 200);
  await post(active);
  await post(active, "another-group");
  const initial = (await h.list()).items[0];
  assert.equal(initial.deliveries, 2);
  await post(resolved);
  await post(active);
  await post(resolved);
  const closed = (await h.list()).items[0];
  assert.equal(closed.id, initial.id);
  assert.equal(closed.status, "resolved");
  assert.equal(closed.endsAt, end);
  assert.equal(closed.deliveries, 5);
  const next = { ...active, startsAt: "2026-12-27T01:01:30.000Z" };
  await post(next);
  await post(resolved);
  const data = await h.list();
  assert.equal(data.total, 2);
  const open = data.items.filter((r) => r.status === "firing");
  assert.equal(open.length, 1);
  assert.equal(open[0].startsAt, next.startsAt);
  assert.notEqual(open[0].id, closed.id);
  await post({ ...resolved, fingerprint: "arrived-reversed" });
  await post({ ...active, fingerprint: "arrived-reversed" });
  assert.equal(
    (await h.list()).items.find((x) => x.fingerprint === "arrived-reversed")
      .status,
    "resolved",
  );
});

test("shared storage preserves a closed incident and refuses inconsistent histories after reopen", async (t) => {
  const h = await fixture(t, { HEALING_SHARED_STATE: "1" });
  assert.equal((await h.send([active])).status, 200);
  const row = (await h.list()).items[0];
  assert.equal((await h.send([resolved])).status, 200);
  assert.equal((await h.send([active])).status, 200);
  const [saved] = (await h.list()).items;
  assert.equal(saved.id, row.id);
  assert.equal(saved.status, "resolved");
  assert.deepEqual(
    saved.events.map((e) => e.kind),
    ["firing", "resolved", "late"],
  );
  const data = JSON.parse(await readFile(h.stateFile, "utf8"));
  for (const corrupt of [
    (item) => {
      item.deliveries++;
    },
    (item) => {
      item.events[0].kind = "linked";
    },
    (item) => {
      item.status = "firing";
      item.endsAt = null;
    },
    (item) => {
      item.link = { taskId: row.id };
    },
    (item) => {
      item.events[0].at = end;
    },
    (item) => {
      item.groupKeyHash = "0".repeat(64);
    },
  ]) {
    const bad = structuredClone(data);
    corrupt(bad.grafanaFindings[0]);
    await writeFile(h.stateFile, JSON.stringify(bad));
    const result = await h.request(path + "?namespace=api", {
      headers: h.headers,
    });
    assert.equal(result.status, 503, String(corrupt));
    assert.equal((await result.json()).error.code, "STORE_INVALID");
    await writeFile(h.stateFile, JSON.stringify(data));
  }
});

test("one mixed batch can close an old episode and begin the next, independent of order", async (t) => {
  const h = await fixture(t);
  assert.equal((await h.send([active])).status, 200);
  const next = { ...active, startsAt: "2026-12-27T01:01:20.000Z" };
  assert.equal((await h.send([next])).status, 409);
  assert.equal((await h.send([next, resolved])).status, 200);
  const rows = (await h.list()).items;
  assert.deepEqual(
    rows.map((x) => [x.status, x.startsAt]),
    [
      ["firing", next.startsAt],
      ["resolved", start],
    ],
  );
  assert.equal(rows[1].deliveries, 2);
});

test("sub-millisecond recurrence survives UTC conversion and rejects reversed intervals", async (t) => {
  const h = await fixture(t, { HEALING_SHARED_STATE: "1" });
  const first = { ...active, startsAt: "2026-12-27T01:00:00.000000100Z" };
  const next = { ...active, startsAt: "2026-12-27T09:00:00.000000901+08:00" };
  const closed = {
    ...resolved,
    startsAt: first.startsAt,
    endsAt: "2026-12-27T01:00:00.000000900Z",
  };
  assert.equal((await h.send([first, closed])).status, 200);
  assert.equal((await h.send([next])).status, 200);
  const items = (await h.list()).items;
  assert.deepEqual(
    items.map((r) => r.status),
    ["firing", "resolved"],
  );
  assert.equal(items[0].startsAt, "2026-12-27T01:00:00.000000901Z");
  assert.equal(
    (await h.send([{ ...closed, startsAt: next.startsAt }])).status,
    400,
  );
  assert.equal((await h.list()).items[0].status, "firing");
});

test("out-of-order recovery preserves separate historical episodes and the current group", async (t) => {
  const h = await fixture(t);
  const old = {
    ...resolved,
    startsAt: "2026-12-27T00:00:00Z",
    endsAt: "2026-12-27T00:30:00Z",
  };
  const peer = { ...active, fingerprint: "peer" };
  await h.send([active, peer]);
  const group = (await h.list()).items[0].groupKeyHash;
  assert.equal((await h.send([old], h.key, "previous")).status, 200);
  assert.equal(
    (await h.send([{ ...old, status: "firing" }], h.key, "stale")).status,
    200,
  );
  const rows = (await h.list()).items;
  assert.equal(
    rows.filter((x) => x.status === "firing" && x.groupKeyHash === group)
      .length,
    2,
  );
  assert.equal(rows.length, 3);
  const historical = rows.find((x) => x.status === "resolved");
  assert.equal(historical.endsAt, "2026-12-27T00:30:00.000Z");
  assert.equal(historical.deliveries, 2);
  assert.equal(historical.groupKeyHash, historical.events[0].groupKeyHash);
});

test("historical firing and resolution are checked as a batch before accepting peer recovery", async (t) => {
  for (const order of [
    [active, resolved],
    [resolved, active],
  ]) {
    const h = await fixture(t, { HEALING_SHARED_STATE: "1" });
    const peer = { ...active, fingerprint: "peer" };
    const next = { ...active, startsAt: "2026-12-27T01:01:30Z" };
    const peerEnd = { ...resolved, fingerprint: "peer" };
    assert.equal((await h.send([peer, next])).status, 200);
    const original = await h.list();
    const overlapping = { ...resolved, endsAt: next.startsAt };
    assert.equal((await h.send([peerEnd, active, overlapping])).status, 409);
    assert.deepEqual(await h.list(), original);
    assert.equal((await h.send([...order, peerEnd])).status, 200);
    const { items } = await h.list();
    assert.equal(items.length, 3);
    assert.equal(items.filter((x) => x.status === "resolved").length, 2);
    assert.deepEqual(
      items.find((x) => x.status === "firing"),
      original.items.find((x) => x.fingerprint === active.fingerprint),
    );
    assert.deepEqual(
      items
        .find(
          (x) => x.startsAt === start && x.fingerprint === active.fingerprint,
        )
        .events.map((e) => e.kind),
      ["firing", "resolved"],
    );
  }
});

test("replayed resolutions must agree on the canonical end, in every order and across restarts", async (t) => {
  const h = await fixture(t, { HEALING_SHARED_STATE: "1" });
  const longer = { ...resolved, endsAt: "2026-12-27T01:01:20Z" };
  const peer = { ...active, fingerprint: "peer" };
  const closePeer = { ...resolved, fingerprint: peer.fingerprint };
  const next = { ...active, startsAt: "2026-12-27T01:01:10Z" };
  assert.equal((await h.send([active, peer])).status, 200);
  const before = await h.list();
  for (const pair of [
    [resolved, longer],
    [longer, resolved],
  ]) {
    assert.equal((await h.send([closePeer, ...pair, next])).status, 409);
    assert.deepEqual(await h.list(), before);
  }
  const equivalent = { ...resolved, endsAt: "2026-12-27T09:01:00+08:00" };
  assert.equal((await h.send([resolved, equivalent, next])).status, 200);
  const saved = await h.list();
  assert.equal(saved.items.find((x) => x.status === "resolved").deliveries, 3);
  assert.equal((await h.send([closePeer, longer])).status, 409);
  assert.deepEqual(await h.list(), saved);
});

test("management ledger pagination cannot be widened or confused by query parameters", async (t) => {
  const h = await fixture(t);
  const batch = Array.from({ length: 16 }, (_, i) => ({
    ...active,
    fingerprint: "f-" + i,
  }));
  assert.equal((await h.send(batch)).status, 200);
  const a = await h.list(),
    b = await h.list("api", 2);
  assert.equal(a.items.length, 15);
  assert.equal(b.items.length, 1);
  assert.equal(new Set([...a.items, ...b.items].map((x) => x.id)).size, 16);
  for (const query of [
    "",
    "namespace=api&namespace=db",
    "namespace=api&page=-1",
    "namespace=api&limit=1000",
  ]) {
    assert.equal(
      (await h.request(path + "?" + query, { headers: h.headers })).status,
      400,
    );
  }
});
