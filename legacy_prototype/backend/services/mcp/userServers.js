// services/mcp/userServers.js — MCP servers a user added for their own runs
// (user_mcp_servers, migration 072).
//
// The operator decides whether users may add servers at all
// (MCP_USER_SERVERS_ENABLED=true) and how many (MCP_USER_SERVERS_MAX, default 5).
// Everything else the operator's own servers get applies here too: the URL
// rules and connect-time address check (client.js), cleaned descriptions,
// approval by risk tier, rate limits, logging. What a user cannot do:
//   - raise trust: a user server's results are always "web";
//   - grant anything to anyone else: its tools exist only in its owner's runs;
//   - pick a tier other than "external" (every call asks) or "read" (runs
//     unasked; the owner's own call that the server only looks things up).
// The token is sealed (secretBox) and never returned.
const { query } = require('../../database');
const { seal, open } = require('../secretBox');
const names = require('./names');
const { headerValue } = require('./servers');

const LABEL_RE = names.SERVER_ID_RE;
const USER_RISKS = new Set(['read', 'external']);
const HEADER_RE = /^[A-Za-z0-9-]{1,64}$/;

function enabled() { return String(process.env.MCP_USER_SERVERS_ENABLED || '').toLowerCase() === 'true'; }
function maxPerUser() { return Math.max(0, parseInt(process.env.MCP_USER_SERVERS_MAX, 10) || 5); }

/** The id a user server's tools are named under: mcp__u_<label>__<tool>. */
function serverIdFor(label) { return `u_${label}`; }

function rowToConfig(r) {
  let headers = {};
  if (r.auth_header && r.auth_secret) {
    try { headers = { [r.auth_header]: headerValue(r.auth_header, open(r.auth_secret)) }; } catch (err) {
      console.error(`mcp: cannot open the stored token for a user server (${r.label}): ${err.message}`);
    }
  }
  return {
    id: serverIdFor(r.label),
    // One connection per user and server: two users' "notion" are different servers.
    key: `user:${r.user_id}:${r.label}`,
    owner: r.user_id,
    label: r.label,
    url: r.url,
    headers,
    hasAuth: Boolean(r.auth_header && r.auth_secret),
    authHeader: r.auth_header || null,
    enabled: r.enabled !== false,
    trust: 'web',
    risk: USER_RISKS.has(r.risk) ? r.risk : 'external',
    agents: Array.isArray(r.agents) ? r.agents : [],
    toolAllowlist: null,
    rateLimitPerMinute: 30,
    toolsCache: Array.isArray(r.tools_cache) ? r.tools_cache : [],
    lastError: r.last_error || null,
    refreshedAt: r.refreshed_at || null
  };
}

async function loadForUser(userId) {
  try {
    const res = await query('SELECT * FROM user_mcp_servers WHERE user_id = $1 ORDER BY label', [userId]);
    return res.rows.map(rowToConfig);
  } catch (err) {
    console.warn(`mcp: could not read user_mcp_servers (${err.message})`);
    return [];
  }
}

/** Every enabled user server, for boot. Saved tool lists only; no network. */
async function loadAllEnabled() {
  try {
    const res = await query('SELECT * FROM user_mcp_servers WHERE enabled = true ORDER BY user_id, label');
    return res.rows.map(rowToConfig);
  } catch (err) {
    console.warn(`mcp: could not read user_mcp_servers (${err.message}); no user MCP tools loaded`);
    return [];
  }
}

function publicView(c) {
  return {
    label: c.label, url: c.url, enabled: c.enabled, risk: c.risk, agents: c.agents,
    hasAuth: c.hasAuth, authHeader: c.authHeader,
    tools: (c.toolsCache || []).map(t => ({ name: t.name, toolName: names.toolNameFor(c.id, t.name), description: String(t.description || '').slice(0, 200) })),
    lastError: c.lastError, refreshedAt: c.refreshedAt
  };
}

function validate(input) {
  const label = String(input.label || '').trim().toLowerCase();
  if (!LABEL_RE.test(label)) throw new Error('name must be 2–24 lowercase letters or digits, starting with a letter');
  const { assertUrlAllowed } = require('./client');
  assertUrlAllowed(String(input.url || ''));
  const risk = input.risk || 'external';
  if (!USER_RISKS.has(risk)) throw new Error('risk must be "external" (ask every time) or "read" (it only looks things up)');
  const agents = Array.isArray(input.agents)
    ? [...new Set(input.agents.map(a => String(a).trim().toLowerCase()).filter(a => /^[a-z][a-z0-9_-]{0,40}$/.test(a) || a === '*'))]
    : [];
  const authHeader = input.authHeader ? String(input.authHeader).trim() : 'Authorization';
  if (!HEADER_RE.test(authHeader)) throw new Error('authHeader must be a plain header name');
  return { label, url: String(input.url).trim(), risk, agents, authHeader, enabled: input.enabled !== false };
}

/** Create or update one of the user's servers. authToken: string sets, '' clears, omitted keeps. */
async function saveForUser(userId, input) {
  if (!enabled()) throw new Error('Your administrator has not enabled personal MCP servers');
  const v = validate(input);
  const existing = await query('SELECT label FROM user_mcp_servers WHERE user_id = $1', [userId]);
  const labels = new Set(existing.rows.map(r => r.label));
  if (!labels.has(v.label) && labels.size >= maxPerUser()) throw new Error(`You can add at most ${maxPerUser()} MCP servers`);
  const tokenGiven = Object.prototype.hasOwnProperty.call(input, 'authToken') && input.authToken != null;
  const sealed = tokenGiven && input.authToken !== '' ? seal(String(input.authToken)) : null;
  await query(`
    INSERT INTO user_mcp_servers (user_id, label, url, auth_header, auth_secret, enabled, risk, agents, updated_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, now())
    ON CONFLICT (user_id, label) DO UPDATE SET
      url = EXCLUDED.url,
      auth_header = EXCLUDED.auth_header,
      auth_secret = CASE WHEN $9::boolean THEN EXCLUDED.auth_secret ELSE user_mcp_servers.auth_secret END,
      enabled = EXCLUDED.enabled, risk = EXCLUDED.risk, agents = EXCLUDED.agents, updated_at = now()
  `, [userId, v.label, v.url, v.authHeader, sealed, v.enabled, v.risk, JSON.stringify(v.agents), tokenGiven]);
  return v.label;
}

async function deleteForUser(userId, label) {
  await query('DELETE FROM user_mcp_servers WHERE user_id = $1 AND label = $2', [userId, label]);
}

async function saveDiscovery(userId, label, { tools, error }) {
  try {
    if (tools) {
      await query(`UPDATE user_mcp_servers SET tools_cache = $1::jsonb, last_error = NULL, refreshed_at = now() WHERE user_id = $2 AND label = $3`,
        [JSON.stringify(tools.map(t => ({ name: t.name, description: t.description || '', inputSchema: t.inputSchema || null }))), userId, label]);
    } else {
      await query('UPDATE user_mcp_servers SET last_error = $1, refreshed_at = now() WHERE user_id = $2 AND label = $3',
        [String(error || 'unknown error').slice(0, 500), userId, label]);
    }
  } catch (err) {
    console.warn(`mcp: could not save a user server's tool list: ${err.message}`);
  }
}

module.exports = {
  enabled, maxPerUser, serverIdFor, rowToConfig, loadForUser, loadAllEnabled, publicView,
  validate, saveForUser, deleteForUser, saveDiscovery, USER_RISKS
};
