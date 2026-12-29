// What `agent-mut render` and the MCP render tool print, surface by surface, in the order the surfaces were opened: the
// app and the panels, written from the workspace's state (`src/markdown/`).

import { APP_SURFACE } from '../agents/dashboard.ts';
import type { OpenEntry } from '../agents/open-state.ts';
import { interfaceMarkdown, panelMarkdown } from '../markdown/interface.ts';
import type { InterfaceState } from '../markdown/interface.ts';

export interface WrittenSurface {
  surface: string;
  markdown: string;
}

/**
 * The surfaces of `only` (all of them without it) as Markdown. With `tab`, only those that have that tab: the app, with
 * that tab alone. A panel that the state no longer holds is left out.
 */
export function writtenSurfaces(
  open: OpenEntry[],
  state: InterfaceState,
  { tab, actions, only }: { tab?: string | undefined; actions?: boolean | undefined; only?: string[] | undefined },
): WrittenSurface[] {
  const panels = new Map(state.panels.map((panel) => panelMarkdown(panel, state.apiKeySet, { actions })).map((written) => [written.surface, written.markdown]));
  return open
    .filter(({ id }) => only === undefined || only.includes(id))
    .flatMap(({ id: surface }) => {
      if (surface === APP_SURFACE) {
        const app = interfaceMarkdown({ ...state, panels: [] }, { tab, actions });
        return tab === undefined || app.tabFound ? [{ surface, markdown: app.markdown }] : [];
      }
      const panel = panels.get(surface);
      return panel !== undefined && tab === undefined ? [{ surface, markdown: panel }] : [];
    });
}
