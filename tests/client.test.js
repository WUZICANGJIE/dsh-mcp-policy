import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { PACKAGE, SERVICE } from '../src/contract.js';

const source = name => {
  const file = new URL(`../src/${name}`, import.meta.url);
  assert.ok(existsSync(file), `Missing client source: ${name}`);
  return readFileSync(file, 'utf8');
};

// Load the same lexical scope as the lazy client factory, without writing dist.
async function mount(React, remote) {
  const code = source('contract.js') + '\n' + source('client.js');
  const factory = Function(code.replace(/^export /gm, '') + '\nreturn createPlugin;')();
  const labels = {en: JSON.parse(source('english.json')), zh: JSON.parse(source('chinese.json'))};
  assert.deepEqual(Object.keys(labels.zh).sort(), Object.keys(labels.en).sort());
  const P = new Proxy({}, {get: (_, name) => name});
  const plugin = factory(React, source('panel.css'), labels, P);
  const events = [];
  let render, active = 'en', listener;
  const ctx = {
    effect: setup => setup(),
    locale: {
      register(id, messages) { assert.equal(messages, labels); events.push('locale'); },
      getSnapshot: () => ({active}),
      subscribe(fn) { listener = fn; return () => { listener = null; }; },
    },
    remote: {
      [SERVICE]: remote,
      async $mount(spec) {
        assert.equal(spec.package, PACKAGE);
        assert.deepEqual(spec.descriptors.map(d => d.method), ['read', 'save']);
        events.push('mount');
        return () => events.push('unmount');
      },
    },
    inject(deps, setup) {
      assert.deepEqual(deps, [`remote.${SERVICE}`]);
      assert.ok(events.includes('mount'));
      setup(ctx);
      return {dispose: () => events.push('dispose')};
    },
    slots: {
      inject(name, setup) { assert.equal(name, 'plugins.bundle.config'); return setup(); },
      register({name, key}, component) {
        assert.equal(name, 'plugins.bundle.config');
        assert.equal(key, PACKAGE);
        assert.equal(typeof render, 'undefined');
        render = component;
      },
    },
  };
  const dispose = await plugin.apply(ctx);
  return {render, labels, events, dispose, switchTo(lang) { active = lang; listener(); }};
}

test('mounts only the package detail page after its remote and disposes in reverse', async () => {
  const app = await mount({});
  assert.equal(app.render({view: 'card'}), null);
  assert.ok(app.events.includes('locale'));
  await app.dispose();
  assert.deepEqual(app.events.slice(-2), ['dispose', 'unmount']);
});

const empty = {revision: 'a'.repeat(64), rules: [], servers: []};
const ok = value => ({ok: true, value});

// Exercise the page through DSH primitive props. Host React and browser layout
// are not dependencies of the package; flush one render per user action here.
async function page(remote) {
  const hooks = [], cleanup = [];
  let cursor, tree, mounted = false;
  const React = {
    createElement(type, props, ...children) {
      if (typeof type === 'function') return type({...props, children});
      return {...props, type, children: children.flat(Infinity).filter(x => x != null && x !== false)};
    },
    useState(initial) {
      const i = cursor++;
      if (!(i in hooks)) hooks[i] = typeof initial === 'function' ? initial() : initial;
      return [hooks[i], next => { hooks[i] = typeof next === 'function' ? next(hooks[i]) : next; }];
    },
    useRef(value) { return React.useState({current: value})[0]; },
    useMemo(fn, deps) {
      const i = cursor++;
      if (!hooks[i] || deps.some((v, k) => v !== hooks[i].deps[k])) hooks[i] = {deps, value: fn()};
      return hooks[i].value;
    },
    useId: () => 'test-id',
    useSyncExternalStore(subscribe, snapshot) {
      if (!mounted) cleanup.push(subscribe(render));
      return snapshot();
    },
    useEffect(fn) { if (!mounted) cleanup.push(fn()); },
    useLayoutEffect() {}, // Line wrapping is exercised in DSH Web, not this DOM-free fixture.
  };
  const app = await mount(React, remote);
  function render() {
    cursor = 0;
    tree = app.render({view: 'page'});
    mounted = true;
  }
  function nodes(node = tree) {
    if (node.type === 'style') return [];
    return [node, ...(node.children || []).flatMap(nodes)];
  }
  function find(type, label) {
    const item = nodes().find(n => n.type === type && (!label || n['aria-label'] === label ||
      n.label === label || nodes(n).includes(label)));
    assert.ok(item, `Missing ${type} ${label || ''}`);
    return item;
  }
  async function flush() { await new Promise(resolve => setImmediate(resolve)); render(); }
  async function click(label, type = 'Button') {
    const button = find(type, label);
    assert.ok(!button.disabled, `Disabled ${label}`);
    button.onClick();
    await flush();
  }
  render();
  await flush();
  return {...app, click, render, flush, find, nodes, text: () => nodes().filter(n => typeof n === 'string').join(' '),
    close() { cleanup.forEach(fn => fn?.()); }};
}

