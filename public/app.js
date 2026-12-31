'use strict';
/*
 * The dashboard page. Everything from the logs is put on the page as plain text (textContent), never as
 * HTML, so nothing written in a log can run here.
 */
const $ = id => document.getElementById(id);
const STATES = {
  needs: { label: 'Needs you', empty: 'Nothing is waiting for you.' },
  working: { label: 'Working', empty: 'No session is running.' },
  stuck: { label: 'Possibly stuck', empty: 'Nothing looks stuck.' },
  finished: { label: 'Finished', empty: 'Nothing has finished today.' },
};
const RANGES = { today: 'Today', '7d': '7 days', '30d': '30 days', all: 'All' };
const METRICS = { ms: 'Time', tokens: 'Tokens', cost: 'Cost' };
const SHOW = { needs: 25, working: 8, stuck: 8, finished: 8 };
const MIN = 60_000, HOUR = 60 * MIN;

const saved = (() => { try { return JSON.parse(localStorage.getItem('claude-watch')) || {}; } catch { return {}; } })();
const ui = { auto: false, alerts: false, range: 'today', theme: '', metric: 'ms', sort: 'cost', desc: true, ...saved, only: '', all: {}, quiet: false, find: '' };
if (typeof ui.repo !== 'string') ui.repo = '';    // "All repos": the one repo the list on the Now page shows, '' for every one
const narrow = () => matchMedia('(max-width: 1200px)').matches;    // numbers two by two, lists below them
const motionOk = () => !matchMedia('(prefers-reduced-motion: reduce)').matches;
const save = () => { try { localStorage.setItem('claude-watch', JSON.stringify({ repo: ui.repo, auto: ui.auto, alerts: ui.alerts, range: ui.range, theme: ui.theme, metric: ui.metric, sort: ui.sort, desc: ui.desc })); } catch { /* private window */ } };

let data = null;          // the last answer of the server
let tag = '';             // tells the server which answer we already have
let clock = 0;            // difference between the server's clock and this device's clock
let lastSeen = 0;
let report = null;
const THEIRS = location.pathname.startsWith('/u/');      // another user's page (remote-users.js): only Now and Report exist there
let jira = null;          // the Jira tab: jira.js, which comes after this file, puts it here

// ---------------------------------------------------------------- small helpers

function el(name, cls, ...inside) {
  const e = document.createElement(name);
  if (cls) e.className = cls;
  for (const x of inside) if (x !== null && x !== undefined && x !== '') e.append(x);
  return e;
}
const svg = (name, attrs = {}) => { const e = document.createElementNS('http://www.w3.org/2000/svg', name); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); return e; };
function icon(name) {
  const s = svg('svg', { 'aria-hidden': 'true' });
  s.append(svg('use', { href: `#i-${name}` }));
  return s;
}
const button = (cls, text, click) => { const b = el('button', cls, text); b.type = 'button'; b.onclick = click; return b; };
/** A link to another website, in a new tab. Only a plain address that starts with https:// gets one: for anything else this gives null. */
function outside(url, cls, ...inside) {
  let safe = false;
  try {
    const u = typeof url === 'string' && /^https:\/\/[^\s<>"'\\]+$/.test(url) ? new URL(url) : null;
    safe = !!u && u.protocol === 'https:' && !u.username && !u.password;           // an address with a name before an "@" would lead somewhere else than it looks
  } catch { /* not an address */ }
  if (!safe) return null;
  return Object.assign(el('a', cls, ...inside), { href: url, target: '_blank', rel: 'noopener noreferrer' });
}
/** The link "Pull request #12" for the pull request that a session opened, or null. */
const prLink = pr => (pr ? outside(pr.url, 'pr', icon('out'), pr.n ? `Pull request #${pr.n}` : 'Pull request') : null);
/** What a session has to do with Jira: a small chip with the ticket that it was started for, and the link to its pull request. Null without both. */
function linksOf(s) {
  const pr = prLink(s.pr), chip = s.ticket ? button('tchip', s.ticket, () => { if (jira) jira.show(s.ticket); }) : null;
  if (chip) chip.title = 'Open this ticket';
  return chip || pr ? el('span', 'links', chip, pr) : null;
}
const now = () => Date.now() + clock;
const many = (n, one, more = `${one}s`) => `${n.toLocaleString('en')} ${n === 1 ? one : more}`;

function span(ms) {
  const m = Math.floor(Math.max(0, ms) / MIN);
  if (m < 1) return 'under 1 min';
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 && h < 10 ? `${h} h ${m % 60} min` : `${h} h`;
  return many(Math.floor(h / 24), 'day');
}
function when(s) {
  const t = span(now() - s.since);
  if (t === 'under 1 min') return s.state === 'working' ? 'Just started' : 'Just now';
  if (s.state === 'needs') return `Waiting ${t}`;
  if (s.state === 'working') return `For ${t}`;
  if (s.state === 'stuck') return `Silent for ${t}`;
  return `${t} ago`;
}
/** The repo or folder that a session works in, unless it is the one at the top of the page. The name of its worktree stands next to it. */
const placeOf = s => (!s.repo ? 'No folder' : s.repo.key === data.repo.key ? '' : s.repo.name);
const treeOf = s => (s.tree ? s.tree.name : '');
const clockTime = ts => new Date(ts).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/** The words above the question or command. */
function reason(s) {
  switch (s.why) {
    case 'permission': return s.verb ? `Wants to ${s.verb.toLowerCase()}` : 'Wants your permission';
    case 'plan': return 'Has a plan for you to approve';
    case 'error': return 'Stopped on an error';
    case 'dialog': return 'Is waiting for you';
    default: return 'Asks you';
  }
}

/** Changes a text only when it is different, so that nothing flickers and selected text stays selected. */
const setText = (e, t) => { if (e.textContent !== t) e.textContent = t; };

/** Shows a number with one span a digit. A digit that changes rolls up or down like a counter. */
function digits(e, text) {
  const old = e.dataset.text;
  if (old === text) return;
  e.dataset.text = text;
  const chars = [...text];
  const shape = s => [...s].map(c => (/\d/.test(c) ? '#' : c)).join('');
  if (old === undefined || shape(old) !== shape(text) || !motionOk()) {
    e.replaceChildren(...chars.map(c => (/\d/.test(c) ? el('span', 'd', el('span', 'n', c)) : el('span', 't', c))));
    return;
  }
  const up = Number(text.replace(/\D/g, '')) >= Number(old.replace(/\D/g, ''));
  chars.forEach((c, i) => {
    const d = e.children[i];
    if (!d.classList.contains('d') || d.firstChild.textContent === c) return;
    d.dataset.old = d.firstChild.textContent;
    d.firstChild.textContent = c;
    d.className = 'd';
    void d.offsetWidth;                 // so that the animation starts again
    d.className = up ? 'd flip' : 'd flip down';
  });
}

// ---------------------------------------------------------------- the board

const fine = matchMedia('(hover: hover) and (pointer: fine)').matches;
const cells = {};
for (const [state, { label }] of Object.entries(STATES)) {
  const num = el('span', 'num roll', '–');
  const sub = el('span', 'sub', '\u00a0');
  const count = button(`count ${state}`, null, () => {
    ui.only = ui.only === state ? '' : state;
    draw(true);
    if (ui.only && narrow()) cells[state].list.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
  count.append(el('span', 'label', el('span', 'badge', icon(state)), label), num, sub,
    el('span', 'chip', el('span', 'long', 'Click again for all'), el('span', 'short', 'Only')), el('span', 'mark', icon(state)));
  if (fine) {
    // The card tilts a little towards the mouse, with a soft shine where it is.
    count.onpointermove = e => {
      if (!motionOk()) return;
      const r = count.getBoundingClientRect(), x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
      count.style.setProperty('--ry', `${((x - .5) * 6).toFixed(2)}deg`);
      count.style.setProperty('--rx', `${((.5 - y) * 6).toFixed(2)}deg`);
      count.style.setProperty('--mx', `${(x * 100).toFixed(1)}%`);
      count.style.setProperty('--my', `${(y * 100).toFixed(1)}%`);
    };
    count.onpointerleave = () => { count.style.setProperty('--rx', '0deg'); count.style.setProperty('--ry', '0deg'); };
  }
  const headNum = el('span', '', '');
  const ul = el('ul', '', ...[0, 1, 2].map(i => { const s = el('li', 'skel'); s.style.animationDelay = `${i * 120}ms`; return s; }));
  const list = el('section', `list ${state}`, el('h2', '', el('span', 'badge', icon(state)), el('span', '', label), headNum), ul);
  list.setAttribute('aria-label', label);
  $('board').append(count, list);
  cells[state] = { num, sub, count, headNum, ul, list, items: new Map() };
}

/** A big number: its digits roll, and a small +1 or −1 floats up beside it. */
function setNum(c, n) {
  const was = c.value;
  c.value = n;
  digits(c.num, String(n));
  if (was === undefined || was === n || !motionOk()) return;
  const d = el('span', 'delta', `${n > was ? '+' : '−'}${Math.abs(n - was)}`);
  d.setAttribute('aria-hidden', 'true');
  d.onanimationend = () => d.remove();
  setTimeout(() => d.remove(), 2000);
  c.count.append(d);
}

/** Why a question cannot be answered here, in a few words. */
function hintOf(s) {
  const there = s.where === 'Terminal' ? 'the terminal' : s.where === 'VS Code' ? 'VS Code' : 'Claude itself';
  if (s.hint === 'setup') return el('span', 'hint', 'You can answer here too. ', button('link', 'Set it up', openReplies));
  return el('span', 'hint', s.hint === 'lost' ? `Claude did not take your reply. Answer it in ${there}.` : `Answer this one in ${there}.`);
}
const sentLine = s => el('span', 'sent', icon('chat'), el('span', '', `You replied: ${s.replied}`));

function item(s) {
  const time = el('span', 'time'), open = () => openSession(s.id);
  const fields = !!s.ask || s.hint === 'setup', links = linksOf(s), parts = fields || !!links;      // a card with fields or links cannot be one big button
  const b = parts ? el('div', 'item') : button('item', null, open);
  if (parts) b.onclick = e => { if (!e.target.closest('form, button, a') && !String(getSelection())) open(); };
  b.append(parts ? button('open', el('span', 'title', s.title), open) : el('span', 'title', s.title));
  if (s.text) {
    const what = el(s.code ? 'code' : 'span', 'what', s.text);
    if (s.code) what.title = s.text.slice(0, 500);
    const say = el(fields ? 'div' : 'span', 'say', s.state === 'needs' ? el('b', '', reason(s)) : null, s.ask && s.ask.questions.length > 1 ? null : what);
    if (s.ask) say.append(cardBox(s));
    else if (s.state === 'needs' && s.options.length) say.append(el('span', 'options', ...s.options.map(o => el('span', '', o))));
    b.append(say);
  }
  const at = placeOf(s), repo = at ? el('span', 'repo', s.away ? `Now in ${at}` : at) : null, tree = s.tree ? el('span', 'tree', treeOf(s)) : null;
  const branch = s.branch ? el('span', 'branch', icon('branch'), el('span', '', s.branch)) : null;
  if (repo) repo.title = s.repo ? s.repo.root : s.folder;
  if (tree) tree.title = `Worktree: ${s.tree.root}`;
  if (branch) branch.title = s.branch;
  if (repo || tree || branch) b.append(el('span', 'meta', repo, tree, branch));
  if (links) b.append(links);
  if (s.replied) b.append(sentLine(s));
  if (s.hint) b.append(hintOf(s));
  const place = s.where === 'Terminal' ? 'terminal' : s.where === 'VS Code' ? 'code' : '';
  b.append(el('span', 'foot', time, el('span', 'where', place ? icon(place) : null, s.where)));
  const li = el('li', '', b);
  li.dataset.id = s.id;
  return { li, time };
}

/** Brings a list up to date without rebuilding what did not change. `parts` holds sessions and { head } or { node } lines. */
function fill(ul, items, parts) {
  const keep = new Set(parts.map(p => p.id)), fresh = !ul.childElementCount;
  // What is gone leaves first. The others then stay where they are, also the one that you are typing in.
  for (const [id, it] of items) if (!keep.has(id)) { it.li.remove(); items.delete(id); }
  let at = ul.firstChild, born = 0;
  for (const p of parts) {
    let node = p.node;
    if (!node) {
      const { since, lastAt, ...look } = p;
      const print = JSON.stringify([look, placeOf(p)]);              // the same session has another card after "Change repo"
      let it = items.get(p.id);
      if (!it || it.print !== print) {
        const next = { ...item(p), print };
        if (fresh) next.li.style.animationDelay = `${Math.min(born++, 12) * 35}ms`;
        if (it) { if (at === it.li) at = next.li; it.li.replaceWith(next.li); }
        items.set(p.id, it = next);
      }
      setText(it.time, when(p));
      node = it.li;
    }
    if (at === node) at = at.nextSibling; else ul.insertBefore(node, at);
  }
  while (at) { const next = at.nextSibling; at.remove(); at = next; }
}

/** Where every session sits on the board now, so that one that moves can slide to its new place. */
const places = () => new Map([...$('board').querySelectorAll('li[data-id]')].map(li => [li.dataset.id, li.getBoundingClientRect()]));
function slide(before) {
  for (const li of $('board').querySelectorAll('li[data-id]')) {
    const a = before.get(li.dataset.id);
    if (!a || !a.width) continue;
    const b = li.getBoundingClientRect();
    if (!b.width) continue;
    const dx = a.left - b.left, dy = a.top - b.top;
    if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
    li.style.animation = 'none';
    li.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], { duration: 480, easing: 'cubic-bezier(.2, .8, .2, 1)' });
  }
}

/** When you follow all repos, the list on the Now page can show one of them. */
const inRepo = s => !(data.repo && data.repo.all) || !ui.repo || (s.repo && s.repo.key === ui.repo);

function draw(moved = false) {
  if (!data || !setup.fits()) return;
  const board = $('board');
  if (board.classList.contains('loading')) {
    board.classList.remove('loading');
    for (const c of Object.values(cells)) c.ul.replaceChildren();
  }
  const before = moved && motionOk() ? places() : null, typing = document.activeElement;
  const asked = new Set(data.sessions.map(s => s.ask && s.ask.key));
  for (const key of boxes.keys()) if (!asked.has(key)) boxes.delete(key);
  const q = ui.find.trim().toLowerCase();
  const match = s => !q || `${s.title} ${placeOf(s)} ${treeOf(s)} ${s.branch} ${s.text} ${s.folder} ${s.where}`.toLowerCase().includes(q);
  const by = { needs: [], working: [], stuck: [], finished: [], quiet: [] };
  const mine = data.sessions.filter(s => inRepo(s) && match(s));
  for (const s of mine) (by[s.state] || by.quiet).push(s);
  const filtered = !!(data.repo.all && ui.repo);
  const more = q ? 0 : filtered ? (data.moreByRepo || {})[ui.repo] || 0 : data.moreFinished;
  const open = by.finished.filter(s => s.open), closed = by.finished.filter(s => !s.open);

  const kinds = { question: 0, permission: 0, plan: 0, error: 0, other: 0 };
  for (const s of by.needs) kinds[s.why === 'asks' ? 'question' : s.why in kinds ? s.why : 'other']++;
  const reasons = Object.entries(kinds).filter(([, n]) => n).map(([k, n]) => (k === 'other' ? `${n} other` : many(n, k)));
  const sub = {
    needs: reasons.join(' · ') || 'Nothing is waiting',
    working: by.working.length ? 'Running now' : 'Nothing is running',
    stuck: 'No activity for 10 minutes',
    finished: `Today: ${open.length} still open · ${closed.length + more} closed`,
  };

  board.classList.toggle('only', !!ui.only);
  for (const state of Object.keys(STATES)) {
    const c = cells[state], list = by[state], n = list.length + (state === 'finished' ? more : 0);
    setNum(c, n);
    setText(c.headNum, String(n));
    c.count.classList.toggle('alive', n > 0);
    setText(c.sub, sub[state]);
    const on = ui.only === state;
    c.count.setAttribute('aria-pressed', String(on));
    c.count.setAttribute('aria-label', `${STATES[state].label}: ${n}. ${on ? 'Show all lists again' : 'Show only these'}`);
    c.list.classList.toggle('on', on);

    const all = on || ui.all[state], max = all ? Infinity : SHOW[state];
    let parts;
    if (state === 'finished' && open.length && closed.length) {
      const some = all ? closed : closed.slice(0, Math.max(3, max - open.length));
      parts = [{ node: head(c, 'open', `Still open (${open.length})`) }, ...open.slice(0, max), { node: head(c, 'closed', `Closed (${closed.length + more})`) }, ...some];
    } else parts = list.slice(0, max);
    const hidden = n - parts.filter(p => p.id).length;
    if (!n) {
      c.empty = c.empty || el('li', 'empty', icon(state), el('span'));
      setText(c.empty.lastChild, q ? `No match in ${STATES[state].label}.` : STATES[state].empty);
      parts = [{ node: c.empty }];
    }
    if (!on && (hidden > more || ui.all[state])) {
      c.more = c.more || button('more', '', () => { ui.all[state] = !ui.all[state]; draw(true); });
      setText(c.more, ui.all[state] ? 'Show fewer' : `Show all ${n - more}`);
      parts.push({ node: c.more });
    }
    fill(c.ul, c.items, parts);
  }
  if (typing.isConnected && typing !== document.activeElement && typing.closest('.reply')) typing.focus({ preventScroll: true });
  if (before) slide(before);
  if (shown) drawAsk(data.sessions.find(s => s.id === shown));

  const total = data.sessions.filter(s => s.open).length;
  const shownOpen = filtered ? mine.filter(s => s.open).length : total;
  const line = [el('b', '', data.repo.name), ` · ${shownOpen}`, el('span', 'long', shownOpen === 1 ? ' session' : ' sessions'), ' open'];
  if ($('summary').textContent !== line.map(x => x.textContent || x).join('')) $('summary').replaceChildren(...line);
  $('summary').title = data.repo.root || (THEIRS ? 'Every repo on their computer' : 'Every repo on this computer');
  const needs = data.sessions.filter(s => s.state === 'needs').length;
  document.title = needs ? `(${needs}) Claude Watch` : 'Claude Watch';
  const face = needs ? 'icon-needs.svg' : 'icon.svg';
  if ($('favicon').getAttribute('href') !== face) $('favicon').setAttribute('href', face);
  drawRepos();
  drawExtras(by.quiet);
  drawUsage();
  if (jira) jira.sessions();
}

let repoList = '';
/** The list of repos on the Now page, only when you follow all of them. */
function drawRepos() {
  $('repo').hidden = !data.repo.all || (page !== 'now' && page !== '');
  if (!data.repo.all) return;
  const repos = new Map();
  for (const s of data.sessions) if (s.repo) repos.set(s.repo.key, s.repo.name);
  if (ui.repo && !repos.has(ui.repo)) repos.set(ui.repo, ui.repo.split('/').pop());
  const names = [...repos].sort((a, b) => a[1].localeCompare(b[1]));
  const print = JSON.stringify(names);
  if (print === repoList) return;
  repoList = print;
  $('repo').replaceChildren(...[['', 'All repos'], ...names].map(([k, n]) => { const o = el('option', '', n); o.value = k; return o; }));
  $('repo').value = ui.repo;
}
$('repo').onchange = () => { ui.repo = $('repo').value; save(); draw(true); };

function head(c, name, text) {
  c[name] = c[name] || el('h3');
  setText(c[name], text);
  return c[name];
}

const extra = { quietItems: new Map(), quiet: el('p'), list: el('ul'), robots: el('p') };
extra.quietText = el('span');
extra.quietMore = button('link', '', () => { ui.quiet = !ui.quiet; draw(); });
extra.quiet.append(extra.quietText, extra.quietMore);
extra.robotText = el('span');
extra.robotMore = button('link', '', () => setAuto(!ui.auto));
extra.robots.append(extra.robotText, extra.robotMore);
$('extras').append(extra.quiet, extra.list, extra.robots);

function drawExtras(quiet) {
  extra.quiet.hidden = !quiet.length;
  setText(extra.quietText, `${many(quiet.length, 'more session')} ${quiet.length === 1 ? 'is' : 'are'} open, with nothing new today.`);
  setText(extra.quietMore, ui.quiet ? 'Hide' : 'Show');
  extra.list.hidden = !ui.quiet || !quiet.length;
  fill(extra.list, extra.quietItems, ui.quiet ? quiet : []);
  extra.robots.hidden = !data.autoToday && !ui.auto;
  setText(extra.robotText, `${many(data.autoToday, 'automatic run')} today, started by scripts and not by you, ${data.autoToday === 1 ? 'is' : 'are'} ${ui.auto ? 'counted above.' : 'not counted above.'}`);
  setText(extra.robotMore, ui.auto ? 'Leave them out' : 'Count them too');
}

/** One card per Claude account. The numbers are live, or the last ones Claude saved on this computer. */
const NO_NUMBERS = {
  asking: 'Asking Claude…',
  missing: 'Claude Code was not found on this computer',
  update: 'Claude Code did not answer. Updating it may help',
  none: 'Claude gave no numbers. Is this account still signed in?',
  later: 'No answer from Claude now. It tries again soon',
};
let usagePrint = '', usageCards = [], shownLimit = null;
const PLAN_LIMITS = new Set(['session', 'five_hour', 'weekly_all', 'seven_day']);      // not the limits for one model, such as Fable
const pctOf = p => (p === null ? '–' : `${p}%`);
const tone = p => (p >= 90 ? ' full' : p >= 75 ? ' high' : '');
function drawUsage() {
  const list = data.usage || [], t = now();
  const cards = list.map(a => {
    const age = a.at ? span(t - a.at) : '', late = !a.at || t - a.at > 15 * MIN;
    return {
      email: a.email || '',
      note: [a.folders.length ? '' : 'Not signed in now', !a.at ? '' : age === 'under 1 min' ? 'Updated just now' : `Updated ${age} ago`, late ? NO_NUMBERS[a.problem] || (a.at ? '' : 'No numbers yet') : ''].filter(Boolean).join(' · '),
      old: late,
      limits: a.limits.filter(l => PLAN_LIMITS.has(l.kind)).map(l => {
        const over = l.resets > 0 && l.resets <= t;       // a new period began after the numbers were saved
        const day = l.resets ? new Date(l.resets).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true }).replace(/\s(?=[ap]m$)/i, '\u00a0') : '';
        const during = /^(session|five_hour)$/.test(l.kind) ? 'last 5 hours' : 'last 7 days';      // what the model rows count
        return { name: l.name, percent: over ? null : l.percent, reset: over ? 'Has reset since then' : day ? `Resets ${day} · in ${span(l.resets - t)}` : '', during, models: over ? [] : l.models || [] };
      }),
    };
  });
  const print = JSON.stringify(cards);
  if (print === usagePrint) return;
  usagePrint = print;
  usageCards = cards;
  $('usage').hidden = !cards.length;
  $('usage').replaceChildren(...cards.map(c => {
    const limits = el('div', 'limits', ...c.limits.map(l => {
      const p = l.percent, parts = l.models.filter(m => m.percent);
      // One piece of the bar per model (its share of the used part), each lighter than the one before. Without a split, one piece.
      const fills = parts.length ? parts.map((m, i) => { const f = el('i'); f.style.width = `${(Math.min(100, p) * m.percent) / 100}%`; f.style.opacity = SHADES[Math.min(i, 3)]; return f; })
        : [el('i')];
      if (!parts.length) fills[0].style.width = `${Math.min(100, p || 0)}%`;
      // A click opens the pop-up with the use of each model.
      const open = button(`limit${tone(p)}`, null, () => { shownLimit = [c.email, l.name]; drawLimit(); if (!$('limitset').open) $('limitset').showModal(); });
      open.setAttribute('aria-haspopup', 'dialog');
      open.title = 'Show the use of each model';
      open.append(el('div', 'limit-head', el('span', '', l.name), el('b', '', pctOf(p))), el('div', 'meter', ...fills), el('small', '', l.reset));
      return open;
    }));
    return el('section', 'account', el('header', '', el('div', '', el('h2', '', 'Claude Usage'), el('p', '', c.email || 'Another account')), el('span', c.old ? 'old' : '', c.note)), c.limits.length ? limits : null);
  }));
  if ($('limitset').open) drawLimit();
}
/** The pop-up of one limit: each model's tokens and its share of what was used. */
function drawLimit() {
  const c = usageCards.find(x => x.email === shownLimit[0]), l = c && c.limits.find(x => x.name === shownLimit[1]);
  if (!l) return $('limitset').close();
  setText($('lim-state'), `${pctOf(l.percent)} used`);
  setText($('lim-title'), l.name);
  setText($('lim-sub'), l.reset);
  $('lim-body').className = `models${tone(l.percent)}`;
  setText($('lim-from'), `This system · ${l.during}`);
  setText($('lim-note'), 'An estimate from the Claude logs on this computer only. Use on claude.ai or another computer is not in it.');
  const rows = l.models.map((m, i) => {
    const dot = el('i', 'dot');
    dot.style.opacity = m.percent ? SHADES[Math.min(i, 3)] : SHADES[3];
    return el('div', 'model', el('span', '', dot, m.model),
      el('span', '', el('span', 'tok', `${tokens(m.tokens || 0)} tokens`), el('b', '', m.percent === null ? '–' : m.percent ? `${m.percent}%` : '<1%')));
  });
  // The total of all models, as the last row.
  if (rows.length) rows.push(el('div', 'model total', el('span', '', 'Total'), el('span', '', el('span', 'tok', `${tokens(l.models.reduce((n, m) => n + (m.tokens || 0), 0))} tokens`), el('b', '', '100%'))));
  $('lim-body').replaceChildren(...(rows.length ? rows : [el('p', '', 'No use of a model was found in the logs on this computer for this period.')]));
}
$('lim-close').onclick = () => $('limitset').close();
$('limitset').onclick = e => { if (e.target === $('limitset')) $('limitset').close(); };
const SHADES = [1, 0.6, 0.38, 0.24];

