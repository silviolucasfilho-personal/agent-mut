// The Files tab: the Markdown files of the project, or the one that is open, shown rendered. The open file is the
// window's own. Which files may be read is decided by the server (src/core/files.ts).

import { documentHtml } from './markdown-view.js';
import { createTab } from './tab.js';

export function createFiles({ request, ...deps }) {
  const { el, view } = deps;
  const opened = () => view.part('files').path ?? '';

  /** The list, or the open file. A refused one says why in its place; a file that is gone gives way to the list. */
  async function read(url) {
    const path = new URL(url, 'http://app').searchParams.get('path');
    const answer = await request(url);
    if (answer.status === 404 && path !== null) {
      // Read again for the list; this answer draws nothing.
      if (opened() === path) view.setPart('files', { path: '' });
      setTimeout(() => tab.refresh(), 0);
      return { status: 200, body: null };
    }
    if (answer.status === 403 && answer.body?.error) return { status: 200, body: { ...(path === null ? {} : { path }), error: answer.body.error } };
    return answer;
  }

  const tab = createTab(
    { ...deps, request: read },
    {
      name: 'files',
      areas: ['files'],
      url: () => `/api/areas/files${opened() ? `?path=${encodeURIComponent(opened())}` : ''}`,
      draw(data, ui) {
        // What was read may be of before the last pick; its own content says what it is.
        if (data.path !== undefined) {
          const header = ui.row(
            'center',
            ui.button('files_back', 'Back to the files', () => tab.changed({ path: '' }), { variant: 'borderless' }),
            ui.plain(data.path, 'caption'),
          );
          if (data.error) return ui.column(header, ui.plain(data.error));
          // markdown-view.js escapes all of the file.
          const content = el('div', { class: 'md-document' });
          content.innerHTML = documentHtml(data.content);
          return ui.column(header, content);
        }
        if (data.error) return ui.column(ui.plain(data.error));
        const rows = ui.column(...data.files.map((path) => ui.button('files_row', path, () => tab.changed({ path }), { variant: 'borderless', item: path, plain: true })));
        rows.style.alignItems = 'flex-start';
        return ui.column(ui.plain(data.empty), rows);
      },
    },
  );
  return tab;
}
