// repositories/ExecutionMessageRepository.js — all SQL for `execution_messages`,
// the run transcript (migration 066, Sprint AD Phase 2).
//
// Same two rules as ExecutionRepository: no SQL for this table lives anywhere
// else, and `query` is injected so the statements are testable without a
// database.
//
// The table may not exist yet: code reaches Render before a migration is run by
// hand. Writes therefore never throw — a transcript that failed to save costs a
// later resume, not the answer the user is waiting for — and the first failure
// is logged once rather than on every turn.

const COLUMNS = 'execution_id, seq, role, content, tool_calls, tool_call_id, tool_name, trust, turn, tokens, cached_tokens';
const PER_ROW = 11;

function createExecutionMessageRepository({ query } = {}) {
  const run = (sql, params) => {
    const q = query || require('../database').query;
    return q(sql, params);
  };
  let warned = false;

  return {
    /**
     * Append messages in one statement. Each message: { seq, role, content?,
     * toolCalls?, toolCallId?, toolName?, trust?, turn?, tokens?, cachedTokens? }.
     * @returns {Promise<boolean>} whether the rows were written
     */
    async append(executionId, messages) {
      if (!executionId || !Array.isArray(messages) || messages.length === 0) return true;
      const params = [];
      const tuples = messages.map((m, i) => {
        params.push(
          executionId, m.seq, m.role,
          m.content == null ? null : String(m.content),
          m.toolCalls ? JSON.stringify(m.toolCalls) : null,
          m.toolCallId || null, m.toolName || null, m.trust || null,
          m.turn == null ? null : String(m.turn),
          Number.isFinite(m.tokens) ? Math.round(m.tokens) : null,
          Number.isFinite(m.cachedTokens) ? Math.round(m.cachedTokens) : null
        );
        const base = i * PER_ROW;
        return `(${Array.from({ length: PER_ROW }, (_, k) => `$${base + k + 1}`).join(', ')})`;
      });
      try {
        await run(
          `INSERT INTO execution_messages (${COLUMNS}) VALUES ${tuples.join(', ')}
           ON CONFLICT (execution_id, seq) DO NOTHING`,
          params);
        return true;
      } catch (err) {
        if (!warned) {
          warned = true;
          console.warn(`⚠️ ExecutionMessageRepository: transcript not saved (${err.message}) — has migration 066 run?`);
        }
        return false;
      }
    },

    /** The whole transcript, in order. [] when there is none (or no table yet). */
    async listByExecution(executionId) {
      try {
        const res = await run(
          `SELECT ${COLUMNS}, created_at FROM execution_messages
            WHERE execution_id = $1 ORDER BY seq ASC`,
          [executionId]);
        return res.rows;
      } catch {
        return [];
      }
    }
  };
}

const executionMessageRepository = createExecutionMessageRepository();

module.exports = { createExecutionMessageRepository, executionMessageRepository };
