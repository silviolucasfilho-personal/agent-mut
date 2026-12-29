// The panels beside the board: the ids they have in the open state and for `agent-mut act`, and what the Spec panel
// keeps of its Dependencies section.

import { TRACE_OUTCOMES } from './data.ts';
import type { DepPicker } from './data.ts';

export const ARCHIVE_SURFACE = 'archive_confirm';
export const SETTINGS_SURFACE = 'settings';
export const TRACE_TREE_SURFACE = 'trace_tree';
export const HEALTH_SURFACE = 'health';
export const LANGFUSE_SURFACE = 'langfuse';

export { TRACE_OUTCOMES };

/** The dependencies of the open editor as selected now (`/spec/depSel`, saved or not) and its picker. */
export interface EditorDeps {
  sel: string[];
  picker: DepPicker;
}
