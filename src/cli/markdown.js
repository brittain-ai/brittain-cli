'use strict';

// Just enough Markdown for a terminal: headings, bold, inline code, fenced
// blocks, and lists. Rendered a line at a time, because answers arrive as a
// stream; the only state that crosses lines is whether we are inside a fence.

function createStyles(color) {
  const wrap = (open, close) => (text) => (color ? `\x1b[${open}m${text}\x1b[${close}m` : text);
  return {
    bold: wrap('1', '22'),
    dim: wrap('2', '22'),
    italic: wrap('3', '23'),
    underline: wrap('4', '24'),
    strike: wrap('9', '29'),
    cyan: wrap('36', '39'),
    green: wrap('32', '39'),
    yellow: wrap('33', '39'),
    red: wrap('31', '39'),
    magenta: wrap('35', '39'),
  };
}

// Inline spans. Code is set aside first, so ** inside backticks is left
// alone, but held as a placeholder rather than split out, so emphasis can
// still span it: **Why not `npm run deploy`?** is one bold run.
// CLI addition: italics, strikethrough, and links ("text (url)", or just the
// URL when the text is the URL), which models use often and drew as raw marks.
function renderInline(text, style) {
  const code = [];
  const held = String(text).replace(/\u0000/g, '').replace(/`([^`\n]+)`/g, (_, inner) => {
    code.push(inner);
    return `\u0000${code.length - 1}\u0000`;
  });
  return emphasis(held, style).replace(/\u0000(\d+)\u0000/g, (_, index) => style.cyan(code[Number(index)]));
}

function emphasis(part, style) {
  return part
    .replace(/\[([^\]\n]+)\]\((\S+?)\)/g, (_, label, url) => (label === url ? style.underline(url) : `${style.underline(label)} ${style.dim(`(${url})`)}`))
    .replace(/\*\*([^*\n]+)\*\*/g, (_, inner) => style.bold(inner))
    .replace(/__([^_\n]+)__/g, (_, inner) => style.bold(inner))
    .replace(/~~([^~\n]+)~~/g, (_, inner) => style.strike(inner))
    .replace(/(^|[^\w*])\*([^*\s][^*\n]*?)\*(?!\w)/g, (_, lead, inner) => `${lead}${style.italic(inner)}`)
    .replace(/(^|[^\w_])_([^_\s][^_\n]*?)_(?!\w)/g, (_, lead, inner) => `${lead}${style.italic(inner)}`);
}

// A table row, drawn a line at a time (rows arrive streamed, so columns are
// not padded to a common width). The |---| separator becomes a rule.
function renderTableRow(line, style) {
  const cells = line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());
  if (cells.every((cell) => /^:?-{2,}:?$/.test(cell))) return style.dim(cells.map((cell) => '─'.repeat(Math.max(3, cell.length))).join('─┼─'));
  return cells.map((cell) => renderInline(cell, style)).join(style.dim(' │ '));
}

function createMarkdownRenderer({ color = false } = {}) {
  const style = createStyles(color);
  let fence = null;

  function renderLine(line) {
    const fenceMatch = /^\s*(```|~~~)\s*([\w+-]*)\s*$/.exec(line);
    if (fence) {
      if (fenceMatch && fenceMatch[1] === fence) {
        fence = null;
        return style.dim('  └─');
      }
      return style.dim('  │ ') + line;
    }
    if (fenceMatch) {
      fence = fenceMatch[1];
      return style.dim(`  ┌─${fenceMatch[2] ? ` ${fenceMatch[2]}` : ''}`);
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const text = renderInline(heading[2], style);
      if (heading[1].length === 1) return style.bold(style.magenta(text));
      return heading[1].length === 2 ? style.bold(style.underline(text)) : style.bold(text);
    }
    const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line);
    if (bullet) return `${bullet[1]}• ${renderInline(bullet[2], style)}`;
    const numbered = /^(\s*)(\d+)[.)]\s+(.*)$/.exec(line);
    if (numbered) return `${numbered[1]}${numbered[2]}. ${renderInline(numbered[3], style)}`;
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) return style.dim('─'.repeat(20));
    if (/^\s*\|.*\|\s*$/.test(line)) return renderTableRow(line, style);
    const quote = /^>\s?(.*)$/.exec(line);
    if (quote) return style.dim('│ ') + style.italic(renderInline(quote[1], style));
    return renderInline(line, style);
  }

  // Render a whole block (used for text that is already complete).
  function render(text) {
    return String(text).split('\n').map(renderLine).join('\n');
  }

  return {
    renderLine,
    render,
    reset: () => { fence = null; },
    inFence: () => !!fence,
  };
}

module.exports = { createMarkdownRenderer, createStyles, renderInline };
