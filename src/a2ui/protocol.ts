// A2UI v1.0 wire format (https://a2ui.org/specification/v1.0-a2ui/).
// Server -> renderer: createSurface, updateComponents, updateDataModel, deleteSurface.
// Renderer -> server: action, error.

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

export interface Component {
  id: string;
  component: string;
  [prop: string]: Json;
}

export type ServerMessage =
  | { version: '1.0'; createSurface: { surfaceId: string; catalogId: string; components?: Component[]; dataModel?: Json } }
  | { version: '1.0'; updateComponents: { surfaceId: string; components: Component[] } }
  | { version: '1.0'; updateDataModel: { surfaceId: string; path?: string; value: Json } }
  | { version: '1.0'; deleteSurface: { surfaceId: string } };

/**
 * The answer to an action that carried an `id`: whether it was applied, or refused or failed. Sent on the stream and
 * not kept: a renderer that connects later does not get it.
 */
export interface ActionResultMessage {
  version: '1.0';
  actionResult: { id: string; applied: boolean; failure?: string; view?: PanelView };
}

/**
 * The view of an action that was answered before its work ended (a chat message is accepted before its answer). `id` is
 * that of the action, so only the window that sent it applies the view. Sent on the stream and not kept.
 */
export interface ActionViewMessage {
  version: '1.0';
  actionView: { id: string; view: PanelView };
}

/** A panel that the browser draws itself; `answers` is the spec panel while it shows the answer form. */
export type PanelName = 'spec' | 'answers' | 'archive' | 'settings' | 'health' | 'langfuse' | 'run_report' | 'trace_tree' | 'chat';

/**
 * A panel that an applied action opens or closes in the window that sent it, and in no other. `id` is the spec, run or
 * trace; a close acts only on a panel that shows that id. `full`: the plain editor, also for a spec that waits.
 */
export type PanelView = { open: PanelName; id?: string; full?: true } | { close: PanelName; id?: string };

export interface UserAction {
  name: string;
  surfaceId: string;
  sourceComponentId: string;
  timestamp: string;
  context: JsonObject;
}

/** Data binding to a JSON Pointer. A pointer without a leading slash is relative to the template item. */
export const bind = (pointer: string): JsonObject => ({ '@path': pointer });

/** An action that is sent to the agent when the component is activated. */
export const event = (name: string, context: JsonObject = {}): JsonObject => ({ event: { name, context } });

/** Children generated from a list in the data model. */
export const each = (pointer: string, componentId: string): JsonObject => ({ path: pointer, componentId });

/** Collects a flat component list, giving every component a valid id. */
export class Builder {
  readonly components: Component[] = [];
  private counter = 0;
  private readonly prefix: string;

  constructor(prefix = 'c') {
    this.prefix = prefix;
  }

  /** Passes over `count` counter ids, so that those after a component that got a fixed id stay as they were. */
  skip(count: number): void {
    this.counter += count;
  }

  add(component: string, props: JsonObject = {}, id?: string): string {
    const componentId = id ?? `${this.prefix}_${component.toLowerCase()}_${++this.counter}`;
    this.components.push({ ...props, id: componentId, component });
    return componentId;
  }

  /** A Text; a fixed `id` makes it targetable by a customization, without it the id is a counter and moves with the screen. */
  text(text: Json, variant?: string, id?: string): string {
    return this.add('Text', variant ? { text, variant } : { text }, id);
  }

  /** A Button with a Text child; a fixed `id` makes the button targetable (its label gets `<id>_label`). */
  button(label: string, action: JsonObject, variant?: string, id?: string): string {
    const child = this.text(label, undefined, id ? `${id}_label` : undefined);
    return this.add('Button', variant ? { child, action, variant } : { child, action }, id);
  }

  row(children: Json, props: JsonObject = {}, id?: string): string {
    return this.add('Row', { children, ...props }, id);
  }

  column(children: Json, props: JsonObject = {}, id?: string): string {
    return this.add('Column', { children, ...props }, id);
  }
}

// JSON Pointer (RFC 6901) helpers, shared by the surface state on the server.

export function pointerSegments(pointer: string): string[] {
  if (pointer === '' || pointer === '/') return [];
  if (!pointer.startsWith('/')) throw new Error(`Not an absolute JSON Pointer: ${pointer}`);
  return pointer
    .slice(1)
    .split('/')
    .map((segment) => segment.replace(/~1/g, '/').replace(/~0/g, '~'));
}

/** The value at `pointer`, or undefined when there is none. */
export function getPointer(model: Json, pointer: string): Json | undefined {
  let node: Json | undefined = model;
  for (const segment of pointerSegments(pointer)) {
    if (node === null || typeof node !== 'object') return undefined;
    node = Array.isArray(node) ? node[Number(segment)] : Object.hasOwn(node, segment) ? node[segment] : undefined;
  }
  return node;
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Returns the model with `value` written at `pointer`; a null value deletes the key. */
export function setPointer(model: Json, pointer: string, value: Json): Json {
  const segments = pointerSegments(pointer);
  if (segments.length === 0) return value;
  if (segments.some((segment) => FORBIDDEN_KEYS.has(segment))) throw new Error(`Forbidden JSON Pointer: ${pointer}`);
  const root: Json = model !== null && typeof model === 'object' ? model : {};
  let node = root as Record<string, Json> | Json[];
  for (const segment of segments.slice(0, -1)) {
    const container = node as Record<string, Json>;
    const next = container[segment];
    if (next === null || typeof next !== 'object') container[segment] = {};
    node = container[segment] as Record<string, Json>;
  }
  const last = segments[segments.length - 1]!;
  if (value === null) {
    if (Array.isArray(node)) node.splice(Number(last), 1);
    else delete node[last];
  } else {
    (node as Record<string, Json>)[last] = value;
  }
  return root;
}
