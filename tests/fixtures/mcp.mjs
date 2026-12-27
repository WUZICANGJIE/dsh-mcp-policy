// Minimal stdio peer for the real DSH MCP client. No network or SDK dependency.
import { createInterface } from 'node:readline';

const server = process.argv[2];
const tools = ['read', 'read_more', 'raw__name', 'notes.find', 'very_long_'.repeat(8), 'blank'].map(name => ({
  name,
  description: name === 'blank' ? '' : `${server}/${name} original\nsecond line`,
  inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
}));

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  let result;
  switch (method) {
    case 'initialize':
      result = {
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: server, version: '1' },
        instructions: `${server} instructions {{literal}}`,
      };
      break;
    case 'tools/list':
      result = { tools };
      break;
    case 'tools/call':
      result = { content: [{ type: 'text', text: `${server}/${params.name}:${params.arguments.query}` }] };
      break;
    default:
      console.log(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Unknown method' } }));
      continue;
  }
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
}
