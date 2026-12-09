// services/mcp/servers.js — the operator's MCP server configuration
// (mcp_servers, migration 071).
//
// Saving a server also writes its grants: one tool_permissions row per listed
// agent, with the wildcard tool name `mcp__<server>__*`, which
// ToolManager.checkPermission honours for that server's tools. Permissions
// still fail closed: an agent not listed has no row and is refused. A row for
// an exact tool name (allowed = 0) beats the wildcard, so one tool of a server
// can be withheld by hand.
//
// The auth token is stored sealed (services/secretBox.js) and never returned
// by any read here.
const { query } = require('../../database');
const { seal, open } = require('../secretBox');
const names = require('./names');
const { TRUST_LEVELS, RISK_LEVELS } = require('./registry');

const HEADER_RE = /^[A-Za-z0-9-]{1,64}$/;

// A bare token sent as Authorization is a bearer token; anything with a scheme
// ("Basic …", "Bearer …") or in another header is sent exactly as stored.
function headerValue(header, token) {
  return header.toLowerCase() === 'authorization' && !/\s/.test(token) ? `Bearer ${token}` : token;
}

function rowToConfig(r) {
  let headers = {};
  if (r.auth_header && r.auth_secret) {
    try { headers = { [r.auth_header]: headerValue(r.auth_header, open(r.auth_secret)) }; } catch (err) {
      console.error(`mcp: cannot open the stored token for ${r.server_id}: ${err.message}`);
    }
  }
  return {
    id: r.server_id,
    url: r.url,
    headers,
    hasAuth: Boolean(r.auth_header && r.auth_secret),
    authHeader: r.auth_header || null,
    enabled: r.enabled !== false,
    trust: r.trust,
    risk: r.risk,
    agents: Array.isArray(r.agents) ? r.agents : [],
    toolAllowlist: Array.isArray(r.tool_allowlist) ? r.tool_allowlist : null,
    rateLimitPerMinute: r.rate_limit_per_minute,
    toolsCache: Array.isArray(r.tools_cache) ? r.tools_cache : [],
    lastError: r.last_error || null,
    refreshedAt: r.refreshed_at || null
  };
}

async function loadServers() {
  try {
    const res = await query('SELECT * FROM mcp_servers ORDER BY server_id');
    return res.rows.map(rowToConfig);
  } catch (err) {
    // Before migration 071 there is no table: no servers, not a crash.
    console.warn(`mcp: could not read mcp_servers (${err.message}); no MCP tools loaded`);
    return [];
  }
}

/** What the admin screen may see: everything but the token. */
function publicView(c) {
  return {
    id: c.id, url: c.url, enabled: c.enabled, trust: c.trust, risk: c.risk,
    agents: c.agents, toolAllowlist: c.toolAllowlist, rateLimitPerMinute: c.rateLimitPerMinute,
    hasAuth: c.hasAuth, authHeader: c.authHeader,
    tools: (c.toolsCache || []).map(t => ({ name: t.name, toolName: names.toolNameFor(c.id, t.name) })),
    lastError: c.lastError, refreshedAt: c.refreshedAt
  };
}

function validate(input) {
  const id = String(input.id || '').trim().toLowerCase();
  if (!names.SERVER_ID_RE.test(id)) throw new Error('id must be 2–24 lowercase letters or digits, starting with a letter');
  const { assertUrlAllowed } = require('./client');
  assertUrlAllowed(String(input.url || ''));
  const trust = input.trust || 'web';
  if (!TRUST_LEVELS.has(trust)) throw new Error(`trust must be one of ${[...TRUST_LEVELS].join(', ')}`);
  const risk = input.risk || 'external';
  if (!RISK_LEVELS.has(risk)) throw new Error(`risk must be one of ${[...RISK_LEVELS].join(', ')}`);
  const agents = Array.isArray(input.agents) ? [...new Set(input.agents.map(a => String(a).trim().toLowerCase()).filter(Boolean))] : [];
  const allow = Array.isArray(input.toolAllowlist) && input.toolAllowlist.length ? input.toolAllowlist.map(String) : null;
  const authHeader = input.authHeader ? String(input.authHeader).trim() : 'Authorization';
  if (authHeader && !HEADER_RE.test(authHeader)) throw new Error('authHeader must be a plain header name');
  const rate = input.rateLimitPerMinute == null ? 30 : Number(input.rateLimitPerMinute);
  if (!Number.isFinite(rate) || rate < 1 || rate > 600) throw new Error('rateLimitPerMinute must be 1–600');
  return { id, url: String(input.url).trim(), trust, risk, agents, allow, authHeader, rate, enabled: input.enabled !== false };
}

