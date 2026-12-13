// A small A2UI v1.0 renderer for the agent-mut catalog (see /a2ui/catalog.json).
// It keeps no application logic: everything on screen comes from the agents as
// createSurface / updateComponents / updateDataModel / deleteSurface messages.

const APP_SURFACE = 'app';
const DRAG_TYPE = 'application/x-agent-mut-card';
const MAX_DEPTH = 40;

/** surfaceId -> { id, components: Map, data, host, body, ui: Map } */
const surfaces = new Map();
const appHost = document.getElementById('app');
const panelsHost = document.getElementById('panels');
const connection = document.getElementById('connection');

// --- JSON Pointer -----------------------------------------------------------

const segmentsOf = (pointer) =>
  pointer === '' || pointer === '/' ? [] : pointer.slice(1).split('/').map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function getPointer(data, pointer) {
  let node = data;
  for (const segment of segmentsOf(pointer)) {
    if (node === null || typeof node !== 'object' || UNSAFE_KEYS.has(segment) || !Object.hasOwn(node, segment)) return undefined;
    node = node[segment];
  }
  return node;
}

function setPointer(data, pointer, value) {
  const segments = segmentsOf(pointer);
  if (segments.length === 0) return value;
  if (segments.some((s) => UNSAFE_KEYS.has(s))) return data;
  const root = data !== null && typeof data === 'object' ? data : {};
  let node = root;
  for (const segment of segments.slice(0, -1)) {
    if (node[segment] === null || typeof node[segment] !== 'object') node[segment] = {};
    node = node[segment];
  }
  const last = segments[segments.length - 1];
  if (value === null) {
    if (Array.isArray(node)) node.splice(Number(last), 1);
    else delete node[last];
  } else {
    node[last] = value;
  }
  return root;
}

const absolute = (pointer, scope) => (pointer.startsWith('/') ? pointer : `${scope}/${pointer}`);

/** Replaces data bindings and function calls in a value with what they stand for. */
function resolve(value, scope, surface) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => resolve(item, scope, surface));
  if (typeof value['@path'] === 'string') return getPointer(surface.data, absolute(value['@path'], scope));
  if (value['@call'] === 'formatString') {
    const template = String(resolve(value.args?.value, scope, surface) ?? '');
    return template.replace(/\$\{([^}]+)\}/g, (_, pointer) => String(getPointer(surface.data, absolute(pointer.trim(), scope)) ?? ''));
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolve(item, scope, surface)]));
}

const textOf = (value) => (value === undefined || value === null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value));

// --- Talking to the agents --------------------------------------------------

function post(message) {
  return fetch('/a2ui/message', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ version: '1.0', ...message }),
  }).catch(() => {
    connection.hidden = false;
  });
}

function sendAction(surface, sourceComponentId, name, context) {
  return post({ action: { name, surfaceId: surface.id, sourceComponentId, timestamp: new Date().toISOString(), context } });
}

/** Runs a component's action: {event: {name, context}}. */
function fire(action, component, scope, surface, extra = {}) {
  const eventSpec = action?.event;
  if (!eventSpec || typeof eventSpec.name !== 'string') return;
  sendAction(surface, component.id, eventSpec.name, { ...(resolve(eventSpec.context ?? {}, scope, surface) ?? {}), ...extra });
}

const reported = new Set();
function reportError(surface, message) {
  if (reported.has(message)) return;
  reported.add(message);
  post({ error: { code: 'VALIDATION_FAILED', surfaceId: surface.id, message } });
}

// --- DOM helpers ------------------------------------------------------------