/** This computer's CPU and RAM on the Statics tab (/api/system): the numbers now and a line each for the last 30 minutes, both 0–100%. */
const SPAN = 30 * MIN, LIVE = 'Live, every 5 s · last 30 minutes';
let sys = null, sysMode = 'cpu';
const sysUi = (() => {
  const plot = svg('svg', { viewBox: '0 0 1000 100', preserveAspectRatio: 'none', 'aria-hidden': 'true' });
  for (const y of [0, 50, 100]) plot.append(svg('line', { x1: 0, x2: 1000, y1: y, y2: y, class: 'grid' }));
  const lines = { cpu: svg('polyline', { class: 'cpu' }), ram: svg('polyline', { class: 'ram' }) };
  const cross = svg('line', { y1: 0, y2: 100, class: 'cross' });
  plot.append(lines.cpu, lines.ram, cross);
  // Each number looks like a limit of the usage card above: name and percent, a bar, a small line under it (a detail left, the 30-minute
  // average and peak right, under the percent).
  const stat = (cls, name) => {
    const v = el('b', '', '–'), sub = el('span'), span = el('span'), fill = el('i');
    return { v, sub, span, fill, box: el('div', `limit ${cls}`, el('div', 'limit-head', el('span', '', el('i', 'dot'), name), v), el('div', 'meter', fill), el('small', 'sys-sub', sub, span)) };
  };
  const cpu = stat('cpu', 'CPU'), ram = stat('ram', 'RAM'), note = el('span', '', LIVE);
  // The switch at the top right: CPU or RAM. Only that one's bar, numbers and graph are shown.
  const modes = el('div', 'ranges small', ...['cpu', 'ram'].map(m => { const b = button('', m.toUpperCase(), () => setSysMode(m)); b.dataset.mode = m; return b; }));
  modes.setAttribute('role', 'group');
  modes.setAttribute('aria-label', 'Show CPU or RAM');
  const peakDot = el('i', 'peak-dot'), peakLabel = el('span', 'peak-label');
  const area = el('div', 'sys-plot', plot, el('span', 'y y100', '100%'), el('span', 'y y50', '50%'), el('span', 'y y0', '0%'), peakDot, peakLabel);
  const stats = el('div', 'sys-stats', cpu.box, ram.box);
  $('system').append(el('header', '', el('h2', '', 'System usage'), el('div', 'sys-head', note, modes)),
    el('div', 'sys-body', stats, el('div', 'sys-chart', area, el('div', 'sys-x', el('span', '', '30 min ago'), el('span', '', 'now')))));
  return { lines, cross, cpu, ram, note, area, modes, stats, peakDot, peakLabel, end: 0 };
})();
setSysMode(sysMode);
const sysX = t => (((t - (sysUi.end - SPAN)) / SPAN) * 1000).toFixed(1);
const gb = n => (n / 2 ** 30).toFixed(1);
const pct = v => (v === null ? '–' : `${Math.round(v)}%`);
const clockHM = t => new Date(t).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

async function loadSystem() {
  try {
    const r = await fetch('api/system', { cache: 'no-store' });
    if (r.ok) { sys = await r.json(); drawSystem(); }
  } catch { /* the banner already says when the server is gone */ }
}

function drawSystem() {
  const list = sys ? sys.samples : [], last = list[list.length - 1];
  $('system').hidden = !last;
  if (!last) return;
  sysUi.end = last.t;
  for (const k of ['cpu', 'ram']) {
    const known = list.filter(s => s[k] !== null);       // a system that tells no CPU times gives null: "–", and no line
    sysUi.lines[k].setAttribute('points', known.map(s => `${sysX(s.t)},${(100 - s[k]).toFixed(1)}`).join(' '));
    setText(sysUi[k].v, pct(last[k]));
    sysUi[k].fill.style.width = `${Math.min(100, last[k] || 0)}%`;
    const avg = known.reduce((n, s) => n + s[k], 0) / known.length, top = known.reduce((a, s) => (s[k] > a[k] ? s : a), known[0]);
    setText(sysUi[k].span, known.length ? `Avg ${Math.round(avg)}% · Peak ${Math.round(top[k])}% at ${clockHM(top.t)}` : '');
  }
  setText(sysUi.cpu.sub, sys.cores ? many(sys.cores, 'core') : '');
  setText(sysUi.ram.sub, `${gb(last.used ?? (sys.total * last.ram) / 100)} of ${gb(sys.total)} GB in use`);      // the bytes of the same reading; from the percent for a server that has not sent them yet
  // The highest reading of what is shown, on the graph itself: a dot with its number.
  const k = sysMode, known = list.filter(s => s[k] !== null);
  for (const e of [sysUi.peakDot, sysUi.peakLabel]) e.style.display = known.length ? '' : 'none';
  sysUi.area.dataset.mode = k;
  if (known.length) {
    const top = known.reduce((a, s) => (s[k] > a[k] ? s : a), known[0]);
    const x = Number(sysX(top.t)) / 10;
    for (const e of [sysUi.peakDot, sysUi.peakLabel]) { e.style.left = `${x}%`; e.style.top = `${100 - top[k]}%`; }
    sysUi.peakLabel.classList.toggle('right', x < 15);      // near the left edge the label goes to the right of the dot
    setText(sysUi.peakLabel, `Peak ${Math.round(top[k])}%`);
  }
}

/** Shows only the CPU or only the RAM of the system card: its bar, its numbers and its graph. */
function setSysMode(m) {
  sysMode = m;
  for (const b of sysUi.modes.children) b.setAttribute('aria-pressed', String(b.dataset.mode === m));
  for (const k of ['cpu', 'ram']) {
    sysUi[k].box.hidden = k !== m;
    sysUi.lines[k].style.display = k === m ? '' : 'none';
  }
  sysUi.stats.classList.add('one');
  drawSystem();
}
// Pointing at the chart shows that moment's numbers in the card's header.
sysUi.area.onpointermove = e => {
  if (!sys || !sys.samples.length) return;
  const r = sysUi.area.getBoundingClientRect(), t = sysUi.end - SPAN + ((e.clientX - r.left) / r.width) * SPAN;
  const s = sys.samples.reduce((a, b) => (Math.abs(b.t - t) < Math.abs(a.t - t) ? b : a));
  sysUi.cross.setAttribute('x1', sysX(s.t));
  sysUi.cross.setAttribute('x2', sysX(s.t));
  sysUi.cross.style.display = 'block';
  setText(sysUi.note, `${new Date(s.t).toLocaleTimeString('en-GB')} · CPU ${pct(s.cpu)} · RAM ${pct(s.ram)}`);
};
sysUi.area.onpointerleave = () => { sysUi.cross.style.display = 'none'; setText(sysUi.note, LIVE); };

function setAuto(on) {
  ui.auto = on;
  save();
  tag = '';
  refresh();
  if (!$('report').hidden) loadReport();
}

// ---------------------------------------------------------------- keeping up to date

/** The small ring next to "Live" fills up until the next check. */
function alive(ok) {
  const live = $('live');
  live.className = ok ? 'live' : 'live off';
  setText($('live-text'), ok ? 'Live' : 'Not connected');
  live.title = ok ? 'Checked just now. It checks again every 3 seconds.' : 'The last check failed.';
  if (ok) { void live.offsetWidth; live.classList.add('tick'); }
}

let mine = '', old = false;    // the files this page was made from, and whether the server has newer ones now
/** After an update the server has a newer page than this one. It loads that one by itself, but never in the middle of a reply, of typing or of a window. */
function renew() {
  const at = document.activeElement, typing = document.hasFocus() && !!at && /^(INPUT|TEXTAREA)$/.test(at.tagName) && !/^(radio|checkbox)$/.test(at.type);
  const begun = (!!data && (data.sessions || []).some(s => s.ask && (drafts.get(s.ask.key) || []).some(d => d.picks.length || d.text.trim()))) || (!!jira && jira.typed());
  if (!typing && !begun && !document.querySelector('dialog[open]')) location.reload();
}

let asking = null;
/** Asks for the news. While an answer is on its way, everybody waits for that one. */
const refresh = () => (asking = asking || askState().finally(() => { asking = null; }));
async function askState() {
  try {
    const r = await fetch(`api/state${ui.auto ? '?auto=1' : ''}`, { headers: tag ? { 'X-Have': tag } : {}, cache: 'no-store' });
    if (!r.ok) throw new Error(await r.text());
    clock = Number(r.headers.get('X-Now')) - Date.now();
    const page = r.headers.get('X-Page');
    if (!mine) mine = page || '';
    old = !!page && page !== mine;
    const changed = r.status !== 204, before = data && data.repo && data.repo.key;
    if (changed) { data = await r.json(); tag = r.headers.get('X-Tag'); }
    if ((data.repo && data.repo.key) !== before) first = true;          // another repo: what waits there already is not news
    lastSeen = Date.now();
    if (!notice) $('banner').hidden = true;
    alive(true);
    draw(changed);
    tell();
    if (old) renew();
  } catch (e) {
    alive(false);
    if (Date.now() - lastSeen > 8000) {
      clearTimeout(notice);
      notice = 0;
      $('banner').className = 'banner bad';
      setText($('banner'), /^(Refused|Can't reach)/.test(e.message) ? e.message
        : `Not connected${lastSeen ? `. These numbers are from ${clockTime(lastSeen)}` : ''}. Is Claude Watch still running? Start it again with ${data && data.windows === false ? 'start.sh' : 'start.bat'}.`);
      $('banner').hidden = false;
    }
  }
}

// ---------------------------------------------------------------- alerts

const told = new Set();
const alertKey = s => `${s.id} ${s.state} ${s.text}`;
let first = true;
function tell() {
  const waiting = data.sessions.filter(s => s.state === 'needs' || s.state === 'stuck');
  const fresh = waiting.filter(s => !told.has(alertKey(s)));
  const quiet = first;
  first = false;
  told.clear();
  for (const s of waiting) told.add(alertKey(s));
  if (quiet || !fresh.length) return;
  if (!document.hidden) for (const s of fresh.slice(0, 3)) toast(s);
  if (ui.alerts !== true) return;                          // with push the message comes from the server, through sw.js
  if (fresh.length > 3) show(`${fresh.length} sessions need you`, fresh.map(s => s.title).join('\n'), null);
  else for (const s of fresh) show(s.state === 'stuck' ? `Possibly stuck: ${s.title}` : `Needs you: ${s.title}`, s.state === 'stuck' ? when(s) : `${reason(s)}: ${s.text}`, s.id);
}
function show(title, body, id) {
  const n = new Notification(title, { body: body.slice(0, 240), icon: 'icon.svg', tag: id || 'many' });
  n.onclick = () => { window.focus(); if (id) openSession(id); n.close(); };
}
/** A small card at the top of the page, for a session that just started to need you. */
function toast(s) {
  const box = $('toasts');
  while (box.childElementCount >= 3) box.firstElementChild.remove();
  const t = el('div', `toast ${s.state}`, el('span', 'badge', icon(s.state)), el('b', '', s.state === 'stuck' ? `Possibly stuck: ${s.title}` : s.title),
    el('span', 'body', s.state === 'stuck' ? when(s) : `${reason(s)}: ${s.text}`), button('open', 'Open', () => { openSession(s.id); gone(); }));
  t.setAttribute('role', 'status');
  const gone = () => { if (!t.isConnected || t.classList.contains('out')) return; clearTimeout(timer); t.classList.add('out'); setTimeout(() => t.remove(), 320); };
  const timer = setTimeout(gone, 9000);
  t.onclick = e => { if (e.target === t || e.target.classList.contains('body') || e.target.tagName === 'B') gone(); };
  box.append(t);
}
function drawAlerts() {
  $('alerts').setAttribute('aria-pressed', String(!!ui.alerts));
  setText($('alerts').querySelector('span'), ui.alerts ? 'Alerts on' : 'Alerts off');
}

// ui.alerts is false, true (a message of this browser, while this page is open) or 'push' (always: also when the page is closed).
async function askPush(body) {
  const r = await fetch('api/push', body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store' } : { cache: 'no-store' });
  if (!r.ok) throw new Error(await r.text());
  return r.json();
}
const APPLE = /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
let refused = false;                                       // did this address refuse sw.js? See tryWorker
/** Why this browser cannot have push here, or '' when it can. */
function noPush() {
  if (THEIRS) return 'Not for another user. Push is for the sessions of this computer.';
  if (!window.isSecureContext || refused) return `Not through this address. Push works through Tailscale: start ${data && data.windows === false ? 'phone.sh' : 'phone.bat'} on the computer and open the address that it shows.`;
  if ('serviceWorker' in navigator && 'PushManager' in window && window.Notification) return '';
  return APPLE ? 'First tap Share, then "Add to Home Screen". Open Claude Watch from there and come back here.' : 'This browser has no push.';
}
/** Starts sw.js, which shows the push messages. An address with a certificate that the browser does not trust refuses it: the port forward. Then push cannot work there. */
async function tryWorker() {
  if (!window.isSecureContext || !('serviceWorker' in navigator)) return null;
  try { const reg = await navigator.serviceWorker.register('sw.js'); refused = false; return reg; } catch { refused = true; return null; }
}
const fromBase64 = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const toBase64 = b => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
/** The push address of this browser, or null. */
async function myPush() {
  if (noPush()) return null;
  const reg = await navigator.serviceWorker.getRegistration();
  return reg ? reg.pushManager.getSubscription() : null;
}
/** Turns push on for this browser: you allow it, sw.js starts, the browser gets a push address, and Claude Watch learns that address. */
async function pushOn() {
  if (await Notification.requestPermission() !== 'granted') throw new Error('Your browser is blocking alerts. Allow notifications for this page and try again.');
  const reg = await tryWorker();
  if (!reg) throw new Error(noPush() || 'This browser has no push.');
  await navigator.serviceWorker.ready;
  const { key } = await askPush({ start: true });
  let sub = await reg.pushManager.getSubscription();
  if (sub && sub.options && sub.options.applicationServerKey && toBase64(sub.options.applicationServerKey) !== key) { await sub.unsubscribe(); sub = null; }     // it was for another Claude Watch
  if (!sub) try { sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: fromBase64(key) }); } catch { throw new Error('This browser did not get a push address. It has no push, or it is offline. Chrome and Safari have push.'); }
  try { await askPush({ add: sub.toJSON() }); } catch (e) { await sub.unsubscribe().catch(() => {}); throw e; }
}
async function pushOff() {
  const sub = await myPush().catch(() => null);
  if (!sub) return;
  await askPush({ remove: sub.endpoint }).catch(() => {});
  await sub.unsubscribe().catch(() => {});
}
/** want is false, true or 'push'. An error says in plain words why it did not work. */
async function setAlerts(want) {
  if (want === ui.alerts) return;
  if (want === 'push') await pushOn();                     // the first push message is the test: "Push is on"
  if (want === true) {
    if (await Notification.requestPermission() !== 'granted') throw new Error('Your browser is blocking alerts. Click the icon left of the web address, allow notifications, and try again.');
    try { show('Alerts are on', 'You will see a message like this when a session needs you.', null); } catch { throw new Error('This browser cannot show such messages.'); }
  }
  if (ui.alerts === 'push') await pushOff();
  ui.alerts = want;
  save();
  drawAlerts();
}
let pushed = { devices: [], mine: '' };                    // the devices with push, only for the computer itself, and which of them this browser is
let choosing = null;                                       // [the choice that is being set], while that takes its time: a new browser can need a minute for its first push address
/** The window "Alerts": three choices, and on the computer the devices that have push. */
function drawAlertSet(wrong = '') {
  const on = !!ui.alerts, busy = !!choosing, shown = busy ? choosing[0] : ui.alerts, warn = el('p', 'p-warn', wrong);
  warn.hidden = !wrong;
  $('a-state').replaceChildren(el('span', 'state', el('i', `p-dot${on && !busy ? ' on' : ''}`), busy ? 'One moment…' : ui.alerts === 'push' ? 'On, always' : on ? 'On, while this page is open' : 'Off'));
  /** Does it. Until it is done every choice waits, also when the window is drawn again or opened again. */
  const during = (value, work) => {
    choosing = [value];
    drawAlertSet();
    const done = wrong => { choosing = null; if ($('alertset').open) return wrong ? drawAlertSet(wrong) : openAlerts(); if (wrong) say(wrong, 'bad'); return undefined; };
    work().then(() => done(''), e => done(e.message || 'That did not work.'));
  };
  const choice = (value, text, hint, off) => {
    const radio = Object.assign(el('input'), { type: 'radio', name: 'alerts', checked: shown === value, disabled: busy || !!off });
    radio.onchange = () => during(value, () => setAlerts(value));
    return el('label', off ? 'pick off' : 'pick', radio, el('b', '', text), el('small', '', off || hint));
  };
  const devices = pushed.devices.map(d => {
    const remove = button('p-btn', 'Remove', () => during(ui.alerts, () => (d.id === pushed.mine ? setAlerts(false) : askPush({ remove: d.id }))));
    remove.disabled = busy;
    return el('div', 'r-folder', el('div', '', el('b', '', d.id === pushed.mine ? `${d.name} (this one)` : d.name),
      el('small', '', el('i', `p-dot${d.failed ? '' : ' on'}`), d.failed || (d.last ? `Last message ${clockTime(d.last)}` : `Since ${clockTime(d.added)}`))), remove);
  });
  $('a-body').replaceChildren(el('p', 'r-lead', 'Claude Watch tells you when a session needs you or looks stuck.'),
    el('div', 'p-box', el('div', 'picks', choice(false, 'Off', 'Only the small card at the top of this page.'),
      choice(true, 'While this page is open', 'A message of this browser. Nothing leaves your computer.', window.Notification ? '' : 'This browser cannot show such messages.'),
      choice('push', 'Always, also when this page is closed', 'A push message. It goes through the push service of your browser (Google or Apple). It is encrypted, so they cannot read it.', noPush())), warn),
    ...(devices.length ? [el('div', 'p-box', el('h3', '', 'Devices with push'), ...devices, el('small', '', 'Every device turned it on itself. Remove one that you lost.'))] : []));
}
async function openAlerts() {
  if (!$('alertset').open) { drawAlertSet(); $('alertset').showModal(); }
  await tryWorker();                                       // so that the third choice says at once when it cannot work here
  try {
    const sub = await myPush().catch(() => null), x = await askPush(sub ? { mine: sub.endpoint } : null);
    pushed = { devices: x.devices || [], mine: x.mine || '' };
  } catch { /* the choices work without the list */ }
  if ($('alertset').open) drawAlertSet();
}
$('alerts').onclick = openAlerts;
$('a-close').onclick = () => $('alertset').close();
$('alertset').onclick = e => { if (e.target === $('alertset')) $('alertset').close(); };
/** At the start: is push still on for this browser? The computer can have removed it, and Claude Watch can be a new one. */
async function checkPush() {
  if (ui.alerts !== 'push') return;
  let on = false;
  try {
    const sub = await myPush();
    if (sub) on = !!(await askPush({ mine: sub.endpoint })).mine;
    if (sub && !on) await sub.unsubscribe().catch(() => {});
  } catch { return; }                                      // not connected now: the next start asks again
  if (on) return;
  ui.alerts = false;
  save();
  drawAlerts();
}
// A click on a push message: sw.js tells the open page which session it was about, or opens the page with #s=<session>.
if ('serviceWorker' in navigator) navigator.serviceWorker.addEventListener('message', e => { const id = e.data && e.data.open; if (typeof id === 'string' && id) openSession(id); });
function openAlerted() {
  const m = /^s=(.+)$/.exec(location.hash.slice(1));
  if (!m) return;
  history.replaceState(null, '', location.pathname + location.search);
  try { openSession(decodeURIComponent(m[1])); } catch { /* not an address of ours */ }
}
let notice = 0;
function say(text, kind = 'info') {
  clearTimeout(notice);
  $('banner').className = `banner ${kind}`;
  setText($('banner'), text);
  $('banner').hidden = false;
  notice = setTimeout(() => { notice = 0; $('banner').hidden = true; }, 9000);
}

