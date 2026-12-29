import { icon } from "./icons.js";
import { escapeHtml as e } from "./model.js";
import { uiEmpty, uiStatus } from "./ui.js";
import { table } from "./workbench-view-kit.js";
import { deliveryLabels, deliveryList } from "./v20/shared/delivery-model.js";

const sha = (value) => typeof value === "string" && value.length === 40 && /^[a-f0-9]+$/i.test(value)
  ? `<code>${e(value)}</code>` : "—";

// Only display facts already present in the scoped snapshot. Do not copy raw
// logs, arbitrary links, or turn observed CI into evidence of a release.
function evidence({ ci, target }) {
  return `<details><summary>核验依据</summary>
    <p>${e(ci.reason || deliveryLabels[ci.state])}</p>
    <p>候选基线：${sha(target.baseCommitSha)} · 候选树：${sha(target.expectedTreeSha)}</p>
    <p>任务快照中的独立 QA / Review：未核验。制品：未核验。发布：未核验。在上方交付流水线选择本任务可核对环境观测。</p></details>`;
}

export function renderDeliveryPage(s) {
  const { rows } = deliveryList(s.snapshot);
  const cells = rows.map((row) => {
    const { entry, target, ci } = row;
    const pr = Number.isSafeInteger(target.prNumber) && target.prNumber > 0;
    return [
      e(entry.title), pr ? `#${target.prNumber}` : "—", sha(target.headCommitSha),
      uiStatus({ label: deliveryLabels[ci.state] }) + evidence(row),
    ];
  });
  return `<section class="ui-card" aria-labelledby="delivery-verification-title">
    <header class="ui-section-header"><h2 id="delivery-verification-title">${icon("PackageCheck", 17)}PR 与 CI 核验记录</h2></header>
    ${cells.length ? table(["任务", "PR 编号", "提交", "CI 核验状态"], cells) : uiEmpty({ icon: "PackageCheck", title: "暂无 PR 与 CI 核验记录" })}
    <p class="ui-section-note">PR 合并不等于业务交付。任务快照未接可信部署回执、实际版本或制品；PR/CI 通过不代表部署完成。</p>
  </section>`;
}
