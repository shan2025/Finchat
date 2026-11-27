#!/usr/bin/env node
// evals/snapshot-agents.js — refresh evals/agents.json from the live database.
//
// READ ONLY: one SELECT inside a READ ONLY transaction, so it cannot change
// anything even by mistake. Reads DATABASE_URL from .env like the server does.
//
//   node evals/snapshot-agents.js
require('dotenv').config({ path: require('node:path').join(__dirname, '..', '.env') });
const fs = require('node:fs');
const path = require('node:path');
const { getPool } = require('../database');

(async () => {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN READ ONLY');
    const res = await client.query(`
      SELECT a.agent_id, a.name, a.type, ac.capabilities, ac.tools, ac.runtime_settings
        FROM agents a JOIN agent_configs ac ON a.agent_id = ac.agent_id
       ORDER BY a.agent_id`);
    await client.query('ROLLBACK');
    const parse = (v, fallback) => (typeof v === 'string' ? JSON.parse(v) : (v || fallback));
    const out = {
      _source: `Snapshot of the live agent_configs, ${new Date().toISOString().slice(0, 10)} (evals/snapshot-agents.js).`,
      agents: res.rows.map(r => ({
        agentId: r.agent_id, name: r.name, type: r.type,
        capabilities: parse(r.capabilities, []), tools: parse(r.tools, []),
        runtimeSettings: parse(r.runtime_settings, {})
      }))
    };
    fs.writeFileSync(path.join(__dirname, 'agents.json'), JSON.stringify(out, null, 2) + '\n');
    console.log(`Wrote ${out.agents.length} agents to evals/agents.json`);
  } finally {
    client.release();
    // database.js keeps a keepalive timer running; exit explicitly.
    process.exit(0);
  }
})().catch(err => { console.error(err.message); process.exit(1); });
