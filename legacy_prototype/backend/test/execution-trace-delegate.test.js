// test/execution-trace-delegate.test.js — a delegated child's stops appear on
// the parent's saved route, where the parent's `delegate` call was.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const BACKEND = path.join(__dirname, '..');
const DB = require.resolve(path.join(BACKEND, 'database.js'));
const TRACE = require.resolve(path.join(BACKEND, 'services/cognitive/ExecutionTrace.js'));

const t0 = Date.parse('2026-12-01T10:00:00Z');
const at = (s) => new Date(t0 + s * 1000).toISOString();
const executions = {
  parent: { execution_id: 'parent', user_id: 'u1', assigned_agent: 'plato', goal: 'g', created_at: at(0), updated_at: at(30), current_state: 'completed', completion_reason: 'natural', max_tokens: 20000, metrics: {} },
  kid: { execution_id: 'kid', user_id: 'u1', assigned_agent: 'nova', parent_execution_id: 'parent', created_at: at(5) }
};
const logs = {
  parent: [
    { phase: 'thinking', step_number: 1, content: { thought: 'hand it off' }, started_at: at(1) },
    { phase: 'using_tool', step_number: 2, content: { tool: 'delegate', input: '{"agent":"nova"}' }, started_at: at(20) },
    { phase: 'thinking', step_number: 3, content: { thought: 'done', action: 'respond' }, started_at: at(25) }
  ],
  kid: [
    { phase: 'using_tool', step_number: 1, content: { tool: 'paper', input: '{"query":"rag"}' }, started_at: at(8) },
    { phase: 'using_tool', step_number: 2, content: { tool: 'fetch', error: 'timed out' }, started_at: at(12) }
  ]
};

test.before(() => {
  const m = new Module(DB, null);
  m.filename = DB; m.loaded = true;
  m.exports = {
    async query(sql, params = []) {
      if (/FROM executions WHERE execution_id/.test(sql)) return { rows: executions[params[0]] ? [executions[params[0]]] : [] };
      if (/FROM executions WHERE parent_execution_id/.test(sql)) return { rows: Object.values(executions).filter(e => e.parent_execution_id === params[0]) };
      if (/FROM execution_logs/.test(sql)) {
        const rows = logs[params[0]] || [];
        return { rows: /phase = 'using_tool'/.test(sql) ? rows.filter(r => r.phase === 'using_tool') : rows };
      }
      return { rows: [] };
    }
  };
  require.cache[DB] = m;
  delete require.cache[TRACE];
});
test.after(() => { delete require.cache[DB]; delete require.cache[TRACE]; });

test("the child's tool stops sit just before the parent's delegate stop, labelled with the child", async () => {
  const { buildExecutionTrace } = require(TRACE);
  const tr = await buildExecutionTrace({ executionId: 'parent', userId: 'u1' });
  const stops = tr.waypoints.filter(w => w.phase === 'tool').map(w => [w.tool, w.delegate || null, w.offRoad]);
  assert.deepEqual(stops, [['paper', 'nova', false], ['fetch', 'nova', true], ['delegate', null, false]]);
  const paper = tr.waypoints.find(w => w.tool === 'paper');
  assert.match(paper.reason, /\(delegated\)/);
  assert.ok(tr.buildings.some(b => b.id === 'tool:paper'), 'the child stop has a building on the map');
});
