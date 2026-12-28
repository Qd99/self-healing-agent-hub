import { isJenkinsJobName, jenkinsWorkspace } from "../api/contract.generated.js";
import { governanceAvailable } from "../domains/tests/index.js";
import { knowledgePages } from "../domains/knowledge/index.js";
import { reviewBinding } from "../domains/approvals/index.js";

// Both the request and the displayed response must belong to the current configured job.
export function jenkinsBuildBinding(s) {
  const j = s.integrations?.jenkins, p = s.project;
  if (j?.configured !== true || !p?.id || !isJenkinsJobName(j.jobName) ||
      typeof j.sourceFingerprint !== "string" || !jenkinsWorkspace.sourceFingerprint.test(j.sourceFingerprint))
    return null;
  return [p.id, j.jobName, j.sourceFingerprint];
}

const request = (key, action, query) => ({ key, action, query });

export function monitorSelection(record, configuredNames = []) {
  const [metric, range, namespace] = (record || "").split(":", 3);
  return {
    metric: ["cpu", "memory", "restarts"].includes(metric) ? metric : "cpu",
    range: ["15m", "1h", "6h"].includes(range) ? range : "1h",
    namespace: configuredNames.includes(namespace)
      ? namespace
      : configuredNames[0],
  };
}
export function requirementsSelection(record) {
  const [
    mode = "issues",
    state = "open",
    page = "1",
    number = "",
    commentsPage = "1",
    reviewPage = "1",
  ] = (record || "").split(":", 6);
  return {
    mode: mode === "prs" ? "prs" : "issues",
    state: ["all", "open", "closed"].includes(state) ? state : "open",
    page: /^[1-9][0-9]?$|^100$/.test(page) ? Number(page) : 1,
    number: /^[1-9][0-9]{0,9}$/.test(number) ? Number(number) : null,
    commentsPage: /^[1-9][0-9]?$|^100$/.test(commentsPage)
      ? Number(commentsPage)
      : 1,
    reviewPage: /^[1-9][0-9]?$/.test(reviewPage) && Number(reviewPage) <= 50
      ? Number(reviewPage)
      : 1,
  };
}
export const advancedPage = (record) =>
  /^(?:[1-9][0-9]{0,3}|10000)$/.test(record ?? "") ? Number(record) : 1;
