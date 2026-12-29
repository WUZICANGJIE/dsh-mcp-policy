const heading = server => `### MCP server: ${server}\n\n`;

// Mirror dsh-mcp-client's publicToolName without loading another DSH copy.
function publicName(server, name) {
  const joined = `mcp__${server}__${name}`;
  const normalized = joined.replace(/[^A-Za-z0-9_-]/g, '_');
  if (joined === normalized && joined.length <= 64) return joined;
  const digest = process.getBuiltinModule('node:crypto').hash('sha256', `${server}\0${name}`);
  return `${normalized.slice(0, 51)}_${digest.slice(0, 12)}`;
}

function compile(rules) {
  const descriptions = new Map();
  const instructions = new Map();
  const catalogs = new Map();
  for (const { server, instructions: text, tools } of rules) {
    if (text !== undefined) instructions.set(`mcp:${server}`, text && heading(server) + text);
    if (!tools?.length) continue;
    catalogs.set(`mcp:${server}:tools`, server);
    for (const { name, description } of tools) {
      const summary = description.trim().split('\n', 1)[0].replace(/\s+/g, ' ').trim();
      const id = publicName(server, name);
      if (descriptions.has(id)) throw new Error('conflict');
      descriptions.set(id, { server, name, description, summary, prose: sdkProse(description) });
    }
  }
  return { descriptions, instructions, catalogs };
}

