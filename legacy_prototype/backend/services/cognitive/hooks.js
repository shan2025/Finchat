// services/cognitive/hooks.js — extension points around the agent loop
// (Sprint AD, Phase 5).
//
// A hook is an object with any of four functions. Hooks run in registration
// order:
//
//   beforeTool(call, ctx)          → nothing | { deny: true, reason, code } | { input }
//   afterTool(call, outcome, ctx)  → nothing
//   beforeRespond(text, ctx)       → nothing | { text }
//   onComplete(execution, ctx)     → nothing | { ...fields merged into run()'s result }
//
// beforeTool sees every call the loop is about to make, after ToolManager's
// permission and approval checks have NOT yet run: a hook can refuse a call or
// rewrite its input, but it cannot grant anything — the rewritten call still
// goes through ToolManager. A beforeTool that throws refuses the call: a guard
// that broke must not wave calls through. The other three are observers or
// filters, and a hook that throws there is logged and skipped.
//
// What used to be inline in CognitiveCore now lives here as built-in hooks:
// the duplicate-call guard, BrainStream's tool pulses, the `using_tool`
// execution log, and Sentinel's audit record (it ran in PlatoOrchestrator, so
// only routed runs were audited; as a hook it covers every run).
//
// ctx, built by CognitiveCore for each call:
//   executionId, userId, agentName, goal, stepNumber, startedAtMs (t0),
//   tokensUsed()  — live token count, a function because it changes
//   source        — 'turn' (the model asked), 'plan' (a planned step) or
//                   'approved' (the call a person just approved)
//   why           — the model's stated reason, if any
//   priorCalls    — [{ tool, input }] already made this run, and already
//                   admitted this turn
//   logExtra      — fields added to this call's execution-log entry
//   logPhase(executionId, phase, stepNumber, content, startedAt)
//   outcome       — onComplete only: 'completed' or 'waiting'
const brainStream = require('./BrainStream');

const registered = [];

function registerHook(hook) {
  if (!hook || typeof hook !== 'object') throw new Error('registerHook: a hook is an object');
  if (!hook.name) throw new Error('registerHook: a hook needs a name');
  // Guards go ahead of every observer (hooks marked `observer: true`), so a
  // hook registered later can still refuse a call before it is reported as
  // started or logged as run.
  const firstObserver = hook.observer ? -1 : registered.findIndex(h => h.observer);
  if (firstObserver === -1) registered.push(hook);
  else registered.splice(firstObserver, 0, hook);
  return () => {
    const i = registered.indexOf(hook);
    if (i !== -1) registered.splice(i, 1);
  };
}

function listHooks() { return registered.map(h => h.name); }

async function beforeTool(call, ctx) {
  let current = { ...call };
  for (const hook of registered) {
    if (typeof hook.beforeTool !== 'function') continue;
    let r;
    try {
      r = await hook.beforeTool(current, ctx);
    } catch (err) {
      console.error(`hooks: beforeTool "${hook.name}" threw, refusing the call: ${err.message}`);
      return { deny: true, reason: `NOT RUN: a safety check failed (${hook.name}).`, code: `hook_error:${hook.name}`, by: hook.name };
    }
    if (!r) continue;
    if (r.deny) {
      return { deny: true, reason: r.reason || `NOT RUN: refused by ${hook.name}.`, code: r.code || hook.name, by: hook.name };
    }
    if (Object.prototype.hasOwnProperty.call(r, 'input')) current = { ...current, input: r.input };
  }
  return { allow: true, call: current };
}

async function afterTool(call, outcome, ctx) {
  for (const hook of registered) {
    if (typeof hook.afterTool !== 'function') continue;
    try { await hook.afterTool(call, outcome, ctx); } catch (err) {
      console.warn(`hooks: afterTool "${hook.name}" threw: ${err.message}`);
    }
  }
}

async function beforeRespond(text, ctx) {
  let current = text;
  for (const hook of registered) {
    if (typeof hook.beforeRespond !== 'function') continue;
    try {
      const r = await hook.beforeRespond(current, ctx);
      if (r && typeof r.text === 'string') current = r.text;
    } catch (err) {
      console.warn(`hooks: beforeRespond "${hook.name}" threw: ${err.message}`);
    }
  }
  return current;
}

