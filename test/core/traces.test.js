'use strict';

// The opt-in JSONL trace (src/core/traces.js): its shape matches
// brittain-2.5/s/chat_format.py, secrets never reach the file, and a write that
// fails never stops a run.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createTraceRecorder, scrub, splitMarkup, toTraceMessages, traceEnabled, SENSITIVE_OMITTED } = require('../../src/core/traces');
const { createRuntime } = require('../../src/core/runtime');
const { createFakeProvider } = require('../helpers/fake-provider');
const { createTestHost, settingsFor } = require('../helpers/test-host');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bc-trace-'));
const readLines = (dir) => fs.readdirSync(dir)
  .flatMap((name) => fs.readFileSync(path.join(dir, name), 'utf8').split('\n').filter(Boolean))
  .map((line) => JSON.parse(line));

const TOOL = { type: 'function', function: { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } } };

test('tracing is off unless BRITTAIN_TRACE asks for it', () => {
  assert.equal(traceEnabled({}), false);
  assert.equal(traceEnabled({ BRITTAIN_TRACE: '0' }), false);
  assert.equal(traceEnabled({ BRITTAIN_TRACE: '1' }), true);
  assert.equal(traceEnabled({ BRITTAIN_TRACE: 'true' }), true);
  const dir = path.join(tmp(), 'traces');
  const recorder = createTraceRecorder({ dir, enabled: false });
  assert.equal(recorder.record({ role: 'lead', messages: [{ role: 'user', content: 'hi' }] }), null);
  assert.equal(fs.existsSync(dir), false);
});

test('a line has the training schema and round-trips as JSONL', () => {
  const dir = path.join(tmp(), 'traces');
  const recorder = createTraceRecorder({ dir, enabled: true, now: () => new Date('2026-12-14T23:30:00Z'), newId: () => 'id-1' });
  recorder.record({
    buildId: 'b-1',
    role: 'coder',
    model: 'm',
    think: true,
    tools: [TOOL],
    messages: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'do it' },
      { role: 'assistant', content: '', thinking: 'plan', tool_calls: [{ id: 'c1', function: { name: 'read_file', arguments: '{"path":"a.js"}' } }] },
      { role: 'tool', tool_name: 'read_file', tool_call_id: 'c1', content: 'x = 1' },
      { role: 'assistant', content: 'Done.' },
    ],
    outcome: 'pass',
    meta: { task_index: 1, attempt: 1, check_exit_code: 0 },
  });
  recorder.record({ role: 'title', model: 'm', think: false, messages: [{ role: 'user', content: 'name it' }, { role: 'assistant', content: 'A title' }], outcome: 'pass' });

  // One file per UTC day, one object per line.
  assert.deepEqual(fs.readdirSync(dir), ['2026-12-14.jsonl']);
  const [coder, title] = readLines(dir);
  assert.deepEqual(Object.keys(coder), ['id', 'ts', 'build_id', 'role', 'model', 'think', 'tools', 'messages', 'outcome', 'meta']);
  assert.equal(coder.ts, '2026-12-14T23:30:00.000Z');
  assert.equal(coder.build_id, 'b-1');
  assert.deepEqual(coder.tools, [TOOL]);
  assert.deepEqual(coder.messages[2], { role: 'assistant', content: '', thinking: 'plan', tool_calls: [{ name: 'read_file', arguments: { path: 'a.js' } }] });
  assert.deepEqual(coder.messages[3], { role: 'tool', content: 'x = 1', name: 'read_file' });
  assert.deepEqual(coder.meta, { task_index: 1, attempt: 1, check_exit_code: 0 });
  // No reasoning: think false at the top and on each assistant turn.
  assert.equal(title.build_id, null);
  assert.equal(title.tools, null);
  assert.equal(title.think, false);
  assert.deepEqual(title.messages[1], { role: 'assistant', content: 'A title', think: false });
});

test('inline <think> and <tool_call> markup becomes fields', () => {
  const split = splitMarkup('<think>\nweigh it\n</think>\nReading now.\n<tool_call>\n{"name": "read_file", "arguments": {"path": "a.js"}}\n</tool_call>');
  assert.deepEqual(split, { content: 'Reading now.', thinking: 'weigh it', calls: [{ name: 'read_file', arguments: { path: 'a.js' } }] });
  const [message] = toTraceMessages([{ role: 'assistant', content: '<think>x</think>ok' }], { think: true });
  assert.deepEqual(message, { role: 'assistant', content: 'ok', thinking: 'x' });
});

