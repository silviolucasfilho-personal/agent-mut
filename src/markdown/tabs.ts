// The tabs beside the Board as Markdown (Dependencies, Archived, Flow, Agents, Activity, Steps, Insights and Files with
// an open file), from the state the JSON API's areas hold. Stored customizations are not applied.

import { documentMarkdown } from '../../web/markdown-view.js';
import { harnessChoices, toolChoices } from '../agents/harness.ts';
import { stepsData } from '../agents/views/data.ts';
import type { ActivityState, AgentRowState, ArchivedState, FlowState, InsightsState } from '../agents/views/state.ts';
import { DEFAULT_CRITIC_ROUNDS } from '../core/flow.ts';
import { stepsMarkdown } from '../core/stepsView.ts';
import type { StepsFilter, StepsOptions, StepsView } from '../core/stepsView.ts';
import { action, badge, button, caption, checkbox, field, inline, line, list, multiPicker, oneLine, paragraphs, picker, plain, plainMarkdown, pointer, quoted } from './text.ts';
import type { WriteOptions } from './text.ts';

/** The graph itself has no text: the tab is what it says about the graph. */
export function dependenciesMarkdown(): string {
  return paragraphs(
    '## Dependencies',
    '_Every spec, in every column. An arrow points from a spec to the spec it depends on. Specs in a dependency cycle are marked in red; a dependency on a deleted spec is shown as "missing". Select a spec to open it._',
  );
}

export function archivedMarkdown(archived: ArchivedState[], options: WriteOptions = {}): string {
  return paragraphs(
    '## Archived',
    '_Archived specs are closed as "not planned" on GitHub. Restore one to put it back in the first column of the board._',
    list(archived.map((spec) => inline(line(spec.title), badge(spec.ref), badge(spec.state), button(options, 'Restore', 'spec.restore', { id: spec.id })))),
  );
}

/** `roles` is the line that says the user's role; only an admin has the fields of the checks and the rules. */
export function flowMarkdown(state: FlowState, held: { roles: string; admin: boolean }, options: WriteOptions = {}): string {
  const all = { columns: pointer('/flow/columns'), fromTab: true };
  const agents = [{ label: 'No agent', value: 'none' }, ...state.agents.map((agent) => ({ label: agent.name, value: agent.name }))];
  const critics = state.agents.filter((agent) => agent.critic).map((agent) => ({ label: agent.name, value: agent.name }));
  const columns = state.columns.map((column) => {
    const agent = column.agentSel[0] ?? 'none';
    const move = (label: string, name: 'up' | 'down', off: string): string =>
      off === 'off' ? `[${label} (disabled)]` : button(options, label, `flow.${name}`, { id: column.id, shown: pointer('/flow/shown'), ...all });
    return inline(
      field('Column', column.title, 'empty'),
      picker('Agent', agents, agent),
      multiPicker('Critics (need an agent)', critics, column.criticSel),
      `${field('Critic rounds', column.criticRoundsText, String(DEFAULT_CRITIC_ROUNDS))}${agent === 'none' ? ' (disabled)' : ''}`,
      field('Limit', column.wip, 'none'),
      checkbox(column.closes, 'Closes the issue'),
      move('↑', 'up', column.upOff),
      move('↓', 'down', column.downOff),
      button(options, 'Remove', 'flow.remove', { id: column.id, ...all }),
    );
  });
  const { install, commands, timeoutSeconds, summary } = state.checks;
  const targets = state.columns.map((column) => ({ label: column.title, value: column.id }));
  const rules = state.rules.map((rule) =>
    inline(
      line(rule.title) ? `**${line(rule.title)}**` : '',
      checkbox(rule.restrict, 'Only allow moves to:'),
      multiPicker('Allowed targets', targets, rule.targets),
      checkbox(rule.criteria, 'Entering needs all acceptance criteria checked'),
    ),
  );
  return paragraphs(
    '## Flow',
    caption(oneLine(held.roles)),
    '_Each column is a step of the flow and a `flow:` label on GitHub. A spec that enters a column with an agent is handed to that agent._',
    list(columns),
    inline(field('New column', '', 'empty'), button(options, 'Add column', 'flow.add', { title: '', ...all }), button(options, 'Save flow', 'flow.save', all)),
    '#### Checks',
    caption(oneLine(summary)),
    ...(held.admin
      ? [
          quoted('Install commands (with network, one per line, e.g. npm ci --ignore-scripts)', install),
          quoted('Check commands (no network, one per line, e.g. npx tsc --noEmit)', commands),
          field('Time limit per command (seconds)', timeoutSeconds, 'empty'),
          button(options, 'Save checks', 'checks.save', { install, commands, timeoutSeconds }),
          '#### Flow rules (admins only)',
          '_A column that is not restricted lets a spec move to any column. A restricted column with no target allows no move. A move that breaks a rule is refused, and the message names the rule. A spec with no acceptance criteria meets "all criteria checked"._',
          list(rules),
          button(options, 'Save rules', 'rules.save', { rows: pointer('/flow/rules') }),
        ]
      : []),
  );
}