// ---------------------------------------------------------------- light and dark colours

const dark = () => document.documentElement.dataset.theme === 'dark';
function drawTheme() {
  const d = dark();
  $('theme').classList.toggle('dark', d);
  $('theme').setAttribute('aria-label', d ? 'Switch to light colours' : 'Switch to dark colours');
  $('theme').title = d ? 'Light colours' : 'Dark colours';
  document.querySelector('meta[name="theme-color"]').content = d ? '#0f1620' : '#e4ecf4';
}
$('theme').onclick = () => {
  ui.theme = dark() ? 'light' : 'dark';
  if (ui.theme === 'light') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = ui.theme;
  save();
  drawTheme();
};

// ---------------------------------------------------------------- your phone, through a port forward

let phoneLast = null, phoneTick = 0;
async function askRemote(body) {
  const r = await fetch('api/remote', body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store' } : { cache: 'no-store' });
  if (!r.ok) throw new Error(r.status === 403 || r.status === 404 ? 'Phone access can only be set up on the computer itself.' : await r.text());
  return r.json();
}
const left = until => { const s = Math.max(0, Math.round((until - now()) / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const tryRemote = body => askRemote(body).then(drawPhone, e => say(e.message, 'bad'));
function drawPhone(s) {
  phoneLast = s;
  clearInterval(phoneTick);
  $('p-state').replaceChildren(el('span', 'state', el('i', `p-dot${s.on ? ' on' : ''}`), s.on ? `On · port ${s.port}` : 'Off'));
  const toggle = button(`p-btn main${s.on ? ' on' : ''}`, s.on ? 'Turn off' : 'Turn on', () => {
    toggle.disabled = true;
    setText(toggle, s.on ? 'Turning off…' : s.certificate ? 'Opening…' : 'Making the certificate…');
    askRemote({ on: !s.on }).then(r => (r.on && !r.code ? askRemote({ code: true }) : r)).then(drawPhone, e => { say(e.message, 'bad'); tryRemote(); });
  });
  const parts = [el('div', 'p-row', el('div', '', el('b', '', 'Let your phone open Claude Watch'),
    el('small', '', s.on ? `A second door is open on every address of this computer, port ${s.port}. Only a phone with a code gets in.` : 'Off. The dashboard can only be opened on this computer, or through Tailscale.')), toggle)];
  if (s.error) parts.push(el('p', 'p-warn', s.error));
  if (s.on) {
    const fresh = button('p-btn', 'New code', () => tryRemote({ code: true }));
    const code = el('div', 'p-code');
    if (s.code) {
      const c = el('b', '', `${s.code.slice(0, 3)} ${s.code.slice(3)}`), t = el('small', '', '');
      const tick = () => {
        if (s.codeUntil <= now()) { clearInterval(phoneTick); setText(c, 'Ran out'); c.classList.add('dim'); setText(t, 'Make a new one.'); } else setText(t, `Good for ${left(s.codeUntil)} and one phone`);
      };
      tick();
      phoneTick = setInterval(tick, 1000);
      code.append(el('div', '', c, t), fresh);
    } else code.append(el('b', 'dim', 'No code right now'), fresh);
    parts.push(el('div', 'p-box', el('h3', '', 'Code for the phone'), code));
    const where = el('div', 'p-box', el('h3', '', 'Where to open it'));
    if (s.addresses.length) where.append(el('p', '', 'On the same Wi-Fi: ', ...s.addresses.map(a => el('span', 'p-addr', `https://${a}:${s.port}`))));
    where.append(el('small', '', `From outside: in your router, forward a port to this computer, port ${s.port}. Then open https://your-public-address:that-port. `
      + 'If your internet provider shares one address between homes (CGNAT), a port forward cannot work from outside; Tailscale still does.'));
    parts.push(where, el('div', 'p-box', el('h3', '', 'On the phone'), el('ol', 'p-steps',
      el('li', '', 'Open the address. The phone warns that it does not know the certificate, because this computer made it itself. Choose to go on anyway, once.'),
      el('li', '', 'Type the 6-digit code. The phone then stays signed in for 90 days.'),
      el('li', '', data && data.windows === false ? `If this computer has a firewall, allow port ${s.port} in it.` : 'If Windows asks about the firewall for Node.js, allow it.'))));
    parts.push(el('div', 'p-row', el('div', '', el('b', '', 'Answer questions from the phone'), el('small', '', 'A phone can only look until you allow more.')), button('p-btn', 'Reply settings', () => { $('phone').close(); openReplies(); })));
    parts.push(el('div', 'p-row', el('div', '', el('b', '', `${many(s.phones, 'phone is', 'phones are')} signed in`), el('small', '', 'Lost a phone? Sign them all out, then pair again.')),
      button('p-btn', 'Sign out all', () => tryRemote({ forget: true }))));
  }
  $('p-body').replaceChildren(...parts);
}
async function openPhone() {
  $('p-body').replaceChildren(el('p', '', 'Loading…'));
  if (!$('phone').open) $('phone').showModal();
  try {
    let s = await askRemote();
    if (s.on && !s.code) s = await askRemote({ code: true });
    drawPhone(s);
  } catch (e) { $('p-body').replaceChildren(el('p', 'p-warn', e.message)); }
  // While the dialog is open, show when a phone has connected.
  const poll = setInterval(async () => {
    if (!$('phone').open) return clearInterval(poll);
    try { const s = await askRemote(); if (phoneLast && (s.phones !== phoneLast.phones || s.on !== phoneLast.on || s.code !== phoneLast.code)) drawPhone(s); } catch { /* next time */ }
  }, 4000);
}
$('phonebtn').onclick = openPhone;
$('p-close').onclick = () => $('phone').close();
$('phone').onclick = e => { if (e.target === $('phone')) $('phone').close(); };
$('phone').onclose = () => clearInterval(phoneTick);
askRemote().then(() => { $('phonebtn').hidden = false; }, () => {});     // the button is only for this computer

// ---------------------------------------------------------------- your reply

const drafts = new Map();      // question -> what you chose and typed so far, for each of its parts
const boxes = new Map();       // question -> the fields on its card. They stay the same while the lists around them change

/** What you can answer right here: a button for each choice, a field for your own words, and Send. */
function replyBox(s, place, sent = () => {}) {
  const { key, questions } = s.ask;
  if (!drafts.has(key)) drafts.set(key, questions.map(() => ({ picks: [], text: '' })));
  if (drafts.size > 60) drafts.delete(drafts.keys().next().value);
  const draft = drafts.get(key), form = el('form', 'reply'), bad = el('p', 'bad'), send = el('button', 'send', 'Send');
  const full = () => draft.every(d => d.picks.length || d.text.trim());
  const check = () => { send.disabled = !full(); bad.hidden = true; };
  const wrong = text => { setText(bad, text); bad.hidden = false; };
  let write;
  questions.forEach((q, i) => {
    const d = draft[i], part = el('div', 'q', questions.length > 1 ? el('p', '', q.text) : null);
    part.setAttribute('role', 'group');
    part.setAttribute('aria-label', q.text);
    const short = q.options.length < 5 && q.options.every(o => !o.more && o.label.length < 13);      // such as Yes and No: side by side
    const picks = q.options.map((o, k) => {
      const input = Object.assign(el('input'), { type: q.multi ? 'checkbox' : 'radio', name: `${place} ${key} ${i}`, checked: d.picks.includes(k) });
      input.onclick = () => {                              // a second click takes the choice back
        d.picks = d.picks.includes(k) ? d.picks.filter(x => x !== k) : q.multi ? [...d.picks, k].sort((x, y) => x - y) : [k];
        input.checked = d.picks.includes(k);
        check();
      };
      return el('label', 'pick', input, el('b', '', o.label), o.more ? el('small', '', o.more) : null);
    });
    if (picks.length) part.append(el('div', short ? 'picks short' : 'picks', ...picks));
    const own = Object.assign(el('textarea'), { rows: 1, value: d.text, maxLength: 20_000, placeholder: q.options.length ? 'Or write your own answer' : 'Write your reply', enterKeyHint: 'send' });
    own.setAttribute('aria-label', own.placeholder);
    const grow = () => { own.style.height = 'auto'; if (own.scrollHeight) own.style.height = `${Math.min(own.scrollHeight + 2, 180)}px`; };
    own.oninput = () => { d.text = own.value; grow(); check(); };
    own.onkeydown = e => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit(); }
      if (e.key === 'Escape' && place === 'card') { e.stopPropagation(); own.blur(); }
    };
    if (d.text) requestAnimationFrame(grow);
    write = el('div', 'write', own);
    part.append(write);
    form.append(part);
  });
  write.append(send);
  bad.setAttribute('role', 'alert');
  form.append(bad);
  check();
  form.onsubmit = async e => {
    e.preventDefault();
    if (form.classList.contains('busy')) return;
    if (!full()) return questions.length > 1 && wrong('Every question needs an answer.');
    const answers = questions.map((q, i) => [draft[i].picks.map(k => q.options[k].label).join(', '), draft[i].text.trim()].filter(Boolean).join('. '));
    form.classList.add('busy');
    send.disabled = bad.hidden = true;
    setText(send, 'Sending…');
    try {
      const r = await fetch('api/reply', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session: s.id, key, answers }), cache: 'no-store' });
      if (!r.ok) throw new Error(await r.text());
      drafts.delete(key);
      const x = data.sessions.find(y => y.id === s.id);
      if (x && x.ask && x.ask.key === key) { delete x.ask; x.replied = answers.join(' · '); }
      tag = '';
      sent();
      draw(true);
      refresh();
    } catch (err) {
      form.classList.remove('busy');
      setText(send, 'Send');
      check();
      wrong(err instanceof TypeError ? 'Not connected. Is Claude Watch still running?' : err.message);
    }
  };
  return form;
}
function cardBox(s) {
  if (!boxes.has(s.ask.key)) boxes.set(s.ask.key, replyBox(s, 'card'));
  return boxes.get(s.ask.key);
}

