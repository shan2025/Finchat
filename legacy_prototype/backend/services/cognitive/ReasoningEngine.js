// services/cognitive/ReasoningEngine.js — Unified JSON reasoning loop with corrective retry per Decision #11
// Inference comes through the runtime port (runtime/ports.js), looked up per call.
const ports = require('./runtime/ports');
const runInference = (args) => ports.inference().run(args);

/**
 * Valid action types from the unified action schema (Phase 3 spec)
 */
const VALID_ACTIONS = ['respond', 'tool', 'plan', 'wait'];

// --- Repairing near-miss JSON ----------------------------------------------
//
// Measured on the eval baseline (Sprint AD, Phase 0): most "parse failures" are
// a finished, correct answer with one of three slips, not a broken turn —
//   1. a raw newline or tab inside the response string ("Bad control character")
//   2. a second object or prose after the first ("non-whitespace after JSON")
//   3. an unescaped quote inside the prose: the body says "remember" and …
// The salvage path below used to take (3) up to the inner quote and deliver
// that as the whole answer, so users got replies that stopped mid-sentence and
// the run still read as a clean finish. Each slip is repaired here so the turn
// parses in full — blocks, tool calls and all — before salvage is ever needed.

// Where a JSON string value really ends: at a quote followed by another key of
// the action schema, or by the end of the object. A quote inside prose is
// followed by more prose, so it never matches.
const VALUE_END = /"\s*(?:,\s*"(?:thought|action|response|blocks|tool|input|reason|message|steps)"\s*:|\}\s*(?:```)?\s*$)/;

/** Escape raw control characters that sit inside JSON string literals. */
function escapeControlChars(text) {
  let out = '';
  let inString = false;
  let escaped = false;
  for (const ch of text) {
    if (!inString) {
      if (ch === '"') inString = true;
      out += ch;
      continue;
    }
    if (escaped) { escaped = false; out += ch; continue; }
    if (ch === '\\') { escaped = true; out += ch; continue; }
    if (ch === '"') { inString = false; out += ch; continue; }
    const code = ch.charCodeAt(0);
    if (code < 0x20) {
      out += ch === '\n' ? '\\n' : ch === '\r' ? '\\r' : ch === '\t' ? '\\t'
        : `\\u${code.toString(16).padStart(4, '0')}`;
    } else {
      out += ch;
    }
  }
  return out;
}

/** The first balanced {...} in the text, ignoring braces inside strings. */
function firstJsonObject(text) {
  const start = text.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return text.slice(start, i + 1);
  }
  return null;
}

