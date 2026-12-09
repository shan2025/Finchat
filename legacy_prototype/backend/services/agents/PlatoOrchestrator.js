// services/agents/PlatoOrchestrator.js — Dynamic routing with Sentinel Execution Middleware
const { BaseAgent } = require('./BaseAgent');
const { findBestAgent: registryFindBest, getAgentConfig } = require('./AgentRegistry');
const { SentinelAgent } = require('./SentinelAgent');
const { eventBus } = require('../cognitive/EventBus');

/**
 * Get an instantiated BaseAgent (Thick Agent) for a specific agentId.
 * @param {string} agentId
 * @returns {Promise<BaseAgent|null>}
 */
async function getAgentInstance(agentId) {
  return await BaseAgent.fromRegistry(agentId);
}

/**
 * Route a goal to the best agent and execute it through their scoped Cognitive Core.
 * Wrapped in SentinelAgent execution middleware for pre-check (fraud/budget). The post-log (audit/blockchain)
 * is the `sentinel-audit` hook inside CognitiveCore.
 * Supports Path 1 (Plato routing based on capabilities) and Path 2 (Direct addressing).
 *
 * @param {object} options
 * @param {string} options.goal - The user's goal
 * @param {string} [options.userId] - User ID
 * @param {string} [options.conversationId] - Conversation ID
 * @param {Array} [options.conversationHistory] - Prior messages
 * @param {string} [options.targetAgentId] - Optional direct target agentId (if pre-routed)
 * @returns {Promise<{ executionId, response, execution, logs, delegatedTo, auditTraceHash }>}
 */
async function route({ goal, userId = 'system', conversationId = null, conversationHistory = [], targetAgentId = null, stickyAgentId = null, allowWeb = true, studyMode = false, budget = {}, approvedTools = [], workload = 'chat' }) {
  // 1. Sentinel Middleware Pre-Check (Governance, Fraud & Budget enforcement)
  const preCheckResult = await SentinelAgent.preCheck(goal, { userId });
  if (!preCheckResult.allowed) {
    return {
      executionId: `blocked_${Date.now()}`,
      response: `${preCheckResult.reason}\n${preCheckResult.fraudDetected ? '[FRAUD_DETECTED]' : ''}`.trim(),
      cleanResponse: preCheckResult.reason,
      fraudDetected: Boolean(preCheckResult.fraudDetected),
      delegatedAgent: 'sentinel',
      isDirect: false,
      auditTraceHash: 'BLOCKED_BY_SENTINEL'
    };
  }

  let selectedAgent = null;
  let delegationScore = 0;
  let isDirect = false;
  let routingBreakdown = null; // capability-vs-history blend that chose the agent

  // If a targetAgentId is explicitly passed (Dual-Entry direct addressing), bypass Plato's matching
  if (targetAgentId) {
    selectedAgent = await getAgentInstance(targetAgentId);
    if (selectedAgent) {
      isDirect = true;
    }
  }

  // Otherwise, run capability scoring against the active specialists in AgentRegistry
  if (!selectedAgent) {
    const match = await registryFindBest(goal, { userId });
    if (match) {
      selectedAgent = new BaseAgent(match.agentConfig);
      delegationScore = match.score;
      routingBreakdown = match.breakdown || null;
    }
  }

  // No specialist matched this message on its own, but one is already handling
  // the conversation: a follow-up stays with them rather than going to Plato,
  // who has none of the thread's tool results.
  if (!selectedAgent && stickyAgentId) {
    selectedAgent = await getAgentInstance(stickyAgentId);
  }

  // Fallback to Plato if no specialist matched
  if (!selectedAgent) {
    selectedAgent = await getAgentInstance('plato');
    if (!selectedAgent) {
      // Fallback in case Plato config missing in DB
      selectedAgent = new BaseAgent({
        agentId: 'plato',
        name: 'Plato',
        type: 'orchestrator',
        systemPrompt: 'You are Plato, the Chief AI Officer of FinChat.',
        capabilities: []
      });
    }
  }

  // Emit delegation event if Plato routed to a specialist
  if (!isDirect && selectedAgent.agentId !== 'plato') {
    eventBus.emit('execution:delegated', {
      fromAgent: 'plato',
      toAgent: selectedAgent.agentId,
      goal,
      matchScore: delegationScore,
      timestamp: new Date().toISOString()
    });
  }

  // Execute the cognitive loop for the selected Thick Agent
  const rawResult = await selectedAgent.execute({
    goal,
    userId,
    conversationId,
    conversationHistory,
    allowWeb,
    studyMode,
    budget,
    approvedTools,
    workload,
    routing: routingBreakdown
  });

  const enrichedResult = {
    ...rawResult,
    delegatedTo: selectedAgent.agentId,
    delegationScore,
    isDirect
  };

  // 2. Sentinel's post-log (trace hash, audit_logs row) now runs inside the
  // loop as the built-in `sentinel-audit` onComplete hook (services/cognitive/
  // hooks.js), so every run is audited, not only routed ones. Its hash arrives
  // on rawResult.auditTraceHash.
  return enrichedResult;
}

module.exports = {
  route,
  getAgentInstance
};
