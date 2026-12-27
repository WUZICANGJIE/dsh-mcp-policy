import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openStore} from '../src/store.js';
const rules = [{server:'demo', instructions:'', tools:[{name:'echo',description:'Echo text'}]}];
function profile(t) {
  const dir = mkdtempSync(join(tmpdir(),'dsh-mcp-policy-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}

test('private atomic profile storage; stale editors cannot overwrite a newer change', t => {
  const dir = profile(t), store = openStore(dir);
  const baseline = store.current();
  assert.deepEqual(baseline.rules,[]);
  assert.deepEqual(readdirSync(dir),[]);
  let applied;
  const saved = store.commit({...baseline,rules}, value => { applied = value; });
  assert.deepEqual(applied,rules);
  assert.notEqual(saved.revision,baseline.revision);
  assert.deepEqual(openStore(dir).current(), saved);
  const path = join(dir,'mcp-policy.json');
  assert.equal(statSync(path).mode & 0o077,0);
  assert.deepEqual(JSON.parse(readFileSync(path,'utf8')).rules,rules);
  assert.throws(()=>store.commit(baseline,()=>{applied=[];}),/stale/);
  assert.deepEqual(applied,rules);
  assert.deepEqual(store.commit({...saved,rules:[]},()=>{}).rules,[]);
});

test('a rejected registry change leaves the previous policy intact; external edits win', t => {
  const dir = profile(t), store = openStore(dir);
  const baseline = store.current();
  assert.throws(()=>store.commit({...baseline,rules},()=>{throw new Error('conflict');}),/conflict/);
  assert.deepEqual(readdirSync(dir),[]);
  writeFileSync(join(dir,'mcp-policy.json'),JSON.stringify({version:1,rules}));
  assert.throws(()=>store.commit(baseline,()=>{}),/stale/);
  assert.deepEqual(store.current().rules,rules);
});

test('rejects invalid files without exposing their content or following symlinks', t => {
  const dir=profile(t), file=join(dir,'mcp-policy.json');
  writeFileSync(file,'PRIVATE-BROKEN-JSON');
  assert.throws(()=>openStore(dir).current(),/^Error: invalid$/);
  assert.equal(readFileSync(file,'utf8'),'PRIVATE-BROKEN-JSON');
  rmSync(file);
  const other=join(dir,'other');
  writeFileSync(other,JSON.stringify({version:1,rules}));
  symlinkSync(other,file);
  assert.throws(()=>openStore(dir).current(),/invalid/);
});
