import { join } from "node:path";
import { createHash } from "node:crypto";
import { createConsoleStore, HealingError } from "./console-store.mjs";

const invalid = () => {
  throw new HealingError(
    400,
    "INVALID_ISSUE_DRAFT",
    "Issue 草稿字段无效或过长。",
  );
};
const conflict = () => {
  throw new HealingError(
    409,
    "ISSUE_DRAFT_CONFLICT",
    "草稿版本已变化，请重新读取。",
  );
};
const validNumber = (number) =>
  Number.isSafeInteger(number) && number >= 1 && number <= 1e9;
const validHash = (hash) =>
  typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash);
const validDate = (at) =>
  typeof at === "string" &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(at) &&
  Number.isFinite(Date.parse(at));
const validBody = (body) =>
  typeof body === "string" &&
  body.length <= 24000 &&
  !/(?:gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|authorization\s*[:=]\s*bearer\s+|(?:password|token|secret|api[_-]?key)\s*[:=]\s*\S+)/i.test(
    body,
  );
const scope = (project) => JSON.stringify([project?.id, project?.repo]);
const versionOf = (v) => Number.isSafeInteger(v) && v >= 0;
function validate(state) {
  if (
    state.schemaVersion !== 1 ||
    !versionOf(state.revision) ||
    !Array.isArray(state.drafts) ||
    state.drafts.length > 50 ||
    !Array.isArray(state.effects) ||
    state.effects.length > 100
  )
    invalid();
  for (const d of state.drafts)
    if (
      typeof d.project !== "string" ||
      !validNumber(d.number) ||
      !versionOf(d.version) ||
      !validHash(d.baseHash) ||
      !validDate(d.baseUpdatedAt) ||
      !validBody(d.body) ||
      !validDate(d.savedAt)
    )
      invalid();
  for (const effect of state.effects)
    if (
      typeof effect.project !== "string" ||
      !validNumber(effect.number) ||
      typeof effect.requestId !== "string" ||
      !versionOf(effect.draftVersion) ||
      !validHash(effect.bodyHash) ||
      !validHash(effect.baseHash) ||
      !validDate(effect.at) ||
      !["unknown", "verified", "not-sent", "rejected"].includes(effect.state)
    )
      invalid();
}
export function createIssueDraftStore({
  dataDir,
  clock = Date.now,
  sharedState = false,
}) {
  const store = createConsoleStore({
    dataDir: join(dataDir, "issue-drafts"),
    sharedState,
    maxBytes: 2 * 1024 * 1024,
    initialState: { schemaVersion: 1, revision: 0, drafts: [], effects: [] },
    validate,
  });
  return {
    async read(project, number) {
      if (!validNumber(number)) invalid();
      const state = await store.read();
      const key = scope(project);
      const saved = state.drafts.find(
        (d) => d.project === key && d.number === number,
      );
      const pending = state.effects.findLast(
        (effect) =>
          effect.project === key &&
          effect.number === number &&
          effect.state === "unknown",
      );
      return {
        draft: saved ? { ...saved, project: undefined } : null,
        pending: pending
          ? {
              state: pending.state,
              requestId: pending.requestId,
              number: pending.number,
              at: pending.at,
            }
          : null,
      };
    },
    async save(project, input, actor) {
      if (
        !input ||
        typeof input !== "object" ||
        Array.isArray(input) ||
        Object.keys(input).some(
          (key) =>
            ![
              "number",
              "expectedVersion",
              "baseHash",
              "baseUpdatedAt",
              "body",
            ].includes(key),
        ) ||
        !validNumber(input.number) ||
        !versionOf(input.expectedVersion) ||
        !validHash(input.baseHash) ||
        !validDate(input.baseUpdatedAt) ||
        !validBody(input.body) ||
        typeof actor !== "string" ||
        actor.length > 160
      )
        invalid();
      const { value } = await store.transact((state) => {
        const key = scope(project);
        const previous = state.drafts.find(
          (d) => d.project === key && d.number === input.number,
        );
        if ((previous?.version ?? 0) !== input.expectedVersion) conflict();
        if (!previous && state.drafts.length >= 50)
          throw new HealingError(503, "ISSUE_DRAFT_FULL", "草稿已达容量上限。");
        const past = state.effects.filter(
          (effect) => effect.project === key && effect.number === input.number,
        );
        const version =
          Math.max(
            input.expectedVersion,
            ...past.map((effect) => effect.draftVersion),
          ) + 1;
        const saved = {
          ...input,
          project: key,
          actor,
          version,
          savedAt: new Date(clock()).toISOString(),
        };
        delete saved.expectedVersion;
        if (previous) state.drafts.splice(state.drafts.indexOf(previous), 1);
        state.drafts.push(saved);
        return {
          changed: true,
          value: { draft: { ...saved, project: undefined } },
        };
      });
      return value;
    },
    async reserve(project, { number, draftVersion, requestId }, actor) {
      if (
        !validNumber(number) ||
        !versionOf(draftVersion) ||
        typeof requestId !== "string" ||
        !/^[a-f0-9-]{36}$/.test(requestId)
      )
        invalid();
      const { value } = await store.transact((state) => {
        const key = scope(project);
        const existing = state.effects.find(
          (e) => e.project === key && e.requestId === requestId,
        );
        if (existing) {
          if (
            existing.number !== number ||
            existing.draftVersion !== draftVersion
          )
            conflict();
          return {
            changed: false,
            value: { created: false, effect: existing },
          };
        }
        const draft = state.drafts.find(
          (d) => d.project === key && d.number === number,
        );
        if (
          !draft ||
          draft.version !== draftVersion ||
          state.effects.some(
            (effect) =>
              effect.project === key &&
              effect.number === number &&
              (effect.state === "unknown" ||
                effect.draftVersion === draftVersion),
          )
        )
          conflict();
        if (state.effects.length >= 100)
          throw new HealingError(
            503,
            "ISSUE_EFFECT_FULL",
            "Issue 编辑记录已达容量上限。",
          );
        const effect = {
          project: key,
          number,
          draftVersion,
          requestId,
          bodyHash: createHash("sha256").update(draft.body).digest("hex"),
          baseHash: draft.baseHash,
          at: new Date(clock()).toISOString(),
          actor,
          state: "unknown",
        };
        state.effects.push(effect);
        return {
          changed: true,
          value: { created: true, effect, body: draft.body },
        };
      });
      return value;
    },
    async effect(project, requestId) {
      const state = await store.read();
      return (
        state.effects.find(
          (e) => e.project === scope(project) && e.requestId === requestId,
        ) ?? null
      );
    },
    async finishUnsent(project, requestId, result) {
      if (!["not-sent", "rejected"].includes(result)) invalid();
      const { value } = await store.transact((state) => {
        const effect = state.effects.find(
          (entry) =>
            entry.project === scope(project) && entry.requestId === requestId,
        );
        if (!effect || effect.state !== "unknown") conflict();
        effect.state = result;
        return { changed: true, value: effect };
      });
      return value;
    },
    async verified(project, requestId, issue) {
      const { value } = await store.transact((state) => {
        const effect = state.effects.find(
          (e) => e.project === scope(project) && e.requestId === requestId,
        );
        if (!effect) conflict();
        const changed = effect.state !== "verified";
        if (changed) {
          effect.state = "verified";
          effect.verifiedAt = new Date(clock()).toISOString();
          effect.issue = {
            number: issue.number,
            body: issue.body,
            state: issue.state,
            updatedAt: issue.updatedAt,
          };
          const draft = state.drafts.find(
            (d) =>
              d.project === effect.project &&
              d.number === effect.number &&
              d.version === effect.draftVersion &&
              createHash("sha256").update(d.body).digest("hex") ===
                effect.bodyHash,
          );
          if (draft) state.drafts.splice(state.drafts.indexOf(draft), 1);
        }
        return { changed, value: effect };
      });
      return value;
    },
    close: () => store.close(),
  };
}
