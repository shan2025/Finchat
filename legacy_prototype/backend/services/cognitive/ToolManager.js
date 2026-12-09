// services/cognitive/ToolManager.js — Orchestrates tool execution: permission -> cache -> rate limit -> execute -> normalize -> log
const { query } = require('../../database');
const { cacheGet, cacheSet, redisCommand } = require('../redis');
const {
  getToolMeta, ADVANCED_SYSTEM_TOOLS, HOST_ACCESS_TOOLS, ADMIN_AGENT_ID,
  systemToolsFor
} = require('./ToolRegistry');
const { checkInput } = require('./schemaCheck');
const toolPolicy = require('./toolPolicy');
const { isMcpName, serverOf, wildcardFor } = require('../mcp/names');

// Tool implementation map — maps tool names to their execute() functions
const TOOL_IMPLEMENTATIONS = {
  search: require('../../tools/SearchTool'),
  stocks: require('../../tools/StockTool'),
  paper: require('../../tools/PaperTool'),
  resume: require('../../tools/ResumeTool'),
  crypto: require('../../tools/CryptoTool'),
  signal: require('../../tools/SignalTool'),
  session: require('../../tools/SessionTool'),
  jobs: require('../../tools/JobsTool'),
  commodities: require('../../tools/CommoditiesTool'),
  forex: require('../../tools/ForexTool'),
  fetch: require('../../tools/FetchTool'),
  crawl: require('../../tools/CrawlTool'),
  news: require('../../tools/NewsTool'),
  wikipedia: require('../../tools/WikipediaTool'),
  reddit: require('../../tools/RedditTool'),
  quora: require('../../tools/QuoraTool'),
  agent_reach: require('../../tools/AgentReachTool'),
  youtube: require('../../tools/YouTubeTool'),
  watchlist: require('../../tools/WatchlistTool'),
  portfolio: require('../../tools/PortfolioTool'),
  analytics: require('../../tools/AnalyticsTool'),
  alerts: require('../../tools/AlertsTool'),
  mission: require('../../tools/MissionTool'),
  applications: require('../../tools/ApplicationsTool'),
  gmail: require('../../tools/GmailTool'),
  drive: require('../../tools/DriveTool'),
  boards: require('../../tools/BoardsTool'),
  notifications: require('../../tools/NotificationsTool'),
  neural_map: require('../../tools/NeuralMapTool'),
  system_status: require('../../tools/SystemStatusTool'),
  diagnostics: require('../../tools/DiagnosticsTool'),
  apply_draft: require('../../tools/ApplyDraftTool'),
  bash: require('../../tools/BashTool'),
  file_read: require('../../tools/FileReadTool'),
  file_write: require('../../tools/FileWriteTool'),
  file_edit: require('../../tools/FileEditTool'),
  glob: require('../../tools/GlobTool'),
  delegate: require('../../tools/DelegateTool'),
  use_skill: require('../../tools/UseSkillTool')
};

/**
 * Thrown when a call's risk tier asks for approval (toolPolicy.js) and the run
 * holds none for that tool. The Cognitive Core catches this, parks the
 * execution in WAITING (human_approval) and notifies the user;
 * POST /api/executions/:id/approve resumes with the tool whitelisted.
 */
class ApprovalRequiredError extends Error {
  constructor(toolName, input, risk = null) {
    super(`Tool "${toolName}" requires human approval before it can run.`);
    this.name = 'ApprovalRequiredError';
    this.toolName = toolName;
    this.toolInput = input;
    this.risk = risk;
  }
}

/**
 * Generate a unique ID for tool call/result records.
 */
function genId(prefix = 'tc') {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
}

/**
 * Check if an agent has permission to use a given tool.
 *
 * Fails CLOSED (Sprint AD, Phase 4). An agent may use a tool only with an
 * `allowed = 1` row in tool_permissions; no row, a denying row, or a failed
 * lookup is a refusal. Until Phase 4 a missing row meant "allowed" for every
 * tool but the three host tools, and a database error waved everything
 * through — "fail open for Sprint 1". Migration 067 wrote down the grants that
 * default had been standing in for, from each agent's agent_configs.tools.
 *
 * A NEW tool is therefore refused to every agent until a migration grants it.
 * test/tool-grants.test.js fails when a registered tool has no grant anywhere.
 */
