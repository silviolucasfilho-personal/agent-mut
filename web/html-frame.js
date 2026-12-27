// The free HTML page of the `HtmlFrame` component, kept free of DOM globals so it can be tested: the document of its
// `srcdoc`, its limits, the height it may report and the redraw that does not reload it. The server imports it too.
//
// The page is not trusted. What isolates it is the iframe's sandbox (no `allow-same-origin`), the policy below, which
// comes before the page's own HTML, and the `frame-src 'none'` header of the web app, which keeps the frame from
// navigating itself to an address. The helper script is a convenience, not a guard: the page's scripts run after it.

export const FRAME_SANDBOX = 'allow-scripts';
export const FRAME_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";
/** The label outside the frame, and the accessible name of a frame without a title. */
export const FRAME_LABEL = 'Free HTML page';
/** The title text of the label: what the isolation does not cover. */
export const FRAME_WARNING =
  'This page cannot read the board, cookies or storage and cannot load or send requests, but the browser does not block connection hints, so it can leak its own content and the data passed to it through host names. Open only free HTML pages you trust.';
export const DATA_ID = 'agent-mut-data';
export const MIN_HEIGHT = 100;
export const MAX_HEIGHT = 800;
/** The most UTF-8 bytes of `source`, and of `data` as JSON. */
export const MAX_BYTES = 200 * 1024;
export const SOURCE_TOO_LARGE = 'The HTML of the free HTML page is larger than 200 KB.';
export const DATA_TOO_LARGE = 'The data of the free HTML page is larger than 200 KB.';

export const utf8Bytes = (text) => new TextEncoder().encode(text).length;
const jsonOf = (data) => JSON.stringify(data) ?? 'null';
export const sourceTooLarge = (source) => utf8Bytes(source) > MAX_BYTES;
export const dataTooLarge = (data) => utf8Bytes(jsonOf(data)) > MAX_BYTES;

/** What is shown in place of a frame that is over a limit: the message of `invalidScreen` (docs/errors.md). */
export const frameRefusal = (reason) => `The screen could not be built. ${reason} Nothing was changed. Try again, or ask for the screen in other words.`;

/** `data` as JSON that cannot end the script element it is in. */
const escapedJson = (data) => jsonOf(data).replace(/[<>&\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

/**
 * A comment, an element whose content is text (so that a `<link` written in it stays), or a start tag with its
 * attributes. A tag ends at `>` or at the end of the source, so that a match never has to backtrack.
 */
const ATTRIBUTES = String.raw`(?:[\s/]|[^\s/>][^\s/>=]*(?![^\s/>=])(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]*(?![^\s>])))?)*`;
const TOKEN = new RegExp(
  String.raw`<!--[\s\S]*?(?:-->|$)|<(script|style|textarea|title)(?![^\s/>])${ATTRIBUTES}(?:>|$)[\s\S]*?(?:</\1(?![^\s/>])|$)|<([a-z][^\s/>]*)(${ATTRIBUTES})(?:>|$)`,
  'gi',
);
const ATTRIBUTE = /([^\s/>][^\s/>=]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*)))?/g;
const isHint = (attributes) =>
  [...attributes.matchAll(ATTRIBUTE)].some(([, name, double, single, bare]) => name.toLowerCase() === 'rel' && /preconnect|dns-prefetch/i.test(double ?? single ?? bare ?? ''));

/**
 * `source` without its `preconnect` and `dns-prefetch` links, which the policy does not cover. Best effort, not a
 * guarantee: a page can still add them by script, or write them so that this does not see them.
 */
const withoutHints = (source) => source.replace(TOKEN, (token, _text, name, attributes) => (name?.toLowerCase() === 'link' && isHint(attributes) ? '' : token));

/**
 * Runs in the frame before the page: its source is put into the document, so it uses nothing from outside itself.
 * It cancels link clicks (scrolling to `#` targets), reports the height of the content and removes WebRTC and
 * connection hints, which the policy does not reliably cover.
 */
function helper() {
  for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'mozRTCPeerConnection', 'RTCDataChannel']) {
    try {
      delete window[name];
      Object.defineProperty(window, name, { value: undefined, writable: false, configurable: false });
    } catch {
      // Best effort only.
    }
  }

  // Connection hints that the page's scripts add. Best effort, not a guarantee: the observer runs after the insertion,
  // when the browser may already have connected.
  new MutationObserver(() => {
    for (const link of document.querySelectorAll('link[rel*="preconnect" i], link[rel*="dns-prefetch" i]')) link.remove();
  }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['rel'] });

  const XLINK = 'http://www.w3.org/1999/xlink';
  const follow = (event) => {
    const link = event.composedPath().find((node) => (node.localName === 'a' || node.localName === 'area') && (node.hasAttribute('href') || node.hasAttributeNS(XLINK, 'href')));
    if (!link) return;
    event.preventDefault();
    const href = link.getAttribute('href') ?? link.getAttributeNS(XLINK, 'href') ?? '';
    if (event.type !== 'click' || !href.startsWith('#')) return;
    let name = href.slice(1);
    try {
      name = decodeURIComponent(name);
    } catch {
      // Taken as written.
    }
    const target = name ? (document.getElementById(name) ?? document.getElementsByName(name)[0]) : undefined;
    if (!target) {
      if (!name || name.toLowerCase() === 'top') window.scrollTo(0, 0);
      return;
    }
    // Not scrollIntoView, which also scrolls the page around the frame.
    for (let box = target.parentElement; box && box !== document.body && box !== document.documentElement; box = box.parentElement) {
      if (box.scrollHeight > box.clientHeight) box.scrollTop += target.getBoundingClientRect().top - box.getBoundingClientRect().top;
    }
    window.scrollTo(window.scrollX, target.getBoundingClientRect().top + window.scrollY);
  };
  // Capture listeners of the window that are registered first run first.
  window.addEventListener('click', follow, true);
  window.addEventListener('auxclick', follow, true);

  const host = window.parent;
  const report = () => {
    const root = document.documentElement;
    // The height of the content, not of the viewport, so that a frame can shrink. `scrollHeight` is never less than
    // the viewport, so it counts only when something overflows it.
    const box = root.getBoundingClientRect().height;
    const height = Math.ceil(root.scrollHeight > root.clientHeight ? Math.max(box, root.scrollHeight) : box);
    if (height > 0) host.postMessage({ agentMutHeight: height }, '*');
  };
  const observer = new ResizeObserver(report);
  observer.observe(document.documentElement);
  window.addEventListener('DOMContentLoaded', () => {
    if (document.body) observer.observe(document.body);
    report();
  });
  window.addEventListener('load', report);
}