// renderToolsSdk emits one line of prose between a heading and a fenced
// signature. Match both copies of the ID, never text inside a schema or a
// description. MCP IDs with hyphens use quoted property access.
const sdkBlock = /(\n```\n\nAvailable `run_code` tool `(mcp__[A-Za-z0-9_-]{1,59})`:\n)(?:\n([^\n]+)\n)?(?=```ts\ntools(?:\.\2|\["\2"\]): \(args: )/g;

const declaresPtc = entries => entries.some(entry => entry.name === 'run_code');

function sdkProse(text) {
  return text.replace(/\s+/g, ' ').trim().replace(/^(?:#|```)/, '\\$&');
}

// The DSH on-demand catalog lists raw MCP names, one summary per line.
function catalogItem(line) {
  if (!line.startsWith('- ')) return;
  const separator = line.indexOf(': ');
  return separator < 0
    ? { name: line.slice(2), description: '' }
    : { name: line.slice(2, separator), description: line.slice(separator + 2) };
}

function rewriteCatalog(text, server, descriptions) {
  return text.split('\n').map(line => {
    const item = catalogItem(line);
    if (!item) return line;
    const rule = descriptions.get(publicName(server, item.name));
    if (rule?.server !== server) return line;
    const { summary } = rule;
    return summary ? `- ${item.name}: ${summary}` : `- ${item.name}`;
  }).join('\n');
}

// Read only the namespace and loading mode, once per synchronous batch.
// A saved rule, a name prefix or a stale registration alone is not an owner.
function serverModes(ctx) {
  const modes = new Map();
  for (const runtime of ctx.registry.values()) {
    if (runtime.name !== 'mcp-client') continue;
    for (const fiber of runtime.fibers) {
      const { serverName, toolLoading = 'eager' } = fiber.effectiveConfig ?? {};
      if (!serverName || !fiber.isLive || fiber.isDisposed) continue;
      modes.set(serverName, modes.has(serverName) ? 'ambiguous' : toolLoading);
    }
  }
  return modes;
}

// A public ID can encode several (server, tool) pairs, even with
// overlapping separators (e.g. a___b). Never choose the longest prefix.
function namespaceResolver(ctx, retiring) {
  let active, leaving;
  return (id, mode) => {
    const split = id.indexOf('__', 6);
    if (split < 0) return;
    if (!active) {
      active = serverModes(ctx);
      leaving = retiring.size ? new Set(retiring.values()) : undefined;
    }
    let found;
    for (let pos = split; pos >= 0; pos = id.indexOf('__', pos + 1)) {
      const server = id.slice(5, pos);
      if (leaving?.has(server)) return;
      if (!active.has(server)) continue;
      if (found || active.get(server) !== mode) return;
      found = server;
    }
    return found;
  };
}

function originals(sections, tools, descriptions) {
  const servers = new Map();
  for (const { name, text, retire } of sections) {
    const match = /^mcp:([A-Za-z0-9_-]{1,32})(:tools)?$/.exec(name);
    if (!match || retire) continue;
    const [, server, catalog] = match;
    const row = servers.get(server) ?? { server, instructions: null, tools: [] };
    servers.set(server, row);
    if (catalog) {
      for (const line of text.split('\n')) {
        const item = catalogItem(line);
        if (item) row.tools.push({ ...item, summary: true });
      }
    } else {
      const prefix = heading(server);
      row.instructions = text.startsWith(prefix) ? text.slice(prefix.length) : text;
    }
  }

  for (const { tool, server } of tools) {
    const row = servers.get(server);
    if (!row) continue;
    // Only recover a configured raw name from the same namespace.
    const rule = descriptions.get(tool.name);
    const name = rule?.server === server ? rule.name : tool.name.slice(`mcp__${server}__`.length);
    row.tools.push({ name, description: tool.description });
  }
  return [...servers.values()];
}

// setHosts includes one live, scope-aware root. Never consult ctx.tools from
// a lookup: that would recurse and could bypass the caller's restrictions.
function hostView(project, createResolver) {
  let root;
  return {
    include(source) {
      root = source;
      // DSH detaches this view from new batches itself. In-flight batches
      // still query it; retain the live scoped lookup, not old definitions.
      return () => {};
    },
    register() { throw new Error('Read-only tool view'); },
    get(name, scope) {
      const resolve = createResolver(scope, tool => root.get(tool.name) === tool);
      return project(root?.get(name, scope), resolve);
    },
    getAll(scope) {
      const tools = root?.getAll(scope);
      if (!tools?.length) return [];
      // Consult unscoped entries only for identity, never for visibility.
      let global;
      const resolve = createResolver(scope, tool => {
        if (!global) {
          global = new Map();
          for (const entry of root.getAll()) {
            // DSH getAll() may list conflicting definitions; get() rejects them.
            if (global.has(entry.name) && global.get(entry.name) !== entry) global.set(entry.name, null);
            else global.set(entry.name, entry);
          }
        }
        return global.get(tool.name) === tool;
      });
      return tools.map(tool => project(tool, resolve));
    },
  };
}

/**
 * Apply normalized rules to this Cordis plugin's lifetime. Install/update are
 * synchronous; a host-slot or public-name conflict leaves no partial edit.
 * snapshot() returns original metadata, not the model-facing replacements.
 */
export function installPolicy(ctx, initialRules) {
  let active, unsetHosts;
  const cache = new WeakMap();
  const probes = new WeakMap();

  // Cordis removes a fiber from the registry before withdrawing its tools.
  // Reserve its prefix until teardown settles, even with no rules: a settings
  // snapshot or a newly saved override can arrive during that same window.
  const retiring = new Map();
  const stopTracking = ctx.on('internal/plugin', async fiber => {
    if (!fiber.isDisposed || fiber.runtime?.name !== 'mcp-client') return;
    const server = fiber.effectiveConfig?.serverName;
    if (!server) return;
    retiring.set(fiber, server);
    // The disposal notification precedes the start of the unload promise.
    await Promise.resolve();
    try { await fiber.await(); }
    catch { /* A failed activation can still finish disposing. */ }
    finally { retiring.delete(fiber); }
  });

  // The MCP status handle's registers() belongs to whoever mounted the
  // server. For agent-only registrations, witness a successful call to the
  // profile's actual loader, retaining identities only, never result text.
  const loads = new WeakMap();
  function loaded(exec, result) {
    const { agent, definition } = exec;
    if (!agent || result.isError || !definition?.guidance) return;
    const match = /^mcp:([A-Za-z0-9_-]{1,32}):tools$/.exec(definition.guidance.section);
    if (!match || exec.name !== publicName(match[1], 'load_tools')) return;
    const registry = ctx.tools;
    if (registry.getRegistration(exec.name) !== definition) return;
    let bindings = loads.get(agent);
    if (!bindings) loads.set(agent, bindings = new WeakMap());
    for (const name of exec.arguments.tools) {
      const tool = registry.getRegistration(publicName(match[1], name), agent);
      if (tool) bindings.set(tool, definition);
    }
  }

  function createResolver(agent, isGlobal) {
    const resolve = namespaceResolver(ctx, retiring);
    return tool => {
      // Reject ordinary tools even when their ID uses an MCP prefix. The
      // MCP adapter projects native content from its canonical result.
      if (typeof tool.projectContent !== 'function' || tool.output.schema.properties?.content?.type !== 'array') return;
      const loader = loads.get(agent)?.get(tool);
      const server = resolve(tool.name, loader ? 'on-demand' : 'eager');
      if (!server || !agent) return server;
      // An eager registration must be the same object in the unscoped
      // root. A loaded binding must still have its original global loader.
      if (loader && loader.guidance.section !== `mcp:${server}:tools`) return;
      try {
        if (isGlobal(loader ?? tool)) return server;
      } catch (error) {
        if (error.code !== 'TOOL_REGISTRY_UNAVAILABLE' && error.code !== 'INVALID_TOOL_COMPOSITION') throw error;
      }
    };
  }

  // ToolStep checks object identity between declaration and dispatch. Keep
  // the same view until the registration or its effective description changes.
  function project(tool, resolve) {
    if (!tool || tool.guidance?.section?.startsWith('mcp:')) return tool;
    const rule = active.descriptions.get(tool.name);
    if (!rule || rule.description === tool.description) return tool;
    if (resolve(tool) !== rule.server) return tool;
    const { description } = rule;
    let view = cache.get(tool);
    if (view?.description !== description) {
      view = { ...tool, description, origin: tool };
      cache.set(tool, view);
    }
    return view;
  }

  // PTC exposes only run_code to setHosts. Resolve the bindings and their
  // owners synchronously, before another server can take over an ID.
  function filterSdk(text, agent, probe) {
    const registry = ctx.tools;
    const resolve = createResolver(agent, tool => registry.getRegistration(tool.name) === tool);
    return text.replace(sdkBlock, (block, header, id, prose = '') => {
      const rule = active.descriptions.get(id);
      if (!probe && !rule) return block;
      const tool = registry.getRegistration(id, agent);
      if (!tool || tool.guidance?.section?.startsWith('mcp:') || sdkProse(tool.description) !== prose) return block;
      const server = resolve(tool);
      if (!server || (!probe && rule.server !== server)) return block;
      if (probe) {
        probe.tools.push({ tool, server });
        return block;
      }
      return rule.prose ? `${header}\n${rule.prose}\n` : header;
    });
  }

  async function filter(assembly, context, next) {
    const { instructions, catalogs, descriptions } = active;
    const probe = probes.get(context);
    if (!probe && !descriptions.size && !instructions.size) return next();

    if (context.toolStep && (probe || descriptions.size)) {
      const sdk = assembly.sections.find(section => section.name === 'tools:sdk' && !section.retire);
      if (sdk?.text && sdk.interpolate === false && declaresPtc(context.toolStep.declarations)) {
        sdk.text = filterSdk(sdk.text, context.toolStep.agent, probe);
      }
    }
    const out = await next();
    if (probe) {
      probe.sections = out.sections;
      return out;
    }
    const sections = out.sections.map(section => {
      if (section.retire) return section;
      const server = catalogs.get(section.name);
      const text = server ? rewriteCatalog(section.text, server, descriptions) : instructions.get(section.name);
      return text === undefined ? section : { ...section, text, interpolate: false };
    });
    return { ...out, sections };
  }

  function update(rules) {
    const next = compile(rules);

    // setHosts probes the view and emits tools/change synchronously.
    // Publish both halves before the notification.
    const previous = active;
    active = next;
    try {
      if (next.descriptions.size && !unsetHosts) unsetHosts = ctx.tools.setHosts(hostView(project, createResolver));
    } catch (error) {
      active = previous;
      if (error.message === 'Only one tool host registry may be set in each scope') throw new Error('conflict');
      throw error;
    }
    if (!next.descriptions.size) {
      unsetHosts?.();
      unsetHosts = undefined;
    }
  }

  // Never cache an agent's prompt for the settings page. Only capture
  // originals for this unscoped, sessionless assembly, before our edits.
  async function snapshot() {
    const { descriptions } = active;
    const context = {};
    const probe = { tools: [] };
    probes.set(context, probe);
    try {
      // Resolve ownership before yielding: a server can reconnect while
      // the prompt providers run. Never pair an old tool with a new owner.
      const resolve = createResolver();
      const declarations = ctx.tools.getAll();
      // A PTC root only renders its SDK for a step declaring its entry.
      // Ask for the unscoped SDK, then read full originals by ID, not the
      // one-line prose or an agent's private on-demand registrations.
      if (declaresPtc(declarations)) {
        context.toolStep = { agent: undefined, declarations, declares: tool => declarations.includes(tool) };
      }
      for (const entry of declarations) {
        if (!entry.name.startsWith('mcp__') || entry.guidance?.section?.startsWith('mcp:')) continue;
        const tool = cache.get(entry.origin) === entry ? entry.origin : entry;
        const server = resolve(tool);
        if (server) probe.tools.push({ tool, server });
      }
      const assembly = await ctx.systemPrompt.assemble(context);
      return originals(probe.sections ?? assembly.sections, probe.tools, descriptions);
    } catch (error) {
      if (error.code === 'TOOL_REGISTRY_UNAVAILABLE') return [];
      throw error;
    } finally {
      probes.delete(context);
    }
  }

  // Settings also need SDK discovery before the first override is saved.
  const unsubscribe = ctx.on('system-prompt/assemble', filter);
  const stopLoads = ctx.on('tools/result', loaded);
  try { update(initialRules); }
  catch (error) {
    stopLoads();
    unsubscribe();
    stopTracking();
    throw error;
  }
  return { update, snapshot };
}
