import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Context } from '@deepseek-ai/cordis';
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit';
import * as MCP from '@deepseek-ai/dsh-mcp-client';
import { createScope } from '@deepseek-ai/dsh-scope';
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection';
import SystemPrompt, { renderPrompt } from '@deepseek-ai/dsh-system-prompt';
import * as Native from '@deepseek-ai/dsh-tool-registry-native';
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit';
import Tools from '@deepseek-ai/dsh-tools';
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline';
import { installPolicy } from '../src/policy.js';

const fixture = fileURLToPath(new URL('./fixtures/mcp.mjs', import.meta.url));

async function harness(t) {
  const ctx = new Context();
  const agent = {};
  let scope, owner;
  t.after(async () => {
    await scope?.dispose();
    await ctx.fiber.dispose();
  });
  for (const plugin of [MemorySessionDataService, SessionProjectionRegistry, SystemPrompt, Tools]) {
    await ctx.plugin(plugin);
  }
  const native = await ctx.plugin(Native);
  const fiber = await ctx.plugin({
    inject: ['tools', 'systemPrompt'],
    apply(inner) {
      owner = inner;
      scope = createScope(inner, agent);
    },
  });
  const connect = (serverName, toolLoading = 'eager') => ctx.plugin(MCP, MCP.Config({
    transport: 'stdio', serverName, toolLoading, command: process.execPath, args: [fixture, serverName],
    failOnStartupError: true, reconnect: { enabled: false },
  }));
  const assemble = () => ctx.systemPrompt.assemble({ scope: agent, toolStep: ToolStep.capture(ctx.tools, agent) });
  return { ctx, owner, agent, scope, fiber, native, connect, assemble };
}

test('instructions are literal, attributed and confined to one MCP section', async t => {
  const { owner, connect, assemble } = await harness(t);
  await connect('demo');
  await connect('demo__other');
  const before = await assemble();
  assert.match(renderPrompt(before), /demo instructions/);
  installPolicy(owner, [{ server: 'demo', instructions: 'local {{unknown}}' }]);
  const after = await assemble();
  assert.doesNotMatch(renderPrompt(after), /demo instructions/);
  assert.ok(renderPrompt(after).includes('### MCP server: demo\n\nlocal {{unknown}}'));
  assert.ok(renderPrompt(after).includes('demo__other instructions {{literal}}'));
  assert.deepEqual(after.tools, before.tools);
});

test('updates can silence and reset instructions, but do not rewrite retirement notices', async t => {
  const { owner, connect, assemble, ctx, fiber } = await harness(t);
  await connect('demo');
  const before = renderPrompt(await assemble());
  const policy = installPolicy(owner, []);
  assert.equal(renderPrompt(await assemble()), before);
  policy.update([{ server: 'demo', instructions: '' }]);
  assert.doesNotMatch(renderPrompt(await assemble()), /demo/);
  policy.update([]);
  assert.equal(renderPrompt(await assemble()), before);
  policy.update([{ server: 'demo', instructions: 'replaced' }]);
  const retired = { name: 'mcp:demo', order: 1, retire: true, text: 'withdrawn' };
  const out = await ctx.waterfall('system-prompt/assemble', { sections: [retired] }, {},
    async () => ({ sections: [retired] }));
  assert.deepEqual(out.sections, [retired]);
  await fiber.dispose();
  assert.equal(renderPrompt(await assemble()), before);
});

async function call(ctx, agent, name, args) {
  const toolStep = ToolStep.capture(ctx.tools, agent);
  assert.ok(toolStep.declares(ctx.tools.get(name, agent)));
  const result = await executeToolFixture(ctx, {
    agent, name, arguments: args, callId: 'probe', signal: new AbortController().signal, toolStep,
  });
  assert.equal(result.isError, false, JSON.stringify(result));
  return JSON.stringify(result);
}

