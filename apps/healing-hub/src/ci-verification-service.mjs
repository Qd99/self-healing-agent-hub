/**
 * Jenkins CI workspace/stage read, Jenkins failure build import, and
 * independent GitHub PR verification workflows for the Healing Hub.
 */
import { randomUUID } from "node:crypto";
import { jenkinsBuildResults } from "../../../packages/contract/src/console-p1.mjs";
import { expiredBuild, rejectUnverifiedSource } from "./jenkins-source.mjs";
import { createJenkinsTrigger } from "./jenkins-trigger.mjs";
import { parseJenkinsConsoleQuery, readJenkinsConsole } from "./jenkins-console.mjs";
import { createJenkinsWorkspaceRead } from "./jenkins-workspace-read.mjs";
import { verificationTarget } from "./github-verification.mjs";
import {
  checkRevision,
  commandFingerprint,
  copy,
  fail,
  invalid,
  object,
  taskFor,
  triggerFingerprint,
} from "./console-domain.mjs";

const importCommand = "jenkins.import.v1";
const unverifiedCommand = "jenkins.unverified-source.v1";

function replayKey(body, { project, integrations }) {
  const { sourceFingerprint, scmScope } = integrations.jenkins;
  return commandFingerprint(importCommand, {
    ...body,
    sourceFingerprint,
    scmScope,
    projectId: project.id,
    repo: project.repo,
    branch: project.defaultBranch,
  });
}

function observedImport(body, scope, { source, result }) {
  return {
    ...body,
    scope,
    eventId: source?.eventId,
    commitSha: source?.commitSha,
    result,
  };
}

function matchesReceipt(body, previous, state, config) {
  const { jenkins } = config.integrations;
  jenkins.validateImport(body);
  const { command, replayKey: storedKey, fingerprint, result } = previous;
  if (
    (command !== importCommand && command !== unverifiedCommand) ||
    (storedKey !== undefined && storedKey !== replayKey(body, config))
  )
    fail(
      409,
      "IDEMPOTENCY_CONFLICT",
      "此请求标识已用于其他操作或内容，请勿重复使用。",
    );
  if (command === unverifiedCommand) {
    if (!storedKey) return false;
    rejectUnverifiedSource();
  }
  // Keep verifying stored task bindings, including receipts predating replayKey.
  const matches = (read) =>
    commandFingerprint(
      importCommand,
      observedImport(body, jenkins.sourceFingerprint, read),
    ) === fingerprint;
  if (result.taskId) {
    const source = taskFor(state, result.taskId).task.payload.context.source;
    return matches({ source });
  }
  // Old ignored failures have no stored commit. If no result matches, read Jenkins.
  return (
    storedKey !== undefined ||
    jenkinsBuildResults.some((result) => matches({ result }))
  );
}

function registerDelivery(entry, time, duplicate) {
  const source = entry.task.payload.context.source;
  // Older tasks already account for the first delivery. Retries never own it.
  const event = (entry.triggerEvent ??= {
    fingerprint: triggerFingerprint(source),
    count: 1,
    firstSeenAt: source.observedAt,
    lastSeenAt: source.observedAt,
  });
  if (duplicate) {
    if (event.count === Number.MAX_SAFE_INTEGER)
      fail(503, "STORE_FULL", "事件计数已达到上限。");
    event.count++;
  }
  if (time.getTime() > Date.parse(event.lastSeenAt))
    event.lastSeenAt = time.toISOString();
  return copy(event);
}

