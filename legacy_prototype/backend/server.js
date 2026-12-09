// server.js — FinChat Backend Server
// Express REST API + Socket.io real-time chat
require('dotenv').config();

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const compression = require('compression');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const path = require('path');
const jwt = require('jsonwebtoken');
const { getDB, query } = require('./database');

// ── Boot guard ───────────────────────────────────────────────
// Every protected route and the Socket.io handshake verify against
// process.env.JWT_SECRET with no fallback, so a missing secret does not
// degrade — it makes every login mint a token nobody can verify. Fail here,
// loudly, instead of booting into a service where authentication silently
// rejects everyone.
if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
  console.error('❌ JWT_SECRET is missing or shorter than 32 characters. Refusing to start.');
  console.error('   Generate one with:  node -e "console.log(require(\'crypto\').randomBytes(48).toString(\'hex\'))"');
  process.exit(1);
}

const IS_PRODUCTION = process.env.NODE_ENV === 'production';

// ── CORS allowlist ───────────────────────────────────────────
// Previously every origin was reflected back, which let any website on the
// internet call this API with a victim's bearer token. The allowlist is
// explicit: ALLOWED_ORIGINS (comma-separated) plus FRONTEND_URL, and on Render
// also RENDER_EXTERNAL_URL, which the platform injects with the service's own
// public URL. That last one matters: this process serves the frontend as well
// as the API, so if the deploy's env is missing FRONTEND_URL the app's own
// requests get rejected and nothing works. Outside production, localhost on any
// port is also accepted so the app can be opened from a dev server without
// editing env files.
const ALLOWED_ORIGINS = new Set(
  [
    ...(process.env.ALLOWED_ORIGINS || '').split(','),
    process.env.FRONTEND_URL,
    process.env.RENDER_EXTERNAL_URL
  ]
    .map(s => (s || '').trim().replace(/\/$/, ''))
    .filter(Boolean)
);

const LOCALHOST_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

/**
 * A request with no Origin header is a native client or a server-to-server
 * call: no browser is enforcing anything, so there is nothing to protect
 * against here. The literal string "null" is NOT in that category: it is what
 * sandboxed iframes and file:// pages send, and it is rejected.
 */
function isOriginAllowed(origin) {
  if (!origin) return true;
  const normalized = origin.replace(/\/$/, '');
  if (ALLOWED_ORIGINS.has(normalized)) return true;
  if (!IS_PRODUCTION && LOCALHOST_ORIGIN.test(normalized)) return true;
  return false;
}

/**
 * Same-origin requests carry an Origin header too — browsers send it on every
 * POST/PUT/DELETE and on the Socket.io handshake, not only cross-origin. CORS
 * never guards same-origin traffic, so rejecting it protects nothing and just
 * 403s the app's own frontend. Compare the Origin's host against the host the
 * request was addressed to (behind Render's proxy, X-Forwarded-Host).
 */
function isSameOrigin(origin, req) {
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  if (!origin || !host) return false;
  try {
    return new URL(origin).host === String(host).split(',')[0].trim();
  } catch {
    return false; // "null" and other unparseable origins fall through to reject
  }
}

/**
 * cors() delegate: resolves per request so the same-origin check can see the
 * headers. Socket.io hands its `cors` option straight to the same middleware,
 * so both entry points share this.
 */
function corsDelegate(req, callback) {
  const origin = req.headers.origin;
  if (isOriginAllowed(origin) || isSameOrigin(origin, req)) {
    return callback(null, { origin: true, credentials: true, methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] });
  }
  console.warn(`🚫 CORS: rejected origin "${origin}"`);
  // Tagged so the error handler answers 403 instead of logging a rejected
  // origin as a server fault and returning 500.
  const err = new Error('Origin not allowed by CORS policy');
  err.status = 403;
  return callback(err);
}

const app = express();

