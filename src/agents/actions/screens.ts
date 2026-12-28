// The built-in agent of the saved screens: it saves a generated screen of the Ask box or the chat under a name, and
// opens, renames and deletes the saved ones (the Screens tab). It never calls the model: a saved screen is shown as it
// was saved, with the live data model of a generated screen.

import { assistantRequest } from '../assistant-setting.ts';
import { CHAT_ANSWERING, CHAT_STOPPED, UNREADABLE_PROPOSAL, handToChat } from '../chat.ts';
import { errorMessage, textOf, tracedGeneration } from '../runtime.ts';
import type { Agent, Context } from '../runtime.ts';
import { SCREEN_ACTIONS } from './screen.ts';
import { AREAS, CHAT_OPERATIONS, areaWords } from '../../core/chatOperations.ts';
import { CANNOT_WHY, KINDS, SET_PROPS, SYSTEM_PREFIX, USER_PREFIX, childIds, parseAnswer, parseCannotDo } from '../../core/customize.ts';
import { NOTHING_WORKED_OUT, handOffText, outcomeText } from '../customize-eval.ts';
import type { DataList, HandOffOutcome } from '../customize-eval.ts';
import { FailureError, HAND_OFF, modelFailure, refusalError, refusedRequest, reportFailure, unexpectedFailure, unreadableAnswer, unsentHandOff } from '../../core/failures.ts';
import type { Changed, Failure } from '../../core/failures.ts';
import { Refusal } from '../../core/refusal.ts';
import { SAVED_PREFIX } from '../views/custom.ts';
import type { CustomizeReply } from '../views/custom.ts';
import { FIELDS, MAX_LIMIT, OPERATORS, dataTarget } from '../../core/dataview.ts';