test('eager descriptions change without replacing executors or altering visibility', async t => {
  const { owner, ctx, agent, scope, connect, assemble, fiber } = await harness(t);
  await connect('demo');
  await connect('demo__other');
  const name = 'mcp__demo__read';
  const original = ctx.tools.get(name, agent);
  const other = ctx.tools.get('mcp__demo__other__read', agent);
  const rules = [{ server: 'demo', tools: [
    { name: 'read', description: 'local {{verbatim}}' },
    { name: 'raw__name', description: '' },
  ] }];
  const policy = installPolicy(owner, rules);
  const assembly = await assemble();
  const description = name => assembly.tools.find(tool => tool.name === name).description;
  assert.equal(description(name), 'local {{verbatim}}');
  assert.equal(description('mcp__demo__raw__name'), '');
  assert.match(description('mcp__demo__read_more'), /original/);
  assert.equal(ctx.tools.get('mcp__demo__other__read', agent), other);
  const view = ctx.tools.get(name, agent);
  assert.equal(view.origin, original);
  assert.equal(view.execute, original.execute);
  assert.equal(view.parameters, original.parameters);
  assert.equal(ctx.tools.getRegistration(name, agent), original);
  assert.match(original.description, /original/);
  assert.match(await call(ctx, agent, name, { query: 'hello' }), /demo\/read:hello/);
  assert.match(await call(ctx, agent, 'mcp__demo__raw__name', { query: 'hello' }), /raw__name:hello/);
  policy.update([{ ...rules[0], instructions: '' }]);
  assert.equal(ctx.tools.get(name, agent), view);
  policy.update([{ server: 'demo', tools: [{ name: 'read', description: 'updated' }] }]);
  assert.equal(ctx.tools.get(name, agent).description, 'updated');
  scope.ctx.tools.restrict({ deny: [name] });
  assert.equal(ctx.tools.get(name, agent), undefined);
  assert.ok(!(await assemble()).tools.some(tool => tool.name === name));
  await fiber.dispose();
  assert.equal(ctx.tools.get(name), original);
});

test('an occupied host slot refuses the whole update and leaves no install residue', async t => {
  const { owner, ctx, connect, assemble } = await harness(t);
  await connect('demo');
  const rule = [{ server: 'demo', instructions: 'not committed', tools: [{ name: 'read', description: '' }] }];
  const unset = ctx.tools.setHosts(new Native.NativeToolRegistry());
  const before = renderPrompt(await assemble());
  const effects = owner.fiber.getEffects();
  assert.throws(() => installPolicy(owner, rule), { message: 'conflict' });
  assert.deepEqual(owner.fiber.getEffects(), effects);
  assert.equal(renderPrompt(await assemble()), before);
  const policy = installPolicy(owner, [{ server: 'demo', instructions: 'previous' }]);
  assert.throws(() => policy.update(rule), { message: 'conflict' });
  assert.match(renderPrompt(await assemble()), /previous/);
  assert.match(ctx.tools.get('mcp__demo__read').description, /original/);
  assert.throws(() => ctx.tools.setHosts(new Native.NativeToolRegistry()), /Only one/);
  unset();
  policy.update(rule);
  assert.equal(ctx.tools.get('mcp__demo__read').description, '');
  policy.update([]);
  assert.equal(renderPrompt(await assemble()), before);
  assert.match(ctx.tools.get('mcp__demo__read').description, /original/);
  ctx.tools.setHosts(new Native.NativeToolRegistry());
  assert.throws(() => policy.update(rule), { message: 'conflict' });
  assert.equal(renderPrompt(await assemble()), before);
});

test('on-demand summaries use raw names before loading and never load tools into another scope', async t => {
  const { owner, ctx, agent, scope, connect, assemble } = await harness(t);
  const policy = installPolicy(owner, [{ server: 'de__mo', tools: [
    { name: 'read', description: '' },
    { name: 'blank', description: 'new {{literal}}\nfull text' },
    { name: 'notes.find', description: 'new search' },
    { name: 'load_tools', description: 'not a server tool' },
  ] }]);
  await connect('de__mo', 'on-demand');
  const loader = 'mcp__de__mo__load_tools';
  const catalog = assembly => assembly.sections.find(section => section.name === 'mcp:de__mo:tools').text;
  const before = await assemble();
  const text = catalog(before);
  assert.match(text, /^- read$/m);
  assert.match(text, /^- read_more: de__mo\/read_more original$/m);
  assert.match(text, /^- blank: new {{literal}}$/m);
  assert.match(text, /^- notes\.find: new search$/m);
  assert.doesNotMatch(renderPrompt(before), /de__mo\/(read |notes\.find)|full text/);
  assert.match(before.tools.find(tool => tool.name === loader).description, /Add tools/);
  assert.equal(ctx.tools.get('mcp__de__mo__read', agent), undefined);
  await call(ctx, agent, loader, { tools: ['read', 'blank'] });
  const loaded = await assemble();
  assert.equal(catalog(loaded), text);
  assert.equal(loaded.tools.find(tool => tool.name === 'mcp__de__mo__blank').description, 'new {{literal}}\nfull text');
  assert.equal(ctx.tools.get('mcp__de__mo__read', agent).description, '');
  assert.equal(ctx.tools.get('mcp__de__mo__read'), undefined);
  assert.match(await call(ctx, agent, 'mcp__de__mo__read', { query: 'lazy' }), /read:lazy/);
  const release = scope.ctx.tools.restrict({ deny: [loader] });
  assert.equal(catalog(await assemble()), '');
  release();
  policy.update([]);
  assert.match(catalog(await assemble()), /de__mo\/read original/);
  assert.match(ctx.tools.get('mcp__de__mo__read', agent).description, /second line/);
});