const HOOKS = { on: ['Ready', 'Remove', 'remove'], off: ['Not set up yet', 'Add', 'add'], old: ['Points to an old place', 'Repair', 'add'], blocked: ['Hooks are turned off in this folder', '', ''], unreadable: ['The settings file cannot be read', '', ''] };
async function askReplies(body) {
  const r = await fetch('api/replies', body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store' } : { cache: 'no-store' });
  if (!r.ok) throw new Error(await r.text());
  return r.json();
}
/** The window "Reply settings": which sessions, and from where. */
function drawReplies(s) {
  const warn = el('p', 'p-warn'), on = s.folders.some(f => f.state === 'on');
  warn.hidden = true;
  const act = body => askReplies(body).then(x => { drawReplies(x); tag = ''; refresh(); }, e => { drawReplies(s); const w = $('r-body').querySelector('.p-warn'); setText(w, e.message); w.hidden = false; });
  $('r-state').replaceChildren(el('span', 'state', el('i', `p-dot${on ? ' on' : ''}`), on ? 'Ready' : 'Not set up yet'));
  const folders = s.folders.map(f => {
    const [state, label, what] = HOOKS[f.state] || HOOKS.unreadable;
    const b = label ? button(`p-btn${what === 'add' ? ' main' : ''}`, label, () => { b.disabled = true; act({ hooks: what, folder: f.folder }); }) : null;
    return el('div', 'r-folder', el('div', '', el('span', 'p-addr', f.folder), el('small', '', el('i', `p-dot${f.state === 'on' ? ' on' : ''}`), state)), b);
  });
  const where = (phone, text, hint) => {
    const radio = Object.assign(el('input'), { type: 'radio', name: 'phone', checked: s.phone === phone });
    radio.onchange = () => act({ phone });
    return el('label', 'pick', radio, el('b', '', text), el('small', '', hint));
  };
  $('r-body').replaceChildren(el('p', 'r-lead', 'When a session asks you something, you answer it on its yellow card. Your reply goes into the same session.'),
    el('div', 'p-box', el('h3', '', 'Which sessions you can answer'), ...folders, warn,
      el('small', '', 'This adds two small hooks to the settings file of that Claude folder, after a backup. They tell Claude Watch about a question and wait for your reply. Your other settings stay as they are.')),
    el('div', 'p-box', el('h3', '', 'Where you can answer'), el('div', 'picks', where(false, 'Only on this computer', 'Your phone can look, but not answer.'),
      where(true, 'Also on my phone', 'Every phone that is signed in can then write to your sessions. Turn it off if you lose one.'))),
    el('div', 'p-box', el('h3', '', 'Commands and plans'), el('small', '', 'They are only shown here. You allow them in Claude itself.')));
}
async function openReplies() {
  $('r-body').replaceChildren(el('p', '', 'Loading…'));
  if (!$('replyset').open) $('replyset').showModal();
  try { drawReplies(await askReplies()); } catch (e) { $('r-body').replaceChildren(el('p', 'p-warn', e.message)); }
}
$('r-close').onclick = () => $('replyset').close();
$('replyset').onclick = e => { if (e.target === $('replyset')) $('replyset').close(); };

const foot = { text: el('span'), more: button('link', 'Reply settings', openReplies), repo: button('link', 'Change repo', () => setup.open(true)) };
foot.more.hidden = foot.repo.hidden = true;                // until we know that this is the computer itself
$('foot').append(foot.text, ' ', foot.more, ' ', foot.repo);
askReplies().then(() => { foot.more.hidden = false; }, () => {});

// ---------------------------------------------------------------- which repo to follow

const SOME = 6;
/** The first start asks this, and "Change repo" asks it again. A phone cannot choose, it only says where to do that. */
const setup = {
  on: false, again: false, busy: false,
  key: '',                 // the repo you clicked
  all: 0, repos: [], history: null, print: '', next: 0,

  /** Is there a repo to show? If not, the question takes the place of the page. */
  fits() {
    setText(foot.text, data.folders.length ? `Watching ${data.folders.join(' and ')}` : 'No Claude folder was found on this computer.');
    foot.repo.hidden = !data.here;
    if (!data.repo && !this.on) this.open(false);
    else if (data.repo && this.on && !this.again && !this.busy) this.close();       // it was chosen in another window
    return !!data.repo;
  },
  open(again) {
    Object.assign(this, { on: true, again, key: again ? data.repo.key : '*', all: 0, history: null, print: '' });
    document.body.classList.add('choosing');
    $('setup').hidden = false;
    $('u-form').hidden = !data.here;
    $('u-cancel').hidden = !again;
    $('u-bad').hidden = true;
    $('u-folder').value = '';
    $('u-folder').placeholder = data.windows ? 'D:\\projects\\shop' : '~/projects/shop';
    $('u-list').replaceChildren(el('p', 'empty', 'Looking for your repos…'));
    if (!data.here) {
      setText($('u-title'), 'No repo is chosen yet');
      setText($('u-lead'), 'Choose the repo on your computer first. Then your sessions show up here.');
    }
    if (!again) setText($('summary'), data.here ? 'Choose a repo to start' : 'Nothing to show yet');
    scrollTo({ top: 0, behavior: 'instant' });
    this.drawGo();
    this.load();
  },
  close() {
    this.on = false;
    document.body.classList.remove('choosing');
    $('setup').hidden = true;
    openPage(location.hash.slice(1));
  },
  /** The list grows while the logs are read for the first time. A slow answer means that the reading is hard work, so then it asks less often. */
  async load() {
    if (!this.on || !data.here || this.busy) return;
    const began = Date.now();
    this.next = Infinity;
    try {
      const r = await fetch('api/repos', { cache: 'no-store' });
      if (!r.ok) throw new Error(await r.text());
      const { repos, history } = await r.json();
      Object.assign(this, { repos, history });
      this.draw();
      this.next = Date.now() + (history.reading ? 5 * (Date.now() - began) : 20_000);
    } catch { this.next = 0; /* the banner already says that there is no connection */ }
  },
  tick() { if (Date.now() >= this.next) this.load(); },
  /** How many are on the page: a few, then all repos and the folders with repos, then also the other folders. Most of those were only used once. */
  sizes() {
    const all = this.repos.length, some = Math.min(SOME, all), repos = this.repos.filter(r => r.isRepo || r.repos).length;
    return [some, repos, all].filter((n, i, a) => !i || (n > some && n > a[i - 1]));
  },
  draw() {
    const h = this.history, sizes = this.sizes(), size = sizes[this.all] || sizes[0], next = sizes[this.all + 1], repos = this.repos.filter(r => r.isRepo || r.repos).length;
    const list = this.repos.filter((r, i) => i < size || r.key === this.key).map(r => {
      const t = r.last ? span(now() - r.last) : '';
      return { ...r, last: t === 'under 1 min' ? 'Just now' : t ? `${t} ago` : '' };
    });
    $('u-reading').hidden = !h.reading;
    if (h.reading) setText($('u-reading'), `Still reading your Claude logs for the first time: ${h.part}% done. More repos can show up here.`);
    const print = JSON.stringify([list, h.reading]);
    if (print === this.print) return;
    this.print = print;
    const had = $('u-list').contains(document.activeElement) ? document.activeElement.value : null;
    const everything = Object.assign(el('input'), { type: 'radio', name: 'repo', value: '*', checked: this.key === '*' });
    everything.onchange = () => { this.key = '*'; $('u-folder').value = ''; $('u-bad').hidden = true; this.drawGo(); };
    $('u-list').replaceChildren(el('label', 'pick all', everything, el('b', '', 'All repos'), el('span', '', ''), el('small', '', 'Every Claude session on this computer'), el('small', '', '')), ...list.map(r => {
      const input = Object.assign(el('input'), { type: 'radio', name: 'repo', value: r.key, checked: r.key === this.key });
      input.onchange = () => { this.key = r.key; $('u-folder').value = ''; $('u-bad').hidden = true; this.drawGo(); };
      const kind = r.repos ? `${r.isRepo ? 'repo' : 'folder'} with ${many(r.repos, 'repo')}` : r.isRepo ? '' : 'folder, not a repo';
      return el('label', 'pick', input, el('b', '', r.name), el('span', '', many(r.sessions, 'session')), el('small', '', kind ? `${r.root} · ${kind}` : r.root), el('small', '', r.last));
    }));
    if (had === '*') everything.focus({ preventScroll: true });
    if (!list.length) $('u-list').append(el('p', 'empty', h.reading ? 'No repo found yet.' : 'No Claude session was found on this computer yet. Start Claude in your repo, or type its folder here.'));
    setText($('u-own'), list.length ? 'Or type a folder' : 'Folder of your repo');
    if (had !== null) for (const i of $('u-list').querySelectorAll('input')) if (i.value === had) i.focus({ preventScroll: true });
    $('u-all').hidden = sizes.length < 2;
    setText($('u-all'), !next ? 'Show fewer' : size === repos ? `Show ${many(next - repos, 'folder that is', 'folders that are')} not ${next - repos === 1 ? 'a repo' : 'repos'}` : `Show all ${next}${this.repos.slice(0, next).every(r => r.isRepo) ? ' repos' : ''}`);
    this.drawGo();
  },
  drawGo() {
    const typed = $('u-folder').value.trim(), r = this.key === '*' ? { name: 'all repos' } : this.repos.find(x => x.key === this.key), same = this.again && this.key === data.repo.key;
    if (typed) for (const i of $('u-list').querySelectorAll('input')) i.checked = false;
    setText($('u-go'), this.busy ? 'One moment…' : typed ? 'Follow this folder' : r ? `Follow ${r.name}` : 'Follow');
    $('u-go').disabled = this.busy || !(typed || (r && !same));
  },
  async send() {
    const folder = $('u-folder').value.trim(), body = folder ? { folder } : { key: this.key };
    $('u-bad').hidden = this.busy = true;
    this.drawGo();
    try {
      const r = await fetch('api/repo', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store' });
      if (!r.ok) throw new Error(await r.text());
      const { repo } = await r.json();
      await asking;                                        // an answer that was on its way is about the old repo
      tag = '';
      await refresh();
      $('report').classList.add('old');
      if (data.repo && data.repo.key === repo.key) this.close();
    } catch (e) {
      setText($('u-bad'), e instanceof TypeError ? 'Not connected. Is Claude Watch still running?' : e.message);
      $('u-bad').hidden = false;
    }
    this.busy = false;
    this.drawGo();
  },
};
$('u-form').onsubmit = e => { e.preventDefault(); if (!$('u-go').disabled) setup.send(); };
$('u-folder').oninput = () => { setup.key = ''; $('u-bad').hidden = true; setup.drawGo(); };
$('u-all').onclick = () => { setup.all = (setup.all + 1) % setup.sizes().length; setup.draw(); };
$('u-cancel').onclick = () => setup.close();

// ---------------------------------------------------------------- one session

/** Claude writes Markdown. This shows the common parts of it with real elements, never as HTML. */
function formatted(text) {
  const box = el('div', 'said');
  const inline = (node, s) => {
    for (const part of s.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '$1').split(/(`[^`]+`|\*\*[^*]+\*\*)/)) {
      if (/^`[^`]+`$/.test(part)) node.append(el('code', '', part.slice(1, -1)));
      else if (/^\*\*[^*]+\*\*$/.test(part)) node.append(el('strong', '', part.slice(2, -2)));
      else if (part) node.append(part);
    }
    return node;
  };
  let pre = null, grid = false;
  for (const line of text.split('\n')) {
    if (/^\s*```/.test(line)) { pre = pre && !grid ? null : box.appendChild(el('pre')); grid = false; continue; }
    if (pre && !grid) { pre.append(`${line}\n`); continue; }
    if (/^\s*\|/.test(line)) {
      if (!grid) { pre = box.appendChild(el('pre', 'grid')); grid = true; }
      pre.append(`${line.trim()}\n`);
      continue;
    }
    if (grid) { pre = null; grid = false; }
    if (!line.trim() || /^\s*(-{3,}|\*{3,})\s*$/.test(line)) continue;
    const h = /^#{1,6}\s+(.*)/.exec(line);
    const li = /^(\s*)([-*•]|\d+[.)])\s+(.*)/.exec(line);
    if (li) {
      const p = inline(el('p', /\d/.test(li[2]) ? 'bullet num' : 'bullet', el('i', '', /\d/.test(li[2]) ? li[2] : '•')), li[3]);
      if (li[1].length) p.style.marginLeft = `${Math.min(li[1].length, 8) * 7}px`;
      box.append(p);
    } else box.append(inline(el('p', h ? 'head' : ''), h ? h[1] : line));
  }
  return box;
}

let shown = '';
/** The yellow part of the window: the question, and where you answer it. It follows the session while the window is open. */
const askPart = { node: el('div', 'said ask'), print: '' };
function drawAsk(s) {
  const asks = s && s.state === 'needs';
  const print = JSON.stringify(asks ? [s.id, s.why, s.text, s.ask && s.ask.key, s.replied, s.hint] : [s && s.id, 'over']);
  if (print === askPart.print) return;
  askPart.print = print;
  if (!asks) return askPart.node.replaceChildren(el('p', '', 'Claude is not waiting for this any more.'));
  askPart.node.replaceChildren(...[s.ask && s.ask.questions.length > 1 ? null : s.code ? el('pre', '', s.text) : el('p', '', s.text),
    s.ask ? replyBox(s, 'window', () => $('session').close()) : s.options.length ? el('div', 'options', ...s.options.map(o => el('span', '', o))) : null,
    s.replied ? sentLine(s) : null, s.hint ? hintOf(s) : null].filter(Boolean));
}

async function openSession(id) {
  shown = id;
  const s = data.sessions.find(x => x.id === id);
  if (!s) return;
  const state = STATES[s.state] ? s.state : 'quiet';
  const label = state === 'quiet' ? 'Open, nothing new today' : s.state === 'finished' && !s.open ? 'Finished and closed' : STATES[state].label;
  $('s-state').replaceChildren(el('span', `state ${state}`, el('span', 'badge', icon(state === 'quiet' ? 'finished' : state)), `${label} · ${when(s)}`));
  setText($('s-title'), s.title);
  const facts = el('dl', 'facts');
  const fact = (k, v, copy) => {
    if (!v) return;
    const dd = el('dd', '', v);
    if (copy && navigator.clipboard) {
      const b = button('copy', 'Copy', () => navigator.clipboard.writeText(v).then(() => { setText(b, 'Copied'); setTimeout(() => setText(b, 'Copy'), 1500); }, () => say('Could not copy it.', 'bad')));
      dd.append(b);
    }
    facts.append(el('dt', '', k), dd);
  };
  fact(s.repo && s.repo.isRepo && !s.away ? 'Repo' : 'Now in', placeOf(s));
  fact('Worktree', treeOf(s));
  fact('Branch', s.branch);
  fact('Folder', s.folder, true);
  fact('Where', s.where);
  fact('Model', s.model);
  fact('Opened', s.startedAt ? clockTime(s.startedAt) : '');
  const body = $('s-body'), loading = el('h3', '', 'Loading…');
  const part = (title, at, node) => [el('h3', '', title, at ? el('small', '', clockTime(at)) : null), node];
  const top = [facts, linksOf(s)].filter(Boolean);
  if (s.state === 'needs' && s.why !== 'error') {
    askPart.print = '';
    drawAsk(s);
    top.push(...part(reason(s), 0, askPart.node));
  }
  body.replaceChildren(...top, loading);
  if (!$('session').open) $('session').showModal();
  $('session').scrollTop = 0;
  let d;
  try {
    const r = await fetch(`api/session?id=${encodeURIComponent(id)}`, { cache: 'no-store' });
    if (!r.ok) throw new Error(await r.text());
    d = await r.json();
  } catch (e) { setText(loading, e.message); return; }
  if (shown !== id) return;
  const parts = [];
  if (d.error) parts.push(...part('Error', 0, el('div', 'said bad', d.error)));
  parts.push(...part('Your last request', d.request && d.request.at, el('div', 'said you', d.request ? d.request.text : 'Nothing found.')));
  parts.push(...part("Claude's last reply", d.reply && d.reply.at, d.reply ? formatted(d.reply.text) : el('div', 'said', 'No reply yet.')));
  loading.replaceWith(...parts);                             // the part above stays, you may be typing in it already
}
$('s-close').onclick = () => $('session').close();
$('session').onclick = e => { if (e.target === $('session')) $('session').close(); };
$('session').onclose = () => {
  const s = data && data.sessions.find(x => x.id === shown), it = cells.needs.items.get(shown);
  shown = '';
  if (s && s.ask && it) { boxes.delete(s.ask.key); it.print = ''; draw(); }        // what you typed in the window is on the card too
};

// ---------------------------------------------------------------- report

const short = n => {
  for (const [size, unit] of [[1e9, 'B'], [1e6, 'M'], [1e3, 'K']]) if (n >= size) return [(n / size).toFixed(n / size < 10 ? 1 : 0), unit];
  return [String(n), ''];
};
const tokens = n => short(n).join(' ').trim();
const hours = ms => { const m = Math.round(ms / MIN), h = Math.floor(m / 60), r = m % 60; return m < 60 ? [String(m), 'min'] : m < 600 && r ? [String(h), `h ${r} min`] : [Math.round(m / 60).toLocaleString('en'), 'h']; };
const money = n => (n >= 100 ? `$${Math.round(n).toLocaleString('en')}` : `$${n.toFixed(2)}`);

for (const [range, label] of Object.entries(RANGES)) {
  const b = button('', label, () => { ui.range = range; ui.rows = false; save(); loadReport(); });
  b.dataset.range = range;
  $('ranges').append(b);
}
for (const [metric, label] of Object.entries(METRICS)) {
  const b = button('', label, () => { ui.metric = metric; save(); drawChart(); });
  b.dataset.metric = metric;
  $('metrics').append(b);
}

async function loadReport() {
  const range = ui.range, auto = ui.auto;
  for (const b of $('ranges').children) b.setAttribute('aria-pressed', String(b.dataset.range === range));
  $('csv').href = `api/report.csv?range=${range}${auto ? '&auto=1' : ''}`;
  try {
    const r = await fetch(`api/report?range=${range}${auto ? '&auto=1' : ''}`, { cache: 'no-store' });
    if (!r.ok) throw new Error(await r.text());
    const next = await r.json();
    if (range !== ui.range || auto !== ui.auto || !data || !data.repo || next.repo !== data.repo.key) return;
    report = next;
    drawReport();
  } catch { /* the banner already says that there is no connection */ }
}

const readText = el('span'), readBar = el('i');
$('reading').append(readText, readBar);

const tiles = {};
for (const [key, name] of [['sessions', 'Sessions'], ['ms', 'Working time'], ['tokens', 'Tokens'], ['cost', 'Estimated cost']]) {
  const v = el('span', 'v roll'), unit = el('small'), note = el('em');
  $('tiles').append(el('div', 'tile', el('span', '', name), el('strong', '', v, unit), note));
  tiles[key] = { v, unit, note };
}
const tile = (key, [big, unit = ''], note) => { digits(tiles[key].v, big); setText(tiles[key].unit, unit); setText(tiles[key].note, note); };

const ROWS = 12;
$('rows').onclick = () => { ui.rows = !ui.rows; drawReport(); };

const COLUMNS = [
  ['Worktree', '', 'name'], ['Trend', '', ''], ['Needs you', 'needs', 'needs'], ['Working', 'working', 'working'], ['Stuck', 'stuck', 'stuck'], ['Finished', 'finished', 'finished'],
  ['Sessions', '', 'sessions'], ['Working time', '', 'ms', 'Time'], ['Tokens', '', 'tokens'], ['Estimated cost', '', 'cost', 'Est. cost'],
];

/** A tiny bar chart of one line of the table, over the same bars as the big chart. */
function spark(values) {
  const n = values.length, w = 72, h = 22, max = Math.max(...values, 1), gap = n > 40 ? 0 : 1, bw = (w - gap * (n - 1)) / n;
  const s = svg('svg', { viewBox: `0 0 ${w} ${h}`, class: 'spark', 'aria-hidden': 'true' });
  values.forEach((v, i) => {
    const bh = v ? Math.max(1.5, (v / max) * h) : 1;
    s.append(svg('rect', { x: (i * (bw + gap)).toFixed(2), y: (h - bh).toFixed(2), width: Math.max(bw, .5).toFixed(2), height: bh.toFixed(2), rx: Math.min(1.5, bw / 2).toFixed(2), class: v ? '' : 'z' }));
  });
  return s;
}

function drawReport() {
  $('report').classList.remove('old');
  const t = report.total, h = report.history;
  const order = ['today', '7d', '30d', 'all'];
  const part = h.reading && order.indexOf(h.ready) <= order.indexOf(report.range) && h.ready !== 'all';
  const sorting = !part && typeof h.sorting === 'number';
  $('reading').hidden = !part && !sorting && !h.error;
  setText(readText, h.error ? `History has stopped: ${h.error}` : sorting ? `Looking for worktrees in your older logs, only this once: ${h.sorting}% done. Until then their work is in the line "Main folder". The total is complete.`
    : `Still reading your logs for the first time: ${h.part}% done. These numbers will go up until it is finished.`);
  readBar.style.width = h.error ? '0' : `${sorting ? h.sorting : h.part}%`;

  tile('sessions', [t.sessions.toLocaleString('en')], report.autoRuns.included ? 'With automatic runs' : 'Opened by you');
  tile('ms', hours(t.ms), 'All sessions added up');
  tile('tokens', short(t.tokens), 'Most are cheap cache reads');
  tile('cost', [money(t.cost)], 'API list prices, not your bill');
  drawChart();

  const top = { ms: Math.max(...report.rows.map(r => r.ms), 1), tokens: Math.max(...report.rows.map(r => r.tokens), 1), cost: Math.max(...report.rows.map(r => r.cost), 0.01) };
  const line = (r, sum) => {
    const name = el('td', '', r.name);
    name.title = r.root;
    if (report.many && !sum && (r.away || !r.isRepo)) name.append(el('small', '', r.away ? `outside ${data.repo.name}` : 'folder, not a repo'));
    const trend = el('td', 'spark', sum ? null : spark(r.series.ms));
    const n = (v, i) => { const c = el('td', v ? '' : 'zero', i === 2 && v ? el('mark', '', String(v)) : v.toLocaleString('en')); c.dataset.label = COLUMNS[i][0]; return c; };
    const text = (v, i, key, tip) => {
      const c = el('td', '', v);
      c.dataset.label = COLUMNS[i][3] || COLUMNS[i][0];
      if (tip) c.title = tip;
      if (!sum) { const s = el('span', 'share'); s.style.width = `${Math.max(1, (r[key] / top[key]) * 100)}%`; c.append(s); }
      return c;
    };
    const detail = `New input ${tokens(r.tin)}, saved to cache ${tokens(r.w5 + r.w1)}, read from cache ${tokens(r.read)}, output ${tokens(r.out)}`;
    return el('tr', '', name, trend, n(r.needs, 2), n(r.working, 3), n(r.stuck, 4), n(r.finished, 5), n(r.sessions, 6), text(hours(r.ms).join(' '), 7, 'ms'), text(tokens(r.tokens), 8, 'tokens', detail), text(money(r.cost), 9, 'cost'));
  };
  const headRow = el('tr', '', ...COLUMNS.map(([name, state, key]) => {
    const label = key === 'name' && report.many ? 'Repo' : name;
    const th = el('th', key ? '' : 'spark');
    th.scope = 'col';
    if (state) { const i = el('i'); i.style.setProperty('--c', `var(--${state})`); th.append(i); }
    if (!key) { th.append(label); return th; }
    th.append(button('', label, () => { if (ui.sort === key) ui.desc = !ui.desc; else { ui.sort = key; ui.desc = key !== 'name'; } save(); drawReport(); }));
    if (ui.sort === key) th.setAttribute('aria-sort', ui.desc ? 'descending' : 'ascending');
    return th;
  }));
  const dir = ui.desc ? -1 : 1, k = ui.sort;
  const rows = [...report.rows].sort((a, b) => (k === 'name' ? a.name.localeCompare(b.name) : a[k] - b[k]) * dir || b.cost - a.cost || b.ms - a.ms);
  const some = ui.rows ? rows : rows.slice(0, ROWS);
  $('table').replaceChildren(el('thead', '', headRow), el('tbody', '', ...some.map(r => line(r))), el('tfoot', '', line({ ...t, name: 'Total', root: '' }, true)));
  $('table').parentElement.hidden = report.rows.length < 2;           // one line would only repeat the total
  $('rows').hidden = report.rows.length <= ROWS;
  setText($('rows'), ui.rows ? 'Show fewer' : `Show all ${report.rows.length} ${report.many ? 'repos and folders' : 'worktrees'}`);

  const a = report.autoRuns;
  const notes = [
    el('p', '', el('strong', '', 'The cost is an estimate, not your real bill.'), ` It is what these tokens would cost at Anthropic's API list prices, checked on ${report.pricesChecked}. If you have a Claude plan, you pay the plan's price instead.`),
  ];
  if (report.rows.length > 1) notes.push(el('p', '', `Needs you, Working and Stuck show this moment. The other columns are for the period you chose. A session that worked in two ${report.many ? 'repos' : 'worktrees'} is in both lines, but only once in the total. Click a column name to sort by it.`));
  if (a.sessions) {
    notes.splice(1, 0, el('p', '', `${many(a.sessions, 'automatic run')}, started by scripts and not by you, ${a.sessions === 1 ? 'is' : 'are'} ${a.included ? 'included' : 'not included'}: ${tokens(a.tokens)} tokens, about ${money(a.cost)}. `,
      button('link', a.included ? 'Leave them out' : 'Include them', () => setAuto(!ui.auto))));
  }
  if (report.unknownModels.length) notes.push(el('p', '', `No price known for ${report.unknownModels.join(', ')}, so its cost is not in the estimate. Add it to prices.js.`));
  $('notes').replaceChildren(...notes);
}

// ---------------------------------------------------------------- the chart

const plot = { key: '', bars: [], grid: el('div', 'grid'), box: el('div', 'bars'), x: el('div', 'x'), tip: el('div', 'tip') };
$('plot').append(plot.grid, plot.box, plot.x);
plot.box.append(plot.tip);
plot.box.onpointerleave = () => plot.tip.classList.remove('show');

/** A round step for the lines of the chart: whole minutes and hours for time, 1 2 5 10 for the rest. */
function step(x, metric) {
  if (!x) return 0;
  if (metric === 'ms') {
    const steps = [MIN, 2 * MIN, 5 * MIN, 10 * MIN, 15 * MIN, 30 * MIN, HOUR, 2 * HOUR, 3 * HOUR, 4 * HOUR, 6 * HOUR, 8 * HOUR, 12 * HOUR, 24 * HOUR];
    for (const s of steps) if (s >= x) return s;
    return Math.ceil(x / (24 * HOUR)) * 24 * HOUR;
  }
  const p = 10 ** Math.floor(Math.log10(x)), f = x / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
}
const monthName = ts => new Date(ts).toLocaleDateString('en-GB', { month: 'short', year: 'numeric' });

function drawChart() {
  if (!report) return;
  const { unit, t0 } = report.series, series = report.total.series;
  const metric = unit === 'hour' || !series[ui.metric] ? 'ms' : ui.metric;
  $('metrics').hidden = unit === 'hour';
  for (const b of $('metrics').children) b.setAttribute('aria-pressed', String(b.dataset.metric === metric));
  const values = series[metric];
  const fmt = metric === 'ms' ? v => hours(v).join(' ') : metric === 'cost' ? money : tokens;
  const label = i => (unit === 'hour' ? `${String(i).padStart(2, '0')}:00` : unit === 'day'
    ? new Date(t0[i]).toLocaleDateString('en-GB', t0.length > 7 ? { day: 'numeric', month: 'short' } : { weekday: 'short', day: 'numeric' }) : monthName(t0[i]));
  const names = { ms: 'Working time', cost: 'Estimated cost', tokens: 'Tokens' };
  setText($('chart-title'), `${names[metric]} by ${unit}`);
  setText($('chart-note'), unit === 'hour' ? 'Today, hour by hour' : unit === 'day' ? `The last ${t0.length} days` : `Every month since ${monthName(t0[0])}`);
  const max = Math.max(...values, 0), one = step(max / 3, metric), top = one * 3;
  plot.grid.replaceChildren(...[3, 2, 1].map(i => { const g = el('i'); g.dataset.v = top ? fmt(one * i) : ''; return g; }));

  const key = `${unit}|${t0.length}|${t0[0]}`;
  if (plot.key !== key) {
    plot.key = key;
    plot.bars = t0.map((t, i) => {
      const b = el('div', 'bar', el('i'));
      b.firstChild.style.animationDelay = `${Math.min(i, 30) * 18}ms`;
      b.onpointerenter = b.onpointerdown = () => {
        for (const o of plot.bars) o.classList.toggle('on', o === b);
        setText(plot.tip, `${label(i)} · ${plot.fmt(plot.values[i])}`);
        plot.tip.style.left = `${((i + .5) / t0.length) * 100}%`;
        plot.tip.classList.add('show');
      };
      return b;
    });
    plot.box.replaceChildren(...plot.bars, plot.tip);
    const every = unit === 'hour' ? 6 : unit === 'day' ? (t0.length > 7 ? 5 : 1) : t0.length > 12 ? 3 : 1;
    plot.x.replaceChildren(...t0.map((t, i) => { if (i % every) return null; const x = el('span', '', label(i)); x.style.left = `${((i + .5) / t0.length) * 100}%`; return x; }).filter(Boolean));
  }
  plot.values = values;
  plot.fmt = fmt;
  const at = now();
  const nowI = t0.findLastIndex(t => t <= at);
  plot.bars.forEach((b, i) => {
    const v = values[i];
    b.firstChild.style.setProperty('--h', `${top ? Math.max(0, (v / top) * 100) : 0}%`);
    b.classList.toggle('zero', !v);
    b.classList.toggle('now', i === nowI);
    b.classList.toggle('future', i > nowI);
  });
  $('plot').setAttribute('aria-label', `${names[metric]} by ${unit}: ${values.map((v, i) => `${label(i)} ${fmt(v)}`).join(', ')}`);
}

// ---------------------------------------------------------------- videos
// An MP4 is uploaded to Claude Watch on this computer. There video.js cuts it into pictures and speech (Whisper, here) and your own
// Claude Code reads every picture and puts everything into one report. A Google Drive link (shared as "Anyone with the link") is
// downloaded by Claude Watch itself (drive.js, 2026-12-31) and then goes on like an upload.

const VSTEP = { upload: 'Upload', prepare: 'Frames & speech', look: 'Claude reads frames', combine: 'Report' };
const VSTATE = { downloading: 'Downloading', uploading: 'Uploading', queued: 'Waiting', running: 'Working', done: 'Done', error: 'Problem', stopped: 'Stopped' };
let vpick = null;                        // the file chosen now, before "Process video"
let vmode = 'file';
let vserver = [];                        // the jobs Claude Watch has
let vroot = '';                          // the folder where Claude Watch keeps them
const vsending = [];                     // uploads on their way: { key, name, info, sent, total, error }

function bytes(n) {
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i && n < 10 ? 1 : 0)} ${u[i]}`;
}
function clockLen(sec) {
  if (!Number.isFinite(sec)) return '';
  const s = Math.round(sec), h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, r = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`;
}

/** The file id in a Google Drive link, or the reason it is not one. */
function driveLink(text) {
  const t = text.trim();
  if (!t) return { problem: '' };
  let u;
  try { u = new URL(t); } catch { return { problem: 'That is not a link. Paste the whole address, starting with https://' }; }
  if (!/^(drive|docs|drive\.usercontent)\.google\.com$/.test(u.hostname)) return { problem: 'That is not a Google Drive link.' };
  if (/\/folders\//.test(u.pathname)) return { problem: 'That is a folder. Share the video file itself, not the folder.' };
  const id = (/\/file\/d\/([\w-]{20,})/.exec(u.pathname) || [])[1] || (/^[\w-]{20,}$/.test(u.searchParams.get('id') || '') ? u.searchParams.get('id') : '');
  return id ? { id, url: t } : { problem: 'No video found in this link. In Drive use Share → Copy link on the video.' };
}

function vError(text) { setText($('verror'), text); $('verror').hidden = !text; }
function vReady() {
  const ok = vmode === 'file' ? !!vpick : !!driveLink($('vlink').value).id;
  $('vprocess').disabled = !ok;
}

function vMode(mode) {
  vmode = mode;
  for (const b of $('vmode').querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
  $('vfile-pane').hidden = mode !== 'file';
  $('vdrive-pane').hidden = mode !== 'drive';
  vError(mode === 'drive' ? driveLink($('vlink').value).problem || '' : '');
  vReady();
}

function vPick(file) {
  vError('');
  if (!file) return;
  if (!/\.mp4$/i.test(file.name) && file.type !== 'video/mp4') { vError(`“${file.name}” is not an MP4 video. Please choose an .mp4 file.`); return; }
  vClear();
  vpick = { file, url: URL.createObjectURL(file), duration: NaN };
  const v = $('vpreview');
  v.onloadedmetadata = () => { vpick.duration = v.duration; vInfo(); };
  v.onerror = () => setText($('vinfo'), `${bytes(file.size)} · this browser cannot preview it`);
  v.src = vpick.url;
  setText($('vname'), file.name);
  vInfo();
  $('vdrop').hidden = true;
  $('vpicked').hidden = false;
  vReady();
}
function vInfo() {
  if (!vpick) return;
  setText($('vinfo'), [bytes(vpick.file.size), clockLen(vpick.duration), 'MP4'].filter(Boolean).join(' · '));
}
function vClear() {
  if (vpick) URL.revokeObjectURL(vpick.url);
  vpick = null;
  $('vpreview').removeAttribute('src');
  $('vpreview').load();
  $('vfile').value = '';
  $('vdrop').hidden = false;
  $('vpicked').hidden = true;
  vReady();
}

/** Sends the file to Claude Watch, with progress. XMLHttpRequest, because fetch cannot tell how much of an upload is sent. */
function vUpload(file, info) {
  const up = { key: `u${Date.now()}`, name: file.name, info, sent: 0, total: file.size, error: '' };
  vsending.unshift(up);
  const x = new XMLHttpRequest();
  x.open('POST', `api/videos/upload?name=${encodeURIComponent(file.name)}`);
  x.setRequestHeader('Content-Type', 'video/mp4');
  x.upload.onprogress = e => { up.sent = e.loaded; up.total = e.total || file.size; vDraw(); };
  x.onload = async () => {
    if (x.status === 200) { vsending.splice(vsending.indexOf(up), 1); await loadVideos(); } else up.error = x.responseText || `The upload failed (${x.status}).`;
    vDraw();
  };
  x.onerror = () => { up.error = 'The upload failed. Is Claude Watch still running?'; vDraw(); };
  x.send(file);
  vDraw();
}

function vAdd() {
  if (vmode === 'file') {
    if (!vpick) return;
    vUpload(vpick.file, $('vinfo').textContent);
    vClear();
  } else {
    const d = driveLink($('vlink').value);
    if (!d.id) return;
    vDrive(d.url);
  }
  vDraw();
}

/** Hands a Drive link to Claude Watch, which downloads the video itself. */
async function vDrive(link) {
  $('vprocess').disabled = true;
  try {
    const r = await fetch('api/videos/drive', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ link }) });
    if (!r.ok) { vError((await r.text()) || 'Claude Watch did not take the link.'); vReady(); return; }
    $('vlink').value = '';
    vError('');
  } catch { vError('Claude Watch did not answer. Is it still running?'); }
  vReady();
  loadVideos();
}

async function loadVideos() {
  try {
    const r = await fetch('api/videos', { cache: 'no-store' });
    if (r.ok) { const d = await r.json(); vserver = d.videos; vroot = d.folder || ''; }
  } catch { /* the next tick tries again */ }
  vDraw();
}

/** One row: icon, name, line under it, the steps, a progress bar, the state and the remove button. */
function vRow({ kind, name, sub, steps, pct, note, problem, state, stateCls, actions, remove }) {
  const meta = el('div', 'vmeta', el('strong', '', name), sub ? el('span', '', sub) : null, steps || null);
  if (pct !== null && pct !== undefined) {
    const bar = el('div', 'vbar'), fill = el('i');
    fill.style.width = `${Math.max(2, Math.min(100, pct))}%`;
    bar.append(fill);
    meta.append(bar);
  }
  if (note) meta.append(el('span', 'vnote2', note));
  if (problem) meta.append(el('span', 'vproblem', problem));
  if (actions) meta.append(actions);
  const parts = [el('span', `vicon ${kind}`, icon(kind === 'drive' ? 'link' : 'video')), meta, el('span', `vstate ${stateCls || ''}`, state)];
  if (remove) parts.push(remove);
  return el('li', 'vitem', ...parts);
}
function vRemove(label, act) {
  const b = button('close', icon('close'), act);
  b.setAttribute('aria-label', label);
  return b;
}
function vSteps(j) {
  const at = j.steps.indexOf(j.step);
  return el('ol', 'vsteps', ...j.steps.map((s, i) => {
    const done = j.state === 'done' || i < at;
    const now = !done && i === at && (j.state === 'running' || j.state === 'uploading' || j.state === 'downloading');
    return el('li', done ? 'done' : now ? 'next' : j.state === 'error' && i === at ? 'bad' : '', VSTEP[s] || s);
  }));
}
function vLink(id, kind, text) {
  const a = el('a', 'vdl', text);
  a.href = `api/videos/file?id=${encodeURIComponent(id)}&kind=${kind}`;
  a.download = '';
  return a;
}

function vDraw() {
  if (vroot) { setText($('vsaved'), `Videos are kept on this computer, in ${vroot}`); $('vsaved').hidden = false; }
  const rows = [];
  for (const u of vsending) {
    rows.push(vRow({
      kind: 'file', name: u.name, sub: u.info, pct: u.error ? null : (u.sent / (u.total || 1)) * 100,
      note: u.error ? '' : `Uploading to Claude Watch: ${bytes(u.sent)} of ${bytes(u.total)}`, problem: u.error,
      state: u.error ? 'Problem' : 'Uploading', stateCls: u.error ? 'bad' : 'busy',
      remove: u.error ? vRemove(`Remove ${u.name}`, () => { vsending.splice(vsending.indexOf(u), 1); vDraw(); }) : null,
    }));
  }
  for (const j of vserver) {
    const facts = [bytes(j.size), clockLen(j.duration), j.frames ? many(j.frames, 'picture') : '', j.segments ? many(j.segments, 'spoken part') : '', j.speakers ? many(j.speakers, 'speaker') : ''].filter(Boolean).join(' · ');
    const actions = el('div', 'vactions');
    if (j.state === 'done') actions.append(button('vbtn small', 'View report', () => openVideo(j, 'md')), button('vlinkbtn', 'Transcript', () => openVideo(j, 'txt')), button('vlinkbtn', 'Data (JSON)', () => openVideo(j, 'json')));
    if (j.state === 'done') actions.append(j.published ? el('span', 'vsent', `In Kafa brain: call #${j.published.call}`) : button('vbtn small vsendbtn', 'Review and send to Kafa brain', () => openSend(j)));
    if (j.state === 'error' && j.drive && j.resumable) actions.append(button('vbtn small', 'Try again', async () => {
      await fetch('api/videos/retry', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: j.id }) });
      loadVideos();
    }));
    if (j.state !== 'error' && j.state !== 'downloading') actions.append(button('vlinkbtn', 'Play recording', () => openVideo(j, 'mp4')));
    actions.append(vWhere(j));
    rows.push(vRow({
      kind: j.drive ? 'drive' : 'file', name: j.title || j.name, sub: j.title ? `${j.name} · ${facts}` : facts, steps: vSteps(j),
      pct: (j.state === 'running' || j.state === 'downloading') && j.total ? (j.done / j.total) * 100 : null,
      note: j.state === 'downloading' ? `Downloading from Google Drive: ${bytes(j.done || 0)}${j.total ? ` of ${bytes(j.total)}` : ''}`
        : j.state === 'running' ? j.note : j.state === 'queued' ? 'Waiting for the video before it to finish' : '',
      problem: j.state === 'error' ? j.message : '',
      state: VSTATE[j.state] || j.state, stateCls: { running: 'busy', downloading: 'busy', done: 'ok', error: 'bad' }[j.state],
      actions,
      remove: vRemove(`Remove ${j.name}`, async () => {
        if ((j.state === 'running' || j.state === 'downloading') && !confirm(`Stop working on “${j.name}” and take it off the list?`)) return;
        await fetch('api/videos/hide', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: j.id }) });
        loadVideos();
      }),
    }));
  }
  $('vqueue').replaceChildren(...rows);
  $('vempty').hidden = rows.length > 0;
  setText($('vcount'), rows.length ? many(rows.length, 'video') : '');
}

