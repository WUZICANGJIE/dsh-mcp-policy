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
      descriptions.set(id, { server, name, description, summary });
    }
  }
  return { descriptions, instructions, catalogs };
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

// A public ID can encode several (server, tool) pairs, even with
// overlapping separators (e.g. a___b). Never use a saved rule as evidence
// of ownership. Consult Cordis only for ambiguous IDs and read names only.
function serverNames(ctx) {
  const names = new Set();
  for (const runtime of ctx.registry.values()) {
    if (runtime.name !== 'mcp-client') continue;
    for (const fiber of runtime.fibers) {
      const server = fiber.effectiveConfig?.serverName;
      if (server) names.add(server);
    }
  }
  return names;
}

// Each synchronous batch sees the same owners. Never reuse them across calls.
function namespaceResolver(ctx, retiring) {
  let active, leaving;
  return id => {
    const split = id.indexOf('__', 6);
    if (split < 0) return;
    if (id.indexOf('__', split + 1) < 0) return id.slice(5, split);
    if (!active) {
      active = serverNames(ctx);
      leaving = retiring.size ? new Set(retiring.values()) : undefined;
    }
    let found;
    for (let pos = split; pos >= 0; pos = id.indexOf('__', pos + 1)) {
      const server = id.slice(5, pos);
      if (leaving?.has(server)) return;
      if (!active.has(server)) continue;
      if (found) return;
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
    get(name, scope) { return project(root?.get(name, scope)); },
    getAll(scope) {
      const tools = root?.getAll(scope);
      if (!tools?.length) return [];
      const resolve = createResolver();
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
  let active, unsubscribe, unsetHosts;
  const cache = new WeakMap();
  const probes = new WeakMap();

  // Cordis removes a fiber from the registry before withdrawing its tools.
  // Reserve its prefix until teardown settles, even with no rules: a settings
  // snapshot or a newly saved override can arrive during that same window.
  const retiring = new Map();
  const stopTracking = ctx.on('internal/plugin', async fiber => {
    if (fiber.uid !== null || fiber.runtime?.name !== 'mcp-client') return;
    const server = fiber.effectiveConfig?.serverName;
    if (!server) return;
    retiring.set(fiber, server);
    // The disposal notification precedes the start of the unload promise.
    await Promise.resolve();
    try { await fiber.await(); }
    catch { /* A failed activation can still finish disposing. */ }
    finally { retiring.delete(fiber); }
  });

  const createResolver = () => namespaceResolver(ctx, retiring);

  // ToolStep checks object identity between declaration and dispatch. Keep
  // the same view until the registration or its effective description changes.
  function project(tool, resolve) {
    if (!tool || tool.guidance?.section?.startsWith('mcp:')) return tool;
    const rule = active.descriptions.get(tool.name);
    if (!rule || rule.description === tool.description) return tool;
    if ((resolve ?? createResolver())(tool.name) !== rule.server) return tool;
    const { description } = rule;
    let view = cache.get(tool);
    if (view?.description !== description) {
      view = { ...tool, description, origin: tool };
      cache.set(tool, view);
    }
    return view;
  }

  async function filter(assembly, context, next) {
    const { instructions, catalogs, descriptions } = active;
    const out = await next();
    const probe = probes.get(context);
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

    // setHosts probes the view and emits tools/change synchronously. Install
    // both halves before the notification, undoing a new listener on conflict.
    const previous = active;
    active = next;
    let listen;
    try {
      if (rules.length && !unsubscribe) listen = ctx.on('system-prompt/assemble', filter);
      if (next.descriptions.size && !unsetHosts) unsetHosts = ctx.tools.setHosts(hostView(project, createResolver));
    } catch (error) {
      active = previous;
      listen?.();
      if (error.message === 'Only one tool host registry may be set in each scope') throw new Error('conflict');
      throw error;
    }
    unsubscribe ??= listen;
    if (!next.descriptions.size) {
      unsetHosts?.();
      unsetHosts = undefined;
    }
    if (!rules.length) {
      unsubscribe?.();
      unsubscribe = undefined;
    }
  }

  // Never cache an agent's prompt for the settings page. Only capture
  // originals for this unscoped, sessionless assembly, before our edits.
  async function snapshot() {
    const { descriptions } = active;
    const context = {};
    const probe = {};
    probes.set(context, probe);
    try {
      // Resolve ownership before yielding: a server can reconnect while
      // the prompt providers run. Never pair an old tool with a new owner.
      const resolve = createResolver();
      const tools = [];
      for (const entry of ctx.tools.getAll()) {
        if (!entry.name.startsWith('mcp__') || entry.guidance?.section?.startsWith('mcp:')) continue;
        const tool = cache.get(entry.origin) === entry ? entry.origin : entry;
        const server = resolve(tool.name);
        if (server) tools.push({ tool, server });
      }
      const assembly = await ctx.systemPrompt.assemble(context);
      return originals(probe.sections ?? assembly.sections, tools, descriptions);
    } catch (error) {
      if (error.code === 'TOOL_REGISTRY_UNAVAILABLE') return [];
      throw error;
    } finally {
      probes.delete(context);
    }
  }

  try { update(initialRules); }
  catch (error) {
    stopTracking();
    throw error;
  }
  return { update, snapshot };
}