/** What the form under the agents holds: empty, unless an agent is being edited or was drafted. */
export interface AgentDraft {
  name: string;
  description: string;
  instructions: string;
  tools: string[];
  critic: boolean;
  harness: string;
  model: string;
}

export function agentsMarkdown(rows: AgentRowState[], held: { admin: boolean; apiKeySet: boolean; draft: AgentDraft }, options: WriteOptions = {}): string {
  const { draft } = held;
  const agents = rows.map((agent) =>
    inline(
      line(agent.name) ? `**${line(agent.name)}**` : '',
      line(agent.description),
      caption(line(agent.instructions)),
      badge(agent.harness),
      badge(agent.tools),
      badge(agent.state),
      button(options, 'Edit', 'agent.edit', { name: agent.name }),
      button(options, 'Delete', 'agent.delete', { name: agent.name }),
    ),
  );
  const save = {
    name: draft.name,
    description: draft.description,
    instructions: draft.instructions,
    tools: pointer('/agentDraft/tools'),
    critic: draft.critic,
    harness: pointer('/agentDraft/harness'),
    model: draft.model,
  };
  return paragraphs(
    '## Agents',
    held.admin ? '' : '_Only an admin can change agents. You can still change the tools of an agent here; others apply a change you share only once an admin edits the issue of the agent._',
    list(agents),
    '---',
    '#### Build an agent',
    '_Describe what the agent should do and let the model draft its instructions, or write them yourself._',
    field('Name', draft.name, 'e.g. test-designer'),
    field('What it does', draft.description, 'empty'),
    quoted('Instructions', draft.instructions),
    picker('Harness', harnessChoices(held.apiKeySet), draft.harness),
    field('Model (optional, passed to the harness as it is)', draft.model, 'empty'),
    checkbox(draft.critic, 'Critic: criticizes the output of a step (it may only have the Read tool)'),
    multiPicker('Tools (shared with the agent; none by default)', toolChoices(), draft.tools),
    '_Tools are for Claude Code, Google Antigravity and Anthropic API: on Pi an agent has no tools, so this picker is switched off._',
    '_Reading Langfuse traces gives the agent two read-only tools, list_traces and get_trace. Trace text holds spec text and model output that anybody may have written: grant it with care next to the tools that change files, publish or merge._',
    '_Without tools an agent only rewrites the spec. With tools it works in a separate checkout and never runs commands; agent-mut makes the commit, pushes only for an agent that may publish, and merges only for an agent that may merge._',
    inline(button(options, 'Draft with the model', 'agent.draft', { name: draft.name, description: draft.description }), button(options, 'Save agent', 'agent.save', save)),
  );
}

/** `filter` is what the tab's field and picker hold; `state` is already filtered by it. */
export function activityMarkdown(state: ActivityState, filter: { text: string; agent?: string | undefined }, options: WriteOptions = {}): string {
  const copy = state.differs.map((one, index) =>
    button(options, line(`Copy into ${one.name}`), 'agent.save', { name: one.name, description: one.description, instructions: one.instructions, tools: pointer(`/log/differs/${index}/tools`) }),
  );
  const agents = [{ label: 'All', value: '' }, ...state.agents.map((name) => ({ label: name, value: name }))];
  const rows = state.entries.map((entry) => {
    // The trace id of a step is shown as code, so that it reads (and copies) as one word.
    const suffix = entry.traceId ? ` · trace ${entry.traceId}` : '';
    const message = suffix && entry.message.endsWith(suffix) ? entry.message.slice(0, -suffix.length) : entry.message;
    const trace = entry.traceId ? ` · trace \`${entry.traceId}\`` : '';
    return line(`\`${new Date(entry.time).toLocaleTimeString('en-GB')}\` **${entry.agent}** ${message}${entry.origin}${trace}`);
  });
  return paragraphs(
    '## Activity',
    inline(...copy),
    picker('Agent', agents, filter.agent ?? ''),
    inline(
      field('Filter', filter.text, 'Text in the agent, the message or the trace id'),
      button(options, 'Apply filter', 'activity.filter', { text: filter.text, agent: pointer('/activityFilter/agent') }),
    ),
    list(rows),
    caption(line(state.count)),
    state.entries.length < state.total ? button(options, 'Show more', 'activity.more') : '',
  );
}

