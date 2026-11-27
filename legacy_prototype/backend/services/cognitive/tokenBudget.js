// services/cognitive/tokenBudget.js — how much a turn's tokens count against an
// execution's token ceiling (2026-11-27).
//
// Budgets used to count every token at full weight. About 84% of a run's tokens
// are prompt prefix the provider has already seen (measured on the Sprint AD
// evals, DeepSeek), billed at a small fraction of a new token — third-party
// listings put a DeepSeek cache hit at 2-3% of a miss. Counting them in full
// stopped runs for spend they were not making, and made native tool calling,
// whose extra tokens are almost all repeated definitions, look 31% dearer when
// its new spend was 12% lower.
//
// The weight is 0.1 rather than the 2-3% price ratio: a ceiling also bounds
// context size and latency, which cached tokens still cost, and not every
// provider prices its cache like DeepSeek. Providers that report no cache (Groq,
// Gemini) are unaffected. The executions row keeps the raw totals for telemetry;
// only the ceiling check is weighted (ExecutionManager.evaluateBudget's
// tokenDiscount).

const CACHED_TOKEN_WEIGHT = (() => {
  const v = Number(process.env.CACHED_TOKEN_BUDGET_WEIGHT);
  return process.env.CACHED_TOKEN_BUDGET_WEIGHT !== undefined && Number.isFinite(v) && v >= 0 && v <= 1 ? v : 0.1;
})();

/**
 * The part of a turn's tokens the ceiling does NOT count: (1 - weight) of the
 * cached prompt tokens. Accumulated per run and handed to evaluateBudget.
 */
function cachedDiscount({ tokens = 0, cachedTokens = 0 } = {}, weight = CACHED_TOKEN_WEIGHT) {
  const cached = Math.min(Math.max(0, Number(cachedTokens) || 0), Math.max(0, Number(tokens) || 0));
  return Math.round(cached * (1 - weight));
}

/** What a turn costs against the ceiling: new tokens in full, cached at the weight. */
function budgetTokens(usage = {}, weight = CACHED_TOKEN_WEIGHT) {
  return Math.max(0, Math.round(Number(usage.tokens) || 0) - cachedDiscount(usage, weight));
}

module.exports = { CACHED_TOKEN_WEIGHT, cachedDiscount, budgetTokens };
