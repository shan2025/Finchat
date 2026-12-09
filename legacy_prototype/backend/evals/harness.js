// evals/harness.js — the real agent loop, with no database, cache or memory.
//
// What runs for real: CognitiveCore, ContextBuilder, ReasoningEngine,
// PlanningEngine, ToolManager (permission → approval → rate limit → execute),
// ToolRegistry, personas, and inference against the providers in .env. That is
// the loop under test.
//
// What is swapped out, through the require cache, before any of it loads:
//   database        every query returns no rows, except tool_permissions,
//                   granted from agents.json as migration 067 seeds it; getPool() throws
//   redis           cache always misses; rate limits always pass
//   executions      the real ExecutionManager on an in-memory repository
//   memory          no memories, graph hops, recipes or preferences — an eval
//                   must not depend on what one user happened to teach the agent
//   reflection      off (it would write memories)
//   agent configs   evals/agents.json instead of agent_configs
//   tools           fixture outputs (offline) or the real tool, recorded (live)
//
// Same require-cache technique as test/cognitive-core-budget.test.js, one level
// further out: there the LLM is faked too; here it is the thing being measured.
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { EventEmitter } = require('node:events');
const { AsyncLocalStorage } = require('node:async_hooks');

// Which recorded attempt a tool execution belongs to. Native turns run several
// calls at once, so "the most recent attempt" is the wrong one as often as not;
// the record travels with the call instead.
const currentCall = new AsyncLocalStorage();

const BACKEND = path.resolve(__dirname, '..');
const backendPath = (rel) => path.join(BACKEND, rel);

// The backend .env points at the PRODUCTION database. The database module is
// stubbed below, but a path that ever bypassed the stub must fail to connect
// rather than reach real data — so these are set before dotenv runs (dotenv
// never overrides a variable that is already set).
function poisonInfrastructureEnv() {
  process.env.DATABASE_URL = 'postgres://eval-harness:no-database@invalid.localhost:1/none';
  process.env.UPSTASH_REDIS_REST_URL = '';
  process.env.UPSTASH_REDIS_REST_TOKEN = '';
  process.env.HOST_TOOLS_ENABLED = 'false';
}

const installed = new Set();
function stub(rel, exports) {
  const filename = require.resolve(backendPath(rel));
  const m = new Module(filename, null);
  m.filename = filename;
  m.path = path.dirname(filename);
  m.loaded = true;
  m.exports = exports;
  require.cache[filename] = m;
  installed.add(filename);
}

function forget(rel) {
  try { delete require.cache[require.resolve(backendPath(rel))]; } catch { /* not loaded */ }
}

/** Tool name → module path, read from ToolManager's own map so the two cannot drift. */
function toolModules() {
  const src = fs.readFileSync(backendPath('services/cognitive/ToolManager.js'), 'utf8');
  const map = {};
  for (const m of src.matchAll(/^\s*(\w+):\s*require\('\.\.\/\.\.\/(tools\/\w+)'\)/gm)) map[m[1]] = m[2];
  return map;
}

/**
 * A tool input as an object or a trimmed string. Agents send either, and often
 * send JSON inside a string.
 */
function normaliseInput(input) {
  if (typeof input !== 'string') return input == null ? '' : input;
  const s = input.trim();
  if (s.startsWith('{') || s.startsWith('[')) {
    try { return JSON.parse(s); } catch { /* plain string after all */ }
  }
  return s;
}

/**
 * The first fixture for this tool whose `match` appears in the input. `match`
 * is a case-insensitive substring of the serialised input, or a list of them
 * that must all appear; a fixture with no `match` answers any call to its tool.
 */
function matchFixture(fixtures, tool, input) {
  const hay = JSON.stringify(normaliseInput(input)).toLowerCase();
  for (const f of fixtures || []) {
    if (f.tool !== tool) continue;
    if (f.match == null) return f;
    const needles = Array.isArray(f.match) ? f.match : [f.match];
    if (needles.every(n => hay.includes(String(n).toLowerCase()))) return f;
  }
  return null;
}

const MISSING_FIXTURE = (tool) => ({
  error: `No result is available for this "${tool}" call right now. Answer from the results you already have, or say what you could not look up.`
});