const CHANGES_SCHEMA = {
  type: 'object',
  properties: {
    changes: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          op: { type: 'string', enum: ['hide', 'show', 'move', 'set', 'add', 'data'] },
          target: { type: 'string', description: 'hide, show, move, set, data: the id of the component.' },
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
    cannotDo: {
      type: 'array',
      description: 'The requested parts of this screen that get no operation.',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'The part, in the words of the user.' },
          why: { type: 'string', enum: [...CANNOT_WHY] },
          list: { type: 'string', description: 'The id of the data list the request is about, when it is about one.' },
        },
        required: ['name', 'why'],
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

/**
 * The `data` change and the fields it may use, for the lists of this screen only; empty when none can show a view. A
 * saved screen lists specs, so its lists take the fields of a spec.
 */
function dataViewSystem(lists: DataList[], saved: boolean): string[] {
  /** The lists that take the same prop and fields share one line. */
  const groups = new Map<string, string[]>();
  for (const { id } of lists) {
    const target = dataTarget(id) ?? (saved ? { prop: 'children', kind: 'spec' as const, tree: false } : undefined);
    if (!target) continue;
    const fields = FIELDS[target.kind].map((field) => `${field.name} (${field.type}: ${field.meaning})`).join('; ');
    const rest = `prop "${target.prop}"${target.tree ? ' (a tree: a kept item keeps its parents)' : ''}, fields: ${fields}.`;
    groups.set(rest, [...(groups.get(rest) ?? []), `"${id}"`]);
  }
  if (groups.size === 0) return [];
  return [
    '- {"op":"data","target","prop","view"} changes which items a list shows, never the data itself. Only these components can: ',
    ...[...groups].map(([rest, ids]) => `  Component${ids.length > 1 ? 's' : ''} ${ids.join(', ')}, ${rest}`),
    `  view is {"filter","sort","limit","withNeighbors"}, each optional. filter is a condition {"field","op","value"} or {"all":[…]}, {"any":[…]}, {"not":condition}; op is one of ${OPERATORS.join(', ')} (exists and empty take no value; in takes a list). sort is [{"field","direction":"asc"|"desc"}]. limit is a whole number up to ${MAX_LIMIT}, applied after filter and sort. withNeighbors (graph) also keeps the specs one step from a kept spec, so that arrows stay complete. Use only the fields listed; one data change for each target and prop.`,
  ];
}

/** How a saved screen is to take a request to filter: as an operation, which the evaluation refuses with what to do. */
const SAVED_SYSTEM =
  'This is a saved screen: write a request to filter, sort or limit what it shows as a {"op":"data","target","prop":"children","view"} operation, with the condition in "view.filter", never as a "cannotDo" entry. "target" is the id of the list. The one exception is when the screen has no list: a filter is still written this way, with the id of any component as "target", but a request that only sorts or limits goes in "cannotDo".';

function customizeSystem(lists: DataList[], saved: boolean): string {
  const data = dataViewSystem(lists, saved);
  return [
    'You change one screen of agent-mut, a local workspace for spec-driven development. You are given the changeable components and the data lists of the screen as JSON, each with its id, and a request in words. Answer with the list of changes that does what was asked, and nothing else.',
    'The changes, applied in order:',
    '- {"op":"hide","target"} removes a component from its parent\'s children.',
    '- {"op":"show","target"} brings back a component with "state":"hidden".',
    '- {"op":"move","target","parent","index"} moves a component into the children list of another component.',
    `- {"op":"set","target","props"} changes properties of a component. Only these: ${[...SET_PROPS].join(', ')}. Values are plain text, numbers or true/false.`,
    `- {"op":"add","parent","index","components"} adds new components; every new component id starts with "${USER_PREFIX}". A new Button may send only these actions: ${SCREEN_ACTIONS.join(', ')}.`,
    ...data,
    `Never change an action or a binding of an existing component. Never touch components whose id starts with "${SYSTEM_PREFIX}". Use only ids that are in the given components. A customization can only hide, move, set or add components${data.length > 0 ? ' and change which items the listed components show' : ''}; it cannot compute data, or filter or change what a component shows in any other way. If the request cannot be done with these changes, answer with an empty "changes" list and a short "reason" saying why (for example "this screen cannot filter its data").`,
    'Rows of lists, bound texts (texts that show data) and the children of a Card or a Button cannot be changed; they are not among the components (a null in "children" stands for one).',
    'A component with "state":"hidden" is on this screen: a request to show it is a "show" operation on it, never "notOnScreen". One with "state":"filtered out" is on this screen too, removed by a saved filter.',
    ...(saved ? [SAVED_SYSTEM] : []),
    'For each requested part of this screen that gets no operation, add to "cannotDo" its "name" in the words of the user and "why": "notOnScreen" for a part the screen does not have, "cannotChange" for one that is there but cannot be changed. Never pick another part instead. A request to hide, or to change the look of, an empty list that has no component to name also goes in "cannotDo", with "list" set to the id of the list. When the request is about a list, set "list".',
    workspaceSystem(),
  ].join('\n');
}

/**
 * What the model is told the screen holds: the changeable components and data lists of the screen description that the
 * evaluation uses. The children of a component are those shown now, so that a position counts as the person sees it.
 */
function screenPrompt(dashboard: Context['dashboard'], screen: string): { lists: DataList[]; json: string } {
  const { parts, lists } = dashboard.screenDescription(screen);
  const changeable = new Set(parts.map((part) => part.id));
  const shown = new Map(dashboard.customizedScreen(screen).map((component) => [component.id, component]));
  const components = parts.map(({ id, kind, title, state }) => {
    const component = shown.get(id);
    const children = component ? childIds(component).filter((child) => !child.startsWith(SYSTEM_PREFIX)) : [];
    return {
      id,
      component: kind,
      ...(title !== undefined ? { title } : {}),
      ...(state !== 'shown' ? { state: state === 'filtered' ? 'filtered out' : state } : {}),
      ...(children.length > 0 ? { children: children.map((child) => (changeable.has(child) ? child : null)) } : {}),
    };
  });
  const described = lists.map((list) => ({ ...list, ...(list.count === 0 ? { empty: true } : {}) }));
  return { lists, json: JSON.stringify({ components, lists: described }) };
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
  /** What was refused or left out: the chat shows and logs it. */
  failure?: Failure;
}

/**
 * The message for why a hand-off failed, when the chat's answer shows none. `reason` is what the chat says of it (its
 * failure message or `UNREADABLE_PROPOSAL`); `cause` is the error of the answer, when there was one, which says its kind.
 */
function handOffFailure(reason: string, cause?: unknown): Failure {
  if (reason === UNREADABLE_PROPOSAL) return unreadableAnswer({ outcome: 'nothing' });
  return modelFailure({ outcome: 'nothing' }, cause ?? new Error(reason));
}

const causeOf = (error: unknown): unknown => (error instanceof Error ? error.cause : undefined);

/** The message of an error that was thrown, and what of it goes to the server log; anything not known is unexpected. */
function thrownFailure(error: unknown, changed: Changed): { failure: Failure; detail: unknown } {
  const known = error instanceof Refusal ? refusalError(error) : error;
  return known instanceof FailureError ? { failure: known.failure, detail: known.detail } : { failure: unexpectedFailure(changed), detail: error };
}

/**
 * Reports a failure of a request of the field or the command line once, and shows it in one place: under the field,
 * or in the status line when there is no field (the command line, or a screen that was closed). `text` is what is
 * shown when more than the failure is said; `detail` goes to the server log only.
 */
function showFailure(context: Context, screen: string, from: CustomizeFrom, failure: Failure, { text = failure.text, detail, leftOut }: { text?: string; detail?: unknown; leftOut?: boolean } = {}): void {
  const { dashboard, store, windowId = '' } = context;
  reportFailure(store, 'screens', failure, detail);
  const shown = from === 'field' && dashboard.answerCustomize(screen, { text, chat: false, windowId, failed: true, ...(leftOut ? { leftOut } : {}) });
  if (!shown) dashboard.status(`⚠ ${text}`);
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
  const say = (text: string): void => {
    // The answer to a chat message belongs to no window: leaving the tab in any of them drops it.
    if (from !== 'command') dashboard.answerCustomize(screen, { text, chat: false, ...(from === 'field' ? { windowId } : {}) });
  };
  try {
    if (!request) throw new Refusal('Say what should change on this screen.');
    const described = screenPrompt(dashboard, screen);
    let answer: unknown;
    try {
      answer = await tracedGeneration(
        context,
        'screens',
        assistantRequest(context, {
          system: customizeSystem(described.lists, screen.startsWith(SAVED_PREFIX)),
          prompt: `<screen id="${screen}">\n${described.json}\n</screen>\n\n<request>\n${request}\n</request>`,
          schema: CHANGES_SCHEMA,
        }),
        (call) => llm.json(call),
      );
    } catch (error) {
      // The chat answers its own message with the error.
      if (from === 'chat') throw error;
      const failure = modelFailure({ outcome: 'nothing' }, error);
      context.answer?.(false, failure.text);
      // An abandoned request shows nothing, unless its screen is gone: then the status line is all there is.
      if (current() || !dashboard.hasScreen(screen)) showFailure(context, screen, from, failure, { detail: error });
      else reportFailure(store, 'screens', failure, error);
      return {};
    }
    // The model call is kept in the step ledger, whatever it answered.
    if (store.origin) store.log('screens', `asked the model to change the ${screen} screen`);
    // An abandoned request writes nothing, shows nothing and is not sent to the chat.
    if (!current()) return {};
    const { changes, workspace, impossible = [], cannotDo = [] } = parseAnswer(answer);
    const undone = impossible.map((item) => `Not done: "${item.part}": ${item.reason}`);
    // An answer with no list of changes at all is empty or unreadable: a failure, never a success.
    if (!Array.isArray(changes) && !workspace && cannotDo.length === 0) {
      const failure = unreadableAnswer({ outcome: 'nothing' });
      if (from === 'chat') return { failure, notes: undone };
      context.answer?.(false, failure.text);
      showFailure(context, screen, from, failure, { detail: `the answer holds no changes: ${JSON.stringify(answer)?.slice(0, 500)}` });
      return {};
    }
    const layout = !(Array.isArray(changes) && changes.length === 0) || cannotDo.length > 0;
    // An empty answer is not a preview: nothing changes on the screen, the field stays open with the request.
    if (!layout && !workspace) {
      if (from === 'chat') return { failure: refusedRequest({ outcome: 'nothing' }, { reason: 'No change could be worked out for this request.' }), notes: undone };
      say(NOTHING_WORKED_OUT);
      dashboard.status(`⚠ ${NOTHING_WORKED_OUT}`);
      return {};
    }
    let previewed = '';
    let problem = '';
    // Of a preview: the changes and what was not applied, as the banner lists them.
    let outcome = '';
    let notApplied = '';
    // Of a preview: the changes alone, for when the failure message says what was not applied.
    let changesOnly = '';
    // What was refused or left out.
    let failure: Failure | undefined;
    // Set when `failure` also says that the workspace part could not be told apart.
    let saysUnsent = false;
    if (layout) {
      const shown = dashboard.showCustomizePreview(screen, changes, cannotDo);
      failure = shown.failure;
      if ('refused' in shown) problem = failure?.text ?? shown.refused;
      else {
        previewed = shown.lines.join('; ');
        outcome = outcomeText(shown);
        changesOnly = outcomeText({ lines: shown.lines, notApplied: [] });
        notApplied = outcomeText({ lines: [], notApplied: shown.notApplied });
        // One message with one count: the workspace part is one more change that was left out.
        if (failure && workspace && workspace.request === undefined) {
          failure = unsentHandOff({ outcome: 'previewed', leftOut: shown.notApplied.length + 1 }, areaWords(workspace.areas), failure.why);
          saysUnsent = true;
        }
      }
    }
    // Applied when a preview came of it: the failure then says what was left out. A chat message is answered already.
    if (failure && from !== 'chat') context.answer?.(previewed !== '', failure.text);
    if (!workspace) {
      // The chat's answer is the one place of a failure of its message.
      if (from === 'chat' && (failure || problem)) return { ...(failure ? { failure } : {}), notes: [failure ? '' : problem, ...undone].filter(Boolean) };
      const notes = [problem, ...undone].filter(Boolean);
      if (failure && problem) {
        showFailure(context, screen, from, failure, { text: notes.join(' ') });
        return {};
      }
      if (failure) {
        // Part of the request was left out: said under the preview; the command line reads it from the answer.
        reportFailure(store, 'screens', failure);
        if (from === 'field') dashboard.answerCustomize(screen, { text: [failure.text, ...undone].join(' '), chat: false, windowId, failed: true, leftOut: true });
      } else if (notes.length > 0) say(notes.join(' '));
      // The failure message says what was not applied: under the field, or on stderr for the command line.
      dashboard.status(problem ? `⚠ ${notes.join(' ')}` : ['Preview, not saved. Save, Try again or Discard.', failure ? changesOnly : outcome, ...notes].filter(Boolean).join(' '));
      return {};
    }
    if (failure && from !== 'chat') reportFailure(store, 'screens', failure);
    // A pure workspace request is sent in the user's own words; of a mixed one, only the workspace part.
    const sent = layout ? workspace.request : request;
    const unsent = unsentHandOff(previewed ? { outcome: 'previewed', leftOut: 1 } : { outcome: 'nothing' }, areaWords(workspace.areas));
    if (from === 'chat') {
      const notes = [failure ? '' : notApplied, failure ? '' : problem, ...(sent === undefined && !saysUnsent ? [unsent.text] : []), ...undone].filter(Boolean);
      return { ...(sent === undefined ? {} : { workspace: sent }), ...(failure ? { failure } : {}), notes };
    }
    // A preview that left something out: the failure message says it, so the banner does not list it too.
    const partial = failure && !problem ? failure : undefined;
    const held: Pick<CustomizeReply, 'failed' | 'leftOut'> = partial ? { failed: true, leftOut: true } : {};
    // The command line has that message on stderr already.
    const before = [previewed ? `Previewed on this screen: ${previewed}.` : '', partial ? (from === 'command' ? '' : partial.text) : notApplied, problem].filter(Boolean);
    // A mixed answer that does not say which part is the workspace's: the layout part must not reach the chat.
    if (sent === undefined) {
      // A failure that says it already is in `before` (the command line has it on stderr), answered and logged above.
      const own = saysUnsent ? [] : [unsent.text];
      const text = [...before, ...own, ...undone].join(' ');
      if (!saysUnsent) context.answer?.(previewed !== '', unsent.text);
      // Under the field, else in the status line; on its own it is not an entry of the Activity log.
      if (!(from === 'field' && dashboard.answerCustomize(screen, { text, chat: false, windowId, failed: true, ...held }))) dashboard.status(saysUnsent && from === 'command' ? text : `⚠ ${text}`);
      return { notes: [...own, ...undone] };
    }
    const changed = HAND_OFF.changes(areaWords(workspace.areas), layout ? sent : undefined);
    let handed: Awaited<ReturnType<typeof handToChat>>;
    try {
      handed = await handToChat(context, sent, dashboard.customizeAbout(screen), from === 'command');
    } catch (error) {
      const { failure: unaccepted, detail } = thrownFailure(error, { outcome: 'nothing' });
      context.answer?.(previewed !== '', unaccepted.text);
      showFailure(context, screen, from, unaccepted, { text: [...before, `${changed}.`, unaccepted.text, ...undone].join(' '), detail, ...(held.leftOut ? { leftOut: true } : {}) });
      return {};
    }
    const text = [...before, `${changed}. ${HAND_OFF.asked}`, ...undone].join(' ');
    if (from === 'field') {
      const handOff = Symbol(screen);
      dashboard.answerCustomize(screen, { text, chat: true, windowId, handOff, ...(failure ? { failed: true } : {}), ...held });
      dashboard.openChat();
      context.show?.({ open: 'chat' });
      // A failure that the row holds is not said in the status line too.
      if (!failure) dashboard.status(text);
      // What became of it takes the place of "I asked", unless the row has moved on by then. The chat's own limit on
      // a model call ends one that gives no answer.
      const row = (outcome: string): string => [...before, `${changed}.`, outcome, ...undone].join(' ');
      const end = (outcome: HandOffOutcome): void => void dashboard.endCustomizeHandOff(screen, handOff, row(handOffText(outcome)));
      const showFailed = (message: string): void => {
        // Under the field while it still waits for this hand-off; else (the screen is gone, or the row moved on) in the status line.
        if (!dashboard.endCustomizeHandOff(screen, handOff, row(message), true)) dashboard.status(`⚠ ${message}`);
        // The progress of an answer that will not come is not left in the status line.
        else if (!store.chatBusy) dashboard.clearStatus(CHAT_ANSWERING, text);
      };
      const failed = (reason: string, cause?: unknown): void => {
        const failure = handOffFailure(reason, cause);
        reportFailure(store, 'screens', failure, cause ?? reason);
        showFailed(failure.text);
      };
      void handed.reply.then(
        ({ proposal, screen: shown, problem, failure }) => {
          if (proposal || shown) end({ kind: 'proposed' });
          // The chat has logged its own failure: the row shows the same text.
          else if (failure) showFailed(failure);
          else if (problem) failed(problem);
          else end({ kind: 'nothing' });
        },
        (error: unknown) => {
          // A stopped answer is what the person asked for, not a failure.
          if (errorMessage(error) === CHAT_STOPPED) end({ kind: 'cancelled' });
          else failed(errorMessage(error), causeOf(error));
        },
      );
      return {};
    }
    // The command line has no chat to look at: it waits for the answer to its own message and names it.
    try {
      const { message, proposal } = await handed.reply;
      dashboard.status(`${text} ${proposal ? HAND_OFF.proposal(message) : HAND_OFF.noProposal(message)}`);
    } catch (error) {
      // Stopped, as under the field: what the person asked for, not a failure.
      if (errorMessage(error) === CHAT_STOPPED) {
        dashboard.status([...before, `${changed}.`, handOffText({ kind: 'cancelled' }), ...undone].join(' '));
        return {};
      }
      const own = handed.message();
      const failure = handOffFailure(errorMessage(error), causeOf(error));
      reportFailure(store, 'screens', failure, causeOf(error) ?? error);
      context.answer?.(false, failure.text);
      dashboard.status(`⚠ ${failure.text} ${HAND_OFF.unanswered(own)}`);
    }
    return {};
  } catch (error) {
    // The chat words and shows the failure of its own message.
    if (from === 'chat') throw error;
    // Not thrown on: the runtime would say it in the status line too.
    const { failure, detail } = thrownFailure(error, { outcome: 'nothing' });
    context.answer?.(false, failure.text);
    // As for the model call above: an abandoned request shows nothing, unless its screen is gone.
    if (current() || !dashboard.hasScreen(screen)) showFailure(context, screen, from, failure, { detail });
    else reportFailure(store, 'screens', failure, detail);
    return {};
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
    // With `changes` the list is written directly, without the model: it is evaluated as a model-written one, so a list
    // that would change nothing visible is refused with the same words, and only the accepted changes are stored.
    apply: (input, { store, dashboard, answer, changes }) => {
      const screen = textOf(input, 'screen', 40);
      // `cannotDo` entries are only told back, never saved.
      const cannotDo = parseCannotDo(input.cannotDo);
      let outcome = '';
      let failure: Failure | undefined;
      if (input.changes !== undefined || cannotDo.length > 0) {
        const shown = dashboard.showCustomizePreview(screen, input.changes ?? [], cannotDo, { direct: true });
        failure = shown.failure;
        if ('refused' in shown) {
          // Nothing refused: the screen already looks as requested, or nothing was asked.
          if (!failure) throw new Error(shown.refused);
          reportFailure(store, 'screens', failure);
          answer?.(false, failure.text);
          dashboard.status(`⚠ ${failure.text}`);
          return;
        }
        outcome = failure ? [outcomeText({ lines: shown.lines, notApplied: [] }), failure.text].filter(Boolean).join(' ') : outcomeText(shown);
      }
      let title: string;
      try {
        title = dashboard.saveCustomize(screen);
      } catch (error) {
        // A preview that could not be saved: the page shows the answer next to its Save button (`web/failures.js`), so
        // the status line says it only when nobody waits for the answer, or the changes came with the action.
        const { failure: unsaved, detail } = thrownFailure(error, { outcome: 'unknown' });
        reportFailure(store, 'screens', unsaved, detail);
        answer?.(false, unsaved.text);
        if (!answer || input.changes !== undefined || cannotDo.length > 0) dashboard.status(`⚠ ${unsaved.text}`);
        return;
      }
      changes?.push(`customized the ${title} screen`);
      store.log('screens', `customized the ${title} screen`);
      if (failure) {
        reportFailure(store, 'screens', failure);
        answer?.(true, failure.text);
      }
      dashboard.status([`The ${title} screen is customized.`, outcome].filter(Boolean).join(' '));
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
