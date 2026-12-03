import js from "@eslint/js";
import globals from "globals";
import consoleBoundaries from "./scripts/eslint/console-boundaries.mjs";

export default [
  {
    ignores: [
      "**/node_modules/**",
      "**/dist/**",
      "**/build/**",
      "**/coverage/**",
      "**/.nyc_output/**",
      "**/.healing/**",
      // Embedded upstream has an independent toolchain and own tests.
      "apps/agent-autoloop/**",
    ],
  },
  {
    files: ["**/*.{js,mjs,cjs}"],
    languageOptions: { ecmaVersion: "latest" },
    linterOptions: { reportUnusedDisableDirectives: "error" },
    rules: {
      ...js.configs.recommended.rules,
      // Storage and focus recovery intentionally tolerate unavailable browser APIs.
      "no-empty": ["error", { allowEmptyCatch: true }],
    },
  },
  {
    files: [
      "apps/healing-hub/**/*.{js,mjs,cjs}",
      "apps/healing-worker/**/*.{js,mjs,cjs}",
      "apps/autoloop-intake/**/*.mjs",
      "packages/framework/**/*.mjs",
      "packages/contract/**/*.mjs",
      "apps/console/test/**/*.mjs",
      "scripts/**/*.{js,mjs,cjs}",
      "tests/**/*.{js,mjs,cjs}",
      "*.config.{js,mjs,cjs}",
    ],
    languageOptions: { globals: globals.nodeBuiltin },
  },
  {
    files: ["apps/console/public/**/*.js"],
    languageOptions: { globals: globals.browser },
  },
  {
    // Exact, checksum-pinned third-party parser. First-party code stays checked.
    files: ["apps/console/public/vendor/marked-18.4.0.js"],
    rules: {
      "no-useless-escape": "off",
      "no-control-regex": "off",
      "no-cond-assign": "off",
      "no-unused-vars": "off",
    },
  },
  {
    files: ["apps/console/public/v20/**/*.js"],
    plugins: { architecture: { rules: { boundaries: consoleBoundaries } } },
    rules: { "architecture/boundaries": "error" },
  },
  {
    files: ["tests/console-task-controller.test.mjs"],
    // This Node test explicitly installs and restores its own document mock.
    languageOptions: { globals: { document: "readonly" } },
  },
];
