// services/cognitive/ExecutionTrace.js — read-only assembler that reshapes one
// real execution into the Agent Map's ExecutionTrace shape.
//
// This is the "instrument the existing pipeline" seam: it adds NO tables and
// NO writes. Every field is read back from rows the cognitive loop already
// persists — executions, execution_logs, tool_calls/tool_results, reflections,
// and (best-effort) the entity graph provenance on entity_edges. The map's
// districts/buildings are derived from the tools the run actually used (always
// present) and enriched with knowledge entities when the graph has them.
//
// The Agent Map UI does the geometry (isometric layout); this only supplies
// the ordered route, the fuel/verification/fog facts, and the controller log.
// Required at call time: BrainStream loads this file on the run path.
const query = (sql, params) => require('../../database').query(sql, params);
const microCache = require('../microCache');

// Which knowledge "district" each tool belongs to, and its tone
// ('a' = analytical/orange, 's' = source/green, 'n' = neutral). Shared taxonomy
// so replay, live stream, and route-yield all resolve legs the same way.
const { TOOL_DISTRICT, DEFAULT_DISTRICT, homeDistrict } = require('./toolDistricts');

// Identity + colour for every persona, matching the Agent Map demo palette and
// the avatar files in the frontend.
// The real FinChat roster: Plato supervises; Nova / Aurelius / Rasha / Atlas /
// Feynman / Hopper are the specialists. (There is no "Cato" — that was a
// design-mock placeholder.)
// Identity comes from personas.js — the same definitions that build the live
// system prompts — so an agent's name and role can never drift from what it is
// actually told to be. (They had: Nova was labelled "Finance" and Aurelius
// "Research", the exact reverse of both their prompts and their tool grants.)
// Only the map's own presentation lives here: a plate colour and the PNG the
// canvas draws, neither of which personas carries — its `avatar` is inline SVG
// for the chat UI.
const { personas } = require('../personas');
const AGENT_SKIN = {
  plato: { color: '#9a5c8a', avatar: 'plato_avatar.png' },
  nova: { color: '#e08a44', avatar: 'nova_avatar.png' },
  aurelius: { color: '#93a56e', avatar: 'aurelius_avatar.png' },
  rasha: { color: '#c76b6b', avatar: 'rasha_avatar.png' },
  atlas: { color: '#2f6f5e', avatar: 'atlas_avatar.png' },
  feynman: { color: '#c9a24a', avatar: 'feynman_avatar.png' },
  hopper: { color: '#6f7fa8', avatar: 'hopper_avatar.png' }
};
// Every persona needs a skin, or the agent shows up on the map as an anonymous
// plate — which is how Atlas stayed avatar-less long after atlas_avatar.png
// landed in the frontend, and how Feynman and Hopper never appeared at all.
// A missing skin is a bug, but not one worth refusing to boot over: warn here,
// and let execution-trace-skins.test.js fail the build.
for (const id of Object.keys(personas)) {
  if (!AGENT_SKIN[id]) console.warn(`ExecutionTrace: persona "${id}" has no AGENT_SKIN entry — it will render without an avatar`);
}
const AGENT_META = Object.keys(AGENT_SKIN).reduce((acc, id) => {
  const p = personas[id] || {};
  acc[id] = {
    name: p.name || id,
    role: p.shortRole || p.roleTitle || 'Agent',
    color: AGENT_SKIN[id].color,
    avatar: AGENT_SKIN[id].avatar
  };
  return acc;
}, {});
const DOC_TYPES = new Set(['document', 'report', 'filing', 'paper', 'source']);
const UNVERIFIED_TOOLS = new Set(['reddit', 'quora']);

const cap = (s) => String(s || '').replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()).trim();
const toolLabel = (t) => cap(t);
const agentMeta = (id) => AGENT_META[id] || { name: cap(id) || 'Agent', role: 'Agent', color: '#c67139', avatar: '' };
const round1 = (n) => Math.round(Number(n || 0) * 10) / 10;
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
function asText(v, max = 160) {
  if (v == null) return '';
  const s = typeof v === 'string' ? v : (() => { try { return JSON.stringify(v); } catch { return String(v); } })();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}
