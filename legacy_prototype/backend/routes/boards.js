// routes/boards.js — /api/boards, Kanban boards and queues (services/boards.js).
// A queue is a board with kind 'queue': columns are lanes (people), card order
// is work order, and PATCH {done} pops a task off its lane or puts it back.
//
//   GET    /                                  the caller's boards (each with its kind)
//   POST   /                                  {title, description?, columns?: [title], kind?: kanban|queue}
//   POST   /from-map                          {mapId, reuse?} → a board built from a mind map (reuse: its existing one)
//   POST   /generate                          {instruction, kind?} or multipart {instruction?, image, kind?} → one the AI plans
//   POST   /:boardId/mind-map                 the board as a mind map (its paired map if it has one)
//   GET    /:boardId                          board + columns + cards + attachments
//   PATCH  /:boardId                          {title?, description?}
//   DELETE /:boardId
//
//   POST   /:boardId/columns                  {title, color?}
//   PATCH  /:boardId/columns/:columnId        {title?, color?}
//   DELETE /:boardId/columns/:columnId        (its cards go with it)
//   POST   /:boardId/columns/order            {columnIds: [...]}
//
//   POST   /:boardId/cards                    {columnId, title, summary?, detail?, tags?, priority?, startDate?, endDate?, color?,
//                                              position?: back|front}
//   PATCH  /:boardId/cards/:cardId            any of the above (not position), plus done?: true|false on a queue
//   DELETE /:boardId/cards/:cardId
//   POST   /:boardId/cards/order              {columns: [{columnId, cardIds: [...]}]} — a drag
//
//   POST   /:boardId/attachments              multipart "files" (+ cardId)
//   POST   /:boardId/attachments/text         {cardId?, title?, text}
//   POST   /:boardId/attachments/links        {cardId?, links?: [{url,title?}], text?}
//   GET    /:boardId/attachments/:id          one attachment + its text
//   GET    /:boardId/attachments/:id/file     view it, or ?download=1
//   DELETE /:boardId/attachments/:id
//
//   GET    /:boardId/shares  ·  POST /:boardId/shares {includeDocs, expiresInDays, role}  ·  DELETE /:boardId/shares/:shareId
//
//   GET    /:boardId/members                  owner + editors
//   POST   /:boardId/members                  {identifier: email or username} → edit access (owner only)
//   DELETE /:boardId/members/:userId          owner removes anyone; an editor may remove themselves
//   POST   /:boardId/assistant                {message, history?} → {reply, ops[{…, line}]} — writes nothing
//   POST   /:boardId/assistant/apply          {ops, message} → runs the approved ops (multipart + "files" when ops attach them)
//   GET    /:boardId/activity                 ?before=ISO — who changed what, newest first (+ undoable, guest)
//   POST   /:boardId/activity/:id/undo        undo one change (owner and editors)
//   GET    /:boardId/guests                   who has edited through an edit link, numbered
//   POST   /:boardId/guests/:guestId/undo     undo everything that guest did that still stands
//   GET    /:boardId/stamp                    {updatedAt, byName} — "has someone else changed it?"
//
// Editors (migration 057) use every card/column/file route like the owner;
// deleting the board, share links and people are the owner's alone.
// GUESTS (migration 065) reach this router through an edit link —
// routes/sharedBoards.js resolves the link and the guest, sets req.boardGuest
// and passes on only the routes in GUEST_ROUTES there. Here they are just
// another actor: actor(req) is the user's id or {guestId}.
// A board you have no access to is 404, never 403 — a 403 would confirm it exists.
const express = require('express');
const router = express.Router();
const multer = require('multer');
const { requireAuth: requireUser } = require('../middleware/auth');
const Boards = require('../services/boards');
const Assistant = require('../services/boardAssistant');
const Revert = require('../services/boardRevert');

/** A guest already resolved by the edit-link router, or a signed-in user. */
const requireAuth = (req, res, next) => (req.boardGuest ? next() : requireUser(req, res, next));
const actor = (req) => (req.boardGuest ? { guestId: req.boardGuest.guestId } : req.user.id);
const { sendDocFile, capabilities } = require('../services/cognitive/mindMapDocFile');
const { prepareLinks, linkView } = require('../services/linkAttach');
const { shareLinks } = require('../services/shareLinks');

const shares = shareLinks({ table: 'board_shares', idCol: 'board_id', prefix: 'bsh', page: 'finchat_board_share.html', roles: true });

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 6 } });

// ── views ──────────────────────────────────────────────────────

