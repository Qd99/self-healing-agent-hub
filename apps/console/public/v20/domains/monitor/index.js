import { empty, formatTime } from "../../shared/view.js";
import { listTable, panel, sourceContent, text } from "../../shared/workspace.js";

const categories = {
  "hub-queue": "Hub 排队数量", "hub-long-queue": "Hub 排队时长",
  "hub-store-read-only": "Hub 存储只读", "worker-no-online-engine": "执行器可用性",
  "jenkins-last-build-failed": "Jenkins 构建结果", "jenkins-read-unavailable": "Jenkins 读取状态",
};

export const historyNavigation = () =>
  '<p class="v-note"><a href="#monitor?record=history">查看 Hub 项目告警历史</a> · 与当前命名空间的活动告警分开记录。</p>';

export function renderAlertHistory(resource) {
  const body = resource?.state === "disabled" ? empty("Hub 历史记录未启用")
    : resource?.state === "unauthenticated" ? empty("历史记录未获认证，请核对当前会话")
    : resource?.state === "scope-unverified" ? empty("无法核实历史所属项目，请重新核对")
    : sourceContent(resource, (page) => {
      if (!page.items.length) return empty("本次未返回历史记录", "本页没有可核对项目的历史行，不代表当前状态或全部过往记录。");
      return listTable(["类别", "当时记录", "记录时间（北京时间）"], page.items.map((r) => [
        text(Object.hasOwn(categories, r.key) ? categories[r.key] : "未识别"),
        text(r.state === "firing" ? "记录为触发" : r.state === "resolved" ? "记录为解除" : "未核验"),
        text(formatTime(r.at)),
      ]), "本次未返回历史记录") + `<p class="v-note">按入账顺序显示第 1 页 · 共 ${text(page.total)} 条历史记录。</p>`;
    });
  return panel("Hub 项目告警历史", body, "来自本地状态变化台账，不代表当前故障或实时恢复；不按监控命名空间筛选。",
    '<a href="#monitor">返回当前监控</a>');
}
