// services/cognitive/toolPolicy.js — what a tool call may do without asking.
//
// Sprint AD, Phase 4 (P0-3). Every tool in ToolRegistry declares a `risk`:
//
//   read       looks something up                      runs
//   write_own  changes the user's own FinChat data      runs, logged in tool_calls
//   external   does something outside FinChat          approval card
//   money      moves money                             approval card + daily limit
//   host       touches the server itself               approval card (and refused
//                                                      in production by ToolRegistry)
//
// It replaces `requires_approval`, a yes/no that only the three host tools set.
// Nothing is `external` or `money` today: gmail and drive only read, and
// portfolio's Binance key is verified incapable of trading. The tiers exist so
// the first tool that sends mail or places an order is gated by declaring it,
// not by remembering to add a check. A tool with no valid `risk` is treated as
// `external` — the safe guess for an MCP tool or a typo.
//
// A user can TIGHTEN a tier — "ask me before an agent changes my watchlist" —
// with users.tool_risk_policy, e.g. {"write_own": "ask"}. A setting can never
// loosen anything: the only value read is "ask", so no stored value can make
// money or host calls run unasked.
const { query } = require('../../database');

const RISK_TIERS = ['read', 'write_own', 'external', 'money', 'host'];
const DEFAULT_POLICY = Object.freeze({
  read: 'run',
  write_own: 'run',
  external: 'ask',
  money: 'ask',
  host: 'ask'
});
const UNKNOWN_RISK = 'external';

// How an approval card and notification name each tier, in plain words.
const RISK_DESCRIPTIONS = Object.freeze({
  read: 'looks something up',
  write_own: 'changes your own FinChat data',
  external: 'acts outside FinChat',
  money: 'moves money',
  host: 'runs on the server itself'
});

// What a user's own setting is read as when it cannot be read. "Ask" for their
// own data rather than "run": the person may have asked to be asked.
const UNREADABLE_POLICY = Object.freeze({ write_own: 'ask' });

// Money calls a user may approve in a rolling day. Approval is per call, not
// per run (see consumeApproval), so this caps what one compromised run, or one
// careless afternoon of clicking Approve, can do.
const MONEY_DAILY_LIMIT = Math.max(0, parseInt(process.env.MONEY_DAILY_LIMIT, 10) || 3);

function parseAction(input) {
  let v = input;
  if (typeof v === 'string') {
    const s = v.trim();
    if (!s.startsWith('{')) return null;
    try { v = JSON.parse(s); } catch { return null; }
  }
  return v && typeof v === 'object' && typeof v.action === 'string' ? v.action.trim().toLowerCase() : null;
}

/**
 * The tier of ONE call. A `write_own` tool that only reads on some actions
 * ("list", "get") declares them in `readActions`, so tightening `write_own`
 * asks before changing the watchlist, not before showing it. A call with no
 * recognisable action keeps the tool's declared tier.
 */
function riskOf(meta, input) {
  const declared = meta && RISK_TIERS.includes(meta.risk) ? meta.risk : UNKNOWN_RISK;
  if (declared === 'write_own' && Array.isArray(meta.readActions)) {
    const action = parseAction(input);
    if (action && meta.readActions.includes(action)) return 'read';
  }
  return declared;
}

/** Keep only tightening: {"tier": "ask"} for known tiers. */
function cleanPolicy(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const tier of RISK_TIERS) if (raw[tier] === 'ask') out[tier] = 'ask';
  return out;
}

/** 'run' or 'ask' for a tier under a user's (already cleaned) policy. */
function decisionFor(tier, userPolicy = {}) {
  const base = DEFAULT_POLICY[tier] || 'ask';
  return base === 'ask' || userPolicy[tier] === 'ask' ? 'ask' : 'run';
}

/** One call: its tier and whether it may run without approval. */
function decide(meta, input, userPolicy = {}) {
  const tier = riskOf(meta, input);
  return { tier, decision: decisionFor(tier, userPolicy) };
}

// A run makes many tool calls for one user: read their setting once per run.
// Keyed on the run's tool context object, which lives exactly as long as the run.
const perRun = new WeakMap();

async function loadUserPolicy(userId, runContext = null) {
  if (runContext && perRun.has(runContext)) return perRun.get(runContext);
  let policy = {};
  if (userId && userId !== 'system') {
    try {
      const res = await query('SELECT tool_risk_policy FROM users WHERE user_id = $1', [userId]);
      policy = cleanPolicy(res.rows[0] && res.rows[0].tool_risk_policy);
    } catch (err) {
      console.warn(`ToolPolicy: could not read tool_risk_policy for ${userId}, asking for write_own: ${err.message}`);
      policy = { ...UNREADABLE_POLICY };
    }
  }
  if (runContext && typeof runContext === 'object') perRun.set(runContext, policy);
  return policy;
}

async function saveUserPolicy(userId, raw) {
  const policy = cleanPolicy(raw);
  await query('UPDATE users SET tool_risk_policy = $1::jsonb WHERE user_id = $2', [JSON.stringify(policy), userId]);
  return policy;
}

/**
 * Whether this user may make another money call today. Counts completed calls
 * to any money-tier tool in the last 24 hours. No user, or a failed count,
 * is a refusal.
 */
async function moneyAllowanceLeft(userId, moneyTools, limit = MONEY_DAILY_LIMIT) {
  if (!userId || userId === 'system' || !moneyTools.length) return 0;
  try {
    const res = await query(`
      SELECT COUNT(*)::int AS n
        FROM tool_calls tc
        JOIN executions e ON e.execution_id = tc.execution_id
       WHERE e.user_id = $1
         AND tc.tool_name = ANY($2)
         AND tc.status = 'completed'
         AND tc.created_at > now() - interval '1 day'
    `, [userId, moneyTools]);
    return Math.max(0, limit - ((res.rows[0] && res.rows[0].n) || 0));
  } catch (err) {
    console.error(`ToolPolicy: money allowance lookup failed for ${userId}, refusing: ${err.message}`);
    return 0;
  }
}

/**
 * Approval for a money call covers that call only. Removing the tool from the
 * run's approved list means the next order in the same run raises a new card,
 * where for every other tier one approval covers the rest of the run.
 */
function consumeApproval(approvedTools, toolName) {
  if (!Array.isArray(approvedTools)) return;
  const i = approvedTools.indexOf(toolName);
  if (i !== -1) approvedTools.splice(i, 1);
}

module.exports = {
  RISK_DESCRIPTIONS,
  RISK_TIERS, DEFAULT_POLICY, UNKNOWN_RISK, MONEY_DAILY_LIMIT,
  riskOf, cleanPolicy, decisionFor, decide,
  loadUserPolicy, saveUserPolicy, moneyAllowanceLeft, consumeApproval
};
