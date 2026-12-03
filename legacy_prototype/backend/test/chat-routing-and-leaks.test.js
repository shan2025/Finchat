// test/chat-routing-and-leaks.test.js — who answers a chat message, and what
// may be shown as the answer.
//
// From a real conversation: "ask rasha to find me jobs" was answered by Rasha
// but labelled Plato; the follow-up "what about ibm?" fell back to Plato, who
// had none of the thread; and when Rasha's last JSON turn failed to parse, her
// own deliberation ("The user has attached their resume… Per the resume rule, I
// must first store it…") was delivered as the reply.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

function stub(request, exports) {
  const file = require.resolve(request);
  const m = new Module(file, null);
  m.filename = file; m.path = path.dirname(file); m.loaded = true; m.exports = exports;
  require.cache[file] = m;
  return file;
}

const IDS = ['plato', 'aurelius', 'atlas', 'rasha', 'nova', 'hopper', 'feynman'];

// --- Addressing an agent by name --------------------------------------------

function loadAiChat(routeImpl) {
  const stubs = [
    stub('../services/agents/PlatoOrchestrator', { route: routeImpl || (async () => ({ response: 'ok' })) }),
    stub('../services/agents/AgentRegistry', {
      getAgentConfig: async (id) => (IDS.includes(id) ? { agentId: id, isDirectAddressable: true } : null)
    }),
    stub('../services/agents/SentinelAgent', { SentinelAgent: {}, classifyFraudSeverity: () => 'LOW' }),
    stub('../services/Sayings', {
      pickSaying: async () => null, formatSaying: () => null, learnFromRun: async () => {}
    })
  ];
  const AICHAT = require.resolve('../services/aiChat');
  delete require.cache[AICHAT];
  const mod = require(AICHAT);
  return { mod, cleanup: () => { for (const f of [...stubs, AICHAT]) delete require.cache[f]; } };
}

test('"ask rasha to …" addresses Rasha and drops the addressing from the goal', () => {
  const { mod, cleanup } = loadAiChat();
  try {
    assert.deepEqual(mod.addressedAgent('ask rasha to find me jobs based on my resume', IDS),
      { agentId: 'rasha', goal: 'find me jobs based on my resume' });
    assert.deepEqual(mod.addressedAgent('Can you have Nova look at fusion startups', IDS),
      { agentId: 'nova', goal: 'look at fusion startups' });
    assert.deepEqual(mod.addressedAgent('rasha, tailor my CV', IDS), { agentId: 'rasha', goal: 'tailor my CV' });
    assert.deepEqual(mod.addressedAgent('@aurelius check TSLA', IDS), { agentId: 'aurelius', goal: 'check TSLA' });
  } finally { cleanup(); }
});

test('a name mid-sentence routes to that agent but keeps the text', () => {
  const { mod, cleanup } = loadAiChat();
  try {
    const msg = 'I uploaded my CV — please ask rasha which roles fit';
    assert.deepEqual(mod.addressedAgent(msg, IDS), { agentId: 'rasha', goal: msg });
  } finally { cleanup(); }
});

test('mentioning an agent without addressing them routes nowhere', () => {
  const { mod, cleanup } = loadAiChat();
  try {
    assert.equal(mod.addressedAgent('what did rasha find yesterday?', IDS), null);
    assert.equal(mod.addressedAgent('tell me about IBM', IDS), null);
    assert.equal(mod.addressedAgent('ask about the novak report', IDS), null, 'nova must match as a whole word');
  } finally { cleanup(); }
});

test('the attachment block survives addressing', () => {
  const { mod, cleanup } = loadAiChat();
  try {
    const r = mod.addressedAgent('ask rasha to find me jobs\n\n--- FILES ATTACHED BY THE USER ---\nresume text', IDS);
    assert.equal(r.agentId, 'rasha');
    assert.match(r.goal, /FILES ATTACHED BY THE USER[\s\S]*resume text$/);
  } finally { cleanup(); }
});

test('chatWithPersona targets the named agent and offers the last agent as sticky', async () => {
  const seen = [];
  const { mod, cleanup } = loadAiChat(async (opts) => { seen.push(opts); return { response: 'ok', delegatedTo: opts.targetAgentId || 'plato' }; });
  try {
    await mod.chatWithPersona('plato', 'ask rasha to find me jobs', [], { userId: 'u1' });
    assert.equal(seen[0].targetAgentId, 'rasha');
    assert.equal(seen[0].goal, 'find me jobs');
    assert.equal(seen[0].stickyAgentId, null, 'an addressed message needs no fallback');

    await mod.chatWithPersona('plato', 'what about ibm ?', [], { userId: 'u1', lastAgentId: 'rasha' });
    assert.equal(seen[1].targetAgentId, null);
    assert.equal(seen[1].stickyAgentId, 'rasha');

    await mod.chatWithPersona('plato', 'what about ibm ?', [], { userId: 'u1', lastAgentId: 'plato' });
    assert.equal(seen[2].stickyAgentId, null, 'Plato is the default, not a thread to keep');
  } finally { cleanup(); }
});

// --- The router keeps a follow-up with the agent who has the thread ----------