test('DSH normalization and 64-character truncation map exact raw names across reconnects', async t => {
  const { owner, ctx, agent, connect, assemble } = await harness(t);
  const server = 'work__docs';
  const names = ['notes.find', 'very_long_'.repeat(8)];
  const peer = await connect(server);
  const before = await assemble();
  const ids = names.map(raw => before.tools.find(tool => tool.description.startsWith(`${server}/${raw} `)).name);
  assert.equal(ids[1].length, 64);
  const rules = [{ server, tools: names.map(name => ({ name, description: `local ${name}` })) }];
  installPolicy(owner, rules);
  for (const [index, id] of ids.entries()) {
    assert.equal(ctx.tools.get(id, agent).description, rules[0].tools[index].description);
  }
  assert.match(await call(ctx, agent, ids[0], { query: 'seen' }), /notes\.find:seen/);
  const view = ctx.tools.get(ids[0], agent);
  await peer.dispose();
  assert.equal(ctx.tools.get(ids[0], agent), undefined);
  await connect(server, 'on-demand');
  await call(ctx, agent, `mcp__${server}__load_tools`, { tools: names });
  assert.notEqual(ctx.tools.get(ids[0], agent), view);
  for (const [index, id] of ids.entries()) {
    assert.equal(ctx.tools.get(id, agent).description, rules[0].tools[index].description);
  }
  assert.match(await call(ctx, agent, ids[1], { query: 'again' }), /very_long_:again/);
});

test('snapshot refreshes the unscoped originals and catalog without loading or unfiltering model prompts', async t => {
  const { owner, ctx, connect, assemble } = await harness(t);
  const policy = installPolicy(owner, [
    { server: 'demo', instructions: '', tools: [{ name: 'notes.find', description: 'local eager' }] },
    { server: 'demo__more', instructions: 'local server', tools: [{ name: 'read', description: '' }] },
  ]);
  assert.deepEqual(await policy.snapshot(), []);
  await connect('demo');
  const lazyPeer = await connect('demo__more', 'on-demand');
  const [rows, model] = await Promise.all([policy.snapshot(), assemble()]);
  assert.doesNotMatch(renderPrompt(model), /demo instructions|demo__more\/read original/);
  assert.match(renderPrompt(model), /local server/);
  assert.equal(rows.length, 2);
  const eager = rows.find(row => row.server === 'demo');
  assert.equal(eager.instructions, 'demo instructions {{literal}}');
  assert.equal(eager.tools.length, 6);
  assert.deepEqual(eager.tools.find(tool => tool.name === 'notes.find'), {
    name: 'notes.find', description: 'demo/notes.find original\nsecond line',
  });
  assert.ok(eager.tools.some(tool => tool.name === 'raw__name'));
  const lazy = rows.find(row => row.server === 'demo__more');
  assert.equal(lazy.instructions, 'demo__more instructions {{literal}}');
  assert.equal(lazy.tools.length, 6);
  assert.ok(lazy.tools.every(tool => tool.summary && tool.name !== 'load_tools'));
  assert.deepEqual(lazy.tools.find(tool => tool.name === 'read'), {
    name: 'read', description: 'demo__more/read original', summary: true,
  });
  assert.ok(lazy.tools.some(tool => tool.name === 'notes.find'));
  assert.equal(ctx.tools.get('mcp__demo__more__read'), undefined);
  await lazyPeer.dispose();
  assert.deepEqual(await policy.snapshot(), [eager]);
  policy.update([]);
  const [unfiltered] = await policy.snapshot();
  assert.equal(unfiltered.instructions, eager.instructions);
  assert.equal(unfiltered.tools.length, eager.tools.length);
});

