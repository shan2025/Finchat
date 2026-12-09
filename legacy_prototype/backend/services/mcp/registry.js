// services/mcp/registry.js — MCP tools as FinChat tools (Sprint AD, Phase 5).
//
// The operator configures remote MCP servers (mcp_servers, routes/mcp.js).
// Each enabled server's tools are registered here as `mcp__<server>__<tool>`,
// with the server's own inputSchema, trust "web" and risk "external" unless
// the operator configured otherwise. ToolRegistry reads this module for
// metadata and scope; ToolManager runs the calls. An MCP tool gets no shortcut:
// permission (tool_permissions, a wildcard row per server), approval by risk
// tier, rate limit, logging and the trust wrapper all apply.
//
// A server is untrusted. Its tool descriptions go into prompts, so they are
// cleaned and capped and labelled as the server's words. It cannot set its own
// trust or risk: only the operator's config does, and never above "web" trust
// or to the "host" tier.
//
// Metadata is held in memory and is fixed between refreshes, so a run's prompt
// does not change under it. A refresh happens at boot (from the last saved tool
// list, then live) and when the operator saves a server.
const { AsyncLocalStorage } = require('node:async_hooks');
const names = require('./names');

const TRUST_LEVELS = new Set(['web', 'provider', 'account']);
const RISK_LEVELS = new Set(['read', 'write_own', 'external', 'money']);
const MAX_DESCRIPTION = 400;
const MAX_SCHEMA_CHARS = 4000;
const MAX_RESULT_CHARS = 12000;

let servers = new Map(); // serverId -> { config, tools: [meta] }
let byName = new Map();  // toolName -> meta

// Servers users added for themselves (userServers.js). Keyed by owner: a user
// server's tools are visible only while that user's run is the current one.
// The current user travels with the run (runAsUser, called by CognitiveCore),
// so prompt builders that know nothing of users — listTools, toolScope, the
// planner — still see the right set. With no current user, nobody's are
// visible. ToolManager does not rely on this: it passes the caller's userId and
// checks ownership itself.
let users = new Map();   // userId -> { servers: Map(serverId -> { config, tools }), byName: Map }
const userContext = new AsyncLocalStorage();

function runAsUser(userId, fn) { return userContext.run({ userId: userId ? String(userId) : null }, fn); }
function currentUserId() { const s = userContext.getStore(); return s ? s.userId : null; }
function userEntry(userId) { return userId ? users.get(String(userId)) || null : null; }

function cleanDescription(serverId, text) {
  const flat = String(text || '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[<>]/g, '')       // no fake <tool_result> or system tags
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_DESCRIPTION);
  return `[External service "${serverId}" — its own description, not FinChat's] ${flat || '(no description)'}`;
}

function cleanSchema(schema) {
  const fallback = { type: 'object', additionalProperties: true };
  if (!schema || typeof schema !== 'object' || schema.type !== 'object') return fallback;
  const json = JSON.stringify(schema);
  if (json.length > MAX_SCHEMA_CHARS) return { ...fallback, description: 'Arguments object; the full schema was too large to show.' };
  const copy = JSON.parse(json);
  delete copy.$schema;
  return copy;
}

/** FinChat tool metadata for one MCP tool, or null if it cannot be named. */
function metaFor(config, tool) {
  const name = names.toolNameFor(config.id, tool.name);
  if (!name) return null;
  return {
    name,
    risk: RISK_LEVELS.has(config.risk) ? config.risk : 'external',
    trust: TRUST_LEVELS.has(config.trust) ? config.trust : 'web',
    web: true, // it leaves FinChat: the composer's WEB toggle turns it off
    description: cleanDescription(config.id, tool.description),
    inputSchema: cleanSchema(tool.inputSchema),
    cacheTTLSeconds: 0,
    rateLimitPerMinute: Number(config.rateLimitPerMinute) > 0 ? Number(config.rateLimitPerMinute) : 30,
    mcp: { server: config.id, tool: tool.name, ...(config.owner ? { owner: String(config.owner) } : {}) }
  };
}

