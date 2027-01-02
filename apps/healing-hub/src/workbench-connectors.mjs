/** Bounded server-configured, read-only integrations. Remote content is data, never authorization. */
import { createHash } from "node:crypto";
import { isIPv4 } from "node:net";
import { isHttpsOrLoopbackHttp } from "../../../packages/framework/src/network.mjs";
import { createJsonReader, upstreamError } from "./bounded-json.mjs";
import {
  githubWorkspace,
  isGithubWorkspaceRepo,
} from "../../../packages/contract/src/validate.mjs";
import { HealingError } from "./console-store.mjs";
import { normalizeMonitoringConfig } from "../../console/public/monitoring-model.js";
import { grafanaCatalog } from "./grafana-connection.mjs";
import { readSecret } from "./secrets.mjs";
const fail = (status, code, message) => {
  throw new HealingError(status, code, message);
};
const invalid = () => fail(400, "INVALID_WORKBENCH_QUERY", "查询参数无效。");
const unavailable = () =>
  fail(422, "WORKBENCH_UNCONFIGURED", "此数据源尚未配置或未启用。");
const sha = (v) => typeof v === "string" && /^[a-f0-9]{40}$/i.test(v);
// A GitHub issue carries up to 65536 characters of body, so a 20-item page
// legitimately exceeds the reader's default 256 KiB. GitHub caps a body at
// 65536 bytes, which keeps this budget bounded rather than open-ended.
const githubMaxBytes = 1048576;
export const digest = (v) =>
  createHash("sha256").update(JSON.stringify(v)).digest("hex");