test('an opaque eager ID selected in settings cannot leak through a later on-demand catalog', async t => {
  const { owner, ctx, agent, connect, assemble } = await harness(t);
  const peer = await connect('docs');
  const policy = installPolicy(owner, []);
  const [row] = await policy.snapshot();
  const entry = row.tools.find(tool => tool.description.startsWith('docs/notes.find '));
  policy.update([{ server: 'docs', tools: [{ name: entry.name, description: '' }] }]);
  const id = `mcp__docs__${entry.name}`;
  assert.equal(ctx.tools.get(id).description, '');
  await peer.dispose();
  await connect('docs', 'on-demand');
  assert.match(renderPrompt(await assemble()), /^- notes\.find$/m);
  assert.doesNotMatch(renderPrompt(await assemble()), /docs\/notes\.find original/);
  await call(ctx, agent, 'mcp__docs__load_tools', { tools: ['notes.find'] });
  assert.equal(ctx.tools.get(id, agent).description, '');
});

test('ambiguous rule IDs are rejected atomically; guarded calls remain denied', async t => {
  const { owner, ctx, agent, connect, scope } = await harness(t);
  await connect('demo__other');
  const name = 'mcp__demo__other__read';
  const actual = { server: 'demo__other', tools: [{ name: 'read', description: '' }] };
  const policy = installPolicy(owner, [actual]);
  const toolStep = ToolStep.capture(ctx.tools, agent);
  const view = ctx.tools.get(name, agent);
  assert.throws(() => policy.update([
    actual, { server: 'demo', tools: [{ name: 'other__read', description: 'unrelated' }] },
  ]), { message: 'conflict' });
  assert.equal(ctx.tools.get(name, agent), view);
  scope.ctx.tools.guard(exec => exec.name === name ? 'blocked by scope policy' : undefined);
  const result = await executeToolFixture(ctx, {
    agent, name, arguments: { query: 'restricted' }, callId: 'guard', signal: new AbortController().signal, toolStep,
  });
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result), /blocked by scope policy/);
  assert.doesNotMatch(JSON.stringify(result), /read:restricted/);
});

test('without a global root, settings do not fall through to agent-only registrations', async t => {
  const { owner, ctx, native, connect } = await harness(t);
  await connect('demo');
  await native.dispose();
  const policy = installPolicy(owner, [{ server: 'demo', tools: [{ name: 'read', description: '' }] }]);
  assert.deepEqual(await policy.snapshot(), []);
  assert.throws(() => ctx.tools.getAll(), { name: 'ToolRegistryUnavailableError' });
  await ctx.plugin(Native);
  assert.equal(ctx.tools.get('mcp__demo__read').description, '');
  const [row] = await policy.snapshot();
  assert.equal(row.server, 'demo');
});

test('a tools/change observer cannot see new tool descriptions alongside stale instructions', async t => {
  const { owner, connect, assemble } = await harness(t);
  await connect('demo');
  const policy = installPolicy(owner, []);
  let observed;
  const off = owner.on('tools/change', () => { observed = assemble(); });
  policy.update([{ server: 'demo', instructions: '', tools: [{ name: 'read', description: 'changed' }] }]);
  off();
  const assembly = await observed;
  assert.equal(assembly.tools.find(tool => tool.name === 'mcp__demo__read').description, 'changed');
  assert.doesNotMatch(renderPrompt(assembly), /demo instructions/);
});

test('resetting the final description keeps captured native and MCP calls live', { timeout: 5000 }, async t => {
  const { owner, ctx, agent, connect } = await harness(t);
  await connect('demo');
  await connect('other');
  owner.tools.register({
    name: 'native_control', description: 'ordinary', parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_, value) => [{ type: 'text', text: value }] },
    execute: async () => 'native result',
  });
  const policy = installPolicy(owner, [{ server: 'demo', tools: [{ name: 'read', description: '' }] }]);
  const hit = Promise.withResolvers();
  const hold = Promise.withResolvers();
  owner.on('tools/pre-execute', async (event, next) => {
    if (event.callId === 'first') {
      hit.resolve();
      await hold.promise;
    }
    return next();
  });
  const pending = ctx.tools.execute({
    calls: [
      { type: 'tool-call', id: 'first', name: 'native_control', arguments: '{}' },
      { type: 'tool-call', id: 'second', name: 'mcp__other__read', arguments: '{"query":"test"}' },
    ],
    agent, toolStep: ToolStep.capture(ctx.tools, agent), signal: new AbortController().signal, maxParallelToolCalls: 1,
  });
  await hit.promise;
  policy.update([]);
  hold.resolve();
  const { results } = await pending;
  assert.deepEqual(results.map(entry => entry.result.isError), [false, false], JSON.stringify(results));
  assert.match(JSON.stringify(results), /other\/read:test/);
});

