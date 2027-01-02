import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Context} from '@deepseek-ai/cordis';
import {TypertRegistry} from '@deepseek-ai/dsh-typert-registry';
import {TypertGatewayService} from '@deepseek-ai/dsh-api-gateway';
import {SERVICE} from '../src/contract.js';
import {mountService} from '../src/service.js';

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(),'dsh-mcp-rpc-'));
  const host = new Context();
  t.after(async()=>{await host.fiber.dispose();rmSync(dir,{recursive:true,force:true});});
  new TypertRegistry(host);
  new TypertGatewayService(host, {});
  host.provide('remoteAccess',{decide:()=>({kind:'allow'})});
  host.provide('profileContext',{dir});
  host.provide('mcpManager',{list:()=>[
    {name:'docs',configured:true,status:{state:'connected'}},
    {name:'other',configured:true,status:{state:'failed',lastError:'private'},authorization:{secret:'private'}},
    {name:'removed',configured:false},
  ]});
  const state={calls:0};
  mountService(host,(_ctx, initial)=>{
    state.rules=initial;
    return {
      snapshot:async()=>{
        state.calls++;
        if (state.onSnapshot) await state.onSnapshot();
        return [{server:'docs',instructions:'SOURCE',tools:[{name:'get',description:'RAW'}]}];
      },
      update(rules){ if(state.conflict) throw new Error('conflict'); state.rules=rules; },
    };
  });
  function invoke(method,input,kind='owner',signal=new AbortController().signal) {
    return host.typertGateway.invoke({namespace:SERVICE,method,args:input?{input}:{},signal,peer:{principal:{kind},signal}});
  }
  return {state,invoke,file:join(dir,'mcp-policy.json')};
}
const rules=[{server:'docs',instructions:''}];
test('only owners see original text, and only explicit overrides reach disk',async t=>{
  const {state,invoke,file}=setup(t);
  assert.deepEqual(await invoke('read',null,'guest'),{error:'denied'});
  assert.equal(state.calls,0);
  const view=await invoke('read');
  assert.deepEqual(view.servers,[{server:'docs',instructions:'SOURCE',tools:[{name:'get',description:'RAW'}]},{server:'other',instructions:null,tools:[]}]);
  assert.equal(existsSync(file),false);
  const update={rules,revision:view.revision};
  assert.deepEqual(await invoke('save',update,'guest'),{error:'denied'});
  assert.equal(existsSync(file),false);
  const saved=await invoke('save',update);
  assert.deepEqual(saved.rules,rules);
  assert.deepEqual(state.rules,rules);
  assert.equal(saved.revision,(await invoke('read')).revision);
  assert.doesNotMatch(readFileSync(file,'utf8'),/SOURCE|private|RAW/);
  assert.deepEqual(await invoke('save',update),{error:'stale'});
});

test('racing updates never silently win, registry conflicts do not persist',async t=>{
  const {state,invoke,file}=setup(t);
  const {revision}=await invoke('read');
  state.conflict=true;
  assert.deepEqual(await invoke('save',{rules,revision}),{error:'conflict'});
  assert.equal(existsSync(file),false);
  state.conflict=false;
  const outcomes=await Promise.all([rules,[{server:'other', instructions:'new'}]].map(r=>invoke('save',{rules:r,revision})));
  assert.equal(outcomes.filter(o=>o.error==='stale').length,1);
  assert.deepEqual(JSON.parse(readFileSync(file,'utf8')).rules,state.rules);
});


test('refresh adopts the latest profile revision, without clobbering an external edit',async t=>{
  const {state,invoke,file}=setup(t);
  const {revision}=await invoke('read');
  writeFileSync(file,JSON.stringify({version:1,rules}));
  assert.deepEqual(await invoke('save',{rules:[],revision}),{error:'stale'});
  const refreshed=await invoke('read');
  assert.notEqual(refreshed.revision,revision);
  assert.deepEqual(refreshed.rules,rules);
  assert.deepEqual(state.rules,rules);
  writeFileSync(file,'NOT-PUBLIC');
  assert.deepEqual(await invoke('read'),{error:'invalid'});
  assert.deepEqual(state.rules,rules);
});

test('refresh reconciles external edits only after successful assembly and cancellation checks',async t=>{
  const {state,invoke,file}=setup(t);
  const baseline=await invoke('read');
  assert.deepEqual(state.rules,[]);

  // (a1) A failing snapshot must not activate an external edit.
  writeFileSync(file,JSON.stringify({version:1,rules}));
  state.onSnapshot=async()=>{throw new Error('snapshot boom');};
  assert.deepEqual(await invoke('read'),{error:'failed'});
  assert.deepEqual(state.rules,[]);

  // (a2) An aborted refresh must not activate an external edit.
  const controller=new AbortController();
  state.onSnapshot=async()=>{controller.abort();};
  assert.deepEqual(await invoke('read',null,'owner',controller.signal),{error:'failed'});
  assert.deepEqual(state.rules,[]);

  // (b) An external edit written during assembly must be observed by that refresh.
  const midEdit=[{server:'docs',instructions:'written during assembly'}];
  state.onSnapshot=async()=>{writeFileSync(file,JSON.stringify({version:1,rules:midEdit}));};
  const refreshed=await invoke('read');
  assert.notEqual(refreshed.revision,baseline.revision);
  assert.deepEqual(refreshed.rules,midEdit);
  assert.deepEqual(state.rules,midEdit);
});
