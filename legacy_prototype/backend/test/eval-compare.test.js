// test/eval-compare.test.js — Sprint AD, Phase 6: comparing an eval report
// with the baseline.
const test = require('node:test');
const assert = require('node:assert/strict');
const { measure, compare, render, taskChanges } = require('../evals/compare');
const { summarise } = require('../evals/run');

const r = (id, pass, extra = {}) => ({ id, agent: id.split('-')[0], pass, tokens: 1000, iterations: 2, toolCalls: [{}], completionReason: 'natural', error: null, ...extra });

test('measures what the sprint set out to move', () => {
  const m = measure([
    r('nova-a', true, { tokens: 1000, iterations: 2, protocol: { native: 2, json: 0 }, compactions: 0 }),
    r('nova-b', false, { tokens: 3000, iterations: 6, completionReason: 'budget_exceeded', protocol: { native: 1, json: 1 }, compactions: 1 }),
    r('atlas-a', true, { tokens: 2000, iterations: 3, protocol: { native: 3, json: 0 }, compactions: 0 })
  ]);
  assert.equal(m.passRate, 0.667);
  assert.equal(m.medianTokens, 2000);
  assert.equal(m.medianTurns, 3);
  assert.equal(m.budgetExceededShare, 0.333);
  assert.equal(m.nativeTurnShare, 0.857, '6 of 7 turns were native');
  assert.equal(m.compactedRunShare, 0.333);
});

test('an old report without protocol or compaction fields compares on what it has', () => {
  const m = measure([r('nova-a', true)]);
  assert.equal(m.nativeTurnShare, null);
  assert.equal(m.compactedRunShare, null);
  const c = compare({ results: [r('nova-a', true)] }, { results: [r('nova-a', true, { protocol: { native: 2, json: 0 } })] });
  assert.equal(c.delta.nativeTurnShare, null, 'no delta against a missing number');
  assert.match(render(c), /turns on native tool calling\s+—\s+→\s+100%/);
});

test('names the tasks that broke, got fixed, appeared or disappeared', () => {
  const t = taskChanges(
    [r('nova-a', true), r('nova-b', false), r('nova-c', true)],
    [r('nova-a', false), r('nova-b', true), r('nova-d', true)]
  );
  assert.deepEqual(t, { broke: ['nova-a'], fixed: ['nova-b'], added: ['nova-d'], removed: ['nova-c'] });
});

test('a repeated task passes if any repetition passed', () => {
  const t = taskChanges([r('nova-a', true)], [r('nova-a', false, { rep: 0 }), r('nova-a', true, { rep: 1 })]);
  assert.deepEqual(t.broke, []);
});

test('the report summary carries the new measures', () => {
  const s = summarise([r('nova-a', true, { protocol: { native: 1, json: 1 }, compactions: 0 }), r('nova-b', true, { protocol: { native: 2, json: 0 }, compactions: 2 })]);
  assert.equal(s.medianTurns, 2);
  assert.equal(s.budgetExceededShare, 0);
  assert.equal(s.nativeTurnShare, 0.75);
  assert.equal(s.compactedRunShare, 0.5);
});

test('the real baseline compares with itself without change', () => {
  const base = require('../evals/baseline.json');
  const c = compare(base, base);
  assert.equal(c.delta.passRate, 0);
  assert.deepEqual(c.tasks, { fixed: [], broke: [], added: [], removed: [] });
});
