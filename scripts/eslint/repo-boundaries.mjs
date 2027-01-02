import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const toPosix = (base, target) => relative(base, target).split(sep).join("/");

// Explicit layer ranks (lower layers may never depend on higher layers).
export const HUB_LAYERS = Object.freeze({
  "apps/healing-hub/src/advanced-model.mjs": 0,
  "apps/healing-hub/src/testing-governance-model.mjs": 0,
  "apps/healing-hub/src/testing-governance-challenge.mjs": 0,
  "apps/healing-hub/src/testing-governance-review.mjs": 0,
  "apps/healing-hub/src/testing-governance-sources.mjs": 0,
  "apps/healing-hub/src/testing-governance-source-adapter.mjs": 0,
  "apps/healing-hub/src/bounded-json.mjs": 0,
  "apps/healing-hub/src/console-auth.mjs": 0,
  "apps/healing-hub/src/console-config.mjs": 0,
  "apps/healing-hub/src/console-domain.mjs": 0,
  "apps/healing-hub/src/console-store.mjs": 0,
  "apps/healing-hub/src/github-verification.mjs": 0,
  "apps/healing-hub/src/grafana-connection.mjs": 0,
  "apps/healing-hub/src/grafana-webhook.mjs": 0,
  "apps/healing-hub/src/monitoring-findings.mjs": 2,
  "apps/healing-hub/src/jenkins-source.mjs": 0,
  "apps/healing-hub/src/secrets.mjs": 0,
  "apps/healing-hub/src/workbench-observation.mjs": 0,
  "apps/healing-hub/src/workbench-records.mjs": 0,
  "apps/healing-hub/src/workflow-checkpoints.mjs": 0,
  "apps/healing-hub/src/workflow-handoff-report.mjs": 0,
  "apps/healing-hub/src/workflow-template-catalog.mjs": 0,
  "apps/healing-hub/src/advanced-external.mjs": 1,
  "apps/healing-hub/src/testing-governance-pilot.mjs": 1,
  "apps/healing-hub/src/testing-governance-reconcile.mjs": 1,
  "apps/healing-hub/src/testing-governance-retest.mjs": 1,
  "apps/healing-hub/src/console-requests.mjs": 1,
  "apps/healing-hub/src/advanced-store.mjs": 1,
  "apps/healing-hub/src/autoloop-connector.mjs": 1,
  "apps/healing-hub/src/healing-integrations.mjs": 1,
  "apps/healing-hub/src/issue-draft-store.mjs": 1,
  "apps/healing-hub/src/issue-publisher.mjs": 1,
  "apps/healing-hub/src/lesson-git.mjs": 1,
  "apps/healing-hub/src/test-retention.mjs": 1,
  "apps/healing-hub/src/trace-score.mjs": 1,
  "apps/healing-hub/src/trace-quality.mjs": 2,
  "apps/healing-hub/src/jenkins-workspace-read.mjs": 1,
  "apps/healing-hub/src/jenkins-trigger.mjs": 1,
  "apps/healing-hub/src/jenkins-console.mjs": 1,
  "apps/healing-hub/src/delivery-environment.mjs": 1,
  "apps/healing-hub/src/delivery-receipts.mjs": 0,
  "apps/healing-hub/src/protected-paths.mjs": 1,
  "apps/healing-hub/src/workbench-connectors.mjs": 1,
  "apps/healing-hub/src/ci-verification-service.mjs": 2,
  "apps/healing-hub/src/autoloop-dispatch.mjs": 2,
  "apps/healing-hub/src/autoloop-report-observation.mjs": 2,
  "apps/healing-hub/src/workbench-service.mjs": 2,
  "apps/healing-hub/src/testing-governance-service.mjs": 2,
  "apps/healing-hub/src/test-retention-service.mjs": 2,
  "apps/healing-hub/src/superagent-model.mjs": 1,
  "apps/healing-hub/src/superagent-service.mjs": 2,
  "apps/healing-hub/src/phase3-ops.mjs": 2,
  "apps/healing-hub/src/phase4-ops.mjs": 2,
  "apps/healing-hub/src/worker-protocol.mjs": 2,
  "apps/healing-hub/src/repair-policy.mjs": 2,
  "apps/healing-hub/src/repair-scope.mjs": 2,
  "apps/healing-hub/src/advanced-metrics.mjs": 3,
  "apps/healing-hub/src/console-service.mjs": 3,
  "apps/healing-hub/src/advanced-routes.mjs": 4,
  "apps/healing-hub/src/console-server.mjs": 4,
  "apps/healing-hub/src/http-transport.mjs": 4,
  "apps/healing-hub/src/index.mjs": 4,
});

export const WORKER_LAYERS = Object.freeze({
  "apps/healing-worker/src/config.mjs": 0,
  "apps/healing-worker/src/context-budget.mjs": 0,
  "apps/healing-worker/src/hub-client.mjs": 0,
  "apps/healing-worker/src/journal.mjs": 0,
  "apps/healing-worker/src/model-client.mjs": 0,
  "apps/healing-worker/src/repair-scope.mjs": 0,
  "apps/healing-worker/src/process-runner.mjs": 0,
  "apps/healing-worker/src/quality-trace.mjs": 0,
  "apps/healing-worker/src/workspace-safety.mjs": 0,
  "apps/healing-worker/src/check-runner.mjs": 1,
  "apps/healing-worker/src/failure-reason.mjs": 1,
  "apps/healing-worker/src/github-publisher.mjs": 1,
  "apps/healing-worker/src/workspace-patch.mjs": 1,
  "apps/healing-worker/src/runtime.mjs": 2,
  "apps/healing-worker/src/workspace.mjs": 2,
  "apps/healing-worker/src/index.mjs": 3,
});

