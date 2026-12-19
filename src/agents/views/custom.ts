// The one pipeline that every built-in tab goes through, on the server and in `agent-mut render`: the default
// components, then the stored customization of each tab (read, checked again, applied), then the Customized mark with
// Reset. Showing a tab never calls the model. A customization that is not valid is ignored: the default tab is shown
// with a one-line note, and the store logs the refusal once.

import { validateComponents } from '../../a2ui/catalog.ts';
import { Builder, bind, event } from '../../a2ui/protocol.ts';
import type { Component } from '../../a2ui/protocol.ts';
import { applyChanges } from '../../core/customize.ts';
import type { Change } from '../../core/customize.ts';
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

/** A Customize request in progress on one tab: the field is open (`ask`), or the changes are previewed, not stored. */
export interface CustomizeSession {
  screen: string;
  stage: 'ask' | 'preview';
  /** The changes of the preview, to apply on top of the stored ones; empty while asking. */
  changes: Change[];
  /** How many of those changes found no target. */
  skipped: number;
}

export const REQUEST_LABEL = 'What should change on this screen?';
export const PREVIEW_BANNER = 'Preview, not saved';
/** The text of the preview banner: how many of the new changes found no target, when some did not. */
export const previewText = (skipped: number): string => (skipped === 0 ? PREVIEW_BANNER : `${PREVIEW_BANNER} · ${skipped} ${skipped === 1 ? 'change' : 'changes'} could not be applied`);

/** The Customize control of a tab: the button, the request field, or the preview banner with Save, Try again and Discard. */
function customizeRow(tab: { id: string }, session: CustomizeSession | undefined): Component[] {
  const ui = new Builder('sys');
  const id = `sys_${tab.id}_customize`;
  const label = (name: string, words: string): string => ui.add('Text', { text: words }, `${id}_${name}_label`);
  const button = (name: string, words: string, action: ReturnType<typeof event>, variant: string): string =>
    ui.add('Button', { child: label(name, words), action, variant }, `${id}_${name}`);
  const mine = session?.screen === tab.id ? session : undefined;
  if (!mine) {
    ui.row([button('open', 'Customize', event('screens.customize', { screen: tab.id }), 'borderless')], { align: 'center' }, id);
  } else if (mine.stage === 'ask') {
    ui.row(
      [
        ui.add('TextField', { label: REQUEST_LABEL, placeholder: 'For example: hide the iteration row', value: bind('/customize/request') }, `${id}_request`),
        button('send', 'Send', event('screens.preview', { screen: tab.id, request: bind('/customize/request') }), 'primary'),
        button('cancel', 'Cancel', event('screens.discard'), 'borderless'),
      ],
      { align: 'center' },
      id,
    );
  } else {
    ui.row(
      [
        ui.add('Text', { text: previewText(mine.skipped), variant: 'caption', plain: true, weight: 1 }, `${id}_banner`),
        button('save', 'Save', event('screens.apply', { screen: tab.id }), 'primary'),
        button('retry', 'Try again', event('screens.retry'), 'borderless'),
        button('discard', 'Discard', event('screens.discard'), 'borderless'),
      ],
      { align: 'center' },
      id,
    );
  }
  return ui.components;
}

/**
 * `components` (the default app surface) with the customization of every tab applied, and the Customize control in
 * each. `confirming` is the tab whose Reset waits for a confirmation; `session` the tab that is being customized, whose
 * previewed changes are applied on top of the stored ones. Nothing here throws: a customization that fails any check
 * leaves its tab as it was.
 */
export function customizeApp(components: Component[], views: ViewStore, confirming?: string, session?: CustomizeSession): Component[] {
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
    // The previewed changes were checked when they were made; if they no longer fit, the tab stays as it is.
    if (!note && session?.screen === tab.id && session.stage === 'preview') {
      const next = applyChanges(result, session.changes, tab.root);
      if (!validateComponents(next.components, { requireRoot: true })[0]) result = next.components;
    }
    const top = result.find((component) => component.id === tab.root);
    const children = top?.children;
    if (!top || !Array.isArray(children)) continue;
    const rows: Component[] = [];
    const ids: string[] = [];
    if (note || applied) {
      const mark = topRow(tab, note ?? customizedText(skipped), applied, applied && confirming === tab.id);
      rows.push(...mark);
      ids.push(mark[mark.length - 1]!.id);
    }
    const control = customizeRow(tab, session);
    rows.push(...control);
    ids.push(control[control.length - 1]!.id);
    const withRows = { ...top, children: [...ids, ...children.map(String)] };
    result = result.map((component) => (component === top ? withRows : component)).concat(rows);
  }
  return result;
}
