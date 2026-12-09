// test/skills.test.js — Sprint AD, Phase 5: authored skills.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { parseSkill, loadSkills, skillsFor, catalogue } = require('../services/cognitive/skills');
const { TOOLS, listTools, toolScope } = require('../services/cognitive/ToolRegistry');
const { agents } = require('../evals/agents.json');
const UseSkill = require('../tools/UseSkillTool');

const skills = loadSkills({ reload: true });

test.describe('every skill in backend/skills is valid', () => {
  const files = fs.readdirSync(path.join(__dirname, '..', 'skills')).filter(f => f.endsWith('.md') && f !== 'README.md');

  test('each file parses, so none was skipped', () => {
    assert.equal(skills.length, files.length, 'a skill file failed to parse — see the "skills: skipping" log');
  });

  for (const s of skills) {
    test(`${s.name}: its agents and tools exist, and some listed agent can use it`, () => {
      const known = new Set(agents.map(a => a.agentId));
      for (const a of s.agents) if (a !== '*') assert.ok(known.has(a), `${s.file}: unknown agent "${a}"`);
      for (const t of s.tools) assert.ok(TOOLS[t], `${s.file}: unknown tool "${t}"`);
      const usable = agents.filter(a => skillsFor(a.agentId, toolScope(a.agentId, a.tools), [s]).length);
      assert.ok(usable.length > 0, `${s.file}: no listed agent holds all of its tools, so nobody is ever shown it`);
    });

    test(`${s.name}: every tool the body names in backticks is in its tools list`, () => {
      const named = [...s.body.matchAll(/`([a-z_]+)`/g)].map(m => m[1]).filter(n => TOOLS[n]);
      for (const n of named) assert.ok(s.tools.includes(n), `${s.file} tells the agent to use "${n}" but does not list it`);
    });
  }
});

test.describe('parsing', () => {
  test('reads lists, strips comments and quotes', () => {
    const s = parseSkill('---\nname: demo-skill\ndescription: "Does a thing"\nagents: [nova, "rasha"]   # who\ntools: [search]\n---\nStep one.');
    assert.deepEqual([s.name, s.description, s.agents, s.tools, s.body], ['demo-skill', 'Does a thing', ['nova', 'rasha'], ['search'], 'Step one.']);
  });

  test('rejects a bad name, a missing description or an empty body', () => {
    assert.throws(() => parseSkill('---\nname: Bad Name\ndescription: x\n---\nbody'), /name must be/);
    assert.throws(() => parseSkill('---\nname: ok-name\n---\nbody'), /description is required/);
    assert.throws(() => parseSkill('---\nname: ok-name\ndescription: x\n---\n'), /body is empty/);
    assert.throws(() => parseSkill('no frontmatter'), /no frontmatter/);
  });
});

test.describe('who is shown what', () => {
  const demo = [
    parseSkill('---\nname: for-nova\ndescription: d\nagents: [nova]\ntools: [paper]\n---\nb'),
    parseSkill('---\nname: needs-gmail\ndescription: d\nagents: [*]\ntools: [gmail]\n---\nb'),
    parseSkill('---\nname: anyone\ndescription: d\nagents: [*]\ntools: []\n---\nb')
  ];

  test('an agent sees a skill only if listed and holding every tool it needs', () => {
    const names = (id, tools) => skillsFor(id, toolScope(id, tools), demo).map(s => s.name).sort();
    assert.deepEqual(names('nova', ['search', 'paper']), ['anyone', 'for-nova']);
    assert.deepEqual(names('rasha', ['search', 'gmail']), ['anyone', 'needs-gmail']);
    assert.deepEqual(names('aurelius', ['stocks']), ['anyone']);
  });

  test('use_skill lists the catalogue in its description, names and descriptions only', () => {
    const t = listTools({ agentId: 'atlas', agentTools: agents.find(a => a.agentId === 'atlas').tools }).find(x => x.name === 'use_skill');
    assert.ok(t, 'atlas has a skill, so use_skill is offered');
    assert.match(t.description, /"portfolio-review": /);
    assert.doesNotMatch(t.description, /RISK CONTRIBUTION/, 'the body stays out of the prompt until opened');
    assert.equal(catalogue([]), '');
  });

  test('use_skill is not offered to an agent with no skills', () => {
    const names = listTools({ agentId: 'aurelius', agentTools: ['stocks', 'search'] }).map(t => t.name);
    assert.ok(!names.includes('use_skill'));
  });
});

test.describe('the use_skill tool', () => {
  const atlas = agents.find(a => a.agentId === 'atlas');
  const ctx = { agentId: 'atlas', toolScope: [...toolScope('atlas', atlas.tools)] };

  test('returns the body of a skill the agent is shown', async () => {
    const out = await UseSkill.execute('{"name":"portfolio-review"}', ctx);
    assert.equal(out.skill, 'portfolio-review');
    assert.match(out.instructions, /RISK CONTRIBUTION/);
  });

  test('refuses a skill the agent is not shown, and lists the ones it is', async () => {
    const out = await UseSkill.execute({ name: 'job-hunt' }, ctx);
    assert.match(out.error, /No skill "job-hunt"/);
    assert.ok(out.available.includes('portfolio-review'));
    assert.ok(!out.available.includes('job-hunt'));
  });

  test('a delegated child with a narrower scope loses skills it can no longer carry out', async () => {
    const out = await UseSkill.execute({ name: 'portfolio-review' }, { agentId: 'atlas', toolScope: ['search', 'portfolio', 'use_skill'] });
    assert.match(out.error, /No skill/);
  });
});