test('secrets are scrubbed and code that only mentions them is left alone', () => {
  assert.equal(scrub('OPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwx'), 'OPENAI_API_KEY=[REDACTED]');
  assert.equal(scrub(`token ghp_${'a'.repeat(36)}`), 'token [REDACTED]');
  assert.equal(scrub('id AKIAABCDEFGHIJKLMNOP'), 'id [REDACTED]');
  assert.equal(scrub('Authorization: Bearer abc.def-123456'), 'Authorization: Bearer [REDACTED]');
  assert.equal(scrub('DB_PASSWORD=hunter2hunter2hunter2x9'), 'DB_PASSWORD=[REDACTED]');
  assert.equal(scrub('"api_key": "a1b2c3d4e5f6g7h8i9j0"'), '"api_key": "[REDACTED]"');
  for (const code of ['const tokenCount = estimateTokens(messages)', 'max_tokens: 4096', 'token = process.env.GITHUB_TOKEN']) {
    assert.equal(scrub(code), code);
  }
});

test('the whole entry is scrubbed, a sensitive read is dropped whole, and the endpoint is redacted', () => {
  const dir = path.join(tmp(), 'traces');
  const recorder = createTraceRecorder({
    dir,
    enabled: true,
    redact: (text) => text.split('https://secret.example/v1').join('[endpoint]'),
    isSensitive: (name, args) => name === 'read_file' && args.path === '.env',
  });
  const entry = recorder.record({
    role: 'lead',
    messages: [
      { role: 'user', content: 'use sk-abcdefghijklmnopqrstuvwx against https://secret.example/v1' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'read_file', arguments: { path: '.env' } } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'NAME=plain words here' },
    ],
    meta: { note: 'Bearer abcdefgh12345678' },
  });
  const line = fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8');
  assert.equal(line.includes('sk-abc'), false);
  assert.equal(line.includes('secret.example'), false);
  assert.equal(line.includes('plain words'), false);
  assert.equal(entry.messages[2].content, SENSITIVE_OMITTED);
  assert.equal(entry.meta.note, 'Bearer [REDACTED]');
});

test('a result whose call is in an earlier chunk is still recognised as sensitive', () => {
  const context = [{ role: 'assistant', content: '', tool_calls: [{ id: 'c9', function: { name: 'read_file', arguments: { path: '.env' } } }] }];
  const [message] = toTraceMessages([{ role: 'tool', tool_call_id: 'c9', content: 'A=b' }], {
    context,
    isSensitive: (name, args) => args.path === '.env',
  });
  assert.equal(message.content, SENSITIVE_OMITTED);
});

test('a write that fails is reported once and never throws', () => {
  const blocker = path.join(tmp(), 'file');
  fs.writeFileSync(blocker, 'not a directory');
  const errors = [];
  const recorder = createTraceRecorder({ dir: path.join(blocker, 'traces'), enabled: true, onError: (err) => errors.push(err) });
  assert.equal(recorder.record({ role: 'lead', messages: [] }), null);
  assert.equal(recorder.record({ role: 'lead', messages: [] }), null);
  assert.equal(errors.length, 1);
});

test('a lead turn is traced with its tools and context, and the sensitive read is left out', async (t) => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bc-trace-cwd-')));
  fs.writeFileSync(path.join(cwd, '.env'), 'STRIPE_KEY=sk-live-should-never-appear\n');
  const fake = await createFakeProvider({
    turns: [
      { toolCalls: [{ name: 'read_file', arguments: { path: '.env' } }] },
      { text: 'It holds one key.' },
    ],
  }).start();
  t.after(() => fake.stop());
  const host = createTestHost({ settings: settingsFor('ollama', fake), approvals: [true] });
  const runtime = createRuntime({ host, env: { ...process.env, BRITTAIN_TRACE: '1' }, overrides: { cwd } });
  const result = await runtime.commands.chat({ text: 'what is in .env?', cwd });
  assert.equal(result.ok, true, result.error);

  const lines = readLines(path.join(host.dataDir, 'traces'));
  const lead = lines.find((line) => line.role === 'lead');
  assert.ok(lead, JSON.stringify(lines.map((line) => line.role)));
  assert.equal(lead.outcome, 'pass');
  assert.equal(lead.build_id, null);
  assert.equal(lead.messages[0].role, 'system');
  assert.ok(lead.tools.some((tool) => tool.function.name === 'read_file'));
  assert.deepEqual(lead.messages.find((m) => m.tool_calls)?.tool_calls, [{ name: 'read_file', arguments: { path: '.env' } }]);
  assert.equal(lead.messages.find((m) => m.role === 'tool').content, SENSITIVE_OMITTED);
  assert.equal(JSON.stringify(lines).includes('should-never-appear'), false);
});

test('without BRITTAIN_TRACE nothing is written', async (t) => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bc-trace-cwd-')));
  const fake = await createFakeProvider({ turns: [{ text: 'Hi.' }] }).start();
  t.after(() => fake.stop());
  const host = createTestHost({ settings: settingsFor('ollama', fake) });
  const env = { ...process.env };
  delete env.BRITTAIN_TRACE;
  const runtime = createRuntime({ host, env, overrides: { cwd } });
  await runtime.commands.chat({ text: 'hello', cwd });
  assert.equal(fs.existsSync(path.join(host.dataDir, 'traces')), false);
});
