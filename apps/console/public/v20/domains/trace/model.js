export function tracePageModel({ trace, quality, tasks } = {}) {
  const items = trace?.items ?? [];
  const otlp = items.filter((row) => row.source === "otlp" && row.traceId && row.spanId);
  const historical = (tasks ?? []).filter((row) => Array.isArray(row.trace) && row.trace.length);
  return {
    items,
    otlp,
    historical,
    quality: quality ?? null,
    hasOtlp: otlp.length > 0,
    hasHistory: historical.length > 0,
  };
}

export function waterfallBars(spans) {
  if (!spans.length) return [];
  const starts = spans.map((row) => Number(row.startMs)).filter(Number.isFinite);
  const ends = spans.map((row) => Number(row.endMs)).filter(Number.isFinite);
  if (!starts.length || !ends.length) return [];
  const min = Math.min(...starts);
  const max = Math.max(...ends);
  const span = Math.max(1, max - min);
  return spans.map((row) => ({
    ...row,
    left: Number.isFinite(row.startMs) ? ((row.startMs - min) / span) * 100 : 0,
    width: Number.isFinite(row.startMs) && Number.isFinite(row.endMs)
      ? Math.max(2, ((row.endMs - row.startMs) / span) * 100)
      : 0,
  }));
}
