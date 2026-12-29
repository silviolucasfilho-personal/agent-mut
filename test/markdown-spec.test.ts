// The Markdown written from state (src/markdown/) for a spec, a spec that waits for a person and a file: against the
// stored examples, and, for what no example holds, against what the converter of the A2UI surface prints.

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { renderMarkdown, surfacesOf } from '../src/a2ui/markdown.ts';
import { ANSWER_SURFACE, APP_SURFACE, EDITOR_SURFACE } from '../src/agents/dashboard.ts';
import { answerState, fileState, specState } from '../src/agents/views/state.ts';
import type { HeldSpec, TracesState } from '../src/agents/views/state.ts';
import { CRITIC_COMMENT_MARK } from '../src/core/critic.ts';
import { specHistory } from '../src/core/specHistory.ts';
import { Store } from '../src/core/store.ts';
import { noopLangfuse } from '../src/langfuse.ts';
import type { TraceReads } from '../src/langfuse-commands.ts';
import { answerMarkdown, historyTableMarkdown, specMarkdown } from '../src/markdown/spec.ts';
import { fileMarkdown } from '../src/markdown/tabs.ts';
import { paragraphs } from '../src/markdown/text.ts';
import { createApp } from '../src/server.ts';
import { FakeLlm } from './helpers.ts';
import { EXAMPLES, NOW, exampleNames, keepExample, renderFixture } from './render-fixture.ts';

process.env.TZ = 'UTC';
mock.timers.enable({ apis: ['Date'], now: NOW });

const app = (store: Store) => createApp({ store, llm: new FakeLlm(), github: undefined, langfuse: noopLangfuse });
type App = ReturnType<typeof app>;

/** A workspace of the examples with its app, as a command makes it before it renders. */
function workspace() {
  const built = renderFixture();
  app(new Store(built.dir));
  const store = new Store(built.dir);
  const running = app(store);
  return { ...built, store, running, dashboard: running.runtime.context.dashboard };
}

const surface = (running: App, id: string) => surfacesOf(running.surfaces.snapshot()).find((one) => one.surfaceId === id)!;

/**
 * A surface as the converter prints it, without the Customize control. It is last in a modal, so it is taken out of
 * the components: taking its line out of the text would leave the separator before it at the end.
 */
function converted(running: App, id: string, actions: boolean): string {
  const view = surface(running, id);
  const components = view.components.filter((component) => !/^sys_.+_customize$/.test(component.id));
  return renderMarkdown({ ...view, components }, { actions }).markdown;
}

/** A stored example without the line that names the source. */
function stored(name: string): string {
  const text = readFileSync(join(EXAMPLES, `${name}.md`), 'utf8');
  return text.slice(0, text.lastIndexOf('\n\n_'));
}

/** Compares the Spec panel with the converter's, with and without actions; returns it with actions. */
function assertSameSpec(running: App, store: Store, id: string, held: HeldSpec = {}): string {
  for (const actions of [false, true]) {
    const written = specMarkdown(specState(store, store.getSpec(id)!, held), { actions });
    assert.equal(written, converted(running, EDITOR_SURFACE, actions), `actions: ${actions}`);
    keepExample(written);
  }
  return specMarkdown(specState(store, store.getSpec(id)!, held), { actions: true });
}

/** The same for the answer form. */
function assertSameAnswer(running: App, store: Store, id: string, traceUrl?: (traceId: string) => string): string {
  for (const actions of [false, true]) {
    const written = answerMarkdown(answerState(store, store.getSpec(id)!, traceUrl), { actions });
    assert.equal(written, converted(running, ANSWER_SURFACE, actions), `actions: ${actions}`);
    keepExample(written);
  }
  return answerMarkdown(answerState(store, store.getSpec(id)!, traceUrl), { actions: true });
}

test('a spec, a spec that waits and a file are written as their stored examples', () => {
  const { store, plain, waiting } = workspace();
  const history = (id: string) => historyTableMarkdown(specHistory(store.steps(), id));
  assert.equal(paragraphs(specMarkdown({ ...specState(store, store.getSpec(plain)!), history: undefined }), history(plain)), stored('spec'));
  assert.equal(paragraphs(answerMarkdown(answerState(store, store.getSpec(waiting)!)), history(waiting)), stored('spec-waiting'));
  const file = stored('file');
  assert.equal(fileMarkdown(fileState(store, 'docs/notes.md')), file.slice(file.indexOf('## Files\n')));
});