// Render terminates TLS in front of the container, so the client IP arrives in
// X-Forwarded-For. Without this the rate limiters below bucket every request
// under the proxy's address and one busy user throttles everyone.
app.set('trust proxy', 1);

const server = http.createServer(app);

// ── Socket.io setup ──────────────────────────────────────────
const io = new Server(server, {
  cors: corsDelegate
});

// ── Express middleware ───────────────────────────────────────
// Security headers. Tailwind is now a prebuilt stylesheet rather than a
// runtime compiler, and Socket.io is served from this origin, so 'unsafe-eval'
// and both of those CDN hosts are gone. 'unsafe-inline' has to stay until the
// inline <script> blocks on all 17 pages move into files. The CSP directives
// live in config/csp.js so the guard test can render and assert the real
// header — read the note there before changing them.
app.use(helmet({
  contentSecurityPolicy: { directives: require('./config/csp') },
  // Cross-origin isolation would block the CDN assets above.
  crossOriginEmbedderPolicy: false,
  // Match the CSP's frame-ancestors 'none' for browsers that only honour the
  // legacy header; helmet's default here is SAMEORIGIN.
  frameguard: { action: 'deny' },
  // helmet defaults this to 'same-origin', which severs window.opener in BOTH
  // directions — including for popups this page opened itself. Google Sign-In
  // authenticates in a popup and then hands the credential back through that
  // opener reference, so under 'same-origin' the user signs in successfully
  // and the popup then hangs forever on accounts.google.com/gsi/transform with
  // a blank page. No error is raised anywhere: the credential simply has
  // nowhere to go.
  //
  // 'same-origin-allow-popups' keeps the protection that matters — a document
  // that opens US still gets no handle on this window — while letting popups
  // we open keep theirs.
  crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' }
}));

app.use(cors(corsDelegate));

// ── Rate limiting ────────────────────────────────────────────
// Credential endpoints get a tight bucket keyed on IP: login, register and the
// password-reset pair were previously unthrottled, so credential stuffing and
// reset-code brute force were bounded only by network speed. Counting only
// failures keeps a legitimate user who logs in repeatedly from locking
// themselves out.
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  skipSuccessfulRequests: true,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many attempts. Try again in 15 minutes.' }
});

// A wide backstop for everything else. Sized well above what the UI does at
// rest (several pages poll) so it catches scripted abuse, not normal use.
const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 300,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many requests. Slow down.' },
  // The external scheduler drives these with a shared secret and legitimately
  // bursts through the whole mission list on one tick.
  skip: (req) => req.path.startsWith('/api/cron')
});

// Gzip every text response. The chat page alone is ~200KB of HTML that
// compresses to roughly a seventh of that.
app.use(compression());

// `verify` stashes the unparsed body. Meta signs the exact bytes it sent
// (X-Hub-Signature-256), so routes/whatsappWebhook.js cannot re-serialise
// req.body to check it — key order and spacing would differ and every
// legitimate webhook would look forged.
app.use(express.json({
  limit: '10mb',
  verify: (req, res, buf) => { req.rawBody = buf; }
}));
app.use(express.urlencoded({ extended: true }));

// Uploads are NOT served statically.
//
// They were, and that made every uploaded file world-readable to anyone who
// learned its name — no session, no ownership check. The names are not secret
// either: they are timestamp + user prefix + original filename, and the app
// handed them to the browser in API responses.
//
// Each kind of upload now has an owner-checked route instead:
//   • chat images     → GET /api/ai-chat/attachment/:id   (bytes in the DB)
//   • mind map source → GET /api/mind-maps/docs/:docId/file
// Both require a session and match user_id before reading anything.

