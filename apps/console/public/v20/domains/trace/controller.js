import { sourceError } from "../../shared/observe.js";

async function settle(loader) {
  try {
    return { state: "ready", value: await loader() };
  } catch (error) {
    const observed = sourceError(error);
    return { state: observed.unconfigured ? "unconfigured" : "error", error: error.message, status: error.status, code: error.code };
  }
}

export async function loadTrace(api) {
  const [trace, quality] = await Promise.all([
    settle(() => api.readExisting("traceRead", { query: {} })),
    settle(() => api.hub("readAdvanced", "trace-quality", {})),
  ]);
  return { trace, quality };
}
