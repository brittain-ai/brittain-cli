// Ported from brittain-code@fa01d50fe707a9f72dfbad3550a56fe60effa14b:main.js "---------- chat export ----------"
'use strict';

// A chat as Markdown. The app asked where to save through a dialog; the CLI
// takes a path (default: chat-YYYY-MM-DD.md in the working directory).
//
// Pruned: attachment lists.

const fs = require('fs');
const path = require('path');

const RESULT_LIMIT = 4000;
const ARGS_LIMIT = 300;

// CLI addition: a fence longer than any backtick run in the text, so a tool
// result that holds its own ``` block (a README) cannot close it early.
function fence(text) {
  const longest = Math.max(0, ...(String(text).match(/`+/g) || []).map((run) => run.length));
  return '`'.repeat(Math.max(3, longest + 1));
}

// CLI addition: say when something was cut, rather than ending mid-line.
function clip(text, limit) {
  const value = String(text);
  return value.length > limit
    ? { text: value.slice(0, limit), note: `(${value.length - limit} more characters not shown)` }
    : { text: value, note: '' };
}

function chatToMarkdown(conversation) {
  const parts = [];
  // CLI addition: one "## Model" heading per reply, written before its
  // reasoning. The source put each message's Thinking block ahead of its
  // heading, so the model's reasoning read as part of the user's turn, and a
  // tool loop repeated the heading, empty, for every step.
  let inModelTurn = false;
  for (const m of conversation) {
    if (m.meta === 'nudge') continue;
    if (m.role === 'user') {
      inModelTurn = false;
      parts.push((m.meta === 'compaction' ? '## Compaction\n\n' : '## You\n\n') + (m.displayContent || m.content));
    } else if (m.role === 'assistant') {
      const content = String(m.content || '').trim();
      const calls = m.tool_calls || [];
      if (!m.thinking && !content && !calls.length) continue;
      if (!inModelTurn) parts.push('## Model');
      inModelTurn = true;
      if (m.thinking) parts.push('<details><summary>Thinking</summary>\n\n' + String(m.thinking).trim() + '\n\n</details>');
      if (content) parts.push(content);
      for (const tc of calls) {
        const raw = typeof tc.function?.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function?.arguments || {});
        const args = raw.length > ARGS_LIMIT ? raw.slice(0, ARGS_LIMIT) + '…' : raw;
        parts.push('**Tool call:** `' + (tc.function?.name || '?') + '` — `' + args.replace(/`/g, "'") + '`');
      }
    } else if (m.role === 'tool') {
      const { text, note } = clip(m.content, RESULT_LIMIT);
      const f = fence(text);
      parts.push('<details><summary>Tool result: ' + (m.tool_name || '') + '</summary>\n\n' + f + '\n' + text + '\n' + f + (note ? '\n\n' + note : '') + '\n\n</details>');
    }
  }
  return parts.join('\n\n') + '\n';
}

function createExport(rt) {
  function exportChat({ path: requested } = {}) {
    const conversation = rt.session.conversation;
    if (!conversation.length) return { ok: false, error: 'Nothing to export.' };
    const target = path.resolve(rt.config.cwd, requested || `chat-${new Date().toISOString().slice(0, 10)}.md`);
    if (fs.existsSync(target)) return { ok: false, error: `${target} already exists — give /export another path.` };
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, chatToMarkdown(conversation), 'utf8');
      return { ok: true, path: target };
    } catch (error) {
      return { ok: false, error: String(error.message || error) };
    }
  }

  return { exportChat };
}

module.exports = { chatToMarkdown, createExport };
