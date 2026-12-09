// tools/UseSkillTool.js — return an authored skill's instructions (Sprint AD, Phase 5).
//
// {"name": "portfolio-review"} → the skill's body. Only a skill this agent is
// shown (services/cognitive/skills.js: listed for the agent, and every tool it
// needs is one the agent holds) can be opened; asking for any other name gets
// the list of ones that can.
const { skillsFor } = require('../services/cognitive/skills');

function parseName(input) {
  let v = input;
  if (typeof v === 'string') {
    const s = v.trim();
    if (s.startsWith('{')) { try { v = JSON.parse(s); } catch { return s; } } else return s;
  }
  return v && typeof v === 'object' && typeof v.name === 'string' ? v.name.trim() : '';
}

async function execute(input, context = {}) {
  const name = parseName(input).toLowerCase();
  const visible = skillsFor(context.agentId || context.agentName, context.toolScope || []);
  const skill = visible.find(s => s.name === name);
  if (!skill) {
    return {
      error: name ? `No skill "${name}" is available to you.` : 'use_skill needs {"name": "<skill name>"}.',
      available: visible.map(s => s.name)
    };
  }
  return { skill: skill.name, tools: skill.tools, instructions: skill.body };
}

module.exports = { execute };
