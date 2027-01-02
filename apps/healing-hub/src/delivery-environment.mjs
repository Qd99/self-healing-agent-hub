import { isDeepStrictEqual } from "node:util";
import { isHttpsOrLoopbackHttp } from "../../../packages/framework/src/network.mjs";
import { argoEnvironment } from "../../../packages/contract/src/console-p1.mjs";
import { isGithubWorkspaceRepo } from "../../../packages/contract/src/validate.mjs";
import { createJsonReader } from "./bounded-json.mjs";
import { ConsoleError } from "./console-config.mjs";
import { observedInstant, readDeliveryReceipts } from "./delivery-receipts.mjs";
import { readSecret } from "./secrets.mjs";

const fail = (status, code, message) => { throw new ConsoleError(status, code, message); };
const invalid = () => fail(400, "ARGO_INVALID_QUERY", "环境查询参数无效。");
const configError = () => fail(422, "ARGO_CONFIG_INVALID", "环境只读连接配置不完整或存在重复绑定。");
const wrongApp = () => fail(409, "ARGO_BINDING_MISMATCH", "应用、来源或部署目标与项目配置不符。");
const hasText = (s, limit) => typeof s === "string" && s.trim().length > 0 && s.length <= limit;
const name = (s) => typeof s === "string" && /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/.test(s);
const commit = (s) => typeof s === "string" && /^[a-f0-9]{40}$/i.test(s) ? s.toLowerCase() : null;
const noSources = (source) => source === undefined || (Array.isArray(source) && source.length === 0);

function parseBindings(raw) {
  if (raw === undefined || raw === "") return [];
  let bindings;
  try { bindings = JSON.parse(raw); } catch { return null; }
  if (!Array.isArray(bindings) || bindings.length > argoEnvironment.maxBindings) return null;
  const keys = new Set();
  for (const b of bindings) {
    if (!b || !hasText(b.projectId, 512) || !isGithubWorkspaceRepo(b.repo) ||
      ![b.environment, b.application, b.applicationNamespace, b.argoProject, b.destinationNamespace].every(name) ||
      !hasText(b.sourceRepo, 2048) ||
      !(name(b.destinationName) && b.destinationServer === undefined ||
        hasText(b.destinationServer, 2048) && b.destinationName === undefined)) return null;
    const key = JSON.stringify([b.projectId, b.repo, b.environment]);
    if (keys.has(key)) return null;
    keys.add(key);
  }
  return bindings;
}

function originFor(raw) {
  if (!URL.canParse(raw)) return null;
  const url = new URL(raw);
  return isHttpsOrLoopbackHttp(url) && [url.origin, url.origin + "/"].includes(raw) ? url.origin : null;
}

function targetMatches(destination, b) {
  return destination?.namespace === b.destinationNamespace &&
    (b.destinationName
      ? destination.name === b.destinationName && !destination.server
      : destination.server === b.destinationServer && !destination.name);
}

function belongsToProject(sourceRepo, repo) {
  // A GitOps repository can have a commit with the same spelling as an application SHA.
  const path = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^?#\s]+)$/i.exec(sourceRepo)?.[1];
  if (!path) return false;
  const normalized = path.replace(/\/$/, "").replace(/\.git$/i, "");
  return isGithubWorkspaceRepo(normalized) && normalized.toLowerCase() === repo.toLowerCase();
}

