async function settle(promise) {
  try {
    return { state: "ready", value: await promise };
  } catch (error) {
    return { state: error?.status === 422 ? "unconfigured" : "error", error: error?.message || "读取失败" };
  }
}

export async function loadKnowledge(api, ui = {}) {
  const query = new URLSearchParams();
  if (ui.query) query.set("q", ui.query);
  const docs = await settle(api.hub("phase3Get", `/knowledge/docs${query.size ? `?${query}` : ""}`));
  const records = await settle(api.readExisting("recordsRead", { query: { kind: "knowledge", page: 1, pageSize: 20 } }));
  return {
    docs: docs.state === "ready" ? docs.value : docs,
    records,
  };
}

export async function saveKnowledgeDoc(api, body) {
  return api.hub("phase3Send", "/knowledge/docs", "POST", body);
}