/** Escape unescaped quotes inside the "response" value, using VALUE_END to find its real end. */
function escapeInnerQuotes(text) {
  const open = text.match(/"response"\s*:\s*"/);
  if (!open) return null;
  const bodyStart = open.index + open[0].length;
  const rest = text.slice(bodyStart);
  const end = rest.search(VALUE_END);
  if (end < 0) return null;
  let body = '';
  let escaped = false;
  for (const ch of rest.slice(0, end)) {
    if (escaped) { escaped = false; body += ch; continue; }
    if (ch === '\\') { escaped = true; body += ch; continue; }
    body += ch === '"' ? '\\"' : ch;
  }
  return text.slice(0, bodyStart) + body + rest.slice(end);
}

/**
 * What follows a leading object that holds only a `thought`, or null when the
 * reply does not start that way.
 *
 * Models sometimes think in one object and act in the next:
 *   {"thought":"…"}  {"thought":"…","action":"tool","tool":"alerts",…}
 * Taking the first object then rejected the turn for having no action, and the
 * tool call in the second was lost — Atlas told a user the alert "didn't go
 * through" without ever calling the tool. Only a thought-only object is skipped;
 * a first object that acts still wins over anything after it.
 */
function afterLoneThought(text) {
  const first = firstJsonObject(text);
  if (!first) return null;
  let parsed;
  try { parsed = JSON.parse(escapeControlChars(first)); } catch { return null; }
  const keys = Object.keys(parsed);
  if (keys.length !== 1 || keys[0] !== 'thought') return null;
  const rest = text.slice(text.indexOf('{') + first.length).trim();
  return rest.includes('{') ? rest : null;
}

/**
 * Parse an LLM reply as JSON, repairing the slips listed above. Returns the
 * parsed value, or throws the ORIGINAL parse error so the message the retry
 * loop sees describes what the model actually sent.
 */
function parseLenient(cleaned) {
  try {
    return JSON.parse(cleaned);
  } catch (original) {
    const acting = afterLoneThought(cleaned);
    if (acting) {
      try { return parseLenient(acting); } catch { /* fall through to the repairs below */ }
    }
    const candidates = [];
    const first = firstJsonObject(cleaned);
    for (const base of [cleaned, first]) {
      if (!base) continue;
      candidates.push(escapeControlChars(base));
      const quoted = escapeInnerQuotes(base);
      if (quoted) candidates.push(escapeControlChars(quoted));
    }
    if (first) candidates.push(first);
    // Last: everything from the first { to the last }, the original fallback.
    const greedy = cleaned.match(/\{[\s\S]*\}/);
    if (greedy) candidates.push(greedy[0]);
    for (const c of candidates) {
      try { return JSON.parse(c); } catch { /* next repair */ }
    }
    throw original;
  }
}

/**
 * Attempt to parse and validate the LLM output against the unified action schema.
 *
 * @param {string} rawContent - Raw string from the LLM
 * @returns {{ parsed: object|null, valid: boolean, error: string|null }}
 */
function parseActionResponse(rawContent) {
  let cleaned = (rawContent || '').trim();

  // Strip markdown code fences if the model wraps its JSON
  if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  }

  let parsed;
  try {
    parsed = parseLenient(cleaned);
  } catch (err) {
    return { parsed: null, valid: false, error: `JSON parse error: ${err.message}` };
  }

  if (typeof parsed !== 'object' || !parsed) {
    return { parsed: null, valid: false, error: 'Parsed content is not an object' };
  }

  // Normalize common LLM action aliases (e.g. "response" -> "respond", "reply" -> "respond")
  if (parsed.action === 'response' || parsed.action === 'reply' || parsed.action === 'answer' || (!parsed.action && parsed.response)) {
    parsed.action = 'respond';
  }

  // Common LLM slip: emit `"action":"<tool_name>"` instead of `"action":"tool", "tool":"<tool_name>"`.
  // Detect by matching a known non-schema action string, then coerce.
  if (parsed.action && !VALID_ACTIONS.includes(parsed.action)) {
    // Treat the action itself as a tool name and gather any sibling fields as tool input.
    const toolName = String(parsed.action);
    const inputFields = { ...parsed };
    delete inputFields.thought;
    delete inputFields.action;
    delete inputFields.tool;
    delete inputFields.input;
    delete inputFields.response;
    let input = parsed.input;
    if (input == null && Object.keys(inputFields).length > 0) input = inputFields;
    parsed.action = 'tool';
    parsed.tool = toolName;
    parsed.input = input != null ? input : '';
  }

  // A missing/blank `thought` used to hard-fail the WHOLE turn — even when the
  // action itself (a valid plan, tool call, or respond) was perfectly usable.
  // Observed live: gpt-oss emits a correct multi-step `plan` with no `thought`,
  // which failed parse → corrective retry (on a weaker fallback model) → error,
  // sinking the entire run over the least important field. The narration is
  // recoverable; the plan is not. Synthesize a thought rather than discarding
  // real work.
  if (typeof parsed.thought !== 'string' || !parsed.thought.trim()) {
    parsed.thought = parsed.action === 'respond'
      ? 'Responding directly to user.'
      : `Proceeding with ${parsed.action || 'the chosen action'}.`;
  }

  // Validate required fields
  if (!VALID_ACTIONS.includes(parsed.action)) {
    return { parsed, valid: false, error: `Invalid action "${parsed.action}". Must be one of: ${VALID_ACTIONS.join(', ')}` };
  }

  // Validate action-specific fields
  if (parsed.action === 'respond') {
    if (typeof parsed.response !== 'string') {
      // Try to unwrap a text field from an object response; otherwise force the retry loop.
      if (parsed.response && typeof parsed.response === 'object') {
        const inner = parsed.response.response || parsed.response.content || parsed.response.text || parsed.response.message;
        if (typeof inner === 'string' && inner.trim().length > 0) parsed.response = inner;
        else return { parsed, valid: false, error: '"response" must be a non-empty string' };
      } else {
        return { parsed, valid: false, error: '"response" must be a non-empty string' };
      }
    }
    if (!parsed.response.trim()) {
      return { parsed, valid: false, error: '"response" cannot be empty' };
    }
    // Sprint Z · Study Mode: an optional sibling array of typed study blocks.
    // Kept as real objects (never a string) so the model never has to escape
    // JSON inside JSON — CognitiveCore serialises them on the way out. A
    // malformed value is dropped rather than failing the whole turn: losing
    // the cards is recoverable, losing the answer is not.
    if ('blocks' in parsed) {
      const blocks = Array.isArray(parsed.blocks) ? parsed.blocks : null;
      const clean = (blocks || []).filter(
        b => b && typeof b === 'object' && !Array.isArray(b) && typeof b.type === 'string'
      );
      if (clean.length) parsed.blocks = clean;
      else delete parsed.blocks;
    }
  }
  if (parsed.action === 'tool') {
    if (typeof parsed.tool !== 'string' || !parsed.tool) {
      return { parsed, valid: false, error: 'Action "tool" requires a "tool" string field' };
    }
    // Accept either a string OR an object — object gets JSON-serialized for the tool,
    // and tool executors already parse JSON strings back into objects (or accept both).
    if (typeof parsed.input === 'string') {
      // ok
    } else if (parsed.input && typeof parsed.input === 'object') {
      parsed.input = JSON.stringify(parsed.input);
    } else {
      return { parsed, valid: false, error: 'Action "tool" requires an "input" string or object' };
    }
  }
  if (parsed.action === 'wait') {
    if (typeof parsed.reason !== 'string' || !parsed.reason) {
      return { parsed, valid: false, error: 'Action "wait" requires a "reason" string field (e.g. "human_approval" or "scheduled_trigger")' };
    }
  }

  return { parsed, valid: true, error: null };
}

