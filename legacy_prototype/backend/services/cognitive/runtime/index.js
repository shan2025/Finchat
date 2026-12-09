// services/cognitive/runtime/index.js — the agent loop as a library (Sprint AD,
// Phase 7).
//
//   const { createRuntime } = require('./services/cognitive/runtime');
//   const rt = createRuntime({ agents: [{ agentId: 'nova', tools: ['web_search'] }] });
//   const out = await rt.run({ agentName: 'nova', goal: 'Three 2025 papers on RAG' });
//
// A runtime is the same loop FinChat runs (CognitiveCore, the tool pipeline,
// budgets, approval tiers, compaction, hooks) on four ports of its own
// (ports.js). Whatever is not given defaults to something with no FinChat
// infrastructure in it: an in-memory store, an event sink that only records,
// and FinChat's tool catalogue. Inference defaults to FinChat's provider
// router, which reads its keys from the environment; pass `inference` to use
// anything else.
//
// The ports apply to the call and everything it awaits (AsyncLocalStorage), so
// two runtimes can run in one process, beside the app, without seeing each
// other's runs.

const ports = require('./ports');
const { createMemoryStore } = require('./memoryStore');
const { createFinChatInference, createFinChatTools } = require('./finchat');

/**
 * An EventSink that keeps what it is sent, and hands each event to `onEvent`.
 * @param {object} [opts]
 * @param {Function} [opts.onEvent] (kind, name, payload) — kind is 'event', 'notify' or 'audit'
 */
function createMemoryEvents({ onEvent = null } = {}) {
  const events = [];
  const notifications = [];
  const tell = (kind, name, payload) => {
    if (!onEvent) return;
    try { onEvent(kind, name, payload); } catch (_) { /* a listener must not break the run */ }
  };
  return {
    events, notifications,
    emit(name, payload) { events.push({ name, payload }); tell('event', name, payload); },
    async notify(n) { notifications.push(n); tell('notify', n && n.type, n); }
  };
}

/**
 * FinChat's tool catalogue with some implementations replaced or added.
 *
 * @param {object} [opts]
 * @param {object} [opts.implementations] name → { execute(input, context) } or a bare function
 * @param {boolean} [opts.only] offer only the named implementations (others have no implementation)
 * @param {object} [opts.base] the provider to extend (FinChat's by default)
 */
function createToolProvider({ implementations = {}, only = false, base = createFinChatTools() } = {}) {
  const own = {};
  for (const [name, impl] of Object.entries(implementations)) {
    own[name] = typeof impl === 'function' ? { execute: impl } : impl;
  }
  return {
    ...base,
    implementation(name, userId) {
      if (own[name]) return own[name];
      return only ? null : base.implementation(name, userId);
    }
  };
}

/**
 * @param {object} [opts]
 * @param {Array}  [opts.agents]     agent configs for the in-memory store: { agentId, tools, runtimeSettings }
 * @param {object} [opts.store]      a full Store; replaces the in-memory one (agents then ignored)
 * @param {object} [opts.inference]  { run(args) } — FinChat's provider router by default
 * @param {object} [opts.tools]      a ToolProvider — FinChat's catalogue by default
 * @param {object} [opts.events]     an EventSink — an in-memory recorder by default
 * @param {Function} [opts.onEvent]  shortcut: listener for the default event sink
 * @param {object} [opts.userPolicies] userId → tool_risk_policy, for the in-memory store
 * @param {boolean} [opts.cache]       false turns the in-memory store's cache and rate limit off
 */
function createRuntime(opts = {}) {
  const tools = opts.tools || createFinChatTools();
  const agentsById = new Map((opts.agents || []).map(a => [a.agentId, a]));
  // Grants follow the rule migration 067 seeded tool_permissions with: an
  // agent holds the tools of its configured domain (ToolRegistry.toolScope).
  const store = opts.store || createMemoryStore({
    agents: opts.agents || [],
    userPolicies: opts.userPolicies || {},
    cache: opts.cache !== false,
    grants: (agentId, toolName) => {
      const cfg = agentsById.get(agentId);
      if (!cfg) return false;
      return tools.scope(agentId, Array.isArray(cfg.tools) ? cfg.tools : null).has(toolName);
    }
  });
  const inference = opts.inference || createFinChatInference();
  const events = opts.events || createMemoryEvents({ onEvent: opts.onEvent });

  const set = {
    name: opts.name || 'runtime',
    store: ports.assertPort('store', store),
    inference: ports.assertPort('inference', inference),
    tools: ports.assertPort('tools', tools),
    events: ports.assertPort('events', events)
  };

  const core = () => require('../CognitiveCore');

  return {
    ports: set,
    store,
    events,
    /** Run one goal. Same options and result as CognitiveCore.run. */
    run(args) {
      return ports.withPorts(set, () => core().run({ userId: 'local', ...args }));
    },
    /** Continue a run parked on approval: { approvedTools, resumptionMessage, modifiedParameters }. */
    resume(executionId, resumeOpts = {}) {
      return ports.withPorts(set, () => core().resumeExecution(executionId, { userId: 'local', ...resumeOpts }));
    },
    /** Run any function with this runtime's ports in effect. */
    within(fn) { return ports.withPorts(set, fn); }
  };
}

module.exports = {
  createRuntime, createMemoryStore, createMemoryEvents, createToolProvider,
  withPorts: ports.withPorts, assertPort: ports.assertPort
};