test('overlapping MCP namespaces never relabel tools or apply stale rules across servers', async t => {
  const { owner, ctx, agent, connect } = await harness(t);
  await connect('demo');
  const id = 'mcp__demo__raw__name';
  const original = ctx.tools.get(id, agent);
  const policy = installPolicy(owner, [{ server: 'demo__raw', tools: [{ name: 'name', description: 'OTHER' }] }]);
  assert.equal(ctx.tools.get(id, agent).description, original.description);
  const [row] = await policy.snapshot();
  assert.ok(row.tools.some(tool => tool.name === 'raw__name'));
  policy.update([{ server: 'demo', tools: [{ name: 'raw__name', description: 'mine' }] }]);
  assert.equal(ctx.tools.get(id, agent).description, 'mine');
  const overlap = await connect('demo__raw');
  assert.equal(ctx.tools.get(id, agent), original);
  policy.update([{ server: 'demo__raw', tools: [{ name: 'name', description: 'OTHER' }] }]);
  assert.equal(ctx.tools.get(id, agent), original);
  assert.match(await call(ctx, agent, id, { query: 'test' }), /demo\/raw__name:test/);
  await overlap.dispose();
  assert.equal(ctx.tools.get(id, agent), original);
});

test('settings omit ambiguous eager tools rather than guessing the longest server name', async t => {
  const { owner, connect } = await harness(t);
  await connect('demo');
  await connect('demo__raw');
  const rows = await installPolicy(owner, []).snapshot();
  assert.ok(rows.find(row => row.server === 'demo').tools.some(tool => tool.name === 'read'));
  assert.ok(!rows.some(row => row.tools.some(tool => tool.description.startsWith('demo/raw__name '))));
});

for (const mode of ['eager', 'on-demand']) {
  test(`a departing ${mode} registration cannot migrate to another namespace`, async t => {
    const { owner, ctx, agent, connect, assemble } = await harness(t);
    const policy = installPolicy(owner, [{ server: 'demo__raw', tools: [{ name: 'name', description: 'WRONG' }] }]);
    const peer = await connect('demo', mode);
    await connect('demo__raw');
    if (mode === 'on-demand') {
      await call(ctx, agent, 'mcp__demo__load_tools', { tools: ['raw__name', 'read'] });
    }
    const id = 'mcp__demo__raw__name';
    const original = ctx.tools.getRegistration(id, agent);
    const views = [];
    const capture = () => views.push(assemble().then(out => out.tools.find(x => x.name === id)?.description));
    const off = owner.on('tools/change', capture);
    const closing = peer.dispose();
    capture();
    const rows = policy.snapshot();
    await closing;
    off();
    assert.equal(ctx.tools.get(id, agent), undefined);
    const seen = await Promise.all(views);
    assert.ok(seen.every(text => text === undefined || text === original.description), JSON.stringify(seen));
    assert.ok(!(await rows).some(row => row.server === 'demo__raw' && row.tools.some(tool => tool.name === 'name')));
    // A valid remaining server must regain its own uniquely named tools.
    policy.update([{ server: 'demo__raw', tools: [{ name: 'read', description: 'RIGHT' }] }]);
    assert.equal(ctx.tools.get('mcp__demo__raw__read', agent).description, 'RIGHT');
  });
}

