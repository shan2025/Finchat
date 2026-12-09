// tools/DelegateTool.js — hand a sub-task to a specialist agent (Sprint AD, Phase 5).
//
// { agent, task } runs CognitiveCore.run as a CHILD execution and returns the
// child's final answer as this tool's result.
//
//   - Depth 1. A child holds no `delegate` and ToolManager refuses one at
//     depth ≥ 1, so delegation cannot recurse or bounce between agents.
//   - Same user. The child runs as the user who started the parent, never as
//     an agent identity.
//   - Intersection of permissions (P0-5). The child may use only tools both it
//     and its parent hold: its prompt lists only those, and ToolManager checks
//     the parent's grant as well as the child's on every call. An agent cannot
//     reach a tool it lacks by asking one that has it.
//   - Budget carved from the parent's remaining budget, and the child's tokens
//     are charged back to the parent, so delegating never buys extra budget.
//   - No parking. A child call that needs approval comes back as an error the
//     parent can report; the person approves the parent's own calls, not a
//     run they never saw.
const { ADMIN_AGENT_ID } = require('../services/cognitive/ToolRegistry');

const MAX_DEPTH = 1;
const SHARE = 0.5;               // of the parent's remaining tokens and tool calls
const MIN_TOKENS = 3000;         // below this a child cannot finish one honest turn
const MAX_CHILD_ITERATIONS = 6;
const NOT_DELEGABLE = new Set(['sentinel', 'memory']); // no tools, no domain to hand work to

function parseInput(input) {
  let v = input;
  if (typeof v === 'string') {
    try { v = JSON.parse(v); } catch { return {}; }
  }
  return v && typeof v === 'object' ? v : {};
}

/** The child's ceilings: a share of what the parent has left, never more. */
function carveBudget(parent, nowMs = Date.now()) {
  const left = (max, used) => Math.max(0, (Number(max) || 0) - (Number(used) || 0));
  const tokensLeft = left(parent.max_tokens, parent.tokens_used);
  const callsLeft = left(parent.max_tool_calls, parent.tool_calls_used);
  const itersLeft = left(parent.max_iterations, parent.iterations_used);
  const started = parent.created_at ? new Date(parent.created_at).getTime() : nowMs;
  const runtimeLeft = Math.max(0, (Number(parent.max_runtime_seconds) || 0) - (nowMs - started) / 1000);
  return {
    maxTokens: Math.floor(tokensLeft * SHARE),
    maxToolCalls: Math.max(1, Math.floor(callsLeft * SHARE)),
    maxIterations: Math.max(2, Math.min(MAX_CHILD_ITERATIONS, itersLeft)),
    maxRuntimeSeconds: Math.floor(runtimeLeft * 0.8)
  };
}

async function execute(input, context = {}) {
  const { agent, task } = parseInput(input);
  const target = typeof agent === 'string' ? agent.trim().toLowerCase() : '';
  if (!target || typeof task !== 'string' || !task.trim()) {
    return { error: 'delegate needs {"agent": "<specialist id>", "task": "<the complete sub-task>"}.' };
  }
  if ((context.depth || 0) >= MAX_DEPTH) {
    return { error: 'You are already working on a delegated task and cannot delegate further. Do it yourself or say what you could not do.' };
  }
  if (!context.executionId) return { error: 'delegate can only run inside an agent run.' };
  if (target === context.agentId || target === ADMIN_AGENT_ID || NOT_DELEGABLE.has(target)) {
    return { error: `"${target}" cannot take a delegated task. Pick a specialist such as nova, rasha, atlas, aurelius or feynman.` };
  }

  const { getAgentConfig } = require('../services/agents/AgentRegistry');
  const cfg = await getAgentConfig(target);
  if (!cfg) return { error: `There is no agent "${target}".` };

  const { getExecution, incrementUsage } = require('../services/cognitive/ExecutionManager');
  const parent = await getExecution(context.executionId);
  if (!parent) return { error: 'The parent run could not be read; not delegating.' };
  const budget = carveBudget(parent);
  if (budget.maxTokens < MIN_TOKENS || budget.maxRuntimeSeconds < 15) {
    return { error: 'Not enough budget left to delegate. Answer from what you have.' };
  }

  // Lazy: CognitiveCore → ToolManager → this module → CognitiveCore.
  const { run } = require('../services/cognitive/CognitiveCore');
  let child;
  try {
    child = await run({
      goal: task.trim(),
      userId: context.userId,
      conversationId: context.conversationId || null,
      agentName: target,
      workload: context.workload || 'chat',
      allowWeb: context.allowWeb !== false,
      budget,
      parent: {
        executionId: context.executionId,
        agentId: context.agentId,
        toolScope: context.toolScope || [],
        ceilingAgents: context.ceilingAgents || []
      }
    });
  } catch (err) {
    return { error: `${target} failed: ${err.message}` };
  }

  const row = child && child.execution;
  const childTokens = row ? Number(row.tokens_used) || 0 : 0;
  if (childTokens > 0) {
    await incrementUsage(context.executionId, { tokens: childTokens }).catch(() => {});
  }
  return {
    agent: target,
    childExecutionId: child && child.executionId,
    completionReason: row ? row.completion_reason : null,
    answer: (child && (child.cleanResponse || child.response)) || '',
    sources: (child && child.sources) || [],
    tokensUsed: childTokens
  };
}

module.exports = { execute, carveBudget, MAX_DEPTH };
