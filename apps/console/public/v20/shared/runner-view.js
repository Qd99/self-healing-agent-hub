import { properties, sourceContent, text } from "./workspace.js";

export function runner(source) {
  return sourceContent(source, (value) =>
    properties([
      ["就绪状态", text(value.state)],
      ["阻塞原因", text(value.reason, "无已报告阻塞")],
      ...Object.entries(value.agents || {}).map(([id, state]) => [
        id,
        text(state),
      ]),
    ]),
  );
}