function loadOrchestrator({ match }) {
  const made = [];
  class FakeAgent {
    constructor(cfg) { this.agentId = cfg.agentId; made.push(cfg.agentId); }
    static async fromRegistry(id) { return new FakeAgent({ agentId: id }); }
    async execute() { return { response: `answered by ${this.agentId}` }; }
  }
  const stubs = [
    stub('../services/agents/BaseAgent', { BaseAgent: FakeAgent }),
    stub('../services/agents/AgentRegistry', {
      findBestAgent: async () => (match ? { agentConfig: { agentId: match }, score: 2 } : null),
      getAgentConfig: async () => null
    }),
    stub('../services/agents/SentinelAgent', {
      SentinelAgent: { preCheck: async () => ({ allowed: true }), postLog: async (r) => r }
    }),
    stub('../services/cognitive/EventBus', { eventBus: { emit() {} } })
  ];
  const ORCH = require.resolve('../services/agents/PlatoOrchestrator');
  delete require.cache[ORCH];
  const mod = require(ORCH);
  return { mod, cleanup: () => { for (const f of [...stubs, ORCH]) delete require.cache[f]; } };
}

test('a follow-up that matches no specialist stays with the sticky agent', async () => {
  const { mod, cleanup } = loadOrchestrator({ match: null });
  try {
    const r = await mod.route({ goal: 'what about ibm ?', stickyAgentId: 'rasha' });
    assert.equal(r.delegatedTo, 'rasha');
  } finally { cleanup(); }
});

test('a message that clearly belongs to another specialist still goes there', async () => {
  const { mod, cleanup } = loadOrchestrator({ match: 'aurelius' });
  try {
    const r = await mod.route({ goal: 'is IBM stock overvalued?', stickyAgentId: 'rasha' });
    assert.equal(r.delegatedTo, 'aurelius');
  } finally { cleanup(); }
});

test('with no sticky agent and no match, Plato answers', async () => {
  const { mod, cleanup } = loadOrchestrator({ match: null });
  try {
    const r = await mod.route({ goal: 'what about ibm ?' });
    assert.equal(r.delegatedTo, 'plato');
  } finally { cleanup(); }
});

// --- Reasoning is never delivered as the answer ------------------------------

const LEAK =
  'The user has attached their resume and asked me to find jobs based on it. Per the resume rule, ' +
  'I must first store it with the resume tool. Actually, I should be efficient: save the resume now, ' +
  'then respond with the matched roles in the following turn.';

const ANSWER =
  'Here are three Business Analyst roles in Bangalore that fit your AI product background: ' +
  'Dev Technosys (BA, ₹3–8L), Zealant (Lead Product Analyst – AI Products) and Rhythm Innovations.';

test('looksLikeDeliberation flags self-talk and passes real answers', () => {
  const { looksLikeDeliberation } = require('../services/cognitive/ReasoningEngine');
  assert.equal(looksLikeDeliberation(LEAK), true);
  assert.equal(looksLikeDeliberation(ANSWER), false);
  assert.equal(looksLikeDeliberation('I should mention that IBM hires BAs in Bangalore every quarter.'), false,
    'one marker alone is not enough');
  assert.equal(looksLikeDeliberation(''), false);
});

const INFERENCE = require.resolve('../services/inference');
const ENGINE = require.resolve('../services/cognitive/ReasoningEngine');

function loadEngine(replies) {
  const calls = [];
  stub('../services/inference', {
    runInference: async (opts) => {
      calls.push(opts);
      const content = replies[Math.min(calls.length - 1, replies.length - 1)];
      return { content, provider: 'fake', model: 'fake', tokens: 1000, promptTokens: 900, completionTokens: 100 };
    }
  });
  delete require.cache[ENGINE];
  return { engine: require(ENGINE), calls };
}

test.afterEach(() => { delete require.cache[INFERENCE]; delete require.cache[ENGINE]; });

test('an unparseable turn that is only deliberation is replaced by a plain-text answer', async () => {
  const { engine, calls } = loadEngine([LEAK, LEAK, ANSWER]);
  const r = await engine.reason({ messages: [{ role: 'user', content: 'find me jobs' }] });
  assert.equal(calls.length, 3, 'first try, corrective retry, plain-text answer');
  assert.equal(calls[2].jsonMode, false);
  assert.equal(r.action.response, ANSWER);
  assert.equal(r.fallback, false);
  assert.equal(r.tokens, 2000, 'the plain-text call is charged');
});

test('a thought-only reply is never shown, even when the plain-text attempt also fails', async () => {
  const thoughtOnly = JSON.stringify({ thought: 'The user wants jobs. I must first store the resume.', action: 'tool' });
  const { engine } = loadEngine([thoughtOnly, thoughtOnly, LEAK]);
  const r = await engine.reason({ messages: [{ role: 'user', content: 'find me jobs' }] });
  assert.doesNotMatch(r.action.response, /The user wants jobs|resume rule/);
  assert.equal(r.fallback, true);
});

test('a plain-prose answer that ignored the JSON format is still delivered as before', async () => {
  const { engine, calls } = loadEngine([ANSWER, ANSWER]);
  const r = await engine.reason({ messages: [{ role: 'user', content: 'find me jobs' }] });
  assert.equal(calls.length, 2, 'no extra call for prose that already reads as an answer');
  assert.equal(r.action.response, ANSWER);
});
