import { API_PREFIX, existingOperations, operations } from "../../../packages/contract/src/console-p1.mjs";
import { createDeliveryEnvironmentRead } from "./delivery-environment.mjs";
import { createAdvancedMetrics } from "./advanced-metrics.mjs";
import { createAdvancedRoutes } from "./advanced-routes.mjs";
import { createWorkbenchConnectors } from "./workbench-connectors.mjs";
import { parseRequirementRejection } from "./workbench-records.mjs";
import { createIssueDraftStore } from "./issue-draft-store.mjs";
import { createSuperagentService } from "./superagent-service.mjs";
import { aggregateAiMetrics, createPhase3Ops } from "./phase3-ops.mjs";
import { createPhase4Ops } from "./phase4-ops.mjs";
import { createIssuePublisher } from "./issue-publisher.mjs";
import { createAutoloopConnector } from "./autoloop-connector.mjs";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { lstat, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ConsoleError } from "./console-config.mjs";
import { createConsoleAuth } from "./console-auth.mjs";
import { createHealingService } from "./console-service.mjs";
import { checkGrafanaConnection } from "./grafana-connection.mjs";
import { readSecret, readSecretFile } from "./secrets.mjs";
import { parseJenkinsWorkspaceQuery } from "./jenkins-workspace-read.mjs";
import { parseJenkinsConsoleQuery } from "./jenkins-console.mjs";
import {
  canonicalPath,
  fail,
  json,
  pathname,
  readBody,
  requireMethod,
  staticFile,
  withinDirectory,
} from "./http-transport.mjs";

const jenkinsWorkspaceOperations = new Map(
  ["jenkinsJobsRead", "jenkinsBuildsRead", "jenkinsBuildDetailRead", "jenkinsRuntimeRead"]
    .map((action) => [existingOperations[action].route, action]),
);
const defaultRoot = fileURLToPath(new URL("../../../", import.meta.url));

// The release controller installs this file alongside the runtime before start.
// Development and isolated previews have no release manifest.
function consoleRevision(root) {
  try {
    const tree = JSON.parse(readFileSync(join(root, ".release-manifest.json"), "utf8"))?.tree;
    return typeof tree === "string" && /^[0-9a-f]{40}$/.test(tree) ? tree.slice(0, 16) : null;
  } catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) return null;
    throw error;
  }
}

// Old nodes have no project identity. Only an explicit operator binding may adopt them.
async function collaborationRoot(root, identity, scope, binding) {
  const legacy = join(root, "superagent");
  const scoped = join(root, "projects", scope);
  const directory = await lstat(legacy).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (!directory) return scoped;
  if (!directory.isDirectory()) throw new ConsoleError(409, "LEGACY_SCOPE_INVALID", "旧节点目录无效。");
  const marker = join(legacy, "owner.sha256");
  if (binding === identity) {
    await writeFile(marker, scope, { flag: "wx", mode: 0o600 }).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
  }
  const owner = await readFile(marker, "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error;
    throw new ConsoleError(409, "LEGACY_SCOPE_REQUIRED", "请管理员确认旧节点所属项目与管理员后再使用协作。");
  });
  if (!/^[a-f0-9]{64}$/.test(owner))
    throw new ConsoleError(409, "LEGACY_SCOPE_INVALID", "请核对旧节点的项目归属。");
  return owner === scope ? root : scoped;
}