/** Where a video is kept, with buttons to copy that place or open it in the file manager. */
function vWhere(j) {
  const file = `${j.folder}${j.folder.includes('\\') ? '\\' : '/'}source.mp4`;
  const copy = button('vlinkbtn', 'Copy path', async () => {
    try { await navigator.clipboard.writeText(file); setText(copy, 'Copied'); } catch { setText(copy, 'Select the path to copy it'); }
    setTimeout(() => setText(copy, 'Copy path'), 1500);
  });
  const open = button('vlinkbtn', 'Open folder', async () => {
    const r = await fetch('api/videos/open', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: j.id }) });
    if (!r.ok) setText(open, 'Could not open it');
  });
  return el('div', 'vsaved', el('span', '', 'Saved in '), el('code', '', file), copy, open);
}

// ---------------------------------------------------------------- review, then send to the Kafa brain (Exception 4 in CLAUDE.md)

const stampOf = t => (Number.isFinite(Number(t)) ? clockLen(Number(t)) : '');
/** The form: a name and side for every voice (Send stays off until each has a name), the lines to check, the date and who checked. */
async function openSend(j) {
  const body = $('vs-body');
  setText($('vs-title'), j.title || j.name);
  body.replaceChildren(el('p', 'vnote', 'Loading…'));
  if (!$('vsend').open) $('vsend').showModal();
  let data;
  try {
    const r = await fetch(`api/videos/review?id=${encodeURIComponent(j.id)}`, { cache: 'no-store' });
    if (!r.ok) throw new Error(await r.text());
    data = await r.json();
  } catch (e) { body.replaceChildren(el('p', 'vproblem', `The report could not be read: ${e.message}`)); return; }
  const rv = data.review, saved = data.saved || {};
  const input = (value, attrs = {}) => { const i = el('input'); Object.assign(i, { type: 'text', value: value || '' }, attrs); return i; };
  const field = (label, control, hint) => el('label', 'vs-field', el('span', '', label), control, hint ? el('small', '', hint) : null);
  const sideBox = side => { const sel = el('select'); for (const v of ['client', 'team', 'unknown']) { const o = el('option', '', v); o.value = v; o.selected = v === side; sel.append(o); } return sel; };

  const title = input(saved.title || rv.title, { maxLength: 200 });
  const date = input(saved.call_date || rv.call_date, { type: 'date' });
  const voices = rv.voices.map(v => {
    const keep = (saved.speakers || {})[v.label] || {};
    const name = input(keep.name ?? v.name, { maxLength: 80, placeholder: 'Real name (or a description, like “Client’s colleague”)' });
    const role = input(keep.role ?? v.role, { maxLength: 200, placeholder: 'Role (optional)' });
    const side = sideBox(keep.side || v.side);
    const head = `${v.voice} · ${many(v.lines, 'line')}${v.first_at !== null ? ` · first at ${stampOf(v.first_at)}` : ''}`;
    const facts = [v.evidence && `Why this name: ${v.evidence}`, v.screen && v.screen !== name.value && `The screen showed “${v.screen}” as speaking.`].filter(Boolean);
    const box = el('div', 'vs-voice', el('strong', '', head), el('q', 'vs-sample', v.sample), el('div', 'vs-row', field('Name', name), field('Side', side), field('Role', role)), ...facts.map(f => el('small', 'vs-why', f)));
    return { v, name, role, side, box };
  });
  const voiceName = label => { const x = voices.find(y => y.v.label === label); return x ? (x.name.value.trim() || x.v.voice) : 'another voice'; };
  const doubts = rv.doubts.map(d => {
    const sel = el('select');
    const keepOpt = el('option', '', `Keep it on ${voiceName(d.label)}`); keepOpt.value = '';
    sel.append(keepOpt);
    for (const x of voices) if (x.v.label !== d.label) { const o = el('option', '', `It was ${voiceName(x.v.label)}${x.v.label === d.likely ? ' (Claude’s guess)' : ''}`); o.value = x.v.label; sel.append(o); }
    const was = (saved.relabel || []).find(f => f.from === d.label && Math.abs(Number(f.t) - Number(d.t)) < 0.01);
    sel.value = was ? was.to : '';
    return { d, sel, box: el('div', 'vs-doubt', el('span', '', `[${stampOf(d.t)}] “${d.text}”`), d.why ? el('small', 'vs-why', d.why) : null, sel) };
  });
  const seen = rv.only_on_screen.map(t => { const c = el('input'); c.type = 'checkbox'; c.checked = (saved.seen_on_screen || []).includes(t); return { t, c, box: el('label', 'vs-check', c, el('span', '', t)) }; });
  const reviewer = input(saved.reviewed_by || localStorage.getItem('cw-reviewer') || '', { maxLength: 80, placeholder: 'Your name' });
  const problem = el('p', 'vproblem'), done = el('p', 'vs-done');
  const send = button('vbtn', 'Send to Kafa brain', null);
  const missing = () => [...voices.filter(x => !x.name.value.trim() || /^speaker[_ ]?\d+$/i.test(x.name.value.trim())).map(x => x.v.voice), ...(reviewer.value.trim() ? [] : ['your name'])];
  const check = () => {
    const m = missing();
    send.disabled = m.length > 0 || Boolean(data.published);
    setText(problem, m.length ? `Before sending, fill in: ${m.join(', ')}.` : '');
    for (const d of doubts) for (const o of d.sel.options) if (o.value) o.textContent = `It was ${voiceName(o.value)}${o.value === d.d.likely ? ' (Claude’s guess)' : ''}`; else o.textContent = `Keep it on ${voiceName(d.d.label)}`;
  };
  for (const x of voices) x.name.oninput = check;
  reviewer.oninput = check;
  const review = () => ({
    title: title.value.trim(), call_date: date.value, reviewed_by: reviewer.value.trim(),
    speakers: Object.fromEntries(voices.map(x => [x.v.label, { name: x.name.value.trim(), side: x.side.value, role: x.role.value.trim() }])),
    relabel: doubts.filter(d => d.sel.value).map(d => ({ t: d.d.t, from: d.d.label, to: d.sel.value })),
    seen_on_screen: seen.filter(s => s.c.checked).map(s => s.t),
  });
  send.onclick = async () => {
    send.disabled = true; setText(send, 'Sending…'); setText(problem, '');
    localStorage.setItem('cw-reviewer', reviewer.value.trim());
    try {
      const r = await fetch('api/videos/publish', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: j.id, review: review() }) });
      const out = await r.json().catch(() => ({ error: 'The answer could not be read.' }));
      if (!r.ok) throw new Error(out.error || `Error ${r.status}`);
      data.published = { call: out.call };
      setText(done, `In Kafa brain: call #${out.call}. ${many(out.items, 'item')}${out.unverified ? `, ${out.unverified} with a quote the server did not find in the transcript` : ''}${out.superseded ? `, ${out.superseded} older ${out.superseded === 1 ? 'item' : 'items'} replaced` : ''}. Developers’ Claude can read it now.`);
      setText(send, 'Sent');
      loadVideos();
    } catch (e) { setText(problem, e.message); setText(send, 'Send to Kafa brain'); check(); }
  };
  const parts = [
    el('p', 'vnote', 'Check who is who. Developers’ Claude will read this call under these names, with every requirement and quote. Nothing is sent until you press Send.'),
    el('div', 'vs-row', field('Title', title), field('Date of the call', date)),
    el('h3', '', 'Voices', el('small', '', 'every voice needs a name')), ...voices.map(x => x.box),
  ];
  if (doubts.length) parts.push(el('h3', '', 'Lines to check', el('small', '', 'Claude thinks these may be on the wrong voice')), ...doubts.map(d => d.box));
  if (seen.length) parts.push(el('h3', '', 'Only shown on screen', el('small', '', 'never said aloud: tick what you saw')), ...seen.map(s => s.box));
  parts.push(el('h3', '', 'Checked by'), field('Your name', reviewer), problem, done, el('div', 'vs-actions', send));
  if (data.published) setText(done, `Already in Kafa brain: call #${data.published.call}, sent by ${data.published.by || 'someone'} on ${new Date(data.published.at).toLocaleString()}.`);
  body.replaceChildren(...parts);
  check();
}
$('vs-close').onclick = () => $('vsend').close();
$('vsend').onclick = e => { if (e.target === $('vsend')) $('vsend').close(); };

