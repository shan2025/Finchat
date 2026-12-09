// services/cognitive/runtime/ports.js — the four things the agent loop needs
// from the world (Sprint AD, Phase 7).
//
// The loop (CognitiveCore, ToolManager's pipeline, ContextBuilder,
// ReasoningEngine, Transcript, Compaction, hooks) is the runtime. What it
// needs from outside comes through four ports, so it can run inside FinChat,
// in a test, in an eval, or headless from the command line:
//
//   store      where runs, transcripts, memory, agent configs, grants and logs live
//   inference  how a model is called
//   tools      which tools exist and how one is run
//   events     where live telemetry, notifications and audit records go
//
// FinChat's own implementations are the defaults (finchat.js), so the app
// keeps working with no configuration. A different set is used for the
// duration of one call with withPorts(), which is what createRuntime() does
// (runtime/index.js). The choice travels with the async call, so two runtimes
// can run side by side in one process and nothing leaks between them.
//
// What the ports are NOT: the policy. Permission checks, approval by risk
// tier, budgets, the duplicate-call guard, trust wrapping and compaction stay
// in the runtime whatever the ports are. A store can say an agent is granted a
// tool; it cannot make an "external" call run without approval.
const { AsyncLocalStorage } = require('node:async_hooks');

/**
 * @typedef {object} Store
 * @property {object} executions  insert(row), findById(id), updateState(id, state, opts),
 *   incrementUsage(id, usage), sweepStale(opts), patchMetrics(id, patch),
 *   linkParent(childId, parentId), logPhase(id, phase, step, content, startedAt, endedAt, durationMs),
 *   and optionally savePlan(id, plan) (without it a plan is used but not kept)
 * @property {object} transcripts append(executionId, messages), listByExecution(executionId)
 * @property {object} memory      retrieve(args), note(sessionId, text), preferences(userId), reflect(execution)
 * @property {object} agents      get(agentId)
 * @property {object} permissions allowed(agentId, toolName) → boolean (a missing grant is false)
 * @property {object} toolLog     call(callId, executionId, agentId, toolName, input, status),
 *   status(callId, status), result(callId, output, error, cached, durationMs)
 * @property {object} policy      userPolicy(userId) → raw stored policy or null; throws if unreadable,
 *   moneyCallsToday(userId, toolNames) → number; throws if uncountable
 * @property {object} cache       get(key), set(key, value, ttlSeconds), rateLimit(key, perMinute) → { allowed, remaining }
 * @property {object} [routes]    statsByTask(userId), learnedWeights(taskType) — optional route hints for races
 */

/** @typedef {{ run(args: object): Promise<{content: string, tokens?: number}> }} Inference */

/**
 * @typedef {object} ToolProvider
 * @property {Function} meta            (name, userId?) → metadata or null
 * @property {Function} scope           (agentId, agentTools) → Set of names the agent may be offered
 * @property {Function} list            ({ allowWeb, agentId, agentTools }) → [{ name, description, inputSchema, web }]
 * @property {Function} trust           (name) → 'web' | 'provider' | 'account' | 'system'
 * @property {Function} implementation  (name, userId?) → { execute(input, context) } or null
 */

/**
 * @typedef {object} EventSink
 * @property {Function} emit     (name, payload) — live telemetry; must not throw
 * @property {Function} notify   (notification) — e.g. "agent needs your approval"
 * @property {Function} [audit]  ({ executionId, response, agentName, userId, goal }) → { auditTraceHash } | null
 */

const SHAPES = {
  store: {
    executions: ['insert', 'findById', 'updateState', 'incrementUsage', 'patchMetrics', 'linkParent', 'logPhase'],
    transcripts: ['append', 'listByExecution'],
    memory: ['retrieve', 'note', 'preferences', 'reflect'],
    agents: ['get'],
    permissions: ['allowed'],
    toolLog: ['call', 'status', 'result'],
    policy: ['userPolicy', 'moneyCallsToday'],
    cache: ['get', 'set', 'rateLimit']
  },
  inference: ['run'],
  tools: ['meta', 'scope', 'list', 'trust', 'implementation'],
  events: ['emit', 'notify']   // audit is optional
};

/** Throws, naming what is missing, if a port does not have the shape the loop calls. */
function assertPort(kind, impl) {
  const shape = SHAPES[kind];
  if (!shape) throw new Error(`unknown port "${kind}"`);
  if (!impl || typeof impl !== 'object') throw new Error(`port "${kind}" must be an object`);
  const missing = [];
  if (Array.isArray(shape)) {
    for (const fn of shape) if (typeof impl[fn] !== 'function') missing.push(fn);
  } else {
    for (const [part, fns] of Object.entries(shape)) {
      if (!impl[part] || typeof impl[part] !== 'object') { missing.push(part); continue; }
      for (const fn of fns) if (typeof impl[part][fn] !== 'function') missing.push(`${part}.${fn}`);
    }
  }
  if (missing.length) throw new Error(`port "${kind}" is missing: ${missing.join(', ')}`);
  return impl;
}

let defaults = null;
function finchatDefaults() {
  if (!defaults) defaults = require('./finchat').createFinChatPorts();
  return defaults;
}

const context = new AsyncLocalStorage();

/** The ports in effect for the current call: a runtime's own, or FinChat's. */
function current() { return context.getStore() || finchatDefaults(); }
const store = () => current().store;
const inference = () => current().inference;
const tools = () => current().tools;
const events = () => current().events;

/** Run fn with these ports (complete or partial: missing ones fall back to FinChat's). */
function withPorts(ports, fn) {
  const base = finchatDefaults();
  const merged = {
    store: ports.store || base.store,
    inference: ports.inference || base.inference,
    tools: ports.tools || base.tools,
    events: ports.events || base.events,
    name: ports.name || 'custom'
  };
  return context.run(merged, fn);
}

/** Whether the current call runs on FinChat's own ports (the app) or a runtime's. */
function isDefault() { return !context.getStore(); }

module.exports = { store, inference, tools, events, current, withPorts, isDefault, assertPort, SHAPES };
