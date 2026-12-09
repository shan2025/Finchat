// routes/knowledge.js — Sprint X · Cognitive Memory Engine API
//
// The living knowledge graph, readable and operable:
//   GET  /nodes/:entityId        — full living-node profile (Phase 1)
//   GET  /activity               — recent activations for the thinking view / heatmap (Phases 4-5)
//   GET  /insights               — open gaps / contradictions / dream reports (Phase 7)
//   POST /insights/:id/resolve   — accept or dismiss an insight
//   POST /dream                  — run a consolidation cycle now (Phase 8)
//   POST /gaps                   — run gap detection now
//   GET  /stats                  — graph vitals for dashboards

const express = require('express');
const router = express.Router();
const { query } = require('../database');
const { requireAuth } = require('../middleware/auth');
const { dream, detectGaps, ingestDocument } = require('../services/cognitive/MemoryEngine');
// Read-through cache in front of the polled aggregate endpoints. See
// services/QueryCache.js for why this is a query cache and not an HTTP one.
const cache = require('../services/QueryCache');
const { listPersonas } = require('../services/personas');

// ── GET /api/knowledge/nodes/:entityId ─────────────────────
// Everything known about one node: identity, vitals, connections (with the
// reason each link exists), provenance, and its full timeline.
router.get('/nodes/:entityId', requireAuth, async (req, res) => {
  try {
    const { entityId } = req.params;
    // Ownership is part of the lookup, not a check afterwards: without it any user
    // could read any node just by knowing its id. A node you do not own is a 404,
    // not a 403 — existence itself is not yours to learn.
    const entQ = await query(
      `SELECT * FROM entities WHERE entity_id = $1 AND user_id = $2`,
      [entityId, req.user.id]);
    if (entQ.rows.length === 0) return res.status(404).json({ error: 'Node not found' });
    const ent = entQ.rows[0];

    // If this node was merged away, follow the pointer so old links keep working.
    if (ent.status === 'merged' && ent.merged_into) {
      return res.redirect(`/api/knowledge/nodes/${encodeURIComponent(ent.merged_into)}`);
    }

    const [edgesQ, eventsQ, linksQ] = await Promise.all([
      query(`
        SELECT e.edge_id, e.edge_type, e.weight, e.strength, e.confidence, e.reason,
               e.source, e.agent_id, e.activation_count, e.last_activated_at, e.updated_at,
               e.valid_from, e.valid_to, e.invalidation_reason,
               CASE WHEN e.from_entity_id = $1 THEN 'out' ELSE 'in' END AS direction,
               n.entity_id AS other_id, n.canonical_name AS other_name, n.entity_type AS other_type
        FROM entity_edges e
        JOIN entities n ON n.entity_id = CASE WHEN e.from_entity_id = $1 THEN e.to_entity_id ELSE e.from_entity_id END
        WHERE (e.from_entity_id = $1 OR e.to_entity_id = $1) AND n.status = 'active'
        -- Current facts by strength, then ended ones newest-ended first.
        ORDER BY (e.valid_to IS NULL) DESC, e.strength DESC, e.valid_to DESC NULLS FIRST, e.weight DESC
        LIMIT 50
      `, [entityId]),
      query(`
        SELECT event_type, detail, source_type, source_id, agent_id, created_at
        FROM node_events WHERE entity_id = $1
        ORDER BY created_at DESC LIMIT 40
      `, [entityId]),
      query(`
        SELECT link_type, link_ref, label, count, last_seen_at
        FROM entity_links WHERE entity_id = $1
        ORDER BY last_seen_at DESC LIMIT 20
      `, [entityId])
    ]);

    res.json({
      node: {
        entityId: ent.entity_id,
        name: ent.canonical_name,
        type: ent.entity_type,
        summary: ent.summary || '',
        importance: ent.importance,
        confidence: ent.confidence,
        mentionCount: ent.mention_count,
        activationCount: ent.activation_count,
        lastActivatedAt: ent.last_activated_at,
        lastSeenAt: ent.last_seen_at,
        createdAt: ent.created_at,
        ownerAgent: ent.owner_agent,
        aliases: ent.aliases || [],
        status: ent.status
      },
      connections: edgesQ.rows.filter(e => !e.valid_to).slice(0, 30).map(e => ({
        direction: e.direction,
        type: e.edge_type,
        reason: e.reason || '',
        strength: e.strength,
        confidence: e.confidence,
        weight: e.weight,
        source: e.source,
        agentId: e.agent_id,
        activationCount: e.activation_count,
        lastActivatedAt: e.last_activated_at,
        validFrom: e.valid_from,
        other: { entityId: e.other_id, name: e.other_name, type: e.other_type }
      })),
      // Facts that held once and no longer do — the node's temporal record.
      history: edgesQ.rows.filter(e => e.valid_to).map(e => ({
        direction: e.direction,
        type: e.edge_type,
        reason: e.reason || '',
        validFrom: e.valid_from,
        validTo: e.valid_to,
        endedBecause: e.invalidation_reason || '',
        other: { entityId: e.other_id, name: e.other_name, type: e.other_type }
      })),
      timeline: eventsQ.rows,
      provenance: linksQ.rows
    });
  } catch (err) {
    console.error('Knowledge node profile error:', err);
    res.status(500).json({ error: 'Failed to load node profile' });
  }
});

