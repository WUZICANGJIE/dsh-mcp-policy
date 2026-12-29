import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Context} from '@deepseek-ai/cordis';
import {createUnpublishedSession,MemorySessionDataService} from '@deepseek-ai/dsh-agent-loop-testkit';
import SessionProjection from '@deepseek-ai/dsh-session-projection';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import Tools from '@deepseek-ai/dsh-tools';
import {ToolStep} from '@deepseek-ai/dsh-tools/pipeline';
import * as Native from '@deepseek-ai/dsh-tool-registry-native';
import * as Ptc from '@deepseek-ai/dsh-tool-registry-ptc';
import * as Mcp from '@deepseek-ai/dsh-mcp-client';
import {executeToolFixture} from '@deepseek-ai/dsh-tool-testkit';
import {createScope} from '@deepseek-ai/dsh-scope';
import {TypertRegistry} from '@deepseek-ai/dsh-typert-registry';
import {TypertGatewayService} from '@deepseek-ai/dsh-api-gateway';

// Synthetic, stateless, loopback-only MCP endpoint. No credentials or LLM calls.
async function fixture(t) {
  const calls=[];
  const server=createServer(async(req,res)=>{
    if(req.method!=='POST') return res.writeHead(405).end();
    let body='';
    for await(const chunk of req) body+=chunk;
    const {method,params,id}=JSON.parse(body);
    if(id===undefined) return res.writeHead(202).end();
    let result;
    if(method==='initialize') result={protocolVersion:params.protocolVersion,serverInfo:{name:'docs',version:'1'},
      capabilities:{tools:{}},instructions:'ORIGINAL_INSTRUCTIONS'};
    if(method==='tools/list') result={tools:[{name:'lookup',description:'ORIGINAL_DESCRIPTION',
      inputSchema:{type:'object',properties:{key:{type:'string'}},required:['key']}}]};
    if(method==='tools/call') {
      calls.push(params);
      result={content:[{type:'text',text:'Result: '+params.arguments.key}]};
    }
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify(result ? {jsonrpc:'2.0',id,result} : {jsonrpc:'2.0',id,error:{code:-32601,message:'unsupported'}}));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.close();server.closeAllConnections();});
  return {url:`http://127.0.0.1:${server.address().port}/mcp`,calls};
}

test('owner RPC → Native call and PTC system message → reload → reset, without reconnecting MCP', {timeout:15000},async t=>{
  const demo=await fixture(t), ctx=new Context(), agent={};
  const dir=mkdtempSync(join(tmpdir(),'mcp-policy-http-'));
  let scope;
  t.after(async()=>{await scope?.dispose();await ctx.fiber.dispose();rmSync(dir,{recursive:true,force:true});});
  new TypertRegistry(ctx);
  new TypertGatewayService(ctx,{});
  ctx.provide('remoteAccess',{decide:()=>({kind:'allow'})});
  ctx.provide('profileContext',{dir});
  for (const plugin of [MemorySessionDataService,SessionProjection,SystemPrompt,Tools,Native]) await ctx.plugin(plugin);
  await ctx.plugin({inject:['tools'],apply(c){scope=createScope(c,agent);}});
  await ctx.plugin(Mcp,Mcp.Config({serverName:'docs',transport:'streamable-http',url:demo.url,
    failOnStartupError:true,reconnect:{enabled:false}}));
  const name='mcp__docs__lookup';
  const prompt=()=>ctx.systemPrompt.assemble({scope:agent,toolStep:ToolStep.capture(ctx.tools,agent)});
  ctx.provide('ptcRuntime',{language:'typescript',programFormat:'scoped-repl'});
  const ptcAgent={}, ptc=createScope(ctx,ptcAgent);
  await ptc.ctx.plugin(Ptc);
  const session=await createUnpublishedSession(ctx,{id:'policy-ptc'});
  const systemText=async()=>{
    const assembly=await ctx.systemPrompt.assemble({scope:ptcAgent,session,toolStep:ToolStep.capture(ctx.tools,ptcAgent)});
    return assembly.systemUpdates(false).flatMap(({message})=>message.content.map(block=>block.text)).join('\n');
  };
  const baseline=await prompt();
  const baselineText=await systemText();
  assert.match(baselineText,/ORIGINAL_DESCRIPTION/);
  assert.ok(JSON.stringify(baseline.sections).includes('ORIGINAL_INSTRUCTIONS'));
  const original=baseline.tools.find(t=>t.name===name);
  assert.equal(original.description,'ORIGINAL_DESCRIPTION');
  const host=await import('dsh-mcp-policy');
  const rpc=(method,input)=>{
    const signal=new AbortController().signal;
    return ctx.typertGateway.invoke({namespace:'mcpPolicy',method,args:input?{input}:{},signal,peer:{principal:{kind:'owner'},signal}});
  };
  let fiber=await ctx.plugin(host);
  const before=await rpc('read');
  const doc=before.servers.find(row=>row.server==='docs');
  assert.match(doc.instructions,/ORIGINAL_INSTRUCTIONS/);
  assert.deepEqual(doc.tools,[{name:'lookup',description:'ORIGINAL_DESCRIPTION'}]);
  const rules=[{server:'docs',instructions:'',tools:[{name:'lookup',description:'Find a document.'}]}];
  const saved=await rpc('save',{revision:before.revision,rules});
  assert.deepEqual(saved.rules,rules);
  for (const reload of [false,true]) {
    if (reload) {
      await fiber.dispose();
      assert.deepEqual((await prompt()).tools,baseline.tools);
      fiber=await ctx.plugin(host);
    }
    const view=await prompt();
    assert.ok(!JSON.stringify(view).includes('ORIGINAL_'));
    assert.deepEqual(view.tools.find(t=>t.name===name),{...original,description:'Find a document.'});
    const text=await systemText();
    assert.match(text,/Find a document\./);
    assert.doesNotMatch(text,/ORIGINAL_/);
    const step=ToolStep.capture(ctx.tools,agent);
    const r=await executeToolFixture(ctx,{agent,toolStep:step,signal:new AbortController().signal,
      name,arguments:{key:'sample'},callId:`read${reload}`});
    assert.equal(r.isError,false);
    assert.match(JSON.stringify(r.value),/Result: sample/);
    assert.deepEqual((await rpc('read')).rules,rules);
  }
  assert.equal(demo.calls.length,2);
  for (const call of demo.calls) assert.deepEqual([call.name,call.arguments],['lookup',{key:'sample'}]);
  assert.deepEqual((await rpc('save',{revision:saved.revision,rules:[]})).rules,[]);
  assert.deepEqual((await prompt()).tools,baseline.tools);
  assert.ok(JSON.stringify((await prompt()).sections).includes('ORIGINAL_INSTRUCTIONS'));
  assert.equal(await systemText(),baselineText);
});
