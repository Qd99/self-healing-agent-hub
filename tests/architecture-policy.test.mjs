import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Linter } from "eslint";
import repoBoundaries from "../scripts/eslint/repo-boundaries.mjs";
import { observationStages } from "../apps/healing-hub/src/workbench-observation.mjs";
import { stageLabels } from "../apps/console/public/workbench-model.js";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const toPosix = (p) => relative(repoRoot, p).split(sep).join("/");

const PRODUCTION_ROOTS = [
  "packages/framework/src",
  "packages/contract/src",
  "apps/healing-hub/src",
  "apps/healing-worker/src",
  "apps/console/public",
];

async function listJsFiles(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await listJsFiles(full)));
    else if (/\.(?:mjs|js|cjs)$/.test(entry.name)) out.push(full);
  }
  return out.sort();
}

async function allProductionFiles() {
  const files = [];
  for (const rel of PRODUCTION_ROOTS) {
    files.push(...(await listJsFiles(join(repoRoot, rel))));
  }
  return files;
}

function extractRelativeImports(source) {
  const specs = [];
  const stripped = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  for (const match of stripped.matchAll(
    /(?:^|[;\n])\s*(?:import|export)\s+(?:[^"'`]*?\s+from\s+)?["'](\.[^"']+)["']/gm,
  ))
    specs.push(match[1]);
  for (const match of stripped.matchAll(/\bimport\(\s*["'](\.[^"']+)["']\s*\)/g))
    specs.push(match[1]);
  return specs;
}

function findCycles(graph) {
  let index = 0;
  const indices = new Map();
  const lowlink = new Map();
  const stack = [];
  const onStack = new Set();
  const cycles = [];

  function strongConnect(node) {
    indices.set(node, index);
    lowlink.set(node, index);
    index += 1;
    stack.push(node);
    onStack.add(node);

    for (const neighbor of graph.get(node) ?? []) {
      if (!indices.has(neighbor)) {
        strongConnect(neighbor);
        lowlink.set(node, Math.min(lowlink.get(node), lowlink.get(neighbor)));
      } else if (onStack.has(neighbor)) {
        lowlink.set(node, Math.min(lowlink.get(node), indices.get(neighbor)));
      }
    }

    if (lowlink.get(node) === indices.get(node)) {
      const component = [];
      let member;
      do {
        member = stack.pop();
        onStack.delete(member);
        component.push(member);
      } while (member !== node);
      if (component.length > 1) cycles.push(component.reverse());
      else if ((graph.get(node) ?? []).includes(node)) cycles.push([node]);
    }
  }

  for (const node of graph.keys()) {
    if (!indices.has(node)) strongConnect(node);
  }
  return cycles;
}

test("production module graph has zero circular dependencies", async () => {
  const files = await allProductionFiles();
  const known = new Set(files.map(toPosix));
  const graph = new Map();
  for (const file of files) {
    const own = toPosix(file);
    const source = await readFile(file, "utf8");
    const edges = [];
    for (const spec of extractRelativeImports(source)) {
      const target = toPosix(resolve(dirname(file), spec));
      if (known.has(target)) edges.push(target);
    }
    graph.set(own, edges);
  }
  assert.deepEqual(
    findCycles(graph),
    [],
    "Circular dependency detected in production modules",
  );
});

test("SSOT guards prevent re-introducing duplicated security matchers, loopback lists, or stage maps", async () => {
  const files = await allProductionFiles();
  for (const file of files) {
    const rel = toPosix(file);
    const source = await readFile(file, "utf8");
    if (rel !== "packages/framework/src/candidate.mjs") {
      assert.doesNotMatch(
        source,
        /\bfunction\s+(?:globExpression|protectedPath)\s*\(/,
        `${rel} duplicates protected-path matching; import matchesProtectedPath from packages/framework/src/candidate.mjs`,
      );
    }
    if (
      rel.startsWith("apps/healing-hub/src/") ||
      rel.startsWith("apps/healing-worker/src/")
    ) {
      assert.doesNotMatch(
        source,
        /\[\s*["']localhost["']\s*,\s*["']127\.0\.0\.1["']\s*,\s*["']\[::1\]["']\s*\]/,
        `${rel} hand-rolls a loopback list; import from packages/framework/src/network.mjs`,
      );
    }
    if (rel.startsWith("apps/console/public/") && rel !== "apps/console/public/workbench-model.js") {
      assert.doesNotMatch(
        source,
        /\bconst\s+stages\s*=\s*\{\s*worker\s*:/,
        `${rel} duplicates observation stage labels; import stageLabels from ./workbench-model.js`,
      );
    }
  }
  assert.deepEqual(
    Object.keys(stageLabels).sort(),
    [...observationStages].sort(),
  );
});

test("core backend modules stay below God-module complexity thresholds", async () => {
  const limits = [
    { dir: "apps/healing-hub/src", maxLines: 1200 },
    { dir: "apps/healing-worker/src", maxLines: 850 },
    { dir: "packages/framework/src", maxLines: 550 },
    { dir: "packages/contract/src", maxLines: 550 },
  ];
  for (const { dir, maxLines } of limits) {
    for (const file of await listJsFiles(join(repoRoot, dir))) {
      const lines = (await readFile(file, "utf8")).split("\n").length;
      assert.ok(
        lines <= maxLines,
        `${toPosix(file)} has ${lines} lines (limit ${maxLines}); decompose cohesive responsibilities instead of growing a monolith`,
      );
    }
  }
});

test("repo-boundaries ESLint rule rejects cross-layer violations and permits canonical dependencies", () => {
  const linter = new Linter({ configType: "flat" });
  const lint = (relPath, code) =>
    linter.verify(
      code,
      [
        {
          files: ["**/*.{js,mjs,cjs}"],
          languageOptions: { ecmaVersion: "latest", sourceType: "module" },
          plugins: { "repo-architecture": { rules: { boundaries: repoBoundaries } } },
          rules: { "repo-architecture/boundaries": "error" },
        },
      ],
      { filename: join(repoRoot, relPath) },
    );

  // Forbidden cases
  for (const [relPath, code] of [
    ["packages/framework/src/candidate.mjs", 'import x from "../../../apps/healing-hub/src/console-store.mjs"; export { x };'],
    ["apps/healing-hub/src/console-service.mjs", 'import x from "../../healing-worker/src/config.mjs"; export { x };'],
    ["apps/healing-worker/src/runtime.mjs", 'import x from "../../healing-hub/src/console-service.mjs"; export { x };'],
    ["apps/healing-hub/src/console-domain.mjs", 'import x from "./console-service.mjs"; export { x };'],
    ["apps/healing-hub/src/worker-protocol.mjs", 'import x from "./console-server.mjs"; export { x };'],
    ["apps/healing-worker/src/workspace-safety.mjs", 'import x from "./workspace.mjs"; export { x };'],
    ["apps/console/public/model.js", 'import fs from "node:fs"; export { fs };'],
    ["apps/console/public/model.js", 'import x from "../../../packages/framework/src/candidate.mjs"; export { x };'],
    ["apps/healing-hub/src/console-server.mjs", 'import x from "../../console/public/app.js"; export { x };'],
  ]) {
    const messages = lint(relPath, code);
    assert.equal(messages.length, 1, `Expected boundary error for ${relPath}: ${code}`);
    assert.equal(messages[0].ruleId, "repo-architecture/boundaries");
  }

  // Allowed canonical cases
  for (const [relPath, code] of [
    ["apps/healing-hub/src/console-domain.mjs", 'import { matchesProtectedPath } from "../../../packages/framework/src/candidate.mjs"; export { matchesProtectedPath };'],
    ["apps/healing-worker/src/config.mjs", 'import { isHttpsOrLoopbackHttp } from "../../../packages/framework/src/network.mjs"; export { isHttpsOrLoopbackHttp };'],
    ["apps/healing-hub/src/console-domain.mjs", 'import { exportMonitoringConfig } from "../../console/public/monitoring-model.js"; export { exportMonitoringConfig };'],
    ["apps/console/public/workbench-trace.js", 'import { stageLabels } from "./workbench-model.js"; export { stageLabels };'],
  ]) {
    assert.deepEqual(lint(relPath, code), [], `Unexpected boundary error for ${relPath}: ${code}`);
  }
});
