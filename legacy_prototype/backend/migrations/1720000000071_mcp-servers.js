/* eslint-disable camelcase */

// mcp_servers — remote MCP servers the OPERATOR configured (Sprint AD, Phase 5).
//
// Each enabled server's tools become FinChat tools named mcp__<server>__<tool>
// (services/mcp/). Who may use them is `agents`; saving a server writes one
// tool_permissions row per listed agent with the wildcard tool name
// mcp__<server>__*. trust and risk are the operator's call, never the
// server's: the defaults are the most careful ones, "web" and "external"
// (every call asks for approval).
//
// auth_secret is sealed with services/secretBox.js. RLS ON with no policies,
// as migrations 023/024/038/066: Supabase's anon and authenticated roles are
// denied outright; the backend connects as the owner.

exports.up = (pgm) => {
  pgm.createTable('mcp_servers', {
    server_id: { type: 'text', primaryKey: true },
    url: { type: 'text', notNull: true },
    auth_header: { type: 'text' },
    auth_secret: { type: 'text' },
    enabled: { type: 'boolean', notNull: true, default: true },
    trust: { type: 'text', notNull: true, default: 'web', check: "trust IN ('web', 'provider', 'account')" },
    risk: { type: 'text', notNull: true, default: 'external', check: "risk IN ('read', 'write_own', 'external', 'money')" },
    agents: { type: 'jsonb', notNull: true, default: pgm.func("'[]'::jsonb") },
    tool_allowlist: { type: 'jsonb' },
    rate_limit_per_minute: { type: 'integer', notNull: true, default: 30 },
    tools_cache: { type: 'jsonb' },
    last_error: { type: 'text' },
    refreshed_at: { type: 'timestamptz' },
    created_by: { type: 'text' },
    created_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
    updated_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') }
  });
  pgm.addConstraint('mcp_servers', 'mcp_servers_id_format', { check: "server_id ~ '^[a-z][a-z0-9]{1,23}$'" });
  pgm.sql('ALTER TABLE mcp_servers ENABLE ROW LEVEL SECURITY');
};

exports.down = (pgm) => {
  pgm.sql("DELETE FROM tool_permissions WHERE tool_name LIKE 'mcp\\_\\_%'");
  pgm.dropTable('mcp_servers');
};
