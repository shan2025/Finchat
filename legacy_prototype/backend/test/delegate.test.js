// test/delegate.test.js — Sprint AD, Phase 5: one agent hands a sub-task to
// another. Driven through the real loop (eval harness, scripted inference),
// with the real DelegateTool and fixtures for every other tool.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { carveBudget } = require('../tools/DelegateTool');

test.describe('budget carving', () => {
  test('the child gets a share of what is left, never more', () => {
    const parent = {
      max_tokens: 20000, tokens_used: 6000, max_tool_calls: 8, tool_calls_used: 2,
      max_iterations: 8, iterations_used: 3, max_runtime_seconds: 120,
      created_at: new Date(Date.now() - 20000).toISOString()
    };
    const b = carveBudget(parent);
    assert.equal(b.maxTokens, 7000);
    assert.equal(b.maxToolCalls, 3);
    assert.equal(b.maxIterations, 5);
    assert.ok(b.maxRuntimeSeconds <= 80 && b.maxRuntimeSeconds >= 78, `runtime ${b.maxRuntimeSeconds}`);
  });

  test('a spent parent leaves nothing to carve', () => {
    const b = carveBudget({ max_tokens: 1000, tokens_used: 1200, max_tool_calls: 1, tool_calls_used: 1, max_iterations: 1, iterations_used: 1, max_runtime_seconds: 10 });
    assert.equal(b.maxTokens, 0);
  });
});

test.describe('delegation in the loop', () => {
  // The parent's goal names who to delegate to and which tool the child should
  // try; the child's goal is the task text, which starts with "CHILD".
  const scripted = async ({ messages }) => {
    const user = messages.filter(m => m.role === 'user').map(m => m.content || '');
    const all = messages.filter(m => m.role !== 'system').map(m => m.content || '').join('\n');
    const answered = all.includes('<tool_result');
    const usage = { provider: 'scripted', model: 'scripted', tokens: 50, promptTokens: 40, completionTokens: 10 };
    const say = (o) => ({ content: JSON.stringify(o), ...usage });
    const child = user.find(c => c.includes('CHILD'));
    if (child) {
      const tool = (child.match(/use (\w+)/) || [])[1];
      if (!answered) return say({ thought: 'child works', action: 'tool', tool, input: tool === 'delegate' ? { agent: 'rasha', task: 'CHILD again' } : { query: 'rag' } });
      const got = (all.match(/"title":\s*"([^"]+)"/) || [])[1];
      return say({ thought: 'child done', action: 'respond', response: got ? `Child found: ${got}` : `Child could not: ${(all.match(/"error":\s*"([^"]+)"/) || [])[1]}` });
    }
    const goal = user.find(c => c.includes('delegate to')) || '';
    const [, agent, tool] = goal.match(/delegate to (\w+) using (\w+)/) || [];
    if (!answered) return say({ thought: 'hand it off', action: 'tool', tool: 'delegate', input: { agent, task: `CHILD: use ${tool}` } });
    return say({ thought: 'done', action: 'respond', response: `Parent says: ${(all.match(/"answer":\s*"([^"]+)"/) || [])[1] || 'nothing'}` });
  };

  const { agents } = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'evals', 'agents.json'), 'utf8'));
  // An extra parent that may delegate but holds only search — to show the child
  // cannot use a tool its parent lacks.
  const boss = { ...agents.find(a => a.agentId === 'nova'), agentId: 'boss', name: 'Boss', tools: ['delegate', 'search'] };
  const { loadHarness, unloadHarness } = require('../evals/harness');
  const harness = loadHarness({ agents: [...agents, boss], runInference: scripted, realTools: ['delegate'] });
  test.after(() => unloadHarness());

  const fixtures = [{ tool: 'paper', output: { papers: [{ title: 'RAG at scale' }] } }];

  test('the child runs as its own execution and its answer comes back as the tool result', async () => {
    const out = await harness.runTask({ goal: 'delegate to nova using paper', fixtures }, 'plato');
    assert.equal(out.error, null);
    assert.deepEqual(out.toolCalls.map(c => [c.tool, c.outcome]), [['delegate', 'ok'], ['paper', 'ok']]);
    assert.match(out.response, /Parent says: Child found: RAG at scale/);

    const rows = [...harness.repository.rows.values()];
    const parent = rows.find(r => r.assigned_agent === 'plato' && r.goal.includes('delegate to nova'));
    const child = rows.find(r => r.assigned_agent === 'nova' && r.goal.startsWith('CHILD'));
    assert.ok(child, 'a separate execution row for the child');
    assert.ok(child.max_tokens <= parent.max_tokens / 2, 'the child budget is carved from the parent');
    assert.ok(parent.tokens_used >= child.tokens_used + 100, "the child's tokens are charged to the parent");
  });

  test("the child's live pulses are tagged with the parent run, and the parent's are not", async () => {
    // The harness runs on createRuntime(): pulses go to its event sink.
    const sink = harness.runtime.events.events;
    const from = sink.length;
    await harness.runTask({ goal: 'delegate to nova using paper', fixtures }, 'plato');
    const pulses = sink.slice(from).filter(e => e.name === 'brain:pulse').map(e => e.payload);
    const starts = pulses.filter(p => p.type === 'start');
    const parentStart = starts.find(p => !p.parentExecutionId);
    const childStart = starts.find(p => p.parentExecutionId);
    assert.ok(parentStart && childStart, 'one start for each run');
    assert.equal(childStart.parentExecutionId, parentStart.executionId);
    assert.equal(childStart.delegateAgent, 'nova');
    const childTool = pulses.find(p => p.type === 'tool_end' && p.tool === 'paper');
    assert.equal(childTool.parentExecutionId, parentStart.executionId, "the child's stop is tagged");
    const parentTool = pulses.find(p => p.type === 'tool_end' && p.tool === 'delegate');
    assert.equal(parentTool.parentExecutionId, undefined);
    const after = pulses.filter(p => p.executionId === childStart.executionId && p.type === 'done');
    assert.equal(after.length, 1);
  });

  test('the child cannot use a tool its parent does not hold', async () => {
    const out = await harness.runTask({ goal: 'delegate to nova using paper', fixtures }, 'boss');
    const paper = out.toolCalls.find(c => c.tool === 'paper');
    assert.equal(paper.outcome, 'refused');
    assert.match(paper.error, /not available to a task delegated by "boss"/);
    assert.doesNotMatch(out.response, /RAG at scale/);
  });

  test('a child cannot delegate again (depth limit 1)', async () => {
    const out = await harness.runTask({ goal: 'delegate to nova using delegate', fixtures }, 'plato');
    const calls = out.toolCalls.filter(c => c.tool === 'delegate');
    assert.equal(calls.length, 2);
    assert.equal(calls[1].outcome, 'refused');
    assert.equal([...harness.repository.rows.values()].filter(r => r.assigned_agent === 'rasha').length, 0,
      'no grandchild run was started');
  });

  test('delegating to yourself or to the orchestrator is refused by the tool', async () => {
    const out = await harness.runTask({ goal: 'delegate to plato using paper', fixtures }, 'plato');
    assert.equal(out.toolCalls[0].tool, 'delegate');
    assert.equal(out.toolCalls[0].outcome, 'error', 'the tool answers with an error result');
    assert.equal(out.toolCalls.length, 1, 'no child run, so no child tool calls');
  });
});
