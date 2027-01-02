async function settle(promise) {
  try {
    return { state: "ready", value: await promise };
  } catch (error) {
    return { state: error?.status === 422 ? "unconfigured" : "error", error: error?.message || "读取失败" };
  }
}

export async function loadRadar(api, page = 1) {
  const records = await settle(
    api.readExisting("recordsRead", { query: { kind: "radar", page, pageSize: 20 } }),
  );
  const topology = await settle(api.hub("phase3Get", "/topology/services"));
  return {
    records,
    topology: topology.state === "ready" ? topology.value : topology,
  };
}

export async function registerRadar(api, body) {
  return api.hub("writeAdvanced", "radar-register", body);
}