function reasonTitle(reason) {
  return reason === 'natural' ? 'Answer produced'
    : reason === 'budget_exceeded' ? 'Stopped — budget exhausted'
    : reason === 'error' ? 'Stopped — error'
    : reason === 'rejected_by_user' ? 'Rejected by user'
    : reason === 'resumed' ? 'Resumed' : 'Completed';
}

// Minimal citation extraction over accumulated tool outputs — the same idea as
// CognitiveCore.extractSources, kept local so this stays a pure reader.
function extractSources(toolRows) {
  const out = [], seen = new Set();
  const push = (tool, title, url, verified) => {
    if (!url || typeof url !== 'string' || !/^https?:\/\//.test(url) || seen.has(url)) return;
    seen.add(url);
    out.push({ tool, title: String(title || url).slice(0, 160), url, verified });
  };
  for (const row of toolRows) {
    const r = row && row.output;
    if (!r || typeof r !== 'object' || r.error) continue;
    const verified = !UNVERIFIED_TOOLS.has(row.tool_name) && r.verified !== false;
    if (r.url && (r.title || r.text)) push(row.tool_name, r.title, r.url, verified);
    if (r.topArticle && r.topArticle.url) push(row.tool_name, r.topArticle.title, r.topArticle.url, verified);
    for (const list of [r.results, r.papers, r.pages].filter(Array.isArray)) {
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        push(row.tool_name, item.title || item.question || item.name || item.snippet,
          item.url || item.pdfUrl || item.link, verified);
      }
    }
  }
  return out.slice(0, 10);
}

/**
 * Assemble one execution into a Agent Map trace. Returns null if the row does
 * not exist, or { forbidden: true } if it belongs to another user.
 *
 * @param {object} opts
 * @param {string} opts.executionId
 * @param {string|null} [opts.userId] - when set, the row must belong to them
 */
