// test/rasha-resume-check.test.js — Rasha checks the stored resume before asking for one.
//
// Found by the Sprint AD evals: asked to tailor or review a resume, Rasha told
// users "nothing's stored, paste it here" without calling the resume tool —
// 0 of 3 runs on native tool calling, 2 of 3 on JSON. The resume may have been
// saved in an earlier conversation she cannot see, so asking first sends the
// user off to re-paste something the system already holds.
const test = require('node:test');
const assert = require('node:assert/strict');

const { getPersona } = require('../services/personas');

test('Rasha is told to call resume {"action":"get"} before asking for the resume', () => {
  const prompt = getPersona('rasha').systemPrompt;
  const rule = prompt.indexOf('CHECK BEFORE YOU ASK');
  assert.ok(rule > 0, 'the rule is in the prompt');
  const section = prompt.slice(rule, prompt.indexOf('\n', rule));
  assert.match(section, /\{"action":"get"\}/);
  assert.match(section, /ONLY if that call returns found:false/);
  assert.ok(rule < prompt.indexOf('{"action":"save"}'), 'checking comes before the saving instructions');
});

test('the resume tool offers "get" in both catalogue forms', () => {
  const { toolDefinitions } = require('../services/cognitive/nativeTools');
  for (const maxChars of [1e6, 10]) {
    const resume = toolDefinitions({ agentId: 'rasha', agentTools: ['resume'], maxChars })
      .find(d => d.function.name === 'resume');
    assert.ok(resume.function.parameters.properties.action.enum.includes('get'), `maxChars ${maxChars}`);
  }
});
