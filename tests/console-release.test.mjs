import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, copyFile, mkdir } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConsoleServer } from "../apps/healing-hub/src/console-server.mjs";
import { createApiClient } from "../apps/console/public/api-client.js";
import { renderShell } from "../apps/console/public/views.js";

test("an open console notices a different release even when its manager session expired", async (t) => {
  const rootDir = await mkdtemp(join(tmpdir(), "hub-ui-release-"));
  await mkdir(join(rootDir, "configs"));
  for (const name of [
    "healing-config.example.json",
    "healing-rules.example.json",
  ])
    await copyFile(
      new URL("../configs/" + name, import.meta.url),
      join(rootDir, "configs", name),
    );
  let server, origin;
  t.after(async () => {
    await server?.shutdown();
    await rm(rootDir, { recursive: true, force: true });
  });
  async function deploy(tree, consoleToken = "") {
    await server?.shutdown();
    await writeFile(
      join(rootDir, ".release-manifest.json"),
      JSON.stringify({ tree, privateNote: "never-render-this" }),
    );
    server = createConsoleServer({ rootDir, consoleToken });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    origin = "http://127.0.0.1:" + server.address().port;
  }
  const client = () =>
    createApiClient({ fetch: (path, init) => fetch(origin + path, init) });
  const tab = client();
  const render = () =>
    renderShell({
      mode: "live",
      view: "jenkins",
      authRequired: true,
      consoleUpdated: tab.consoleUpdated,
    });
  await deploy("a".repeat(40));
  await tab.getSnapshot();
  await deploy("a".repeat(40));
  await tab.getSnapshot();
  assert.doesNotMatch(render(), /reload-console|never-render-this/);
  await deploy("b".repeat(40), "temporary-login");
  await assert.rejects(tab.getSnapshot(), { status: 401 });
  assert.match(render(), /data-action="reload-console"/);
  assert.doesNotMatch(render(), /never-render-this|bbbbbbbb/);
  tab.clearSession();
  assert.equal(tab.consoleUpdated, true);
  const fresh = client();
  await assert.rejects(fresh.getSnapshot(), { status: 401 });
  assert.equal(fresh.consoleUpdated, false);
});

test("unversioned or malformed responses and abandoned reads do not flag updates", async () => {
  const versions = [
    null,
    "invalid",
    "1".repeat(16),
    "2".repeat(16),
    "1".repeat(16),
  ];
  const client = createApiClient({
    fetch: async () => {
      const value = versions.shift();
      return Response.json(
        {},
        { headers: value ? { "X-Heal-Console": value } : {} },
      );
    },
  });
  for (let i = 0; i < 3; i++) await client.getSnapshot();
  const abort = new AbortController();
  const stale = client.getSnapshot({ signal: abort.signal });
  abort.abort();
  await stale.catch(() => {});
  await client.getSnapshot();
  assert.equal(client.consoleUpdated, false);
});
