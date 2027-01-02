import { recordedUtcMs } from "../../shared/recorded-utc.js";

// The compact range and each expanded row use the same observation window.
export function workerReading(w, sampledAt) {
  const at = recordedUtcMs(w?.at), valid = Number.isFinite(at) && Number.isFinite(sampledAt) && at <= sampledAt;
  const amount = value => valid && Number.isSafeInteger(value) && value >= 0 && value <= 1e15 ? value : null;
  return { agent: typeof w?.agent === "string" && w.agent.length <= 160 ? w.agent : null,
    at: Number.isFinite(at) ? at : null, valid, rss: amount(w?.rssBytes), cpu: amount(w?.cpuMs) };
}
