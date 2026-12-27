import test from 'node:test';
import assert from 'node:assert/strict';
import {parseSave, normalizeRules, descriptors} from '../src/contract.js';

const rule = {server:'docs', instructions:'', tools:[{name:'fetch', description:'Read {{id}}.'}]};
test('normalizes no-op rules, keeping empty overrides and literal text', () => {
  assert.deepEqual(normalizeRules([{server:'noop',tools:[]},rule]),[rule]);
  assert.deepEqual(normalizeRules([{server:'docs',tools:[{name:'a.b',description:''}]}]),
    [{server:'docs',tools:[{name:'a.b',description:''}]}]);
  assert.deepEqual(descriptors.map(d => d.method),['read','save']);
  const codec = descriptors[1].parameters[0].codec.create();
  const sample = {revision:'a'.repeat(64), rules:[rule]};
  assert.deepEqual(codec.parse(sample),sample);
});

test('rejects ambiguous targets, malformed, excessive or unrecognized data', () => {
  for (const rules of [null, {}, [null], [rule,rule], [{...rule, server:'*'}], [{...rule, token:'not policy'}],
    [{...rule,tools:null}], [{...rule,tools:[...rule.tools,...rule.tools]}],
    [{server:'docs',tools:[{name:'',description:''}]}], [{server:'docs',tools:[{name:'x'}]}],
    ...[null,1,[],{},'   ','x\0y','x'.repeat(32769)].map(instructions=>[{...rule,instructions}]),
    Array.from({length:40},(_,i)=>({server:`s${i}`,instructions:'文'.repeat(32768)}))]) {
    assert.throws(()=>normalizeRules(rules),/invalid/i);
  }
  for (const input of [null,{revision:1,rules:[]},{rules:[]},{revision:'b'.repeat(64),rules:[],extra:true}]) {
    assert.throws(()=>parseSave(input),/invalid/i);
  }
});
