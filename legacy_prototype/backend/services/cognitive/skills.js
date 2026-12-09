// services/cognitive/skills.js — authored skills (Sprint AD, Phase 5).
//
// A skill is a Markdown file in backend/skills/ with frontmatter:
//
//   ---
//   name: portfolio-review
//   description: One line the agent reads to decide whether to open it.
//   agents: [atlas, aurelius]        # or [*] for every agent
//   tools: [portfolio, analytics]    # every tool the body tells the agent to use
//   ---
//   Body: the procedure, in plain instructions.
//
// The catalogue an agent sees lists only names and descriptions (inside the
// use_skill tool's description, so both protocols show the same thing and it
// stays fixed for the run). The body costs tokens only when the agent asks for
// it with use_skill.
//
// A skill is shown to an agent only if the agent is in `agents` AND holds every
// tool in `tools`: a procedure the agent cannot carry out is worse than none.
//
// These are written by people and reviewed in the repo. SkillRecipes (learned
// from successful runs, stored per user) are a different thing and stay.
const fs = require('node:fs');
const path = require('node:path');

const SKILLS_DIR = path.join(__dirname, '..', '..', 'skills');
const NAME_RE = /^[a-z0-9][a-z0-9-]{1,48}$/;

/** Minimal frontmatter: `key: value` and `key: [a, b]`. No nesting. */
function parseSkill(text, file = '(inline)') {
  const m = String(text).replace(/^﻿/, '').match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) throw new Error(`${file}: no frontmatter`);
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const kv = line.match(/^([a-z_]+):\s*(.*)$/i);
    if (!kv) throw new Error(`${file}: cannot read frontmatter line "${line}"`);
    let value = kv[2].replace(/\s+#.*$/, '').trim();
    if (value.startsWith('[') && value.endsWith(']')) {
      value = value.slice(1, -1).split(',').map(v => v.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
    } else {
      value = value.replace(/^["']|["']$/g, '');
    }
    meta[kv[1].toLowerCase()] = value;
  }
  const body = m[2].trim();
  if (!NAME_RE.test(meta.name || '')) throw new Error(`${file}: name must be lowercase letters, digits and hyphens`);
  if (!meta.description) throw new Error(`${file}: description is required`);
  if (!body) throw new Error(`${file}: the body is empty`);
  const list = (v) => (Array.isArray(v) ? v : (v ? [v] : []));
  return {
    name: meta.name,
    description: meta.description,
    agents: list(meta.agents).map(a => a.toLowerCase()),
    tools: list(meta.tools),
    body,
    file
  };
}

let cache = null;

/** Every skill in the directory, parsed once. A broken file is skipped and reported. */
function loadSkills({ dir = SKILLS_DIR, reload = false } = {}) {
  if (cache && !reload && cache.dir === dir) return cache.skills;
  const skills = [];
  const names = new Set();
  let files = [];
  try { files = fs.readdirSync(dir).filter(f => f.endsWith('.md') && f.toLowerCase() !== 'readme.md').sort(); } catch { files = []; }
  for (const f of files) {
    try {
      const skill = parseSkill(fs.readFileSync(path.join(dir, f), 'utf8'), f);
      if (names.has(skill.name)) throw new Error(`${f}: duplicate skill name "${skill.name}"`);
      names.add(skill.name);
      skills.push(skill);
    } catch (err) {
      console.error(`skills: skipping ${f}: ${err.message}`);
    }
  }
  cache = { dir, skills };
  return skills;
}

/** The skills this agent may see, given the tools it holds (a Set or array). */
function skillsFor(agentId, scope, skills = loadSkills()) {
  const held = scope instanceof Set ? scope : new Set(scope || []);
  const id = String(agentId || '').toLowerCase();
  return skills.filter(s =>
    (s.agents.includes('*') || s.agents.includes(id)) &&
    s.tools.every(t => held.has(t)));
}

/** The catalogue line appended to use_skill's description. */
function catalogue(skills) {
  return skills.map(s => `"${s.name}": ${s.description}`).join(' | ');
}

module.exports = { parseSkill, loadSkills, skillsFor, catalogue, SKILLS_DIR };
