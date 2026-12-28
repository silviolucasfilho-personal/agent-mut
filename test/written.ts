// A surface of a workspace as `agent-mut render` writes it, from the workspace's state (src/markdown/), for tests that
// check what a harness reads. The converter of the A2UI surfaces takes no part.

import assert from 'node:assert/strict';
import { APP_SURFACE } from '../src/agents/dashboard.ts';
import type { Dashboard } from '../src/agents/dashboard.ts';
import type { Store } from '../src/core/store.ts';
import { interfaceMarkdown, interfaceState, panelMarkdown } from '../src/markdown/interface.ts';

/**
 * The app surface (the header and the tabs, or one `tab`, without the Screens tab) or an open panel. It fails for a panel
 * that is not open and for a tab that does not exist, so that an assertion that something is absent cannot pass on
 * nothing.
 */
export function written(made: { store: Store; dashboard: Dashboard }, surface: string, options: { tab?: string; actions?: boolean } = {}): string {
  const state = interfaceState(made.store, made.dashboard.held(), made.dashboard.clock());
  if (surface === APP_SURFACE) {
    const app = interfaceMarkdown({ ...state, panels: [] }, options);
    assert.ok(options.tab === undefined || app.tabFound, `no tab ${options.tab}`);
    return app.markdown;
  }
  const panel = state.panels.map((one) => panelMarkdown(one, state.apiKeySet, options)).find((one) => one.surface === surface);
  assert.ok(panel, `the panel ${surface} is not open`);
  return panel.markdown;
}
