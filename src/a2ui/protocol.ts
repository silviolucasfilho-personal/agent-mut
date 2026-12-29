// A2UI v1.0 wire format (https://a2ui.org/specification/v1.0-a2ui/).
// Server -> renderer: createSurface, updateComponents, updateDataModel, deleteSurface.

import type { Json, JsonObject } from '../core/json.ts';

export type { Json, JsonObject };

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

  /** A Text; a fixed `id` names it, without it the id is a counter and moves with the screen. */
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
