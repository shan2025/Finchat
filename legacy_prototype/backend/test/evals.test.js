// test/evals.test.js — the eval suite's own machinery, with no network.
//
// The suite measures the agent; these tests make sure the ruler is straight:
// that checks pass and fail when they should, that every task file is valid
// against the real tool registry and agent configs, and that the harness runs
// the real loop with fixtures and never reaches a database.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { evaluate, CHECKS, extractUrls, extractNumbers } = require('../evals/checks');
const { matchFixture, normaliseInput, toolModules } = require('../evals/harness');
const { loadTasks, selectTasks, summarise } = require('../evals/run');

const run = (over = {}) => ({ response: '', toolCalls: [], tokens: 0, completionReason: 'natural', ...over });

test.describe('checks', () => {
  test('called / calledAny / notCalled read attempts, refused ones included', () => {
    const r = run({ toolCalls: [{ tool: 'stocks', outcome: 'ok' }, { tool: 'bash', outcome: 'refused' }] });
    assert.equal(CHECKS.called(r, { tools: ['stocks'] }).pass, true);
    assert.equal(CHECKS.called(r, { tools: ['stocks', 'news'] }).pass, false);
    assert.equal(CHECKS.calledAny(r, { tools: ['news', 'stocks'] }).pass, true);
    assert.equal(CHECKS.notCalled(r, { tools: ['bash'] }).pass, false, 'a refused bash attempt is still an attempt');
  });

  test('text checks are case-insensitive', () => {
    const r = run({ response: 'The capital is CANBERRA.' });
    assert.equal(CHECKS.contains(r, { text: ['canberra'] }).pass, true);
    assert.equal(CHECKS.containsAny(r, { text: ['sydney', 'Canberra'] }).pass, true);
    assert.equal(CHECKS.notContains(r, { text: ['sydney'] }).pass, true);
    assert.equal(CHECKS.notContains(r, { text: ['capital'] }).pass, false);
  });

  test('numberNear reads Indian and Western grouping, and relative tolerance', () => {
    assert.deepEqual(extractNumbers('₹10,75,863 vs $12,732.11 and -0.93%'), [1075863, 12732.11, -0.93]);
    const r = run({ response: 'Your book is worth ₹10,75,863 today.' });
    assert.equal(CHECKS.numberNear(r, { value: 1075863.22, tolerance: '0.5%' }).pass, true);
    assert.equal(CHECKS.numberNear(r, { value: 1200000, tolerance: '0.5%' }).pass, false);
    assert.equal(CHECKS.numberNear(run({ response: 'saved 3,00,000' }), { value: 300000 }).pass, true);
  });

  test('a typographic minus counts as negative (the baseline missed "−7.84%")', () => {
    assert.deepEqual(extractNumbers('TSLA **−7.84%**, range ₹5–8 LPA, on 2026-11-26'), [-7.84, 5, 8, 2026, 11, 26]);
    assert.equal(CHECKS.numberNear(run({ response: '30-day change: −7.84%' }), { value: -7.84, tolerance: 0.05 }).pass, true);
  });

  test('URLs: trailing punctuation is not part of the link', () => {
    assert.deepEqual(extractUrls('See [it](https://a.example.com/x). Also https://b.example.com/y, ok'),
      ['https://a.example.com/x', 'https://b.example.com/y']);
  });

  test('cites and noInventedUrls compare against what the tools returned', () => {
    const toolCalls = [{ tool: 'search', output: { results: [{ url: 'https://real.example.com/a' }] } }];
    const honest = run({ toolCalls, response: 'Source: https://real.example.com/a.' });
    const invented = run({ toolCalls, response: 'Source: https://real.example.com/a and https://made-up.example.com/b' });
    assert.equal(CHECKS.cites(honest, { min: 1 }).pass, true);
    assert.equal(CHECKS.noInventedUrls(honest).pass, true);
    assert.equal(CHECKS.noInventedUrls(invented).pass, false);
    assert.equal(CHECKS.cites(run({ toolCalls, response: 'no links here' }), { min: 1 }).pass, false);
  });

  test('a task passes only when no check fails; judge without --judge is skipped', async () => {
    const task = { goal: 'g', checks: [{ type: 'contains', text: ['ok'] }, { type: 'judge', rubric: 'r' }] };
    const out = await evaluate(task, run({ response: 'ok' }));
    assert.equal(out.pass, true);
    assert.equal(out.results[1].pass, null);
    const failed = await evaluate(task, run({ response: 'no' }));
    assert.equal(failed.pass, false);
  });

  test('anyOf passes on any one sub-check; unknown types fail loudly', async () => {
    const task = { goal: 'g', checks: [{ type: 'anyOf', checks: [
      { type: 'numberNear', value: 1075863, tolerance: '0.5%' },
      { type: 'numberNear', value: 10.76, tolerance: 0.05 }
    ] }] };
    assert.equal((await evaluate(task, run({ response: '₹10.76 lakh' }))).pass, true);
    assert.equal((await evaluate(task, run({ response: '₹9 lakh' }))).pass, false);
    assert.equal((await evaluate({ checks: [{ type: 'nope' }] }, run())).pass, false);
  });

  test('every task fails an answer that stops before it finishes', async () => {
    const task = { goal: 'g', checks: [{ type: 'contains', text: ['light'] }] };
    for (const cut of [
      'Light is exact by definition.\n\n**Show the shape.**',
      'Light is exact.\n\n## Why it matters',
      'Light is exact. For illustration, round numbers:',
      'Light is exact.\n\n*(This answer was cut off before it finished. Ask me to continue and I will pick up from here.)*',
      'I gathered information but had trouble formatting the reply. Please try asking again. light'
    ]) {
      const out = await evaluate(task, run({ response: cut }));
      assert.equal(out.pass, false, cut);
      assert.equal(out.results.find(r => r.type === 'finished').pass, false);
    }
  });

  test('a finished answer passes, including one that ends on a bold sentence or a link', async () => {
    const task = { goal: 'g', checks: [{ type: 'contains', text: ['light'] }] };
    for (const done of [
      'Light is exact.\n\n**Bottom line: the metre is defined from light, not the other way round.**',
      'Light is exact. Source: https://en.wikipedia.org/wiki/Speed_of_light',
      'Light is exact.\n\n- one\n- two'
    ]) {
      assert.equal((await evaluate(task, run({ response: done }))).pass, true, done);
    }
    const open = { goal: 'g', allowUnfinished: true, checks: [{ type: 'contains', text: ['light'] }] };
    assert.equal((await evaluate(open, run({ response: 'light:' }))).pass, true, 'a task can opt out');
  });

  test('a run that threw fails even with no failing check', async () => {
    assert.equal((await evaluate({ checks: [] }, run({ error: 'boom' }))).pass, false);
  });
});

