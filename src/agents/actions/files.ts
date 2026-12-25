// The built-in agent of the Files tab: it lists the Markdown files of the project and shows one. It only reads; which
// files may be read is checked in `core/files.ts` on every request. It never calls the model.

import type { Agent } from '../runtime.ts';

export const filesAgent: Agent = {
  name: 'files',
  description: 'Lists the Markdown files of the project and shows one, read-only.',
  actions: {
    list: (_input, { dashboard }) => {
      const problem = dashboard.listFiles();
      if (problem) dashboard.status(`⚠ ${problem}`);
    },
    open: (input, { dashboard }) => {
      // As it is: a name may start or end with a space.
      const problem = dashboard.openFile(typeof input.path === 'string' ? input.path : '');
      if (problem) dashboard.status(`⚠ ${problem}`);
    },
  },
};