const pos = (v, max = 1000000000) => {
  if (
    !/^[1-9][0-9]*$/.test(String(v)) ||
    !Number.isSafeInteger(Number(v)) ||
    Number(v) > max
  )
    invalid();
  return Number(v);
};
function list(v) {
  if (!Array.isArray(v)) fail(502, "UPSTREAM_FORMAT", "上游返回格式无效。");
  return v;
}
function baseUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    unavailable();
  }
  if (u.username || u.password || u.search || u.hash || !isHttpsOrLoopbackHttp(u))
    unavailable();
  return u.href.replace(/\/$/, "");
}
const endpoint = (base, path) => new URL(base.replace(/\/$/, "") + path);
function monitoringTransport(raw = "") {
  if (typeof raw !== "string") return { mode: "invalid" };
  const value = raw.trim();
  if (!value) return { mode: "grafana" };
  // Check the authority before URL normalization can erase userinfo or dot segments.
  if (
    !/^https?:\/\/(?:[a-z0-9._-]+|\[[a-f0-9:.]+\])(?::\d+)?\/?$/i.test(value) ||
    !URL.canParse(value)
  )
    return { mode: "invalid" };
  const url = new URL(value);
  const clusterIp = isIPv4(url.hostname) &&
    /^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/.test(url.hostname);
  if (!isHttpsOrLoopbackHttp(url) && !clusterIp) return { mode: "invalid" };
  return { mode: "direct", origin: url.origin };
}
const isLabelMap = (v) =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const nextPage = (link) => typeof link === "string" && /rel="next"/.test(link);
function githubPageRows(data) {
  const rows = list(data);
  if (rows.length > githubWorkspace.pageSize)
    fail(502, "UPSTREAM_FORMAT", "GitHub 返回的记录数超出当前页范围。");
  return rows;
}
function matchesIssue(x, repo, base) {
  const matches = (value, expected) =>
    value === undefined ||
    (typeof value === "string" && value.toLowerCase() === expected.toLowerCase());
  return !x.pull_request &&
    matches(x.repository?.full_name, repo) &&
    matches(x.repository_url, base) &&
    matches(x.url, `${base}/issues/${x.number}`) &&
    matches(x.html_url, `https://github.com/${repo}/issues/${x.number}`);
}
function milestoneDueAt(value) {
  if (typeof value !== "string" ||
      !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value))
    return null;
  // Date rolls impossible days into the next month. Check before applying the offset.
  const day = value.slice(0, 10);
  return new Date(day).toJSON()?.startsWith(day) ? new Date(value).toJSON() : null;
}
export function createWorkbenchConnectors({
  env = process.env,
  fetchImpl = globalThis.fetch,
  grafanaFetch = fetchImpl,
  grafanaAllowedOrigins = [],
  grafanaToken = "",
  clock = Date.now,
} = {}) {
  // Tokens may live in a 0600 file instead of the environment; both are read
  // once so a per-request path never touches the filesystem.
  const githubToken = readSecret(env, "HUB_GITHUB_READ_TOKEN");
  const zentaoToken = readSecret(env, "HUB_ZENTAO_TOKEN");
  const transport = monitoringTransport(env.HUB_PROMETHEUS_ORIGIN);
  let lastIssuePage;
  function clean(v, max = 4000) {
    let s = typeof v === "string" ? v : "";
    for (const secret of [githubToken, zentaoToken, grafanaToken])
      if (typeof secret === "string" && secret.length >= 4)
        s = s.split(secret).join("[REDACTED]");
    return s
      .replace(
        /\b(?:gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,})\b/g,
        "[REDACTED]",
      )
      .replace(
        /(authorization\s*[:=]\s*bearer\s+|(?:api[_-]?key|password|token|secret)\s*[:=]\s*)[^\s,;]+/gi,
        "$1[REDACTED]",
      )
      .slice(0, max);
  }
  const result = (source, data) => ({
    source,
    observedAt: new Date(clock()).toISOString(),
    ...data,
  });
  function github(snapshot, maxTimeoutMs, request = fetchImpl) {
    if (env.HUB_GITHUB_READ_ENABLED !== "1") unavailable();
    const repo = snapshot.project.repo;
    if (!isGithubWorkspaceRepo(repo)) invalid();
    const headers = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "self-healing-agent-hub",
    };
    if (githubToken) headers.Authorization = "Bearer " + githubToken;
    const reader = createJsonReader({
      origin: "https://api.github.com",
      headers,
      fetchImpl: request,
      maxBytes: githubMaxBytes,
      maxTimeoutMs,
      classifyHttpStatus: (status) => [401, 403, 404, 429].includes(status),
    });
    let quota = null,
      rateError;
    return {
      repo,
      base: "https://api.github.com/repos/" + repo,
      close: reader.close,
      async get(url, options) {
        if (rateError) throw rateError;
        try {
          const response = await reader.get(url, options);
          if (!rateError) quota = response.rateLimit ?? quota;
          return response;
        } catch (error) {
          const status = error.upstreamStatus;
          if (status === 429 || (status === 403 && error.rateLimitHint)) {
            quota = error.rateLimit;
            rateError = new HealingError(
              429,
              "GITHUB_RATE_LIMITED",
              "GitHub 已限制读取频率，请稍后刷新。",
            );
            throw rateError;
          }
          if (status === 401 || status === 403)
            fail(
              403,
              "GITHUB_FORBIDDEN",
              "GitHub 拒绝读取，请检查只读凭据、仓库权限或限流。",
            );
          if (status === 404)
            fail(
              404,
              "GITHUB_NOT_VISIBLE",
              "GitHub 资源不存在或对当前凭据不可见。",
            );
          throw error;
        }
      },
      describe(data) {
        const value = result("github", data);
        return {
          ...value,
          sync: {
            sourceInstanceId: "github:" + repo,
            observedAt: value.observedAt,
            scope: githubWorkspace.scope,
            rateLimit: quota,
            ...(rateError ? { rateLimited: true } : {}),
          },
        };
      },
    };
  }
  const summary = (x) => {
    if (!Number.isSafeInteger(x?.number) || x.number < 1)
      fail(502, "UPSTREAM_FORMAT", "GitHub 编号无效。");
    return {
      number: x.number,
      title: clean(x.title, 300),
      state: ["open", "closed"].includes(x.state) ? x.state : "unknown",
      author: clean(x.user?.login, 100),
      updatedAt: clean(x.updated_at, 80),
      comments:
        Number.isSafeInteger(x.comments) && x.comments >= 0 ? x.comments : null,
      labels: (Array.isArray(x.labels) ? x.labels : [])
        .slice(0, 40)
        .map((l) => clean(l?.name, 100)),
    };
  };
  function completeIssueHash(x) {
    if (!["open", "closed"].includes(x.state) || typeof x.title !== "string" ||
        !(typeof x.body === "string" || x.body === null) ||
        clean(x.title, 300) !== x.title || clean(x.body, 24000) !== (x.body ?? "")) return undefined;
    return digest([x.title, x.body, x.state]);
  }
  async function githubList(snapshot, p, kind) {
    const page = pos(p.get("page") || 1, githubWorkspace.maxPage),
      state = p.get("state") || "open";
    if (!["all", "open", "closed"].includes(state)) invalid();
    const issues = kind === "issue";
    const { repo, base, get, close, describe } = github(
      snapshot,
      issues ? githubWorkspace.issueListReadTimeoutMs : undefined,
      issues ? fetchIssue : fetchImpl,
    );
    try {
      const url = endpoint(base, kind === "pr" ? "/pulls" : "/issues");
      url.search = new URLSearchParams({
        state,
        page: String(page),
        per_page: String(githubWorkspace.pageSize),
        sort: "updated",
        direction: "desc",
      }).toString();
      const cached =
        issues && lastIssuePage?.url === url.href ? lastIssuePage : null;
      const { data, link, etag, notModified } = await get(url, {
        etag: cached?.etag,
      });
      if (notModified) return describe(cached.value);
      // GitHub issues pages include PRs. Do not claim filtered totals.
      const rows = githubPageRows(data);
      if (issues && rows.some(row => !row?.pull_request && (!row || !matchesIssue(row, repo, base))))
        fail(502, "UPSTREAM_FORMAT", "GitHub 需求与当前仓库不一致。");
      const value = {
        page,
        pageSize: githubWorkspace.pageSize,
        hasMore: nextPage(link),
        items: rows
          .filter((x) => kind === "pr" || !x?.pull_request)
          .map((x) => ({
            ...summary(x),
            kind,
            ...(kind === "pr"
              ? {
                  draft: x.draft === true,
                  headSha: sha(x.head?.sha) ? x.head.sha : null,
                  headRef: clean(x.head?.ref, 200),
                  baseRef: clean(x.base?.ref, 200),
                }
              : { contractHash: completeIssueHash(x) }),
          })),
      };
      if (issues) {
        // A 304 can omit Link. Only reuse a short final page whose
        // unfiltered rows would change if another page became available.
        lastIssuePage =
          !value.hasMore &&
          rows.length < value.pageSize &&
          etag &&
          etag.length <= 256
            ? { url: url.href, etag, value }
            : undefined;
      }
      return describe(value);
    } finally {
      close();
    }
  }
  function issueContent(x, kind = "issue") {
    return {
      ...summary(x),
      kind,
      body: clean(x.body, 24000),
      bodyTruncated: typeof x.body === "string" && x.body.length > 24000,
      bodyRedacted:
        clean(x.body, 24000) !== (x.body ?? "").slice(0, 24000) ||
        clean(x.title, 300) !== x.title,
      contractHash: digest([x.title, x.body, x.state]),
    };
  }
  async function issueSource(snapshot, number) {
    number = pos(number);
    const { repo, base, get, close } = github(snapshot, undefined, fetchIssue);
    try {
      const { data } = await get(endpoint(base, "/issues/" + number));
      if (data?.number !== number || !matchesIssue(data, repo, base))
        fail(404, "WORKBENCH_NOT_FOUND", "未找到对应需求。");
      if (
        typeof data.title !== "string" ||
        !(data.body === null || typeof data.body === "string")
      )
        fail(502, "UPSTREAM_FORMAT", "GitHub 正文格式无效。");
      return { item: issueContent(data) };
    } finally {
      close();
    }
  }
  async function fetchIssue(url, options) {
    const response = await fetchImpl(url, options);
    if (response.ok && response.url && response.url !== url) {
      void response.body?.cancel().catch(() => {});
      throw upstreamError();
    }
    return response;
  }
  async function issue(snapshot, number, page = 1, kind = "issue", maxNumber) {
    number = pos(number, maxNumber);
    page = pos(page, githubWorkspace.maxPage);
    const { repo, base, get, close, describe } = github(
      snapshot,
      undefined,
      kind === "issue" ? fetchIssue : fetchImpl,
    );
    const pageSize = githubWorkspace.pageSize;
    // Only use Link as a coverage hint. Requests always use local paths.
    const firstPage = async (path) => {
      const url = endpoint(base, path);
      url.searchParams.set("per_page", String(pageSize));
      const { data, link } = await get(url);
      const rows = list(data);
      return {
        rows: rows.slice(0, pageSize),
        hasMore: nextPage(link) || rows.length > pageSize,
      };
    };
    // A read-only projection may degrade one sub-resource; it must never turn a
    // missing answer into a pass. Each failure is reported by its own state.
    const optional = async (read) => {
      try {
        return { value: await read(), state: "ready" };
      } catch {
        return { value: null, state: "unavailable" };
      }
    };
    try {
      const { data: x } = await get(
        endpoint(base, (kind === "pr" ? "/pulls/" : "/issues/") + number),
      );
      if (x?.number !== number || (kind === "issue" && !matchesIssue(x, repo, base)))
        fail(404, "WORKBENCH_NOT_FOUND", "未找到对应需求或 PR。");
      if (
        typeof x.title !== "string" ||
        !(x.body === null || typeof x.body === "string")
      )
        fail(502, "UPSTREAM_FORMAT", "GitHub 正文格式无效。");
      const u = endpoint(base, "/issues/" + number + "/comments");
      u.search = new URLSearchParams({
        page: String(page),
        per_page: String(pageSize),
      }).toString();
      const [{ data: comments, link }, baseline] = await Promise.all([
        get(u),
        kind === "issue"
          ? get(
              endpoint(
                base,
                "/commits/" +
                  encodeURIComponent(snapshot.project.defaultBranch),
              ),
            )
          : null,
      ]);
      if (kind === "issue" && !sha(baseline?.data?.sha))
        fail(502, "UPSTREAM_FORMAT", "无法确认仓库基线。");
      const baselineSha = baseline ? baseline.data.sha.toLowerCase() : null;
      const item = {
        ...issueContent(x, kind),
        baselineSha,
        ...(kind === "pr"
          ? {
              draft: typeof x.draft === "boolean" ? x.draft : null,
              merged: typeof x.merged === "boolean" ? x.merged : null,
              headSha: sha(x.head?.sha) ? x.head.sha.toLowerCase() : null,
              baseRef: clean(x.base?.ref, 200),
            }
          : {}),
      };
      if (kind === "issue") {
        item.assignees = (Array.isArray(x.assignees) ? x.assignees : [])
          .slice(0, 40)
          .map((a) => clean(a?.login, 100).trim())
          .filter(Boolean);
        item.labels = item.labels.filter((label) => label.trim());
        item.milestoneDueAt = milestoneDueAt(x.milestone?.due_on);
      } else if (kind === "pr") {
        // A PR may have been merged into a predecessor branch. Bind the GitHub
        // merge receipt to the configured repository's actual default branch
        // and prove that exact merge commit is reachable from its observed tip.
        const branch = snapshot.project.defaultBranch;
        if (item.merged && item.state === "closed" && item.headSha && branch &&
            x.base?.ref === branch && x.base.repo?.default_branch === branch &&
            x.base.repo?.full_name?.toLowerCase() === repo.toLowerCase() && sha(x.merge_commit_sha)) {
          const mergeSha = x.merge_commit_sha.toLowerCase();
          try {
            item.defaultBranchMerge = null;
            const { data: tip } = await get(endpoint(base, "/commits/" + encodeURIComponent(branch)));
            if (!sha(tip?.sha)) fail(502, "UPSTREAM_FORMAT", "无法确认主干提交。");
            const tipSha = tip.sha.toLowerCase();
            let reachable = tipSha === mergeSha;
            if (!reachable) {
              const comparison = endpoint(base, "/compare/" + mergeSha + "..." + tipSha);
              comparison.searchParams.set("per_page", "1");
              const { data } = await get(comparison);
              if (!["ahead", "behind", "diverged", "identical"].includes(data?.status) ||
                  !sha(data.base_commit?.sha) || !sha(data.merge_base_commit?.sha))
                fail(502, "UPSTREAM_FORMAT", "主干比较结果不完整。");
              reachable = data.status === "ahead" && data.base_commit.sha === mergeSha &&
                data.merge_base_commit.sha === mergeSha;
            }
            if (reachable) item.defaultBranchMerge = { repo, branch, headSha: item.headSha, mergeSha, tipSha };
          } catch (error) {
            item.defaultBranchMergeError = ["GITHUB_FORBIDDEN", "GITHUB_NOT_VISIBLE", "GITHUB_RATE_LIMITED"].includes(error.code)
              ? error.code : "UPSTREAM_UNAVAILABLE";
          }
        }
        const reviews = await optional(async () => {
          const { rows, hasMore } = await firstPage(`/pulls/${number}/reviews`);
          return {
            items: rows.map((v) => ({
              id: Number.isSafeInteger(v?.id) ? v.id : null,
              author: clean(v?.user?.login, 100),
              state: githubWorkspace.reviews.includes(v?.state)
                ? v.state
                : "unknown",
              body: clean(v?.body, 4000),
              submittedAt: clean(v?.submitted_at || v?.submittedAt, 80),
            })),
            hasMore,
          };
        });
        const filesRead = optional(async () => {
          const { rows, hasMore } = await firstPage(`/pulls/${number}/files`);
          return {
            items: rows.map((v) => ({
              filename: clean(v?.filename, 400),
              status: githubWorkspace.files.includes(v?.status)
                ? v.status
                : "unknown",
              additions:
                Number.isSafeInteger(v?.additions) && v.additions >= 0
                  ? v.additions
                  : null,
              deletions:
                Number.isSafeInteger(v?.deletions) && v.deletions >= 0
                  ? v.deletions
                  : null,
            })),
            hasMore:
              hasMore ||
              (Number.isSafeInteger(x.changed_files) &&
                x.changed_files > rows.length),
          };
        });
        // Checks belong to one commit. A run for an older head must not be shown
        // as the verdict for the current head.
        const checksRead = item.headSha
          ? optional(async () => {
              const r = endpoint(
                base,
                "/commits/" + encodeURIComponent(item.headSha) + "/check-runs",
              );
              r.search = new URLSearchParams({
                per_page: String(pageSize),
                filter: "latest",
              }).toString();
              const { data, link: checkLink } = await get(r);
              const rows = list(data?.check_runs);
              const runs = rows.filter(
                (v) =>
                  sha(v?.head_sha) && v.head_sha.toLowerCase() === item.headSha,
              );
              const hasNext = nextPage(checkLink);
              const reported = data.total_count;
              // A count can't describe this HEAD when a row doesn't, or when
              // GitHub reports a next page but the count claims there isn't one.
              const total =
                runs.length === rows.length &&
                Number.isSafeInteger(reported) &&
                reported >= rows.length &&
                (!hasNext || reported > rows.length)
                  ? reported
                  : null;
              const items = runs.slice(0, pageSize).map((v) => ({
                id: Number.isSafeInteger(v?.id) ? v.id : null,
                name: clean(v?.name, 200),
                status: githubWorkspace.checkStatuses.includes(v?.status)
                  ? v.status
                  : "unknown",
                conclusion: githubWorkspace.checkConclusions.includes(
                  v?.conclusion,
                )
                  ? v.conclusion
                  : null,
                headSha: item.headSha,
              }));
              return {
                items,
                total,
                truncated: total === null || total > items.length,
              };
            })
          : { value: null, state: "unbound" };
        const [files, checks] = await Promise.all([filesRead, checksRead]);
        item.reviews = reviews.value?.items ?? [];
        item.reviewsState = reviews.state;
        item.reviewsHasMore = reviews.value?.hasMore ?? false;
        item.files = files.value?.items ?? [];
        item.filesHasMore = files.value?.hasMore ?? false;
        item.filesState = files.state;
        item.checks = checks.value?.items ?? [];
        item.checksTotal = checks.value?.total ?? null;
        item.checksState = checks.state;
        item.checksTruncated = checks.value?.truncated ?? false;
      }
      return describe({
        item,
        page,
        hasMore: nextPage(link),
        comments: githubPageRows(comments).map((c) => ({
          id: c.id,
          author: clean(c.user?.login, 100),
          body: clean(c.body, 8000),
          at: clean(c.updated_at || c.created_at, 80),
        })),
      });
    } finally {
      close();
    }
  }
  async function zentao(p) {
    if (
      env.HUB_ZENTAO_ENABLED !== "1" ||
      !zentaoToken ||
      !env.HUB_ZENTAO_BASE_URL ||
      !env.HUB_ZENTAO_PRODUCT_ID
    )
      unavailable();
    const base = baseUrl(env.HUB_ZENTAO_BASE_URL),
      product = pos(env.HUB_ZENTAO_PRODUCT_ID),
      page = pos(p.get("page") || 1, 100),
      api = env.HUB_ZENTAO_API_VERSION || "v1";
    if (!["v1", "v2"].includes(api)) unavailable();
    const u = endpoint(
      base,
      "/api.php/" + api + "/products/" + product + "/testcases",
    );
    u.search = new URLSearchParams(
      api === "v2"
        ? { pageID: String(page), recPerPage: "20" }
        : { page: String(page), limit: "20" },
    ).toString();
    const reader = createJsonReader({
      origin: u.origin,
      headers: { Accept: "application/json", Token: zentaoToken },
      fetchImpl,
    });
    try {
      const { data } = await reader.get(u);
      if (data?.status === "fail")
        fail(502, "UPSTREAM_FORMAT", "禅道拒绝查询。");
      const rows = list(data?.testcases),
        actual = Number(data.page ?? data.pageID ?? page);
      if (actual !== page || rows.length > 20)
        fail(502, "UPSTREAM_PAGING", "禅道未按约定分页，请核对 API 版本。");
      const positive = (v) =>
        /^[1-9][0-9]*$/.test(String(v)) && Number.isSafeInteger(Number(v))
          ? Number(v)
          : null;
      const total =
        positive(data.total) ?? (String(data.total) === "0" ? 0 : null);
      return result("zentao", {
        page,
        pageSize: 20,
        product,
        total,
        hasMore: total === null ? rows.length === 20 : page * 20 < total,
        items: rows.map((x) => ({
          id: pos(x.id),
          title: clean(x.title, 400),
          version: positive(x.version),
          story: positive(x.story),
          status: clean(x.status, 80),
          type: clean(x.type, 80),
          priority: clean(String(x.pri ?? ""), 20),
        })),
      });
    } finally {
      reader.close();
    }
  }
  function monitoringSource(m, p, kind) {
    const allowed = new Set(kind === "panels" ? ["namespace", "dashboard"] :
      kind === "metrics" ? ["namespace", "metric", "range"] : ["namespace"]);
    for (const [key, value] of p) if (!allowed.delete(key) || !value) invalid();
    const headers = { Accept: "application/json" };
    if (kind !== "panels") {
      if (transport.mode === "invalid") unavailable();
      if (transport.mode === "direct") return { origin: transport.origin, headers, fetchImpl };
    }
    const origin = new URL(m.grafana.baseUrl).origin;
    if (!grafanaAllowedOrigins.includes(origin)) unavailable();
    if (grafanaToken) headers.Authorization = "Bearer " + grafanaToken;
    if (m.grafana.orgId !== undefined)
      headers["X-Grafana-Org-Id"] = String(m.grafana.orgId);
    return { origin, headers, fetchImpl: grafanaFetch };
  }
  async function grafanaProxy(reader, m) {
    const base = m.grafana.baseUrl,
      uid = encodeURIComponent(m.datasource.uid);
    const { data: ds } = await reader.get(
      endpoint(base, "/api/datasources/uid/" + uid),
    );
    if (
      ds?.uid !== m.datasource.uid ||
      ds.type !== "prometheus" ||
      (m.datasource.name && ds.name !== m.datasource.name)
    )
      fail(422, "DATASOURCE_MISMATCH", "Grafana 数据源身份不匹配。");
    return base + "/api/datasources/proxy/uid/" + uid;
  }
  async function panels(reader, snapshot, m, namespace, uid) {
    const catalog = grafanaCatalog(env.HUB_GRAFANA_CATALOG_JSON, snapshot.project, m, namespace);
    if (!catalog) fail(422, "CATALOG_UNCONFIGURED", "仪表盘目录配置无效。");
    if (!catalog.dashboards.has(uid)) invalid();
    const base = m.grafana.baseUrl;
    const { data } = await reader.get(endpoint(base, "/api/dashboards/uid/" + encodeURIComponent(uid)));
    if (data?.dashboard?.uid !== uid || !Array.isArray(data.dashboard.panels))
      fail(502, "UPSTREAM_FORMAT", "Grafana 仪表盘身份或面板清单无效。");
    const slug = typeof data.meta?.slug === "string" && /^[a-z0-9_-]{1,120}$/i.test(data.meta.slug)
      ? data.meta.slug : uid;
    const items = [];
    const ids = new Set();
    let truncated = false;
    const pending = [...data.dashboard.panels].reverse();
    while (pending.length) {
      const panel = pending.pop();
      if (!panel || !Number.isSafeInteger(panel.id) || panel.id <= 0 || ids.has(panel.id))
        fail(502, "UPSTREAM_FORMAT", "Grafana 面板清单无效。");
      ids.add(panel.id);
      if (panel.type === "row") {
        if (Array.isArray(panel.panels)) for (let i = panel.panels.length - 1; i >= 0; i--) pending.push(panel.panels[i]);
        continue;
      }
      if (items.length === 200) { truncated = true; break; }
      items.push({ id: panel.id, title: clean(panel.title, 160), type: clean(panel.type, 60),
        canEmbed: catalog.dashboards.get(uid).includes(panel.id) });
    }
    const datasources = [];
    for (const [id, type] of catalog.datasources) {
      try {
        const { data: ds } = await reader.get(endpoint(base, "/api/datasources/uid/" + encodeURIComponent(id)));
        if (ds?.uid !== id || ds.type !== type ||
            (id === m.datasource.uid && m.datasource.name && ds.name !== m.datasource.name))
          fail(422, "DATASOURCE_MISMATCH", "Grafana 数据源身份不匹配。");
        datasources.push({ uid: id, type, name: clean(ds.name, 160), state: "ready" });
      } catch (error) {
        if (id === m.datasource.uid) throw error;
        const denied = error.upstreamStatus === 401 || error.upstreamStatus === 403;
        datasources.push({ uid: id, type, name: "", state: denied ? "denied" : "unavailable" });
      }
    }
    return result("grafana", { namespace, dashboard: { uid, slug, title: clean(data.dashboard.title, 160) },
      dashboards: [...catalog.dashboards.keys()], panels: items, datasources, truncated });
  }
  async function readRules(reader, base, namespace) {
    const url = endpoint(base, "/api/v1/rules");
    url.searchParams.set("type", "alert");
    const { data } = await reader.get(url);
    if (data?.status !== "success") fail(502, "UPSTREAM_FORMAT", "告警规则响应无效。");
    const items = [];
    let total = 0;
    for (const group of list(data.data?.groups)) {
      if (typeof group?.name !== "string") fail(502, "UPSTREAM_FORMAT", "告警规则组格式无效。");
      for (const rule of list(group.rules)) {
        if (!isLabelMap(rule) || typeof rule.type !== "string" || (rule.labels != null && !isLabelMap(rule.labels)))
          fail(502, "UPSTREAM_FORMAT", "告警规则格式无效。");
        // Global rules and dynamically resolved labels cannot be attributed to this namespace.
        if (rule?.type !== "alerting" || rule.labels?.namespace !== namespace) continue;
        if (typeof rule.name !== "string" || typeof rule.query !== "string")
          fail(502, "UPSTREAM_FORMAT", "告警规则缺少名称或表达式。");
        total++;
        if (items.length === 200) continue;
        items.push({ group: clean(group.name, 160), name: clean(rule.name, 200), namespace,
          expression: clean(rule.query, 2000), durationSeconds: Number.isFinite(rule.duration) && rule.duration >= 0 ? rule.duration : null,
          health: ["ok", "err", "unknown"].includes(rule.health) ? rule.health : "unknown" });
      }
    }
    return result("prometheus", { namespace, items, total, truncated: total > items.length,
      partial: Array.isArray(data.warnings) && data.warnings.length > 0 });
  }
  async function metrics(snapshot, p, kind) {
    const m = normalizeMonitoringConfig(snapshot.monitoring);
    if (m.status !== "ready") unavailable();
    const source = monitoringSource(m, p, kind);
    const namespace = p.get("namespace") || m.namespaces[0];
    if (!m.namespaces.includes(namespace)) invalid();
    const reader = createJsonReader({ ...source, timeoutMs: 8000, classifyHttpStatus: status => status === 401 || status === 403 });
    try {
      if (kind === "panels") return await panels(reader, snapshot, m, namespace, p.get("dashboard") || m.grafana.dashboardUid);
      const direct = transport.mode === "direct";
      const queryBase = () => direct ? source.origin : grafanaProxy(reader, m);
      if (kind === "alert-rules") return await readRules(reader, await queryBase(), namespace);
      if (kind === "alerts") {
        const { data } = await reader.get(endpoint(await queryBase(), "/api/v1/alerts"));
        if (data?.status !== "success")
          fail(502, "UPSTREAM_FORMAT", "Prometheus 告警响应无效。");
        const raw = list(data.data?.alerts);
        if (raw.some((x) => !isLabelMap(x?.labels)))
          fail(502, "UPSTREAM_FORMAT", "Prometheus 告警响应无效。");
        const matches = raw.filter((x) => x.labels?.namespace === namespace);
        return result("prometheus", {
          namespace,
          namespaces: m.namespaces,
          items: matches.slice(0, 200).map((x) => ({
            id: digest([x.labels, x.activeAt]),
            name: clean(x.labels?.alertname, 200),
            severity: clean(x.labels?.severity, 60),
            state: ["firing", "pending"].includes(x.state)
              ? x.state
              : "unknown",
            activeAt: clean(x.activeAt, 80),
            namespace,
            summary: clean(x.annotations?.summary, 500),
          })),
          total: matches.length,
          truncated: matches.length > 200,
          excluded: raw.length - matches.length,
        });
      }
      const range = p.get("range") || "1h",
        seconds = { "15m": 900, "1h": 3600, "6h": 21600 };
      if (!Object.hasOwn(seconds, range)) invalid();
      const metric = p.get("metric") || "cpu",
        sel = 'namespace="' + namespace + '"';
      const queries = {
        cpu:
          "sum(rate(container_cpu_usage_seconds_total{" +
          sel +
          ',container!="",container!="POD"}[5m]))',
        memory:
          "sum(container_memory_working_set_bytes{" +
          sel +
          ',container!="",container!="POD"})',
        restarts: "sum(kube_pod_container_status_restarts_total{" + sel + "})",
      };
      const catalog = grafanaCatalog(env.HUB_GRAFANA_CATALOG_JSON, snapshot.project, m, namespace);
      if (!catalog && !Object.hasOwn(queries, metric))
        fail(422, "CATALOG_UNCONFIGURED", "监控目录配置无效。");
      const custom = (!direct || catalog?.directOrigin === source.origin) && catalog ? catalog.queries : new Map();
      const units = { cpu: "cores", memory: "bytes", restarts: "count" };
      for (const q of custom.values()) {
        const selector = q.series + "{" + sel + "}";
        queries[q.id] = q.operation === "rate" ? "sum(rate(" + selector + "[5m]))" : q.operation + "(" + selector + ")";
        units[q.id] = q.unit;
      }
      if (!Object.hasOwn(queries, metric)) invalid();
      const end = Math.floor(Number(new Date(clock())) / 1000),
        start = end - seconds[range],
        step = Math.max(15, Math.ceil(seconds[range] / 240));
      const u = endpoint(await queryBase(), "/api/v1/query_range");
      u.search = new URLSearchParams({
        query: queries[metric],
        start: String(start),
        end: String(end),
        step: String(step),
        timeout: "5s",
      }).toString();
      const { data } = await reader.get(u);
      if (data?.status !== "success" || data.data?.resultType !== "matrix")
        fail(502, "UPSTREAM_FORMAT", "Prometheus 指标响应无效。");
      const rows = list(data.data.result);
      if (rows.length > 1)
        fail(502, "UPSTREAM_FORMAT", "聚合指标返回多条序列。");
      if (rows.length) {
        const labels = rows[0]?.metric;
        if (
          !rows[0] ||
          (labels !== undefined &&
            (!isLabelMap(labels) || Object.keys(labels).length))
        )
          fail(502, "UPSTREAM_FORMAT", "聚合指标序列无效。");
      }
      const points = rows.length
        ? list(rows[0].values).map((v) => {
            if (
              !Array.isArray(v) ||
              v.length !== 2 ||
              !Number.isFinite(v[0]) ||
              v[0] < start ||
              v[0] > end
            )
              fail(502, "UPSTREAM_FORMAT", "指标采样格式无效。");
            const y =
              typeof v[1] === "string" && v[1].trim() !== ""
                ? Number(v[1])
                : NaN;
            return [v[0] * 1000, Number.isFinite(y) ? y : null];
          })
        : [];
      if (
        points.length > 241 ||
        points.some((v, i) => i > 0 && v[0] <= points[i - 1][0])
      )
        fail(502, "UPSTREAM_FORMAT", "指标采样数量或顺序无效。");
      return result("prometheus", {
        namespace,
        namespaces: m.namespaces,
        metric,
        range,
        query: queries[metric],
        unit: units[metric],
        ...(custom.size ? { templates: [...custom.values()].map(q => ({ id: q.id, label: clean(q.label, 100), unit: q.unit })) } : {}),
        start: start * 1000,
        end: end * 1000,
        points,
        partial: Array.isArray(data.warnings) && data.warnings.length > 0,
      });
    } catch (error) {
      if ([401,403].includes(error.upstreamStatus)) {
        const code = ["panels", "alert-rules"].includes(kind) ? "MONITORING_UPSTREAM_AUTH" : "UPSTREAM_UNAVAILABLE";
        fail(502, code, "监控上游拒绝读取，请核对网关与服务端数据源权限。");
      }
      throw error;
    } finally {
      reader.close();
    }
  }
  return {
    issue,
    issueSource,
    async defaultBranchSha(snapshot) {
      const { base, get, close } = github(snapshot);
      try {
        const { data } = await get(endpoint(base, "/commits/" + encodeURIComponent(snapshot.project.defaultBranch)));
        if (!sha(data?.sha)) fail(502, "UPSTREAM_FORMAT", "无法确认仓库基线。");
        return data.sha.toLowerCase();
      } finally {
        close();
      }
    },
    async read(kind, snapshot, p = new URLSearchParams()) {
      if (kind === "github-issues" || kind === "github-prs")
        return githubList(snapshot, p, kind === "github-prs" ? "pr" : "issue");
      if (kind === "github-issue" || kind === "github-pr")
        return issue(
          snapshot,
          p.get("number"),
          p.get("page") || 1,
          kind === "github-pr" ? "pr" : "issue",
          kind === "github-issue" ? Number.MAX_SAFE_INTEGER : undefined,
        );
      if (kind === "zentao") return zentao(p);
      if (["metrics", "alerts", "panels", "alert-rules"].includes(kind))
        return metrics(snapshot, p, kind);
      invalid();
    },
  };
}
