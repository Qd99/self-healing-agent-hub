import test from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { lstat, writeFile, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import {
  intakeFixture,
  finishWithEvent,
  version,
  otherVersion,
  project,
  at,
} from "./helpers/intake-fixture.mjs";

const supported =
  Number(process.versions.node.split(".")[0]) >= 24 &&
  process.platform !== "win32";
const check = (name, fn) => test(name, { skip: !supported }, fn);
async function reader(t, fixture, config = fixture.config()) {
  const { openIntakeSource } =
    await import("../apps/autoloop-intake/source.mjs");
  const source = openIntakeSource(config);
  t.after(() => source.close());
  return source;
}

check(
  "a known Issue keeps the independently verified admission, not a run whose 21st input is another version",
  async (t) => {
    const fixture = await intakeFixture(t);
    const ids = Array.from({ length: 21 }, (_, index) => index + 1);
    for (const id of ids)
      fixture.addEvent(id, 80, id === 21 ? otherVersion : version);
    fixture.addRun(215, ids);
    fixture.addRun(216, [1]);
    const source = await reader(t, fixture);
    const page = source.read({ issueNumber: 80 });
    const facts = page.items[0].facts;
    assert.deepEqual(
      facts
        .filter((fact) => fact.kind === "run")
        .map((fact) => [fact.id, fact.version, fact.state]),
      [[216, version, "done"]],
    );
    assert(
      facts.some(
        (fact) =>
          fact.kind === "event" &&
          fact.id === 21 &&
          fact.version === otherVersion,
      ),
    );
    assert.equal(page.coverage, "limited");
    assert.doesNotMatch(
      JSON.stringify(page),
      /fixture raw|fixture run detail|example\.invalid/,
    );
  },
);

check(
  "a derived event with the same source and apparent version cannot launder a mixed round",
  async (t) => {
    const fixture = await intakeFixture(t);
    fixture.addEvent(1, 80);
    fixture.addEvent(2, 80, version, { sent: 0 });
    fixture.addRun(215, [1, 2]);
    const source = await reader(t, fixture);
    assert.deepEqual(
      source.read().items[0].facts.map((fact) => fact.id),
      [1],
    );
  },
);

function answerFrom(f, parentId, cardId, eventId, fields = {}) {
  f.putProjection("cards", cardId, {
    id: cardId,
    kind: "ask",
    state: "decided",
    run_id: parentId,
    answer_event: eventId,
    source: "fixture-github",
    rule: "fixture-read",
    lane: "",
    created_at: at,
    decided_at: at,
    answer: "fixture private answer",
    ...fields,
  });
  f.putProjection("events", eventId, {
    id: eventId,
    source: "fixture-github",
    type: "card.answered",
    key: `card:${cardId}`,
    subject: "",
    received_at: at,
    routed: '["fixture-read"]',
  });
}

const rounds = (page) =>
  page.items.flatMap(({ facts }) => facts.filter(({ kind }) => kind === "run"));

check(
  "both list and detail discover rounds reached through exact worker receipts across sources and rules",
  async (t) => {
    const f = await intakeFixture(t);
    f.addEvent(1, 80);
    f.addRun(215, [1]);
    finishWithEvent(f, 215, 2, { routed: '["fixture-followup"]' });
    f.addRun(216, [2], "done", { rule: "fixture-followup" });
    finishWithEvent(f, 216, 3);
    f.addRun(217, [1, 3], "queued", { attempts: 0, finished_at: null });
    const database = f.config().database;
    const before = await readFile(database);
    const source = await reader(t, f);
    const expected = [
      { kind: "run", id: 217, version, state: "queued", at },
      { kind: "run", id: 216, version, state: "done", at },
      { kind: "run", id: 215, version, state: "done", at },
    ];
    assert.deepEqual(rounds(source.read()), expected);
    const { listenIntake } = await import("../apps/autoloop-intake/server.mjs");
    const listening = await listenIntake(source, f.socketPath);
    t.after(() => listening.close());
    const reply = await socketGet(f.socketPath, "/intake/v1?issueNumber=80");
    assert.equal(reply.status, 200);
    const page = JSON.parse(reply.body);
    assert.deepEqual(rounds(page), expected);
    assert.deepEqual(
      page.items[0].facts.filter(({ kind }) => kind === "event"),
      [{ kind: "event", id: 1, version, at }],
    );
    assert.doesNotMatch(
      reply.body,
      /fixture-worker-output|fixture private worker detail/,
    );
    assert.deepEqual(await readFile(database), before);
  },
);

check(
  "a new source and matching payload cannot launder mixed ancestors",
  async (t) => {
    const f = await intakeFixture(t);
    f.addEvent(1, 80);
    f.addEvent(2, 80, otherVersion);
    f.addEvent(3, 81);
    f.addRun(215, [1, 2]);
    f.addRun(216, [1, 3]);
    for (const [parentId, eventId] of [
      [215, 4],
      [216, 5],
    ])
      finishWithEvent(f, parentId, eventId, {
        detail: JSON.stringify({
          repositoryId: project.repoId,
          issueNumber: 80,
          contractHash: version,
        }),
      });
    f.addRun(217, [1, 4]);
    f.addRun(218, [1, 5]);
    const source = await reader(t, f);
    assert.deepEqual(rounds(source.read()), []);
    assert.deepEqual(
      source.read({ issueNumber: 80 }).items[0].facts.map(({ id }) => id),
      [2, 1],
    );
  },
);

check(
  "conflicting versions and missing or ambiguous receipt references omit the affected rounds",
  async (t) => {
    const f = await intakeFixture(t);
    f.addEvent(1, 80);
    f.addRun(215, [1]);
    const seq = finishWithEvent(f, 215, 2);
    f.addRun(216, [1, 2]);
    f.addRun(217, [1]);
    finishWithEvent(f, 217, 3, {
      detail: JSON.stringify({
        repositoryId: project.repoId,
        issueNumber: 80,
        contractHash: otherVersion,
      }),
    });
    f.addRun(218, [1, 3]);
    const source = await reader(t, f);
    const runIds = () => rounds(source.read()).map(({ id }) => id);
    assert.deepEqual(runIds(), [217, 216, 215]);
    f.db
      .prepare("INSERT INTO projection_refs VALUES ('events','2',?)")
      .run(seq + 10);
    assert.deepEqual(runIds(), [217, 215]);
    f.db.exec(
      "DELETE FROM projection_refs WHERE collection='events' AND key='2'",
    );
    assert.deepEqual(runIds(), [217, 215]);
    f.db.exec("DROP TABLE projection_refs");
    const withoutIndex = await reader(t, f);
    assert.deepEqual(
      rounds(withoutIndex.read()).map(({ id }) => id),
      [217, 215],
    );
  },
);

check(
  "an exact, unique card answer preserves the origin round's scope",
  async (t) => {
    const f = await intakeFixture(t);
    f.addEvent(1, 80);
    f.addEvent(2, 81);
    f.addRun(215, [1]);
    answerFrom(f, 215, 15, 3);
    f.addRun(216, [3]);
    f.addRun(217, [2, 3]);
    const source = await reader(t, f);
    const page = source.read({ issueNumber: 80 });
    assert.deepEqual(
      rounds(page).map(({ id }) => id),
      [216, 215],
    );
    assert.deepEqual(rounds(source.read({ issueNumber: 81 })), []);
    assert.doesNotMatch(
      JSON.stringify(page),
      /historicalAnswer|fixture private answer/,
    );
    f.db.exec(
      "INSERT INTO projections SELECT 'cards', '16', json_set(data, '$.id', 16) FROM projections WHERE collection='cards' AND key='15'",
    );
    assert.deepEqual(
      rounds(source.read({ issueNumber: 80 })).map(({ id }) => id),
      [215],
    );
  },
);

check(
  "a timer with only an unambiguous text key and a cyclic worker chain have unknown ancestry",
  async (t) => {
    const f = await intakeFixture(t);
    f.addEvent(1, 80);
    f.putProjection("events", 2, {
      id: 2,
      type: "timer.due",
      key: "timer:15",
      source: "fixture-github",
      events: '["event-1"]',
      received_at: at,
      routed: '["fixture-read"]',
    });
    f.putProjection("timers", 15, {
      id: 15,
      rule: "fixture-read",
      event_id: 2,
      events: '["event-1"]',
    });
    f.addRun(215, [1, 2]);
    f.addRun(216, [1, 4]);
    f.addRun(217, [3]);
    finishWithEvent(f, 216, 3);
    finishWithEvent(f, 217, 4);
    const source = await reader(t, f);
    assert.deepEqual(source.read().items[0].facts, [
      { kind: "event", id: 1, version, at },
    ]);
  },
);

check(
  "the depth limit still applies after caching successful shallower proofs",
  async (t) => {
    const f = await intakeFixture(t);
    f.addEvent(1, 80);
    f.addRun(215, [1]);
    for (let step = 1; step <= 20; step++) {
      answerFrom(f, 214 + step, 20 + step, 1 + step);
      f.addRun(215 + step, [1 + step]);
    }
    const source = await reader(t, f);
    const page = source.read();
    assert.equal(page.truncated, true);
    const ids = rounds(page).map(({ id }) => id);
    assert(ids.includes(216));
    assert(!ids.includes(235));
    assert(
      page.items[0].facts.some(({ kind, id }) => kind === "event" && id === 1),
    );
  },
);

check(
  "an empty scanned page continues; an old Issue has its own indexed lookup and cursor scope",
  async (t) => {
    const fixture = await intakeFixture(t);
    fixture.addEvent(1, 30);
    fixture.addEvent(2, 180, version, { recordedVersion: otherVersion });
    const source = await reader(t, fixture);
    const empty = source.read({ limit: 1 });
    assert.deepEqual(empty.items, []);
    assert(empty.nextCursor);
    assert.equal(empty.coverage, "limited");
    assert.equal(
      source.read({ limit: 1, cursor: empty.nextCursor }).items[0].issueNumber,
      30,
    );
    assert.throws(
      () =>
        source.read({ issueNumber: 30, limit: 1, cursor: empty.nextCursor }),
      { code: "INTAKE_BAD_QUERY" },
    );
    assert.equal(source.read({ issueNumber: 30 }).items[0].issueNumber, 30);
  },
);

check(
  "an incompatible source fails without initializing or rebuilding the SQLite projection",
  async (t) => {
    const fixture = await intakeFixture(t);
    const { openIntakeSource } =
      await import("../apps/autoloop-intake/source.mjs");
    assert.throws(
      () => openIntakeSource({ ...fixture.config(), format: "unknown-format" }),
      /投影/,
    );
    assert.equal(
      fixture.db.prepare("SELECT format FROM projection_meta").get().format,
      "fixture-format",
    );
    assert.equal(
      fixture.db.prepare("SELECT count(*) count FROM projections").get().count,
      0,
    );
  },
);

check(
  "one malformed persisted input invalidates a run without suppressing the independently verified event",
  async (t) => {
    const fixture = await intakeFixture(t);
    fixture.addEvent(1, 80);
    fixture.addRun(215, [1, null]);
    const source = await reader(t, fixture);
    assert.deepEqual(
      source.read().items[0].facts.map((fact) => fact.kind),
      ["event"],
    );
  },
);

check(
  "each response uses current snapshot metadata and stops reading an incompatible projection",
  async (t) => {
    const fixture = await intakeFixture(t);
    fixture.addEvent(1, 80);
    const source = await reader(t, fixture);
    assert.equal(source.read().seq, 200);
    fixture.db.exec("UPDATE projection_meta SET seq=201 WHERE id=1");
    assert.equal(source.read().seq, 201);
    fixture.db.exec(
      "UPDATE projection_meta SET format='new-format' WHERE id=1",
    );
    assert.throws(() => source.read(), /投影/);
  },
);

check(
  "a pilot answer is a separate historical fact only if the exact card and original input both match",
  async (t) => {
    const f = await intakeFixture(t);
    const subject = `feishu-pilot:${"c".repeat(24)}`;
    f.putProjection("events", 10, {
      id: 10,
      source: "local",
      key: subject,
      type: "smallphone.feishu.requirement",
      subject,
    });
    f.addRun(215, [10]);
    f.putProjection("cards", 15, {
      id: 15,
      run_id: 215,
      rule: "fixture-read",
      source: "local",
      kind: "ask",
      state: "decided",
      about: `${subject}:80`,
      answer_event: 11,
      decided_at: at,
      answer: "fixture private text",
    });
    f.putProjection("events", 11, {
      id: 11,
      source: "local",
      key: "card:15",
      type: "card.answered",
      received_at: at,
      by: "fixture-private-actor",
    });
    f.addRun(216, [11]);
    const config = f.config();
    const reference = {
      kind: "historicalAnswer",
      repoId: project.repoId,
      issueNumber: 80,
      cardId: 15,
      eventId: 10,
      answerEventId: 11,
      rule: "fixture-read",
    };
    const source = await reader(t, f, { ...config, evidence: [reference] });
    assert.deepEqual(source.read({ issueNumber: 80 }).items, [
      { issueNumber: 80, facts: [{ kind: "historicalAnswer", id: 11, at }] },
    ]);
    const wrong = await reader(t, f, {
      ...config,
      evidence: [{ ...reference, issueNumber: 81 }],
    });
    assert.deepEqual(wrong.read({ issueNumber: 81 }).items, []);
    f.putProjection("run_events", "215:12", { run_id: 215, event_id: 12 });
    assert.deepEqual(source.read({ issueNumber: 80 }).items, []);
  },
);

check(
  "a historical review never inherits the run status and needs independently pinned current-card delivery evidence",
  async (t) => {
    const f = await intakeFixture(t);
    const ref = "fixture-private-ref";
    const reference = {
      kind: "historicalReview",
      repoId: project.repoId,
      issueNumber: 140,
      cardId: 21,
      rule: "fixture-read",
      reviewSha: version,
      commentId: 51,
    };
    f.addRun(210, [12, 13]);
    f.putProjection("cards", 21, {
      id: 21,
      run_id: 210,
      rule: "fixture-read",
      kind: "ask",
      state: "open",
      version: 2,
      created_at: at,
      about: `req-status:v2:140:${version}:51`,
      options: "fixture private options",
    });
    f.putProjection("deliveries", "21:feishu", {
      card_id: 21,
      channel: "feishu",
      version: 2,
      ref,
    });
    const query = { issueNumber: 140 };
    const without = await reader(t, f, {
      ...f.config(),
      evidence: [reference],
    });
    const expected = {
      kind: "historicalReview",
      id: 21,
      reviewSha: version,
      state: "open-unconfirmed",
      at,
    };
    assert.deepEqual(without.read(query).items[0].facts, [expected]);
    const delivery = {
      channel: "feishu",
      version: 2,
      refHash: createHash("sha256").update(ref).digest("hex"),
    };
    const proved = await reader(t, f, {
      ...f.config(),
      evidence: [{ ...reference, feishuDelivery: delivery }],
    });
    assert.deepEqual(proved.read(query).items[0].facts, [
      { ...expected, state: "open-delivered" },
    ]);
    for (const stale of [
      { ...delivery, version: 1 },
      { ...delivery, refHash: otherVersion },
    ]) {
      const mismatched = await reader(t, f, {
        ...f.config(),
        evidence: [{ ...reference, feishuDelivery: stale }],
      });
      assert.deepEqual(mismatched.read(query).items[0].facts, [expected]);
    }
    const wrong = await reader(t, f, {
      ...f.config(),
      evidence: [{ ...reference, reviewSha: otherVersion }],
    });
    assert.deepEqual(wrong.read(query).items, []);
  },
);

function socketGet(socketPath, path, method = "GET") {
  return new Promise((resolve, reject) => {
    const req = request(
      { socketPath, path, method, agent: false },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (part) => {
          body += part;
        });
        response.on("end", () =>
          resolve({ status: response.statusCode, body }),
        );
        response.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

check(
  "the private socket serves only the fixed GET and does not remove someone else's path",
  async (t) => {
    const fixture = await intakeFixture(t);
    fixture.addEvent(1, 80);
    const source = await reader(t, fixture);
    const { listenIntake } = await import("../apps/autoloop-intake/server.mjs");
    const foreign = fixture.socketPath + ".exists";
    await writeFile(foreign, "do not remove", { flag: "wx" });
    await assert.rejects(listenIntake(source, foreign));
    assert.equal(await readFile(foreign, "utf8"), "do not remove");
    const listening = await listenIntake(source, fixture.socketPath);
    t.after(() => listening.close());
    assert.equal((await lstat(fixture.socketPath)).mode & 0o777, 0o660);
    assert.equal(
      (await socketGet(fixture.socketPath, "/v1/state")).status,
      404,
    );
    assert.equal(
      (await socketGet(fixture.socketPath, "/intake/v1", "POST")).status,
      405,
    );
    assert.equal(
      (await socketGet(fixture.socketPath, "/intake/v1?project=other")).status,
      400,
    );
    assert.equal(
      (
        await socketGet(
          fixture.socketPath,
          "/intake/v1?issueNumber=80&issueNumber=80",
        )
      ).status,
      400,
    );
    const reply = await socketGet(
      fixture.socketPath,
      "/intake/v1?issueNumber=80",
    );
    assert.equal(reply.status, 200);
    assert.equal(JSON.parse(reply.body).items[0].issueNumber, 80);
    assert.doesNotMatch(
      reply.body,
      /fixture-github|fixture raw|example\.invalid/,
    );
    assert.equal(
      (await socketGet(fixture.socketPath, "/else/../intake/v1")).status,
      404,
    );
  },
);

check(
  "the independent program starts on a private socket and stops without changing the source ledger",
  async (t) => {
    const fixture = await intakeFixture(t);
    fixture.addEvent(1, 80);
    const config = join(fixture.directory, "intake.json");
    await writeFile(config, JSON.stringify(fixture.config()), {
      flag: "wx",
      mode: 0o600,
    });
    const cli = new URL("../apps/autoloop-intake/main.mjs", import.meta.url);
    const child = spawn(process.execPath, [cli.pathname, config], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exit = once(child, "exit");
    t.after(async () => {
      if (child.exitCode === null) child.kill("SIGTERM");
      await exit;
    });
    const ready = await Promise.race([
      once(child.stdout, "data").then(([data]) => data.toString()),
      exit.then(([code]) => `exit ${code}`),
    ]);
    assert.match(ready, /只读接单服务就绪/);
    assert.equal(
      (await socketGet(fixture.socketPath, "/intake/v1?issueNumber=80")).status,
      200,
    );
    child.kill("SIGTERM");
    assert.deepEqual(await exit, [0, null]);
    assert.equal(
      fixture.db.prepare("SELECT seq FROM projection_meta").get().seq,
      200,
    );
    await assert.rejects(lstat(fixture.socketPath), { code: "ENOENT" });
  },
);