// Serve frontend statically.
//
// HTML and JS keep Cache-Control: no-cache, which forces revalidation (cheap
// 304s via ETag) — without it browsers heuristically cache shared JS like
// sidebar_nav.js for hours, so new nav items (Group Chat, Blockchain,
// Settings) never appear.
//
// Images and fonts get the opposite treatment. They are content-stable and
// were costing a revalidation round-trip each, on every page of a multi-page
// app where every navigation is a fresh document. Rename the file to bust.
const IMMUTABLE_ASSET = /\.(png|jpe?g|gif|svg|webp|ico|woff2?|ttf|eot)$/i;

// HTML pages go out with the installable-app tags added (manifest, home-screen
// icon, service worker) — see middleware/pwaHead.js. Everything else falls
// through to the static server below.
app.use(require('./middleware/pwaHead').pwaHead(path.join(__dirname, '../frontend')));

app.use(express.static(path.join(__dirname, '../frontend'), {
  setHeaders: (res, filePath) => {
    if (IMMUTABLE_ASSET.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    } else {
      res.setHeader('Cache-Control', 'no-cache');
    }
  }
}));

// Redirect root to login
app.get('/', (req, res) => {
  res.redirect('/finchat_login.html');
});

// ── Routes ───────────────────────────────────────────────────
app.use('/api', apiLimiter);

// Credential and account-recovery endpoints, before the router that serves
// them. `/wallet` and `/google` are included because they mint the same session
// token. `/api/auth/username-available` deliberately is not: the signup form
// calls it while the field is being typed, and a 10-per-15-minutes bucket would
// stop answering halfway through a first visit. It stays on the wide apiLimiter
// above, which is sized for exactly that kind of interactive polling.
for (const p of ['/api/auth/login', '/api/auth/register', '/api/auth/forgot',
  '/api/auth/reset', '/api/auth/wallet', '/api/auth/google']) {
  app.use(p, authLimiter);
}

app.use('/api/auth', require('./routes/auth'));
app.use('/api/messages', require('./routes/messages'));
app.use('/api/ai-chat', require('./routes/aiChat'));
app.use('/api/tokens', require('./routes/tokens'));
app.use('/api/admin/mcp', require('./routes/mcp'));
app.use('/api/mcp', require('./routes/mcpUser'));
app.use('/api/admin', require('./routes/admin'));
app.use('/api/executions', require('./routes/executions'));
app.use('/api/agents', require('./routes/agents'));
app.use('/api/notifications', require('./routes/notifications'));
app.use('/api/neural-map', require('./routes/neuralMap'));
app.use('/api/search', require('./routes/search'));
app.use('/api/missions', require('./routes/missions'));
app.use('/api/settings', require('./routes/settings'));
app.use('/api/integrations', require('./routes/integrations'));
app.use('/api/brokers', require('./routes/brokers'));
app.use('/api/group-chat', require('./routes/groupChat'));
app.use('/api/blockchain', require('./routes/blockchain'));
app.use('/api/knowledge', require('./routes/knowledge'));
app.use('/api/reports', require('./routes/reports'));
app.use('/api/mind-maps', require('./routes/mindMaps'));
// Mind map share links — public, no JWT; the token in the path is the permission.
app.use('/api/shared/mind-maps', require('./routes/sharedMindMaps'));
// Kanban boards, and their share links (same no-JWT contract as above).
app.use('/api/boards', require('./routes/boards'));
app.use('/api/voice', require('./routes/voice'));
app.use('/api/shared/boards', require('./routes/sharedBoards'));
// External-scheduler triggers (shared-secret auth, not user JWT) — lets missions
// and briefings fire on a host that sleeps when idle. See routes/cron.js.
app.use('/api/cron', require('./routes/cron'));
// Inbound WhatsApp (provider-signed, no user JWT). Carries the link
// confirmations and the 24-hour-window clock. See routes/whatsappWebhook.js.
app.use('/api/whatsapp', require('./routes/whatsappWebhook'));

// ── EventBus → Socket.io Real-Time Agent Pulse ───────────────
// Each event is addressed to one user's room rather than broadcast. The event
// map and the routing rule live in services/realtime.js so they can be tested
// without booting the server — see test/realtime.test.js.
const { eventBus } = require('./services/cognitive/EventBus');
const { stateMachineEvents } = require('./services/cognitive/StateMachine');
const { userRoom, attachEventBridges } = require('./services/realtime');

