import {
  intakeBuildDigest,
  intakeHash,
  intakeId,
  intakePositive,
  intakeSha256,
} from "../../packages/contract/src/intake.mjs";

const maxEvidence = 4096;
const issueEventTypes = [
  "issues.opened",
  "issues.edited",
  "issues.labeled",
  "issues.reopened",
];
const bounded = (value, max) =>
  typeof value === "string" && value.length > 0 && value.length <= max;
export const matches = (pattern, value) =>
  typeof value === "string" && pattern.test(value);
export function iso(value) {
  if (!bounded(value, 32)) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}
export function parse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Only pre-verified references enter the index; every read must still match stored state. */
export function evidenceIndex(entries, repoId) {
  if (!Array.isArray(entries) || entries.length > maxEvidence)
    throw new Error("接单证据索引无效。");
  const byEvent = new Map(),
    byIssue = new Map(),
    ci = [],
    historicalCards = new Set(),
    ciEvents = new Set();
  const bad = () => new Error("接单证据索引含无效或重复的绑定。");
  const eventKey = (ref) =>
    intakePositive(ref.eventId) &&
    matches(intakeId, ref.source) &&
    bounded(ref.key, 200);
  for (const ref of entries) {
    if (!ref || typeof ref !== "object" || Array.isArray(ref)) throw bad();
    if (ref.kind === "ciBuildObservation") {
      const digest = intakeBuildDigest(ref);
      if (
        ref.repoId !== repoId ||
        !eventKey(ref) ||
        !digest ||
        ciEvents.has(ref.eventId)
      )
        throw bad();
      ciEvents.add(ref.eventId);
      ci.push({ ...ref, digest });
      continue;
    }
    if (!intakePositive(ref.issueNumber) || !bounded(ref.rule, 200))
      throw bad();
    let binding;
    if (ref.kind === undefined) {
      if (
        !eventKey(ref) ||
        !issueEventTypes.includes(ref.type) ||
        !matches(intakeHash, ref.version) ||
        byEvent.has(ref.eventId)
      )
        throw bad();
      binding = { ...ref };
      byEvent.set(ref.eventId, binding);
    } else {
      if (
        ref.repoId !== repoId ||
        !intakePositive(ref.cardId) ||
        historicalCards.has(ref.cardId)
      )
        throw bad();
      if (ref.kind === "historicalAnswer") {
        if (!intakePositive(ref.eventId) || !intakePositive(ref.answerEventId))
          throw bad();
      } else if (ref.kind === "historicalReview") {
        if (
          !matches(intakeHash, ref.reviewSha) ||
          !intakePositive(ref.commentId)
        )
          throw bad();
        const delivery = ref.feishuDelivery;
        if (
          delivery !== undefined &&
          (!matches(intakeId, delivery?.channel) ||
            !intakePositive(delivery.version) ||
            !matches(intakeHash, delivery.refHash))
        )
          throw bad();
      } else throw bad();
      historicalCards.add(ref.cardId);
      binding = {
        ...ref,
        ...(ref.feishuDelivery && {
          feishuDelivery: { ...ref.feishuDelivery },
        }),
      };
    }
    if (!byIssue.has(binding.issueNumber)) byIssue.set(binding.issueNumber, []);
    byIssue.get(binding.issueNumber).push(binding);
  }
  return {
    byEvent,
    byIssue,
    ci: ci.sort((a, b) => b.eventId - a.eventId),
    numbers: [...byIssue.keys()].sort((a, b) => b - a),
  };
}

export function matchesAnswer(card, answer) {
  return (
    ["decided", "done"].includes(card.state) &&
    intakePositive(card.answer_event) &&
    answer?.id === card.answer_event &&
    answer.type === "card.answered" &&
    answer.key === `card:${card.id}` &&
    answer.source === (card.source ?? "schedule") &&
    !!iso(card.decided_at) &&
    iso(answer.received_at) === iso(card.decided_at)
  );
}

function confirmedFeishuDelivery(card, proof, entity) {
  // A channel name is not proof of the historical plugin that sent the card.
  if (!proof || proof.version !== card.version) return false;
  const delivery = entity("deliveries", `${card.id}:${proof.channel}`);
  return (
    delivery?.card_id === card.id &&
    delivery.channel === proof.channel &&
    delivery.version === card.version &&
    bounded(delivery.ref, 512) &&
    intakeSha256(delivery.ref) === proof.refHash
  );
}

export function historicalFact(ref, { entity, inputs }) {
  const card = entity("cards", ref.cardId);
  if (
    card?.id !== ref.cardId ||
    card.kind !== "ask" ||
    card.rule !== ref.rule ||
    !intakePositive(card.run_id)
  )
    return null;
  const origin = entity("runs", card.run_id);
  if (origin?.id !== card.run_id || origin.rule !== ref.rule) return null;
  if (ref.kind === "historicalAnswer") {
    // The pilot processes exactly one original message. A run pointing at a
    // pilot-looking card is not itself proof of its inputs or a frozen Issue.
    const links = inputs(origin.id);
    if (
      links.length !== 1 ||
      links[0]?.run_id !== origin.id ||
      links[0].event_id !== ref.eventId
    )
      return null;
    const event = entity("events", ref.eventId);
    if (
      event?.id !== ref.eventId ||
      event.source !== "local" ||
      event.type !== "smallphone.feishu.requirement" ||
      !matches(/^feishu-pilot:[a-f0-9]{24}$/, event.subject) ||
      event.key !== event.subject ||
      card.about !== `${event.subject}:${ref.issueNumber}`
    )
      return null;
    if (
      card.answer_event !== ref.answerEventId ||
      !matchesAnswer(card, entity("events", ref.answerEventId))
    )
      return null;
    return {
      kind: "historicalAnswer",
      id: ref.answerEventId,
      at: iso(card.decided_at),
    };
  }
  if (
    card.about !==
    `req-status:v2:${ref.issueNumber}:${ref.reviewSha}:${ref.commentId}`
  )
    return null;
  const at = iso(card.created_at);
  if (!at) return null;
  const state =
    card.state === "open"
      ? confirmedFeishuDelivery(card, ref.feishuDelivery, entity)
        ? "open-delivered"
        : "open-unconfirmed"
      : "recorded";
  return {
    kind: "historicalReview",
    id: card.id,
    reviewSha: ref.reviewSha,
    state,
    at,
  };
}

export function ciObservation(ref, entity) {
  const event = entity("events", ref.eventId);
  if (
    event?.id !== ref.eventId ||
    event.type !== "jenkins.main.failed" ||
    event.source !== ref.source ||
    event.key !== ref.key ||
    event.subject !== `main:${ref.buildNumber}`
  )
    return null;
  const detail = parse(event.detail);
  const at = iso(event.received_at);
  if (
    !at ||
    detail?.number !== ref.buildNumber ||
    detail.sha !== ref.commitSha ||
    intakeBuildDigest({ ...ref, buildUrl: event.link }) !== ref.digest
  )
    return null;
  const { jobName, buildNumber, digest } = ref;
  return {
    kind: "ciBuildObservation",
    id: event.id,
    jobName,
    buildNumber,
    at,
    buildDigest: digest,
  };
}
