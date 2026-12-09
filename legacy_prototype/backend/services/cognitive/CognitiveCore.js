// services/cognitive/CognitiveCore.js — Orchestrates the full cognitive loop: Context -> Reason -> Plan -> Tool -> Reflect
const { buildContext } = require('./ContextBuilder');
const { reason, reasonNative } = require('./ReasoningEngine');
const { executeTool } = require('./ToolManager');
const { toolDefinitions, MAKE_PLAN, MAX_CALLS_PER_TURN } = require('./nativeTools');
const { cachedDiscount } = require('./tokenBudget');
const { createTranscript } = require('./Transcript');
const { compactIfNeeded } = require('./Compaction');
const { executionMessageRepository } = require('../../repositories/ExecutionMessageRepository');
const { plan: generatePlan } = require('./PlanningEngine');
const { resolveStepInput } = require('./planReferences');
const { retrieveEnrichedContext, appendToScratchpad } = require('./MemoryService');
const { reflect } = require('./ReflectionEngine');
const { eventBus } = require('./EventBus');
const { runWithStallClock, stalledMs, recordStall } = require('./StallClock');
const { createExecution, updateState, completeExecution, failExecution, checkBudget, incrementUsage, evaluateBudget } = require('./ExecutionManager');
const { STATES, WAIT_REASONS } = require('./StateMachine');
const brainStream = require('./BrainStream');
const hooks = require('./hooks');
const { toolScope } = require('./ToolRegistry');
const RaceState = require('./RaceState');
const { getRouteStatsCached, scoreLegs, districtOf } = require('./RouteStats');
const { getLearnedWeights } = require('./RouteOptimizer');
const { TOOL_DISTRICT, DEFAULT_DISTRICT } = require('./toolDistricts');
const { classifyTask } = require('../AgentLeaderboard');
const { query } = require('../../database');

// Display name per district, derived from the shared taxonomy, for route hints.
const DISTRICT_NAME = (() => {
  const m = {};
  for (const d of Object.values(TOOL_DISTRICT)) m[d[0]] = d[1];
  m[DEFAULT_DISTRICT[0]] = DEFAULT_DISTRICT[1];
  return m;
})();
const districtName = (d) => DISTRICT_NAME[d] || d;

/**
 * Render the competitive route hint for one race lane (PURE). Steers toward the
 * top proven, uncovered legs and names the ground a rival already holds, so
 * lanes diversify. Advisory — returns null when there is nothing worth saying.
 */
function buildRouteHint({ taskType, scored, rivalCovered }) {
  const uncoveredProven = scored.filter(l => l.proven && !l.covered).slice(0, 2);
  const explored = scored.find(l => l.explored);
  if (!uncoveredProven.length && !explored) return null;
  const lines = [`--- ROUTE GUIDANCE (task: ${taskType}) ---`];
  if (uncoveredProven.length) {
    lines.push('Historically productive, still-uncovered ground for this task: ' +
      uncoveredProven.map(l => `${districtName(l.district)} (${Math.round(l.yield * 100)}% verified yield)`).join(', ') + '.');
  }
  if (explored) {
    lines.push(`Consider probing ${districtName(explored.district)} — little history for this task, but worth testing whether it is a better route.`);
  }
  if (rivalCovered && rivalCovered.length) {
    lines.push('A rival already holds verified sources from: ' +
      rivalCovered.map(districtName).join(', ') + '. Prefer complementary ground unless one of those districts is essential to YOUR answer.');
  }
  lines.push('Advisory only — what the question actually needs comes first.');
  return lines.join('\n');
}

// Community sources whose facts must be treated as unverified opinion.
const UNVERIFIED_TOOLS = new Set(['reddit', 'quora']);

// Shown when the loop stopped on its own ceiling having produced no prose at
// all. The old wording — "Budget exceeded. Here is my best response given the
// constraints." — promised a response that by definition is not there: this
// string is only ever used when the model wrote nothing. It read to users as
// the system being out of credit, which sent every report of it toward the
// provider quota rather than toward the ceiling that actually stopped the run.
//
// Say what happened, and say what the user can do about it. "think hard" is a
// real escape hatch — see the dynamicBudget keywords in services/aiChat.js.
const BUDGET_EXHAUSTED_MESSAGE =
  'I hit my per-answer limit for this one before I could finish writing it. ' +
  'Ask me again and I\'ll pick up where I left off — or start your message with ' +
  '"think hard" to give me a bigger budget for a heavier question.';

// Appended to the last affordable turn. Whatever the model writes on that turn
// IS the answer, so it has to know that before it writes.
const FINAL_TURN_NOTE_NATIVE =
  'This is your final turn and tools are now off. Write your answer to the user now, ' +
  'using what you already have. Write only the answer itself — do not describe your ' +
  'reasoning, these instructions, or which tools you would have called.';
const FINAL_TURN_NOTE_JSON =
  'This is your final turn: no more tools or plans. Reply with a "respond" action whose ' +
  '"response" is your finished answer to the user, using what you already have. Write only ' +
  'the answer itself — do not describe your reasoning, these instructions, or which tools ' +
  'you would have called.';

/**
 * Walk the accumulated tool results and pull out the citable sources (title + url)
 * the agent actually consulted, so the chat UI can show "where this came from"
 * like Claude's citations. Deduped by URL, capped, community sources flagged.
 *
 * @param {Array<{tool, input, result}>} toolResults
 * @returns {Array<{tool, title, url, verified}>}
 */
function extractSources(toolResults = []) {
  const out = [];
  const seen = new Set();
  const push = (tool, title, url, verified) => {
    if (!url || typeof url !== 'string' || !/^https?:\/\//.test(url)) return;
    if (seen.has(url)) return;
    seen.add(url);
    out.push({ tool, title: String(title || url).slice(0, 200), url, verified });
  };

  for (const tr of toolResults) {
    const r = tr && tr.result;
    if (!r || typeof r !== 'object' || r.error) continue;
    const verified = !UNVERIFIED_TOOLS.has(tr.tool) && r.verified !== false;

    // Single-page tools (fetch) and Wikipedia's top article.
    if (r.url && (r.title || r.text)) push(tr.tool, r.title, r.url, verified);
    if (r.topArticle && r.topArticle.url) push(tr.tool, r.topArticle.title, r.topArticle.url, verified);

    // List-shaped results across search/news/reddit/quora/wikipedia/paper/crawl/jobs.
    const lists = [r.results, r.papers, r.pages].filter(Array.isArray);
    for (const list of lists) {
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const url = item.url || item.pdfUrl || item.link;
        const title = item.title || item.question || item.name || item.snippet;
        push(tr.tool, title, url, verified);
      }
    }
  }
  return out.slice(0, 10);
}

/**
 * Sprint Z · Study Mode — fold an action's `blocks` array into its response text.
 *
 * The model emits blocks as real JSON objects SIBLING to `response`, so it never
 * has to escape JSON inside a JSON string (the 8B fallback cannot do that
 * reliably — verified with a control run). We serialise them into the
 * `studyblock` fences the frontend already renders, so the stored message, the
 * chat history replay, and study_blocks.js all keep the same contract.
 *
 * Anything unserialisable is skipped rather than thrown: the prose answer must
 * survive even when a block does not.
 */
function withStudyBlocks(action) {
  const response = typeof action?.response === 'string' ? action.response : '';
  const blocks = Array.isArray(action?.blocks) ? action.blocks : [];
  if (blocks.length === 0) return response;

  const fences = [];
  for (const block of blocks) {
    try {
      fences.push('```studyblock\n' + JSON.stringify(block) + '\n```');
    } catch (err) {
      // circular or otherwise unserialisable — drop this block only
    }
  }
  if (fences.length === 0) return response;
  return [response.trim(), fences.join('\n\n')].filter(Boolean).join('\n\n');
}

/**
 * Log a cognitive phase (thinking, planning, using_tool, reflecting) to execution_logs.
 */