const mcpRegistry = () => require('../mcp/registry');

async function checkPermission(agentId, toolName, userId = null) {
  // A call with no agent identity carries no grant to check.
  if (!agentId) return false;

  // A user's own MCP server (mcp__u_<label>__*) is granted by its owner, not by
  // tool_permissions: the tool must belong to the user whose run this is, and
  // the owner must have listed the agent. Nobody else's run can reach it.
  if (isMcpName(toolName) && mcpRegistry().isUserTool(toolName)) {
    return Boolean(userId) && mcpRegistry().userToolAllowed(toolName, agentId, userId);
  }

  // Advanced system tools are granted per agent — the admin holds all of them,
  // the diagnostician holds the read-only pair (and the writing ones only where
  // an operator opted in), everyone else holds none. Asking ToolRegistry rather
  // than re-deriving the rule keeps this in step with what listTools SHOWS an
  // agent; the two drifting apart is what produced approval cards for calls that
  // could never have run.
  if (ADVANCED_SYSTEM_TOOLS.has(toolName) && !systemToolsFor(agentId).has(toolName)) {
    return false;
  }

  try {
    // An MCP tool is granted per server with a wildcard row (mcp__<server>__*,
    // written when the operator saves the server). A row for the exact tool
    // name wins over it, so one tool can be withheld by hand.
    const server = isMcpName(toolName) ? serverOf(toolName) : null;
    const res = server
      ? await query(
        `SELECT allowed FROM tool_permissions WHERE agent_id = $1 AND tool_name IN ($2, $3)
          ORDER BY (tool_name = $2) DESC LIMIT 1`,
        [agentId, toolName, wildcardFor(server)])
      : await query(
        'SELECT allowed FROM tool_permissions WHERE agent_id = $1 AND tool_name = $2',
        [agentId, toolName]);
    if (res.rows.length === 0) return false;
    return Number(res.rows[0].allowed) === 1;
  } catch (err) {
    // A database outage must not hand out tools, least of all shell access.
    console.error(`🔒 ToolManager: permission lookup failed for "${toolName}" (${agentId}) — denying: ${err.message}`);
    return false;
  }
}

/**
 * Check sliding-window rate limit via Redis.
 * Returns { allowed: boolean, remaining: number }
 */
async function checkRateLimit(toolName, limitPerMinute) {
  if (!limitPerMinute || limitPerMinute <= 0) return { allowed: true, remaining: Infinity };

  const key = `ratelimit:${toolName}`;
  const now = Date.now();
  const windowMs = 60000;

  try {
    // Remove entries outside the sliding window
    await redisCommand(['ZREMRANGEBYSCORE', key, '0', String(now - windowMs)]);
    
    // Count entries in the current window
    const countResult = await redisCommand(['ZCARD', key]);
    const currentCount = parseInt(countResult) || 0;

    if (currentCount >= limitPerMinute) {
      return { allowed: false, remaining: 0 };
    }

    // Add the current request to the window
    await redisCommand(['ZADD', key, String(now), `${now}_${Math.random()}`]);
    await redisCommand(['EXPIRE', key, '120']); // TTL slightly over 1 minute

    return { allowed: true, remaining: limitPerMinute - currentCount - 1 };
  } catch {
    // If Redis is unavailable, allow the request (fail open)
    return { allowed: true, remaining: limitPerMinute };
  }
}

/**
 * Execute a tool with the full pipeline:
 * 1. Permission check
 * 2. Cache check (Redis, per-tool TTL)
 * 3. Rate limit (Redis sliding window)
 * 4. Execute
 * 5. Normalize output
 * 6. Log to tool_calls / tool_results
 *
 * @param {object} options
 * @param {string} options.executionId - Parent execution ID
 * @param {string} options.agentId - Agent requesting the tool
 * @param {string} options.toolName - Name of the tool (e.g. 'search', 'stocks')
 * @param {string} options.input - Input string for the tool
 * @returns {Promise<{ output: any, cached: boolean, durationMs: number, callId: string }>}
 */
