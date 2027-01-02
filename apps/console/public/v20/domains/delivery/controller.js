async function settle(promise) {
  try {
    return { state: "ready", value: await promise };
  } catch (error) {
    return {
      state: error?.status === 422 ? "unconfigured" : "error",
      error: error?.message || "读取失败",
    };
  }
}

export async function loadDelivery(api) {
  const deploy = await settle(api.hub("phase3Get", "/deploy/environments"));
  let argo = { state: "unconfigured" };
  try {
    argo = await settle(api.readExisting("deliveryEnvironmentRead"));
  } catch {
    argo = { state: "unconfigured" };
  }
  return {
    deploy: deploy.state === "ready" ? deploy.value : deploy,
    argo,
  };
}

export async function mutateDelivery(api, action, body) {
  const path =
    action === "release"
      ? "/deploy/releases"
      : action === "freeze" || action === "unfreeze"
        ? "/deploy/freeze"
        : "/deploy/rollback";
  return api.hub("phase3Send", path, "POST", { ...body, action });
}
