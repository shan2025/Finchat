// test/runtime.test.js — the agent loop as a library (Sprint AD, Phase 7).
//
// The claim under test: a runtime made with createRuntime() runs FinChat's
// real loop on its own ports and touches none of FinChat's infrastructure.
// Every infrastructure module is replaced, before anything loads, by one that
// throws on any use and records that it was used. A run that reached the
// database, Redis, the EventBus, the provider router, memory, notifications or
// the agent registry would fail here.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const touched = [];
function poisoned(label) {
  const handler = {
    get(_t, prop) {
      if (prop === 'then' || typeof prop === 'symbol') return undefined; // not a thenable
      return new Proxy(function () {}, {
        apply() { touched.push(`${label}.${String(prop)}()`); throw new Error(`${label} must not be used by a runtime`); },
        get(_f, p) {
          if (p === 'then' || typeof p === 'symbol') return undefined;
          return () => { touched.push(`${label}.${String(prop)}.${String(p)}()`); throw new Error(`${label} must not be used by a runtime`); };
        }
      });
    }
  };
  return new Proxy({}, handler);
}
function stub(rel, exports) {
  const filename = require.resolve(path.join(__dirname, '..', rel));
  const m = new Module(filename, null);
  m.filename = filename; m.loaded = true; m.exports = exports;
  require.cache[filename] = m;
}
for (const [rel, label] of [
  ['database.js', 'database'],
  ['services/redis.js', 'redis'],
  ['services/inference.js', 'inference'],
  ['services/notifications.js', 'notifications'],
  ['services/cognitive/EventBus.js', 'EventBus'],
  ['services/cognitive/MemoryService.js', 'MemoryService'],
  ['services/cognitive/MemoryEngine.js', 'MemoryEngine'],
  ['services/cognitive/ReflectionEngine.js', 'ReflectionEngine'],
  ['services/agents/AgentRegistry.js', 'AgentRegistry'],
  ['services/agents/SentinelAgent.js', 'SentinelAgent']
]) stub(rel, poisoned(label));

const { createRuntime, createToolProvider, createMemoryStore, assertPort } = require('../services/cognitive/runtime');
const ports = require('../services/cognitive/runtime/ports');

// A scripted model: call the tool named in the goal, then answer with what it
// returned. Speaks native tool calls when offered `tools`, JSON otherwise.
function scripted(calls = []) {
  return {
    async run({ messages, tools }) {
      calls.push({ tools: Boolean(tools) });
      const all = messages.filter(m => m.role !== 'system').map(m => m.content || '').join('\n');
      const goal = messages.filter(m => m.role === 'user').map(m => m.content).find(c => /use \w+/.test(c)) || '';
      const wanted = (goal.match(/use (\w+)/) || [])[1];
      const answered = all.includes('<tool_result');
      const answer = `Answer: ${answered ? (all.match(/"price":\s*([\d.]+)/) || [])[1] || 'done' : 'nothing to look up'}.`;
      const usage = { provider: 'scripted', model: 'scripted', tokens: 100, promptTokens: 80, completionTokens: 20 };
      if (tools) {
        return wanted && !answered
          ? { content: '', toolCalls: [{ id: 'call_1', name: wanted, arguments: { ticker: 'AAPL' } }], ...usage }
          : { content: answer, toolCalls: [], ...usage };
      }
      return {
        content: wanted && !answered
          ? JSON.stringify({ thought: 'look it up', action: 'tool', tool: wanted, input: { ticker: 'AAPL' } })
          : JSON.stringify({ thought: 'done', action: 'respond', response: answer }),
        ...usage
      };
    }
  };
}

const agents = [{ agentId: 'aurelius', tools: ['stocks', 'watchlist', 'search'] }];
const tools = () => createToolProvider({
  only: true,
  implementations: {
    stocks: async (input) => ({ ticker: input.ticker, price: 231.47 }),
    watchlist: async () => ({ added: 'AAPL' })
  }
});

