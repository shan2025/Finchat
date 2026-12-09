/* eslint-disable camelcase */

// user_mcp_servers — remote MCP servers a USER added for their own runs
// (Sprint AD, Phase 5 follow-up).
//
// Unlike mcp_servers (operator), these grant nothing through tool_permissions:
// a user server's tools exist only inside its owner's runs, for the agents the
// owner listed, and ToolManager checks ownership on every call. Their tool
// names are mcp__u_<label>__<tool>; operator ids cannot contain "_", so the
// two never collide. Trust is always "web". Risk is "external" (every call
// asks) unless the owner says the server only reads.
//
// Off unless the operator sets MCP_USER_SERVERS_ENABLED=true.
//
// auth_secret is sealed with services/secretBox.js. RLS ON with no policies,
// as migrations 023/024/038/066/071.

exports.up = (pgm) => {
  pgm.createTable('user_mcp_servers', {
    user_id: { type: 'text', notNull: true, references: 'users(user_id)', onDelete: 'CASCADE' },
    label: { type: 'text', notNull: true },
    url: { type: 'text', notNull: true },
    auth_header: { type: 'text' },
    auth_secret: { type: 'text' },
    enabled: { type: 'boolean', notNull: true, default: true },
    risk: { type: 'text', notNull: true, default: 'external', check: "risk IN ('read', 'external')" },
    agents: { type: 'jsonb', notNull: true, default: pgm.func("'[]'::jsonb") },
    tools_cache: { type: 'jsonb' },
    last_error: { type: 'text' },
    refreshed_at: { type: 'timestamptz' },
    created_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
    updated_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') }
  });
  pgm.addConstraint('user_mcp_servers', 'user_mcp_servers_pkey', { primaryKey: ['user_id', 'label'] });
  pgm.addConstraint('user_mcp_servers', 'user_mcp_servers_label_format', { check: "label ~ '^[a-z][a-z0-9]{1,23}$'" });
  pgm.sql('ALTER TABLE user_mcp_servers ENABLE ROW LEVEL SECURITY');
};

exports.down = (pgm) => {
  pgm.dropTable('user_mcp_servers');
};
