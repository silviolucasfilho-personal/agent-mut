import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { MODAL_SURFACES, closeTopmostOnEscape, placeSurface, topmostModal } from '../web/modal.js';

type Listener = (event: { target: FakeElement }) => void;

/** A stand-in for a DOM element, with only what web/modal.js uses. */
class FakeElement {
  tag: string;
  parent: FakeElement | undefined;
  children: FakeElement[] = [];
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  classes = new Set<string>();
  listeners: Listener[] = [];

  constructor(tag: string) {
    this.tag = tag;
  }

  set className(value: string) {
    this.classes = new Set(value.split(/\s+/).filter(Boolean));
  }

  get classList() {
    return { add: (name: string) => void this.classes.add(name), contains: (name: string) => this.classes.has(name) };
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }

  append(...nodes: FakeElement[]) {
    for (const node of nodes) node.parent = this;
    this.children.push(...nodes);
  }

  prepend(...nodes: FakeElement[]) {
    for (const node of nodes) node.parent = this;
    this.children.unshift(...nodes);
  }

  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this);
    this.parent = undefined;
  }

  addEventListener(type: string, listener: Listener) {
    if (type === 'click') this.listeners.push(listener);
  }

  /** A click on `target`, a node inside this one (or this one), as it bubbles up to this node. */
  click(target: FakeElement) {
    for (const listener of this.listeners) listener({ target });
  }
}

/** A page with the #layout already in the body, a #panels host, and a record of the surfaces closed. */
function page() {
  const body = new FakeElement('body');
  body.append(new FakeElement('div'));
  const doc = { body, createElement: (tag: string) => new FakeElement(tag) };
  const panelsHost = new FakeElement('div');
  const closed: string[] = [];
  const place = (surfaceId: string) => {
    const panel = new FakeElement('aside');
    panel.className = 'panel';
    const host: FakeElement = placeSurface(doc, panelsHost, surfaceId, panel, (id) => closed.push(id));
    return { panel, host };
  };
  return { doc, body, panelsHost, closed, place };
}

function keyEvent(key: string) {
  const event: { key: string; prevented: boolean; preventDefault(): void } = {
    key,
    prevented: false,
    preventDefault: () => {
      event.prevented = true;
    },
  };
  return event;
}

test('spec_editor, spec_answers and archive_confirm are the modal surfaces', () => {
  assert.deepEqual([...MODAL_SURFACES].sort(), ['archive_confirm', 'spec_answers', 'spec_editor']);
});

for (const surfaceId of ['spec_editor', 'spec_answers']) {
  test(`${surfaceId} opens as a modal: a backdrop dialog appended to the body, and #panels is left untouched`, () => {
    const { body, panelsHost, place } = page();
    const { panel, host } = place(surfaceId);
    assert.equal(body.children.at(-1), host);
    assert.equal(host.parent, body);
    assert.ok(host.classList.contains('modal-backdrop'));
    assert.equal(host.attributes.get('role'), 'dialog');
    assert.equal(host.attributes.get('aria-modal'), 'true');
    assert.equal(host.dataset.surfaceId, surfaceId);
    assert.deepEqual(host.children, [panel]);
    // The panel keeps its .panel class, so its ✕ and styles stay, and gets .modal-panel.
    assert.ok(panel.classList.contains('panel'));
    assert.ok(panel.classList.contains('modal-panel'));
    assert.equal(panel.dataset.surfaceType, undefined, 'only archive_confirm is marked');
    // #panels stays empty, so the renderer's has-panels toggle (panelsHost.childElementCount > 0) stays off.
    assert.equal(panelsHost.children.length, 0);
  });
}

test('the other panels still go first into #panels, and the body is left untouched', () => {
  const { body, panelsHost, place } = page();
  for (const surfaceId of ['chat', 'settings', 'health', 'langfuse', 'trace_tree', 'run_report', 'gen_1', 'agent_draft']) {
    const { panel, host } = place(surfaceId);
    assert.equal(host, panel, `${surfaceId} is its own host`);
    assert.equal(panelsHost.children[0], panel, `${surfaceId} is the first panel`);
    assert.equal(panel.classList.contains('modal-panel'), false);
  }
  assert.equal(panelsHost.children.length, 8);
  assert.equal(body.children.length, 1);
});

test('a spec opened with a side panel open is a modal, and the side panel stays in #panels', () => {
  const { body, panelsHost, place } = page();
  const chat = place('chat');
  const editor = place('spec_editor');
  assert.deepEqual(panelsHost.children, [chat.panel]);
  assert.equal(body.children.at(-1), editor.host);
});

test('archive_confirm over spec_editor stacks above it and is marked for its narrow width', () => {
  const { body, doc, place } = page();
  const editor = place('spec_editor');
  const archive = place('archive_confirm');
  assert.deepEqual(body.children.slice(1), [editor.host, archive.host]);
  assert.equal(archive.panel.dataset.surfaceType, 'archive_confirm');
  assert.equal(topmostModal(doc), 'archive_confirm');
});

