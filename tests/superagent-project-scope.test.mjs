import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createV20Hub } from "./helpers/v20-hub.mjs";

const api = "/api/healing/superagent";

test("rooms and dispatch events follow the configured project, never a request parameter", async (t) => {
  const hub = await createV20Hub(t);
  const headers = { Authorization: "Bearer " + hub.token, Origin: hub.base };
  const config = JSON.parse(await readFile(join(hub.rootDir, "configs/healing-config.example.json"), "utf8"));
  const writeProject = async (id, repo) => {
    const project = { ...config.project, id, repo };
    await writeFile(join(hub.rootDir, "configs/healing-config.json"), JSON.stringify({ ...config, project }));
  };
  const read = async path => {
    const response = await hub.request(api + path, {headers});
    assert.equal(response.status, 200);
    return response.json();
  };
  await writeProject("first", "owner/one");
  const room = await hub.request(api + "/rooms", {method:"POST",headers,body:{name:"room A",type:"task"}});
  assert.equal(room.status,201);
  const {room:{id}} = await room.json();
  await writeProject("second", "owner/one");
  assert.deepEqual((await read("/rooms?projectId=first")).rooms, []);
  assert.deepEqual((await read("/events")).events, []);
  assert.equal((await hub.request(api + "/rooms/" + id + "/messages", {headers})).status,404);
  await writeProject("first","owner/other");
  assert.deepEqual((await read("/rooms")).rooms, []);
  await writeProject("first","owner/one");
  assert.equal((await read("/rooms")).rooms[0].id,id);
});

test("collaboration requires the console administrator and session writes require CSRF", async (t) => {
  const hub = await createV20Hub(t);
  const rooms = api + "/rooms";
  assert.equal((await hub.request(rooms)).status,401);
  const session = await hub.login();
  const headers = {Cookie:session.cookie,Origin:hub.base};
  const body = {type:"task",name:"test"};
  assert.equal((await hub.request(rooms,{method:"POST",headers,body})).status,403);
  assert.equal((await hub.request(rooms,{method:"POST",headers:{...headers,"x-heal-csrf":session.csrf},body})).status,201);
  assert.equal((await hub.request(api + "/agents/agent-0001/model-config",{method:"PUT",headers,body:{}})).status,403);
});

test("legacy pairing requires explicit ownership once, survives project changes and rejects other scopes", async (t) => {
  const { createSuperagentService } = await import("../apps/healing-hub/src/superagent-service.mjs");
  const env = {};
  const hub = await createV20Hub(t, {integrationsEnv:env});
  const legacy = createSuperagentService({dataDir:join(hub.rootDir,"data")});
  const {pairingCode}=await legacy.createPairingCode({}, "管理员");
  const old=await legacy.registerRuntime({pairingCode,machineName:"fixture",agentName:"existing",clis:[]});
  await legacy.close();
  const headers = {Authorization:"Bearer "+hub.token, Origin:hub.base};
  const agents=()=>hub.request(api+"/agents",{headers});
  const beat=()=>hub.request(api+"/heartbeat",{method:"POST",body:{nodeCredential:old.nodeCredential}});
  const config=JSON.parse(await readFile(join(hub.rootDir,"configs/healing-config.example.json"),"utf8"));
  const {id,repo}=config.project;
  const first=await agents();
  assert.equal(first.status,409);
  assert.equal((await first.json()).error.code,"LEGACY_SCOPE_REQUIRED");
  env.HEALING_LEGACY_SUPERAGENT_SCOPE=JSON.stringify([id,repo,"not-owner"]);
  assert.equal((await agents()).status,409);
  env.HEALING_LEGACY_SUPERAGENT_SCOPE=JSON.stringify([id,repo,"管理员"]);
  assert.equal((await (await agents()).json()).agents[0].id,old.agent.id);
  assert.equal((await beat()).status,200);
  delete env.HEALING_LEGACY_SUPERAGENT_SCOPE;
  const path=join(hub.rootDir,"configs/healing-config.json");
  await writeFile(path,JSON.stringify({...config,project:{...config.project,id:"other"}}));
  assert.deepEqual((await (await agents()).json()).agents,[]);
  assert.equal((await beat()).status,401);
  await writeFile(path,JSON.stringify(config));
  assert.equal((await beat()).status,200);
});