/** The `srcdoc` of a frame. The order matters: everything of agent-mut comes before `source`. */
export function frameDocument(source, data) {
  return [
    '<!doctype html>',
    `<meta http-equiv="Content-Security-Policy" content="${FRAME_CSP}">`,
    '<meta charset="utf-8">',
    `<script type="application/json" id="${DATA_ID}">${escapedJson(data)}</script>`,
    `<script>(${helper})();</script>`,
    withoutHints(source),
  ].join('\n');
}

/** The height that a message of a frame asks for, within the limits; undefined for anything but a finite number. */
export function reportedHeight(message) {
  const height = message !== null && typeof message === 'object' ? message.agentMutHeight : undefined;
  return typeof height === 'number' && Number.isFinite(height) ? Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, Math.ceil(height))) : undefined;
}

/**
 * The label and the iframe. `height` fixes the height of the frame; without it the frame follows the height it
 * reports (`data-auto`). `key` names the frame across redraws (see `replaceKeepingFrames`).
 */
export function buildFrameNode(doc, { key, source, data, title, height }) {
  const figure = doc.createElement('figure');
  figure.className = 'html-frame';
  figure.dataset.frameKey = key;
  const label = doc.createElement('figcaption');
  label.className = 'html-frame-label';
  label.textContent = FRAME_LABEL;
  label.title = FRAME_WARNING;
  const frame = doc.createElement('iframe');
  // Before `srcdoc`, so that the document is never loaded without it.
  frame.setAttribute('sandbox', FRAME_SANDBOX);
  frame.setAttribute('referrerpolicy', 'no-referrer');
  frame.title = title || FRAME_LABEL;
  if (typeof height === 'number' && height > 0) frame.style.height = `${Math.min(height, MAX_HEIGHT)}px`;
  else {
    frame.dataset.auto = '';
    frame.style.height = `${MIN_HEIGHT}px`;
  }
  frame.srcdoc = frameDocument(source, data);
  figure.append(label, frame);
  return figure;
}

/** The frame figures of a node, itself included. */
const framesOf = (node) => (node.querySelectorAll ? [...(node.dataset?.frameKey !== undefined ? [node] : []), ...node.querySelectorAll('[data-frame-key]')] : []);

const sameFrame = (a, b) =>
  a.srcdoc === b.srcdoc && a.title === b.title && a.dataset.auto === b.dataset.auto && (b.dataset.auto !== undefined || a.style.height === b.style.height);

/**
 * Makes `root` the content of `body`, as `body.replaceChildren(root)`, but leaves the node of every frame that did not
 * change where it is, with the elements around it: an iframe that leaves the document, even to be put back, loads
 * again and its scripts start over.
 */
export function replaceKeepingFrames(body, root) {
  const old = new Map(framesOf(body).map((figure) => [figure.dataset.frameKey, figure]));
  /** New figure -> the figure on screen that stays in its place. */
  const kept = new Map();
  for (const fresh of framesOf(root)) {
    const before = old.get(fresh.dataset.frameKey);
    if (!before) continue;
    const [was, next] = [before.querySelector('iframe'), fresh.querySelector('iframe')];
    if (sameFrame(was, next)) kept.set(fresh, before);
    // A reload starts at the height the frame has now, rather than at the minimum.
    else if (was.dataset.auto !== undefined && next.dataset.auto !== undefined) next.style.height = was.style.height;
  }
  if (kept.size === 0) body.replaceChildren(root);
  else place(body, [root], kept);
}

/** Puts `fresh` as the children of `parent`, keeping the children that are, or hold, a kept figure. */
function place(parent, fresh, kept) {
  let from = 0;
  const current = [...parent.childNodes];
  const stays = fresh.map((node) => {
    const figure = framesOf(node).find((one) => kept.has(one));
    if (!figure) return undefined;
    const held = kept.get(figure);
    const at = current.findIndex((child, index) => index >= from && (child === held || child.contains(held)));
    const found = current[at];
    // Kept only in the same shape and order; otherwise it is put in anew, and loads again.
    if (!found || (node === figure ? found !== held : found === held || found.tagName !== node.tagName)) return undefined;
    from = at + 1;
    return found;
  });
  for (const child of current) if (!stays.includes(child)) child.remove();
  let after = null;
  for (let index = fresh.length - 1; index >= 0; index--) {
    const node = fresh[index];
    const stay = stays[index];
    if (!stay) parent.insertBefore(node, after);
    else {
      // Also of a kept figure: its weight or accessibility may have changed. Its iframe is left as it is.
      for (const name of stay.getAttributeNames()) if (!node.hasAttribute(name)) stay.removeAttribute(name);
      for (const name of node.getAttributeNames()) stay.setAttribute(name, node.getAttribute(name));
      if (!kept.has(node)) place(stay, [...node.childNodes], kept);
    }
    after = stay ?? node;
  }
}
