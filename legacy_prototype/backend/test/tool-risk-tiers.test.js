// test/tool-risk-tiers.test.js — Sprint AD, Phase 4: permissions fail closed,
// and what a call may do without asking is decided by its risk tier.
const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');

const { TOOLS, getToolMeta } = require('../services/cognitive/ToolRegistry');
const policy = require('../services/cognitive/toolPolicy');

describe('every tool declares a risk tier', () => {
  test('each registry entry has a valid risk and no leftover requires_approval', () => {
    for (const t of Object.values(TOOLS)) {
      assert.ok(policy.RISK_TIERS.includes(t.risk), `"${t.name}" must declare risk: ${policy.RISK_TIERS.join(' | ')}`);
      assert.equal(t.requires_approval, undefined, `"${t.name}": requires_approval is replaced by risk`);
    }
  });

  test('the host tools are the host tier, and only they are', () => {
    const host = Object.values(TOOLS).filter(t => t.risk === 'host').map(t => t.name).sort();
    assert.deepEqual(host, ['bash', 'file_edit', 'file_write']);
  });

  test('nothing that changes data or leaves FinChat is cached', () => {
    for (const t of Object.values(TOOLS)) {
      if (t.risk === 'read') continue;
      assert.equal(t.cacheTTLSeconds, 0, `"${t.name}" is ${t.risk}: a cached result would replay a write`);
    }
  });

  test('readActions are only declared on write_own tools', () => {
    for (const t of Object.values(TOOLS)) {
      if (t.readActions) assert.equal(t.risk, 'write_own', `"${t.name}" declares readActions but is ${t.risk}`);
    }
  });
});

describe('the default policy', () => {
  const decide = (name, input, userPolicy) => policy.decide(getToolMeta(name), input, userPolicy).decision;

  test('read and write_own run; host asks', () => {
    assert.equal(decide('search', 'nvidia'), 'run');
    assert.equal(decide('watchlist', '{"action":"add","symbol":"BTC"}'), 'run');
    assert.equal(decide('bash', '{"command":"ls"}'), 'ask');
  });

  test('external and money ask', () => {
    assert.equal(policy.decide({ risk: 'external' }, '{}').decision, 'ask');
    assert.equal(policy.decide({ risk: 'money' }, '{}').decision, 'ask');
  });

  test('a tool with no valid risk is treated as external', () => {
    assert.deepEqual(policy.decide({}, 'x'), { tier: 'external', decision: 'ask' });
    assert.deepEqual(policy.decide({ risk: 'reed' }, 'x'), { tier: 'external', decision: 'ask' });
  });
});

describe('a user can tighten a tier but never loosen one', () => {
  test('{"write_own":"ask"} asks before a change to their own data', () => {
    const p = policy.cleanPolicy({ write_own: 'ask' });
    assert.equal(policy.decide(getToolMeta('watchlist'), '{"action":"add","symbol":"BTC"}', p).decision, 'ask');
    assert.equal(policy.decide(getToolMeta('boards'), { action: 'add_card', board: 'x' }, p).decision, 'ask');
  });

  test('...but not before merely reading it', () => {
    const p = policy.cleanPolicy({ write_own: 'ask' });
    const r = policy.decide(getToolMeta('watchlist'), '{"action":"list"}', p);
    assert.deepEqual(r, { tier: 'read', decision: 'run' });
    assert.equal(policy.decide(getToolMeta('mission'), { action: 'LIST' }, p).decision, 'run');
  });

  test('no stored value can make money, host or external run unasked', () => {
    for (const value of ['run', 'never', true, 0, { allow: true }]) {
      const p = policy.cleanPolicy({ money: value, host: value, external: value });
      for (const tier of ['money', 'host', 'external']) {
        assert.equal(policy.decisionFor(tier, p), 'ask', `${tier} must ask whatever is stored (${JSON.stringify(value)})`);
      }
    }
  });

  test('unknown keys and junk are dropped', () => {
    assert.deepEqual(policy.cleanPolicy({ write_own: 'ask', admin: 'ask', read: 'yes' }), { write_own: 'ask' });
    assert.deepEqual(policy.cleanPolicy(null), {});
    assert.deepEqual(policy.cleanPolicy('ask'), {});
  });
});

// ── ToolManager, against a fake database ─────────────────────────────────────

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

const db = {
  grants: new Map(),        // "agent:tool" -> allowed
  failPermissions: false,
  userPolicy: {},
  failUserPolicy: false,
  moneyCallsToday: 0,
  queries: []
};
let tm;
let ran = [];

