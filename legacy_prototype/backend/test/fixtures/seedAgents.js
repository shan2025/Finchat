// test/fixtures/seedAgents.js — the agents as the migrations seed them, and the
// live router's decision for a goal, with no database.
//
// Capability lists are copied from migrations 009 (aurelius, rasha, nova,
// memory, sentinel), 044 (atlas), 049 (hopper) and 054 (feynman). If a migration
// changes an agent's capabilities, update it here too — these tests are only as
// honest as this copy.
//
// route(goal) runs the same three steps as AgentRegistry.findBestAgent with an
// empty history: answeringSpecialists → scoreCandidates → blendAgentScores, then
// the capability gate. It is NOT the deprecated supervisor.determineDelegationTarget,
// which nothing in production calls.
const { scoreCandidates, answeringSpecialists } = require('../../services/agents/AgentRegistry');
const { blendAgentScores } = require('../../services/AgentLeaderboard');

const SEED_CONFIGS = [
  { agentId: 'plato', type: 'orchestrator', capabilities: ['orchestration', 'meta_reasoning', 'delegation', 'general', 'fallback'] },
  { agentId: 'aurelius', type: 'specialist', capabilities: ['stock', 'stocks', 'invest', 'investment', 'portfolio', 'crypto', 'bitcoin', 'ethereum', 'defi', 'blockchain', 'startup', 'seed', 'venture', 'ipo', 'market', 'trading', 'finance', 'financial', 'ticker', 'price', 'tsla', 'aapl', 'googl', 'msft', 'amzn'] },
  { agentId: 'rasha', type: 'specialist', capabilities: ['resume', 'cv', 'job', 'jobs', 'career', 'hiring', 'interview', 'cover letter', 'application', 'apply', 'skills', 'salary', 'linkedin', 'recruiter', 'employment', 'work experience', 'portfolio review'] },
  { agentId: 'nova', type: 'specialist', capabilities: ['research', 'neuroscience', 'neural', 'brain', 'ai', 'artificial intelligence', 'machine learning', 'neurocomputation', 'neuromorphic', 'cognitive science', 'paper', 'papers', 'scientific', 'study', 'studies', 'fintech', 'protocol', 'cryptography', 'architecture'] },
  { agentId: 'sentinel', type: 'middleware', capabilities: ['governance', 'audit', 'compliance', 'fraud', 'security', 'ledger'] },
  { agentId: 'memory', type: 'specialist', capabilities: ['memory', 'recall', 'history', 'remember', 'context', 'summarize_past'] },
  { agentId: 'atlas', type: 'specialist', capabilities: ['my portfolio', 'my holdings', 'my positions', 'my assets', 'my investments', 'portfolio', 'holdings', 'allocation', 'rebalance', 'concentration', 'diversification', 'exposure', 'net worth', 'unrealized', 'cost basis', 'how am i doing', 'am i growing', 'drawdown', 'daily review', 'daily brief', 'portfolio review', 'position sizing', 'risk'] },
  { agentId: 'hopper', type: 'specialist', capabilities: ['bug', 'broken', 'failing', 'failed', 'error', 'crash', 'exception', 'why did it fail', 'why is it failing', 'not working', 'stopped working', 'debug', 'diagnose', 'diagnosis', 'root cause', 'traceback', 'stack trace', 'regression', 'flaky', 'timeout', 'timing out', 'slow', 'latency', 'budget exceeded', 'quota', 'rate limit', 'system health', 'is it working', 'what went wrong'] },
  { agentId: 'feynman', type: 'specialist', capabilities: ['feynman', 'explain', 'explain like', 'explain simply', 'eli5', 'teach', 'teach me', 'tutor', 'lesson', 'learn', 'simple terms', 'in simple terms', 'plain english', 'help me understand', 'understand how', 'intuition', 'break it down', 'break down', 'walk me through', 'debunk', 'hype', 'overhyped', 'is it real', 'concept', 'how it works'] }
];

/** The live router's pick for a goal with no history; null means Plato answers. */
function route(goal) {
  const specialists = answeringSpecialists(SEED_CONFIGS.filter(a => a.type !== 'middleware'));
  const { taskType, candidates } = scoreCandidates(goal, specialists);
  const ranked = blendAgentScores({ candidates, profilesByAgent: {}, taskType });
  const winner = ranked.filter(r => r.cap > 0)[0];
  return winner ? winner.agentId : null;
}

module.exports = { SEED_CONFIGS, route };
