// services/mcp/client.js — talk to one remote MCP server (Streamable HTTP).
//
// Remote servers only: Render has nowhere to run a local (stdio) server, and a
// stdio server would be a process on the host — exactly what host tools are
// kept away from. One connected Client is kept per server and rebuilt after a
// failure.
const URL_TIMEOUT_MS = 15000;

function assertUrlAllowed(raw, { production = process.env.NODE_ENV === 'production' } = {}) {
  let u;
  try { u = new URL(raw); } catch { throw new Error('not a valid URL'); }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const local = host === 'localhost' || host === '::1' || /^127\./.test(host);
  const privateNet = /^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) || /^0\./.test(host) || /^f[cd][0-9a-f]{2}:/.test(host);
  if (production) {
    if (u.protocol !== 'https:') throw new Error('MCP servers must use https in production');
    if (local || privateNet) throw new Error('MCP servers on local or private addresses are refused in production');
  } else if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) {
    throw new Error('MCP servers must use https (plain http only for localhost in development)');
  }
  return u;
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
  const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers } });
  await withTimeout(client.connect(transport), server.timeoutMs || URL_TIMEOUT_MS, `connecting to ${server.id}`);
  return client;
}

async function clientFor(server) {
  const key = `${server.url}|${JSON.stringify(server.headers || {})}`;
  const cached = clients.get(server.id);
  if (cached && cached.key === key) return cached.client;
  if (cached) await cached.client.close().catch(() => {});
  const client = await connect(server);
  clients.set(server.id, { client, key });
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
    await drop(server.id);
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

module.exports = { assertUrlAllowed, listTools, callTool, drop, closeAll };
