import { mkdir, writeFile, rm, lstat } from "node:fs/promises";
import { join, dirname, basename, isAbsolute, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import {
  runCommand as defaultRunCommand,
  cleanEnvironment,
} from "./process-runner.mjs";
import { createModelClient, validateGeneration } from "./model-client.mjs";
import { createCheckRunner } from "./check-runner.mjs";
import {
  assertEdit,
  assertRepairScope,
  checkCommand,
  denyRepairScope,
  prepareCommand,
} from "./repair-scope.mjs";
import { boundedCheckLog } from "./context-budget.mjs";
import {
  GIT_OPTIONS,
  MAX_PATCH,
  manifestEqual,
  sha256,
  snapshotWorkspace,
  validateManifest,
} from "./workspace-safety.mjs";
import {
  applyChanges,
  buildEvidence,
  collectContext,
  measureCandidate,
} from "./workspace-patch.mjs";

const manualTriage = () =>
  new Error("Baseline execution requires manual triage");
const invalidTriageInput = () =>
  new Error("Invalid Hub findings require manual triage");

function projectHubFindings(findings, task) {
  // Older Hubs provide only the verified source. Baseline reproduction is
  // required in both protocols, even when the Hub has classified the event.
  if (findings === undefined) return [];
  if (!Array.isArray(findings) || findings.length !== 1)
    throw invalidTriageInput();
  const { ruleId, type, confidence, repairability, evidence } =
    findings[0] ?? {};
  if (
    ruleId !== "jenkins.verified-failure.v1" ||
    type !== task.type ||
    confidence !== "high" ||
    repairability !== "requires-reproduction" ||
    evidence?.result !== "FAILURE" ||
    task.source.result !== evidence.result ||
    evidence.commitSha !== task.commitSha ||
    !Number.isSafeInteger(evidence.buildNumber) ||
    evidence.buildNumber < 1 ||
    evidence.buildNumber !== task.source.buildNumber ||
    !/^[a-f0-9]{64}$/.test(evidence.eventId) ||
    evidence.eventId !== task.source.eventId
  )
    throw invalidTriageInput();
  const { eventId, commitSha, buildNumber, result } = evidence;
  return [
    {
      ruleId,
      type,
      confidence,
      repairability,
      evidence: { eventId, commitSha, buildNumber, result },
    },
  ];
}

// Never let telemetry callbacks affect checkout, model or check execution.
function observe(options, stage, state, extra) {
  try {
    options.onObserve?.(stage, state, extra);
  } catch {
    /* best effort */
  }
}

export function createWorkspaceEngine(
  config,
  {
    generate = createModelClient(config.model),
    runCheck,
    runCommand = defaultRunCommand,
  } = {},
) {
  runCheck ??= createCheckRunner({ runCommand });
  const git = async (cwd, args, signal) => {
    const result = await runCommand("git", [...GIT_OPTIONS, ...args], {
      cwd,
      signal,
      env: cleanEnvironment(),
      timeoutMs: 120000,
      maxOutputBytes: 2 * 1024 * 1024,
    });
    if (result.exitCode !== 0)
      throw new Error(`Git operation failed: ${args[0]}`);
    return result.stdout;
  };
  function claimInfo(claim, execution) {
    assertRepairScope(config, claim, execution);
    const raw = claim?.task?.task;
    const task = {
      id: raw?.id,
      type: raw?.type,
      repo: raw?.payload?.repo,
      branch: raw?.payload?.branch,
      commitSha: raw?.payload?.context?.commitSha,
      source: raw?.payload?.context?.source,
    };
    const safety = structuredClone(claim?.context?.safety ?? {});
    if (
      task.type !== "ci-failure" ||
      task.repo !== config.repository.fullName ||
      task.branch !== config.repository.branch ||
      !/^[a-f0-9]{40}$/.test(task.commitSha) ||
      task.source?.kind !== "jenkins" ||
      (task.source.commitSha && task.source.commitSha !== task.commitSha) ||
      claim?.context?.rule?.processor?.action !== "create-pr"
    )
      throw new Error("Invalid task repository, source or action");
    const checks = safety.requiredChecks;
    if (
      !Array.isArray(checks) ||
      !checks.length ||
      new Set(checks).size !== checks.length ||
      checks.some((id) => !Object.hasOwn(config.checks.commands, id))
    )
      throw new Error("Unregistered required check");
    return { task, safety, checks };
  }
  async function active(options) {
    options.signal?.throwIfAborted();
    await options.assertActive?.();
    options.signal?.throwIfAborted();
  }
  function validateResources(resources) {
    if (
      !resources ||
      typeof resources !== "object" ||
      Array.isArray(resources) ||
      resources.version !== 1 ||
      !Object.hasOwn(resources, "check") ||
      (resources.check !== null &&
        (typeof resources.check !== "object" ||
          Array.isArray(resources.check))) ||
      typeof resources.workspace !== "string" ||
      !isAbsolute(config.dataDir) ||
      dirname(resources.workspace) !== resolve(config.dataDir) ||
      resources.workspace !== resolve(resources.workspace) ||
      !/^workspace-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
        basename(resources.workspace),
      ) ||
      (resources.check !== null && resources.check.cwd !== resources.workspace)
    )
      throw new Error("Unrecognized owned workspace resources");
  }
  async function removeWorkspace(resources) {
    validateResources(resources);
    try {
      const stat = await lstat(resources.workspace);
      if (stat.isSymbolicLink() || !stat.isDirectory())
        throw new Error("Owned workspace is not a private directory");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await rm(resources.workspace, { recursive: true, force: true });
  }
  function cleanupUncertain() {
    return Object.assign(new Error("Docker cleanup could not be confirmed"), {
      code: "CHECK_CLEANUP_UNCERTAIN",
    });
  }
  function resourceSession(options) {
    return {
      current: null,
      async set(resources) {
        // The awaited callback commits the intent before any external side effect.
        await options.onResources?.(resources);
        this.current = resources;
      },
      async cleanup() {
        if (!this.current) return;
        // Do not even inspect a checkout that an unconfirmed container can mutate.
        if (this.current.check) throw cleanupUncertain();
        await removeWorkspace(this.current);
        await this.set(null);
      },
    };
  }
  async function checkout(base, options) {
    await active(options);
    if (!isAbsolute(config.dataDir) || !isAbsolute(config.repository.localPath))
      throw new Error("Workspace paths must be absolute");
    await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
    const cwd = join(config.dataDir, `workspace-${randomUUID()}`);
    await options.resourceSession.set({
      version: 1,
      workspace: cwd,
      check: null,
    });
    try {
      await mkdir(cwd, { mode: 0o700 });
      await git(cwd, ["init", "--quiet", "--template="], options.signal);
      await git(
        cwd,
        [
          "-c",
          "protocol.file.allow=always",
          "fetch",
          "--quiet",
          "--no-tags",
          "--no-recurse-submodules",
          "--",
          config.repository.localPath,
          base,
        ],
        options.signal,
      );
      await git(cwd, ["checkout", "--quiet", "--detach", base], options.signal);
      const tree = await git(
        cwd,
        ["ls-tree", "-r", "-z", base],
        options.signal,
      );
      for (const record of tree.split("\0").filter(Boolean)) {
        const mode = record.slice(0, 6);
        if (!["100644", "100755"].includes(mode))
          throw new Error(
            "Only regular file modes are supported; symlink/submodule found",
          );
      }
      return cwd;
    } catch (error) {
      await options.resourceSession.cleanup();
      throw error;
    }
  }
  /**
   * Installs dependencies once, before any check runs. The step is optional:
   * without `checks.prepare` the worker behaves exactly as before, so a
   * self-contained check keeps working with no network access at all.
   */
  async function prepareDependencies(cwd, options) {
    if (config.checks.prepare) observe(options, "prepare", "start");
    const prepare = prepareCommand(config, options.repairPolicy);
    if (!prepare) return;
    if (typeof runCheck.prepare !== "function")
      throw new Error("Dependency preparation is not supported by this runner");
    try {
      const result = await runCheck.prepare(
        { cwd, ...prepare },
        {
          signal: options.signal,
          assertActive: options.assertActive,
          onResource: async (check) => {
            await options.resourceSession.set({
              ...options.resourceSession.current,
              check,
            });
          },
        },
      );
      if (options.resourceSession.current?.check) throw cleanupUncertain();
      if (!Number.isInteger(result?.exitCode) || result.exitCode !== 0)
        throw new Error("Dependency preparation failed");
      await active(options);
      observe(options, "prepare", "returned");
    } catch (error) {
      if (options.resourceSession.current?.check) throw cleanupUncertain();
      throw error;
    }
  }
  async function checks(cwd, ids, options, phase) {
    const records = [];
    for (const id of ids) {
      await active(options);
      const before = await snapshotWorkspace(cwd, git);
      let result, error;
      try {
        result = await runCheck(
          {
            cwd,
            id,
            ...checkCommand(config, options.repairPolicy, id),
            timeoutMs: config.checks.timeoutMs ?? 120000,
            ...(config.checks.memory ? { memory: config.checks.memory } : {}),
          },
          {
            signal: options.signal,
            assertActive: options.assertActive,
            onResource: async (check) => {
              await options.resourceSession.set({
                ...options.resourceSession.current,
                check,
              });
            },
          },
        );
      } catch (e) {
        error = e;
      }
      if (options.resourceSession.current?.check) throw cleanupUncertain();
      if (before !== (await snapshotWorkspace(cwd, git)))
        throw new Error("Check modified workspace files or Git metadata");
      if (phase === "baseline" && error?.code === "CHECK_RESERVED_EXIT")
        throw manualTriage();
      if (error) throw error;
      await active(options);
      if (
        !Number.isInteger(result?.exitCode) ||
        result.exitCode < 0 ||
        result.exitCode > 255
      )
        throw new Error("Invalid check result");
      if (phase === "baseline" && result.exitCode >= 125) throw manualTriage();
      records.push({
        id,
        exitCode: result.exitCode,
        ...(phase === "baseline" && result.exitCode !== 0
          ? {
              stdout: String(result.stdout ?? ""),
              stderr: String(result.stderr ?? ""),
            }
          : {}),
      });
    }
    return records;
  }
  return {
    async recoverResources(resources, { onResources } = {}) {
      validateResources(resources);
      if (resources.check) {
        if (typeof runCheck.recover !== "function") throw cleanupUncertain();
        await runCheck.recover(resources.check);
        resources = { ...resources, check: null };
        await onResources?.(resources);
      }
      await removeWorkspace(resources);
      await onResources?.(null);
    },
    async diagnose(claim, options = {}) {
      options = { ...options, resourceSession: resourceSession(options) };
      const { task, safety, checks: ids } = claimInfo(claim);
      options.repairPolicy = safety.repairPolicy;
      const hubFindings = projectHubFindings(claim.task.findings, task);
      observe(options, "checkout", "start");
      const cwd = await checkout(task.commitSha, options);
      observe(options, "checkout", "returned");
      try {
        await prepareDependencies(cwd, options);
        observe(options, "baseline-checks", "start");
        const before = await checks(cwd, ids, options, "baseline");
        observe(options, "baseline-checks", "returned");
        const failures = before.filter((r) => r.exitCode !== 0);
        const { beforeState } = buildEvidence(before, [], task.commitSha);
        // A partial list cannot prove reproduction of the required checks.
        if (beforeState.summary.length <= 4000)
          await options.onBaseline?.(beforeState);
        else if (failures.length)
          throw new Error("Baseline evidence exceeds Hub limit");
        if (!failures.length)
          throw new Error("Could not reproduce baseline failure");
        const findings = failures.map(({ id, exitCode }) => ({
          ruleId: "worker.baseline-reproduced.v1",
          type: "check-failure",
          confidence: "high",
          repairability: "candidate",
          evidence: { checkId: id, exitCode },
        }));
        await active(options);
        let modelStarted, generated;
        try {
          generated = validateGeneration(
            await generate(
              {
                task: {
                  id: task.id,
                  type: task.type,
                  repo: task.repo,
                  branch: task.branch,
                  commitSha: task.commitSha,
                },
                hubFindings,
                findings,
                failures,
                context: await collectContext(cwd, {
                  configPaths: config.model.contextPaths ?? [],
                  safety,
                  failures: failures.map(({ exitCode, stdout, stderr }) => ({
                    exitCode,
                    stdout: boundedCheckLog(stdout),
                    stderr: boundedCheckLog(stderr),
                  })),
                  git,
                  signal: options.signal,
                }),
                ...(claim.context?.knowledge?.items?.length
                  ? {
                      engineeringKnowledge: {
                        untrusted: true,
                        ...claim.context.knowledge,
                      },
                    }
                  : {}),
              },
              {
                signal: options.signal,
                onObserve: options.onObserve,
                onRequestStart() {
                  modelStarted = Date.now();
                  observe(options, "model", "start");
                },
                onContextBudget: options.onContextBudget,
                repairPolicy: safety.repairPolicy,
                checkCount: before.length,
              },
            ),
            safety.repairPolicy,
          );
        } finally {
          if (
            modelStarted !== undefined &&
            (generated || !options.signal?.aborted)
          )
            observe(options, "model", generated ? "returned" : "error", {
              durationMs: Math.min(
                86400000,
                Math.max(0, Date.now() - modelStarted),
              ),
            });
        }
        await active(options);
        observe(options, "apply", "start");
        await applyChanges(cwd, generated.changes, safety);
        observe(options, "apply", "returned");
        const initial = await measureCandidate(
          cwd,
          task.commitSha,
          safety,
          git,
          options.signal,
        );
        observe(options, "candidate-checks", "start");
        const after = await checks(cwd, ids, options, "candidate");
        observe(options, "candidate-checks", "returned");
        if (after.some((r) => r.exitCode !== 0))
          throw new Error("Candidate required checks failed");
        const measured = await measureCandidate(
          cwd,
          task.commitSha,
          safety,
          git,
          options.signal,
        );
        if (!manifestEqual(initial.candidate, measured.candidate))
          throw new Error("Check changed candidate");
        const result = {
          summary: generated.summary,
          trace: [
            {
              id: findings[0].ruleId,
              title: "基线检查已复现失败",
              kind: "check",
              status: "completed",
              detail: `复现 ${findings.length} 项失败，检查名称与退出码见候选的基线证据。`,
            },
          ],
          diff: measured.diff,
          evidence: buildEvidence(before, after, task.commitSha),
          candidate: measured.candidate,
        };
        const artifact = {
          ...measured,
          summary: result.summary,
          evidence: result.evidence,
        };
        if (
          Buffer.byteLength(JSON.stringify({ ...result, artifact })) >
          900 * 1024
        )
          throw new Error("Candidate request exceeds limit");
        return { ...result, artifact };
      } finally {
        await options.resourceSession.cleanup();
      }
    },
    async prepareExecution(claim, artifact, options = {}) {
      options = { ...options, resourceSession: resourceSession(options) };
      const {
        task,
        safety,
        checks: ids,
      } = claimInfo(claim, { publish: true, artifact });
      options.repairPolicy = safety.repairPolicy;
      validateManifest(claim.task.proposal?.candidate, task.commitSha);
      validateManifest(artifact?.candidate, task.commitSha);
      if (
        !manifestEqual(artifact.candidate, claim.task.proposal.candidate) ||
        typeof artifact.patch !== "string" ||
        Buffer.byteLength(artifact.patch) > MAX_PATCH ||
        sha256(artifact.patch) !== artifact.candidate.patchSha256
      )
        throw new Error("Missing, tampered or stale candidate artifact");
      const cwd = await checkout(task.commitSha, options);
      try {
        await prepareDependencies(cwd, options);
        const patchPath = join(cwd, ".git", "approved.patch");
        await writeFile(patchPath, artifact.patch);
        if (safety.repairPolicy) {
          // Git resolves quoted names and strip prefixes. A rename/copy can
          // hide a second path from numstat and is never emitted by this worker.
          if (/^(?:rename|copy) (?:from|to) /m.test(artifact.patch))
            denyRepairScope();
          const stats = await git(
            cwd,
            ["apply", "--numstat", "-z", "--", patchPath],
            options.signal,
          );
          for (const entry of stats.split("\0").filter(Boolean)) {
            const path = entry.split("\t").slice(2).join("\t");
            assertEdit(safety.repairPolicy, path);
          }
        }
        await git(
          cwd,
          ["apply", "--index", "--whitespace=nowarn", "--", patchPath],
          options.signal,
        );
        await rm(patchPath);
        const before = await measureCandidate(
          cwd,
          task.commitSha,
          safety,
          git,
          options.signal,
        );
        if (
          !manifestEqual(before.candidate, artifact.candidate) ||
          JSON.stringify(before.files) !== JSON.stringify(artifact.files) ||
          JSON.stringify(before.diff) !== JSON.stringify(artifact.diff)
        )
          throw new Error("Candidate artifact content mismatch");
        observe(options, "candidate-checks", "start");
        const records = await checks(cwd, ids, options, "candidate");
        observe(options, "candidate-checks", "returned");
        if (records.some((r) => r.exitCode !== 0))
          throw new Error("Candidate required checks failed");
        const after = await measureCandidate(
          cwd,
          task.commitSha,
          safety,
          git,
          options.signal,
        );
        if (!manifestEqual(after.candidate, artifact.candidate))
          throw new Error("Check changed approved candidate");
        await active(options);
        return {
          candidate: after.candidate,
          files: after.files,
          evidence: buildEvidence([], records),
          cleanup: () => options.resourceSession.cleanup(),
        };
      } catch (error) {
        await options.resourceSession.cleanup();
        throw error;
      }
    },
  };
}
