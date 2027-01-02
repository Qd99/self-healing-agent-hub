import test from "node:test";
import assert from "node:assert/strict";
import {
  museRegistry,
  parseMuseRoute,
  museHref,
  isMuseLegacyHash,
} from "../public/v20/app/muse-routes.js";

test("Muse shell exposes exactly 17 primary routes in five groups", () => {
  assert.equal(Object.keys(museRegistry).length, 17);
  assert.deepEqual(
    [...new Set(Object.values(museRegistry).map((item) => item.group))],
    ["工作区", "协作", "研发", "运维", "其他"],
  );
  assert.equal(parseMuseRoute("#approvals").page, "approvals");
  assert.equal(museHref({ page: "approvals" }), "#approvals");
});

test("legacy hashes land on Muse drawers and replacement routes", () => {
  assert.equal(parseMuseRoute("#settings").openConfig, true);
  assert.equal(parseMuseRoute("#rules").page, "engine");
  assert.equal(parseMuseRoute("#safety").page, "engine");
  assert.equal(parseMuseRoute("#monitor").page, "metrics");
  assert.equal(parseMuseRoute("#audit").page, "activity");
  assert.equal(parseMuseRoute("#workers").page, "agents");
  assert.equal(isMuseLegacyHash("#settings"), true);
});
