// services/cognitive/Transcript.js — writes a run's messages to
// execution_messages as the run goes (Sprint AD, Phase 2).
//
// The loop keeps working from its in-memory accumulator; this is the durable
// copy of it, so a parked or interrupted run can later be resumed from what it
// actually did (Phase 3). Rows are protocol-neutral, and grouped the way
// ContextBuilder.renderNativeToolTurns renders them, with the call ids stamped
// here onto the loop's own entries — so a transcript read back renders to the
// prompt the run saw.
//
// Writes are queued in order and never throw (the repository swallows its own
// failures). The loop awaits flush() before it returns, parks or fails, so the
// transcript is complete whenever the execution row says the run stopped.

// Trust levels come from the runtime's tool provider (runtime/ports.js).
const ports = require('./runtime/ports');
const toolTrust = (name) => ports.tools().trust(name);

/**
 * @param {object} opts
 * @param {number} [opts.startSeq] - a resumed run continues the saved numbering
 * @param {number} [opts.written] - how many accumulated results are already saved
 * @param {number} [opts.syntheticStart] - first free call_s<n> id
 */
function createTranscript({ executionId, repository, startSeq = 0, written: alreadyWritten = 0, syntheticStart = 0 }) {
  let seq = startSeq;
  let written = alreadyWritten; // how many accumulated tool results are already saved
  let synthetic = syntheticStart; // ids for results that arrived without one (JSON turns, plan steps)
  let chain = Promise.resolve();
  const enqueue = (rows) => {
    if (!rows.length) return;
    chain = chain.then(() => repository.append(executionId, rows)).catch(() => {});
  };
  const row = (m) => ({ seq: seq++, ...m });

  return {
    /** The user's goal — the first row. */
    goal(text) {
      enqueue([row({ role: 'user', content: text })]);
    },

    /**
     * Everything the loop added to its results since the last call, as
     * assistant tool-call rows followed by one tool row per result, grouped by
     * turn. `thought` and the turn's token cost go on the first assistant row.
     */
    results(accumulated, { thought = null, tokens = null, cachedTokens = null } = {}) {
      const fresh = accumulated.slice(written);
      written = accumulated.length;
      if (!fresh.length) return;
      // Stamp a permanent id on any result that has none. It is written onto the
      // entry itself, so the prompt the next turn renders uses the same id as
      // the saved row — and keeps using it after compaction shortens the list,
      // which would renumber ids derived from position.
      for (const e of fresh) if (!e.callId && e.tool !== 'compaction') e.callId = `call_s${synthetic++}`;
      const rows = [];
      let i = 0;
      let first = true;
      while (i < fresh.length) {
        const turn = fresh[i].turn;
        const group = [];
        do { group.push(i); i++; } while (i < fresh.length && turn !== undefined && fresh[i].turn === turn);
        const idOf = (j) => fresh[j].callId;
        if (fresh[group[0]].tool === 'compaction') {
          const e = fresh[group[0]];
          rows.push(row({ role: 'summary', content: JSON.stringify(e.result), toolName: 'compaction', trust: toolTrust('compaction'), turn: e.turn, toolCallId: e.callId }));
          continue;
        }
        rows.push(row({
          role: 'assistant',
          content: first ? thought : null,
          toolCalls: group.map(j => ({ id: idOf(j), tool: fresh[j].tool, input: fresh[j].input })),
          turn,
          tokens: first ? tokens : null,
          cachedTokens: first ? cachedTokens : null
        }));
        first = false;
        for (const j of group) {
          const r = fresh[j].result;
          rows.push(row({
            role: 'tool',
            content: typeof r === 'string' ? r : JSON.stringify(r),
            toolCallId: idOf(j),
            toolName: fresh[j].tool,
            trust: toolTrust(fresh[j].tool),
            turn
          }));
        }
      }
      enqueue(rows);
    },

    /**
     * Compaction replaced the oldest results with one summary entry. The rows
     * already written stay (the transcript is append-only); the accumulator's
     * new shape is what later rows are counted against.
     */
    compacted(newAccumulated) {
      const summary = newAccumulated[0];
      enqueue([row({ role: 'summary', content: JSON.stringify(summary.result), toolName: 'compaction', trust: toolTrust('compaction'), turn: summary.turn, toolCallId: summary.callId })]);
      written = newAccumulated.length;
    },

    /** A user-side note: what the person said when the run resumed. */
    note(text) {
      enqueue([row({ role: 'user', content: text })]);
    },

    /**
     * A new answer for a call already in the transcript — the approved call's
     * real result. The table is append-only, so it is a second tool row for the
     * same id; resumeState keeps the later one.
     */
    replaced(entry) {
      const r = entry.result;
      enqueue([row({
        role: 'tool',
        content: typeof r === 'string' ? r : JSON.stringify(r),
        toolCallId: entry.callId,
        toolName: entry.tool,
        trust: toolTrust(entry.tool),
        turn: entry.turn
      })]);
    },

    /** The final answer. */
    answer(text, { tokens = null, cachedTokens = null } = {}) {
      enqueue([row({ role: 'assistant', content: text, tokens, cachedTokens })]);
    },

    /** Resolves once every queued write has been attempted. */
    flush() { return chain; },

    get nextSeq() { return seq; }
  };
}

module.exports = { createTranscript };