function el(tag, props = {}, ...children) {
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

const FLEX = { start: 'flex-start', center: 'center', end: 'flex-end', stretch: 'stretch', spaceBetween: 'space-between', spaceAround: 'space-around', spaceEvenly: 'space-evenly' };
const keyOf = (component, scope) => `${component.id}|${scope}`;

// --- Components -------------------------------------------------------------

function renderChildren(children, scope, surface, depth) {
  if (Array.isArray(children)) return children.map((id) => renderComponent(id, scope, surface, depth));
  if (children && typeof children === 'object' && typeof children.path === 'string') {
    const base = absolute(children.path, scope);
    const items = getPointer(surface.data, base);
    if (!Array.isArray(items)) return [];
    return items.map((_, index) => renderComponent(children.componentId, `${base}/${index}`, surface, depth));
  }
  return [];
}

function flexContainer(className, component, scope, surface, depth) {
  const node = el('div', { class: className });
  if (component.justify) node.style.justifyContent = FLEX[component.justify] ?? '';
  if (component.align) node.style.alignItems = FLEX[component.align] ?? '';
  node.append(...renderChildren(component.children, scope, surface, depth));
  return node;
}

/** Writes an input's value to the data model. Other components are re-rendered only when asked. */
function writeBinding(component, scope, surface, value, rerender = false) {
  const binding = component.value;
  if (!binding || typeof binding['@path'] !== 'string') return;
  surface.data = setPointer(surface.data, absolute(binding['@path'], scope), value);
  if (rerender) render(surface);
}

const renderers = {
  Text(component, scope, surface) {
    const text = textOf(resolve(component.text, scope, surface));
    const variant = /^h[1-5]$/.test(component.variant) ? component.variant : component.variant === 'caption' ? 'caption' : 'body';
    const heading = /^(#{1,5}) (.*)$/s.exec(text);
    const tag = heading ? `h${heading[1].length}` : variant.startsWith('h') ? variant : 'p';
    const node = el(tag, { class: `text text-${variant}` });
    node.innerHTML = inlineMarkdown(heading ? heading[2] : text);
    return node;
  },

  Image(component, scope, surface) {
    const url = textOf(resolve(component.url, scope, surface));
    if (!/^https?:\/\//.test(url)) return el('span');
    return el('img', { class: 'image', src: url, alt: textOf(resolve(component.description, scope, surface)), loading: 'lazy' });
  },

  Row: (component, scope, surface, depth) => flexContainer('row', component, scope, surface, depth),
  Column: (component, scope, surface, depth) => flexContainer('column', component, scope, surface, depth),

  List(component, scope, surface, depth) {
    const node = flexContainer(component.direction === 'horizontal' ? 'list list-horizontal' : 'list', component, scope, surface, depth);
    if (node.childElementCount === 0) node.append(el('p', { class: 'empty' }, 'Nothing here yet.'));
    return node;
  },

  Card: (component, scope, surface, depth) => el('div', { class: 'card' }, renderComponent(component.child, scope, surface, depth)),

  Divider: (component) => el('hr', { class: component.axis === 'vertical' ? 'divider divider-vertical' : 'divider' }),

  Badge(component, scope, surface) {
    const tone = textOf(resolve(component.tone, scope, surface)).replace(/[^a-z]/g, '');
    return el('span', { class: `badge${tone ? ` badge-${tone}` : ''}` }, textOf(resolve(component.text, scope, surface)));
  },

  Tabs(component, scope, surface, depth) {
    const tabs = Array.isArray(component.tabs) ? component.tabs : [];
    const key = keyOf(component, scope);
    const active = Math.min(surface.ui.get(key) ?? 0, Math.max(0, tabs.length - 1));
    const select = (index, focus) => {
      surface.ui.set(key, index);
      render(surface);
      if (focus) surface.body.querySelector(`[data-key="${CSS.escape(`${key}|tab${index}`)}"]`)?.focus();
    };
    const list = el('div', { class: 'tabs-list', role: 'tablist' });
    tabs.forEach((tab, index) => {
      list.append(
        el(
          'button',
          {
            type: 'button',
            role: 'tab',
            class: 'tab',
            'aria-selected': String(index === active),
            tabIndex: index === active ? 0 : -1,
            dataset: { key: `${key}|tab${index}` },
            onclick: () => select(index, true),
            onkeydown: (event) => {
              const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
              if (step) select((index + step + tabs.length) % tabs.length, true);
            },
          },
          textOf(resolve(tab.title, scope, surface)),
        ),
      );
    });
    const panel = el('div', { class: 'tabs-panel', role: 'tabpanel' });
    if (tabs[active]) panel.append(renderComponent(tabs[active].child, scope, surface, depth));
    return el('div', { class: 'tabs' }, list, panel);
  },

  Button(component, scope, surface, depth) {
    const variant = ['primary', 'borderless'].includes(component.variant) ? component.variant : 'default';
    return el(
      'button',
      { type: 'button', class: `button button-${variant}`, dataset: { key: keyOf(component, scope) }, onclick: () => fire(component.action, component, scope, surface) },
      renderComponent(component.child, scope, surface, depth),
    );
  },

  TextField(component, scope, surface) {
    const value = textOf(resolve(component.value, scope, surface));
    const common = {
      class: 'input',
      placeholder: textOf(resolve(component.placeholder, scope, surface)),
      dataset: { key: keyOf(component, scope) },
      oninput: (event) => writeBinding(component, scope, surface, event.target.value),
    };
    let input;
    if (component.variant === 'longText') {
      input = el('textarea', { ...common, rows: 16 });
      input.value = value;
    } else {
      const type = component.variant === 'number' ? 'number' : component.variant === 'obscured' ? 'password' : 'text';
      input = el('input', { ...common, type, value, min: type === 'number' ? '1' : undefined });
      // Enter in a one-line field presses the first button of its row.
      input.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter') return;
        const button = input.closest('.row')?.querySelector('button.button');
        if (button) {
          event.preventDefault();
          button.click();
        }
      });
    }
    const field = el('label', { class: `field${component.variant === 'number' ? ' field-narrow' : ''}` });
    field.append(el('span', { class: 'field-label' }, textOf(resolve(component.label, scope, surface))), input);
    return field;
  },

  CheckBox(component, scope, surface) {
    const input = el('input', {
      type: 'checkbox',
      checked: resolve(component.value, scope, surface) === true,
      dataset: { key: keyOf(component, scope) },
      onchange: (event) => writeBinding(component, scope, surface, event.target.checked),
    });
    return el('label', { class: 'checkbox' }, input, el('span', {}, textOf(resolve(component.label, scope, surface))));
  },

  ChoicePicker(component, scope, surface) {
    const options = Array.isArray(component.options) ? component.options : [];
    const current = resolve(component.value, scope, surface);
    const selected = Array.isArray(current) ? current.map(String) : [];
    const multiple = component.variant === 'multipleSelection';
    const key = keyOf(component, scope);
    const toggle = (value) => {
      const next = multiple ? (selected.includes(value) ? selected.filter((v) => v !== value) : [...selected, value]) : [value];
      writeBinding(component, scope, surface, next, true);
    };
    const group = el('div', { class: `choices${component.displayStyle === 'chips' ? ' choices-chips' : ''}`, role: 'group' });
    options.forEach((option, index) => {
      const value = String(option.value);
      const label = textOf(resolve(option.label, scope, surface));
      if (component.displayStyle === 'chips') {
        group.append(
          el('button', { type: 'button', class: 'chip', 'aria-pressed': String(selected.includes(value)), dataset: { key: `${key}|${index}` }, onclick: () => toggle(value) }, label),
        );
      } else {
        const input = el('input', { type: multiple ? 'checkbox' : 'radio', name: key, checked: selected.includes(value), dataset: { key: `${key}|${index}` }, onchange: () => toggle(value) });
        group.append(el('label', { class: 'checkbox' }, input, el('span', {}, label)));
      }
    });
    const field = el('div', { class: 'field' });
    const label = textOf(resolve(component.label, scope, surface));
    if (label) {
      field.append(el('span', { class: 'field-label' }, label));
      group.setAttribute('aria-label', label);
    }
    field.append(group);
    return field;
  },

  KanbanColumn(component, scope, surface, depth) {
    const body = el('div', { class: 'kanban-cards', dataset: { key: keyOf(component, scope) } });
    body.append(...renderChildren(component.children, scope, surface, depth));
    if (body.childElementCount === 0) body.append(el('p', { class: 'empty' }, 'Drop a spec here'));
    const title = textOf(resolve(component.title, scope, surface));
    const column = el(
      'section',
      { class: 'kanban-column', 'aria-label': title },
      el('header', { class: 'kanban-header' }, el('h3', {}, title), el('span', { class: 'badge' }, textOf(resolve(component.count, scope, surface)))),
      body,
    );
    const accepts = (event) => event.dataTransfer?.types.includes(DRAG_TYPE);
    column.addEventListener('dragover', (event) => {
      if (!accepts(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      column.classList.add('kanban-over');
    });
    column.addEventListener('dragleave', (event) => {
      if (!column.contains(event.relatedTarget)) column.classList.remove('kanban-over');
    });
    column.addEventListener('drop', (event) => {
      if (!accepts(event)) return;
      event.preventDefault();
      column.classList.remove('kanban-over');
      let card;
      try {
        card = JSON.parse(event.dataTransfer.getData(DRAG_TYPE));
      } catch {
        return;
      }
      fire(component.dropAction, component, scope, surface, { card });
    });
    return column;
  },

  KanbanCard(component, scope, surface, depth) {
    const open = () => fire(component.action, component, scope, surface);
    const card = el(
      'div',
      {
        class: 'kanban-card',
        draggable: true,
        tabIndex: 0,
        role: 'button',
        dataset: { key: keyOf(component, scope) },
        // A click on a link inside the card (the pull request) follows the link and does not open the spec.
        onclick: (event) => {
          if (!event.target.closest?.('a')) open();
        },
        onkeydown: (event) => {
          if (event.target.closest?.('a')) return;
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            open();
          }
        },
      },
      renderComponent(component.child, scope, surface, depth),
    );
    card.addEventListener('dragstart', (event) => {
      event.dataTransfer.setData(DRAG_TYPE, JSON.stringify(resolve(component.dragData, scope, surface) ?? null));
      event.dataTransfer.effectAllowed = 'move';
      card.classList.add('kanban-dragging');
    });
    card.addEventListener('dragend', () => card.classList.remove('kanban-dragging'));
    return card;
  },
};

function renderComponent(id, scope, surface, depth = 0) {
  const component = surface.components.get(id);
  const renderer = component && renderers[component.component];
  if (!renderer || depth > MAX_DEPTH) {
    const reason = depth > MAX_DEPTH ? `components nest too deeply at "${id}"` : component ? `unknown component "${component.component}"` : `missing component "${id}"`;
    reportError(surface, reason);
    return el('span', { class: 'render-error' }, reason);
  }
  const node = renderer(component, scope, surface, depth + 1);
  const accessibility = component['@accessibility'];
  if (accessibility && typeof accessibility === 'object') {
    if (['polite', 'assertive'].includes(accessibility.live)) node.setAttribute('aria-live', accessibility.live);
    if (typeof accessibility.label === 'string') node.setAttribute('aria-label', accessibility.label);
  }
  if (typeof component.weight === 'number' && component.weight > 0) {
    node.style.flex = `${component.weight} 1 0`;
    node.style.minWidth = '0';
  }
  return node;
}

// --- Surfaces ---------------------------------------------------------------

/** Rebuilds a surface, keeping keyboard focus, the caret and scroll positions. */
function render(surface) {
  const active = surface.body.contains(document.activeElement) ? document.activeElement : null;
  const focusKey = active?.dataset.key;
  const caret = active && 'selectionStart' in active && active.type !== 'number' ? [active.selectionStart, active.selectionEnd] : null;
  const scrolls = [...surface.body.querySelectorAll('[data-key]')].filter((n) => n.scrollTop > 0).map((n) => [n.dataset.key, n.scrollTop]);

  const root = surface.components.has('root') ? renderComponent('root', '', surface) : el('p', { class: 'empty' }, 'Waiting for the agents…');
  surface.body.replaceChildren(root);

  const find = (key) => surface.body.querySelector(`[data-key="${CSS.escape(key)}"]`);
  for (const [key, top] of scrolls) {
    const node = find(key);
    if (node) node.scrollTop = top;
  }
  if (focusKey) {
    const node = find(focusKey);
    if (node) {
      node.focus({ preventScroll: true });
      if (caret && node.setSelectionRange) {
        try {
          node.setSelectionRange(caret[0], caret[1]);
        } catch {
          // Some input types have no caret.
        }
      }
    }
  }
}

function createSurface({ surfaceId, components = [], dataModel = {} }) {
  deleteSurface(surfaceId);
  const body = el('div', { class: 'surface' });
  let host;
  if (surfaceId === APP_SURFACE) {
    host = body;
    appHost.replaceChildren(body);
  } else {
    // Every other surface is a panel that the user can close.
    const close = el('button', { type: 'button', class: 'panel-close', 'aria-label': 'Close panel', title: 'Close panel' }, '✕');
    host = el('aside', { class: 'panel' }, close, body);
    panelsHost.prepend(host);
  }
  const surface = { id: surfaceId, components: new Map(components.map((c) => [c.id, c])), data: dataModel ?? {}, host, body, ui: new Map() };
  host.querySelector('.panel-close')?.addEventListener('click', () => sendAction(surface, 'renderer', 'surface.close', { surfaceId }));
  surfaces.set(surfaceId, surface);
  document.body.classList.toggle('has-panels', panelsHost.childElementCount > 0);
  render(surface);
}

function deleteSurface(surfaceId) {
  const surface = surfaces.get(surfaceId);
  if (!surface) return;
  surface.host.remove();
  surfaces.delete(surfaceId);
  document.body.classList.toggle('has-panels', panelsHost.childElementCount > 0);
}

function handle(message) {
  if (message.createSurface) return createSurface(message.createSurface);
  if (message.deleteSurface) return deleteSurface(message.deleteSurface.surfaceId);
  const update = message.updateComponents ?? message.updateDataModel;
  const surface = update && surfaces.get(update.surfaceId);
  if (!surface) return;
  if (message.updateComponents) {
    for (const component of update.components ?? []) surface.components.set(component.id, component);
  } else {
    surface.data = setPointer(surface.data, update.path ?? '/', update.value);
  }
  render(surface);
}

const stream = new EventSource('/a2ui/stream');
stream.onopen = () => {
  connection.hidden = true;
};
stream.onerror = () => {
  connection.hidden = false;
};
stream.onmessage = (event) => {
  try {
    handle(JSON.parse(event.data));
  } catch (error) {
    console.error('agent-mut: could not apply a message', error);
  }
};