// Explicitly shared browser-compatible pure model (zero DOM/Node deps, zero imports).
export const SHARED_CONSOLE_MODEL = "apps/console/public/monitoring-model.js";

function stripQueryHash(spec) {
  return spec.replace(/[?#][\s\S]*$/, "");
}

function staticSource(node) {
  if (!node) return null;
  if (node.type === "Literal" && typeof node.value === "string")
    return node.value;
  if (
    node.type === "TemplateLiteral" &&
    node.expressions.length === 0 &&
    node.quasis.length === 1
  )
    return node.quasis[0].value.cooked ?? node.quasis[0].value.raw;
  return null;
}

function checkViolation(own, rawSpec, importer) {
  if (own === SHARED_CONSOLE_MODEL) {
    return "Shared monitoring-model.js must remain dependency-free";
  }

  if (typeof rawSpec !== "string") {
    return "Dynamic non-static import specifier is forbidden in production modules";
  }

  const spec = stripQueryHash(rawSpec);

  if (own.startsWith("apps/console/public/")) {
    if (spec.startsWith("node:"))
      return "Browser console cannot import Node built-ins";
    if (!spec.startsWith("."))
      return "Browser console must use relative module imports";
    const target = toPosix(repoRoot, resolve(dirname(importer), spec));
    if (!target.startsWith("apps/console/public/"))
      return "Browser console cannot import outside apps/console/public";
    return null;
  }

  if (spec.startsWith("node:")) return null;
  if (spec.startsWith("file:") || spec.startsWith("/"))
    return "Absolute or file:// import specifiers are forbidden";
  if (!spec.startsWith(".")) return null;

  const target = toPosix(repoRoot, resolve(dirname(importer), spec));
  if (target.startsWith("../")) return "Import escapes repository root";
  if (target.startsWith("apps/agent-autoloop/"))
    return "Production modules cannot import embedded apps/agent-autoloop";
  if (target.startsWith("scripts/") || target.startsWith("tests/"))
    return "Production modules cannot import scripts or tests";

  if (
    own.startsWith("packages/framework/src/") ||
    own.startsWith("packages/contract/src/")
  ) {
    if (
      !target.startsWith("packages/framework/src/") &&
      !target.startsWith("packages/contract/src/")
    )
      return "Shared packages cannot depend on apps";
    return null;
  }

  if (own.startsWith("apps/healing-hub/src/")) {
    if (target.startsWith("apps/healing-worker/"))
      return "Healing Hub cannot import Healing Worker internals";
    if (target.startsWith("apps/console/") && target !== SHARED_CONSOLE_MODEL)
      return "Healing Hub cannot import Console UI modules";
    if (target.startsWith("apps/healing-hub/src/")) {
      if (!Object.hasOwn(HUB_LAYERS, own))
        return "Unclassified Hub module; register its layer in repo-boundaries.mjs";
      if (!Object.hasOwn(HUB_LAYERS, target))
        return "Unclassified Hub target module; register its layer in repo-boundaries.mjs";
      if (HUB_LAYERS[target] > HUB_LAYERS[own])
        return `Hub layer ${HUB_LAYERS[own]} cannot depend on higher layer ${HUB_LAYERS[target]}`;
    }
    return null;
  }

  if (own.startsWith("apps/healing-worker/src/")) {
    if (target.startsWith("apps/healing-hub/"))
      return "Healing Worker cannot import Healing Hub internals";
    if (target.startsWith("apps/console/"))
      return "Healing Worker cannot import Console UI modules";
    if (target.startsWith("apps/healing-worker/src/")) {
      if (!Object.hasOwn(WORKER_LAYERS, own))
        return "Unclassified Worker module; register its layer in repo-boundaries.mjs";
      if (!Object.hasOwn(WORKER_LAYERS, target))
        return "Unclassified Worker target module; register its layer in repo-boundaries.mjs";
      if (WORKER_LAYERS[target] > WORKER_LAYERS[own])
        return `Worker layer ${WORKER_LAYERS[own]} cannot depend on higher layer ${WORKER_LAYERS[target]}`;
    }
    return null;
  }

  return null;
}

export default {
  meta: {
    type: "problem",
    schema: [],
    messages: {
      forbidden: "Repository boundary violation ({{reason}}): {{source}}",
    },
  },
  create(context) {
    const importer = resolve(context.filename);
    const own = toPosix(repoRoot, importer);
    const inspect = (node, value) => {
      const reason = checkViolation(own, value, importer);
      if (reason)
        context.report({
          node,
          messageId: "forbidden",
          data: { reason, source: String(value ?? "dynamic import") },
        });
    };
    return {
      ImportDeclaration: (node) => inspect(node, node.source.value),
      ExportNamedDeclaration: (node) => {
        if (node.source) inspect(node, node.source.value);
      },
      ExportAllDeclaration: (node) => inspect(node, node.source.value),
      ImportExpression: (node) => inspect(node, staticSource(node.source)),
    };
  },
};