test('Refresh keeps balanced hover padding without moving the trailing label edge', async () => {
  const ui = await page({read: () => ok(empty)});
  const button = ui.find('Button', 'Refresh');
  assert.equal(button.className, 'mp-refresh');
  const rule = source('panel.css').match(/\.mp-refresh\s*\{([^}]+)\}/)?.[1] ?? '';
  const inset = rule.match(/padding-inline:\s*(\d+)px;/)?.[1];
  assert.ok(Number(inset) >= 8, 'keep at least the original leading inset on both sides');
  assert.ok(rule.includes(`margin-inline-end: -${inset}px;`));
  ui.close();
});

test('empty page reads once, follows DSH language and cancels pending refresh on unmount', async () => {
  const reads = [];
  const ui = await page({read(signal) {
    reads.push(signal);
    return reads.length === 1 ? ok(empty) : new Promise(() => {});
  }});
  assert.equal(reads.length, 1);
  assert.match(ui.text(), /No MCP servers/);
  ui.switchTo('zh-CN');
  assert.match(ui.text(), /暂无 MCP 服务器/);
  assert.equal(reads.length, 1);
  await ui.click('刷新');
  assert.equal(reads.length, 2);
  assert.ok(ui.find('Button', '刷新').disabled);
  ui.close();
  assert.ok(reads[1].aborted);
});

test('safe read errors are not empty lists and can be retried', async () => {
  const responses = [{ok: false, error: 'private'}, ok({error: 'denied'}), null, ok(empty)];
  const ui = await page({read() {
    const result = responses.shift();
    if (!result) throw new Error('private');
    return result;
  }});
  assert.match(ui.text(), /Could not load/);
  assert.doesNotMatch(ui.text(), /private|No MCP servers/);
  await ui.click('Refresh');
  assert.match(ui.text(), /permission/);
  await ui.click('Refresh');
  assert.match(ui.text(), /Could not load/);
  assert.doesNotMatch(ui.text(), /private/);
  await ui.click('Refresh');
  assert.match(ui.text(), /No MCP servers/);
});

const catalog = {
  ...empty,
  servers: [
    {server: 'files', instructions: '<img src=x>\nread', tools: [
      {name: 'read.file', description: '<b>Read</b>', summary: true},
      {name: 'write', description: 'Write'},
    ]},
    {server: 'mail', instructions: null, tools: []},
  ],
  rules: [
    {server: 'files', tools: [{name: 'gone', description: ''}]},
    {server: 'offline', instructions: 'Still saved', tools: [{name: 'old', description: 'Old'}]},
  ],
};

test('initial read shows loading; refresh keeps the list and footer steady', async () => {
  const initial = Promise.withResolvers();
  const refresh = Promise.withResolvers();
  let reads = 0;
  const ui = await page({read: () => ++reads === 1 ? initial.promise : refresh.promise});
  assert.match(ui.text(), /Loading…/);
  ui.switchTo('zh-CN');
  assert.match(ui.text(), /正在加载…/);
  initial.resolve(ok(catalog));
  await ui.flush();
  await ui.click('files');
  const before = ui.text();
  await ui.click('刷新');
  assert.ok(ui.find('Button', '刷新').disabled);
  ui.find('Button', '刷新').onClick();
  assert.equal(reads, 2);
  assert.equal(ui.text(), before);
  ui.switchTo('en');
  assert.ok(ui.find('Button', 'files')['aria-expanded']);
  assert.doesNotMatch(ui.text(), /Loading…/);
  search(ui, 'no-such-server');
  assert.match(ui.text(), /No matches/);
  assert.doesNotMatch(ui.text(), /Loading…/);
  refresh.resolve(ok(empty));
  await ui.flush();
  assert.match(ui.text(), /No MCP servers/);
  assert.ok(!ui.find('Button', 'Refresh').disabled);
  ui.close();
});

