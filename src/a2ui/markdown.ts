// A second renderer for the same A2UI messages: it turns a surface into Markdown, so
// that the interface the agents generate can be shown where there is no browser (a
// terminal, or a coding agent's conversation). It only reads; actions are sent with
// `agent-mut act`.

import { FRAME_LABEL, utf8Bytes } from '../../web/html-frame.js';
import { documentMarkdown } from '../../web/markdown-view.js';
import { getPointer } from './protocol.ts';
import type { Component, Json, JsonObject, ServerMessage } from './protocol.ts';

export interface SurfaceView {
  surfaceId: string;
  components: Component[];
  dataModel: Json;
}

export interface MarkdownOptions {
  /** Only this tab of a Tabs component (title, case ignored). */
  tab?: string;
  /** Show the action behind every button, card and column. */
  actions?: boolean;
}

/** The surfaces that a list of A2UI messages leaves on screen. */
export function surfacesOf(messages: ServerMessage[]): SurfaceView[] {
  const surfaces = new Map<string, SurfaceView>();
  for (const message of messages) {
    if ('createSurface' in message) {
      const { surfaceId, components = [], dataModel = {} } = message.createSurface;
      surfaces.set(surfaceId, { surfaceId, components, dataModel });
    } else if ('deleteSurface' in message) {
      surfaces.delete(message.deleteSurface.surfaceId);
    }
  }
  return [...surfaces.values()];
}