async function buildExecutionTrace({ executionId, userId = null }) {
  const execRes = await query('SELECT * FROM executions WHERE execution_id = $1', [executionId]);
  if (execRes.rows.length === 0) return null;
  const e = execRes.rows[0];
  if (userId && e.user_id && e.user_id !== userId) return { forbidden: true };

  const logsRes = await query(
    'SELECT phase, step_number, content, started_at FROM execution_logs WHERE execution_id = $1 ORDER BY step_number ASC, log_id ASC',
    [executionId]
  );
  let logs = logsRes.rows;

  // A delegated child's tool calls belong on the parent's route: they are
  // where the run went. Each child's using_tool entries are placed just before
  // the parent's matching `delegate` entry (logged when the child returned).
  try {
    const kids = (await query(
      'SELECT execution_id, assigned_agent FROM executions WHERE parent_execution_id = $1 ORDER BY created_at ASC',
      [executionId]
    )).rows;
    if (kids.length) {
      const kidLogs = [];
      for (const k of kids) {
        const r = await query(
          "SELECT phase, step_number, content, started_at FROM execution_logs WHERE execution_id = $1 AND phase = 'using_tool' ORDER BY step_number ASC, log_id ASC",
          [k.execution_id]
        );
        kidLogs.push(r.rows.map(row => ({ ...row, child: { executionId: k.execution_id, agent: k.assigned_agent } })));
      }
      const merged = [];
      let next = 0;
      for (const lg of logs) {
        if (lg.phase === 'using_tool' && lg.content && lg.content.tool === 'delegate' && next < kidLogs.length) merged.push(...kidLogs[next++]);
        merged.push(lg);
      }
      while (next < kidLogs.length) merged.push(...kidLogs[next++]);
      logs = merged;
    }
  } catch (_) { /* children are optional context */ }

  let toolRows = [];
  try {
    const tRes = await query(`
      SELECT tc.tool_name, tc.status, tc.created_at, tr.output, tr.error, tr.duration_ms, tr.cached
      FROM tool_calls tc LEFT JOIN tool_results tr ON tr.call_id = tc.call_id
      WHERE tc.execution_id = $1 ORDER BY tc.created_at ASC
    `, [executionId]);
    toolRows = tRes.rows;
  } catch (_) { /* best-effort */ }

  let reflection = null;
  try {
    const rRes = await query('SELECT summary, learnings FROM reflections WHERE execution_id = $1 ORDER BY created_at DESC LIMIT 1', [executionId]);
    reflection = rRes.rows[0] || null;
  } catch (_) { /* table may lag */ }

  let entities = [];
  try {
    const enRes = await query(`
      SELECT DISTINCT e.entity_id, e.canonical_name, e.entity_type
      FROM entity_edges ee
      JOIN entities e ON (e.entity_id = ee.from_entity_id OR e.entity_id = ee.to_entity_id)
      WHERE ee.context_execution_id = $1 LIMIT 24
    `, [executionId]);
    entities = enRes.rows;
  } catch (_) { /* graph enrichment optional */ }

  const t0 = new Date(e.created_at).getTime();
  const relMs = (ts) => (ts ? Math.max(0, new Date(ts).getTime() - t0) : 0);
  const endMs = Math.max(relMs(e.updated_at), 0);
  const meta = agentMeta(e.assigned_agent);

  // ── Map: districts + buildings ──────────────────────────────────────────
  const districts = new Map();
  const buildings = [];
  const buildingByTool = new Map();
  const ensureDistrict = (d) => { if (!districts.has(d[0])) districts.set(d[0], { id: d[0], name: d[1], tone: d[2] }); return d[0]; };
  const toolBuilding = (tool) => {
    if (buildingByTool.has(tool)) return buildingByTool.get(tool);
    const d = TOOL_DISTRICT[tool] || DEFAULT_DISTRICT;
    ensureDistrict(d);
    const id = 'tool:' + tool;
    buildings.push({ id, label: toolLabel(tool), district: d[0], kind: 'tool', uses: 0, storeys: 3 });
    buildingByTool.set(tool, id);
    return id;
  };
  for (const en of entities) {
    const dt = (en.entity_type || 'concept').toLowerCase();
    const dId = 'kd:' + dt;
    ensureDistrict([dId, cap(dt), 'a']);
    buildings.push({
      id: 'ent:' + en.entity_id, label: en.canonical_name, district: dId,
      kind: DOC_TYPES.has(dt) ? 'doc' : 'concept', uses: 1, storeys: 2
    });
  }

  // ── Route: ordered waypoints + controller log ───────────────────────────
  const waypoints = [{ buildingId: null, reason: 'Task received at the Question Hub', atMs: 0, offRoad: false, phase: 'hub' }];
  const events = [{ atMs: 0, title: 'Task issued', body: `Routed to ${meta.name}. Budget ${e.max_tokens} tokens.`, kind: 'plato' }];
  let toolCursor = 0;

  // Why an agent goes somewhere lives in two places, neither of which is the
  // tool input: a plan step's `description` (plan-based runs, the common shape)
  // and the `thought` on the preceding reasoning turn (iterative runs). Index the
  // plan up front and carry the last thought forward so every stop can state a
  // reason. The input is kept separately as what it actually asked for.
  const planSteps = [];
  for (const lg of logs) {
    const steps = lg.phase === 'planning' && lg.content && lg.content.plan && Array.isArray(lg.content.plan.steps)
      ? lg.content.plan.steps : null;
    if (steps) for (const s of steps) planSteps.push(s);
  }
  const planUsed = new Set();
  const planReason = (tool) => {
    // Prefer the first unconsumed step for this tool; fall back to positional
    // order so a plan whose tool names drift still lines up with the run.
    let i = planSteps.findIndex((s, idx) => !planUsed.has(idx) && s && s.tool === tool);
    if (i < 0) i = planSteps.findIndex((s, idx) => !planUsed.has(idx) && s && s.action === 'tool');
    if (i < 0) return null;
    planUsed.add(i);
    return asText(planSteps[i].description) || null;
  };
  let lastThought = null;

  for (const lg of logs) {
    const c = lg.content || {};
    const at = relMs(lg.started_at);
    if (lg.phase === 'using_tool' && lg.child) {
      const tool = c.tool || 'tool';
      const who = agentMeta(lg.child.agent).name;
      const bId = toolBuilding(tool);
      const b = buildings.find((x) => x.id === bId); if (b) b.uses++;
      const errored = !!c.error;
      const why = `${who} (delegated): ${errored ? `"${tool}" failed: ${asText(c.error)}` : `used ${toolLabel(tool)}`}`;
      waypoints.push({ buildingId: bId, reason: why, detail: asText(c.input) || null, tool, atMs: at, offRoad: errored, phase: 'tool', delegate: lg.child.agent });
      events.push({ atMs: at, title: `${who} used ${toolLabel(tool)}`, body: errored ? 'Failed: ' + asText(c.error) : `Delegated by ${meta.name}`, kind: errored ? 'fog' : (lg.child.agent || 'plato') });
    } else if (lg.phase === 'using_tool') {
      const tool = c.tool || (toolRows[toolCursor] && toolRows[toolCursor].tool_name) || 'tool';
      const bId = toolBuilding(tool);
      const b = buildings.find((x) => x.id === bId); if (b) b.uses++;
      const errored = !!c.error;
      const why = planReason(tool) || lastThought || `Used ${toolLabel(tool)}`;
      waypoints.push({
        buildingId: bId,
        reason: errored ? `Tool "${tool}" failed: ${asText(c.error)}` : why,
        detail: asText(c.input) || null,
        tool,
        atMs: at, offRoad: errored, phase: 'tool'
      });
      events.push({
        atMs: at, title: `${meta.name} used ${toolLabel(tool)}`,
        body: errored ? 'Failed: ' + asText(c.error) : why, kind: errored ? 'fog' : (e.assigned_agent || 'plato')
      });
      toolCursor++;
    } else if (lg.phase === 'planning') {
      const steps = c.plan && Array.isArray(c.plan.steps) ? c.plan.steps.length : 0;
      events.push({
        atMs: at, title: `Planned ${steps} step${steps === 1 ? '' : 's'}`,
        body: steps ? c.plan.steps.map((s, i) => `${i + 1}. ${asText(s.description) || s.tool || ''}`).join(' · ') : '',
        kind: 'plato'
      });
    } else if (lg.phase === 'thinking') {
      const last = waypoints.length ? waypoints[waypoints.length - 1].buildingId : null;
      lastThought = asText(c.thought) || lastThought;
      // Every token a run spends is spent on a reasoning turn, so the turn's
      // cost is charged to where the agent was standing when it thought: the
      // hub before its first tool, the last stop after one. A 'respond' turn is
      // the answer being written. Runs logged before per-turn costs existed
      // carry tokens: null, and the map falls back to the total.
      waypoints.push({
        buildingId: last, reason: asText(c.thought) || 'Reasoning', atMs: at, offRoad: false, phase: 'think',
        action: c.action || null, tokens: c.tokens == null ? null : Number(c.tokens) || 0
      });
    } else if (lg.phase === 'waiting') {
      events.push({ atMs: at, title: 'Waiting for approval', body: asText(c.message || c.reason), kind: 'plato' });
    }
  }

  const okReason = e.completion_reason || (e.current_state === 'completed' ? 'natural' : e.current_state);
  const isDone = ['completed', 'failed', 'cancelled'].includes(e.current_state);

  // Sources + verification.
  const sources = extractSources(toolRows);
  const unverified = sources.filter((s) => !s.verified).length;
  const erroredTools = toolRows.filter((t) => t.error);

  // Terminal waypoint at the answer.
  if (isDone) {
    const last = waypoints.length ? waypoints[waypoints.length - 1].buildingId : null;
    waypoints.push({
      buildingId: last, reason: reflection?.summary || asText(e.result, 140) || reasonTitle(okReason),
      atMs: endMs, offRoad: false, phase: 'answer'
    });
    events.push({
      atMs: endMs, title: reasonTitle(okReason), body: asText(e.result, 200),
      kind: okReason === 'natural' ? 'done' : 'fog'
    });
  }
  if (reflection && reflection.summary) {
    events.push({ atMs: endMs, title: 'Verified by reflection', body: asText(reflection.summary, 180), kind: 'clear' });
  }

  // ── Fog: what the run couldn't ground ────────────────────────────────────
  const fog = [];
  for (const t of erroredTools) {
    fog.push({ name: `${toolLabel(t.tool_name)} returned no ground`, state: 'unknown', body: `The ${toolLabel(t.tool_name)} call failed (${asText(t.error, 100)}). Anything downstream of it was asserted without that source.` });
  }
  if (okReason === 'budget_exceeded') {
    fog.push({ name: 'Answer cut off by budget', state: 'unknown', body: 'The run hit its token ceiling before finishing. The tail of the reasoning was produced under pressure or not at all.' });
  }
  for (const s of sources.filter((x) => !x.verified).slice(0, 2)) {
    fog.push({ name: `Unverified: ${asText(s.title, 60)}`, state: 'unknown', body: `Cited from ${s.tool}, a community source. Treated as opinion until corroborated.` });
  }

  // ── Vitals ───────────────────────────────────────────────────────────────
  const confidence = okReason === 'natural' ? 88 : okReason === 'budget_exceeded' ? 52 : okReason === 'error' ? 34 : 70;
  const risk = clamp(Math.round(erroredTools.length * 22 + unverified * 14), 0, 95);
  const verified = isDone && okReason === 'natural' && erroredTools.length === 0 && unverified === 0;
  const chain = toolRows.length
    ? `${meta.name} routed ${meta.name === 'Plato' ? '' : 'via '}${toolRows.map((t) => toolLabel(t.tool_name)).join(' → ')} → answer.`
    : `${meta.name} answered directly, with no external tools.`;

  const agent = {
    id: e.assigned_agent || 'plato', name: meta.name, role: meta.role, color: meta.color, avatar: meta.avatar,
    fuel: round1((e.tokens_used || 0) / 1000), fuelCap: Math.max(1, round1((e.max_tokens || 15000) / 1000)),
    promptTokens: e.prompt_tokens_used || 0, completionTokens: e.completion_tokens_used || 0,
    iterations: e.iterations_used || 0, toolCalls: e.tool_calls_used || 0,
    // How the run talked to its tools and whether its context was compacted
    // (Sprint AD, Phase 6). Absent on runs recorded before the fields existed.
    protocol: (e.metrics && e.metrics.protocol) || null,
    compactions: e.metrics && typeof e.metrics.compactions === 'number' ? e.metrics.compactions : null,
    delegatedBy: (e.metrics && e.metrics.delegatedBy) || null,
    confidence, risk, rate: clamp(Math.round(confidence * 0.8), 10, 95),
    completionReason: okReason, state: e.current_state,
    bio: reflection?.summary || `Answered “${asText(e.goal, 90)}” using ${toolRows.length} tool call${toolRows.length === 1 ? '' : 's'} over ${e.iterations_used || 0} reasoning turn${(e.iterations_used || 0) === 1 ? '' : 's'}.`,
    chain, finishAt: endMs
  };

  // Why Plato selected this agent (capability vs history), stamped into metrics
  // by CognitiveCore at routing time.
  let metrics = e.metrics;
  if (typeof metrics === 'string') { try { metrics = JSON.parse(metrics); } catch (_) { metrics = null; } }
  const routing = (metrics && metrics.routing) || null;

  const [before, comparison] = await Promise.all([
    agentBefore(e).catch(() => null),
    tokenComparison(e, routing && routing.taskType).catch(() => null)
  ]);

  return {
    executionId, question: e.goal, createdAt: e.created_at, updatedAt: e.updated_at,
    durationMs: endMs, live: !isDone,
    agent, districts: [...districts.values()], buildings, waypoints, events, fog, sources, routing,
    verification: { verified, summary: reflection?.summary || null, reason: okReason },
    before, comparison
  };
}

