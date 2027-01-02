import { hash } from 'node:crypto';

const heading = server => `### MCP server: ${server}\n\n`;
const UNSAFE_NAME_CHAR = /[^A-Za-z0-9_-]/;
const UNSAFE_NAME_CHARS = /[^A-Za-z0-9_-]/g;
const OPAQUE_SUFFIX = /_[0-9a-f]{12}$/;
const MCP_SECTION = /^mcp:([A-Za-z0-9_-]{1,32})(:tools)?$/;
const MCP_TOOLS_SECTION = /^mcp:([A-Za-z0-9_-]{1,32}):tools$/;
const SDK_MCP_MARKER = '\n```\n\nAvailable `run_code` tool `mcp__';

// Mirror dsh-mcp-client's publicToolName without loading another DSH copy.
function publicName(server, name) {
  const joined = `mcp__${server}__${name}`;
  if (joined.length <= 64 && !UNSAFE_NAME_CHAR.test(joined)) return joined;
  const normalized = joined.replace(UNSAFE_NAME_CHARS, '_');
  const digest = hash('sha256', `${server}\0${name}`);
  return `${normalized.slice(0, 51)}_${digest.slice(0, 12)}`;
}

function compile(rules) {
  const descriptions = new Map();
  const instructions = new Map();
  const catalogs = new Map();
  for (const { server, instructions: text, tools } of rules) {
    if (text !== undefined) instructions.set(`mcp:${server}`, text && heading(server) + text);
    if (!tools?.length) continue;
    const prefix = `mcp__${server}__`;
    const byName = new Map();
    let hasOpaque = false;
    for (const { name, description } of tools) {
      const summary = description ? description.trim().split('\n', 1)[0].replace(/\s+/g, ' ').trim() : '';
      const id = publicName(server, name);
      if (descriptions.has(id)) throw new Error('conflict');
      descriptions.set(id, { server, name, description, prose: sdkProse(description) });
      const suffix = id.slice(prefix.length);
      byName.set(name, summary);
      if (suffix !== name) byName.set(suffix, summary);
      else if (OPAQUE_SUFFIX.test(suffix)) hasOpaque = true;
    }
    catalogs.set(`mcp:${server}:tools`, { server, prefix, byName, hasOpaque });
  }
  return { descriptions, instructions, catalogs };
}