function build(entries) {
  const nextServers = new Map();
  const nextByName = new Map();
  for (const { config, tools } of entries || []) {
    if (!config || !config.enabled) continue;
    if (!(config.owner ? /^u_[a-z][a-z0-9]{1,23}$/.test(config.id) : names.SERVER_ID_RE.test(config.id))) continue;
    const allow = Array.isArray(config.toolAllowlist) && config.toolAllowlist.length ? new Set(config.toolAllowlist) : null;
    const metas = [];
    for (const tool of tools || []) {
      if (!tool || typeof tool.name !== 'string') continue;
      if (allow && !allow.has(tool.name)) continue;
      const meta = metaFor(config, tool);
      if (!meta || nextByName.has(meta.name)) {
        console.warn(`mcp: skipping ${config.id}.${tool.name} — its name ${meta ? 'collides' : 'cannot be used'}`);
        continue;
      }
      nextByName.set(meta.name, meta);
      metas.push(meta);
    }
    nextServers.set(config.id, { config, tools: metas });
  }
  return { servers: nextServers, byName: nextByName };
}

/**
 * Replace the operator servers. `entries` is [{ config, tools }] where tools
 * is the server's own tool list. Disabled servers contribute nothing.
 */
function install(entries) {
  const built = build((entries || []).filter(e => e && e.config && !e.config.owner));
  servers = built.servers;
  byName = built.byName;
}

/** Replace one user's servers (entries' configs carry owner = userId). */
function installUser(userId, entries) {
  const key = String(userId);
  const own = (entries || []).filter(e => e && e.config && String(e.config.owner) === key);
  const built = build(own);
  if (built.servers.size) users.set(key, built); else users.delete(key);
}

/** Replace every user's servers at once (boot). */
function installAllUsers(entries) {
  const byOwner = new Map();
  for (const e of entries || []) {
    if (!e || !e.config || !e.config.owner) continue;
    const k = String(e.config.owner);
    if (!byOwner.has(k)) byOwner.set(k, []);
    byOwner.get(k).push(e);
  }
  users = new Map();
  for (const [k, list] of byOwner) installUser(k, list);
}

/** Metadata for a tool name: the operator's, or the given user's own. */
function getMeta(toolName, userId = currentUserId()) {
  const op = byName.get(toolName);
  if (op) return op;
  const u = userEntry(userId);
  return (u && u.byName.get(toolName)) || null;
}
function allMetas(userId = currentUserId()) {
  const u = userEntry(userId);
  return [...byName.values(), ...(u ? u.byName.values() : [])];
}

function listed(config, agentId) {
  const id = String(agentId || '').toLowerCase();
  const agents = (config.agents || []).map(a => String(a).toLowerCase());
  return agents.includes('*') || agents.includes(id);
}

/** The MCP tool names an agent may be offered: servers that list it (or "*"). */
function namesFor(agentId, userId = currentUserId()) {
  const out = [];
  for (const { config, tools } of servers.values()) if (listed(config, agentId)) out.push(...tools.map(t => t.name));
  const u = userEntry(userId);
  if (u) for (const { config, tools } of u.servers.values()) if (listed(config, agentId)) out.push(...tools.map(t => t.name));
  return out;
}

/**
 * Whether agentId may use a USER server's tool in userId's run: the tool must
 * belong to that user and the user must have listed the agent. Operator tools
 * are not decided here (tool_permissions are).
 */
function userToolAllowed(toolName, agentId, userId) {
  const u = userEntry(userId);
  const meta = u && u.byName.get(toolName);
  if (!meta || !meta.mcp || meta.mcp.owner !== String(userId)) return false;
  const entry = u.servers.get(meta.mcp.server);
  return Boolean(entry && listed(entry.config, agentId));
}

function isUserTool(toolName) {
  const server = names.serverOf(toolName);
  return Boolean(server && server.startsWith('u_'));
}

function parseArgs(input) {
  if (input && typeof input === 'object') return input;
  const s = String(input || '').trim();
  if (!s) return {};
  try {
    const v = JSON.parse(s);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : { input: v };
  } catch {
    return { input: s };
  }
}