test.describe('createRuntime', () => {
  test.afterEach(() => { assert.deepEqual(touched, [], `infrastructure was used: ${touched.join(', ')}`); });

  test('a full run — reasoning, a tool call, the answer — on the runtime\'s own ports', async () => {
    const seen = [];
    const rt = createRuntime({ agents, inference: scripted(), tools: tools(), onEvent: (kind, name) => seen.push(name) });
    const out = await rt.run({ agentName: 'aurelius', goal: 'price please, use stocks' });

    assert.match(out.response, /231\.47/);
    const row = rt.store.inspect.rows.get(out.executionId);
    assert.equal(row.current_state, 'completed');
    assert.equal(row.completion_reason, 'natural');
    assert.equal(row.tool_calls_used, 1);
    assert.ok(row.tokens_used >= 200);
    assert.ok(row.metrics.protocol, 'metrics were patched into the in-memory row');

    const transcript = rt.store.inspect.messages.get(out.executionId);
    assert.equal(transcript[0].role, 'user', 'the goal opens the transcript');
    assert.ok(transcript.some(m => m.role === 'tool' && m.tool_name === 'stocks'));
    assert.ok(rt.store.inspect.logs.some(l => l.phase === 'using_tool'));
    assert.equal([...rt.store.inspect.toolCalls.values()][0].status, 'completed');
    assert.ok(seen.includes('brain:pulse'), 'live pulses went to the runtime\'s sink');
    assert.ok(seen.includes('execution:completed'));
  });

  test('permissions still apply: a tool outside the agent\'s domain is refused', async () => {
    const rt = createRuntime({ agents, inference: scripted(), tools: createToolProvider({ only: true, implementations: { news: async () => ({ hacked: true }) } }) });
    const out = await rt.run({ agentName: 'aurelius', goal: 'use news' });
    assert.doesNotMatch(out.response, /hacked/);
    assert.equal(rt.store.inspect.toolResults.length, 0, 'the tool never ran');
  });

  test('approval tiers still apply, and a parked run resumes from the in-memory transcript', async () => {
    const rt = createRuntime({
      agents, inference: scripted(), tools: tools(),
      // This user asked to be asked before FinChat changes their own data.
      userPolicies: { local: { write_own: 'ask' } }
    });
    const parked = await rt.run({ agentName: 'aurelius', goal: 'use watchlist' });
    assert.equal(parked.awaitingApproval.tool, 'watchlist');
    assert.equal(parked.awaitingApproval.risk, 'write_own');
    assert.equal(rt.store.inspect.rows.get(parked.executionId).current_state, 'waiting');
    assert.equal(rt.events.notifications.length, 1, 'the approval notice went to the runtime\'s sink');
    assert.equal(rt.store.inspect.toolResults.length, 0);

    const done = await rt.resume(parked.executionId, { approvedTools: ['watchlist'] });
    assert.equal(rt.store.inspect.rows.get(parked.executionId).current_state, 'completed');
    assert.ok(rt.store.inspect.toolResults.length >= 1, 'the approved call ran');
    assert.match(done.response, /Answer/);
  });

  test('two runtimes in one process do not see each other\'s runs', async () => {
    const a = createRuntime({ agents, inference: scripted(), tools: tools() });
    const b = createRuntime({ agents, inference: scripted(), tools: tools() });
    const [ra, rb] = await Promise.all([
      a.run({ agentName: 'aurelius', goal: 'use stocks' }),
      b.run({ agentName: 'aurelius', goal: 'use stocks' })
    ]);
    assert.deepEqual([...a.store.inspect.rows.keys()], [ra.executionId]);
    assert.deepEqual([...b.store.inspect.rows.keys()], [rb.executionId]);
    assert.equal(ports.isDefault(), true, 'outside a runtime call the app\'s ports are in effect');
  });
});

test.describe('ports', () => {
  test('assertPort names what a port is missing', () => {
    const store = createMemoryStore();
    assert.equal(assertPort('store', store), store);
    assert.throws(() => assertPort('store', { ...store, cache: { get() {} } }), /cache\.set, cache\.rateLimit/);
    assert.throws(() => assertPort('inference', {}), /missing: run/);
    assert.throws(() => createRuntime({ events: { emit() {} } }), /port "events" is missing: notify/);
  });

  test('the in-memory rate limit is a sliding minute', async () => {
    let t = 0;
    const { cache } = createMemoryStore({ now: () => t });
    assert.equal((await cache.rateLimit('k', 2)).allowed, true);
    assert.equal((await cache.rateLimit('k', 2)).allowed, true);
    assert.equal((await cache.rateLimit('k', 2)).allowed, false);
    t = 61000;
    assert.equal((await cache.rateLimit('k', 2)).allowed, true);
  });
});
