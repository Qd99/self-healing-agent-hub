export function topologyEmpty(topology) {
  return !topology || topology.empty === true || !topology.nodes?.length || !topology.edges?.length;
}
