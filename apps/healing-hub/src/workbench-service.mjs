import { fail, MAX_EVENTS } from "./console-domain.mjs";
import { readTestingGovernance } from "./testing-governance-service.mjs";
import { syncLessonGit } from "./lesson-git.mjs";
import {
  appendWorkbenchRecord,
  assertWorkbenchHeadroom,
  listWorkbenchRecords,
  projectOf,
} from "./workbench-records.mjs";

export function createWorkbenchService({
  store,
  loadConfig,
  now,
  mutate,
  audit,
  maxBytes,
  dataDir,
}) {
  return {
    async testingGovernanceRead(params) {
      const { project } = await loadConfig();
      return readTestingGovernance((await store.read()).workbenchRecords, project, params);
    },
    async pendingRequirements(project, actor) {
      const latest = new Map();
      const {workbenchRecords} = await store.read();
      for (const record of workbenchRecords ?? []) {
        if (record.kind === "requirement-decision" && record.project === projectOf(project))
          latest.set(record.payload.issueNumber, record);
      }
      return [...latest.values()].filter(record => record.actor === actor && ["submit","resubmit"].includes(record.payload.decision))
        .sort((a,b) => b.at.localeCompare(a.at) || b.payload.issueNumber - a.payload.issueNumber);
    },
    async workbenchRecords(query, expectedProject) {
      const config = await loadConfig();
      if (expectedProject && projectOf(expectedProject) !== projectOf(config.project))
        fail(409, "GITHUB_SOURCE_CHANGED", "项目已变化，请重新读取当前需求。");
      return listWorkbenchRecords(
        (await store.read()).workbenchRecords,
        config.project,
        query,
        now().toISOString(),
      );
    },
    async saveWorkbenchRecord(body, actor, binding) {
      const saved = await mutate(
        actor,
        (state, config, identity, time) => {
          if (
            ["review", "requirement-decision"].includes(body.kind) &&
            (!binding ||
              binding.projectId !== config.project.id ||
              binding.repo !== config.project.repo ||
              binding.contractHash !== body.payload?.contractHash ||
              binding.baselineSha !== body.payload?.baselineSha ||
              binding.issueNumber !== body.payload?.issueNumber)
          )
            fail(
              409,
              "WORKBENCH_REVIEW_STALE",
              "需求正文或仓库基线已变化，请重新读取后评审。",
            );
          const at = time.toISOString();
          let result;
          try {
            result = appendWorkbenchRecord(
              state,
              config.project,
              body,
              identity.name,
              at,
            );
          } catch (error) {
            if (body.kind !== "lesson" || error.code !== "WORKBENCH_CONFLICT")
              throw error;
            result = { changed: true, value: { conflict: true } };
          }
          if (result.changed) {
            const { conflict, record } = result.value;
            const lesson = body.kind === "lesson";
            audit(
              state,
              conflict
                ? "lesson-conflict"
                : lesson
                  ? "lesson-record"
                  : "workbench-record",
              conflict
                ? `经验 ${body.key} 的预期版本 ${body.expectedVersion} 已过期，请重新核对。`
                : lesson
                  ? `经验 ${record.key} v${record.version} · ${record.payload.status}`
                  : "保存工作区记录：" + body.kind,
              identity,
              at,
              record?.payload.sourceTaskId,
              conflict ? "warning" : "info",
            );
            if (lesson)
              state.activity[0].projectScope = projectOf(config.project);
            // A manual import must not consume the remaining authoritative task capacity.
            const capacity = maxBytes ?? 32 * 1024 * 1024;
            assertWorkbenchHeadroom(state, capacity, lesson && state.activity.length > MAX_EVENTS * 0.85);
          }
          return result;
        },
        false,
      );
      if (saved.conflict)
        fail(
          409,
          "WORKBENCH_CONFLICT",
          "经验版本已变化，请读取历史后重提候选。",
        );
      if (
        saved.record.kind !== "lesson" ||
        saved.record.payload.status !== "approved"
      )
        return saved;
      // Only project durable approvals. Replaying an approval repairs an interrupted sync.
      const synced = await store.transact(async (state) => {
        try {
          const value = await syncLessonGit(
            dataDir,
            saved.record.project,
            state.workbenchRecords,
            saved.record,
          );
          return { changed: false, value };
        } catch {
          fail(
            503,
            "LESSON_GIT_SYNC_FAILED",
            "审批已保存，Git 台账同步失败。请检查本地仓库并重放审批。",
          );
        }
      });
      return { ...saved, gitCommit: synced.value };
    },
  };
}
