'use strict';

// The REPL driven in-process over pipes: messages, approvals, questions, slash
// commands, Ctrl-C, and history persistence.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');

const { createRuntime } = require('../../src/core/runtime');
const { createRepl, loadHistory } = require('../../src/cli/repl');
const { createFakeProvider } = require('../helpers/fake-provider');
const { createTestHost, settingsFor } = require('../helpers/test-host');

async function session(t, { turns, lines = [] }) {
  const fake = await createFakeProvider({ turns }).start();
  t.after(() => fake.stop());
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bc-repl-')));
  const bridge = { approve: async () => false, ask: async () => null };
  const host = createTestHost({ settings: settingsFor('ollama', fake) });
  host.approve = (request) => bridge.approve(request);
  host.ask = (request) => bridge.ask(request);
  const runtime = createRuntime({ host, overrides: { cwd } });
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.on('data', (chunk) => { text += chunk; });
  let exited;
  const done = new Promise((resolve) => { exited = resolve; });
  const repl = createRepl({
    runtime, input, output, bridge,
    historyFile: path.join(host.dataDir, 'repl_history'),
    exit: () => exited(),
  });
  repl.start();
  return {
    fake, cwd, host, runtime, repl, input, done,
    output: () => text,
    send(...more) { for (const line of more) input.write(`${line}\n`); },
    end() { input.end(); return done; },
  };
}

test('a message runs, an approval is answered at the prompt, and the answer is shown', async (t) => {
  const s = await session(t, {
    turns: [
      { toolCalls: [{ name: 'write_file', arguments: { path: 'note.txt', content: 'hi' } }] },
      { text: 'Wrote **note.txt**.' },
    ],
  });
  s.send('write a note', 'y');
  await s.end();
  assert.equal(fs.readFileSync(path.join(s.cwd, 'note.txt'), 'utf8'), 'hi');
  const out = s.output();
  assert.match(out, /^── ollama\/alpha-model · \S+ ─+$/m);
  assert.match(out, /╭─ Allow write_file note\.txt\?\n│ \+ hi\n╰─ \[y\]es \/ \[n\]o \/ \[a\]lways this session \/ \[v\]iew › y/);
  assert.match(out, /● write_file note\.txt/);
  assert.match(out, /Wrote note\.txt\./);
  assert.match(out, /\d+ in · \d+ out/);
});

test('an invariant does not offer "always", and "v" shows the arguments', async (t) => {
  const s = await session(t, {
    turns: [{ toolCalls: [{ name: 'run_command', arguments: { command: 'rm -rf dist' } }] }, { text: 'ok' }],
  });
  s.send('clean up', 'v', 'n');
  await s.end();
  const out = s.output();
  assert.match(out, /DESTRUCTIVE/);
  assert.match(out, /╭─ Allow run_command rm -rf dist\?  DESTRUCTIVE\n╰─ \[y\]es \/ \[n\]o \/ \[v\]iew › v/);
  assert.match(out, /"command": "rm -rf dist"/);
  assert.match(out, /⎿ ✗ destructive command denied by user/);
});

test('an edit approval shows the change as a diff, and [v]iew shows all of it', async (t) => {
  const longer = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n');
  const s = await session(t, {
    turns: [
      { toolCalls: [{ name: 'write_file', arguments: { path: 'a.txt', content: 'keep\nold\n' } }] },
      { toolCalls: [{ name: 'edit_file', arguments: { path: 'a.txt', old_string: 'keep\nold', new_string: 'keep\nnew' } }] },
      { toolCalls: [{ name: 'write_file', arguments: { path: 'b.txt', content: longer } }] },
      { text: 'done' },
    ],
  });
  s.send('go', 'y', 'y', 'v', 'n');
  await s.end();
  const out = s.output();
  assert.match(out, /│ {3}keep\n│ - old\n│ \+ new/);
  assert.match(out, /│ \+ line 15\n│ … 14 more lines · \[v\]iew shows all/);
  assert.match(out, /│ \+ line 29/, '[v]iew shows the lines the preview left out');
});

test('a typo at an approval asks again instead of denying', async (t) => {
  const s = await session(t, {
    turns: [{ toolCalls: [{ name: 'write_file', arguments: { path: 'n.txt', content: 'x' } }] }, { text: 'ok' }],
  });
  s.send('go', 'yy', '', 'y');
  await s.end();
  assert.equal(fs.readFileSync(path.join(s.cwd, 'n.txt'), 'utf8'), 'x');
  assert.equal((s.output().match(/Answer y, n, a or v\./g) || []).length, 2);
});

test('Ctrl-C at an approval denies the call and stops the run', async (t) => {
  const s = await session(t, {
    turns: [{ toolCalls: [{ name: 'write_file', arguments: { path: 'c.txt', content: 'x' } }] }, { text: 'carried on' }],
  });
  s.runtime.events.subscribe((channel) => {
    if (channel === 'approval:request') setImmediate(() => s.repl.interrupt());
  });
  s.send('go');
  await new Promise((resolve) => setTimeout(resolve, 300));
  await s.end();
  assert.equal(fs.existsSync(path.join(s.cwd, 'c.txt')), false);
  assert.match(s.output(), /Stopping…/);
  assert.doesNotMatch(s.output(), /carried on/);
});