test('batch lookups and snapshots scan Cordis once across many servers and preserve ambiguity', async t => {
  const { owner, ctx, agent } = await harness(t);
  const stubMcp = { name: 'mcp-client', apply() {} };
  const registerTool = (name, description) => owner.tools.register({
    name, description, parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_, value) => [{ type: 'text', text: value }] },
    execute: async () => '',
  });
  const registerSection = server => owner.systemPrompt.section({
    name: `mcp:${server}`, order: owner.systemPrompt.getSectionOrder('MCP_SERVERS'),
    interpolate: false, text: `### MCP server: ${server}\n\n${server} inst`,
  });

  const rules = [];
  for (let s = 0; s < 20; s++) {
    const server = `team__s${s}`;
    await ctx.plugin(stubMcp, { serverName: server });
    registerSection(server);
    const tools = [];
    for (let i = 0; i < 5; i++) {
      const raw = `tool__${i}`;
      registerTool(`mcp__${server}__${raw}`, `${server}/${raw} original`);
      tools.push({ name: raw, description: `${server}/${raw} override` });
    }
    rules.push({ server, tools });
  }
  await ctx.plugin(stubMcp, { serverName: 'overlap' });
  await ctx.plugin(stubMcp, { serverName: 'overlap__sub' });
  registerSection('overlap');
  registerSection('overlap__sub');
  registerTool('mcp__overlap__sub__ambig', 'overlap/sub__ambig original');
  rules.push({ server: 'overlap__sub', tools: [{ name: 'ambig', description: 'SHOULD NOT APPLY' }] });

  const policy = installPolicy(owner, rules);

  let registryScans = 0;
  const originalValues = ctx.registry.values.bind(ctx.registry);
  ctx.registry.values = () => {
    registryScans++;
    return originalValues();
  };

  const listed = ctx.tools.getAll(agent);
  assert.equal(registryScans, 1, `expected 1 Cordis registry scan per getAll, got ${registryScans}`);
  assert.equal(listed.find(tool => tool.name === 'mcp__team__s0__tool__0').description, 'team__s0/tool__0 override');
  assert.equal(listed.find(tool => tool.name === 'mcp__team__s19__tool__4').description, 'team__s19/tool__4 override');
  assert.equal(listed.find(tool => tool.name === 'mcp__overlap__sub__ambig').description, 'overlap/sub__ambig original');

  registryScans = 0;
  const rows = await policy.snapshot();
  assert.ok(registryScans <= 3, `expected at most 3 Cordis registry scans per snapshot, got ${registryScans}`);
  const row0 = rows.find(row => row.server === 'team__s0');
  assert.equal(row0.tools.length, 5);
  assert.equal(row0.tools.find(tool => tool.name === 'tool__0').description, 'team__s0/tool__0 original');
  assert.ok(!rows.some(row => row.tools.some(tool => tool.description === 'overlap/sub__ambig original')));
});

test('on-demand catalog lookup handles direct, hashed, opaque and unmatched entries accurately', async t => {
  const { owner, ctx, assemble } = await harness(t);
  const server = 'docs';
  const longRaw = 'very_long_'.repeat(8);
  // Register an on-demand catalog section to exercise direct, hashed, opaque and unmatched entries.
  const crypto = await import('node:crypto');
  const opaqueHash = crypto.hash('sha256', `${server}\0opaque.tool`).slice(0, 12);
  const opaqueIdSuffix = `opaque_tool_${opaqueHash}`;
  const dottedHash = crypto.hash('sha256', `${server}\0notes.find`).slice(0, 12);
  const dottedLiteralSuffix = `notes_find_${dottedHash}`;
  owner.systemPrompt.section({
    name: `mcp:${server}:tools`, order: owner.systemPrompt.getSectionOrder('MCP_SERVERS'),
    interpolate: false,
    text: [
      `### On-demand tools from MCP server ${server}`,
      `- read: original read`,
      `- notes.find: original notes.find`,
      `- ${dottedLiteralSuffix}: original literal suffix`,
      `- opaque.tool: original opaque.tool`,
      `- ${longRaw}: original long`,
      `- other.dotted: original other.dotted`,
      `- ${'unmatched_'.repeat(8)}: original unmatched long`,
    ].join('\n'),
  });
  installPolicy(owner, [
    { server, tools: [
      { name: 'read', description: 'clean override' },
      { name: 'notes.find', description: 'dotted override' },
      { name: opaqueIdSuffix, description: 'opaque override' },
      { name: longRaw, description: '' },
    ] },
    { server: 'other', tools: [{ name: 'other.dotted', description: 'wrong server' }] },
  ]);
  const section = (await assemble()).sections.find(item => item.name === `mcp:${server}:tools`);
  assert.match(section.text, /^- read: clean override$/m);
  assert.match(section.text, /^- notes\.find: dotted override$/m);
  assert.match(section.text, new RegExp(`^- ${dottedLiteralSuffix}: dotted override$`, 'm'));
  assert.match(section.text, /^- opaque\.tool: opaque override$/m);
  assert.match(section.text, new RegExp(`^- ${longRaw}$`, 'm'));
  assert.match(section.text, /^- other\.dotted: original other\.dotted$/m);
  assert.match(section.text, new RegExp(`^- ${'unmatched_'.repeat(8)}: original unmatched long$`, 'm'));
});
