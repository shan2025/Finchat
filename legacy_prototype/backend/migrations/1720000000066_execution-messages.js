/* eslint-disable camelcase */

// execution_messages — the run's transcript, one row per message (Sprint AD,
// Phase 2).
//
// Until now the loop's working memory was an in-memory array: the tool calls a
// run made, and what came back, lived only as long as the process. A run parked
// for approval was resumed by starting a NEW run from the goal text, everything
// it had gathered lost; a Render restart lost an in-flight mission outright; and
// nothing recorded which call produced which result. This table is that array,
// written as the run goes, so Phase 3 can resume a run where it stopped.
//
// Append-only and protocol-neutral: a row is the user's goal, an assistant turn
// (its text, and the calls it made), a tool result answering one call, or a
// compaction summary standing in for older results. Both the JSON and the
// native protocol render their prompts from the same rows.
//
// RLS ON with no policies, as migrations 023/024/038: Supabase's anon and
// authenticated roles are denied outright, and the backend connects as the
// owner. Tool results carry the user's portfolio, inbox matches and resume, so
// this belongs with the most sensitive tables.

exports.up = (pgm) => {
  pgm.createTable('execution_messages', {
    execution_id: { type: 'text', notNull: true, references: '"executions"', onDelete: 'CASCADE' },
    seq: { type: 'integer', notNull: true },
    // user | assistant | tool | summary
    role: { type: 'text', notNull: true },
    content: { type: 'text' },
    // assistant turns: [{ id, tool, input }]
    tool_calls: { type: 'jsonb' },
    // tool rows: which call this answers, which tool, and its trust level
    tool_call_id: { type: 'text' },
    tool_name: { type: 'text' },
    trust: { type: 'text' },
    // the loop's turn number, so parallel calls and their results group together
    turn: { type: 'text' },
    // the turn's token cost (assistant rows) — raw and cached, as inference reported them
    tokens: { type: 'integer' },
    cached_tokens: { type: 'integer' },
    created_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') }
  });
  pgm.addConstraint('execution_messages', 'execution_messages_pkey', { primaryKey: ['execution_id', 'seq'] });
  pgm.addConstraint('execution_messages', 'execution_messages_role_check', {
    check: "role IN ('user', 'assistant', 'tool', 'summary')"
  });
  pgm.sql('ALTER TABLE "execution_messages" ENABLE ROW LEVEL SECURITY');
};

exports.down = (pgm) => {
  pgm.dropTable('execution_messages');
};
