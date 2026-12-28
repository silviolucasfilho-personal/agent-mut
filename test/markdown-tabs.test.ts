// The Markdown written from state (src/markdown/) for the Board and the data tabs: against the stored examples, and,
// for what no example holds, against what the converter of the A2UI surface prints for the same workspace.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { renderMarkdown, surfacesOf } from '../src/a2ui/markdown.ts';
import { APP_SURFACE } from '../src/agents/dashboard.ts';
import { DEFAULT_PERIOD } from '../src/agents/views/insights.ts';
import type { Period } from '../src/agents/views/insights.ts';
import { activityState, archivedState, boardState, filesState, insightsState } from '../src/agents/views/state.ts';
import { DEFAULT_DONE_MODE } from '../src/core/doneFilter.ts';
import { DEFAULT_STEPS_FILTER, STEPS_PAGE, buildStepsView, stepsOptions } from '../src/core/stepsView.ts';
import type { StepsFilter } from '../src/core/stepsView.ts';
import { Store } from '../src/core/store.ts';
import { ViewStore, viewsDir } from '../src/core/views.ts';
import { noopLangfuse } from '../src/langfuse.ts';
import { boardMarkdown } from '../src/markdown/board.ts';
import { activityMarkdown, archivedMarkdown, dependenciesMarkdown, filesMarkdown, insightsMarkdown, stepsTabMarkdown, stepsTableMarkdown } from '../src/markdown/tabs.ts';
import type { WriteOptions } from '../src/markdown/text.ts';
import { createApp } from '../src/server.ts';
import { FakeLlm, tempProject } from './helpers.ts';
import { EXAMPLES, NOW, kept, renderFixture } from './render-fixture.ts';

process.env.TZ = 'UTC';
mock.timers.enable({ apis: ['Date'], now: NOW });

const app = (store: Store) => createApp({ store, llm: new FakeLlm(), github: undefined, langfuse: noopLangfuse });
type App = ReturnType<typeof app>;

/** What the filters of the tabs hold. */
interface Filters {
  activity: { text: string; agent?: string | undefined };
  steps: StepsFilter;
  period: Period;
}
const NO_FILTERS: Filters = { activity: { text: '' }, steps: DEFAULT_STEPS_FILTER, period: DEFAULT_PERIOD };

/** Every tab written here, as part of the whole interface. */
function written(store: Store, filters: Filters, options: WriteOptions = {}): Record<string, string> {
  const { activity, steps, period } = filters;
  return {
    Board: boardMarkdown(boardState(store, DEFAULT_DONE_MODE, Date.now()), options),
    Dependencies: dependenciesMarkdown(),
    Archived: archivedMarkdown(archivedState(store), options),
    Activity: activityMarkdown(activityState(store, activity), activity, options),
    Steps: stepsTabMarkdown(buildStepsView(store.steps(), steps, STEPS_PAGE), steps, stepsOptions(store.steps(), steps.run), options),
    Insights: insightsMarkdown(insightsState(store, period, Date.now()), options),
    Files: filesMarkdown(filesState(store), options),
  };
}

/** The section of a tab as the converter prints it from the app surface, without the Customize button. */
function converted(running: App, tab: string, actions = false): string {
  const view = surfacesOf(running.surfaces.snapshot()).find((one) => one.surfaceId === APP_SURFACE)!;
  const { markdown } = renderMarkdown(view, { tab, actions });
  return markdown
    .slice(markdown.indexOf(`## ${tab}\n`))
    .split('\n')
    .filter((line) => !line.startsWith('[Customize'))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n');
}

/** The section of a tab in its stored example: from its heading to the line that names the source. */
function stored(tab: string): string {
  const name = `tab-${tab.toLowerCase()}`;
  const text = readFileSync(join(EXAMPLES, `${name}.md`), 'utf8');
  return kept(name, text.slice(text.indexOf(`## ${tab}\n`), text.lastIndexOf('\n\n_')));
}

const examples = renderFixture();
// As a command does before it renders: the app adds what a new project lacks.
app(new Store(examples.dir));

test('the Board and the data tabs are written as their stored examples', () => {
  const store = new Store(examples.dir);
  const tabs = written(store, NO_FILTERS);
  // `render --tab steps` prints the table, not the tab's filters.
  tabs.Steps = stepsTableMarkdown(buildStepsView(store.steps(), DEFAULT_STEPS_FILTER, STEPS_PAGE));
  for (const [tab, markdown] of Object.entries(tabs)) assert.equal(markdown, stored(tab), tab);
});

