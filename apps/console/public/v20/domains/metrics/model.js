export function metricsPageModel(snapshot, resources = {}) {
  const monitoring = snapshot?.monitoring ?? null;
  const ai = resources.ai?.value ?? null;
  return {
    configured: monitoring?.configured === true,
    monitoring,
    revision: snapshot?.configRevisions?.monitoring ?? 0,
    series: resources.metrics?.value ?? null,
    ai,
    aiEmpty: !ai || ai.empty === true || Number(ai.runCount) === 0,
  };
}

export function monitoringBody(values, revision) {
  return {
    expectedConfigRevision: Number(revision),
    monitoring: {
      grafana: {
        baseUrl: values.baseUrl,
        dashboardUid: values.dashboardUid,
        dashboardSlug: values.dashboardSlug || undefined,
        orgId: values.orgId === "" ? undefined : Number(values.orgId),
        namespaceVariable: values.namespaceVariable || "namespace",
        datasourceVariable: values.datasourceVariable || "datasource",
      },
      datasource: {
        type: "prometheus",
        uid: values.datasourceUid,
        name: values.datasourceName,
      },
      namespaces: String(values.namespaces || "")
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
    },
  };
}
