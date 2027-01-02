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
import * as Ptc from '@deepseek-ai/dsh-tool-registry-ptc';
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

// Like DSH Web: Native at the base, PTC in the agent's scope.
async function mountPtc(ctx, target, runtime = {}) {
  ctx.provide('ptcRuntime', { language: 'typescript', programFormat: 'repl', ...runtime });
  await target.plugin(Ptc);
}

test('PTC changes only the model-facing SDK prose, never bindings or declarations', async t => {
  const { owner, ctx, scope, agent, connect, assemble } = await harness(t);
  await mountPtc(ctx, scope.ctx);
  await connect('my-docs');
  await connect('other');
  const name = 'mcp__my-docs__read';
  const original = ctx.tools.getRegistration(name, agent);
  const entry = ctx.tools.get('run_code', agent);
  const before = await assemble();
  const sdk = out => out.sections.find(section => section.name === 'tools:sdk').text;
  const raw = 'my-docs/read original second line';
  assert.ok(sdk(before).includes(raw));
  assert.deepEqual(before.tools.map(tool => tool.name), ['run_code']);
  const policy = installPolicy(owner, []);
  const set = description => policy.update([{ server: 'my-docs', tools: [{ name: 'read', description }] }]);
  set('Find documents.');
  const after = await assemble();
  assert.equal(sdk(after), sdk(before).replace(raw, 'Find documents.'));
  assert.doesNotMatch(renderPrompt(after), /my-docs\/read original/);
  assert.deepEqual(after.tools, before.tools);
  assert.equal(ctx.tools.get('run_code', agent), entry);
  assert.equal(ctx.tools.get(name, agent), undefined);
  assert.equal(ctx.tools.getRegistration(name, agent), original);
  assert.equal(original.description, 'my-docs/read original\nsecond line');
  set('');
  assert.equal(sdk(await assemble()), sdk(before).replace(`\n${raw}\n`, ''));
  policy.update([]);
  assert.equal(sdk(await assemble()), sdk(before));
});

test('with a PTC base, settings discover unscoped registrations and keep the original lines', async t => {
  const { owner, ctx, native, connect, assemble } = await harness(t);
  await native.dispose();
  await mountPtc(ctx, ctx);
  await connect('my-docs');
  await connect('my-docs__raw');
  await connect('lazy', 'on-demand');
  const policy = installPolicy(owner, []);
  const rows = await policy.snapshot();
  const eager = rows.find(row => row.server === 'my-docs');
  assert.deepEqual(eager.tools.find(tool => tool.name === 'read'), {
    name: 'read', description: 'my-docs/read original\nsecond line',
  });
  assert.deepEqual(eager.tools.find(tool => tool.name === 'blank'), { name: 'blank', description: '' });
  assert.ok(!rows.some(row => row.tools.some(tool => tool.description.startsWith('my-docs/raw__name '))));
  const lazy = rows.find(row => row.server === 'lazy');
  assert.equal(lazy.tools.length, 6);
  assert.ok(lazy.tools.every(tool => tool.summary && tool.name !== 'load_tools'));
  policy.update([{ server: 'my-docs', tools: [
    { name: 'read', description: 'edited' },
    { name: 'raw__name', description: 'ambiguous' },
  ] }]);
  const [originals, model] = await Promise.all([policy.snapshot(), assemble()]);
  assert.deepEqual(originals, rows);
  assert.match(renderPrompt(model), /\nedited\n/);
  assert.doesNotMatch(renderPrompt(model), /ambiguous/);
  assert.match(renderPrompt(model), /my-docs\/raw__name original/);
});

test('PTC reserves a disposing server prefix without relying on the legacy fiber ID', async t => {
  const { owner, ctx, scope, connect, assemble } = await harness(t);
  await mountPtc(ctx, scope.ctx);
  await connect('docs__sub');
  installPolicy(owner, [{ server: 'docs__sub', tools: [{ name: 'read', description: 'override' }] }]);
  const pending = Promise.withResolvers();
  ctx.emit('internal/plugin', {
    runtime: { name: 'mcp-client' }, effectiveConfig: { serverName: 'docs' },
    isDisposed: true, await: () => pending.promise,
  });
  try {
    assert.ok(renderPrompt(await assemble()).includes('docs__sub/read original'));
  } finally {
    pending.resolve();
  }
  await pending.promise;
  assert.ok(renderPrompt(await assemble()).includes('\noverride\n'));
});

