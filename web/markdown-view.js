// The renderer of a Markdown document: a small subset, parsed once into blocks and written as HTML (the Files tab) or
// as safe Markdown (`agent-mut render`). All text of the file is escaped; only this code makes markup. What it does not
// know stays as text. It needs no DOM, so it is tested on its own.

/** Deepest nesting of quotes and lists, and of link labels; anything deeper stays as text. */
const MAX_NEST = 20;
const MAX_LABEL_NEST = 4;
/** The longest `(...)` of a link that may hold a title. */
const MAX_TITLED = 2000;
/** The most empty cells added to the short rows of all tables of a document together. */
const MAX_FILLED = 10_000;
/** What is left of them for the document being parsed. */
let fill = MAX_FILLED;

const LINK = /^(https?:\/\/|mailto:)/i;
const IMAGE = /^https:\/\//i;

// --- Blocks -----------------------------------------------------------------

const FENCE = /^( {0,3})(`{3,}(?=[^`]*$)|~{3,})(.*)$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE = /^ {0,3}>/;
const ITEM = /^( *)([-*+]|\d{1,9}[.)])( +|\t|$)(.*)$/;
/** A line of syntax that is not rendered (indented code, HTML, a reference, an underline): its line breaks are kept. */
const LITERAL = /^(?: {4}|\t| {0,3}(?:<|\[[^\]]*\]:|\$\$|=+[ \t]*$|-+[ \t]*$))/;

const blank = (line) => line.trim() === '';
const indentOf = (line) => line.length - line.trimStart().length;
const expandTabs = (line) => line.replace(/^[ \t]+/, (space) => space.replace(/\t/g, '    '));

/** The cells of a table row; `\|` is a pipe inside a cell. */
function cellsOf(line) {
  const cells = [''];
  const text = line.trim();
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\' && text[i + 1] === '|') {
      cells[cells.length - 1] += '|';
      i++;
    } else if (text[i] === '|') cells.push('');
    else cells[cells.length - 1] += text[i];
  }
  if (text.startsWith('|')) cells.shift();
  if (cells.length > 0 && text.endsWith('|') && !text.endsWith('\\|')) cells.pop();
  return cells.map((cell) => cell.trim());
}

/** Whether a table starts at `at`: a row with a pipe, then a delimiter row with as many cells. */
function tableAt(lines, at) {
  const head = lines[at];
  const rule = lines[at + 1];
  if (rule === undefined || !head.includes('|') || !rule.includes('|')) return false;
  const rules = cellsOf(rule);
  return rules.length > 0 && rules.every((cell) => /^:?-+:?$/.test(cell)) && cellsOf(head).length === rules.length;
}

/** Whether the line at `at` ends the paragraph before it. */
function interrupts(lines, at) {
  const line = lines[at];
  if (FENCE.test(line) || HEADING.test(line) || QUOTE.test(line) || tableAt(lines, at)) return true;
  const item = ITEM.exec(line);
  // As in CommonMark, only a list that starts at 1 may interrupt: "1984. A year" at the start of a line stays text.
  return item !== null && item[1].length < 4 && item[4].trim() !== '' && (!/\d/.test(item[2]) || parseInt(item[2], 10) === 1);
}

function parseFence(lines, at) {
  const [, indent, marks, info] = FENCE.exec(lines[at]);
  const body = [];
  for (let i = at + 1; i < lines.length; i++) {
    const end = lines[i].trim();
    if (indentOf(lines[i]) < 4 && end.length >= marks.length && end === marks[0].repeat(end.length)) {
      return { block: { type: 'code', text: body.join('\n'), lang: info.trim() }, next: i + 1 };
    }
    body.push(lines[i].slice(Math.min(indentOf(lines[i]), indent.length)));
  }
  // Never closed: the rest is shown as it is, with the line that opened it, so that nothing is lost.
  return { block: { type: 'code', text: lines.slice(at).join('\n'), lang: '' }, next: lines.length };
}

