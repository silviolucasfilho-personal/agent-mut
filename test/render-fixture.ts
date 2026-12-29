// The workspace behind the stored examples of `agent-mut render` (test/render-examples/) and how an example is compared.
// The examples were captured with the clock at `NOW` and the time zone UTC.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/core/store.ts';
import { tempProject } from './helpers.ts';
import { writeSavedScreen } from './owner-files.ts';

export const EXAMPLES = fileURLToPath(new URL('./render-examples/', import.meta.url));
export const NOW = Date.UTC(2026, 0, 15, 12, 0, 0);

/** A workspace with cards in the different states, a spec that waits for a person, a file and a saved screen. */
export function renderFixture(): { dir: string; plain: string; waiting: string } {
  const dir = tempProject();
  mkdirSync(join(dir, 'docs'));
  writeFileSync(join(dir, 'docs', 'notes.md'), '# Notes\n\nOne line about the project.\n\n- [ ] an open item\n');
  const store = new Store(dir);
  const plain = store.createSpec({ title: 'Login', body: '## Problem\n\nNobody can sign in.\n\n## Acceptance criteria\n\n- [ ] A person signs in.', issue: 1 });
  const waiting = store.createSpec({ title: 'Export', body: 'Export the data.', column: 'plan' });
  store.createSpec({ title: 'Logout', column: 'build' });
  const done = store.createSpec({ title: 'Setup', column: 'done' });
  const old = store.createSpec({ title: 'Old idea' });
  store.saveSpec({ ...store.getSpec(done.id)!, completedAt: new Date().toISOString() });
  store.saveSpec({ ...store.getSpec(plain.id)!, url: 'https://github.com/owner/project/issues/1', dirty: false, dependencies: [done.id] });
  store.archiveSpec(old.id);
  store.setHumanNeeded(waiting.id, 'The format is not decided.', {
    askedBy: 'planner',
    askedAt: new Date().toISOString(),
    questions: [
      { id: 'q1', text: 'Which columns go out?', kind: 'text' },
      { id: 'q2', text: 'Which format?', kind: 'one', options: ['CSV', 'JSON'] },
    ],
  });
  store.log('planner', 'asked for a person');
  writeSavedScreen(store.dir);
  return { dir, plain: plain.id, waiting: waiting.id };
}

let example = '';
let count = 0;

/** Names the examples of the test that calls it: what `keepExample` gets after it is `<name>-1`, `<name>-2`, … */
export function exampleNames(name: string): void {
  example = name;
  count = 0;
}

/**
 * Stores as an example (test/render-examples/states/) what a test has just compared with the converter of the A2UI
 * surfaces, so that the example can take the converter's place. `UPDATE_RENDER_EXAMPLES=1` writes it; an example that is
 * not stored yet is not compared, as the converter's comparison still holds.
 */
export function keepExample(text: string): void {
  assert.ok(example, 'exampleNames was not called');
  const file = join(EXAMPLES, 'states', `${example}-${++count}.md`);
  if (process.env.UPDATE_RENDER_EXAMPLES === '1') {
    mkdirSync(join(EXAMPLES, 'states'), { recursive: true });
    writeFileSync(file, text);
  } else if (existsSync(file)) assert.equal(text, readFileSync(file, 'utf8'), file);
}