test('merges offline rules into collapsed rows and renders original text literally', async () => {
  const ui = await page({read: () => ok(catalog)});
  assert.match(ui.text(), /offline Offline/);
  assert.doesNotMatch(ui.text(), /read.file|Still saved/);
  await ui.click('files');
  assert.ok(ui.find('Button', 'files')['aria-expanded']);
  assert.match(ui.text(), /gone Offline/);
  await ui.click('Server instructions');
  assert.ok(ui.nodes().includes('<img src=x>\nread'));
  await ui.click('read.file');
  assert.ok(ui.nodes().includes('<b>Read</b>'));
  assert.match(ui.text(), /Summary/);
  assert.ok(!ui.nodes().some(n => n.dangerouslySetInnerHTML));
  await ui.click('offline');
  assert.match(ui.text(), /old/);
  await ui.click('mail');
  await ui.click('Server instructions');
  assert.match(ui.text(), /No instructions/);
});

function search(ui, value) {
  ui.find('Input').onChange({currentTarget: {value}});
  ui.render();
}

test('search narrows raw tool names and intersects the rules filter without fetching', async () => {
  let reads = 0;
  const ui = await page({read: () => { reads++; return ok(catalog); }});
  await ui.click('mail');
  search(ui, '  READ.FiLe ');
  assert.match(ui.text(), /files.*read.file/);
  assert.doesNotMatch(ui.text(), /write|mail|offline/);
  await ui.click('Rules only', 'Pill');
  assert.ok(ui.find('Pill')['aria-pressed']);
  assert.match(ui.text(), /No matches/);
  search(ui, '');
  assert.match(ui.text(), /gone/);
  assert.doesNotMatch(ui.text(), /read.file|mail/);
  await ui.click('Rules only', 'Pill');
  assert.ok(ui.find('Button', 'mail')['aria-expanded']);
  assert.equal(reads, 1);
});

async function openInstructions(remote = {read: () => ok(catalog)}) {
  const ui = await page(remote);
  await ui.click('files');
  await ui.click('Server instructions');
  return ui;
}

function typeText(ui, text) {
  ui.find('InlineEditor').onChange(text);
  ui.render();
}

test('custom edits survive folding, mode and language switches until explicit reset', async () => {
  const ui = await openInstructions();
  assert.ok(ui.find('Pill', 'Original')['aria-pressed']);
  assert.ok(ui.find('Button', 'Reset').disabled);
  await ui.click('Custom', 'Pill');
  assert.equal(ui.find('InlineEditor').value, '<img src=x>\nread');
  typeText(ui, '  multi\nline  ');
  const capture = ui.nodes().find(n => n.onKeyDownCapture);
  let stopped = false;
  capture.onKeyDownCapture({key: 'Enter', stopPropagation() { stopped = true; }});
  assert.ok(stopped);
  await ui.click('Off', 'Pill');
  await ui.click('Custom', 'Pill');
  await ui.click('files');
  assert.match(ui.text(), /Unsaved/);
  assert.ok(ui.find('Button', 'Refresh').disabled);
  ui.switchTo('zh');
  assert.match(ui.text(), /未保存/);
  await ui.click('files');
  await ui.click('服务器指令');
  assert.equal(ui.find('InlineEditor').value, '  multi\nline  ');
  await ui.click('重置');
  assert.ok(ui.find('Pill', '原文')['aria-pressed']);
  assert.ok(ui.find('Button', '重置').disabled);
  assert.ok(!ui.find('Button', '刷新').disabled);
  assert.doesNotMatch(ui.text(), /未保存/);
});

