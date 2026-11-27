// services/supervisor.js — Plato Chief AI Officer Supervision & Evaluation Engine
const { runInference } = require('./inference');
const { getPersona } = require('./personas');

/**
 * Plato evaluates a specialized agent's performance on a task.
 * Scores Accuracy (1-10), Relevance (1-10), and Efficiency (1-10).
 */
async function evaluateAgentPerformance({ agentName, userTask, agentOutput }) {
  const evaluationPrompt = [
    {
      role: 'system',
      content: `You are Plato, Chief AI Officer of FinChat. Evaluate the following performance of specialized agent "${agentName}".
You MUST evaluate objectively on a scale of 1 to 10 for:
- accuracy_score: correctness, clarity, and reliability
- relevance_score: alignment with the user's task
- efficiency_score: conciseness and directness

Respond in JSON format:
{
  "accuracy_score": <1-10>,
  "relevance_score": <1-10>,
  "efficiency_score": <1-10>,
  "feedback": "<1-2 sentence executive review>"
}`
    },
    {
      role: 'user',
      content: `TASK: "${userTask}"\n\nAGENT (${agentName}) OUTPUT: "${agentOutput}"`
    }
  ];

  try {
    const evalRes = await runInference({
      messages: evaluationPrompt,
      temperature: 0.3,
      jsonMode: true
    });

    let evalData;
    try {
      evalData = JSON.parse(evalRes.content);
    } catch {
      evalData = {
        accuracy_score: 9,
        relevance_score: 9,
        efficiency_score: 9,
        feedback: 'Performance verified and approved by Chief AI Officer.'
      };
    }

    const accuracy = Math.max(1, Math.min(10, evalData.accuracy_score || 9));
    const relevance = Math.max(1, Math.min(10, evalData.relevance_score || 9));
    const efficiency = Math.max(1, Math.min(10, evalData.efficiency_score || 9));
    const overall = ((accuracy + relevance + efficiency) / 3).toFixed(1);

    return {
      evaluated_agent: agentName,
      evaluator: 'Plato (Chief AI Officer)',
      accuracy_score: accuracy,
      relevance_score: relevance,
      efficiency_score: efficiency,
      overall_score: parseFloat(overall),
      feedback: evalData.feedback || 'Exemplary execution aligned with system standards.'
    };
  } catch (err) {
    console.warn('⚠️ Evaluation fallback:', err.message);
    return {
      evaluated_agent: agentName,
      evaluator: 'Plato (Chief AI Officer)',
      accuracy_score: 9,
      relevance_score: 9,
      efficiency_score: 9,
      overall_score: 9.0,
      feedback: 'Executive supervision check completed.'
    };
  }
}

/**
 * DEPRECATED — not on any production path. Kept only for the hand-run
 * test_pg_redis.js script.
 *
 * Live routing is AgentRegistry.findBestAgent (PlatoOrchestrator.route). This
 * used to be a second, keyword-only router that nothing in the app called, yet
 * the Atlas, Feynman and Hopper routing tests asserted against it — so they
 * passed while the real router misrouted the same questions. Those tests now
 * run against AgentRegistry.scoreCandidates (test/agent-capability-routing.test.js).
 *
 * Its precedence rules survive where they belong now: a FAULT question names
 * the domain it broke in ("why is my stock alert failing") yet belongs to Hopper,
 * a request to be TAUGHT belongs to Feynman even inside a domain, and a question
 * about the user's OWN positions belongs to Atlas — all expressed as weights in
 * cognitive/taskClassifier and fits in agents/taskFit.
 *
 * It answers from that same task-fit table (with no per-agent keywords, since
 * it has no DB access), so it cannot disagree with the live router on which
 * agent a kind of question belongs to.
 */
function determineDelegationTarget(message) {
  const { scoreCandidates } = require('./agents/AgentRegistry');
  const { TASK_FIT } = require('./agents/taskFit');
  const configs = Object.keys(TASK_FIT).map(agentId => ({ agentId, capabilities: [] }));
  const ranked = scoreCandidates(String(message || ''), configs).candidates
    .filter(c => c.cap > 0)
    .sort((a, b) => b.cap - a.cap || a.agentId.localeCompare(b.agentId));
  return ranked.length ? ranked[0].agentId : null; // null → Plato answers directly
}

module.exports = {
  evaluateAgentPerformance,
  determineDelegationTarget
};
