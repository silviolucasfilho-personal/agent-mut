// The Activity tab: the lines of the activity log, newest first, filtered by text and agent. The filter is applied by
// its button (or Enter in the field) and is the window's own; so is "Show more".

import { EMPTY_TEXT } from './look.js';
import { createTab } from './tab.js';

/** What "Show more" asks for: every line the log holds (`MAX_LOG` of src/core/store.ts). */
const ALL_LINES = 200;

/** A line as the app surface writes it (`logData` of src/agents/views/data.ts), as inline Markdown. */
function lineOf(entry) {
  // The trace id of a step is shown as code, so that it reads (and copies) as one word.
  const suffix = entry.traceId ? ` · trace ${entry.traceId}` : '';
  const message = suffix && entry.message.endsWith(suffix) ? entry.message.slice(0, -suffix.length) : entry.message;
  const trace = entry.traceId ? ` · trace \`${entry.traceId}\`` : '';
  return `\`${new Date(entry.time).toLocaleTimeString('en-GB')}\` **${entry.agent}** ${message}${entry.origin}${trace}`;
}

export function createActivity(deps) {
  const { el, view } = deps;
  /** What is typed and chosen but not applied; it stays through a redraw. */
  let draft = {};
  const applied = () => {
    const { text = '', agent = '', shown } = view.part('activity');
    return { text, agent, shown };
  };
  const field = (key) => draft[key] ?? applied()[key];

  const tab = createTab(deps, {
    name: 'activity',
    areas: ['activity'],
    url: () => {
      const { text, agent, shown } = applied();
      const query = new URLSearchParams();
      if (text) query.set('text', text);
      if (agent) query.set('agent', agent);
      if (shown) query.set('shown', String(shown));
      return `/api/areas/activity?${query}`;
    },
    reset: () => {
      draft = {};
    },
    draw(data, ui) {
      const apply = () => {
        const next = { text: field('text'), agent: field('agent'), shown: 0 };
        draft = {};
        tab.changed(next);
      };
      const differs = data.differs.map((item) =>
        ui.button('activity_copy_prompt', `Copy into ${item.name}`, () => tab.act('activity_copy_prompt', item.name, 'agent.save', { name: item.name, description: item.description, instructions: item.instructions, tools: item.tools }), {
          item: item.name,
          // What was redacted must never be saved back.
          disabled: item.redacted === true,
          title: item.redacted === true ? 'Parts of this prompt are redacted here, so it cannot be copied.' : undefined,
        }),
      );
      const lines = data.entries.map((entry) => ui.text(lineOf(entry)));
      return ui.column(
        ui.row('', ...differs),
        ui.chips('activity_agent', 'Agent', [{ value: '', label: 'All' }, ...data.agents.map((name) => ({ value: name, label: name }))], field('agent'), (agent) => {
          draft.agent = agent;
          tab.repaint();
        }),
        ui.row(
          'flex-end',
          ui.field('activity_filter', {
            label: 'Filter',
            placeholder: 'Text in the agent, the message or the trace id',
            value: field('text'),
            input: (value) => {
              draft.text = value;
            },
          }),
          ui.button('activity_apply', 'Apply filter', apply),
        ),
        el('div', { class: 'list' }, ...(lines.length > 0 ? lines : [el('p', { class: 'empty' }, EMPTY_TEXT.List)])),
        ui.text(data.count, 'caption'),
        ui.row('', ...(data.entries.length < data.total ? [ui.button('activity_more', 'Show more', () => tab.changed({ shown: ALL_LINES }))] : [])),
      );
    },
  });
  return tab;
}
