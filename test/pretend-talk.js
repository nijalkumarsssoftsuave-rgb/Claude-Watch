'use strict';
// A pretend Claude Code for the tests of talk.js and work.js. No model is asked and nothing leaves the computer: it only plays lines
// that look like those of the real one (as they were seen on a real PC with Claude Code 2.1.358).
//
// "node pretend-talk.js <log file> <options of Claude…>" is the hidden Claude of a talk. It reads questions from its input and
// writes down how it was started and what it heard. The first word of a question says what it plays:
//   tools   it reads three files between two texts          plain   only the last line has the text
//   limit   the plan limit is reached                       steps   it gave up after too many steps      broken   another failure
//   slow    it begins to write and then hangs, also when its input ends      silent   it says nothing at all
//   die     it begins to write and then the program ends    anything else: a normal answer, "You asked: <question>"
// session(dir) is the Claude that claude-watch-work.js starts in its window: a cli.js in a pretend npm folder calls it.
const fs = require('node:fs');
const path = require('node:path');

const MODEL = 'claude-haiku-5-5';
const usage = () => ({ input_tokens: 3, output_tokens: 40, cache_read_input_tokens: 2000, cache_creation_input_tokens: 500 });       // 2543 together

// ---------------------------------------------------------------- the lines of a turn, one function for each kind

const init = (model = MODEL) => ({ type: 'system', subtype: 'init', model, tools: ['Glob', 'Grep', 'Read'], mcp_servers: [], permissionMode: 'default', session_id: 's', uuid: 'u' });
const event = e => ({ type: 'stream_event', event: e, session_id: 's', parent_tool_use_id: null, uuid: 'u' });
const messageStart = () => event({ type: 'message_start', message: { id: 'msg', role: 'assistant', model: MODEL, content: [] } });
const blockStart = (index, block = { type: 'text', text: '' }) => event({ type: 'content_block_start', index, content_block: block });
const delta = (index, text) => event({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } });
const thought = (index, thinking) => event({ type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking } });
const input = (index, partial_json) => event({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json } });
const blockStop = index => event({ type: 'content_block_stop', index });
const messageEnd = () => [event({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 40 } }), event({ type: 'message_stop' })];
/** One finished piece. */
const piece = (content, model = MODEL) => ({ type: 'assistant', message: { id: 'msg', role: 'assistant', model, content: [content], usage: usage() }, parent_tool_use_id: null, session_id: 's' });
const text = t => ({ type: 'text', text: t });
const tool = (id, name, args) => ({ type: 'tool_use', id, name, input: args });
const toolResult = id => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] }, parent_tool_use_id: null, session_id: 's' });
const result = (words, more = {}) => ({ type: 'result', subtype: 'success', is_error: false, result: words, num_turns: 1, duration_ms: 1200, total_cost_usd: 0.001, usage: usage(), modelUsage: { [MODEL]: {} },
  permission_denials: [], session_id: 's', ...more });
/** Lines that the real one also sends and that mean nothing here. */
const noise = () => [{ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } }, { type: 'system', subtype: 'status', status: 'requesting' }];

/** A text block the way it comes: it starts, grows in pieces, is complete, and ends. */
const written = (index, pieces) => [blockStart(index), ...pieces.map(p => delta(index, p)), piece(text(pieces.join(''))), blockStop(index)];
/** A tool that Claude uses, with its answer. */
const used = (index, id, name, args) => [blockStart(index, { type: 'tool_use', id, name, input: {} }), input(index, JSON.stringify(args)), piece(tool(id, name, args)), blockStop(index)];

/** Everything that a normal answer brings, from the first line to the last. */
function normal(question) {
  const words = ['You asked: ', question.slice(0, Math.ceil(question.length / 2)), question.slice(Math.ceil(question.length / 2))];
  return [init(), ...noise(), messageStart(), blockStart(0, { type: 'thinking', thinking: '' }), thought(0, 'Let me see.'), piece({ type: 'thinking', thinking: 'Let me see.' }), blockStop(0),
    ...written(1, words), ...messageEnd(), result(words.join(''))];
}
/** An answer with three tools between two texts. The last line only has the last text, like the real one. */
function withTools() {
  return [init(), messageStart(), ...written(0, ['Let me ', 'look.']), ...used(1, 't1', 'Read', { file_path: 'cart.js' }), ...messageEnd(), toolResult('t1'),
    messageStart(), ...used(0, 't2', 'Grep', { pattern: 'total' }), ...used(1, 't3', 'Read', { file_path: 'price.js' }), ...messageEnd(), toolResult('t2'), toolResult('t3'),
    messageStart(), ...written(0, ['It is in ', 'cart.js.']), ...messageEnd(), result('It is in cart.js.', { num_turns: 3 })];
}
const LIMIT = 'Claude usage limit reached. Your limit will reset at 5pm.';
const failures = {
  limit: () => [init(), piece(text(LIMIT), '<synthetic>'), result(LIMIT, { is_error: true })],
  steps: () => [init(), ...written(0, ['I looked at many files.']), result(undefined, { subtype: 'error_max_turns', is_error: true })],
  broken: () => [init(), result(undefined, { subtype: 'error_during_execution', is_error: true, errors: ['The model is not available.', 'Try again later.'] })],
};

