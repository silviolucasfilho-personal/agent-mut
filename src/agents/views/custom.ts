// The tabs of the app, and the binding of a list to its viewed data, which the evaluation of an answer reads
// (`../customize-eval.ts`).

import type { Component } from '../../a2ui/protocol.ts';
import { bind } from '../../a2ui/protocol.ts';
import { screenOf } from '../../core/customize.ts';
import type { Change } from '../../core/customize.ts';
import { activeViews, dataTarget } from '../../core/dataview.ts';

/** A tab of the app, with the id of its top component. */
export interface Tab {
  id: string;
  root: string;
  title: string;
}

/** The tabs of the app, each with the id of its top component. */
export const CUSTOM_TABS: ReadonlyArray<Tab> = ['Board', 'Flow', 'Agents', 'Activity', 'Steps', 'Archived', 'Dependencies', 'Insights', 'Screens', 'Files'].map(
  (title) => ({ id: title.toLowerCase(), root: `${title.toLowerCase()}_tab`, title }),
);

/**
 * `components` with every list that a `data` change aims at bound to the viewed data (for example `/graph/view/nodes`)
 * instead of the full data, which stays where it is for the other components. A target that is not there is left alone.
 */
export function bindViews(components: Component[], changes: Change[], root: string): Component[] {
  const rebound = new Map<string, Record<string, string>>();
  const inside = new Set(screenOf(components, root).map((component) => component.id));
  for (const change of activeViews(changes)) {
    const target = dataTarget(change.target);
    if (target && change.prop === target.prop && inside.has(change.target)) rebound.set(change.target, target.rebind);
  }
  if (rebound.size === 0) return components;
  return components.map((component) => {
    const paths = rebound.get(component.id);
    return paths ? { ...component, ...Object.fromEntries(Object.entries(paths).map(([prop, path]) => [prop, bind(path)])) } : component;
  });
}
