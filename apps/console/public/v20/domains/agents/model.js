export const WIZARD_STEPS = Object.freeze([
  "生成配对码",
  "展示配对码",
  "复制命令",
  "等待接入",
  "接入完成",
]);

export function remainingMs(expiresAt, now = Date.now()) {
  const end = Date.parse(expiresAt);
  if (!Number.isFinite(end)) return 0;
  return Math.max(0, end - now);
}

export function formatCountdown(ms) {
  const total = Math.floor(ms / 1000);
  const mm = String(Math.floor(total / 60)).padStart(2, "0");
  const ss = String(total % 60).padStart(2, "0");
  return `${mm}:${ss}`;
}

export function wizardStep({ pairing, agents }) {
  if (pairing?.used) return 5;
  if (pairing?.copied) return 4;
  if (pairing?.code) return pairing.copied ? 4 : 2;
  if ((agents ?? []).length) return 5;
  return 1;
}