attachEventBridges({ io, eventBus, stateMachineEvents });

// ── Sprint 8 — Group chat relays (room = group:<groupId>) ────
eventBus.on('group:message', (msg) => {
  io.to(`group:${msg.group_id}`).emit('group:message', msg);
});
eventBus.on('group:typing', (info) => {
  io.to(`group:${info.group_id}`).emit('group:typing', info);
});

// Health check.
// Must never throw: an unhandled rejection here takes down the whole process,
// which turns a transient DB blip into a permanent crash-loop (the platform
// health probe restarts the container, probes again, and kills it again).
// Degrade to 503 with a diagnosis instead.
app.get('/health', async (req, res) => {
  const base = {
    service: 'FinChat Backend',
    version: '0.2.0',
    // Git SHA of the running build. Render injects RENDER_GIT_COMMIT at deploy
    // time; this is the ONLY reliable public proof of which commit is live —
    // uptime resets on free-tier spin-down too, so it can't confirm a deploy.
    // Falls back through other providers' vars, then 'unknown' for local dev.
    commit: (process.env.RENDER_GIT_COMMIT ||
             process.env.GIT_COMMIT ||
             process.env.SOURCE_VERSION ||
             'unknown').slice(0, 7),
    uptime: process.uptime().toFixed(1) + 's'
  };

  let solanaConnected = false;
  try {
    const { isReachable } = require('./services/solana');
    solanaConnected = await isReachable();
  } catch (err) {
    solanaConnected = false;
  }

  try {
    const resUsers = await query('SELECT COUNT(*) as c FROM users');
    const resMsgs = await query('SELECT COUNT(*) as c FROM messages');
    res.json({
      ...base,
      status: 'ok',
      users: resUsers.rows[0].c,
      messages: resMsgs.rows[0].c,
      solana_connected: solanaConnected
    });
  } catch (err) {
    console.error('❌ Health check: database unreachable:', err.message);
    res.status(503).json({
      ...base,
      status: 'degraded',
      database: 'unreachable',
      error: err.message,
      solana_connected: solanaConnected
    });
  }
});

// 404 handler
app.use((req, res) => {
  res.status(404).json({ error: `Route not found: ${req.method} ${req.path}` });
});

// Error handler.
// `err.status` lets middleware reject a request on its own terms — a blocked
// CORS origin is a 403 the client caused, not a 500 the server suffered. The
// message is only echoed for those deliberate 4xx rejections; unexpected
// errors still surface as a generic 500 so internals do not leak.
app.use((err, req, res, next) => {
  const status = err.status || 500;
  if (status >= 500) console.error('Server error:', err.message);
  res.status(status).json({
    error: status >= 500 ? 'Internal server error' : err.message
  });
});

// ── Socket.io — Real-time events ────────────────────────────
const onlineUsers = new Map(); // socketId → { userId, name, role, channelId }

// JWT auth for socket connections
io.use(async (socket, next) => {
  const token = socket.handshake.auth?.token || socket.handshake.query?.token;
  if (!token) return next(new Error('Authentication required'));

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    const resUser = await query('SELECT user_id as id, name, role, token_balance FROM users WHERE user_id = $1', [decoded.userId]);
    const user = resUser.rows[0];
    if (!user) return next(new Error('User not found'));

    socket.user = user;
    next();
  } catch {
    next(new Error('Invalid token'));
  }
});