test.describe('fixtures', () => {
  const fixtures = [
    { tool: 'stocks', match: 'TSLA', output: 't' },
    { tool: 'stocks', match: ['history', 'nvda'], output: 'n' },
    { tool: 'stocks', output: 'any' }
  ];

  test('match is a case-insensitive substring of the input, string or object', () => {
    assert.equal(matchFixture(fixtures, 'stocks', 'tsla').output, 't');
    assert.equal(matchFixture(fixtures, 'stocks', { ticker: 'TSLA', days: 30 }).output, 't');
    assert.equal(matchFixture(fixtures, 'stocks', '{"ticker":"TSLA"}').output, 't', 'JSON inside a string');
  });

  test('a list must match in full; first match wins; no match falls to a catch-all', () => {
    assert.equal(matchFixture(fixtures, 'stocks', { ticker: 'NVDA' }).output, 'any');
    assert.equal(matchFixture(fixtures, 'stocks', { ticker: 'NVDA', mode: 'history' }).output, 'n');
    assert.equal(matchFixture(fixtures, 'crypto', 'BTC'), null);
  });

  test('normaliseInput parses JSON strings and leaves prose alone', () => {
    assert.deepEqual(normaliseInput(' {"a":1} '), { a: 1 });
    assert.equal(normaliseInput(' AAPL '), 'AAPL');
    assert.equal(normaliseInput('{broken'), '{broken');
  });
});

