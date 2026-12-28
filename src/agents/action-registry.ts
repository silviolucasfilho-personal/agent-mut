// The registry of the actions: one definition per action, with its one-line description, the schema of its input and an
// example. `agent-mut actions` lists it, the server checks the shape of every input against it before the handler runs,
// `agent-mut act` checks the values too before sending, and a test keeps it
// complete: every action a handler answers to and every action a control of the web app sends has an entry here.
// The schema is a small subset of JSON Schema, so it can be printed as one and checked here without a library.

import type { JsonObject } from '../a2ui/protocol.ts';
import { DONE_MODES } from '../core/doneFilter.ts';
import { TOOLS } from '../core/store.ts';

export interface Schema {
  type?: 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array';
  description?: string;
  /** A field that only a control of the web app sends; the skill's table of actions leaves it out. */
  internal?: boolean;
  enum?: Array<string | number | boolean>;
  properties?: Record<string, Schema>;
  required?: string[];
  /** For an object: false refuses a field that `properties` does not name; a schema checks the value of every other field. */
  additionalProperties?: boolean | Schema;
  items?: Schema;
  anyOf?: Schema[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
}

export interface ActionDef {
  /** One line: what the action does. */
  description: string;
  input: Schema;
  /** A valid input, as `agent-mut act <name> '<json>'` takes it. */
  example: JsonObject;
}

const str = (description: string, extra: Partial<Schema> = {}): Schema => ({ type: 'string', description, ...extra });
const text = (description: string): Schema => str(description, { minLength: 1 });
const bool = (description: string): Schema => ({ type: 'boolean', description });
const int = (description: string, minimum?: number, maximum?: number): Schema => ({
  type: 'integer',
  description,
  ...(minimum === undefined ? {} : { minimum }),
  ...(maximum === undefined ? {} : { maximum }),
});
const list = (items: Schema, description: string): Schema => ({ type: 'array', items, description });
/** A value that a picker sends as a one-item list. */
const picked = (inner: Schema, description: string): Schema => ({ anyOf: [inner, { type: 'array', items: inner }], description });
/** A whole number that the web app's text fields send as text. */
const figure = (description: string, max: number): Schema => ({ anyOf: [int(description, 1, max), str(description)], description });

/** An action with these fields; a field that is not named is refused unless `open` is set. */
function define(description: string, properties: Record<string, Schema>, example: JsonObject, required: string[] = [], open = false): ActionDef {
  return { description, input: { type: 'object', properties, ...(required.length > 0 ? { required } : {}), ...(open ? {} : { additionalProperties: false }) }, example };
}

const specId = text('The spec: its issue number (#12 or 12), or its id on this machine (s3).');
const column = { id: text('The id of the column.'), title: text('The title of the column.') };
/** The title and body an editor loaded; the Spec panel sends it, the command line leaves it out. */
const loaded: Schema = { type: 'object', description: 'What the editor loaded; leave it out from the command line.', properties: { title: str('The title.'), body: str('The text.') } };
const choice = {
  id: specId,
  title: str('The title in the editor.'),
  body: str('The text in the editor.'),
  loaded,
  column: { anyOf: [str('The column chosen in the editor.'), list(str('A column id.'), 'The column chosen in the editor, as a one-item list.')], description: 'The column chosen in the editor; "Take theirs" is refused when it is not the saved one.' },
  dependencies: { ...list(str('A spec: #12, 12 or s3.'), 'Sent by the panel host: the dependencies as selected in its window.'), internal: true },
};
const columnRow: Schema = {
  type: 'object',
  description: 'One column, as `render --data /flow/columns` shows it.',
  properties: {
    id: str('The id of the column; leave it out for a new column.'),
    title: text('The title of the column.'),
    agentSel: list(str('"none" or the name of an agent.'), 'The agent of the column as a one-item list: ["none"] or ["name"].'),
    agent: str('The name of the agent; `agentSel` wins when both are sent.'),
    wip: { anyOf: [int('The limit of specs in the column.', 1), str('The limit as text; "" for no limit.')], description: 'The limit of specs in the column; "" for none.' },
    closes: bool('Whether a spec that enters the column closes its issue.'),
    critics: list(str('The name of a critic agent.'), 'The critics of the column; it needs an agent.'),
    criticSel: list(str('The name of a critic agent.'), 'The critics as the Flow tab sends them; wins over `critics`.'),
    criticRounds: { anyOf: [int('How many rounds the critics may ask for.', 0), { type: 'string' }], description: 'The most rounds of critics; 0 or more, default 2. The Flow tab accepts 0 to 5.' },
    criticRoundsText: str("The Flow tab's Critic rounds field; read only with `fromTab`."),
  },
  required: ['title'],
};
const columns = list(columnRow, 'Every column of the flow, in order (read them with `render --data /flow/columns`). A column\'s `criticRounds` is the most rounds of its critics: default 2; the Flow tab accepts 0 to 5.');
/** Sent by the Flow tab's buttons; leave it out from the command line. */
const fromTab: Schema = { ...bool('Set by the Flow tab: the rounds are then those of `criticRoundsText`, 0 to 5, and `criticRounds` is ignored.'), internal: true };
/** Sent by the Flow tab's ↑ and ↓; leave it out from the command line. */
const shownColumns: Schema = { ...list(str('A column id.'), 'The columns the Flow tab shows: a move passes the others.'), internal: true };
/** Sent by the web app's forms: what was on screen when the typing began. A save of another is refused. */
const base: Schema = { description: 'What the form was typed against; leave it out from the command line.', internal: true };
const shownChat: Schema = { ...str('Sent by a browser window: the conversation it shows; refused when that is no longer the current one.'), internal: true };
const exampleColumns = [
  { id: 'backlog', title: 'Backlog', agentSel: ['none'], wip: '', closes: false },
  { id: 'done', title: 'Done', agentSel: ['none'], wip: '', closes: true },
];
const answers: Schema = {
  type: 'object',
  description: 'The answers by question id: `{"pick": ["option"], "other": "text"}` for a choice, `{"text": "…"}` for a free answer.',
  additionalProperties: { type: 'object', properties: { pick: picked(str('An option.'), 'The option or options picked.'), other: str('Another answer.'), text: str('A free answer.') } },
};
const filterField = (what: string): Schema => picked(str(what), `${what} A list of one, or "All" or "", is every one.`);
const period = ['24h', '7d', '30d', 'all'];
const tools = list({ type: 'string', enum: [...TOOLS] }, 'The tools of the agent; leave it out for none.');

export const ACTIONS: Record<string, ActionDef> = {
  // The board and the specs.
  'spec.create': define('Creates a spec in the first column.', { title: text('The title.'), body: str('The text of the spec.'), open: bool('false: do not open the editor.') }, { title: 'Login', body: 'Nobody can sign in.', open: false }, ['title']),
  'spec.open': define('Opens the Spec panel of a spec.', { id: specId }, { id: 's1' }, ['id']),
  'spec.edit': define('Opens the plain editor of a spec.', { id: specId }, { id: 's1' }, ['id']),
  'spec.save': define(
    'Saves the title, text, column and dependencies of a spec.',
    { id: specId, title: str('The title.'), body: str('The text of the spec.'), column: picked(str('The id of the column.'), 'The column to move it to.'), dependencies: list(str('A spec: #12, 12 or s3.'), 'The specs it depends on.'), loaded, base },
    { id: 's1', title: 'Login', body: 'Nobody can sign in.' },
    ['id'],
    true,
  ),
  'spec.keepMine': define('Resolves a conflict by writing the local title and text to the issue.', choice, { id: 's1' }, ['id']),
  'spec.takeTheirs': define('Resolves a conflict by replacing the local title and text with the issue\'s.', choice, { id: 's1' }, ['id']),
  'spec.move': define('Moves a spec to a column, as a drop on the board does; the flow rules apply.', { card: specId, column: text('The id of the column.') }, { card: 's1', column: 'build' }, ['card', 'column']),
  'spec.run': define("Starts the agent of the spec's column on it.", { id: specId }, { id: 's1' }, ['id']),
  'spec.release': define('Releases the claim that this workspace holds on a spec.', { id: specId }, { id: 's1' }, ['id']),
  'spec.archive': define('Asks to archive a spec; nothing changes until spec.archiveConfirm.', { id: specId }, { id: 's1' }, ['id']),
  'spec.archiveConfirm': define('Archives a spec.', { id: specId }, { id: 's1' }, ['id']),
  'spec.restore': define('Restores an archived spec to the first column.', { id: specId }, { id: 's1' }, ['id']),
  'spec.clear': define('Clears the "human needed" mark of a spec.', { id: specId }, { id: 's1' }, ['id']),
  'spec.answer': define('Records the answers to the questions of a spec that waits for a person and clears its mark.', { id: specId, answers, base }, { id: 's1', answers: { q1: { pick: ['Yes'] } } }, ['id'], true),
  'spec.doneFilter': define('Chooses what the Done column shows; only the display changes.', { mode: picked({ type: 'string', enum: DONE_MODES.map((mode) => mode.value) }, 'What Done shows.') }, { mode: '7days' }, ['mode']),
  'spec.traces': define('Reads the traces of a spec into its panel.', { id: specId }, { id: 's1' }, ['id']),
  'spec.traceCosts': define('Reads the traces of a spec with their costs.', { id: specId }, { id: 's1' }, ['id']),
  'spec.tree': define('Shows the observation tree of one trace in the Spec panel.', { trace: text('The id of the trace.') }, { trace: 'abc123' }, ['trace']),
  'spec.treeSelect': define('Selects a node of the trace tree and shows its detail.', { id: text('The id of the node.') }, { id: 'node1' }, ['id']),
  'spec.depToggle': define('Opens or closes the dependency picker of a spec.', { id: specId }, { id: 's1' }, ['id']),
  'spec.depFilter': define('Filters the dependency picker of a spec.', { id: specId, filter: str('The text to find.'), showDone: bool('Also show specs in Done.') }, { id: 's1', filter: 'login' }, ['id']),
  'spec.depAdd': define('Adds a dependency to the picker of a spec; spec.save keeps it.', { id: specId, dep: text('The spec it depends on: #12, 12 or s3.') }, { id: 's1', dep: 's2' }, ['id', 'dep']),
  'spec.depRemove': define('Removes a dependency from the picker of a spec; spec.save keeps it.', { id: specId, dep: text('The spec to remove: #12, 12 or s3.') }, { id: 's1', dep: 's2' }, ['id', 'dep']),

  // The flow: columns, budgets, rules, guardrails and checks. Only an admin changes them.
  'flow.save': define('Saves the columns of the flow: titles, agents, limits, closing and critics.', { columns, fromTab, base }, { columns: exampleColumns }, ['columns']),
  'flow.add': define('Adds a column at the end of the flow.', { title: text('The title of the new column.'), columns, fromTab, base }, { title: 'QA', columns: exampleColumns }, ['title', 'columns']),
  'flow.remove': define('Removes a column from the flow.', { id: column.id, columns, fromTab, base }, { id: 'done', columns: exampleColumns }, ['id', 'columns']),
  'flow.up': define('Moves a column one place up.', { id: column.id, columns, fromTab, shown: shownColumns, base }, { id: 'done', columns: exampleColumns }, ['id', 'columns']),
  'flow.down': define('Moves a column one place down.', { id: column.id, columns, fromTab, shown: shownColumns, base }, { id: 'backlog', columns: exampleColumns }, ['id', 'columns']),
  'budget.save': define(
    'Changes the budgets of model runs, time and attempts; a figure that is left out keeps its value.',
    {
      spec: { type: 'object', description: 'Per spec.', properties: { modelRuns: figure('Model runs.', 1_000_000), minutes: figure('Minutes.', 1_000_000), attempts: figure('Attempts.', 1_000_000) }, additionalProperties: false },
      run: { type: 'object', description: 'Per run.', properties: { modelRuns: figure('Model runs.', 1_000_000), hours: figure('Hours.', 1_000_000) }, additionalProperties: false },
    },
    { spec: { modelRuns: 30 } },
  ),
  'rules.save': define(
    'Saves the flow rules: the moves each column allows and what must hold to enter a column.',
    {
      rules: {
        type: 'object',
        description: 'allowedMoves: column id → the ids it may move to; requiredConditions: column id → ["all_criteria_checked"].',
        properties: { allowedMoves: { type: 'object', additionalProperties: list(str('A column id.'), 'The columns it may move to.') }, requiredConditions: { type: 'object', additionalProperties: list({ type: 'string', enum: ['all_criteria_checked'] }, 'The conditions.') } },
        additionalProperties: false,
      },
      rows: list({ type: 'object', properties: { id: text('The id of the column.'), restrict: bool('Whether it restricts its moves.'), targets: list(str('A column id.'), 'The columns it may move to.'), criteria: bool('Whether all criteria must be checked to enter it.') }, required: ['id'] }, 'The rows of the editor, one per column; used instead of `rules`.'),
      base,
    },
    { rules: { allowedMoves: { backlog: ['spec'] }, requiredConditions: { done: ['all_criteria_checked'] } } },
  ),
  'guardrails.save': define(
    'Changes the protected paths and the size limits of a change to publish; a part that is left out keeps its value.',
    {
      protectedPaths: { anyOf: [list(str('A path or glob.'), 'The paths.'), str('One path per line.')], description: 'The paths an agent may never publish a change to.' },
      sizeLimits: { type: 'object', description: 'The size above which a change waits for a person.', properties: { maxFiles: figure('Most files.', 100_000_000), maxLines: figure('Most lines.', 100_000_000) }, additionalProperties: false },
    },
    { protectedPaths: ['.github/**'], sizeLimits: { maxFiles: 20 } },
  ),
  'checks.save': define(
    'Declares the install and check commands run on an agent\'s change before it publishes; a part that is left out keeps its value.',
    {
      install: { anyOf: [list(list(str('An argument.'), 'One command.'), 'The commands.'), str('One command per line.')], description: 'The install commands.' },
      commands: { anyOf: [list(list(str('An argument.'), 'One command.'), 'The commands.'), str('One command per line.')], description: 'The check commands.' },
      timeoutSeconds: figure('Seconds each command may take.', 86_400),
      base,
    },
    { install: 'npm ci', commands: 'npm test', timeoutSeconds: 600 },
  ),

  // The agents.
  'agent.save': define(
    'Saves an agent (creates or updates it); a field that is left out keeps its value.',
    {
      name: text('2 to 40 lowercase letters, digits or hyphens, starting with a letter.'),
      description: str('One sentence: what the agent does.'),
      instructions: text('What the agent follows when it receives a spec.'),
      tools,
      harness: picked(str('"claude" or the id of another harness.'), 'The harness the agent runs on, or a non-empty list of them, tried in order.'),
      model: str('The model; "" for the default.'),
      role: str('"critic" for a critic, which only reads; anything else for none.'),
      critic: bool('The form\'s toggle for the critic role.'),
      external: bool('agent-mut never starts the agent: a harness session takes its steps (agent_mut_take), and any harness may be named. Not for a critic or a reviewer.'),
      interface: { type: 'array', description: 'A screen of the agent, as A2UI components.' },
      createOnly: { ...bool('Set by the Agents tab\'s New agent form: a name that is taken is refused instead of updating that agent.'), internal: true },
      base,
    },
    { name: 'a11y-checker', description: 'Checks the accessibility of a spec.', instructions: 'Read the spec and list the accessibility risks.', role: 'critic' },
    ['name', 'instructions'],
    true,
  ),
  'agent.draft': define('Asks the model to draft an agent into the form (a model call).', { description: text('What the agent should do.'), name: str('A preferred name.') }, { description: 'Checks the accessibility of a spec.' }, ['description']),
  'agent.edit': define('Loads an agent into the form of the Agents tab.', { name: text('The name of the agent.') }, { name: 'planner' }, ['name']),
  'agent.delete': define('Deletes an agent; the columns that use it lose it.', { name: text('The name of the agent.') }, { name: 'a11y-checker' }, ['name']),

  // Runs, sync and iterations.
  'run.start': define(
    'Starts a run: the agents work through the board on their own.',
    { maxSpecs: figure('Most specs in the run (at most 100).', 1_000_000), maxRounds: figure('Most build-and-review rounds per spec (at most 10).', 1_000_000), maxParallelBuilds: figure('Most specs worked on at the same time (at most 16).', 1_000_000) },
    { maxSpecs: 5 },
  ),
  'run.stop': define('Stops the run that is going.', {}, {}),
  'run.status': define('Tells where the run is.', {}, {}),
  'run.report': define('Opens the report of a run (the last without an id).', { id: picked(str('The id of the run, e.g. r1.'), 'The run.') }, { id: 'r1' }),
  'sync.run': define('Shares and pulls specs, the flow and the agents through GitHub issues.', {}, {}),
  'sync.auto': define('Turns automatic sync on or off for this machine; without `on` it switches.', { on: bool('true for on, false for off.') }, { on: true }),
  'iteration.start': define('Starts an iteration: work done outside the board, tracked as an issue.', { title: text('The title.') }, { title: 'Fix the build' }, ['title']),
  'iteration.end': define('Ends the open iteration.', { outcome: str('What the work achieved.') }, { outcome: 'The build passes.' }),

  // Settings and panels.
  'settings.open': define('Opens the Settings panel.', {}, {}),
  'settings.save': define('Chooses the provider and model of the Ask box, agent drafts and agent screens on this machine.', { harness: picked({ type: 'string', enum: ['claude', 'anthropic-api'] }, 'The provider.'), model: str('The model; "" for its default; no spaces.', { maxLength: 100 }), base }, { harness: 'claude', model: '' }, ['harness']),
  'surface.close': define('Closes a panel.', { surfaceId: text('The id of the surface.'), spec: { ...str('Sent by the panel host: the spec that its panel shows.'), internal: true } }, { surfaceId: 'health' }, ['surfaceId']),
  'doctor.run': define('Runs the checks of the Health panel.', {}, {}),
  'langfuse.open': define('Opens the Langfuse panel.', {}, {}),
  'langfuse.push': define('Creates the Langfuse prompt of every agent that has none.', {}, {}),
  'langfuse.traces': define(
    'Searches the Langfuse traces with the filters of the panel.',
    {
      issue: { anyOf: [int('The issue number.', 1), str('The issue number, with or without #.')], description: 'Only this issue.' },
      step: str('Only this step name.'),
      run: str('Only this run.'),
      outcome: filterField('Only this outcome.'),
      showCost: bool('Also read the costs.'),
    },
    { issue: '121' },
  ),
  'activity.filter': define('Filters the Activity tab by text and agent.', { text: str('Text the line holds.'), agent: filterField('Only this agent.') }, { text: 'sync', agent: 'All' }),
  'activity.more': define('Shows more lines of the Activity tab.', {}, {}),
  'steps.filter': define('Filters the Steps tab.', { spec: str('A spec id or issue number.'), agent: filterField('Only this agent.'), outcome: filterField('Only this outcome.'), run: filterField('Only this run.') }, { agent: 'planner' }),
  'steps.clear': define('Clears the filters of the Steps tab.', {}, {}),
  'steps.more': define('Shows more rows of the Steps tab.', {}, {}),
  'steps.focus': define('Filters the Steps tab by one agent or outcome, every other filter back to All.', { agent: filterField('Only this agent.'), outcome: filterField('Only this outcome.') }, { agent: 'planner' }),
  'insights.period': define('Chooses the period of the Insights tab.', { period: picked({ type: 'string', enum: period }, 'The period: 24h, 7d, 30d or all.') }, { period: '30d' }, ['period']),

  // The Markdown files of the project.
  'files.list': define("Reads the list of the project's Markdown files into the Files tab.", {}, {}),
  'files.open': define('Shows one Markdown file of the project in the Files tab.', { path: text('The path of the file, relative to the project directory.') }, { path: 'README.md' }, ['path']),

  // Saved screens and the customizing of a screen.
  'screens.open': define('Opens a saved screen.', { id: text('The id of the screen, as `agent-mut screens` shows it.') }, { id: 'weekly-review' }, ['id']),
  'screens.save': define('Saves a generated screen under a name.', { surfaceId: text('The id of the generated screen.'), name: text('The name.') }, { surfaceId: 'gen_1', name: 'Weekly review' }, ['surfaceId', 'name']),
  'screens.rename': define('Renames a saved screen.', { id: text('The id of the screen.'), name: text('The new name.') }, { id: 'weekly-review', name: 'Review' }, ['id', 'name']),
  'screens.delete': define('Deletes a saved screen; without `confirm: true` it only asks.', { id: text('The id of the screen.'), confirm: bool('true to delete.') }, { id: 'weekly-review', confirm: true }, ['id']),
  'screens.keep': define('Cancels a delete or reset that waits for a confirmation.', {}, {}),
  'screens.customize': define('Opens the Customize field of a built-in screen.', { screen: text('The id of the tab, e.g. board.') }, { screen: 'board' }, ['screen']),
  'screens.preview': define('Previews a change to a built-in screen from a request in words (a model call).', { screen: text('The id of the tab.'), request: text('What should change.') }, { screen: 'board', request: 'Show the cards smaller' }, ['screen', 'request']),
  'screens.apply': define(
    'Saves the previewed customization of a screen; with `changes` it saves that list directly, with the checks of a model-written one and without a model call.',
    {
      screen: text('The id of the tab.'),
      changes: list(
        {
          type: 'object',
          properties: {
            op: { type: 'string', enum: ['hide', 'show', 'move', 'set', 'add', 'data'], description: 'The kind of change.' },
            target: str('hide, show, move, set, data: the id of the component.'),
            prop: str('data: the bound property of the component, e.g. nodes.'),
            view: { type: 'object', description: 'data: {filter, sort, limit, withNeighbors}.' },
            parent: str('move, add: the id of the component whose children list receives it.'),
            index: int('move, add: the position in the children list, from 0.', 0),
            props: { type: 'object', description: 'set: the properties to change.' },
            components: list({ type: 'object' }, 'add: the new components.'),
          },
          required: ['op'],
        },
        'The changes to save, applied in order: hide {target}, show {target} (takes back a saved hide), move {target, parent, index}, set {target, props}, add {parent, index, components}, data {target, prop, view: {filter, sort, limit}}; leave it out to save the preview that is open.',
      ),
      cannotDo: list(
        { type: 'object', properties: { name: str('The part, in words.'), why: { type: 'string', enum: ['notOnScreen', 'cannotChange'] }, list: str('The data list it is about.') }, required: ['name', 'why'] },
        'Requested parts that get no change: they are named in the answer with their reason, and never saved.',
      ),
    },
    { screen: 'board', changes: [{ op: 'hide', target: 'iteration_row' }] },
    ['screen'],
  ),
  'screens.retry': define('Asks for the preview of the customization again.', {}, {}),
  'screens.discard': define('Discards the preview of a customization.', {}, {}),
  'screens.reset': define('Sets a customized built-in screen back to the default; without `confirm: true` it only asks.', { screen: text('The id of the tab.'), confirm: bool('true to reset.') }, { screen: 'board', confirm: true }, ['screen']),
  'screens.showAll': define('Shows all rows of a viewed list, for now only.', { target: text('The id of the list.') }, { target: 'board_list' }, ['target']),
  'screens.showView': define('Goes back to the view of a list.', { target: text('The id of the list.') }, { target: 'board_list' }, ['target']),

  // The assistant and the chat: they use the model of agent-mut itself.
  'assistant.prompt': define('Asks the assistant to change the workspace from a request in words (a model call).', { prompt: text('The request.') }, { prompt: 'Add a QA column after Build' }, ['prompt']),
  'chat.open': define('Opens the chat panel.', {}, {}),
  'chat.send': define('Sends a message to the chat (a model call).', { text: text('The message, at most 4,000 characters.'), from: str('Where it came from: header, queue or retry.'), spec: { ...str('Sent by a browser window: the spec that is open there.'), internal: true } }, { text: 'What is in Review?' }, ['text']),
  'chat.stop': define('Stops the answer that is being prepared.', {}, {}),
  'chat.retry': define('Sends the request of a failed answer again.', {}, {}),
  'chat.new': define('Starts a new conversation.', {}, {}),
  'chat.history': define('Opens or closes the list of earlier conversations.', {}, {}),
  'chat.reopen': define('Opens an earlier conversation.', { id: text('The id of the conversation.') }, { id: 'c1' }, ['id']),
  'chat.delete': define('Deletes a conversation; without `confirm: true` it only asks.', { id: text('The id of the conversation.'), confirm: bool('true to delete.') }, { id: 'c1', confirm: true }, ['id']),
  'chat.keep': define('Cancels a delete or a name prompt that waits in the chat.', {}, {}),
  'chat.removeContext': define('Removes the chip of what the user has in view, for the message being written.', {}, {}),
  'chat.context': define('Tells the chat which tab is open.', { tab: str('The name of the tab.') }, { tab: 'Board' }),
  'chat.saveScreen': define('Saves the screen of an answer; without `name` it asks for one.', { message: int('The index of the message.', 0), name: str('The name of the screen.') }, { message: 1, name: 'Review' }, ['message']),
  'chat.fill': define('Puts a text in the chat field without sending it.', { text: str('The text.') }, { text: 'I have an idea: ' }),
  'chat.accept': define('Adds a proposal of the chat to the workspace (a spec, or a change).', { message: int('The index of the message.', 0), proposal: int('The index of the proposal.', 0), conversation: shownChat }, { message: 1, proposal: 0 }, ['message', 'proposal']),
  'chat.dismiss': define('Dismisses a proposal of the chat.', { message: int('The index of the message.', 0), proposal: int('The index of the proposal.', 0), conversation: shownChat }, { message: 1, proposal: 0 }, ['message', 'proposal']),
  'chat.screen': define('Opens the screen of an answer again.', { message: int('The index of the message.', 0) }, { message: 1 }, ['message']),
};

/**
 * The tools of `agent-mut mcp serve` that are no action of their own, by the name they have after `agent_mut_`: the
 * read tools, the describe tool and `act`. The other tools take the schema of their action above.
 */
export const TOOL_DEFS: Record<string, ActionDef> = {
  board: define('Lists the columns of the board and their cards, with the card id of each.', {}, {}),
  spec: define('Reads one spec: its text, comments, history and pull requests.', { spec: text('The issue number of the spec (6 or #6), or its id on this machine (s3).') }, { spec: 's1' }, ['spec']),
  flow: define('Reads the columns, rules, budgets, checks and guardrails of the flow.', {}, {}),
  agents: define('Reads the agents of the columns.', {}, {}),
  steps: define(
    'Reads the steps of this machine and those of other workspaces read from GitHub, newest first.',
    { issue: int('Only this issue.', 1), card: str('Only this card id.'), agent: str('Only this agent.'), run: str('Only this run.'), outcome: str('Only this outcome.'), limit: int('At most this many; 20 by default.', 1) },
    { agent: 'planner' },
  ),
  activity: define('Reads the activity log, newest first.', { agent: str('Only this agent.'), text: str('Only lines that hold this text.'), limit: int('At most this many; 60 by default.', 1) }, { limit: 10 }),
  config: define('Reads the configuration, without any secret.', { path: str('Only this part, e.g. budgets.spec.') }, { path: 'budgets' }),
  render: define('Draws the interface as Markdown.', { tab: str('Only this tab, e.g. Board.'), surface: str('Only this surface, e.g. app.') }, { tab: 'Board' }),
  actions: define('Lists the actions that agent_mut_act takes; with a name, its input schema and an example.', { name: str('The name of an action.') }, { name: 'spec.move' }),
  next_work: define(
    'Lists what this session may take: free specs in a column whose agent rewrites the spec or commits on its branch, and delegated tasks for its harness. With inSession, also specs in a column whose agent reviews.',
    { inSession: bool('true: the session does all the work of the card, its reviews and critics included.') },
    {},
  ),
  delegate: define(
    'Asks for a piece of work that returns text, of an agent or of a session of a harness (exactly one of the two). The result comes to you as a message. No card moves. A task for an agent waits for a run of a workspace that has that agent.',
    {
      request: text('What is asked for, at most 8,000 characters; posted on GitHub.'),
      spec: text('The spec it is about, "#N".'),
      agent: text('The name of an agent that is not external.'),
      harness: text('A harness id, such as codex or claude.'),
    },
    { request: 'List the risks of this plan.', spec: '#12', harness: 'codex' },
    ['request'],
  ),
  take: define(
    'Claims one spec or one delegated task for 30 minutes and returns its brief (name exactly one). For a spec: the text, the agent\'s instructions, the last findings, unread messages, a checkout on its branch and what to hand in. For a task: the request and the linked spec, with no checkout.',
    {
      spec: text('The issue number of the spec (6 or #6), or its id on this machine (s3).'),
      task: text('The id of a delegated task, as agent_mut_next_work shows it.'),
      inSession: bool('true: the session does all the work of the card; a review can be taken, and the brief holds the critics.'),
    },
    { spec: '#12' },
  ),
  hand_in: define(
    'Hands in the work of a taken spec: the whole rewritten spec in `text`, or without it the commits on the spec\'s branch. Runs the checks and critics, opens the pull request and moves the card or marks it "human needed"; when changes are asked for, you keep the claim and hand in again. You also keep it when the card stays where it is. For a delegated task, `text` is the result, which is sent to who asked.',
    {
      spec: text('The spec, "#N"; leave it out for a task.'),
      task: text('The id of the delegated task, instead of `spec`.'),
      claim: text('The claim id that agent_mut_take returned.'),
      summary: text('A few sentences for the team about what you did; posted on GitHub.'),
      text: text('The whole rewritten spec in Markdown, the text of a review, or the result of a task; leave it out for committed work.'),
      inSession: bool('true for a spec taken with inSession: agent-mut then runs no critic and calls no model.'),
      verdict: str('With inSession, for a review: approve or changes.', { enum: ['approve', 'changes'] }),
      critics: list(
        {
          type: 'object',
          properties: { critic: text('The name of the critic.'), verdict: str('pass or changes.', { enum: ['pass', 'changes'] }), text: text('What it found.') },
          required: ['critic', 'verdict', 'text'],
          additionalProperties: false,
        },
        'With inSession: the verdict of every critic of the column, which the session ran.',
      ),
      tokensIn: int('Tokens the model read, when you know them.', 0),
      tokensOut: int('Tokens the model wrote, when you know them.', 0),
      cost: { type: 'number', description: 'Cost in USD, when you know it.', minimum: 0 },
    },
    { spec: '#12', claim: 'c-0123456789ab', summary: 'Added the login form and its test.' },
    ['claim', 'summary'],
  ),
  give_up: define(
    'Releases the claim that agent_mut_take returned, of a spec or a delegated task. The reason stays on this machine; the checkout and its commits are kept.',
    { spec: text('The spec, "#N"; leave it out for a task.'), task: text('The id of the delegated task, instead of `spec`.'), claim: text('The claim id that agent_mut_take returned.'), reason: text('Why the work is given up.') },
    { spec: '#12', claim: 'c-0123456789ab', reason: 'The spec needs a decision.' },
    ['claim', 'reason'],
  ),
  act: define(
    'Runs any action by name, as a button of the interface would. A removal needs dry_run first, then the yes of the person.',
    { action: text('The name of the action, as agent_mut_actions lists it.'), args: { type: 'object', description: 'The input of that action.' }, dry_run: bool('true: check it and say what would change, without changing anything.') },
    { action: 'spec.move', args: { card: 's1', column: 'plan' }, dry_run: true },
    ['action'],
  ),
};

/** The names of the actions, sorted. */
export const actionNames = (): string[] => Object.keys(ACTIONS).sort();

/** The input of an action as a JSON Schema document (draft 2020-12). */
export function jsonSchemaOf(name: string, def: ActionDef): JsonObject {
  return { $schema: 'https://json-schema.org/draft/2020-12/schema', title: name, description: def.description, ...(def.input as unknown as JsonObject) };
}

// ---------------------------------------------------------------------------
// The check of an input against a schema.

export interface Problem {
  /** The field: `title`, `columns[0].wip`; `(input)` for the whole input. */
  path: string;
  /** What was wrong: `missing`, `got "x"`. */
  problem: string;
  /** What was expected: `a whole number, 1 or more`. */
  expected: string;
}

const quote = (value: string): string => JSON.stringify(value.length > 40 ? `${value.slice(0, 40)}…` : value);

function describeValue(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'a list';
  if (typeof value === 'string') return quote(value);
  if (typeof value === 'object') return 'an object';
  return String(value);
}

/** What a schema expects, in words. */
export function expectation(schema: Schema): string {
  if (schema.anyOf) return schema.anyOf.map(expectation).join(' or ');
  if (schema.enum) return `one of ${schema.enum.map((value) => JSON.stringify(value)).join(', ')}`;
  switch (schema.type) {
    case 'string':
      return schema.minLength && schema.minLength > 0 ? 'a non-empty string' : 'a string';
    case 'integer':
    case 'number': {
      const kind = schema.type === 'integer' ? 'a whole number' : 'a number';
      if (schema.minimum !== undefined && schema.maximum !== undefined) return `${kind} from ${schema.minimum} to ${schema.maximum}`;
      if (schema.minimum !== undefined) return `${kind}, ${schema.minimum} or more`;
      return kind;
    }
    case 'boolean':
      return 'true or false';
    case 'array':
      return schema.items ? `a list, each item ${expectation(schema.items)}` : 'a list';
    case 'object':
      return 'an object';
    default:
      return 'any value';
  }
}

function typeMatches(schema: Schema, value: unknown): boolean {
  switch (schema.type) {
    case 'string':
      return typeof value === 'string';
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value);
    default:
      return true;
  }
}