async function logPhase(executionId, phase, stepNumber, content, startedAt) {
  const endedAt = new Date();
  const durationMs = endedAt.getTime() - startedAt.getTime();

  await query(`
    INSERT INTO execution_logs (execution_id, phase, step_number, content, started_at, ended_at, duration_ms)
    VALUES ($1, $2, $3, $4, $5, $6, $7)
  `, [executionId, phase, stepNumber, JSON.stringify(content), startedAt, endedAt, durationMs]);

  return { phase, stepNumber, durationMs };
}

/**
 * Run one full cognitive cycle for a goal.
 * Phase 4: supports thinking -> tool use -> thinking -> respond loop.
 *
 * @param {object} options
 * @param {string} options.goal - The user's message / goal
 * @param {string} [options.userId] - User ID
 * @param {string} [options.conversationId] - Conversation session ID
 * @param {string} [options.agentName] - Persona key (default: 'plato')
 * @param {Array}  [options.conversationHistory] - Prior messages [{role, content}]
 * @returns {Promise<{ executionId, response, execution, logs }>}
 */
// Public entry: every run gets its own stall ledger, so provider backoff time is
// discounted from the runtime ceiling rather than charged to the goal.
async function run(args) {
  // The user's own MCP servers are visible to everything this run builds
  // (prompt, planner, native tool list) and to nobody else's run.
  return require('../mcp/registry').runAsUser(args && args.userId, () =>
    runWithStallClock(() => _runWithinStallClock(args)));
}