function attView(a) {
  return {
    attachmentId: a.attachment_id,
    cardId: a.card_id || null,
    kind: a.kind,
    filename: a.filename,
    mimetype: a.mimetype,
    size: Number(a.size_bytes) || 0,
    chars: a.char_count,
    createdAt: a.created_at,
    ...capabilities(a),
    link: a.kind === 'link' ? linkView(a.url, a.provider) : null
  };
}

function boardView({ board, columns, cards, attachments }, { includeDocs = true } = {}) {
  return {
    board: {
      boardId: board.board_id, title: board.title, description: board.description, kind: board.kind || 'kanban',
      tagPalette: board.tag_palette || [], sourceMapId: board.source_map_id || null,
      // 'owner' | 'editor' for a signed-in member; absent on a public share read.
      access: board.access || undefined,
      createdAt: board.created_at, updatedAt: board.updated_at
    },
    columns: columns.map(c => ({ columnId: c.column_id, title: c.title, color: c.color, order: c.order_index })),
    cards: cards.map(k => ({
      cardId: k.card_id, columnId: k.column_id, title: k.title, summary: k.summary, detail: k.detail,
      tags: k.tags || [], priority: k.priority, color: k.color, order: k.order_index,
      startDate: k.start_date ? Boards.isoDate(k.start_date) : null,
      endDate: k.end_date ? Boards.isoDate(k.end_date) : null,
      doneAt: k.done_at || null
    })),
    includeDocs,
    attachments: includeDocs ? attachments.map(attView) : []
  };
}

/** One handler shape for every route: BoardError → its status, anything else → 500. */
const handle = (label, fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (err instanceof Boards.BoardError || err.status === 400) {
      return res.status(err.status || 400).json({ error: err.message });
    }
    console.error(`Boards ${label} error:`, err);
    res.status(500).json({ error: `Failed to ${label}` });
  }
};

// ── boards ─────────────────────────────────────────────────────

router.get('/', requireAuth, handle('list boards', async (req, res) => {
  const rows = await Boards.listBoards(req.user.id);
  res.json({ boards: rows.map(b => ({
    boardId: b.board_id, title: b.title, description: b.description, kind: b.kind || 'kanban', doneCount: b.done_count || 0,
    // A shared board's source map is the owner's, not something this user can open.
    sourceMapId: b.access === 'owner' ? (b.source_map_id || null) : null,
    access: b.access, ownerName: b.access === 'owner' ? null : b.owner_name, memberCount: b.member_count,
    columnCount: b.column_count, cardCount: b.card_count, updatedAt: b.updated_at
  })) });
}));

router.get('/destinations', requireUser, handle('list planning destinations', async (req, res) => {
  res.json({ boards: await Boards.listDestinations(req.user.id) });
}));

router.post('/', requireAuth, handle('create the board', async (req, res) => {
  const boardId = await Boards.createBoard(req.user.id, req.body || {});
  res.status(201).json({ ok: true, boardId });
}));

router.post('/from-map', requireAuth, handle('build a board from that map', async (req, res) => {
  const mapId = String(req.body?.mapId || '');
  if (!mapId) return res.status(400).json({ error: 'mapId is required' });
  // reuse: open the board already made from this map rather than a new copy.
  if (req.body?.reuse) {
    const existing = await Boards.boardForMap(req.user.id, mapId);
    if (existing) return res.json({ ok: true, boardId: existing, existed: true });
  }
  const boardId = await Boards.fromMindMap(req.user.id, mapId);
  res.status(201).json({ ok: true, boardId, existed: false });
}));

// JSON {instruction}, or multipart with "files" (up to 5: images, PDFs, Word,
// text) and/or a single "image" (the first version of this form), plus
// instruction. Images are capped at 8 MB in the service; documents at 15 MB here.
const planUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 6 } });
router.post('/generate', requireAuth, (req, res, next) => {
  planUpload.fields([{ name: 'image', maxCount: 1 }, { name: 'files', maxCount: 5 }])(req, res, (err) => {
    if (err && err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'Each file must be under 15 MB.' });
    if (err && err.code === 'LIMIT_UNEXPECTED_FILE') return res.status(400).json({ error: 'Attach at most 5 files.' });
    if (err) return res.status(400).json({ error: err.message });
    next();
  });
}, handle('build the board', async (req, res) => {
  const f = req.files || {};
  const out = await Boards.generateBoard(req.user.id, req.body?.instruction, {
    image: (f.image && f.image[0]) || null, files: f.files || [], kind: req.body?.kind || 'kanban'
  });
  res.status(201).json({ ok: true, ...out });
}));