test('Save sends only overrides, keeps raw names and uses the returned revision next time', async () => {
  const writes = [];
  const ui = await openInstructions({
    read: () => ok(catalog),
    save(payload, signal) {
      writes.push({payload, signal});
      return ok({...catalog, rules: payload.rules, revision: 'b'.repeat(64)});
    },
  });
  const save = ui.find('Button', 'Save');
  assert.equal(save.variant, 'outline');
  assert.equal(save.className, ui.find('Button', 'Reset').className);
  assert.ok(save.disabled);
  await ui.click('Off', 'Pill');
  await ui.click('read.file');
  await ui.click('Custom', 'Pill');
  typeText(ui, '  new\ndescription ');
  await ui.click('gone');
  await ui.click('Original', 'Pill');
  assert.equal(writes.length, 0);
  await ui.click('Save');
  assert.equal(writes.length, 1);
  assert.ok(writes[0].signal instanceof AbortSignal);
  assert.deepEqual(writes[0].payload, {revision: catalog.revision, rules: [
    {server: 'files', instructions: '', tools: [{name: 'read.file', description: '  new\ndescription '}]},
    catalog.rules[1],
  ]});
  assert.match(ui.text(), /Saved/);
  assert.ok(ui.find('Button', 'Save').disabled);
  await ui.click('Server instructions');
  await ui.click('Original', 'Pill');
  await ui.click('read.file');
  await ui.click('Off', 'Pill');
  await ui.click('Save');
  assert.deepEqual(writes[1].payload, {revision: 'b'.repeat(64), rules: [
    {server: 'files', tools: [{name: 'read.file', description: ''}]}, catalog.rules[1],
  ]});
  await ui.click('Original', 'Pill');
  await ui.click('Save');
  assert.deepEqual(writes[2].payload.rules, [catalog.rules[1]]);
});

test('invalid custom text cannot silently turn into Off, even in a filtered-out row', async () => {
  let writes = 0;
  const ui = await openInstructions({read: () => ok(catalog), save: () => { writes++; }});
  await ui.click('Custom', 'Pill');
  for (const text of ['', ' \r\n', 'a\0b', '😀'.repeat(16384) + 'a']) {
    typeText(ui, text);
    const save = ui.find('Button', 'Save');
    assert.ok(save.disabled);
    save.onClick();
    assert.equal(writes, 0);
  }
  search(ui, 'mail');
  assert.match(ui.text(), /32,768/);
  await ui.click('Review');
  assert.ok(ui.find('InlineEditor').value.endsWith('a'));
  typeText(ui, '😀'.repeat(16384));
  assert.ok(!ui.find('Button', 'Save').disabled);
  await ui.click('Original', 'Pill');
  assert.ok(ui.find('Button', 'Save').disabled);
  assert.doesNotMatch(ui.text(), /32,768/);
});

test('a stale revision blocks repeat saves but keeps drafts until reset and refresh', async () => {
  let writes = 0;
  const ui = await openInstructions({read: () => ok(catalog), save() {
    writes++;
    return ok({error: 'stale'});
  }});
  await ui.click('Custom', 'Pill');
  typeText(ui, 'keep this');
  await ui.click('Save');
  assert.match(ui.text(), /changed elsewhere/);
  assert.ok(ui.find('Button', 'Save').disabled);
  ui.switchTo('zh');
  assert.match(ui.text(), /已在其他/);
  assert.equal(ui.find('InlineEditor').value, 'keep this');
  await ui.click('重置');
  assert.ok(ui.find('Button', '保存').disabled);
  await ui.click('刷新');
  assert.doesNotMatch(ui.text(), /已在其他/);
  assert.equal(writes, 1);
});

test('reports a registry conflict on load and lets the owner remove the offending rule', async () => {
  const ui = await openInstructions({read: () => ok({...catalog, conflict: true}),
    save: ({rules}) => rules.some(r => r.server === 'files' && r.tools)
      ? ok({error: 'conflict'}) : ok({...catalog, rules})});
  assert.match(ui.text(), /not active/);
  await ui.click('Off', 'Pill');
  await ui.click('Save');
  assert.match(ui.text(), /registry/);
  assert.doesNotMatch(ui.text(), /Saved/);
  assert.ok(ui.find('Pill', 'Off')['aria-pressed']);
  await ui.click('gone');
  await ui.click('Original', 'Pill');
  await ui.click('Save');
  assert.doesNotMatch(ui.text(), /registry|not active/);
  assert.match(ui.text(), /Saved/);
});

test('invalid rules and transport errors are distinct, preserve the editor and do not leak details', async () => {
  const responses = [ok({error: 'invalid'}), {ok: false, error: 'private'}, ok({error: 'failed'})];
  const ui = await openInstructions({read: () => ok(catalog), save: () => responses.shift()});
  await ui.click('Custom', 'Pill');
  typeText(ui, 'keep this draft');
  await ui.click('Save');
  assert.match(ui.text(), /Invalid/);
  for (let i = 0; i < 2; i++) {
    await ui.click('Save');
    assert.match(ui.text(), /Could not save/);
    assert.doesNotMatch(ui.text(), /private|Invalid/);
    assert.equal(ui.find('InlineEditor').value, 'keep this draft');
  }
});