async function _runWithinStallClock({
  goal,
  userId = 'system',
  conversationId = null,
  agentName = 'plato',
  // Which provider pool this run should draw on. Scheduled research and
  // interactive chat are routed differently so they cannot starve each other —
  // see WORKLOAD_ROUTES in services/inference.js.
  workload = 'chat',
  conversationHistory = [],
  allowWeb = true,
  studyMode = false,
  approvedTools = [],
  // When set, this run is one lane of a multi-agent race — the id is forwarded
  // on the live start pulse so the Agent Map groups the parallel runs onto one
  // map. Purely a telemetry tag; it changes nothing about how the loop executes.
  raceId = null,
  // Why Plato selected this agent (capability vs history blend). Stored in the
  // execution metadata so the Agent Map can explain the routing decision.
  routing = null,
  budget = {}, // optional overrides: { maxIterations, maxToolCalls, maxTokens, maxRuntimeSeconds }
  // Set only by resumeExecution (Sprint AD, Phase 3): continue an execution that
  // parked, from the state its transcript recorded, instead of creating one.
  // { execution, entries, hasPlanned, nextSeq, nextSynthetic, tokenDiscount,
  //   parkedAt, parkedStep, pendingCall, note }
  resume = null,
  // Set only by DelegateTool (Sprint AD, Phase 5): this run is a delegated
  // sub-task. { executionId, agentId, toolScope, ceilingAgents }. The run may
  // use only tools in the parent's scope, cannot delegate, does not park for
  // approval, and its budget (already carved from the parent's) is a ceiling.
  parent = null
}) {
  // Load this agent's runtime tuning (risk + traits + optional per-agent model
  // and budget) once, BEFORE the execution row is created — the budget it may
  // carry has to be in hand at createExecution time or it cannot apply.
  // risk → LLM temperature; traits → style directive; model → which Groq model
  // to use; budget → this agent's ceilings.
  let agentTraits = null;
  let agentTemperature = 0.7;
  let agentModel = null;
  let agentProvider = null;
  let agentBudget = {};
  // This agent's tool domain, so the prompt advertises the tools it is actually
  // for rather than all 18. Read from the same config load, not a second query.
  let agentTools = null;
  try {
    const { getAgentConfig } = require('../agents/AgentRegistry');
    const cfg = await getAgentConfig(agentName);
    if (cfg && Array.isArray(cfg.tools) && cfg.tools.length > 0) agentTools = cfg.tools;
    if (cfg && cfg.runtimeSettings) {
      agentTraits = cfg.runtimeSettings;
      const RISK_TEMP = { Low: 0.3, Medium: 0.7, High: 1.0 };
      if (RISK_TEMP[agentTraits.risk] != null) agentTemperature = RISK_TEMP[agentTraits.risk];
      if (typeof agentTraits.model === 'string' && agentTraits.model.trim()) agentModel = agentTraits.model.trim();
      // An agent that must run on a particular provider — the local-model case,
      // where routing the work to a cloud vendor defeats the point of the agent.
      // A PREFERENCE, not a lock: inference.js fronts it and keeps the rest of
      // the route as fallback, so a pinned agent still answers when its provider
      // is down rather than going dark.
      if (typeof agentTraits.provider === 'string' && agentTraits.provider.trim()) {
        agentProvider = agentTraits.provider.trim();
      }
      if (agentTraits.budget && typeof agentTraits.budget === 'object') agentBudget = agentTraits.budget;
    }
  } catch (cfgErr) {
    console.warn(`⚠️ CognitiveCore: could not load runtime settings for ${agentName}: ${cfgErr.message}`);
  }

  // A delegated run is shown only the tools its parent also holds, and never
  // `delegate` (depth limit 1). ToolManager enforces the same at call time;
  // this keeps the prompt from offering what would be refused. Passed as a Set,
  // which toolScope takes as exact: no domain, admin or MCP rule widens it.
  if (parent) {
    const ceiling = new Set(parent.toolScope || []);
    agentTools = new Set([...toolScope(agentName, agentTools)].filter(t => ceiling.has(t) && t !== 'delegate'));
  }

  // 1. Create execution record.
  // Overrides are applied on "is it a number", not on truthiness: a caller that
  // asks for 0 of something means 0, and silently swapping that for the default
  // is how a deliberately tight budget turns into a generous one.
  const override = (v) => Number.isFinite(Number(v)) && Number(v) >= 0;

  // Precedence: what the CALLER asked for beats what the AGENT is configured
  // for, which beats the framework default.
  //
  // The caller keeps winning because the callers that set a budget set it for a
  // reason they know and the agent config does not — briefing.js sizes 40k for a
  // multi-tool research run, MissionScheduler passes the mission's own
  // max_tokens_per_run. Slotting the agent config underneath them changes
  // nothing for those paths.
  //
  // What it DOES change is the path with no caller budget at all: interactive
  // chat. Every specialist ran on the bare framework default there, because
  // nothing in the chat path had ever set one — which is the whole reason Rasha
  // and Aurelius were capped at 5,000 while Plato and Nova got 15k-40k from
  // their callers. An agent can now carry its own working budget.
  // …with one exception: a budget flagged `floor: true` RAISES ceilings and
  // never lowers them. That flag belongs to the "think hard"/"ultrathink"
  // keywords in aiChat.js, which are a user asking for more effort rather than
  // a caller sizing a run. Treated as a plain override, "think hard" replaced
  // an agent's configured budget outright — so asking Rasha (15k) or Aurelius
  // (20k) to think harder handed them 8,000 tokens and MORE iterations to spend
  // it over, and the run breached faster than it would have unprompted.
  const isFloor = budget && budget.floor === true;
  const pick = (callerValue, agentValue) => {
    if (!override(callerValue)) return agentValue;
    // A delegated run's budget is a slice of its parent's: never exceed it,
    // and never exceed the child agent's own ceiling either.
    if (parent && override(agentValue)) return Math.min(Number(callerValue), Number(agentValue));
    if (isFloor && override(agentValue)) return Math.max(Number(callerValue), Number(agentValue));
    return callerValue;
  };
  const effectiveBudget = {
    maxIterations: pick(budget.maxIterations, agentBudget.maxIterations),
    maxToolCalls: pick(budget.maxToolCalls, agentBudget.maxToolCalls),
    maxTokens: pick(budget.maxTokens, agentBudget.maxTokens),
    maxRuntimeSeconds: pick(budget.maxRuntimeSeconds, agentBudget.maxRuntimeSeconds)
  };

  // A resumed run keeps its own row: same id, same ceilings, same counters, so
  // its budget carries over without any arithmetic.
  const execution = resume ? resume.execution : await createExecution({
    userId,
    conversationId,
    goal,
    assignedAgent: agentName,
    ...(override(effectiveBudget.maxIterations) ? { maxIterations: Number(effectiveBudget.maxIterations) } : {}),
    ...(override(effectiveBudget.maxToolCalls) ? { maxToolCalls: Number(effectiveBudget.maxToolCalls) } : {}),
    ...(override(effectiveBudget.maxTokens) ? { maxTokens: Number(effectiveBudget.maxTokens) } : {}),
    ...(override(effectiveBudget.maxRuntimeSeconds) ? { maxRuntimeSeconds: Number(effectiveBudget.maxRuntimeSeconds) } : {})
  });
  const execId = execution.execution_id;
  // Who delegated this run (the column dates from migration 004, unused until
  // now). Best-effort, like the metrics stamps: a missing link must not fail
  // the child.
  if (parent && parent.executionId && !resume) {
    query('UPDATE executions SET parent_execution_id = $1 WHERE execution_id = $2', [parent.executionId, execId])
      .catch(err => console.warn(`⚠️ CognitiveCore: could not link ${execId} to parent ${parent.executionId}: ${err.message}`));
  }
  // The hours a run sat waiting for a person are not working time. Charged to
  // the stall ledger, they come off the runtime ceiling the way provider
  // backoff does — otherwise every approval resumed straight into a breach.
  if (resume && resume.parkedAt) recordStall(Math.max(0, Date.now() - Number(resume.parkedAt)));
  // Live telemetry clock — atMs on every pulse is measured from here so the
  // Agent Map can lay the route out on one timeline without parsing timestamps.
  const t0 = Date.now();
  let liveTokens = 0; // last-known cumulative token spend, carried onto tool pulses
  // A delegated child's pulses are tagged with the parent run, so the Agent Map
  // keeps following the parent and draws the child's stops on its route.
  if (parent && parent.executionId) brainStream.linkChild(execId, parent.executionId, agentName);
  brainStream.start({
    executionId: execId, userId, question: goal, agentId: agentName, raceId,
    fuelCap: Math.round((Number(execution.max_tokens) || 15000) / 1000), createdAt: execution.created_at
  });
  // Stamp race membership + the routing breakdown onto the row (existing metrics
  // jsonb — no schema change). raceId lets the leaderboard group races; routing
  // lets the Agent Map explain why Plato chose this agent.
  const metaPatch = {};
  if (raceId) metaPatch.raceId = raceId;
  if (routing) metaPatch.routing = routing;
  if (Object.keys(metaPatch).length) {
    query(
      `UPDATE executions SET metrics = COALESCE(metrics, '{}'::jsonb) || $1::jsonb WHERE execution_id = $2`,
      [JSON.stringify(metaPatch), execId]
    ).catch(() => { /* best-effort; the run must not fail on a telemetry write */ });
  }
  // Contest-awareness: enrol this lane so the competing lanes can see it live.
  if (raceId) RaceState.register(raceId, execId, agentName);

  // The run's durable transcript (execution_messages, migration 066). The loop
  // still works from accumulatedToolResults; this saves each turn as it ends.
  const transcript = resume
    ? createTranscript({
        executionId: execId, repository: executionMessageRepository,
        startSeq: resume.nextSeq, written: resume.entries.length, syntheticStart: resume.nextSynthetic
      })
    : createTranscript({ executionId: execId, repository: executionMessageRepository });
  if (resume) { if (resume.note) transcript.note(resume.note); } else transcript.goal(goal);
  let lastTurnMeta = null;   // the finished turn's thought and cost, saved with its results
  let compactions = 0;
  // agentId (not just the display name) so tools that write agent-owned rows —
  // `mission` assigns a standing task to whoever is speaking — record the id the
  // router will later match, and missionId so work done inside a scheduled run
  // is attributable to the task that ordered it.
  const toolContext = {
    userId,
    agentId: execution.assigned_agent || null,
    agentName,
    conversationId,
    // For DelegateTool: which run is delegating, what it may hand down, and
    // how deep it already is. ceilingAgents are the agents above this run,
    // whose grants ToolManager also checks.
    executionId: execId,
    workload,
    allowWeb,
    depth: parent ? 1 : 0,
    ceilingAgents: parent ? [parent.agentId, ...(parent.ceilingAgents || [])].filter(Boolean) : [],
    toolScope: [...toolScope(agentName, agentTools)],
    missionId: typeof conversationId === 'string' && conversationId.startsWith('mission_')
      ? conversationId.slice('mission_'.length)
      : null
  };
  let pendingApproval = null; // set when a call whose risk tier asks for approval was attempted
  let hasPlanned = !!(resume && resume.hasPlanned); // one plan per execution (re-plan loop guard)

  // Native tool calling (Sprint AD, Phase 1) on every turn a tool-calling
  // provider can serve; any turn it cannot is re-run over the JSON protocol.
  //
  // OPT-IN (NATIVE_TOOL_CALLING=on) until it clears the eval gate. Measured on
  // 2026-11-27 against the 46/48 baseline: 46/48, but +32% median tokens —
  // the definitions ride along on every turn, and native agents call more
  // tools. See docs/SPRINT_AD_HARNESS.md, Phase 1.
  // `node evals/run.js --native` measures it again.
  //
  // Study Mode stays on JSON: its typed blocks are a sibling field of the JSON
  // action and have no native equivalent yet. A ReasoningEngine without
  // reasonNative (a test double, or a rolled-back build) keeps JSON too.
  const nativeOn = process.env.NATIVE_TOOL_CALLING === 'on' && !studyMode &&
    typeof reasonNative === 'function';
  const nativeTools = nativeOn ? toolDefinitions({ allowWeb, agentId: agentName, agentTools }) : null;
  let nativeTurns = 0;
  let jsonTurns = 0;

  // Standing user preferences ("explain it like I'm a child", "keep it short").
  // Loaded ONCE per execution rather than inside the retrieval bundle: unlike
  // memories and graph hops these are not goal-scoped, they cannot change
  // mid-run, and the reasoning loop below runs up to 8 times — which would
  // otherwise mean 8 identical round-trips to Supabase per chat turn.
  let userPreferences = [];
  try {
    const { getUserPreferences } = require('./MemoryEngine');
    userPreferences = await getUserPreferences(userId);
  } catch (prefErr) {
    console.warn(`⚠️ CognitiveCore: could not load user preferences: ${prefErr.message}`);
  }

  try {
    // 2. Transition created -> ready -> running (a resumed run is already running)
    if (!resume) {
      await updateState(execId, STATES.READY);
      await updateState(execId, STATES.RUNNING);
    }

    // Step numbers keep rising across a resume: the approve route finds the
    // pending tool in the waiting log with the highest step number.
    let stepNumber = resume ? Math.max(Number(resume.parkedStep) || 0, Number(execution.iterations_used) || 0) : 0;
    let finalResponse = null;
    let completionReason = 'natural';
    let lastProvider = null; // which inference backend produced the final answer
    let lastModel = null;    // (groq = cloud primary, ollama = local qwen fallback)
    const logs = [];
    // Carry tool results across loop iterations — for a resumed run, the ones it
    // had already gathered, rebuilt from its transcript.
    const accumulatedToolResults = resume ? [...resume.entries] : [];

    // ── Tool calls go through the hooks (Sprint AD, Phase 5; hooks.js) ──
    // gateCall runs the beforeTool chain: it may refuse a call or rewrite its
    // input. runAdmitted runs an admitted call through ToolManager and reports
    // it to afterTool (BrainStream pulse, execution log). A turn gates every
    // call first and then runs the admitted ones in parallel, so the two are
    // separate.
    const hookCtx = (extra = {}) => ({
      executionId: execId, userId, agentName, goal, stepNumber,
      startedAtMs: t0, tokensUsed: () => liveTokens, logPhase, ...extra
    });
    const gateCall = async (call, extra) => {
      const ctx = hookCtx(extra);
      const gate = await hooks.beforeTool({ tool: call.tool, input: call.input }, ctx);
      if (gate.deny) {
        await logPhase(execId, 'using_tool', stepNumber, { tool: call.tool, input: call.input, error: gate.code, ...(ctx.logExtra || {}) }, new Date());
      }
      return { ...gate, ctx };
    };
    const runAdmitted = async (call, ctx, { validate = false } = {}) => {
      const startedAt = new Date();
      let out = null;
      let thrown = null;
      try {
        out = await executeTool({
          executionId: execId,
          agentId: execution.assigned_agent || 'system',
          toolName: call.tool,
          input: call.input,
          allowWeb,
          approvedTools,
          context: toolContext,
          validate
        });
        await incrementUsage(execId, { toolCalls: 1 });
      } catch (err) {
        thrown = err;
      }
      const outcome = thrown
        ? { thrown: true, error: thrown.message, startedAt }
        : {
            output: out.output, error: out.output && out.output.error, cached: out.cached,
            durationMs: out.durationMs, callId: out.callId, startedAt
          };
      await hooks.afterTool(call, outcome, ctx);
      return { output: thrown ? { error: thrown.message } : out.output, thrown };
    };
    // Every way run() hands a response back (completed, parked for approval,
    // waiting) passes onComplete, whose fields join the result. Core fields win.
    const finish = async (out, outcome, executionRow) => {
      const extra = await hooks.onComplete(executionRow, hookCtx({ outcome, response: out.response, completionReason }));
      return { ...extra, ...out };
    };
    // One call, start to finish: plan steps and the approved call.
    const runToolCall = async (call, extra) => {
      const gate = await gateCall(call, extra);
      if (gate.deny) return { output: { error: gate.reason }, denied: true };
      return runAdmitted(gate.call, gate.ctx);
    };

    // Write-reserve state. `forceSynthesis` is set when research stopped early
    // (mid-plan budget breach) and the run still owes the user a report;
    // `synthesisDone` makes that funded pass strictly one-shot, so the reserve
    // cannot become an open-ended second budget.
    let forceSynthesis = false;
    let synthesisDone = false;
    let missingSources = [];
    // Largest single reasoning turn this run has paid for. The write reserve is
    // sized from it, because the synthesis turn carries every accumulated tool
    // result in its context and so costs at least as much as the priciest turn
    // so far — a flat percentage of a small ceiling (15% of 15000 = 2250) did
    // not come close, and the "funded" wrap-up blew the budget writing itself.
    let maxTurnTokens = 0;
    // Cached prompt tokens the ceiling does not count in full, summed over the
    // run (tokenBudget.js). The row's tokens_used stays the raw total; every
    // budget check below subtracts this.
    let tokenDiscount = resume ? Math.max(0, Number(resume.tokenDiscount) || 0) : 0;

    // The call the person just approved runs first, and its real result
    // replaces the "requires approval" error in place: same call id, same turn,
    // so the next prompt reads as if it had simply run.
    if (resume && resume.pendingCall && approvedTools.includes(resume.pendingCall.tool)) {
      const pc = resume.pendingCall;
      const { output } = await runToolCall({ tool: pc.tool, input: pc.input }, {
        source: 'approved', why: 'Approved by the user', logExtra: { approved: true, callId: pc.callId }
      });
      const entry = accumulatedToolResults.find(e => e.callId === pc.callId);
      if (entry) {
        entry.result = output;
        transcript.replaced(entry);
      } else {
        // Not in the transcript (it was cut short): append it like any new result.
        accumulatedToolResults.push({ tool: pc.tool, input: pc.input, result: output, callId: pc.callId, turn: `approved@${stepNumber}` });
      }
    }

    // Sprint X Stage 2 — explainability: which memories/graph nodes fed this answer
    const traceConcepts = new Map();

    // Memories + graph-hop entities + skill recipes (Phase 6 + Sprint 5C).
    // Retrieved ONCE per execution, like the preferences above: every input is
    // fixed for the run (goal, user, agent, conversation), so each extra loop
    // turn only repeated the same embedding call and queries. It also
    // re-counted: every turn bumped the recipes' times_reused and recorded
    // another activation for the same recalled concepts.
    const enriched = await retrieveEnrichedContext({
      userId,
      conversationId,
      goal,
      agentName,
      limit: 5
    });
    for (const g of enriched.graphContext || []) {
      if (g.entity_id && !traceConcepts.has(g.entity_id)) {
        traceConcepts.set(g.entity_id, { entityId: g.entity_id, name: g.name, type: g.type, viaEdge: g.viaEdge });
      }
    }
    const traceMemories = (enriched.memories || []).length;
    const traceRecipes = (enriched.recipeHints || []).length;
    if ((enriched.graphContext || []).length) {
      brainStream.knowledge({
        executionId: execId, userId, atMs: Date.now() - t0,
        entities: (enriched.graphContext || []).map(g => ({ entityId: g.entity_id, name: g.name, type: g.type }))
      });
    }

    // 3. Reasoning loop — now supports tool cycling.
    //
    // The bound follows the row's ceiling instead of being a parallel constant.
    // A hardcoded 8 equalled the default ceiling, which is the only reason the
    // off-by-one below never showed up in stored rows: the constant clipped the
    // extra turn before it could be written. Any budget tighter than 8 got the
    // overshoot for real.
    //
    // The 8 survives as an explicit upper safety net rather than the bound
    // itself. Budgets configured above it — aiChat's 12/15/20, the briefing's 14 —
    // have never actually been reachable, so letting them through here would
    // raise real LLM spend as a side effect of a containment fix. That is a
    // deliberate decision to take separately, not to smuggle in.
    const LOOP_SAFETY_NET = 8;
    const rowCeiling = Number(execution.max_iterations);
    const iterationCeiling = Math.min(
      Number.isFinite(rowCeiling) ? Math.max(0, rowCeiling) : LOOP_SAFETY_NET,
      LOOP_SAFETY_NET
    );

    // Save what the previous turn added before anything else happens.
    const recordTurn = () => {
      transcript.results(accumulatedToolResults, lastTurnMeta || {});
      lastTurnMeta = null;
    };

    // What resumeExecution needs, on the row, when the run parks: the cached
    // discount (so the resume gets the same headroom), when it parked (so the
    // wait is not charged as runtime), its step number (so step numbers keep
    // rising), and the call waiting for approval. Best-effort: without it a
    // resume still works, just more conservatively.
    const recordParking = ({ pendingCall }) => query(
      `UPDATE executions SET metrics = COALESCE(metrics, '{}'::jsonb) || $1::jsonb WHERE execution_id = $2`,
      [JSON.stringify({ tokenDiscount, parkedAt: Date.now(), parkedStep: stepNumber, pendingCall }), execId]
    ).catch(() => {});

    for (let i = 0; i < iterationCeiling; i++) {
      recordTurn();

      // 3-pre. Compaction: once the results outgrow the context, the oldest are
      // replaced by one summary (Compaction.js). The summary call is real spend,
      // so it is charged to the run like a reasoning turn.
      const compactedRun = await compactIfNeeded(accumulatedToolResults, {
        goal,
        summarize: async (messages) => {
          const { runInference } = require('../inference');
          const out = await runInference({
            messages, temperature: 0, workload: 'extraction', feature: 'compaction',
            userId, agentId: agentName
          });
          await incrementUsage(execId, {
            tokens: out.tokens || 0, promptTokens: out.promptTokens || 0, completionTokens: out.completionTokens || 0
          });
          tokenDiscount += cachedDiscount(out);
          return out.content;
        }
      });
      if (compactedRun.compaction) {
        const c = compactedRun.compaction;
        accumulatedToolResults.splice(0, accumulatedToolResults.length, ...compactedRun.entries);
        transcript.compacted(accumulatedToolResults);
        compactions++;
        await logPhase(execId, 'compacting', stepNumber, {
          replaced: c.replaced, charsBefore: c.charsBefore, sources: c.result.sources.length, degraded: !!c.result.degraded
        }, new Date());
      }

      // 3a. Budget check BEFORE anything is spent on this turn — and, crucially,
      // the decision to stop is taken here rather than after the LLM call. The
      // old ordering read the budget, spent a full reasoning turn, incremented,
      // and only then acted on the by-then-stale verdict: the turn that first
      // saw the breach was itself charged to the budget it had already broken.
      // That is the token overshoot visible across the live rows.
      const verdict = await checkBudget(execId, Date.now() - stalledMs(), { tokenDiscount });

      // Iterations are the loop's own currency: once they are gone there is no
      // turn left to spend, not even a wrap-up one. (The loop bound above
      // normally gets here first; this is the invariant, stated where it is
      // enforced, and it also covers a row whose counters moved underneath us.)
      if (verdict.details.iterations.breached) {
        finalResponse = 'Iteration budget exhausted before a response could be produced.';
        completionReason = 'budget_exceeded';
        break;
      }

      stepNumber++;

      // Tokens and tool calls used to reach `lastTurn` only through
      // verdict.breached — i.e. once the ceiling was already crossed, with
      // nothing left to pay for the wrap-up. A research mission therefore
      // gathered five sources and then died holding them: "Monitor the stock
      // market" spent 37166/40000 tokens on tools and never wrote a word of the
      // brief. Reserve a slice of the budget for the synthesis pass and enter it
      // BEFORE the ceiling, so the write is funded rather than cut off.
      const tokenCeiling = Number(verdict.details.tokens.max) || 0;
      const writeReserve = Math.max(4000, maxTurnTokens, Math.round(tokenCeiling * 0.15));
      const tokensLeft = tokenCeiling - Number(verdict.details.tokens.used || 0);
      const reserveEntered = tokenCeiling > 0 && tokensLeft <= writeReserve;
      const toolCallsSpent = verdict.details.toolCalls.used >= verdict.details.toolCalls.max;

      // This is the last turn the budget allows — either a non-iteration ceiling
      // has already breached, or spending this iteration exhausts the iteration
      // ceiling. Either way the model gets the restricted respond-only schema
      // and the loop stops afterwards, so the wrap-up turn now happens INSIDE
      // the budget instead of one turn past it.
      const lastTurn = verdict.breached || forceSynthesis || reserveEntered || toolCallsSpent ||
        verdict.details.iterations.used + 1 >= verdict.details.iterations.max;

      // 3b-bis. Contest-awareness: publish this lane's live progress and read the
      // standings, so the reasoning turn below sees where it stands against its
      // rivals and can weigh more evidence against more fuel. Race lanes only.
      let contestNote = null;
      let routeHint = null;
      if (raceId) {
        // Districts this lane has already grounded verified evidence in — the
        // coverage signal rivals diversify against.
        const mySources = extractSources(accumulatedToolResults);
        const myDistricts = [...new Set(mySources.map(s => districtOf(s.tool)))];
        RaceState.update(raceId, execId, { evidence: mySources.length, fuel: liveTokens, turn: i, districts: myDistricts });
        contestNote = RaceState.contestNote(raceId, execId, {
          budgetRemainingTokens: Math.max(0, (Number(execution.max_tokens) || 0) - liveTokens)
        });
        // Competitive route adaptation + learned optimization: prefer proven,
        // uncovered legs, nudged by learned district transitions.
        try {
          const taskType = classifyTask(goal);
          const { byTask } = await getRouteStatsCached({ userId });
          const districtStats = (byTask && byTask[taskType]) || {};
          const legs = Object.keys(districtStats).map(d => ({ district: d }));
          if (legs.length) {
            const rivalCovered = RaceState.rivalCoveredDistricts(raceId, execId).filter(d => !myDistricts.includes(d));
            // The learned map (global, nightly) and this lane's current position.
            const transitionWeights = await getLearnedWeights({ taskType }).catch(() => null);
            const lastTool = accumulatedToolResults.length ? accumulatedToolResults[accumulatedToolResults.length - 1].tool : null;
            const lastDistrict = lastTool ? districtOf(lastTool) : null;
            const scored = scoreLegs({
              legs, districtStats, coveredDistricts: [...new Set([...myDistricts, ...rivalCovered])],
              shouldExplore: Math.random() < 0.15,
              lastDistrict, transitionWeights
            });
            routeHint = buildRouteHint({ taskType, scored, rivalCovered });
          }
        } catch (_) { /* route hints are advisory; never block the turn */ }
      }

      // 3c. Build context (includes memories + tool results + graph + recipes)
      const ctxStats = {};
      const contextArgs = {
        goal,
        agentName,
        conversationHistory,
        toolResults: accumulatedToolResults,
        memories: enriched.memories,
        graphContext: enriched.graphContext,
        recipeHints: enriched.recipeHints,
        budgetExceeded: lastTurn,
        missingSources,
        contest: contestNote,
        routeHint,
        traits: agentTraits,
        userPreferences,
        allowWeb,
        studyMode,
        agentTools,
        stats: ctxStats
      };

      // 3c. Run reasoning turn (temperature comes from the agent's risk setting;
      //     optional per-agent model override lets specialists pick their own Groq model)
      const thinkStart = new Date();
      // userId/agentName ride along purely as attribution for inference_metrics:
      // the Knowledge Center reports tokens and latency PER USER, and an
      // unattributed row is invisible to the person who actually paid for it.
      const inferenceArgs = {
        temperature: agentTemperature, model: agentModel, workload,
        preferProvider: agentProvider,
        userId, agentId: agentName
      };
      // The last affordable turn has to produce the answer itself. Told nothing,
      // a model that still wanted a tool wrote its deliberation instead ("I'll
      // save the resume first… Actually, I should…") and that went to the user.
      const finalTurnNote = (protocol) => (lastTurn
        ? [{ role: 'user', content: protocol === 'native' ? FINAL_TURN_NOTE_NATIVE : FINAL_TURN_NOTE_JSON }]
        : []);
      let result = null;
      if (nativeOn) {
        try {
          result = await reasonNative({
            ...inferenceArgs,
            messages: [...buildContext({ ...contextArgs, protocol: 'native' }), ...finalTurnNote('native')],
            tools: nativeTools,
            // The last affordable turn still declares the tools — a request
            // whose history holds tool_calls without them is rejected by some
            // providers — but may not use them.
            toolChoice: lastTurn ? 'none' : 'auto'
          });
          nativeTurns++;
        } catch (nativeErr) {
          console.warn(`⚠️ CognitiveCore: native turn failed (${nativeErr.message}) — running it over the JSON protocol`);
        }
      }
      if (!result) {
        result = await reason({ ...inferenceArgs, messages: [...buildContext(contextArgs), ...finalTurnNote('json')] });
        jsonTurns++;
      }
      lastProvider = result.provider || lastProvider;
      lastModel = result.model || lastModel;

      // 3d. Log the thinking phase
      const logEntry = await logPhase(execId, 'thinking', stepNumber, {
        thought: result.action.thought,
        action: result.action.action,
        provider: result.provider,
        model: result.model,
        protocol: result.protocol || 'json',
        calls: Array.isArray(result.action.calls) ? result.action.calls.map(c => c.tool) : undefined,
        retried: result.retried,
        fallback: result.fallback,
        budgetBreached: verdict.breached,
        lastTurn,
        // What this one turn cost, so the Agent Map can say where a run's
        // tokens went instead of only the total.
        tokens: result.tokens || 0,
        promptTokens: result.promptTokens || 0,
        completionTokens: result.completionTokens || 0,
        cachedTokens: result.cachedTokens || 0
      }, thinkStart);
      logs.push(logEntry);

      // 3e. Increment iteration usage + real LLM token burn from this reasoning
      // turn. The write returns the updated row, so the post-spend verdict costs
      // no extra round-trip — and it is the only verdict that reflects what this
      // turn actually cost. Tokens can only be counted after the call, so a
      // single turn may still land above the token ceiling; what is enforced is
      // that no further turn is started once it has.
      const usage = await incrementUsage(execId, {
        iterations: 1,
        tokens: result.tokens || 0,
        promptTokens: result.promptTokens || 0,
        completionTokens: result.completionTokens || 0,
        // Accumulates across turns for the same reason the token counters do:
        // the saving is per-turn and the loop runs several. This is the KPI for
        // context work — see migration 032.
        contextCharsSaved: ctxStats.charsSaved || 0
      });
      const turnDiscount = cachedDiscount(result);
      tokenDiscount += turnDiscount;
      lastTurnMeta = { thought: result.action.thought || null, tokens: result.tokens || 0, cachedTokens: result.cachedTokens || 0 };
      const spent = evaluateBudget(usage, undefined, { tokenDiscount });
      // Both in budget terms, so the write reserve and the fuel gauge measure
      // the same thing the ceiling does.
      maxTurnTokens = Math.max(maxTurnTokens, (Number(result.tokens) || 0) - turnDiscount);
      liveTokens = Math.max(0, (Number(usage.tokens_used) || 0) - tokenDiscount) || liveTokens;
      brainStream.step({ executionId: execId, userId, reason: result.action.thought, atMs: Date.now() - t0, tokensUsed: liveTokens });

      // This turn ran on the reserve, so the run has now had its one funded
      // chance to write. Anything after this falls through to the ordinary
      // breach handling below.
      if (lastTurn) { synthesisDone = true; forceSynthesis = false; }

      // 3f. Handle action
      // A wrap-up turn that actually WROTE the report is a success, even though
      // writing it spent the last of the budget — that is precisely what the
      // reserve above exists to buy. The old ordering read the breach first, so
      // every reserve-funded synthesis was still stamped 'budget_exceeded',
      // MissionScheduler discarded the finished report as a failed run, and the
      // user got "Mission didn't complete" while the brief itself sat unread in
      // the execution. The breach now only decides the reason when the turn left
      // us with nothing to deliver.
      if (verdict.breached || spent.breached) {
        const written = withStudyBlocks(result.action);
        finalResponse = written || BUDGET_EXHAUSTED_MESSAGE;
        completionReason = (written && !result.fallback) ? 'natural' : 'budget_exceeded';
        break;
      }

      if (result.action.action === 'wait') {
        const waitReason = result.action.reason || 'human_approval';
        const waitMessage = result.action.message || result.action.thought || 'Waiting for human confirmation.';
        await updateState(execId, STATES.WAITING, { waitReason, waitMessage });
        await logPhase(execId, 'waiting', stepNumber, {
          reason: waitReason,
          message: waitMessage,
          thought: result.action.thought
        }, thinkStart);

        eventBus.emit('execution:waiting', {
          executionId: execId,
          userId,
          reason: waitReason,
          message: waitMessage,
          timestamp: new Date().toISOString()
        });

        recordTurn();
        await transcript.flush();
        await recordParking({ pendingCall: null });
        return finish({
          executionId: execId,
          status: 'waiting',
          waitReason,
          response: `[WAITING] ${waitMessage}`,
          cleanResponse: waitMessage,
          logs
        }, 'waiting', null);
      }

      if (result.action.action === 'respond') {
        finalResponse = withStudyBlocks(result.action);
        completionReason = result.fallback ? 'error' : 'natural';
        break;
      }

      // Nothing left to start new work with: this was the final permitted
      // iteration and the model chose to keep going anyway. Take whatever prose
      // it produced rather than launching a plan or a tool call we cannot pay
      // for — and rather than falling out of the loop with no response at all.
      if (lastTurn) {
        finalResponse = withStudyBlocks(result.action) || BUDGET_EXHAUSTED_MESSAGE;
        completionReason = 'budget_exceeded';
        break;
      }

      if (result.action.action === 'plan') {
        // A native make_plan call is a tool call like any other: the transcript
        // must answer its id, and answer any calls made alongside it, or the
        // provider rejects the next request.
        const planCallId = result.action.planCallId || null;
        const planTool = planCallId ? MAKE_PLAN : 'plan';
        const planTurn = stepNumber;
        for (const d of result.action.droppedCalls || []) {
          accumulatedToolResults.push({
            tool: d.tool, input: d.input, callId: d.id, turn: planTurn,
            result: { error: 'NOT RUN: a plan was requested in the same turn, so the planner chooses the steps.' }
          });
        }

        // Re-plan guard: one plan per execution. Weaker models otherwise loop
        // "plan → plan → plan" and burn the whole budget without doing anything.
        if (hasPlanned) {
          accumulatedToolResults.push({
            tool: planTool,
            input: goal,
            callId: planCallId,
            turn: planTurn,
            result: { error: 'BLOCKED: you already generated and executed a plan this run. Its tool results are listed above — synthesize them and use action "respond" NOW.' }
          });
          continue;
        }
        hasPlanned = true;

        // --- PHASE 5: Generate a structured plan ---
        const planStart = new Date();
        // agentName is the persona key, which doubles as the permission agent_id.
      // Passing it scopes the planner's tool list to what this agent may
      // actually run, so it stops planning steps that can only fail.
      const planResult = await generatePlan({ executionId: execId, goal, agentId: agentName, agentTools, workload, userId });

        await logPhase(execId, 'planning', stepNumber, {
          plan: planResult.plan,
          stored: planResult.stored
        }, planStart);

        if (planCallId) {
          accumulatedToolResults.push({
            tool: MAKE_PLAN, input: '', callId: planCallId, turn: planTurn,
            result: {
              plan: (planResult.plan.steps || []).map(s => ({ step: s.step, tool: s.tool || null, description: s.description || null })),
              note: 'The steps were run for you; their results follow.'
            }
          });
        }
        // The steps' results form one group in the native transcript, as if the
        // model had called them together.
        const stepsTurn = `plan@${planTurn}`;

        // Results of THIS plan, keyed by the planner's own step numbers, so a
        // later step's "<URL of top article from step 1>" can be filled with the
        // real URL step 1 returned. See planReferences.js for why that was needed.
        const planStepResults = [];

        // Now execute each plan step sequentially
        for (const planned of planResult.plan.steps) {
          stepNumber++;
          let step = planned;

          // Re-check budget before each plan step. Running out here used to end
          // the whole run on a placeholder string, throwing away every result
          // already gathered — the mission had the data and still delivered
          // "Budget exceeded during plan execution." as the day's brief. Stop
          // researching, but hand what we have to the synthesis pass; only a run
          // that gathered nothing at all has no report to write.
          const stepBudget = await checkBudget(execId, Date.now() - stalledMs(), { tokenDiscount });
          if (stepBudget.breached) {
            if (accumulatedToolResults.length && !synthesisDone) {
              missingSources = planResult.plan.steps
                .filter(s => s.action === 'tool' && s.tool)
                .map(s => s.tool)
                .filter(t => !accumulatedToolResults.some(tr => tr.tool === t));
              forceSynthesis = true;
            } else {
              finalResponse = 'Budget exceeded during plan execution. Partial results may be available.';
              completionReason = 'budget_exceeded';
            }
            break;
          }

          if (step.action === 'tool' && step.tool) {
            // Fill a reference to an earlier step's result before the tool sees it.
            const ref = resolveStepInput(step, planStepResults);
            if (ref.resolved) {
              step = { ...step, input: ref.input };
              await logPhase(execId, 'planning', stepNumber, { reference_resolved: ref.note, planStep: step.step }, new Date());
            } else if (ref.unresolved) {
              // Skipped, not sent: a description of a URL is not a URL, and calling
              // the tool anyway only buys a guaranteed failure and a wasted Jina
              // request. The result says why in plain words, so the synthesis pass
              // knows this source is missing rather than silently absent.
              await logPhase(execId, 'using_tool', stepNumber, {
                tool: step.tool, input: step.input, error: 'unresolved_plan_reference', planStep: step.step
              }, new Date());
              const skipped = { error: `SKIPPED: ${ref.note}. If this source matters, call "${step.tool}" yourself with a real URL taken from the results above.` };
              accumulatedToolResults.push({ tool: step.tool, input: step.input, result: skipped, turn: stepsTurn });
              planStepResults.push({ planStep: step.step, tool: step.tool, input: step.input, result: skipped });
              continue;
            }

            // Execute the tool from the plan
            await updateState(execId, STATES.WAITING, { waitReason: WAIT_REASONS.TOOL_RESPONSE });
            const ran = await runToolCall({ tool: step.tool, input: step.input || goal }, {
              source: 'plan', why: step.description || null, logExtra: { planStep: step.step }
            });
            if (ran.thrown && ran.thrown.name === 'ApprovalRequiredError' && !parent) {
              pendingApproval = { tool: ran.thrown.toolName, input: ran.thrown.toolInput, risk: ran.thrown.risk || null, planStep: step.step };
            }
            accumulatedToolResults.push({ tool: step.tool, input: step.input, result: ran.output, turn: stepsTurn });
            // Only a step that produced a result can be referenced by a later step.
            if (!ran.thrown && !ran.denied) {
              planStepResults.push({ planStep: step.step, tool: step.tool, input: step.input, result: ran.output });
            }
            await updateState(execId, STATES.RUNNING);
            if (pendingApproval) break;
          }
        }

        if (pendingApproval) break; // exit to the human-approval handler below

        // If we didn't break for budget, do a final reasoning pass with all tool results
        if (!finalResponse) {
          continue; // Loop back — ContextBuilder will now see the accumulated tool results
        }
        break;
      }

      if (result.action.action === 'tool') {
        // --- PHASE 4: Execute the tool(s) ---
        // A native turn may ask for several independent calls at once; a JSON
        // turn asks for exactly one. Both go through the same path.
        const calls = Array.isArray(result.action.calls)
          ? result.action.calls
          : [{ id: null, tool: result.action.tool, input: result.action.input }];
        const turn = stepNumber;
        const why = result.action.thought || null;
        let callsLeft = Math.max(0, verdict.details.toolCalls.max - verdict.details.toolCalls.used);

        // Every call gets an entry in the results — a native transcript must
        // answer each tool_call id — but only the admissible ones run. The
        // per-turn cap and the budget are the loop's own limits; everything
        // else that can refuse a call (the duplicate guard included) is a
        // beforeTool hook.
        const answered = new Map();
        const runnable = [];
        for (const [idx, call] of calls.entries()) {
          const refuse = async (message, logError) => {
            answered.set(idx, { tool: call.tool, input: call.input, callId: call.id, turn, result: { error: message } });
            await logPhase(execId, 'using_tool', stepNumber, { tool: call.tool, input: call.input, error: logError }, new Date());
          };
          if (idx >= MAX_CALLS_PER_TURN) {
            await refuse(`NOT RUN: at most ${MAX_CALLS_PER_TURN} tool calls run per turn. Call it next turn if you still need it.`, 'per_turn_limit');
            continue;
          }
          if (callsLeft <= 0) {
            await refuse('NOT RUN: the tool-call budget for this answer is spent. Answer from the results you have.', 'tool_budget_spent');
            continue;
          }
          const gate = await gateCall(call, {
            source: 'turn', why,
            priorCalls: [...accumulatedToolResults, ...runnable].map(c => ({ tool: c.tool, input: c.input }))
          });
          if (gate.deny) {
            answered.set(idx, { tool: call.tool, input: call.input, callId: call.id, turn, result: { error: gate.reason } });
            continue;
          }
          callsLeft--;
          runnable.push({ ...call, input: gate.call.input, idx, ctx: gate.ctx });
        }

        if (runnable.length) {
          await updateState(execId, STATES.WAITING, { waitReason: WAIT_REASONS.TOOL_RESPONSE });
          await Promise.all(runnable.map(async (call) => {
            // Structured arguments are checked against the tool's inputSchema;
            // free-text JSON-protocol inputs keep the tolerance the tools were
            // written with.
            const ran = await runAdmitted({ tool: call.tool, input: call.input }, call.ctx, { validate: result.protocol === 'native' });
            if (ran.thrown) {
              console.warn(`⚠️ CognitiveCore: Tool "${call.tool}" failed: ${ran.thrown.message}`);
              if (ran.thrown.name === 'ApprovalRequiredError' && !pendingApproval && !parent) {
                pendingApproval = { tool: ran.thrown.toolName, input: ran.thrown.toolInput, risk: ran.thrown.risk || null };
              }
            }
            answered.set(call.idx, { tool: call.tool, input: call.input, callId: call.id, turn, result: ran.output });
          }));
          await updateState(execId, STATES.RUNNING);
        }

        // In the order the model asked, so the transcript reads as it happened.
        for (let idx = 0; idx < calls.length; idx++) {
          if (answered.has(idx)) accumulatedToolResults.push(answered.get(idx));
        }
        if (pendingApproval) break;
        continue; // Loop back to thinking with tool results in context
      }
    }

    // 3z. Human-in-the-loop: a gated tool was attempted — park this execution in
    // WAITING (human_approval), notify the user, and return a holding response.
    // POST /api/executions/:id/approve re-runs with the tool whitelisted.
    if (pendingApproval) {
      await updateState(execId, STATES.WAITING, { waitReason: WAIT_REASONS.HUMAN_APPROVAL });
      // The parked run's transcript must be complete: it is what a resume reads.
      // Saving first also stamps an id on the gated call, which the resume
      // needs to put the call's real result back in its place.
      recordTurn();
      await transcript.flush();
      const gated = [...accumulatedToolResults].reverse().find(e =>
        e.tool === pendingApproval.tool && e.result && typeof e.result.error === 'string' &&
        /requires human approval/.test(e.result.error));
      await recordParking({
        pendingCall: gated ? { callId: gated.callId, tool: gated.tool, input: gated.input } : null
      });
      await logPhase(execId, 'waiting', stepNumber, {
        reason: 'human_approval',
        pendingTool: pendingApproval.tool,
        pendingInput: pendingApproval.input,
        pendingRisk: pendingApproval.risk
      }, new Date());
      const { RISK_DESCRIPTIONS } = require('./toolPolicy');
      const riskWords = pendingApproval.risk && RISK_DESCRIPTIONS[pendingApproval.risk]
        ? ` — it ${RISK_DESCRIPTIONS[pendingApproval.risk]} (${pendingApproval.risk.replace('_', ' ')})`
        : '';
      try {
        const { createNotification } = require('../notifications');
        await createNotification({
          userId,
          type: 'approval',
          title: `✋ ${agentName} needs your approval`,
          content: `${agentName} wants to run "${pendingApproval.tool}"${riskWords}, for: "${String(goal).slice(0, 120)}". Approve or reject it on the Operations page. [execution:${execId}]`
        });
      } catch (notifErr) {
        console.warn(`⚠️ Could not create approval notification: ${notifErr.message}`);
      }
      const waitingResponse = `I've prepared an action that needs your approval before I proceed: tool "${pendingApproval.tool}"${riskWords}. Approve or reject it from your notifications / the Operations page, and I'll continue.`;
      const parked = await require('./ExecutionManager').getExecution(execId);
      return finish({
        executionId: execId,
        response: waitingResponse,
        execution: parked,
        logs,
        awaitingApproval: { tool: pendingApproval.tool, risk: pendingApproval.risk, executionId: execId },
        responseReadyAt: new Date().toISOString()
      }, 'waiting', parked);
    }

    // 4. Complete execution
    if (!finalResponse) {
      finalResponse = 'The reasoning loop ended without producing a response.';
      completionReason = 'error';
    }

    // A beforeRespond hook may filter the answer; it is what the transcript,
    // the execution row and the caller all receive.
    finalResponse = await hooks.beforeRespond(finalResponse, hookCtx({ completionReason }));

    // The final turn's results (if any) and the answer close the transcript.
    const answerMeta = lastTurnMeta || {};
    transcript.results(accumulatedToolResults, {});
    lastTurnMeta = null;
    transcript.answer(finalResponse, answerMeta);
    await transcript.flush();

    // Which protocol each turn actually ran on and how often the context was
    // compacted (Sprint AD, Phase 6). Recorded on every run, JSON-only ones
    // included: they are the comparison the native numbers are read against.
    // `nativeOffered` tells a JSON turn that fell back from one that never had
    // the choice. Best-effort, like the routing stamp above.
    query(
      `UPDATE executions SET metrics = COALESCE(metrics, '{}'::jsonb) || $1::jsonb WHERE execution_id = $2`,
      [JSON.stringify({
        protocol: { native: nativeTurns, json: jsonTurns, nativeOffered: Boolean(nativeOn) },
        compactions,
        ...(parent && parent.executionId ? { delegatedBy: parent.agentId || null } : {})
      }), execId]
    ).catch(() => { /* telemetry must not fail the run */ });

    const completed = await completeExecution(execId, {
      result: finalResponse,
      completionReason
    });
    brainStream.done({
      executionId: execId, userId, completionReason,
      // Fuel against the cap, in the same terms the ceiling uses.
      tokensUsed: completed && completed.tokens_used != null
        ? Math.max(0, completed.tokens_used - tokenDiscount) : liveTokens,
      atMs: Date.now() - t0
    });
    if (raceId) RaceState.update(raceId, execId, { evidence: extractSources(accumulatedToolResults).length, fuel: liveTokens, done: true });

    // Record the timestamp the user-visible response is ready
    const responseReadyAt = new Date().toISOString();

    // Emit execution:completed event. userId is required for the socket bridge
    // in server.js to route this pulse to the owning user instead of dropping it.
    eventBus.emit('execution:completed', {
      executionId: execId,
      userId,
      completionReason,
      responseReadyAt
    });

    // Fire-and-forget reflection per Decision #6 — NEVER awaited, NEVER blocks the response
    reflect(completed).catch(err =>
      console.warn(`⚠️ ReflectionEngine (fire-and-forget) error: ${err.message}`)
    );

    return finish({
      executionId: execId,
      response: finalResponse,
      execution: completed,
      logs,
      provider: lastProvider,
      model: lastModel,
      protocol: { native: nativeTurns, json: jsonTurns },
      compactions,
      responseReadyAt,
      // Claude-style citations: the web/data sources the agent actually consulted.
      sources: extractSources(accumulatedToolResults),
      memoryTrace: {
        concepts: [...traceConcepts.values()],
        memories: traceMemories,
        recipes: traceRecipes,
        agent: agentName
      }
    }, 'completed', completed);

  } catch (err) {
    console.error(`❌ CognitiveCore.run() error for ${execId}:`, err.message);
    // Keep what the run did before it failed; the repository never throws.
    await transcript.flush();
    brainStream.error({ executionId: execId, userId, message: err.message, atMs: Date.now() - t0 });
    if (raceId) RaceState.update(raceId, execId, { done: true });
    try {
      await failExecution(execId, { error: err });
    } catch (failErr) {
      console.error('❌ Failed to record execution failure:', failErr.message);
    }
    throw err;
  }
}

