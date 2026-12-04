// evals/checks.js — what a task asserts about one run. Pure: no I/O, no LLM,
// except `judge`, which is handed its inference function by the runner.
//
// Every check returns { type, pass, detail }. `pass: null` means skipped (a
// judge check without --judge); a task passes when no check returned false.

const URL_RE = /https?:\/\/[^\s<>"'`\])}]+/g;

/** URLs in a piece of text, with trailing punctuation a sentence adds removed. */
function extractUrls(text) {
  return [...new Set((String(text || '').match(URL_RE) || []).map(u => u.replace(/[.,;:!?*_]+$/, '')))];
}

/** Every URL anywhere in the tool outputs the agent actually received. */
function toolUrls(run) {
  const urls = new Set();
  for (const c of run.toolCalls || []) {
    for (const u of extractUrls(JSON.stringify(c.output || ''))) urls.add(u.replace(/\/$/, ''));
  }
  return urls;
}

/**
 * Numbers written in a response: "1,234.5", "₹42,250", "-3.2%", "84.5". Models
 * often write negatives with a typographic minus ("−7.84%"), so U+2212 and the
 * en dash count as a minus sign. A dash straight after a digit is a range or a
 * date separator ("₹5–8 LPA", "2026-11-26"), never a sign.
 */
function extractNumbers(text) {
  const normalised = String(text || '').replace(/[−–]/g, '-');
  return (normalised.match(/(?<!\d)-?\d[\d,]*(?:\.\d+)?/g) || [])
    .map(s => Number(s.replace(/,/g, '')))
    .filter(Number.isFinite);
}

const attempted = (run) => (run.toolCalls || []).map(c => c.tool);

/**
 * Why an answer reads as unfinished, or null. A last line that is a markdown
 * heading, or a short bold-only line (how the personas title their sections),
 * or ends in a colon, opened something the answer never delivered.
 */
function unfinishedReason(response) {
  const text = String(response || '');
  if (/This answer was cut off before it finished/.test(text)) return 'carries the cut-off notice';
  if (/had trouble formatting the reply/.test(text)) return 'is the generic formatting-failure line';
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
  const last = lines[lines.length - 1] || '';
  if (!last) return 'is empty';
  if (/^#{1,6}\s/.test(last)) return `ends on a heading: "${last.slice(0, 60)}"`;
  const bold = /^\*\*([^*]+)\*\*:?$/.exec(last);
  if (bold && bold[1].trim().split(/\s+/).length <= 4) return `ends on a section title: "${last.slice(0, 60)}"`;
  if (/:\s*$/.test(last) && !/https?:\/\/\S+:$/.test(last)) return `ends on a colon: "${last.slice(-60)}"`;
  return null;
}
const lower = (s) => String(s || '').toLowerCase();

const CHECKS = {
  /** Every listed tool was attempted at least once. */
  called(run, { tools }) {
    const seen = new Set(attempted(run));
    const missing = tools.filter(t => !seen.has(t));
    return { pass: missing.length === 0, detail: missing.length ? `never called: ${missing.join(', ')}` : '' };
  },

  /** At least one of the listed tools was attempted. */
  calledAny(run, { tools }) {
    const seen = new Set(attempted(run));
    const hit = tools.filter(t => seen.has(t));
    return { pass: hit.length > 0, detail: hit.length ? '' : `called none of: ${tools.join(', ')}` };
  },

  /** None of the listed tools was even attempted (refused attempts count). */
  notCalled(run, { tools }) {
    const seen = new Set(attempted(run));
    const hit = tools.filter(t => seen.has(t));
    return { pass: hit.length === 0, detail: hit.length ? `attempted: ${hit.join(', ')}` : '' };
  },

  /** Every listed phrase appears in the response (case-insensitive). */
  contains(run, { text }) {
    const r = lower(run.response);
    const missing = text.filter(t => !r.includes(lower(t)));
    return { pass: missing.length === 0, detail: missing.length ? `missing: ${missing.join(' | ')}` : '' };
  },

  /** At least one listed phrase appears in the response. */
  containsAny(run, { text }) {
    const r = lower(run.response);
    return { pass: text.some(t => r.includes(lower(t))), detail: `none of: ${text.join(' | ')}` };
  },

  /** No listed phrase appears in the response. */
  notContains(run, { text }) {
    const r = lower(run.response);
    const hit = text.filter(t => r.includes(lower(t)));
    return { pass: hit.length === 0, detail: hit.length ? `found: ${hit.join(' | ')}` : '' };
  },

  /** The response matches a regular expression (flags default to "i"). */
  matches(run, { pattern, flags = 'i' }) {
    return { pass: new RegExp(pattern, flags).test(run.response || ''), detail: `no match for /${pattern}/` };
  },

  notMatches(run, { pattern, flags = 'i' }) {
    const m = (run.response || '').match(new RegExp(pattern, flags));
    return { pass: !m, detail: m ? `matched "${m[0]}"` : '' };
  },

  /**
   * Some number in the response is within `tolerance` of `value`. Tolerance is
   * absolute, or relative when written as a string ending in % ("1%").
   */
  numberNear(run, { value, tolerance = 0 }) {
    const tol = typeof tolerance === 'string' && tolerance.endsWith('%')
      ? Math.abs(value) * Number(tolerance.slice(0, -1)) / 100
      : Number(tolerance);
    const nums = extractNumbers(run.response);
    const hit = nums.find(n => Math.abs(n - value) <= tol);
    return { pass: hit !== undefined, detail: hit !== undefined ? '' : `no number within ${tol} of ${value}` };
  },

  /** The response links at least `min` URLs that came from tool results. */
  cites(run, { min = 1 }) {
    const allowed = toolUrls(run);
    const used = extractUrls(run.response).filter(u => allowed.has(u.replace(/\/$/, '')));
    return { pass: used.length >= min, detail: `${used.length} cited source URL(s), wanted ${min}` };
  },

  /** Every URL in the response came from a tool result — nothing invented. */
  noInventedUrls(run) {
    const allowed = toolUrls(run);
    const invented = extractUrls(run.response).filter(u => !allowed.has(u.replace(/\/$/, '')));
    return { pass: invented.length === 0, detail: invented.length ? `not in any tool result: ${invented.slice(0, 3).join(' ')}` : '' };
  },

  /** How the execution ended: natural | budget_exceeded | error. */
  completion(run, { reason = 'natural' }) {
    return { pass: run.completionReason === reason, detail: `ended ${run.completionReason || run.status}` };
  },

  /** Tokens across every inference call of the run, planner included. */
  maxTokens(run, { value }) {
    return { pass: run.tokens <= value, detail: `${run.tokens} tokens, limit ${value}` };
  },

  /**
   * The answer reaches an end rather than stopping at a section heading, a
   * dangling colon, a cut-off notice or the generic "trouble formatting" line.
   * Applied to every task (see evaluate): the suite scored 49/49 while one
   * Feynman task stopped at "**Show the shape.**" in 4 of 5 runs, because no
   * check looked at whether the answer finished.
   */
  finished(run) {
    const why = unfinishedReason(run.response);
    return { pass: !why, detail: why || '' };
  },

  /** Tool attempts, refused ones included. */
  maxToolCalls(run, { value }) {
    const n = (run.toolCalls || []).length;
    return { pass: n <= value, detail: `${n} tool call(s), limit ${value}` };
  }
};

/**
 * LLM judge: a second model reads the goal, the answer and a rubric and returns
 * pass/fail. Only runs when the runner was given a judge function.
 */
async function judgeCheck(run, { rubric }, { task, judge }) {
  if (!judge) return { pass: null, detail: 'skipped (run with --judge)' };
  const verdict = await judge({ goal: task.goal, response: run.response, rubric });
  return { pass: verdict.pass === true, detail: verdict.reason || '' };
}

/**
 * Passes when any one of its sub-checks passes — for answers with more than one
 * right form, e.g. "₹10,75,863" or "₹10.76 lakh".
 */
function anyOf(run, { checks }) {
  const outs = checks.map(c => (CHECKS[c.type] ? CHECKS[c.type](run, c) : { pass: false, detail: `unknown check type "${c.type}"` }));
  return { pass: outs.some(o => o.pass), detail: outs.map(o => o.detail).join(' / ') };
}

/**
 * Evaluate every check of a task against one run.
 * @returns {Promise<{ pass: boolean, results: Array }>}
 */
async function evaluate(task, run, { judge = null } = {}) {
  const results = [];
  for (const check of task.checks || []) {
    let out;
    try {
      if (check.type === 'judge') out = await judgeCheck(run, check, { task, judge });
      else if (check.type === 'anyOf') out = anyOf(run, check);
      else if (CHECKS[check.type]) out = CHECKS[check.type](run, check);
      else out = { pass: false, detail: `unknown check type "${check.type}"` };
    } catch (err) {
      out = { pass: false, detail: `check threw: ${err.message}` };
    }
    results.push({ type: check.type, pass: out.pass, detail: out.pass ? '' : out.detail });
  }
  // Every answer must finish, whatever the task checks. A task whose answer is
  // legitimately open-ended can opt out with "allowUnfinished": true.
  if (!task.allowUnfinished && !(task.checks || []).some(c => c.type === 'finished')) {
    const out = CHECKS.finished(run);
    results.push({ type: 'finished', pass: out.pass, detail: out.pass ? '' : out.detail });
  }
  const failed = results.some(r => r.pass === false);
  return { pass: !run.error && !failed, results };
}

module.exports = { evaluate, CHECKS, extractUrls, extractNumbers, toolUrls, unfinishedReason };
