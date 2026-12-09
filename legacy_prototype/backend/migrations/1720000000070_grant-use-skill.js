/* eslint-disable camelcase */

// use_skill for every agent (Sprint AD, Phase 5 — authored skills).
//
// use_skill returns the instructions of a skill in backend/skills/ that the
// agent is already shown: a skill is shown only to the agents it lists, and
// only if the agent holds every tool it uses. So the grant opens nothing an
// agent could not already do; it is in ToolRegistry's UNIVERSAL_TOOLS, and
// the tool is hidden from an agent with no skills.

exports.up = (pgm) => {
  pgm.sql(`
    INSERT INTO tool_permissions (permission_id, agent_id, tool_name, allowed)
    SELECT 'perm_' || a.agent_id || '_use_skill', a.agent_id, 'use_skill', 1
      FROM agents a
    ON CONFLICT (agent_id, tool_name) DO NOTHING
  `);
};

exports.down = (pgm) => {
  pgm.sql(`DELETE FROM tool_permissions WHERE tool_name = 'use_skill' AND permission_id = 'perm_' || agent_id || '_use_skill'`);
};
