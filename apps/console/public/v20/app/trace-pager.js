// Page only the stored trace read; never reload other connectors on "next".
const nat = (n) => Number.isSafeInteger(n) && n >= 0;
const invalid = () => ({ state: "error" });

function checked(resource, scope, workflow, after, frozen) {
  if (resource?.state !== "ready") return resource;
  const d = resource.value;
  if (!scope || resource.queryWorkflow !== workflow || !d || !Array.isArray(d.items) ||
      d.items.length > 200 || typeof d.hasMore !== "boolean" || !nat(d.latest) ||
      !nat(d.cursor) || d.cursor < after || d.cursor > d.latest) return invalid();
  const upper = d.visibleLatest, known = nat(upper);
  if ((known && (upper > d.latest || d.cursor > upper)) ||
      (frozen !== null && (!known || upper !== frozen))) return invalid();

  let previous = after;
  const bound = (r) => r?.project === scope && (!workflow || r.workflow === workflow || r.task === workflow);
  for (const row of d.items) {
    if (!bound(row) || !nat(row.cursor) || row.cursor <= previous || row.cursor > d.cursor) return invalid();
    previous = row.cursor;
  }
  if (previous !== d.cursor || (d.hasMore && previous <= after)) return invalid();
  // An unversioned first page can show its own scoped observations. No graph
  // or continuation can be attributed to a frozen upper in that situation.
  if (!known) return { ...resource, unverifiedBoundary: true,
    value: { ...d, graph: null, graphTruncated: false } };
  if (d.hasMore ? previous >= upper : previous !== upper) return invalid();
  // Graphs may include older pages; their nodes still must be in this window.
  if (d.graph?.nodes && (!Array.isArray(d.graph.nodes) || d.graph.nodes.length > 500 ||
      !d.graph.nodes.every((r) => bound(r) && nat(r.cursor) && r.cursor > 0 && r.cursor <= upper)))
    return invalid();
  return resource;
}

export function createTracePager(api, changed) {
  let epoch, scope, workflow, request, overlay, upper = null;
  function reset() {
    request?.abort();
    request = null; overlay = null; upper = null;
  }
  function view(first) {
    const source = overlay || checked(first, scope, workflow, 0, null);
    return { source, later: Boolean(overlay), unverifiedBoundary: source?.unverifiedBoundary === true,
      more: source?.state === "ready" && !source.unverifiedBoundary && source.value.hasMore };
  }
  return {
    bind(key, projectScope, selectedWorkflow) {
      if (key === epoch) return;
      reset(); epoch = key; scope = projectScope; workflow = selectedWorkflow;
    },
    view,
    reset,
    async next(first) {
      const page = view(first);
      if (!epoch || request || !page.more) return;
      const data = page.source.value, after = data.cursor;
      upper ??= data.visibleLatest;
      const query = { ...(workflow ? { workflow } : {}), after, until: upper };
      const current = new AbortController(); request = current;
      overlay = { state: "loading" }; changed();
      try {
        const value = await api.readExisting("traceRead", { query, signal: current.signal });
        if (request !== current) return;
        overlay = checked({ state: "ready", value, queryWorkflow: workflow }, scope, workflow, after, upper);
      } catch (error) {
        if (request !== current) return;
        overlay = { state: [401, 403].includes(error?.status) ? "forbidden" : "error" };
      }
      request = null; changed();
    },
  };
}
