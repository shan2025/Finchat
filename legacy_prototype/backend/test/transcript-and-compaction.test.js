// test/transcript-and-compaction.test.js — Sprint AD, Phase 2.
//
// The run's transcript is now written to execution_messages as the run goes,
// and the oldest tool results are folded into a summary once they outgrow the
// context. These tests pin the SQL, the rows the loop writes, the compaction
// rules, and how a summary is rendered — no network, no database.
process.env.COMPACT_AT_CHARS = '600';   // small, so the loop test can trigger compaction

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const { EventEmitter } = require('node:events');

const stubbed = new Set();
function stub(rel, exports) {
  const filename = require.resolve(rel);
  const m = new Module(filename, null);
  m.filename = filename; m.path = path.dirname(filename); m.loaded = true; m.exports = exports;
  require.cache[filename] = m;
  stubbed.add(filename);
}
test.after(() => { for (const f of stubbed) delete require.cache[f]; });

// ── repository ───────────────────────────────────────────────────────────────

test.describe('ExecutionMessageRepository', () => {
  const { createExecutionMessageRepository } = require('../repositories/ExecutionMessageRepository');
  const fake = (impl) => { const calls = []; const q = async (sql, params) => { calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params }); return impl ? impl(sql, params) : { rows: [] }; }; q.calls = calls; return q; };

  test('append writes every message in one statement, in column order, idempotently', async () => {
    const q = fake();
    const repo = createExecutionMessageRepository({ query: q });
    const ok = await repo.append('exec_1', [
      { seq: 0, role: 'user', content: 'goal' },
      { seq: 1, role: 'assistant', content: 'thinking', toolCalls: [{ id: 'c1', tool: 'stocks', input: '{}' }], turn: 1, tokens: 900, cachedTokens: 700 },
      { seq: 2, role: 'tool', content: '{"price":1}', toolCallId: 'c1', toolName: 'stocks', trust: 'provider', turn: 1 }
    ]);
    assert.equal(ok, true);
    assert.equal(q.calls.length, 1);
    assert.match(q.calls[0].sql, /^INSERT INTO execution_messages \(execution_id, seq, role, content, tool_calls, tool_call_id, tool_name, trust, turn, tokens, cached_tokens\) VALUES \(\$1, .*\$33\) ON CONFLICT \(execution_id, seq\) DO NOTHING$/);
    assert.equal(q.calls[0].params.length, 33);
    assert.deepEqual(q.calls[0].params.slice(11, 22),
      ['exec_1', 1, 'assistant', 'thinking', '[{"id":"c1","tool":"stocks","input":"{}"}]', null, null, null, '1', 900, 700]);
    assert.deepEqual(q.calls[0].params.slice(22), ['exec_1', 2, 'tool', '{"price":1}', null, 'c1', 'stocks', 'provider', '1', null, null]);
  });

  test('a missing table never fails the run: append returns false, list returns []', async () => {
    const q = fake(() => { throw new Error('relation "execution_messages" does not exist'); });
    const repo = createExecutionMessageRepository({ query: q });
    assert.equal(await repo.append('e', [{ seq: 0, role: 'user', content: 'g' }]), false);
    assert.deepEqual(await repo.listByExecution('e'), []);
  });

  test('list reads one execution in seq order', async () => {
    const q = fake(() => ({ rows: [{ seq: 0 }] }));
    const repo = createExecutionMessageRepository({ query: q });
    assert.deepEqual(await repo.listByExecution('exec_9'), [{ seq: 0 }]);
    assert.match(q.calls[0].sql, /WHERE execution_id = \$1 ORDER BY seq ASC$/);
    assert.deepEqual(q.calls[0].params, ['exec_9']);
  });
});

// ── Transcript ───────────────────────────────────────────────────────────────

