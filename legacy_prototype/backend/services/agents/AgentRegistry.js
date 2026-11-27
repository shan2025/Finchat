// services/agents/AgentRegistry.js — Database-backed Agent Registry with Upstash Redis caching
const { query } = require('../../database');
const { cacheGet, cacheSet } = require('../redis');
const microCache = require('../microCache');

const REGISTRY_CACHE_KEY = 'agent_registry:all_configs';
const REGISTRY_CACHE_TTL = 300; // 5 minutes
// Shorter than the Redis TTL on purpose: this layer only absorbs the repeated
// calls within a burst, and still defers to Redis/Postgres for freshness.
const REGISTRY_MEMORY_TTL_MS = 30_000;

/**
 * Fetch all agent configurations from PostgreSQL joined with agents table.
 *
 * Three layers: process memory, then Redis, then Postgres. The memory layer
 * exists because callers ask for one agent at a time — getAgentConfig() calls
 * straight through to here — so a six-agent group chat was making six Redis
 * round trips to read one object that had not changed between them.
 */
async function getAllAgentConfigs() {
  return microCache.cached('agent_registry', REGISTRY_MEMORY_TTL_MS, _loadAllAgentConfigs);
}

async function _loadAllAgentConfigs() {
  const cached = await cacheGet(REGISTRY_CACHE_KEY);
  if (cached && Array.isArray(cached) && cached.length > 0) {
    return cached;
  }

  const res = await query(`
    SELECT 
      a.agent_id,
      a.name,
      a.type,
      ac.system_prompt,
      ac.color,
      ac.capabilities,
      ac.tools,
      ac.is_direct_addressable,
      ac.memory_namespace,
      ac.runtime_settings
    FROM agents a
    JOIN agent_configs ac ON a.agent_id = ac.agent_id
    ORDER BY a.agent_id
  `);

  const configs = res.rows.map(row => ({
    agentId: row.agent_id,
    name: row.name,
    type: row.type,
    systemPrompt: row.system_prompt,
    color: row.color || '#888888',
    capabilities: typeof row.capabilities === 'string' ? JSON.parse(row.capabilities) : (row.capabilities || []),
    tools: typeof row.tools === 'string' ? JSON.parse(row.tools) : (row.tools || []),
    isDirectAddressable: Boolean(row.is_direct_addressable),
    memoryNamespace: row.memory_namespace || `${row.agent_id}::default`,
    runtimeSettings: typeof row.runtime_settings === 'string' ? JSON.parse(row.runtime_settings) : (row.runtime_settings || {})
  }));

  await cacheSet(REGISTRY_CACHE_KEY, configs, REGISTRY_CACHE_TTL);
  return configs;
}

/**
 * Get a specific agent's config by agentId.
 * @param {string} agentId
 */
async function getAgentConfig(agentId) {
  const configs = await getAllAgentConfigs();
  return configs.find(c => c.agentId === agentId) || null;
}

/**
 * List active agents filtered by options.
 * @param {object} options
 * @param {boolean} [options.includeMiddleware=false] - Whether to include middleware agents like Sentinel
 * @param {boolean} [options.directOnly=false] - Whether to only return direct-addressable agents
 */
async function listActiveAgents({ includeMiddleware = false, directOnly = false } = {}) {
  const configs = await getAllAgentConfigs();
  return configs.filter(c => {
    if (!includeMiddleware && c.type === 'middleware') return false;
    if (directOnly && !c.isDirectAddressable) return false;
    return true;
  });
}

/**
 * Force clear the Redis cache and reload from PostgreSQL.
 */
async function refreshRegistry() {
  // NOTE: cacheGet/cacheSet store under the `cache:` prefix, so the invalidation
  // MUST delete the prefixed key (cacheDel handles that). Deleting the raw key
  // silently no-ops and leaves the registry stale for the full TTL.
  const { cacheDel } = require('../redis');
  await cacheDel(REGISTRY_CACHE_KEY);
  // The process-memory layer in front of Redis has to go too, or a forced
  // refresh keeps serving the old configs for up to REGISTRY_MEMORY_TTL_MS —
  // exactly the silent staleness the note above warns about, one layer up.
  microCache.invalidate('agent_registry');
  return await getAllAgentConfigs();
}