/**
 * Run one reasoning turn through the LLM with the unified action schema.
 * Implements Decision #11: format: "json" + one corrective retry + raw-text fallback.
 *
 * @param {object} options
 * @param {Array} options.messages - Full message array from ContextBuilder
 * @param {number} [options.temperature] - LLM temperature
 * @param {string} [options.userId] - Whose request this is. Tagged onto the
 *   inference metric so the Knowledge Center can show each user their OWN token
 *   and latency figures; without it every account saw one shared global total.
 * @param {string} [options.agentId] - Which agent is thinking, for the same reason.
 * @returns {Promise<{ action: object, raw: string, provider: string, model: string, retried: boolean, fallback: boolean }>}
 */
// Best-effort unescape of a JSON string body salvaged by regex (not full JSON).
const unescapeJsonString = (s) => s
  .replace(/\\n/g, '\n')
  .replace(/\\r/g, '\r')
  .replace(/\\t/g, '\t')
  .replace(/\\"/g, '"')
  .replace(/\\\//g, '/')
  .replace(/\\\\/g, '\\')
  // Drop a dangling incomplete escape left by a truncated string.
  .replace(/\\$/, '')
  .trim();

/**
 * Recover the answer from a reply that failed schema parsing.
 * `salvaged` is true only when a real, substantial `response` came back — a
 * thought, a tool call or stray prose never counts.
 * @param {string} rawContent
 * @returns {{response: string, salvaged: boolean}}
 */
function salvageResponse(rawContent, {
  GENERIC_EMPTY = 'I encountered an issue processing your request. Please try again.',
  GENERIC_FORMAT = 'I gathered information but had trouble formatting the reply. Please try asking again.'
} = {}) {
  let fallbackResponse = String(rawContent || '').trim() || GENERIC_EMPTY;
  let salvaged = false;
  // Where the text came from: 'response' (a real answer field), 'thought' (the
  // model's reasoning), 'prose' (scaffolding stripped off, whatever was left)
  // or 'generic' (nothing usable). Callers use it to decide whether the text is
  // fit to show the user at all.
  let source = String(rawContent || '').trim() ? 'prose' : 'generic';
  const isSubstantial = (s) => typeof s === 'string' && s.trim().length >= 40;

  try {
    const maybeObj = JSON.parse(fallbackResponse);
    if (maybeObj && typeof maybeObj === 'object') {
      // Prefer a real non-empty string field; NEVER dump raw JSON if response was falsy.
      const pickString = (v) => typeof v === 'string' && v.trim().length > 0 ? v : null;
      const body = pickString(maybeObj.response) || pickString(maybeObj.message) || pickString(maybeObj.content);
      if (body) {
        fallbackResponse = body;
        salvaged = isSubstantial(body);
        source = 'response';
      } else {
        // `thought` is reasoning scaffolding, not the answer — never counted as
        // salvaged, and marked so reason() asks for a real answer instead.
        const thought = pickString(maybeObj.thought);
        fallbackResponse = thought || GENERIC_FORMAT;
        source = thought ? 'thought' : 'generic';
      }
    }
  } catch (e) {
    // The JSON did not parse — most often because the big `response` string was
    // truncated mid-body (long report + URLs) so its closing quote never arrived.
    // 1) A complete "response":"…" — closed by the quote VALUE_END recognises as
    //    the end of the value, not by the first quote in the prose. Stopping at
    //    the first quote delivered "The body says" as the entire answer.
    const open = fallbackResponse.match(/"response"\s*:\s*"/);
    const rest = open ? fallbackResponse.slice(open.index + open[0].length) : '';
    const end = open ? rest.search(VALUE_END) : -1;
    if (end > 0) {
      fallbackResponse = unescapeJsonString(rest.slice(0, end));
      salvaged = isSubstantial(fallbackResponse);
      source = 'response';
    } else {
      // 2) A TRUNCATED "response":"… with no closing quote — take everything after
      //    the opening quote. This is the case that turned Rasha's finished report
      //    into an "error" notification: the content was all there, just unterminated.
      const truncated = fallbackResponse.match(/"response"\s*:\s*"([\s\S]*)$/);
      if (truncated && truncated[1]) {
        fallbackResponse = unescapeJsonString(truncated[1]);
        salvaged = isSubstantial(fallbackResponse);
        source = 'response';
      } else {
        // 3) Last resort: strip the JSON scaffolding and keep whatever prose remains.
        //    Unreliable, so this is NOT counted as a salvaged report.
        const stripped = fallbackResponse
          .replace(/\{?\s*"thought"\s*:\s*"[^"]*"\s*,?\s*/i, '')
          .replace(/[\{\}]/g, '')
          .trim();
        fallbackResponse = stripped || GENERIC_FORMAT;
        source = stripped ? 'prose' : 'generic';
      }
    }
  }
  return { response: fallbackResponse, salvaged, source };
}

/**
 * Does this text read as the model talking to itself rather than to the user?
 *
 * A turn that cannot be parsed sometimes leaves nothing but the model's own
 * deliberation — "The user has attached their resume… Per the resume rule, I
 * must first store it… Actually, I should be efficient" — and that was shown to
 * the user as the answer. One marker alone is not enough (an answer can say "I
 * should mention…"); two together are a reliable sign.
 */
const DELIBERATION_MARKERS = [
  /^\s*(?:the\s+)?user\s+(?:has|is|wants|asked|asks|attached|prefers|needs)\b/i,
  /\bthe user(?:'s)?\s+(?:has|is asking|wants|asked|asks|attached|prefers|needs|request)\b/i,
  /\b(?:the|my|this)\s+(?:instruction|instructions|guidance|constraint|system prompt|rules?)\s+(?:says?|said|is|are|requires?)\b/i,
  /\bper the [\w\s-]{1,30}\b(?:rule|instruction|guidance|preference)s?\b/i,
  /\bI (?:must|should|need to|will|'ll) (?:first )?(?:call|use|save|store|invoke|respond|run)\b/i,
  /\bActually,? I (?:should|need|will|must)\b/i,
  /\b(?:call|calling|called) (?:the |a |this )?[\w-]+ tool\b/i,
  /\btool (?:result|call|output)s?\b/i,
  /\b(?:in the next (?:step|turn)|next turn)\b/i
];

function looksLikeDeliberation(text) {
  const t = String(text || '');
  if (!t.trim()) return false;
  const hits = DELIBERATION_MARKERS.filter(re => re.test(t)).length;
  return hits >= 2;
}

const PLAIN_ANSWER_NOTE =
  'Your last replies could not be read. Write your final answer to the user now, in plain ' +
  'markdown — not JSON — using the information already gathered above. Write only the answer ' +
  'itself: do not describe your reasoning, these instructions, or which tools you would call.';

// A JSON-mode reply that stalls into whitespace: the answer stops mid-way and
// the rest of the completion is spaces and newlines. Captured on 2026-12-03 in
// 4 of 5 runs of one Feynman task — the reply reached "**Show the shape.**",
// where the persona draws a diagram, then emitted ~2,500 blank characters and
// never closed the string. Salvage took the text before the blanks and the user
// got half an answer presented as finished.
const WHITESPACE_FLOOD_CHARS = 200;
function endsInWhitespaceFlood(raw) {
  const s = String(raw || '');
  return s.length - s.trimEnd().length >= WHITESPACE_FLOOD_CHARS;
}

const CUT_OFF_NOTE = '\n\n*(This answer was cut off before it finished. Ask me to continue and I will pick up from here.)*';

/**
 * Ask once more for the answer as plain text — no JSON mode, which is what a
 * malformed or stalled JSON turn could not hold. Returns the text, or null when
 * the reply is unusable, plus the call's token cost (it is real spend).
 */
async function askForPlainAnswer({ messages, model, workload, preferProvider, userId, agentId }) {
  const none = { tokens: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0 };
  try {
    const plain = await runInference({
      messages: [...messages, { role: 'user', content: PLAIN_ANSWER_NOTE }],
      temperature: 0.3,
      jsonMode: false,
      model,
      workload,
      feature: workload,
      preferProvider,
      userId,
      agentId
    });
    const cost = {
      tokens: plain.tokens || 0,
      promptTokens: plain.promptTokens || 0,
      completionTokens: plain.completionTokens || 0,
      cachedTokens: plain.cachedTokens || 0
    };
    const text = String(plain.content || '').trim();
    const usable = text.length >= 40 && !text.startsWith('{') && !looksLikeDeliberation(text) &&
      !endsInWhitespaceFlood(plain.content);
    return { text: usable ? text : null, cost };
  } catch (err) {
    console.warn(`⚠️ ReasoningEngine: plain-text answer attempt failed: ${err.message}`);
    return { text: null, cost: none };
  }
}

async function reason({ messages, temperature = 0.7, model = null, workload = 'chat',
                       userId = null, agentId = null, preferProvider = null }) {
  // First attempt: call LLM with JSON mode
  let firstResult;
  try {
    firstResult = await runInference({
      messages,
      temperature,
      jsonMode: true,
      model,
      // Selects the provider order for this kind of work — scheduled research
      // and interactive chat draw on different pools. See WORKLOAD_ROUTES.
      workload,
      feature: workload,
      // The agent's pinned provider, if it has one, fronts that route.
      preferProvider,
      userId,
      agentId
    });
  } catch (err) {
    console.warn(`⚠️ ReasoningEngine: first runInference failed (${err.message}). Attempting non-JSON fallback inference...`);
    try {
      firstResult = await runInference({
        messages,
        temperature,
        jsonMode: false,
        model,
        workload,
        feature: workload,
        preferProvider,
        userId,
        agentId
      });
    } catch (err2) {
      console.error(`❌ ReasoningEngine: inference failed across providers: ${err2.message}`);
      return {
        action: {
          thought: `Inference failed across providers (${err2.message}).`,
          action: 'respond',
          response: `I am currently experiencing temporary high traffic or network delays connecting to my inference engine (${err2.message}). Please give me just a moment and try asking your question again.`
        },
        raw: '',
        provider: 'system',
        model: 'fallback',
        tokens: 0,
        promptTokens: 0,
        completionTokens: 0,
        retried: true,
        fallback: true
      };
    }
  }

  const firstParse = parseActionResponse(firstResult.content);

  if (firstParse.valid) {
    return {
      action: firstParse.parsed,
      raw: firstResult.content,
      provider: firstResult.provider,
      model: firstResult.model,
      tokens: firstResult.tokens || 0,
      // Carried alongside the total so the execution row can record how much of
      // a turn was context re-read versus text produced. See migration 031.
      promptTokens: firstResult.promptTokens || 0,
      completionTokens: firstResult.completionTokens || 0,
      cachedTokens: firstResult.cachedTokens || 0,
      retried: false,
      fallback: false
    };
  }

  const usageOf = (extra = {}) => ({
    tokens: (firstResult.tokens || 0) + (extra.tokens || 0),
    promptTokens: (firstResult.promptTokens || 0) + (extra.promptTokens || 0),
    completionTokens: (firstResult.completionTokens || 0) + (extra.completionTokens || 0),
    cachedTokens: (firstResult.cachedTokens || 0) + (extra.cachedTokens || 0)
  });

  // A reply that stalled into whitespace is NOT a finished answer, however much
  // text came before the blanks — salvaging it delivered half an answer as
  // whole. JSON mode is what stalled, so a JSON retry would likely stall again:
  // ask for plain text straight away. If that fails too, the partial answer is
  // delivered with a note saying it was cut off, never as complete.
  if (endsInWhitespaceFlood(firstResult.content)) {
    console.warn(`⚠️ ReasoningEngine: JSON reply stalled into whitespace (${firstResult.content.length} chars) — asking for plain text`);
    const plain = await askForPlainAnswer({ messages, model, workload, preferProvider, userId, agentId });
    const partial = salvageResponse(firstResult.content);
    const response = plain.text || (partial.source === 'response' && partial.salvaged
      ? partial.response.trimEnd() + CUT_OFF_NOTE
      : 'I gathered information but had trouble formatting the reply. Please try asking again.');
    return {
      action: {
        thought: plain.text ? 'Recovered a plain-text answer after the JSON reply stalled.' : 'The JSON reply stalled and the plain-text retry failed.',
        action: 'respond',
        response
      },
      raw: firstResult.content,
      provider: firstResult.provider,
      model: firstResult.model,
      ...usageOf(plain.cost),
      retried: true,
      // An answer that says it was cut off is still better than nothing, but
      // it is not a natural finish.
      fallback: !plain.text
    };
  }

  // A finished answer wrapped in broken JSON is still a finished answer. The
  // corrective retry re-sends the whole conversation PLUS that answer, so it
  // costs about twice the turn it repairs: Aurelius's race answer spent 16.7k
  // tokens (8.3k twice) and ended 47% over a 20k budget. Salvage first; retry
  // only when there is no answer to recover (a malformed tool call or plan).
  const early = salvageResponse(firstResult.content);
  if (early.salvaged) {
    console.warn(`⚠️ ReasoningEngine: First parse failed (${firstParse.error}); recovered the answer without a retry.`);
    return {
      action: {
        thought: 'Recovered the response from malformed JSON (likely a truncated or unescaped body).',
        action: 'respond',
        response: early.response
      },
      raw: firstResult.content,
      provider: firstResult.provider,
      model: firstResult.model,
      tokens: firstResult.tokens || 0,
      promptTokens: firstResult.promptTokens || 0,
      completionTokens: firstResult.completionTokens || 0,
      cachedTokens: firstResult.cachedTokens || 0,
      retried: false,
      fallback: false
    };
  }

  // Corrective retry per Decision #11: one re-prompt asking for valid JSON
  console.warn(`⚠️ ReasoningEngine: First parse failed (${firstParse.error}). Attempting corrective retry...`);

  const correctionMessages = [
    ...messages,
    { role: 'assistant', content: firstResult.content },
    {
      role: 'user',
      content: 'Your previous response was not valid JSON matching the required schema. Respond again with ONLY a JSON object matching one of the three valid shapes. No markdown, no code fences, no explanation — just the JSON object.'
    }
  ];

  try {
    const retryResult = await runInference({
      messages: correctionMessages,
      temperature: 0.3, // Lower temperature for correction
      jsonMode: true,
      model,
      workload,
      feature: workload,
      preferProvider,
      userId,
      agentId
    });

    const retryParse = parseActionResponse(retryResult.content);

    if (retryParse.valid) {
      return {
        action: retryParse.parsed,
        raw: retryResult.content,
        provider: retryResult.provider,
        model: retryResult.model,
        tokens: (firstResult.tokens || 0) + (retryResult.tokens || 0),
        // A corrective retry re-sends the whole conversation, so BOTH calls'
        // prompts are charged. Summing them is what makes the re-read cost of a
        // retry visible instead of hiding inside the total.
        promptTokens: (firstResult.promptTokens || 0) + (retryResult.promptTokens || 0),
        completionTokens: (firstResult.completionTokens || 0) + (retryResult.completionTokens || 0),
        cachedTokens: (firstResult.cachedTokens || 0) + (retryResult.cachedTokens || 0),
        retried: true,
        fallback: false
      };
    }
  } catch (retryErr) {
    console.warn(`⚠️ ReasoningEngine: Corrective retry inference failed: ${retryErr.message}`);
  }

  // Fallback per Decision #11: treat raw text or extracted response as a "respond" action
  console.warn('⚠️ ReasoningEngine: Corrective retry also failed. Extracting response or falling back to raw text.');

  const GENERIC_EMPTY = 'I encountered an issue processing your request. Please try again.';
  const GENERIC_FORMAT = 'I gathered information but had trouble formatting the reply. Please try asking again.';

  // Part 1 — diagnostic capture. The raw synthesis output is not persisted on the
  // execution row, so a fallback used to be a dead end when debugging WHY a long,
  // URL-heavy report (Rasha's job hunt is the repeat offender) failed to come back
  // as valid JSON. Log a bounded prefix so one real failure reveals the exact
  // malformation (truncated string vs. empty completion vs. bad escaping).
  const rawContent = firstResult.content || '';
  console.warn(
    `⚠️ ReasoningEngine: fallback raw output ` +
    `(len=${rawContent.length}, provider=${firstResult.provider || '?'}/${firstResult.model || '?'}, ` +
    `completionTokens=${firstResult.completionTokens || 0}): ` +
    JSON.stringify(rawContent.slice(0, 2000))
  );

  // Part 2 — salvage a malformed-but-present report instead of discarding it.
  // `salvaged` stays false only when we could NOT recover real content; it drives
  // the `fallback` flag below, which CognitiveCore maps to completion_reason
  // ('natural' when we delivered a real answer, 'error' when we truly failed).
  const salvage = salvageResponse(rawContent, { GENERIC_EMPTY, GENERIC_FORMAT });
  let fallbackResponse = salvage.response;
  let salvaged = salvage.salvaged;
  let extraTokens = { tokens: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0 };

  if (salvaged) {
    console.warn('✅ ReasoningEngine: salvaged a real response from malformed JSON — delivering as natural.');
  } else if (salvage.source !== 'prose' || looksLikeDeliberation(fallbackResponse)) {
    // What is left is the model's reasoning, or nothing at all — never fit to
    // show. Ask once more, for plain text this time: a model that cannot hold
    // the JSON shape can usually still write the answer.
    const plain = await askForPlainAnswer({ messages, model, workload, preferProvider, userId, agentId });
    extraTokens = plain.cost;
    if (plain.text) {
      fallbackResponse = plain.text;
      salvaged = true;
      console.warn('✅ ReasoningEngine: recovered a plain-text answer after the JSON turn failed.');
    } else {
      fallbackResponse = GENERIC_FORMAT;
    }
  }

  return {
    action: {
      thought: salvaged
        ? 'Recovered the response from malformed JSON (likely a truncated or unescaped body).'
        : 'Fallback: LLM did not produce valid JSON after correction attempt.',
      action: 'respond',
      response: fallbackResponse
    },
    raw: firstResult.content,
    provider: firstResult.provider,
    model: firstResult.model,
    // Plus the plain-text attempt, when one ran: it is a real call on the budget.
    tokens: (firstResult.tokens || 0) + extraTokens.tokens,
    promptTokens: (firstResult.promptTokens || 0) + extraTokens.promptTokens,
    completionTokens: (firstResult.completionTokens || 0) + extraTokens.completionTokens,
    cachedTokens: (firstResult.cachedTokens || 0) + extraTokens.cachedTokens,
    retried: true,
    // A recovered report is a real answer — let CognitiveCore record it as
    // 'natural' so the mission delivers it instead of an "error" notification.
    // We only flag `fallback` (→ 'error') when nothing usable could be recovered.
    fallback: !salvaged
  };
}

/**
 * One reasoning turn over native tool calling (Sprint AD, Phase 1).
 *
 * No JSON envelope, so no parse, no corrective retry and no salvage: the
 * provider returns either text (the answer) or structured tool calls. Anything
 * else — no tool-calling provider answered, or an empty completion — THROWS,
 * and the caller runs the turn again over the JSON protocol. A native failure
 * must never become the user's answer.
 *
 * @returns {Promise<{ action, raw, provider, model, tokens, promptTokens, completionTokens, retried, fallback, protocol }>}
 */
async function reasonNative({ messages, tools, toolChoice = 'auto', temperature = 0.7, model = null,
                              workload = 'chat', userId = null, agentId = null, preferProvider = null }) {
  const { actionFromCompletion } = require('./nativeTools');
  const result = await runInference({
    messages, tools, toolChoice, temperature, model, workload, feature: workload,
    preferProvider, userId, agentId
  });
  const action = actionFromCompletion(result);
  if (!action) {
    const e = new Error('native turn returned neither text nor tool calls');
    e.code = 'EMPTY_NATIVE_TURN';
    throw e;
  }
  return {
    action,
    raw: result.content,
    provider: result.provider,
    model: result.model,
    tokens: result.tokens || 0,
    promptTokens: result.promptTokens || 0,
    completionTokens: result.completionTokens || 0,
    cachedTokens: result.cachedTokens || 0,
    retried: false,
    fallback: false,
    protocol: 'native'
  };
}

module.exports = {
  reason,
  reasonNative,
  parseActionResponse,
  salvageResponse,
  looksLikeDeliberation,
  endsInWhitespaceFlood,
  VALID_ACTIONS
};
