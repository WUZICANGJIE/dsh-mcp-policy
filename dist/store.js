import {hash, randomUUID} from 'node:crypto';
import {lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {normalizeRules, parseSave} from './contract.js';

const EMPTY_REVISION = hash('sha256', '[]');

function state(rules, json = JSON.stringify(rules)) {
  return {revision: hash('sha256', json), rules};
}

// Only owner edits touch disk. A model step never reads a file or waits for an RPC.
export function openStore(dir) {
  const file = join(dir, 'mcp-policy.json');
  function current() {
    const info = lstatSync(file, {throwIfNoEntry:false});
    if (!info) return {revision: EMPTY_REVISION, rules: []};
    if (!info.isFile() || info.size > 2 * 1024 * 1024) throw new Error('invalid');
    const raw = readFileSync(file, 'utf8');
    try {
      const data = JSON.parse(raw);
      if (data.version === 1) return state(normalizeRules(data.rules));
    } catch { /* do not forward file contents in parse errors */ }
    throw new Error('invalid');
  }
  function commit(input, apply) {
    const {revision, rules} = parseSave(input);
    const previous = current();
    if (previous.revision !== revision) throw new Error('stale');
    const json = JSON.stringify(rules);
    const next = state(rules, json);
    const temp = `${file}.${randomUUID()}.tmp`;
    writeFileSync(temp, `{"version":1,"rules":${json}}\n`, {flag:'wx', mode:0o600});
    // Single synchronous section: a failed host update must not publish a new file.
    try {
      apply(rules);
      try { renameSync(temp, file); }
      catch (error) { apply(previous.rules); throw error; }
    } catch (error) {
      try { unlinkSync(temp); } catch { /* preserve original error */ }
      throw error;
    }
    return next;
  }
  return {current, commit};
}