const observedState = (value, values) => values.includes(value) ? value : null;
function projectObservation(app, binding, observedAt) {
  const b = binding, spec = app?.spec, status = app?.status, compared = status?.sync?.comparedTo;
  if (app?.metadata?.name !== b.application || app.metadata.namespace !== b.applicationNamespace ||
    spec?.project !== b.argoProject || !noSources(spec.sources) || spec.source?.repoURL !== b.sourceRepo ||
    !targetMatches(spec.destination, b) || !noSources(status?.sync?.revisions)) wrongApp();
  // Argo can retain an earlier comparison while reconciling a changed Application spec.
  if (compared && (!noSources(compared.sources) || !isDeepStrictEqual(compared.source, spec.source) ||
    !targetMatches(compared.destination, b) ||
    !isDeepStrictEqual(compared.ignoreDifferences ?? [], spec.ignoreDifferences ?? []))) wrongApp();
  const resources = (Array.isArray(status?.resources) ? status.resources : [])
    .filter(r => r?.namespace === b.destinationNamespace && name(r.name) &&
      typeof r.kind === "string" && /^[A-Za-z][A-Za-z0-9]{0,79}$/.test(r.kind))
    .map(r => ({ kind: r.kind, name: r.name, namespace: r.namespace,
      sync: observedState(r.status, argoEnvironment.sync), health: observedState(r.health?.status, argoEnvironment.health) }));
  const history = (Array.isArray(status?.history) ? status.history : [])
    .filter(h => Number.isSafeInteger(h?.id) && h.id >= 0 && noSources(h.sources) &&
      h.source?.repoURL === b.sourceRepo && commit(h.revision) && observedInstant(h.deployedAt))
    .map(h => ({ id: h.id, revision: commit(h.revision), deployedAt: observedInstant(h.deployedAt) }))
    .sort((a, b) => b.id - a.id);
  return {
    projectId: b.projectId, repo: b.repo, environment: b.environment, application: b.application,
    applicationNamespace: b.applicationNamespace, destinationNamespace: b.destinationNamespace,
    comparisonVerified: Boolean(compared), instanceCreatedAt: observedInstant(app.metadata.creationTimestamp),
    deploymentPending: Boolean(app.operation) || ["Running", "Terminating"].includes(status?.operationState?.phase),
    observedAt, reconciledAt: observedInstant(status?.reconciledAt), matchesProjectRepo: belongsToProject(b.sourceRepo, b.repo),
    revision: commit(status?.sync?.revision), sync: observedState(status?.sync?.status, argoEnvironment.sync),
    health: observedState(status?.health?.status, argoEnvironment.health),
    resources: resources.slice(0, argoEnvironment.maxResources), resourcesTruncated: resources.length > argoEnvironment.maxResources,
    history: history.slice(0, argoEnvironment.maxHistory), historyTruncated: history.length > argoEnvironment.maxHistory,
  };
}

export function createDeliveryEnvironmentRead({ env, fetchImpl, clock, currentProject }) {
  const bindings = parseBindings(env.HUB_ARGOCD_BINDINGS), origin = originFor(env.HUB_ARGOCD_ORIGIN);
  let token = "";
  if (bindings?.length) {
    try { token = readSecret(env, "HUB_ARGOCD_READ_TOKEN"); } catch { /* Keep the optional connection unavailable. */ }
  }
  async function assertScope(projectId, repo) {
    const project = await currentProject();
    if (projectId !== project.id || repo !== project.repo)
      fail(409, "ARGO_PROJECT_CHANGED", "当前项目已变化，请刷新后重新选择环境。");
  }
  return async function readEnvironment(params) {
    const { projectId, repo, environment } = Object.fromEntries(params);
    if (params.size !== (environment === undefined ? 2 : 3) ||
      !hasText(projectId, 512) || !isGithubWorkspaceRepo(repo) ||
      (environment !== undefined && !name(environment))) invalid();
    await assertScope(projectId, repo);
    if (!bindings) configError();
    const scoped = bindings.filter(b => b.projectId === projectId && b.repo === repo);
    if (environment === undefined) return { projectId, repo, environments: scoped.map(b => b.environment) };
    const binding = scoped.find(b => b.environment === environment);
    if (!binding) fail(404, "ARGO_ENVIRONMENT_UNKNOWN", "当前项目没有此环境绑定。");
    if (!origin || !token) configError();
    const url = new URL("/api/v1/applications/" + binding.application, origin);
    url.searchParams.set("appNamespace", binding.applicationNamespace);
    url.searchParams.set("project", binding.argoProject);
    const reader = createJsonReader({ fetchImpl, origin, classifyHttpStatus: true, timeoutMs: 8000,
      headers: { Accept: "application/json", Authorization: "Bearer " + token } });
    try {
      const { data } = await reader.get(url);
      const now = clock();
      const observation = projectObservation(data, binding, new Date(now).toISOString());
      if (token.length >= 4 && JSON.stringify(observation).includes(token))
        fail(502, "ARGO_INVALID_OBSERVATION", "应用返回的字段无法安全展示。");
      const receipts = await readDeliveryReceipts(binding, now);
      await assertScope(projectId, repo);
      return { ...observation, receipts };
    } catch (error) {
      if (error.upstreamStatus === 401 || error.upstreamStatus === 403)
        fail(502, "ARGO_AUTH_REQUIRED", "Argo CD 拒绝只读访问，请检查凭据与应用权限。");
      if (error.upstreamStatus === 404)
        fail(404, "ARGO_APPLICATION_NOT_FOUND", "Argo CD 未返回此应用，请检查绑定与可见范围。");
      throw error;
    } finally { reader.close(); }
  };
}
