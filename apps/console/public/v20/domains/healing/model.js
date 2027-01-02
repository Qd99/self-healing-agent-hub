export function healingPageModel(resources = {}) {
  const feed = resources.alerts?.value ?? { items: [], sources: [], configured: false };
  return {
    items: feed.items ?? [],
    sources: feed.sources ?? [],
    configured: feed.configured === true,
    connection: feed.connection || (feed.configured ? "已接入告警源" : "未接入数据源（含配置入口）"),
    findings: resources.findings?.value?.items ?? [],
  };
}
