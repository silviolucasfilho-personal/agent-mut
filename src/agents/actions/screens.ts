// The built-in agent of the saved screens: it saves a generated screen of the Ask box or the chat under a name, and
// opens, renames and deletes the saved ones (the Screens tab). It never calls the model: a saved screen is shown as it
// was saved, with the live data model of a generated screen.

import { assistantRequest } from '../assistant-setting.ts';
import { textOf, tracedGeneration } from '../runtime.ts';
import type { Agent } from '../runtime.ts';
import { SCREEN_ACTIONS } from './screen.ts';
import { SET_PROPS, SYSTEM_PREFIX, USER_PREFIX, parseAnswer, screenOf } from '../../core/customize.ts';
import { FIELDS, MAX_LIMIT, OPERATORS, describedTargets } from '../../core/dataview.ts';

const CHANGES_SCHEMA = {
  type: 'object',
  properties: {
    changes: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          op: { type: 'string', enum: ['hide', 'move', 'set', 'add', 'data'] },
          target: { type: 'string', description: 'hide, move, set, data: the id of the component.' },
          prop: { type: 'string', description: 'data: the bound property of the component, for example nodes.' },
          view: { type: 'object', description: 'data: {filter, sort, limit, withNeighbors}, as described in the instructions.' },
          parent: { type: 'string', description: 'move, add: the id of the component whose children list receives it.' },
          index: { type: 'integer', description: 'move, add: the position in the children list, from 0.' },
          props: { type: 'object', description: 'set: the properties to change.' },
          components: { type: 'array', items: { type: 'object' }, description: 'add: the new components; the first is the one placed in the parent.' },
        },
        required: ['op'],
      },
    },
    reason: { type: 'string', description: 'When changes is empty: one short sentence on why the request cannot be done, for example "this screen cannot filter its data".' },
  },
  required: ['changes'],
};

/** The `data` change and the fields it may use, for the components that can show a view now. */
function dataViewSystem(): string {
  const targets = describedTargets().map(([id, target]) => {
    const fields = FIELDS[target.kind].map((field) => `${field.name} (${field.type}: ${field.meaning})`).join('; ');
    return `  Component "${id}", prop "${target.prop}"${target.tree ? ' (a tree: a kept item keeps its parents)' : ''}, fields: ${fields}.`;
  });
  return [
    '- {"op":"data","target","prop","view"} changes which items a list shows, never the data itself. Only these components can: ',
    ...targets,
    `  view is {"filter","sort","limit","withNeighbors"}, each optional. filter is a condition {"field","op","value"} or {"all":[…]}, {"any":[…]}, {"not":condition}; op is one of ${OPERATORS.join(', ')} (exists and empty take no value; in takes a list). sort is [{"field","direction":"asc"|"desc"}]. limit is a whole number up to ${MAX_LIMIT}, applied after filter and sort. withNeighbors (graph) also keeps the specs one step from a kept spec, so that arrows stay complete. Use only the fields listed; one data change for each target and prop.`,
  ].join('\n');
}

function customizeSystem(): string {
  return [
    'You change one screen of agent-mut, a local workspace for spec-driven development. You are given the components of the screen as JSON, each with its id, and a request in words. Answer with the list of changes that does what was asked, and nothing else.',
    'The changes, applied in order:',
    '- {"op":"hide","target"} removes a component from its parent\'s children.',
    '- {"op":"move","target","parent","index"} moves a component into the children list of another component.',
    `- {"op":"set","target","props"} changes properties of a component. Only these: ${[...SET_PROPS].join(', ')}. Values are plain text, numbers or true/false.`,
    `- {"op":"add","parent","index","components"} adds new components; every new component id starts with "${USER_PREFIX}". A new Button may send only these actions: ${SCREEN_ACTIONS.join(', ')}.`,
    dataViewSystem(),
    `Never change an action or a binding of an existing component. Never touch components whose id starts with "${SYSTEM_PREFIX}". Use only ids that are in the given components. A customization can only hide, move, set or add components${describedTargets().length > 0 ? ' and change which items the listed components show' : ''}; it cannot compute data, or filter or change what a component shows in any other way. If the request cannot be done with these changes, answer with an empty "changes" list and a short "reason" saying why (for example "this screen cannot filter its data").`,
  ].join('\n');
}