function parseList(lines, at, depth) {
  const first = ITEM.exec(expandTabs(lines[at]));
  const base = first[1].length;
  const ordered = /\d/.test(first[2]);
  const items = [];
  let i = at;
  while (i < lines.length) {
    const match = ITEM.exec(expandTabs(lines[i]));
    if (!match || RULE.test(lines[i]) || match[1].length < base || match[1].length >= base + 2 || /\d/.test(match[2]) !== ordered) break;
    const column = match[1].length + match[2].length + (match[3].length > 4 || match[4] === '' ? 1 : match[3].length);
    const task = /^\[([ xX])\](?:[ \t]+|$)(.*)$/.exec(match[4]);
    const body = [task ? task[2] : match[4]];
    let blanks = 0;
    for (i++; i < lines.length; i++) {
      const line = expandTabs(lines[i]);
      if (blank(line)) {
        blanks++;
        continue;
      }
      const indent = indentOf(line);
      // Deeper lines belong to the item; a plain line right after it continues its text.
      if (indent < base + 2 && (blanks > 0 || ITEM.test(line) || RULE.test(line) || interrupts(lines, i))) break;
      for (; blanks > 0; blanks--) body.push('');
      body.push(line.slice(Math.min(indent, column)));
    }
    items.push({ checked: task ? task[1] !== ' ' : undefined, blocks: parseBlocks(body, depth + 1) });
    // Blank lines between two items do not end the list.
    if (blanks > 0 && i < lines.length && !ITEM.test(expandTabs(lines[i]))) break;
  }
  return { block: { type: 'list', ordered, start: ordered ? parseInt(first[2], 10) : 1, items }, next: i };
}

function parseBlocks(lines, depth) {
  const blocks = [];
  if (depth > MAX_NEST) return lines.some((line) => !blank(line)) ? [{ type: 'literal', lines }] : [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const heading = HEADING.exec(line);
    if (blank(line)) {
      i++;
    } else if (FENCE.test(line)) {
      const { block, next } = parseFence(lines, i);
      blocks.push(block);
      i = next;
    } else if (heading) {
      let text = (heading[2] ?? '').trimEnd();
      // Closing `#`s count only after a space: "C#" keeps its own.
      let end = text.length;
      while (end > 0 && text[end - 1] === '#') end--;
      if (end === 0 || text[end - 1] === ' ' || text[end - 1] === '\t') text = text.slice(0, end).trimEnd();
      blocks.push({ type: 'heading', level: heading[1].length, inline: parseInline(text) });
      i++;
    } else if (RULE.test(line)) {
      blocks.push({ type: 'literal', lines: [line] });
      i++;
    } else if (QUOTE.test(line)) {
      const body = [];
      for (; i < lines.length && !blank(lines[i]); i++) {
        if (QUOTE.test(lines[i])) body.push(lines[i].replace(/^ {0,3}> ?/, ''));
        // A plain line right after quoted text continues it.
        else if (!interrupts(lines, i) && !blank(body[body.length - 1])) body.push(lines[i]);
        else break;
      }
      blocks.push({ type: 'quote', blocks: parseBlocks(body, depth + 1) });
    } else if (ITEM.test(expandTabs(line)) && indentOf(expandTabs(line)) < 4) {
      const { block, next } = parseList(lines, i, depth);
      blocks.push(block);
      i = next;
    } else if (tableAt(lines, i)) {
      const rows = [cellsOf(line)];
      for (i += 2; i < lines.length && !blank(lines[i]) && lines[i].includes('|'); i++) rows.push(cellsOf(lines[i]));
      // Every cell is kept: a long row widens the header, and a short one is filled up to the first row's width. The
      // filling is bounded for the whole document, so that many short rows under a wide one cannot multiply the cells.
      const columns = rows[0].length;
      const width = rows.reduce((most, row) => Math.max(most, row.length), 0);
      const inline = (row, length) => Array.from({ length: Math.max(length, row.length) }, (_, n) => parseInline(row[n] ?? ''));
      const filled = (row) => {
        const added = Math.min(Math.max(columns - row.length, 0), fill);
        fill -= added;
        return inline(row, row.length + added);
      };
      const [header, ...body] = rows;
      blocks.push({ type: 'table', header: inline(header, width), rows: body.map(filled) });
    } else {
      const text = [line];
      for (i++; i < lines.length && !blank(lines[i]) && !interrupts(lines, i); i++) text.push(lines[i]);
      if (text.some((one) => LITERAL.test(one))) blocks.push({ type: 'literal', lines: text });
      else {
        // Two spaces or a backslash at the end of a line is a line break.
        const joined = text.map((one, n) => (n === text.length - 1 ? one.trim() : /( {2}|\\)$/.test(one) ? `${one.replace(/\\$/, '').trim()}\u0000` : `${one.trim()}\n`)).join('');
        blocks.push({ type: 'paragraph', inline: parseInline(joined) });
      }
    }
  }
  return blocks;
}