/**
 * A test that is over writes this file, and a pretend Claude that is still there then ends by itself. So no test has to end one by
 * its process number: Windows gives the number of an ended program to a new one quite soon, and that could be a program of yours.
 */
function leaveWhen(file) {
  setInterval(() => { if (fs.existsSync(file)) process.exit(0); }, 100);
  setTimeout(() => process.exit(0), 600_000);
}

// ---------------------------------------------------------------- the hidden Claude of a talk

function play(log) {
  const note = what => fs.appendFileSync(log, `${JSON.stringify({ pid: process.pid, ...what })}\n`);
  const out = (lines, then) => process.stdout.write(lines.map(l => `${JSON.stringify(l)}\n`).join(''), then);
  let rest = '', stay = false;
  note({ started: true, args: process.argv.slice(3), env: process.env, cwd: process.cwd() });
  const answer = said => {
    const question = said.includes('My question: ') ? said.slice(said.lastIndexOf('My question: ') + 13) : said, kind = question.split(/\s/)[0];
    if (kind === 'silent') { stay = true; return; }
    if (kind === 'slow' || kind === 'die') {
      stay = kind === 'slow';
      out([init(), messageStart(), blockStart(0), delta(0, 'One mo'), delta(0, 'ment')], kind === 'die' ? () => process.exit(3) : undefined);
    } else if (kind === 'tools') out(withTools());
    else if (kind === 'plain') out([init(), result('Only the last line has this text.')]);
    else out(failures[kind] ? failures[kind]() : normal(question));
  };
  process.stdin.setEncoding('utf8').on('data', d => {
    rest += d;
    for (let i; (i = rest.indexOf('\n')) >= 0;) {
      const m = JSON.parse(rest.slice(0, i));
      rest = rest.slice(i + 1);
      if (m.type !== 'user') continue;
      const said = m.message.content[0].text;
      note({ heard: said });
      answer(said);
    }
  }).on('end', () => { note({ inputEnded: true }); if (!stay) process.exit(0); });
  leaveWhen(`${log}.leave`);
}

/** The program that a test gives to Talks, and what the pretend Claudes wrote into the log: [{ pid, started, args, env, cwd }, { pid, heard }, …]. */
const program = log => ({ cmd: process.execPath, args: [__filename, log] });
const told = log => { try { return fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };

// ---------------------------------------------------------------- the Claude of a session in a terminal window

/**
 * Writes down in `dir` how it was started (seen.json), and then does what mode.txt there says: 'wait' until somebody ends it,
 * 'quit' after a moment, 'crash' at once the way an old Claude Code does, or 'stubborn': it does not end when asked nicely.
 */
function session(dir) {
  let mode = 'wait';
  try { mode = fs.readFileSync(path.join(dir, 'mode.txt'), 'utf8').trim() || mode; } catch { /* the usual one */ }
  fs.writeFileSync(path.join(dir, 'seen.tmp'), JSON.stringify({ pid: process.pid, args: process.argv.slice(2), env: process.env, cwd: process.cwd(), mode }));
  fs.renameSync(path.join(dir, 'seen.tmp'), path.join(dir, 'seen.json'));
  if (mode === 'crash') { process.stderr.write("error: unknown option '--session-id'\n"); process.exit(1); }
  if (mode === 'stubborn') process.on('SIGTERM', () => {});
  process.stdout.write('The pretend Claude is at work.\n');
  leaveWhen(path.join(dir, 'leave'));
  if (mode === 'quit') setTimeout(() => process.exit(0), 300);
}

module.exports = { MODEL, LIMIT, init, event, messageStart, blockStart, delta, thought, input, blockStop, messageEnd, piece, text, tool, toolResult, result, noise, written, used, normal, withTools, failures,
  program, told, session };
// "node --test" starts every file of this folder once, without a word after its name: then there is nothing to play.
if (require.main === module && process.argv[2]) play(process.argv[2]);
