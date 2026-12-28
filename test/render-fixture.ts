// The workspace behind the stored examples of `agent-mut render` (test/render-examples/) and how an example is compared.
// The examples were captured with the clock at `NOW` and the time zone UTC.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/core/store.ts';
import { ViewStore, viewsDir } from '../src/core/views.ts';
import { tempProject } from './helpers.ts';

export const EXAMPLES = fileURLToPath(new URL('./render-examples/', import.meta.url));
export const NOW = Date.UTC(2026, 0, 15, 12, 0, 0);

/** Dropped in part 5: the lines of the removed features (exact lines), and the examples of removed tabs (whole). */
const DROPPED_LINES = ['[Customize]'];
const DROPPED_EXAMPLES = ['tab-screens'];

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
  new ViewStore(viewsDir(store.dir)).save({
    name: 'All titles',
    source: 'chat',
    components: [
      { id: 'root', component: 'Column', children: ['heading'] },
      { id: 'heading', component: 'Text', text: 'Titles' },
    ],
  });
  return { dir, plain: plain.id, waiting: waiting.id };
}

/** An example without what part 5 drops. */
export const kept = (name: string, text: string): string =>
  DROPPED_EXAMPLES.includes(name)
    ? ''
    : text
        .split('\n')
        .filter((line) => !DROPPED_LINES.includes(line))
        .join('\n')
        .replace(/\n{3,}/g, '\n\n');