test('shared policy size limit is checked before crossing the gateway', async () => {
  const rules = Array.from({length: 16}, (_, i) => ({server: `s${i}`, instructions: 'a'.repeat(32600)}));
  let writes = 0;
  const ui = await openInstructions({read: () => ok({...catalog, rules}), save: () => { writes++; }});
  await ui.click('Custom', 'Pill');
  typeText(ui, 'b'.repeat(4000));
  await ui.click('Save');
  assert.equal(writes, 0);
  assert.match(ui.text(), /Invalid/);
  typeText(ui, 'short');
  assert.doesNotMatch(ui.text(), /Invalid/);
});

test('a failed refresh does not present an old success as the current outcome', async () => {
  let reads = 0;
  const saving = Promise.withResolvers();
  const ui = await openInstructions({
    read: () => ++reads === 1 ? ok(catalog) : {ok: false},
    save: async ({rules}) => { await saving.promise; return ok({...catalog, rules}); },
  });
  await ui.click('Off', 'Pill');
  await ui.click('Save');
  assert.match(ui.text(), /Saving…/);
  assert.ok(ui.find('Button', 'Refresh').disabled);
  saving.resolve();
  await ui.flush();
  assert.match(ui.text(), /Saved/);
  await ui.click('Refresh');
  assert.ok(ui.find('Button', 'files')['aria-expanded']);
  assert.match(ui.text(), /Could not load/);
  assert.doesNotMatch(ui.text(), /Saved/);
});

test('removing the last offline rule leaves a confirmed empty state', async () => {
  const ui = await page({
    read: () => ok({...empty, rules: [{server: 'offline', instructions: 'old'}]}),
    save: () => ok(empty),
  });
  await ui.click('offline');
  await ui.click('Server instructions');
  await ui.click('Original', 'Pill');
  await ui.click('Save');
  assert.match(ui.text(), /Saved/);
  assert.match(ui.text(), /No MCP servers/);
  assert.doesNotMatch(ui.text(), /offline/);
});

test('an incomplete save reply cannot clear the draft or report success', async () => {
  const ui = await openInstructions({read: () => ok(catalog), save: () => ok({})});
  await ui.click('Custom', 'Pill');
  typeText(ui, 'unsent');
  await ui.click('Save');
  assert.match(ui.text(), /Could not save/);
  assert.match(ui.text(), /Unsaved changes/);
  assert.equal(ui.find('InlineEditor').value, 'unsent');
});

test('pin actions only while the panel contains unsaved edits', async () => {
  const ui = await page({read: () => ok(catalog)});
  const pinned = () => ui.find('footer')['data-dirty'] === true;
  await ui.click('files');
  await ui.click('Server instructions');
  assert.ok(!pinned());
  await ui.click('Off', 'Pill');
  assert.ok(pinned());
  await ui.click('Reset');
  assert.ok(!pinned());
});

test('disabled server instructions stay hidden until requested, without making a draft', async () => {
  const ui = await page({read: () => ok({...catalog, rules: [{server: 'files', instructions: ''}]})});
  await ui.click('files');
  await ui.click('Server instructions');
  assert.ok(!ui.text().includes('<img src=x>'));
  assert.equal(ui.find('Button', 'View original')['aria-expanded'], false);
  await ui.click('View original');
  assert.ok(ui.nodes().includes('<img src=x>\nread'));
  ui.switchTo('zh-CN');
  assert.equal(ui.find('Button', '收起原文')['aria-expanded'], true);
  await ui.click('收起原文');
  assert.ok(!ui.text().includes('<img src=x>'));
  assert.ok(ui.find('Button', '保存').disabled);
  await ui.click('原文', 'Pill');
  assert.ok(ui.nodes().includes('<img src=x>\nread'));
  await ui.click('禁用', 'Pill');
  assert.ok(!ui.text().includes('<img src=x>'));
});

test('the action bar shows the reason a draft cannot be saved even far from the list end', async () => {
  const ui = await openInstructions({read: () => ok(catalog), save: () => ok({error: 'stale'})});
  await ui.click('Custom', 'Pill');
  typeText(ui, '  ');
  const barAlert = () => ui.find('footer').children.some(n => n.role === 'alert');
  assert.ok(barAlert());
  typeText(ui, 'draft');
  assert.ok(!barAlert());
  await ui.click('Save');
  assert.ok(barAlert());
  assert.ok(ui.find('Button', 'Save').disabled);
});