router.post('/:boardId/mind-map', requireAuth, handle('make a mind map from the board', async (req, res) => {
  const out = await Boards.toMindMap(req.user.id, req.params.boardId, { fresh: req.body?.fresh === true });
  res.status(out.existed ? 200 : 201).json({ ok: true, ...out });
}));

router.get('/:boardId', requireAuth, handle('load the board', async (req, res) => {
  const view = boardView(await Boards.getBoard(req.params.boardId, actor(req)),
    { includeDocs: req.boardGuest ? req.boardGuest.includeDocs : true });
  // A guest's page needs to know who it is, to say "you" and offer a name.
  if (req.boardGuest) view.guest = { number: req.boardGuest.number, name: req.boardGuest.name, label: req.boardGuest.label };
  res.json(view);
}));

router.patch('/:boardId', requireAuth, handle('update the board', async (req, res) => {
  await Boards.updateBoard(req.params.boardId, req.user.id, req.body || {});
  res.json({ ok: true });
}));

router.delete('/:boardId', requireAuth, handle('delete the board', async (req, res) => {
  await Boards.deleteBoard(req.params.boardId, req.user.id);
  res.json({ ok: true });
}));

// ── columns ────────────────────────────────────────────────────

router.post('/:boardId/columns/order', requireAuth, handle('reorder columns', async (req, res) => {
  await Boards.orderColumns(req.params.boardId, actor(req), req.body?.columnIds);
  res.json({ ok: true });
}));

router.post('/:boardId/columns', requireAuth, handle('add the column', async (req, res) => {
  const columnId = await Boards.addColumn(req.params.boardId, actor(req), req.body || {});
  res.status(201).json({ ok: true, columnId });
}));

router.patch('/:boardId/columns/:columnId', requireAuth, handle('update the column', async (req, res) => {
  await Boards.updateColumn(req.params.boardId, actor(req), req.params.columnId, req.body || {});
  res.json({ ok: true });
}));

router.delete('/:boardId/columns/:columnId', requireAuth, handle('delete the column', async (req, res) => {
  await Boards.deleteColumn(req.params.boardId, actor(req), req.params.columnId);
  res.json({ ok: true });
}));

// ── cards ──────────────────────────────────────────────────────

router.post('/:boardId/cards/order', requireAuth, handle('move the card', async (req, res) => {
  await Boards.reorderCards(req.params.boardId, actor(req), req.body?.columns);
  res.json({ ok: true });
}));

router.post('/:boardId/cards', requireAuth, handle('add the card', async (req, res) => {
  const cardId = await Boards.addCard(req.params.boardId, actor(req), req.body || {});
  res.status(201).json({ ok: true, cardId });
}));

router.patch('/:boardId/cards/:cardId', requireAuth, handle('update the card', async (req, res) => {
  await Boards.updateCard(req.params.boardId, actor(req), req.params.cardId, req.body || {});
  res.json({ ok: true });
}));

router.delete('/:boardId/cards/:cardId', requireAuth, handle('delete the card', async (req, res) => {
  await Boards.deleteCard(req.params.boardId, actor(req), req.params.cardId);
  res.json({ ok: true });
}));

// ── attachments ────────────────────────────────────────────────

router.post('/:boardId/attachments', requireAuth, (req, res, next) => {
  upload.array('files', 6)(req, res, (err) => {
    if (err && err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'Each file must be under 15 MB.' });
    if (err) return res.status(400).json({ error: err.message });
    next();
  });
}, handle('attach the files', async (req, res) => {
  if (!req.files || !req.files.length) return res.status(400).json({ error: 'No files uploaded (field name: "files")' });
  await Boards.requireBoard(req.params.boardId, actor(req));
  const cardId = await Boards.requireCard(req.params.boardId, req.body?.cardId || null);
  const saved = [];
  for (const f of req.files) saved.push(attView(await Boards.attachUpload(req.params.boardId, cardId, actor(req), f)));
  res.status(201).json({ ok: true, attachments: saved });
}));

router.post('/:boardId/attachments/text', requireAuth, handle('save the note', async (req, res) => {
  await Boards.requireBoard(req.params.boardId, actor(req));
  const cardId = await Boards.requireCard(req.params.boardId, req.body?.cardId || null);
  const text = String(req.body?.text || '').replace(/\r\n/g, '\n').trim().slice(0, 20000);
  if (!text) return res.status(400).json({ error: 'text is required' });
  const title = String(req.body?.title || '').replace(/\s+/g, ' ').trim().slice(0, 200)
    || (text.replace(/\s+/g, ' ').slice(0, 60) + (text.length > 60 ? '…' : ''));
  const a = await Boards.insertAttachment({
    boardId: req.params.boardId, cardId, userId: actor(req), kind: 'text',
    filename: title, mimetype: 'text/plain', size: Buffer.byteLength(text, 'utf8'), text
  });
  res.status(201).json({ ok: true, attachment: attView(a) });
}));

