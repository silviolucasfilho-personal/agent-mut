// The built-in agent of the saved screens: it saves a generated screen of the Ask box or the chat under a name, and
// opens, renames and deletes the saved ones (the Screens tab). It never calls the model: a saved screen is shown as it
// was saved, with the live data model of a generated screen.

import { assistantRequest } from '../assistant-setting.ts';
import { handToChat } from '../chat.ts';
import { errorMessage, textOf, tracedGeneration } from '../runtime.ts';
import type { Agent, Context } from '../runtime.ts';
import { SCREEN_ACTIONS } from './screen.ts';
import { AREAS, CHAT_OPERATIONS, areaWords } from '../../core/chatOperations.ts';
import { KINDS, SET_PROPS, SYSTEM_PREFIX, USER_PREFIX, describeChange, parseAnswer, screenOf } from '../../core/customize.ts';
import type { Change } from '../../core/customize.ts';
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
    kind: { type: 'string', enum: [...KINDS], description: 'What the request asks for.' },
    workspace: {
      type: 'object',
      description: 'Only for kind "workspace" or "both": the part that changes the workspace.',
      properties: {
        areas: { type: 'array', items: { type: 'string', enum: [...AREAS] } },
        request: { type: 'string', description: 'That part of the request only, in the words of the user.' },
      },
      required: ['areas', 'request'],
    },
    impossible: {
      type: 'array',
      description: 'The parts of the request that are neither.',
      items: { type: 'object', properties: { part: { type: 'string' }, reason: { type: 'string' } }, required: ['part', 'reason'] },
    },
  },
  required: ['kind', 'changes'],
};

/** How the model tells a change of the screen from a change of the workspace; the list is the chat's own. */
function workspaceSystem(): string {
  return [
    'A request may also ask to change the workspace itself instead of this screen. You never make such a change and never write an operation for it: you only say that it is one, and the chat proposes it to the user. The changes of the workspace that the chat may propose, each with its area:',
    ...Object.entries(CHAT_OPERATIONS).flatMap(([op, changes]) => changes.map(({ area, what }) => `- ${area} (${op}): ${what}.`)),
    'Agents and critics on columns are the area "flow". Nothing else can be proposed, for example the flow rules or the budgets.',
    'Set "kind": "layout" (only changes of this screen), "workspace" (only changes of the workspace from the list above), "both", or "neither". For "workspace" and "both" give "workspace" with its "areas" and, in "request", that part only. For "workspace" leave "changes" empty. Name each part that is neither in "impossible", with a short reason. For "neither" give "reason".',
  ].join('\n');
}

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
    workspaceSystem(),
  ].join('\n');
}

/**
 * Where a Customize request comes from: the field of the screen, the command line (which waits for the chat and keeps
 * nothing in the row) or a chat message (which answers a workspace part itself, so nothing is handed over).
 */
export type CustomizeFrom = 'field' | 'command' | 'chat';

/** What is left for the chat to answer, when the request came from it. */
export interface CustomizeResult {
  workspace?: string;
  notes?: string[];
}

/**
 * One model call says what the request is; a change of the screen is shown as a preview (nothing is stored) and a
 * change of the workspace is handed to the chat. The words the user gets are built here, for every caller.
 */
