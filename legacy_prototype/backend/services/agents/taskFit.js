// services/agents/taskFit.js — what each agent is FOR, by task type.
//
// One table answers two questions that used to be answered separately, and
// badly:
//
//   1. Who should take this question? (AgentRegistry routing)
//      Routing used to be "count this agent's keywords that appear as a
//      substring of the goal". Substrings misfire — Nova's 'ai' matched inside
//      "explain", "email" and "again" — and a goal with no keyword hit fell to
//      Plato, which is a large part of why the router did most of the work
//      itself. Now the goal is classified first (cognitive/taskClassifier), and
//      the agent BUILT for that kind of question starts ahead; keywords only
//      refine within it.
//
//   2. Where does each agent live on the Agent Map? (toolDistricts.homeDistrict)
//      Home used to be "the district most of its tools land in", so Atlas — who
//      carries six market-data tools to price a portfolio — lived in Markets,
//      and Rasha lived in Portfolio because her jobs and résumé tools were filed
//      there. Home is now the district of the agent's primary task.
//
// Fit is 3 for the job the agent exists to do, 2 for a strong second, 1 for a
// competent fallback. Task types are cognitive/taskClassifier's. An agent that
// is not listed here (a new DB-only agent) simply has no fit and routes on its
// keywords alone. test/agent-capability-routing.test.js pins the outcomes.
const TASK_FIT = {
  aurelius: { markets: 3, news: 2, risk: 1, portfolio: 1, compliance: 1 },
  atlas: { portfolio: 3, risk: 3, markets: 1 },
  rasha: { careers: 3 },
  nova: { research: 3, news: 2, learning: 1 },
  feynman: { learning: 3, research: 1 },
  hopper: { system: 3 }
};

// Task type → the map district that is that work's home.
const TASK_HOME = {
  markets: 'markets', portfolio: 'portfolio', risk: 'portfolio', careers: 'careers',
  research: 'research', learning: 'research', news: 'news', system: 'system', compliance: 'ops'
};

function fitFor(agentId, taskType) {
  const f = TASK_FIT[agentId];
  return (f && f[taskType]) || 0;
}

/** The task an agent exists for (its highest fit), or null. */
function primaryTask(agentId) {
  const f = TASK_FIT[agentId];
  if (!f) return null;
  let best = null, bestFit = 0;
  for (const [t, v] of Object.entries(f)) if (v > bestFit) { best = t; bestFit = v; }
  return best;
}

/** The district an agent lives in, from its primary task, or null. */
function homeDistrictId(agentId) {
  const t = primaryTask(agentId);
  return t ? (TASK_HOME[t] || null) : null;
}

module.exports = { TASK_FIT, TASK_HOME, fitFor, primaryTask, homeDistrictId };