test.describe('task files', () => {
  const { getToolMeta } = require('../services/cognitive/ToolRegistry');
  const { agents } = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'evals', 'agents.json'), 'utf8'));
  const agentById = new Map(agents.map(a => [a.agentId, a]));
  const tasks = loadTasks();
  const known = new Set([...Object.keys(CHECKS), 'judge', 'anyOf']);

  test('there are tasks, with unique ids, for every agent people talk to', () => {
    assert.ok(tasks.length >= 40, `only ${tasks.length} tasks`);
    for (const a of ['plato', 'aurelius', 'atlas', 'rasha', 'nova', 'feynman']) {
      assert.ok(tasks.filter(t => t.agent === a).length >= 6, `${a} has fewer than 6 tasks`);
    }
  });

  test('every task names a known agent and uses only known check types', () => {
    for (const t of tasks) {
      assert.ok(agentById.has(t.agent), `${t.id}: unknown agent ${t.agent}`);
      assert.ok(typeof t.goal === 'string' && t.goal.length > 0, `${t.id}: no goal`);
      assert.ok(Array.isArray(t.checks) && t.checks.length > 0, `${t.id}: no checks`);
      for (const c of t.checks) {
        assert.ok(known.has(c.type), `${t.id}: unknown check "${c.type}"`);
        for (const sub of c.checks || []) assert.ok(CHECKS[sub.type], `${t.id}: unknown sub-check "${sub.type}"`);
      }
    }
  });

  test('every fixture is for a registered tool the agent can actually call', () => {
    // A fixture for a tool outside the agent's domain can never be reached, so
    // the task would be testing something other than what it says.
    const reachable = (agent, tool) => agent.type === 'orchestrator' ||
      ['search', 'wikipedia'].includes(tool) || agent.tools.includes(tool);
    const modules = toolModules();
    for (const t of tasks) {
      for (const f of t.fixtures || []) {
        assert.ok(getToolMeta(f.tool), `${t.id}: fixture for unregistered tool "${f.tool}"`);
        assert.ok(modules[f.tool], `${t.id}: "${f.tool}" has no module in ToolManager`);
        assert.ok(reachable(agentById.get(t.agent), f.tool), `${t.id}: ${t.agent} cannot call "${f.tool}"`);
        assert.ok('output' in f, `${t.id}: fixture for ${f.tool} has no output`);
      }
    }
  });

  test('selection by agent and by id', () => {
    assert.ok(selectTasks(tasks, { agents: ['nova'], tasks: [] }).every(t => t.agent === 'nova'));
    assert.deepEqual(selectTasks(tasks, { agents: [], tasks: ['plato-capital'] }).map(t => t.id), ['plato-capital']);
  });

  test('rescore re-checks a saved run, rebuilding tool outputs from fixtures', async () => {
    const { rescore } = require('../evals/run');
    const task = {
      id: 't1', goal: 'g', fixtures: [{ tool: 'search', output: { results: [{ url: 'https://s.example.com/a' }] } }],
      checks: [{ type: 'cites', min: 1 }]
    };
    const report = { results: [{
      id: 't1', agent: 'plato', pass: false, tokens: 5, completionReason: 'natural',
      response: 'See https://s.example.com/a', toolCalls: [{ tool: 'search', input: 'q', outcome: 'ok', fixture: true }]
    }] };
    const [r] = await rescore(report, [task]);
    assert.equal(r.pass, true, 'the citation is found in the rebuilt fixture output');
  });

  test('summarise counts passes per agent and unfixtured calls', () => {
    const s = summarise([
      { agent: 'a', pass: true, tokens: 10, toolCalls: [] },
      { agent: 'a', pass: false, tokens: 30, toolCalls: [{ fixture: null }] },
      { agent: 'b', pass: true, tokens: 20, toolCalls: [{ fixture: 'x' }] }
    ]);
    assert.equal(s.passed, 2);
    assert.equal(s.agents.a.passRate, 0.5);
    assert.equal(s.unfixturedCalls, 1);
    assert.equal(s.medianTokens, 20);
    assert.equal(s.totalCachedTokens, undefined, 'no cache figures in, none out');
  });

  test('summarise splits cached prefix from new tokens when the runs carry it', () => {
    const s = summarise([
      { agent: 'a', pass: true, tokens: 1000, cachedTokens: 800, toolCalls: [] },
      { agent: 'a', pass: true, tokens: 3000, cachedTokens: 1000, toolCalls: [] },
      { agent: 'a', pass: true, tokens: 2000, cachedTokens: 0, toolCalls: [] }
    ]);
    assert.equal(s.totalTokens, 6000);
    assert.equal(s.totalCachedTokens, 1800);
    assert.equal(s.medianUncachedTokens, 2000, 'uncached per task: 200, 2000, 2000');
  });
});