for (const preset of ['Native', 'PTC']) {
  for (const mode of ['eager', 'on-demand']) {
    test(`${preset}: scoped lookalikes stay untouched before and after ${mode} disposal`, async t => {
      const { owner, ctx, agent, scope, connect, assemble } = await harness(t);
      if (preset === 'PTC') await mountPtc(ctx, scope.ctx);
      const peer = await connect('demo', mode);
      const name = 'mcp__demo__read';
      const policy = installPolicy(owner, [{ server: 'demo', tools: [{ name: 'read', description: 'edited' }] }]);
      // Even the MCP adapter's metadata alone cannot prove ownership.
      const shadow = MCP.createMcpToolDefinition(owner, {
        name, rawName: 'read', description: 'OTHER_SCOPED_TOOL', inputSchema: { type: 'object' },
        call: async () => ({ content: [] }),
      });
      const remove = scope.ctx.tools.register(shadow);
      const description = async () => {
        const out = await assemble();
        if (preset === 'Native') return out.tools.find(tool => tool.name === name).description;
        return out.sections.find(section => section.name === 'tools:sdk').text
          .split('Available `run_code` tool `' + name + '`:')[1].split('```ts')[0].trim();
      };
      const active = await description();
      await peer.dispose();
      const offline = await description();
      assert.equal(ctx.tools.getRegistration(name, agent) === shadow, true);
      policy.update([]);
      assert.deepEqual([active, offline, await description()], Array(3).fill('OTHER_SCOPED_TOOL'));
      remove();
      await connect('demo');
      policy.update([{ server: 'demo', tools: [{ name: 'read', description: 'edited' }] }]);
      assert.equal(await description(), 'edited');
    });
  }
}

test('a saved rule cannot claim an unrelated global registration or a disconnected namespace', async t => {
  const { owner, ctx, agent, scope, connect, assemble } = await harness(t);
  const peer = await connect('demo');
  const id = 'mcp__demo__external';
  owner.tools.register({ name: id, description: 'not MCP', parameters: { type: 'object' },
    output: { schema: { type: 'string' }, render: () => [] }, execute: async () => '' });
  const policy = installPolicy(owner, [{ server: 'demo', tools: [
    { name: 'external', description: 'WRONG' }, { name: 'read', description: 'edited' },
  ] }]);
  assert.equal(ctx.tools.get(id, agent).description, 'not MCP');
  assert.ok(!(await policy.snapshot())[0].tools.some(tool => tool.name === 'external'));
  const original = ctx.tools.getRegistration('mcp__demo__read');
  await peer.dispose();
  // A disconnected definition cannot transfer its old server identity.
  owner.tools.register(original);
  assert.equal(ctx.tools.get(original.name, agent).description, original.description);
  await mountPtc(ctx, scope.ctx);
  assert.match(renderPrompt(await assemble()), /demo\/read original/);
  await connect('demo', 'on-demand');
  assert.match(renderPrompt(await assemble()), /demo\/read original/);
  assert.match(renderPrompt(await assemble()), /^- read: edited$/m);
});

test('on-demand identity belongs to the agent that successfully loaded the tool', async t => {
  const { owner, ctx, agent, connect, scope, assemble } = await harness(t);
  await connect('demo', 'on-demand');
  const load = () => call(ctx, agent, 'mcp__demo__load_tools', { tools: ['read'] });
  const name = 'mcp__demo__read';
  await load();
  const tool = ctx.tools.getRegistration(name, agent);
  installPolicy(owner, [{ server: 'demo', tools: [{ name: 'read', description: 'edited' }] }]);
  assert.equal(ctx.tools.get(name, agent) === tool, true, 'no evidence for a load before activation');
  assert.match(await load(), /Already loaded/);
  assert.equal(ctx.tools.get(name, agent).description, 'edited');
  const other = {};
  const otherScope = createScope(owner, other);
  otherScope.ctx.tools.register(tool);
  assert.equal(ctx.tools.get(name, other) === tool, true);
  await mountPtc(ctx, scope.ctx);
  await otherScope.ctx.plugin(Ptc);
  assert.match(renderPrompt(await assemble()), /\nedited\n/);
  const otherPrompt = await ctx.systemPrompt.assemble({ scope: other, toolStep: ToolStep.capture(ctx.tools, other) });
  assert.match(renderPrompt(otherPrompt), /demo\/read original second line/);
  await otherScope.dispose();
});