router.post('/:boardId/attachments/links', requireAuth, handle('attach the links', async (req, res) => {
  await Boards.requireBoard(req.params.boardId, actor(req));
  const cardId = await Boards.requireCard(req.params.boardId, req.body?.cardId || null);
  const { links, rejected } = await prepareLinks(req.boardGuest ? null : req.user.id, { links: req.body?.links, text: req.body?.text });
  if (!links.length) return res.status(400).json({ error: 'No usable links — paste full http(s) addresses.', rejected });
  const saved = [];
  for (const l of links) {
    saved.push(attView(await Boards.insertAttachment({
      boardId: req.params.boardId, cardId, userId: actor(req), kind: 'link',
      filename: l.title, url: l.url, provider: l.provider
    })));
  }
  res.status(201).json({ ok: true, attachments: saved, rejected });
}));

router.get('/:boardId/attachments/:id', requireAuth, handle('load the attachment', async (req, res) => {
  await Boards.requireBoard(req.params.boardId, actor(req), 'view');
  const a = await Boards.getAttachment(req.params.boardId, req.params.id);
  if (!a) return res.status(404).json({ error: 'Attachment not found' });
  res.json({ attachment: { ...attView(a), text: a.extracted || '' } });
}));

router.get('/:boardId/attachments/:id/file', requireAuth, handle('load the file', async (req, res) => {
  await Boards.requireBoard(req.params.boardId, actor(req), 'view');
  const a = await Boards.getAttachment(req.params.boardId, req.params.id, { withData: true });
  if (!a) return res.status(404).json({ error: 'Attachment not found' });
  res.set('Cache-Control', 'private, max-age=3600');
  if (!sendDocFile(res, a, { download: req.query.download === '1' })) {
    res.status(404).json({ error: 'This attachment has no stored file or text.' });
  }
}));

router.delete('/:boardId/attachments/:id', requireAuth, handle('remove the attachment', async (req, res) => {
  await Boards.deleteAttachment(req.params.boardId, actor(req), req.params.id);
  res.json({ ok: true });
}));

// ── share links ────────────────────────────────────────────────

// Links are the owner's to make and revoke — an edit link hands out edit
// access, and deciding who gets that is the owner's call.
router.get('/:boardId/shares', requireAuth, handle('load share links', async (req, res) => {
  await Boards.requireBoard(req.params.boardId, req.user.id, 'owner');
  res.json({ shares: await shares.list(req.params.boardId) });
}));

router.post('/:boardId/shares', requireAuth, handle('create a share link', async (req, res) => {
  await Boards.requireBoard(req.params.boardId, req.user.id, 'owner');
  const role = req.body?.role === 'edit' ? 'edit' : 'view';
  const share = await shares.create(req.params.boardId, req.user.id, {
    includeDocs: req.body?.includeDocs !== false, expiresInDays: req.body?.expiresInDays ?? null, role
  });
  await Boards.record(req.params.boardId, req.user.id, 'share_link',
    role === 'edit' ? 'created an edit link' : 'created a view-only link', { shareId: share.shareId, role });
  res.status(201).json({ ok: true, share });
}));

router.delete('/:boardId/shares/:shareId', requireAuth, handle('revoke the share link', async (req, res) => {
  await Boards.requireBoard(req.params.boardId, req.user.id, 'owner');
  const share = await shares.revoke(req.params.boardId, req.params.shareId);
  if (!share) return res.status(404).json({ error: 'Share link not found' });
  await Boards.record(req.params.boardId, req.user.id, 'revoke_link',
    `turned off ${share.role === 'edit' ? 'an edit' : 'a view-only'} link`, { shareId: share.shareId });
  res.json({ ok: true, share });
}));

// ── people ─────────────────────────────────────────────────────

router.get('/:boardId/members', requireAuth, handle('load who has access', async (req, res) => {
  res.json(await Boards.listMembers(req.params.boardId, req.user.id));
}));

router.post('/:boardId/members', requireAuth, handle('invite them', async (req, res) => {
  const member = await Boards.addMember(req.params.boardId, req.user.id, { identifier: req.body?.identifier });
  res.status(member.added ? 201 : 200).json({ ok: true, member });
}));

router.delete('/:boardId/members/:userId', requireAuth, handle('remove them', async (req, res) => {
  await Boards.removeMember(req.params.boardId, req.user.id, req.params.userId);
  res.json({ ok: true });
}));