// Where the agent was, and what it was doing, when this task reached it: its
// home district (from its own tool grant — the block it circles while idle) and
// its previous run for the same user. If that run was still going when this one
// started, the agent was busy, not idle.
async function agentBefore(e) {
  const agentId = e.assigned_agent;
  if (!agentId) return null;
  const cfg = await query('SELECT tools FROM agent_configs WHERE agent_id = $1', [agentId]);
  const { home } = homeDistrict(cfg.rows[0] && cfg.rows[0].tools, agentId);
  const prevRes = await query(`
    SELECT execution_id, goal, current_state, completion_reason, created_at, updated_at
    FROM executions
    WHERE assigned_agent = $1 AND user_id IS NOT DISTINCT FROM $2
      AND created_at < $3 AND execution_id <> $4
    ORDER BY created_at DESC LIMIT 1
  `, [agentId, e.user_id || null, e.created_at, e.execution_id]);
  const p = prevRes.rows[0] || null;
  const startedAt = new Date(e.created_at).getTime();
  const prevEnd = p ? new Date(p.updated_at).getTime() : null;
  const busy = !!p && prevEnd > startedAt;
  return {
    home: home ? { id: home[0], name: home[1] } : null,
    status: busy ? 'busy' : 'idle',
    idleMs: p && !busy ? startedAt - prevEnd : null,
    previous: p ? {
      executionId: p.execution_id, goal: asText(p.goal, 140), state: p.current_state,
      reason: p.completion_reason || null, endedAt: p.updated_at
    } : null
  };
}

