// services/cognitive/runtime/finchat.js — FinChat's own implementations of the
// runtime ports (ports.js): Postgres, Redis, the provider router, the tool
// registry and the EventBus. These are the defaults; the app needs no setup.
//
// The SQL here moved out of CognitiveCore, ToolManager and toolPolicy without
// changing. Every dependency is required inside the call, never at load, so
// importing this file opens no pool, and a test that stubs database.js or
// redis.js through the require cache still reaches its stub.

const DB = '../../../database';
const REDIS = '../../redis';
const q = (sql, params) => require(DB).query(sql, params);

function createFinChatStore() {
  const executionsRepo = () => require('../../../repositories/ExecutionRepository').executionRepository;
  const transcriptsRepo = () => require('../../../repositories/ExecutionMessageRepository').executionMessageRepository;

  return {
    executions: {
      insert: (row) => executionsRepo().insert(row),
      findById: (id) => executionsRepo().findById(id),
      updateState: (id, state, opts) => executionsRepo().updateState(id, state, opts),
      incrementUsage: (id, usage) => executionsRepo().incrementUsage(id, usage),
      sweepStale: (opts) => executionsRepo().sweepStale(opts),
      findCompletedEpisodes: (opts) => executionsRepo().findCompletedEpisodes(opts),
      async patchMetrics(executionId, patch) {
        await q(`UPDATE executions SET metrics = COALESCE(metrics, '{}'::jsonb) || $1::jsonb WHERE execution_id = $2`,
          [JSON.stringify(patch), executionId]);
      },
      async savePlan(executionId, plan) {
        await q('UPDATE executions SET current_plan = $1, updated_at = now() WHERE execution_id = $2',
          [JSON.stringify(plan), executionId]);
      },
      async linkParent(childId, parentId) {
        await q('UPDATE executions SET parent_execution_id = $1 WHERE execution_id = $2', [parentId, childId]);
      },
      async logPhase(executionId, phase, stepNumber, content, startedAt, endedAt, durationMs) {
        await q(`
          INSERT INTO execution_logs (execution_id, phase, step_number, content, started_at, ended_at, duration_ms)
          VALUES ($1, $2, $3, $4, $5, $6, $7)
        `, [executionId, phase, stepNumber, JSON.stringify(content), startedAt, endedAt, durationMs]);
      }
    },

    transcripts: {
      append: (executionId, messages) => transcriptsRepo().append(executionId, messages),
      listByExecution: (executionId) => transcriptsRepo().listByExecution(executionId)
    },

    memory: {
      retrieve: (args) => require('../MemoryService').retrieveEnrichedContext(args),
      note: (sessionId, text) => require('../MemoryService').appendToScratchpad(sessionId, text),
      preferences: (userId) => require('../MemoryEngine').getUserPreferences(userId),
      reflect: (execution) => require('../ReflectionEngine').reflect(execution)
    },

    agents: {
      get: (agentId) => require('../../agents/AgentRegistry').getAgentConfig(agentId)
    },

    permissions: {
      // An MCP tool is granted per server with a wildcard row (mcp__<server>__*,
      // written when the operator saves the server). A row for the exact tool
      // name wins over it, so one tool can be withheld by hand. Throws when the
      // lookup fails; ToolManager turns that into a refusal.
      async allowed(agentId, toolName) {
        const { isMcpName, serverOf, wildcardFor } = require('../../mcp/names');
        const server = isMcpName(toolName) ? serverOf(toolName) : null;
        const res = server
          ? await q(
            `SELECT allowed FROM tool_permissions WHERE agent_id = $1 AND tool_name IN ($2, $3)
              ORDER BY (tool_name = $2) DESC LIMIT 1`,
            [agentId, toolName, wildcardFor(server)])
          : await q('SELECT allowed FROM tool_permissions WHERE agent_id = $1 AND tool_name = $2', [agentId, toolName]);
        if (res.rows.length === 0) return false;
        return Number(res.rows[0].allowed) === 1;
      }
    },

    toolLog: {
      async call(callId, executionId, agentId, toolName, input, status) {
        try {
          await q(`
            INSERT INTO tool_calls (call_id, execution_id, agent_id, tool_name, arguments, status)
            VALUES ($1, $2, $3, $4, $5, $6)
          `, [callId, executionId, agentId || 'system', toolName, JSON.stringify({ input }), status]);
        } catch (err) {
          console.warn(`⚠️ ToolManager: Failed to log tool_call: ${err.message}`);
        }
      },
      async status(callId, status) {
        try {
          await q('UPDATE tool_calls SET status = $1 WHERE call_id = $2', [status, callId]);
        } catch (err) {
          console.warn(`⚠️ ToolManager: Failed to update tool_call status: ${err.message}`);
        }
      },
      async result(callId, output, error, cached, durationMs) {
        const resultId = `tr_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
        try {
          await q(`
            INSERT INTO tool_results (result_id, call_id, output, error, cached, duration_ms)
            VALUES ($1, $2, $3, $4, $5, $6)
          `, [resultId, callId, output ? JSON.stringify(output) : null, error, cached ? 1 : 0, durationMs]);
        } catch (err) {
          console.warn(`⚠️ ToolManager: Failed to log tool_result: ${err.message}`);
        }
      }
    },

    policy: {
      async userPolicy(userId) {
        const res = await q('SELECT tool_risk_policy FROM users WHERE user_id = $1', [userId]);
        return (res.rows[0] && res.rows[0].tool_risk_policy) || null;
      },
      async moneyCallsToday(userId, toolNames) {
        const res = await q(`
          SELECT COUNT(*)::int AS n
            FROM tool_calls tc
            JOIN executions e ON e.execution_id = tc.execution_id
           WHERE e.user_id = $1
             AND tc.tool_name = ANY($2)
             AND tc.status = 'completed'
             AND tc.created_at > now() - interval '1 day'
        `, [userId, toolNames]);
        return (res.rows[0] && res.rows[0].n) || 0;
      }
    },

    cache: {
      get: (key) => require(REDIS).cacheGet(key),
      set: (key, value, ttlSeconds) => require(REDIS).cacheSet(key, value, ttlSeconds),
      // Sliding window in a Redis sorted set. Fails open: a Redis outage must
      // not stop every tool.
      async rateLimit(key, limitPerMinute) {
        if (!limitPerMinute || limitPerMinute <= 0) return { allowed: true, remaining: Infinity };
        const { redisCommand } = require(REDIS);
        const k = `ratelimit:${key}`;
        const now = Date.now();
        try {
          await redisCommand(['ZREMRANGEBYSCORE', k, '0', String(now - 60000)]);
          const currentCount = parseInt(await redisCommand(['ZCARD', k])) || 0;
          if (currentCount >= limitPerMinute) return { allowed: false, remaining: 0 };
          await redisCommand(['ZADD', k, String(now), `${now}_${Math.random()}`]);
          await redisCommand(['EXPIRE', k, '120']);
          return { allowed: true, remaining: limitPerMinute - currentCount - 1 };
        } catch {
          return { allowed: true, remaining: -1 };
        }
      }
    },

    routes: {
      async statsByTask(userId) {
        const { byTask } = await require('../RouteStats').getRouteStatsCached({ userId });
        return byTask || {};
      },
      learnedWeights: (taskType) => require('../RouteOptimizer').getLearnedWeights({ taskType })
    }
  };
}

function createFinChatInference() {
  return { run: (args) => require('../../inference').runInference(args) };
}

function createFinChatTools() {
  const registry = () => require('../ToolRegistry');
  return {
    meta: (name, userId) => registry().getToolMeta(name, userId),
    scope: (agentId, agentTools) => registry().toolScope(agentId, agentTools),
    list: (opts) => registry().listTools(opts),
    trust: (name) => registry().toolTrust(name),
    implementation: (name, userId) => require('../ToolManager').builtinImplementation(name, userId)
  };
}

function createFinChatEvents() {
  return {
    emit(name, payload) {
      try { require('../EventBus').eventBus.emit(name, payload); } catch (_) { /* telemetry never breaks a run */ }
    },
    notify: (n) => require('../../notifications').createNotification(n),
    // Sentinel's SHA-256 trace of a finished run, written to audit_logs.
    audit: ({ executionId, response, agentName, userId, goal }) =>
      require('../../agents/SentinelAgent').SentinelAgent.postLog(
        { executionId, response: response || '', delegatedAgent: agentName },
        { userId, goal })
  };
}

function createFinChatPorts() {
  return {
    name: 'finchat',
    store: createFinChatStore(),
    inference: createFinChatInference(),
    tools: createFinChatTools(),
    events: createFinChatEvents()
  };
}

module.exports = { createFinChatPorts, createFinChatStore, createFinChatInference, createFinChatTools, createFinChatEvents };