// ── GET /api/knowledge/activity?sinceSeconds=60 ────────────
// Recently activated nodes — the "AI is thinking about these" feed.
router.get('/activity', requireAuth, async (req, res) => {
  try {
    const since = Math.max(5, Math.min(3600, parseInt(req.query.sinceSeconds) || 90));
    // 20s cache against a 45s poll. The window is deliberately shorter than the
    // poll rather than equal to it: this is the animation feed for the neural
    // map, so the cache is here to absorb multiple open tabs and the burst on
    // page load, not to slow the feed down. `since` is part of the key because
    // two windows are two different questions.
    const payload = await cache.through(`knowledge:activity:${req.user.id}:${since}`, 20_000, async () => {
    const q = await query(`
      SELECT ne.entity_id, ne.source_id, MAX(ne.created_at) AS at, COUNT(*)::int AS hits,
             MAX(ne.agent_id) AS agent_id, e.canonical_name AS name
      FROM node_events ne
      JOIN entities e ON e.entity_id = ne.entity_id
      WHERE ne.event_type IN ('activated', 'mentioned', 'created')
        AND ne.created_at > now() - ($1 || ' seconds')::interval
      GROUP BY ne.entity_id, ne.source_id, e.canonical_name
      ORDER BY at DESC LIMIT 50
    `, [String(since)]);
      return { activations: q.rows };
    });
    res.json(payload);
  } catch (err) {
    console.error('Knowledge activity error:', err);
    res.status(500).json({ error: 'Failed to load activity' });
  }
});

// ── GET /api/knowledge/insights ────────────────────────────
router.get('/insights', requireAuth, async (req, res) => {
  try {
    const status = req.query.status || 'open';
    const q = await query(`
      SELECT insight_id, kind, title, detail, payload, status, created_at
      FROM graph_insights
      WHERE status = $1 AND (user_id IS NULL OR user_id = $2)
      ORDER BY created_at DESC LIMIT 30
    `, [status, req.user.id]);
    res.json({ insights: q.rows });
  } catch (err) {
    console.error('Knowledge insights error:', err);
    res.status(500).json({ error: 'Failed to load insights' });
  }
});

// ── POST /api/knowledge/insights/:id/resolve  {action: accepted|dismissed} ──
router.post('/insights/:id/resolve', requireAuth, async (req, res) => {
  try {
    const action = req.body.action === 'accepted' ? 'accepted' : 'dismissed';
    const q = await query(`
      UPDATE graph_insights SET status = $2, resolved_at = now()
      WHERE insight_id = $1 AND status = 'open'
      RETURNING insight_id
    `, [req.params.id, action]);
    if (q.rowCount === 0) return res.status(404).json({ error: 'Insight not found or already resolved' });
    res.json({ ok: true, insightId: req.params.id, status: action });
  } catch (err) {
    console.error('Knowledge insight resolve error:', err);
    res.status(500).json({ error: 'Failed to resolve insight' });
  }
});

// ── POST /api/knowledge/insights/:id/learn ─────────────────
// "Learn it" on a gap insight: create the missing concept as a real node,
// wire it to the neighbors the gap sat between, accept the insight.
router.post('/insights/:id/learn', requireAuth, async (req, res) => {
  try {
    const insQ = await query(`
      SELECT insight_id, kind, payload FROM graph_insights
      WHERE insight_id = $1 AND status = 'open'
    `, [req.params.id]);
    if (insQ.rows.length === 0) return res.status(404).json({ error: 'Insight not found or already resolved' });
    const ins = insQ.rows[0];
    if (ins.kind !== 'gap') return res.status(400).json({ error: 'Only gap insights can be learned' });

    const payload = ins.payload || {};
    const concept = String(payload.concept || '').trim();
    if (!concept) return res.status(400).json({ error: 'Gap has no concept name' });

    const { upsertLivingEntity, upsertLivingEdge, findExisting } = require('../services/cognitive/MemoryEngine');
    const ctx = { sourceType: 'gap_fill', sourceId: ins.insight_id, userId: req.user.id };
    const { entityId } = await upsertLivingEntity({
      name: concept,
      type: 'topic',
      summary: payload.why || `Added from a knowledge-gap suggestion.`,
      importance: 6,
      confidence: 0.6
    }, ctx);
    if (!entityId) return res.status(500).json({ error: 'Could not create node' });

    const wired = [];
    for (const neighborName of (Array.isArray(payload.between) ? payload.between : [])) {
      const neighbor = await findExisting(String(neighborName));
      if (!neighbor) continue;
      await upsertLivingEdge({
        fromId: neighbor.entity_id, toId: entityId, edgeType: 'related_to',
        reason: payload.why || `Bridges a knowledge gap near ${neighborName}.`,
        strength: 0.6, source: 'gap_fill'
      });
      wired.push(neighbor.canonical_name);
    }

    await query(`
      UPDATE graph_insights SET status = 'accepted', resolved_at = now() WHERE insight_id = $1
    `, [ins.insight_id]);

    res.json({ ok: true, entityId, concept, wiredTo: wired });
  } catch (err) {
    console.error('Learn gap error:', err);
    res.status(500).json({ error: 'Failed to learn gap', details: err.message });
  }
});

