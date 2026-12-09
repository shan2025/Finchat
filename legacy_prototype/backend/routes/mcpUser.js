// routes/mcpUser.js — a user's own remote MCP servers (Sprint AD, Phase 5).
//
// Only when the operator set MCP_USER_SERVERS_ENABLED=true. A user sees and
// changes only their own servers; their tools appear only in their own runs.
//
//   GET    /api/mcp/servers                 { enabled, max, servers } (no tokens)
//   PUT    /api/mcp/servers/:label          create or update, then list its tools live
//   POST   /api/mcp/servers/:label/refresh  list its tools again
//   DELETE /api/mcp/servers/:label          remove it
const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middleware/auth');
const store = require('../services/mcp/userServers');
const registry = require('../services/mcp/registry');

router.use(requireAuth);

const uid = (req) => req.user.id;

async function view(userId) {
  const configs = await store.loadForUser(userId);
  const live = new Set(registry.allMetas(userId).filter(m => m.mcp && m.mcp.owner === String(userId)).map(m => m.name));
  return {
    enabled: store.enabled(),
    max: store.maxPerUser(),
    servers: configs.map(c => {
      const v = store.publicView(c);
      v.tools = v.tools.map(t => ({ ...t, live: live.has(t.toolName) }));
      return v;
    })
  };
}

router.get('/servers', async (req, res) => {
  try { res.json(await view(uid(req))); } catch (err) {
    console.error('User MCP list error:', err);
    res.status(500).json({ error: 'Failed to load your MCP servers' });
  }
});

router.put('/servers/:label', async (req, res) => {
  const userId = uid(req);
  let label;
  try {
    label = await store.saveForUser(userId, { ...(req.body || {}), label: req.params.label });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  try {
    await require('../services/mcp/client').drop(`user:${userId}:${label}`);
    await registry.refreshUser(userId, { discover: true, only: label });
    res.json(await view(userId));
  } catch (err) {
    console.error('User MCP refresh error:', err);
    res.status(500).json({ error: 'Saved, but listing its tools failed', details: err.message });
  }
});

router.post('/servers/:label/refresh', async (req, res) => {
  const userId = uid(req);
  try {
    if (!store.enabled()) return res.status(403).json({ error: 'Your administrator has not enabled personal MCP servers' });
    await registry.refreshUser(userId, { discover: true, only: String(req.params.label).toLowerCase() });
    res.json(await view(userId));
  } catch (err) {
    res.status(500).json({ error: 'Refresh failed', details: err.message });
  }
});

router.delete('/servers/:label', async (req, res) => {
  const userId = uid(req);
  const label = String(req.params.label).toLowerCase();
  try {
    await store.deleteForUser(userId, label);
    await require('../services/mcp/client').drop(`user:${userId}:${label}`);
    await registry.refreshUser(userId, { discover: false });
    res.json(await view(userId));
  } catch (err) {
    res.status(500).json({ error: 'Delete failed', details: err.message });
  }
});

module.exports = router;