let vopen = null;                        // the video shown in the window, and which tab
async function openVideo(j, tab) {
  vopen = { j, tab };
  setText($('v-title'), j.title || j.name);
  $('v-where').replaceChildren(vWhere(j));
  const done = j.state === 'done';
  for (const b of $('vtabs').querySelectorAll('button')) {
    b.setAttribute('aria-pressed', String(b.dataset.tab === tab));
    b.hidden = b.dataset.tab !== 'mp4' && !done;
  }
  const player = $('v-player'), body = $('v-body');
  player.hidden = tab !== 'mp4';
  body.hidden = tab === 'mp4';
  if (!$('vreport').open) $('vreport').showModal();
  if (tab === 'mp4') {
    const src = `api/videos/play?id=${encodeURIComponent(j.id)}`;
    if (player.getAttribute('src') !== src) player.src = src;
    return;
  }
  player.pause();
  const dl = vLink(j.id, tab, { md: 'Download report (.md)', txt: 'Download transcript (.txt)', json: 'Download data (.json)' }[tab]);
  $('v-where').append(dl);
  setText(body, 'Loading…');
  try {
    const r = await fetch(`api/videos/file?id=${encodeURIComponent(j.id)}&kind=${tab}&view=1`, { cache: 'no-store' });
    if (vopen.j !== j || vopen.tab !== tab) return;                       // another tab was clicked meanwhile
    const text = r.ok ? await r.text() : 'This could not be read.';
    setText(body, tab === 'txt' && !text.trim() ? '(Nothing is said in this video.)' : text);
  } catch { setText(body, 'This could not be read.'); }
}
for (const b of $('vtabs').querySelectorAll('button')) b.onclick = () => { if (vopen) openVideo(vopen.j, b.dataset.tab); };
$('vreport').addEventListener('close', () => { $('v-player').pause(); });
$('v-close').onclick = () => $('vreport').close();
$('vreport').onclick = e => { if (e.target === $('vreport')) $('vreport').close(); };

for (const b of $('vmode').querySelectorAll('button')) b.onclick = () => vMode(b.dataset.mode);
$('vfile').onchange = () => vPick($('vfile').files[0]);
$('vclear').onclick = vClear;
$('vlink').oninput = () => { vError(driveLink($('vlink').value).problem || ''); vReady(); };
$('vlink').onkeydown = e => { if (e.key === 'Enter' && !$('vprocess').disabled) vAdd(); };
$('vprocess').onclick = vAdd;
const drop = $('vdrop');
for (const t of ['dragenter', 'dragover']) drop.addEventListener(t, e => { e.preventDefault(); drop.classList.add('over'); });
for (const t of ['dragleave', 'drop']) drop.addEventListener(t, () => drop.classList.remove('over'));
drop.addEventListener('drop', e => { e.preventDefault(); vPick(e.dataTransfer.files[0]); });
// A file dropped beside the box would make the browser leave the page and play it.
addEventListener('dragover', e => { if (!$('videos').hidden) e.preventDefault(); });
addEventListener('drop', e => { if (!$('videos').hidden) e.preventDefault(); });
// Leaving during an upload would stop it.
addEventListener('beforeunload', e => { if (vsending.some(u => !u.error)) e.preventDefault(); });
vDraw();

// ---------------------------------------------------------------- start

const PAGES = ['now', 'report', 'videos', 'chat', 'kafa', 'jira', 'tools'];
let page = '';             // the tab that shows now: one of PAGES
// ---------------------------------------------------------------- the Chat tab (chat.js): your own Claude answers from the Kafa brain

const chat = { list: [], me: null, id: null, data: null, timer: 0, sending: false, error: '', retry: '', blocked: false, drawn: '' };
const EXAMPLES = ['What did the client decide in the last call?', 'Who is working on which ticket?', 'What did the team finish this week?', 'Show my tickets'];