async function onComplete(execution, ctx) {
  const merged = {};
  for (const hook of registered) {
    if (typeof hook.onComplete !== 'function') continue;
    try {
      const r = await hook.onComplete(execution, ctx);
      if (r && typeof r === 'object') Object.assign(merged, r);
    } catch (err) {
      console.warn(`hooks: onComplete "${hook.name}" threw: ${err.message}`);
    }
  }
  return merged;
}

// ── Built-in hooks ───────────────────────────────────────────────────────────

const normalise = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : JSON.stringify(v || ''));

/**
 * Loop guard: chat-tuned models sometimes re-call the same tool over and over
 * (burning the whole budget on "watchlist" ×5). A repeat of an earlier call —
 * this run, or this turn — or a fourth call to one tool gets a nudge instead
 * of a real execution. Only for calls the model asked for: a plan may call one
 * tool once per symbol, and an approved call is the person's decision.
 */
const duplicateCallGuard = {
  name: 'duplicate-call-guard',
  beforeTool(call, ctx) {
    if (ctx.source !== 'turn') return null;
    const earlier = (ctx.priorCalls || []).filter(c => c.tool === call.tool);
    const isDuplicate = earlier.some(c => normalise(c.input) === normalise(call.input));
    if (isDuplicate || earlier.length >= 3) {
      return {
        deny: true,
        code: 'duplicate_call_blocked',
        reason: `BLOCKED: you already called "${call.tool}" ${earlier.length}× this run — its result is above and will not change. Use it, call a DIFFERENT tool the goal requires, or respond now.`
      };
    }
    return null;
  }
};

/** BrainStream's live tool pulses. Registered after the guards, so a refused call never shows as started. */
const toolPulses = {
  name: 'brainstream-tool-pulses',
  observer: true,
  beforeTool(call, ctx) {
    brainStream.toolStart({
      executionId: ctx.executionId, userId: ctx.userId, tool: call.tool, input: call.input,
      why: ctx.why || null, atMs: Date.now() - ctx.startedAtMs
    });
    return null;
  },
  afterTool(call, outcome, ctx) {
    brainStream.toolEnd({
      executionId: ctx.executionId, userId: ctx.userId, tool: call.tool, input: call.input,
      why: ctx.why || null, error: outcome.error || undefined, durationMs: outcome.durationMs,
      atMs: Date.now() - ctx.startedAtMs, tokensUsed: ctx.tokensUsed ? ctx.tokensUsed() : undefined
    });
  }
};

/** The `using_tool` entry in execution_logs for every call that ran. */
const toolLog = {
  name: 'execution-log',
  observer: true,
  async afterTool(call, outcome, ctx) {
    if (typeof ctx.logPhase !== 'function') return;
    const content = outcome.thrown
      ? { tool: call.tool, input: call.input, error: outcome.error, ...(ctx.logExtra || {}) }
      : {
          tool: call.tool, input: call.input, output: outcome.output, cached: outcome.cached,
          durationMs: outcome.durationMs, callId: outcome.callId, ...(ctx.logExtra || {})
        };
    await ctx.logPhase(ctx.executionId, 'using_tool', ctx.stepNumber, content, outcome.startedAt || new Date());
  }
};

/**
 * Sentinel's audit record: a SHA-256 trace of the run, written to audit_logs.
 * The hash is returned on run()'s result as `auditTraceHash`, as
 * PlatoOrchestrator used to attach it.
 */
const sentinelAudit = {
  name: 'sentinel-audit',
  observer: true,
  async onComplete(execution, ctx) {
    // The runtime's event sink keeps the record (Sentinel's audit_logs by
    // default); a sink without audit keeps none.
    const events = require('./runtime/ports').events();
    if (typeof events.audit !== 'function') return {};
    const logged = await events.audit({
      executionId: ctx.executionId, response: ctx.response, agentName: ctx.agentName,
      userId: ctx.userId, goal: ctx.goal
    });
    return logged && logged.auditTraceHash ? { auditTraceHash: logged.auditTraceHash } : {};
  }
};

const BUILT_IN = [duplicateCallGuard, toolPulses, toolLog, sentinelAudit];
for (const hook of BUILT_IN) registerHook(hook);

module.exports = {
  registerHook, listHooks,
  beforeTool, afterTool, beforeRespond, onComplete,
  BUILT_IN, duplicateCallGuard, toolPulses, toolLog, sentinelAudit
};
