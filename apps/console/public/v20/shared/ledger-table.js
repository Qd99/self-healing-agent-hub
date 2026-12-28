import { e, formatTime } from "./view.js";
import { listTable, panel, sourceContent, text } from "./workspace.js";

const when = (at) => e(formatTime(at));
export function records(source, title, noData, detail, detailColumn = 0) {
  return panel(
    title,
    sourceContent(
      source,
      (data) =>
        listTable(
          ["键", "版本", "操作者", "时间"],
          data.items.map((row) => {
            const cells = [text(row.key), text(row.version), text(row.actor), when(row.at)];
            if (detail) cells[detailColumn] += detail(row);
            return cells;
          }),
          noData,
        ) +
        `<p class="v-note">第 ${text(data.page)} 页 / ${text(data.pageCount)} · 共 ${text(data.total)} 项。</p>`,
    ),
    "来源：Hub 项目账本 · 当前只读。",
  );
}
