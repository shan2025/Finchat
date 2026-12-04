// test/reasoning-salvage.test.js — a finished answer in broken JSON is not retried.
//
// The corrective retry re-sends the whole conversation plus the broken reply, so
// it costs about twice the turn it repairs. A race lane's answer turn spent 16.7k
// tokens that way (8.3k twice) and ended 47% over budget. When the first reply
// already holds a real answer, ReasoningEngine now delivers it without a retry;
// replies with nothing to recover (a malformed tool call) still get one.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const INFERENCE = require.resolve('../services/inference');
const ENGINE = require.resolve('../services/cognitive/ReasoningEngine');

function loadWith(replies) {
  const calls = [];
  const m = new Module(INFERENCE, null);
  m.filename = INFERENCE; m.path = path.dirname(INFERENCE); m.loaded = true;
  m.exports = {
    runInference: async (opts) => {
      calls.push(opts);
      const content = replies[Math.min(calls.length - 1, replies.length - 1)];
      return { content, provider: 'fake', model: 'fake', tokens: 1000, promptTokens: 900, completionTokens: 100 };
    }
  };
  require.cache[INFERENCE] = m;
  delete require.cache[ENGINE];
  return { engine: require(ENGINE), calls };
}

test.afterEach(() => { delete require.cache[INFERENCE]; delete require.cache[ENGINE]; });

const LONG = 'Nvidia faces concentration risk: export curbs and hyperscaler capex drive most of its revenue.';

test('an unterminated response is delivered without a corrective retry', async () => {
  const { engine, calls } = loadWith([`{"thought":"done","action":"respond","response":"${LONG}`]);
  const r = await engine.reason({ messages: [{ role: 'user', content: 'q' }] });
  assert.equal(calls.length, 1, 'the retry would re-send the whole conversation');
  assert.equal(r.action.action, 'respond');
  assert.equal(r.action.response, LONG);
  assert.equal(r.retried, false);
  assert.equal(r.fallback, false);
  assert.equal(r.tokens, 1000, 'only the one call is charged');
});

test('a malformed tool call still gets its corrective retry', async () => {
  const { engine, calls } = loadWith([
    '{"thought":"need prices","action":"tool","tool":"stocks",',
    '{"thought":"need prices","action":"tool","tool":"stocks","input":"NVDA"}'
  ]);
  const r = await engine.reason({ messages: [{ role: 'user', content: 'q' }] });
  assert.equal(calls.length, 2);
  assert.equal(r.retried, true);
  assert.equal(r.action.action, 'tool');
});

// --- Near-miss JSON is repaired, not truncated ------------------------------
//
// Found by the eval baseline (Sprint AD, Phase 0): Feynman's answer about
// vaccines arrived cut off at "**Show the shape.**". The reply had raw newlines
// in its response string and a quoted word later in the prose; salvage took the
// text up to that inner quote and delivered it as the whole, "natural" answer.

const PROSE_WITH_QUOTES =
  'Part one is fine.\n\n**Show the shape.**\nThe key word is "remember": the immune system keeps a record, ' +
  'so a later encounter is met faster. Source: https://en.wikipedia.org/wiki/Vaccine';

test('raw newlines and inner quotes in the response are repaired into a full parse', () => {
  const { parseActionResponse } = require(ENGINE);
  const raw = `{"thought":"done","action":"respond","response":"${PROSE_WITH_QUOTES}"}`;
  const r = parseActionResponse(raw);
  assert.equal(r.valid, true, r.error);
  assert.equal(r.parsed.response, PROSE_WITH_QUOTES, 'nothing after the inner quote may be lost');
});

test('typed blocks after a repaired response survive', () => {
  const { parseActionResponse } = require(ENGINE);
  const raw = `{"thought":"t","action":"respond","response":"${PROSE_WITH_QUOTES}","blocks":[{"type":"flashcard","front":"a","back":"b"}]}`;
  const r = parseActionResponse(raw);
  assert.equal(r.valid, true, r.error);
  assert.equal(r.parsed.blocks.length, 1);
});

test('a second object after the first is ignored instead of failing the turn', () => {
  const { parseActionResponse } = require(ENGINE);
  const r = parseActionResponse(
    '{"thought":"t","action":"tool","tool":"stocks","input":"AAPL"}\n{"thought":"again","action":"respond","response":"x"}');
  assert.equal(r.valid, true, r.error);
  assert.equal(r.parsed.tool, 'stocks');
});

