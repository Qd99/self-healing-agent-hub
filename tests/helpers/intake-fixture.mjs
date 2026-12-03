import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";

export const at = "2026-12-02T04:00:00.000Z";
export const version = "a".repeat(64);
export const otherVersion = "b".repeat(64);
export const project = { id: "your-project-id", repoId: 1234 };
export const instance = "local-fixture-1";

export function finishWithEvent(fixture, parentId, id, fields = {}) {
  const event = {
    id,
    type: "fixture.followup",
    key: `followup-${id}`,
    source: "fixture-worker-output",
    received_at: at,
    routed: '["fixture-read"]',
    detail: "fixture private worker detail",
    ...fields,
  };
  const { data } = fixture.db
    .prepare(
      `UPDATE projections SET data=json_set(data, '$.emitted', ?)
       WHERE collection='runs' AND key=? RETURNING data`,
    )
    .get(JSON.stringify([id]), String(parentId));
  fixture.putProjection("events", id, event);
  // A worker receipt records its new event and the parent's final row in
  // one finish fact. The native projection refs index it by event ID.
  const seq = id + 50;
  fixture.db.prepare("INSERT INTO facts VALUES (?,?)").run(
    seq,
    JSON.stringify({
      version: 1,
      seq,
      at: Date.parse(at),
      type: "finish",
      changes: [
        { table: "events", key: String(id), row: event },
        { table: "runs", key: String(parentId), row: JSON.parse(data) },
      ],
    }),
  );
  fixture.db
    .prepare("INSERT INTO projection_refs VALUES ('events',?,?)")
    .run(String(id), seq);
  return seq;
}

export async function intakeFixture(t) {
  const directory = await mkdtemp(join("/tmp", "intake-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "projection.db");
  const socketPath = join(directory, "intake.sock");
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE facts(seq INTEGER PRIMARY KEY, fact TEXT NOT NULL);
    CREATE TABLE projections (collection TEXT, key TEXT, data TEXT, PRIMARY KEY(collection,key));
    CREATE TABLE projection_meta(id INTEGER PRIMARY KEY, seq INTEGER, format TEXT);
    CREATE TABLE projection_refs(collection TEXT, key TEXT, seq INTEGER, PRIMARY KEY(collection,key,seq));
    INSERT INTO projection_meta VALUES(1, 200, 'fixture-format');
    CREATE INDEX projection_events_3 ON projections(collection, json_extract(data,'$.id')) WHERE collection='events';
    CREATE INDEX projection_runs_2 ON projections(collection, json_extract(data,'$.id')) WHERE collection='runs';
    CREATE INDEX projection_run_events_0 ON projections(collection, json_extract(data,'$.run_id'),key) WHERE collection='run_events';
    CREATE INDEX projection_run_events_1 ON projections(collection, json_extract(data,'$.event_id'),key) WHERE collection='run_events';
    CREATE INDEX projection_cards_4 ON projections(collection,json_extract(data,'$.answer_event'),json_extract(data,'$.id')) WHERE collection='cards';
    CREATE INDEX projection_cards_5 ON projections(collection,json_extract(data,'$.run_id'),json_extract(data,'$.id')) WHERE collection='cards';
  `);
  const put = db.prepare("INSERT INTO projections VALUES (?,?,?)");
  const putProjection = (collection, key, row) =>
    put.run(collection, String(key), JSON.stringify(row));
  const evidence = [];
  const addEvent = (
    id,
    issueNumber,
    boundVersion = version,
    { sent = 1, reference = true, recordedVersion = boundVersion } = {},
  ) => {
    const binding = {
      eventId: id,
      issueNumber,
      source: "fixture-github",
      key: `event-${id}`,
      type: "issues.opened",
      rule: "fixture-read",
      version: boundVersion,
    };
    put.run(
      "events",
      String(id),
      JSON.stringify({
        id,
        sent,
        source: binding.source,
        key: binding.key,
        type: binding.type,
        detail: JSON.stringify({
          repositoryId: project.repoId,
          issueNumber,
          contractHash: recordedVersion,
        }),
        received_at: at,
        summary: "fixture raw summary not for display",
        link: "https://example.invalid/raw",
      }),
    );
    if (reference) evidence.push(binding);
  };
  const addRun = (id, inputs, state = "done", extras = {}) => {
    put.run(
      "runs",
      String(id),
      JSON.stringify({
        id,
        state,
        rule: "fixture-read",
        lane: "",
        attempts: 1,
        created_at: at,
        finished_at: at,
        summary: "fixture run detail not for display",
        ...extras,
      }),
    );
    for (const event_id of inputs)
      put.run(
        "run_events",
        `${id}:${event_id}`,
        JSON.stringify({ run_id: id, event_id }),
      );
  };
  const config = () => ({
    database: path,
    socketPath,
    instance,
    project,
    format: "fixture-format",
    evidence,
  });
  t.after(() => db.close());
  return { db, putProjection, addEvent, addRun, config, directory, socketPath };
}
