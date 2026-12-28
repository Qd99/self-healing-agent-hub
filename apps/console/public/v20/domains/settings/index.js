import { empty } from "../../shared/view.js";
import { listTable, panel } from "../../shared/workspace.js";

const sources = [
  ["Jenkins", "jenkins", "#jenkins", "查看构建"],
  ["GitHub CI 核验", "verification", "#delivery", "查看交付核验"],
];
const configured = (flag) =>
  flag === true ? "已配置 · 连接未验证" : flag === false ? "未配置" : "未提供配置状态";

// This index reflects configuration from the current Hub snapshot, not a new
// connectivity check. Never expose configuration values or an upstream URL.
export function renderConnectionSources(snapshot, sourceState = "ready") {
  const messages = { loading: "正在读取配置", stale: "配置已过期，本次未核实",
    forbidden: "无权读取配置", blocked: "当前会话无法读取配置", "signed-out": "请先登录查看配置" };
  const rows = sourceState === "ready" && snapshot
    ? listTable(["服务", "配置状态", "入口"], sources.map(([name, key, href, action]) =>
        [name, configured(snapshot.integrations?.[key]?.configured), `<a href="${href}">${action}</a>`]))
    : empty(Object.hasOwn(messages, sourceState) ? messages[sourceState] : "本次配置状态未确认");
  return panel("服务来源", rows, "读取当前项目配置，不检查外部服务。",
    '<a href="../#settings">完整连接设置</a>');
}