io.on('connection', (socket) => {
  const user = socket.user;

  // Private room for this account, joined from the JWT-verified identity and
  // never from anything the client sends. Every notification, agent pulse and
  // graph pulse is addressed here, so a user's tabs — and only theirs —
  // receive their own events.
  socket.join(userRoom(user.id));

  console.log(`🔌 Connected: ${user.name} (${user.role}) — ${socket.id}`);

  // ── Join channel ─────────────────────────────────────────
  socket.on('join_channel', (channelId) => {
    socket.join(channelId);
    onlineUsers.set(socket.id, { ...user, channelId });

    // Notify channel of new user
    socket.to(channelId).emit('user_joined', {
      userId: user.id,
      name: user.name,
      role: user.role
    });

    // Send current online users to the joiner
    const inChannel = [...onlineUsers.values()].filter(u => u.channelId === channelId);
    socket.emit('online_users', inChannel);

    console.log(`📢 ${user.name} joined #${channelId}`);
  });

  // ── Group chat rooms (Sprint 8) ──────────────────────────
  socket.on('join_group', (groupId) => {
    if (typeof groupId === 'string' && groupId.startsWith('grp_')) socket.join(`group:${groupId}`);
  });
  socket.on('leave_group', (groupId) => {
    if (typeof groupId === 'string') socket.leave(`group:${groupId}`);
  });

  // ── Leave channel ────────────────────────────────────────
  socket.on('leave_channel', (channelId) => {
    socket.leave(channelId);
    socket.to(channelId).emit('user_left', { userId: user.id, name: user.name });
  });

  // ── Typing indicators ────────────────────────────────────
  socket.on('typing_start', (channelId) => {
    socket.to(channelId).emit('user_typing', { userId: user.id, name: user.name });
  });

  socket.on('typing_stop', (channelId) => {
    socket.to(channelId).emit('user_stopped_typing', { userId: user.id });
  });

  // ── Broadcast new message to channel ─────────────────────
  // (Called by the REST route after saving — keeps REST as source of truth)
  socket.on('broadcast_message', ({ channelId, message }) => {
    socket.to(channelId).emit('new_message', message);
  });

  // ── Proof update (IPFS / Solana confirmed) ───────────────
  socket.on('proof_update', ({ channelId, proofId, ipfsCid, solanaTx }) => {
    io.to(channelId).emit('proof_confirmed', { proofId, ipfsCid, solanaTx });
  });

  // ── Read receipt ─────────────────────────────────────────
  socket.on('read_receipt', ({ channelId, messageId }) => {
    socket.to(channelId).emit('message_read', {
      messageId,
      readBy: { userId: user.id, name: user.name }
    });
  });

  // ── Disconnect ───────────────────────────────────────────
  socket.on('disconnect', () => {
    const info = onlineUsers.get(socket.id);
    if (info?.channelId) {
      socket.to(info.channelId).emit('user_left', { userId: user.id, name: user.name });
    }
    onlineUsers.delete(socket.id);
    console.log(`🔌 Disconnected: ${user.name}`);
  });
});

// ── Start server ─────────────────────────────────────────────
const PORT = process.env.PORT || 3000;

