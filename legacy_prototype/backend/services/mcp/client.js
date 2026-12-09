// services/mcp/client.js — talk to one remote MCP server (Streamable HTTP).
//
// Remote servers only: Render has nowhere to run a local (stdio) server, and a
// stdio server would be a process on the host — exactly what host tools are
// kept away from. One connected Client is kept per server and rebuilt after a
// failure.
//
// Every connection checks the address it is about to use (guardedLookup), not
// just the hostname in the saved URL.
const http = require('node:http');
const https = require('node:https');
const dns = require('node:dns');
const net = require('node:net');
const { Readable } = require('node:stream');

const URL_TIMEOUT_MS = 15000;
const isProduction = () => process.env.NODE_ENV === 'production';

// ── Addresses ────────────────────────────────────────────────────────────────
function ipv4Parts(ip) {
  const p = ip.split('.').map(Number);
  return p.length === 4 && p.every(n => Number.isInteger(n) && n >= 0 && n <= 255) ? p : null;
}

/** Loopback: 127/8, ::1, and IPv4-mapped forms of them. */
function isLoopbackAddress(ip) {
  ip = String(ip).toLowerCase().replace(/^\[|\]$/g, '');
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) ip = mapped[1];
  const v4 = ipv4Parts(ip);
  if (v4) return v4[0] === 127;
  return ip === '::1';
}

/**
 * Anything that is not a public unicast address: private ranges, loopback,
 * link-local (cloud metadata lives at 169.254.169.254), carrier-grade NAT,
 * "this network", multicast and reserved space, in IPv4, IPv6 and IPv4-mapped
 * IPv6.
 */
function isPrivateAddress(ip) {
  ip = String(ip).toLowerCase().replace(/^\[|\]$/g, '');
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) ip = mapped[1];
  const v4 = ipv4Parts(ip);
  if (v4) {
    const [a, b] = v4;
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19));
  }
  if (!net.isIPv6(ip)) return true; // not an address we understand: refuse
  if (ip === '::' || ip === '::1') return true;
  const head = parseInt(ip.split(':')[0] || '0', 16);
  return (head & 0xfe00) === 0xfc00 /* fc00::/7 unique local */ ||
    (head & 0xffc0) === 0xfe80 /* fe80::/10 link-local */ ||
    (head & 0xff00) === 0xff00 /* multicast */ ||
    /^::ffff:/.test(ip) || /^64:ff9b:/.test(ip) /* other mapped/translated forms */;
}

function addressAllowed(ip, { production = isProduction() } = {}) {
  if (!isPrivateAddress(ip)) return true;
  return !production && isLoopbackAddress(ip);
}

function assertUrlAllowed(raw, { production = isProduction() } = {}) {
  let u;
  try { u = new URL(raw); } catch { throw new Error('not a valid URL'); }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const literal = net.isIP(host) !== 0;
  const local = host === 'localhost' || host.endsWith('.localhost') || (literal && isLoopbackAddress(host));
  if (production) {
    if (u.protocol !== 'https:') throw new Error('MCP servers must use https in production');
    if (local || (literal && isPrivateAddress(host))) throw new Error('MCP servers on local or private addresses are refused in production');
  } else {
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) {
      throw new Error('MCP servers must use https (plain http only for localhost in development)');
    }
    if (literal && !addressAllowed(host, { production })) throw new Error('MCP servers on private addresses are refused');
  }
  return u;
}

/**
 * dns.lookup with a check on every address returned. The connection is made to
 * the address checked here, so a name that resolves to a public address when
 * the URL is saved and to 169.254.169.254 when the call is made (DNS
 * rebinding) is refused at connect time.
 */
function guardedLookup(hostname, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  const opts = typeof options === 'number' ? { family: options } : (options || {});
  dns.lookup(hostname, { ...opts, all: true }, (err, addresses) => {
    if (err) return callback(err);
    const bad = addresses.find(a => !addressAllowed(a.address));
    if (bad || !addresses.length) {
      const e = new Error(`MCP server ${hostname} resolves to a private address (${bad ? bad.address : 'none'}); refused`);
      e.code = 'EMCPPRIVATE';
      return callback(e);
    }
    if (opts.all) return callback(null, addresses);
    return callback(null, addresses[0].address, addresses[0].family);
  });
}

