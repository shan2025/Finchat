// services/cognitive/resumeState.js — rebuild a parked run's working state from
// its transcript (Sprint AD, Phase 3).
//
// The inverse of Transcript.js: execution_messages rows back into the
// accumulator the loop prompts from, so a resumed run continues with exactly
// the results it had gathered — the same entries, call ids and turn groups —
// instead of starting over from the goal text.
//
// Rules, each mirroring how the rows were written:
//   - an assistant row's tool_calls name the tool and input for each call id;
//   - a tool row answers one call id; a later row for the same id replaces the
//     earlier answer (that is how an approved call's real result is recorded,
//     since the table is append-only);
//   - a summary row with turn "compaction@N" replaced the first N entries of the
//     list as it stood when it was written.

const parseJson = (v, fallback) => {
  if (v == null) return fallback;
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch { return fallback; }
};

/**
 * @param {Array} rows - execution_messages rows in seq order
 * @returns {{ entries: Array, hasPlanned: boolean, nextSeq: number, nextSynthetic: number }}
 */
function stateFromTranscript(rows = []) {
  const calls = new Map();
  let entries = [];
  let hasPlanned = false;
  let maxSeq = -1;
  let maxSynthetic = -1;

  for (const r of rows) {
    maxSeq = Math.max(maxSeq, Number(r.seq));
    const turn = r.turn == null ? undefined : String(r.turn);

    if (r.role === 'assistant') {
      for (const c of parseJson(r.tool_calls, []) || []) {
        if (!c || !c.id) continue;
        calls.set(c.id, { tool: c.tool, input: c.input });
        if (c.tool === 'make_plan') hasPlanned = true;
      }
      continue;
    }

    if (r.role === 'tool') {
      if (turn && turn.startsWith('plan@')) hasPlanned = true;
      const synthetic = /^call_s(\d+)$/.exec(r.tool_call_id || '');
      if (synthetic) maxSynthetic = Math.max(maxSynthetic, Number(synthetic[1]));
      const call = calls.get(r.tool_call_id) || {};
      const content = r.content == null ? null : parseJson(r.content, r.content);
      const at = entries.findIndex(e => e.callId === r.tool_call_id);
      if (at >= 0) {
        entries[at] = { ...entries[at], result: content };
      } else {
        entries.push({
          tool: r.tool_name || call.tool,
          input: call.input ?? '',
          result: content,
          callId: r.tool_call_id,
          turn
        });
      }
      continue;
    }

    if (r.role === 'summary') {
      const replaced = parseInt(String(turn || '').split('@')[1], 10);
      const summary = {
        tool: 'compaction', input: '', result: parseJson(r.content, r.content),
        turn, callId: r.tool_call_id || undefined
      };
      entries = [summary, ...entries.slice(Number.isFinite(replaced) ? replaced : entries.length)];
    }
  }

  return { entries, hasPlanned, nextSeq: maxSeq + 1, nextSynthetic: maxSynthetic + 1 };
}

module.exports = { stateFromTranscript };