async function writeGrants(serverId, agents) {
  const wildcard = names.wildcardFor(serverId);
  await query('DELETE FROM tool_permissions WHERE tool_name = $1', [wildcard]);
  if (!agents.length) return;
  const all = agents.includes('*');
  await query(`
    INSERT INTO tool_permissions (permission_id, agent_id, tool_name, allowed)
    SELECT 'perm_' || a.agent_id || '_mcp_' || $1, a.agent_id, $2, 1
      FROM agents a
     WHERE $3::boolean OR a.agent_id = ANY($4)
    ON CONFLICT (agent_id, tool_name) DO UPDATE SET allowed = 1
  `, [serverId, wildcard, all, agents]);
}

/**
 * Create or update a server. `authToken`: a string sets it, '' clears it, and
 * leaving it out keeps the stored one.
 */
async function saveServer(input, { userId = null } = {}) {
  const v = validate(input);
  const tokenGiven = Object.prototype.hasOwnProperty.call(input, 'authToken') && input.authToken != null;
  const sealed = tokenGiven && input.authToken !== '' ? seal(String(input.authToken)) : null;
  await query(`
    INSERT INTO mcp_servers (server_id, url, auth_header, auth_secret, enabled, trust, risk, agents,
                             tool_allowlist, rate_limit_per_minute, created_by, updated_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10, $11, now())
    ON CONFLICT (server_id) DO UPDATE SET
      url = EXCLUDED.url,
      auth_header = EXCLUDED.auth_header,
      auth_secret = CASE WHEN $12::boolean THEN EXCLUDED.auth_secret ELSE mcp_servers.auth_secret END,
      enabled = EXCLUDED.enabled, trust = EXCLUDED.trust, risk = EXCLUDED.risk,
      agents = EXCLUDED.agents, tool_allowlist = EXCLUDED.tool_allowlist,
      rate_limit_per_minute = EXCLUDED.rate_limit_per_minute, updated_at = now()
  `, [v.id, v.url, v.authHeader, sealed, v.enabled, v.trust, v.risk, JSON.stringify(v.agents),
    v.allow ? JSON.stringify(v.allow) : null, v.rate, userId, tokenGiven]);
  await writeGrants(v.id, v.enabled ? v.agents : []);
  return v.id;
}

async function deleteServer(id) {
  await query('DELETE FROM tool_permissions WHERE tool_name = $1', [names.wildcardFor(id)]);
  await query('DELETE FROM mcp_servers WHERE server_id = $1', [id]);
}

async function saveDiscovery(id, { tools, error }) {
  try {
    if (tools) {
      await query(`UPDATE mcp_servers SET tools_cache = $1::jsonb, last_error = NULL, refreshed_at = now() WHERE server_id = $2`,
        [JSON.stringify(tools.map(t => ({ name: t.name, description: t.description || '', inputSchema: t.inputSchema || null }))), id]);
    } else {
      await query('UPDATE mcp_servers SET last_error = $1 WHERE server_id = $2', [String(error || 'unknown error').slice(0, 500), id]);
    }
  } catch (err) {
    console.warn(`mcp: could not save the tool list for ${id}: ${err.message}`);
  }
}

module.exports = { headerValue, loadServers, publicView, saveServer, deleteServer, saveDiscovery, validate, writeGrants };