describe('ToolManager', () => {
  before(() => {
    stub('database.js', {
      async query(sql, params = []) {
        db.queries.push(sql);
        if (/FROM tool_permissions/.test(sql)) {
          if (db.failPermissions) throw new Error('connection reset');
          const key = `${params[0]}:${params[1]}`;
          return db.grants.has(key) ? { rows: [{ allowed: db.grants.get(key) }] } : { rows: [] };
        }
        if (/tool_risk_policy FROM users/.test(sql)) {
          if (db.failUserPolicy) throw new Error('timeout');
          return { rows: [{ tool_risk_policy: db.userPolicy }] };
        }
        if (/FROM tool_calls tc/.test(sql)) return { rows: [{ n: db.moneyCallsToday }] };
        return { rows: [], rowCount: 0 };
      }
    });
    stub('services/redis.js', {
      async redisCommand() { return null; }, async cacheGet() { return null; }, async cacheSet() {}, async cacheDel() {}
    });
    stub('tools/WatchlistTool.js', { async execute(input) { ran.push(['watchlist', input]); return { ok: true }; } });
    stub('tools/SearchTool.js', { async execute(input) { ran.push(['search', input]); return { results: [] }; } });
    // toolPolicy was loaded above, bound to the real database: reload it too.
    forget('services/cognitive/toolPolicy.js');
    forget('services/cognitive/ToolManager.js');
    tm = require('../services/cognitive/ToolManager');
  });

  after(() => {
    for (const f of stubbed) delete require.cache[f];
    forget('services/cognitive/ToolManager.js');
    forget('services/cognitive/toolPolicy.js');
    delete TOOLS.__trade;
  });

  beforeEach(() => {
    db.grants = new Map([['aurelius:watchlist', 1], ['aurelius:search', 1], ['nova:watchlist', 0]]);
    db.failPermissions = false; db.userPolicy = {}; db.failUserPolicy = false; db.moneyCallsToday = 0;
    db.queries = []; ran = [];
  });

  const call = (over = {}) => tm.executeTool({
    executionId: 'e1', agentId: 'aurelius', toolName: 'watchlist',
    input: '{"action":"add","symbol":"BTC"}', context: { userId: 'u1' }, ...over
  });

  describe('permissions fail closed', () => {
    test('a granted tool runs', async () => {
      assert.equal(await tm.checkPermission('aurelius', 'watchlist'), true);
      await call();
      assert.equal(ran.length, 1);
    });

    test('no row is a refusal', async () => {
      assert.equal(await tm.checkPermission('aurelius', 'portfolio'), false);
      await assert.rejects(call({ agentId: 'rasha' }), /does not have permission/);
      assert.equal(ran.length, 0);
    });

    test('a denying row is a refusal', async () => {
      assert.equal(await tm.checkPermission('nova', 'watchlist'), false);
    });

    test('a failed lookup is a refusal, for every tool', async () => {
      db.failPermissions = true;
      assert.equal(await tm.checkPermission('aurelius', 'search'), false);
      await assert.rejects(call(), /does not have permission/);
    });

    test('no agent identity is a refusal, without asking the database', async () => {
      assert.equal(await tm.checkPermission(null, 'search'), false);
      assert.equal(await tm.checkPermission('', 'search'), false);
      assert.equal(db.queries.length, 0);
    });
  });

  describe('the approval gate follows the tier', () => {
    test('write_own runs by default', async () => {
      const out = await call();
      assert.deepEqual(out.output, { ok: true });
    });

    test('the user\'s "ask" setting parks a write for approval, with its tier', async () => {
      db.userPolicy = { write_own: 'ask' };
      await assert.rejects(call(), (err) => err.name === 'ApprovalRequiredError' && err.risk === 'write_own');
      assert.equal(ran.length, 0);
    });

    test('...and the approved tool then runs', async () => {
      db.userPolicy = { write_own: 'ask' };
      await call({ approvedTools: ['watchlist'] });
      assert.equal(ran.length, 1);
    });

    test('...but a read action under the same setting runs unasked', async () => {
      db.userPolicy = { write_own: 'ask' };
      await call({ input: '{"action":"list"}' });
      assert.equal(ran.length, 1);
    });

    test('an unreadable setting asks before writes rather than guessing "run"', async () => {
      db.failUserPolicy = true;
      await assert.rejects(call({ context: { userId: 'u2' } }), { name: 'ApprovalRequiredError' });
    });

    test('the setting is read once per run, not once per call', async () => {
      const context = { userId: 'u1' };
      await call({ context });
      await call({ context, toolName: 'search', input: 'x' });
      assert.equal(db.queries.filter(q => /tool_risk_policy/.test(q)).length, 1);
    });
  });

  describe('money', () => {
    before(() => {
      // No money tool exists yet; borrow the watchlist implementation under one.
      TOOLS.__trade = { ...TOOLS.watchlist, name: '__trade', risk: 'money', readActions: undefined };
    });

    test('a money call always asks', async () => {
      db.grants.set('aurelius:__trade', 1);
      // An unknown implementation would throw after the gate; the gate comes first.
      await assert.rejects(call({ toolName: '__trade' }), { name: 'ApprovalRequiredError' });
    });

    test('over the daily limit it is refused outright, before any card is shown', async () => {
      db.grants.set('aurelius:__trade', 1);
      db.moneyCallsToday = policy.MONEY_DAILY_LIMIT;
      await assert.rejects(call({ toolName: '__trade', approvedTools: ['__trade'] }), /limit of \d+ such actions is used up/);
    });

    test('an approval covers one call: it is consumed', async () => {
      db.grants.set('aurelius:__trade', 1);
      const approved = ['__trade'];
      // Passes the gate and the limit, then fails for want of an implementation.
      await assert.rejects(call({ toolName: '__trade', approvedTools: approved }), /no execute\(\) implementation/);
      assert.deepEqual(approved, [], 'the next money call in this run must ask again');
    });

    test('no user means no allowance', async () => {
      assert.equal(await policy.moneyAllowanceLeft(null, ['__trade']), 0);
      assert.equal(await policy.moneyAllowanceLeft('system', ['__trade']), 0);
    });
  });
});
