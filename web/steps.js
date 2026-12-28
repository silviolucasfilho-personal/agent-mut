// The Steps tab: the step ledger with its four filters, which are the window's own. The pickers apply at once; the Spec
// field is applied by Apply (or Enter).

import { createTab } from './tab.js';

/** The rows at first, and after a filter change, and those "Show more" adds (src/core/stepsView.ts). */
const PAGE = 50;
const MORE = 200;
/** The Badge tone of an outcome: the Badge has no error tone. */
const TONES = { ok: 'ok', warn: 'warn', error: 'warn' };
const NO_FILTER = { spec: '', agent: '', outcome: '', run: '' };

export function createSteps(deps) {
  const { view } = deps;
  /** The Spec field's text while it is not applied. */
  let draft;
  const applied = () => {
    const { spec = '', agent = '', outcome = '', run = '', count = PAGE } = view.part('steps');
    return { spec, agent, outcome, run, count };
  };

  const tab = createTab(deps, {
    name: 'steps',
    areas: ['steps'],
    url: () => {
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(applied())) if (value) query.set(key, String(value));
      return `/api/areas/steps?${query}`;
    },
    reset: () => {
      draft = undefined;
    },
    draw(data, ui) {
      const filter = applied();
      const spec = () => draft ?? applied().spec;
      const apply = (values) => {
        const next = { spec: spec(), ...values, count: PAGE };
        draft = undefined;
        tab.changed(next);
      };
      const picker = (label, key, values) =>
        ui.chips(`steps_${key}`, label, [{ value: '', label: 'All' }, ...values.map((value) => ({ value, label: value }))], filter[key], (value) => apply({ [key]: value }));
      const rows = data.rows.map((row, index) =>
        ui.card(
          ui.column(
            ui.row(
              'center',
              ui.text(row.time, 'caption'),
              ui.plain(row.agent),
              ...(row.specId
                ? [ui.button('steps_open', row.spec, () => tab.act('steps_open', row.specId, 'spec.open', { id: row.specId }), { variant: 'borderless', item: index, plain: true })]
                : []),
              ui.plain(row.column, 'caption'),
              ui.badge(row.outcome, TONES[row.tone]),
              ui.text(row.duration, 'caption'),
              ui.text(`model calls: ${row.calls}`, 'caption'),
              ui.text(row.tokensIn || row.tokensOut ? `tokens: ${row.tokensIn || '–'} in / ${row.tokensOut || '–'} out` : '', 'caption'),
              ui.text(row.cost ? `cost: ${row.cost}` : '', 'caption'),
            ),
            ui.plain(row.reason, 'caption'),
          ),
        ),
      );
      return ui.column(
        ui.row(
          'flex-end',
          ui.field('steps_spec', {
            label: 'Spec',
            placeholder: 'An issue number (121 or #121) or a card id (s62)',
            value: spec(),
            input: (value) => {
              draft = value;
            },
          }),
          ui.button('steps_apply', 'Apply', () => apply({})),
          ui.button(
            'steps_clear',
            'Clear filters',
            () => {
              draft = undefined;
              tab.changed({ ...NO_FILTER, count: PAGE });
            },
            { variant: 'borderless' },
          ),
        ),
        ui.plain(data.hint, 'caption'),
        picker('Agent', 'agent', data.options.agents),
        picker('Outcome', 'outcome', data.options.outcomes),
        picker('Run', 'run', data.options.runs),
        ui.plain(data.summary, 'caption'),
        ui.plain(data.since),
        ui.plain(data.empty),
        ui.column(...rows),
        ui.row('', ...(data.rows.length < data.total ? [ui.button('steps_more', 'Show more', () => tab.changed({ count: applied().count + MORE }))] : [])),
      );
    },
  });
  return tab;
}
