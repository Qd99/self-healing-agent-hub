import { API_PREFIX, existingOperations, operations, sessionRecovery } from "../../../packages/contract/src/console-p1.mjs";
import { createAdvancedMetrics } from "./advanced-metrics.mjs";
import { createAdvancedRoutes } from "./advanced-routes.mjs";
import { createWorkbenchConnectors } from "./workbench-connectors.mjs";
import { createIssueDraftStore } from "./issue-draft-store.mjs";
import { createIssuePublisher } from "./issue-publisher.mjs";
import { createAutoloopConnector } from "./autoloop-connector.mjs";
import { AsyncLocalStorage } from "node:async_hooks";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ConsoleError } from "./console-config.mjs";
import { createConsoleAuth } from "./console-auth.mjs";
import { projectOf } from "./workbench-records.mjs";
import { createHealingService } from "./console-service.mjs";
import { checkGrafanaConnection } from "./grafana-connection.mjs";
import { readSecretFile } from "./secrets.mjs";
import { parseJenkinsWorkspaceQuery } from "./jenkins-workspace-read.mjs";
import {
  canonicalPath,
  fail,
  json,
  pathname,
  readBody as readJsonBody,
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
  deliveryEvidenceProvider,
} = {}) {
  const assetRoot = resolve(publicDir);
  const revision = consoleRevision(rootDir);
  const storageRoot = resolve(dataDir);
  if (withinDirectory(assetRoot, storageRoot))
    throw new Error("The persistent data directory must be outside publicDir.");
  // A request owns its authenticated scope across body reads, config reloads and queued work.
  const management = new AsyncLocalStorage();
  const managementIdentity = () => {
    const context = management.getStore();
    return context?.session ? context.session() : context?.identity;
  };
  const signingKey = readSecretFile(integrationsEnv, "HUB_GRAFANA_WEBHOOK_SECRET");
  const service = createHealingService({
    managementIdentity,
    grafanaWebhookSecret: [consoleToken, workerToken, grafanaToken].includes(signingKey) ? "" : signingKey,
    rootDir: resolve(rootDir),
    dataDir: storageRoot,
    clock,
    integrationsConfig,
    integrationsFetch,
    integrationsEnv,
    autoloopReport,
    deliveryEvidenceProvider,
    ...(leaseMs === undefined ? {} : { leaseMs }),
  });
  const auth = createConsoleAuth({
    consoleToken,
    workerToken,
    actor,
    secureCookies,
    clock,
  });
  async function checkManagementProject() {
    if (management.getStore()?.session) await service.advancedProject();
  }
  async function readBody(request) {
    const body = await readJsonBody(request);
    await checkManagementProject();
    return body;
  }
  async function managementJson(response, status, data) {
    await checkManagementProject();
    json(response, status, data);
  }
  const workbench=createWorkbenchConnectors({env:integrationsEnv,fetchImpl:integrationsFetch,grafanaFetch,grafanaAllowedOrigins,grafanaToken,clock});
  const issueDrafts = createIssueDraftStore({
    dataDir: storageRoot,
    clock,
    sharedState: integrationsEnv.HEALING_SHARED_STATE === "1",
  });
  const issuePublisher=createIssuePublisher({env:integrationsEnv,fetchImpl:integrationsFetch,drafts:issueDrafts,workbench,consoleToken});
  const autoloop=createAutoloopConnector({env:integrationsEnv,fetchImpl:integrationsFetch,clock});
  const advancedRoutes=createAdvancedRoutes({service,env:integrationsEnv,consoleToken,workerToken,auth,readBody,requireMethod,json,managementJson,fetchImpl:integrationsFetch,clock});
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
  const server = createServer((request, response) => {
    const context = {};
    void management.run(context, async () => {
      const path = pathname(request);
      if (path !== existingOperations.deliveryRead.path) advancedMetrics.record(request,response);
      const canonicalStorage = await assertSafeStorage();
      if (path !== "/api" && !path.startsWith("/api/")) {
        if (path === "/v20") {
          requireMethod(request, ["GET", "HEAD"]);
          const query = new URL(request.url, "http://localhost").searchParams.toString();
          response.writeHead(307, { Location: `v20/${query ? `?${query}` : ""}`, "Cache-Control": "no-store" });
          response.end();
          return;
        }
        if (revision && ["/", "/index.html", "/console-v20.html"].includes(path))
          response.setHeader("Server-Timing", `heal-ui;desc="${revision}"`);
        await staticFile(request, response, assetRoot, path === "/v20/" ? "/v20/index.html" : path, canonicalStorage);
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
      if (route === operations.sessionCreate.route) {
        requireMethod(request, [sessionRecovery.method, operations.sessionCreate.method, operations.sessionDelete.method]);
        request.resume();
        if (request.method === sessionRecovery.method) {
          const identity = auth.boundSession(request, { recovery: true });
          json(response, 200, auth.decorate({}, identity));
        } else if (request.method === operations.sessionDelete.method) {
          const cookie = auth.logout(request);
          json(
            response,
            200,
            { message: "已退出登录。" },
            { "Set-Cookie": cookie },
          );
        } else {
          const session = auth.login(request);
          const scope = projectOf(await service.advancedProject());
          context.identity = { ...session.identity, projectScope: scope };
          const snapshot = auth.decorate(
            await service.snapshot(scope),
            session.identity,
          );
          session.bindProject?.(scope);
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
      if (route === existingOperations.deliveryRead.route) {
        context.session = () => auth.boundSession(request);
        const identity = context.session();
        requireMethod(request, existingOperations.deliveryRead.method);
        request.resume();
        if (request.url.includes("?"))
          throw new ConsoleError(400, "BAD_REQUEST", "交付读取不接受查询参数。");
        const data = await service.readDelivery(identity.projectScope);
        context.session(); // A logout during the provider read revokes this response.
        json(response, 200, auth.decorate(data, identity));
        return;
      }
      const identity = auth.authenticate(request);
      context.identity = identity;
      if (identity.via === "session") {
        context.session = () => auth.boundSession(request);
        await checkManagementProject();
      }
      if (route === "/monitoring/findings") {
        requireMethod(request, "GET");
        request.resume();
        const params = new URL(request.url, "http://localhost").searchParams;
        await managementJson(response, 200, await service.monitoringFindings.list(params));
        return;
      }
      const repair = /^\/monitoring\/findings\/([a-f0-9-]{36})\/repair$/.exec(route);
      if (repair) {
        requireMethod(request, "POST");
        auth.assertWrite(request, identity);
        const body = await readBody(request);
        await managementJson(response, 200, await service.monitoringFindings.repair(repair[1], body, identity.actor));
        return;
      }
      if (route === "/repair-policy") {
        requireMethod(request, "GET");
        request.resume();
        await managementJson(response, 200, await service.repairPolicy.read());
        return;
      }
      if (route === "/repair-policy/propose" || route === "/repair-policy/decision") {
        requireMethod(request, "POST");
        auth.assertWrite(request, identity);
        const operation = route.endsWith("/propose") ? "propose" : "decide";
        await managementJson(response, 200, await service.repairPolicy[operation](await readBody(request), identity.actor));
        return;
      }
      if(await advancedRoutes.manager(route,request,response,identity))return;
      if (route === operations.snapshotRead.route) {
        requireMethod(request, operations.snapshotRead.method);
        request.resume();
        if (revision) response.setHeader("X-Heal-Console", revision);
        const data = await service.snapshot();
        await managementJson(response, 200, auth.decorate(data, identity));
        return;
      }
      if (route === existingOperations.issueEditStatus.route) {
        requireMethod(request, "GET");request.resume();
        await managementJson(response, 200, { enabled: issuePublisher.available() && identity.via === "session" });
        return;
      }
      if (route === existingOperations.issuePublish.route) {
        requireMethod(request, ["GET", "POST"]);
        let body;
        if (request.method === "POST") {
          auth.assertWrite(request, identity);
          body = await readBody(request);
        }
        const current = await service.snapshot();
        const project = current.project;
        const editor = { ...identity, editorToken: request.headers["x-issue-editor-token"] };
        if (request.method === "POST") {
          if(current.storage?.status==="read-only") throw new ConsoleError(503,"STORE_READ_ONLY","主存储只读，暂停新的外部更新。");
          await managementJson(response, 200, await issuePublisher.publish(project, editor, body));
        } else {
          request.resume();
          const id = new URL(request.url, "http://localhost").searchParams.get("requestId");
          await managementJson(response, 200, await issuePublisher.reconcile(project, editor, id));
        }
        return;
      }
      if (route === existingOperations.issueDraftRead.route) {
        requireMethod(request, ["GET", "POST"]);
        let body;
        if (request.method === "POST") {
          auth.assertWrite(request, identity);
          body = await readBody(request);
        }
        const snapshot = await service.snapshot();
        if (request.method === "GET") {
          request.resume();
          const params = new URL(request.url, "http://localhost").searchParams;
          await managementJson(response, 200, await issueDrafts.read(snapshot.project, Number(params.get("number"))));
        } else {
          await managementJson(response, 200, await issueDrafts.save(snapshot.project, body, identity.actor));
        }
        return;
      }
      if(route==="/workbench/records"){
        requireMethod(request,["GET","POST"]);
        if(request.method==="GET"){
          request.resume();
          const p=new URL(request.url,"http://localhost").searchParams;
          await managementJson(response,200,await service.workbenchRecords({kind:p.get("kind"),key:p.get("key")||undefined,page:Number(p.get("page")||1),pageSize:Number(p.get("pageSize")||20),history:p.get("history")==="1",issueNumber:p.has("issueNumber")?Number(p.get("issueNumber")):undefined,contractHash:p.get("contractHash")||undefined,baselineSha:p.get("baselineSha")||undefined}));
          return;
        }
        auth.assertWrite(request,identity);
        const body=await readBody(request);
        let binding;
        if(body.kind==="review"){
          const snapshot=await service.snapshot();
          const current=await workbench.issue(snapshot,body.payload?.issueNumber);
          if(current.item.state!=="open"||current.item.bodyTruncated||current.item.bodyRedacted) throw new ConsoleError(409,"WORKBENCH_REVIEW_STALE","已关闭或未完整读取的需求不能追加当前评审。");
          binding={projectId:snapshot.project.id,repo:snapshot.project.repo,issueNumber:current.item.number,contractHash:current.item.contractHash,baselineSha:current.item.baselineSha};
        }
        await managementJson(response,200,await service.saveWorkbenchRecord(body,identity.actor,binding));
        return;
      }
      const workspaceRead=/^\/workbench\/(github-issues|github-prs|github-issue|github-pr|zentao|metrics|alerts)$/.exec(route);
      if(workspaceRead){
        requireMethod(request,"GET");
        request.resume();
        const params=new URL(request.url,"http://localhost").searchParams;
        await managementJson(response,200,await workbench.read(workspaceRead[1],await service.snapshot(),params));
        return;
      }
      if(route==="/workbench/autoloop"){
        requireMethod(request,"GET");
        request.resume();
        await managementJson(response,200,await autoloop.read());
        return;
      }
      if (route === existingOperations.jenkinsStagesRead.route) {
        requireMethod(request, existingOperations.jenkinsStagesRead.method);
        request.resume();
        if (new URL(request.url, "http://localhost").searchParams.size)
          throw new ConsoleError(400, "BAD_REQUEST", "Jenkins 阶段查询不接受参数。");
        await managementJson(response, 200, await service.readJenkinsStages());
        return;
      }
      const jenkinsWorkspaceAction = jenkinsWorkspaceOperations.get(route);
      if (jenkinsWorkspaceAction) {
        requireMethod(request, existingOperations[jenkinsWorkspaceAction].method);
        request.resume();
        const params = new URL(request.url, "http://localhost").searchParams;
        const query = parseJenkinsWorkspaceQuery(jenkinsWorkspaceAction, params);
        await managementJson(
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
        await managementJson(response, 200, {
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
      await managementJson(response, route === "/trigger" ? 201 : 200, {
        ...result,
        snapshot: auth.decorate(result.snapshot, identity),
      });
    }).catch((error) => {
      if (context.session && error.code === "PROJECT_CHANGED") auth.requireProjectLogin(request);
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
      if (known)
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
    void Promise.all([closeService(), issueDrafts.close()]).catch(() => {});
  });
  server.shutdown = () =>
    (shutdownPromise ||= (async () => {
      if (server.listening) {
        await new Promise((resolveClose, reject) => {
          server.close((error) => (error ? reject(error) : resolveClose()));
          server.closeIdleConnections?.();
        });
      }
      await Promise.all([closeService(), issueDrafts.close()]);
    })());
  return server;
}
