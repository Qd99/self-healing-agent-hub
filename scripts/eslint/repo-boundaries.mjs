import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const toPosix = (base, target) => relative(base, target).split(sep).join("/");

const HUB_FOUNDATION = new Set([
  "apps/healing-hub/src/bounded-json.mjs",
  "apps/healing-hub/src/console-auth.mjs",
  "apps/healing-hub/src/console-config.mjs",
  "apps/healing-hub/src/console-domain.mjs",
  "apps/healing-hub/src/console-store.mjs",
  "apps/healing-hub/src/http-transport.mjs",
  "apps/healing-hub/src/secrets.mjs",
  "apps/healing-hub/src/workbench-observation.mjs",
  "apps/healing-hub/src/workbench-records.mjs",
]);

const HUB_HIGHER_LAYERS = new Set([
  "apps/healing-hub/src/ci-verification-service.mjs",
  "apps/healing-hub/src/console-server.mjs",
  "apps/healing-hub/src/console-service.mjs",
  "apps/healing-hub/src/worker-protocol.mjs",
  "apps/healing-hub/src/advanced-routes.mjs",
  "apps/healing-hub/src/index.mjs",
]);

const HUB_PROTOCOLS = new Set([
  "apps/healing-hub/src/ci-verification-service.mjs",
  "apps/healing-hub/src/worker-protocol.mjs",
]);

const HUB_TRANSPORT = new Set([
  "apps/healing-hub/src/console-server.mjs",
  "apps/healing-hub/src/console-service.mjs",
  "apps/healing-hub/src/http-transport.mjs",
  "apps/healing-hub/src/advanced-routes.mjs",
  "apps/healing-hub/src/index.mjs",
]);

const WORKER_FOUNDATION = new Set([
  "apps/healing-worker/src/check-runner.mjs",
  "apps/healing-worker/src/config.mjs",
  "apps/healing-worker/src/hub-client.mjs",
  "apps/healing-worker/src/journal.mjs",
  "apps/healing-worker/src/model-client.mjs",
  "apps/healing-worker/src/process-runner.mjs",
  "apps/healing-worker/src/publisher.mjs",
  "apps/healing-worker/src/workspace-patch.mjs",
  "apps/healing-worker/src/workspace-safety.mjs",
]);

const WORKER_ORCHESTRATION = new Set([
  "apps/healing-worker/src/index.mjs",
  "apps/healing-worker/src/runtime.mjs",
  "apps/healing-worker/src/workspace.mjs",
]);

// Explicitly shared browser-compatible pure model (zero DOM/Node deps).
const SHARED_CONSOLE_MODEL = "apps/console/public/monitoring-model.js";

function checkViolation(own, spec, target) {
  if (own.startsWith("apps/console/public/")) {
    if (spec.startsWith("node:")) return "Browser console cannot import Node built-ins";
    if (!spec.startsWith(".")) return "Browser console must use relative module imports";
    if (!target.startsWith("apps/console/public/"))
      return "Browser console cannot import outside apps/console/public";
    return null;
  }

  if (spec.startsWith("node:")) return null;
  if (!spec.startsWith(".")) return null;

  if (target.startsWith("../")) return "Import escapes repository root";
  if (target.startsWith("apps/agent-autoloop/"))
    return "Production modules cannot import embedded apps/agent-autoloop";
  if (target.startsWith("scripts/") || target.startsWith("tests/"))
    return "Production modules cannot import scripts or tests";

  if (own.startsWith("packages/framework/src/") || own.startsWith("packages/contract/src/")) {
    if (!target.startsWith("packages/framework/src/") && !target.startsWith("packages/contract/src/"))
      return "Shared packages cannot depend on apps";
    return null;
  }

  if (own.startsWith("apps/healing-hub/src/")) {
    if (target.startsWith("apps/healing-worker/"))
      return "Healing Hub cannot import Healing Worker internals";
    if (target.startsWith("apps/console/") && target !== SHARED_CONSOLE_MODEL)
      return "Healing Hub cannot import Console UI modules";
    if (HUB_FOUNDATION.has(own) && HUB_HIGHER_LAYERS.has(target))
      return "Hub foundation module cannot depend on service, protocol, or HTTP server layers";
    if (HUB_PROTOCOLS.has(own) && HUB_TRANSPORT.has(target))
      return "Hub protocol module cannot depend on HTTP transport or console-service";
    return null;
  }

  if (own.startsWith("apps/healing-worker/src/")) {
    if (target.startsWith("apps/healing-hub/"))
      return "Healing Worker cannot import Healing Hub internals";
    if (target.startsWith("apps/console/"))
      return "Healing Worker cannot import Console UI modules";
    if (WORKER_FOUNDATION.has(own) && WORKER_ORCHESTRATION.has(target))
      return "Worker foundation module cannot depend on workspace/runtime orchestration";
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
      if (typeof value !== "string") return;
      const target = value.startsWith(".")
        ? toPosix(repoRoot, resolve(dirname(importer), value))
        : value;
      const reason = checkViolation(own, value, target);
      if (reason)
        context.report({
          node,
          messageId: "forbidden",
          data: { reason, source: value },
        });
    };
    return {
      ImportDeclaration: (node) => inspect(node, node.source.value),
      ExportNamedDeclaration: (node) => {
        if (node.source) inspect(node, node.source.value);
      },
      ExportAllDeclaration: (node) => inspect(node, node.source.value),
      ImportExpression: (node) =>
        inspect(
          node,
          node.source.type === "Literal" ? node.source.value : undefined,
        ),
    };
  },
};