const isObject = (value: unknown): value is JsonObject => value !== null && typeof value === 'object' && !Array.isArray(value);
const absolute = (pointer: string, scope: string): string => (pointer.startsWith('/') ? pointer : `${scope}/${pointer}`);
const oneLine = (text: string): string => text.replace(/\s*\n\s*/g, ' ').trim();
/** Text that must stay plain (it comes from a model): every character with a meaning in Markdown is escaped. */
const plainMarkdown = (text: string): string => text.replace(/[\\`*_{}[\]<>#|~]/g, '\\$&');
const HEADINGS: Record<string, number> = { h1: 1, h2: 2, h3: 3, h4: 4, h5: 5 };
const CONTAINERS = new Set(['Row', 'Column', 'List', 'Card', 'KanbanCard']);
const MAX_DEPTH = 40;

/**
 * Replaces every {"@path": "/pointer"} in an action context with the value at that
 * pointer, the way the browser renderer does when a button is pressed.
 */
export function resolveRefs(value: Json, dataModel: Json, scope = ''): Json {
  if (Array.isArray(value)) return value.map((item) => resolveRefs(item, dataModel, scope));
  if (!isObject(value)) return value;
  if (typeof value['@path'] === 'string') return getPointer(dataModel, absolute(value['@path'], scope)) ?? null;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolveRefs(item, dataModel, scope)]));
}

class Renderer {
  private readonly byId: Map<string, Component>;
  private readonly data: Json;
  private readonly options: MarkdownOptions;
  /** Whether the tab that was asked for exists in this surface. */
  tabFound = false;

  constructor(surface: SurfaceView, options: MarkdownOptions) {
    this.byId = new Map(surface.components.map((component) => [component.id, component]));
    this.data = surface.dataModel;
    this.options = options;
  }

  private value(value: Json | undefined, scope: string): Json {
    return value === undefined ? null : resolveRefs(value, this.data, scope);
  }

  private text(value: Json | undefined, scope: string): string {
    const resolved = this.value(value, scope);
    return resolved === null || typeof resolved === 'object' ? '' : String(resolved);
  }

  /** The children of a container: the ids, each with the data scope it is rendered in. */
  private children(component: Component, scope: string): Array<[string, string]> {
    const list = component.children;
    if (Array.isArray(list)) return list.filter((id): id is string => typeof id === 'string').map((id) => [id, scope]);
    if (isObject(list) && typeof list.path === 'string' && typeof list.componentId === 'string') {
      const base = absolute(list.path, scope);
      const items = getPointer(this.data, base);
      const id = list.componentId;
      if (!Array.isArray(items)) return [];
      // `order`: the positions of the items to show, in order, as the browser renderer reads it.
      const order = typeof list.order === 'string' ? getPointer(this.data, absolute(list.order, scope)) : undefined;
      const indexes = Array.isArray(order) ? order.filter((index): index is number => typeof index === 'number' && items[index] !== undefined) : [...items.keys()];
      return indexes.map((index): [string, string] => [id, `${base}/${index}`]);
    }
    return typeof component.child === 'string' ? [[component.child, scope]] : [];
  }

  /** Whether `disabledFor` switches the control off. */
  private locked(component: Component, scope: string): boolean {
    const lock = isObject(component.disabledFor) ? component.disabledFor : undefined;
    const held = lock ? [this.value(lock.value, scope)].flat() : [];
    return Array.isArray(lock?.values) && lock.values.some((value) => held.includes(value));
  }

  /** Whether a component needs lines of its own. */
  private blocky(id: string, depth = 0): boolean {
    const component = this.byId.get(id);
    if (!component || depth > MAX_DEPTH) return false;
    if (['List', 'Tabs', 'KanbanColumn', 'Divider', 'Tree'].includes(component.component)) return true;
    if (component.component === 'TextField') return component.variant === 'longText';
    if (component.component === 'KanbanCard' || !CONTAINERS.has(component.component)) return false;
    const list = component.children;
    const ids = Array.isArray(list) ? list : isObject(list) ? [list.componentId] : [component.child];
    return ids.some((child) => typeof child === 'string' && this.blocky(child, depth + 1));
  }

  /** The action of a component, written so that it can be passed to `agent-mut act`. */
  private action(action: Json | undefined, scope: string, extra: JsonObject = {}): string {
    if (!this.options.actions || !isObject(action) || !isObject(action.event) || typeof action.event.name !== 'string') return '';
    const context: JsonObject = {};
    for (const [key, item] of Object.entries(isObject(action.event.context) ? action.event.context : {})) {
      const resolved = resolveRefs(item, this.data, scope);
      // A whole list or object is named by its pointer; `agent-mut act` fills it in.
      const pointer = isObject(item) && typeof item['@path'] === 'string' ? absolute(item['@path'], scope) : undefined;
      context[key] = pointer && resolved !== null && typeof resolved === 'object' ? { '@path': pointer } : resolved;
    }
    return ` → \`${action.event.name} ${JSON.stringify({ ...context, ...extra })}\``;
  }

  /**
   * A Tree as an indented list: `▾` before an open node, `▸` before a closed one, nothing before a leaf, and the
   * selected node in bold with `(selected)`. The children of a closed node are left out. Labels are plain text.
   */
  private tree(component: Component, scope: string): string {
    const expanded = this.value(component.expanded, scope);
    const open = new Set(Array.isArray(expanded) ? expanded.map(String) : []);
    const selected = this.text(component.selected, scope);
    const lines: string[] = [];
    const walk = (nodes: Json, depth: number): void => {
      if (!Array.isArray(nodes) || depth > MAX_DEPTH) return;
      for (const node of nodes.filter(isObject)) {
        const id = typeof node.id === 'string' || typeof node.id === 'number' ? String(node.id) : '';
        const children = Array.isArray(node.children) ? node.children : [];
        const arrow = children.length === 0 ? '' : open.has(id) ? '▾ ' : '▸ ';
        const label = plainMarkdown(oneLine(typeof node.label === 'string' ? node.label : id));
        lines.push(`${'  '.repeat(depth)}- ${arrow}${id === selected ? `**${label}** (selected)` : label}`);
        if (arrow === '▾ ') walk(children, depth + 1);
      }
    };
    walk(this.value(component.nodes, scope), 0);
    return lines.length > 0 ? lines.join('\n') : '_Nothing here._';
  }

  inline(id: string, scope: string, depth = 0): string {
    const component = this.byId.get(id);
    if (!component || depth > MAX_DEPTH) return '';
    const hidden = this.text(component.hiddenText, scope);
    // A KanbanColumn keeps its header: `block` puts the text in place of its cards.
    if (hidden && component.component !== 'KanbanColumn' && this.children(component, scope).length === 0) return `_${oneLine(hidden)}_`;
    switch (component.component) {
      case 'Text': {
        const plain = component.plain === true;
        const text = plain ? plainMarkdown(oneLine(this.text(component.text, scope))) : oneLine(this.text(component.text, scope)).replace(/^#+\s*/, '');
        if (!text) return '';
        if (typeof component.variant === 'string' && HEADINGS[component.variant]) return `**${text}**`;
        return component.variant === 'caption' ? `_${text}_` : text;
      }
      case 'Badge': {
        const text = oneLine(this.text(component.text, scope));
        return text ? `\`${text}\`` : '';
      }
      case 'Image':
        return `![${oneLine(this.text(component.description, scope))}](${this.text(component.url, scope)})`;
      case 'Button': {
        const label = typeof component.child === 'string' ? this.inline(component.child, scope, depth + 1) : '';
        return this.locked(component, scope) ? `[${label} (disabled)]` : `[${label}${this.action(component.action, scope)}]`;
      }
      case 'TextField': {
        const value = this.text(component.value, scope);
        const empty = oneLine(this.text(component.placeholder, scope)) || 'empty';
        const shown = !value ? `_${empty}_` : component.variant === 'obscured' ? '•••' : oneLine(value);
        return `**${oneLine(this.text(component.label, scope))}:** ${shown}${this.locked(component, scope) ? ' (disabled)' : ''}`;
      }
      case 'CheckBox':
        return `${this.value(component.value, scope) === true ? '[x]' : '[ ]'} ${oneLine(this.text(component.label, scope))}`;
      case 'ChoicePicker': {
        const current = this.value(component.value, scope);
        const selected = Array.isArray(current) ? current : [current];
        const marks = component.variant === 'multipleSelection' ? ['☑', '☐'] : ['◉', '○'];
        const options = (Array.isArray(component.options) ? component.options : []).filter(isObject).map((option) => {
          const label = plainMarkdown(oneLine(this.text(option.label, scope)) || this.text(option.value, scope));
          return `${selected.includes(this.value(option.value, scope)) ? marks[0] : marks[1]} ${label}`;
        });
        const label = oneLine(this.text(component.label, scope));
        return `${label ? `**${label}:** ` : ''}${options.join(' ')}${this.action(component.action, scope)}`;
      }
      case 'KanbanCard': {
        const body = typeof component.child === 'string' ? this.inline(component.child, scope, depth + 1) : '';
        const ref = this.text(component.dragData, scope);
        return `${body}${ref ? ` (\`${ref}\`)` : ''}${this.action(component.action, scope)}`;
      }
      case 'Divider':
        return '';
      default:
        if (CONTAINERS.has(component.component)) {
          return this.children(component, scope)
            .map(([child, childScope]) => this.inline(child, childScope, depth + 1))
            .filter(Boolean)
            .join(' · ');
        }
        return oneLine(this.block(id, scope, depth + 1).join(' '));
    }
  }

  /** Paragraphs of Markdown for a component. */
  block(id: string, scope: string, depth = 0): string[] {
    const component = this.byId.get(id);
    if (!component || depth > MAX_DEPTH) return [];
    const nested = (child: string, childScope: string): string[] => this.block(child, childScope, depth + 1);
    // Set by agent-mut on a list with a view: not empty while the view hides every row.
    const hidden = this.text(component.hiddenText, scope);
    if (hidden && component.component !== 'KanbanColumn' && this.children(component, scope).length === 0) return [`_${oneLine(hidden)}_`];
    switch (component.component) {
      case 'Text': {
        const raw = this.text(component.text, scope).trim();
        const text = component.plain === true ? plainMarkdown(raw) : raw;
        if (!text) return [];
        const level = typeof component.variant === 'string' ? HEADINGS[component.variant] : undefined;
        if (level) return [`${'#'.repeat(level)} ${oneLine(text)}`];
        return [component.variant === 'caption' ? `_${oneLine(text)}_` : text];
      }
      case 'Column':
      case 'Card':
        return this.children(component, scope).flatMap(([child, childScope]) => nested(child, childScope));
      case 'Row': {
        const children = this.children(component, scope);
        if (children.some(([child]) => this.blocky(child))) return children.flatMap(([child, childScope]) => nested(child, childScope));
        const line = this.inline(id, scope, depth);
        return line ? [line] : [];
      }
      case 'List': {
        const children = this.children(component, scope);
        if (children.length === 0) return [`_${oneLine(this.text(component.emptyText, scope)) || 'Nothing here.'}_`];
        if (children.some(([child]) => this.blocky(child))) return children.flatMap(([child, childScope]) => nested(child, childScope));
        return [children.map(([child, childScope]) => `- ${this.inline(child, childScope, depth + 1)}`).join('\n')];
      }
      case 'Tabs': {
        const tabs = (Array.isArray(component.tabs) ? component.tabs : []).filter(isObject);
        const wanted = this.options.tab?.trim().toLowerCase();
        const title = (tab: JsonObject): string => oneLine(this.text(tab.title, scope));
        const match = wanted ? tabs.filter((tab) => title(tab).toLowerCase() === wanted) : [];
        if (match.length > 0) this.tabFound = true;
        return (match.length > 0 ? match : tabs).flatMap((tab) => [
          `## ${title(tab)}`,
          ...(typeof tab.child === 'string' ? nested(tab.child, scope) : []),
        ]);
      }
      case 'KanbanColumn': {
        const count = this.text(component.count, scope);
        const drop = this.action(component.dropAction, scope, { card: '<card id>' });
        const cards = this.children(component, scope).map(([child, childScope]) => `- ${this.inline(child, childScope, depth + 1)}`);
        return [
          `### ${oneLine(this.text(component.title, scope))}${count ? ` (${count})` : ''}${drop ? ` — move a card here${drop}` : ''}`,
          cards.length > 0 ? cards.join('\n') : `_${oneLine(hidden) || 'empty'}_`,
        ];
      }
      case 'MarkdownDocument': {
        const markdown = documentMarkdown(this.text(component.source, scope));
        return markdown ? [markdown] : [];
      }
      // Its title and size only, never the HTML.
      case 'HtmlFrame': {
        const title = plainMarkdown(oneLine(this.text(component.title, scope)));
        const bytes = utf8Bytes(typeof component.source === 'string' ? component.source : '');
        const size = bytes < 1024 ? `${bytes} bytes` : `${(bytes / 1024).toFixed(1)} KB`;
        return [`_${FRAME_LABEL}_${title ? ` "${title}"` : ''} (${size} of HTML)`];
      }
      case 'Divider':
        return ['---'];
      case 'Tree': {
        const select = this.action(component.action, scope, { id: '<node id>' });
        return [this.tree(component, scope), ...(select ? [`Select a node${select}`] : [])];
      }
      case 'TextField': {
        if (component.variant !== 'longText') return [this.inline(id, scope, depth)];
        const value = this.text(component.value, scope).trim();
        const label = `**${oneLine(this.text(component.label, scope))}:**`;
        if (!value) return [`${label} _${oneLine(this.text(component.placeholder, scope)) || 'empty'}_`];
        // Quoted, so that headings inside the value are not taken for the interface's own.
        return [label, value.split('\n').map((line) => (line ? `> ${line}` : '>')).join('\n')];
      }
      default: {
        const line = this.inline(id, scope, depth);
        return line ? [line] : [];
      }
    }
  }
}

/** Renders one surface as Markdown. `tabFound` tells whether options.tab matched a tab. */
export function renderMarkdown(surface: SurfaceView, options: MarkdownOptions = {}): { markdown: string; tabFound: boolean } {
  const renderer = new Renderer(surface, options);
  const markdown = renderer.block('root', '').join('\n\n');
  return { markdown, tabFound: renderer.tabFound };
}
