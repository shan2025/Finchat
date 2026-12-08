// test/tool-cache-scoping.test.js — a tool marked "never cache" is never cached.
//
// The registry marks every per-user or stateful tool cacheTTLSeconds: 0
// (watchlist, gmail, portfolio, boards, mission...). executeTool stored results
// with `meta.cacheTTLSeconds || 300`, which turned that 0 into five minutes,
// under a key with no user id in it. User B asking for "my watchlist" was
// answered with user A's, and a repeated "add" replayed the first result
// without writing anything.
//
// The input was also interpolated straight into the key, so every object input
// to a tool became "[object Object]" and shared one cache entry.
const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const BACKEND = path.join(__dirname, '..');
const stubbed = new Set();
function stub(rel, exports) {
  const filename = require.resolve(path.join(BACKEND, rel));
  const m = new Module(filename, null);
  m.filename = filename; m.path = path.dirname(filename); m.loaded = true; m.exports = exports;
  require.cache[filename] = m;
  stubbed.add(filename);
}
const forget = (rel) => { delete require.cache[require.resolve(path.join(BACKEND, rel))]; };

const cache = new Map();
const calls = [];

let executeTool;

before(() => {
  stub('database.js', {
    // Every agent holds every ordinary tool, so these cases test the cache only.
    async query(sql) {
      if (/FROM tool_permissions/.test(sql)) return { rows: [{ allowed: 1 }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    }
  });
  stub('services/redis.js', {
    async redisCommand() { return null; },
    async cacheGet(key) { return cache.has(key) ? cache.get(key) : null; },
    async cacheSet(key, value) { cache.set(key, value); },
    async cacheDel(key) { cache.delete(key); }
  });
  // Answers with whose watchlist it read, so a leak is visible in the output.
  stub('tools/WatchlistTool.js', {
    async execute(input, context) {
      calls.push({ tool: 'watchlist', input, userId: context.userId });
      return { owner: context.userId, symbols: context.userId === 'alice' ? ['NVDA'] : ['TSLA'] };
    }
  });
  stub('tools/SearchTool.js', {
    async execute(input) {
      calls.push({ tool: 'search', input });
      return { results: [`result for ${typeof input === 'string' ? input : JSON.stringify(input)}`] };
    }
  });
  forget('services/cognitive/ToolManager.js');
  ({ executeTool } = require('../services/cognitive/ToolManager'));
});

after(() => {
  for (const f of stubbed) delete require.cache[f];
  forget('services/cognitive/ToolManager.js');
});

beforeEach(() => { cache.clear(); calls.length = 0; });

const run = (toolName, input, userId) => executeTool({
  executionId: 'exec_test', agentId: 'aurelius', toolName, input, context: { userId }
});

describe('per-user tools are never cached', () => {
  test("user B is not served user A's watchlist", async () => {
    const a = await run('watchlist', '{"action":"list"}', 'alice');
    const b = await run('watchlist', '{"action":"list"}', 'bob');
    assert.equal(a.output.owner, 'alice');
    assert.equal(b.output.owner, 'bob', "bob's request must reach the tool, not alice's cached result");
    assert.equal(b.cached, false);
    assert.equal(calls.length, 2);
  });

  test('a repeated write runs again rather than replaying the first result', async () => {
    await run('watchlist', '{"action":"add","symbol":"AMD"}', 'alice');
    await run('watchlist', '{"action":"add","symbol":"AMD"}', 'alice');
    assert.equal(calls.length, 2, 'the second add must execute');
  });

  test('nothing is written to the cache for a cacheTTLSeconds: 0 tool', async () => {
    await run('watchlist', '{"action":"list"}', 'alice');
    assert.equal([...cache.keys()].filter(k => k.startsWith('tool:watchlist:')).length, 0);
  });
});

describe('shared tools still cache, under a key that is the real input', () => {
  test('a repeat of the same search is served from cache', async () => {
    await run('search', 'nvidia earnings', 'alice');
    const second = await run('search', 'nvidia earnings', 'bob');
    assert.equal(second.cached, true);
    assert.equal(calls.length, 1);
  });

  test('two different object inputs do not share one entry', async () => {
    const first = await run('search', { query: 'nvidia' }, 'alice');
    const second = await run('search', { query: 'tesla' }, 'alice');
    assert.equal(second.cached, false, 'object inputs must not all collapse to "[object Object]"');
    assert.notDeepEqual(first.output, second.output);
    assert.ok([...cache.keys()].every(k => !k.includes('[object Object]')));
  });
});
