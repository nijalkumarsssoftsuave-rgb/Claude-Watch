'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Replies } = require('../replies.js');
const core = require('../core.js');
const { tempDir } = require('./helpers.js');

const REPO = { key: 'd:/work/shop', name: 'shop', root: 'D:\\work\\shop', isRepo: true };
const HOME = 'C:\\me\\.claude', HERE = { may: true, here: true }, PHONE = { may: true, here: false };
const waits = (id, more = {}) => ({ id, open: true, auto: false, where: 'Terminal', title: `Title ${id}`, state: 'needs', why: 'asks', text: 'Shall I go on?', code: false, options: [], since: Date.now() - 60_000, repo: REPO, branch: 'main',
  file: `${HOME}\\projects\\p\\${id}.jsonl`, ...more });
const ASK = { questions: [{ question: 'Which payment service first?', header: 'Service', multiSelect: false, options: [{ label: 'Stripe', description: 'Quick to set up' }, { label: 'Razorpay', description: '' }] }] };
const TWO = { questions: [...ASK.questions, { question: 'Which pages?', multiSelect: true, options: [{ label: 'Home' }, { label: 'Cart' }, { label: 'Help' }] }] };
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** The reply part with a list of sessions that it sees. ask() is a session that waits with a hook, and what the hook gets back. */
function setUp({ dataDir = tempDir(), state = 'on', ...more } = {}) {
  const sessions = [], acts = [], logged = [];
  const hooks = { status: () => hooks.state, state, add: f => { acts.push(['add', f]); return { changed: true, backup: 'copy' }; }, remove: f => { acts.push(['remove', f]); return { changed: true, backup: 'copy' }; } };
  const r = new Replies({ dataDir, sessions: () => sessions, folders: () => [HOME], hooks, log: s => logged.push(s), grace: 60, settle: 30, take: 60, ...more });
  const ask = (session, body = { kind: 'stop', text: session.text }) => {
    sessions.push(session);
    const got = {};
    got.answer = Promise.resolve(r.hook({ session: session.id, ...body }, f => { got.gone = f; })).then(a => { got.value = a; return a; });
    return got;
  };
  return { r, sessions, acts, logged, hooks, ask, dataDir };
}
const window_ = (id, input, more) => [waits(id, { why: 'question', ...more }), { kind: 'ask', tool: 'AskUserQuestion', input }];

test('a choice on the page goes back into the session that asked', async () => {
  const { r, sessions, ask } = setUp();
  const got = ask(...window_('aaaaaaaa-1', ASK, { why: 'dialog', text: 'A window is open' }));
  // The page shows the real question, which a terminal session does not write to its log yet.
  const seen = r.dress(sessions[0], HERE);
  assert.deepEqual([seen.why, seen.text, seen.options], ['question', 'Which payment service first?', ['Stripe', 'Razorpay']]);
  assert.deepEqual(seen.ask.questions, [{ text: 'Which payment service first?', multi: false, options: [{ label: 'Stripe', more: 'Quick to set up' }, { label: 'Razorpay', more: '' }] }]);
  const { key } = seen.ask;

  // Nothing half finished goes in, and nothing that belongs to another question.
  assert.throws(() => r.reply({ session: 'aaaaaaaa-1', key, answers: ['  '] }), /Write your reply first/);
  assert.throws(() => r.reply({ session: 'aaaaaaaa-1', key, answers: 'Stripe' }), /Write your reply first/);
  assert.throws(() => r.reply({ session: 'aaaaaaaa-1', key: 'old', answers: ['Stripe'] }), /not waiting for this any more/);
  assert.throws(() => r.reply({ session: 'zzz', key, answers: ['Stripe'] }), /not waiting for this any more/);
  assert.throws(() => r.reply(), /not waiting for this any more/);
  assert.equal(got.value, undefined);

  r.reply({ session: 'aaaaaaaa-1', key, answers: [' Razorpay '] });
  assert.deepEqual(await got.answer, { answers: ['Razorpay'] });
  assert.deepEqual([r.dress(sessions[0], HERE).replied, r.dress(sessions[0], HERE).ask], ['Razorpay', undefined]);
  assert.throws(() => r.reply({ session: 'aaaaaaaa-1', key, answers: ['Stripe'] }), /not waiting for this any more/, 'only the first reply counts');

  Object.assign(sessions[0], { state: 'working', why: 'busy', since: Date.now() });
  assert.equal(r.dress(sessions[0], HERE).replied, 'Razorpay');
  assert.equal(r.dress({ ...sessions[0], since: Date.now() + 60_000 }, HERE).replied, undefined, 'a later turn has nothing to do with it');
});

