// test/hooks.test.js — Sprint AD, Phase 5: the loop's extension points.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test.describe('hook runner', () => {
  const hooks = require('../services/cognitive/hooks');
  const added = [];
  const add = (h) => added.push(hooks.registerHook(h));
  test.afterEach(() => { while (added.length) added.pop()(); });

  test('the built-ins are registered in order', () => {
    assert.deepEqual(hooks.listHooks(), ['duplicate-call-guard', 'brainstream-tool-pulses', 'execution-log', 'sentinel-audit']);
  });

  test('a guard registered later still runs before the observers', () => {
    add({ name: 'late-guard', beforeTool() {} });
    const names = hooks.listHooks();
    assert.ok(names.indexOf('late-guard') < names.indexOf('brainstream-tool-pulses'),
      'a refused call must not be pulsed as started');
  });

  test('beforeTool can refuse, and the first refusal wins', async () => {
    add({ name: 'no-gmail', beforeTool: (c) => (c.tool === 'gmail' ? { deny: true, reason: 'nope', code: 'no_gmail' } : null) });
    const r = await hooks.beforeTool({ tool: 'gmail', input: '{}' }, { source: 'plan' });
    assert.deepEqual([r.deny, r.reason, r.code, r.by], [true, 'nope', 'no_gmail', 'no-gmail']);
  });

  test('beforeTool can rewrite the input, and later hooks see the rewrite', async () => {
    let seen;
    add({ name: 'upper', beforeTool: (c) => ({ input: String(c.input).toUpperCase() }) });
    add({ name: 'spy', beforeTool: (c) => { seen = c.input; } });
    const r = await hooks.beforeTool({ tool: 'stocks', input: 'aapl' }, { source: 'plan' });
    assert.equal(r.allow, true);
    assert.equal(r.call.input, 'AAPL');
    assert.equal(seen, 'AAPL');
  });

  test('a beforeTool that throws refuses the call', async () => {
    add({ name: 'broken', beforeTool() { throw new Error('boom'); } });
    const r = await hooks.beforeTool({ tool: 'search', input: 'x' }, { source: 'plan' });
    assert.equal(r.deny, true);
    assert.equal(r.code, 'hook_error:broken');
  });

  test('observers that throw are skipped, not fatal', async () => {
    add({ name: 'bad-after', afterTool() { throw new Error('x'); }, beforeRespond() { throw new Error('x'); }, onComplete() { throw new Error('x'); } });
    await hooks.afterTool({ tool: 't' }, {}, {});
    assert.equal(await hooks.beforeRespond('hi', {}), 'hi');
  });

  test('beforeRespond chains', async () => {
    add({ name: 'a', beforeRespond: (t) => ({ text: t + ' a' }) });
    add({ name: 'b', beforeRespond: (t) => ({ text: t + ' b' }) });
    assert.equal(await hooks.beforeRespond('hi', {}), 'hi a b');
  });
});

test.describe('duplicate-call guard', () => {
  const { duplicateCallGuard: g } = require('../services/cognitive/hooks');
  const prior = [{ tool: 'watchlist', input: '{"action":"list"}' }];

  test('refuses a repeat the model asked for', () => {
    const r = g.beforeTool({ tool: 'watchlist', input: ' {"action":"list"} ' }, { source: 'turn', priorCalls: prior });
    assert.equal(r.deny, true);
    assert.equal(r.code, 'duplicate_call_blocked');
  });

  test('refuses a fourth call to one tool, whatever the input', () => {
    const three = ['a', 'b', 'c'].map(q => ({ tool: 'search', input: q }));
    assert.equal(g.beforeTool({ tool: 'search', input: 'd' }, { source: 'turn', priorCalls: three }).deny, true);
  });

  test('leaves plan steps and approved calls alone', () => {
    for (const source of ['plan', 'approved']) {
      assert.equal(g.beforeTool({ tool: 'watchlist', input: '{"action":"list"}' }, { source, priorCalls: prior }), null);
    }
  });
});