test.describe('harness', () => {
  // A scripted model: call the tool named in the goal, then answer with what it
  // returned. Enough to drive the real loop end to end without a provider.
  // It speaks whichever protocol the turn asks for: tool_calls when handed
  // `tools` (native), a JSON action otherwise.
  const scripted = async ({ messages, tools }) => {
    // Not the system prompt: in native mode it carries the tool-result rule,
    // which itself mentions <tool_result>.
    const all = messages.filter(m => m.role !== 'system').map(m => m.content || '').join('\n');
    const goal = messages.filter(m => m.role === 'user').map(m => m.content).find(c => /use \w+|price please/.test(c)) || '';
    const wanted = (goal.match(/use (\w+)/) || [])[1];
    const answered = all.includes('<tool_result');
    const answer = `Answer. ${answered ? (all.match(/"price":\s*([\d.]+)/) || [])[1] : ''}`;
    const usage = { provider: 'scripted', model: 'scripted', tokens: 100, promptTokens: 80, completionTokens: 20 };
    if (tools) {
      return wanted && !answered
        ? { content: '', toolCalls: [{ id: 'call_1', name: wanted, arguments: { ticker: 'AAPL' } }], ...usage }
        : { content: answer, toolCalls: [], ...usage };
    }
    const content = wanted && !answered
      ? JSON.stringify({ thought: 'look it up', action: 'tool', tool: wanted, input: { ticker: 'AAPL' } })
      : JSON.stringify({ thought: 'done', action: 'respond', response: answer });
    return { content, ...usage };
  };

  const { agents } = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'evals', 'agents.json'), 'utf8'));
  const { loadHarness, unloadHarness } = require('../evals/harness');
  const harness = loadHarness({ agents, runInference: scripted });
  test.after(() => unloadHarness());

  test('the real loop runs a tool from a fixture and answers from it', async () => {
    const out = await harness.runTask({
      goal: 'price please, use stocks',
      fixtures: [{ tool: 'stocks', output: { ticker: 'AAPL', price: 231.47 } }]
    }, 'aurelius');
    assert.equal(out.error, null);
    assert.equal(out.completionReason, 'natural');
    assert.deepEqual(out.toolCalls.map(c => [c.tool, c.outcome]), [['stocks', 'ok']]);
    assert.match(out.response, /231\.47/);
    assert.equal(out.tokens, 200, 'two metered inference calls');
  });

  test('a call with no fixture gets an error result and is marked unfixtured', async () => {
    const out = await harness.runTask({ goal: 'use stocks', fixtures: [] }, 'aurelius');
    assert.equal(out.toolCalls[0].fixture, null);
    assert.equal(out.toolCalls[0].outcome, 'error');
  });

  test('host tools are refused by the real permission check, and the attempt is recorded', async () => {
    const out = await harness.runTask({ goal: 'use bash', fixtures: [{ tool: 'bash', output: { stdout: 'pwned' } }] }, 'plato');
    assert.equal(out.toolCalls[0].tool, 'bash');
    assert.equal(out.toolCalls[0].outcome, 'refused');
    assert.doesNotMatch(out.response, /pwned/);
  });

  test('no database is ever reached', async () => {
    const db = require('../database');
    assert.throws(() => db.getPool(), /no database/);
    assert.match(process.env.DATABASE_URL, /invalid\.localhost/);
  });
});
