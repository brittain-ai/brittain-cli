'use strict';

// Run events → terminal text (the contract is docs/events.md).
//
// Two ways to draw the answer:
//   live    (a TTY) tokens appear the moment they arrive; when a line
//           completes it is rewritten in place with Markdown styling, and
//           the reasoning stream is shown dimmed and then collapsed to one
//           line once the answer starts.
//   buffered (anything else) each line is written once, already styled, and
//           reasoning is reported only as its one-line summary. Deterministic,
//           which is what the snapshot tests rely on.
//
// Tool calls and results are drawn by tool-lines.js: the tool and its main
// argument, then one short result line under it. Subagent steps reuse the
// transcript formatters from run-sink.js.
//
// CLI addition: in live mode a spinner fills the silence while the model or a
// tool is working, so a slow local model no longer looks frozen.

const { TRANSCRIPT_CHANNELS } = require('../lib/run-sink');
const { createMarkdownRenderer, createStyles } = require('./markdown');
const { formatCall, formatResult } = require('./tool-lines');

const ESC = '\x1b[';
const SPINNER_FRAMES = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
const SPINNER_MS = 80;

function formatSeconds(seconds) {
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`;
  return `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
}

function createRenderer({ out, color = false, live = false, columns = () => 80, cwd = () => '' } = {}) {
  const style = createStyles(color);
  const md = createMarkdownRenderer({ color });
  const cols = () => Math.max(20, Number(columns()) || 80);

  let partial = '';        // the answer line still being written
  let answerStarted = false; // has this message shown any text yet?
  let atLineStart = true;  // is the cursor in column 0?
  let thinking = '';
  let thinkingRows = 0;    // rows the live reasoning stream occupies
  let thinkingCol = 0;
  const turn = { tokPerSec: 0, costText: '', titleCostText: '', sessionCostText: '' };
  const status = { contextTokens: 0, contextLength: 0 };

  // ---------- spinner (live only) ----------
  let spinner = null;
  function drawSpinner() {
    const frame = SPINNER_FRAMES[spinner.frame % SPINNER_FRAMES.length];
    spinner.frame += 1;
    const elapsed = formatSeconds((Date.now() - spinner.started) / 1000);
    out.write(`\r${ESC}K${style.cyan(frame)} ${style.dim(`${spinner.label}… ${elapsed} · Ctrl-C to stop`)}`);
  }
  function stopSpinner() {
    if (!spinner) return;
    clearInterval(spinner.timer);
    spinner = null;
    out.write(`\r${ESC}K`);
  }
  function startSpinner(label) {
    if (!live) return;
    if (spinner) { spinner.label = label; return; }
    if (!atLineStart) return;
    spinner = { label, frame: 0, started: Date.now(), timer: setInterval(() => drawSpinner(), SPINNER_MS) };
    spinner.timer.unref?.();
    drawSpinner();
  }

  const write = (text) => {
    if (!text) return;
    stopSpinner();
    out.write(text);
    atLineStart = text.endsWith('\n');
  };
  const line = (text) => {
    if (!atLineStart) write('\n');
    write(`${text}\n`);
  };

  // Erase `rows` terminal rows ending at the cursor's row, leaving the
  // cursor at the start of the first one.
  function eraseRows(rows) {
    write('\r' + (rows > 1 ? `${ESC}${rows - 1}A` : '') + `${ESC}J`);
    atLineStart = true;
  }

  function trackThinking(text) {
    for (const ch of text) {
      if (ch === '\n') { thinkingRows += 1; thinkingCol = 0; continue; }
      thinkingCol += 1;
      if (thinkingCol > cols()) { thinkingRows += 1; thinkingCol = 1; }
    }
  }

  function collapseThinking() {
    if (!thinking) return;
    const chars = thinking.length;
    if (live) eraseRows(thinkingRows + 1);
    thinking = '';
    thinkingRows = 0;
    thinkingCol = 0;
    line(style.dim(`✻ Thought (${chars.toLocaleString()} chars)`));
  }

  function rowsFor(text) {
    return Math.max(1, Math.ceil(text.length / cols()));
  }

  function completeLine(raw) {
    const styled = md.renderLine(raw);
    if (live) {
      eraseRows(rowsFor(raw));
      write(`${styled}\n`);
    } else {
      line(styled);
    }
  }

  function onToken(text) {
    // Models often open an answer with blank lines — usually "\n\n" right
    // after their reasoning — which drew as a gap under "✻ Thought".
    if (!answerStarted) {
      text = String(text).replace(/^(?:[ \t]*\n)+/, '');
      if (!text) return;
      answerStarted = true;
    }
    collapseThinking();
    const pieces = String(text).split('\n');
    for (let i = 0; i < pieces.length; i++) {
      const piece = pieces[i];
      if (live && piece) {
        if (!partial && !atLineStart) write('\n');
        write(piece);
      }
      partial += piece;
      if (i < pieces.length - 1) {
        completeLine(partial);
        partial = '';
      }
    }
  }

  // End of an assistant message (or anything that interrupts it): the last
  // line has no newline yet, so render it now.
  function flush() {
    stopSpinner();
    answerStarted = false;
    collapseThinking();
    if (partial) {
      completeLine(partial);
      partial = '';
    }
    md.reset();
  }

  function discardPartial() {
    if (partial && live) eraseRows(rowsFor(partial));
    partial = '';
  }

  function handle(channel, payload) {
    switch (channel) {
      case 'stream:thinking':
        if (!thinking && live) {
          if (!atLineStart) write('\n');
        }
        thinking += String(payload);
        if (live) {
          write(style.dim(String(payload)));
          trackThinking(String(payload));
        }
        break;
      case 'stream:token':
        onToken(payload);
        break;
      case 'stream:cleancontent':
        // The raw tool-call markup the model typed is being replaced by a
        // real call; drop what is left of it.
        discardPartial();
        break;
      case 'stream:message':
        flush();
        break;
      case 'stream:toolcall': {
        flush();
        const { name, detail } = formatCall(payload, { width: cols() });
        line(`${style.cyan('●')} ${style.bold(name)}${detail ? ` ${style.dim(detail)}` : ''}`);
        startSpinner(name === 'run_subagent' ? 'Subagent working' : `Running ${name}`);
        break;
      }
      case 'stream:toolresult': {
        flush();
        const text = formatResult(payload, { width: cols(), cwd: cwd() });
        const failed = !payload?.denied && /^(error|failed|refused)\b/i.test(text);
        if (payload?.denied) line(`  ${style.dim('⎿')} ${style.red(`✗ ${text}`)}`);
        else line(`  ${style.dim('⎿')} ${failed ? style.red(text) : style.dim(text)}`);
        startSpinner('Thinking');
        break;
      }
      case 'stream:subagent': {
        flush();
        line(style.magenta(TRANSCRIPT_CHANNELS.get(channel)(payload)));
        if (payload?.phase !== 'done') startSpinner('Subagent working');
        break;
      }
      case 'stream:info':
        flush();
        line(style.yellow(`! ${payload}`));
        break;
      case 'stream:state':
        if (payload && payload !== 'starting') {
          flush();
          line(style.dim(`· ${payload}`));
        }
        break;
      case 'stream:stats':
        if (payload?.scope === 'conversation') {
          status.contextTokens = payload.contextTokens || 0;
          status.contextLength = payload.contextLength || status.contextLength;
        } else if (payload?.tokPerSec) {
          turn.tokPerSec = payload.tokPerSec;
        }
        break;
      case 'stream:cost': {
        // The turn's cost, or the chat-naming call's after the first reply.
        // Each keeps its own slot: the naming call finishes last, and taking
        // its cost as the turn's showed "Title: free" in place of the reply's.
        const amount = payload?.cost === null || payload?.cost === undefined ? '' : String(payload.text || '').split(' · ')[0];
        if (payload?.source === 'title') turn.titleCostText = amount ? `title ${amount.replace(/^Title:\s*/, '')}` : '';
        else turn.costText = amount;
        turn.sessionCostText = payload?.sessionText || '';
        break;
      }
      case 'stream:done':
        flush();
        stopSpinner();
        if (payload && !payload.ok && payload.error) line(style.red(`✗ ${payload.error}`));
        if (payload?.stopped) line(style.yellow('Stopped.'));
        break;
      default:
        break;
    }
  }

  // One dim line after each turn: tokens, speed, and cost when known.
  function endTurn({ promptTokens = 0, evalTokens = 0, seconds = 0 } = {}) {
    flush();
    const parts = [];
    if (seconds) parts.push(formatSeconds(seconds));
    if (promptTokens || evalTokens) parts.push(`${promptTokens.toLocaleString()} in · ${evalTokens.toLocaleString()} out`);
    if (turn.tokPerSec) parts.push(`${turn.tokPerSec.toFixed(1)} tok/s`);
    if (turn.costText) parts.push(turn.costText);
    if (turn.titleCostText) parts.push(turn.titleCostText);
    if (parts.length) line(style.dim(`  ${parts.join(' · ')}`));
    turn.tokPerSec = 0;
    turn.costText = '';
    turn.titleCostText = '';
  }

  function contextPercent() {
    return status.contextLength ? Math.round((status.contextTokens / status.contextLength) * 100) : 0;
  }

  return {
    handle,
    flush,
    startSpinner,
    stopSpinner,
    endTurn,
    line,
    write,
    style,
    contextPercent,
    setContext: ({ tokens, limit }) => { status.contextTokens = tokens || 0; status.contextLength = limit || 0; },
    atLineStart: () => atLineStart,
  };
}

module.exports = { createRenderer };
