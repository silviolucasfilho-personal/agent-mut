// The Archived tab: the archived specs, which the Board's area holds, each with Restore.

import { EMPTY_TEXT } from './look.js';
import { createTab } from './tab.js';

export function createArchived(deps) {
  const { el } = deps;
  const tab = createTab(deps, {
    name: 'archived',
    areas: ['board'],
    url: () => '/api/areas/board',
    draw(data, ui) {
      const rows = data.archived.map((spec) => {
        const title = ui.column(ui.text(spec.title));
        title.style.flex = '1 1 0';
        title.style.minWidth = '0';
        return ui.card(
          ui.row(
            'center',
            title,
            ui.badge(spec.ref),
            ui.badge(spec.state, spec.tone),
            ui.button('archived_restore', 'Restore', () => tab.act('archived_restore', spec.id, 'spec.restore', { id: spec.id }), { variant: 'borderless', item: spec.id }),
          ),
        );
      });
      return ui.column(
        ui.text('Archived specs are closed as "not planned" on GitHub. Restore one to put it back in the first column of the board.', 'caption'),
        el('div', { class: 'list' }, ...(rows.length > 0 ? rows : [el('p', { class: 'empty' }, EMPTY_TEXT.List)])),
      );
    },
  });
  return tab;
}