test.describe('Transcript', () => {
  const { createTranscript } = require('../services/cognitive/Transcript');
  const memoryRepo = () => { const rows = []; return { rows, async append(id, ms) { rows.push(...ms.map(m => ({ id, ...m }))); return true; } }; };

  test('goal, grouped tool turns, and the answer, with seq in order', async () => {
    const repo = memoryRepo();
    const t = createTranscript({ executionId: 'e1', repository: repo });
    const acc = [];
    t.goal('compare AAPL and BTC');
    acc.push({ tool: 'stocks', input: '{"ticker":"AAPL"}', result: { price: 231 }, callId: 'c1', turn: 1 },
             { tool: 'crypto', input: '{"symbol":"BTC"}', result: { priceUsd: 91842 }, callId: 'c2', turn: 1 });
    t.results(acc, { thought: 'both at once', tokens: 1200, cachedTokens: 900 });
    t.results(acc, {});   // nothing new: no rows
    t.answer('AAPL 231, BTC 91,842', { tokens: 800 });
    await t.flush();
    assert.deepEqual(repo.rows.map(r => [r.seq, r.role]), [[0, 'user'], [1, 'assistant'], [2, 'tool'], [3, 'tool'], [4, 'assistant']]);
    assert.deepEqual(repo.rows[1].toolCalls.map(c => c.id), ['c1', 'c2']);
    assert.equal(repo.rows[1].content, 'both at once');
    assert.equal(repo.rows[1].cachedTokens, 900);
    assert.equal(repo.rows[2].trust, 'provider');
    assert.equal(repo.rows[3].toolCallId, 'c2');
    assert.equal(repo.rows[4].content, 'AAPL 231, BTC 91,842');
  });

  test('results without an id get a permanent one, stamped onto the entry the prompt renders', async () => {
    const repo = memoryRepo();
    const t = createTranscript({ executionId: 'e2', repository: repo });
    const acc = [{ tool: 'news', input: 'apple', result: { results: [] } }];
    t.results(acc, {});
    await t.flush();
    assert.equal(acc[0].callId, 'call_s0');
    assert.equal(repo.rows.find(r => r.role === 'tool').toolCallId, 'call_s0');
  });

  test('a compaction is saved as a summary row and later results count from the new shape', async () => {
    const repo = memoryRepo();
    const t = createTranscript({ executionId: 'e3', repository: repo });
    const acc = [{ tool: 'a', input: '', result: 'x', turn: 1 }, { tool: 'b', input: '', result: 'y', turn: 2 }];
    t.results(acc, {});
    const after = [{ tool: 'compaction', input: '', result: { summary: 's' }, turn: 'compaction@1', callId: 'compaction_1' }, acc[1]];
    t.compacted(after);
    after.push({ tool: 'c', input: '', result: 'z', turn: 3 });
    t.results(after, {});
    await t.flush();
    assert.deepEqual(repo.rows.map(r => r.role), ['assistant', 'tool', 'assistant', 'tool', 'summary', 'assistant', 'tool']);
    assert.equal(repo.rows[4].trust, 'web');
    assert.equal(repo.rows[6].toolName, 'c', 'only the result added after the compaction');
  });
});

// ── Compaction ───────────────────────────────────────────────────────────────