// ── AI assistant ───────────────────────────────────────────────
// Plan first (nothing written), apply only what the user approved.

// JSON {message, history}, or multipart with up to 5 "files" (history as a JSON string).
router.post('/:boardId/assistant', requireAuth, (req, res, next) => {
  planUpload.array('files', 5)(req, res, (err) => {
    if (err && err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'Each file must be under 15 MB.' });
    if (err && err.code === 'LIMIT_UNEXPECTED_FILE') return res.status(400).json({ error: 'Attach at most 5 files.' });
    if (err) return res.status(400).json({ error: err.message });
    next();
  });
}, handle('ask the AI', async (req, res) => {
  let history = req.body?.history;
  if (typeof history === 'string') { try { history = JSON.parse(history); } catch (e) { history = []; } }
  const out = await Assistant.plan(req.params.boardId, req.user.id, req.body?.message, history, { files: req.files || [] });
  res.json({ ok: true, ...out });
}));

// JSON {ops, message}, or multipart with the message's "files" again (ops as a
// JSON string) when an approved op attaches them to a card — ops name a file by
// its index in that list.
router.post('/:boardId/assistant/apply', requireAuth, (req, res, next) => {
  planUpload.array('files', 5)(req, res, (err) => {
    if (err && err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'Each file must be under 15 MB.' });
    if (err && err.code === 'LIMIT_UNEXPECTED_FILE') return res.status(400).json({ error: 'Attach at most 5 files.' });
    if (err) return res.status(400).json({ error: err.message });
    next();
  });
}, handle('apply the changes', async (req, res) => {
  let ops = req.body?.ops;
  if (typeof ops === 'string') { try { ops = JSON.parse(ops); } catch (e) { ops = []; } }
  const out = await Assistant.apply(req.params.boardId, req.user.id, ops, req.body?.message, { files: req.files || [] });
  res.json({ ok: true, ...out });
}));

// ── history ────────────────────────────────────────────────────

router.get('/:boardId/activity', requireAuth, handle('load the history', async (req, res) => {
  const rows = await Boards.listActivity(req.params.boardId, actor(req), { before: req.query.before, limit: req.query.limit });
  const me = req.boardGuest ? { guest: req.boardGuest.guestId } : { user: req.user.id };
  res.json({ activity: rows.map(a => ({
    activityId: a.activity_id, userId: a.user_id, guestId: a.guest_id || null,
    userName: a.guest_id ? Boards.guestLabel(a.guest_number, a.guest_name) : (a.user_name || 'Someone'),
    guest: a.guest_id ? { number: a.guest_number, name: a.guest_name } : null,
    you: a.guest_id ? a.guest_id === me.guest : (!!a.user_id && a.user_id === me.user),
    action: a.action, summary: a.summary, details: a.details || {}, at: a.created_at,
    // Guests cannot undo, so they are never told something can be.
    undoable: !req.boardGuest && a.undoable && !a.reverted_at,
    revertedAt: a.reverted_at || null, revertedBy: a.reverted_at ? (a.reverted_by_name || 'Someone') : null
  })) });
}));

router.post('/:boardId/activity/:activityId/undo', requireAuth, handle('undo that change', async (req, res) => {
  res.json({ ok: true, ...await Revert.revertActivity(req.params.boardId, actor(req), req.params.activityId) });
}));

router.get('/:boardId/guests', requireAuth, handle('load the guests', async (req, res) => {
  const rows = await Boards.listGuests(req.params.boardId, actor(req));
  res.json({ guests: rows.map(g => ({
    guestId: g.guest_id, number: g.number, name: g.name, label: Boards.guestLabel(g.number, g.name),
    changes: g.changes, undoable: g.undoable, firstSeen: g.created_at, lastSeen: g.last_seen_at
  })) });
}));

router.post('/:boardId/guests/:guestId/undo', requireAuth, handle('undo that guest\'s changes', async (req, res) => {
  res.json({ ok: true, ...await Revert.revertGuest(req.params.boardId, actor(req), req.params.guestId) });
}));

router.get('/:boardId/stamp', requireAuth, handle('check the board', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const s = await Boards.boardStamp(req.params.boardId, actor(req));
  const byYou = req.boardGuest ? s.byGuest === req.boardGuest.guestId : (!!s.byId && s.byId === req.user.id);
  res.json({ updatedAt: s.updatedAt, byName: s.byName, byYou });
}));

module.exports = router;
module.exports.boardView = boardView;
module.exports.attView = attView;
module.exports.shares = shares;
