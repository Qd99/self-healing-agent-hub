export function requirementsModel({ inbox, plans, issues, zentao, draft } = {}) {
  const inboxItems = inbox?.items ?? [];
  const planItems = plans?.plans ?? [];
  const issueItems = issues?.items ?? [];
  return {
    inbox: inboxItems,
    plans: planItems,
    issues: issueItems,
    zentao: zentao?.items ?? zentao?.stories ?? [],
    draft: draft ?? null,
    empty: !inboxItems.length && !planItems.length && !issueItems.length,
  };
}

export function planProgress(plan) {
  const nodes = plan?.nodes ?? [];
  const done = nodes.filter((node) => node.status === "completed").length;
  return { done, total: nodes.length };
}
