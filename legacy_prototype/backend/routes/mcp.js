// routes/mcp.js — operator configuration of remote MCP servers (Sprint AD, Phase 5).
//
// Admin only. Per-user servers come later: they need per-user OAuth and a
// review of every server's tools (docs/SPRINT_AD_HARNESS.md, open decision 3).
//
//   GET    /api/admin/mcp/servers              every server, without its token
//   PUT    /api/admin/mcp/servers/:id          create or update, then list its tools live
//   POST   /api/admin/mcp/servers/:id/refresh  list its tools again
//   DELETE /api/admin/mcp/servers/:id          remove it and its grants
const express = require('express');
const router = express.Router();
const { requireAuth, requireRole } = require('../middleware/auth');
const store = require('../services/mcp/servers');
const registry = require('../services/mcp/registry');

router.use(requireAuth, requireRole('admin'));

async function view() {
  const servers = await store.loadServers();
  const live = new Set(registry.allMetas().map(m => m.name));
  return servers.map(c => {
    const v = store.publicView(c);
    v.tools = v.tools.map(t => ({ ...t, live: live.has(t.toolName) }));
    return v;
  });
}

router.get('/servers', async (req, res) => {
  try { res.json({ servers: await view() }); } catch (err) {
    console.error('MCP list error:', err);
    res.status(500).json({ error: 'Failed to load MCP servers' });
  }
});

router.put('/servers/:id', async (req, res) => {
  try {
    await store.saveServer({ ...(req.body || {}), id: req.params.id }, { userId: req.user.id });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  try {
    await registry.refresh({ discover: true });
    res.json({ servers: await view() });
  } catch (err) {
    console.error('MCP refresh error:', err);
    res.status(500).json({ error: 'Saved, but listing its tools failed', details: err.message });
  }
});

router.post('/servers/:id/refresh', async (req, res) => {
  try {
    await registry.refresh({ discover: true });
    res.json({ servers: await view() });
  } catch (err) {
    res.status(500).json({ error: 'Refresh failed', details: err.message });
  }
});

router.delete('/servers/:id', async (req, res) => {
  try {
    await store.deleteServer(req.params.id);
    await require('../services/mcp/client').drop(req.params.id);
    await registry.refresh({ discover: false });
    res.json({ servers: await view() });
  } catch (err) {
    res.status(500).json({ error: 'Delete failed', details: err.message });
  }
});

module.exports = router;
