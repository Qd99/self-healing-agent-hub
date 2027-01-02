import { isJenkinsJobName } from "../../../packages/contract/src/jenkins-workspace.mjs";
import { HealingError } from "./console-store.mjs";
import { jenkinsJobUrl } from "./jenkins-source.mjs";
import { readSecret } from "./secrets.mjs";

const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const receipts = new Map();
const maxReceipts = 200;

export function classifyJenkinsJob(jobName) {
  const name = String(jobName || "").toLowerCase();
  if (
    name === "smallphone-promote-prod" ||
    name === "healing-hub-release" ||
    /(^|[/_-])(prod|release|promote)([/_-]|$)/.test(name)
  )
    return "prod";
  if (
    name === "smallphone-deploy-sit" ||
    /(^|[/_-])(sit|dev|staging)([/_-]|$)/.test(name)
  )
    return "deploy";
  return "verify";
}

export function isHighRiskJenkinsJob(jobName) {
  return classifyJenkinsJob(jobName) === "prod";
}

function invalid(message = "请求字段缺失、格式无效或内容过长。") {
  throw new HealingError(400, "INVALID_REQUEST", message);
}

function remember(requestId, value) {
  receipts.set(requestId, value);
  if (receipts.size > maxReceipts) receipts.delete(receipts.keys().next().value);
}

function originOf(baseUrl) {
  return new URL(baseUrl).origin;
}

function assertSameOrigin(url, origin) {
  const target = new URL(url);
  if (target.origin !== origin || target.username || target.password)
    throw new HealingError(400, "INVALID_REQUEST", "Jenkins 触发目标无效。");
  return target;
}

async function readJson(fetchImpl, url, headers, origin) {
  const target = assertSameOrigin(url, origin);
  const response = await fetchImpl(target.href, {
    method: "GET",
    headers,
    redirect: "error",
  });
  if (response.status === 401 || response.status === 403)
    throw new HealingError(403, "UPSTREAM_FORBIDDEN", "上游限制写触发。");
  if (!response.ok) return null;
  try {
    return await response.json();
  } catch {
    return null;
  }
}

async function postJenkins(fetchImpl, url, headers, origin, body) {
  const target = assertSameOrigin(url, origin);
  const response = await fetchImpl(target.href, {
    method: "POST",
    headers: {
      ...headers,
      ...(body ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
    },
    redirect: "error",
    ...(body ? { body } : {}),
  });
  if (response.status === 401 || response.status === 403)
    throw new HealingError(403, "UPSTREAM_FORBIDDEN", "上游限制写触发。");
  if (response.status >= 400)
    throw new HealingError(502, "UPSTREAM_UNAVAILABLE", "Jenkins 触发未能完成。");
  return {
    status: response.status,
    location: response.headers.get("location") || null,
  };
}

function encodeParameters(parameters) {
  if (parameters == null) return "";
  if (!parameters || typeof parameters !== "object" || Array.isArray(parameters))
    invalid("构建参数无效。");
  const entries = Object.entries(parameters);
  if (entries.length > 20) invalid("构建参数过多。");
  const params = new URLSearchParams();
  for (const [name, value] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name)) invalid("构建参数名无效。");
    if (typeof value !== "string" && typeof value !== "boolean")
      invalid("构建参数值无效。");
    const text = String(value);
    if (text.length > 200) invalid("构建参数值过长。");
    params.set(name, text);
  }
  return params.toString();
}