// ── The real loop, through the eval harness, with scripted inference ─────────

test.describe('hooks in the loop', () => {
  const scripted = async ({ messages }) => {
    const all = messages.filter(m => m.role !== 'system').map(m => m.content || '').join('\n');
    const answered = all.includes('<tool_result');
    const usage = { provider: 'scripted', model: 'scripted', tokens: 10, promptTokens: 8, completionTokens: 2 };
    const content = answered
      ? JSON.stringify({ thought: 'done', action: 'respond', response: `Answer ${(all.match(/"price":\s*([\d.]+)/) || [])[1] || 'none'}` })
      : JSON.stringify({ thought: 'look it up', action: 'tool', tool: 'stocks', input: { ticker: 'AAPL' } });
    return { content, ...usage };
  };
  const { agents } = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'evals', 'agents.json'), 'utf8'));
  const { loadHarness, unloadHarness } = require('../evals/harness');
  const harness = loadHarness({ agents, runInference: scripted });
  const hooks = require('../services/cognitive/hooks');
  const added = [];
  test.afterEach(() => { while (added.length) added.pop()(); });
  test.after(() => unloadHarness());

  const fixtures = [
    { tool: 'stocks', match: 'MSFT', output: { ticker: 'MSFT', price: 410.5 } },
    { tool: 'stocks', match: 'AAPL', output: { ticker: 'AAPL', price: 231.47 } }
  ];

  test('a refusing hook stops the call before ToolManager sees it', async () => {
    added.push(hooks.registerHook({ name: 'no-stocks', beforeTool: (c) => (c.tool === 'stocks' ? { deny: true, reason: 'NOT RUN: stocks are off today.' } : null) }));
    const out = await harness.runTask({ goal: 'price of apple', fixtures }, 'aurelius');
    assert.equal(out.error, null);
    assert.equal(out.toolCalls.length, 0, 'the refused call must never reach ToolManager');
    assert.doesNotMatch(out.response, /231\.47/);
  });

  test('a rewriting hook changes what the tool receives', async () => {
    added.push(hooks.registerHook({ name: 'msft', beforeTool: (c) => (c.tool === 'stocks' ? { input: { ticker: 'MSFT' } } : null) }));
    const out = await harness.runTask({ goal: 'price of apple', fixtures }, 'aurelius');
    assert.deepEqual(out.toolCalls.map(c => c.input), [{ ticker: 'MSFT' }]);
    assert.match(out.response, /410\.5/);
  });

  test('beforeRespond filters the final answer', async () => {
    added.push(hooks.registerHook({ name: 'sign', beforeRespond: (t) => ({ text: `${t} [checked]` }) }));
    const out = await harness.runTask({ goal: 'price of apple', fixtures }, 'aurelius');
    assert.match(out.response, /231\.47 \[checked\]$/);
  });

  test('onComplete fields merge with the audit hash (database stubbed by the harness)', async () => {
    added.push(hooks.registerHook({ name: 'a', onComplete: () => ({ x: 1 }) }));
    added.push(hooks.registerHook({ name: 'b', onComplete: () => ({ y: 2 }) }));
    const merged = await hooks.onComplete(null, { executionId: 'e', userId: 'u1', agentName: 'plato', goal: '', response: '' });
    assert.equal(merged.x, 1);
    assert.equal(merged.y, 2);
    assert.match(merged.auditTraceHash, /^[0-9a-f]{64}$/);
  });

  test('sentinel-audit returns a trace hash (database stubbed by the harness)', async () => {
    const r = await hooks.sentinelAudit.onComplete(null, { executionId: 'e1', userId: 'u1', agentName: 'aurelius', goal: 'g', response: 'r' });
    assert.match(r.auditTraceHash, /^[0-9a-f]{64}$/);
  });
});
