// services/cognitive/schemaCheck.js — check a tool call's arguments against the
// tool's inputSchema before it runs (Sprint AD, Phase 1).
//
// Only the subset ToolRegistry actually uses: type, properties, required,
// items, enum. Deliberately lenient where the tools already are — a number
// sent as "30", a boolean as "true", a number where a string is expected — and
// strict only where a tool would misbehave: a missing required field, an
// object or list where one value belongs, a value outside an enum. Unknown
// extra fields pass; several tools read optional keys that are not declared.
//
// The point is a correctable error message instead of a tool silently doing
// the wrong thing with input it did not expect.

const typeOf = (v) => (Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v);

function fits(value, spec) {
  if (!spec || !spec.type) return true;
  const t = typeOf(value);
  switch (spec.type) {
    case 'string': return t === 'string' || t === 'number' || t === 'boolean';
    case 'number':
    case 'integer': return t === 'number' || (t === 'string' && value.trim() !== '' && Number.isFinite(Number(value)));
    case 'boolean': return t === 'boolean' || value === 'true' || value === 'false';
    case 'array': return t === 'array';
    case 'object': return t === 'object';
    default: return true;
  }
}

/**
 * @param {object} schema - a ToolRegistry inputSchema
 * @param {*} input - the call's input: an object, or a JSON string of one
 * @returns {string|null} what is wrong, or null when the input is acceptable
 */
function checkInput(schema, input) {
  if (!schema || schema.type !== 'object') return null;
  let args = input;
  if (typeof input === 'string') {
    const s = input.trim();
    if (!s.startsWith('{')) return null; // free text: the JSON protocol's shape, not checked here
    try { args = JSON.parse(s); } catch { return 'the arguments are not valid JSON'; }
  }
  if (typeOf(args) !== 'object') return null;

  const props = schema.properties || {};
  const problems = [];
  for (const key of schema.required || []) {
    if (args[key] === undefined || args[key] === null || args[key] === '') problems.push(`"${key}" is required`);
  }
  for (const [key, value] of Object.entries(args)) {
    const spec = props[key];
    if (!spec || value === undefined || value === null) continue;
    if (!fits(value, spec)) {
      problems.push(`"${key}" should be ${spec.type === 'array' ? 'a list' : `a ${spec.type}`}, got ${typeOf(value)}`);
      continue;
    }
    if (Array.isArray(spec.enum) && !spec.enum.map(String).includes(String(value))) {
      problems.push(`"${key}" must be one of ${spec.enum.map(e => JSON.stringify(e)).join(', ')}`);
    }
    if (spec.type === 'array' && spec.items && spec.items.type) {
      const bad = value.find(item => !fits(item, spec.items));
      if (bad !== undefined) problems.push(`"${key}" should hold ${spec.items.type} values`);
    }
  }
  if (!problems.length) return null;
  const expected = Object.entries(props)
    .map(([k, v]) => `${k}${(schema.required || []).includes(k) ? '' : '?'}: ${v.type || 'any'}`)
    .join(', ');
  return `${problems.join('; ')}. Expected { ${expected} }.`;
}

module.exports = { checkInput };