test('a spec with everything the panel can hold is written as the converter prints it', () => {
  exampleNames('spec-everything');
  const { store, running, dashboard, plain, waiting } = workspace();
  const now = new Date().toISOString();
  store.createSpec({ title: 'Second *one*', issue: 2 });
  const blocked = store.createSpec({ title: 'Blocked', column: 'build' });
  store.saveSpec({ ...store.getSpec(blocked.id)!, dependencies: [plain] });
  store.saveSpec({
    ...store.getSpec(plain)!,
    body: '## Problem\n\nNobody *can* sign in.\nDepends on: #2, #99',
    dependencies: ['s4', 's999'],
    theirs: { title: 'Log *in*', body: 'Theirs\n\nwith #marks', hash: 'h', fields: ['dependencies'] },
    damaged: 'hash',
    pendingComments: [`**x** ${CRITIC_COMMENT_MARK}: a finding`],
  });
  store.saveComments(plain, [{ id: 1, author: 'ann', agent: true, body: '# Looks *good*\n\nReally.', createdAt: now, updatedAt: now }]);
  store.setRunning(plain, true);
  store.setProgress(plain, 'builder', 'call-model', 'edit_file src/a_b.ts');
  const step = { kind: 'step' as const, time: now, ended: now, seconds: 90, spec: plain, issue: 1, title: 'Login', column: 'build', harness: 'claude', attempt: 1, modelCalls: 2 };
  store.appendStep({ ...step, id: 'one', agent: 'builder', outcome: 'done', tokens: { input: 1200, output: 300 }, cost: 0.5, traceId: 'abc123' });
  store.appendStep({ ...step, id: 'two', agent: 'tester', outcome: 'failed', reason: 'checks failed | twice_over' });
  const traceLink = () => 'https://langfuse.example/session';
  const traceUrl = (id: string) => `https://langfuse.example/trace/${id}`;
  dashboard.setTraceLink(traceLink, traceUrl);
  dashboard.claimedHere = () => true;
  dashboard.openSpec(plain);
  dashboard.conflictNote(plain, 'Refused: *try* again.');
  const held: HeldSpec = { traceLink, traceUrl, claimed: true, conflictNote: 'Refused: *try* again.' };

  const markdown = assertSameSpec(running, store, plain, held);
  for (const part of [/#### Conflict/, /Release claim/, /\(from the text\)/, /s999 \(missing\)/, /##### Blocks/, /Traces of this issue/, /trace `abc123`/, /a finding/, /replaces the block/]) assert.match(markdown, part);

  // The picker, open and filtered, with a selection that is not saved.
  dashboard.toggleDepPicker(plain);
  dashboard.applyDepFilter(plain, 'o', true);
  dashboard.removeDep(plain, 's4');
  dashboard.addDep(plain, waiting);
  const picking = assertSameSpec(running, store, plain, { ...held, selected: ['s999', waiting], picker: { open: true, filter: 'o', showDone: true } });
  assert.match(picking, /Done adding[\s\S]*\*\*Filter:\*\* o[\s\S]*\[x\] Show Done specs/);
  assert.match(picking, /\[Add → `spec\.depAdd/);

  // A spec without an issue, text or dependency.
  const empty = store.createSpec({ title: 'Empty' });
  dashboard.claimedHere = () => false;
  dashboard.openSpec(empty.id);
  assert.match(assertSameSpec(running, store, empty.id, { traceLink, traceUrl }), /\*\*Spec \(Markdown\):\*\* _empty_/);

  // The plain panel of a spec that waits for a person.
  dashboard.openEditor(waiting);
  assert.match(assertSameSpec(running, store, waiting, { traceLink, traceUrl }), /Human needed: The format is not decided/);
});

test('the Traces section is written as the converter prints it', async () => {
  exampleNames('spec-traces');
  const { store, running, dashboard, plain } = workspace();
  const row = { traceId: 't1', time: '2026-01-15 12:00', step: 'builder *build*', issue: 1, outcome: 'done', duration: '1 min', url: 'https://langfuse.example/trace/t1' };
  dashboard.setTraceReads({
    rows: async (_issue: number, cost?: boolean) => ({ ok: true, value: { rows: [{ ...row, ...(cost ? { cost: '$0.50' } : {}) }], ...(cost ? { costs: { read: 0, total: 1 } } : {}) } }),
  } as unknown as TraceReads);
  dashboard.openSpec(plain);
  await dashboard.readTraces(plain, true);
  const traces = (surface(running, EDITOR_SURFACE).dataModel as unknown as { traces: TracesState }).traces;
  const markdown = assertSameSpec(running, store, plain, { traces });
  assert.match(markdown, /#### Traces[\s\S]*\$0\.50[\s\S]*Show the tree[\s\S]*Show costs/);

  // Before a read has answered there is no row, and no *Show costs*.
  dashboard.openSpec(plain);
  const reading = (surface(running, EDITOR_SURFACE).dataModel as unknown as { traces: TracesState }).traces;
  assert.match(assertSameSpec(running, store, plain, { traces: reading }), /#### Traces[\s\S]*_Nothing here\._/);
});

test('the answer form is written as the converter prints it', () => {
  exampleNames('spec-answer');
  const { store, running, dashboard, waiting } = workspace();
  const now = new Date().toISOString();
  store.appendStep({ kind: 'step', id: 'one', time: now, ended: now, seconds: 5, spec: waiting, title: 'Export', column: 'plan', agent: 'planner', harness: 'claude', attempt: 1, modelCalls: 1, outcome: 'blocked', reason: 'asked_you', traceId: 'abc' });
  store.setHumanNeeded(waiting, 'Two lines:\n*not* decided', {
    askedBy: 'planner',
    askedAt: now,
    questions: [
      { id: 'q1', text: 'Which *columns*?', kind: 'many', options: ['id_1', 'name'], answer: 'name' },
      { id: 'q2', text: 'Why?', kind: 'text' },
    ],
  });
  const traceUrl = (id: string) => `https://langfuse.example/trace/${id}`;
  dashboard.setTraceLink(() => undefined, traceUrl);
  dashboard.openSpec(waiting);
  const markdown = assertSameAnswer(running, store, waiting, traceUrl);
  for (const part of [/asked\\_you/, /\*\*Pick any:\*\* ☐/, /_Answered: name_/, /\[Open\]\(https:/]) assert.match(markdown, part);

  // A mark without questions asks what should happen next, and nobody is recorded.
  store.setHumanNeeded(waiting, 'Stuck.');
  dashboard.openSpec(waiting);
  assert.match(assertSameAnswer(running, store, waiting, traceUrl), /Asked by: not recorded/);
});

test('a file, and one that is not shown, are written as the converter prints them', () => {
  const { dir, store, running, dashboard } = workspace();
  writeFileSync(join(dir, 'docs', 'full.md'), '# Title\n\nA [link](https://example.com) and <b>html</b>.\n\n| a | b |\n| - | - |\n| 1 | 2 |\n');
  writeFileSync(join(dir, 'empty.md'), '');
  // The section of the Files tab, without the header of the app.
  const files = (actions: boolean): string => {
    const tab = renderMarkdown(surface(running, APP_SURFACE), { tab: 'Files', actions }).markdown;
    return tab
      .slice(tab.indexOf('## Files\n'))
      .split('\n')
      .filter((line) => !line.startsWith('[Customize'))
      .join('\n')
      .replace(/\n{3,}/g, '\n\n');
  };
  exampleNames('spec-file');
  const same = (written: string, actions: boolean, path: string): void => {
    assert.equal(written, files(actions), path);
    keepExample(written);
  };
  for (const path of ['docs/full.md', 'empty.md']) {
    assert.equal(dashboard.openFile(path), undefined);
    for (const actions of [false, true]) same(fileMarkdown(fileState(store, path), { actions }), actions, path);
  }
  const error = dashboard.openFile('docs/none.md')!;
  assert.ok(error);
  assert.throws(() => fileState(store, 'docs/none.md'), { message: error });
  for (const actions of [false, true]) same(fileMarkdown({ path: 'docs/none.md', error }, { actions }), actions, 'docs/none.md');
});
