// The one pipeline that every built-in tab goes through, on the server and in `agent-mut render`: the default
// components, then the stored customization of each tab (read, checked again, applied), then the Customized mark with
// Reset. Showing a tab never calls the model. A customization that is not valid is ignored: the default tab is shown
// with a one-line note, and the store logs the refusal once.

import { validateComponents } from '../../a2ui/catalog.ts';
import { Builder, event } from '../../a2ui/protocol.ts';
import type { Component } from '../../a2ui/protocol.ts';
import { applyChanges } from '../../core/customize.ts';
import type { ViewStore } from '../../core/views.ts';

/** The screens that a customization can name: the tabs of the app, each with the id of its top component. */
export const CUSTOM_TABS: ReadonlyArray<{ id: string; root: string; title: string }> = ['Board', 'Flow', 'Agents', 'Activity', 'Steps', 'Archived', 'Dependencies', 'Insights', 'Screens'].map(
  (title) => ({ id: title.toLowerCase(), root: `${title.toLowerCase()}_tab`, title }),
);

/** The text of the Customized mark: how many changes found no target, when some did not. */
export const customizedText = (skipped: number): string =>
  skipped === 0 ? 'Customized' : `Customized · ${skipped} ${skipped === 1 ? 'change' : 'changes'} could not be applied`;
export const RESET_ASK = 'Reset this screen to the default? Its customization is deleted.';

/** The note row, or the Customized mark with Reset (and its confirmation, when `confirming`), as components to put first in a tab. */
function topRow(tab: { id: string }, text: string, mark: boolean, confirming: boolean): Component[] {
  const ui = new Builder('sys');
  const id = `sys_${tab.id}`;
  if (!mark) return [{ id: `${id}_note`, component: 'Text', text, variant: 'caption', plain: true }];
  const label = (name: string, words: string): string => ui.add('Text', { text: words }, `${id}_${name}_label`);
  ui.row(
    [
      ui.add('Text', { text: confirming ? RESET_ASK : text, variant: 'caption', plain: true, weight: 1 }, `${id}_mark_text`),
      ...(confirming
        ? [
            ui.add('Button', { child: label('confirm', 'Reset'), action: event('screens.reset', { screen: tab.id, confirm: true }), variant: 'primary' }, `${id}_confirm`),
            ui.add('Button', { child: label('keep', 'Keep'), action: event('screens.keep'), variant: 'borderless' }, `${id}_keep`),
          ]
        : [ui.add('Button', { child: label('reset', 'Reset to default'), action: event('screens.reset', { screen: tab.id }), variant: 'borderless' }, `${id}_reset`)]),
    ],
    { align: 'center' },
    `${id}_mark`,
  );
  return ui.components;
}

/**
 * `components` (the default app surface) with the customization of every tab applied. `confirming` is the tab whose
 * Reset waits for a confirmation. Nothing here throws: a customization that fails any check leaves its tab as it was.
 */
export function customizeApp(components: Component[], views: ViewStore, confirming?: string): Component[] {
  let result = components;
  for (const tab of CUSTOM_TABS) {
    const stored = views.customization(tab.id);
    let note = stored.note;
    let skipped = 0;
    let applied = false;
    if (!note && stored.changes.length > 0) {
      const next = applyChanges(result, stored.changes, tab.root);
      const problem = validateComponents(next.components, { requireRoot: true })[0];
      if (problem) note = views.refuseCustomization(tab.id, problem);
      else {
        result = next.components;
        skipped = next.skipped;
        applied = true;
      }
    }
    if (!note && !applied) continue;
    const top = result.find((component) => component.id === tab.root);
    const children = top?.children;
    if (!top || !Array.isArray(children)) continue;
    const row = topRow(tab, note ?? customizedText(skipped), applied, applied && confirming === tab.id);
    const withRow = { ...top, children: [row[row.length - 1]!.id, ...(children as string[])] };
    result = result.map((component) => (component === top ? withRow : component)).concat(row);
  }
  return result;
}
