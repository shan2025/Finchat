/* eslint-disable camelcase */

// Write down every tool grant (Sprint AD, Phase 4 — permissions that fail closed).
//
// Until now tool_permissions held only host-tool rows (migrations 026, 049).
// Every other tool was allowed because ToolManager.checkPermission read "no
// row" as "allowed", and a failed lookup as "allowed" too ("fail open for
// Sprint 1"). The grants existed only as that default. This migration writes
// them down, and the same change flips checkPermission to refuse when there is
// no row or the lookup fails.
//
// The rows are what agents are already SHOWN — ToolRegistry.toolScope(), which
// listTools() and the planner use — so nothing that works today stops working:
//   - an agent with a configured domain (agent_configs.tools) gets that domain
//     plus the always-available pair, search and wikipedia
//   - the orchestrator (plato), and any agent with no configured list, gets
//     every ordinary tool
//   - the system reading pair, file_read and glob, goes to plato and hopper, as
//     systemToolsFor() grants it
//   - host tools (bash, file_write, file_edit) are untouched: 026 and 049
//     already wrote those rows, and production refuses them regardless
//
// Only grants are inserted (allowed = 1). A missing row is now the denial.
// ON CONFLICT DO NOTHING keeps any row an operator already wrote by hand,
// including a deliberate allowed = 0.
//
// AFTER THIS MIGRATION, a new tool is refused to every agent until a migration
// grants it, and adding a tool to an agent's agent_configs.tools does nothing
// on its own. test/tool-grants.test.js fails on both.

// The ordinary (non-system) tools registered at the time of writing.
const ORDINARY_TOOLS = [
  'search', 'stocks', 'paper', 'resume', 'mission', 'applications', 'gmail', 'drive',
  'boards', 'portfolio', 'analytics', 'alerts', 'jobs', 'commodities', 'forex', 'fetch',
  'crawl', 'news', 'watchlist', 'notifications', 'system_status', 'neural_map',
  'apply_draft', 'wikipedia', 'reddit', 'quora', 'youtube', 'agent_reach', 'crypto',
  'signal', 'session', 'diagnostics'
];
const ALWAYS_AVAILABLE = ['search', 'wikipedia'];
const ADMIN_AGENT_ID = 'plato';
const SYSTEM_READ_GRANTS = [
  ['plato', 'file_read'], ['plato', 'glob'],
  ['hopper', 'file_read'], ['hopper', 'glob']
];

const values = (list) => list.map(t => `('${t}')`).join(', ');

exports.up = (pgm) => {
  // Agents with no agent_configs row count as unconfigured, like an empty list.
  pgm.sql(`
    INSERT INTO tool_permissions (permission_id, agent_id, tool_name, allowed)
    SELECT 'perm_' || a.agent_id || '_' || t.tool_name, a.agent_id, t.tool_name, 1
      FROM agents a
      LEFT JOIN agent_configs ac ON ac.agent_id = a.agent_id
      CROSS JOIN (VALUES ${values(ORDINARY_TOOLS)}) AS t(tool_name)
     WHERE a.agent_id = '${ADMIN_AGENT_ID}'
        OR ac.tools IS NULL
        OR jsonb_typeof(ac.tools) <> 'array'
        OR jsonb_array_length(ac.tools) = 0
        OR ac.tools @> to_jsonb(ARRAY[t.tool_name])
        OR t.tool_name IN (${ALWAYS_AVAILABLE.map(t => `'${t}'`).join(', ')})
    ON CONFLICT (agent_id, tool_name) DO NOTHING
  `);

  pgm.sql(`
    INSERT INTO tool_permissions (permission_id, agent_id, tool_name, allowed)
    SELECT 'perm_' || g.agent_id || '_' || g.tool_name, g.agent_id, g.tool_name, 1
      FROM (VALUES ${SYSTEM_READ_GRANTS.map(([a, t]) => `('${a}', '${t}')`).join(', ')}) AS g(agent_id, tool_name)
      JOIN agents a ON a.agent_id = g.agent_id
    ON CONFLICT (agent_id, tool_name) DO NOTHING
  `);
};

// Removes exactly the rows this migration could have written. Rows that already
// existed were left alone on the way up, and an operator's hand-written grant
// for one of these pairs is indistinguishable from ours — so down also removes
// those. Run it together with reverting checkPermission, or every agent loses
// every tool.
exports.down = (pgm) => {
  pgm.sql(`
    DELETE FROM tool_permissions
     WHERE allowed = 1
       AND permission_id = 'perm_' || agent_id || '_' || tool_name
       AND tool_name IN (${values(ORDINARY_TOOLS).replace(/[()]/g, '')})
  `);
  pgm.sql(`
    DELETE FROM tool_permissions
     WHERE allowed = 1 AND agent_id IN ('plato', 'hopper') AND tool_name IN ('file_read', 'glob')
  `);
};

exports.ORDINARY_TOOLS = ORDINARY_TOOLS;