// ── Capability: who is BUILT for this question ───────────────────────────────
//
// Capability used to be "count this agent's keywords that appear as a SUBSTRING
// of the goal". That misfired constantly — Nova's 'ai' is inside "explain",
// "email" and "again"; Atlas's 'risk' inside "asterisk" — and a goal with no hit
// at all fell to Plato, which is a large part of why the router ended up doing
// most of the work itself.
//
// Now capability has two parts, and the routing panel shows both:
//   fit      — how well the agent is built for the goal's TASK TYPE
//              (cognitive/taskClassifier → agents/taskFit: 3 own job, 2 strong
//              second, 1 fallback). This is what puts the right agent ahead.
//   keywords — the agent's configured capability phrases found in the goal as
//              WHOLE words (a trailing s/es allowed: "startups" matches
//              "startup"), at most KEYWORD_CAP of them, so a long keyword list
//              refines within a task instead of overpowering it.
// cap = fit + keywords. An agent with neither is not a candidate (→ Plato).
const KEYWORD_CAP = 3;
// Task fit only counts when the classifier is reasonably sure: one weak word
// ("what is", "latest") is not enough to claim a task. Otherwise "what is the
// capital of France" became a lesson for Feynman instead of a quick answer from
// Plato. 2 = one strong domain word, or two weak ones.
const MIN_TASK_SCORE = 2;
const { scoreTasks } = require('../cognitive/taskClassifier');
const { fitFor } = require('./taskFit');

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const keywordRe = new Map();
function keywordMatches(capabilities, goal) {
  if (!Array.isArray(capabilities)) return [];
  const g = String(goal || '').toLowerCase();
  const hits = [], seen = new Set();
  for (const raw of capabilities) {
    const term = String(raw || '').toLowerCase().trim();
    // 'job' and 'jobs' are one keyword: both would match "jobs" and count twice.
    const key = term.replace(/(es|s)$/, '');
    if (!term || seen.has(key)) continue;
    let re = keywordRe.get(term);
    if (!re) {
      re = new RegExp(`(^|[^a-z0-9])${escapeRe(term)}(?:s|es)?(?=$|[^a-z0-9])`, 'i');
      keywordRe.set(term, re);
    }
    if (re.test(g)) { hits.push(term); seen.add(key); }
  }
  return hits;
}

/**
 * Capability of each candidate for a goal. PURE — no DB; unit-tested.
 * @param {string} goal
 * @param {Array<{agentId:string, capabilities?:string[]}>} configs
 * @returns {{ taskType: string, candidates: Array<{agentId, cap, parts:{fit, keywords:string[]}}> }}
 */
function scoreCandidates(goal, configs) {
  const { task: taskType, scores } = scoreTasks(goal);
  const confident = (scores[taskType] || 0) >= MIN_TASK_SCORE;
  const candidates = (configs || []).map(a => {
    const fit = confident ? fitFor(a.agentId, taskType) : 0;
    const keywords = keywordMatches(a.capabilities, goal).slice(0, KEYWORD_CAP);
    return { agentId: a.agentId, cap: fit + keywords.length, parts: { fit, keywords } };
  });
  return { taskType, candidates };
}

/** Back-compat: the capability number alone for one agent. */
function scoreCapabilities(agentConfig, goal) {
  return scoreCandidates(goal, [agentConfig]).candidates[0].cap;
}

// Only agents with a persona can answer a chat — the Memory and Sentinel rows
// in agent_configs have keywords ('history', 'context', 'audit') but no voice,
// and a goal mentioning "history" used to be able to land on the Memory agent
// and come back in Plato's voice.
function answeringSpecialists(configs) {
  const { personas } = require('../personas');
  return configs.filter(a => a.type !== 'orchestrator' && a.agentId !== 'plato' && personas[a.agentId]);
}

// The competitive racers: domain specialists only (see findTopAgents).
const RACER_IDS = new Set(['nova', 'aurelius', 'rasha']);

/**
 * Rank candidate agents for a goal by blending capability (70%) with
 * task-conditioned historical performance (30%). History only counts once an
 * agent has ≥ 5 completed runs of that task type; below that it routes on
 * capability alone, preserving prior behavior. Returns the ranked breakdown.
 * @param {string} goal
 * @param {Array} candidateConfigs - agent configs to consider
 * @param {object} [opts] - { userId } scopes history to one user; default global
 */
