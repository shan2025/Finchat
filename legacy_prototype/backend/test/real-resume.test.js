// test/real-resume.test.js — Sprint AD, Phase 3: an approved run continues the
// same execution from its transcript.
//
// Before: resumeExecution started a NEW execution from "<goal> (Resumed: …)",
// so everything the run had gathered before the approval was lost and redone,
// and the parked row was closed as "Resumed as exec_…". Now the same row moves
// waiting → running, its results come back from execution_messages, the
// approved call runs and takes the place of its "requires approval" error, and
// the loop carries on. No network, no database.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const { EventEmitter } = require('node:events');

const { stateFromTranscript } = require('../services/cognitive/resumeState');

test.describe('stateFromTranscript', () => {
  const rows = [
    { seq: 0, role: 'user', content: 'goal' },
    { seq: 1, role: 'assistant', content: 'two at once', tool_calls: [{ id: 'c1', tool: 'stocks', input: '{"ticker":"AAPL"}' }, { id: 'c2', tool: 'gmail', input: '{"action":"match"}' }], turn: '1' },
    { seq: 2, role: 'tool', content: '{"price":231}', tool_call_id: 'c1', tool_name: 'stocks', turn: '1' },
    { seq: 3, role: 'tool', content: '{"error":"Tool \\"gmail\\" requires human approval before it can run."}', tool_call_id: 'c2', tool_name: 'gmail', turn: '1' },
    { seq: 4, role: 'user', content: 'Approved' },
    { seq: 5, role: 'tool', content: '{"matches":3}', tool_call_id: 'c2', tool_name: 'gmail', turn: '1' },
    { seq: 6, role: 'assistant', content: null, tool_calls: [{ id: 'call_s4', tool: 'news', input: 'apple' }], turn: 'plan@3' },
    { seq: 7, role: 'tool', content: 'plain text result', tool_call_id: 'call_s4', tool_name: 'news', turn: 'plan@3' }
  ];

  test('results come back with their inputs, ids and turns, in order', () => {
    const s = stateFromTranscript(rows);
    assert.deepEqual(s.entries.map(e => [e.callId, e.tool, e.turn]), [['c1', 'stocks', '1'], ['c2', 'gmail', '1'], ['call_s4', 'news', 'plan@3']]);
    assert.equal(s.entries[0].input, '{"ticker":"AAPL"}');
    assert.deepEqual(s.entries[0].result, { price: 231 });
    assert.equal(s.entries[2].result, 'plain text result', 'non-JSON content stays a string');
  });

  test('a later answer for the same call replaces the earlier one — the approved result wins', () => {
    assert.deepEqual(stateFromTranscript(rows).entries[1].result, { matches: 3 });
  });

  test('plans, numbering and synthetic ids continue from where the transcript stopped', () => {
    const s = stateFromTranscript(rows);
    assert.equal(s.hasPlanned, true);
    assert.equal(s.nextSeq, 8);
    assert.equal(s.nextSynthetic, 5);
    assert.equal(stateFromTranscript(rows.slice(0, 4)).hasPlanned, false);
  });

  test('a summary row replaces the first N entries as the list stood', () => {
    const s = stateFromTranscript([
      ...rows.slice(0, 3),
      { seq: 3, role: 'assistant', tool_calls: [{ id: 'c3', tool: 'news', input: 'x' }], turn: '2' },
      { seq: 4, role: 'tool', content: '{"n":1}', tool_call_id: 'c3', tool_name: 'news', turn: '2' },
      { seq: 5, role: 'summary', content: '{"summary":"AAPL 231"}', tool_name: 'compaction', tool_call_id: 'compaction_1', turn: 'compaction@1' }
    ]);
    assert.deepEqual(s.entries.map(e => e.tool), ['compaction', 'news']);
    assert.deepEqual(s.entries[0].result, { summary: 'AAPL 231' });
  });

  test('an empty transcript is an empty state', () => {
    assert.deepEqual(stateFromTranscript([]), { entries: [], hasPlanned: false, nextSeq: 0, nextSynthetic: 0 });
  });
});