test('ask_user questions take a number or free text', async (t) => {
  const s = await session(t, {
    turns: [
      { toolCalls: [{ name: 'ask_user', arguments: { questions: [{ question: 'Which?', options: ['red', 'blue'] }, { question: 'Why?' }] } }] },
      { text: 'Thanks.' },
    ],
  });
  s.send('pick', '2', 'because');
  await s.end();
  const toolMessage = s.runtime.rt.session.conversation.find((m) => m.role === 'tool');
  assert.equal(toolMessage.content, 'The user answered:\nQ: Which?\nA: blue\nQ: Why?\nA: because');
  assert.match(s.output(), /\? Which\?\n {2}1\. red\n {2}2\. blue/);
});

test('slash commands work at the prompt, and /help lists every command', async (t) => {
  const s = await session(t, { turns: [{ text: 'hello' }] });
  s.send('/help', '/auto on', '/nope');
  await s.end();
  const out = s.output();
  for (const name of s.repl.slash.names()) assert.ok(out.includes(name), `${name} in /help`);
  assert.match(out, /Auto-approve on/);
  assert.match(out, /Unknown command \/nope/);
  assert.equal(s.repl.state.autoApprove, true);
});

test('a trailing backslash continues the message onto the next line', async (t) => {
  const s = await session(t, { turns: [{ text: 'got it' }] });
  s.send('first line\\', 'second line');
  await s.end();
  assert.equal(s.fake.chats[0].messages.at(-1).content, 'first line\nsecond line');
});

test('Ctrl-C mid-stream stops within one chunk and leaves history consistent', async (t) => {
  const words = Array.from({ length: 2000 }, (_, i) => `w${i} `).join('');
  const s = await session(t, { turns: [{ text: words, split: 4 }] });
  let tokens = 0;
  let tokensAtStop = -1;
  s.runtime.events.subscribe((channel) => {
    if (channel !== 'stream:token') return;
    tokens += 1;
    if (tokens === 3) { s.repl.interrupt(); tokensAtStop = tokens; }
  });
  s.send('talk');
  await s.end();
  assert.ok(tokens - tokensAtStop <= 1, `stopped within one chunk (${tokens - tokensAtStop} more)`);
  assert.match(s.output(), /Stopping…/);
  assert.match(s.output(), /Stopped\./);
  const saved = s.runtime.rt.services.historyStore.load(s.runtime.rt.chatId);
  assert.deepEqual(saved.chat.conversation.map((m) => m.role), ['user']);
  assert.equal(saved.chat.conversation[0].content, 'talk');
});

test('Ctrl-C twice at an idle prompt exits', async (t) => {
  const s = await session(t, { turns: [{ text: 'x' }] });
  s.repl.interrupt();
  assert.match(s.output(), /Press Ctrl-C again to exit/);
  s.repl.interrupt();
  await s.done;
});

test('input history is saved to repl_history', async (t) => {
  const s = await session(t, { turns: [{ text: 'x' }] });
  // History is recorded by readline only for a terminal; exercise the file
  // format directly.
  const file = path.join(s.host.dataDir, 'repl_history');
  fs.writeFileSync(file, 'oldest\nnewer\nnewest\n');
  assert.deepEqual(loadHistory(file), ['newest', 'newer', 'oldest']);
  await s.end();
});

// A command the agent runs used to share the user's terminal. sudo then read
// the password from /dev/tty while readline read the same keys: the password
// arrived short and the stolen keys were echoed and queued as the next message.
test('run_command gets no terminal and no stdin; a password prompt is handed to the person', async (t) => {
  if (process.platform === 'win32') return t.skip('POSIX sessions and process groups');
  const command = [
    'echo "pid=$$ pgid=$(ps -o pgid= -p $$ | tr -d \' \')"',
    'if read line; then echo stdin-open; else echo stdin-empty; fi',
    'echo "sudo: a terminal is required to read the password" >&2',
    'exit 1',
  ].join('; ');
  const s = await session(t, {
    turns: [
      { toolCalls: [{ name: 'run_command', arguments: { command } }] },
      { text: 'Please run it yourself.' },
    ],
  });
  s.send('install it', 'y');
  await s.end();
  const result = s.fake.chats[1].messages.find((m) => m.role === 'tool')?.content || '';
  const ids = result.match(/pid=(\d+) pgid=(\d+)/);
  assert.ok(ids, result);
  // Its own process group (a new session, so no controlling terminal to read).
  assert.equal(ids[2], ids[1]);
  assert.match(result, /stdin-empty/);
  assert.match(result, /\(exit code 1\)/);
  assert.match(result, /Ask the user to run it themselves/);
});
