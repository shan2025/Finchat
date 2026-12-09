// test/tool-grants.test.js — since Sprint AD Phase 4 a tool runs only with a
// tool_permissions row, so every tool needs a grant written somewhere, and a
// grant must follow every change to what an agent is shown.
//
// Two ways to break this without noticing, both caught here:
//   1. Register a new tool. Every agent is refused it until a migration grants
//      it; the prompt shows it, every call fails.
//   2. Add a tool to an agent's agent_configs.tools in a migration (the habit
//      before Phase 4: `SET tools = tools || '["x"]'`). The agent is shown the
//      tool and refused it.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { TOOLS, ADVANCED_SYSTEM_TOOLS, toolScope } = require('../services/cognitive/ToolRegistry');
const seed = require('../migrations/1720000000067_seed-tool-permissions');

const MIGRATIONS = path.join(__dirname, '..', 'migrations');
const SEED_FILE = '1720000000067_seed-tool-permissions.js';
const files = fs.readdirSync(MIGRATIONS).filter(f => f.endsWith('.js')).sort();
const read = (f) => fs.readFileSync(path.join(MIGRATIONS, f), 'utf8');

describe('every registered tool is granted by a migration', () => {
  const grantingSources = files.filter(f => /INSERT INTO tool_permissions/.test(read(f))).map(read).join('\n');

  test('each tool name appears in a migration that writes tool_permissions', () => {
    const missing = Object.keys(TOOLS).filter(name => !grantingSources.includes(`'${name}'`));
    assert.deepEqual(missing, [],
      `no migration grants ${missing.join(', ')}. Permissions fail closed: add a migration that ` +
      'INSERTs tool_permissions rows for the agents that should hold it (see migration 067).');
  });

  test('the seed lists only ordinary tools that exist', () => {
    for (const name of seed.ORDINARY_TOOLS) {
      assert.ok(TOOLS[name], `migration 067 grants "${name}", which is not registered`);
      assert.ok(!ADVANCED_SYSTEM_TOOLS.has(name), `"${name}" is a system tool; 067 must not grant it to every agent`);
    }
  });
});

describe('a change to an agent\'s tools carries its grant', () => {
  test('migrations after 067 that change agent_configs.tools also write tool_permissions', () => {
    const later = files.filter(f => f > SEED_FILE);
    const offenders = later.filter(f => {
      const src = read(f);
      const changesTools = /agent_configs[\s\S]{0,400}\btools\b/.test(src) &&
        /(SET\s+tools\s*=|INSERT INTO agent_configs)/i.test(src);
      return changesTools && !/tool_permissions/.test(src);
    });
    assert.deepEqual(offenders, [],
      'these migrations change what an agent is shown without granting it — the agent will ' +
      'be offered tools it is refused');
  });
});

describe('the seed rule is the rule agents are shown by', () => {
  // migration 067's WHERE clause, restated, applied to the snapshot of
  // agent_configs the evals use. If this and toolScope disagree, an agent is
  // either shown a tool it is refused or holds one it is never shown.
  const SYSTEM_READ = { plato: ['file_read', 'glob'], hopper: ['file_read', 'glob'] };
  // Grants written by migrations after 067, per agent.
  const LATER_GRANTS = {
    plato: ['delegate'] // 069
  };
  const LATER_GRANTS_ALL = ['use_skill']; // 070
  function seededFor(agentId, tools) {
    const all = !Array.isArray(tools) || tools.length === 0 || agentId === 'plato';
    const granted = seed.ORDINARY_TOOLS.filter(t => all || tools.includes(t) || ['search', 'wikipedia'].includes(t));
    return new Set([...granted, ...(SYSTEM_READ[agentId] || []), ...(LATER_GRANTS[agentId] || []), ...LATER_GRANTS_ALL]);
  }

  const { agents } = require('../evals/agents.json');
  for (const a of agents) {
    test(`${a.agentId}: seeded grants equal its scope`, () => {
      assert.deepEqual([...seededFor(a.agentId, a.tools)].sort(), [...toolScope(a.agentId, a.tools)].sort());
    });
  }
});
