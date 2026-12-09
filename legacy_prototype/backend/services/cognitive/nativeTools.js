// services/cognitive/nativeTools.js — native tool calling (Sprint AD, Phase 1).
//
// The model used to choose a tool by writing {"action":"tool","tool":…} as text,
// which ReasoningEngine then parsed — one tool per turn, input as a loose
// string, and a family of salvage paths for every way that text came back
// malformed. Providers that support function calling are now handed the tools
// as definitions built from the registry's own inputSchemas, and answer with
// structured tool_calls, several per turn when the calls are independent.
//
// This module only translates. Which turns go native is CognitiveCore's call,
// and the JSON-action protocol stays as the fallback for any turn a
// tool-calling provider cannot serve.
const ports = require('./runtime/ports');

/** Pseudo-tool: the model asks the core to run PlanningEngine, as action "plan" does. */
const MAKE_PLAN = 'make_plan';

const MAKE_PLAN_DEFINITION = {
  type: 'function',
  function: {
    name: MAKE_PLAN,
    description: 'Ask for a multi-step research plan to be generated and run for you. Use only when the goal needs several sequential steps that depend on each other; for independent lookups, call the tools directly (several at once if useful).',
    parameters: { type: 'object', properties: {} }
  }
};

/** At most this many tool calls run from one turn; the rest are answered "not run". */
const MAX_CALLS_PER_TURN = 4;

// The same size policy as the JSON prompt's catalogue (ContextBuilder,
// CATALOGUE_COMPACT / CATALOGUE_MAX_CHARS), applied to the definitions: full
// while they are small, short form once they are not. Measured on the Phase 1
// eval gate: sent in full, Plato's definitions were 35k characters against the
// 4k the JSON prompt sent him, and median tokens per task doubled.
const DEFINITIONS_COMPACT = process.env.TOOL_CATALOGUE_COMPACT === '1';
const DEFINITIONS_MAX_CHARS = parseInt(process.env.TOOL_CATALOGUE_MAX_CHARS || '9000', 10);

// First sentence of a description, capped — the "what it does" without the
// "when to use it" coaching. Same cut as the compact JSON catalogue.
function firstSentence(text, cap = 150) {
  const s = String(text || '');
  const end = s.search(/\.\s/);
  const first = end > 0 ? s.slice(0, end + 1) : s;
  return first.length > cap ? `${first.slice(0, cap).trimEnd()}…` : first;
}

/**
 * The values a string parameter documents as "a | b | c (default x)" — how
 * twelve registry tools declare their `action` — as { values, fallback }.
 * Null when the description is not such a list.
 *
 * Measured on the Phase 1 gate: the short form dropped that description, so
 * `resume` reached Rasha as "Store, score, and tailor the user's resume." with
 * a bare `action: string`. She stopped calling {"action":"get"} and told users
 * nothing was stored. As an enum the list survives any compaction.
 */
function listedValues(spec) {
  if (!spec || spec.type !== 'string' || Array.isArray(spec.enum)) return null;
  const text = String(spec.description || '');
  if (!text.includes('|')) return null;
  const values = [...new Set(text.split('|').map(p => (p.trim().match(/^[a-z_]+/i) || [])[0]).filter(Boolean))];
  if (values.length < 2) return null;
  const fallback = (text.match(/\(default (\w+)\)/i) || [])[1] || null;
  return { values, fallback };
}

/**
 * A registry inputSchema as function-calling `parameters` (always an object
 * schema). Compact keeps what a call needs to be well-formed — names, types,
 * enums, required — and drops the per-parameter prose.
 */
function parametersOf(schema, { compact = false } = {}) {
  if (!schema || schema.type !== 'object') return { type: 'object', properties: {} };
  const props = {};
  for (const [k, v] of Object.entries(schema.properties || {})) {
    const listed = listedValues(v);
    if (!compact) { props[k] = listed ? { ...v, enum: listed.values } : v; continue; }
    const p = { type: v.type || 'string' };
    if (Array.isArray(v.enum)) p.enum = v.enum;
    if (listed) {
      p.enum = listed.values;
      if (listed.fallback) p.description = `default ${listed.fallback}`;
    }
    if (v.type === 'array' && v.items) p.items = { type: v.items.type || 'string' };
    props[k] = p;
  }
  return { type: 'object', properties: props, ...(Array.isArray(schema.required) && schema.required.length ? { required: schema.required } : {}) };
}

/**
 * The tools this agent may see, as OpenAI-style function definitions. Same
 * filter as the JSON prompt's catalogue (listTools), so the two protocols never
 * offer an agent different tools. Decided once per run — the definitions are
 * part of the cached prompt prefix, so they must not change between turns.
 */
function toolDefinitions({ allowWeb = true, agentId = null, agentTools = null, planning = true, maxChars = DEFINITIONS_MAX_CHARS } = {}) {
  const tools = ports.tools().list({ allowWeb, agentId, agentTools });
  const render = (compact) => tools.map(t => ({
    type: 'function',
    function: {
      name: t.name,
      description: compact ? firstSentence(t.description) : t.description,
      parameters: parametersOf(t.inputSchema, { compact })
    }
  }));
  let defs = DEFINITIONS_COMPACT ? render(true) : render(false);
  if (!DEFINITIONS_COMPACT && JSON.stringify(defs).length > maxChars) defs = render(true);
  return planning ? [...defs, MAKE_PLAN_DEFINITION] : defs;
}

/**
 * One native completion → the action shape CognitiveCore already handles,
 * extended with `calls` for parallel tool calls:
 *   { action: 'respond', response }
 *   { action: 'tool', calls: [{ id, tool, input }] }    input: JSON string, as the JSON protocol sends
 *   { action: 'plan', planCallId, droppedCalls }
 * Returns null when the completion has neither text nor tool calls — the
 * caller treats that as a failed native turn and falls back.
 */
function actionFromCompletion({ content, toolCalls }) {
  const text = typeof content === 'string' ? content.trim() : '';
  const calls = Array.isArray(toolCalls) ? toolCalls : [];

  if (calls.length === 0) {
    return text ? { thought: 'Answering directly.', action: 'respond', response: text } : null;
  }

  const toInput = (args) => (typeof args === 'string' ? args : JSON.stringify(args || {}));
  const plan = calls.find(c => c.name === MAKE_PLAN);
  if (plan) {
    // A plan replaces whatever else was asked for in the same turn: the planner
    // decides the steps. Those other calls still need an answer in the
    // transcript, so they are handed back as dropped.
    return {
      thought: text || 'Making a plan.',
      action: 'plan',
      planCallId: plan.id,
      droppedCalls: calls.filter(c => c !== plan).map(c => ({ id: c.id, tool: c.name, input: toInput(c.arguments) }))
    };
  }

  return {
    thought: text || `Calling ${calls.map(c => c.name).join(', ')}.`,
    action: 'tool',
    calls: calls.map(c => ({ id: c.id, tool: c.name, input: toInput(c.arguments) }))
  };
}

module.exports = { toolDefinitions, actionFromCompletion, parametersOf, listedValues, MAKE_PLAN, MAX_CALLS_PER_TURN };
