import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
import {PACKAGE} from '../src/contract.js';

test('DSH bundle metadata, translations and native plugin icon', async () => {
  const pkg=JSON.parse(await readFile('package.json','utf8'));
  assert.equal(pkg.name,PACKAGE);
  assert.equal(pkg.dsh.bundle.patch,'./cordis.patch.yml');
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-primitives'));
  assert.deepEqual(JSON.parse(await readFile(pkg.dsh.bundle.patch,'utf8')),[{insert:[{id:PACKAGE+':policy',name:PACKAGE}]}]);
  for (const [locale,title] of [['en','MCP Policy'],['zh','MCP 指令管理']]) {
    const {meta}=JSON.parse(await readFile(`locale/${locale}.json`,'utf8'));
    assert.equal(meta.title,title);
    assert.ok(meta.description);
  }
  const svg=await readFile(pkg.exports['./icon'],'utf8');
  assert.match(svg,/viewBox="0 0 36 36"/);
  assert.match(svg,/#54ECE7/);
  assert.match(svg,/#658EFF/);
  assert.doesNotMatch(svg,/<script|<image|onload|href=/i);
});

test('client loads through the host module loader, not a second React', async () => {
  let spec;
  const code=await readFile('dist/client.js','utf8');
  runInNewContext(code,{window:{__ModuleLoader__:{load(v){spec=v;}}}});
  assert.equal(spec.id,PACKAGE);
  assert.equal(typeof spec.factory,'function');
  assert.doesNotMatch(code,/node:fs|node:crypto|process.env/);
  const host=await import(PACKAGE);
  assert.equal(typeof host.apply,'function');
  assert.ok(host.inject.includes('systemPrompt'));
});
