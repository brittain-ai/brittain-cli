'use strict';

// docs/PLAN.md M5: render snapshot tests over a scripted run.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createRenderer } = require('../../src/cli/render');
const { createMarkdownRenderer } = require('../../src/cli/markdown');

function sink() {
  let text = '';
  return { write: (chunk) => { text += chunk; }, text: () => text };
}

const SCRIPT = [
  ['stream:state', 'starting'],
  ['stream:thinking', 'Let me look at the file'],
  ['stream:thinking', ' first.'],
  ['stream:token', 'I will '],
  ['stream:token', 'read it.'],
  ['stream:message', 'I will read it.'],
  ['stream:toolcall', { name: 'read_file', args: { path: 'greet.js' } }],
  ['stream:toolresult', { name: 'read_file', result: "console.log('hello');\n" }],
  ['stream:toolcall', { name: 'write_file', args: { path: 'x.js', content: 'x' } }],
  ['stream:toolresult', { name: 'write_file', result: '(call denied by user)', denied: true }],
  ['stream:info', 'Tool result from "run_command" was 90,000 characters.'],
  ['stream:token', '## Summary\n\nThe file prints **hello**.\n- uses `console.log`\n'],
  ['stream:token', '```js\nconsole.log(1);\n```\nDone'],
  ['stream:message', '…'],
  ['stream:stats', { contextTokens: 900, contextLength: 8192, tokPerSec: 42.5, scope: 'provider' }],
  ['stream:cost', { text: '$0.00012 · 900 in · 40 out', cost: 0.00012, sessionText: '' }],
  ['stream:done', { ok: true }],
];

const EXPECTED = [
  '✻ Thought (30 chars)',
  'I will read it.',
  '● read_file greet.js',
  '  ⎿ 1 line',
  '● write_file x.js',
  '  ⎿ ✗ call denied by user',
  '! Tool result from "run_command" was 90,000 characters.',
  'Summary',
  '',
  'The file prints hello.',
  '• uses console.log',
  '  ┌─ js',
  '  │ console.log(1);',
  '  └─',
  'Done',
  '  900 in · 40 out · 42.5 tok/s · $0.00012',
  '',
].join('\n');

test('a scripted run renders to the expected transcript (buffered, no color)', () => {
  const out = sink();
  const renderer = createRenderer({ out, color: false, live: false });
  for (const [channel, payload] of SCRIPT) renderer.handle(channel, payload);
  renderer.endTurn({ promptTokens: 900, evalTokens: 40 });
  assert.equal(out.text(), EXPECTED);
});

