// The elements of the page: `el` makes one, and `textNode` is a text of the browser tabs and panels.

export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key in node && key !== 'list') node[key] = value;
    else node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children.filter((child) => child !== undefined && child !== null));
  return node;
}

const textOf = (value) => (value === undefined || value === null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value));

const escapeHtml = (text) => text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** Inline Markdown: bold, italic, code and http(s) links. The input is escaped first. */
function inlineMarkdown(text) {
  return escapeHtml(text)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    .replace(/\n/g, '<br>');
}

/** A text of the browser tabs and panels: inline Markdown unless `plain`. */
export function textNode(value, variant = 'body', plain = false) {
  const text = textOf(value);
  // Text that comes from a model is plain: no Markdown, no headings, never markup.
  if (plain) {
    const node = el(variant.startsWith('h') ? variant : 'p', { class: `text text-${variant}` });
    node.textContent = text;
    node.style.whiteSpace = 'pre-wrap';
    return node;
  }
  const heading = /^(#{1,5}) (.*)$/s.exec(text);
  const tag = heading ? `h${heading[1].length}` : variant.startsWith('h') ? variant : 'p';
  const node = el(tag, { class: `text text-${variant}` });
  node.innerHTML = inlineMarkdown(heading ? heading[2] : text);
  return node;
}
