'use strict';
// A pretend Claude Code for test/claude-line.test.js: it answers the lines that claude-line.js sends, the way the real one does.
// The first argument is how it behaves: "normal", or "stubborn" (does not end when its input closes).
const mode = process.argv[2];
if (!mode) process.exit(0);          // started alone by "node --test": nothing to play
const out = value => process.stdout.write(`${typeof value === 'string' ? value : JSON.stringify(value)}\n`);
const answer = (id, response) => out({ type: 'control_response', response: { request_id: id, subtype: 'success', response } });
let text = '';
process.stdin.setEncoding('utf8').on('data', d => {
  text += d;
  for (let i; (i = text.indexOf('\n')) >= 0;) {
    const m = JSON.parse(text.slice(0, i));
    text = text.slice(i + 1);
    if (m.type === 'user') {
      out('this line is not JSON');
      out('[1, 2]');
      out({ type: 'assistant', message: { content: [{ type: 'text', text: `You said: ${m.message.content[0].text}` }] } });
      out({ type: 'result', subtype: 'success' });
      continue;
    }
    const { request_id: id, request } = m;
    if (request.subtype === 'initialize') answer(id, { pid: process.pid });
    else if (request.subtype === 'echo') answer(id, { args: process.argv.slice(3), cwd: process.cwd(), env: process.env });
    else if (request.subtype === 'slow') setTimeout(() => answer(id, { slow: true }), request.ms);
    else if (request.subtype === 'silent') { /* never answers */ }
    else if (request.subtype === 'die') process.exit(3);
    else out({ type: 'control_response', response: { request_id: id, subtype: 'error', error: `Unsupported control request subtype: ${request.subtype}` } });
  }
});
process.stdin.on('end', () => { if (mode !== 'stubborn') process.exit(0); });
if (mode === 'stubborn') setInterval(() => {}, 1000);