test.describe('park, approve, resume — one execution', () => {
  const stubbed = new Set();
  function stub(rel, exports) {
    const filename = require.resolve(rel);
    const m = new Module(filename, null);
    m.filename = filename; m.path = path.dirname(filename); m.loaded = true; m.exports = exports;
    require.cache[filename] = m; stubbed.add(filename);
  }
  const CORE = require.resolve('../services/cognitive/CognitiveCore');
  test.after(() => { for (const f of stubbed) delete require.cache[f]; delete require.cache[CORE]; });

  class ApprovalRequiredError extends Error {
    constructor(tool, input, risk = null) { super(`Tool "${tool}" requires human approval before it can run.`); this.name = 'ApprovalRequiredError'; this.toolName = tool; this.toolInput = input; this.risk = risk; }
  }

  function buildWorld({ script, parkedAgoMs = 0 }) {
    const realManager = require('../services/cognitive/ExecutionManager');
    const execs = new Map();
    const transcript = [];
    const logs = [];
    const toolCalls = [];
    const contexts = [];
    const execRepo = {
      async insert(r) {
        const row = { execution_id: r.executionId, goal: r.goal, user_id: r.userId, conversation_id: r.conversationId, assigned_agent: r.assignedAgent, current_state: r.state, max_iterations: r.maxIterations, max_tool_calls: r.maxToolCalls, max_tokens: r.maxTokens, max_runtime_seconds: r.maxRuntimeSeconds, iterations_used: 0, tool_calls_used: 0, tokens_used: 0, metrics: {}, created_at: new Date().toISOString() };
        execs.set(row.execution_id, row); return { ...row };
      },
      async findById(id) { return execs.has(id) ? { ...execs.get(id) } : null; },
      async updateState(id, s, { waitReason = null, completionReason = null, result = null } = {}) { const r = execs.get(id); r.current_state = s; r.wait_reason = waitReason; if (completionReason) r.completion_reason = completionReason; if (result !== null) r.result = result; return { ...r }; },
      async incrementUsage(id, { iterations = 0, toolCalls: tc = 0, tokens = 0 } = {}) { const r = execs.get(id); r.iterations_used += iterations; r.tool_calls_used += tc; r.tokens_used += tokens; return { ...r }; },
      async sweepStale() { return []; }
    };
    stub('../database', {
      async query(sql, params = []) {
        if (/^SELECT \* FROM executions/i.test(sql.trim())) { const r = execs.get(params[0]); return { rows: r ? [{ ...r }] : [] }; }
        if (/UPDATE executions SET metrics/i.test(sql)) { const r = execs.get(params[1]); if (r) r.metrics = { ...r.metrics, ...JSON.parse(params[0]) }; return { rows: [] }; }
        if (/INSERT INTO execution_logs/i.test(sql)) { logs.push({ phase: params[1], step: params[2], content: JSON.parse(params[3]) }); return { rows: [] }; }
        return { rows: [] };
      },
      getPool() { throw new Error('no db'); }
    });
    stub('../repositories/ExecutionMessageRepository', { executionMessageRepository: {
      async append(id, ms) { transcript.push(...ms.map(m => ({ execution_id: id, seq: m.seq, role: m.role, content: m.content ?? null, tool_calls: m.toolCalls || null, tool_call_id: m.toolCallId || null, tool_name: m.toolName || null, turn: m.turn == null ? null : String(m.turn) }))); return true; },
      async listByExecution(id) { return transcript.filter(r => r.execution_id === id).sort((a, b) => a.seq - b.seq); }
    } });
    stub('../services/cognitive/ExecutionManager', { ...realManager.createExecutionManager({ repository: execRepo }), createExecutionManager: realManager.createExecutionManager, evaluateBudget: realManager.evaluateBudget });
    stub('../services/cognitive/ContextBuilder', { buildContext(args) { contexts.push(args.toolResults.map(r => ({ ...r }))); return [{ role: 'user', content: args.goal }]; } });
    let turn = 0;
    stub('../services/cognitive/ReasoningEngine', { async reason() { return { ...script(turn++, contexts[contexts.length - 1]), tokens: 100 }; } });
    stub('../services/cognitive/ToolManager', {
      ApprovalRequiredError,
      async executeTool(args) {
        toolCalls.push({ tool: args.toolName, input: args.input, approved: (args.approvedTools || []).includes(args.toolName) });
        if (args.toolName === 'gmail' && !(args.approvedTools || []).includes('gmail')) throw new ApprovalRequiredError('gmail', args.input, 'external');
        return { output: { ran: args.toolName }, cached: false, durationMs: 1, callId: 'tc' };
      }
    });
    stub('../services/cognitive/PlanningEngine', { async plan() { return { plan: { steps: [] } }; } });
    stub('../services/cognitive/MemoryService', { async retrieveEnrichedContext() { return { memories: [], graphContext: [], recipeHints: [] }; }, async appendToScratchpad() {} });
    stub('../services/cognitive/ReflectionEngine', { async reflect() {} });
    stub('../services/cognitive/EventBus', { eventBus: new EventEmitter() });
    stub('../services/cognitive/MemoryEngine', { async getUserPreferences() { return []; } });
    stub('../services/agents/AgentRegistry', { async getAgentConfig() { return null; } });
    stub('../services/notifications', { async createNotification() {} });
    delete require.cache[CORE];
    return { core: require(CORE), execs, transcript, logs, toolCalls, contexts, ageParking(ms) { for (const r of execs.values()) { if (r.metrics.parkedAt) r.metrics.parkedAt -= ms; r.created_at = new Date(Date.parse(r.created_at) - ms).toISOString(); } } };
  }

  // stocks runs; gmail needs approval and parks the run; after approval the
  // model answers from both results.
  const script = (i, seen) => {
    if (i === 0) return { action: { thought: 'look up', action: 'tool', tool: 'stocks', input: 'AAPL' } };
    if (i === 1) return { action: { thought: 'check inbox', action: 'tool', tool: 'gmail', input: '{"action":"match"}' } };
    const inbox = (seen || []).find(r => r.tool === 'gmail');
    return { action: { thought: 'done', action: 'respond', response: `answer with inbox ${JSON.stringify(inbox && inbox.result)}` } };
  };

  test('the run parks on the gated call and records what a resume needs', async () => {
    const w = buildWorld({ script });
    const parked = await w.core.run({ goal: 'g', userId: 'u1', budget: { maxIterations: 6, maxToolCalls: 6, maxRuntimeSeconds: 120 } });
    assert.ok(parked.awaitingApproval);
    const row = [...w.execs.values()][0];
    assert.equal(row.current_state, 'waiting');
    assert.equal(row.metrics.pendingCall.tool, 'gmail');
    assert.match(row.metrics.pendingCall.callId, /^call_s\d+$/, 'the gated call got a permanent id before parking');
    assert.ok(row.metrics.parkedAt > 0);
    assert.ok(w.transcript.some(r => r.role === 'tool' && r.tool_name === 'gmail'), 'the gated call is in the transcript');
    // The card and the notification say what kind of action it is.
    assert.equal(parked.awaitingApproval.risk, 'external');
    assert.equal(w.logs.find(l => l.phase === 'waiting').content.pendingRisk, 'external');
    assert.match(parked.response, /acts outside FinChat \(external\)/);
  });

  test('approval continues the SAME execution: nothing redone, the approved call takes its place', async () => {
    const w = buildWorld({ script });
    const parked = await w.core.run({ goal: 'g', userId: 'u1', budget: { maxIterations: 6, maxToolCalls: 6, maxRuntimeSeconds: 120 } });
    const execId = parked.executionId;
    const out = await w.core.resumeExecution(execId, { userId: 'u1', resumptionMessage: 'approved', approvedTools: ['gmail'] });

    assert.equal(out.executionId, execId, 'no new execution');
    assert.equal(w.execs.size, 1, 'no continuation row minted');
    assert.equal(w.execs.get(execId).current_state, 'completed');
    assert.equal(w.execs.get(execId).completion_reason, 'natural', 'not "resumed"');
    assert.deepEqual(w.toolCalls.map(c => [c.tool, c.approved]), [['stocks', false], ['gmail', false], ['gmail', true]], 'stocks is not redone');
    assert.match(out.response, /\{"ran":"gmail"\}/, 'the model saw the real result, not the approval error');

    const ctx = w.contexts[w.contexts.length - 1];
    assert.deepEqual(ctx.map(r => r.tool), ['stocks', 'gmail'], 'the gathered results came back, in order');
    assert.equal(w.execs.get(execId).tool_calls_used, 2, 'the approved call is counted once, on the same row');

    const seqs = w.transcript.map(r => r.seq);
    assert.deepEqual(seqs, seqs.map((_, i) => i), 'the transcript numbering continues without gaps or repeats');
    assert.ok(w.transcript.some(r => r.role === 'user' && r.content === 'approved'), 'the approval is recorded');
  });

  test('time spent waiting for a person is not charged to the runtime ceiling', async () => {
    const w = buildWorld({ script });
    const parked = await w.core.run({ goal: 'g', userId: 'u1', budget: { maxIterations: 6, maxToolCalls: 6, maxRuntimeSeconds: 120 } });
    w.ageParking(3 * 3600 * 1000);   // created and parked three hours ago
    const out = await w.core.resumeExecution(parked.executionId, { userId: 'u1', approvedTools: ['gmail'] });
    assert.equal(w.execs.get(out.executionId).completion_reason, 'natural', 'a 120s ceiling does not breach after a 3h wait');
  });

  test('step numbers keep rising, so the approve route finds the newest waiting entry', async () => {
    const w = buildWorld({ script });
    const parked = await w.core.run({ goal: 'g', userId: 'u1', budget: { maxIterations: 6, maxToolCalls: 6 } });
    const parkedStep = w.execs.get(parked.executionId).metrics.parkedStep;
    await w.core.resumeExecution(parked.executionId, { userId: 'u1', approvedTools: ['gmail'] });
    const resumedSteps = w.logs.filter(l => l.content && l.content.approved).map(l => l.step);
    assert.ok(resumedSteps.every(s => s >= parkedStep));
    const thinking = w.logs.filter(l => l.phase === 'thinking').map(l => l.step);
    assert.ok(thinking[thinking.length - 1] > parkedStep);
  });

  test('a resume without the approval leaves the gated call unrun', async () => {
    const w = buildWorld({ script: (i, seen) => (i < 2 ? script(i, seen) : { action: { thought: 'ok', action: 'respond', response: 'answered without it' } }) });
    const parked = await w.core.run({ goal: 'g', userId: 'u1', budget: { maxIterations: 6, maxToolCalls: 6 } });
    await w.core.resumeExecution(parked.executionId, { userId: 'u1', approvedTools: [] });
    assert.equal(w.toolCalls.filter(c => c.tool === 'gmail' && c.approved).length, 0);
  });
});
