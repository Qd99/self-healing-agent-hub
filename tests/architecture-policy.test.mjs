import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Linter } from "eslint";
import repoBoundaries, {
  HUB_LAYERS,
  WORKER_LAYERS,
} from "../scripts/eslint/repo-boundaries.mjs";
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

const astLinter = new Linter({ configType: "flat" });

function extractRelativeImportsAst(source, filename) {
  const specs = [];
  const collect = (node) => {
    if (!node) return;
    let value = null;
    if (node.type === "Literal" && typeof node.value === "string")
      value = node.value;
    else if (
      node.type === "TemplateLiteral" &&
      node.expressions.length === 0 &&
      node.quasis.length === 1
    )
      value = node.quasis[0].value.cooked ?? node.quasis[0].value.raw;
    if (value && value.startsWith("."))
      specs.push(value.replace(/[?#][\s\S]*$/, ""));
  };
  astLinter.verify(
    source,
    [
      {
        files: ["**/*.{js,mjs,cjs}"],
        languageOptions: { ecmaVersion: "latest", sourceType: "module" },
        plugins: {
          collector: {
            rules: {
              imports: {
                create() {
                  return {
                    ImportDeclaration: (n) => collect(n.source),
                    ExportNamedDeclaration: (n) => collect(n.source),
                    ExportAllDeclaration: (n) => collect(n.source),
                    ImportExpression: (n) => collect(n.source),
                  };
                },
              },
            },
          },
        },
        rules: { "collector/imports": "error" },
      },
    ],
    { filename },
  );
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

test("production module graph (AST-extracted) has zero circular dependencies", async () => {
  const files = await allProductionFiles();
  const known = new Set(files.map(toPosix));
  const graph = new Map();
  for (const file of files) {
    const own = toPosix(file);
    const source = await readFile(file, "utf8");
    const edges = [];
    for (const spec of extractRelativeImportsAst(source, file)) {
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

test("AST import extractor handles comments, /* in strings, query suffixes, and static template imports", () => {
  const sample = `
    const s = "/* not a comment";
    import {
      a, // don't break
    } from "./one.mjs?v=2";
    const t = "*/";
    export * from "./two.mjs#hash";
    const dyn = () => import(\`./three.mjs\`);
    export { s, a, t, dyn };
  `;
  assert.deepEqual(extractRelativeImportsAst(sample, "sample.mjs"), [
    "./one.mjs",
    "./two.mjs",
    "./three.mjs",
  ]);
});

test("every Hub and Worker module is exhaustively classified in repo-boundaries.mjs", async () => {
  const actualHub = (
    await listJsFiles(join(repoRoot, "apps/healing-hub/src"))
  ).map(toPosix);
  const actualWorker = (
    await listJsFiles(join(repoRoot, "apps/healing-worker/src"))
  ).map(toPosix);
  assert.deepEqual(Object.keys(HUB_LAYERS).sort(), actualHub);
  assert.deepEqual(Object.keys(WORKER_LAYERS).sort(), actualWorker);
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
    if (
      rel.startsWith("apps/console/public/") &&
      rel !== "apps/console/public/workbench-model.js"
    ) {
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

test("repo-boundaries ESLint rule rejects cross-layer violations, bypass attempts, and permits canonical dependencies", () => {
  const linter = new Linter({ configType: "flat" });
  const lint = (relPath, code) =>
    linter.verify(
      code,
      [
        {
          files: ["**/*.{js,mjs,cjs}"],
          languageOptions: { ecmaVersion: "latest", sourceType: "module" },
          plugins: {
            "repo-architecture": { rules: { boundaries: repoBoundaries } },
          },
          rules: { "repo-architecture/boundaries": "error" },
        },
      ],
      { filename: join(repoRoot, relPath) },
    );

  // Forbidden cases (including layer inversions and bypass attempts)
  for (const [relPath, code] of [
    [
      "packages/framework/src/candidate.mjs",
      'import x from "../../../apps/healing-hub/src/console-store.mjs"; export { x };',
    ],
    [
      "apps/healing-hub/src/console-service.mjs",
      'import x from "../../healing-worker/src/config.mjs"; export { x };',
    ],
    [
      "apps/healing-hub/src/console-service.mjs",
      'import x from "./http-transport.mjs"; export { x };',
    ],
    [
      "apps/healing-hub/src/console-domain.mjs",
      'import x from "./console-service.mjs"; export { x };',
    ],
    [
      "apps/healing-hub/src/console-domain.mjs",
      'import x from "./http-transport.mjs"; export { x };',
    ],
    [
      "apps/healing-hub/src/github-verification.mjs",
      'import x from "./console-server.mjs"; export { x };',
    ],
    [
      "apps/healing-hub/src/worker-protocol.mjs",
      'import x from "./console-server.mjs"; export { x };',
    ],
    [
      "apps/healing-worker/src/runtime.mjs",
      'import x from "../../healing-hub/src/console-service.mjs"; export { x };',
    ],
    [
      "apps/healing-worker/src/github-publisher.mjs",
      'import x from "./workspace.mjs"; export { x };',
    ],
    [
      "apps/healing-worker/src/workspace-safety.mjs",
      'import x from "./workspace.mjs"; export { x };',
    ],
    [
      "apps/console/public/monitoring-model.js",
      'import x from "./app.js"; export { x };',
    ],
    [
      "apps/console/public/model.js",
      'import fs from "node:fs"; export { fs };',
    ],
    [
      "apps/console/public/model.js",
      'import x from "../../../packages/framework/src/candidate.mjs"; export { x };',
    ],
    [
      "apps/healing-hub/src/console-server.mjs",
      'import x from "../../console/public/app.js"; export { x };',
    ],
    // Specifier bypass attempts: query suffix, template literal, dynamic import, file://, absolute path
    [
      "apps/healing-hub/src/console-domain.mjs",
      'import x from "./console-service.mjs?v=1"; export { x };',
    ],
    [
      "apps/healing-hub/src/console-domain.mjs",
      'export const load = () => import(`./console-service.mjs`);',
    ],
    [
      "apps/console/public/model.js",
      'export const load = (p) => import(p);',
    ],
    [
      "apps/healing-hub/src/console-domain.mjs",
      'import x from "file:///etc/passwd"; export { x };',
    ],
    [
      "apps/healing-hub/src/console-domain.mjs",
      'import x from "/etc/passwd"; export { x };',
    ],
  ]) {
    const messages = lint(relPath, code);
    assert.equal(
      messages.length,
      1,
      `Expected boundary error for ${relPath}: ${code}`,
    );
    assert.equal(messages[0].ruleId, "repo-architecture/boundaries");
  }

  // Allowed canonical cases
  for (const [relPath, code] of [
    [
      "apps/healing-hub/src/console-domain.mjs",
      'import { matchesProtectedPath } from "../../../packages/framework/src/candidate.mjs"; export { matchesProtectedPath };',
    ],
    [
      "apps/healing-worker/src/config.mjs",
      'import { isHttpsOrLoopbackHttp } from "../../../packages/framework/src/network.mjs"; export { isHttpsOrLoopbackHttp };',
    ],
    [
      "apps/healing-hub/src/console-domain.mjs",
      'import { exportMonitoringConfig } from "../../console/public/monitoring-model.js"; export { exportMonitoringConfig };',
    ],
    [
      "apps/healing-hub/src/console-server.mjs",
      'import { json } from "./http-transport.mjs"; export { json };',
    ],
    [
      "apps/console/public/workbench-trace.js",
      'import { stageLabels } from "./workbench-model.js"; export { stageLabels };',
    ],
  ]) {
    assert.deepEqual(
      lint(relPath, code),
      [],
      `Unexpected boundary error for ${relPath}: ${code}`,
    );
  }
});

test("the public response dispatcher stays within its own 480-line budget", async () => {
  const path = "packages/contract/src/validate.mjs";
  const lines = (await readFile(join(repoRoot, path), "utf8")).split("\n").length;
  assert.ok(lines <= 480, `${path} has ${lines} lines (limit 480); keep response validation in cohesive domains`);
});