/**
 * A fetch for the MCP transport. Every connection goes through guardedLookup.
 * Redirects are not followed here: the transport follows same-origin ones by
 * calling fetch again, which checks the next address too.
 */
function guardedFetch(input, init = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(String(input));
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return reject(new Error(`unsupported protocol ${u.protocol}`));
    const mod = u.protocol === 'https:' ? https : http;
    const method = (init.method || 'GET').toUpperCase();
    const headers = Object.fromEntries(new Headers(init.headers || {}));
    if (init.signal && init.signal.aborted) return reject(init.signal.reason || new Error('aborted'));
    const req = mod.request(u, { method, headers, lookup: guardedLookup, signal: init.signal, agent: false }, (res) => {
      const h = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        if (Array.isArray(v)) v.forEach(x => h.append(k, x)); else if (v != null) h.set(k, String(v));
      }
      const noBody = method === 'HEAD' || [101, 204, 205, 304].includes(res.statusCode);
      if (noBody) res.resume();
      resolve(new Response(noBody ? null : Readable.toWeb(res), {
        status: res.statusCode, statusText: res.statusMessage || '', headers: h
      }));
    });
    req.on('error', reject);
    const body = init.body;
    if (body == null) req.end();
    else if (typeof body === 'string' || Buffer.isBuffer(body) || body instanceof Uint8Array) req.end(body);
    else req.end(String(body));
  });
}

function withTimeout(promise, ms, what) {
  let t;
  return Promise.race([
    promise,
    new Promise((_, reject) => { t = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms); })
  ]).finally(() => clearTimeout(t));
}

const clients = new Map(); // serverId -> { client, key }

async function connect(server) {
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const url = assertUrlAllowed(server.url);
  const headers = { ...(server.headers || {}) };
  const client = new Client({ name: 'finchat', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers }, fetch: guardedFetch });
  await withTimeout(client.connect(transport), server.timeoutMs || URL_TIMEOUT_MS, `connecting to ${server.id}`);
  return client;
}

// A user server's `key` names owner and server; the operator's is its id.
const cacheId = (server) => server.key || server.id;

async function clientFor(server) {
  const key = `${server.url}|${JSON.stringify(server.headers || {})}`;
  const cached = clients.get(cacheId(server));
  if (cached && cached.key === key) return cached.client;
  if (cached) await cached.client.close().catch(() => {});
  const client = await connect(server);
  clients.set(cacheId(server), { client, key });
  return client;
}

async function drop(serverId) {
  const cached = clients.get(serverId);
  clients.delete(serverId);
  if (cached) await cached.client.close().catch(() => {});
}

/**
 * Run fn(client). On failure the connection is dropped, so the next use
 * reconnects. Only idempotent work (listing tools) is retried here: a tool
 * call that timed out may already have run on the server, and running it
 * twice could send the email twice.
 */
async function withClient(server, fn, { retry = false } = {}) {
  try {
    return await fn(await clientFor(server));
  } catch (err) {
    await drop(cacheId(server));
    if (!retry) throw err;
    return fn(await clientFor(server));
  }
}

async function listTools(server) {
  return withClient(server, async (client) => {
    const tools = [];
    let cursor;
    do {
      const page = await withTimeout(client.listTools(cursor ? { cursor } : {}), server.timeoutMs || URL_TIMEOUT_MS, `listing ${server.id} tools`);
      tools.push(...(page.tools || []));
      cursor = page.nextCursor;
    } while (cursor && tools.length < 500);
    return tools;
  }, { retry: true });
}

async function callTool(server, name, args) {
  return withClient(server, (client) =>
    withTimeout(client.callTool({ name, arguments: args }), server.callTimeoutMs || 30000, `${server.id}.${name}`));
}

async function closeAll() {
  for (const id of [...clients.keys()]) await drop(id);
}

module.exports = { assertUrlAllowed, isPrivateAddress, isLoopbackAddress, addressAllowed, guardedLookup, guardedFetch, listTools, callTool, drop, closeAll };