async function executeTool({ executionId, agentId, toolName, input, allowWeb = true, approvedTools = [], context = {}, validate = false }) {
  const meta = getToolMeta(toolName, context.userId);
  if (!meta) {
    throw new Error(`Unknown tool: "${toolName}". Available tools: ${Object.keys(TOOL_IMPLEMENTATIONS).join(', ')}`);
  }

  // Composer WEB toggle: hard-block open-web tools when the user disabled web access
  if (meta.web && !allowWeb) {
    throw new Error(`Tool "${toolName}" needs web access, which the user has turned OFF for this conversation. Answer from your other tools or ask the user to enable the WEB toggle.`);
  }

  // 1. Permission check
  //
  // This MUST come before the approval gate below, and used to come after it —
  // which is how the seeded "Daily research digest" mission hung for a day.
  // Nova planned a `bash` step, the gate parked the run and asked a human to
  // approve it, and approving would then have hit this check and been refused,
  // because bash is an ADVANCED_SYSTEM_TOOL restricted to the admin agent. The
  // human was being asked to authorise something that could not run either way,
  // and the mission waited forever on a decision with no effect.
  //
  // Checking permission first turns that into an immediate error the agent can
  // actually recover from mid-plan. It also stops the app from ever showing an
  // approval card for unsandboxed host shell access to an agent that is not
  // allowed to use it — a prompt no one should be trained to click through.
  const permitted = await checkPermission(agentId, toolName, context.userId);
  if (!permitted) {
    throw new Error(`Agent "${agentId}" does not have permission to use tool "${toolName}"`);
  }

  // A delegated run (DelegateTool) holds only what its parent holds too: every
  // agent above it must also be granted the tool. And it cannot delegate again.
  for (const ceiling of context.ceilingAgents || []) {
    if (!(await checkPermission(ceiling, toolName, context.userId))) {
      throw new Error(`Tool "${toolName}" is not available to a task delegated by "${ceiling}"`);
    }
  }
  if (toolName === 'delegate' && (context.depth || 0) >= 1) {
    throw new Error('A delegated task cannot delegate further');
  }

  // Human-in-the-loop gate, by risk tier (toolPolicy.js). external, money and
  // host calls always ask; the user's own setting can make lower tiers ask too.
  const userPolicy = await toolPolicy.loadUserPolicy(context.userId, context);
  const { tier, decision } = toolPolicy.decide(meta, input, userPolicy);

  // Money: no more than the daily allowance however many are approved. Checked
  // before asking, so nobody is shown a card for a call that cannot run.
  if (tier === 'money') {
    const moneyTools = Object.keys(TOOL_IMPLEMENTATIONS).filter(n => (getToolMeta(n) || {}).risk === 'money');
    const left = await toolPolicy.moneyAllowanceLeft(context.userId, moneyTools.length ? moneyTools : [toolName]);
    if (left <= 0) {
      throw new Error(`Tool "${toolName}" moves money and today's limit of ${toolPolicy.MONEY_DAILY_LIMIT} such actions is used up. Tell the user; do not retry today.`);
    }
  }

  if (decision === 'ask' && !approvedTools.includes(toolName)) {
    throw new ApprovalRequiredError(toolName, input, tier);
  }

  // A money approval covers this one call; the next one asks again.
  if (tier === 'money') toolPolicy.consumeApproval(approvedTools, toolName);

  // Structured arguments (native tool calls) are checked against the tool's
  // inputSchema. A failure comes back as the tool's result, so the model can
  // correct the call on its next turn, and it is logged like any other call.
  if (validate && meta.inputSchema) {
    const problem = checkInput(meta.inputSchema, input);
    if (problem) {
      const callId = genId('tc');
      const error = `Invalid input for "${toolName}": ${problem}`;
      await logToolCall(callId, executionId, agentId, toolName, input, 'failed');
      await logToolResult(callId, null, error, false, 0);
      return { output: { error }, cached: false, durationMs: 0, callId };
    }
  }

  // MCP tools run through the same pipeline; only the last step differs.
  const impl = TOOL_IMPLEMENTATIONS[toolName] || (isMcpName(toolName)
    ? { execute: (toolInput) => mcpRegistry().call(toolName, toolInput, context.userId) }
    : null);
  if (!impl || typeof impl.execute !== 'function') {
    throw new Error(`Tool "${toolName}" is registered but has no execute() implementation`);
  }

  // 2. Cache check
  // cacheTTLSeconds: 0 means NEVER cache. The registry marks every per-user or
  // stateful tool that way (watchlist, gmail, portfolio, boards, mission...),
  // but the old `meta.cacheTTLSeconds || 300` turned 0 into five minutes. The
  // key carries no user id, so user B's `watchlist {"action":"list"}` was
  // answered with user A's watchlist, and a repeated "add" replayed the first
  // result without writing anything.
  //
  // The input is serialised explicitly: a parsed object interpolates as
  // "[object Object]", which made every object input to a tool share one key.
  const cacheable = meta.cacheTTLSeconds !== 0;
  const inputKey = typeof input === 'string' ? input : JSON.stringify(input);
  const cacheKey = `tool:${toolName}:${inputKey}`;
  const cached = cacheable ? await cacheGet(cacheKey) : null;
  if (cached) {
    // Log as cached hit
    const callId = genId('tc');
    await logToolCall(callId, executionId, agentId, toolName, input, 'completed');
    await logToolResult(callId, cached, null, true, 0);
    return { output: cached, cached: true, durationMs: 0, callId };
  }

  // 3. Rate limit
  // A user server's limit is its owner's alone: two users' "notion" servers
  // share a tool name, not a budget.
  const rateKey = meta.mcp && meta.mcp.owner ? `${toolName}:${meta.mcp.owner}` : toolName;
  const rateCheck = await checkRateLimit(rateKey, meta.rateLimitPerMinute);
  if (!rateCheck.allowed) {
    throw new Error(`Rate limit exceeded for tool "${toolName}". Try again in a few seconds.`);
  }

  // 4. Execute
  const callId = genId('tc');
  await logToolCall(callId, executionId, agentId, toolName, input, 'running');

  const startTime = Date.now();
  let output = null;
  let error = null;

  try {
    // Context (userId etc.) is a second arg — existing single-arg tools ignore it.
    output = await impl.execute(input, context);
  } catch (execErr) {
    error = execErr.message;
  }

  const durationMs = Date.now() - startTime;

  // 5. Update call status and log result
  await updateToolCallStatus(callId, error ? 'failed' : 'completed');
  await logToolResult(callId, output, error, false, durationMs);

  // 6. Cache successful results
  if (!error && output && cacheable) {
    await cacheSet(cacheKey, output, meta.cacheTTLSeconds || 300);
  }

  if (error) {
    return { output: { error }, cached: false, durationMs, callId };
  }

  return { output, cached: false, durationMs, callId };
}

