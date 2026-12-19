// The built-in agent of the saved screens: it saves a generated screen of the Ask box or the chat under a name, and
// opens, renames and deletes the saved ones (the Screens tab). It never calls the model: a saved screen is shown as it
// was saved, with the live data model of a generated screen.

import { textOf } from '../runtime.ts';
import type { Agent } from '../runtime.ts';

export const screensAgent: Agent = {
  name: 'screens',
  description: 'Saves generated screens under a name, and opens, renames and deletes the saved ones without the model.',
  actions: {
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
        dashboard.status(`Reset the ${title} tab to the default? Confirm in the tab.`);
        return;
      }
      const title = dashboard.resetCustomization(screen);
      store.log('screens', `reset the customization of the ${title} tab`);
      dashboard.status(`The ${title} tab is back to the default.`);
    },
    keep: (_input, { dashboard }) => {
      dashboard.keepScreen();
      dashboard.status('Nothing was deleted.');
    },
  },
};
