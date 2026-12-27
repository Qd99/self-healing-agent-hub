import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { createConsoleServer } from "../../apps/healing-hub/src/console-server.mjs";
import { validateStoredState } from "../../apps/healing-hub/src/console-domain.mjs";
import { operations } from "../../packages/contract/src/console-p1.mjs";
import { delivered, facts, generatedAt, project } from "./delivery-b-evidence.mjs";

// existingOperations.deliveryRead: authenticated session GET, no parameters. Bind the
// cookie to the project at session creation; a project change requires a fresh login.
// Return project, generatedAt, revision and scoped publicTask rows for the existing view.
// Each row adds deliveryEvidence {mode:"fixture", artifacts, environments, reasons}.
// artifacts contains only verified summaries. environments contains only confirmed
// selections, each with its own runtime state. reasons are machine-readable codes.
// No provider => empty evidence. No new exported evaluator is part of this contract.
// Use a literal for the request so a missing operation fails at the HTTP boundary.
export const deliveryPath = "/api/healing/workbench/delivery";
export async function openHub(t, { tasks = [delivered()], shared = false, provider = true } = {}) {
  const rootDir = await mkdtemp(join(tmpdir(), "qa-delivery-b-"));
  const dataDir = join(rootDir, "data");
  let server;
  t.after(async () => {
    try { await server?.shutdown(); }
    finally { await rm(rootDir, { recursive: true, force: true }); }
  });
  const outbound = [];
  const forbidden = () => { outbound.push("external transport"); throw new Error("fixture is offline"); };
  t.mock.method(globalThis, "fetch", forbidden);
  t.mock.method(Socket.prototype, "connect", forbidden);
  const configs = join(rootDir, "configs");
  await mkdir(configs);
  await mkdir(dataDir);
  const configureProject = (current) => writeFile(join(configs, "healing-config.json"), JSON.stringify({
    project: current, engines: { fast: { type: "pull-worker" } }, safety: { protectedPaths: [] }, triggers: {},
  }));
  await configureProject(project);
  await writeFile(join(configs, "healing-rules.json"), '{"version":"1","rules":[]}');
  const initial = { schemaVersion: 1, revision: 12, configRevisions: { rules: 0, monitoring: 0 },
    tasks, activity: [], workers: [], requests: [], ruleOverrides: [], monitoring: null,
    pathPolicies: [{ repo: project.repo, revision: 0, protectedPaths: [] }] };
  validateStoredState(initial);
  const statePath = join(dataDir, "console-state.json");
  await writeFile(statePath, JSON.stringify(initial));
  const calls = [];
  const h = { dataDir, statePath, outbound, calls, input: facts(), configureProject,
    state: async () => JSON.parse(await readFile(statePath, "utf8")) };
  server = createConsoleServer({
    rootDir, dataDir, clock: () => Date.parse(generatedAt), integrationsConfig: {},
    consoleToken: "paper-fixture-manager", workerToken: "paper-fixture-worker",
    integrationsEnv: { HUB_ADVANCED_ENABLED: "1", ...(shared ? { HEALING_SHARED_STATE: "1" } : {}) },
    integrationsFetch: forbidden, grafanaFetch: forbidden,
    ...(provider ? { deliveryEvidenceProvider: { read(binding) {
      calls.push(structuredClone(binding));
      return structuredClone(h.input);
    } } } : {}),
  });
  h.request = (url, { method = "GET", headers = {} } = {}) => new Promise((resolve, reject) => {
    const req = Object.assign(Readable.from([]), { url, method, socket: { remoteAddress: "127.0.0.1" },
      headers: { host: "fixture.invalid", origin: "https://fixture.invalid", ...headers } });
    const res = {
      writeHead(status, fields) { this.status = status; this.fields = fields; this.headersSent = true; },
      end(body) {
        try { resolve({ status: this.status, headers: this.fields, body: JSON.parse(body) }); }
        catch (error) { reject(error); }
      },
      destroy: () => reject(new Error("in-process response destroyed")),
    };
    server.emit("request", req, res);
  });
  // Session bootstrap is outside the measured read window. It also exercises the actual
  // configuration loader, primary-store validator, auth and JSON transport on the old tree.
  const login = await h.request(operations.sessionCreate.path, { method: "POST",
    headers: { authorization: "Bearer paper-fixture-manager" } });
  assert.equal(login.status, 200, "fixture login: " + JSON.stringify(login.body.error));
  assert.deepEqual(login.body.snapshot.project, project);
  assert.equal(login.body.snapshot.auth.required, true);
  h.cookie = login.headers["Set-Cookie"].split(";")[0];
  h.csrf = login.body.snapshot.csrfToken;
  h.login = login.body.snapshot;
  h.get = (path = deliveryPath) => h.request(path, { headers: { cookie: h.cookie } });
  h.read = async () => {
    const r = await h.get();
    assert.equal(r.status, 200, "authorized deliveryRead: " + JSON.stringify(r.body.error));
    assert.equal(r.headers["Cache-Control"], "no-store");
    assert.deepEqual(r.body.project, project);
    assert.equal(r.body.generatedAt, generatedAt);
    assert.ok(Number.isSafeInteger(r.body.revision));
    assert.ok(Array.isArray(r.body.tasks));
    assert.deepEqual(outbound, []);
    return r.body;
  };
  h.evidence = async (id = tasks[0].task.id) => {
    const data = await h.read();
    const item = data.tasks.find((row) => row.task.id === id);
    assert.ok(item, "scoped task must remain visible");
    assert.equal(item.deliveryEvidence.mode, "fixture");
    return item.deliveryEvidence;
  };
  return h;
}
