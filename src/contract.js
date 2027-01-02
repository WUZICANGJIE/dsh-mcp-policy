export const PACKAGE = 'dsh-mcp-policy';
export const SERVICE = 'mcpPolicy';

const RULE_KEYS = ['server', 'instructions', 'tools'];
const TOOL_KEYS = ['name', 'description'];
const SAVE_KEYS = ['revision', 'rules'];
const SERVER_NAME = /^[A-Za-z0-9_-]{1,32}$/;
const CONTROL_CHAR = /[\x00-\x1f\x7f]/;
const NON_SPACE = /\S/;
const REVISION = /^[a-f0-9]{64}$/;

function check(ok) {
  if (!ok) throw new TypeError('Invalid MCP policy');
}
function shape(obj, keys) {
  check(obj && typeof obj === 'object' && !Array.isArray(obj));
  for (const key in obj) {
    if (Object.hasOwn(obj, key)) check(keys.includes(key));
  }
}
function replacement(text) {
  check(typeof text === 'string' && text.length <= 32768 && !text.includes('\0') && (text === '' || NON_SPACE.test(text)));
  return text;
}

// Omitted = original. The empty string is intentional; do not trim a user template.
export function normalizeRules(rules) {
  check(Array.isArray(rules) && rules.length <= 512);
  const servers = new Set();
  const result = [];
  for (const item of rules) {
    shape(item, RULE_KEYS);
    const {server, tools = []} = item;
    check(typeof server === 'string' && SERVER_NAME.test(server) && !servers.has(server));
    servers.add(server);
    const rule = {server};
    if (Object.hasOwn(item, 'instructions')) rule.instructions = replacement(item.instructions);
    check(Array.isArray(tools) && tools.length <= 4096);
    if (tools.length) {
      const names = new Set();
      rule.tools = tools.map(tool => {
        shape(tool, TOOL_KEYS);
        const {name} = tool;
        check(typeof name === 'string' && name.length <= 512 && NON_SPACE.test(name) && !CONTROL_CHAR.test(name) && !names.has(name));
        names.add(name);
        return {name, description: replacement(tool.description)};
      });
    }
    if (tools.length || Object.hasOwn(rule, 'instructions')) result.push(rule);
  }
  check(JSON.stringify(result).length <= 524288);
  return result;
}

export function parseSave(input) {
  shape(input, SAVE_KEYS);
  check(typeof input.revision === 'string' && REVISION.test(input.revision));
  return {revision: input.revision, rules: normalizeRules(input.rules)};
}

export const descriptors = ['read', 'save'].map(method => ({
  id: PACKAGE + ':' + method, service: SERVICE, namespace: SERVICE, method,
  invocation: {kind: 'direct'}, cancellation: {parameter: 'signal'},
  parameters: method === 'read' ? [] : [{name: 'input', wire: 'input', source: 'json', codec: {
    mode: 'strict', typeSymbol: 'PolicyUpdate', create: () => ({parse: parseSave}),
  }}], result: {mode: 'src-json'},
}));
