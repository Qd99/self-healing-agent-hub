import { intakePositive } from "../../packages/contract/src/intake.mjs";
import { iso, matchesAnswer, parse } from "./evidence.mjs";

const maxOutputs = 64;
const maxReceiptBytes = 512 * 1024;
const internalTypes = ["card.answered", "timer.due", "schedule.tick"];

function optionalStatement(db, sql) {
  try {
    return db.prepare(sql);
  } catch {
    // An unavailable native index cannot be replaced by a projection scan.
    return null;
  }
}

function emittedIds(run, onLimit) {
  if (run.emitted == null) return [];
  const ids = parse(run.emitted);
  if (!Array.isArray(ids)) return [];
  if (ids.length > maxOutputs) {
    onLimit();
    return [];
  }
  return ids.every(intakePositive) && new Set(ids).size === ids.length
    ? ids
    : [];
}

function routes(event, onLimit) {
  const routed = parse(event.routed);
  const paused = event.paused === undefined ? [] : parse(event.paused);
  if (!Array.isArray(routed) || !Array.isArray(paused)) return [];
  if (routed.length > maxOutputs || paused.length > maxOutputs) {
    onLimit();
    return [];
  }
  if ([...routed, ...paused].some((rule) => typeof rule !== "string" || !rule))
    return [];
  return routed.filter((rule) => !paused.includes(rule));
}

function agreesWithScope(event, { repoId, issueNumber, version }) {
  const detail = parse(event.detail);
  const expected = { repositoryId: repoId, issueNumber, contractHash: version };
  const fields = Object.keys(expected);
  if (!detail || !fields.some((field) => Object.hasOwn(detail, field)))
    return true;
  return fields.every((field) => detail[field] === expected[field]);
}

function confirmsEmission(fact, seq, run, event) {
  if (
    fact?.type !== "finish" ||
    fact.version !== 1 ||
    fact.seq !== seq ||
    fact.at !== Date.parse(event.received_at) ||
    !Array.isArray(fact.changes)
  )
    return false;
  const runs = new Map();
  const events = [];
  for (const change of fact.changes) {
    if (change?.table === "runs") runs.set(change.key, change.row);
    if (change?.table === "events" && change.key === String(event.id))
      events.push(change.row);
  }
  const [recorded] = events;
  const fields = [
    "id",
    "source",
    "key",
    "type",
    "sent",
    "received_at",
    "routed",
    "paused",
    "detail",
  ];
  if (
    events.length !== 1 ||
    !recorded ||
    !fields.every((field) => recorded[field] === event[field])
  )
    return false;
  const parentKey = String(run.id);
  const parent = runs.get(parentKey);
  return (
    parent?.id === run.id &&
    parent.rule === run.rule &&
    parent.state === run.state &&
    parent.finished_at === run.finished_at &&
    parent.emitted === run.emitted &&
    [...runs].every(([key, row]) => {
      if (key === parentKey) return true;
      const emitted = parse(row?.emitted);
      return !Array.isArray(emitted) || !emitted.includes(event.id);
    })
  );
}

export function prepareLineage(db) {
  // In the pinned kernel each emitted event is created once. Its native
  // projection reference points at the same finish fact as the parent's
  // emitted list, even when the worker emits into a different source.
  const eventRefs = optionalStatement(
    db,
    `SELECT seq FROM projection_refs
    INDEXED BY sqlite_autoindex_projection_refs_1
    WHERE collection='events' AND key=? LIMIT 2`,
  );
  const factBySeq = optionalStatement(
    db,
    `SELECT
    octet_length(fact) > ${maxReceiptBytes} AS oversized,
    CASE WHEN octet_length(fact) <= ${maxReceiptBytes} THEN
      CASE WHEN json_valid(fact) THEN
        CASE WHEN json_extract(fact,'$.type')='finish' THEN fact END
      END
    END AS data FROM facts WHERE rowid=? AND seq=rowid`,
  );
  const cardsByRun = optionalStatement(
    db,
    `SELECT key,data FROM projections
    INDEXED BY projection_cards_5 WHERE collection='cards'
    AND json_extract(data,'$.run_id')=? AND json_extract(data,'$.answer_event') IS NOT NULL
    LIMIT ${maxOutputs + 1}`,
  );
  const cardsByAnswer = optionalStatement(
    db,
    `SELECT key FROM projections
    INDEXED BY projection_cards_4 WHERE collection='cards'
    AND json_extract(data,'$.answer_event')=? LIMIT 2`,
  );

  return function* outputs(run, scope, { seq, get, entity, onLimit }) {
    if (!["done", "nothing"].includes(run.state)) return;
    if (eventRefs && factBySeq) {
      for (const id of emittedIds(run, onLimit)) {
        const event = entity("events", id);
        if (
          event?.id !== id ||
          event.sent !== undefined ||
          typeof event.source !== "string" ||
          !event.source ||
          typeof event.key !== "string" ||
          !event.key ||
          typeof event.type !== "string" ||
          !event.type ||
          internalTypes.includes(event.type) ||
          !iso(event.received_at) ||
          event.received_at !== run.finished_at ||
          !agreesWithScope(event, scope)
        )
          continue;
        const rules = routes(event, onLimit);
        if (!rules.length) continue;
        const refs = get(eventRefs, "all", String(id));
        if (
          refs.length !== 1 ||
          !intakePositive(refs[0].seq) ||
          refs[0].seq > seq
        )
          continue;
        const receipt = get(factBySeq, "get", refs[0].seq);
        if (receipt?.oversized) onLimit();
        if (confirmsEmission(parse(receipt?.data), refs[0].seq, run, event))
          yield { id, rules };
      }
    }
    if (!cardsByRun || !cardsByAnswer) return;
    const cards = get(cardsByRun, "all", run.id);
    if (cards.length > maxOutputs) {
      onLimit();
      return;
    }
    for (const { key, data } of cards) {
      const card = parse(data);
      if (
        !intakePositive(card?.id) ||
        key !== String(card.id) ||
        card.kind !== "ask" ||
        card.run_id !== run.id ||
        card.rule !== run.rule ||
        card.lane !== run.lane ||
        card.created_at !== run.finished_at ||
        !intakePositive(card.answer_event)
      )
        continue;
      const id = card.answer_event;
      const event = entity("events", id);
      if (
        !matchesAnswer(card, event) ||
        event.sent !== undefined ||
        event.subject !== card.lane
      )
        continue;
      if (!routes(event, onLimit).includes(run.rule)) continue;
      const refs = get(cardsByAnswer, "all", id);
      if (refs.length === 1 && refs[0].key === key)
        yield { id, rules: [run.rule] };
    }
    // Timer rows and timer.due events on this kernel only retain text keys,
    // which cannot identify the exact receipt that scheduled or updated them.
  };
}