/** A small Markdown reader for answers: paragraphs, headings, lists, tables, code, bold. Text only (textContent), never HTML. */
function mdInline(text) {
  const out = [];
  for (const part of String(text).split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/)) {
    if (!part) continue;
    if (/^`[^`]+`$/.test(part)) out.push(el('code', '', part.slice(1, -1)));
    else if (/^\*\*[^*]+\*\*$/.test(part)) out.push(el('b', '', part.slice(2, -2)));
    else out.push(part.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, '$1 ($2)'));
  }
  return out;
}
function md(text) {
  const lines = String(text || '').replace(/\r/g, '').split('\n'), out = [];
  let para = [];
  const flush = () => { if (para.length) out.push(el('p', '', ...mdInline(para.join(' ')))); para = []; };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^```/.test(l)) {
      flush();
      const code = [];
      for (i++; i < lines.length && !/^```/.test(lines[i]); i++) code.push(lines[i]);
      out.push(el('pre', 'ccode', el('code', '', code.join('\n'))));
    } else if (/^\s*\|.*\|\s*$/.test(l)) {
      flush();
      const rows = [];
      for (; i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i]); i++) if (!/^\s*\|[\s:|-]+\|\s*$/.test(lines[i])) rows.push(lines[i].trim().slice(1, -1).split('|').map(c => c.trim()));
      i--;
      if (!rows.length) continue;
      const [head, ...body] = rows;
      out.push(el('div', 'ctable', el('table', '', el('thead', '', el('tr', '', ...head.map(c => el('th', '', ...mdInline(c))))),
        el('tbody', '', ...body.map(r => el('tr', '', ...r.map(c => el('td', '', ...mdInline(c)))))))));
    } else if (/^\s*([-*•]|\d+[.)])\s+/.test(l)) {
      flush();
      const ordered = /^\s*\d/.test(l), items = [];
      for (; i < lines.length && /^\s*([-*•]|\d+[.)])\s+/.test(lines[i]); i++) items.push(el('li', '', ...mdInline(lines[i].replace(/^\s*([-*•]|\d+[.)])\s+/, ''))));
      i--;
      out.push(el(ordered ? 'ol' : 'ul', '', ...items));
    } else if (/^#{1,6}\s+/.test(l)) {
      flush();
      out.push(el('h4', '', ...mdInline(l.replace(/^#{1,6}\s+/, ''))));
    } else if (!l.trim()) flush();
    else para.push(l.trim());
  }
  flush();
  return out;
}

async function chatOne() {
  if (!chat.id) { chat.data = null; return; }
  try {
    const r = await fetch(`api/chat/get?id=${encodeURIComponent(chat.id)}`, { cache: 'no-store' });
    if (r.ok) chat.data = await r.json(); else if (r.status === 404) { chat.id = null; chat.data = null; }
  } catch { /* the next look tries again */ }
}
async function loadChat(fresh) {
  try {
    const r = await fetch(`api/chat${fresh ? '?fresh=1' : ''}`, { cache: 'no-store' });
    chat.blocked = r.status === 403;
    if (r.ok) {
      const d = await r.json();
      chat.list = d.chats;
      chat.me = d.me;
      if (!chat.id && d.running) chat.id = d.running;
    }
  } catch { chat.me = { ok: false, error: 'Claude Watch is not running. Start it again, then reload this page.' }; }
  await chatOne();
  cDraw();
  cPoll();
}
const cRunning = () => !!(chat.data && chat.data.turns.some(t => t.state === 'running'));
/** While an answer is written, read it again every 0.7 s. */
function cPoll() {
  clearTimeout(chat.timer);
  if (!cRunning()) return;
  chat.timer = setTimeout(async () => {
    await chatOne();
    if (!cRunning()) loadChat(); else { cDraw(); cPoll(); }
  }, 700);
}

async function cPost(url, body) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `Claude Watch answered ${r.status}.`);
  return d;
}
async function cSend(text) {
  const q = String(text ?? $('c-q').value).trim();
  if (!q || chat.sending || cRunning()) return;
  chat.sending = true;
  chat.error = '';
  cDraw();
  try {
    const d = await cPost('api/chat/ask', { chat: chat.id, question: q });
    chat.id = d.id;
    $('c-q').value = '';
    await chatOne();
  } catch (e) {
    chat.error = /fetch/i.test(e.message) ? 'Claude Watch is not running. Start it again, then try again.' : e.message;
    chat.retry = q;
  }
  chat.sending = false;
  loadChat();
}

function cTurn(t, last) {
  const parts = [el('div', 'cq', el('div', 'cbubble', t.q))];
  for (const x of t.tools || []) parts.push(el('div', `ctool${x.write ? ' cw' : ''}${x.error ? ' cx' : ''}`, icon(x.write ? 'chat' : 'find'), el('span', '', x.label)));
  if (t.a) parts.push(el('div', 'ca', el('div', 'cbubble', ...md(t.a))));
  if (t.state === 'running') parts.push(el('div', 'cwait', el('i'), (t.tools || []).length ? 'Writing the answer…' : 'Asking your Claude and waking the brain…'));
  if (t.error && t.state !== 'running') {
    const card = el('div', `cerr${t.state === 'stopped' ? ' soft' : ''}`, el('span', '', t.error));
    if (last && t.state !== 'done') card.append(button('link', 'Try again', () => cSend(t.q)));
    parts.push(card);
  }
  if (t.state === 'done' && t.ms) parts.push(el('div', 'cmeta', `${t.who && t.who !== 'team' ? `${t.who} · ` : ''}${(t.ms / 1000).toFixed(1)} s`));
  return el('div', 'cturn', ...parts);
}

function cDraw() {
  if ($('chat').hidden) return;
  const me = chat.me, who = $('c-who');
  if (chat.blocked) who.replaceChildren(el('div', 'cwarn', 'The Chat works only on the computer where Claude Watch runs.'));
  else if (!me) who.replaceChildren(el('span', 'cdim', 'Checking the Kafa brain…'));
  else if (!me.ok) who.replaceChildren(el('div', 'cwarn', el('span', '', me.error), button('link', 'Check again', () => loadChat(true))));
  else {
    const line = me.handle
      ? el('span', '', el('b', '', `You are ${me.handle}${me.role === 'admin' ? ' (admin)' : ''}`), ` · project ${me.project}`)
      : el('span', '', el('b', '', 'No personal key: '), 'you can read everything. To change your tickets, set KAFA_BRAIN_KEY (ask the admin), then restart Claude Watch.');
    who.replaceChildren(line, me.warning ? el('div', 'cwarn', me.warning) : '');
  }

  $('c-chats').replaceChildren(...chat.list.map(c => {
    const li = el('li', c.id === chat.id ? 'on' : '');
    li.append(button('cpick', el('span', '', c.title), () => { chat.id = c.id; chat.error = ''; chat.drawn = ''; loadChat(); }),
      button('chide', '✕', async () => { try { await cPost('api/chat/hide', { id: c.id }); } catch { /* gone already */ } if (chat.id === c.id) { chat.id = null; chat.data = null; } loadChat(); }));
    li.lastChild.setAttribute('aria-label', `Hide the chat "${c.title}"`);
    li.firstChild.title = `${c.turns} question${c.turns === 1 ? '' : 's'} · ${span(Date.now() - c.updated)} ago`;
    return li;
  }));

  const log = $('c-log'), key = JSON.stringify([chat.data, chat.error, chat.sending]);
  if (key !== chat.drawn) {
    chat.drawn = key;
    const near = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
    const turns = chat.data ? chat.data.turns : [];
    const items = turns.map((t, i) => cTurn(t, i === turns.length - 1));
    if (!turns.length && !chat.sending) {
      items.push(el('div', 'cempty', el('h3', '', 'Ask the Kafa brain'),
        el('p', '', 'Your own Claude Code answers from the client calls, project notes and tickets in the Kafa brain, and names where each fact comes from.'),
        el('div', 'cexamples', ...EXAMPLES.map(x => button('cex', x, () => { $('c-q').value = x; $('c-q').focus(); cCount(); })))));
    }
    if (chat.sending) items.push(el('div', 'cwait', el('i'), 'Checking the Kafa brain…'));
    if (chat.error) items.push(el('div', 'cerr', el('span', '', chat.error), button('link', 'Try again', () => cSend(chat.retry))));
    log.replaceChildren(...items);
    if (near || chat.sending) log.scrollTop = log.scrollHeight;
  }
  const busy = chat.sending || cRunning();
  $('c-stop').hidden = !cRunning();
  $('c-send').disabled = busy || !$('c-q').value.trim() || chat.blocked;
  cCount();
}
function cCount() {
  const n = $('c-q').value.length;
  $('c-count').textContent = n > 3500 ? `${n.toLocaleString('en')} / 4,000` : '';
  $('c-send').disabled = chat.sending || cRunning() || !$('c-q').value.trim() || chat.blocked;
}
$('c-send').onclick = () => cSend();
$('c-q').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); cSend(); } });
$('c-q').oninput = cCount;
$('c-stop').onclick = async () => { if (chat.id) try { await cPost('api/chat/stop', { id: chat.id }); } catch { /* it ended already */ } await chatOne(); cDraw(); cPoll(); };
$('c-new').onclick = () => { chat.id = null; chat.data = null; chat.error = ''; chat.drawn = ''; cDraw(); $('c-q').focus(); };

// ---------------------------------------------------------------- the Kafa Brain tab

/** How to use the same Kafa brain in your own Claude Code: a command or a file, each with a Copy button. */
function openConnect() {
  const me = chat.me, { url } = me;                              // the button is only there when the address is known
  const block = (head, about, text) => {
    const copy = button('p-btn', 'Copy', async () => {
      try { await navigator.clipboard.writeText(text); setText(copy, 'Copied'); } catch { setText(copy, 'Select it to copy'); }
      setTimeout(() => setText(copy, 'Copy'), 1500);
    });
    copy.setAttribute('aria-label', `Copy: ${head}`);
    return el('div', 'p-box', el('div', 'khead', el('h3', '', head), copy), el('p', '', about), el('pre', 'ccode', el('code', '', text)));
  };
  $('k-state').replaceChildren(el('span', 'state', el('i', `p-dot${me.ok ? ' on' : ''}`), me.ok ? 'Connected' : 'Not reachable'));
  $('k-body').replaceChildren(
    el('p', '', 'No key needed. You only need the office network. This tab is connected by itself; the steps below are for Claude Code in your projects.'),
    block('Option 1: one command', 'Run it in a terminal.', `claude mcp add --transport http kafa-brain "${url}"`),
    block('Option 2: a .mcp.json file', 'Put it in your project folder, open the project in Claude Code and approve kafa-brain when it asks.',
      JSON.stringify({ mcpServers: { 'kafa-brain': { type: 'http', url } } }, null, 2)),
    el('div', 'p-box', el('h3', '', 'Check that it works'), el('p', '', 'Type /mcp in Claude Code: kafa-brain should show as connected. Then ask, for example, “Who is working on which ticket?”')));
  if (!$('kconnect').open) $('kconnect').showModal();
}
$('k-close').onclick = () => $('kconnect').close();
$('kconnect').onclick = e => { if (e.target === $('kconnect')) $('kconnect').close(); };

// The data of the Kafa brain (kafa-data.js), read without Claude. It is read when a section or a row is opened, or by Refresh, never by itself.

const KSECS = { overview: 'Overview', calls: 'Client calls', requirements: 'Requirements', tickets: 'Tickets', team: 'Team', notes: 'Notes' };
const KWORDS = { todo: 'To do', in_progress: 'In progress', in_review: 'In review', blocked: 'Blocked', done: 'Done', requirement: 'Requirement', decision: 'Decision', action_item: 'Action item',
  change: 'Change', fact: 'Fact', question: 'Question', agreed: 'Agreed', asked: 'Asked', rejected: 'Rejected', open: 'Open', superseded: 'Replaced' };
const KSTATUS = ['todo', 'in_progress', 'in_review', 'blocked', 'done'];
const KKINDS = ['requirement', 'decision', 'action_item', 'change', 'question', 'fact'];
const KSTANCE = ['agreed', 'asked', 'open', 'rejected'];
const kafa = { sec: 'overview', drawn: '', shown: false, last: {}, data: {}, error: {}, busy: {}, item: 0,
  f: { calls: { text: '' }, requirements: { kind: 'requirement', stance: '', topic: '', old: false, text: '' }, tickets: { status: '', who: '', prio: '', text: '' }, team: { text: '' }, notes: { type: '', text: '' } } };

const kWord = v => KWORDS[v] || (v ? (v[0].toUpperCase() + v.slice(1)).replace(/_/g, ' ') : '–');
const kPlural = v => (v === 'requirement' ? 'Requirements' : v === 'decision' ? 'Decisions' : v === 'action_item' ? 'Action items' : `${kWord(v)}s`);
const kSum = (rows, test = () => true) => (rows || []).filter(test).reduce((n, r) => n + r.count, 0);
const kUnsettled = r => r.stance === 'asked' || r.stance === 'open';
const kCurrent = r => r.state !== 'superseded';
function kDay(v) {
  const only = /^(\d{4})-(\d\d)-(\d\d)$/.exec(v || ''), d = only ? new Date(+only[1], only[2] - 1, +only[3]) : new Date(v || NaN);
  return isNaN(d) ? v || '–' : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}
const kTime = v => (/^\d{4}-\d\d-\d\d$/.test(v || '') || isNaN(new Date(v || NaN)) ? kDay(v) : clockTime(v));
const kChip = v => el('span', `kchip k-${v}`, el('i'), kWord(v));
const kPerson = r => r.assignee_name || r.assignee || 'Nobody yet';
/** Each name once; voices nobody named are counted together. */
function kPeople(v) {
  const all = [...new Set(String(v || '').split(/\s*,\s*/).filter(Boolean))], named = all.filter(n => !/^unknown voice/i.test(n)), rest = all.length - named.length;
  return [...named, ...(rest ? [many(rest, 'unknown voice')] : [])].join(', ');
}
const kCallName = v => `Call ${/^\d/.test(v) ? '#' : ''}${v}`;

/** Which rows the server is asked for. With more than 200, one status or kind is asked for by itself, so that its rows are all there. */
function kOnly() {
  if (kafa.sec === 'requirements') return kafa.f.requirements.kind;            // one call alone can have over 1,000 facts
  const all = kafa.data[`${kafa.sec}:`], status = kafa.f.tickets.status;
  return kafa.sec === 'tickets' && all && all.total > all.rows.length && status !== 'unfinished' ? status : '';
}
const kKey = () => `${kafa.sec}:${kOnly()}`;

async function kFetch(url) {
  let r;
  try { r = await fetch(url, { cache: 'no-store' }); } catch { throw new Error('Claude Watch is not running. Start it again, then reload this page.'); }
  const text = await r.text();
  if (r.ok) return JSON.parse(text);
  let error = text;
  try { error = JSON.parse(text).error; } catch { /* plain text already */ }
  throw new Error(error || `Claude Watch answered ${r.status}.`);
}
async function kLoad(fresh) {
  const sec = kafa.sec, only = kOnly(), key = kKey();
  if (kafa.busy[key] || chat.blocked || !chat.me || !chat.me.ok) return kDraw();
  kafa.busy[key] = true;
  delete kafa.error[key];
  kDraw();
  try { kafa.data[key] = await kFetch(`api/kafa/section?name=${sec}&only=${only}${fresh ? '&fresh=1' : ''}`); } catch (e) { kafa.error[key] = e.message; }
  kafa.busy[key] = false;
  if (sec !== kafa.sec) return undefined;
  // The first answer can show that there are over 200 rows: then the chosen status or kind is asked for by itself.
  if (key !== kKey() && !kafa.data[kKey()] && !kafa.error[kKey()]) return kLoad();
  return kDraw();
}
/** Opens a section, with filters when a number or a bar was pressed. */
function kGo(sec, filters) {
  if (filters) Object.assign(kafa.f[sec], { kind: '', stance: '', topic: '', status: '', who: '', prio: '', type: '', text: '', old: false }, filters);
  const hash = sec === 'overview' ? 'kafa' : `kafa/${sec}`;
  if (location.hash.slice(1) === hash) { kDraw(); kLoad(); } else location.hash = hash;
}
/** Opens the tab: first the quick check that the Kafa brain answers, then the data. */
async function kOpenTab(sec) {
  kafa.sec = Object.hasOwn(KSECS, sec || '') ? sec : 'overview';
  kDraw();
  if (!chat.me || !chat.me.ok) { await loadChat(); }
  kLoad();
}

const kEmpty = (title, text) => el('div', 'kempty', el('b', '', title), el('span', '', text));
function kTable(cols, rows, open) {
  const body = rows.map(r => {
    const tr = el('tr', open ? 'kopen' : '', ...cols.map(([name, cell, cls], i) => {
      const inside = cell(r), td = el('td', cls || '', ...(i === 0 && open ? [] : [inside]));
      if (i === 0 && open) { const b = button('kname', '', e => { e.stopPropagation(); open(r); }); b.append(inside); td.append(b); }
      td.dataset.label = name;
      return td;
    }));
    if (open) tr.onclick = () => { if (!String(getSelection())) open(r); };
    return tr;
  });
  return el('div', 'card', el('table', 'ktable', el('thead', '', el('tr', '', ...cols.map(([name, , cls]) => el('th', cls || '', name)))), el('tbody', '', ...body)));
}
/** One picture: a bar for each group, its number beside it. A bar opens the list behind it. */
function kBars(title, about, rows, none) {
  const top = Math.max(...rows.map(r => r.n), 1), all = rows.reduce((n, r) => n + r.n, 0);
  return el('div', 'card chart kchart', el('h2', '', title), el('p', '', about), all ? el('div', 'kbars', ...rows.map(r => {
    const b = button('kbarrow', '', r.go), fill = el('i');
    fill.style.width = `${(r.n / top) * 100}%`;
    b.append(el('span', '', r.label), el('span', 'ktrack', fill), el('b', '', r.n.toLocaleString('en')));
    b.setAttribute('aria-label', `${r.label}: ${r.n}. Show them`);
    b.title = `${Math.round((r.n / all) * 100)}% of ${all.toLocaleString('en')}`;
    return b;
  })) : el('p', 'knone', none));
}
function kSelect(label, value, options, change) {
  const s = el('select', 'ksel', ...options.map(([v, t]) => { const o = el('option', '', t); o.value = v; return o; }));
  s.setAttribute('aria-label', label);
  s.value = value;
  s.onchange = () => change(s.value);
  s.classList.toggle('on', !!value);
  return el('span', 'kselbox', s, icon('chevron'));                               // our own arrow: the browser's own sits on the edge
}
/** Buttons with a number each: the groups of a list. */
const kStrip = (label, value, options, change) => {
  const box = el('div', 'kstrip', ...options.map(([v, t, n]) => { const b = button('', '', () => change(v)); b.append(el('b', '', n.toLocaleString('en')), el('span', '', t)); b.setAttribute('aria-pressed', String(v === value)); b.dataset.key = `strip ${v}`; return b; }));
  box.setAttribute('role', 'group');
  box.setAttribute('aria-label', label);
  return box;
};

/** Grey rows where a list will be. */
const kWait = () => el('div', 'card kskels', ...[0, 1, 2, 3, 4].map(() => el('i')));
/** A list with its filters. Typing changes only the rows, so the search box keeps its cursor. */
function kList({ f, d, strip, selects = [], rest = [], test, words, cols, open, none, noun, nouns, more = '' }) {
  const out = el('div', 'krows'), find = el('input', 'kfind');
  const rows = () => {
    if (d.wait) return out.replaceChildren(el('p', 'kcount', 'Reading…'), kWait());
    const q = f.text.trim().toLowerCase();
    const hit = d.rows.filter(r => test(r) && (!q || words(r).join(' ').toLowerCase().includes(q)));
    const cut = d.total > d.rows.length ? ` The newest ${d.rows.length} of ${d.total.toLocaleString('en')} are loaded.${more}` : '';
    out.replaceChildren(el('p', 'kcount', `${many(hit.length, noun, nouns)}${hit.length === d.rows.length ? '' : ` of ${d.rows.length} match`}.${cut}`),
      hit.length ? kTable(cols, hit, open) : el('div', 'card', d.rows.length ? kEmpty('Nothing matches', 'Change the filters or the search words.') : kEmpty(...none)));
    return undefined;
  };
  find.type = 'search';
  find.placeholder = 'Search in this list';
  find.setAttribute('aria-label', 'Search in this list');
  find.value = f.text;
  find.oninput = () => { f.text = find.value; rows(); };
  rows();
  return [strip || '', el('div', 'kfilters', find, ...selects, ...rest), out];
}
const kValues = (rows, key) => [...new Set(rows.map(r => r[key]).filter(Boolean))].sort((a, b) => a.localeCompare(b));

const KVIEWS = {
  overview(d) {
    const items = d.items.filter(kCurrent), st = v => kSum(d.status, r => r.status === v), all = kSum(d.status);
    const req = r => r.kind === 'requirement', tile = (name, n, about, go, cls) => { const b = button(`tile ktile ${cls || ''}`, '', go); b.append(el('span', '', name), el('strong', '', n.toLocaleString('en')), el('em', '', about)); return b; };
    const reqs = kSum(items, req), latest = d.calls.rows[0];
    const empty = !all && !d.calls.total && !d.notes && !d.items.length;
    return [
      empty ? el('div', 'kinfo', el('b', '', 'The Kafa brain is connected, but it has no calls, tickets or notes yet.'), ' The numbers fill in when your team adds them; press Refresh to look again.') : '',
      el('div', 'tiles ktiles',
        tile('Client calls', d.calls.total, latest ? `latest ${kDay(latest.call_date)}` : 'none yet', () => kGo('calls', {})),
        tile('Open requirements', kSum(items, r => req(r) && kUnsettled(r)), `not settled, of ${reqs.toLocaleString('en')}`, () => kGo('requirements', { kind: 'requirement', stance: 'unsettled' })),
        tile('Decisions', kSum(items, r => r.kind === 'decision'), 'still valid', () => kGo('requirements', { kind: 'decision' })),
        tile('Open tickets', all - st('done'), `${st('done').toLocaleString('en')} done`, () => kGo('tickets', { status: 'unfinished' })),
        tile('Blocked tickets', st('blocked'), st('blocked') ? 'need help' : 'nothing is blocked', () => kGo('tickets', { status: 'blocked' }), st('blocked') ? 'kred' : ''),
        tile('Notes', d.notes, 'decisions, setup, fixes', () => kGo('notes', {}))),
      el('div', 'ktwo',
        kBars('Tickets by status', many(all, 'ticket'), KSTATUS.map(s => ({ label: kWord(s), n: st(s), go: () => kGo('tickets', { status: s }) })), 'No tickets yet.'),
        kBars('Requirements by answer', 'What was agreed with the client', KSTANCE.map(s => ({ label: kWord(s), n: kSum(items, r => req(r) && r.stance === s), go: () => kGo('requirements', { kind: 'requirement', stance: s }) })), 'No requirements yet.')),
      el('div', 'ktwo',
        el('div', 'card chart kchart', el('h2', '', 'Latest ticket activity'), d.events.length ? el('ul', 'kfeed', ...d.events.map(e => kEvent(e, true))) : el('p', 'knone', 'No activity yet.')),
        el('div', 'card chart kchart', el('h2', '', 'Latest client calls'), d.calls.rows.length ? el('ul', 'kfeed', ...d.calls.rows.map(c => el('li', '', button('link', c.title || kCallName(c.call), () => kItem('call', c)), el('small', '', [kDay(c.call_date), c.duration_min && `${c.duration_min} min`, kPeople(c.participants)].filter(Boolean).join(' · '))))) : el('p', 'knone', 'No calls yet.'))),
    ];
  },
  calls: d => kList({ f: kafa.f.calls, d, noun: 'call', test: () => true, words: r => [r.title, r.participants, r.summary, r.kind],
    none: ['No client calls yet', 'A call appears here after someone checks it in the Videos tab and sends it to the Kafa brain.'], open: r => kItem('call', r),
    cols: [['Call', r => el('span', '', r.title || kCallName(r.call), el('small', '', r.summary.length > 160 ? `${r.summary.slice(0, 160)}…` : r.summary)), 'kwide'], ['Date', r => kDay(r.call_date)], ['Length', r => (r.duration_min ? `${r.duration_min} min` : '–')],
      ['Participants', r => kPeople(r.participants) || '–', 'kmid'], ['Checked by', r => r.reviewed_by || '–', 'kmid']] }),
  requirements(d) {
    const f = kafa.f.requirements, set = o => { Object.assign(f, o); kDraw(); if (!kafa.data[kKey()]) kLoad(); };
    const count = k => kSum(d.items, r => (!k || r.kind === k) && (f.old || kCurrent(r)));
    const old = el('input');
    old.type = 'checkbox';
    old.dataset.key = 'replaced';
    old.checked = f.old;
    old.onchange = () => set({ old: old.checked });
    return kList({ f, d, noun: 'item', more: f.kind ? '' : ' Choose a kind to load more of it.',
      strip: kStrip('Kind', f.kind, [...KKINDS.map(k => [k, kPlural(k), count(k)]), ['', 'Everything', count('')]], v => set({ kind: v, stance: v && v !== 'requirement' ? '' : f.stance, topic: '' })),
      selects: [f.kind && f.kind !== 'requirement' ? '' : kSelect('Answer', f.stance, [['', 'Every answer'], ['unsettled', 'Not settled (asked or open)'], ...KSTANCE.map(s => [s, kWord(s)])], v => set({ stance: v })),
        kSelect('Topic', f.topic, [['', 'Every topic'], ...kValues(d.rows, 'topic').concat(f.topic && !d.rows.some(r => r.topic === f.topic) ? [f.topic] : []).map(t => [t, t])], v => set({ topic: v }))],
      rest: [el('label', 'kcheck', old, 'Show replaced ones')],
      test: r => (!f.kind || r.kind === f.kind) && (!f.stance || (f.stance === 'unsettled' ? kUnsettled(r) : r.stance === f.stance)) && (!f.topic || r.topic === f.topic) && (f.old || kCurrent(r)),
      words: r => [r.statement, r.quote, r.topic, r.said_by, r.call_title], none: ['No requirements or decisions yet', 'They come from the client calls: what was asked, agreed and decided, with the exact quote.'], open: r => kItem('statement', r),
      cols: [['What', r => el('span', '', r.statement, el('small', '', r.call_title || kCallName(r.call))), 'kwide'], ['Kind', r => kWord(r.kind)], ['Answer', r => el('span', 'kchips', r.stance ? kChip(r.stance) : '–', kCurrent(r) ? '' : kChip('superseded'))],
        ['Topic', r => r.topic || '–', 'kmid'], ['Said by', r => r.said_by || '–'], ['Date', r => kDay(r.call_date)]] });
  },
  tickets(d) {
    const f = kafa.f.tickets, set = o => { Object.assign(f, o); kDraw(); if (!kafa.data[kKey()]) kLoad(); };
    const n = s => kSum(d.status, r => r.status === s);
    const people = [...new Map(d.rows.filter(r => r.assignee).map(r => [r.assignee, kPerson(r)]))].sort((a, b) => a[1].localeCompare(b[1]));
    if (f.who && f.who !== '-' && !people.some(([h]) => h === f.who)) people.push([f.who, f.who]);
    return kList({ f, d, noun: 'ticket', more: f.status && f.status !== 'unfinished' ? '' : ' Choose a status to load more of it.',
      strip: kStrip('Status', f.status, [['', 'All', kSum(d.status)], ['unfinished', 'Not done', kSum(d.status) - n('done')], ...KSTATUS.map(s => [s, kWord(s), n(s)])], v => set({ status: v })),
      selects: [kSelect('Person', f.who, [['', 'Everyone'], ['-', 'Nobody yet'], ...people], v => set({ who: v })),
        kSelect('Priority', f.prio, [['', 'Every priority'], ...kValues(d.rows, 'priority').map(p => [p, kWord(p)])], v => set({ prio: v }))],
      test: r => (!f.status || (f.status === 'unfinished' ? r.status !== 'done' : r.status === f.status)) && (!f.who || (f.who === '-' ? !r.assignee : r.assignee === f.who)) && (!f.prio || r.priority === f.prio),
      words: r => [r.ref, r.summary, r.assignee, r.assignee_name, r.labels, r.jira_key, r.status_note], none: ['No tickets yet', 'Tickets appear here when an admin adds them to the Kafa brain.'], open: r => kItem('ticket', r),
      cols: [['Ticket', r => el('span', '', r.summary || r.ref, el('small', '', [r.ref, r.issue_type, r.status_note].filter(Boolean).join(' · '))), 'kwide'], ['Status', r => kChip(r.status)], ['Person', kPerson], ['Priority', r => kWord(r.priority)],
        ['Due', r => kDay(r.due_date)], ['Changed', r => kTime(r.updated_at)]] });
  },
  team(d) {
    const num = key => [kWord(key === 'done_tickets' ? 'done' : key), r => (Number(r[key]) || 0).toLocaleString('en'), 'knum'];
    return kList({ f: kafa.f.team, d, noun: 'person', nouns: 'people', test: () => true, words: r => [r.handle, r.name, r.role, r.last_activity], none: ['Nobody is listed yet', 'An admin adds people to the Kafa brain.'], open: r => kGo('tickets', { who: r.handle }),
      cols: [['Person', r => el('span', '', r.name || r.handle, el('small', '', [r.name && r.handle, kWord(r.role), r.active === 'false' && 'not active'].filter(Boolean).join(' · ')))], num('todo'), num('in_progress'), num('in_review'), num('blocked'), num('done_tickets'),
        ['Last activity', r => (r.last_activity_at ? el('span', '', kTime(r.last_activity_at), el('small', '', r.last_activity)) : 'None yet'), 'kmid']] });
  },
  notes(d) {
    const f = kafa.f.notes;
    return kList({ f, d, noun: 'note', selects: [kSelect('Type', f.type, [['', 'Every type'], ...kValues(d.rows, 'type').map(t => [t, kWord(t)])], v => { f.type = v; kDraw(); })],
      test: r => !f.type || r.type === f.type, words: r => [r.title, r.topic, r.content, r.tags, r.author], none: ['No notes yet', 'Decisions, setup steps and fixes that your team saves with Claude Code appear here.'], open: r => kItem('note', r),
      cols: [['Note', r => el('span', '', r.title || r.topic, el('small', '', r.content.length > 160 ? `${r.content.slice(0, 160)}…` : r.content)), 'kwide'], ['Type', r => kWord(r.type)], ['Topic', r => r.topic || '–', 'kmid'], ['Author', r => r.author || '–'], ['Changed', r => kTime(r.updated_at)]] });
  },
};

function kEvent(e, named) {
  const move = e.from_value && e.to_value ? `${kWord(e.from_value)} → ${kWord(e.to_value)}` : kWord(e.to_value || e.kind);
  return el('li', '', el('span', '', named ? button('link', e.ref, () => kItem('ticket', { ref: e.ref, summary: e.ticket_summary })) : null, `${named ? ' ' : ''}${kWord(e.kind)}${e.to_value ? `: ${move}` : ''}`),
    named && e.ticket_summary ? el('span', 'ksoft', e.ticket_summary) : null, e.note ? el('span', 'ksoft', e.note) : null, el('small', '', [e.by, kTime(e.at)].filter(Boolean).join(' · ')));
}

/** The line at the top: connected or not, and how to connect your own Claude Code. */
function kWho() {
  const me = chat.me, who = $('k-who');
  if (chat.blocked) who.replaceChildren(el('div', 'cwarn', 'The Kafa Brain tab works only on the computer where Claude Watch runs.'));
  else if (!me) who.replaceChildren();
  else if (!me.ok) who.replaceChildren(el('div', 'cwarn', el('span', '', me.error), button('link', 'Check again', async () => { await loadChat(true); kLoad(); }), me.url ? button('link', 'How to connect', openConnect) : null));
  else {
    who.replaceChildren(el('div', 'kline', el('i', 'p-dot on'),
      el('span', '', el('b', '', 'Connected'), ` · project ${me.project} · `, me.handle ? `you are ${me.handle}${me.role === 'admin' ? ' (admin)' : ''}` : 'reading only, no key needed'),
      button('p-btn', 'How to connect', openConnect)));
  }
}
function kDraw() {
  kWho();
  const sec = kafa.sec, key = kKey(), d = kafa.data[key], error = kafa.error[key], busy = kafa.busy[key], me = chat.me;
  // The buttons stay, so that the chosen one glides; on a phone it is moved into sight.
  const secs = $('ksecs');
  if (!secs.children.length) secs.append(...Object.entries(KSECS).map(([id, name]) => { const b = button('', name, () => kGo(id)); b.dataset.sec = id; return b; }));
  for (const b of secs.children) b.setAttribute('aria-pressed', String(b.dataset.sec === sec));
  const box = $('kdata'), same = kafa.drawn === sec, had = document.activeElement.closest('[data-key], [aria-label]');      // an open list has the focus on its option
  const back = same && had && box.contains(had) ? had.dataset.key || had.getAttribute('aria-label') : '';
  const strip = box.querySelector('.kstrip'), left = same && strip ? strip.scrollLeft : null;
  if (!same) kSeen(secs, secs.querySelector('[aria-pressed="true"]'));
  $('krefresh').disabled = !!busy || !me || !me.ok;
  setText($('kage'), busy ? 'Reading…' : d ? `Read at ${new Date(d.at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}` : '');
  const parts = [], wait = !d && !error && kafa.last[sec] && me && me.ok;
  if (error) parts.push(el('div', 'cerr', el('span', '', error), button('link', 'Try again', () => kLoad())));
  if (d) { parts.push(...KVIEWS[sec](d)); kafa.last[sec] = d; }
  else if (wait) parts.push(...KVIEWS[sec]({ ...kafa.last[sec], wait: true }));        // the numbers and filters stay while the rows are read
  else if (chat.blocked || (me && !me.ok)) parts.push(el('div', 'card', kEmpty('No data to show', chat.blocked ? 'Open Claude Watch on the computer where it runs.' : 'The data appears here when the Kafa brain can be reached.')));
  else if (!error) parts.push(sec === 'overview' ? el('div', 'tiles ktiles', ...[0, 1, 2, 3, 4, 5].map(() => el('i', 'kskel'))) : '', kWait());
  box.classList.toggle('still', same && kafa.shown);                                // only a new section comes in with a movement
  box.replaceChildren(...parts.filter(Boolean));
  kafa.drawn = sec;
  kafa.shown = !!(d || wait);
  const now = box.querySelector('.kstrip');
  if (now && left !== null) now.scrollLeft = left;
  if (now) kSeen(now, now.querySelector('[aria-pressed="true"]'));
  if (back) { const e = [...box.querySelectorAll('button, select, input')].find(x => (x.dataset.key || x.getAttribute('aria-label')) === back); if (e) e.focus({ preventScroll: true }); }
}
/** Moves a row of buttons sideways until `b` is in sight, and never the page. */
function kSeen(row, b) {
  if (!b || row.scrollWidth <= row.clientWidth) return;
  const a = row.getBoundingClientRect(), r = b.getBoundingClientRect();
  if (r.left < a.left + 8) row.scrollLeft -= a.left + 24 - r.left; else if (r.right > a.right - 8) row.scrollLeft += r.right - a.right + 24;
}

/** The words of a tool, whatever their form: JSON as a list of names and values, anything else as text. */
function kText(text) {
  let v;
  try { v = JSON.parse(text); } catch { return md(text); }
  const show = x => {
    if (Array.isArray(x)) return el('ul', 'kjson', ...x.map(y => el('li', '', show(y))));
    if (x && typeof x === 'object') return el('dl', 'facts', ...Object.entries(x).filter(([, y]) => y !== null && y !== '' && !(Array.isArray(y) && !y.length)).flatMap(([k, y]) => [el('dt', '', kWord(k)), el('dd', '', show(y))]));
    return String(x);
  };
  return [show(v)];
}
const kFacts = pairs => el('dl', 'facts', ...pairs.filter(([, v]) => v && v !== '–').flatMap(([k, v]) => [el('dt', '', k), el('dd', '', v)]));
const kQuote = r => (r.quote ? el('blockquote', 'kquote', `“${r.quote}”`, el('small', '', [r.said_by, r.side, r.t && `at ${r.t}`].filter(Boolean).join(' · '))) : null);

/** One call, statement, ticket or note in a window. What the list already knows is there at once; the rest is read then. */
async function kItem(kind, r) {
  const mine = ++kafa.item, body = $('ki-body');
  const say = (...x) => { if (mine === kafa.item) body.replaceChildren(...x.filter(Boolean)); };
  const facts = {
    call: () => kFacts([['Date', kDay(r.call_date)], ['Length', r.duration_min && `${r.duration_min} min`], ['Participants', kPeople(r.participants)], ['Checked by', r.reviewed_by], ['Summary', r.summary]]),
    ticket: () => kFacts([['Person', r.status && kPerson(r)], ['Priority', r.priority && kWord(r.priority)], ['Type', r.issue_type], ['Labels', r.labels], ['Due', kDay(r.due_date)], ['Jira', [r.jira_key, r.jira_status].filter(Boolean).join(' · ')], ['Note', r.status_note]]),
    note: () => kFacts([['Topic', r.topic], ['Author', r.author], ['Changed', kTime(r.updated_at)], ['Tags', r.tags]]),
    statement: () => kFacts([['Topic', r.topic], ['Said by', [r.said_by, r.side].filter(Boolean).join(' · ')], ['Time', r.t], ['Call', r.call_title || kCallName(r.call)], ['Date', kDay(r.call_date)]]),
  }[kind];
  $('ki-title').textContent = { call: r.title || kCallName(r.call || ''), ticket: `${r.ref}${r.summary ? ` · ${r.summary}` : ''}`, note: r.title || r.topic, statement: r.statement }[kind];
  $('ki-state').replaceChildren(...(kind === 'ticket' ? [r.status ? kChip(r.status) : 'Ticket'] : kind === 'statement' ? [kChip(r.kind), r.stance && r.stance !== r.kind ? kChip(r.stance) : '', kCurrent(r) ? '' : kChip('superseded')].filter(Boolean) : [kChip(kind === 'call' ? 'client call' : r.type)]));
  const dialog = $('kitem');
  if (!dialog.open) dialog.showModal();
  dialog.scrollTop = 0;
  if (kind === 'statement') return say(kQuote(r), facts(), button('p-btn', 'Open the call', () => kItem('call', { call: r.call, title: r.call_title, call_date: r.call_date })));
  say(facts(), el('div', 'cwait', el('i'), 'Reading the rest…'));
  let d;
  try { d = await kFetch(`api/kafa/item?kind=${kind}&id=${encodeURIComponent(kind === 'call' ? r.call : kind === 'ticket' ? r.ref : r.id)}`); }
  catch (e) { return say(facts(), el('div', 'cerr', el('span', '', e.message), button('link', 'Try again', () => kItem(kind, r)))); }
  if (mine !== kafa.item) return undefined;
  if (kind === 'note') return say(facts(), el('div', 'kfull ca', ...(r.content ? md(r.content) : kText(d.text))), r.content ? el('details', 'kmore', el('summary', '', 'Full record with earlier versions'), el('div', 'ca', ...kText(d.text))) : null);
  if (kind === 'ticket') return say(facts(), el('h3', '', 'History'), d.events.length ? el('ul', 'kfeed', ...d.events.map(e => kEvent(e))) : el('p', 'knone', 'No history yet.'), el('h3', '', 'Everything on this ticket'), el('div', 'kfull ca', ...kText(d.text)));
  r = { ...r, ...d.row };
  const groups = [...KKINDS, ...new Set(d.items.map(i => i.kind).filter(k => !KKINDS.includes(k)))].map(k => [k, d.items.filter(i => i.kind === k)]).filter(([, l]) => l.length);
  const lines = el('div', 'klines'), load = button('p-btn', 'Show the transcript', () => kLines(r.call, lines, load, -1));
  return say(facts(), ...groups.flatMap(([k, l]) => { const n = (d.totals[k] || l.length).toLocaleString('en'), list = el('ul', 'kitems', ...l.map(i => el('li', '', el('div', 'kchips', el('b', '', i.statement), i.stance ? kChip(i.stance) : '', kCurrent(i) ? '' : kChip('superseded')), kQuote(i)))), about = l.length < d.totals[k] ? `the first ${l.length} of ${n}` : n;
    return k === 'fact' ? [el('details', 'kmore', el('summary', '', `Facts (${about})`), list)] : [el('h3', '', kPlural(k), el('small', '', about)), list]; }),
    groups.length ? null : el('p', 'knone', 'No requirements or decisions were noted for this call.'), el('h3', '', 'Transcript'), lines, load);
}
async function kLines(call, box, load, after) {
  load.disabled = true;
  setText(load, 'Reading…');
  try {
    const d = await kFetch(`api/kafa/lines?call=${encodeURIComponent(call)}&after=${after}`), last = d.rows.at(-1);
    box.append(...d.rows.map(l => el('p', l.kind === 'screen' ? 'kscreen' : '', el('small', '', [l.start, l.kind === 'screen' ? 'On the screen' : l.speaker].filter(Boolean).join(' · ')), l.text)));
    if (!d.rows.length && after < 0) box.append(el('p', 'knone', 'This call has no transcript.'));
    if (d.total > d.rows.length && last) { load.disabled = false; setText(load, 'Show more'); load.onclick = () => kLines(call, box, load, last.seq); } else load.remove();
  } catch (e) { load.disabled = false; setText(load, `${e.message} Try again`); }
}

$('kask').onclick = () => { location.hash = 'chat'; };
$('krefresh').onclick = () => kLoad(true);
$('ki-close').onclick = () => $('kitem').close();
$('kitem').onclick = e => { if (e.target === $('kitem')) $('kitem').close(); };
$('kitem').addEventListener('close', () => { kafa.item++; });

/** Shows a tab. The name comes from the address: "", "report", "videos", "chat", "kafa" or "kafa/tickets" for one section, "jira" or "jira=SHOP-12" for one ticket, "tools". */
function openPage(name) {
  let next = /^jira(=|$)/.test(name) ? 'jira' : /^kafa(\/|$)/.test(name) ? 'kafa' : PAGES.includes(name) ? name : 'now';
  const was = page;
  if (THEIRS && next !== 'report') next = 'now';
  page = next;
  const show = () => {
    for (const p of PAGES) { $(p).hidden = p !== next; $(`tab-${p}`).setAttribute('aria-current', p === next ? 'page' : 'false'); }
    $('repo').hidden = next !== 'now' || !(data && data.repo && data.repo.all);
    $('findbox').hidden = next !== 'now';
    if (next === 'chat' && chat.me) cDraw();           // its answer can be here before the page is shown
  };
  // A calm change from one tab to the other. Not at the first start: there is nothing to change from, and a phone still finds its size then. And not below a ticket that opens at the same moment.
  if (document.startViewTransition && motionOk() && was && $(next).hidden && !/^jira=/.test(name)) document.startViewTransition(show).ready.catch(() => { /* the browser left the motion out: the tab shows all the same */ }); else show();
  if (next === 'report') { loadReport(); loadSystem(); }
  if (jira) jira.open(next === 'jira', next === 'jira' ? name.slice(5) : '', was);
  if (next === 'tools') setTimeout(() => { tools.next = 0; lookTools(); });        // a moment later: at the start of the page this runs before the lines of that tab
  if (next === 'videos') loadVideos();
  if (next === 'chat') loadChat();
  if (next === 'kafa') kOpenTab(name.slice(5));
}
$('tab-now').onclick = () => { location.hash = ''; };
$('tab-report').onclick = () => { location.hash = 'report'; };
$('tab-videos').onclick = () => { location.hash = 'videos'; };
$('tab-chat').onclick = () => { location.hash = 'chat'; };
$('tab-kafa').onclick = () => { location.hash = kafa.sec === 'overview' ? 'kafa' : `kafa/${kafa.sec}`; };
$('tab-jira').onclick = () => { location.hash = 'jira'; };
$('tab-tools').onclick = () => { location.hash = 'tools'; };
window.onhashchange = () => openPage(location.hash.slice(1));
$('find').oninput = () => { ui.find = $('find').value; draw(true); };
document.addEventListener('keydown', e => {
  if ($('session').open || $('phone').open || $('kconnect').open || $('kitem').open || $('replyset').open || $('vreport').open || $('vsend').open || $('connset').open || $('alertset').open || $('ticket').open) return;           // Escape closes them by itself
  if (setup.on) { if (e.key === 'Escape' && setup.again && !setup.busy) setup.close(); return; }
  const typing = /^(?:INPUT|SELECT|TEXTAREA)$/.test(document.activeElement.tagName);
  if (page === 'jira') { if (jira) jira.key(e, typing); return; }
  if (page === 'tools') { if (e.key === '/' && !typing) { e.preventDefault(); tools.find.focus(); } return; }                  // that tab has its own search box
  if (e.key === '/' && !typing && !$('findbox').hidden) { e.preventDefault(); $('find').focus(); }
  if (e.key === 'Escape') {
    if (ui.find) { $('find').value = ''; ui.find = ''; draw(true); } else if (ui.only) { ui.only = ''; draw(true); }
    $('find').blur();
  }
});
addEventListener('scroll', () => { $('totop').classList.toggle('show', scrollY > 500); $('top').classList.toggle('scrolled', scrollY > 8); }, { passive: true });
$('totop').onclick = () => scrollTo({ top: 0, behavior: 'smooth' });

if (ui.alerts && !(window.Notification && Notification.permission === 'granted')) ui.alerts = false;
drawAlerts();
checkPush();
drawTheme();
openPage(location.hash.slice(1));
refresh();
let ticks = 0;
new Worker('ticker.js').onmessage = () => {
  if (document.hidden && ui.alerts !== true) return;
  refresh();
  setup.tick();
  if (jira) jira.tick();
  // The report is read again every 15 seconds, or less often for the long periods, which take the server longer.
  if (!$('videos').hidden && !document.hidden) loadVideos();
  if (!$('report').hidden && !document.hidden) loadSystem();      // CPU and RAM: every 3 seconds while you look
  if (!$('report').hidden && !document.hidden && ++ticks % ({ today: 5, '7d': 10 }[ui.range] || 20) === 0) loadReport();
};
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });

// ---------------------------------------------------------------- the connectors of this computer

const COMES_FROM = { 'claude.ai': 'claude.ai', plugin: 'plugin', user: 'added in Claude Code', repo: 'from a repo' };
const NOT_CONNECTED = { auth: 'Sign-in needed', pending: 'Still starting', off: 'Turned off', old: 'Not used for a while', unused: 'Not used yet', unknown: 'Not known yet' };
const FAILED = {
  CONNECTION_CLOSED: 'it closed the connection', CONNECT_TIMEOUT: 'no answer in time', TOOLS_LIST_FAILED: 'it gave no list of its tools',
  ENOTFOUND: 'its address was not found', ECONNREFUSED: 'nothing answers at its address', ENOENT: 'its program was not found', 401: 'no access (401)', 403: 'no access (403)',
};
const failedText = code => (FAILED[code] ? `Failed: ${FAILED[code]}` : /^5\d\d$/.test(code) ? `Failed: the service has a problem (${code})` : code ? `Failed (${code})` : 'Failed');
const conns = { value: null, tag: '', next: 0, asked: 0, print: '' };

/** One line for the numbers. The lists are in the window behind it. */
function drawConns() {
  const { state, at, connected = [], other = [], builtIn = [] } = conns.value;
  const dot = (on, text) => el('span', '', el('i', `p-dot${on ? ' on' : ''}`), text);
  const line = { reading: [el('span', '', 'Looking…')], none: [el('span', '', 'None found')], unknown: [dot(false, `${other.length} installed, not known yet if connected`)] }[state]
    || [dot(true, `${connected.length} connected`), dot(false, `${other.length} installed, not connected`)];
  const age = at ? span(now() - at) : '';
  setText($('c-lead'), state === 'reading' ? 'Looking at what Claude wrote about them…' : state === 'none' ? 'No connectors were found. You can add some at claude.ai/customize/connectors.'
    : state === 'unknown' ? 'Claude has not said yet which ones are connected. Use Claude Code once, then look here again. Some older versions never say it.'
      : `As Claude last saw them, ${age === 'under 1 min' ? 'just now' : `${age} ago`}.`);
  const rows = list => list.map(r => [r.name, r.why === 'failed' ? failedText(r.code) : NOT_CONNECTED[r.why] || '', r.from.map(f => COMES_FROM[f]).join(', '), r.at ? `seen ${span(now() - r.at)} ago` : '']);
  const lists = [rows(connected), rows(other)], print = JSON.stringify([state, lists, builtIn]);
  if (print === conns.print) return;
  conns.print = print;

  $('conns').replaceChildren(el('b', '', icon('plug'), 'Connectors'), ...line, state === 'reading' ? '' : el('span', 'go', 'Show'));
  $('conns').hidden = false;
  $('c-state').replaceChildren(el('span', 'state', ...line.slice(0, 1).map(x => x.cloneNode(true))));
  const listOf = (name, list, empty, hint) => [el('h3', '', `${name} (${list.length})`), hint ? el('p', 'c-hint', hint) : null,
    list.length ? el('ul', 'c-list', ...list.map(([what, why, from, seen]) => el('li', '', el('b', '', what),
      el('small', '', why ? el('span', why.startsWith('Failed') ? 'failed' : 'why', why) : null, why && from ? ' · ' : '', from, seen ? ` · ${seen}` : '')))) : el('p', 'c-hint', empty)];
  const more = el('details', 'c-more', el('summary', '', `Built into Claude, or only for one session (${builtIn.length})`), el('p', '', builtIn.join(', ')));
  more.open = !!$('c-body').querySelector('details[open]');
  $('c-body').replaceChildren(...(state === 'reading' || state === 'none' ? [] : [
    ...(state === 'unknown' ? [] : listOf('Connected', lists[0], 'None right now.')),
    ...listOf(state === 'unknown' ? 'Installed' : 'Installed, not connected', lists[1], 'None. Everything that is installed is connected.',
      other.length ? 'To connect one, type /mcp in Claude Code. For those from claude.ai, open claude.ai/customize/connectors.' : ''),
  ].filter(Boolean)), ...(builtIn.length ? [more] : []));
}
async function askConns() {
  conns.next = Infinity;
  try {
    const r = await fetch('api/connectors', { headers: conns.tag ? { 'X-Have': conns.tag } : {}, cache: 'no-store' });
    if (!r.ok) throw new Error(await r.text());
    if (r.status !== 204) { conns.value = await r.json(); conns.tag = r.headers.get('X-Tag'); }
    drawConns();
    if (page === 'tools') drawTools();
  } catch { /* the banner already says that there is no connection */ }
  // The first answer is what was known the last time. The new one is ready a few seconds later.
  conns.next = Date.now() + (++conns.asked < 4 || !conns.value || conns.value.state === 'reading' ? 2500 : 15_000);
}
$('conns').onclick = () => { drawConns(); $('connset').showModal(); $('connset').scrollTop = 0; conns.next = 0; };
$('c-close').onclick = () => $('connset').close();
$('connset').onclick = e => { if (e.target === $('connset')) $('connset').close(); };
// ---------------------------------------------------------------- the tab "Connectors & skills"

const tools = { value: null, range: 'all', text: '', open: '', uses: null, next: 0, seq: 0, find: Object.assign(el('input'), { type: 'search', placeholder: 'Find a skill', autocomplete: 'off' }), pick: el('select') };
tools.find.setAttribute('aria-label', 'Find a skill. Press / to jump here');
tools.pick.setAttribute('aria-label', 'Which time');
tools.pick.append(...[['today', 'Today'], ['7', '7 days'], ['30', '30 days'], ['all', 'All']].map(([value, text]) => Object.assign(el('option', '', text), { value })));
tools.pick.value = 'all';
$('x-bar').append(el('span', 'jsel', tools.pick), el('label', 'find', icon('find'), tools.find));
tools.find.oninput = () => { tools.text = tools.find.value; drawTools(); };
tools.pick.onchange = () => { tools.range = tools.pick.value; tools.uses = null; tools.next = 0; lookTools(); };
/** Two parts in this tab: the connectors, or the skills. The buttons say how many there are. */
function showPart(part) {
  tools.part = part === 'skills' ? 'skills' : 'conns';
  for (const p of ['conns', 'skills']) { $(`x-part-${p}`).hidden = p !== tools.part; $(`x-go-${p}`).setAttribute('aria-pressed', String(p === tools.part)); }
  try { sessionStorage.setItem('claude-watch-part', tools.part); } catch { /* a private window */ }
}
$('x-go-conns').onclick = () => showPart('conns');
$('x-go-skills').onclick = () => showPart('skills');
try { showPart(sessionStorage.getItem('claude-watch-part')); } catch { showPart('conns'); }
const times = n => `${n} time${n === 1 ? '' : 's'}`;

/** The tab: the same connector lists as the window, and every skill with how often it was used. A click on a skill shows when and where. */
function drawTools() {
  if (conns.value) {
    setText($('x-clead'), $('c-lead').textContent);
    $('x-conns').replaceChildren(...[...$('c-body').childNodes].map(n => n.cloneNode(true)));
  } else setText($('x-clead'), 'Looking…');
  const c = conns.value, v = tools.value;
  setText($('x-go-conns'), c && Array.isArray(c.connected) && c.state !== 'reading' ? `Connectors · ${c.connected.length} connected` : 'Connectors');
  setText($('x-go-skills'), v && v.state === 'ready' ? `Skills · ${v.used} used` : 'Skills');
  if (!v) { setText($('x-slead'), 'Looking…'); return; }
  const p = v.progress, total = v.skills.reduce((sum, s) => sum + s.claude + s.you, 0);
  setText($('x-slead'), v.state === 'reading' ? `Looking through the logs of Claude for the first time${p && p.all ? `: ${p.done} of ${p.all}` : ''}. This can take a few minutes…`
    : `${v.used} of ${v.skills.length} skills were used, ${times(total)} together. From the logs of Claude on this computer; Claude removes old logs, so earlier uses can be missing.`);
  const find = tools.text.trim().toLowerCase(), shown = v.skills.filter(s => !find || s.name.toLowerCase().includes(find));
  const used = shown.filter(s => s.claude + s.you), never = shown.filter(s => !(s.claude + s.you));
  const row = s => {
    const open = tools.open === s.name, b = el('button', 'xrow', el('b', '', s.name), el('span', 'xnum', String(s.claude + s.you)),
      el('small', '', `Claude chose it ${times(s.claude)} · you typed it ${times(s.you)}${s.runs ? ` · ${s.runs} in automatic runs` : ''}${s.last ? ` · last ${span(now() - s.last)} ago` : ''}`));
    b.type = 'button';
    b.setAttribute('aria-expanded', String(open));
    b.onclick = () => { tools.open = open ? '' : s.name; tools.uses = null; drawTools(); if (!open) askUses(); };
    return el('li', open ? 'open' : '', b, open ? usesOf(s) : null);
  };
  const more = el('details', 'c-more', el('summary', '', `Not used ${tools.range === 'all' ? 'yet' : 'in this time'} (${never.length})`), el('p', '', never.map(s => s.name).join(', ')));
  more.open = !!$('x-skills').querySelector('details[open]') || (!!find && !used.length);
  $('x-skills').replaceChildren(used.length ? el('ul', 'xlist', ...used.map(row)) : el('p', 'c-hint', v.state === 'reading' ? '' : find ? 'No used skill has this name.' : 'No skill was used in this time.'), ...(never.length ? [more] : []));
}
/** When and where one skill was used. A use in a session that is on the tab Now opens that session. */
function usesOf(s) {
  const u = tools.uses && tools.uses.name === s.name ? tools.uses : null;
  if (!u) return el('p', 'c-hint', 'Looking…');
  const line = x => {
    const known = !!data && (data.sessions || []).some(q => q.id === x.sid), day = new Date(x.at);
    const open = known ? button('p-btn', 'Open session', () => openSession(x.sid)) : null;
    return el('li', '', el('b', '', day.toLocaleString([], { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })),
      el('span', '', [x.repo || 'Unknown folder', x.tree].filter(Boolean).join(' · ')), el('small', '', `${x.by === 'you' ? 'You typed it' : 'Claude chose it'}${x.auto ? ' · automatic run' : ''}`), open);
  };
  return el('div', 'xuses', el('ul', '', ...u.uses.map(line)), u.total > u.uses.length ? el('p', 'c-hint', `The newest ${u.uses.length} of ${u.total}.`) : null);
}
async function askUses() {
  const name = tools.open, n = ++tools.seq;
  if (!name) return;
  try {
    const r = await fetch(`api/skills?range=${encodeURIComponent(tools.range)}&name=${encodeURIComponent(name)}`, { cache: 'no-store' });
    if (!r.ok || n !== tools.seq) return;
    tools.uses = await r.json();
    drawTools();
  } catch { /* the banner already says that there is no connection */ }
}
async function askTools() {
  tools.next = Infinity;
  try {
    const r = await fetch(`api/skills?range=${encodeURIComponent(tools.range)}`, { cache: 'no-store' });
    if (r.ok) { const before = tools.value && JSON.stringify(tools.value.skills); tools.value = await r.json(); if (tools.open && before !== JSON.stringify(tools.value.skills)) askUses(); }
    drawTools();
  } catch { /* the banner already says that there is no connection */ }
  tools.next = Date.now() + (!tools.value || tools.value.state === 'reading' ? 2000 : 20_000);
}
const lookTools = () => { if (page === 'tools' && !document.hidden && !document.body.classList.contains('choosing') && Date.now() >= tools.next) askTools(); };

const lookConns = () => { if (!THEIRS && !document.hidden && !document.body.classList.contains('choosing') && Date.now() >= conns.next) askConns(); };
refresh().then(() => { lookConns(); openAlerted(); });     // together with the first answer about the sessions
setInterval(lookConns, 1000);
setInterval(lookTools, 1000);
