export async function loadAgentsState(api) {
  const payload = await api.superagent("superagentAgents");
  return {
    agents: payload.agents ?? [],
    runtimes: payload.runtimes ?? [],
    error: null,
  };
}