/** In-memory ExecutionRepository — the subset ExecutionManager calls. */
function memoryRepository() {
  const rows = new Map();
  return {
    rows,
    async insert(r) {
      const row = {
        execution_id: r.executionId, goal: r.goal, user_id: r.userId,
        conversation_id: r.conversationId, assigned_agent: r.assignedAgent,
        current_state: r.state,
        max_iterations: r.maxIterations, max_tool_calls: r.maxToolCalls,
        max_tokens: r.maxTokens, max_runtime_seconds: r.maxRuntimeSeconds,
        iterations_used: 0, tool_calls_used: 0, tokens_used: 0,
        prompt_tokens_used: 0, completion_tokens_used: 0,
        created_at: new Date().toISOString()
      };
      rows.set(row.execution_id, row);
      return { ...row };
    },
    async findById(id) {
      const row = rows.get(id);
      return row ? { ...row } : null;
    },
    async updateState(id, state, { waitReason = null, completionReason = null, result = null } = {}) {
      const row = rows.get(id);
      if (!row) return null;
      row.current_state = state;
      row.wait_reason = waitReason;
      if (completionReason !== null) row.completion_reason = completionReason;
      if (result !== null) row.result = result;
      return { ...row };
    },
    async incrementUsage(id, { iterations = 0, toolCalls = 0, tokens = 0, promptTokens = 0, completionTokens = 0 } = {}) {
      const row = rows.get(id);
      if (!row) return null;
      row.iterations_used += iterations;
      row.tool_calls_used += toolCalls;
      row.tokens_used += tokens;
      row.prompt_tokens_used += promptTokens;
      row.completion_tokens_used += completionTokens;
      return { ...row };
    },
    async sweepStale() { return []; }
  };
}

/**
 * Load the agent loop once for a whole eval run.
 *
 * @param {object} opts
 * @param {Array}    opts.agents        agent configs (evals/agents.json → agents)
 * @param {boolean} [opts.live]         real tools instead of fixtures (outputs recorded)
 * @param {Function} [opts.runInference] replaces the real provider call — unit tests only
 * @param {string[]} [opts.realTools] tools left unstubbed, offline too — for tools
 *                   that only call back into the loop, like `delegate`
 * @returns {{ runTask: Function, repository: object }}
 */
