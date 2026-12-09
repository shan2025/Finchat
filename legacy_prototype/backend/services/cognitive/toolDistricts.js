// services/cognitive/toolDistricts.js — the single source of truth mapping a
// tool to its knowledge "district" (the map region it lands in) and that
// district's tone ('a' analytical, 's' source, 'n' neutral). Shared by
// ExecutionTrace (map geometry / replay), BrainStream (live), and RouteStats
// (route-yield aggregation) so a scored leg, a replayed leg, and a live leg all
// resolve to exactly the same district.
//
// The Agent Map draws one landmark per district (LM in finchat_agentmap.html);
// a district with no landmark parks at a relative (DISTRICT_LM there). Keep the
// two files in step when a district is added.
const DISTRICTS = {
  markets: ['markets', 'Markets', 'a'],
  news: ['news', 'News & Sentiment', 's'],
  research: ['research', 'Research', 'a'],
  web: ['web', 'Web & Search', 's'],
  portfolio: ['portfolio', 'Portfolio', 's'],
  careers: ['careers', 'Careers', 's'],
  knowledge: ['knowledge', 'Knowledge', 'a'],
  ops: ['ops', 'Operations', 'n'],
  system: ['system', 'System', 'n']
};
const D = DISTRICTS;

const TOOL_DISTRICT = {
  stocks: D.markets, crypto: D.markets, forex: D.markets, commodities: D.markets,
  signal: D.markets, session: D.markets,
  news: D.news, reddit: D.news, quora: D.news,
  agent_reach: D.news, // social sentiment — opinion, like reddit
  paper: D.research, wikipedia: D.research,
  youtube: D.research, // talks, lectures, earnings calls
  search: D.web, fetch: D.web, crawl: D.web,
  // The user's own money: holdings, what they follow, and the risk desk over it.
  watchlist: D.portfolio, portfolio: D.portfolio, analytics: D.portfolio, alerts: D.portfolio,
  // The job hunt. These were filed under Portfolio, which parked Rasha in the
  // investment district. gmail is here because the tool reads JOB mail only (its
  // sender filter is fixed in code), and apply_draft drafts job applications.
  jobs: D.careers, resume: D.careers, applications: D.careers, apply_draft: D.careers, gmail: D.careers,
  neural_map: D.knowledge,
  notifications: D.ops, mission: D.ops, drive: D.ops, boards: D.ops,
  delegate: D.ops, // hands work to another agent — orchestration, not a domain
  use_skill: D.knowledge, // reads an authored procedure
  bash: D.system, file_read: D.system, file_write: D.system, file_edit: D.system,
  glob: D.system, diagnostics: D.system, system_status: D.system
};
const DEFAULT_DISTRICT = ['tools', 'Tools', 'n'];
// Generic tools every agent carries — they say nothing about where it lives.
// drive and boards are workspace utilities, not a specialism — Plato carrying
// them must not move him off the hub.
const GENERIC_TOOLS = new Set(['search', 'fetch', 'crawl', 'mission', 'drive', 'boards', 'delegate', 'use_skill']);

// An agent's home district. When the agent's primary task is known
// (agents/taskFit), home is that task's district: Atlas carries six market-data
// tools to PRICE a portfolio, but his work is the portfolio, so counting tools
// would park him in Markets. Otherwise home is where its own non-generic tools
// mostly land. Returns { home: [id, name, tone] | null, districts: [{ d, n }] by
// count desc }; home is null for an agent with only generic tools and no known
// task (Plato — he lives at the hub).
function homeDistrict(tools, agentId = null) {
  const tally = new Map();
  for (const t of Array.isArray(tools) ? tools : []) {
    if (GENERIC_TOOLS.has(t)) continue;
    const d = TOOL_DISTRICT[t] || DEFAULT_DISTRICT;
    const cur = tally.get(d[0]) || { d, n: 0 };
    cur.n++; tally.set(d[0], cur);
  }
  const districts = [...tally.values()].sort((a, b) => b.n - a.n);
  const fromTask = agentId ? require('../agents/taskFit').homeDistrictId(agentId) : null;
  const home = (fromTask && DISTRICTS[fromTask]) || (districts.length ? districts[0].d : null);
  return { home, districts };
}

module.exports = { TOOL_DISTRICT, DEFAULT_DISTRICT, GENERIC_TOOLS, DISTRICTS, homeDistrict };
