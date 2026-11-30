import { icon } from "./icons.js";
import { escapeHtml as e } from "./model.js";
import { uiEmpty, uiStatus } from "./ui.js";
import { table } from "./workbench-view-kit.js";

export function renderDeliveryPage(s) {
  const records = s.snapshot.tasks.filter(
    (item) => item.result?.changes?.pr || item.verification,
  );
  const rows = records.map((item) => {
    const { pr, commit } = item.result?.changes ?? {};
    return [
      e(item.title),
      pr ? `#${e(pr)}` : "—",
      commit ? `<code>${e(commit)}</code>` : "—",
      uiStatus({ label: item.verification?.status || "未核验" }),
    ];
  });
  return `<section class="ui-card" aria-labelledby="delivery-verification-title">
    <header class="ui-section-header"><h2 id="delivery-verification-title">${icon("PackageCheck", 17)}PR 与 CI 核验记录</h2></header>
    ${rows.length ? table(["任务", "PR 编号", "提交", "CI 核验状态"], rows) : uiEmpty({ icon: "PackageCheck", title: "暂无 PR 与 CI 核验记录" })}
    <p class="ui-section-note">未接可信部署回执、实际版本或制品；PR/CI 通过不代表部署完成。</p>
  </section>`;
}