// How this run's spend compares: every agent's average tokens on the same kind
// of question (Plato's taskType), falling back to all questions when too few
// runs share the type. Aggregates only — no other run's content leaves here.
// Cached briefly: every replay asks, and the averages barely move per minute.
function tokenComparison(e, taskType) {
  return microCache.cached('token_cmp:' + (taskType || '*'), 60000, () => loadTokenComparison(taskType));
}
async function loadTokenComparison(taskType) {
  const run = async (typed) => {
    const r = await query(`
      SELECT assigned_agent AS agent, COUNT(*)::int AS runs,
             AVG(tokens_used) AS avg_tokens, AVG(tool_calls_used) AS avg_tools,
             AVG(iterations_used) AS avg_turns
      FROM executions
      WHERE assigned_agent IS NOT NULL AND current_state IN ('completed', 'failed')
        ${typed ? "AND metrics->'routing'->>'taskType' = $1" : ''}
      GROUP BY assigned_agent
    `, typed ? [taskType] : []);
    return r.rows.filter((x) => personas[x.agent]).map((x) => ({
      id: x.agent, name: agentMeta(x.agent).name, runs: x.runs,
      avgTokens: Math.round(Number(x.avg_tokens) || 0),
      avgTools: round1(x.avg_tools), avgTurns: round1(x.avg_turns)
    }));
  };
  let rows = taskType ? await run(true) : [];
  let scope = taskType || null;
  if (rows.reduce((n, x) => n + x.runs, 0) < 3) { rows = await run(false); scope = null; }
  rows.sort((a, b) => a.avgTokens - b.avgTokens);
  return { taskType: scope, agents: rows };
}

// Shared map-location helpers — reused by the live stream (BrainStream.js) so a
// tool/entity lands on exactly the same building live as it does on replay.
function toolLocation(tool) {
  const d = TOOL_DISTRICT[tool] || DEFAULT_DISTRICT;
  return { buildingId: 'tool:' + tool, label: toolLabel(tool), district: d[0], districtName: d[1], tone: d[2], kind: 'tool' };
}
function entityLocation(entityType, entityId, name) {
  const dt = (entityType || 'concept').toLowerCase();
  return { buildingId: 'ent:' + entityId, label: name, district: 'kd:' + dt, districtName: cap(dt), tone: 'a', kind: DOC_TYPES.has(dt) ? 'doc' : 'concept' };
}

module.exports = { buildExecutionTrace, toolLocation, entityLocation, agentMeta };