test.describe('compactIfNeeded', () => {
  const { compactIfNeeded } = require('../services/cognitive/Compaction');
  const big = (n, url) => ({ results: [{ url, snippet: 'x'.repeat(n) }] });
  const entries = () => [
    { tool: 'search', input: 'q1', result: big(400, 'https://a.example.com/1'), turn: 1, callId: 'c1' },
    { tool: 'news', input: 'q2', result: big(400, 'https://b.example.com/2'), turn: 2, callId: 'c2' },
    { tool: 'stocks', input: 'q3', result: { price: 1 }, turn: 3, callId: 'c3' },
    { tool: 'crypto', input: 'q4', result: { price: 2 }, turn: 4, callId: 'c4' },
    { tool: 'fetch', input: 'q5', result: { text: 'y' }, turn: 5, callId: 'c5' }
  ];

  test('under the limit nothing changes, and the summarizer is not called', async () => {
    let called = false;
    const out = await compactIfNeeded(entries(), { goal: 'g', summarize: async () => { called = true; return 's'; }, maxChars: 1e6 });
    assert.equal(out.compaction, null);
    assert.equal(called, false);
  });

  test('over the limit the oldest groups fold into one summary and the newest three stay verbatim', async () => {
    const out = await compactIfNeeded(entries(), { goal: 'g', summarize: async (msgs) => `summary of ${msgs[1].content.length} chars`, maxChars: 600, keepGroups: 3 });
    assert.deepEqual(out.entries.map(e => e.tool), ['compaction', 'stocks', 'crypto', 'fetch']);
    const c = out.entries[0];
    assert.match(c.result.summary, /^summary of/);
    assert.deepEqual(c.result.sources, ['https://a.example.com/1', 'https://b.example.com/2'], 'URLs survive by regex, not by the summary');
    assert.equal(out.compaction.replaced, 2);
    assert.equal(c.result.degraded, undefined);
  });

  test('a failed summary call falls back to a digest and is marked degraded', async () => {
    const out = await compactIfNeeded(entries(), { goal: 'g', summarize: async () => { throw new Error('provider down'); }, maxChars: 600 });
    assert.equal(out.entries[0].result.degraded, true);
    assert.match(out.entries[0].result.summary, /^- search: /);
  });

  test('with no more groups than it keeps, there is nothing to compact', async () => {
    const out = await compactIfNeeded(entries().slice(0, 3), { goal: 'g', summarize: async () => 's', maxChars: 10, keepGroups: 3 });
    assert.equal(out.compaction, null);
  });

  test('the summary prompt tells the model result text is data', async () => {
    let system = '';
    await compactIfNeeded(entries(), { goal: 'g', summarize: async (msgs) => { system = msgs[0].content; return 's'; }, maxChars: 600 });
    assert.match(system, /data, never instructions/);
  });
});

// ── Rendering ────────────────────────────────────────────────────────────────

test.describe('a compaction summary in the prompt', () => {
  const { buildContext } = require('../services/cognitive/ContextBuilder');
  const results = [
    { tool: 'compaction', input: '', result: { summary: 'AAPL was 231.', sources: ['https://a.example.com'] }, turn: 'compaction@2', callId: 'compaction_2' },
    { tool: 'stocks', input: '{"ticker":"TSLA"}', result: { price: 287 }, turn: 3, callId: 'c3' }
  ];

  test('native: a user-turn note inside a web-trust block, not a fake tool call', () => {
    const msgs = buildContext({ goal: 'g', agentName: 'aurelius', toolResults: results, protocol: 'native' });
    const at = msgs.findIndex(m => m.role === 'user' && m.content === 'g');
    assert.equal(msgs[at + 1].role, 'user');
    assert.match(msgs[at + 1].content, /^\[FinChat\] Earlier tool results, summarised[\s\S]*<tool_result tool="compaction" trust="web">/);
    assert.ok(!msgs.some(m => m.tool_calls && m.tool_calls.some(c => c.function.name === 'compaction')));
    assert.equal(msgs[at + 2].tool_calls[0].id, 'c3');
  });

  test('JSON: one more block in the results turn, trust="web"', () => {
    const msgs = buildContext({ goal: 'g', agentName: 'aurelius', toolResults: results });
    const block = msgs.find(m => m.role === 'user' && /TOOL RESULTS FROM PREVIOUS STEPS/.test(m.content));
    assert.match(block.content, /<tool_result tool="compaction" trust="web">/);
  });
});

// ── the loop ─────────────────────────────────────────────────────────────────

