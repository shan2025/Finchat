// test/token-budget.test.js — cached prompt tokens count at a discount against
// token ceilings (2026-11-27). Pure arithmetic; the loop's use of it is covered
// in cognitive-core-budget.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');

const { cachedDiscount, budgetTokens, CACHED_TOKEN_WEIGHT } = require('../services/cognitive/tokenBudget');
const { evaluateBudget } = require('../services/cognitive/ExecutionManager');

test('the default weight is 0.1', () => {
  assert.equal(CACHED_TOKEN_WEIGHT, 0.1);
});

test('new tokens count in full, cached prompt tokens at the weight', () => {
  // 3,000 tokens, 2,800 of them cached: 200 new + 280 cached-at-0.1.
  assert.equal(budgetTokens({ tokens: 3000, cachedTokens: 2800 }), 480);
  assert.equal(cachedDiscount({ tokens: 3000, cachedTokens: 2800 }), 2520);
  assert.equal(budgetTokens({ tokens: 3000, cachedTokens: 2800 }, 1), 3000, 'weight 1 is the old rule');
  assert.equal(budgetTokens({ tokens: 3000, cachedTokens: 2800 }, 0), 200, 'weight 0 counts new tokens only');
});

test('a provider that reports no cache is unaffected, and nonsense cannot go negative', () => {
  assert.equal(budgetTokens({ tokens: 3000 }), 3000);
  assert.equal(budgetTokens({ tokens: 3000, cachedTokens: 9000 }), 300, 'cached can never exceed the total');
  assert.equal(budgetTokens({ tokens: 3000, cachedTokens: -50 }), 3000);
  assert.equal(budgetTokens({}), 0);
});

test('evaluateBudget checks the discounted figure and still reports the raw one', () => {
  const row = {
    iterations_used: 1, max_iterations: 8, tool_calls_used: 0, max_tool_calls: 5,
    tokens_used: 20000, max_tokens: 15000, max_runtime_seconds: 600, created_at: new Date().toISOString()
  };
  assert.equal(evaluateBudget(row).details.tokens.breached, true, 'no discount: over');
  const v = evaluateBudget(row, Date.now(), { tokenDiscount: 12000 });
  assert.equal(v.details.tokens.breached, false);
  assert.equal(v.details.tokens.used, 8000);
  assert.equal(v.details.tokens.raw, 20000);
  assert.equal(evaluateBudget(row, Date.now(), { tokenDiscount: 99999 }).details.tokens.used, 0);
});