test('a click on the backdrop closes its modal, a click inside the panel does not', () => {
  const { closed, place } = page();
  const { panel, host } = place('spec_editor');
  const inside = new FakeElement('textarea');
  panel.append(inside);
  host.click(inside);
  host.click(panel);
  assert.deepEqual(closed, []);
  host.click(host);
  assert.deepEqual(closed, ['spec_editor']);
});

test('Escape closes the topmost modal only, then the one below it once that is gone', () => {
  const { doc, closed, place } = page();
  place('chat');
  const editor = place('spec_editor');
  const archive = place('archive_confirm');
  const escape = keyEvent('Escape');
  assert.equal(closeTopmostOnEscape(doc, escape, (id) => closed.push(id)), true);
  assert.equal(escape.prevented, true);
  assert.deepEqual(closed, ['archive_confirm']);
  // The agents answer with deleteSurface, which removes the backdrop.
  archive.host.remove();
  closeTopmostOnEscape(doc, keyEvent('Escape'), (id) => closed.push(id));
  assert.deepEqual(closed, ['archive_confirm', 'spec_editor']);
  editor.host.remove();
  assert.equal(topmostModal(doc), undefined);
});

test('Escape with no modal open, or another key, does nothing', () => {
  const { doc, closed, place } = page();
  place('chat');
  const escape = keyEvent('Escape');
  assert.equal(closeTopmostOnEscape(doc, escape, (id) => closed.push(id)), false);
  assert.equal(escape.prevented, false);
  place('spec_editor');
  const enter = keyEvent('Enter');
  assert.equal(closeTopmostOnEscape(doc, enter, (id) => closed.push(id)), false);
  assert.equal(enter.prevented, false);
  assert.deepEqual(closed, []);
});

test('the renderer places panels with modal.js, closes on Escape, and counts only #panels for has-panels', async () => {
  const renderer = await readFile(new URL('../web/renderer.js', import.meta.url), 'utf8');
  assert.match(renderer, /import \{ closeTopmostOnEscape, placeSurface \} from '\.\/modal\.js'/);
  assert.ok(renderer.includes('host = placeSurface(document, panelsHost, surfaceId, '), 'createSurface uses placeSurface');
  assert.ok(renderer.includes("document.addEventListener('keydown', (event) => closeTopmostOnEscape(document, event, closeSurface))"));
  assert.ok(renderer.includes("sendAction(surface, 'renderer', 'surface.close', { surfaceId })"), 'closing sends surface.close');
  assert.equal(renderer.match(/classList\.toggle\('has-panels', panelsHost\.childElementCount > 0\)/g)?.length, 2);
});

/** The body of the rule whose selector is exactly `selector`, with whitespace normalized. */
function ruleBody(css: string, selector: string): string | undefined {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`^${escaped}\\s*\\{([^}]*)\\}`, 'm'));
  return match?.[1]!.replace(/\s*:\s*/g, ': ').replace(/\s+/g, ' ').trim();
}

test('the stylesheet centers the modal over a dimmed page, and bounds and scrolls its panel', async () => {
  const css = await readFile(new URL('../web/style.css', import.meta.url), 'utf8');
  const backdrop = ruleBody(css, '.modal-backdrop');
  assert.ok(backdrop, 'web/style.css has a .modal-backdrop rule');
  for (const declaration of [
    'position: fixed;',
    'inset: 0;',
    'z-index: 20;',
    'display: flex;',
    'align-items: center;',
    'justify-content: center;',
    'padding: 24px;',
    'background: rgba(0, 0, 0, 0.45);',
    'overflow-y: auto;',
  ]) {
    assert.ok(backdrop.includes(declaration), `.modal-backdrop has ${declaration}`);
  }
  const panel = ruleBody(css, '.modal-panel');
  assert.ok(panel, 'web/style.css has a .modal-panel rule');
  for (const declaration of ['width: min(820px, 92vw);', 'max-height: 88vh;', 'overflow-y: auto;', 'box-shadow: 0 12px 40px rgba(0, 0, 0, 0.25);']) {
    assert.ok(panel.includes(declaration), `.modal-panel has ${declaration}`);
  }
  assert.equal(ruleBody(css, ".modal-panel[data-surface-type='archive_confirm']"), 'width: min(460px, 92vw);');
  // The backdrop is above the status pill and the connection notice. Only #request-stack, which clicks pass through,
  // is above it, so that the pills of the actions sent from a modal stay in sight.
  const outsideRequestStack = css.replace(/^#request-stack\s*\{[^}]*\}/m, '');
  for (const match of outsideRequestStack.matchAll(/z-index: (\d+);/g)) assert.ok(Number(match[1]) <= 20, `z-index ${match[1]} is not above the modal`);
  assert.ok(ruleBody(css, '#request-stack')?.includes('pointer-events: none;'), 'clicks pass through #request-stack');
});