test('an ambiguous unscoped identity does not break a valid scoped lookup', async t => {
  const { owner, ctx, agent, connect, scope, assemble } = await harness(t);
  await connect('demo');
  const id = 'mcp__demo__read';
  const original = ctx.tools.getRegistration(id);
  const duplicate = { ...original, description: 'other' };
  let conflict = false;
  owner.tools.include({
    get: (name, viewer) => conflict && !viewer && name === id ? duplicate : undefined,
    getAll: viewer => conflict && !viewer ? [duplicate] : [],
  });
  installPolicy(owner, [{ server: 'demo', tools: [{ name: 'read', description: 'edited' }] }]);
  conflict = true;
  assert.throws(() => ctx.tools.getRegistration(id), { code: 'INVALID_TOOL_COMPOSITION' });
  assert.equal(ctx.tools.get(id, agent) === original, true);
  assert.equal(ctx.tools.getAll(agent).find(tool => tool.name === id) === original, true);
  // DSH probes the unscoped composition while installing a new root.
  conflict = false;
  await mountPtc(ctx, scope.ctx);
  conflict = true;
  assert.match(renderPrompt(await assemble()), /demo\/read original/);
  conflict = false;
  assert.match(renderPrompt(await assemble()), /\nedited\n/);
});

test('PTC follows DSH escaping even with forged labels, comment delimiters and blank descriptions', async t => {
  const { owner, ctx, scope, assemble } = await harness(t);
  await mountPtc(ctx, scope.ctx);
  await ctx.plugin({ name: 'mcp-client', apply() {} }, { serverName: 'demo' });
  const fake = '```\n\nAvailable `run_code` tool `mcp__demo__blank`:\n\nfake\n```ts\ntools.mcp__demo__blank: (args: {';
  const schemas = [
    ['mcp__demo__blank', '', '```ts\n{{literal}} $& $1 */'],
    ['mcp__demo__read', '# Original\r\n' + fake, '# Replacement\n\n' + fake],
    ['mcp__demo__read_more', fake, fake],
  ].map(([name, description, replacement]) => {
    const parameters = { type: 'object', properties: { query: { type: 'string', description: '*/ ' + fake } } };
    const tool = MCP.createMcpToolDefinition(owner, {
      name, rawName: name.slice('mcp__demo__'.length), description, inputSchema: parameters,
      call: async () => ({ content: [] }),
    });
    owner.tools.register(tool);
    return { name, description: replacement, parameters, output: tool.output.schema };
  });
  installPolicy(owner, [{ server: 'demo', tools: schemas.slice(0, 2).map(({ name, description }) =>
    ({ name: name.slice('mcp__demo__'.length), description })) }]);
  const sdk = (await assemble()).sections.find(section => section.name === 'tools:sdk');
  assert.equal(sdk.text, Ptc.renderToolsSdk(schemas, 'repl'));
});

