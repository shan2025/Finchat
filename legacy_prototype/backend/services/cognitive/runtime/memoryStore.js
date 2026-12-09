// services/cognitive/runtime/memoryStore.js — a Store (ports.js) that keeps
// everything in process memory: executions, transcripts, logs, grants, cache.
//
// For tests, evals and the headless CLI. Nothing is shared with FinChat's
// database and nothing outlives the process. Rows have the shapes the
// Postgres tables return, so the loop (budgets, resume from transcript)
// cannot tell the difference.

/**
 * @param {object} [opts]
 * @param {Array}    [opts.agents]       agent configs: { agentId, tools, runtimeSettings, ... }
 * @param {Function} [opts.grants]       (agentId, toolName) → boolean. Defaults to "no grants":
 *                                       createRuntime() supplies the registry rule.
 * @param {object}   [opts.userPolicies] userId → tool_risk_policy as the users table would hold it
 * @param {boolean}  [opts.cache]        false: nothing is cached and no rate limit applies — for
 *                                       evals, where each task brings its own tool fixtures
 * @param {Function} [opts.now]          clock, for tests
 */
function createMemoryStore({ agents = [], grants = null, userPolicies = {}, cache: caching = true, now = () => Date.now() } = {}) {
  const rows = new Map();          // execution_id → executions row
  const messages = new Map();      // execution_id → [execution_messages rows]
  const logs = [];                 // execution_logs rows
  const toolCalls = new Map();     // call_id → tool_calls row
  const toolResults = [];          // tool_results rows
  const scratchpad = new Map();    // session → [notes]
  const cacheMap = new Map();      // key → { value, expires }
  const windows = new Map();       // rate-limit key → [timestamps]
  const agentMap = new Map(agents.map(a => [a.agentId, a]));
  const iso = () => new Date(now()).toISOString();
  const copy = (r) => (r ? { ...r } : null);

  const executions = {
    rows,
    async insert(r) {
      const row = {
        execution_id: r.executionId, goal_id: r.goalId || null, goal: r.goal, user_id: r.userId,
        conversation_id: r.conversationId, assigned_agent: r.assignedAgent,
        current_state: r.state, wait_reason: null, completion_reason: null, result: null,
        max_iterations: r.maxIterations, max_tool_calls: r.maxToolCalls,
        max_tokens: r.maxTokens, max_runtime_seconds: r.maxRuntimeSeconds,
        iterations_used: 0, tool_calls_used: 0, tokens_used: 0,
        prompt_tokens_used: 0, completion_tokens_used: 0,
        metrics: {}, current_plan: null, parent_execution_id: null,
        created_at: iso(), updated_at: iso()
      };
      rows.set(row.execution_id, row);
      return copy(row);
    },
    async findById(id) { return copy(rows.get(id)); },
    async updateState(id, state, { waitReason = null, completionReason = null, result = null } = {}) {
      const row = rows.get(id);
      if (!row) return null;
      row.current_state = state;
      row.wait_reason = waitReason;
      if (completionReason !== null) row.completion_reason = completionReason;
      if (result !== null) row.result = result;
      row.updated_at = iso();
      return copy(row);
    },
    async incrementUsage(id, { iterations = 0, toolCalls: calls = 0, tokens = 0, promptTokens = 0, completionTokens = 0 } = {}) {
      const row = rows.get(id);
      if (!row) return null;
      row.iterations_used += iterations;
      row.tool_calls_used += calls;
      row.tokens_used += tokens;
      row.prompt_tokens_used += promptTokens;
      row.completion_tokens_used += completionTokens;
      return copy(row);
    },
    async sweepStale() { return []; },
    async patchMetrics(id, patch) {
      const row = rows.get(id);
      if (row) row.metrics = { ...(row.metrics || {}), ...patch };
    },
    async linkParent(childId, parentId) {
      const row = rows.get(childId);
      if (row) row.parent_execution_id = parentId;
    },
    async savePlan(id, plan) {
      const row = rows.get(id);
      if (row) row.current_plan = plan;
    },
    async logPhase(executionId, phase, stepNumber, content, startedAt, endedAt, durationMs) {
      logs.push({ execution_id: executionId, phase, step_number: stepNumber, content, started_at: startedAt, ended_at: endedAt, duration_ms: durationMs });
    }
  };

  const transcripts = {
    async append(executionId, list) {
      if (!executionId || !Array.isArray(list) || list.length === 0) return true;
      const have = messages.get(executionId) || [];
      for (const m of list) {
        if (have.some(r => r.seq === m.seq)) continue; // ON CONFLICT DO NOTHING
        have.push({
          execution_id: executionId, seq: m.seq, role: m.role,
          content: m.content == null ? null : String(m.content),
          tool_calls: m.toolCalls || null, tool_call_id: m.toolCallId || null,
          tool_name: m.toolName || null, trust: m.trust || null,
          turn: m.turn == null ? null : String(m.turn),
          tokens: Number.isFinite(m.tokens) ? Math.round(m.tokens) : null,
          cached_tokens: Number.isFinite(m.cachedTokens) ? Math.round(m.cachedTokens) : null,
          created_at: iso()
        });
      }
      have.sort((a, b) => a.seq - b.seq);
      messages.set(executionId, have);
      return true;
    },
    async listByExecution(executionId) { return (messages.get(executionId) || []).map(copy); }
  };

  // No long-term memory: a headless run must not depend on what one user
  // happened to teach the agent. Scratchpad notes are kept for inspection.
  const memory = {
    async retrieve() { return { memories: [], graphContext: [], recipeHints: [] }; },
    async note(sessionId, text) {
      const list = scratchpad.get(sessionId) || [];
      list.push(text);
      scratchpad.set(sessionId, list);
    },
    async preferences() { return []; },
    async reflect() { /* nothing to learn into */ }
  };

  const agentsPort = {
    async get(agentId) { return agentMap.get(agentId) || null; }
  };

  const permissions = {
    async allowed(agentId, toolName) { return grants ? Boolean(await grants(agentId, toolName)) : false; }
  };

  const toolLog = {
    async call(callId, executionId, agentId, toolName, input, status) {
      toolCalls.set(callId, { call_id: callId, execution_id: executionId, agent_id: agentId, tool_name: toolName, input, status, created_at: now() });
    },
    async status(callId, status) {
      const row = toolCalls.get(callId);
      if (row) row.status = status;
    },
    async result(callId, output, error, cached, durationMs) {
      toolResults.push({ call_id: callId, output, error, cached: Boolean(cached), duration_ms: durationMs });
    }
  };

  const policy = {
    async userPolicy(userId) { return userPolicies[userId] || null; },
    async moneyCallsToday(userId, toolNames) {
      const since = now() - 24 * 3600 * 1000;
      let n = 0;
      for (const c of toolCalls.values()) {
        const exec = rows.get(c.execution_id);
        if (exec && exec.user_id === userId && toolNames.includes(c.tool_name) && c.status === 'completed' && c.created_at > since) n++;
      }
      return n;
    }
  };

  const cache = caching === false ? {
    async get() { return null; },
    async set() {},
    async rateLimit() { return { allowed: true, remaining: Infinity }; }
  } : {
    async get(key) {
      const hit = cacheMap.get(key);
      if (!hit) return null;
      if (hit.expires <= now()) { cacheMap.delete(key); return null; }
      return hit.value;
    },
    async set(key, value, ttlSeconds) { cacheMap.set(key, { value, expires: now() + (Number(ttlSeconds) || 300) * 1000 }); },
    async rateLimit(key, perMinute) {
      if (!perMinute || perMinute <= 0) return { allowed: true, remaining: Infinity };
      const t = now();
      const recent = (windows.get(key) || []).filter(ts => ts > t - 60000);
      if (recent.length >= perMinute) { windows.set(key, recent); return { allowed: false, remaining: 0 }; }
      recent.push(t);
      windows.set(key, recent);
      return { allowed: true, remaining: perMinute - recent.length };
    }
  };

  return {
    name: 'memory',
    executions, transcripts, memory, agents: agentsPort, permissions, toolLog, policy, cache,
    // For callers that want to look inside after a run.
    inspect: { rows, messages, logs, toolCalls, toolResults, scratchpad }
  };
}

module.exports = { createMemoryStore };
