function createPlugin(React, css, labels, P) {
  const h = React.createElement;
  const namespace = 'dsh-mcp-policy';

  // Keep missing servers and tools editable until their last rule is removed.
  function catalog({servers, rules}) {
    const live = new Map(servers.map(row => [row.server, row]));
    const saved = new Map(rules.map(rule => [rule.server, rule]));
    return Array.from(new Set([...live.keys(), ...saved.keys()]), server => {
      const row = live.get(server);
      const rule = saved.get(server);
      const tools = new Map(row?.tools.map(tool => [tool.name, tool]) ?? []);
      const overrides = new Map(rule?.tools?.map(tool => [tool.name, tool.description]) ?? []);
      const fields = [{name: null, original: row?.instructions, value: rule?.instructions}];
      for (const name of new Set([...tools.keys(), ...overrides.keys()])) {
        const tool = tools.get(name);
        fields.push({name, original: tool?.description, summary: tool?.summary, value: overrides.get(name)});
      }
      return {server, offline: !row, fields};
    });
  }

  function modeOf(value) {
    return value === undefined ? 'original' : value === '' ? 'off' : 'custom';
  }

  function inspectDrafts(drafts) {
    let invalid, dirty = false;
    for (const [field, draft] of drafts) {
      if (!dirty && changed(field, draft)) dirty = true;
      if (!invalid && draft.mode === 'custom') {
        const {text} = draft;
        if (text.length > 32768) invalid = {field, message: 'tooLong'};
        else if (text.includes('\0')) invalid = {field, message: 'nul'};
        else if (!/\S/.test(text)) invalid = {field, message: 'blank'};
      }
      if (dirty && invalid) break;
    }
    return {invalid, dirty};
  }

  function policyRules(rows, drafts) {
    const rules = [];
    for (const {server, fields} of rows) {
      const rule = {server};
      for (const field of fields) {
        const draft = drafts.get(field);
        const mode = draft?.mode ?? modeOf(field.value);
        if (mode === 'original') continue;
        const value = mode === 'off' ? '' : draft?.text ?? field.value;
        if (field.name === null) rule.instructions = value;
        else (rule.tools ??= []).push({name: field.name, description: value});
      }
      if (rule.instructions !== undefined || rule.tools) rules.push(rule);
    }
    return rules;
  }

  function disclosure(title, open, toggle, info) {
    return h(P.Button, {className: 'mp-row', variant: 'ghost', 'aria-expanded': open,
      icon: h(P.IconChevronRightOutlineRegular), onClick: toggle},
      h('span', {className: 'mp-name', dir: 'auto'}, title),
      h('span', {className: 'mp-info'}, info));
  }

  function Original({field, hidden, L}) {
    const [expanded, setExpanded] = React.useState(false);
    const [long, setLong] = React.useState(false);
    const body = React.useRef(null);
    const id = React.useId();
    // Measure wrapped lines, not characters. Only the open editor observes width changes.
    React.useLayoutEffect(() => {
      const node = body.current;
      if (hidden || expanded || !node) return;
      const measure = () => setLong(node.scrollHeight > node.clientHeight + 1);
      measure();
      const observer = new ResizeObserver(measure);
      observer.observe(node);
      return () => observer.disconnect();
    }, [field.original, hidden, expanded]);

    const absent = field.original === undefined ? L.unavailable : field.name === null ? L.noInstructions : L.noDescription;
    const label = hidden ? (expanded ? L.hideOriginal : L.viewOriginal) : (expanded ? L.showLess : L.showMore);
    const toggle = h(P.Button, {className: 'mp-toggle', variant: 'ghost', 'aria-expanded': expanded,
      'aria-controls': id, onClick: () => {
        if (expanded && !hidden) body.current?.scrollIntoView({block: 'start'});
        setExpanded(!expanded);
      }}, label);
    return h('div', {className: 'mp-original'},
      hidden ? toggle : h('span', {className: 'mp-muted'}, field.summary ? L.summary : L.original),
      h('div', {id, ref: body, className: 'mp-text', dir: 'auto', hidden: hidden && !expanded,
        'data-preview': !hidden && !expanded}, (!hidden || expanded) && (field.original || absent)),
      !hidden && long && toggle);
  }

  function changed(field, draft) {
    return draft && (draft.mode !== modeOf(field.value) ||
      (draft.mode === 'custom' && draft.text !== field.value));
  }

  // A growing textarea can put its final line underneath the sticky actions.
  // Wait for InlineEditor to refit; never pull the page back on manual scroll.
  function revealEnd({target}) {
    if (target.selectionEnd !== target.value.length || target.selectionStart !== target.selectionEnd) return;
    requestAnimationFrame(() => {
      if (target !== document.activeElement || target.selectionEnd !== target.value.length) return;
      const actions = target.closest('.dsh-mcp-policy')?.querySelector('.mp-footer[data-dirty="true"]');
      if (actions && target.getBoundingClientRect().bottom > actions.getBoundingClientRect().top) {
        target.scrollIntoView({block: 'end', inline: 'nearest'});
      }
    });
  }

  function Editor({field, draft, update, busy, L}) {
    const mode = draft?.mode ?? modeOf(field.value);
    const text = draft?.text ?? (field.value || field.original || '');
    const label = field.name === null ? L.instruction : `${L.description}: ${field.name}`;
    const group = React.useRef(null);
    const hidden = field.name === null && mode === 'off' && !!field.original;
    return h('fieldset', {className: 'mp-editor', disabled: busy, 'aria-label': label},
      h('div', {className: 'mp-modes', ref: group}, ['original', 'off', 'custom'].map(key =>
        h(P.Pill, {key, active: key === mode, 'aria-pressed': key === mode,
          onClick: () => update({mode: key, text})}, L[key]))),
      mode === 'off' && h('div', {className: 'mp-muted'}, field.name === null ? L.noServerText : L.noToolText),
      mode === 'custom' && h('div', {
        onInput: revealEnd,
        onKeyUp(event) {
          if (['End', 'ArrowDown', 'ArrowRight', 'PageDown'].includes(event.key)) revealEnd(event);
        },
        // InlineEditor consumes Enter to save. Keep the browser's newline and
        // IME behavior instead; only the panel's explicit Save performs an RPC.
        onKeyDownCapture(event) {
          if (event.key === 'Enter') event.stopPropagation();
        },
      }, h(P.InlineEditor, {className: 'mp-input', label, value: text,
        onChange: next => update({mode, text: next}), onSave() {},
        onCancel: () => group.current?.querySelector('[aria-pressed=true]')?.focus()})),
      h(Original, {key: hidden ? 'hidden' : 'preview', field, hidden, L}));
  }

  function Page({remote, subscribe, language}) {
    const active = React.useSyncExternalStore(subscribe, language);
    const lang = /^zh/i.test(active) ? 'zh' : 'en';
    const L = labels[lang];
    const [data, setData] = React.useState(null);
    const [busy, setBusy] = React.useState(true);
    const [error, setError] = React.useState(null);
    const [expanded, setExpanded] = React.useState(null);
    const [selected, setSelected] = React.useState(undefined);
    const [query, setQuery] = React.useState('');
    const [rulesOnly, setRulesOnly] = React.useState(false);
    const [filteredServer, setFilteredServer] = React.useState(undefined);
    const [saved, setSaved] = React.useState(false);
    // Draft keys are fields of the current snapshot, independent of filtering.
    const [drafts, setDrafts] = React.useState(() => new Map());
    const request = React.useRef(null);
    const list = React.useRef(null);
    const rows = data?.rows ?? [];
    const {invalid, dirty} = React.useMemo(() => inspectDrafts(drafts), [drafts]);
    const stale = error === 'stale';
    const canSave = dirty && !invalid && !stale;

    function update(field, draft) {
      if (request.current) return;
      setSaved(false);
      if (error === 'invalid') setError(null);
      setDrafts(previous => new Map(previous).set(field, draft));
    }

    function reset() {
      setDrafts(new Map());
      setSaved(false);
      if (!stale) setError(null);
    }

    async function sync(saving) {
      if (request.current || (saving ? !canSave : dirty)) return;
      let rules;
      if (saving) {
        try {
          rules = normalizeRules(policyRules(rows, drafts));
        } catch {
          setError('invalid');
          return;
        }
      }
      const failure = saving ? 'saveFailed' : 'loadFailed';
      const controller = new AbortController();
      const {signal} = controller;
      request.current = controller;
      setBusy(true);
      setSaved(false);
      setError(null);
      try {
        const reply = saving
          ? await remote.save({revision: data.revision, rules}, signal)
          : await remote.read(signal);
        if (signal.aborted) return;
        const value = reply.ok && reply.value;
        if (!value || value.error || typeof value.revision !== 'string') {
          const known = ['denied', 'stale', 'conflict', 'invalid'];
          setError(known.includes(value?.error) ? value.error : failure);
          return;
        }
        const next = catalog(value);
        setData({revision: value.revision, conflict: value.conflict, rows: next});
        setDrafts(new Map());
        setSaved(saving && !value.conflict);
      } catch {
        if (!signal.aborted) setError(failure);
      } finally {
        if (!signal.aborted) {
          request.current = null;
          setBusy(false);
        }
      }
    }

    React.useEffect(() => {
      sync(false);
      return () => {
        request.current?.abort();
        request.current = null;
      };
    }, [remote]);

    const term = query.trim().toLowerCase();
    const filtering = !!term || rulesOnly;
    const visible = React.useMemo(() => {
      if (!filtering) return rows;
      const matches = [];
      for (const row of rows) {
        const all = row.server.toLowerCase().includes(term);
        if (all && !rulesOnly) {
          matches.push(row);
          continue;
        }
        const fields = row.fields.filter(field => (!rulesOnly || field.value !== undefined || changed(field, drafts.get(field))) &&
          (all || field.name?.toLowerCase().includes(term)));
        if (fields.length) matches.push({...row, fields});
      }
      return matches;
    }, [rows, term, rulesOnly, rulesOnly ? drafts : null]);
    const openServer = filtering ? (filteredServer === undefined ? visible[0]?.server : filteredServer) : expanded;

    function filter(value, only) {
      setQuery(value);
      setRulesOnly(only);
      setFilteredServer(undefined);
      setSelected(undefined);
    }

    function review() {
      const row = rows.find(item => item.fields.includes(invalid.field));
      filter('', false);
      setExpanded(row.server);
      setSelected(invalid.field.name);
      list.current?.querySelector('textarea')?.focus();
    }

    function renderServer({server, fields, offline}) {
      const open = openServer === server;
      const count = fields.length - (fields[0].name === null ? 1 : 0);
      const edited = drafts.size > 0 && fields.some(field => changed(field, drafts.get(field)));
      const configured = !edited && fields.some(field => field.value !== undefined);
      const details = [
        offline && L.offline,
        edited ? L.dirty : configured && L.configured,
        `${count} ${count === 1 ? L.tool : L.tools}`,
      ].filter(Boolean).join(' · ');
      return h('section', {key: server},
        disclosure(server, open, () => {
          const toggle = filtering ? setFilteredServer : setExpanded;
          toggle(open ? null : server);
          setSelected(undefined);
        }, details),
        open && h('div', {className: 'mp-fields'}, fields.map(field => {
          const title = field.name ?? L.instruction;
          const current = selected === field.name;
          const draft = drafts.get(field);
          const mode = draft?.mode ?? modeOf(field.value);
          const status = field.name !== null && field.original === undefined ? `${L.offline} · ${L[mode]}` : L[mode];
          return h('div', {key: field.name === null ? 'instructions' : `tool:${field.name}`},
            disclosure(title, current, () => setSelected(current ? undefined : field.name), status),
            current && h(Editor, {field, draft, update: value => update(field, value), busy, L}));
        })));
    }

    return h('div', {className: namespace, lang}, h('style', null, css),
      h('div', {className: 'mp-toolbar'},
        rows.length > 0 && h(P.Input, {className: 'mp-search', type: 'search', value: query,
          icon: h(P.IconSearchOutlineRegular), placeholder: L.search, 'aria-label': L.search,
          onChange: event => filter(event.currentTarget.value, rulesOnly)}),
        rows.length > 0 && h(P.Pill, {className: 'mp-filter', active: rulesOnly, 'aria-pressed': rulesOnly,
          onClick: () => filter(query, !rulesOnly)}, L.rulesOnly),
        h(P.Button, {className: 'mp-refresh', variant: 'ghost', disabled: busy || dirty, title: dirty ? L.beforeRefresh : undefined,
          icon: h(P.IconRefreshOutlineRegular), onClick: () => sync(false)}, L.refresh)),
      visible.length ? h('div', {className: 'mp-list', ref: list}, visible.map(renderServer)) :
        !error && h('div', {role: 'status'}, rows.length ? L.none : busy ? L.loading : L.empty),
      data?.conflict && h('div', {role: 'alert'}, L.inactive, ' ', L.conflict),
      !dirty && error && !(data?.conflict && error === 'conflict') &&
        h('div', {role: 'alert'}, stale ? L.reload : L[error]),
      (rows.length > 0 || saved) && h('footer', {className: 'mp-footer', 'data-dirty': dirty},
        invalid ? h('div', {className: 'mp-error', role: 'alert'}, L[invalid.message],
          h(P.Button, {variant: 'ghost', onClick: review}, L.review)) :
          dirty && error ? h('div', {role: 'alert'}, L[error]) :
          h('div', {role: 'status'}, dirty ? (busy ? L.saving : L.dirty) : saved && L.saved),
        h(P.Button, {className: 'mp-action', variant: 'outline', disabled: busy || !canSave,
          onClick: () => sync(true)}, L.save),
        h(P.Button, {className: 'mp-action', variant: 'outline', title: L.discard,
          disabled: busy || !dirty, onClick: reset}, L.reset)));
  }

  return {
    inject: ['remote', 'typert', 'slots', 'locale'],
    async apply(ctx) {
      ctx.effect(() => ctx.locale.register(namespace, labels));
      const unmount = await ctx.remote.$mount({package: PACKAGE, descriptors});
      const panel = ctx.inject([`remote.${SERVICE}`], child => {
        const name = 'plugins.bundle.config';
        const remote = child.remote[SERVICE];
        const subscribe = notify => child.locale.subscribe(notify);
        const language = () => child.locale.getSnapshot().active;
        child.slots.inject(name, () => child.slots.register({name, key: PACKAGE, locale: namespace},
          ({view}) => view === 'page' ? h(Page, {remote, subscribe, language}) : null));
      });
      await panel;
      return async () => {
        await panel.dispose();
        await unmount();
      };
    },
  };
}