/** Same-origin management service. Execution is performed only by authenticated Agents. */
export function createConsoleServer({
  rootDir = defaultRoot,
  publicDir = join(rootDir, "apps/console/public"),
  dataDir = join(rootDir, ".healing"),
  consoleToken = "",
  workerToken = "",
  actor = "管理员",
  secureCookies = false,
  grafanaAllowedOrigins = [],
  grafanaToken = "",
  grafanaFetch = globalThis.fetch,
  clock = Date.now,
  leaseMs,
  integrationsConfig,
  integrationsFetch = globalThis.fetch,
  integrationsEnv = process.env,
  autoloopReport,
} = {}) {
  const assetRoot = resolve(publicDir);
  const revision = consoleRevision(rootDir);
  const storageRoot = resolve(dataDir);
  if (withinDirectory(assetRoot, storageRoot))
    throw new Error("The persistent data directory must be outside publicDir.");
  const signingKey = readSecretFile(integrationsEnv, "HUB_GRAFANA_WEBHOOK_SECRET");
  const service = createHealingService({
    grafanaWebhookSecret: [consoleToken, workerToken, grafanaToken].includes(signingKey) ? "" : signingKey,
    rootDir: resolve(rootDir),
    dataDir: storageRoot,
    clock,
    integrationsConfig,
    integrationsFetch,
    integrationsEnv,
    autoloopReport,
    ...(leaseMs === undefined ? {} : { leaseMs }),
  });
  const auth = createConsoleAuth({
    consoleToken,
    workerToken,
    actor,
    secureCookies,
    clock,
  });
  const workbench=createWorkbenchConnectors({env:integrationsEnv,fetchImpl:integrationsFetch,grafanaFetch,grafanaAllowedOrigins,grafanaToken,clock});
  const readDeliveryEnvironment = createDeliveryEnvironmentRead({
    env: integrationsEnv, fetchImpl: integrationsFetch, clock, currentProject: service.advancedProject,
  });
  const issueDrafts = createIssueDraftStore({
    dataDir: storageRoot,
    clock,
    sharedState: integrationsEnv.HEALING_SHARED_STATE === "1",
  });
  const issuePublisher=createIssuePublisher({env:integrationsEnv,fetchImpl:integrationsFetch,drafts:issueDrafts,workbench,consoleToken});
  const phase3 = createPhase3Ops({ dataDir: storageRoot, clock });
  const phase4 = createPhase4Ops({ dataDir: storageRoot, clock });
  const collaboration = new Map();
  const streams = new Set();
  const masterKey = readSecret(integrationsEnv, "SUPERAGENT_MASTER_KEY");
  let currentScope;
  async function forProject(expectedProject) {
    // The console has one configured administrator. Pairing, runs and SSE share that project scope.
    const { id, repo, defaultBranch } = await service.advancedProject();
    if (expectedProject && (expectedProject.id !== id || expectedProject.repo !== repo ||
        expectedProject.defaultBranch !== defaultBranch))
      throw new ConsoleError(409, "GITHUB_SOURCE_CHANGED", "项目或主干已变化，请刷新需求。");
    const identity = JSON.stringify([id, repo, consoleToken ? actor : "本机管理员"]);
    const scope = createHash("sha256").update(identity).digest("hex");
    const dataDir = await collaborationRoot(storageRoot, identity, scope,
      integrationsEnv.HEALING_LEGACY_SUPERAGENT_SCOPE);
    if (scope !== currentScope) {
      for (const stream of streams) stream.end();
      currentScope = scope;
    }
    if (!collaboration.has(scope)) {
      collaboration.set(scope, createSuperagentService({
        dataDir,
        clock,
        sharedState: integrationsEnv.HEALING_SHARED_STATE === "1",
        masterKey,
      }));
    }
    return collaboration.get(scope);
  }
  function closeCollaboration() {
    return Promise.all([...collaboration.values()].map((client) => client.close()));
  }
  async function collectUsage() {
    try {
      const superagent = await forProject();
      const listed = await superagent.listAgents();
      const usageById = {};
      let costTotal = 0;
      for (const agent of listed.agents ?? []) {
        try {
          const usage = await superagent.agentUsage(agent.id);
          usageById[agent.id] = usage.usage ?? usage;
          costTotal += Number(usageById[agent.id]?.costTotal) || 0;
        } catch {
          usageById[agent.id] = { costTotal: 0, runCount: 0 };
        }
      }
      return { agents: listed.agents ?? [], usageById, costTotal, available: true };
    } catch {
      return { agents: [], usageById: {}, costTotal: 0, available: false };
    }
  }
  async function collectAlertSources(snapshot) {
    const sources = [];
    const items = [];
    const namespace = snapshot.monitoring?.namespaces?.[0];
    if (namespace) {
      try {
        const findings = await service.monitoringFindings.list(
          new URLSearchParams({ namespace, page: "1" }),
        );
        sources.push({ id: "findings", state: "ready", namespace });
        for (const row of findings.items ?? []) {
          items.push({
            id: row.id || row.fingerprint,
            title: row.title || row.summary || row.name || "监控 Finding",
            source: "findings",
            severity: row.severity || row.level || "unknown",
            status: row.status || "firing",
            at: row.at || row.updatedAt || row.startsAt || null,
            summary: row.summary || row.message || "",
          });
        }
      } catch (error) {
        sources.push({
          id: "findings",
          state: error.status === 422 ? "unconfigured" : "error",
          message: error.message,
        });
      }
    } else {
      sources.push({ id: "findings", state: "unconfigured", message: "监控命名空间未配置。" });
    }
    try {
      const alerts = await workbench.read("alerts", snapshot, new URLSearchParams());
      sources.push({ id: "workbench-alerts", state: "ready" });
      for (const row of alerts.items ?? alerts.alerts ?? []) {
        items.push({
          id: row.id || row.fingerprint || row.name,
          title: row.title || row.name || "告警",
          source: "alerts",
          severity: row.severity || "unknown",
          status: row.status || row.state || "firing",
          at: row.at || row.updatedAt || null,
          summary: row.summary || row.message || "",
        });
      }
    } catch (error) {
      sources.push({
        id: "workbench-alerts",
        state: error.status === 422 || error.code === "WORKBENCH_UNCONFIGURED" ? "unconfigured" : "error",
        message: error.message,
      });
    }
    const persisted = await phase3.listAlertState();
    const merged = items.map((item) => ({
      ...item,
      ...(persisted.overlays[item.id] ?? {}),
      id: item.id,
      title: item.title,
    }));
    const connected = sources.some((source) => source.state === "ready");
    return {
      configured: connected,
      sources,
      items: merged,
      silences: persisted.silences,
      rules: persisted.rules,
      routes: persisted.routes,
      configRevision: persisted.configRevision,
      connection: connected
        ? merged.length
          ? "已接入告警源"
          : "已接入但当前窗口 0 数据（零基线）"
        : "未接入数据源（含配置入口）",
    };
  }
  async function handlePhase3(route, request, response, identity) {
    const write = async () => {
      auth.assertWrite(request, identity);
      const snapshot = await service.snapshot();
      if (snapshot.storage?.status === "read-only")
        throw new ConsoleError(503, "STORE_READ_ONLY", "主存储只读，暂停新的写入。");
      return snapshot;
    };
    if (route === "/trust-ladder") {
      if (request.method === "PUT") {
        await write();
        json(response, 200, await phase3.saveTrustLadder(await readBody(request)));
      } else {
        requireMethod(request, "GET");
        request.resume();
        json(response, 200, await phase3.readTrustLadder());
      }
      return true;
    }
    if (route === "/budget/policy") {
      if (request.method === "PUT") {
        await write();
        json(response, 200, await phase3.saveBudgetPolicy(await readBody(request)));
      } else {
        requireMethod(request, "GET");
        request.resume();
        const usage = await collectUsage();
        json(response, 200, await phase3.readBudgetPolicy(usage.available ? { costTotal: usage.costTotal } : null));
      }
      return true;
    }
    if (route === "/engine/simulate") {
      requireMethod(request, "POST");
      auth.assertWrite(request, identity);
      const snapshot = await service.snapshot();
      json(response, 200, phase3.simulate(snapshot.rules, await readBody(request)));
      return true;
    }
    if (route === "/engine/breakers") {
      requireMethod(request, "GET");
      request.resume();
      const usage = await collectUsage();
      json(response, 200, await phase3.listBreakers(usage.available ? { costTotal: usage.costTotal } : null));
      return true;
    }
    const breakerReset = /^\/engine\/breakers\/([A-Za-z0-9._:-]{1,80})\/reset$/.exec(route);
    if (breakerReset) {
      requireMethod(request, "POST");
      await write();
      await readBody(request);
      json(response, 200, await phase3.resetBreaker(breakerReset[1]));
      return true;
    }
    if (route === "/metrics/ai") {
      requireMethod(request, "GET");
      request.resume();
      const usage = await collectUsage();
      json(response, 200, aggregateAiMetrics(usage.agents, usage.usageById));
      return true;
    }
    if (route === "/alerts/instances") {
      requireMethod(request, "GET");
      request.resume();
      json(response, 200, await collectAlertSources(await service.snapshot()));
      return true;
    }
    const alertAction = /^\/alerts\/instances\/([^/]+)\/(ack|resolve|escalate)$/.exec(route);
    if (alertAction) {
      requireMethod(request, "POST");
      await write();
      await readBody(request);
      json(response, 200, await phase3.mutateAlert(decodeURIComponent(alertAction[1]), alertAction[2], identity.actor));
      return true;
    }
    if (route === "/alerts/silences") {
      if (request.method === "POST") {
        await write();
        json(response, 201, await phase3.createSilence(await readBody(request), identity.actor));
      } else {
        requireMethod(request, "GET");
        request.resume();
        const state = await phase3.listAlertState();
        json(response, 200, { items: state.silences, configRevision: state.configRevision });
      }
      return true;
    }
    const silenceDelete = /^\/alerts\/silences\/([A-Za-z0-9._:-]{1,80})$/.exec(route);
    if (silenceDelete) {
      requireMethod(request, "DELETE");
      await write();
      request.resume();
      json(response, 200, await phase3.deleteSilence(silenceDelete[1]));
      return true;
    }
    if (route === "/alerts/rules") {
      if (request.method === "PUT") {
        await write();
        json(response, 200, await phase3.saveAlertRules(await readBody(request)));
      } else {
        requireMethod(request, "GET");
        request.resume();
        const state = await phase3.listAlertState();
        json(response, 200, { items: state.rules, configRevision: state.configRevision });
      }
      return true;
    }
    if (route === "/alerts/notifications/routes") {
      if (request.method === "PUT") {
        await write();
        json(response, 200, await phase3.saveAlertRoutes(await readBody(request)));
      } else {
        requireMethod(request, "GET");
        request.resume();
        const state = await phase3.listAlertState();
        json(response, 200, { items: state.routes, configRevision: state.configRevision });
      }
      return true;
    }
    const spans = /^\/advanced\/trace\/([a-f0-9]{16,32})\/spans$/.exec(route);
    if (spans) {
      requireMethod(request, "GET");
      request.resume();
      if (!service.advanced.enabled) {
        json(response, 200, { traceId: spans[1], items: [], source: "none", configured: false });
        return true;
      }
      const project = await service.advancedProject();
      const trace = await service.advanced.trace(project, { workflow: "", after: 0, until: Number.MAX_SAFE_INTEGER });
      const items = (trace.items ?? []).filter((row) => row.traceId === spans[1]);
      json(response, 200, {
        traceId: spans[1],
        items: items.map((row) => ({
          traceId: row.traceId,
          spanId: row.spanId,
          parentSpanId: row.parentSpanId ?? null,
          name: row.stage || row.agent || row.spanId,
          kind: row.source === "otlp" ? "http" : "tool",
          startMs: row.startMs ?? null,
          endMs: row.endMs ?? null,
          status: row.status ?? row.state ?? null,
        })),
        source: items.length ? "otlp" : "none",
        configured: true,
      });
      return true;
    }
    return false;
  }
  async function handlePhase4(route, request, response, identity) {
    const write = async () => {
      auth.assertWrite(request, identity);
      const snapshot = await service.snapshot();
      if (snapshot.storage?.status === "read-only")
        throw new ConsoleError(503, "STORE_READ_ONLY", "主存储只读，暂停新的写入。");
      return snapshot;
    };
    if (route === "/evals" || route === "/evals/datasets") {
      requireMethod(request, "GET");
      request.resume();
      json(response, 200, await phase4.readEvals());
      return true;
    }
    if (route === "/evals/runs") {
      requireMethod(request, "POST");
      await write();
      json(response, 201, await phase4.createEvalRun(await readBody(request), identity.actor));
      return true;
    }
    if (route === "/deploy/environments") {
      requireMethod(request, "GET");
      request.resume();
      json(response, 200, await phase4.readDeploy({ configured: false, note: "Argo CD 观测走既有 /workbench/delivery-environment。" }));
      return true;
    }
    if (route === "/deploy/releases" || route === "/deploy/freeze" || route === "/deploy/rollback") {
      requireMethod(request, "POST");
      await write();
      const body = await readBody(request);
      const action = body.action || (route.endsWith("releases") ? "release" : route.endsWith("freeze") ? "freeze" : "rollback");
      json(response, 200, await phase4.mutateDeploy(action, body, identity.actor));
      return true;
    }
    if (route === "/knowledge/docs") {
      if (request.method === "POST") {
        await write();
        json(response, 201, await phase4.saveKnowledge(await readBody(request), identity.actor));
      } else {
        requireMethod(request, "GET");
        request.resume();
        const params = new URL(request.url, "http://localhost").searchParams;
        json(response, 200, await phase4.listKnowledge({ query: params.get("q") || "", page: Number(params.get("page") || 1) }));
      }
      return true;
    }
    if (route === "/topology/services") {
      if (request.method === "POST") {
        await write();
        json(response, 200, await phase4.registerTopology(await readBody(request)));
      } else {
        requireMethod(request, "GET");
        request.resume();
        json(response, 200, await phase4.readTopology());
      }
      return true;
    }
    return false;
  }
  const autoloop=createAutoloopConnector({env:integrationsEnv,fetchImpl:integrationsFetch,clock});
  const advancedRoutes=createAdvancedRoutes({service,env:integrationsEnv,consoleToken,workerToken,auth,readBody,requireMethod,json,fetchImpl:integrationsFetch,clock});
  const advancedMetrics=createAdvancedMetrics({service,env:integrationsEnv,rootDir:resolve(rootDir),integrationsConfig,fetchImpl:integrationsFetch,clock});
  let shutdownPromise;
  let closingService;
  const closeService = () => (closingService ||= service.close());
  async function assertSafeStorage() {
    const [canonicalAssets, canonicalStorage] = await Promise.all([
      canonicalPath(assetRoot),
      canonicalPath(storageRoot),
    ]);
    if (withinDirectory(canonicalAssets, canonicalStorage))
      throw new ConsoleError(
        500,
        "UNSAFE_STORAGE_PATH",
        "持久数据目录不能位于静态资源目录内，包括符号链接目标。",
      );
    return canonicalStorage;
  }
  async function attachRequirementActivity(project, items, summary) {
    if (!items.length) return;
    let activity;
    try {
      const superagent = await forProject(project);
      activity = await superagent.requirementActivity(project, items.map(item => item.number));
    } catch (error) {
      if (error.status !== 503 || !error.code?.startsWith("STORE_")) throw error;
      for (const item of items) {
        item.activity = null;
        item.activityError = "unavailable";
      }
      return;
    }
    for (const item of items) {
      item.activity = activity.get(item.number);
      if (summary) for (const thread of item.activity.threads)
        thread.runs = thread.runs.map(({agentName, status}) => ({agentName, status}));
    }
  }
  const server = createServer((request, response) => {
    advancedMetrics.record(request,response);
    void (async () => {
      const path = pathname(request);
      const canonicalStorage = await assertSafeStorage();
      if (path !== "/api" && !path.startsWith("/api/")) {
        if (path === "/v20") {
          requireMethod(request, ["GET", "HEAD"]);
          const query = new URL(request.url, "http://localhost").searchParams.toString();
          response.writeHead(307, { Location: `v20/${query ? `?${query}` : ""}`, "Cache-Control": "no-store" });
          response.end();
          return;
        }
        if (path === "/console-v20.html") {
          requireMethod(request, ["GET", "HEAD"]);
          const query = new URL(request.url, "http://localhost").searchParams.toString();
          response.writeHead(307, { Location: `/${query ? `?${query}` : ""}`, "Cache-Control": "no-store" });
          response.end();
          return;
        }
        if (revision && ["/", "/index.html"].includes(path))
          response.setHeader("Server-Timing", `heal-ui;desc="${revision}"`);
        const assetPath = path === "/" ? "/index.html" : path === "/v20/" ? "/v20/index.html" : path;
        await staticFile(request, response, assetRoot, assetPath, canonicalStorage);
        return;
      }
      if (!path.startsWith(API_PREFIX + "/"))
        throw new ConsoleError(404, "NOT_FOUND", "API route not found.");
      const route = path.slice(API_PREFIX.length);
      if (route === "/webhooks/grafana") {
        requireMethod(request, "POST");
        if (request.url !== API_PREFIX + route)
          throw new ConsoleError(400, "INVALID_REQUEST", "告警入口不接受查询参数或别名。");
        json(response, 200, await service.monitoringFindings.receive(request));
        return;
      }
      if(await advancedRoutes.machine(route,request,response))return;
      const superagentNodeReport = /^\/superagent\/node\/runs\/([a-z0-9-]{8,64})\/report$/.exec(route);
      if (route === "/superagent/node/claim" || superagentNodeReport) {
        requireMethod(request, "POST");
        const body = await readBody(request);
        const projectAgent = await forProject();
        json(
          response,
          200,
          superagentNodeReport
            ? await projectAgent.reportRun(body?.nodeCredential, superagentNodeReport[1], body)
            : await projectAgent.claimRuns(body?.nodeCredential),
        );
        return;
      }
      if (route === "/superagent/node/model-config") {
        requireMethod(request, "GET");
        request.resume();
        // Sole plaintext exit for a model key: the owning node's daemon,
        // authenticated by its per-node credential (Bearer), HTTPS in prod.
        const credential = /^Bearer\s+(.+)$/.exec(request.headers.authorization ?? "")?.[1];
        const projectAgent = await forProject();
        json(response, 200, await projectAgent.nodeModelConfig(credential));
        return;
      }
      if (route === "/superagent/register" || route === "/superagent/heartbeat") {
        requireMethod(request, "POST");
        const body = await readBody(request);
        const projectAgent = await forProject();
        json(
          response,
          route === "/superagent/register" ? 201 : 200,
          route === "/superagent/register"
            ? await projectAgent.registerRuntime(body)
            : await projectAgent.heartbeat(body?.nodeCredential),
        );
        return;
      }
      if (route === operations.sessionCreate.route) {
        requireMethod(request, [operations.sessionCreate.method, operations.sessionDelete.method]);
        request.resume();
        if (request.method === operations.sessionDelete.method) {
          const cookie = auth.logout(request);
          json(
            response,
            200,
            { message: "已退出登录。" },
            { "Set-Cookie": cookie },
          );
        } else {
          const session = auth.login(request);
          const snapshot = auth.decorate(
            await service.snapshot(),
            session.identity,
          );
          if (revision) response.setHeader("X-Heal-Console", revision);
          json(
            response,
            200,
            { snapshot, message: "已连接管理服务。" },
            session.cookie ? { "Set-Cookie": session.cookie } : {},
          );
        }
        return;
      }
      if (route.startsWith("/worker/")) {
        const identity = auth.authenticateWorker(request);
        const target =
          /^\/worker\/tasks\/([^/]+)\/(heartbeat|context-budget|proposal|complete|cancelled|observe|quality-gate)$/.exec(
            route,
          );
        if (route !== "/worker/claim" && !target)
          throw new ConsoleError(
            404,
            "NOT_FOUND",
            "Agent API route not found.",
          );
        requireMethod(request, "POST");
        const body = await readBody(request);
        const result =
          route === "/worker/claim"
            ? await service.claim(body, identity)
            : await service[
                {
                  heartbeat: "heartbeat",
                  "context-budget": "contextBudget",
                  observe: "observe",
                  "quality-gate": "checkAdvancedGate",
                  proposal: "proposal",
                  complete: "complete",
                  cancelled: "acknowledgeCancellation",
                }[target[2]]
              ](target[1], body, identity);
        json(response, 200, result);
        return;
      }
      const identity = auth.authenticate(request);
      const superagent = route.startsWith("/superagent/") ? await forProject() : null;
      if (route === "/superagent/pairing-codes") {
        requireMethod(request, "POST");
        auth.assertWrite(request, identity);
        json(response, 201, await superagent.createPairingCode(await readBody(request), identity.actor));
        return;
      }
      if (route === "/superagent/agents") {
        requireMethod(request, "GET");
        request.resume();
        json(response, 200, await superagent.listAgents());
        return;
      }
      const superagentModelConfig = /^\/superagent\/agents\/([a-z0-9-]{8,64})\/model-config$/.exec(route);
      if (superagentModelConfig) {
        if (request.method === "PUT") {
          auth.assertWrite(request, identity);
          json(response, 200, await superagent.putModelConfig(superagentModelConfig[1], await readBody(request), identity.actor));
        } else {
          requireMethod(request, "GET");
          request.resume();
          json(response, 200, await superagent.getModelConfig(superagentModelConfig[1]));
        }
        return;
      }
      const superagentKeyRotate = /^\/superagent\/agents\/([a-z0-9-]{8,64})\/key\/rotate$/.exec(route);
      if (superagentKeyRotate) {
        requireMethod(request, "POST");
        auth.assertWrite(request, identity);
        json(response, 200, await superagent.rotateModelKey(superagentKeyRotate[1], await readBody(request), identity.actor));
        return;
      }
      const superagentKey = /^\/superagent\/agents\/([a-z0-9-]{8,64})\/key$/.exec(route);
      if (superagentKey) {
        requireMethod(request, "DELETE");
        auth.assertWrite(request, identity);
        request.resume();
        json(response, 200, await superagent.revokeModelKey(superagentKey[1], identity.actor));
        return;
      }
      const superagentUsage = /^\/superagent\/agents\/([a-z0-9-]{8,64})\/usage$/.exec(route);
      if (superagentUsage) {
        requireMethod(request, "GET");
        request.resume();
        json(response, 200, await superagent.agentUsage(superagentUsage[1]));
        return;
      }
      const superagentRevoke = /^\/superagent\/runtimes\/([a-z0-9-]{8,64})\/revoke$/.exec(route);
      if (superagentRevoke) {
        requireMethod(request, "POST");
        auth.assertWrite(request, identity);
        request.resume();
        json(response, 200, await superagent.revokeRuntime(superagentRevoke[1]));
        return;
      }
      if (route === "/superagent/runs") {
        if (request.method === "POST") {
          auth.assertWrite(request, identity);
          json(response, 201, await superagent.createRun(await readBody(request), identity.actor));
        } else {
          requireMethod(request, "GET");
          request.resume();
          json(response, 200, await superagent.listRuns());
        }
        return;
      }
      if (route === "/superagent/rooms") {
        if (request.method === "POST") {
          auth.assertWrite(request, identity);
          const body = await readBody(request);
          const project = body.type === "task" ? (await service.snapshot()).project : null;
          json(response, 201, await superagent.createRoom(body, identity.actor, project));
        } else {
          requireMethod(request, "GET");
          request.resume();
          json(response, 200, await superagent.listRooms());
        }
        return;
      }
      const superagentMessages = /^\/superagent\/rooms\/([a-z0-9-]{8,64})\/messages$/.exec(route);
      if (superagentMessages) {
        if (request.method === "POST") {
          auth.assertWrite(request, identity);
          json(response, 201, await superagent.postMessage(superagentMessages[1], await readBody(request), identity.actor));
        } else {
          requireMethod(request, "GET");
          request.resume();
          const cursor = new URL(request.url, "http://localhost").searchParams.get("since");
          const since = cursor === null ? undefined : Number(cursor);
          if (since !== undefined && (!Number.isSafeInteger(since) || since < 0))
            throw new ConsoleError(400, "INVALID_REQUEST", "消息游标无效。");
          json(response, 200, await superagent.listMessages(superagentMessages[1], since));
        }
        return;
      }
      if (route === "/superagent/plans") {
        if (request.method === "POST") {
          auth.assertWrite(request, identity);
          json(response, 201, await superagent.createPlan(await readBody(request), identity.actor));
        } else {
          requireMethod(request, "GET");
          request.resume();
          json(response, 200, await superagent.listPlans());
        }
        return;
      }
      const superagentPlanNode = /^\/superagent\/plans\/([a-z0-9-]{8,64})\/nodes\/([a-z0-9][a-z0-9-]{0,63})$/.exec(route);
      if (superagentPlanNode) {
        requireMethod(request, "PATCH");
        auth.assertWrite(request, identity);
        json(response, 200, await superagent.patchPlanNode(superagentPlanNode[1], superagentPlanNode[2], await readBody(request), identity.actor));
        return;
      }
      const superagentPlan = /^\/superagent\/plans\/([a-z0-9-]{8,64})$/.exec(route);
      if (superagentPlan) {
        requireMethod(request, "GET");
        request.resume();
        json(response, 200, await superagent.getPlan(superagentPlan[1]));
        return;
      }
      if (route === "/superagent/events") {
        requireMethod(request, "GET");
        request.resume();
        const since = Number(new URL(request.url, "http://localhost").searchParams.get("since") ?? 0) || 0;
        json(response, 200, await superagent.listEvents(since));
        return;
      }
      if (route === "/superagent/events/stream") {
        requireMethod(request, "GET");
        request.resume();
        // SSE over the existing Node http server: no new dependency, and
        // Last-Event-ID/since replay makes reconnect lossless because the
        // persisted event log (seq) is the source of truth.
        const params = new URL(request.url, "http://localhost").searchParams;
        const since = Number(request.headers["last-event-id"] ?? params.get("since") ?? 0) || 0;
        response.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-store",
          Connection: "keep-alive",
        });
        // Empty event logs otherwise leave clients waiting for the first byte.
        response.flushHeaders?.();
        response.write(": connected\n\n");
        streams.add(response);
        const send = (event) => {
          if (response.writableEnded || response.destroyed) return;
          try { auth.authenticate(request); }
          catch { response.end(); return; }
          response.write(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        };
        let lastSent = since;
        const unsubscribe = superagent.subscribe((event) => {
          if (event.seq > lastSent) { lastSent = event.seq; send(event); }
        });
        const ping = setInterval(() => response.write(": ping\n\n"), 25000);
        response.on("close", () => { clearInterval(ping); unsubscribe(); streams.delete(response); });
        const replay = await superagent.listEvents(since, 10000);
        for (const event of replay.events)
          if (event.seq > lastSent) { lastSent = event.seq; send(event); }
        return;
      }
      if (route === "/monitoring/findings") {
        requireMethod(request, "GET");
        request.resume();
        const params = new URL(request.url, "http://localhost").searchParams;
        json(response, 200, await service.monitoringFindings.list(params));
        return;
      }
      const repair = /^\/monitoring\/findings\/([a-f0-9-]{36})\/repair$/.exec(route);
      if (repair) {
        requireMethod(request, "POST");
        auth.assertWrite(request, identity);
        const body = await readBody(request);
        json(response, 200, await service.monitoringFindings.repair(repair[1], body, identity.actor));
        return;
      }
      if (route === "/repair-policy") {
        requireMethod(request, "GET");
        request.resume();
        json(response, 200, await service.repairPolicy.read());
        return;
      }
      if (route === "/repair-policy/propose" || route === "/repair-policy/decision") {
        requireMethod(request, "POST");
        auth.assertWrite(request, identity);
        const operation = route.endsWith("/propose") ? "propose" : "decide";
        json(response, 200, await service.repairPolicy[operation](await readBody(request), identity.actor));
        return;
      }
      if (await handlePhase3(route, request, response, identity)) return;
      if (await handlePhase4(route, request, response, identity)) return;
      if (route === "/jenkins/trigger") {
        requireMethod(request, "POST");
        auth.assertWrite(request, identity);
        const snapshot = await service.snapshot();
        if (snapshot.storage?.status === "read-only")
          throw new ConsoleError(503, "STORE_READ_ONLY", "主存储只读，暂停新的写入。");
        if (snapshot.capabilities?.importCi !== true)
          throw new ConsoleError(403, "FORBIDDEN", "当前会话没有 Jenkins 写权限。");
        json(response, 200, await service.triggerJenkinsBuild(await readBody(request), snapshot));
        return;
      }
      if(await advancedRoutes.manager(route,request,response,identity))return;
      if (route === operations.snapshotRead.route) {
        requireMethod(request, operations.snapshotRead.method);
        request.resume();
        if (revision) response.setHeader("X-Heal-Console", revision);
        json(response, 200, auth.decorate(await service.snapshot(), identity));
        return;
      }
      if (route === existingOperations.issueEditStatus.route) {
        requireMethod(request, "GET");request.resume();
        json(response, 200, { enabled: issuePublisher.available() && identity.via === "session" });
        return;
      }
      if (route === existingOperations.issuePublish.route) {
        requireMethod(request, ["GET", "POST"]);
        const current = await service.snapshot();
        const project = current.project;
        const editor = { ...identity, editorToken: request.headers["x-issue-editor-token"] };
        if (request.method === "POST") {
          auth.assertWrite(request, identity);
          if(current.storage?.status==="read-only") throw new ConsoleError(503,"STORE_READ_ONLY","主存储只读，暂停新的外部更新。");
          json(response, 200, await issuePublisher.publish(project, editor, await readBody(request)));
        } else {
          request.resume();
          const id = new URL(request.url, "http://localhost").searchParams.get("requestId");
          json(response, 200, await issuePublisher.reconcile(project, editor, id));
        }
        return;
      }
      if (route === existingOperations.issueDraftRead.route) {
        requireMethod(request, ["GET", "POST"]);
        const snapshot = await service.snapshot();
        if (request.method === "GET") {
          request.resume();
          const params = new URL(request.url, "http://localhost").searchParams;
          json(response, 200, await issueDrafts.read(snapshot.project, Number(params.get("number"))));
        } else {
          auth.assertWrite(request, identity);
          json(response, 200, await issueDrafts.save(snapshot.project, await readBody(request), identity.actor));
        }
        return;
      }
      if (route === existingOperations.deliveryEnvironmentRead.route) {
        requireMethod(request, "GET");
        request.resume();
        if (identity.via === "local")
          throw new ConsoleError(401, "AUTH_REQUIRED", "请使用管理令牌登录后读取交付环境。");
        const params = new URL(request.url, "http://localhost").searchParams;
        json(response, 200, await readDeliveryEnvironment(params));
        return;
      }
      if (route === existingOperations.testingGovernanceRead.route && service.testingGovernanceReadEnabled()) {
        requireMethod(request, "GET");
        request.resume();
        const params = new URL(request.url, "http://localhost").searchParams;
        json(response, 200, await service.testingGovernanceRead(params));
        return;
      }
      if (route === "/workbench/requirement-inbox/reject") {
        requireMethod(request, "POST");
        const authorize = () => auth.assertWrite(request, auth.authenticate(request));
        authorize();
        const batch = parseRequirementRejection(await readBody(request));
        const snapshot = await service.snapshot();
        if (!snapshot.capabilities.approve) throw new ConsoleError(403, "REQUIREMENT_ACTOR", "当前身份缺少审批权限。");
        if (batch.projectId !== snapshot.project.id || batch.repo !== snapshot.project.repo)
          throw new ConsoleError(409, "GITHUB_SOURCE_CHANGED", "项目已变化，请刷新待办。");
        const verifySources = async () => {
          for (const binding of batch.items) {
            const { item } = await workbench.issue(snapshot, binding.issueNumber);
            if (item.state !== "open" || item.bodyTruncated !== false || item.bodyRedacted !== false ||
                item.contractHash !== binding.contractHash || item.baselineSha !== binding.baselineSha)
              throw new ConsoleError(409, "WORKBENCH_REVIEW_STALE", "所选需求已关闭、内容不完整或版本已变化。");
          }
          return snapshot.project.defaultBranch;
        };
        json(response, 200, await service.rejectRequirements(batch, identity.actor, verifySources, authorize));
        return;
      }
      if (route === "/workbench/requirement-inbox") {
        requireMethod(request, "GET");
        request.resume();
        const page = Number(new URL(request.url,"http://localhost").searchParams.get("page") || 1);
        if (!Number.isSafeInteger(page) || page < 1 || page > 100) throw new ConsoleError(400,"INVALID_PAGE","页码无效。");
        const snapshot = await service.snapshot();
        if (!snapshot.capabilities.approve) throw new ConsoleError(403,"REQUIREMENT_ACTOR","当前管理身份缺少审批权限。");
        const all = await service.pendingRequirements(snapshot.project,identity.actor);
        const size = 10, start = (page-1)*size, items = [];
        for (const record of all.slice(start,start+size)) {
          let item;
          try {
            ({item} = await workbench.issue(snapshot,record.payload.issueNumber));
          } catch (error) {
            if (error.code === "WORKBENCH_NOT_FOUND") continue;
            throw error;
          }
          if (item.state === "open" && !item.bodyRedacted && !item.bodyTruncated &&
              item.contractHash === record.payload.contractHash && item.baselineSha === record.payload.baselineSha)
            items.push({number:item.number,title:item.title,state:item.state,labels:item.labels,author:item.author,
              contractHash:item.contractHash,baselineSha:item.baselineSha,expectedVersion:record.version,
              requirementStatus:record.payload.decision});
        }
        await attachRequirementActivity(snapshot.project, items, true);
        auth.authenticate(request);
        json(response,200,{source:"local-inbox",projectId:snapshot.project.id,repo:snapshot.project.repo,actor:identity.actor,
          items,page,hasMore:start+size<all.length});
        return;
      }
      if(route==="/workbench/records"){
        requireMethod(request,["GET","POST"]);
        if(request.method==="GET"){
          request.resume();
          const p=new URL(request.url,"http://localhost").searchParams;
          json(response,200,await service.workbenchRecords({kind:p.get("kind"),key:p.get("key")||undefined,page:Number(p.get("page")||1),pageSize:Number(p.get("pageSize")||20),history:p.get("history")==="1",issueNumber:p.has("issueNumber")?Number(p.get("issueNumber")):undefined,contractHash:p.get("contractHash")||undefined,baselineSha:p.get("baselineSha")||undefined}));
          return;
        }
        auth.assertWrite(request,identity);
        const body=await readBody(request);
        let binding;
        if(["review", "requirement-decision"].includes(body.kind)){
          const snapshot=await service.snapshot();
          if (body.kind === "requirement-decision" && (!snapshot.capabilities.approve ||
              body.projectId !== snapshot.project.id || body.repo !== snapshot.project.repo))
            throw new ConsoleError(409, "WORKBENCH_REVIEW_STALE", "项目或可用权限已变化，请刷新。");
          const current=await workbench.issue(snapshot,body.payload?.issueNumber);
          if(current.item.state!=="open"||current.item.bodyTruncated||current.item.bodyRedacted) throw new ConsoleError(409,"WORKBENCH_REVIEW_STALE","已关闭或未完整读取的需求不能追加当前评审。");
          binding={projectId:snapshot.project.id,repo:snapshot.project.repo,issueNumber:current.item.number,contractHash:current.item.contractHash,baselineSha:current.item.baselineSha};
        }
        const authorize = body.kind === "requirement-decision"
          ? () => auth.assertWrite(request, auth.authenticate(request)) : undefined;
        json(response,200,await service.saveWorkbenchRecord(body,identity.actor,binding,authorize));
        return;
      }
      const workspaceRead=/^\/workbench\/(github-issues|github-prs|github-issue|github-pr|zentao|metrics|alerts|panels|alert-rules)$/.exec(route);
      if(workspaceRead){
        requireMethod(request,"GET");
        request.resume();
        const params=new URL(request.url,"http://localhost").searchParams;
        const snapshot = await service.snapshot();
        const kind = workspaceRead[1];
        const data = await workbench.read(kind, snapshot, params);
        if (kind === "github-issues" || kind === "github-issue") {
          if (kind === "github-issues") data.items = data.items.map(item => ({ ...item }));
          const items = kind === "github-issues" ? data.items : [data.item];
          await attachRequirementActivity(snapshot.project, items, kind === "github-issues");
          if (kind === "github-issues") {
            const error = await service.requirementListStatuses(snapshot.project, items, () => workbench.defaultBranchSha(snapshot));
            if (error) data.requirementStatusError = error;
          }
          if (kind === "github-issue") {
            const item = data.item;
            const records = await service.workbenchRecords({kind:"requirement-decision",issueNumber:item.number,
              contractHash:item.contractHash,baselineSha:item.baselineSha,pageSize:1},snapshot.project);
            item.requirementDecision = records.items[0] ?? null;
          }
        }
        if (kind.startsWith("github-")) auth.authenticate(request);
        json(response,200,data);
        return;
      }
      if(route==="/workbench/autoloop"){
        requireMethod(request,"GET");
        request.resume();
        json(response,200,await autoloop.read());
        return;
      }
      if (route === existingOperations.jenkinsStagesRead.route) {
        requireMethod(request, existingOperations.jenkinsStagesRead.method);
        request.resume();
        if (new URL(request.url, "http://localhost").searchParams.size)
          throw new ConsoleError(400, "BAD_REQUEST", "Jenkins 阶段查询不接受参数。");
        json(response, 200, await service.readJenkinsStages());
        return;
      }
      if (route === "/jenkins/console") {
        requireMethod(request, "GET");
        request.resume();
        const params = new URL(request.url, "http://localhost").searchParams;
        json(response, 200, await service.readJenkinsConsole(parseJenkinsConsoleQuery(params)));
        return;
      }
      const jenkinsWorkspaceAction = jenkinsWorkspaceOperations.get(route);
      if (jenkinsWorkspaceAction) {
        requireMethod(request, existingOperations[jenkinsWorkspaceAction].method);
        request.resume();
        const params = new URL(request.url, "http://localhost").searchParams;
        const query = parseJenkinsWorkspaceQuery(jenkinsWorkspaceAction, params);
        json(
          response, 200,
          await service.readJenkinsWorkspace(jenkinsWorkspaceAction, query),
        );
        return;
      }
      const taskAction = /^\/tasks\/([^/]+)\/(cancel|retry)$/.exec(route);
      const verification = /^\/tasks\/([^/]+)\/verification$/.exec(route);
      const reconciliation = /^\/tasks\/([^/]+)\/reconcile$/.exec(route);
      const decision = /^\/approvals\/([^/]+)\/decision$/.exec(route);
      const rule = /^\/rules\/([^/]+)$/.exec(route);
      if (
        ![
          "/integrations/jenkins/builds",
          "/trigger",
          "/tasks/bulk",
          existingOperations.protectedPathsApprove.route,
          "/monitoring",
          "/monitoring/check",
        ].includes(route) &&
        !taskAction &&
        !reconciliation &&
        !verification &&
        !decision &&
        !rule
      )
        throw new ConsoleError(404, "NOT_FOUND", "API route not found.");
      requireMethod(
        request,
        rule ? "PATCH" : route === "/monitoring" ? "PUT" : "POST",
      );
      auth.assertWrite(request, identity);
      const body = await readBody(request);
      let result;
      if (route === "/monitoring/check") {
        const snapshot = await service.snapshot();
        const check = await checkGrafanaConnection(snapshot.monitoring, {
          allowedOrigins: grafanaAllowedOrigins,
          token: grafanaToken,
          fetchImpl: grafanaFetch,
        });
        // Bind this result to the configuration captured before the outbound
        // request; a concurrent save must not relabel a different connection.
        json(response, 200, {
          check,
          monitoring: snapshot.monitoring,
          revision: snapshot.revision,
        });
        return;
      }
      if (route === "/integrations/jenkins/builds")
        result = await service.importJenkinsBuild(body, identity.actor);
      else if (verification)
        result = await service.verifyResult(
          verification[1],
          body,
          identity.actor,
        );
      else if (route === "/trigger")
        result = await service.trigger(body, identity.actor);
      else if (route === "/tasks/bulk")
        result = await service.bulk(body, identity.actor);
      else if (route === existingOperations.protectedPathsApprove.route)
        result = await service.approveProtectedPaths(body, identity.actor);
      else if (route === "/monitoring")
        result = await service.saveMonitoring(body, identity.actor);
      else if (taskAction)
        result = await service.taskAction(
          taskAction[1],
          taskAction[2],
          body,
          identity.actor,
        );
      else if (reconciliation)
        result = await service.reconcile(
          reconciliation[1],
          body,
          identity.actor,
        );
      else if (decision)
        result = await service.decide(decision[1], body, identity.actor);
      else if (rule)
        result = await service.toggleRule(rule[1], body, identity.actor);
      json(response, route === "/trigger" ? 201 : 200, {
        ...result,
        snapshot: auth.decorate(result.snapshot, identity),
      });
    })().catch((error) => {
      request.resume();
      if (response.headersSent || response.destroyed) {
        response.destroy();
        return;
      }
      const known =
        Number.isInteger(error.status) &&
        error.status >= 400 &&
        error.status <= 599 &&
        /^[A-Z][A-Z_0-9]+$/.test(error.code || "");
      if (known && error.code.startsWith("ARGO_"))
        json(response, error.status, { code: error.code, error: { code: error.code, message: error.message } });
      else if (known)
        fail(
          response,
          error.status,
          error.code,
          error.message,
          error.allow ? { Allow: error.allow } :
            error.code === "JENKINS_WORKSPACE_BUSY" ? { "Retry-After": "1" } : undefined,
        );
      else
        fail(
          response,
          500,
          "INTERNAL_ERROR",
          "管理请求未能完成，请检查服务端状态。",
        );
    });
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  let sampleTimer;
  if(service.advanced.enabled&&integrationsEnv.HUB_METRICS_SAMPLING==="1")server.on("listening",()=>{void advancedMetrics.sample();sampleTimer=setInterval(()=>void advancedMetrics.sample(),60000);sampleTimer.unref();});
  server.on("listening", () => service.reportObservation.start(assertSafeStorage));
  server.on("close", () => {
    clearInterval(sampleTimer);
    void Promise.all([closeService(), issueDrafts.close(), closeCollaboration(), phase3.close(), phase4.close()]).catch(() => {});
  });
  server.shutdown = () =>
    (shutdownPromise ||= (async () => {
      for (const stream of streams) stream.end();
      if (server.listening) {
        await new Promise((resolveClose, reject) => {
          server.close((error) => (error ? reject(error) : resolveClose()));
          server.closeIdleConnections?.();
        });
      }
      await Promise.all([closeService(), issueDrafts.close(), closeCollaboration(), phase3.close(), phase4.close()]);
    })());
  return server;
}
