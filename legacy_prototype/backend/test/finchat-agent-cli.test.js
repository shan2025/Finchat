// test/finchat-agent-cli.test.js — the headless runner (bin/finchat-agent.js).
//
// main() runs in-process with a scripted model and scripted tools, so the
// real loop runs end to end with no provider and no network. The CLI's own
// guards replace the database and Redis modules; any use would be recorded
// in `touched` and fail the test.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const cli = require('../bin/finchat-agent');
const { createToolProvider } = require('../services/cognitive/runtime');

function scripted() {
  return {
    async run({ messages, tools }) {
      const all = messages.filter(m => m.role !== 'system').map(m => m.content || '').join('\n');
      const goal = messages.filter(m => m.role === 'user').map(m => m.content).find(c => /use \w+/.test(c)) || '';
      const wanted = (goal.match(/use (\w+)/) || [])[1];
      const answered = all.includes('<tool_result');
      const answer = `Answer: ${answered ? (all.match(/"price":\s*([\d.]+)/) || [])[1] || 'done' : 'no tools needed'}.`;
      const usage = { provider: 'scripted', model: 'scripted', tokens: 100, promptTokens: 80, completionTokens: 20 };
      if (tools) {
        return wanted && !answered
          ? { content: '', toolCalls: [{ id: 'call_1', name: wanted, arguments: { ticker: 'AAPL' } }], ...usage }
          : { content: answer, toolCalls: [], ...usage };
      }
      return {
        content: wanted && !answered
          ? JSON.stringify({ thought: 'look it up', action: 'tool', tool: wanted, input: { ticker: 'AAPL' } })
          : JSON.stringify({ thought: 'done', action: 'respond', response: answer }),
        ...usage
      };
    }
  };
}

const runtime = () => ({
  inference: scripted(),
  tools: createToolProvider({
    only: true,
    implementations: {
      stocks: async (input) => ({ ticker: input.ticker, price: 231.47 }),
      watchlist: async () => ({ added: 'AAPL' })
    }
  })
});

function sink() {
  const s = { text: '', write(chunk) { s.text += chunk; return true; } };
  return s;
}

async function runCli(argv, opts = {}) {
  const stdout = sink();
  const stderr = sink();
  const code = await cli.main(argv, { stdout, stderr, runtime: { ...runtime(), ...opts } });
  return { code, stdout: stdout.text, stderr: stderr.text };
}

test.describe('finchat-agent', () => {
  test.afterEach(() => assert.deepEqual(cli.touched, [], `infrastructure was used: ${cli.touched.join(', ')}`));

  test('run prints the answer on stdout and progress on stderr', async () => {
    const r = await runCli(['run', '--agent', 'aurelius', 'price please, use stocks']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Answer: 231\.47/);
    assert.match(r.stderr, /→ stocks/);
    assert.match(r.stderr, /✓ stocks/);
  });

  test('--json prints one object with the run\'s outcome', async () => {
    const r = await runCli(['run', '--agent', 'aurelius', '--json', 'use stocks']);
    assert.equal(r.code, 0);
    assert.equal(r.stderr, '', '--json keeps stderr quiet');
    const out = JSON.parse(r.stdout);
    assert.equal(out.status, 'done');
    assert.equal(out.completionReason, 'natural');
    assert.deepEqual(out.toolCalls, [{ tool: 'stocks', status: 'completed' }]);
    assert.ok(out.tokens >= 200);
  });

  test('a call that needs approval stops the run with exit 3 and says how to allow it', async () => {
    const r = await runCli(['run', '--agent', 'aurelius', 'use watchlist'], { userPolicies: { local: { write_own: 'ask' } } });
    assert.equal(r.code, 3);
    assert.match(r.stderr, /wants to run "watchlist" \(write_own risk\)/);
    assert.match(r.stderr, /--approve watchlist/);
  });

  test('--approve lets that tool run without stopping', async () => {
    const r = await runCli(['run', '--agent', 'aurelius', '--approve', 'watchlist', '--json', 'use watchlist'],
      { userPolicies: { local: { write_own: 'ask' } } });
    assert.equal(r.code, 0, r.stdout);
    const out = JSON.parse(r.stdout);
    assert.equal(out.status, 'done');
    assert.deepEqual(out.toolCalls, [{ tool: 'watchlist', status: 'completed' }]);
  });

  test('a tool outside the agent\'s domain is still refused', async () => {
    const r = await runCli(['run', '--agent', 'aurelius', '--json', 'use bash']);
    const out = JSON.parse(r.stdout);
    assert.deepEqual(out.toolCalls.filter(c => c.status === 'completed'), []);
  });

  test('a run where inference fails exits 1, though the loop still wrote an apology', async () => {
    const down = { async run() { throw new Error('AI Inference unavailable across providers'); } };
    const r = await runCli(['run', '--agent', 'aurelius', '--json', 'hello'], { inference: down });
    assert.equal(r.code, 1);
    const out = JSON.parse(r.stdout);
    assert.equal(out.status, 'error');
    assert.equal(out.completionReason, 'error');
  });

  test('usage errors exit 2', async () => {
    assert.equal((await runCli(['run', 'no agent given'])).code, 2);
    assert.equal((await runCli(['run', '--agent', 'nobody', 'goal'])).code, 2);
    assert.equal((await runCli(['run', '--agent', 'aurelius'])).code, 2);
    assert.equal((await runCli(['--bogus'])).code, 2);
    assert.equal((await runCli(['fly'])).code, 2);
  });

  test('agents lists the configured agents and their tools', async () => {
    const r = await runCli(['agents']);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /^nova\t.*paper/m);
  });

  test('the database URL is poisoned before anything can read .env', () => {
    assert.match(process.env.DATABASE_URL, /invalid\.localhost/);
    assert.equal(process.env.HOST_TOOLS_ENABLED, 'false');
  });
});

test('the script runs as a process: --help exits 0, a bad command exits 2', () => {
  const bin = path.join(__dirname, '..', 'bin', 'finchat-agent.js');
  const help = spawnSync(process.execPath, [bin, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /finchat-agent run --agent/);
  const bad = spawnSync(process.execPath, [bin, 'fly'], { encoding: 'utf8', env: { ...process.env, DATABASE_URL: '' } });
  assert.equal(bad.status, 2);
});