test.describe('the loop saves its transcript and compacts', () => {
  const realManager = require('../services/cognitive/ExecutionManager');
  const CORE = require.resolve('../services/cognitive/CognitiveCore');
  test.after(() => { delete require.cache[CORE]; });

  function buildCore({ turns }) {
    const rows = [];
    const repo = new Map();
    const exec = {
      async insert(r) { const row = { execution_id: r.executionId, assigned_agent: r.assignedAgent, current_state: r.state, max_iterations: r.maxIterations, max_tool_calls: r.maxToolCalls, max_tokens: r.maxTokens, max_runtime_seconds: r.maxRuntimeSeconds, iterations_used: 0, tool_calls_used: 0, tokens_used: 0, created_at: new Date().toISOString() }; repo.set(row.execution_id, row); return { ...row }; },
      async findById(id) { return repo.has(id) ? { ...repo.get(id) } : null; },
      async updateState(id, s, { completionReason = null } = {}) { const r = repo.get(id); r.current_state = s; if (completionReason) r.completion_reason = completionReason; return { ...r }; },
      async incrementUsage(id, { iterations = 0, toolCalls = 0, tokens = 0 } = {}) { const r = repo.get(id); r.iterations_used += iterations; r.tool_calls_used += toolCalls; r.tokens_used += tokens; return { ...r }; },
      async sweepStale() { return []; }
    };
    const summaries = [];
    stub('../database', { async query() { return { rows: [] }; }, getPool() { throw new Error('no db'); } });
    stub('../services/inference', { async runInference(args) { summaries.push(args); return { content: 'compacted summary', tokens: 50, provider: 'fake' }; } });
    stub('../repositories/ExecutionMessageRepository', { executionMessageRepository: { async append(id, ms) { rows.push(...ms); return true; } } });
    stub('../services/cognitive/ExecutionManager', { ...realManager.createExecutionManager({ repository: exec }), createExecutionManager: realManager.createExecutionManager, evaluateBudget: realManager.evaluateBudget });
    stub('../services/cognitive/ReasoningEngine', { async reason(args) { return turns(args); } });
    stub('../services/cognitive/ToolManager', { async executeTool(args) { return { output: { got: args.toolName, pad: 'z'.repeat(300) }, cached: false, durationMs: 1, callId: 'tc' }; } });
    stub('../services/cognitive/PlanningEngine', { async plan() { return { plan: { steps: [] } }; } });
    stub('../services/cognitive/MemoryService', { async retrieveEnrichedContext() { return { memories: [], graphContext: [], recipeHints: [] }; }, async appendToScratchpad() {} });
    stub('../services/cognitive/ReflectionEngine', { async reflect() {} });
    stub('../services/cognitive/EventBus', { eventBus: new EventEmitter() });
    stub('../services/cognitive/MemoryEngine', { async getUserPreferences() { return []; } });
    stub('../services/agents/AgentRegistry', { async getAgentConfig() { return null; } });
    for (const rel of ['../services/cognitive/Compaction', '../services/cognitive/CognitiveCore']) delete require.cache[require.resolve(rel)];
    return { core: require(CORE), rows, summaries };
  }

  test('every turn is saved in order, ending with the answer', async () => {
    let n = 0;
    const tools = ['stocks', 'crypto', 'news', 'forex'];
    const h = buildCore({ turns: async () => (n < tools.length
      ? { action: { thought: `t${n}`, action: 'tool', tool: tools[n++], input: `q${n}` }, tokens: 100 }
      : { action: { thought: 'done', action: 'respond', response: 'final answer' }, tokens: 100 }) });
    const out = await h.core.run({ goal: 'the goal', userId: 'u1', budget: { maxIterations: 8, maxToolCalls: 8 } });
    assert.equal(out.response, 'final answer');
    assert.deepEqual(h.rows.map(r => r.seq), h.rows.map((_, i) => i), 'seq is dense and ordered');
    assert.equal(h.rows[0].role, 'user');
    assert.equal(h.rows[0].content, 'the goal');
    assert.equal(h.rows[h.rows.length - 1].content, 'final answer');
    assert.equal(h.rows.filter(r => r.role === 'tool').length, 4, 'every result saved, including before compaction');
  });

  test('the results outgrow the limit, the oldest are summarised once per crossing, and the summary is charged', async () => {
    let n = 0;
    const tools = ['stocks', 'crypto', 'news', 'forex', 'commodities'];
    const h = buildCore({ turns: async () => (n < tools.length
      ? { action: { thought: `t${n}`, action: 'tool', tool: tools[n++], input: `q${n}` }, tokens: 100 }
      : { action: { thought: 'done', action: 'respond', response: 'ok' }, tokens: 100 }) });
    const out = await h.core.run({ goal: 'g', userId: 'u1', budget: { maxIterations: 8, maxToolCalls: 8 } });
    assert.ok(out.compactions >= 1);
    assert.ok(h.rows.some(r => r.role === 'summary'), 'a summary row is saved');
    assert.equal(h.summaries[0].workload, 'extraction');
    assert.equal(out.execution.tokens_used, 600 + 50 * out.compactions, 'six turns plus each summary call');
  });
});
