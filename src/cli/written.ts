// What `agent-mut render` and the MCP render tool print, surface by surface, in the order the surfaces were opened: the
// app and the panels written from the workspace's state (`src/markdown/`), and what is still drawn from server
// components (the Screens tab, generated screens and the screens of agents) by the converter of the A2UI surfaces.

import { renderMarkdown, surfacesOf } from '../a2ui/markdown.ts';
import type { SurfaceView } from '../a2ui/markdown.ts';
import type { ServerMessage } from '../a2ui/protocol.ts';
import { APP_SURFACE } from '../agents/dashboard.ts';
import { interfaceMarkdown, panelMarkdown } from '../markdown/interface.ts';
import type { InterfaceState } from '../markdown/interface.ts';

/** The Screens tab of the app surface alone, as the converter writes it. */
function screensSection(app: SurfaceView, actions: boolean | undefined): string {
  // A root that holds the tabs only, in place of the one with the header: the later component of an id counts.
  const components = [...app.components, { id: 'root', component: 'Column', children: ['main_tabs'] }];
  return renderMarkdown({ ...app, components }, { tab: 'Screens', actions }).markdown;
}

export interface WrittenSurface {
  surface: string;
  markdown: string;
}

/**
 * The surfaces of `only` (all of them without it) as Markdown. With `tab`, only those that have that tab: the app, with
 * that tab alone.
 */
export function writtenSurfaces(
  messages: ServerMessage[],
  state: InterfaceState,
  { tab, actions, only }: { tab?: string | undefined; actions?: boolean | undefined; only?: string[] | undefined },
): WrittenSurface[] {
  const panels = new Map(state.panels.map((panel) => panelMarkdown(panel, state.apiKeySet, { actions })).map((written) => [written.surface, written.markdown]));
  return surfacesOf(messages)
    .filter((view) => only === undefined || only.includes(view.surfaceId))
    .flatMap((view) => {
      const surface = view.surfaceId;
      if (surface === APP_SURFACE) {
        const app = interfaceMarkdown({ ...state, screens: screensSection(view, actions), panels: [] }, { tab, actions });
        return tab === undefined || app.tabFound ? [{ surface, markdown: app.markdown }] : [];
      }
      const panel = panels.get(surface);
      if (panel !== undefined) return tab === undefined ? [{ surface, markdown: panel }] : [];
      const { markdown, tabFound } = renderMarkdown(view, { tab, actions });
      return tab === undefined || tabFound ? [{ surface, markdown }] : [];
    });
}
