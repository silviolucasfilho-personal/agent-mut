// What an action of the interface is, and which panel it opens or closes in the window that sent it.

import type { JsonObject } from '../core/json.ts';

/** A panel that the browser draws itself; `answers` is the spec panel while it shows the answer form. */
export type PanelName = 'spec' | 'answers' | 'archive' | 'settings' | 'health' | 'langfuse' | 'run_report' | 'trace_tree' | 'chat';

/**
 * A panel that an applied action opens or closes in the window that sent it, and in no other. `id` is the spec, run or
 * trace; a close acts only on a panel that shows that id. `full`: the plain editor, also for a spec that waits.
 */
export type PanelView = { open: PanelName; id?: string; full?: true } | { close: PanelName; id?: string };

export interface UserAction {
  name: string;
  surfaceId: string;
  sourceComponentId: string;
  timestamp: string;
  context: JsonObject;
}
