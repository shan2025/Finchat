// services/mcp/names.js — how MCP tools are named inside FinChat.
//
// A server's tool "search_pages" on server "notion" becomes
// "mcp__notion__search_pages". Native tool calling limits names to
// [a-zA-Z0-9_-]{1,64}, so the tool part is cleaned and cut to fit.
const PREFIX = 'mcp__';
const SERVER_ID_RE = /^[a-z][a-z0-9]{1,23}$/; // no underscores: "__" is the separator
const MAX_NAME = 64;

function isMcpName(name) { return typeof name === 'string' && name.startsWith(PREFIX); }

function toolNameFor(serverId, mcpToolName) {
  const head = `${PREFIX}${serverId}__`;
  const tail = String(mcpToolName || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, MAX_NAME - head.length);
  return tail ? head + tail : null;
}

function serverOf(name) {
  if (!isMcpName(name)) return null;
  const rest = name.slice(PREFIX.length);
  const i = rest.indexOf('__');
  return i > 0 ? rest.slice(0, i) : null;
}

/** The tool_permissions row that grants every tool of one server. */
function wildcardFor(serverId) { return `${PREFIX}${serverId}__*`; }

module.exports = { PREFIX, SERVER_ID_RE, isMcpName, toolNameFor, serverOf, wildcardFor };