// renderToolsSdk emits one line of prose between a heading and a fenced
// signature. Match both copies of the ID, never text inside a schema or a
// description. MCP IDs with hyphens use quoted property access.
const sdkBlock = /(\n```\n\nAvailable `run_code` tool `(mcp__[A-Za-z0-9_-]{1,59})`:\n)(?:\n([^\n]+)\n)?(?=```ts\ntools(?:\.\2|\["\2"\]): \(args: )/g;

const declaresPtc = entries => entries.some(entry => entry.name === 'run_code');

function sdkProse(text) {
  return text ? text.replace(/\s+/g, ' ').trim().replace(/^(?:#|```)/, '\\$&') : '';
}

// The DSH on-demand catalog lists raw MCP names, one summary per line.
function catalogItem(line) {
  if (!line.startsWith('- ')) return;
  const separator = line.indexOf(': ', 2);
  return separator < 0
    ? { name: line.slice(2), description: '', summary: true }
    : { name: line.slice(2, separator), description: line.slice(separator + 2), summary: true };
}

function rewriteCatalog(text, { server, prefix, byName, hasOpaque }) {
  const lines = text.split('\n');
  let changed = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.startsWith('- ')) continue;
    const separator = line.indexOf(': ', 2);
    const name = separator < 0 ? line.slice(2) : line.slice(2, separator);
    let summary = byName.get(name);
    if (summary === undefined && hasOpaque && (prefix.length + name.length > 64 || UNSAFE_NAME_CHAR.test(name))) {
      summary = byName.get(publicName(server, name).slice(prefix.length));
    }
    if (summary === undefined) continue;
    const next = summary ? `- ${name}: ${summary}` : `- ${name}`;
    if (next !== line) {
      lines[i] = next;
      changed = true;
    }
  }
  return changed ? lines.join('\n') : text;
}

// Read only the namespace and loading mode, once per synchronous batch.
// A saved rule, a name prefix or a stale registration alone is not an owner.
function serverModes(ctx) {
  const modes = new Map();
  for (const runtime of ctx.registry.values()) {
    if (runtime.name !== 'mcp-client') continue;
    for (const fiber of runtime.fibers) {
      if (!fiber.isLive || fiber.isDisposed) continue;
      const config = fiber.effectiveConfig;
      const serverName = config?.serverName;
      if (!serverName) continue;
      modes.set(serverName, modes.has(serverName) ? 'ambiguous' : (config.toolLoading ?? 'eager'));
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
    if (!active.size) return;
    let found;
    for (let pos = split; pos >= 0; pos = id.indexOf('__', pos + 1)) {
      const server = id.slice(5, pos);
      if (leaving?.has(server)) return;
      const current = active.get(server);
      if (current === undefined) continue;
      if (found || current !== mode) return;
      found = server;
    }
    return found;
  };
}

function originals(sections, tools, descriptions) {
  const servers = new Map();
  for (const { name, text, retire } of sections) {
    if (retire || !name.startsWith('mcp:')) continue;
    const match = MCP_SECTION.exec(name);
    if (!match) continue;
    const [, server, catalog] = match;
    let row = servers.get(server);
    if (!row) servers.set(server, row = { server, instructions: null, tools: [] });
    if (catalog) {
      for (const line of text.split('\n')) {
        const item = catalogItem(line);
        if (item) row.tools.push(item);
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
    const name = rule?.server === server ? rule.name : tool.name.slice(7 + server.length);
    row.tools.push({ name, description: tool.description });
  }
  return [...servers.values()];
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
    const section = definition?.guidance?.section;
    if (!agent || result.isError || !section?.startsWith('mcp:')) return;
    const match = MCP_TOOLS_SECTION.exec(section);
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
    const bindings = agent && loads.get(agent);
    let verifiedLoaders;
    return tool => {
      // Reject ordinary tools even when their ID uses an MCP prefix. The
      // MCP adapter projects native content from its canonical result.
      if (typeof tool.projectContent !== 'function' || tool.output.schema.properties?.content?.type !== 'array') return;
      const loader = bindings?.get(tool);
      const server = resolve(tool.name, loader ? 'on-demand' : 'eager');
      if (!server || !agent) return server;
      // An eager registration must be the same object in the unscoped
      // root. A loaded binding must still have its original global loader.
      if (loader) {
        if (loader.guidance.section !== `mcp:${server}:tools`) return;
        const ok = verifiedLoaders?.get(loader);
        if (ok !== undefined) return ok ? server : undefined;
      }
      let ok = false;
      try { ok = isGlobal(loader ?? tool); }
      catch (error) {
        if (error.code !== 'TOOL_REGISTRY_UNAVAILABLE' && error.code !== 'INVALID_TOOL_COMPOSITION') throw error;
      }
      if (loader) (verifiedLoaders ??= new Map()).set(loader, ok);
      return ok ? server : undefined;
    };
  }

  function candidateRule(tool) {
    if (!tool || tool.guidance?.section?.startsWith('mcp:')) return;
    const rule = active.descriptions.get(tool.name);
    if (rule && rule.description !== tool.description) return rule;
  }

  // ToolStep checks object identity between declaration and dispatch. Keep
  // the same view until the registration or its effective description changes.
  function project(tool, rule, resolve) {
    if (resolve(tool) !== rule.server) return tool;
    const { description } = rule;
    let view = cache.get(tool);
    if (view?.description !== description) {
      view = { ...tool, description, origin: tool };
      cache.set(tool, view);
    }
    return view;
  }

  // setHosts includes one live, scope-aware root. Never consult ctx.tools from
  // a lookup: that would recurse and could bypass the caller's restrictions.
  function hostView() {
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
        const tool = root?.get(name, scope);
        const rule = candidateRule(tool);
        if (!rule) return tool;
        return project(tool, rule, createResolver(scope, entry => root.get(entry.name) === entry));
      },
      getAll(scope) {
        const tools = root?.getAll(scope);
        if (!tools?.length) return [];
        // Consult unscoped entries only for identity, never for visibility.
        let resolve, global, projected;
        for (let i = 0; i < tools.length; i++) {
          const tool = tools[i];
          const rule = candidateRule(tool);
          if (!rule) continue;
          resolve ??= createResolver(scope, entry => {
            if (!global) {
              global = new Map();
              for (const item of root.getAll()) {
                // DSH getAll() may list conflicting definitions; get() rejects them.
                const prev = global.get(item.name);
                if (prev === undefined) global.set(item.name, item);
                else if (prev !== item && prev !== null) global.set(item.name, null);
              }
            }
            return global.get(entry.name) === entry;
          });
          const next = project(tool, rule, resolve);
          if (next !== tool) {
            projected ??= tools.slice();
            projected[i] = next;
          }
        }
        return projected ?? tools;
      },
    };
  }

  // PTC exposes only run_code to setHosts. Resolve the bindings and their
  // owners synchronously, before another server can take over an ID.
  function filterSdk(text, agent, probe) {
    if (!text.includes(SDK_MCP_MARKER)) return text;
    const registry = ctx.tools;
    let resolve;
    const matchTool = (id, prose) => {
      const tool = registry.getRegistration(id, agent);
      if (!tool || tool.guidance?.section?.startsWith('mcp:') || sdkProse(tool.description) !== prose) return;
      resolve ??= createResolver(agent, entry => registry.getRegistration(entry.name) === entry);
      const server = resolve(tool);
      return server ? { tool, server } : undefined;
    };
    if (probe) {
      for (const [, , id, prose = ''] of text.matchAll(sdkBlock)) {
        const hit = matchTool(id, prose);
        if (hit) probe.tools.push(hit);
      }
      return text;
    }
    return text.replace(sdkBlock, (block, header, id, prose = '') => {
      const rule = active.descriptions.get(id);
      if (!rule || rule.prose === prose) return block;
      const hit = matchTool(id, prose);
      if (!hit || hit.server !== rule.server) return block;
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
    let sections;
    for (let i = 0; i < out.sections.length; i++) {
      const section = out.sections[i];
      if (section.retire) continue;
      const catalog = catalogs.get(section.name);
      const text = catalog ? rewriteCatalog(section.text, catalog) : instructions.get(section.name);
      if (text === undefined || (text === section.text && section.interpolate === false)) continue;
      sections ??= out.sections.slice();
      sections[i] = { ...section, text, interpolate: false };
    }
    return sections ? { ...out, sections } : out;
  }

  function update(rules) {
    const next = compile(rules);

    // setHosts probes the view and emits tools/change synchronously.
    // Publish both halves before the notification.
    const previous = active;
    active = next;
    try {
      if (next.descriptions.size && !unsetHosts) unsetHosts = ctx.tools.setHosts(hostView());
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
    let declarations;
    try { declarations = ctx.tools.getAll(); }
    catch (error) {
      if (error.code === 'TOOL_REGISTRY_UNAVAILABLE') return [];
      throw error;
    }
    // Resolve ownership before yielding: a server can reconnect while
    // the prompt providers run. Never pair an old tool with a new owner.
    const probe = { tools: [] };
    const resolve = createResolver();
    for (const entry of declarations) {
      if (!entry.name.startsWith('mcp__') || entry.guidance?.section?.startsWith('mcp:')) continue;
      const tool = cache.get(entry.origin) === entry ? entry.origin : entry;
      const server = resolve(tool);
      if (server) probe.tools.push({ tool, server });
    }
    const context = {};
    // A PTC root only renders its SDK for a step declaring its entry.
    // Ask for the unscoped SDK, then read full originals by ID, not the
    // one-line prose or an agent's private on-demand registrations.
    if (declaresPtc(declarations)) {
      context.toolStep = { agent: undefined, declarations, declares: tool => declarations.includes(tool) };
    }
    probes.set(context, probe);
    try {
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