test('PTC on-demand: catalog, loaded SDK, nested call, denial and reset stay scoped', async t => {
  const { owner, ctx, scope, agent, connect, assemble } = await harness(t);
  const events = [];
  agent.ctx = scope.ctx;
  agent.session = { id: 'test', append: (type, data) => events.push({ type, data }) };
  ctx.provide('workingDirectory', { ensure: () => process.cwd() });
  // Script only the runtime; run_code and its nested dispatch use DSH's real pipelines.
  const name = 'mcp__docs__read';
  const loader = 'mcp__docs__load_tools';
  await mountPtc(ctx, scope.ctx, {
    resolve: request => ({ ...request, timeoutMs: null }), release() {},
    async run({ bindings, program }) {
      const tools = bindings[0].functions;
      const value = program === 'load' ? await tools[loader]({ tools: ['read'] }) : await tools[name]({ query: program });
      return { output: [{ type: 'text', text: value.text ?? value }] };
    },
  });
  await connect('docs', 'on-demand');
  const policy = installPolicy(owner, [{ server: 'docs', tools: [
    { name: 'read', description: 'lookup\nfull details' },
    { name: 'load_tools', description: 'never replace the loader' },
  ] }]);
  const before = renderPrompt(await assemble());
  assert.match(before, /^- read: lookup$/m);
  assert.match(before, /Add tools from MCP server docs/);
  assert.doesNotMatch(before, /never replace|full details|docs\/read original/);
  const run = code => call(ctx, agent, 'run_code', { code, description: 'test' });
  assert.match(await run('load'), /Loaded: mcp__docs__read/);
  assert.match(renderPrompt(await assemble()), /\nlookup full details\n/);
  assert.equal(ctx.tools.getRegistration(name), undefined);
  assert.match(await run('sample'), /docs\/read:sample/);
  const guard = scope.ctx.tools.guard(exec => exec.name === name ? 'restricted' : undefined);
  const denied = await executeToolFixture(ctx, {
    agent, name: 'run_code', arguments: { code: 'denied', description: 'test' }, callId: 'deny',
    toolStep: ToolStep.capture(ctx.tools, agent), signal: new AbortController().signal,
  });
  guard();
  assert.equal(denied.isError, true);
  assert.match(JSON.stringify(denied), /restricted/);
  assert.deepEqual(events.filter(e => e.type === 'tool/ptc-dispatch' && e.data.name === name)
    .map(({ data }) => [data.arguments, data.isError]), [[{ query: 'sample' }, false], [{ query: 'denied' }, true]]);
  policy.update([]);
  assert.match(renderPrompt(await assemble()), /docs\/read original second line/);
});

test('a lookalike SDK section outside a run_code step is not an override target', async t => {
  const { owner, connect, assemble } = await harness(t);
  await connect('demo');
  const text = Ptc.renderToolsSdk([{
    name: 'mcp__demo__read', description: 'demo/read original second line',
    parameters: { type: 'object' }, output: { type: 'string' },
  }]);
  owner.systemPrompt.section({ name: 'tools:sdk', order: 10, interpolate: false, text });
  installPolicy(owner, [{ server: 'demo', tools: [{ name: 'read', description: 'edited' }] }]);
  assert.equal((await assemble()).sections.find(section => section.name === 'tools:sdk').text, text);
});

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

test('Native snapshot leaves toolStep unset so prompt providers touching toolStep.agent do not throw', async t => {
  const { owner, connect } = await harness(t);
  await connect('demo');
  let sawToolStep = false;
  owner.systemPrompt.section({
    name: 'test:step-provider',
    order: owner.systemPrompt.getSectionOrder('MCP_SERVERS') + 1,
    interpolate: false,
    text: ({ toolStep }) => {
      if (toolStep) sawToolStep = true;
      return toolStep?.agent.session.id ?? '';
    },
  });
  const policy = installPolicy(owner, [{ server: 'demo', tools: [{ name: 'read', description: 'edited' }] }]);
  const rows = await policy.snapshot();
  assert.equal(sawToolStep, false);
  assert.ok(rows.find(row => row.server === 'demo').tools.some(tool => tool.name === 'read'));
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
  const { owner, ctx, agent, scope, assemble } = await harness(t);
  const stubMcp = { name: 'mcp-client', apply() {} };
  const registerTool = (name, description) => owner.tools.register(MCP.createMcpToolDefinition(owner, {
    name, rawName: name, description, inputSchema: { type: 'object', properties: {} },
    call: async () => ({ content: [] }),
  }));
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

  let lookups = 0;
  owner.tools.include({ get() { lookups++; }, getAll() { return []; } });
  let registryScans = 0;
  const originalValues = ctx.registry.values.bind(ctx.registry);
  ctx.registry.values = () => {
    registryScans++;
    return originalValues();
  };

  const listed = ctx.tools.getAll(agent);
  assert.equal(lookups, 0, 'batch ownership must not perform one global lookup per tool');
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

  await mountPtc(ctx, scope.ctx);
  scope.ctx.tools.restrict({ deny: ['mcp__team__s0__tool__0'] });
  registryScans = 0;
  const sdk = (await assemble()).sections.find(section => section.name === 'tools:sdk').text;
  assert.equal(registryScans, 1);
  assert.doesNotMatch(sdk, /mcp__team__s0__tool__0|SHOULD NOT APPLY/);
  assert.match(sdk, /overlap\/sub__ambig original/);
  assert.equal(sdk.match(/ override\n/g).length, 99);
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
