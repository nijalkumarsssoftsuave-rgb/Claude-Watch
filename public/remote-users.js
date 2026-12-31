'use strict';
/*
 * The Remote User button and its window. /u/<id>/ is the same page showing that user's Claude Watch (remote-users.js on the server),
 * so switching just opens the other address. Everything is put on the page as text, never as HTML.
 */
(() => {
  const me = (/^\/u\/([\w-]+)\//.exec(location.pathname) || [])[1] || '';
  const $ = id => document.getElementById(id);
  // The page remembers the chosen repo. The next user has other repos, so start with all of them.
  try {
    if (localStorage.getItem('claude-watch-user') !== me) {
      const s = JSON.parse(localStorage.getItem('claude-watch') || '{}');
      localStorage.setItem('claude-watch', JSON.stringify({ ...s, repo: '' }));
      localStorage.setItem('claude-watch-user', me);
    }
  } catch { /* nothing is remembered */ }

  const node = (tag, cls, ...kids) => { const n = document.createElement(tag); if (cls) n.className = cls; n.append(...kids.filter(Boolean)); return n; };
  const btn = (cls, text, onclick, label) => { const b = Object.assign(node('button', cls, text), { type: 'button', onclick }); if (label) b.setAttribute('aria-label', label); return b; };
  const alertOf = text => { const p = node('p', 'verror', text); p.setAttribute('role', 'alert'); return p; };
  const STATUS = { online: ['Online', true], offline: ['Offline', false], 'sign-in': ['Needs a new code', false], 'not-claude-watch': ['Claude Watch not found at this link', false] };
  let users = [], turn = 0;
  const PHONE_PORT = 4319;                                      // remote.js; a colleague who changed it has another number

  async function ask(body, check) {
    let r;
    try {
      r = await fetch(`/api/users${check ? '?check=1' : ''}`, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store' } : { cache: 'no-store' });
    } catch { throw new Error('Claude Watch is not running. Start it again, then reload this page.'); }
    const text = await r.text();
    let d = {};
    try { d = JSON.parse(text); } catch { d = { error: text }; }
    if (!r.ok) throw Object.assign(new Error(d.error || 'Something went wrong.'), { problem: d.problem, status: r.status });
    return d;
  }

  const box = () => $('ru');
  const show = (head, count, ...parts) => {
    $('ru-title').textContent = head;
    $('ru-state').replaceChildren(...(count ? [node('span', 'vcount', count)] : []));
    $('ru-body').replaceChildren(...parts.filter(Boolean));
  };
  const visit = id => { if (id === me) box().close(); else location.assign(`${id ? `/u/${id}/` : '/'}${location.hash}`); };

  function row(id, name, about, ...acts) {
    const now = id === me;
    const li = node('li', `ru-user${now ? ' now' : ''}`, node('div', 'ru-who', node('b', '', name), ...about),
      node('div', 'ru-acts', btn('p-btn main', now ? 'Open now' : 'Open', () => visit(id), now ? `${name}, open now` : `Open ${name}`), ...acts));
    if (now) li.setAttribute('aria-current', 'true');
    return li;
  }
  function list(problem) {
    const rows = [row('', 'This computer', [node('small', '', 'Your own Claude Watch')]), ...users.map(u => {
      const [text, on] = u.status ? STATUS[u.status] || STATUS.offline : ['Checking…', false];
      return row(u.id, u.name, [node('small', '', node('i', `p-dot${on ? ' on' : ''}`), text), node('small', '', u.link)],
        btn('p-btn', 'Edit', () => form(u), `Edit ${u.name}`), btn('p-btn', 'Remove', () => remove(u), `Remove ${u.name}`));
    })];
    show('Remote users', `${users.length} user${users.length === 1 ? '' : 's'}`, problem && alertOf(problem), node('ul', 'ru-list', ...rows),
      node('div', 'ru-foot', btn('p-btn', '+ Add user', () => form(null))));
  }

  async function remove(u) {
    if (!confirm(`Remove ${u.name} from this page? Their Claude Watch is not changed.`)) return;
    try {
      await ask({ remove: u.id });
      if (u.id === me) return location.assign('/');
      users = users.filter(x => x.id !== u.id);
      list();
    } catch (e) { list(e.message); }
    return undefined;
  }

  function form(u) {
    turn++;                                                     // a check that is still running must not replace the form
    const field = (label, props) => { const i = Object.assign(document.createElement('input'), props); return [i, node('label', 'vfield', node('span', '', label), i)]; };
    const [name, a] = field('Name', { value: u ? u.name : '', required: true, maxLength: 60, autocomplete: 'off' });
    const [link, b] = field('ngrok link', { value: u ? u.link : '', required: true, placeholder: 'something.ngrok-free.app', inputMode: 'url', autocapitalize: 'none', spellcheck: false, autocomplete: 'off' });
    const [code, c] = field(u ? '6-digit code (only for a new sign-in)' : '6-digit code', { required: !u, maxLength: 7, placeholder: '000 000', inputMode: 'numeric', autocomplete: 'one-time-code' });
    const error = alertOf(''), save = Object.assign(node('button', 'vbtn', u ? 'Save' : 'Connect'), { type: 'submit' });
    error.hidden = true;
    const f = node('form', 'ru-form', a, b, c,
      node('p', 'vnote', `On that person’s computer: Claude Watch → phone button → Turn on → New code. Then run: ngrok http https://localhost:${PHONE_PORT}`), error,
      node('div', 'ru-foot', btn('p-btn', 'Back', () => open()), save));
    f.onsubmit = async e => {
      e.preventDefault();
      save.disabled = true;
      save.textContent = 'Connecting…';
      error.hidden = true;
      try {
        const r = await ask({ id: u ? u.id : undefined, name: name.value, link: link.value, code: code.value });
        if (r.user.id === me) location.reload(); else location.assign(`/u/${r.user.id}/${location.hash}`);
      } catch (err) {
        error.textContent = err.message;
        error.hidden = false;
        save.disabled = false;
        save.textContent = u ? 'Save' : 'Connect';
        if (err.problem === 'wrong-code' || err.problem === 'sign-in') { code.value = ''; code.focus(); }
      }
    };
    show(u ? 'Edit user' : 'Add user', '', f);
    name.focus();
  }

  async function open() {
    if (!box().open) box().showModal();
    const mine = ++turn;
    if (users.length) list(); else show('Remote users', '', node('p', '', 'Loading…'));
    try {
      const r = await ask(null, true);
      users = r.users;
      if (mine === turn && box().open) list();
    } catch (e) { if (mine === turn) list(e.message); }
  }

  $('userbtn').onclick = open;
  $('ru-close').onclick = () => box().close();
  box().onclick = e => { if (e.target === box()) box().close(); };
  box().onkeydown = e => e.stopPropagation();                   // "/" and Escape also mean something on the page below
  // Videos, Chat, Kafa Brain, Jira and Connectors & skills belong to each person's own computer.
  if (me) for (const id of ['tab-videos', 'tab-chat', 'tab-kafa', 'tab-jira', 'tab-tools']) $(id).hidden = true;
  // The button is only for the computer where Claude Watch runs: the server answers nobody else. It also says whose page this is.
  ask().then(r => {
    users = r.users;
    const u = users.find(x => x.id === me);
    if (u) { $('userbtn-text').textContent = `Remote User · ${u.name}`; document.title = `${u.name} · Claude Watch`; }
    $('userbtn').hidden = false;
  }, () => {});
})();
