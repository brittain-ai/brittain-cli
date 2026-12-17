'use strict';

// A chat (2026-12-17) where a model answered "hi" with reasoning only, was told
// by the empty-reply nudge to "continue the task", and then wrote its tool
// calls as JSON text that never ran.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createRuntime } = require('../../src/core/runtime');
const { createFakeProvider } = require('../helpers/fake-provider');
const { createTestHost, settingsFor } = require('../helpers/test-host');

async function run(t, turns, text) {
  const fake = await createFakeProvider({ turns }).start();
  t.after(() => fake.stop());
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bc-recover-')));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, 'README.md'), '# Rewrite\n');
  const runtime = createRuntime({ host: createTestHost({ settings: settingsFor('ollama', fake) }), overrides: { cwd } });
  const result = await runtime.commands.chat({ text, cwd });
  return { runtime, result, fake };
}

test('a JSON tool call written as text runs, and its markup is not kept as the reply', async (t) => {
  const { runtime, result } = await run(t, [
    { text: '<tool_call>\n{"name": "read_file", "arguments": {"path": "README.md"}}\n</tool_call>' },
    { text: 'It is the Rewrite README.' },
  ], 'what is in the readme');
  assert.equal(result.ok, true);
  const conversation = runtime.rt.session.conversation;
  const call = conversation.find((m) => m.role === 'assistant' && m.tool_calls);
  assert.equal(call.tool_calls[0].function.name, 'read_file');
  assert.equal(call.content, '');
  assert.match(conversation.find((m) => m.role === 'tool').content, /# Rewrite/);
  assert.equal(result.content, 'It is the Rewrite README.');
});

test('the empty-reply nudge points back at the user, not at a task', async (t) => {
  const { runtime, result, fake } = await run(t, [
    { thinking: 'The user says hi.' },
    { text: 'Hi! What can I help with?' },
  ], 'hi');
  assert.equal(result.content, 'Hi! What can I help with?');
  const nudge = runtime.rt.session.conversation.find((m) => m.meta === 'nudge');
  assert.match(nudge.content, /not from the user/);
  assert.match(nudge.content, /Respond to the user's latest message/);
  assert.doesNotMatch(nudge.content, /task/i);
  // What the model was sent is the same text.
  const second = fake.chats.filter((body) => body.tools).at(-1).messages.at(-1);
  assert.equal(second.content, nudge.content);
});