/**
 * Resume a paused cognitive execution from the WAITING state.
 *
 * @param {string} executionId - ID of the execution to resume
 * @param {object} [options={}]
 * @param {string} [options.userId='system']
 * @param {object} [options.modifiedParameters={}]
 * @param {string} [options.resumptionMessage='Approved']
 */
async function resumeExecution(executionId, { userId = 'system', modifiedParameters = {}, resumptionMessage = 'Approved', approvedTools = [] } = {}) {
  const { query } = require('../../database');
  const { appendToScratchpad } = require('./MemoryService');

  const res = await query('SELECT * FROM executions WHERE execution_id = $1', [executionId]);
  if (res.rows.length === 0) {
    throw new Error(`Execution ${executionId} not found`);
  }
  const execution = res.rows[0];
  if (execution.current_state !== 'waiting') {
    throw new Error(`Execution ${executionId} is not in WAITING state (current state: ${execution.current_state})`);
  }

  // A resumption must not be handed a brand-new budget. run() mints a fresh
  // execution row, so without carrying the remainder the ceiling launders across
  // executions: park at 7/8 iterations, get approved, and the continuation
  // starts again at 0/8. Neither row ever reads as over budget while the work as
  // a whole quietly runs to twice its ceiling.
  //
  // Runtime is deliberately NOT carried. It is wall-clock from created_at, and
  // an execution parked on a human approval can sit for hours without spending
  // any compute; charging that to the resumption would make every approval
  // impossible to resume. The countable ceilings do carry.
  // Tokens in budget terms: the parked run recorded the cached share that did
  // not count against its ceiling (tokenBudget.js), so the same share does not
  // count against what is left.
  const metrics = typeof execution.metrics === 'string'
    ? (() => { try { return JSON.parse(execution.metrics); } catch { return {}; } })()
    : (execution.metrics || {});
  const parkedDiscount = Math.max(0, Number(metrics.tokenDiscount) || 0);
  const remainingBudget = {
    maxIterations: execution.max_iterations - execution.iterations_used,
    maxToolCalls: execution.max_tool_calls - execution.tool_calls_used,
    maxTokens: execution.max_tokens - Math.max(0, execution.tokens_used - parkedDiscount)
  };
  const exhausted = Object.entries(remainingBudget)
    .filter(([, left]) => !(left > 0))
    .map(([name]) => name);

  if (exhausted.length > 0) {
    // Checked before the waiting -> running transition so a refused resumption
    // does not strand the row in 'running' for the stale sweeper to find. Parked
    // rows terminate as CANCELLED (waiting -> completed is not a legal
    // transition), the same way POST /api/executions/:id/reject retires one.
    await updateState(executionId, STATES.CANCELLED, {
      completionReason: 'budget_exceeded',
      result: `Cannot resume: budget already exhausted (${exhausted.join(', ')})`
    });
    throw new Error(`Execution ${executionId} cannot be resumed: its budget is exhausted (${exhausted.join(', ')})`);
  }

  // The run's transcript (Phase 2), read before anything changes. Empty for a
  // run that parked before transcripts were saved, or while migration 066 has
  // not run — those keep the old path below.
  const { executionMessageRepository: transcripts } = require('../../repositories/ExecutionMessageRepository');
  const rows = await transcripts.listByExecution(executionId);

  const running = await updateState(executionId, STATES.RUNNING);
  // Keyed by the conversation, because that is the key run() reads working
  // memory back under. Keyed by executionId the note was written and never seen.
  await appendToScratchpad(execution.conversation_id || executionId, `Resumed from wait state (${execution.wait_reason || 'human_approval'}): ${resumptionMessage}. Modified params: ${JSON.stringify(modifiedParameters)}`);

  eventBus.emit('execution:resumed', {
    executionId,
    resumptionMessage,
    modifiedParameters,
    timestamp: new Date().toISOString()
  });

  const conversationId = execution.conversation_id || executionId;

  // Sprint AD, Phase 3: continue the SAME execution from where it stopped.
  // Same row, so the budget carries without arithmetic and the run reads as
  // one piece of work; the results it gathered come back from its transcript,
  // and the approved call runs and takes its place. Nothing is redone.
  if (rows.length > 0) {
    const { stateFromTranscript } = require('./resumeState');
    const state = stateFromTranscript(rows);
    return run({
      goal: execution.goal,
      userId: execution.user_id || userId,
      conversationId,
      agentName: execution.assigned_agent || 'plato',
      workload: String(conversationId).startsWith('mission_') ? 'mission' : 'chat',
      approvedTools,
      resume: {
        execution: running || { ...execution, current_state: STATES.RUNNING },
        ...state,
        tokenDiscount: parkedDiscount,
        parkedAt: metrics.parkedAt || null,
        parkedStep: metrics.parkedStep || null,
        pendingCall: metrics.pendingCall || null,
        note: resumptionMessage
      }
    });
  }

  // No transcript: re-run the cognitive loop as a NEW execution with the
  // resumption context (gated tools whitelisted) under what is left of the
  // original execution's budget, then close the original.
  const result = await run({
    goal: `${execution.goal} (Resumed: ${resumptionMessage})`,
    userId: execution.user_id || userId,
    // executions has no session_id column; this was always undefined.
    conversationId: execution.conversation_id || executionId,
    agentName: execution.assigned_agent || 'plato',
    approvedTools,
    budget: remainingBudget
  });

  // Close out the ORIGINAL execution — it was flipped waiting→running above and
  // would otherwise sit in 'running' forever (until the stale sweeper killed it).
  try {
    await completeExecution(executionId, {
      result: `Resumed as ${result.executionId}`,
      completionReason: 'resumed'
    });
  } catch (closeErr) {
    console.warn(`⚠️ Could not close resumed execution ${executionId}: ${closeErr.message}`);
  }

  return result;
}

module.exports = { run, logPhase, resumeExecution, withStudyBlocks };