test('a session that ended with a question wakes up with your words', async () => {
  const { r, sessions, ask } = setUp();
  const one = ask(waits('aaaaaaaa-1')), two = ask(waits('bbbbbbbb-2', { text: 'Which one do you want?\n1. Red\n2. Blue' }));
  assert.deepEqual(r.dress(sessions[1], HERE).ask.questions, [{ text: 'Which one do you want?', multi: false, options: [{ label: 'Red', more: '' }, { label: 'Blue', more: '' }] }]);
  assert.deepEqual(r.dress(sessions[0], HERE).ask.questions, [{ text: 'Shall I go on?', multi: false, options: [{ label: 'Yes', more: '' }, { label: 'No', more: '' }] }]);
  r.reply({ session: 'aaaaaaaa-1', key: r.dress(sessions[0], HERE).ask.key, answers: ['yes, & keep <b>it</b> short\nthank you'] });
  assert.equal((await one.answer).say, `${core.FROM_YOU}\n\nyes, & keep <b>it</b> short\nthank you`);
  assert.equal(r.dress(sessions[0], HERE).replied, 'yes, & keep <b>it</b> short thank you');
  assert.equal(two.value, undefined, 'the other session still waits');
  // A turn that ends without a question has nothing to wait for.
  assert.deepEqual(await ask(waits('cccccccc-3', { text: 'All done.' })).answer, {});
  assert.deepEqual(await r.hook({ kind: 'nonsense', session: 'x' }), {});
});

test('several questions at once need an answer each', async () => {
  const { r, sessions, ask } = setUp();
  const got = ask(...window_('aaaaaaaa-1', TWO));
  const { key, questions } = r.dress(sessions[0], HERE).ask;
  assert.deepEqual(questions.map(q => [q.text, q.multi, q.options.length]), [['Which payment service first?', false, 2], ['Which pages?', true, 3]]);
  assert.throws(() => r.reply({ session: 'aaaaaaaa-1', key, answers: ['Stripe'] }), /Every question needs an answer/);
  r.reply({ session: 'aaaaaaaa-1', key, answers: ['Stripe', 'Home, Help'] });
  assert.deepEqual(await got.answer, { answers: ['Stripe', 'Home, Help'] });
  assert.equal(r.dress(sessions[0], HERE).replied, 'Stripe · Home, Help');
});

test('a command, an edit and a plan are only shown, never answered', async () => {
  const { r, sessions, ask } = setUp();
  const list = [['Bash', { command: 'npm run deploy' }, 'permission', 'npm run deploy', true], ['Edit', { file_path: 'D:\\work\\shop\\pay.js' }, 'permission', 'pay.js', false], ['ExitPlanMode', { plan: '# Plan\nFirst this' }, 'plan', 'Plan: First this', false]];
  for (const [i, [tool, input, why, text, code]] of list.entries()) {
    const got = ask(waits(`s${i}`, { why: 'dialog', text: 'A window is open' }), { kind: 'ask', tool, input });
    assert.deepEqual(await got.answer, {}, 'no decision, ever');
    const s = r.dress(sessions[i], HERE);
    assert.deepEqual([s.why, s.text, s.code, s.ask, s.hint], [why, text, code, undefined, undefined]);
    assert.throws(() => r.reply({ session: `s${i}`, key: '', answers: ['yes'] }), /not waiting for this any more/);
  }
});

test('what you answer in Claude itself lets the hook go', async () => {
  const { r, sessions, ask } = setUp();
  const a = ask(waits('aaaaaaaa-1')), c = ask(waits('bbbbbbbb-2')), d = ask(waits('cccccccc-3')), e = ask(...window_('dddddddd-4', ASK));
  r.tick();
  sessions[0].state = 'working';                                                   // answered there
  sessions[2].state = 'finished';
  sessions[3].why = 'asks';                                                        // the window was closed
  sessions.splice(1, 1);                                                           // closed
  r.tick();
  assert.deepEqual([await a.answer, await c.answer, await d.answer, await e.answer], [{}, {}, {}, {}]);
  // A hook can be quicker than the status of its session: it is not sent away at once.
  const early = ask(waits('eeeeeeee-5', { state: 'working', why: 'busy' }));
  r.tick();
  await sleep(5);
  assert.equal(early.value, undefined);
  await sleep(80);
  r.tick();
  assert.deepEqual(await early.answer, {});
});

test('a session of another repo does not wait for a reply here', async () => {
  const mine = new Map([['aaaaaaaa-1', true], ['bbbbbbbb-2', false]]), { r, ask } = setUp({ mine: id => mine.get(id) });
  const a = ask(waits('aaaaaaaa-1')), b = ask(waits('bbbbbbbb-2')), c = ask(...window_('cccccccc-3', ASK)), d = ask(waits('dddddddd-4'));
  assert.deepEqual(await b.answer, {}, 'at once');
  r.tick();
  await sleep(5);
  assert.deepEqual([a.value, c.value, d.value], [undefined, undefined, undefined], 'of the last two it is not known yet where they work');
  mine.set('cccccccc-3', false);
  r.tick();
  assert.deepEqual(await c.answer, {}, 'as soon as it is known');
  await sleep(80);
  r.tick();
  assert.deepEqual(await d.answer, {}, 'nobody knows it, so it does not wait for hours');
  assert.equal(a.value, undefined);
  mine.set('aaaaaaaa-1', false);                                                    // you follow another repo now
  r.tick();
  assert.deepEqual(await a.answer, {});
});

