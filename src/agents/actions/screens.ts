// The built-in agent of the saved screens: it opens, renames and deletes them (the Screens tab). It never calls the
// model: a saved screen is shown as it was saved, with the live data model of a generated screen.

import { NO_SCREENS } from '../no-customize.ts';
import { textOf } from '../runtime.ts';
import type { Agent } from '../runtime.ts';

export const screensAgent: Agent = {
  name: 'screens',
  description: 'Opens, renames and deletes the saved screens, without the model.',
  actions: {
    // No screen can be saved: there is none to make. The action stays in the registry with the other `screens.*` ones.
    save: (_input, { dashboard }) => dashboard.status(NO_SCREENS),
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
    keep: (_input, { dashboard }) => {
      dashboard.keepScreen();
      dashboard.status('Nothing was deleted.');
    },
  },
};