/**
 * The problems of a value against a schema; none when it is valid. With `values` false only the shape is checked: the
 * type of every field, the required fields and the fields the action does not have. The rules about values (one of a
 * list, a length, a range, a whole number) are then left to the handler, which has its own message for each.
 */
export function validate(schema: Schema, value: unknown, path = '', values = true): Problem[] {
  const where = path || '(input)';
  // What a refusal says is expected is the whole rule, also when only the shape is checked.
  const expected = expectation(schema);
  if (!values) schema = { ...schema, enum: undefined, minLength: undefined, maxLength: undefined, minimum: undefined, maximum: undefined, ...(schema.type === 'integer' ? { type: 'number' as const } : {}) };
  if (schema.anyOf) {
    return schema.anyOf.some((option) => validate(option, value, path, values).length === 0) ? [] : [{ path: where, problem: `got ${describeValue(value)}`, expected }];
  }
  if (!typeMatches(schema, value)) return [{ path: where, problem: `got ${describeValue(value)}`, expected }];
  if (schema.enum && !schema.enum.includes(value as string)) return [{ path: where, problem: `got ${describeValue(value)}`, expected }];
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.trim().length < schema.minLength) return [{ path: where, problem: 'it is empty', expected }];
    if (schema.maxLength !== undefined && value.length > schema.maxLength) return [{ path: where, problem: `it has ${value.length} characters`, expected: `at most ${schema.maxLength} characters` }];
  }
  if (typeof value === 'number' && ((schema.minimum !== undefined && value < schema.minimum) || (schema.maximum !== undefined && value > schema.maximum))) {
    return [{ path: where, problem: `got ${value}`, expected }];
  }
  const problems: Problem[] = [];
  if (Array.isArray(value) && schema.items) value.forEach((item, index) => problems.push(...validate(schema.items!, item, `${path}[${index}]`, values)));
  if (typeMatches({ type: 'object' }, value) && schema.type === 'object') {
    const object = value as Record<string, unknown>;
    const field = (key: string): string => (path ? `${path}.${key}` : key);
    for (const key of schema.required ?? []) {
      if (object[key] === undefined) problems.push({ path: field(key), problem: 'missing', expected: expectation(schema.properties?.[key] ?? {}) });
    }
    for (const [key, item] of Object.entries(object)) {
      const known = schema.properties?.[key];
      if (known) {
        if (item !== undefined) problems.push(...validate(known, item, field(key), values));
      } else if (schema.additionalProperties === false) {
        problems.push({ path: field(key), problem: 'not a field of this action', expected: `one of the fields ${Object.keys(schema.properties ?? {}).join(', ') || '(none: this action takes no input)'}` });
      } else if (typeof schema.additionalProperties === 'object') {
        problems.push(...validate(schema.additionalProperties, item, field(key), values));
      }
    }
  }
  return problems;
}

/** The message of a refused input: one line per problem, `field <path>: <problem>; expected <expectation>`. */
export function refusalMessage(name: string, problems: Problem[]): string {
  return [`${name} was refused:`, ...problems.map((p) => `field ${p.path}: ${p.problem}; expected ${p.expected}`)].join('\n');
}

/** The refusal of an input for an action, or undefined when it is valid or the action has no entry (an agent's own action). */
export function inputRefusal(name: string, input: unknown, values = true): string | undefined {
  const def = ACTIONS[name];
  if (!def) return undefined;
  const problems = validate(def.input, input, '', values);
  return problems.length === 0 ? undefined : refusalMessage(name, problems);
}

/**
 * What the server checks before a handler runs: the shape of the input only (see `validate`). So an input of the wrong
 * shape is refused the same way from the web app, over HTTP and from the command line, and a schema that names a field
 * wrongly fails the tests of the handler that reads it. `agent-mut act` checks the values too, before it sends.
 */
export const shapeRefusal = (name: string, input: unknown): string | undefined => inputRefusal(name, input, false);