export function createJenkinsTrigger({
  fetchImpl = globalThis.fetch,
  env = process.env,
  clock = () => new Date(),
} = {}) {
  return {
    classifyJenkinsJob,
    isHighRiskJenkinsJob,
    async trigger({
      body,
      snapshot,
      catalog,
      config,
    }) {
      if (!body || typeof body !== "object" || Array.isArray(body)) invalid();
      const allowed = [
        "requestId",
        "jobName",
        "sourceId",
        "confirm",
        "confirmHighRisk",
        "buildNumber",
        "parameters",
      ];
      if (Object.keys(body).some((key) => !allowed.includes(key))) invalid();
      if (typeof body.requestId !== "string" || !uuid.test(body.requestId))
        invalid("触发请求必须携带 UUID requestId。");
      if (body.confirm !== true) invalid("触发构建需要明确确认。");
      if (!isJenkinsJobName(body.jobName)) invalid("作业名无效。");
      if (
        body.buildNumber !== undefined &&
        (!Number.isSafeInteger(body.buildNumber) || body.buildNumber < 1)
      )
        invalid("构建编号必须为正整数。");
      if (snapshot?.storage?.status !== "ready")
        throw new HealingError(503, "STORE_READ_ONLY", "主存储只读，暂停新的写入。");
      if (snapshot?.capabilities?.importCi !== true)
        throw new HealingError(403, "FORBIDDEN", "当前会话没有 Jenkins 写权限。");
      if (!snapshot?.integrations?.jenkins?.configured)
        throw new HealingError(422, "SOURCE_UNAVAILABLE", "Jenkins 来源未配置。");
      if (
        body.sourceId !== undefined &&
        body.sourceId !== snapshot.integrations.jenkins.sourceId
      )
        throw new HealingError(422, "SOURCE_UNAVAILABLE", "Jenkins 来源未配置或不匹配。");
      const highRisk = isHighRiskJenkinsJob(body.jobName);
      if (highRisk && body.confirmHighRisk !== true)
        throw new HealingError(
          409,
          "HIGH_RISK_CONFIRM_REQUIRED",
          "生产高风险作业需要二次确认。",
        );
      const cached = receipts.get(body.requestId);
      if (cached) {
        if (cached.jobName !== body.jobName || cached.buildNumber !== (body.buildNumber ?? null))
          throw new HealingError(409, "REQUEST_CONFLICT", "同一 requestId 不能改写触发目标。");
        return cached.result;
      }
      if (!catalog || !["ready", "partial"].includes(catalog.state))
        throw new HealingError(
          catalog?.state === "forbidden" ? 403 : 422,
          catalog?.state === "forbidden" ? "FORBIDDEN" : "SOURCE_UNAVAILABLE",
          catalog?.state === "forbidden"
            ? "无权读取 Jenkins 作业目录。"
            : "尚未取得 Jenkins 作业目录，不能触发。",
        );
      const item = (catalog.items ?? []).find((entry) => entry.jobName === body.jobName);
      if (!item)
        throw new HealingError(400, "INVALID_REQUEST", "目标作业不在已验证的 Jenkins 目录中。");
      if (!config?.baseUrl)
        throw new HealingError(422, "SOURCE_UNAVAILABLE", "Jenkins 来源未配置。");
      const headers = { Accept: "application/json" };
      if (config.usernameEnv || config.tokenEnv) {
        const user = readSecret(env, config.usernameEnv);
        const token = readSecret(env, config.tokenEnv);
        if (!user || !token)
          throw new HealingError(422, "SOURCE_UNAVAILABLE", "Jenkins 读取凭据未配置。");
        headers.Authorization = "Basic " + Buffer.from(`${user}:${token}`).toString("base64");
      }
      const origin = originOf(config.baseUrl);
      const jobUrl = jenkinsJobUrl(config.baseUrl, body.jobName.split("/"));
      const crumb = await readJson(
        fetchImpl,
        config.baseUrl + "crumbIssuer/api/json",
        headers,
        origin,
      ).catch((error) => {
        if (error.code === "UPSTREAM_FORBIDDEN") throw error;
        return null;
      });
      if (crumb?.crumbRequestField && crumb?.crumb) {
        headers[crumb.crumbRequestField] = crumb.crumb;
      }
      const encoded = encodeParameters(body.parameters);
      let posted;
      if (body.buildNumber) {
        try {
          posted = await postJenkins(
            fetchImpl,
            `${jobUrl}${body.buildNumber}/replay/run`,
            headers,
            origin,
            encoded,
          );
        } catch (error) {
          if (error.code === "UPSTREAM_FORBIDDEN") throw error;
          posted = await postJenkins(
            fetchImpl,
            jobUrl + (encoded ? "buildWithParameters" : "build") + (encoded ? `?${encoded}` : ""),
            headers,
            origin,
            encoded,
          );
        }
      } else {
        posted = await postJenkins(
          fetchImpl,
          jobUrl + (encoded ? "buildWithParameters" : "build") + (encoded ? `?${encoded}` : ""),
          headers,
          origin,
          encoded,
        );
      }
      const result = {
        outcome: "triggered",
        jobName: body.jobName,
        requestId: body.requestId,
        highRisk,
        rerunOf: body.buildNumber ?? null,
        queuedAt: new Date(clock()).toISOString(),
        upstreamStatus: posted.status,
      };
      remember(body.requestId, {
        jobName: body.jobName,
        buildNumber: body.buildNumber ?? null,
        result,
      });
      return result;
    },
  };
}
