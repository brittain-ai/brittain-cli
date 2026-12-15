'use strict';

// How tool traffic reads in the terminal: src/cli/tool-lines.js.

const test = require('node:test');
const assert = require('node:assert/strict');

const { approvalPreview, formatCall, formatResult, patchFiles, relativize } = require('../../src/cli/tool-lines');

test('relativize shortens paths under the working directory only', () => {
  assert.equal(relativize('Edited /a/proj/src/x.js', '/a/proj'), 'Edited src/x.js');
  assert.equal(relativize('in /a/proj: ok', '/a/proj'), 'in .: ok');
  assert.equal(relativize('Edited /a/proj/x.js', '/a/proj/'), 'Edited x.js');
  // A sibling folder that shares the name's start is a different path.
  assert.equal(relativize('/a/proj-old/x and /a/project/y', '/a/proj'), '/a/proj-old/x and /a/project/y');
  // The same name deeper in another path is not the working directory.
  assert.equal(relativize('/home/proj/x', '/proj'), '/home/proj/x');
  // At the root there is nothing to shorten, and slashes survive.
  assert.equal(relativize('/usr/bin/x', '/'), '/usr/bin/x');
  assert.equal(relativize('/usr/bin/x', ''), '/usr/bin/x');
});

test('a call is its tool and main argument, clipped to the width', () => {
  assert.deepEqual(formatCall({ name: 'read_file', args: { path: 'src/a.js' } }), { name: 'read_file', detail: 'src/a.js' });
  assert.deepEqual(formatCall({ name: 'unknown_tool', args: { a: 1, b: 'two' } }), { name: 'unknown_tool', detail: 'a=1 b=two' });
  const { detail } = formatCall({ name: 'run_command', args: { command: 'x'.repeat(200) } }, { width: 40 });
  assert.equal(detail.length, 40 - 'run_command'.length - 4);
  assert.ok(detail.endsWith('…'));
});

test('a file read reports its size; other results are one short line', () => {
  assert.equal(formatResult({ name: 'read_file', result: 'a\nb\nc\n' }), '3 lines');
  assert.equal(formatResult({ name: 'read_file', result: 'Error: not found' }), 'Error: not found');
  assert.equal(formatResult({ name: 'run_command', result: 'one\n  two' }), 'one two');
  assert.equal(formatResult({ name: 'run_command', result: '' }), '(no output)');
  assert.equal(formatResult({ name: 'edit_file', denied: true, result: '(The user denied this tool call.)' }), 'The user denied this tool call.');
});

test('patchFiles names the files a patch writes, not /dev/null', () => {
  assert.deepEqual(patchFiles('--- a/x.js\n+++ b/x.js\n@@\n--- /dev/null\n+++ b/new.js\n--- a/gone.js\n+++ /dev/null'), ['x.js', 'new.js']);
});

test('an edit preview shows the changed lines with one line of context each side', () => {
  const preview = approvalPreview({ name: 'edit_file', args: { old_string: 'a\nb\nc\nd', new_string: 'a\nb\nX\nd' } });
  assert.deepEqual(preview, [
    { kind: 'ctx', text: 'b' },
    { kind: 'del', text: 'c' },
    { kind: 'add', text: 'X' },
    { kind: 'ctx', text: 'd' },
  ]);
  assert.deepEqual(approvalPreview({ name: 'edit_file', args: { old_string: 'x', new_string: 'y' } }), [
    { kind: 'del', text: 'x' },
    { kind: 'add', text: 'y' },
  ]);
  const all = approvalPreview({ name: 'edit_file', args: { old_string: 'x', new_string: 'y', replace_all: true } });
  assert.deepEqual(all.at(-1), { kind: 'hunk', text: '(every occurrence)' });
});

test('a long preview is capped with a note, and limit 0 shows it all', () => {
  const content = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n');
  const capped = approvalPreview({ name: 'write_file', args: { content } }, { limit: 16 });
  assert.equal(capped.length, 17);
  assert.deepEqual(capped.at(-1), { kind: 'more', text: '… 4 more lines · [v]iew shows all' });
  assert.equal(approvalPreview({ name: 'write_file', args: { content } }, { limit: 0 }).length, 20);
  assert.deepEqual(approvalPreview({ name: 'run_command', args: { command: 'ls' } }), []);
});