/**
 * Log a tool call record to the tool_calls table.
 */
async function logToolCall(callId, executionId, agentId, toolName, input, status) {
  // Use 'system' as agent_id if none provided, to satisfy NOT NULL constraint
  const safeAgentId = agentId || 'system';
  
  try {
    await query(`
      INSERT INTO tool_calls (call_id, execution_id, agent_id, tool_name, arguments, status)
      VALUES ($1, $2, $3, $4, $5, $6)
    `, [callId, executionId, safeAgentId, toolName, JSON.stringify({ input }), status]);
  } catch (err) {
    console.warn(`⚠️ ToolManager: Failed to log tool_call: ${err.message}`);
  }
}

/**
 * Update the status of an existing tool call.
 */
async function updateToolCallStatus(callId, status) {
  try {
    await query('UPDATE tool_calls SET status = $1 WHERE call_id = $2', [status, callId]);
  } catch (err) {
    console.warn(`⚠️ ToolManager: Failed to update tool_call status: ${err.message}`);
  }
}

/**
 * Log a tool result record to the tool_results table.
 */
async function logToolResult(callId, output, error, cached, durationMs) {
  const resultId = genId('tr');
  try {
    await query(`
      INSERT INTO tool_results (result_id, call_id, output, error, cached, duration_ms)
      VALUES ($1, $2, $3, $4, $5, $6)
    `, [resultId, callId, output ? JSON.stringify(output) : null, error, cached ? 1 : 0, durationMs]);
  } catch (err) {
    console.warn(`⚠️ ToolManager: Failed to log tool_result: ${err.message}`);
  }
}

module.exports = {
  executeTool, checkPermission, checkRateLimit, ApprovalRequiredError,
  HOST_ACCESS_TOOLS, ADMIN_AGENT_ID
};
