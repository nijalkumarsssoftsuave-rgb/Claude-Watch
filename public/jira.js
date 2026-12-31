'use strict';
/*
 * The Jira tab of the dashboard. This file comes after app.js and uses its helpers ($, el, icon, button, formatted, span, when ...).
 *
 * A ticket is written by other people, and an answer comes from Claude. All of it goes on the page as plain text (textContent),
 * never as HTML, and a link is only made for an address that is a plain https one: see outside() in app.js.
 * The page only asks Claude Watch. Your own Claude Code reads Jira, and nothing here can change a ticket.
 */
jira = (() => {
  const TICKET_KEY = /^[A-Za-z][A-Za-z0-9_]{0,30}-\d{1,9}$/;
  const CARDS = {                // a state of the connection -> the title of its card, and its icon
    starting: ['Getting your tickets…', 'working'], none: ['Jira is not connected yet', 'plug'], signin: ['Jira needs a sign-in', 'plug'],
    old: ['Claude Code needs an update', 'down'], noclaude: ['Claude Code was not found', 'stuck'], error: ['The tickets could not be read', 'stuck'], empty: ['No tickets', 'finished'],
  };
  const CHIPS = { needs: 'Needs you', stuck: 'Possibly stuck', working: 'Working', starting: 'Starting', finished: 'Finished', quiet: 'Open' };
  const URGENT = ['quiet', 'finished', 'starting', 'working', 'stuck', 'needs'];        // when a ticket has several sessions, the last one here wins
  const JOBS = { starting: 'Opening a terminal window…', running: 'Running in a terminal window', ended: 'Ended', stopped: 'Stopped', failed: 'Did not start' };
  const CATEGORIES = ['todo', 'doing', 'done'];
  const WAIT = 'Wait for this answer, or stop it first.';

  const J = {
    on: false,             // does the Jira tab show?
    view: null, tag: '',   // the last answer of the server, and its name for X-Have
    seq: 0, got: 0,        // every request has a number, so that an older answer never replaces a newer one
    looking: null,         // the question for the tickets that is on its way now: a promise, so whoever asks meanwhile waits for the same answer
    fresh: false, later: false,
    failed: '', fails: 0,  // why the server did not answer, and how many times in a row
    busy: '',              // 'change' or 'again', while such a request is on its way
    wrong: '',             // what the server said about your last change
    find: '', status: '',  // the text in "Find a ticket", and the status chosen on a small screen
    shown: 0,              // how many tickets "Find a ticket" leaves
    own: false, jql: '',   // "own search" is chosen but not applied yet, and the text that the page itself put into its field
    back: null,            // the tab to go back to, for a ticket that was opened from there
    tickets: new Map(),    // key -> the ticket as the board has it, with its status
    prints: {},
  };

  // ---------------------------------------------------------------- small helpers

  /** "2 h ago", or "just now". */
  const ago = ts => { const t = span(now() - ts); return t === 'under 1 min' ? 'just now' : `${t} ago`; };
  /** A day with its time, or with its year when that is not this year. */
  const dayOf = ts => (new Date(ts).getFullYear() === new Date(now()).getFullYear() ? clockTime(ts) : new Date(ts).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }));
  const lastPart = p => String(p || '').split(/[\\/]+/).filter(Boolean).pop() || '';
  const same = (a, b) => String(a).toUpperCase() === String(b).toUpperCase();
  const hasTickets = v => !!v && v.columns.some(c => c.tickets.length);
  /** A list of things from the server: what is no list is empty, and what is no thing in it is left out. So no part of the page has to look twice. */
  const list = x => (Array.isArray(x) ? x.filter(y => y && typeof y === 'object') : []);
  const text = x => (x === null || x === undefined ? '' : String(x));

  /** Asks the server: gives { value, tag }, or null when it says that nothing changed. What goes wrong becomes an error with plain words, the server's own. */
  async function ask(path, { body, have } = {}) {
    let r;
    try {
      r = await fetch(path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store' } : { headers: have ? { 'X-Have': have } : {}, cache: 'no-store' });
    } catch { throw new Error('Not connected. Is Claude Watch still running?'); }
    if (!r.ok) throw new Error((await r.text()).trim().slice(0, 400) || 'That did not work.');
    return r.status === 204 ? null : { value: await r.json(), tag: r.headers.get('X-Tag') || '' };
  }
  /** Makes `nodes` the children of `parent` in this order. What is in its place already is not touched. */
  function arrange(parent, nodes) {
    let at = parent.firstChild;
    for (const n of nodes) { if (at === n) at = at.nextSibling; else parent.insertBefore(n, at); }
    while (at) { const next = at.nextSibling; at.remove(); at = next; }
  }
  /** Draws a part again only when it would look different. So nothing flickers, and a text that you selected stays selected. */
  function once(name, what, draw) {
    const print = JSON.stringify(what);
    if (J.prints[name] === print) return;
    J.prints[name] = print;
    draw();
  }
  /** The tickets that a session is about: the one it was started for, and every key in its branch, its worktree or its title. */
  function keysOf(s) {
    const keys = new Set((`${s.branch || ''} ${s.tree ? s.tree.name : ''} ${s.title || ''}`.match(/[A-Za-z][A-Za-z0-9_]*-\d+/g) || []).map(k => k.toUpperCase()));
    if (s.ticket) keys.add(String(s.ticket).toUpperCase());
    return keys;
  }
  /** Makes a text field as high as its text, up to `most` pixels. */
  function tall(field, most) {
    field.style.height = 'auto';
    if (field.scrollHeight) field.style.height = `${Math.min(field.scrollHeight + field.offsetHeight - field.clientHeight, most)}px`;
  }
  const copyButton = text => { const b = button('copy', 'Copy', () => navigator.clipboard.writeText(text).then(() => { setText(b, 'Copied'); setTimeout(() => setText(b, 'Copy'), 1500); }, () => say('Could not copy it.', 'bad'))); return b; };

  // ---------------------------------------------------------------- asking for the tickets

  /** Takes an answer with the tickets, unless a newer one is here already. What is missing in it becomes empty, and a status that comes twice is one column. */
  function take(n, r) {
    if (!r || n <= J.got) return;
    const v = r.value && typeof r.value === 'object' ? r.value : {}, by = new Map();
    for (const c of list(v.columns)) {
      const status = text(c.status) || 'No status', col = by.get(status) || { status, category: c.category, tickets: [] };
      for (const t of list(c.tickets)) if (text(t.key)) col.tickets.push({ key: text(t.key), title: text(t.title), type: text(t.type), priority: text(t.priority), assignee: text(t.assignee), updated: Number(t.updated) || 0, url: t.url });
      by.set(status, col);
    }
    const columns = [...by.values()];
    J.got = n;
    J.tag = r.tag;
    J.view = { ...v, state: text(v.state), note: text(v.note), problem: text(v.problem), steps: Array.isArray(v.steps) ? v.steps.map(text) : [], columns, at: Number(v.at) || 0,
      total: Number(v.total) || columns.reduce((sum, c) => sum + c.tickets.length, 0), filter: { id: '', name: '', jql: '', ...(v.filter && typeof v.filter === 'object' ? v.filter : null) },
      filters: list(v.filters), sources: list(v.sources), works: list(v.works) };
  }
  /** Asks for the tickets, only while this tab shows and the page can be seen. `fresh` tells Claude Watch to read Jira again. */
  function look(fresh = false) {
    if (!J.on || document.hidden || !data || !data.repo) return undefined;
    if (J.looking) { J.later = J.later || fresh; return J.looking; }
    J.fresh = fresh;
    if (fresh) drawHead();
    const n = ++J.seq;
    J.looking = ask(`api/jira${fresh ? '?fresh=1' : ''}`, { have: J.tag }).then(r => {
      take(n, r);
      J.failed = '';
      J.fails = 0;
    }, e => { J.failed = e.message; J.fails++; }).then(() => {
      J.looking = null;
      J.fresh = false;
      drawAll();
      if (J.later) { J.later = false; look(true); }
    });
    return J.looking;
  }
  /** Another search, another connector, or "Try again". Only the computer itself can do this: the server says so to a phone. */
  async function change(body) {
    if (J.busy) return;
    J.busy = body.again ? 'again' : 'change';
    J.wrong = '';
    drawAll();
    const n = ++J.seq;
    try {
      take(n, await ask('api/jira', { body }));
      J.failed = '';
      J.fails = 0;
      if (body.filter) J.own = false;
    } catch (e) { J.wrong = e.message; }
    J.busy = '';
    drawAll();
  }

  // ---------------------------------------------------------------- the line above the board

  const pick = (label, select) => { select.setAttribute('aria-label', label); return el('span', 'jsel', select, icon('next')); };
  const top = { filter: el('select'), source: el('select'), find: el('input'), meta: el('p', 'jmeta'), jql: el('input'), apply: el('button', 'p-btn main', 'Apply'), own: el('form', 'jown') };
  Object.assign(top.find, { type: 'search', placeholder: 'Find a ticket', autocomplete: 'off' });
  top.find.setAttribute('aria-label', 'Find a ticket by its key, title or assignee. Press / to jump here');
  Object.assign(top.jql, { placeholder: 'JQL search', maxLength: 2000, spellcheck: false, autocomplete: 'off' });
  top.jql.setAttribute('aria-label', 'JQL search');
  top.jql.setAttribute('autocapitalize', 'off');
  top.again = button('tool', null, () => look(true));
  // Only on the computer: may a phone ask Claude and start work? Claude always runs on the computer.
  top.phone = Object.assign(el('input'), { type: 'checkbox' });
  top.phoneBox = el('label', 'jphone', top.phone, el('span', '', 'A phone may ask Claude and start work'));
  top.phone.onchange = () => change({ phone: top.phone.checked });
  top.again.append(icon('again'), el('span', '', 'Refresh'));
  top.filterBox = pick('Which tickets', top.filter);
  top.sourceBox = el('span', 'jsrc', el('span', '', 'Connector'), pick('Connector', top.source));
  top.findBox = el('label', 'find', icon('find'), top.find);
  top.own.append(top.jql, top.apply);
  top.own.hidden = true;           // the parts come onto the page in drawHead(), and only those that this page may use

  top.find.oninput = () => { J.find = top.find.value; drawBoard(); };
  top.filter.onchange = () => {
    J.own = top.filter.value === 'own';                    // your own search: you type it first, then Apply sends it
    J.wrong = '';
    if (!J.own) return change({ filter: top.filter.value });
    drawHead();
    return top.jql.focus();
  };
  top.source.onchange = () => change({ source: top.source.value });
  top.jql.oninput = () => drawHead();
  top.own.onsubmit = e => { e.preventDefault(); const jql = top.jql.value.trim(); if (jql && !top.apply.disabled) change({ filter: 'own', jql }); };

  function drawHead() {
    const v = J.view, bar = $('j-bar');
    bar.hidden = !v || !(v.state === 'ready' || hasTickets(v));
    if (bar.hidden) return;
    const options = (select, list) => select.replaceChildren(...list.map(([value, text]) => Object.assign(el('option', '', text), { value })));
    if (v.here) {
      once('filters', v.filters, () => options(top.filter, v.filters.map(f => [f.id, f.name])));
      const want = J.own ? 'own' : v.filter.id;
      if (top.filter.value !== want) top.filter.value = want;
      top.filter.title = v.filter.jql || '';
      top.filter.disabled = !!J.busy;
    }
    const sources = v.here && v.sources && v.sources.length > 1 ? v.sources : [];
    if (sources.length) {
      once('sources', sources, () => options(top.source, sources.map(s => [s.id, `${s.name} (${s.from})`])));
      const mine = v.source && sources.find(s => s.name === v.source.name && s.from === v.source.from);
      if (mine && top.source.value !== mine.id) top.source.value = mine.id;
      top.source.disabled = !!J.busy;
    }
    // Your own search text. The field starts with the search that shows now, and what you type stays while the page asks for news.
    const own = v.here && (J.own || v.filter.id === 'own'), applied = v.filter.id === 'own' ? v.filter.jql || '' : null, typed = top.jql.value.trim();
    if (own && top.own.hidden) top.jql.value = J.jql = v.filter.jql || '';
    else if (own && applied !== null && applied !== J.jql) {                         // another own search counts now: yours, or one from another window
      if (typed === applied || typed === J.jql.trim()) top.jql.value = applied;
      J.jql = applied;
    }
    top.own.hidden = !own;
    if (v.here && document.activeElement !== top.phone) top.phone.checked = !!v.phone;
    top.phone.disabled = !!J.busy;
    arrange(bar, [v.here ? top.filterBox : null, sources.length ? top.sourceBox : null, top.findBox, top.again, top.meta, own ? top.own : null, v.here ? top.phoneBox : null].filter(Boolean));
    top.apply.disabled = !!J.busy || !top.jql.value.trim() || top.jql.value.trim() === applied;
    setText(top.apply, J.busy === 'change' && own ? 'Searching…' : 'Apply');
    top.again.disabled = J.fresh;
    top.again.classList.toggle('busy', J.fresh || !!v.reading);
    drawMeta();
  }
  /** The small text at the right: how many tickets, how old, and where they come from. */
  function drawMeta() {
    const v = J.view;
    if (!v) return;
    const from = v.source ? (v.source.site ? `${v.source.site} through ${v.source.name}` : `through ${v.source.name}`) : '';
    setText(top.meta, [v.here ? '' : v.filter.name, J.find.trim() ? `${J.shown} of ${many(v.total, 'ticket')}` : many(v.total, 'ticket'),
      v.reading ? 'reading them again…' : v.at ? `read ${ago(v.at)}` : '', from].filter(Boolean).join(' · '));
    top.meta.title = v.source ? `Read by your own Claude Code, through its connector "${v.source.name}" (${v.source.from}).` : '';
  }

  // ---------------------------------------------------------------- the card for a state, and the lines below it

  /** The words of a command, each in one piece: a line never ends inside "--scope". Only a very long word, like an address, may break. */
  const words = command => command.split(/( +)/).map(w => (w.trim() && w.length < 30 ? el('span', '', w) : w));
  /** One step as a line of the list. A command in it becomes code that one click selects, and a long one can be copied. */
  function stepLine(text) {
    const li = el('li');
    let rest = String(text);
    for (let m; (m = /\b[Tt]ype:? (?=claude\b|\/[a-z])/.exec(rest));) {
      const from = m.index + m[0].length, tail = rest.slice(from), end = tail.search(/ {3}|, | in a terminal\b| and |\. |\.$/), command = (end < 0 ? tail : tail.slice(0, end)).trim();
      li.append(rest.slice(0, from), el('code', 'jcmd', ...words(command)));
      if (command.length > 20 && navigator.clipboard) li.append(copyButton(command));
      rest = end < 0 ? '' : tail.slice(end).replace(/^ {3}/, ' ');
    }
    li.append(rest);
    return li;
  }
  function drawState() {
    const v = J.view, here = !!v && v.here;
    let kind = '', note = '', steps = [], retry = null;
    if (!v) {
      kind = J.failed ? 'error' : 'starting';
      note = J.failed || 'One moment…';
      if (J.failed) retry = () => look();
    } else if (v.state === 'ready') {
      if (!hasTickets(v) && !v.problem) { kind = v.at ? 'empty' : 'starting'; note = v.at ? `Jira has no tickets for "${v.filter.name}".` : v.note || 'Reading the tickets…'; }
    } else if (v.state === 'starting' || v.state === 'off') {
      if (!hasTickets(v)) { kind = 'starting'; note = v.note || 'Starting your Claude Code, which reads Jira…'; }
    } else {
      kind = Object.hasOwn(CARDS, v.state) ? v.state : 'error';
      note = v.note;
      steps = v.steps;
      if (here) retry = () => change({ again: true });
    }
    const box = $('j-state'), busy = J.busy === 'again';
    once('state', [kind, note, steps, !!retry, busy, here], () => {
      if (!kind) return box.replaceChildren();
      const [title, sign] = CARDS[kind], again = retry ? button('p-btn main', busy ? 'One moment…' : 'Try again', retry) : null;
      if (again) again.disabled = busy;
      const card = el('div', `jcard ${kind}`, el('span', 'badge', icon(sign)), el('h2', '', title), note ? el('p', '', note) : null,
        steps.length ? el('ol', 'p-steps', ...steps.map(stepLine)) : null, again,
        !here && v && steps.length ? el('p', 'jquiet', 'Do this on your computer. Then the tickets show here too.') : null);
      return box.replaceChildren(card);
    });
  }
  function drawLines() {
    const v = J.view, lines = [];
    if (J.wrong) lines.push(['warn', J.wrong]);
    if (v && J.failed && J.fails > 2) lines.push(['warn', `No news about the tickets: ${J.failed}`]);       // one answer that got lost is not worth a line
    if (v && v.problem) lines.push(['warn', v.problem]);
    if (v && hasTickets(v) && v.state !== 'ready') lines.push(['old', `These tickets were read ${v.at ? ago(v.at) : 'some time ago'}. ${v.state === 'starting' || v.state === 'off' ? v.note || 'Reading them again…' : 'They can be out of date.'}`]);
    if (v && v.capped && hasTickets(v)) lines.push(['quiet', 'Only the 500 that changed last are shown.']);
    once('lines', lines, () => $('j-lines').replaceChildren(...lines.map(([kind, text]) => { const p = el('p', `jline ${kind}`, text); if (kind === 'warn') p.setAttribute('role', 'alert'); return p; })));
  }

  // ---------------------------------------------------------------- the board

  const columns = new Map();     // status -> its column on the page: { node, name, count, list, cards }
  const chips = new Map();       // status -> its chip above the list of a small screen: { node, label, count }
  const none = el('p', 'jnone');
  none.hidden = true;
  $('j-wrap').prepend(none);
  function column(status) {
    let c = columns.get(status);
    if (c) return c;
    c = { name: el('span'), count: el('span', 'n'), list: el('div', 'jlist'), cards: new Map() };
    c.node = el('section', 'jcol', el('h2', '', el('i', 'jdot'), c.name, c.count), c.list);
    columns.set(status, c);
    return c;
  }
  function chip(status) {
    let c = chips.get(status);
    if (c) return c;
    c = { label: el('span'), count: el('b') };
    c.node = button('', null, () => { J.status = status; drawBoard(); });
    c.node.append(el('i', 'jdot'), c.label, c.count);
    chips.set(status, c);
    return c;
  }
  /** The state of a session for its chip: one of the four lists of the dashboard, or "Open" for a session that is in none of them. */
  const stateOf = s => (Object.hasOwn(STATES, s.state) ? s.state : 'quiet');
  /** For each ticket key: the state of its session, for the chip on its card. With several sessions, the one that needs you most. */
  function sessionStates() {
    const best = new Map(), sessions = (data && data.sessions) || [], byId = new Map(sessions.map(s => [s.id, s]));
    const put = (key, state) => { const k = String(key).toUpperCase(); if (URGENT.indexOf(state) > URGENT.indexOf(best.get(k))) best.set(k, state); };
    for (const s of sessions) for (const k of keysOf(s)) put(k, stateOf(s));
    for (const w of (J.view && J.view.works) || []) {
      const s = byId.get(w.session);
      if (s) put(w.key, stateOf(s)); else if (w.state === 'starting' || w.state === 'running') put(w.key, w.state === 'starting' ? 'starting' : 'working');
    }
    return best;
  }
  function card(t, state) {
    const time = el('span', 'when'), node = button('jt', null, () => showTicket(t.key));
    node.append(el('span', 'jtop', el('span', 'jkey', t.key), state ? el('span', `jchip ${state}`, CHIPS[state]) : null), el('span', 'title', t.title),
      t.type || t.priority ? el('span', 'kind', [t.type, t.priority].filter(Boolean).join(' · ')) : null, el('span', 'jfoot', el('span', t.assignee ? 'who' : 'who none', t.assignee || 'Unassigned'), time));
    return { node, time };
  }
  function drawBoard() {
    const v = J.view, show = hasTickets(v);
    $('j-wrap').hidden = $('j-chips').hidden = !show;
    if (!show) { J.shown = 0; return drawMeta(); }
    const q = J.find.trim().toLowerCase(), states = sessionStates(), nodes = [], counts = [];
    if (J.status && !v.columns.some(c => c.status === J.status)) J.status = '';
    let shown = 0;
    for (const c of v.columns) {
      const col = column(c.status), list = q ? c.tickets.filter(t => `${t.key} ${t.title} ${t.assignee}`.toLowerCase().includes(q)) : c.tickets, category = CATEGORIES.includes(c.category) ? c.category : 'other';
      col.node.className = `jcol ${category}${list.length ? '' : ' none'}${J.status && J.status !== c.status ? ' off' : ''}`;
      col.node.setAttribute('aria-label', `${c.status}: ${many(list.length, 'ticket')}`);
      setText(col.name, c.status);
      setText(col.count, q ? `${list.length} of ${c.tickets.length}` : String(list.length));
      const keep = new Set(list.map(t => t.key));
      for (const key of col.cards.keys()) if (!keep.has(key)) col.cards.delete(key);
      arrange(col.list, list.map(t => {
        const state = states.get(t.key.toUpperCase()) || '', print = JSON.stringify([t.key, t.title, t.type, t.priority, t.assignee, state]);
        let it = col.cards.get(t.key);
        if (!it || it.print !== print) {
          const next = { ...card(t, state), print }, focus = !!it && it.node === document.activeElement;
          if (it && it.node.parentNode === col.list) it.node.replaceWith(next.node);
          if (focus) next.node.focus({ preventScroll: true });
          col.cards.set(t.key, it = next);
        }
        setText(it.time, t.updated ? `changed ${ago(t.updated)}` : '');
        return it.node;
      }));
      shown += list.length;
      nodes.push(col.node);
      counts.push([c.status, c.status, list.length, category]);
    }
    for (const status of columns.keys()) if (!v.columns.some(c => c.status === status)) columns.delete(status);
    arrange($('j-board'), nodes);
    $('j-board').classList.toggle('finding', !!q);
    $('j-board').classList.toggle('one', !!J.status);          // a small screen: one status is chosen, and its list shows also when it is empty
    none.hidden = !!shown;
    setText(none, shown ? '' : `No ticket matches "${J.find.trim()}".`);
    // On a small screen there is one list, and these chips choose the status that it shows.
    arrange($('j-chips'), [['', 'All', shown, ''], ...counts].map(([status, label, n, category]) => {
      const c = chip(status);
      c.node.className = category ? `jcat ${category}` : 'all';
      c.node.setAttribute('aria-pressed', String(J.status === status));
      setText(c.label, label);
      setText(c.count, String(n));
      return c.node;
    }));
    for (const status of chips.keys()) if (status && !v.columns.some(c => c.status === status)) chips.delete(status);
    J.shown = shown;
    drawMeta();
    fit();
  }
  /** The board is as high as the window has room for. So every column scrolls by itself, and the bar to scroll sideways stays in reach. */
  function fit() {
    const b = $('j-board');
    if (!J.on || !b.offsetParent) return;
    const below = $('foot').offsetHeight + 42 + b.offsetHeight - b.clientHeight;       // the foot, the edges, and the bar to scroll sideways when it is there
    b.style.setProperty('--jh', `${Math.max(340, Math.floor(innerHeight - b.getBoundingClientRect().top - scrollY - below))}px`);
    hint();
  }
  /** Shows at which side of the board there are more statuses. */
  function hint() {
    const b = $('j-board'), rest = b.scrollWidth - b.clientWidth - b.scrollLeft;
    $('j-wrap').classList.toggle('more-left', b.scrollLeft > 8);
    $('j-wrap').classList.toggle('more-right', rest > 8);
  }
  const sideways = to => $('j-board').scrollBy({ left: to * Math.max(280, $('j-board').clientWidth * .8), behavior: motionOk() ? 'smooth' : 'instant' });
  $('j-left').onclick = () => sideways(-1);
  $('j-right').onclick = () => sideways(1);
  $('j-board').addEventListener('scroll', hint, { passive: true });
  addEventListener('resize', fit);
  if (window.ResizeObserver) new ResizeObserver(fit).observe($('jira'));

  /** Everything on the tab, and what the open ticket window takes from the same answer. */
  function drawAll() {
    if (!J.on) return;
    const v = J.view, was = J.state;
    J.state = v ? v.state : '';
    J.tickets = new Map();
    if (v) for (const c of v.columns) for (const t of c.tickets) J.tickets.set(t.key, { ...t, status: c.status, category: c.category });
    drawState();
    drawLines();
    drawBoard();
    drawHead();
    if (!$('ticket').open) return;
    const b = J.tickets.get(T.key);
    if (J.state === 'ready' && was !== 'ready' && !T.d && !T.loading) loadTicket();      // it was too early for the details before
    else if (T.d && b && b.updated > T.d.updated && b.updated !== T.newer && !T.loading) { T.newer = b.updated; loadTicket(); }      // the ticket changed in Jira while its window is open: once for each change
    drawTicket();
    drawAskBox();
    drawSessions();
    drawWork();
  }

  // ---------------------------------------------------------------- one ticket

  // The ticket in the window. `gen` goes up with every ticket and with every close: an answer that comes too late belongs to another one, and is dropped.
  const T = { key: '', gen: 0, timer: 0, seq: 0, got: 0 };
  const part = { facts: el('div'), detail: el('div'), sessions: el('div'), ask: el('div'), work: el('div') };
  $('t-body').append(...Object.values(part));
  // ticket -> what you typed there and did not send yet. It is kept in this tab of the browser, so it is still there after the page loaded itself again.
  const drafts = { ask: new Map(), work: new Map() };
  try {
    const kept = JSON.parse(sessionStorage.getItem('claude-watch-jira')) || {};
    for (const name of ['ask', 'work']) for (const [key, text] of kept[name] || []) if (typeof key === 'string' && typeof text === 'string') drafts[name].set(key, text);
  } catch { /* nothing was kept */ }
  function remember(map, key, text) {
    if (text) map.set(key, text); else map.delete(key);
    if (map.size > 30) map.delete(map.keys().next().value);
    try { sessionStorage.setItem('claude-watch-jira', JSON.stringify({ ask: [...drafts.ask], work: [...drafts.work] })); } catch { /* a private window: then it stays until the page loads again */ }
  }

  function showTicket(key) {
    const dlg = $('ticket');
    if (dlg.open && T.key === key) return;
    endTalk();
    Object.assign(T, { key, gen: T.gen + 1, d: null, wrong: '', loading: false, older: false, full: false, newer: 0, talk: null, talkTag: '', reading: 0, sending: false, askWrong: '', box: null,
      work: '', workWrong: '', form: null, starting: false, confirm: '', stopping: false, stopWrong: '', rows: [], opener: dlg.open ? T.opener : document.activeElement });
    for (const name of ['ticket', 'detail', 'sessions', 'work']) delete J.prints[name];
    for (const p of Object.values(part)) p.replaceChildren();
    drawTicket();
    drawAskBox();
    drawSessions();
    drawWork();
    if (dlg.open) $('t-close').focus({ preventScroll: true }); else dlg.showModal();        // another ticket in the open window begins at its top too, like a new window
    dlg.scrollTop = 0;
    if (location.hash !== `#jira=${key}`) history.replaceState(null, '', `#jira=${key}`);
    loadTicket();
  }
  async function loadTicket() {
    const key = T.key, gen = T.gen;
    T.loading = true;
    T.wrong = '';
    drawDetail();
    let d = null, wrong = '';
    try { d = (await ask(`api/jira/ticket?key=${encodeURIComponent(key)}`)).value; } catch (e) { wrong = e.message; }
    if (gen !== T.gen) return;
    if (!wrong && !(d && typeof d === 'object')) { d = null; wrong = 'Claude Watch gave no ticket.'; }
    T.loading = false;
    if (d || !T.d) Object.assign(T, { d, wrong });          // a later read that failed changes nothing: the details from before stay
    drawTicket();
    drawDetail();
    drawAskBox();
    drawWork();
  }
  /** The ticket could not be read at all. Then there is nothing to ask about and nothing to work on. */
  const lost = () => !!T.wrong && !T.d;
  /** The top of the window: status, key, title and the facts. First from the board, then from the ticket itself, and from the board again when that is newer. */
  function drawTicket() {
    const b = J.tickets.get(T.key), d = T.d, x = { ...b, ...d, ...(b && d && b.updated > d.updated ? b : null) }, category = CATEGORIES.includes(x.category) ? x.category : 'other', changed = x.updated ? ago(x.updated) : '';
    once('ticket', [T.key, x.status, category, x.title, x.type, x.priority, x.assignee, x.url, changed, d && [d.reporter, d.created, d.labels], !!b, T.wrong], () => {
      $('t-state').replaceChildren(...[x.status ? el('span', `state jcat ${category}`, el('i', 'jdot'), x.status) : null, el('b', 'jkey', T.key)].filter(Boolean));
      setText($('t-title'), x.title || (T.wrong ? 'This ticket cannot be shown' : 'Loading…'));
      const facts = el('dl', 'facts two'), fact = (k, v) => { if (v) facts.append(el('dt', '', k), el('dd', '', v)); };
      if (d || b) {
        fact('Type', x.type);
        fact('Priority', x.priority);
        fact('Assignee', x.assignee || 'Unassigned');
        fact('Reporter', d && d.reporter);
        fact('Changed', changed);
        fact('Created', d && d.created ? dayOf(d.created) : '');
        if (d && Array.isArray(d.labels) && d.labels.length) facts.append(el('dt', '', 'Labels'), el('dd', 'tlabels', ...d.labels.map(l => el('span', '', String(l)))));
      }
      const link = outside(x.url, 'tool jout', icon('out'), el('span', '', 'Open in Jira'));
      part.facts.replaceChildren(...[facts.childElementCount ? facts : null, link ? el('p', 'tlinks', link) : null].filter(Boolean));
    });
  }
  /** The description and the comments. A long description shows its first part, and the last three comments show at once. */
  function drawDetail() {
    const d = T.d, box = part.detail;
    once('detail', [T.key, T.wrong, d && [d.description, d.comments, d.commentsTotal], T.older], () => {
      if (!d) return box.replaceChildren(...(T.wrong ? [el('p', 'p-warn', T.wrong), el('p', 'tgo', button('p-btn', 'Try again', loadTicket))] : [el('h3', '', 'Loading…')]));
      const text = String(d.description || '').trim(), fold = el('div', 'tfold', text ? formatted(text) : el('div', 'said quiet', 'No description.'));
      const all = list(d.comments), total = Math.max(Number(d.commentsTotal) || 0, all.length), some = T.older ? all : all.slice(-3), more = all.length - some.length;
      box.replaceChildren(...[
        el('h3', '', 'Description'), fold,
        el('h3', '', 'Comments', total ? el('small', '', total > all.length ? `the last ${all.length} of ${total}` : String(total)) : null),
        more > 0 ? button('more', `Show ${many(more, 'older comment')}`, () => { T.older = true; drawDetail(); }) : null,
        ...(all.length ? some.map(c => el('div', 'tcomment', el('p', 'tby', el('b', '', String(c.author || 'Somebody')), c.at ? el('small', '', dayOf(c.at)) : null), formatted(String(c.text || '')))) : [el('div', 'said quiet', 'No comments.')]),
      ].filter(Boolean));
      if (T.full || fold.firstChild.offsetHeight <= 380) return undefined;
      const all2 = button('more', 'Show all of it', () => { T.full = true; fold.classList.remove('cut'); all2.remove(); });
      fold.classList.add('cut');
      return fold.after(all2);
    });
  }

  /** The sessions that are about this ticket, and what Claude Watch started for it. A click opens the session. */
  function drawSessions() {
    if (!T.key) return;
    const works = (J.view ? J.view.works : []).filter(w => same(w.key, T.key)), all = (data && data.sessions) || [];
    const sessions = all.filter(s => keysOf(s).has(T.key.toUpperCase()) || works.some(w => w.session === s.id));
    const rows = [...sessions.map(s => ({ s, job: works.find(w => w.session === s.id) || null })), ...works.filter(w => !sessions.some(s => s.id === w.session)).map(job => ({ s: null, job }))];
    once('sessions', [rows.map(({ s, job }) => [s && [s.id, s.state, s.open, s.since, s.title, s.pr], job && [job.id, job.state, job.note, job.folder, job.at]]), T.confirm, T.stopping, T.stopWrong], () => {
      T.rows = [];
      part.sessions.replaceChildren(...(rows.length ? [el('h3', '', 'Sessions for this ticket'), el('div', 'p-box', ...rows.flatMap(sessionRow))] : []));
    });
    for (const r of T.rows) setText(r.node, r.text());
  }
  function sessionRow({ s, job }) {
    const small = el('small'), active = !!job && (job.state === 'starting' || job.state === 'running') && !!(J.view && (J.view.may || J.view.here));          // a phone stops something only when you allowed it
    let main;
    if (s) {
      const state = stateOf(s);
      main = button('tsession', null, () => openSession(s.id));
      main.append(el('span', `jchip ${state}`, CHIPS[state]), el('b', '', s.title), small);
      T.rows.push({ node: small, text: () => (s.state === 'finished' && !s.open ? `Closed · ${when(s)}` : when(s)) });
    } else {
      main = el('div', 'tjob', el('b', '', Object.hasOwn(JOBS, job.state) ? JOBS[job.state] : 'Not known'), small);
      T.rows.push({ node: small, text: () => [job.note, lastPart(job.folder), job.at ? `started ${ago(job.at)}` : ''].filter(Boolean).join(' · ') });
    }
    const side = [s ? prLink(s.pr) : null, active ? stopPart(job) : null].filter(Boolean);
    return [el('div', 'r-folder trow', main, side.length ? el('div', 'tside', ...side) : null), job && T.confirm === job.id && T.stopWrong ? el('p', 'p-warn', T.stopWrong) : null].filter(Boolean);
  }
  /** "Stop" ends what Claude Watch started. It asks first, right here on the page. */
  function stopPart(job) {
    const focus = cls => { const b = [...part.sessions.querySelectorAll(`button.${cls}`)].find(x => x.dataset.job === job.id); if (b) b.focus(); };
    const tagged = b => { b.dataset.job = job.id; return b; };
    if (T.confirm !== job.id) return tagged(button('p-btn stop', 'Stop', () => { T.confirm = job.id; T.stopWrong = ''; drawSessions(); focus('no'); }));
    const yes = button('p-btn main on', T.stopping ? 'Stopping…' : 'Yes, stop it', () => stopJob(job.id)), no = tagged(button('p-btn no', 'No', () => { T.confirm = T.stopWrong = ''; drawSessions(); focus('stop'); }));
    yes.disabled = no.disabled = T.stopping;
    return el('span', 'tconfirm', el('span', '', 'Stop this session?'), yes, no);
  }
  async function stopJob(id) {
    if (T.stopping) return;
    const gen = T.gen;
    T.stopping = true;
    drawSessions();
    let wrong = '';
    try {
      const { works } = (await ask('api/jira/work', { body: { stop: id } })).value || {};
      if (J.view && Array.isArray(works)) J.view.works = list(works);
    } catch (e) { wrong = e.message; }
    if (gen !== T.gen) return;
    Object.assign(T, { stopping: false, stopWrong: wrong, confirm: wrong ? id : '' });
    drawSessions();
    drawBoard();
  }

  // ---------------------------------------------------------------- a question to Claude about the ticket

  /** The talk and the field for your question. Only for the computer itself: the server says with `ask` whether this page may. */
  function drawAskBox() {
    const want = !!(J.view && J.view.ask) && !!T.key && !lost();
    if (want === !!T.box) return undefined;
    if (!want) { endTalk(); T.box = T.talk = null; return part.ask.replaceChildren(); }
    const turns = el('div', 'talk'), field = el('textarea'), send = el('button', 'send', 'Ask'), stop = button('p-btn', 'Stop', () => tell({ stop: true })), form = el('form', 'write', field, send, stop);
    const bad = el('p', 'p-warn'), fresh = button('link', 'New talk', () => tell({ forget: true }));
    Object.assign(field, { rows: 1, maxLength: 4000, placeholder: 'Ask about this ticket', enterKeyHint: 'send', value: drafts.ask.get(T.key) || '' });
    field.setAttribute('aria-label', 'Your question about this ticket');
    const grow = () => tall(field, 180);
    field.oninput = () => { remember(drafts.ask, T.key, field.value); grow(); drawTalk(); };
    field.onkeydown = e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit(); } };
    form.onsubmit = e => { e.preventDefault(); sendQuestion(); };
    turns.setAttribute('aria-live', 'polite');
    bad.setAttribute('role', 'alert');
    T.box = { turns, field, send, stop, bad, fresh, grow, nodes: [] };
    part.ask.replaceChildren(el('h3', '', 'Ask Claude about this ticket'), turns, form, bad,
      el('p', 'thint', `Claude can read the code in ${data && data.repo ? data.repo.name : 'your repo'} and cannot change anything. This uses your plan. `, fresh));
    requestAnimationFrame(grow);
    drawTalk();
    return loadTalk();
  }
  function drawTalk() {
    const a = T.box;
    if (!a) return;
    const v = T.talk || { busy: false, turns: [] }, dlg = $('ticket'), atEnd = dlg.scrollHeight - dlg.scrollTop - dlg.clientHeight < 90;
    if (!v.busy && T.askWrong === WAIT) T.askWrong = '';          // the answer is there: nothing to wait for any more
    v.turns.forEach((t, i) => {
      const running = !!v.busy && i === v.turns.length - 1 && !t.done, print = JSON.stringify([t, running]);
      const it = a.nodes[i] || (a.nodes[i] = { node: a.turns.appendChild(el('div', 'turn')), print: '' });
      if (it.print === print) return;
      it.print = print;
      it.node.replaceChildren(...[
        el('div', 'said you', String(t.you || '')),
        t.claude ? formatted(String(t.claude)) : null,
        running ? el('p', 'tnote', el('i', 'jspin'), t.note || (t.claude ? 'Claude is writing…' : 'Claude is thinking…')) : null,
        t.problem ? el('p', 'p-warn', t.problem) : null,
        !running && (t.tokens || t.model) ? el('small', 'tmeta', [t.tokens ? `${tokens(t.tokens)} tokens` : '', t.model].filter(Boolean).join(' · ')) : null,
      ].filter(Boolean));
    });
    while (a.nodes.length > v.turns.length) a.nodes.pop().node.remove();
    a.turns.setAttribute('aria-busy', String(!!v.busy));
    a.send.hidden = !!v.busy;
    a.stop.hidden = !v.busy;
    a.send.disabled = T.sending || !a.field.value.trim();
    setText(a.send, T.sending ? 'Asking…' : 'Ask');
    a.fresh.hidden = !v.turns.length;
    setText(a.bad, T.askWrong);
    a.bad.hidden = !T.askWrong;
    if (v.busy && atEnd) dlg.scrollTop = dlg.scrollHeight;       // you were at the end: stay there while the answer grows
  }
  /** Takes an answer about the talk, unless a newer one is there already. */
  function takeTalk(n, r) {
    if (!r || n < T.got) return;
    const v = r.value && typeof r.value === 'object' ? r.value : {};
    T.got = n;
    T.talk = { busy: !!v.busy, turns: list(v.turns) };
    T.talkTag = r.tag;
  }
  async function loadTalk() {
    const key = T.key, gen = T.gen, n = ++T.seq;
    if (!T.box || T.reading === gen) return;
    T.reading = gen;
    let r = null;
    try { r = await ask(`api/jira/talk?key=${encodeURIComponent(key)}`, { have: T.talkTag }); } catch { /* the next look tells */ }
    if (gen !== T.gen) return;
    T.reading = 0;
    takeTalk(n, r);
    drawTalk();
    follow();
  }
  async function sendQuestion() {
    const a = T.box, text = a.field.value.trim(), key = T.key, gen = T.gen;
    if (!text || T.sending) return undefined;
    if (T.talk && T.talk.busy) { T.askWrong = WAIT; return drawTalk(); }
    T.sending = true;
    T.askWrong = '';
    drawTalk();
    const n = ++T.seq;
    let r = null, wrong = '';
    try { r = await ask('api/jira/ask', { body: { key, text } }); } catch (e) { wrong = e.message; }
    if (r) remember(drafts.ask, key, '');
    if (gen !== T.gen) return undefined;
    T.sending = false;
    T.askWrong = wrong;
    takeTalk(n, r && { ...r, tag: '' });
    if (r) { a.field.value = ''; a.grow(); }
    drawTalk();
    follow();
    const last = a.nodes[a.nodes.length - 1];
    return r && last ? last.node.scrollIntoView({ block: 'nearest' }) : undefined;
  }
  /** Stops the answer, or forgets the whole talk. */
  async function tell(what) {
    const key = T.key, gen = T.gen, n = ++T.seq;
    let r = null, wrong = '';
    try { r = await ask('api/jira/ask', { body: { key, ...what } }); } catch (e) { wrong = e.message; }
    if (gen !== T.gen) return;
    T.askWrong = wrong;
    takeTalk(n, r && { ...r, tag: '' });
    drawTalk();
    follow();
    if (T.box && !$('ticket').contains(document.activeElement)) T.box.field.focus({ preventScroll: true });
  }
  /** While Claude answers, the page asks for the text every second. Not while the page is hidden, and never after the window is closed. */
  function follow() {
    const busy = $('ticket').open && !!T.talk && !!T.talk.busy;
    if (busy && !T.timer) T.timer = setInterval(() => { if (!document.hidden) loadTalk(); }, 1000);
    if (!busy) endTalk();
  }
  function endTalk() { clearInterval(T.timer); T.timer = 0; }

  // ---------------------------------------------------------------- a session that works on the ticket

  function drawWork() {
    const v = J.view, box = part.work;
    if (!v || !T.key) return;
    once('work', [v.work, v.whyNot, T.work, T.workWrong, lost()], () => {
      if (lost()) return box.replaceChildren();
      if (!v.work) return box.replaceChildren(...(v.whyNot ? [el('p', 'thint', v.whyNot)] : []));
      const title = el('h3', '', 'Work on this ticket');
      if (T.work === 'form') return box.replaceChildren(title, T.form.node);
      if (T.work === 'started') {
        const done = el('p', 'tdone', 'A terminal window opened on your computer. The session shows on the tab Now.');
        done.setAttribute('role', 'status');
        done.tabIndex = -1;
        box.replaceChildren(title, done);
        return done.focus({ preventScroll: true });
      }
      const open = button('p-btn main', T.work === 'loading' ? 'One moment…' : 'Work on this ticket', openForm);
      open.disabled = T.work === 'loading';
      return box.replaceChildren(...[title, el('div', 'p-row', el('div', '', el('b', '', 'Let Claude do this ticket'),
        el('small', '', 'A normal Claude session opens in a terminal window on your computer. You see the instruction first, and you can change it.')), open),
      T.workWrong ? el('p', 'p-warn', T.workWrong) : null].filter(Boolean));
    });
  }
  async function openForm() {
    const key = T.key, gen = T.gen;
    if (T.work === 'loading') return;
    T.work = 'loading';
    T.workWrong = '';
    drawWork();
    let f = null, wrong = '';
    try { f = (await ask(`api/jira/work?key=${encodeURIComponent(key)}`)).value; } catch (e) { wrong = e.message; }
    if (gen !== T.gen) return;
    T.form = f && workForm(f);
    T.work = f ? 'form' : '';
    T.workWrong = wrong;
    drawWork();
    if (T.form) { tall(T.form.prompt, 340); T.form.prompt.focus({ preventScroll: true }); T.form.node.scrollIntoView({ block: 'nearest' }); } else { const b = part.work.querySelector('button'); if (b) b.focus(); }
  }
  /** The form before the start: where, with which Claude folder, and the instruction, which you can change. */
  function workForm(f) {
    const choice = (label, list, value, text) => {
      const select = el('select'), row = el('label', 'tfield', el('span', '', label), el('span', 'jsel', select, icon('next')));
      select.replaceChildren(...list.map(x => Object.assign(el('option', '', String(text(x))), { value: String(value(x)), title: String(value(x)) })));
      row.hidden = list.length < 2;
      return { select, row };
    };
    const folders = list(f.folders), accounts = list(f.accounts), ok = f.ok !== false;
    const where = choice('Where', folders, x => x.root, x => x.name), account = choice('Claude folder', accounts, x => x.dir, x => x.name);
    const prompt = Object.assign(el('textarea'), { rows: 6, maxLength: 6000, value: drafts.work.get(T.key) || String(f.prompt || '') });
    const warn = el('p', 'p-warn', ok ? '' : f.why || 'A terminal window cannot be opened on this computer.'), start = el('button', 'p-btn main', 'Start in a terminal window');
    const cancel = button('p-btn', 'Cancel', () => { T.work = ''; T.form = null; drawWork(); const b = part.work.querySelector('button'); if (b) b.focus(); });
    warn.hidden = ok;
    warn.setAttribute('role', 'alert');
    start.disabled = !ok;
    prompt.oninput = () => remember(drafts.work, T.key, prompt.value === f.prompt ? '' : prompt.value);
    const node = el('form', 'p-box tform', where.row, account.row, el('label', 'tfield', el('span', '', 'What Claude should do'), prompt),
      el('details', 'tpreview', el('summary', '', 'What Claude gets about the ticket'), el('pre', '', String(f.preview || ''))), warn, el('div', 'tgo', start, cancel));
    node.onsubmit = e => { e.preventDefault(); startWork(); };
    return { node, ok, folders, accounts, where: where.select, account: account.select, prompt, warn, start, cancel };
  }
  async function startWork() {
    const f = T.form, key = T.key, gen = T.gen;
    if (!f || !f.ok || T.starting) return undefined;
    const say2 = text => { setText(f.warn, text); f.warn.hidden = !text; };
    if (!f.prompt.value.trim()) { say2('Write what Claude should do.'); return f.prompt.focus(); }
    T.starting = true;
    f.start.disabled = f.cancel.disabled = true;
    setText(f.start, 'Opening a terminal window…');
    say2('');
    let r = null, wrong = '';
    try {
      r = (await ask('api/jira/work', { body: { key, prompt: f.prompt.value, folder: f.where.value || (f.folders[0] || {}).root, ...(f.accounts.length > 1 ? { dir: f.account.value } : {}) } })).value;
    } catch (e) { wrong = e.message; }
    if (r) remember(drafts.work, key, '');
    if (r && J.view && Array.isArray(r.works)) J.view.works = list(r.works);
    if (gen !== T.gen) return undefined;
    T.starting = false;
    if (!r) {
      f.start.disabled = f.cancel.disabled = false;
      setText(f.start, 'Start in a terminal window');
      return say2(wrong);
    }
    T.work = 'started';
    T.form = null;
    drawSessions();
    drawWork();
    return drawBoard();
  }

  // ---------------------------------------------------------------- start

  /** Closes the ticket window, or tidies up after it was closed: the talk is not followed any more, the address names the tab again, and the caret goes back to the card. */
  function closed() {
    const key = T.key, opener = T.opener, back = J.back;
    if (!key) return;                                      // done already
    endTalk();
    Object.assign(T, { key: '', gen: T.gen + 1, d: null, talk: null, box: null, form: null, opener: null, rows: [] });
    J.back = null;
    for (const p of Object.values(part)) p.replaceChildren();
    if ($('ticket').open) $('ticket').close();
    if (location.hash === `#jira=${key}`) { if (back === null) history.replaceState(null, '', '#jira'); else location.hash = back === 'report' ? 'report' : ''; }
    // Back to the card that opened it. The board may have drawn that card again meanwhile, and another tab needs a moment until it shows.
    const cards = [...columns.values()].map(c => c.cards.get(key)).filter(Boolean), to = opener && opener.isConnected && opener !== document.body ? opener : back === null && cards.length ? cards[0].node : null;
    const focus = tries => { if (!to.isConnected || $('ticket').open) return; to.focus({ preventScroll: true }); if (document.activeElement !== to && tries) setTimeout(focus, 50, tries - 1); };
    if (to) focus(back === null ? 0 : 20);
  }
  $('t-close').onclick = closed;
  // A click next to the window closes it. Not when the mouse only ended there: it began in the window, where it selected a text.
  let pressed = null;
  $('ticket').onmousedown = e => { pressed = e.target; };
  $('ticket').onclick = e => { if (e.target === $('ticket') && pressed === $('ticket')) closed(); };
  // Escape closes the window too. The browser tells that a moment later: by then another ticket can be open already, and that one stays.
  $('ticket').onclose = () => { if (!$('ticket').open) closed(); };
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { look(); if (T.timer) loadTalk(); } });

  return {
    /** app.js calls this when a tab is chosen: is it this one, which ticket does the address name, and which tab showed before. */
    open(on, name = '', was = '') {
      const first = on && !J.on, key = name.toUpperCase();              // Jira writes its keys in capital letters
      J.on = on;
      if (!on) { closed(); J.back = null; return; }
      if (first) { drawAll(); look(); }
      if (TICKET_KEY.test(key)) {
        if (first && was && was !== 'jira') J.back = was;        // opened from a session on another tab: closing goes back there
        showTicket(key);
      } else closed();
    },
    /** Opens a ticket from anywhere on the page. */
    show(name) {
      const key = String(name).toUpperCase();
      if (!TICKET_KEY.test(key)) return;
      if ($('session').open && $('ticket').open) $('session').close();         // the session window was opened from a ticket: back to that
      if ($('ticket').open && same(T.key, key)) return;
      if (J.on) showTicket(key); else location.hash = `jira=${key}`;
    },
    /** Every 3 seconds, from the ticker of app.js. The promise is over when the page shows the answer. */
    tick: () => look(),
    /** The sessions changed: the chips on the tickets and the list in the window follow. */
    sessions() {
      if (!J.on) return;
      if (!J.view && !J.looking) look();
      drawBoard();
      drawSessions();
    },
    /** The keys of this tab: "/" jumps to its search box, and Escape clears it. */
    key(e, typing) {
      if (e.key === '/' && !typing && !$('j-bar').hidden) { e.preventDefault(); top.find.focus(); }
      if (e.key !== 'Escape') return;
      if (document.activeElement === top.jql) return top.jql.blur();
      if (J.find) { top.find.value = J.find = ''; drawBoard(); }
      top.find.blur();
    },
    /** Did you type a search of your own that is not applied yet? Then the page does not load itself again. */
    typed: () => !top.own.hidden && top.jql.value.trim() !== J.jql.trim(),
  };
})();
jira.open(page === 'jira', page === 'jira' ? location.hash.slice(6) : '', '');
