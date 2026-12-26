export const DEFAULT_CONTEXT_BUDGET = Object.freeze({
  maxInputTokens: 192 * 1024,
  maxMessages: 64,
});

export function validContextLimits({ maxInputTokens, maxMessages }) {
  return (
    Number.isSafeInteger(maxInputTokens) &&
    maxInputTokens >= 1024 &&
    maxInputTokens <= DEFAULT_CONTEXT_BUDGET.maxInputTokens &&
    Number.isSafeInteger(maxMessages) &&
    maxMessages >= 2 &&
    maxMessages <= 1024
  );
}

export function budgetTriggers({
  tokens,
  messages,
  maxInputTokens,
  maxMessages,
  oversizedLog,
}) {
  const reasons = [];
  if (tokens * 10 >= maxInputTokens * 9) reasons.push("tokens");
  if (messages * 10 >= maxMessages * 9) reasons.push("messages");
  if (oversizedLog) reasons.push("log");
  return reasons;
}
