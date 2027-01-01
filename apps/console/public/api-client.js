import { existingOperations, existingPath, githubWorkspace, operations, validateExisting } from "./v20/api/contract.generated.js";

const githubReads = Object.freeze({
  "github-issues": "githubIssues",
  "github-prs": "githubPrs",
  "github-issue": "githubIssue",
  "github-pr": "githubPr",
});
const findingsPath = "/api/healing/monitoring/findings";
const repairPolicyPath = "/api/healing/repair-policy";

/** Same-origin management transport. Management tokens never leave a session request. */
export class ConsoleApiError extends Error {
  constructor(
    message,
    { status = 0, code = "REQUEST_FAILED", fieldErrors } = {},
  ) {
    super(message);
    this.name = "ConsoleApiError";
    this.status = status;
    this.code = code;
    if (fieldErrors) this.fieldErrors = fieldErrors;
  }
}

export function createApiClient({
  fetch: fetchRequest = globalThis.fetch,
  timeoutMs,
  validateResponse = () => {},
  initialRelease = globalThis.performance?.getEntriesByType?.("navigation")[0]?.serverTiming
    ?.find(item => item.name === "heal-ui")?.description,
} = {}) {
  let csrfToken = "";
  let revision = -1;
  let sessionGeneration = 0;
  if (!/^[a-f0-9]{16}$/.test(initialRelease)) initialRelease = undefined;
  let consoleUpdated = false;
  const uncertainRequests = new Map();
  function setSnapshot(snapshot) {
    if (!snapshot || snapshot.mode !== "live") return;
    const nextRevision = Number.isSafeInteger(snapshot.revision)
      ? snapshot.revision
      : -1;
    if (nextRevision < revision) return;
    revision = nextRevision;
    if (typeof snapshot.csrfToken === "string") csrfToken = snapshot.csrfToken;
  }
  function clearSession() {
    csrfToken = "";
    revision = -1;
    sessionGeneration += 1;
    uncertainRequests.clear();
  }
  function invalidateReads() { sessionGeneration += 1; }
  async function request(path, { method = "GET", body, token, signal, acceptSnapshot, operationId, editorToken } = {}) {
    if (method !== "GET" && token === undefined && !csrfToken)
      throw new ConsoleApiError("请先连接管理服务，再执行此操作。", {
        code: "CSRF_REQUIRED",
      });
    const generation = sessionGeneration;
    const controller = new AbortController();
    const budgetMs = timeoutMs ?? (operationId === "githubIssues"
      ? githubWorkspace.issueListReadTimeoutMs + 2_000
      : 10_000);
    let timedOut = false;
    const abort = () => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener("abort", abort, { once: true });
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, budgetMs);
    try {
      const headers = { Accept: "application/json" };
      if (body !== undefined) headers["Content-Type"] = "application/json";
      if (token !== undefined) headers.Authorization = `Bearer ${token}`;
      else if (method !== "GET") headers["X-Heal-CSRF"] = csrfToken;
      if (editorToken !== undefined) {
        if (!path.startsWith("/api/healing/workbench/issue-publish"))
          throw new ConsoleApiError("编辑凭据只能发送到 Issue 发布接口。", {code:"INVALID_ACTION"});
        headers["X-Issue-Editor-Token"] = editorToken;
      }
      const response = await fetchRequest(path, {
        method,
        headers,
        credentials: "same-origin",
        cache: "no-store",
        signal: controller.signal,
        ...(operationId === undefined ? {} : { redirect: "error" }),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (!response.headers.get("content-type")?.includes("application/json"))
        throw new ConsoleApiError(
          "当前站点尚未提供管理接口，请从管理服务地址打开工作台。",
          { status: response.status, code: "INVALID_RESPONSE" },
        );
      let data;
      try {
        data = await response.json();
      } catch {
        throw new ConsoleApiError("管理服务返回了无效的 JSON 数据。", {
          status: response.status,
          code: "INVALID_RESPONSE",
        });
      }
      if (!controller.signal.aborted && sessionGeneration === generation &&
          (path === operations.snapshotRead.path || path === operations.sessionCreate.path)) {
        let release = response.ok ? response.headers.get("x-heal-console") : null;
        // A restart can invalidate the session. Check the static entry without
        // attaching any manager credentials or replacing the original 401.
        if (response.status === 401 && initialRelease && !consoleUpdated && path === operations.snapshotRead.path) {
          try {
            const entry = await fetchRequest("./", {
              method: "HEAD", credentials: "same-origin", mode: "same-origin",
              redirect: "error", cache: "no-store", signal: controller.signal,
            });
            if (entry.ok) release = entry.headers.get("server-timing")?.match(/heal-ui;desc="([a-f0-9]{16})"/)?.[1];
          } catch {
            // The original authentication error remains authoritative.
          }
        }
        if (release && /^[0-9a-f]{16}$/.test(release) && !controller.signal.aborted && sessionGeneration === generation) {
          initialRelease ??= release;
          consoleUpdated ||= release !== initialRelease;
        }
      }
      if (!response.ok)
        throw new ConsoleApiError(
          typeof data?.error?.message === "string"
            ? data.error.message
            : `管理服务返回 ${response.status}`,
          {
            status: response.status,
            code: data?.error?.code || "REQUEST_FAILED",
            fieldErrors: data?.error?.fieldErrors,
          },
        );
      if (!data || typeof data !== "object" || Array.isArray(data))
        throw new ConsoleApiError("管理服务返回的数据格式不正确。", {
          code: "INVALID_RESPONSE",
        });
      validateResponse({ method, path, data, operationId });
      if (generation === sessionGeneration && (!acceptSnapshot || acceptSnapshot(data.snapshot || data))) {
        setSnapshot(data.snapshot || data);
      }
      return data;
    } catch (error) {
      if (error instanceof ConsoleApiError) throw error;
      if (error?.name === "AbortError") {
        if (!timedOut) throw error;
        throw new ConsoleApiError(
          method === "GET"
            ? `连接超过 ${Math.ceil(budgetMs / 1000)} 秒，请检查管理服务。`
            : "请求结果尚未确认，请刷新后核对。",
          { code: "TIMEOUT" },
        );
      }
      throw new ConsoleApiError(
        method === "GET"
          ? "无法连接管理服务，请检查网络后重试。"
          : "请求结果尚未确认，请刷新后核对。",
        { code: "NETWORK_ERROR" },
      );
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
    }
  }
  async function idempotentRequest(path, body, options = {}) {
    const generation = sessionGeneration;
    const signature = JSON.stringify([path, body]);
    const requestId =
      body.requestId ||
      uncertainRequests.get(signature) ||
      globalThis.crypto.randomUUID?.() ||
      Array.from(
        globalThis.crypto.getRandomValues(new Uint8Array(16)),
        (byte) => byte.toString(16).padStart(2, "0"),
      ).join("");
    try {
      const result = await request(path, {
        ...options,
        method: "POST",
        body: { ...body, requestId },
      });
      if (generation === sessionGeneration) uncertainRequests.delete(signature);
      return result;
    } catch (error) {
      if (generation === sessionGeneration) {
        if (["NETWORK_ERROR", "TIMEOUT", "INVALID_RESPONSE", "STALE_RESPONSE"].includes(error.code) || error.status >= 500)
          uncertainRequests.set(signature, requestId);
        else uncertainRequests.delete(signature);
      }
      throw error;
    }
  }
  const taskPath = (id) => `/api/healing/tasks/${encodeURIComponent(id)}`;
  async function checkedRead(operationId, query, options = {}) {
    const { path } = existingOperations[operationId];
    const params = new URLSearchParams(Object.entries(query ?? {}).filter(([, value]) => value !== null && value !== undefined));
    const value = await request(path + (params.size ? "?" + params : ""), { ...options, operationId });
    return validateExisting(operationId, value);
  }
  return {
    get consoleUpdated() { return consoleUpdated; },
    setSnapshot,
    clearSession,
    invalidateReads,
    async callExisting(action, { id, query, body, signal, acceptSnapshot } = {}) {
      if (!Object.hasOwn(existingOperations, action))
        throw new ConsoleApiError("不支持的管理操作。", { code: "INVALID_ACTION" });
      let path;
      try {
        path = existingPath(action, id);
      } catch {
        throw new ConsoleApiError("管理操作的目标无效。", { code: "INVALID_ACTION" });
      }
      const op = existingOperations[action];
      if (query && op.method !== "GET")
        throw new ConsoleApiError("不支持的写入参数。", { code: "INVALID_ACTION" });
      const params = new URLSearchParams(Object.entries(query ?? {}).filter(([, value]) => ["string", "number"].includes(typeof value)));
      if (params.size) path += "?" + params;
      const options = { signal, acceptSnapshot, operationId: action };
      return op.idempotent
        ? idempotentRequest(path, body ?? {}, options)
        : request(path, { ...options, method: op.method, ...(op.method === "GET" ? {} : { body: body ?? {} }) });
    },
    getSnapshot: (options = {}) => request(operations.snapshotRead.path, options),
    readWorkbench(kind, params={}, options={}) {
      if (Object.hasOwn(githubReads, kind))
        return checkedRead(githubReads[kind], params, { ...options, acceptSnapshot: () => false });
      if (kind === "panels" || kind === "alert-rules")
        return checkedRead(kind === "panels" ? "grafanaPanelCatalogRead" : "alertRulesRead",
          params, { ...options, acceptSnapshot: () => false });
      if(!["zentao","metrics","alerts","records","requirement-inbox"].includes(kind))
        return Promise.reject(new ConsoleApiError("不支持的工作区查询。",{code:"INVALID_ACTION"}));
      const query=new URLSearchParams(Object.entries(params).filter(([,v])=>v!==undefined&&v!==null).map(([k,v])=>[k,String(v)]));
      return request("/api/healing/workbench/"+kind+"?"+query.toString(),options);
    },
    rejectRequirementInbox: body => idempotentRequest("/api/healing/workbench/requirement-inbox/reject", body, { acceptSnapshot: () => false }),
    saveWorkbenchRecord: body=>request("/api/healing/workbench/records",{method:"POST",body}),
    readIssueDraft: (query,options={})=>checkedRead("issueDraftRead",query,options),
    saveIssueDraft: body=>request(existingOperations.issueDraftSave.path,{method:"POST",body,operationId:"issueDraftSave"}).then(value=>validateExisting("issueDraftSave",value)),
    readIssueEditStatus: options=>checkedRead("issueEditStatus",{},options),
    publishIssueDraft: (body,editorToken)=>request(existingOperations.issuePublish.path,{method:"POST",body,editorToken,operationId:"issuePublish"}).then(value=>validateExisting("issuePublish",value)),
    reconcileIssueDraft: (requestId,editorToken)=>checkedRead("issuePublicationRead",{requestId},{editorToken}),
    readAdvanced(kind,params={},options={}){
      if(!["profiles","trace","trace-quality","test-retention","jobs","job","evidence","effects","samples","alerts"].includes(kind))return Promise.reject(new ConsoleApiError("不支持的高级查询。",{code:"INVALID_ACTION"}));
      return request("/api/healing/advanced/"+kind+"?"+new URLSearchParams(Object.entries(params).filter(([,v])=>v!==undefined&&v!==null).map(([k,v])=>[k,String(v)])).toString(),options);
    },
    writeAdvanced(kind,body){
      if(!["enqueue","zentao-sync","zentao-bug","zentao-retest","radar-register","reconcile-job","cancel-job","reconcile-effect","test-retention/policy","test-retention/decision","trace-quality/merged"].includes(kind))return Promise.reject(new ConsoleApiError("不支持的高级操作。",{code:"INVALID_ACTION"}));
      return request("/api/healing/advanced/"+kind,{method:"POST",body});
    },
    readRepairPolicy: (options = {}) => request(repairPolicyPath, options),
    proposeRepairPolicy: (body, options = {}) => request(repairPolicyPath + "/propose", { ...options, method: "POST", body }),
    decideRepairPolicy: (body, options = {}) => request(repairPolicyPath + "/decision", { ...options, method: "POST", body }),
    async createSession(token) {
      clearSession();
      return request(operations.sessionCreate.path, { method: operations.sessionCreate.method, token });
    },
    async deleteSession() {
      const result = await request(operations.sessionDelete.path, {
        method: operations.sessionDelete.method,
      });
      clearSession();
      return result;
    },
    triggerTask: (body) => idempotentRequest("/api/healing/trigger", body),
    importCiBuild: (body) =>
      idempotentRequest("/api/healing/integrations/jenkins/builds", body),
    readDeliveryEvidence(action, { query, signal } = {}) {
      if (!["deliveryEnvironmentRead", "jenkinsBuildsRead", "jenkinsBuildDetailRead"].includes(action))
        throw new ConsoleApiError("不支持的交付证据读取。", { code: "INVALID_ACTION" });
      return checkedRead(action, query, { signal, acceptSnapshot: () => false });
    },
    async readJenkinsStages({ signal } = {}) {
      const id = "jenkinsStagesRead";
      const { path, method } = existingOperations[id];
      return validateExisting(id, await request(path, { method, signal, operationId: id }));
    },
    getJenkinsJobs: (options = {}) => checkedRead("jenkinsJobsRead", {}, options),
    getJenkinsBuilds: ({ job, source, ...options } = {}) => checkedRead("jenkinsBuildsRead", { job, source }, options),
    getJenkinsBuildDetail: (query, options = {}) => checkedRead("jenkinsBuildDetailRead", query, options),
    getJenkinsRuntime: (view, { job, source, ...options } = {}) => checkedRead("jenkinsRuntimeRead", { view, job, source }, options),
    verifyTask: (id, body) =>
      request(`${taskPath(id)}/verification`, { method: "POST", body }),
    taskAction(id, action, body) {
      if (!["cancel", "retry"].includes(action))
        return Promise.reject(
          new ConsoleApiError("不支持的任务操作。", { code: "INVALID_ACTION" }),
        );
      return action === "retry"
        ? idempotentRequest(`${taskPath(id)}/${action}`, body)
        : request(`${taskPath(id)}/${action}`, { method: "POST", body });
    },
    bulkTaskAction: (body) =>
      idempotentRequest("/api/healing/tasks/bulk", body),
    reconcileTask: (id, body) =>
      idempotentRequest(`${taskPath(id)}/reconcile`, body),
    decideApproval: (id, body) =>
      request(`/api/healing/approvals/${encodeURIComponent(id)}/decision`, {
        method: "POST",
        body,
      }),
    updateRule: (id, body) =>
      request(`/api/healing/rules/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body,
      }),
    updateMonitoring: (body) =>
      request("/api/healing/monitoring", { method: "PUT", body }),
    readMonitoringFindings: ({ namespace, page }, { signal } = {}) =>
      request(findingsPath + "?" + new URLSearchParams({ namespace, page }), {
        signal,
        acceptSnapshot: () => false,
      }),
    repairMonitoringFinding: (id, { sourceId, sourceFingerprint, buildNumber }) =>
      request(`${findingsPath}/${encodeURIComponent(id)}/repair`, {
        method: "POST",
        body: { sourceId, sourceFingerprint, buildNumber },
        acceptSnapshot: () => false,
      }),
    checkMonitoring: () =>
      request("/api/healing/monitoring/check", { method: "POST", body: {} }),
    superagentRooms: () => request("/api/healing/superagent/rooms", { acceptSnapshot: () => false }),
    superagentCreateRoom: (body) => idempotentRequest("/api/healing/superagent/rooms", body, { acceptSnapshot: () => false }),
    superagentMessages: (roomId, since) => request(`/api/healing/superagent/rooms/${encodeURIComponent(roomId)}/messages${since === undefined ? "" : `?since=${since}`}`, { acceptSnapshot: () => false }),
    superagentPostMessage: (roomId, body) => idempotentRequest(`/api/healing/superagent/rooms/${encodeURIComponent(roomId)}/messages`, body, { acceptSnapshot: () => false }),
    superagentAgents: () => request("/api/healing/superagent/agents", { acceptSnapshot: () => false }),
    superagentRuns: () => request("/api/healing/superagent/runs", { acceptSnapshot: () => false }),
    superagentPlans: () => request("/api/healing/superagent/plans", { acceptSnapshot: () => false }),
    superagentPlan: (id) => request(`/api/healing/superagent/plans/${encodeURIComponent(id)}`, { acceptSnapshot: () => false }),
    superagentCreatePlan: (body) => idempotentRequest("/api/healing/superagent/plans", body, { acceptSnapshot: () => false }),
    superagentUpdatePlanNode: (id, key, body) => request(`/api/healing/superagent/plans/${encodeURIComponent(id)}/nodes/${encodeURIComponent(key)}`, { method: "PATCH", body, acceptSnapshot: () => false }),
    superagentCreateRun: (body) => idempotentRequest("/api/healing/superagent/runs", body, { acceptSnapshot: () => false }),
    superagentEvents: (since = 0) => request(`/api/healing/superagent/events?since=${since}`, { acceptSnapshot: () => false }),
    superagentPairingCode: (body) => request("/api/healing/superagent/pairing-codes", { method: "POST", body, acceptSnapshot: () => false }),
    superagentRevokeRuntime: (id) => request(`/api/healing/superagent/runtimes/${encodeURIComponent(id)}/revoke`, { method: "POST", body: {}, acceptSnapshot: () => false }),
    superagentModelConfig: (id) => request(`/api/healing/superagent/agents/${encodeURIComponent(id)}/model-config`, { acceptSnapshot: () => false }),
    superagentPutModelConfig: (id, body) => request(`/api/healing/superagent/agents/${encodeURIComponent(id)}/model-config`, { method: "PUT", body, acceptSnapshot: () => false }),
    superagentRotateKey: (id, body) => request(`/api/healing/superagent/agents/${encodeURIComponent(id)}/key/rotate`, { method: "POST", body, acceptSnapshot: () => false }),
    superagentRevokeKey: (id) => request(`/api/healing/superagent/agents/${encodeURIComponent(id)}/key`, { method: "DELETE", body: {}, acceptSnapshot: () => false }),
    superagentUsage: (id) => request(`/api/healing/superagent/agents/${encodeURIComponent(id)}/usage`, { acceptSnapshot: () => false }),
  };
}