async function rankForGoal(goal, candidateConfigs, opts = {}) {
  // Deferred require avoids any load-order coupling — AgentRegistry is imported
  // very early, and the leaderboard pulls in the DB + trace helpers lazily.
  const { getProfilesCached, blendAgentScores } = require('../AgentLeaderboard');
  const { taskType, candidates } = scoreCandidates(goal, candidateConfigs);
  const profilesByAgent = {};
  try {
    const prof = await getProfilesCached(opts);
    (prof.agents || []).forEach(a => { profilesByAgent[a.agent] = a; });
  } catch (e) {
    // History unavailable → capability-only routing (prior behavior).
  }
  const ranked = blendAgentScores({ candidates, profilesByAgent, taskType });
  return { taskType, ranked, weights: { capability: 0.7, history: 0.3 }, minRuns: 5 };
}

/**
 * Find the best matching specialist agent for a goal, history-aware.
 * Excludes orchestrators (Plato) and middleware (Sentinel). Capability remains a
 * gate: with no capability match at all it returns null (→ Plato), exactly as
 * before — history re-ranks capability-matched agents, it never invents a match.
 * @param {string} goal
 * @param {object} [opts] - { userId }
 * @returns {Promise<{agentConfig, score, finalScore, taskType, breakdown}|null>}
 */
async function findBestAgent(goal, opts = {}) {
  const specialists = answeringSpecialists(await listActiveAgents({ includeMiddleware: false }));
  const { taskType, ranked, weights, minRuns } = await rankForGoal(goal, specialists, opts);
  const matched = ranked.filter(r => r.cap > 0);
  if (matched.length === 0) return null;
  const winner = matched[0]; // ranked is sorted best-first
  const agentConfig = specialists.find(a => a.agentId === winner.agentId);
  return {
    agentConfig, score: winner.cap, finalScore: winner.finalScore, taskType,
    breakdown: { taskType, weights, minRuns, chosen: winner.agentId, candidates: ranked }
  };
}

/**
 * Pick the top N specialists for a goal — Plato's field for a multi-agent race.
 * Scores every specialist (excluding orchestrators/middleware) and returns the
 * best-matching agent ids. When nothing matches on capabilities, falls back to
 * the top N specialists so a race still has a field.
 * @param {string} goal
 * @param {number} [n=3] - clamped to [2,3]
 * @returns {Promise<string[]>} agent ids
 */
/**
 * Pick the top N racers for a goal — Plato's field for a multi-agent race —
 * history-aware. Restricted to real specialists (never infrastructure agents
 * like MemoryAgent). A race always has a field: all racers are ranked by the
 * blended score and the top N taken. Returns the field plus the breakdown.
 * @param {string} goal
 * @param {number} [n=3] - clamped to [2,3]
 * @param {object} [opts] - { userId }
 * @returns {Promise<{agents:string[], taskType:string, breakdown:object}>}
 */
async function findTopAgents(goal, n = 3, opts = {}) {
  const count = Math.max(2, Math.min(3, n));
  const racers = (await listActiveAgents({ includeMiddleware: false }))
    .filter(a => a.type !== 'orchestrator' && RACER_IDS.has(a.agentId));
  const { taskType, ranked, weights, minRuns } = await rankForGoal(goal, racers, opts);
  // Capability is the gate here too, as in findBestAgent: an agent with no
  // match for the question is not a contender, just a cheap lane that "wins"
  // by doing little. The field can therefore be 1 lane, or empty.
  const chosen = ranked.filter(r => r.cap > 0).slice(0, count);
  return {
    agents: chosen.map(r => r.agentId),
    taskType,
    breakdown: { taskType, weights, minRuns, candidates: ranked }
  };
}

module.exports = {
  getAllAgentConfigs,
  getAgentConfig,
  listActiveAgents,
  refreshRegistry,
  scoreCapabilities,
  scoreCandidates,
  keywordMatches,
  answeringSpecialists,
  findBestAgent,
  findTopAgents,
  rankForGoal,
  RACER_IDS,
  REGISTRY_CACHE_KEY
};
