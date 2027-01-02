import {openStore} from './store.js';
import {PACKAGE, SERVICE, descriptors} from './contract.js';

const isOwner = ctx => ctx.invocation?.peer?.principal?.kind === 'owner';
const KNOWN_ERRORS = new Set(['stale', 'conflict', 'invalid']);

// Project a bounded set of known fields. In particular, never serialize a manager
// record: it may carry a sign-in URL, transport details or a provider error.
async function catalog(ctx, engine) {
  const rows = new Map();
  for (const {server, instructions, tools} of await engine.snapshot()) {
    rows.set(server, {server, instructions, tools:tools.map(({name,description,summary}) =>
      summary ? {name,description,summary:true} : {name,description})});
  }
  for (const entry of ctx.get('mcpManager')?.list() ?? []) {
    if (entry.configured && !rows.has(entry.name)) {
      rows.set(entry.name, {server:entry.name, instructions:null, tools:[]});
    }
  }
  return [...rows.values()].sort((a,b) => a.server.localeCompare(b.server));
}

export function mountService(ctx, install) {
  const store = openStore(ctx.profileContext.dir);
  let saved;
  try { saved = store.current(); }
  catch { ctx.logger.warn('MCP Policy: unreadable settings. No overrides active.'); }
  let engine, conflict = false;
  try { engine = install(ctx, saved?.rules ?? []); }
  catch (error) {
    if (error.message !== 'conflict') throw error;
    conflict = true;
    engine = install(ctx, []);
  }
  const lifetime = new AbortController();
  ctx.effect(() => () => lifetime.abort());
  async function access(caller, signal, input) {
    if (!isOwner(caller)) return {error:'denied'};
    if (lifetime.signal.aborted || signal?.aborted) return {error:'failed'};
    try {
      const servers = await catalog(ctx, engine);
      if (lifetime.signal.aborted || signal?.aborted) return {error:'failed'};
      if (input) {
        saved = store.commit(input, rules => engine.update(rules));
        conflict = false;
      } else {
        const current = store.current();
        if (current.revision !== saved?.revision || conflict) {
          try { engine.update(current.rules); conflict = false; }
          catch (error) {
            if (error.message !== 'conflict') throw error;
            conflict = true;
          }
          saved = current;
        }
      }
      return {...saved, servers, conflict};
    } catch (error) {
      return {error:KNOWN_ERRORS.has(error?.message) ? error.message : 'failed'};
    }
  }
  const service = {
    ctx, [Symbol.for('cordis.tracker')]: {associate:SERVICE, property:'ctx'},
    read(signal) { return access(this.ctx, signal); },
    save(input, signal) { return access(this.ctx, signal, input); },
  };
  service.typertRemote = {service, serviceKey:SERVICE, namespace:SERVICE};
  ctx.provide(SERVICE, service);
  ctx.typert.register({package:PACKAGE, face:'host', schemas:[],
    model:{services:[], events:[], objects:[]}, invocations:descriptors});
}
