import { periodDays } from "../../shared/period-analytics.js";
import { overviewPageModel } from "./model.js";

export function overviewState(snapshot, ui = {}, metrics = null) {
  return {
    model: overviewPageModel(snapshot, { days: periodDays(ui.days), now: ui.now }),
    metrics:
      metrics && metrics.state === "ready"
        ? metrics
        : { state: metrics?.state || "unconfigured", value: null },
  };
}
