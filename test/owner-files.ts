// What an owner may still hold from features that #449 removes, in the formats the app wrote, with names that are easy
// to find. Written out by hand, so that the fixtures stay when the code that wrote them is gone.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** The text that the fixture's customization adds to the Board. */
export const CUSTOMIZATION_NAME = 'Teal heron customization';

const customization = {
  screenId: 'board',
  changes: [{ op: 'add', parent: 'board_tab', index: 0, components: [{ id: 'user_teal_heron', component: 'Text', text: CUSTOMIZATION_NAME }] }],
};

/** Writes a stored customization of the screen `screenId` into `stateDir` (`.agent-mut`), and returns its path. */
export function writeCustomization(stateDir: string, screenId: string, changes: unknown[]): string {
  const dir = join(stateDir, 'views', 'custom');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${screenId}.json`);
  writeFileSync(path, JSON.stringify({ screenId, changes }, null, 2) + '\n');
  return path;
}

/** Writes the stored customization into `stateDir` (`.agent-mut`), and returns its path. */
export const writeStoredCustomization = (stateDir: string): string => writeCustomization(stateDir, customization.screenId, customization.changes);

/** The body of a views issue that holds the customization; the issue has the label `agent-mut:views`. */
export const VIEWS_ISSUE_BODY = [
  'This issue shares the **agent-mut views**: the saved screens and the customizations of the tabs.',
  'It is written by agent-mut, one JSON block per view.',
  '',
  '<!-- agent-mut:views -->',
  '',
  '```json',
  JSON.stringify({ view: `custom/${customization.screenId}`, content: customization }),
  '```',
].join('\n');
