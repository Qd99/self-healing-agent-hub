export function recordedUtcMs(value) {
  const ms = typeof value === "string" ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms)) return NaN;
  const iso = new Date(ms).toISOString();
  return value === iso || value === iso.replace(".000Z", "Z") ? ms : NaN;
}
