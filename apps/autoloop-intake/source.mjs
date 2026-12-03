import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  badIntakeQuery,
  intakeMaxBytes,
  intakeMaxFacts,
  intakeRunStates,
  intakeId,
  intakePositive,
  parseIntakeQuery,
} from "../../packages/contract/src/intake.mjs";
import {
  ciObservation,
  evidenceIndex,
  historicalFact,
  iso,
  matches,
  parse,
} from "./evidence.mjs";
import { prepareLineage } from "./lineage.mjs";

const maxInputs = 128;
const maxLinks = 64;
const maxAncestryDepth = 12;
const maxAncestryNodes = 512;
const maxQueries = 2048;
const readMs = 600;
const budgetExhausted = Symbol("intake budget exhausted");
const unsafe = () =>
  new Error("投影缺失、已更换或不兼容；只读接单源不会初始化或重建投影。");

function storedLink({ key, data }) {
  const link = parse(data);
  return link && key === `${link.run_id}:${link.event_id}` ? link : null;
}

/** A purpose-limited read over persisted projections; never load the Autoloop runtime. */
export function openIntakeSource(config) {
  const { database, project, instance, format } = config ?? {};
  if (
    typeof database !== "string" ||
    !isAbsolute(database) ||
    !matches(intakeId, project?.id) ||
    !intakePositive(project?.repoId) ||
    !matches(intakeId, instance) ||
    typeof format !== "string" ||
    !format ||
    format.length > 128
  )
    throw new Error("接单源配置无效。");
  const { id: projectId, repoId } = project;
  const index = evidenceIndex(config.evidence, repoId);
  const catalog = [...index.numbers, ...index.ci];
  const opened = statSync(database);
  if (!opened.isFile()) throw unsafe();
  const db = new DatabaseSync(database, { readOnly: true, timeout: 100 });
  let statements;
  let lastSeq = 0;
  function snapshotSeq() {
    const meta = statements.meta.get();
    if (
      !meta ||
      meta.format !== format ||
      !Number.isSafeInteger(meta.seq) ||
      meta.seq < lastSeq
    )
      throw unsafe();
    return meta.seq;
  }
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF");
    statements = {
      meta: db.prepare("SELECT seq,format FROM projection_meta WHERE id=1"),
      entity: db.prepare(
        "SELECT data FROM projections WHERE collection=? AND key=?",
      ),
      runIds: db.prepare(`SELECT key,data FROM projections
        INDEXED BY projection_run_events_1 WHERE collection='run_events'
        AND json_extract(data,'$.event_id')=? LIMIT ${maxLinks + 1}`),
      inputIds: db.prepare(`SELECT key,data FROM projections
        INDEXED BY projection_run_events_0 WHERE collection='run_events'
        AND json_extract(data,'$.run_id')=? LIMIT ${maxInputs + 1}`),
      outputs: prepareLineage(db),
    };
    lastSeq = snapshotSeq();
  } catch {
    db.close();
    throw unsafe();
  }
  const cursors = new Map();
  let closed = false;
  function read(options = {}) {
    if (closed) throw unsafe();
    const { issueNumber, limit, cursor } = parseIntakeQuery(
      new URLSearchParams(
        Object.entries(options).filter(([, v]) => v !== undefined),
      ),
    );
    const pointer = cursor && cursors.get(cursor);
    if (cursor && (!pointer || pointer.issueNumber !== issueNumber))
      throw badIntakeQuery();
    const actual = statSync(database);
    if (actual.dev !== opened.dev || actual.ino !== opened.ino) throw unsafe();
    const hardEnd = performance.now() + readMs;
    let queries = 0,
      truncated = false;
    const get = (stmt, mode, ...params) => {
      if (++queries > maxQueries || performance.now() >= hardEnd)
        throw budgetExhausted;
      const result = stmt[mode](...params);
      if (performance.now() >= hardEnd) throw budgetExhausted;
      return result;
    };
    const entity = (collection, id) =>
      parse(get(statements.entity, "get", collection, String(id))?.data);
    const inputs = (id) => get(statements.inputIds, "all", id).map(storedLink);
    const onLimit = () => {
      truncated = true;
    };
    function admission(id) {
      const binding = index.byEvent.get(id);
      const event = entity("events", id);
      const time = iso(event?.received_at);
      // Only the source's authenticated ingest path can establish a root.
      const detail = parse(event?.detail);
      if (
        event?.id !== id ||
        event.sent !== 1 ||
        event.source !== binding.source ||
        event.key !== binding.key ||
        event.type !== binding.type ||
        !time ||
        detail?.repositoryId !== repoId ||
        detail.issueNumber !== binding.issueNumber ||
        detail.contractHash !== binding.version
      )
        return null;
      return { kind: "event", id, version: binding.version, at: time };
    }

    function round(id) {
      const run = entity("runs", id);
      if (
        run?.id !== id ||
        !intakeRunStates.includes(run.state) ||
        ["retrying", "stopping"].includes(run.state)
      )
        return null;
      const at = iso(run.finished_at ?? run.claimed_at ?? run.created_at);
      if (!at) return null;
      const links = inputs(id);
      if (links.length > maxInputs) onLimit();
      if (
        !links.length ||
        links.length > maxInputs ||
        !links.every(
          (link) => link?.run_id === id && intakePositive(link.event_id),
        )
      )
        return null;
      return { run, at, inputIds: links.map((link) => link.event_id) };
    }

    function addRounds(facts, verified, issueNumber, seq) {
      if (verified.size >= maxAncestryNodes) return onLimit();
      const rounds = new Map();
      // Only already proved events enter the worklist. A new proof may unblock
      // another round, but a cycle with an unproved input cannot seed itself.
      for (const eventId of verified.keys()) {
        const links = get(statements.runIds, "all", eventId);
        if (links.length > maxLinks) {
          onLimit();
          continue;
        }
        for (const row of links) {
          const link = storedLink(row);
          if (link?.event_id !== eventId || !intakePositive(link.run_id))
            continue;
          const id = link.run_id;
          if (!rounds.has(id)) {
            if (verified.size + rounds.size >= maxAncestryNodes)
              return onLimit();
            rounds.set(id, round(id));
          }
          const candidate = rounds.get(id);
          if (!candidate) continue;
          const { run, at, inputIds } = candidate;
          const proofs = inputIds.map((eventId) => verified.get(eventId));
          const first = proofs[0];
          if (
            !first ||
            !proofs.every(
              (proof) =>
                proof?.version === first.version &&
                proof.rules.includes(run.rule),
            )
          )
            continue;
          rounds.set(id, null);
          const version = first.version;
          const state =
            run.cancel_at != null && run.state === "claimed"
              ? "stopping"
              : run.state === "queued" && run.attempts > 0
                ? "retrying"
                : run.state;
          facts.push({ kind: "run", id, version, state, at });
          const depth = 1 + Math.max(...proofs.map((proof) => proof.depth));
          const outputs = statements.outputs(
            run,
            { repoId, issueNumber, version },
            {
              seq,
              get,
              entity,
              onLimit,
            },
          );
          for (const { id: outputId, rules } of outputs) {
            if (index.byEvent.has(outputId) || verified.has(outputId)) continue;
            if (depth > maxAncestryDepth) {
              onLimit();
              break;
            }
            if (verified.size + rounds.size >= maxAncestryNodes)
              return onLimit();
            verified.set(outputId, { version, depth, rules });
          }
        }
      }
    }

    function item(number, seq) {
      const facts = [];
      const verified = new Map();
      for (const ref of index.byIssue.get(number)) {
        if (ref.kind) {
          const fact = historicalFact(ref, { entity, inputs });
          if (fact) facts.push(fact);
          continue;
        }
        const fact = admission(ref.eventId);
        if (!fact) continue;
        facts.push(fact);
        verified.set(fact.id, {
          version: fact.version,
          rules: [ref.rule],
          depth: 0,
        });
      }
      try {
        addRounds(facts, verified, number, seq);
      } catch (error) {
        if (error !== budgetExhausted) throw error;
        onLimit();
      }
      if (facts.length > intakeMaxFacts) onLimit();
      facts.sort(
        (a, b) =>
          b.at.localeCompare(a.at) ||
          b.id - a.id ||
          a.kind.localeCompare(b.kind),
      );
      return facts.length
        ? { issueNumber: number, facts: facts.slice(0, intakeMaxFacts) }
        : null;
    }

    db.exec("BEGIN");
    try {
      const seq = snapshotSeq();
      if (pointer && pointer.highWater > seq) throw badIntakeQuery();
      const candidates =
        issueNumber === undefined
          ? catalog
          : index.byIssue.has(issueNumber)
            ? [issueNumber]
            : [];
      const offset = pointer?.offset ?? 0;
      const scanned = candidates.slice(offset, offset + limit);
      const items = [];
      let processed = 0,
        bytes = 0;
      for (const candidate of scanned) {
        try {
          const next =
            typeof candidate === "number"
              ? item(candidate, seq)
              : ciObservation(candidate, entity);
          if (next) {
            bytes += Buffer.byteLength(JSON.stringify(next)) + 1;
            if (bytes > intakeMaxBytes - 2048) throw budgetExhausted;
            items.push(next);
          }
        } catch (error) {
          if (error !== budgetExhausted) throw error;
          if (!processed) throw new Error("接单读取预算内未完成任何候选。");
          truncated = true;
          break;
        }
        processed++;
      }
      let nextCursor = null;
      if (offset + processed < candidates.length) {
        nextCursor = randomUUID();
        cursors.set(nextCursor, {
          offset: offset + processed,
          issueNumber,
          highWater: pointer?.highWater ?? seq,
        });
        if (cursors.size > 256) cursors.delete(cursors.keys().next().value);
      }
      lastSeq = seq;
      return {
        instance,
        project: projectId,
        repoId,
        seq,
        observedAt: new Date().toISOString(),
        coverage: "limited",
        truncated,
        nextCursor,
        items,
      };
    } finally {
      db.exec("ROLLBACK");
    }
  }
  return {
    read,
    close() {
      if (!closed) {
        closed = true;
        db.close();
      }
    },
  };
}
