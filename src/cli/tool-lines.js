'use strict';

// CLI addition: how tool traffic reads in the terminal. The transcript
// formatters in run-sink.js print every argument and up to 300 characters of
// the result squashed onto one line, which is right for a file but noisy on
// screen (a read_file result was the whole file flattened). Here each call is
// its tool and its main argument, and each result one short line under it.
// Plain text only; render.js adds the color.

// The one argument that says what a call is about.
const PRIMARY = {
  read_file: (a) => a.path,
  get_file_lines: (a) => `${a.path}:${a.start}${a.end ? `-${a.end}` : ''}`,
  browse_files: (a) => [a.path || '.', a.glob].filter(Boolean).join(' '),
  search_files: (a) => `"${a.pattern}"${a.path ? ` in ${a.path}` : ''}`,
  project_outline: (a) => a.path || '.',
  find_symbol: (a) => a.name,
  find_references: (a) => a.name,
  write_file: (a) => a.path,
  edit_file: (a) => a.path,
  apply_patch: (a) => patchFiles(a.patch).join(', ') || 'patch',
  delete_file: (a) => a.path,
  move_file: (a) => `${a.source} → ${a.destination}`,
  run_command: (a) => `$ ${a.command}`,
  run_project_check: (a) => a.check || '(list)',
  check_port_usage: (a) => `:${a.port}`,
  start_process: (a) => [a.executable, ...(Array.isArray(a.arguments) ? a.arguments : [])].join(' '),
  process_status: (a) => a.id,
  stop_process: (a) => a.id,
  local_http_request: (a) => `${a.method || 'GET'} ${a.url}`,
  read_git_diff: (a) => [a.mode, a.path].filter(Boolean).join(' '),
  get_git_log: (a) => (a.limit ? `last ${a.limit}` : ''),
  ask_user: (a) => `${(a.questions || []).length} question${(a.questions || []).length === 1 ? '' : 's'}`,
  run_subagent: (a) => a.task,
  remember: (a) => a.fact,
};

// Results that are file contents read better as a size than as a sample.
const SIZED = new Set(['read_file', 'get_file_lines']);

function patchFiles(patch) {
  return String(patch || '').split('\n')
    .filter((line) => line.startsWith('+++ ') && !line.includes('/dev/null'))
    .map((line) => line.slice(4).replace(/^b\//, '').trim());
}

function oneLine(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function clip(text, max) {
  return text.length > max ? text.slice(0, Math.max(1, max - 1)) + '…' : text;
}

function genericArgs(args) {
  return Object.entries(args || {})
    .slice(0, 3)
    .map(([key, value]) => `${key}=${clip(oneLine(typeof value === 'object' ? JSON.stringify(value) : value), 40)}`)
    .join(' ');
}

function callDetail(name, args = {}) {
  const pick = PRIMARY[name];
  try {
    return oneLine(pick ? pick(args || {}) : genericArgs(args));
  } catch {
    return genericArgs(args);
  }
}

// "read_file greet.js"
function formatCall(payload, { width = 80 } = {}) {
  const name = payload?.name || 'tool';
  const detail = callDetail(name, payload?.args);
  return { name, detail: clip(detail, Math.max(10, width - name.length - 4)) };
}

// Absolute paths under the working directory are shown relative to it. The
// directory matches only as a whole path: /a/proj must leave /a/proj-old
// alone. At the filesystem root there is nothing to shorten.
function relativize(text, cwd) {
  const dir = String(cwd || '').replace(/\/+$/, '');
  if (!dir) return text;
  const escaped = dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const start = '(?<![\\w./~-])';
  return text
    .replace(new RegExp(`${start}${escaped}/(?=\\S)`, 'g'), '')
    .replace(new RegExp(`${start}${escaped}(?=[/\\s'"\`:,)]|$)`, 'g'), '.');
}

function formatResult(payload, { width = 80, cwd = '' } = {}) {
  const name = payload?.name || 'tool';
  const raw = String(payload?.result ?? '');
  if (payload?.denied) return clip(oneLine(raw).replace(/^\((.*)\)$/, '$1'), width - 6);
  if (SIZED.has(name) && !/^(error|refused|not found)/i.test(raw.trim())) {
    const lines = raw.replace(/\n$/, '').split('\n').length;
    return `${lines.toLocaleString()} line${lines === 1 ? '' : 's'}`;
  }
  const text = oneLine(relativize(raw, cwd));
  return clip(text || '(no output)', Math.max(10, width - 6));
}

// What an approval shows under its title, so an edit can be judged without
// [v]iew: the lines an edit removes and adds, the start of a new file, or the
// patch itself. Returns [{ kind: 'del'|'add'|'ctx'|'hunk'|'more', text }];
// an empty list means the title says it all. `limit` caps the lines (0: all).
function approvalPreview(request, { limit = 16 } = {}) {
  const { name, args = {} } = request || {};
  let lines = [];
  if (name === 'edit_file') {
    const before = String(args.old_string ?? '').split('\n');
    const after = String(args.new_string ?? '').split('\n');
    // Lines both sides share at the start and end are context, not change.
    let head = 0;
    while (head < before.length - 1 && head < after.length - 1 && before[head] === after[head]) head += 1;
    let tail = 0;
    while (tail < before.length - head - 1 && tail < after.length - head - 1
      && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail += 1;
    lines = [
      ...before.slice(Math.max(0, head - 1), head).map((text) => ({ kind: 'ctx', text })),
      ...before.slice(head, before.length - tail).map((text) => ({ kind: 'del', text })),
      ...after.slice(head, after.length - tail).map((text) => ({ kind: 'add', text })),
      ...after.slice(after.length - tail, after.length - tail + 1).map((text) => ({ kind: 'ctx', text })),
    ];
    if (args.replace_all) lines.push({ kind: 'hunk', text: '(every occurrence)' });
  } else if (name === 'write_file') {
    lines = String(args.content ?? '').replace(/\n$/, '').split('\n').map((text) => ({ kind: 'add', text }));
  } else if (name === 'apply_patch') {
    lines = String(args.patch ?? '').replace(/\n$/, '').split('\n').map((text) => {
      if (/^(\+\+\+|---) /.test(text) || /^diff /.test(text)) return { kind: 'hunk', text };
      if (text.startsWith('@@')) return { kind: 'hunk', text };
      if (text.startsWith('+')) return { kind: 'add', text: text.slice(1) };
      if (text.startsWith('-')) return { kind: 'del', text: text.slice(1) };
      return { kind: 'ctx', text: text.replace(/^ /, '') };
    });
  } else if (name === 'local_http_request' && args.body) {
    lines = String(args.body).split('\n').map((text) => ({ kind: 'ctx', text }));
  }
  if (limit && lines.length > limit) {
    const hidden = lines.length - limit;
    lines = [...lines.slice(0, limit), { kind: 'more', text: `… ${hidden.toLocaleString()} more line${hidden === 1 ? '' : 's'} · [v]iew shows all` }];
  }
  return lines;
}

module.exports = { approvalPreview, callDetail, formatCall, formatResult, patchFiles, relativize };
