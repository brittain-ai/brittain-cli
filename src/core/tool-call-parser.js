// Ported from brittain-code@fa01d50fe707a9f72dfbad3550a56fe60effa14b:main.js "---------- fallback tool-call parser ----------"
'use strict';

// Some models (seen with qwen3-coder) occasionally emit their native tool-call
// markup as plain text instead of a structured call, e.g.:
//   <tool_call>\n<function=read_file>\n<parameter=path>\nsrc/a.js\n</parameter>\n</function>\n</tool_call>
// often truncated or missing wrapper tags. When Ollama parses nothing, this
// recovers those calls from the raw text so the agent loop can still run them.
function coerceParamValue(v) {
  return /^(true|false|null|-?\d+(\.\d+)?)$/.test(v) ? JSON.parse(v) : v;
}

// CLI addition: the JSON form (Hermes / Qwen chat templates) —
//   <tool_call>\n{"name": "read_file", "arguments": {"path": "README.md"}}\n</tool_call>
// A session showed a model emit three of these as text; none ran and the raw
// markup was all the user saw. A missing closing tag (truncated output) is
// tolerated; a body that is not a JSON object with a string name is left alone.
function parseJsonBody(body) {
  const text = body.trim();
  const candidates = [text];
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first !== -1 && last > first) candidates.push(text.slice(first, last + 1));
  for (const candidate of candidates) {
    let parsed;
    try { parsed = JSON.parse(candidate); } catch { continue; }
    const call = parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.function && typeof parsed.function === 'object' ? parsed.function : parsed;
    if (!call || typeof call !== 'object' || typeof call.name !== 'string' || !/^[\w.-]+$/.test(call.name)) continue;
    let args = call.arguments ?? call.parameters ?? {};
    if (typeof args === 'string') {
      try { args = JSON.parse(args); } catch { continue; }
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) continue;
    return { function: { name: call.name, arguments: args } };
  }
  return null;
}

function parseJsonToolCalls(content) {
  if (!content.includes('<tool_call>')) return null;
  const calls = [];
  const blockRe = /<tool_call>([\s\S]*?)(?:<\/tool_call>|(?=<tool_call>)|$)/g;
  let m;
  while ((m = blockRe.exec(content)) !== null) {
    const call = parseJsonBody(m[1]);
    if (!call) return null; // one unreadable block: recover nothing rather than half a plan
    calls.push(call);
  }
  if (!calls.length) return null;
  const cleaned = content.replace(/<tool_call>[\s\S]*?(?:<\/tool_call>|(?=<tool_call>)|$)/g, '').trim();
  return { calls, cleaned };
}

function parseRawToolCalls(content) {
  content = String(content || '');
  if (!content.includes('<function=')) return parseJsonToolCalls(content);
  const calls = [];
  const fnRe = /<function=([\w.-]+)>([\s\S]*?)(?:<\/function>|$)/g;
  let m;
  while ((m = fnRe.exec(content)) !== null) {
    const name = m[1];
    const args = {};
    // closed parameters
    const rest = m[2].replace(/<parameter=([\w.-]+)>\r?\n?([\s\S]*?)\r?\n?<\/parameter>/g, (_all, k, v) => {
      args[k] = coerceParamValue(v);
      return '';
    });
    // a trailing unclosed parameter (truncated output)
    const open = rest.match(/<parameter=([\w.-]+)>\r?\n?([\s\S]*)/);
    if (open) {
      const v = open[2].replace(/<[^>]*$/, '').trim();
      if (v) args[open[1]] = coerceParamValue(v);
    }
    calls.push({ function: { name, arguments: args } });
  }
  if (!calls.length) return null;
  const cleaned = content
    .replace(/<tool_call>[\s\S]*?(?:<\/tool_call>|$)/g, '')
    .replace(/<function=[\s\S]*?(?:<\/function>|$)/g, '')
    .replace(/<\/?(tool_call|function|parameter)[^>]*>/g, '')
    .trim();
  return { calls, cleaned };
}

module.exports = { coerceParamValue, parseRawToolCalls };
