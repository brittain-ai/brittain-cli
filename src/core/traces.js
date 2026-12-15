'use strict';

// CLI addition: an opt-in JSONL trace of each completed model role call (the
// lead's turn, a /build planner, scout, coder or verifier, a compaction or a
// title), written in the shape brittain-2.5/s/chat_format.py reads, so real
// sessions can become fine-tuning data for Brittain 2.5 S.
//
// Off unless BRITTAIN_TRACE=1: a trace holds source code, command output and
// file contents, and nobody should find that on their disk without asking for
// it. Lines go to <data dir>/traces/YYYY-MM-DD.jsonl (UTC), append-only, in a
// 0700 folder like the rest of the data directory.
//
// A trace is never allowed to break a run: every write is caught, and a failure
// is reported once through onError.
//
// What is kept out:
// - Results of sensitive reads (.env, keys, credentials) are dropped whole.
//   The human approved the model seeing them, not a training set.
// - Key-shaped strings, Bearer tokens and KEY=value secrets anywhere in the
//   entry become [REDACTED], and `redact` (the provider's endpoint scrubber)
//   runs over every string.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ROLES = new Set(['lead', 'planner', 'scout', 'coder', 'verifier', 'compact', 'title']);
const OUTCOMES = new Set(['pass', 'fail', 'unknown']);
const SENSITIVE_OMITTED = '[sensitive read omitted from trace]';

function traceEnabled(env = process.env) {
  return /^(1|true|yes|on)$/i.test(String(env.BRITTAIN_TRACE || '').trim());
}

// Global versions of the shapes in workspace.js SECRET_PATTERNS, plus the two
// the trace sees that memory does not: Authorization headers and .env lines.
// The keyword forms keep the name and replace only the value.
const SECRET_SHAPES = [
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bghp_[A-Za-z0-9]{36}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g,
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
];
const SECRET_ASSIGNMENTS = [
  // Authorization: Bearer abc…
  /(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  // API_KEY=…, "password": "…", DB_SECRET: … (a .env line or a config value).
  // The value has to look like a secret — 16+ key characters with a digit, not
  // a call — or every `const tokenCount = estimateTokens(messages)` in the
  // code the trace exists to teach would be mangled.
  /(\b[A-Za-z0-9_]*(?:api[_-]?key|secret|token|password|passwd|credential)[A-Za-z0-9_]*["']?\s*[:=]\s*["']?)(?=[A-Za-z_.+/-]*\d)[A-Za-z0-9+/_.-]{16,}(?![\w(])/gi,
];

function scrub(text) {
  let out = String(text);
  for (const shape of SECRET_SHAPES) out = out.replace(shape, '[REDACTED]');
  for (const assignment of SECRET_ASSIGNMENTS) out = out.replace(assignment, '$1[REDACTED]');
  return out;
}

function scrubDeep(value, redact) {
  if (typeof value === 'string') return scrub(redact ? redact(value) : value);
  if (Array.isArray(value)) return value.map((item) => scrubDeep(item, redact));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, scrubDeep(item, redact)]));
  }
  return value;
}

function parseArgs(args) {
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { return {}; }
  }
  return args && typeof args === 'object' && !Array.isArray(args) ? args : {};
}

// A model with no reasoning parser leaves <think> and <tool_call> markup in
// the text. The training format wants both as fields, never inline.
function splitMarkup(content) {
  let text = String(content ?? '');
  let thinking = '';
  const think = /^\s*<think>([\s\S]*?)<\/think>\s*/.exec(text);
  if (think) {
    thinking = think[1].trim();
    text = text.slice(think[0].length);
  }
  const calls = [];
  text = text.replace(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g, (whole, body) => {
    try {
      const parsed = JSON.parse(body);
      if (parsed && typeof parsed.name === 'string') {
        calls.push({ name: parsed.name, arguments: parseArgs(parsed.arguments) });
        return '';
      }
    } catch {}
    return whole;
  });
  return { content: text.trim(), thinking, calls };
}

function callOf(call) {
  return { name: call.function?.name || call.name || '', args: parseArgs(call.function?.arguments ?? call.arguments) };
}

// The runtime's messages, in the training format: system/user/assistant/tool
// only, thinking and tool calls as fields, sensitive results dropped.
// `context`: a fuller message list to look tool calls up in, for a slice (a
// compaction chunk) that holds a result without the call that asked for it.
function toTraceMessages(messages, { think = false, isSensitive = () => false, context = [] } = {}) {
  const calls = new Map();
  for (const message of context) {
    for (const call of message?.tool_calls || []) if (call.id) calls.set(call.id, callOf(call));
  }
  const out = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    const { role } = message || {};
    if (role === 'system' || role === 'user') {
      out.push({ role, content: String(message.content ?? '') });
    } else if (role === 'assistant') {
      const split = splitMarkup(message.content);
      const thinking = String(message.thinking || '').trim() || split.thinking;
      const toolCalls = [
        ...(message.tool_calls || []).map((call) => {
          const { name, args } = callOf(call);
          if (call.id) calls.set(call.id, { name, args });
          return { name, arguments: args };
        }),
        ...split.calls,
      ];
      const entry = { role, content: split.content };
      if (thinking) entry.thinking = thinking;
      else if (!think) entry.think = false;
      if (toolCalls.length) entry.tool_calls = toolCalls;
      out.push(entry);
    } else if (role === 'tool') {
      const call = calls.get(message.tool_call_id);
      const name = message.tool_name || message.name || call?.name || '';
      const sensitive = call ? isSensitive(call.name, call.args) : false;
      out.push({ role, content: sensitive ? SENSITIVE_OMITTED : String(message.content ?? ''), ...(name ? { name } : {}) });
    }
  }
  return out;
}

function createTraceRecorder({
  dir,
  enabled = false,
  redact = null,
  isSensitive = () => false,
  now = () => new Date(),
  newId = () => crypto.randomUUID(),
  onError = () => {},
} = {}) {
  let warned = false;

  // Builds the line; exported for tests and for callers that want to look.
  function entryFor({ buildId = null, role, model = '', think = false, tools = null, messages = [], context = [], outcome = 'unknown', meta = {} }) {
    const traced = toTraceMessages(messages, { think: !!think, isSensitive, context });
    const reasoned = !!think || traced.some((message) => message.thinking);
    return scrubDeep({
      id: newId(),
      ts: now().toISOString(),
      build_id: buildId || null,
      role: ROLES.has(role) ? role : 'lead',
      model: String(model || ''),
      think: reasoned,
      tools: Array.isArray(tools) && tools.length ? tools : null,
      messages: traced,
      outcome: OUTCOMES.has(outcome) ? outcome : 'unknown',
      meta: meta && typeof meta === 'object' ? meta : {},
    }, redact);
  }

  // Returns the written entry, or null when tracing is off or the write failed.
  function record(call) {
    if (!enabled || !dir) return null;
    try {
      const entry = entryFor(call);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = path.join(dir, `${entry.ts.slice(0, 10)}.jsonl`);
      fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
      return entry;
    } catch (err) {
      if (!warned) {
        warned = true;
        try { onError(err); } catch {}
      }
      return null;
    }
  }

  return { enabled: !!enabled, dir, entryFor, record };
}

module.exports = {
  SENSITIVE_OMITTED,
  createTraceRecorder,
  scrub,
  splitMarkup,
  toTraceMessages,
  traceEnabled,
};
