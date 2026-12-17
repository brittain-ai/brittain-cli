'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { chatToMarkdown } = require('../../src/core/export');

test('reasoning sits under the Model heading, once per reply, and nudges are left out', () => {
  const md = chatToMarkdown([
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: '', thinking: 'The user says hi.' },
    { role: 'user', meta: 'nudge', content: 'automatic' },
    { role: 'assistant', content: '\n\n', tool_calls: [{ function: { name: 'read_file', arguments: { path: 'README.md' } } }] },
    { role: 'tool', tool_name: 'read_file', content: '# R' },
    { role: 'assistant', content: 'Hello.' },
  ]);
  const you = md.indexOf('## You');
  const model = md.indexOf('## Model');
  assert.ok(you < model && model < md.indexOf('The user says hi.'), 'thinking comes after the Model heading');
  assert.equal(md.split('## Model').length - 1, 1, 'one heading for the whole reply');
  assert.doesNotMatch(md, /automatic/);
  assert.doesNotMatch(md, /## Model\n\n\n/);
});

test('a tool result holding its own code block keeps its fence, and a cut says so', () => {
  const md = chatToMarkdown([
    { role: 'user', content: 'read it' },
    { role: 'tool', tool_name: 'read_file', content: '# R\n```bash\nls\n```\n' + 'x'.repeat(5000) },
  ]);
  assert.match(md, /\n````\n# R\n```bash/);
  assert.match(md, /\n````\n\n\(\d+ more characters not shown\)/);
  const short = chatToMarkdown([{ role: 'tool', tool_name: 'run_command', content: 'ok' }]);
  assert.doesNotMatch(short, /not shown/);
});