test('a menu that you open does not end the question under it', async () => {
  const { r, sessions, ask } = setUp();
  const got = ask(waits('aaaaaaaa-1'));
  r.tick();
  Object.assign(sessions[0], { why: 'dialog', text: 'A window is open' });
  r.tick();
  assert.equal(r.dress(sessions[0], HERE).ask, undefined);
  Object.assign(sessions[0], { why: 'asks', text: 'Shall I go on?' });
  const { key } = r.dress(sessions[0], HERE).ask;
  r.reply({ session: 'aaaaaaaa-1', key, answers: ['yes'] });
  assert.match((await got.answer).say, /yes$/);
});

test('says where else to answer when a question has no hook, and when Claude did not take the reply', async () => {
  const { r, sessions, ask, hooks } = setUp();
  sessions.push(waits('aaaaaaaa-1', { since: Date.now() }));
  assert.equal(r.dress(sessions[0], HERE).hint, undefined, 'the hook may still come');
  sessions[0].since -= 1000;
  assert.equal(r.dress(sessions[0], HERE).hint, 'there');
  assert.equal(r.dress(sessions[0], { may: false }).hint, undefined);
  hooks.state = 'off';
  r.checked.clear();
  assert.equal(r.dress(sessions[0], HERE).hint, 'setup');
  assert.equal(r.dress(sessions[0], PHONE).hint, 'there', 'a phone cannot set it up');
  assert.equal(r.dress({ ...sessions[0], file: 'D:\\elsewhere\\x.jsonl' }, HERE).hint, 'there');

  const got = ask(waits('bbbbbbbb-2'));
  r.reply({ session: 'bbbbbbbb-2', key: r.dress(sessions[1], HERE).ask.key, answers: ['yes'] });
  await got.answer;
  assert.equal(r.dress(sessions[1], HERE).replied, 'yes');
  await sleep(80);
  assert.deepEqual([r.dress(sessions[1], HERE).replied, r.dress(sessions[1], HERE).hint], [undefined, 'lost']);
});

test('a phone may reply only after you allowed it on the computer, and that is remembered', async () => {
  const { r, sessions, ask, dataDir } = setUp();
  ask(waits('aaaaaaaa-1'));
  assert.equal(r.phone, false);
  assert.equal(r.dress(sessions[0], { may: false }).ask, undefined);
  r.act({ phone: true });
  assert.equal(setUp({ dataDir }).r.phone, true);
  r.act({ phone: 'false' });
  assert.equal(r.phone, true, 'only a real yes or no counts');
  r.act({ phone: false });
  assert.equal(setUp({ dataDir }).r.phone, false);
  assert.deepEqual(fs.readdirSync(dataDir), ['replies.json']);
  fs.writeFileSync(path.join(dataDir, 'replies.json'), 'not json');
  assert.equal(setUp({ dataDir }).r.phone, false);
});

test('the hooks go only into your own Claude folders', () => {
  const { r, acts, logged } = setUp();
  assert.deepEqual(r.status(), { phone: false, folders: [{ folder: HOME, state: 'on' }] });
  assert.throws(() => r.act({ hooks: 'add', folder: 'C:\\Windows' }), /not one of your Claude folders/);
  r.act({ hooks: 'add', folder: HOME });
  r.act({ hooks: 'remove', folder: HOME });
  r.act({ hooks: 'explode', folder: HOME });
  assert.deepEqual(acts, [['add', HOME], ['remove', HOME]]);
  assert.match(logged.join('\n'), /Added the reply hooks[\s\S]*Backup: copy[\s\S]*Removed the reply hooks/);
});

test('a hook that ends by itself takes the reply field away, and the same question keeps its key after a restart', async () => {
  const x = setUp();
  const got = x.ask(waits('aaaaaaaa-1'));
  const { key } = x.r.dress(x.sessions[0], HERE).ask;
  got.gone();
  assert.deepEqual(await got.answer, {});
  assert.equal(x.r.dress(x.sessions[0], HERE).ask, undefined);
  const y = setUp({ dataDir: x.dataDir });
  y.ask(waits('aaaaaaaa-1'));
  assert.equal(y.r.dress(y.sessions[0], HERE).ask.key, key);
  // A newer question of the same session sends the older hook away.
  const old = y.ask(waits('bbbbbbbb-2')), next = y.r.hook({ session: 'bbbbbbbb-2', kind: 'stop', text: 'And now?' });
  assert.deepEqual(await old.answer, {});
  assert.ok(next instanceof Promise);
});