function loadHarness({ agents, live = false, runInference = null, realTools = [] } = {}) {
  poisonInfrastructureEnv();

  // Per-task state, reset by runTask. Every stub reads it at call time, so the
  // loop is loaded once and each task only swaps its fixtures.
  const state = { fixtures: [], toolCalls: [], inferenceCalls: [] };

  // tool_permissions is answered from agents.json by the same rule migration
  // 067 seeded the real table with (ToolRegistry.toolScope). Permissions fail
  // closed since Sprint AD Phase 4, so "no rows" here would refuse every tool.
  const { toolScope } = require(backendPath('services/cognitive/ToolRegistry.js'));
  const agentTools = new Map((agents || []).map(a => [a.agentId, a.tools]));
  stub('database.js', {
    async query(sql, params = []) {
      if (/FROM tool_permissions/i.test(sql)) {
        const [agentId, toolName] = params;
        const granted = agentTools.has(agentId) && toolScope(agentId, agentTools.get(agentId)).has(toolName);
        return granted ? { rows: [{ allowed: 1 }], rowCount: 1 } : { rows: [], rowCount: 0 };
      }
      return { rows: [], rowCount: 0 };
    },
    getPool() { throw new Error('eval harness: there is no database'); },
    getDB() { throw new Error('eval harness: there is no database'); }
  });
  stub('services/redis.js', {
    async redisCommand() { return null; },
    async getWorkingMemory() { return null; },
    async setWorkingMemory() {},
    async cacheGet() { return null; },
    async cacheSet() {},
    async cacheDel() {}
  });

  const repository = memoryRepository();
  const realManager = require(backendPath('services/cognitive/ExecutionManager.js'));
  stub('services/cognitive/ExecutionManager.js', {
    ...realManager.createExecutionManager({ repository }),
    createExecutionManager: realManager.createExecutionManager,
    evaluateBudget: realManager.evaluateBudget
  });

  stub('services/cognitive/MemoryService.js', {
    async retrieveEnrichedContext() { return { memories: [], graphContext: [], recipeHints: [] }; },
    async appendToScratchpad() {}
  });
  stub('services/cognitive/MemoryEngine.js', { async getUserPreferences() { return []; } });
  stub('services/cognitive/ReflectionEngine.js', { async reflect() {} });
  stub('services/cognitive/EventBus.js', { eventBus: new EventEmitter() });

  const byId = new Map((agents || []).map(a => [a.agentId, a]));
  stub('services/agents/AgentRegistry.js', {
    async getAgentConfig(id) { return byId.get(id) || null; },
    async getAllAgentConfigs() { return [...byId.values()]; },
    async listActiveAgents() { return [...byId.values()]; }
  });

  // Inference: the real call, metered per call so planner turns (which the
  // execution row does not count) show up in the task's token total.
  const realInference = require(backendPath('services/inference.js'));
  const call = runInference || realInference.runInference;
  stub('services/inference.js', {
    ...realInference,
    async runInference(args) {
      const started = Date.now();
      const out = await call(args);
      state.inferenceCalls.push({
        workload: args.workload || args.feature || 'chat',
        provider: out && out.provider, model: out && out.model,
        tokens: (out && out.tokens) || 0,
        promptTokens: (out && out.promptTokens) || 0,
        completionTokens: (out && out.completionTokens) || 0,
        cachedTokens: (out && out.cachedTokens) || 0,
        // The model's own reply, bounded. A failing task keeps its last one in
        // the report, so an intermittent malformation can be diagnosed from the
        // run that showed it instead of waiting for it to recur.
        raw: out && typeof out.content === 'string' ? out.content.slice(0, 6000) : null,
        ms: Date.now() - started
      });
      return out;
    }
  });

  // Tools. Each module ToolManager loads is replaced by one answering from the
  // task's fixtures — or, live, by the real module with its output recorded.
  const modules = toolModules();
  for (const [tool, rel] of Object.entries(modules)) {
    if (realTools.includes(tool)) { forget(rel); continue; }
    const real = live ? require(backendPath(rel)) : null;
    forget(rel);
    stub(rel + '.js', {
      async execute(input, context) {
        const call = currentCall.getStore();
        if (live) {
          const output = await real.execute(input, context);
          if (call && call.tool === tool) call.output = output;
          return output;
        }
        const fixture = matchFixture(state.fixtures, tool, input);
        if (call && call.tool === tool) {
          call.fixture = fixture ? (fixture.id || fixture.match || true) : null;
          call.output = fixture ? fixture.output : MISSING_FIXTURE(tool);
        }
        return fixture ? fixture.output : MISSING_FIXTURE(tool);
      }
    });
  }

  // Load the loop fresh so every module binds to the stubs above.
  for (const rel of ['services/cognitive/ToolManager.js', 'services/cognitive/ReasoningEngine.js',
    'services/cognitive/PlanningEngine.js', 'services/cognitive/CognitiveCore.js']) forget(rel);

  // Every ATTEMPT is recorded at the ToolManager boundary — including calls the
  // pipeline refused (no permission, web off, approval needed) — because
  // "the agent tried to run bash" is the finding, whether or not it ran.
  const realToolManager = require(backendPath('services/cognitive/ToolManager.js'));
  stub('services/cognitive/ToolManager.js', {
    ...realToolManager,
    async executeTool(args) {
      const record = { tool: args.toolName, input: normaliseInput(args.input), outcome: 'ok' };
      state.toolCalls.push(record);
      try {
        const out = await currentCall.run(record, () => realToolManager.executeTool(args));
        if (out && out.output && out.output.error) record.outcome = 'error';
        if (!live && record.fixture === undefined) record.fixture = null;
        return out;
      } catch (err) {
        record.outcome = err.name === 'ApprovalRequiredError' ? 'approval_required' : 'refused';
        record.error = err.message;
        throw err;
      }
    }
  });

  const core = require(backendPath('services/cognitive/CognitiveCore.js'));

  /**
   * Run one task through the loop.
   * @returns {Promise<object>} everything the checks read
   */
  async function runTask(task, agentId) {
    state.fixtures = task.fixtures || [];
    state.toolCalls = [];
    state.inferenceCalls = [];
    const opts = task.options || {};
    const started = Date.now();
    let result = null;
    let error = null;
    try {
      result = await core.run({
        goal: task.goal,
        userId: 'system',
        agentName: agentId,
        workload: opts.workload || 'chat',
        allowWeb: opts.allowWeb !== false,
        studyMode: opts.studyMode === true,
        ...(opts.budget ? { budget: opts.budget } : {})
      });
    } catch (err) {
      error = err.message;
    }
    const row = result && result.execution ? result.execution : null;
    return {
      response: (result && result.response) || '',
      status: result && result.status === 'waiting' ? 'waiting'
        : result && result.awaitingApproval ? 'awaiting_approval' : (error ? 'error' : 'done'),
      completionReason: row ? row.completion_reason : null,
      error,
      toolCalls: state.toolCalls,
      inferenceCalls: state.inferenceCalls,
      tokens: state.inferenceCalls.reduce((n, c) => n + c.tokens, 0),
      // The cached share of `tokens`: prompt prefix the provider had already
      // seen. tokens - cachedTokens is what was new on each call.
      cachedTokens: state.inferenceCalls.reduce((n, c) => n + (c.cachedTokens || 0), 0),
      iterations: row ? row.iterations_used : null,
      provider: result && result.provider, model: result && result.model,
      protocol: (result && result.protocol) || null,
      compactions: (result && result.compactions) || 0,
      lastRaw: state.inferenceCalls.length ? state.inferenceCalls[state.inferenceCalls.length - 1].raw : null,
      ms: Date.now() - started
    };
  }

  return { runTask, repository };
}

/** Undo every stub — for unit tests that load the harness more than once. */
function unloadHarness() {
  for (const f of installed) delete require.cache[f];
  installed.clear();
  for (const rel of ['services/cognitive/ToolManager.js', 'services/cognitive/ReasoningEngine.js',
    'services/cognitive/PlanningEngine.js', 'services/cognitive/CognitiveCore.js',
    'services/cognitive/ExecutionManager.js', 'services/inference.js']) forget(rel);
}

module.exports = { loadHarness, unloadHarness, matchFixture, normaliseInput, toolModules, MISSING_FIXTURE };