export const screensAgent: Agent = {
  name: 'screens',
  description: 'Saves generated screens under a name, opens, renames and deletes the saved ones, and customizes the built-in tabs, without the model except for one Customize request.',
  actions: {
    // The Customize control of a tab: opens the request field.
    customize: (input, { dashboard }) => {
      dashboard.openCustomize(textOf(input, 'screen', 40));
    },
    // One model call turns the request into changes; they are shown as a preview and nothing is stored.
    preview: async (input, context) => {
      const { dashboard, llm } = context;
      const screen = textOf(input, 'screen', 40);
      const request = textOf(input, 'request', 4000);
      if (!request) throw new Error('Say what should change on this screen.');
      const components = screenOf(dashboard.customizedScreen(screen), dashboard.customScreenRoot(screen)).filter((component) => !component.id.startsWith(SYSTEM_PREFIX));
      const answer = await tracedGeneration(
        context,
        'screens',
        assistantRequest(context, {
          system: customizeSystem(),
          prompt: `<screen id="${screen}">\n${JSON.stringify(components)}\n</screen>\n\n<request>\n${request}\n</request>`,
          schema: CHANGES_SCHEMA,
        }),
        (call) => llm.json(call),
      );
      // The model call is kept in the step ledger, whatever it answered.
      if (context.store.origin) context.store.log('screens', `asked the model to change the ${screen} screen`);
      const { changes, reason } = parseAnswer(answer);
      // An empty answer is not a preview: nothing changes on the screen, the field stays open with the request.
      if (Array.isArray(changes) && changes.length === 0) {
        dashboard.status(`⚠ This request cannot be done by changing the layout of this screen${reason ? `: ${reason}` : '.'} Nothing was changed.`);
        return;
      }
      const shown = dashboard.showCustomizePreview(screen, changes);
      if ('problem' in shown) {
        dashboard.status(`⚠ The change was not previewed: ${shown.problem}. Nothing was saved.`);
        return;
      }
      dashboard.status('Preview, not saved. Save, Try again or Discard.');
    },
    // With `changes` the list is written directly, without the model: it goes through the same preview checks as a
    // model-written one (which refuse an empty list), and a list in which no change finds its target is refused too.
    apply: (input, { store, dashboard }) => {
      const screen = textOf(input, 'screen', 40);
      if (input.changes !== undefined) {
        const shown = dashboard.showCustomizePreview(screen, input.changes);
        if ('problem' in shown) throw new Error(`The change was refused: ${shown.problem}. Nothing was saved.`);
        if (Array.isArray(input.changes) && shown.skipped >= input.changes.length) {
          dashboard.discardCustomize();
          throw new Error('The change was refused: no change finds its target on this screen, so it does nothing. Nothing was saved.');
        }
      }
      const title = dashboard.saveCustomize(screen);
      store.log('screens', `customized the ${title} screen`);
      dashboard.status(`The ${title} screen is customized.`);
    },
    retry: (_input, { dashboard }) => dashboard.retryCustomize(),
    discard: (_input, { dashboard }) => {
      dashboard.discardCustomize();
      dashboard.status('Nothing was changed.');
    },
    // The Save screen button under a generated screen; `surfaceId` names the screen. The name is checked by the store.
    save: (input, { store, dashboard }) => {
      const saved = dashboard.saveScreen(textOf(input, 'surfaceId', 80), input.name);
      store.log('screens', `saved the screen "${saved.name}"`);
      dashboard.status(`Saved the screen "${saved.name}". It is in the Screens tab.`);
    },
    open: (input, { dashboard }) => {
      const opened = dashboard.openSavedScreen(textOf(input, 'id', 80));
      dashboard.status(`Opened the screen "${opened.name}".`);
    },
    rename: (input, { store, dashboard }) => {
      const id = textOf(input, 'id', 80);
      const before = dashboard.views.get(id)?.name;
      const renamed = dashboard.renameSavedScreen(id, input.name);
      store.log('screens', `renamed the screen "${before}" to "${renamed.name}"`);
      dashboard.status(`Renamed the screen to "${renamed.name}".`);
    },
    // Without `confirm: true` it only asks, in the Screens tab; with it, the file is deleted and open copies close.
    delete: (input, { store, dashboard }) => {
      const id = textOf(input, 'id', 80);
      if (input.confirm !== true) {
        const asked = dashboard.askDeleteScreen(id);
        dashboard.status(`Delete the screen "${asked.name}"? Confirm in the Screens tab.`);
        return;
      }
      const deleted = dashboard.deleteSavedScreen(id);
      store.log('screens', `deleted the screen "${deleted.name}"`);
      dashboard.status(`Deleted the screen "${deleted.name}".`);
    },
    // The Reset to default of a customized built-in tab (`screen` is the tab's id). Without `confirm: true` it only asks.
    reset: (input, { store, dashboard }) => {
      const screen = textOf(input, 'screen', 40);
      if (input.confirm !== true) {
        const title = dashboard.askResetCustomization(screen);
        dashboard.status(`Reset the ${title} screen to the default? Confirm on the screen.`);
        return;
      }
      const title = dashboard.resetCustomization(screen);
      store.log('screens', `reset the customization of the ${title} screen`);
      dashboard.status(`The ${title} screen is back to the default.`);
    },
    // The Show all and Back to the view buttons above a viewed list: for now only, nothing is stored.
    showAll: (input, { dashboard }) => dashboard.showAllOf(textOf(input, 'target', 80), true),
    showView: (input, { dashboard }) => dashboard.showAllOf(textOf(input, 'target', 80), false),
    keep: (_input, { dashboard }) => {
      dashboard.keepScreen();
      dashboard.status('Nothing was deleted.');
    },
  },
};
