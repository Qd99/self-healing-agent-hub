import assert from "node:assert/strict";
import test from "node:test";
import { createAdvancedRoutes } from "../apps/healing-hub/src/advanced-routes.mjs";

for (const [scenario, code] of [
  ["disabled", "ADVANCED_DISABLED"],
  ["read-only", "STORE_READ_ONLY"],
  ["project change", "ADVANCED_CONFLICT"],
])
  test(
    "trace merge gate rejects " + scenario + " before persisting a decision",
    async () => {
      let calls = 0;
      let writes = 0;
      const service = {
        advanced: { enabled: scenario !== "disabled" },
        advancedProject: async () => ({
          repo: "team/repo",
          id:
            ++calls > 1 && scenario === "project change" ? "other" : "project",
        }),
        snapshot: async () => ({
          storage: { status: scenario === "read-only" ? "read-only" : "ready" },
        }),
        traceQuality: {
          merged: async () => {
            writes++;
          },
        },
      };
      const { manager } = createAdvancedRoutes({
        service,
        env: {},
        auth: { assertWrite() {} },
        requireMethod() {},
        readBody: async () => ({}),
        json() {},
      });
      await assert.rejects(
        manager(
          "/advanced/trace-quality/merged",
          { url: "/" },
          {},
          { actor: "manager" },
        ),
        { code },
      );
      assert.equal(writes, 0);
    },
  );
