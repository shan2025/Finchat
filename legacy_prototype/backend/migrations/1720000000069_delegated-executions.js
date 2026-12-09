/* eslint-disable camelcase */

// Delegated runs (Sprint AD, Phase 5 — the `delegate` tool).
//
// executions.parent_execution_id has existed since migration 004 and was never
// written. CognitiveCore now sets it on a delegated run, linking it to the run
// that delegated it; this adds the index for "what did this run delegate".
//
// `delegate` goes to plato only. It starts another agent's run, which is a
// capability to hand out on purpose: ToolRegistry treats it as opt-in, so an
// agent gets it only by name in agent_configs.tools or by being the admin.
// A child never holds it (depth limit 1, enforced in ToolManager).

exports.up = (pgm) => {
  pgm.createIndex('executions', 'parent_execution_id', {
    name: 'executions_parent_execution_id_idx',
    where: 'parent_execution_id IS NOT NULL',
    ifNotExists: true
  });

  pgm.sql(`
    INSERT INTO tool_permissions (permission_id, agent_id, tool_name, allowed)
    SELECT 'perm_plato_delegate', a.agent_id, 'delegate', 1
      FROM agents a WHERE a.agent_id = 'plato'
    ON CONFLICT (agent_id, tool_name) DO NOTHING
  `);
};

exports.down = (pgm) => {
  pgm.sql(`DELETE FROM tool_permissions WHERE permission_id = 'perm_plato_delegate'`);
  pgm.dropIndex('executions', 'parent_execution_id', { name: 'executions_parent_execution_id_idx', ifExists: true });
};