test('a lone thought before the real action does not lose the action', () => {
  const { parseActionResponse } = require(ENGINE);
  const call = '{"thought":"create it","action":"tool","tool":"alerts","input":{"action":"create","symbol":"BTC"}}';
  for (const raw of [
    `{"thought":"need the alert"}\n\n${call}`,
    `{"thought":"one"}\n{"thought":"two"}\n${call}`,
    `{"thought":"line one\nline two"}\n${call}`,
    `{"thought":"a"}\nNow acting:\n${call}`
  ]) {
    const r = parseActionResponse(raw);
    assert.equal(r.valid, true, `${r.error} for ${raw}`);
    assert.equal(r.parsed.tool, 'alerts');
    assert.deepEqual(JSON.parse(r.parsed.input), { action: 'create', symbol: 'BTC' });
  }
});

test('a lone thought before an answer keeps the whole answer, quotes and newlines included', () => {
  const { parseActionResponse } = require(ENGINE);
  const r = parseActionResponse(`{"thought":"t"}\n{"thought":"u","action":"respond","response":"${PROSE_WITH_QUOTES}"}`);
  assert.equal(r.valid, true, r.error);
  assert.equal(r.parsed.response, PROSE_WITH_QUOTES);
});

test('a thought with nothing after it is still invalid, so the turn is retried', () => {
  const { parseActionResponse } = require(ENGINE);
  for (const raw of ['{"thought":"hm"}', '{"thought":"hm"} and then prose', '{"thought":"a"}{"thought":"b"}']) {
    assert.equal(parseActionResponse(raw).valid, false, raw);
  }
});

test('a repaired reply is delivered in full, with no retry', async () => {
  const { engine, calls } = loadWith([`{"thought":"done","action":"respond","response":"${PROSE_WITH_QUOTES}"}`]);
  const r = await engine.reason({ messages: [{ role: 'user', content: 'q' }] });
  assert.equal(calls.length, 1);
  assert.equal(r.action.response, PROSE_WITH_QUOTES);
  assert.equal(r.retried, false);
});

test('salvage does not stop at a quote inside the prose', () => {
  const { salvageResponse } = require(ENGINE);
  // Broken past repair (the blocks array never closes), so salvage runs.
  const raw = `{"thought":"t","response":"${PROSE_WITH_QUOTES}","blocks":[{"type":"flash`;
  const s = salvageResponse(raw);
  assert.equal(s.salvaged, true);
  assert.equal(s.response, PROSE_WITH_QUOTES);
});

// --- A JSON reply that stalls into whitespace ---------------------------------
//
// Captured 2026-12-03: in 4 of 5 runs of one Feynman task the JSON reply reached
// "**Show the shape.**", then emitted ~2,500 blank characters and never closed.
// Salvage delivered the text before the blanks as a finished answer.

const STALLED = `{"thought":"explain","action":"respond","response":"Light's speed is exact by definition.\\n\\n**Show the shape.**\\n${' '.repeat(2500)}`;
const PLAIN = 'Light travels at exactly 299,792,458 metres per second, because the metre is defined from it.';

test('a stalled reply asks for plain text at once — no salvage, no JSON retry', async () => {
  const { engine, calls } = loadWith([STALLED, PLAIN]);
  const r = await engine.reason({ messages: [{ role: 'user', content: 'q' }] });
  assert.equal(calls.length, 2, 'the stalled turn and one plain-text ask');
  assert.equal(calls[1].jsonMode, false);
  assert.equal(r.action.response, PLAIN);
  assert.equal(r.fallback, false);
  assert.equal(r.tokens, 2000, 'both calls charged');
});

test('if the plain-text ask fails too, the partial answer says it was cut off', async () => {
  const { engine } = loadWith([STALLED, '{"not":"prose"}']);
  const r = await engine.reason({ messages: [{ role: 'user', content: 'q' }] });
  assert.match(r.action.response, /^Light's speed is exact by definition\.\n\n\*\*Show the shape\.\*\*/);
  assert.match(r.action.response, /This answer was cut off before it finished/);
  assert.equal(r.fallback, true, 'not recorded as a natural finish');
});

test('ordinary trailing whitespace is not a stall', () => {
  const { endsInWhitespaceFlood } = require(ENGINE);
  assert.equal(endsInWhitespaceFlood('{"a":1}\n\n   '), false);
  assert.equal(endsInWhitespaceFlood(STALLED), true);
  assert.equal(endsInWhitespaceFlood(''), false);
});

test('salvageResponse only counts a substantial response as recovered', () => {
  const { salvageResponse } = require(ENGINE);
  assert.equal(salvageResponse(`{"response":"${LONG}"`).salvaged, true);
  assert.equal(salvageResponse('{"thought":"hmm","action":"tool"').salvaged, false);
  assert.equal(salvageResponse('{"response":"ok"}').salvaged, false, 'too short to be an answer');
});
