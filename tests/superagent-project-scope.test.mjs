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