server.listen(PORT, async () => {
  // Init DB on startup
  getDB();

  // Operator-configured MCP servers' tools (Sprint AD, Phase 5): the saved
  // tool lists at once, live lists in the background. Never throws.
  require('./services/mcp/registry').init();

  // Ensure avatar_url column exists in users table
  try {
    await query('ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_url TEXT;');
  } catch (err) {
    console.error('Note: could not ensure avatar_url column:', err.message);
  }

  // Ensure system persona rows exist to satisfy foreign key constraints on messages table.
  //
  // Derived from the persona roster, NOT a hand-written list. That list was
  // written when there were four agents and never updated: Atlas shipped with a
  // config row, a prompt and working tools, but no users row — so every reply he
  // produced died on messages_sender_id_fkey when routes/aiChat.js stored it as
  // sender 'ATLAS'. The user's question was already committed by then, so the
  // chat showed the question with no answer and no error, while the execution
  // record said the run had completed naturally. Adding an agent must never
  // again require remembering this line.
  const { personas } = require('./services/personas');
  const personasToSeed = [...Object.keys(personas), 'system']
    .flatMap(id => [id.toLowerCase(), id.toUpperCase()]);
  const seedFailures = [];
  for (const pid of personasToSeed) {
    try {
      await query(`
        INSERT INTO users (user_id, email, name, role, token_balance)
        VALUES ($1, $2, $3, 'system', 999999)
        ON CONFLICT (user_id) DO NOTHING
      `, [pid, `${pid}_${Date.now()}_sys@system.finchat.local`, pid.toUpperCase()]);
    } catch (e) {
      seedFailures.push(`${pid}: ${e.message}`);
    }
  }
  // Loudly, because the symptom of a missing row is an agent that looks healthy
  // and silently swallows every answer it writes.
  if (seedFailures.length) {
    console.error(`❌ Persona identity rows could not be seeded — those agents cannot deliver messages:\n   ${seedFailures.join('\n   ')}`);
  }

  // Init Solana devnet connection + auto-airdrop
  const { initSolana } = require('./services/solana');
  await initSolana();

  // Sweep executions orphaned in 'running'/'ready' (e.g. by a crash) so agent
  // status doesn't report WORKING forever; repeat every 5 minutes.
  const { sweepStaleExecutions } = require('./services/cognitive/ExecutionManager');
  try { await sweepStaleExecutions(); } catch (e) { console.error('Stale-execution sweep failed:', e.message); }
  setInterval(() => sweepStaleExecutions().catch(e => console.error('Stale-execution sweep failed:', e.message)), 5 * 60 * 1000);

  // Read the Telegram bot's messages (/start, /stop, link codes) while awake so
  // replies are prompt; the cron tick covers the time this host is asleep. On
  // by default only on Render: a local server polling the same bot would take
  // updates meant for the deployed one. TELEGRAM_BOT_POLL=true|false overrides.
  const botPoll = String(process.env.TELEGRAM_BOT_POLL || (process.env.RENDER ? 'true' : 'false')).toLowerCase();
  if (botPoll === 'true') {
    require('./services/telegramBot').startPolling(Number(process.env.TELEGRAM_BOT_POLL_SECONDS) || 30);
  }

  // Missions and briefings are started by the EXTERNAL cron service calling
  // /api/cron/tick and /api/cron/briefing — see routes/cron.js. There is
  // deliberately no in-process scheduler and no worker to start: this host
  // spins down when idle, so anything scheduled in-process simply stops firing.
  // Missions carry their own next_run_at, which the tick claims atomically.
  try {
    const due = await query(
      'SELECT count(*)::int AS n FROM agent_missions WHERE enabled = true');
    console.log(`🗓️ Missions: ${due.rows[0].n} enabled — fired by external cron via /api/cron/tick`);
  } catch (e) {
    console.error('⚠️ Could not read mission state:', e.message);
  }

  // The dream cycle (knowledge-graph consolidation) and the nightly digest are
  // fired by pg_cron via /api/cron/dream and /api/cron/digest, for the same
  // reason as missions: in-process timers reset on every deploy, so the 24h
  // digest never fired once the app was deployed more than daily. They also
  // ran from every local dev server against the shared database, decaying the
  // same edges twice. See routes/cron.js and scripts/pg_cron/.

  // Last, so the list of what is unconfigured sits directly above the banner
  // instead of scrolling away under the migration output.
  require('./config/envAudit').auditEnv();

  console.log('');
  console.log('╔══════════════════════════════════════╗');
  console.log('║   FinChat Backend  v0.2.0            ║');
  console.log('╠══════════════════════════════════════╣');
  console.log(`║   REST API  →  http://localhost:${PORT}  ║`);
  console.log(`║   Socket.io →  ws://localhost:${PORT}    ║`);
  console.log(`║   Health    →  /health               ║`);
  console.log('╚══════════════════════════════════════╝');
  console.log('');
});

module.exports = { app, io };