/** Compares every tab with the converter's, with and without actions, under the same filters. */
function assertSameAsConverter(store: Store, filters: Filters): Record<string, string> {
  const running = app(store);
  const { dashboard } = running.runtime.context;
  dashboard.setActivityFilter(filters.activity.text, filters.activity.agent);
  dashboard.setStepsFilter(filters.steps);
  dashboard.setInsightsPeriod(filters.period);
  dashboard.listFiles();
  for (const actions of [false, true]) {
    for (const [tab, markdown] of Object.entries(written(store, filters, { actions }))) assert.equal(markdown, converted(running, tab, actions), `${tab}, actions: ${actions}`);
  }
  return written(store, filters, { actions: true });
}

test('an empty workspace is written as the converter prints it', () => {
  const dir = tempProject();
  app(new Store(dir));
  const tabs = assertSameAsConverter(new Store(dir), NO_FILTERS);
  assert.match(tabs.Archived!, /_Nothing here\._/);
  assert.match(tabs.Board!, /_empty_/);
});

test('a workspace with work is written as the converter prints it, under filters too', () => {
  const { dir, plain } = renderFixture();
  app(new Store(dir));
  const store = new Store(dir);
  const now = new Date().toISOString();
  store.saveSpec({ ...store.getSpec(plain)!, pullRequests: [{ number: 7, url: 'https://github.com/owner/project/pull/7', open: true }], assignees: ['ann', 'bob'] });
  store.setIteration({ title: 'Fix *all* the #things', startedAt: now, commit: '', branch: 'main' });
  store.setRunning(plain, true);
  store.setProgress(plain, 'builder', 'call-model', 'edit_file src/a_b.ts');
  store.saveAgent({ ...store.agents()[0]!, name: 'tester', description: 'Tests *things*', tools: ['read'], langfusePrompt: { version: 2, hash: 'h', text: 'Line one.\nLine two.' } });
  for (let n = 0; n < 65; n++) store.log('builder', `finished step_${n}`);
  store.log('builder', 'reviewed · trace abc123', 'abc123', 'cli');
  const step = { kind: 'step' as const, time: now, ended: now, seconds: 90, spec: plain, issue: 1, title: 'Login', column: 'build', harness: 'claude' as const, attempt: 1, modelCalls: 2 };
  for (let n = 0; n < 55; n++) store.appendStep({ ...step, id: `done-${n}`, agent: 'builder', outcome: 'done', run: 'run-1', tokens: { input: 1200, output: 300 }, cost: 0.5 });
  store.appendStep({ ...step, id: 'failed', agent: 'tester', outcome: 'failed', reason: 'checks failed | twice_over' });
  store.appendStep({ ...step, id: 'external', agent: 'worker', outcome: 'done', host: 'lap_top' });

  const tabs = assertSameAsConverter(store, NO_FILTERS);
  assert.match(tabs.Board!, /claimed by ann, bob .* \(`s1`\) → `spec\.open/);
  assert.match(tabs.Board!, /End iteration/);
  assert.match(tabs.Activity!, /Copy into tester[\s\S]*Show more/);
  assert.match(tabs.Steps!, /Show more → `steps\.more/);
  assert.match(tabs.Insights!, /Show steps → `steps\.focus/);

  const filtered = assertSameAsConverter(store, { activity: { text: 'review', agent: 'builder' }, steps: { spec: 'not a spec', agent: 'tester', outcome: 'failed', run: 'run-1' }, period: 'all' });
  assert.match(filtered.Activity!, /trace `abc123`/);
  assert.match(filtered.Steps!, /No step matches these filters\./);
});

test('a tab with a stored customization is written as the default view, and the file stays as it is', () => {
  const { dir } = renderFixture();
  app(new Store(dir));
  const views = new ViewStore(viewsDir(join(dir, '.agent-mut')));
  views.saveCustomization('board', [{ op: 'hide', target: 'iteration_row' }]);
  const file = join(dir, '.agent-mut', 'views', 'custom', 'board.json');
  const before = readFileSync(file, 'utf8');
  const store = new Store(dir);
  // The customization is one that shows: the converter leaves the row out.
  assert.doesNotMatch(converted(app(store), 'Board'), /\*\*Iteration:\*\*/);
  assert.equal(written(store, NO_FILTERS).Board, stored('Board'));
  assert.equal(readFileSync(file, 'utf8'), before);
});