export function createCiVerificationService({
  idempotent,
  replayRequest,
  clock,
  loadConfig,
  integrations,
  mutate,
  newTask,
  audit,
  fetchImpl = globalThis.fetch,
  env = process.env,
}) {
  const readJenkinsWorkspaceImpl = createJenkinsWorkspaceRead(clock, assertCurrentConnection);
  const jenkinsTrigger = createJenkinsTrigger({ fetchImpl, env, clock });

  function registerBuild(state, config, identity, time, buildNumber, read) {
    const source = read.source;
    const existing =
      source &&
      state.tasks.find(
        (item) =>
          !item.task.payload.context.retryOf &&
          item.task.payload.context.source?.eventId === source.eventId,
      );
    if (existing) {
      const original = existing.task.payload.context.source;
      if (
        ["repo", "branch", "commitSha", "sourceId"].some(
          (k) => original[k] !== source[k],
        )
      )
        fail(409, "SOURCE_CONFLICT", "同一构建事件的来源发生冲突。");
    }
    // A delayed Jenkins response must not undo recovery observed by another replica.
    const { sourceFingerprint, scmScope } = config.integrations.jenkins;
    const scope = commandFingerprint("jenkins.recovery.v1", {
      sourceFingerprint,
      scmScope,
    });
    const latest = state.jenkinsRecoveries?.[scope] ?? 0;
    const confirmed =
      read.result === "SUCCESS"
        ? buildNumber
        : (read.recoveredBy ?? read.priorStableBuild);
    if (confirmed > latest) (state.jenkinsRecoveries ??= {})[scope] = confirmed;
    const recoveredBy = state.jenkinsRecoveries?.[scope];
    const recovered =
      read.result === "SUCCESS" || (source && recoveredBy >= buildNumber);
    const expired =
      read.expiredAtRead || expiredBuild(read.completedAtMs, time.getTime());
    let ignoredReason;
    if (recovered || expired) {
      const reason =
        expired && !recovered
          ? "已超过 24 小时导入窗口"
          : recoveredBy > buildNumber
            ? `已由构建 #${recoveredBy} 恢复`
            : "已成功";
      ignoredReason = `Jenkins 构建 #${buildNumber} ${reason}，未新建任务。`;
      audit(
        state,
        "trigger-ignored",
        ignoredReason,
        identity,
        time.toISOString(),
        existing?.task.id,
        "info",
        recovered ? "jenkins.recovered.v1" : "jenkins.expired.v1",
      );
      if (!existing)
        return {
          changed: true,
          value: { outcome: "ignored", message: ignoredReason },
        };
    }
    if (read.outcome === "ignored")
      return {
        changed: false,
        value: {
          outcome: "ignored",
          message: "构建已完成且不是失败，无需导入。",
        },
      };
    if (existing) {
      return {
        changed: true,
        value: {
          taskId: existing.task.id,
          triggerEvent: registerDelivery(existing, time, true),
          outcome: "duplicate",
          message: ignoredReason ?? "此失败构建已导入。",
        },
      };
    }
    if (
      source.repo !== config.project.repo ||
      source.branch !== config.project.defaultBranch
    )
      fail(422, "SOURCE_MISMATCH", "Jenkins 来源与项目仓库或分支不一致。");
    const entry = newTask(
      state,
      config,
      {
        title: `Jenkins ${source.jobName} #${source.buildNumber} 失败`,
        type: "ci-failure",
        priority: "high",
        branch: source.branch,
      },
      identity,
      time.toISOString(),
      undefined,
      source,
    );
    if (entry.routingRule.processor.action !== "create-pr")
      fail(422, "INVALID_ROUTE", "Jenkins 修复来源需要明确的 create-pr 路由。");
    return {
      changed: true,
      value: {
        taskId: entry.task.id,
        triggerEvent: registerDelivery(entry, time, false),
        outcome: "created",
        message:
          entry.result?.error?.message ??
          "已导入固定失败提交，等待执行器诊断。",
      },
    };
  }

  async function jenkinsWorkspaceConnection() {
    const { project } = await loadConfig();
    const { jenkins } = await integrations();
    return jenkins.workspaceConnection(project);
  }

  // Recheck between discovery and use, and again before returning evidence.
  async function assertCurrentConnection(connection, { view, part }) {
    const current = await jenkinsWorkspaceConnection();
    if (
      current.scope !== connection.scope ||
      ((view === "summary" || view === "nodes") &&
        connection.capacityApproved &&
        !current.capacityApproved) ||
      (part === "parameters" && current.scmScope !== connection.scmScope)
    )
      fail(
        409,
        "JENKINS_SOURCE_CHANGED",
        "Jenkins 来源或读取授权已变更，请刷新工作区。",
      );
  }

  // One read budget per Hub process. Configuration is reloaded before joining.
  let stageRead;
  async function coalesceStageRead(key, read) {
    if (stageRead) {
      if (stageRead.key === key) return stageRead.promise;
      fail(
        503,
        "JENKINS_STAGES_BUSY",
        "正在读取另一来源的 Jenkins 阶段，请稍后刷新。",
      );
    }
    const promise = read();
    stageRead = { key, promise };
    try {
      return await promise;
    } finally {
      stageRead = undefined;
    }
  }

  return {
    registerBuild,
    async readJenkinsStages() {
      const { project } = await loadConfig();
      const integration = await integrations();
      return integration.jenkins.readLatestStages(project, coalesceStageRead);
    },

    async readJenkinsWorkspace(action, query) {
      const connection = await jenkinsWorkspaceConnection();
      const result = await readJenkinsWorkspaceImpl(connection, action, query);
      if (
        !connection.scope ||
        (result.view === "nodes" && !connection.capacityApproved)
      )
        return result;
      await assertCurrentConnection(connection, result);
      return result;
    },

    async importJenkinsBuild(body, actor) {
      object(body);
      if (
        Object.keys(body).some(
          (key) => !["sourceId", "buildNumber", "requestId", "jobName"].includes(key),
        )
      )
        invalid();
      if (body.jobName !== undefined && (typeof body.jobName !== "string" || !body.jobName.trim()))
        invalid();
      if (body.requestId !== undefined) {
        const receipt = await replayRequest(
          body,
          actor,
          (previous, state, config) =>
            matchesReceipt(body, previous, state, config),
        );
        if (receipt) return receipt;
      }
      const { jenkins } = await integrations();
      const { sourceFingerprint: scope, scmScope } = jenkins;
      function boundReplayKey(config) {
        const current = config.integrations.jenkins;
        if (
          scope !== current.sourceFingerprint ||
          scmScope !== current.scmScope
        )
          fail(
            409,
            "JENKINS_SOURCE_CHANGED",
            "Jenkins 来源已变更，请重新导入。",
          );
        current.validateImport(body);
        if (body.requestId !== undefined) return replayKey(body, config);
      }
      const connection = await jenkinsWorkspaceConnection();
      if (body.jobName && body.jobName !== connection.jobName) {
        const catalog = await readJenkinsWorkspaceImpl(
          connection,
          "jenkinsJobsRead",
          {},
        );
        if (!["ready", "partial"].includes(catalog.state))
          fail(
            catalog.state === "forbidden" ? 403 : 422,
            catalog.state === "forbidden" ? "FORBIDDEN" : "SOURCE_UNAVAILABLE",
            catalog.state === "forbidden"
              ? "无权读取 Jenkins 作业目录，不能导入该作业。"
              : "尚未取得 Jenkins 作业目录，不能导入该作业。",
          );
        if (!(catalog.items ?? []).some((item) => item.jobName === body.jobName))
          fail(400, "INVALID_REQUEST", "目标作业不在已验证的 Jenkins 目录中。");
      }
      let read;
      try {
        read = await jenkins.readBuild(body);
      } catch (error) {
        if (error.code !== "SCM_PROVENANCE_UNSUPPORTED") throw error;
        await mutate(
          actor,
          (state, config, identity, time) =>
            idempotent(
              state,
              unverifiedCommand,
              { ...body, repo: config.project.repo },
              identity,
              () => {
                audit(
                  state,
                  "repair-triage",
                  `Jenkins 构建 #${body.buildNumber} 的来源证据不足，未建单，请人工核对。`,
                  identity,
                  time.toISOString(),
                  undefined,
                  "warning",
                  unverifiedCommand,
                );
                return { changed: true, value: {} };
              },
              boundReplayKey(config),
            ),
          false,
        );
        throw error;
      }
      return mutate(actor, (state, config, identity) =>
        idempotent(
          state,
          importCommand,
          observedImport(body, scope, read),
          identity,
          () =>
            registerBuild(
              state,
              config,
              identity,
              clock(),
              body.buildNumber,
              read,
            ),
          boundReplayKey(config),
        ),
      );
    },

    parseJenkinsConsoleQuery,
    async readJenkinsConsole(query) {
      const connection = await jenkinsWorkspaceConnection();
      const catalog = query.job
        ? await readJenkinsWorkspaceImpl(connection, "jenkinsJobsRead", {})
        : null;
      return readJenkinsConsole({
        connection,
        catalog,
        query,
        fetchImpl,
        clock,
      });
    },

    async triggerJenkinsBuild(body, snapshot) {
      const { jenkins } = await integrations();
      const connection = await jenkinsWorkspaceConnection();
      const catalog = await readJenkinsWorkspaceImpl(connection, "jenkinsJobsRead", {});
      return jenkinsTrigger.trigger({
        body,
        snapshot,
        catalog,
        config: jenkins.triggerConfig(),
      });
    },

    async verifyResult(id, body, actor) {
      object(body);
      if (Object.keys(body).some((key) => key !== "expectedRevision"))
        invalid();
      const attemptId = randomUUID();
      let input, fingerprint;
      await mutate(
        actor,
        (state, config, identity, time) => {
          if (!config.integrations.snapshot.verification.configured)
            fail(422, "VERIFICATION_UNAVAILABLE", "独立核验未配置或不可用。");
          const entry = taskFor(state, id);
          checkRevision(body.expectedRevision, entry.revision);
          if (
            entry.proposal?.version !== 2 ||
            !entry.verificationPolicy ||
            !entry.result?.changes?.pr ||
            !entry.result?.changes?.commit
          )
            fail(
              422,
              "VERIFICATION_UNAVAILABLE",
              "任务尚无可独立核验的 v2 PR 回执。",
            );
          input = copy({
            task: entry.task,
            proposal: entry.proposal,
            diff: entry.diff,
            result: entry.result,
            policy: entry.verificationPolicy,
          });
          fingerprint = commandFingerprint(
            "verification",
            verificationTarget(input),
          );
          entry.revision += 1;
          entry.verificationAttempt = {
            id: attemptId,
            fingerprint,
            revision: entry.revision,
          };
          if (entry.verification)
            entry.verification = {
              ...entry.verification,
              status: "stale",
              message: "新的独立核验正在进行。",
            };
          audit(
            state,
            "verification-start",
            "已开始独立只读核验。",
            identity,
            time.toISOString(),
            id,
          );
          return { changed: true, value: {} };
        },
        false,
      );
      // Every remote read is outside the serialized persistent transaction.
      const integration = await integrations();
      let verification = await integration.verifier.verify(input);
      return mutate(actor, (state, config, identity, time) => {
        const entry = taskFor(state, id),
          attempt = entry.verificationAttempt;
        if (
          attempt?.id !== attemptId ||
          attempt.fingerprint !== fingerprint ||
          attempt.revision !== entry.revision ||
          commandFingerprint(
            "verification",
            verificationTarget({
              task: entry.task,
              proposal: entry.proposal,
              result: entry.result,
              policy: entry.verificationPolicy,
            }),
          ) !== fingerprint
        )
          return {
            changed: false,
            value: { message: "核验目标已更新，此次过期结果未保存。" },
          };
        if (!config.integrations.snapshot.verification.configured)
          verification = {
            ...verification,
            status: "error",
            message: "独立核验配置在查询期间已禁用。",
          };
        entry.verification = verification;
        delete entry.verificationAttempt;
        entry.revision += 1;
        audit(
          state,
          "verification",
          verification.message,
          identity,
          time.toISOString(),
          id,
        );
        return {
          changed: true,
          value: {
            verification: copy(verification),
            message: verification.message,
          },
        };
      });
    },
  };
}