/** The Steps tab as `render --tab steps` prints it: the rows as a table. */
export const stepsTableMarkdown = (view: StepsView): string => `## Steps\n\n${stepsMarkdown(view)}`;

/** The Steps tab as part of the whole interface: the filters, and each row on a line of its own. */
export function stepsTabMarkdown(view: StepsView, filter: StepsFilter, choices: StepsOptions, options: WriteOptions = {}): string {
  const apply = { spec: filter.spec, agent: pointer('/stepsFilter/agent'), outcome: pointer('/stepsFilter/outcome'), run: pointer('/stepsFilter/run') };
  const choose = (label: string, values: string[], selected: string): string =>
    `${picker(label, [{ label: 'All', value: '' }, ...values.map((value) => ({ label: value, value }))], selected)}${action(options, 'steps.filter', apply)}`;
  const data = stepsData(view) as {
    rows: Array<{ time: string; agent: string; column: string; outcome: string; duration: string; calls: string; tokens: string; cost: string; reason: string; open: Array<{ id: string; label: string }> }>;
  };
  const rows = data.rows.flatMap((row) => [
    inline(
      caption(line(row.time)),
      plain(row.agent),
      inline(...row.open.map((spec) => button(options, plain(spec.label), 'spec.open', { id: spec.id }))),
      caption(plain(row.column)),
      badge(row.outcome),
      caption(line(row.duration)),
      caption(line(row.calls)),
      caption(line(row.tokens)),
      caption(line(row.cost)),
    ),
    caption(plain(row.reason)),
  ]);
  return paragraphs(
    '## Steps',
    inline(
      field('Spec', filter.spec, 'An issue number (121 or #121) or a card id (s62)'),
      button(options, 'Apply', 'steps.filter', apply),
      button(options, 'Clear filters', 'steps.clear'),
    ),
    caption(plain(view.hint)),
    choose('Agent', choices.agents, filter.agent),
    choose('Outcome', choices.outcomes, filter.outcome),
    choose('Run', choices.runs, filter.run),
    caption(plain(view.summary)),
    plain(view.since),
    plain(view.empty),
    ...rows,
    view.rows.length < view.total ? button(options, 'Show more', 'steps.more') : '',
  );
}

export function insightsMarkdown(state: InsightsState, options: WriteOptions = {}): string {
  const sections = state.sections.flatMap((section) => [
    `#### ${line(section.title)}`,
    ...section.lines.map((text, index) => {
      const focus = section.focus[index];
      return inline(plain(text), focus ? button(options, 'Show steps', 'steps.focus', focus) : '');
    }),
    // The chart has no text.
    ...section.links.map((link) => button(options, plain(link.text), 'spec.open', { id: link.id })),
  ]);
  return paragraphs(
    '## Insights',
    `${picker('Period', state.periods, state.period)}${action(options, 'insights.period', { period: pointer('/insights/period') })}`,
    plain(state.empty),
    ...sections,
  );
}

/** One open file of the Files tab: its text written again as safe Markdown, or `error`, why it is not shown. */
export function fileMarkdown(file: { path: string; content?: string; error?: string }, options: WriteOptions = {}): string {
  return paragraphs(
    '## Files',
    inline(button(options, 'Back to the files', 'files.list', {}), caption(plain(file.path))),
    plainMarkdown((file.error ?? '').trim()),
    documentMarkdown(file.content ?? ''),
  );
}

/** The list of the Markdown files; `error` says why there is none. */
export function filesMarkdown(state: { files: string[]; empty: string; error?: string }, options: WriteOptions = {}): string {
  return paragraphs(
    '## Files',
    plain(state.error ?? ''),
    plain(state.empty),
    ...state.files.map((path) => button(options, plain(path), 'files.open', { path })),
  );
}