export function workspaceRequests(route, snapshot) {
  if (!snapshot) return [];
  const r = route.record;
  // Autoloop is the live workbench ledger. Pages that show real activity read
  // it directly instead of implying the Hub snapshot already contains it.
  const autoloop = () => [request("autoloop", "autoloopRead")];
  switch (route.page) {
    case "jenkins":
      return jenkinsBuildBinding(snapshot) ? [request("jenkinsBuilds", "jenkinsBuildsRead")] : [];
    case "overview":
      return autoloop();
    case "requirements": {
      const { mode, state, page, number, commentsPage, reviewPage } =
        requirementsSelection(r);
      const pr = mode === "prs";
      return [
        request("items", pr ? "githubPrs" : "githubIssues", { state, page }),
        ...(number
          ? [
              request("detail", pr ? "githubPr" : "githubIssue", {
                number,
                page: commentsPage,
              }),
            ]
          : []),
        ...(!pr && number && number <= 1e9
          ? [
              request("reviewHistory", "recordsRead", {
                kind: "review", issueNumber: number, history: 1, page: reviewPage, pageSize: 20,
              }),
              {
                ...request("reviewCurrent", "recordsRead", (detail) => {
                  const binding = reviewBinding(detail, number, snapshot.project);
                  return binding ? { kind: "review", ...binding, page: 1, pageSize: 20 } : null;
                }),
                after: "detail",
              },
            ]
          : []),
      ];
    }
    case "trace": {
      const job = r?.startsWith("job:") ? r.slice(4) : null;
      const workflow = r?.startsWith("workflow:") ? r.slice(9) : null;
      const valid = (x) =>
        typeof x === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(x);
      return [
        ...autoloop(),
        request("profiles", "profilesRead"),
        request("jobs", "jobsRead"),
        request("trace", "traceRead", valid(workflow) ? { workflow } : {}),
        ...(valid(job) ? [request("job", "jobRead", { id: job })] : []),
      ];
    }
    case "tests": {
      if (r === "unattended") {
        const g = route.governance;
        if (!governanceAvailable(snapshot) || !g) return [];
        const reads = [request("governanceList", "testingGovernanceRead", { page: g.page, pageSize: 20 })];
        if (g.batchId) reads.push(request("governanceDetail", "testingGovernanceRead", { batchId: g.batchId, revision: g.revision }));
        return reads;
      }
      const page = advancedPage(r);
      return [
        request("jobs", "jobsRead", { page }),
        request("evidence", "evidenceRead", { page }),
        request("effects", "effectsRead", { page }),
        request("cases", "zentaoRead", { page: Math.min(page, 100) }),
        request("reports", "recordsRead", { kind: "test-run", page }),
      ];
    }
    case "monitor": {
      if (r === "history") return [request("alertHistory", "alertHistoryRead", { page: 1 })];
      const query = monitorSelection(
        r,
        Array.isArray(snapshot.monitoring?.namespaces)
          ? snapshot.monitoring.namespaces
          : [],
      );
      return [
        request("metrics", "metricsRead", query),
        request("alerts", "alertsRead", { namespace: query.namespace }),
      ];
    }
    case "workers":
      return [
        ...autoloop(),
        request("samples", "samplesRead", { page: advancedPage(r) }),
        request("runner", "runnerRead"),
      ];
    case "healing":
      return autoloop();
    case "audit":
      return autoloop();
    case "knowledge": {
      const pages = knowledgePages(r);
      return ["knowledge", "evaluation"].map(kind =>
        request(kind, "recordsRead", { kind, page: pages[kind] }));
    }
    case "radar":
      return [
        request("radar", "recordsRead", {
          kind: "radar",
          page: advancedPage(r),
        }),
      ];
    case "settings":
      return [request("runner", "runnerRead"), request("feishu", "feishuRead")];
    default:
      return [];
  }
}
function errorState(error) {
  if (["WORKBENCH_UNCONFIGURED", "ADVANCED_DISABLED"].includes(error?.code))
    return "unconfigured";
  if ([401, 403].includes(error?.status)) return "forbidden";
  if (error?.status === 404) return "missing";
  return "error";
}
export function createWorkspaceLoader({
  api,
  onChange,
  onUnauthorized = () => {},
}) {
  let controller,
    key,
    value = {};
  return {
    state: () => value,
    change(nextKey, specs) {
      if (key === nextKey) return;
      controller?.abort();
      controller = new AbortController();
      const signal = controller.signal;
      key = nextKey;
      value = Object.fromEntries(
        specs.map(({ key: item }) => [item, { state: "loading" }]),
      );
      function settle(spec, result) {
        value = { ...value, [spec.key]: result };
        for (const next of specs) {
          if (next.after !== spec.key) continue;
          if (result.state === "ready") load(next, result.value);
          else value = { ...value, [next.key]: { state: "missing" } };
        }
        onChange();
      }
      function load(spec, dependency) {
        let queryWorkflow, requestedRecordPage, requestedSamplePage;
        void Promise.resolve()
          .then(() => {
            if (signal.aborted) return null;
            const query = typeof spec.query === "function" ? spec.query(dependency) : spec.query;
            if (spec.key === "trace" && spec.action === "traceRead" && typeof query?.workflow === "string")
              queryWorkflow = query.workflow;
            if (["radar", "knowledge", "evaluation"].includes(spec.key) && spec.action === "recordsRead" && query?.kind === spec.key &&
                Number.isSafeInteger(query.page) && query.page > 0)
              requestedRecordPage = query.page;
            if (spec.key === "samples" && spec.action === "samplesRead" && Number.isSafeInteger(query?.page))
              requestedSamplePage = query.page;
            return query === null ? null : api.readExisting(spec.action, { query, signal });
          })
          .then(
            (data) => {
              if (signal.aborted) return;
              settle(spec, data === null ? { state: "missing" } : {
                state: "ready", value: data,
                ...(queryWorkflow ? { queryWorkflow } : {}),
                ...(requestedRecordPage ? { requestedRecordPage } : {}),
                ...(requestedSamplePage ? { requestedSamplePage } : {}),
              });
            },
            (error) => {
              if (signal.aborted) return;
              if (spec.action === "alertHistoryRead" && error?.status === 401)
                return settle(spec, { state: "unauthenticated" });
              if (
                error?.status === 401 &&
                error.code === "AUTH_REQUIRED" &&
                !["runnerRead", "feishuRead"].includes(spec.action)
              ) {
                onUnauthorized();
                return;
              }
              if (spec.action === "alertHistoryRead" && error?.code === "ADVANCED_DISABLED" && error.status === 403)
                return settle(spec, { state: "disabled" });
              if (spec.action === "alertHistoryRead" && error?.code === "ALERT_HISTORY_SCOPE_UNVERIFIED")
                return settle(spec, { state: "scope-unverified" });
              settle(spec, { state: errorState(error),
                ...(spec.action === "testingGovernanceRead" ? { code: error?.code } : {}) });
            },
          );
      }
      for (const spec of specs)
        if (!spec.after) load(spec);
    },
    dispose() {
      controller?.abort();
      value = {};
      key = undefined;
    },
  };
}
