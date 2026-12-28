import { createV20Hub } from "./v20-hub.mjs";

export async function createRequirementHub(t, options = {}) {
  const head = "a".repeat(40);
  const issue = {
    number: 7,
    title: "日志留存策略",
    body: "日志应按项目保留。",
    state: "open",
    labels: [],
    user: { login: "requester" },
    updated_at: "2026-03-04T12:00:00Z",
    comments: 0,
  };
  const issues = [issue, ...(options.additionalIssues ?? [])];
  const pull = {
    ...issue,
    number: 12,
    title: "实现日志留存",
    body: "变更说明",
    draft: false,
    merged: false,
    head: { sha: head, ref: "feature/logs" },
    base: { ref: "main" },
  };
  const fixtureRead = async (url, init) => {
    if (init?.method && init.method !== "GET")
      throw Error("Fixture only permits GET");
    const path = new URL(url).pathname;
    const override = await options.beforeRead?.(path, init);
    if (override instanceof Response) return override;
    if (path.includes("/compare/") && options.compare) {
      const value = options.compare(path);
      return value instanceof Response ? value : Response.json(value);
    }
    const result = path.endsWith("/issues")
      ? issues
      : /\/issues\/\d+$/.test(path)
        ? issues.find((row) => path.endsWith("/issues/" + row.number))
        : path.endsWith("/pulls/12")
          ? pull
          : /\/(comments|reviews|files)$/.test(path)
            ? []
            : path.endsWith("/check-runs")
              ? {
                  total_count: 1,
                  check_runs: [
                    {
                      id: 1,
                      name: "Fixture CI",
                      head_sha: head,
                      status: "completed",
                      conclusion: "success",
                    },
                  ],
                }
              : path.includes("/commits/")
                ? { sha: head }
                : null;
    if (!result) throw Error("Unexpected synthetic path");
    return Response.json(result);
  };
  const hub = await createV20Hub(t, {
    ...options,
    integrationsEnv: {
      HUB_GITHUB_READ_ENABLED: "1",
      ...(options.sharedState && { HEALING_SHARED_STATE: "1" }),
    },
    integrationsFetch: fixtureRead,
  });
  const session = await hub.login();
  const headers = {
    Cookie: session.cookie,
    Origin: hub.base,
    "X-Heal-CSRF": session.csrf,
  };
  const request = async (path, body) => {
    const res = await hub.request("/api/healing/" + path, {
      method: body === undefined ? "GET" : "POST",
      body,
      headers,
    });
    const result = await res.json();
    if (!res.ok)
      throw Object.assign(Error(result.error?.message || path), {
        status: res.status,
      });
    return result;
  };
  return {
    ...hub,
    requestApi: request,
    fixtureRead,
    issue,
    pull,
    project: session.body.snapshot.project,
  };
}
