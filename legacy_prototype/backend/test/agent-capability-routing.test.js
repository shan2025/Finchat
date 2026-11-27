// test/agent-capability-routing.test.js — who the LIVE router hands a question to.
//
// Before 2026-11-27 these expectations were asserted against
// supervisor.determineDelegationTarget, a keyword router nothing in production
// called. The live router (AgentRegistry.findBestAgent) did substring matching:
// Nova's 'ai' matched inside "explain" and "email", and goals with no hit fell
// to Plato. Now capability = task fit (classifier → agents/taskFit) + whole-word
// keyword matches, and these run through the same path production uses.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { route, SEED_CONFIGS } = require('./fixtures/seedAgents');
const { keywordMatches, scoreCandidates, answeringSpecialists } = require('../services/agents/AgentRegistry');
const { TASK_FIT, primaryTask, homeDistrictId } = require('../services/agents/taskFit');
const { homeDistrict, TOOL_DISTRICT } = require('../services/cognitive/toolDistricts');

const EXPECT = {
  aurelius: [
    'bitcoin price today', 'is TSLA stock a good investment', 'which startups raised seed rounds this week',
    'what is happening in crypto', 'what about jensen huang controversy ? did it effect the stocks ?',
    'upcoming IPOs in India'
  ],
  atlas: [
    'review my investments', 'how is my portfolio doing', 'what are my holdings worth', 'are my assets growing',
    'show me my allocation', 'what is my drawdown this month', 'how risky is my portfolio'
  ],
  rasha: ['find product manager jobs in Bangalore', 'tailor my resume for this posting', 'write a cover letter for this role'],
  nova: ['find recent papers on neuromorphic computing', 'latest research on brain computer interfaces'],
  feynman: [
    'teach me how looped transformers work', 'explain drawdown in simple terms', 'help me understand the RICE framework',
    'debunk the hype about recurrent depth models', 'eli5 attention in AI models'
  ],
  hopper: ['why did my mission fail', 'why is my stock alert failing', 'my job mission errored', 'the chat is broken']
};

describe('the live router', () => {
  for (const [agent, goals] of Object.entries(EXPECT)) {
    for (const g of goals) {
      test(`"${g}" → ${agent}`, () => assert.equal(route(g), agent));
    }
  }

  test('a question with no specialist goes to Plato', () => {
    for (const g of ['hello there', 'write me a haiku about rain', 'what is the capital of France']) {
      assert.equal(route(g), null, g);
    }
  });
});

describe('keywords match whole words', () => {
  test('"ai" no longer matches inside other words', () => {
    assert.deepEqual(keywordMatches(['ai'], 'please explain this email again'), []);
    assert.deepEqual(keywordMatches(['ai'], 'how is AI changing finance'), ['ai']);
  });
  test('a plural still matches its keyword', () => {
    assert.deepEqual(keywordMatches(['startup'], 'which startups raised money'), ['startup']);
  });
  test('phrases match as phrases, and each keyword counts once', () => {
    assert.deepEqual(keywordMatches(['cover letter', 'job'], 'a cover letter for a job, any job'), ['cover letter', 'job']);
  });
  test('keywords are capped so a long list cannot outweigh task fit', () => {
    const { candidates } = scoreCandidates('stock stocks invest crypto bitcoin price ticker trading',
      [{ agentId: 'aurelius', capabilities: SEED_CONFIGS.find(a => a.agentId === 'aurelius').capabilities }]);
    assert.ok(candidates[0].parts.keywords.length <= 3);
  });
});

describe('who may answer', () => {
  test('only agents with a persona — not Memory, not Sentinel, not Plato', () => {
    const ids = answeringSpecialists(SEED_CONFIGS).map(a => a.agentId).sort();
    assert.deepEqual(ids, ['atlas', 'aurelius', 'feynman', 'hopper', 'nova', 'rasha']);
  });
  test('"history" in a goal no longer sends it to the Memory agent', () => {
    assert.notEqual(route('remind me of the history and context of bitcoin'), 'memory');
  });
  test('the breakdown says why: task fit and the keywords that matched', () => {
    const { taskType, candidates } = scoreCandidates('find product manager jobs', SEED_CONFIGS.filter(a => a.agentId === 'rasha'));
    assert.equal(taskType, 'careers');
    assert.deepEqual(candidates[0].parts, { fit: 3, keywords: ['job'] });
  });
});

describe('where agents live on the map', () => {
  test('every fitted agent has a primary task with a home district', () => {
    for (const id of Object.keys(TASK_FIT)) {
      assert.ok(primaryTask(id), id);
      assert.ok(homeDistrictId(id), id);
    }
  });
  test('Atlas lives in Portfolio, though most of his tools are market data', () => {
    const atlasTools = ['portfolio', 'watchlist', 'stocks', 'crypto', 'commodities', 'forex', 'news', 'signal', 'session', 'search', 'fetch', 'mission', 'notifications'];
    assert.equal(homeDistrict(atlasTools).home[0], 'markets', 'sanity: counting tools alone says Markets');
    assert.equal(homeDistrict(atlasTools, 'atlas').home[0], 'portfolio');
  });
  test('Rasha lives in Careers, and her tools are filed there', () => {
    for (const t of ['jobs', 'resume', 'applications', 'apply_draft', 'gmail']) assert.equal(TOOL_DISTRICT[t][0], 'careers', t);
    assert.equal(homeDistrict(['jobs', 'resume', 'apply_draft', 'search'], 'rasha').home[0], 'careers');
  });
  test('Plato, with only generic tools and no fit, stays at the hub', () => {
    assert.equal(homeDistrict(['search', 'fetch', 'mission'], 'plato').home, null);
  });
  test('no registered tool falls through to the catch-all district', () => {
    const { TOOLS } = require('../services/cognitive/ToolRegistry');
    for (const name of Object.keys(TOOLS)) assert.ok(TOOL_DISTRICT[name], `"${name}" has no district`);
  });
});

describe('the map draws a landmark for every district a tool can land in', () => {
  const fs = require('fs');
  const path = require('path');
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'finchat_agentmap.html'), 'utf8');
  const lmIds = [...html.matchAll(/\{ id: '([a-z]+)', label: '[A-Z &]+', x: -?\d+, y: -?\d+/g)].map(m => m[1]);
  const lmMap = html.match(/var DISTRICT_LM = \{([^}]+)\}/)[1];

  test('each district has a landmark or a mapped stand-in', () => {
    for (const d of new Set(Object.values(TOOL_DISTRICT).map(t => t[0]))) {
      assert.ok(lmIds.includes(d) || new RegExp(`\\b${d}: '`).test(lmMap), `district "${d}" has nowhere to park`);
    }
  });
  test('landmarks sit on distinct lots', () => {
    const coords = [...html.matchAll(/\{ id: '[a-z]+', label: '[A-Z &]+', x: (-?\d+), y: (-?\d+)/g)].map(m => m[1] + ',' + m[2]);
    assert.equal(new Set(coords).size, coords.length);
  });
});