// ── POST /api/knowledge/ingest-document ────────────────────
// Feed raw text (paste, upload, etc.) through the same learning pipeline.
// Body: { text, title, agentId?, docId? }
router.post('/ingest-document', requireAuth, async (req, res) => {
  try {
    const { text, title, agentId, docId } = req.body;
    if (!text || typeof text !== 'string' || text.trim().length < 20) {
      return res.status(400).json({ error: 'text must be at least 20 characters' });
    }
    const report = await ingestDocument({
      text,
      title: title || 'Untitled Document',
      userId: req.user.id,
      agentId: agentId || null,
      docId: docId || null
    });
    res.json({ ok: true, ...report });
  } catch (err) {
    console.error('Document ingest error:', err);
    res.status(500).json({ error: 'Document ingestion failed', details: err.message });
  }
});

// ── GET /api/knowledge/cortex/:agentId ─────────────────────
// Per-agent subgraph: nodes owned by this agent + their top connections.
// Cached for 120s. The Neural Space draws one nebula per agent, so a single
// page load fans this out to one request per agent and then repeats the set on
// every poll — the heaviest read-amplification pattern in the app.
router.get('/cortex/:agentId', requireAuth, async (req, res) => {
  try {
    const { agentId } = req.params;
    const payload = await cache.through(`knowledge:cortex:${req.user.id}:${agentId}`, 120_000, async () => {
    // nodeCount is the agent's TRUE cortex size, counted separately — deriving
    // it from nodesQ.rows.length just reported the LIMIT back (every agent with
    // 50+ entities looked identical, which made the Neural Space nebulae lie).
    const [nodesQ, topQ, countQ] = await Promise.all([
      query(`
        SELECT entity_id, canonical_name, entity_type, importance, confidence,
               activation_count, last_activated_at, mention_count
        FROM entities
        WHERE owner_agent = $1 AND status = 'active' AND user_id = $2
        ORDER BY importance DESC, activation_count DESC
        LIMIT 50
      `, [agentId, req.user.id]),
      query(`
        SELECT e.canonical_name AS node, COUNT(*) AS connections,
               SUM(ee.weight) AS total_weight
        FROM entities e
        JOIN entity_edges ee ON ee.from_entity_id = e.entity_id AND ee.valid_to IS NULL
        WHERE e.owner_agent = $1 AND e.status = 'active' AND e.user_id = $2
        GROUP BY e.canonical_name
        ORDER BY total_weight DESC
        LIMIT 10
      `, [agentId, req.user.id]),
      query(`
        SELECT COUNT(*)::int AS n
        FROM entities
        WHERE owner_agent = $1 AND status = 'active' AND user_id = $2
      `, [agentId, req.user.id])
    ]);
      return {
        agentId,
        nodeCount: countQ.rows[0] ? countQ.rows[0].n : nodesQ.rows.length,
        nodes: nodesQ.rows,
        mostConnected: topQ.rows
      };
    });
    res.json(payload);
  } catch (err) {
    console.error('Cortex subgraph error:', err);
    res.status(500).json({ error: 'Failed to load agent cortex', details: err.message });
  }
});

// ── POST /api/knowledge/dream — consolidate now ────────────
router.post('/dream', requireAuth, async (req, res) => {
  try {
    const report = await dream({ userId: req.user.id });
    // A dream cycle rewrites the graph, so the cached vitals it feeds are now
    // wrong. Dropping them here is what lets "Consolidate now" show its own
    // result immediately instead of appearing to do nothing for two minutes.
    cache.invalidate(`knowledge:stats:${req.user.id}`);
    cache.invalidate(`knowledge:cortex:${req.user.id}`);
    cache.invalidate(`knowledge:patterns:${req.user.id}`);
    res.json({ ok: true, report });
  } catch (err) {
    console.error('Dream cycle error:', err);
    res.status(500).json({ error: 'Dream cycle failed', details: err.message });
  }
});

// ── POST /api/knowledge/dream/digest — run the nightly digest now ──
// Consolidate + notify active users. Useful for demoing "While you were away".
router.post('/dream/digest', requireAuth, async (req, res) => {
  try {
    const { runNightlyDigest } = require('../services/cognitive/DreamDigest');
    const notify = req.body?.notify !== false;
    const result = await runNightlyDigest({ notify, windowHours: req.body?.windowHours || 24 });
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error('Dream digest error:', err);
    res.status(500).json({ error: 'Dream digest failed', details: err.message });
  }
});

// ── POST /api/knowledge/gaps — hunt for missing concepts ───
router.post('/gaps', requireAuth, async (req, res) => {
  try {
    const gaps = await detectGaps({ userId: req.user.id });
    cache.invalidate(`knowledge:stats:${req.user.id}`);
    res.json({ ok: true, gaps });
  } catch (err) {
    console.error('Gap detection error:', err);
    res.status(500).json({ error: 'Gap detection failed', details: err.message });
  }
});