export async function customize(context: Context, screen: string, request: string, from: CustomizeFrom): Promise<CustomizeResult> {
  const { dashboard, llm, store, windowId = '' } = context;
  // Only a request of the field can be abandoned (a new one, Cancel, leaving the screen), and only by its own window.
  const current = from === 'field' ? dashboard.startCustomizeRequest(screen, windowId) : () => true;
  if (from === 'chat') dashboard.leaveCustomize(screen, windowId);
  const say = (text: string, chat = false): void => {
    // The answer to a chat message belongs to no window: leaving the tab in any of them drops it.
    if (from !== 'command') dashboard.answerCustomize(screen, { text, chat, ...(from === 'field' ? { windowId } : {}) });
  };
  try {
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
    if (store.origin) store.log('screens', `asked the model to change the ${screen} screen`);
    // An abandoned request writes nothing, shows nothing and is not sent to the chat.
    if (!current()) return {};
    const { changes, reason, workspace, impossible = [] } = parseAnswer(answer);
    const undone = impossible.map((item) => `Not done: "${item.part}": ${item.reason}`);
    const layout = !(Array.isArray(changes) && changes.length === 0);
    // An empty answer is not a preview: nothing changes on the screen, the field stays open with the request.
    if (!layout && !workspace) {
      const why = reason ?? impossible[0]?.reason;
      const text = `This request cannot be done by changing the layout of this screen${why ? `: ${why}` : '.'} Nothing was changed.`;
      say(text);
      dashboard.status(`⚠ ${text}`);
      return {};
    }
    let previewed = '';
    let problem = '';
    if (layout) {
      const shown = dashboard.showCustomizePreview(screen, changes);
      if ('problem' in shown) problem = `The change was not previewed: ${shown.problem}. Nothing was saved.`;
      else previewed = (changes as Change[]).map(describeChange).join('; ');
    }
    if (!workspace) {
      const notes = [problem, ...undone].filter(Boolean);
      if (notes.length > 0) say(notes.join(' '));
      dashboard.status(problem ? `⚠ ${notes.join(' ')}` : ['Preview, not saved. Save, Try again or Discard.', ...notes].join(' '));
      return {};
    }
    // A pure workspace request is sent in the user's own words; of a mixed one, only the workspace part.
    const sent = layout ? workspace.request : request;
    const before = [previewed ? `Previewed on this screen: ${previewed}.` : '', problem].filter(Boolean);
    // A mixed answer that does not say which part is the workspace's: the layout part must not reach the chat.
    if (sent === undefined) {
      const unsent = `Part of the request changes ${areaWords(workspace.areas)}, but it could not be told apart from the rest, so nothing was sent to the chat. Send that part on its own.`;
      const text = [...before, unsent, ...undone].join(' ');
      say(text);
      dashboard.status(`⚠ ${text}`);
      return { notes: [unsent, ...undone] };
    }
    if (from === 'chat') return { workspace: sent, notes: [problem, ...undone].filter(Boolean) };
    const changed = `${layout ? `"${sent}"` : 'This'} changes ${areaWords(workspace.areas)}, not the screen`;
    let handed: Awaited<ReturnType<typeof handToChat>>;
    try {
      handed = await handToChat(context, sent, dashboard.customizeAbout(screen), from === 'command');
    } catch (error) {
      const text = [...before, `${changed}, but it could not be sent to the chat: ${errorMessage(error)}`, ...undone].join(' ');
      say(text);
      dashboard.status(`⚠ ${text}`);
      store.log('screens', `failed: ${errorMessage(error)}`);
      return {};
    }
    const text = [...before, `${changed}. I asked the chat to propose it: see the chat.`, ...undone].join(' ');
    if (from === 'field') {
      say(text, true);
      dashboard.openChat();
      dashboard.status(text);
      return {};
    }
    // The command line has no chat to look at: it waits for the answer to its own message and names it.
    try {
      const { message, proposal } = await handed.reply;
      dashboard.status(`${text} ${proposal ? `The proposal is in chat message ${message}.` : `The chat answered in message ${message}, which holds no proposal.`}`);
    } catch (error) {
      const own = handed.message();
      dashboard.status(`⚠ ${errorMessage(error)}. ${own === undefined ? 'The request' : `The request is chat message ${own}`}; there is no proposal.`);
    }
    return {};
  } catch (error) {
    if (!current()) {
      store.log('screens', `failed: ${errorMessage(error)}`);
      return {};
    }
    say(errorMessage(error));
    throw error;
  }
}

export const screensAgent: Agent = {
  name: 'screens',
  description: 'Saves generated screens under a name, opens, renames and deletes the saved ones, and customizes the built-in tabs, without the model except for one Customize request.',
  actions: {
    // The Customize control of a tab: opens the request field.
    customize: (input, { dashboard }) => {
      dashboard.openCustomize(textOf(input, 'screen', 40));
    },
    // One model call turns the request into a preview, a hand-off to the chat, or both; nothing is stored.
    preview: async (input, context) => {
      await customize(context, textOf(input, 'screen', 40), textOf(input, 'request', 4000), context.store.origin ? 'command' : 'field');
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
    discard: (_input, { dashboard, windowId }) => {
      dashboard.cancelCustomize(windowId);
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