test('color adds styling without changing the words', () => {
  const out = sink();
  const renderer = createRenderer({ out, color: true, live: false });
  for (const [channel, payload] of SCRIPT) renderer.handle(channel, payload);
  renderer.endTurn({ promptTokens: 900, evalTokens: 40 });
  // eslint-disable-next-line no-control-regex
  assert.equal(out.text().replace(/\x1b\[[0-9;]*m/g, ''), EXPECTED);
  assert.match(out.text(), /\x1b\[1m/);
});

test('live mode shows tokens as they arrive, then restyles the finished line', () => {
  const out = sink();
  const renderer = createRenderer({ out, color: true, live: true, columns: () => 80 });
  renderer.handle('stream:token', 'Hello **wor');
  assert.equal(out.text(), 'Hello **wor', 'raw tokens appear immediately');
  renderer.handle('stream:token', 'ld**\n');
  // The raw line is erased (\r + clear) and rewritten with bold applied.
  assert.equal(out.text(), 'Hello **wor' + 'ld**' + '\r\x1b[J' + 'Hello \x1b[1mworld\x1b[22m\n');
});

test('live reasoning is streamed dimmed, then collapsed to one line', () => {
  const out = sink();
  const renderer = createRenderer({ out, color: false, live: true, columns: () => 20 });
  renderer.handle('stream:thinking', 'a'.repeat(45)); // three rows at 20 columns
  renderer.handle('stream:token', 'Answer\n');
  const text = out.text();
  assert.ok(text.startsWith('a'.repeat(45)));
  assert.match(text, /\r\x1b\[2A\x1b\[J✻ Thought \(45 chars\)\n/);
  assert.match(text, /Answer\n$/);
});

test('blank lines opening an answer are dropped, so the answer sits right under the thought', () => {
  for (const live of [false, true]) {
    const out = sink();
    const renderer = createRenderer({ out, color: false, live, columns: () => 80 });
    renderer.handle('stream:thinking', 'Recall the earlier question.');
    renderer.handle('stream:token', '\n');
    renderer.handle('stream:token', '\n  \nYou asked about render.js.\n\nIt adds the newline.');
    renderer.handle('stream:message', '…');
    // Live mode rewrites each finished line in place, so it is checked only
    // for what matters here: nothing between the thought and the answer.
    const expected = live ? /✻ Thought \(28 chars\)\nYou asked/ : /✻ Thought \(28 chars\)\nYou asked about render\.js\.\n\nIt adds the newline\.\n$/;
    assert.match(out.text(), expected, live ? 'live' : 'buffered');
  }
  // The next message after a tool call is trimmed too.
  const out = sink();
  const renderer = createRenderer({ out });
  renderer.handle('stream:token', 'First.');
  renderer.handle('stream:message', 'First.');
  renderer.handle('stream:toolcall', { name: 'read_file', args: { path: 'a' } });
  renderer.handle('stream:token', '\n\nSecond.');
  renderer.handle('stream:message', 'Second.');
  assert.equal(out.text(), 'First.\n● read_file a\nSecond.\n');
});

test('a failed run and a stop are reported plainly', () => {
  const out = sink();
  const renderer = createRenderer({ out });
  renderer.handle('stream:done', { ok: false, error: 'provider request failed (500)' });
  renderer.handle('stream:done', { ok: true, stopped: true });
  assert.equal(out.text(), '✗ provider request failed (500)\nStopped.\n');
});

test('the status line reports context use from conversation-scoped stats', () => {
  const renderer = createRenderer({ out: sink() });
  renderer.handle('stream:stats', { contextTokens: 2048, contextLength: 8192, scope: 'conversation' });
  assert.equal(renderer.contextPercent(), 25);
});

test('markdown renders headings, emphasis, code, lists, quotes and rules', () => {
  const md = createMarkdownRenderer({ color: false });
  assert.equal(md.render('# Title\n1) first\n* second\n> quoted\n---\nuse `a**b**`'), 'Title\n1. first\n• second\n│ quoted\n────────────────────\nuse a**b**');
});

test('markdown renders italics, strikethrough, links and table rows, and leaves 2*3*4 and snake_case alone', () => {
  const md = createMarkdownRenderer({ color: false });
  assert.equal(md.render('an *it* _too_ ~~old~~ 2*3*4 snake_case_name [docs](https://e.x) [https://e.x](https://e.x)'),
    'an it too old 2*3*4 snake_case_name docs (https://e.x) https://e.x');
  assert.equal(md.render('| a | **b** |\n|---|:--:|'), 'a │ b\n────┼─────');
});

test('emphasis never reaches inside a URL, and a URL may hold parentheses', () => {
  const md = createMarkdownRenderer({ color: false });
  assert.equal(md.render('[docs](https://x.com/_a_/b) and https://y.com/*c*/_d_. _it_'),
    'docs (https://x.com/_a_/b) and https://y.com/*c*/_d_. it');
  assert.equal(md.render('[wiki](https://en.wikipedia.org/wiki/Foo_(bar)).'),
    'wiki (https://en.wikipedia.org/wiki/Foo_(bar)).');
  assert.equal(md.render('[https://x.com/_y_](https://x.com/_y_)'), 'https://x.com/_y_');
});

test('bold and italics can span inline code, and markers inside code stay literal', () => {
  const md = createMarkdownRenderer({ color: true });
  const out = md.render('**Why not just `npm run deploy`?** and *see `x*y`*');
  // eslint-disable-next-line no-control-regex
  assert.equal(out.replace(/\x1b\[[0-9;]*m/g, ''), 'Why not just npm run deploy? and see x*y');
  assert.ok(out.startsWith('\x1b[1mWhy not just \x1b[36mnpm run deploy\x1b[39m?\x1b[22m'), JSON.stringify(out));
});

test('tool results are relative to the working directory and clipped to the terminal width', () => {
  const out = sink();
  const renderer = createRenderer({ out, columns: () => 40, cwd: () => '/work/proj' });
  renderer.handle('stream:toolcall', { name: 'run_command', args: { command: 'npm test' } });
  renderer.handle('stream:toolresult', { name: 'edit_file', result: 'Edited /work/proj/src/a.js: replaced 1 occurrence(s). Syntax check: OK' });
  const lines = out.text().split('\n');
  assert.equal(lines[0], '● run_command $ npm test');
  assert.match(lines[1], /^ {2}⎿ Edited src\/a\.js: replaced/);
  assert.ok(lines[1].length <= 40 && lines[1].endsWith('…'), lines[1]);
});

test('the spinner draws only in live mode and is erased before the next output', () => {
  const quiet = sink();
  const buffered = createRenderer({ out: quiet });
  buffered.startSpinner('Thinking');
  assert.equal(quiet.text(), '');
  const out = sink();
  const renderer = createRenderer({ out, live: true });
  renderer.startSpinner('Thinking');
  assert.match(out.text(), /Thinking… 0\.0s · Ctrl-C to stop/);
  renderer.handle('stream:token', 'Hi');
  assert.ok(out.text().endsWith('\r\x1b[KHi'), JSON.stringify(out.text().slice(-12)));
  renderer.stopSpinner();
});

test('endTurn reports the elapsed time when given', () => {
  const out = sink();
  const renderer = createRenderer({ out });
  renderer.endTurn({ promptTokens: 10, evalTokens: 2, seconds: 75 });
  assert.equal(out.text(), '  1m 15s · 10 in · 2 out\n');
});

// CLI addition: the chat-naming call finishes after the first reply. Its cost
// used to replace the turn's, so the line read "Title: free".
test('the chat-naming cost sits beside the turn cost instead of replacing it', () => {
  const out = sink();
  const renderer = createRenderer({ out, color: false, live: false });
  renderer.handle('stream:cost', { text: '$0.00420 · 24,033 in · 484 out', cost: 0.0042, sessionText: '' });
  renderer.handle('stream:cost', { source: 'title', text: 'Title: free · 300 in · 8 out', cost: 0, sessionText: '' });
  renderer.endTurn({ promptTokens: 24033, evalTokens: 484, seconds: 26 });
  assert.match(out.text(), /24,033 in · 484 out · \$0\.00420 · title free\n$/);

  // The next turn has no naming call, so nothing about the title is carried over.
  renderer.handle('stream:cost', { text: 'free · 25,000 in · 90 out', cost: 0, sessionText: '' });
  renderer.endTurn({ promptTokens: 25000, evalTokens: 90 });
  assert.match(out.text().split('\n').filter(Boolean).at(-1), /^ {2}25,000 in · 90 out · free$/);
});