// ── GET /api/knowledge/communities ─────────────────────────
// Named neighborhoods of the graph (Stage 4b). Each carries its label, color,
// size, representative nodes and — once the dream summarizer runs — a paragraph.
router.get('/communities', requireAuth, async (req, res) => {
  try {
    const q = await query(`
      SELECT community_id, label, summary, color, size, top_nodes, summarized_at, updated_at
      FROM graph_communities
      ORDER BY size DESC, updated_at DESC
      LIMIT 50
    `);
    res.json({
      communities: q.rows.map(c => ({
        communityId: c.community_id,
        label: c.label,
        summary: c.summary || '',
        color: c.color,
        size: c.size,
        topNodes: Array.isArray(c.top_nodes) ? c.top_nodes : [],
        summarizedAt: c.summarized_at,
        updatedAt: c.updated_at
      }))
    });
  } catch (err) {
    console.error('Communities list error:', err);
    res.status(500).json({ error: 'Failed to load communities' });
  }
});

// ── POST /api/knowledge/communities/detect — re-cluster now ─
router.post('/communities/detect', requireAuth, async (req, res) => {
  try {
    const { detectCommunities } = require('../services/cognitive/Communities');
    const result = await detectCommunities({
      userId: req.user.id,
      minSize: Math.max(2, parseInt(req.body?.minSize) || 3),
      name: req.body?.name !== false
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error('Community detection error:', err);
    res.status(500).json({ error: 'Community detection failed', details: err.message });
  }
});

// ── GET /api/knowledge/stats ───────────────────────────────
// Cached for 60s: this is five COUNT/LIMIT queries behind a dashboard tile that
// polls on a timer, so without a cache every open tab pays all five every
// minute forever. Counts that lag by under a minute are indistinguishable from
// live to the person reading them.
router.get('/stats', requireAuth, async (req, res) => {
  try {
    const payload = await cache.through(`knowledge:stats:${req.user.id}`, 60_000, async () => {
    const [nodesQ, edgesQ, eventsQ, hotQ, freshQ] = await Promise.all([
      query(`SELECT COUNT(*)::int AS n FROM entities WHERE status = 'active' AND user_id = $1`, [req.user.id]),
      query(`SELECT COUNT(*)::int AS n FROM entity_edges WHERE user_id = $1`, [req.user.id]),
      query(`SELECT COUNT(*)::int AS n FROM node_events WHERE user_id = $1`, [req.user.id]),
      query(`
        SELECT entity_id, canonical_name, activation_count FROM entities
        WHERE status = 'active' AND activation_count > 0 AND user_id = $1
        ORDER BY activation_count DESC LIMIT 5
      `, [req.user.id]),
      query(`
        SELECT entity_id, canonical_name, created_at FROM entities
        WHERE status = 'active' AND user_id = $1 ORDER BY created_at DESC LIMIT 5
      `, [req.user.id])
    ]);
      return {
        nodes: nodesQ.rows[0].n,
        edges: edgesQ.rows[0].n,
        events: eventsQ.rows[0].n,
        mostActive: hotQ.rows,
        recentlyLearned: freshQ.rows
      };
    });
    res.json(payload);
  } catch (err) {
    console.error('Knowledge stats error:', err);
    res.status(500).json({ error: 'Failed to load stats' });
  }
});

// ═══════════════════════════════════════════════════════════
// Sprint Y — Knowledge Center aggregation
// ═══════════════════════════════════════════════════════════

// Scalar count that never throws — a missing table/column returns null so one
// absent store can't 500 the whole dashboard.
async function safeScalar(sql, params = []) {
  try {
    const r = await query(sql, params);
    const v = r.rows[0] ? Object.values(r.rows[0])[0] : null;
    return v == null ? null : Number(v);
  } catch (err) {
    return null;
  }
}

// ── GET /api/knowledge/memory/overview ─────────────────────
// One number + honest status per memory store, for the taxonomy quadrant.
// Every store below is REAL and already wired; status reflects whether it
// currently holds data, not whether the feature exists.
router.get('/memory/overview', requireAuth, async (req, res) => {
  try {
    const [
      graphNodes, graphEdges, graphEvents,
      episodicExec, episodicMem,
      procedural, recipes,
      semantic, knowledgeDocs, embeddings, reflections
    ] = await Promise.all([
      safeScalar(`SELECT COUNT(*) FROM entities WHERE status = 'active' AND user_id = $1`, [req.user.id]),
      safeScalar(`SELECT COUNT(*) FROM entity_edges WHERE user_id = $1`, [req.user.id]),
      safeScalar(`SELECT COUNT(*) FROM node_events WHERE user_id = $1`, [req.user.id]),
      safeScalar(`SELECT COUNT(*) FROM executions WHERE current_state = 'completed' AND user_id = $1`, [req.user.id]),
      safeScalar(`SELECT COUNT(*) FROM memories WHERE memory_type = 'episodic' AND user_id = $1`, [req.user.id]),
      safeScalar(`SELECT COUNT(*) FROM memories WHERE memory_type = 'procedural' AND user_id = $1`, [req.user.id]),
      safeScalar(`SELECT COUNT(*) FROM skill_recipes sr
                  JOIN executions e ON e.execution_id = sr.source_execution_id
                  WHERE e.user_id = $1`, [req.user.id]),
      safeScalar(`SELECT COUNT(*) FROM memories WHERE memory_type = 'semantic' AND user_id = $1`, [req.user.id]),
      safeScalar(`SELECT COUNT(*) FROM knowledge WHERE user_id = $1`, [req.user.id]),
      safeScalar(`SELECT COUNT(*) FROM knowledge_embeddings ke
                  JOIN knowledge k ON k.knowledge_id = ke.knowledge_id
                  WHERE k.user_id = $1`, [req.user.id]),
      safeScalar(`SELECT COUNT(*) FROM reflections r
                  JOIN executions e ON e.execution_id = r.execution_id
                  WHERE e.user_id = $1`, [req.user.id])
    ]);

    // null = the count query failed (table missing) → roadmap; 0 = the store
    // exists but this user has nothing in it yet → instrumented. A store built
    // from several counts is roadmap only when every one of them is missing —
    // summing first turned an empty-but-real store into "roadmap".
    const status = (...ns) => {
      const known = ns.filter((n) => n != null);
      if (!known.length) return 'roadmap';
      return known.some((n) => n > 0) ? 'live' : 'instrumented';
    };
    const num = (n) => (n == null ? 0 : n);

    res.json({
      stores: [
        {
          key: 'semantic_graph', label: 'Semantic — Knowledge Graph', icon: 'hub',
          primary: num(graphNodes), unit: 'concepts',
          detail: { nodes: num(graphNodes), edges: num(graphEdges), events: num(graphEvents) },
          status: status(graphNodes),
          blurb: 'Living concepts and the reasoned links between them.'
        },
        {
          key: 'episodic', label: 'Episodic — Experiences', icon: 'history',
          primary: num(episodicExec) + num(episodicMem), unit: 'episodes',
          detail: { completedExecutions: num(episodicExec), episodicMemories: num(episodicMem) },
          status: status(episodicExec, episodicMem),
          blurb: 'What happened and when — past executions and recalled events.'
        },
        {
          key: 'procedural', label: 'Procedural — Know-how', icon: 'construction',
          primary: num(procedural) + num(recipes), unit: 'procedures',
          detail: { proceduralMemories: num(procedural), skillRecipes: num(recipes) },
          status: status(procedural, recipes),
          blurb: 'Reusable workflows and skill recipes distilled from success.'
        },
        {
          key: 'rag', label: 'RAG — Vector Recall', icon: 'search',
          primary: num(embeddings), unit: 'embedded chunks',
          detail: { documents: num(knowledgeDocs), embeddings: num(embeddings), semanticMemories: num(semantic) },
          status: status(embeddings),
          blurb: 'Documents embedded (768-dim) for cosine-similarity retrieval.'
        },
        {
          key: 'reflective', label: 'Reflective — Learnings', icon: 'lightbulb',
          primary: num(reflections), unit: 'reflections',
          detail: { reflections: num(reflections) },
          status: status(reflections),
          blurb: 'Post-execution learnings the system wrote about itself.'
        }
      ]
    });
  } catch (err) {
    console.error('Memory overview error:', err);
    res.status(500).json({ error: 'Failed to load memory overview' });
  }
});

// ── GET /api/knowledge/stats/growth?days=30[&agent=plato] ──
// Daily new-learning counts from node_events → the growth sparkline.
//
// Two things were wrong here. The window was fixed at whatever the page asked
// for with no way to change it, and — worse — the query had no user filter, so
// every account was shown the same system-wide curve. A brand-new user saw a
// month of somebody else's learning. Both are fixed: the series is scoped to
// req.user.id, the window is caller-chosen, and an optional agent filter answers
// "how fast is THIS agent learning about me" rather than only the total.
router.get('/stats/growth', requireAuth, async (req, res) => {
  try {
    const days = Math.max(1, Math.min(180, parseInt(req.query.days) || 30));
    const agent = String(req.query.agent || '').trim().toLowerCase();

    const [series, roster] = await Promise.all([
      query(`
        SELECT to_char(d.day, 'YYYY-MM-DD') AS day,
               COALESCE(c.created, 0)::int   AS created,
               COALESCE(c.activated, 0)::int AS activated,
               COALESCE(c.mentioned, 0)::int AS mentioned,
               COALESCE(c.total, 0)::int     AS total
        FROM generate_series(
               (now() - ($1 || ' days')::interval)::date, now()::date, interval '1 day'
             ) AS d(day)
        LEFT JOIN (
          SELECT date_trunc('day', created_at)::date AS day,
                 COUNT(*) FILTER (WHERE event_type = 'created')   AS created,
                 COUNT(*) FILTER (WHERE event_type = 'activated') AS activated,
                 -- Broken out because created + activated does NOT equal total:
                 -- 'mentioned' is a third of the event types this table carries,
                 -- and a tooltip whose parts don't sum to its own total is worse
                 -- than no tooltip.
                 COUNT(*) FILTER (WHERE event_type = 'mentioned') AS mentioned,
                 COUNT(*) AS total
          FROM node_events
          WHERE created_at > now() - ($1 || ' days')::interval
            AND user_id = $2
            AND ($3 = '' OR COALESCE(agent_id, 'unattributed') = $3)
          GROUP BY 1
        ) c ON c.day = d.day
        ORDER BY d.day
      `, [String(days), req.user.id, agent]),
      // Unfiltered within the window, so choosing one agent never hides the
      // others from the picker.
      query(`
        SELECT COALESCE(ne.agent_id, 'unattributed')                  AS agent_id,
               COALESCE(a.name, initcap(ne.agent_id), 'Unattributed') AS agent_name,
               COUNT(*)::int AS events,
               COUNT(*) FILTER (WHERE ne.event_type = 'created')::int AS created,
               MAX(ne.created_at) AS last_event_at
        FROM node_events ne
        LEFT JOIN agents a ON a.agent_id = ne.agent_id
        WHERE ne.created_at > now() - ($1 || ' days')::interval AND ne.user_id = $2
        GROUP BY 1, 2
        ORDER BY events DESC
      `, [String(days), req.user.id])
    ]);

    res.json({ days, agent: agent || null, series: series.rows, agents: roster.rows });
  } catch (err) {
    console.error('Growth stats error:', err);
    res.status(500).json({ error: 'Failed to load growth' });
  }
});

// ── GET /api/knowledge/agents/overview ─────────────────────
// Per-agent learning footprint — how much each agent knows and how active it is.
router.get('/agents/overview', requireAuth, async (req, res) => {
  try {
    // The top concepts used to be fetched one query per agent, on the
    // assumption that "one extra query per agent is fine at ≤20". It is not:
    // a round trip to the database costs ~126ms regardless of how small the
    // query is, so twenty agents meant ~2.6s of pure waiting. The LATERAL
    // join does the same work in a single trip.
    const q = await query(`
      WITH agg AS (
        SELECT e.owner_agent AS agent_id,
               a.name                                   AS agent_name,
               COUNT(*)::int                            AS node_count,
               COALESCE(SUM(e.activation_count), 0)::int AS activations,
               ROUND(AVG(e.importance)::numeric, 1)     AS avg_importance,
               MAX(e.last_activated_at)                 AS last_active
        FROM entities e
        -- Inner join, deliberately: owner_agent is free text and old test
        -- scripts stamped domain words on it ('finance', 'research'), which then
        -- showed up in the cortex as if they were agents. Only ids that resolve
        -- to a registered agent are agents.
        JOIN agents a ON a.agent_id = e.owner_agent
        WHERE e.status = 'active' AND e.user_id = $1
        GROUP BY e.owner_agent, a.name
        ORDER BY node_count DESC
        LIMIT 20
      )
      SELECT agg.*, COALESCE(top.concepts, ARRAY[]::text[]) AS top_concepts
      FROM agg
      LEFT JOIN LATERAL (
        SELECT array_agg(e.canonical_name) AS concepts
        FROM (
          SELECT canonical_name
          FROM entities
          WHERE owner_agent = agg.agent_id AND status = 'active' AND user_id = $1
          ORDER BY activation_count DESC, importance DESC
          LIMIT 3
        ) e
      ) top ON TRUE
      ORDER BY agg.node_count DESC
    `, [req.user.id]);

    const agents = q.rows.map(({ top_concepts, ...row }) => ({
      ...row,
      topConcepts: top_concepts || []
    }));
    const totalNodes = agents.reduce((s, a) => s + a.node_count, 0) || 1;
    agents.forEach(a => { a.share = Math.round((a.node_count / totalNodes) * 100); });
    res.json({ agents, totalNodes });
  } catch (err) {
    console.error('Agents overview error:', err);
    res.status(500).json({ error: 'Failed to load agents overview' });
  }
});

// ── GET /api/knowledge/inference/stats?days=7 ──────────────
// Tokens, latency and per-feature breakdown — the honest inference/cost panel.
// ── GET /api/knowledge/runtime/stats?days=7 ─────────────────────────────────
// How the agent runtime is doing on THIS user's real runs (Sprint AD, Phase 6):
// how runs end, tokens and turns, how often native tool calling ran or fell
// back, how often context was compacted, delegations, MCP calls. Shown next to
// the eval baseline (evals/baseline.json, fixtures), which is the "before".
let baselineCache = null;
function evalBaseline() {
  if (baselineCache) return baselineCache;
  try {
    const report = require('../evals/baseline.json');
    const { measure } = require('../evals/compare');
    const m = measure(report.results);
    baselineCache = { sha: report.sha, date: report.date, native: !!report.native, ...m };
  } catch (_) { baselineCache = null; }
  return baselineCache;
}

router.get('/runtime/stats', requireAuth, async (req, res) => {
  try {
    const days = Math.max(1, Math.min(90, parseInt(req.query.days) || 7));
    const window = [String(days), req.user.id];
    const [runs, mcp] = await Promise.all([
      query(`
        SELECT COUNT(*)::int AS runs,
               COUNT(*) FILTER (WHERE completion_reason = 'natural')::int         AS natural,
               COUNT(*) FILTER (WHERE completion_reason = 'budget_exceeded')::int AS budget_exceeded,
               COUNT(*) FILTER (WHERE completion_reason = 'error' OR current_state = 'failed')::int AS errored,
               COALESCE(percentile_disc(0.5) WITHIN GROUP (ORDER BY tokens_used), 0)::int     AS median_tokens,
               COALESCE(percentile_disc(0.5) WITHIN GROUP (ORDER BY iterations_used), 0)::int AS median_turns,
               COUNT(*) FILTER (WHERE metrics ? 'protocol')::int AS protocol_runs,
               COALESCE(SUM((metrics->'protocol'->>'native')::int), 0)::int AS native_turns,
               COALESCE(SUM((metrics->'protocol'->>'json')::int), 0)::int   AS json_turns,
               COUNT(*) FILTER (WHERE (metrics->'protocol'->>'nativeOffered')::boolean
                                  AND COALESCE((metrics->'protocol'->>'json')::int, 0) > 0)::int AS fallback_runs,
               COUNT(*) FILTER (WHERE (metrics->'protocol'->>'nativeOffered')::boolean)::int    AS native_offered_runs,
               COUNT(*) FILTER (WHERE metrics ? 'compactions')::int AS compaction_runs,
               COUNT(*) FILTER (WHERE COALESCE((metrics->>'compactions')::int, 0) > 0)::int AS compacted_runs,
               COUNT(*) FILTER (WHERE parent_execution_id IS NOT NULL)::int AS delegated_runs,
               COUNT(*) FILTER (WHERE current_state = 'waiting')::int AS waiting
          FROM executions
         WHERE created_at > now() - ($1 || ' days')::interval AND user_id = $2
           AND current_state IN ('completed', 'failed', 'cancelled', 'waiting')
      `, window),
      query(`
        SELECT COUNT(*)::int AS calls, COUNT(DISTINCT tc.tool_name)::int AS tools
          FROM tool_calls tc JOIN executions e ON e.execution_id = tc.execution_id
         WHERE e.created_at > now() - ($1 || ' days')::interval AND e.user_id = $2
           AND tc.tool_name LIKE 'mcp\_\_%'
      `, window).catch(() => ({ rows: [{ calls: 0, tools: 0 }] }))
    ]);
    const r = runs.rows[0] || {};
    const finished = Math.max(0, (r.runs || 0) - (r.waiting || 0));
    const share = (n, d) => (d ? +(n / d).toFixed(3) : null);
    res.json({
      days,
      live: {
        runs: r.runs || 0,
        naturalShare: share(r.natural, finished),
        budgetExceededShare: share(r.budget_exceeded, finished),
        errorShare: share(r.errored, finished),
        medianTokens: r.median_tokens || 0,
        medianTurns: r.median_turns || 0,
        nativeTurnShare: r.protocol_runs ? share(r.native_turns, r.native_turns + r.json_turns) : null,
        fallbackRunShare: r.native_offered_runs ? share(r.fallback_runs, r.native_offered_runs) : null,
        compactedRunShare: r.compaction_runs ? share(r.compacted_runs, r.compaction_runs) : null,
        delegatedRuns: r.delegated_runs || 0,
        waitingForApproval: r.waiting || 0,
        mcpCalls: (mcp.rows[0] && mcp.rows[0].calls) || 0
      },
      baseline: evalBaseline()
    });
  } catch (err) {
    console.error('Runtime stats error:', err);
    res.status(500).json({ error: 'Failed to load runtime stats' });
  }
});

router.get('/inference/stats', requireAuth, async (req, res) => {
  try {
    const days = Math.max(1, Math.min(90, parseInt(req.query.days) || 7));
    const [totals, byFeature, byProvider, byAgent, orphans] = await Promise.all([
      query(`
        SELECT COUNT(*)::int AS calls,
               COALESCE(SUM(prompt_tokens), 0)::bigint     AS prompt_tokens,
               COALESCE(SUM(completion_tokens), 0)::bigint AS completion_tokens,
               COALESCE(ROUND(AVG(latency_ms)), 0)::int    AS avg_latency_ms,
               COALESCE(percentile_disc(0.95) WITHIN GROUP (ORDER BY latency_ms), 0)::int AS p95_latency_ms
        FROM inference_metrics
        WHERE created_at > now() - ($1 || ' days')::interval AND user_id = $2
      `, [String(days), req.user.id]),
      query(`
        SELECT feature, COUNT(*)::int AS calls,
               COALESCE(SUM(prompt_tokens + completion_tokens), 0)::bigint AS tokens
        FROM inference_metrics
        WHERE created_at > now() - ($1 || ' days')::interval AND user_id = $2
        GROUP BY feature ORDER BY tokens DESC
      `, [String(days), req.user.id]),
      query(`
        SELECT provider, COUNT(*)::int AS calls
        FROM inference_metrics
        WHERE created_at > now() - ($1 || ' days')::interval AND user_id = $2
        GROUP BY provider ORDER BY calls DESC
      `, [String(days), req.user.id]),
      query(`
        SELECT COALESCE(m.agent_id, 'unattributed')                  AS agent_id,
               COALESCE(a.name, initcap(m.agent_id), 'Unattributed') AS agent_name,
               COUNT(*)::int AS calls,
               COALESCE(SUM(m.prompt_tokens + m.completion_tokens), 0)::bigint AS tokens
        FROM inference_metrics m
        LEFT JOIN agents a ON a.agent_id = m.agent_id
        WHERE m.created_at > now() - ($1 || ' days')::interval AND m.user_id = $2
        GROUP BY 1, 2 ORDER BY tokens DESC
      `, [String(days), req.user.id]),
      // Calls made before attribution was threaded through the inference path
      // carry no user_id. They are NOT folded into anyone's totals — reporting
      // them as "yours" is exactly the bug this fixes — but they are counted
      // here so the panel can say plainly that they exist.
      query(`
        SELECT COUNT(*)::int AS calls,
               COALESCE(SUM(prompt_tokens + completion_tokens), 0)::bigint AS tokens
        FROM inference_metrics
        WHERE created_at > now() - ($1 || ' days')::interval AND user_id IS NULL
      `, [String(days)])
    ]);
    res.json({
      days,
      totals: totals.rows[0],
      byFeature: byFeature.rows,
      byProvider: byProvider.rows,
      byAgent: byAgent.rows,
      unattributed: orphans.rows[0]
    });
  } catch (err) {
    console.error('Inference stats error:', err);
    res.status(500).json({ error: 'Failed to load inference stats' });
  }
});

// ── GET /api/knowledge/patterns[?agent=plato] ──────────────
// "What the system thinks you care about" — strongest user-scoped preferences.
//
// Every preference already records the agent that learned it: recordPreference
// passes ctx.agentId down to entity_edges.agent_id. That attribution was being
// dropped on the way out, so the panel read as one undifferentiated list of
// things "the system" knew. It is returned per row now, plus a roster of the
// agents that have learned anything, so the page can slice by agent — that
// roster is deliberately computed UNFILTERED, otherwise picking one agent would
// erase the chips needed to pick a different one.
router.get('/patterns', requireAuth, async (req, res) => {
  try {
    // '' means "every agent"; the value is only ever compared, never interpolated.
    const agent = String(req.query.agent || '').trim().toLowerCase();

    // 120s: preferences are grown by the dream cycle, which runs every 6 hours.
    // Anything shorter is polling for a change that cannot have happened.
    const payload = await cache.through(`knowledge:patterns:${req.user.id}:${agent}`, 120_000, async () => {
    const [q, roster] = await Promise.all([
      query(`
        SELECT f.canonical_name AS from_name, t.canonical_name AS to_name,
               t.entity_type AS to_type, e.strength, e.weight, e.reason,
               e.source, e.updated_at,
               COALESCE(e.agent_id, 'unattributed')                  AS agent_id,
               COALESCE(a.name, initcap(e.agent_id), 'Unattributed') AS agent_name
        FROM entity_edges e
        JOIN entities f ON f.entity_id = e.from_entity_id
        JOIN entities t ON t.entity_id = e.to_entity_id
        LEFT JOIN agents a ON a.agent_id = e.agent_id
        WHERE e.edge_type = 'prefers' AND e.user_id = $1 AND e.valid_to IS NULL
          AND f.status = 'active' AND t.status = 'active'
          AND ($2 = '' OR COALESCE(e.agent_id, 'unattributed') = $2)
        ORDER BY e.strength DESC, e.weight DESC
        LIMIT 50
      `, [req.user.id, agent]),
      query(`
        SELECT COALESCE(e.agent_id, 'unattributed')                  AS agent_id,
               COALESCE(a.name, initcap(e.agent_id), 'Unattributed') AS agent_name,
               COUNT(*)::int          AS count,
               MAX(e.updated_at)      AS last_learned_at,
               ROUND(AVG(e.strength)::numeric, 2) AS avg_strength
        FROM entity_edges e
        JOIN entities t ON t.entity_id = e.to_entity_id
        LEFT JOIN agents a ON a.agent_id = e.agent_id
        WHERE e.edge_type = 'prefers' AND e.user_id = $1 AND t.status = 'active' AND e.valid_to IS NULL
        GROUP BY 1, 2
        ORDER BY count DESC
      `, [req.user.id])
    ]);

      // Every agent on the roster gets a chip, not only the ones that have
      // learned something. Built from counts alone, a newly added agent (Atlas,
      // Hopper, Feynman) was simply absent from the picker, which read as the
      // agent not existing rather than as "hasn't learned about you yet".
      // Learned agents keep their count order; the rest follow at zero.
      const seen = new Set(roster.rows.map(r => r.agent_id));
      const agents = roster.rows.concat(listPersonas()
        .filter(p => !seen.has(p.id))
        .map(p => ({ agent_id: p.id, agent_name: p.name, count: 0, last_learned_at: null, avg_strength: null })));

      return {
        patterns: q.rows,
        agents,
        total: roster.rows.reduce((s, a) => s + a.count, 0),
        agent: agent || null
      };
    });
    res.json(payload);
  } catch (err) {
    console.error('Patterns error:', err);
    res.status(500).json({ error: 'Failed to load patterns' });
  }
});

module.exports = router;