/** The blocks of a document; front matter at its very start is a code block. */
export function parseDocument(source) {
  fill = MAX_FILLED;
  const lines = String(source).split(/\r\n?|\n/);
  if (lines[0]?.trimEnd() === '---') {
    const end = lines.findIndex((line, n) => n > 0 && line.trimEnd() === '---');
    if (end > 0) return [{ type: 'code', text: lines.slice(1, end).join('\n'), lang: '' }, ...parseBlocks(lines.slice(end + 1), 0)];
  }
  return parseBlocks(lines, 0);
}

// --- Inline -----------------------------------------------------------------
// The result is a flat list of tokens (text, code, image, break, and the start and end of strong, em and link), so
// that writing it needs no recursion however deeply the markers nest.

const PUNCTUATION = /[\p{P}\p{S}]/u;
const SPACE = /[\s\u0000]/;

/** For each backtick run that opens a code span, where the span ends. */
function codeSpans(text) {
  const runs = [...text.matchAll(/`+/g)].map((match) => ({ at: match.index, length: match[0].length }));
  const byLength = new Map();
  for (const run of runs) {
    if (!byLength.has(run.length)) byLength.set(run.length, []);
    byLength.get(run.length).push(run.at);
  }
  const next = new Map();
  const spans = new Map();
  let after = 0;
  for (const { at, length } of runs) {
    // A backslash before a run escapes its first backtick.
    let slashes = 0;
    while (text[at - 1 - slashes] === '\\') slashes++;
    if (at < after || slashes % 2 === 1) continue;
    const list = byLength.get(length);
    let n = next.get(length) ?? 0;
    while (n < list.length && list[n] <= at) n++;
    next.set(length, n);
    if (n === list.length) continue;
    spans.set(at, { length, close: list[n] });
    after = list[n] + length;
  }
  return spans;
}

/** Where each `[` and `(` closes, outside code spans and escapes. */
function pairsOf(text, spans) {
  const pairs = new Map();
  const open = { ']': [], ')': [] };
  for (let i = 0; i < text.length; i++) {
    const span = spans.get(i);
    if (span) i = span.close + span.length - 1;
    else if (text[i] === '\\') i++;
    else if (text[i] === '[') open[']'].push(i);
    else if (text[i] === '(') open[')'].push(i);
    else if ((text[i] === ']' || text[i] === ')') && open[text[i]].length > 0) pairs.set(open[text[i]].pop(), i);
  }
  return pairs;
}

/** The address (and title) of `(...)` at `at`, or undefined when it is not the end of a link. */
function destination(text, at, pairs, spaces) {
  const close = text[at] === '(' ? pairs.get(at) : undefined;
  if (close === undefined) return undefined;
  let start = at + 1;
  while (start < close && SPACE.test(text[start])) start++;
  const space = spaces[start];
  if (space >= close) return { url: text.slice(start, close), title: '', end: close + 1 };
  if (close - start > MAX_TITLED) return undefined;
  const rest = text.slice(space, close).trim();
  if (rest !== '' && !/^("[^"]*"|'[^']*')$/.test(rest)) return undefined;
  return { url: text.slice(start, space), title: rest.slice(1, -1), end: close + 1 };
}

const plainText = (tokens) => tokens.map((token) => (token.t === 'text' || token.t === 'code' ? token.v : token.t === 'image' ? token.alt : token.t === 'br' ? ' ' : '')).join('');

function parseInline(text, depth = 0, inLink = false) {
  const spans = codeSpans(text);
  const pairs = pairsOf(text, spans);
  const spaces = new Array(text.length + 1).fill(text.length);
  for (let i = text.length - 1; i >= 0; i--) spaces[i] = SPACE.test(text[i]) ? i : spaces[i + 1];
  const tokens = [];
  let plain = '';
  const flush = () => {
    if (plain) tokens.push({ t: 'text', v: plain });
    plain = '';
  };
  const push = (token) => {
    flush();
    tokens.push(token);
  };
  for (let i = 0; i < text.length; ) {
    const c = text[i];
    const span = spans.get(i);
    if (span) {
      let code = text.slice(i + span.length, span.close).replace(/[\n\u0000]/g, ' ');
      if (code.startsWith(' ') && code.endsWith(' ') && code.trim()) code = code.slice(1, -1);
      push({ t: 'code', v: code });
      i = span.close + span.length;
    } else if (c === '`') {
      for (; text[i] === '`'; i++) plain += '`';
    } else if (c === '\\' && /[!-/:-@[-`{-~]/.test(text[i + 1] ?? '')) {
      plain += text[i + 1];
      i += 2;
    } else if (c === '\u0000') {
      push({ t: 'br' });
      i++;
    } else if (c === '[' || (c === '!' && text[i + 1] === '[')) {
      const image = c === '!';
      const open = image ? i + 1 : i;
      const close = pairs.get(open);
      const to = close === undefined || depth >= MAX_LABEL_NEST ? undefined : destination(text, close + 1, pairs, spaces);
      if (!to || (!image && inLink)) {
        plain += image ? '![' : '[';
        i = open + 1;
        continue;
      }
      const label = parseInline(text.slice(open + 1, close), depth + 1, inLink || !image);
      flush();
      if (image) {
        const alt = plainText(label);
        tokens.push(IMAGE.test(to.url) ? { t: 'image', src: to.url, alt, title: to.title } : { t: 'text', v: alt });
      } else if (LINK.test(to.url)) {
        tokens.push({ t: 'open', tag: 'a', href: to.url, title: to.title });
        for (const token of label) tokens.push(token);
        tokens.push({ t: 'close', tag: 'a', href: to.url });
      } else {
        // Not an address that may be clicked: the text only.
        for (const token of label) tokens.push(token);
      }
      i = to.end;
    } else if (c === '*' || c === '_') {
      let end = i;
      while (text[end] === c) end++;
      const before = text[i - 1] ?? ' ';
      const after = text[end] ?? ' ';
      const left = !SPACE.test(after) && (!PUNCTUATION.test(after) || SPACE.test(before) || PUNCTUATION.test(before));
      const right = !SPACE.test(before) && (!PUNCTUATION.test(before) || SPACE.test(after) || PUNCTUATION.test(after));
      // `_` inside a word (a_file_name) is no marker.
      const canOpen = c === '*' ? left : left && (!right || PUNCTUATION.test(before));
      const canClose = c === '*' ? right : right && (!left || PUNCTUATION.test(after));
      push({ t: 'run', char: c, length: end - i, canOpen, canClose, opens: [], closes: [] });
      i = end;
    } else {
      plain += c;
      i++;
    }
  }
  flush();
  return emphasis(tokens);
}

/** Pairs the runs of `*` and `_` and writes them as the start and end of strong and em; what is left over is text. */
function emphasis(tokens) {
  const openers = { '*': [], _: [] };
  tokens.forEach((run, at) => {
    if (run.t !== 'run') return;
    const stack = openers[run.char];
    while (run.canClose && run.length > 0 && stack.length > 0) {
      const { token, index } = stack[stack.length - 1];
      const size = token.length >= 2 && run.length >= 2 ? 2 : 1;
      const tag = size === 2 ? 'strong' : 'em';
      token.length -= size;
      run.length -= size;
      token.opens.push(tag);
      run.closes.push(tag);
      // Openers of the other marker inside this pair stay text.
      const other = openers[run.char === '*' ? '_' : '*'];
      while (other.length > 0 && other[other.length - 1].index > index) other.pop();
      if (token.length === 0) stack.pop();
    }
    if (run.canOpen && run.length > 0) stack.push({ token: run, index: at });
  });
  const out = [];
  for (const token of tokens) {
    if (token.t !== 'run') {
      out.push(token);
      continue;
    }
    for (const tag of token.closes) out.push({ t: 'close', tag });
    if (token.length > 0) out.push({ t: 'text', v: token.char.repeat(token.length) });
    for (let n = token.opens.length - 1; n >= 0; n--) out.push({ t: 'open', tag: token.opens[n] });
  }
  return out;
}

// --- HTML -------------------------------------------------------------------

const escapeHtml = (text) => text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const titled = (title) => (title ? ` title="${escapeHtml(title)}"` : '');

function inlineHtml(tokens) {
  return tokens
    .map((token) => {
      if (token.t === 'text') return escapeHtml(token.v);
      if (token.t === 'code') return `<code>${escapeHtml(token.v)}</code>`;
      if (token.t === 'br') return '<br>';
      if (token.t === 'image') return `<img src="${escapeHtml(token.src)}" alt="${escapeHtml(token.alt)}"${titled(token.title)} loading="lazy" referrerpolicy="no-referrer">`;
      if (token.t === 'close') return `</${token.tag}>`;
      return token.tag === 'a' ? `<a href="${escapeHtml(token.href)}"${titled(token.title)} target="_blank" rel="noopener noreferrer">` : `<${token.tag}>`;
    })
    .join('');
}

function blockHtml(block) {
  switch (block.type) {
    case 'heading':
      return `<h${block.level}>${inlineHtml(block.inline)}</h${block.level}>`;
    case 'paragraph':
      return `<p>${inlineHtml(block.inline)}</p>`;
    case 'literal':
      return `<p class="md-literal">${escapeHtml(block.lines.join('\n'))}</p>`;
    case 'code':
      return `<pre><code${block.lang ? ` data-lang="${escapeHtml(block.lang)}"` : ''}>${escapeHtml(block.text)}</code></pre>`;
    case 'quote':
      return `<blockquote>${block.blocks.map(blockHtml).join('')}</blockquote>`;
    case 'table': {
      const row = (cells, tag) => `<tr>${cells.map((cell) => `<${tag}>${inlineHtml(cell)}</${tag}>`).join('')}</tr>`;
      return `<div class="md-table"><table><thead>${row(block.header, 'th')}</thead><tbody>${block.rows.map((cells) => row(cells, 'td')).join('')}</tbody></table></div>`;
    }
    default: {
      const tag = block.ordered ? 'ol' : 'ul';
      const items = block.items.map((item) => {
        const box = item.checked === undefined ? '' : `<input type="checkbox" disabled${item.checked ? ' checked' : ''}> `;
        const [first, ...rest] = item.blocks;
        // The text of an item starts on the line of its marker or checkbox, not in a paragraph of its own.
        const body = first?.type === 'paragraph' ? inlineHtml(first.inline) + rest.map(blockHtml).join('') : item.blocks.map(blockHtml).join('');
        return `<li${box ? ' class="md-task"' : ''}>${box}${body}</li>`;
      });
      return `<${tag}${block.ordered && block.start !== 1 ? ` start="${block.start}"` : ''}>${items.join('')}</${tag}>`;
    }
  }
}

/** The document as HTML, every text of it escaped. */
export const documentHtml = (source) => parseDocument(source).map(blockHtml).join('');

// --- Markdown ---------------------------------------------------------------
// For a reader that draws Markdown itself (a terminal, a coding agent's conversation): written again from the blocks,
// so that the same rules hold there. HTML, and links and images that are not allowed, cannot come back to life.

/** Control characters can steer a terminal. */
const printable = (text) => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
const escapeMarkdown = (text) => printable(text).replace(/[\\`*_[\]<>#|~&]/g, '\\$&');
/** A paragraph that starts like a list or an underline is kept as text. */
const escapeStart = (text) => text.replace(/^([-+=])/gm, '\\$1').replace(/^(\d+)([.)])/gm, '$1\\$2');
const address = (url) => printable(url).replace(/[\s()<>\\|]/g, (c) => `%${c.charCodeAt(0).toString(16).padStart(2, '0').toUpperCase()}`);
const longestRun = (text) => [...text.matchAll(/`+/g)].reduce((most, match) => Math.max(most, match[0].length), 0);

function fenced(text) {
  const body = printable(text);
  const fence = '`'.repeat(Math.max(3, longestRun(body) + 1));
  return `${fence}\n${body}\n${fence}`;
}

function inlineSource(tokens, inTable = false) {
  return tokens
    .map((token) => {
      if (token.t === 'text') return escapeMarkdown(token.v);
      if (token.t === 'br') return '  \n';
      if (token.t === 'image') return `![${escapeMarkdown(token.alt)}](${address(token.src)})`;
      if (token.t === 'code') {
        const code = inTable ? printable(token.v).replace(/\|/g, '\\|') : printable(token.v);
        const marks = '`'.repeat(longestRun(code) + 1);
        const pad = code.startsWith('`') || code.endsWith('`') ? ' ' : '';
        return `${marks}${pad}${code}${pad}${marks}`;
      }
      if (token.tag === 'a') return token.t === 'open' ? '[' : `](${address(token.href)})`;
      return token.tag === 'strong' ? '**' : '*';
    })
    .join('');
}

const prefixed = (text, first, rest) => text.split('\n').map((line, n) => (n === 0 ? first : line ? rest : rest.trimEnd()) + line).join('\n');

function blockSource(block) {
  switch (block.type) {
    case 'heading':
      return `${'#'.repeat(block.level)} ${inlineSource(block.inline).replace(/\n/g, ' ')}`;
    case 'paragraph':
      return escapeStart(inlineSource(block.inline));
    case 'literal':
      return fenced(block.lines.join('\n'));
    case 'code':
      return fenced(block.text);
    case 'quote':
      return block.blocks
        .map(blockSource)
        .join('\n\n')
        .split('\n')
        .map((line) => (line ? `> ${line}` : '>'))
        .join('\n');
    case 'table': {
      const row = (cells) => `| ${cells.map((cell) => inlineSource(cell, true).replace(/\n/g, ' ')).join(' | ')} |`;
      return [row(block.header), `|${' --- |'.repeat(block.header.length)}`, ...block.rows.map(row)].join('\n');
    }
    default:
      return block.items
        .map((item, n) => {
          const marker = block.ordered ? `${block.start + n}. ` : '- ';
          const box = item.checked === undefined ? '' : `[${item.checked ? 'x' : ' '}] `;
          const body = item.blocks.map(blockSource).join('\n');
          return prefixed(box + body, marker, ' '.repeat(marker.length));
        })
        .join('\n');
  }
}

/** The document as Markdown that holds only what the view would show. */
export const documentMarkdown = (source) => parseDocument(source).map(blockSource).join('\n\n');
