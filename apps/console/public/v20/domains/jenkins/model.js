export function jenkinsPageModel(snapshot, resources = {}) {
  const source = snapshot?.integrations?.jenkins;
  const feed = resources.builds?.value;
  return {
    configured: source?.configured === true,
    source,
    builds: feed?.items ?? [],
    state: resources.builds?.state || (source?.configured ? "ready" : "unconfigured"),
    imported: (snapshot?.tasks ?? []).filter((item) => item.task?.payload?.context?.source?.kind === "jenkins"),
  };
}