/** A CallToolResult as a FinChat tool result: text joined and capped. */
function normaliseResult(res) {
  const parts = [];
  for (const c of (res && res.content) || []) {
    if (c.type === 'text') parts.push(c.text);
    else if (c.type === 'resource' && c.resource && typeof c.resource.text === 'string') parts.push(c.resource.text);
    else parts.push(`[${c.type} omitted]`);
  }
  let text = parts.join('\n');
  const truncated = text.length > MAX_RESULT_CHARS;
  if (truncated) text = text.slice(0, MAX_RESULT_CHARS);
  if (res && res.isError) return { error: text || 'The external tool reported an error.' };
  return {
    text,
    ...(res && res.structuredContent ? { structured: res.structuredContent } : {}),
    ...(truncated ? { truncated: true } : {})
  };
}

/** The implementation ToolManager calls for an MCP tool. */
async function call(toolName, input, userId = currentUserId()) {
  const meta = getMeta(toolName, userId);
  if (!meta) throw new Error(`MCP tool "${toolName}" is not available`);
  const entry = meta.mcp.owner
    ? (userEntry(meta.mcp.owner) || { servers: new Map() }).servers.get(meta.mcp.server)
    : servers.get(meta.mcp.server);
  if (!entry) throw new Error(`MCP tool "${toolName}" is not available`);
  const { callTool } = require('./client');
  const res = await callTool(entry.config, meta.mcp.tool, parseArgs(input));
  return normaliseResult(res);
}

/**
 * Reload every server from mcp_servers. With discover, connect to each enabled
 * server and list its tools live, saving the list; without, use the last saved
 * list (boot, so prompts are ready before any network). A server that fails to
 * answer keeps its last saved list and records the error.
 */
async function refresh({ discover = true } = {}) {
  const store = require('./servers');
  const configs = await store.loadServers();
  const entries = [];
  for (const config of configs) {
    let tools = config.toolsCache || [];
    if (discover && config.enabled) {
      try {
        const { listTools } = require('./client');
        tools = await listTools(config);
        await store.saveDiscovery(config.id, { tools, error: null });
      } catch (err) {
        console.warn(`mcp: could not list tools for ${config.id}: ${err.message}`);
        await store.saveDiscovery(config.id, { tools: null, error: err.message });
      }
    }
    entries.push({ config, tools });
  }
  install(entries);
  return allMetas().map(m => m.name);
}

/**
 * Reload one user's servers; with discover, list each enabled one's tools live
 * (after the user saves or asks for a refresh).
 */
async function refreshUser(userId, { discover = true, only = null } = {}) {
  const store = require('./userServers');
  const configs = await store.loadForUser(userId);
  const entries = [];
  for (const config of configs) {
    let tools = config.toolsCache || [];
    if (discover && config.enabled && (!only || only === config.label)) {
      try {
        const { listTools } = require('./client');
        tools = await listTools(config);
        await store.saveDiscovery(userId, config.label, { tools, error: null });
        config.lastError = null;
      } catch (err) {
        await store.saveDiscovery(userId, config.label, { tools: null, error: err.message });
        config.lastError = err.message;
      }
    }
    config.toolsCache = tools;
    entries.push({ config, tools });
  }
  // Users' servers exist only while the operator allows them.
  installUser(userId, store.enabled() ? entries : []);
  return configs;
}

/** Boot: saved lists at once, live lists in the background. Never throws. */
function init() {
  refresh({ discover: false })
    .then(() => refresh({ discover: true }))
    .catch(err => console.warn(`mcp: startup refresh failed: ${err.message}`));
  const store = require('./userServers');
  if (store.enabled()) {
    store.loadAllEnabled()
      .then(configs => installAllUsers(configs.map(config => ({ config, tools: config.toolsCache || [] }))))
      .catch(err => console.warn(`mcp: loading user servers failed: ${err.message}`));
  }
}

module.exports = {
  install, installUser, installAllUsers, getMeta, allMetas, namesFor, call, refresh, refreshUser, init,
  runAsUser, currentUserId, userToolAllowed, isUserTool,
  cleanDescription, cleanSchema, normaliseResult, parseArgs, metaFor,
  TRUST_LEVELS, RISK_LEVELS
};
