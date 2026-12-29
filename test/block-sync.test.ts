import assert from 'node:assert/strict';
import { test } from 'node:test';
import { conflictData } from '../src/agents/views/data.ts';
import { HUMAN_LABEL } from '../src/core/flow.ts';
import { createDrafts } from '../web/drafts.js';
import { markOlderSave } from '../src/core/conflict.ts';
import { Store } from '../src/core/store.ts';
import type { Spec } from '../src/core/store.ts';
import type { HumanQuestions } from '../src/core/questions.ts';
import { mergeBlock } from '../src/github/block-merge.ts';
import { joinIssueBody, splitIssueBody } from '../src/github/spec-block.ts';
import type { BlockFields } from '../src/github/spec-block.ts';
import { keepMine, syncAll, takeTheirs } from '../src/github/sync.ts';
import { FakeGitHub, FakeLlm, settle, tempProject, workspace } from './helpers.ts';

const questions: HumanQuestions = {
  askedBy: 'planner',
  askedAt: '2026-01-01T00:00:00.000Z',
  questions: [
    { id: 'q1', text: 'Which provider?', kind: 'text', answer: 'Adyen' },
    { id: 'q2', text: 'Which way?', kind: 'one', options: ['a', 'b'] },
  ],
};

/** A spec that was shared once, and ways to change either side. */
async function shared(body = 'v1') {
  const store = new Store(tempProject());
  const github = new FakeGitHub();
  const { id } = store.createSpec({ title: 'Login', body });
  await syncAll(store, github);
  const number = store.getSpec(id)!.issue!;
  const spec = () => store.getSpec(id)!;
  const issue = () => github.issues.find((i) => i.number === number)!;
  const edit = (patch: Partial<Spec>) => store.saveSpec({ ...spec(), ...patch, dirty: true, updatedAt: `${Math.random()}` });
  const block = () => splitIssueBody(issue().body).block;
  const fields = (): BlockFields => {
    const found = block();
    assert.equal(found.state, 'valid');
    return found.state === 'valid' ? found.fields : {};
  };
  const remote = (next: BlockFields, text = splitIssueBody(issue().body).text) => github.editIssue(number, { body: joinIssueBody(text, next, true) });
  const sync = () => syncAll(store, github);
  const lines = (part: string) => store.activity().filter((entry) => entry.message.includes(part)).length;
  return { store, github, id, number, spec, issue, edit, block, fields, remote, sync, lines };
}

async function rebuilt(github: FakeGitHub, number: number): Promise<Spec> {
  const store = new Store(tempProject());
  await syncAll(store, github);
  return store.specByIssue(number)!;
}

test('the reason, the questions, an answer, a dependency and the completion time survive a rebuild', async () => {
  const t = await shared();
  t.store.setHumanNeeded(t.id, 'a person is asked', questions);
  t.edit({ dependencies: ['#40', 's99'] });
  await t.sync();
  assert.deepEqual(t.fields(), { humanNeeded: 'a person is asked', questions, dependencies: [40] });
  const copy = await rebuilt(t.github, t.number);
  assert.deepEqual([copy.body, copy.humanNeeded, copy.humanQuestions, copy.dependencies, copy.dirty], ['v1', 'a person is asked', questions, ['#40'], false]);
  assert.deepEqual(t.spec().dependencies, ['#40', 's99']);

  t.edit({ column: 'done' });
  await t.sync();
  const done = t.spec().completedAt!;
  assert.match(done, /^\d{4}-\d\d-\d\dT.*Z$/);
  assert.equal((await rebuilt(t.github, t.number)).completedAt, done);
});

test('local fields with no block on the issue are written at the next sync, also a converted dependency', async () => {
  const t = await shared();
  assert.equal(t.issue().body, 'v1');
  // As saved before this change: not dirty.
  t.store.saveSpec({ ...t.spec(), dependencies: ['#7'] });
  await t.sync();
  assert.deepEqual(t.fields(), { dependencies: [7] });
  assert.equal(t.spec().dirty, false);

  const target = t.store.createSpec({ title: 'Later' });
  t.edit({ dependencies: ['#7', target.id] });
  await t.sync();
  await t.sync();
  assert.deepEqual(t.fields().dependencies, [7, t.store.getSpec(target.id)!.issue!].sort((a, b) => a - b));
});

test('a change of one side reaches the other, also a removal, and sN entries stay', async () => {
  const t = await shared();
  t.edit({ dependencies: ['#7', '#8', 's99'] });
  await t.sync();
  await t.remote({ dependencies: [8, 9] });
  await t.sync();
  assert.deepEqual(t.spec().dependencies, ['#8', 's99', '#9']);
  await t.remote({});
  await t.sync();
  assert.deepEqual(t.spec().dependencies, ['s99']);
  t.edit({ dependencies: ['#5'] });
  await t.sync();
  t.edit({ dependencies: undefined });
  await t.sync();
  assert.deepEqual(t.fields(), {});
});

test('a failed push keeps the local value, and the next sync pushes it', async () => {
  const t = await shared();
  const edit = t.github.editIssue.bind(t.github);
  t.github.editIssue = async () => {
    throw new Error('HTTP 502');
  };
  t.edit({ dependencies: ['#7'] });
  await t.sync();
  t.github.editIssue = edit;
  await t.sync();
  assert.deepEqual([t.spec().dependencies, t.fields().dependencies], [['#7'], [7]]);
});

test('without a value seen before, each cell of the table holds', () => {
  const one = { humanNeeded: 'a', questions, dependencies: [1], completedAt: '2026-01-01T00:00:00.000Z' };
  const two = { humanNeeded: 'b', questions: { ...questions, askedBy: 'builder' }, dependencies: [2], completedAt: '2026-01-02T00:00:00.000Z' };
  assert.deepEqual(mergeBlock(undefined, one, {}).merged, one);
  assert.deepEqual(mergeBlock(undefined, {}, two).merged, two);
  assert.deepEqual(mergeBlock(undefined, one, one).conflicts, []);
  const both = mergeBlock(undefined, one, two);
  assert.deepEqual(both.conflicts, ['humanNeeded', 'questions']);
  assert.deepEqual(both.merged, { ...one, dependencies: [1, 2], completedAt: two.completedAt });
  assert.deepEqual(both.base, { fields: { dependencies: [2], completedAt: two.completedAt }, unknown: ['humanNeeded', 'questions'] });
  assert.deepEqual(mergeBlock(both.base, one, two).conflicts, ['humanNeeded', 'questions']);
});

async function conflicted() {
  const t = await shared();
  t.edit({ dependencies: ['#7', 's99'] });
  await t.sync();
  t.edit({ dependencies: ['#7', '#8', 's99'] });
  await t.remote({ dependencies: [9] });
  await t.sync();
  return t;
}

test('a field changed on both sides is a conflict that names it, and both choices keep sN entries', async () => {
  const mine = await conflicted();
  assert.deepEqual([mine.spec().theirs?.fields, mine.fields().dependencies, mine.spec().dependencies], [['dependencies'], [9], ['#7', '#8', 's99']]);
  await mine.sync();
  assert.deepEqual([mine.spec().theirs?.fields, mine.fields().dependencies, mine.lines('is in conflict')], [['dependencies'], [9], 1]);
  await keepMine(mine.store, mine.github, mine.id, 'alice');
  await mine.sync();
  assert.deepEqual([mine.spec().theirs, mine.fields().dependencies, mine.spec().dependencies], [undefined, [7, 8], ['#7', '#8', 's99']]);

  const theirs = await conflicted();
  await takeTheirs(theirs.store, theirs.github, theirs.id, 'alice');
  await theirs.sync();
  assert.deepEqual([theirs.spec().theirs, theirs.fields().dependencies, theirs.spec().dependencies], [undefined, [9], ['s99', '#9']]);
});

const DAMAGED = '<!-- agent-mut:spec\r\n{"version":9}\r\n-->';

async function damaged() {
  const t = await shared();
  t.edit({ dependencies: ['#7'] });
  await t.sync();
  await t.github.editIssue(t.number, { body: `from GitHub\n\n${DAMAGED}` });
  await t.sync();
  return t;
}

test('a damaged block keeps the local fields, is logged once, stays on automatic changes and is replaced by Keep mine', async () => {
  const t = await damaged();
  assert.deepEqual([t.spec().body, t.spec().dependencies, t.spec().damaged !== undefined], ['from GitHub', ['#7'], true]);
  t.store.setHumanNeeded(t.id, 'an agent asks');
  await t.sync();
  t.edit({ body: 'mine' });
  await t.sync();
  assert.equal(t.issue().body, `mine\n\n${DAMAGED}`);
  assert.equal(t.lines('is damaged'), 1);
  await keepMine(t.store, t.github, t.id, 'alice');
  assert.deepEqual([t.spec().damaged, t.fields()], [undefined, { humanNeeded: 'an agent asks', dependencies: [7] }]);
});

test('"Take theirs" with a damaged block takes the text only', async () => {
  const t = await damaged();
  t.edit({ body: 'mine' });
  await t.github.editIssue(t.number, { body: `theirs\n\n${DAMAGED}` });
  await t.sync();
  await takeTheirs(t.store, t.github, t.id, 'alice');
  assert.deepEqual([t.spec().body, t.spec().dependencies, t.spec().damaged !== undefined, t.issue().body], ['theirs', ['#7'], true, `theirs\n\n${DAMAGED}`]);
});

test('the panel offers Keep mine for a damaged block, a saved field replaces it, and the editor and a rewrite have no block', async () => {
  const github = new FakeGitHub();
  const llm = new FakeLlm([{ body: 'rewritten\n\n<!-- agent-mut:spec\n{}\n-->', comment: 'done' }]);
  const space = workspace({ github, llm });
  const { id } = space.store.createSpec({ title: 'Login', body: 'v1', column: 'spec' });
  const other = space.store.createSpec({ title: 'First' });
  await syncAll(space.store, github);
  const needed = space.store.getSpec(other.id)!.issue!;
  const issue = () => github.issues.find((i) => i.number === space.store.getSpec(id)!.issue)!;
  await github.editIssue(issue().number, { body: `v1\n\n${DAMAGED}` });
  await syncAll(space.store, github);
  await space.act('spec.open', { id });
  const editor = space.state.data('spec_editor') as any;
  assert.deepEqual([editor.spec.body, editor.spec.damaged.length], ['v1', 1]);

  await space.act('spec.save', { id, title: 'Login', dependencies: [other.id] });
  await syncAll(space.store, github);
  assert.deepEqual(splitIssueBody(issue().body).block, { state: 'valid', fields: { dependencies: [needed] } });

  await space.act('spec.run', { id });
  await settle();
  await syncAll(space.store, github);
  assert.equal(space.store.getSpec(id)!.body, 'rewritten');
  assert.doesNotMatch(llm.requests[0]!.prompt, /agent-mut:spec/);
  const { text, block } = splitIssueBody(issue().body);
  assert.equal(text, 'rewritten');
  assert.deepEqual(block.state === 'valid' && block.fields.dependencies, [needed]);
});

test('a CRLF body and a text with an unclosed fence report no change', async () => {
  const t = await shared('```\nopen');
  t.edit({ dependencies: ['#7'] });
  await t.sync();
  await t.github.editIssue(t.number, { body: t.issue().body.replace(/\n/g, '\r\n') });
  const report = await t.sync();
  assert.deepEqual([report.pulled, report.pushed, t.spec().body, t.spec().theirs], [0, 0, '```\nopen', undefined]);
});

// A conflict on the human-needed reason: neither the label nor the mark moves until a side is chosen.

const labelled = (t: Awaited<ReturnType<typeof shared>>): boolean => t.issue().labels.includes(HUMAN_LABEL);

/** A marked spec, shared with its reason. */
async function markedSpec() {
  const t = await shared();
  t.store.setHumanNeeded(t.id, 'first reason', questions);
  await t.sync();
  assert.deepEqual([t.fields().humanNeeded, labelled(t)], ['first reason', true]);
  return t;
}

/** This machine changes the reason while the mark is cleared on GitHub (label and block value removed). */
async function reasonHereClearedThere() {
  const t = await markedSpec();
  t.store.setHumanNeeded(t.id, 'my reason', questions);
  await t.github.editIssue(t.number, { body: joinIssueBody('v1', {}, true), removeLabels: [HUMAN_LABEL] });
  await t.sync();
  return t;
}

/** This machine clears the mark while the reason is changed on GitHub. */
async function clearedHereReasonThere() {
  const t = await markedSpec();
  t.store.setHumanNeeded(t.id, undefined);
  await t.remote({ ...t.fields(), humanNeeded: 'their reason' });
  await t.sync();
  return t;
}

test('reason changed here, mark cleared there: the local reason stays until a side is chosen, and each choice does what it says', async () => {
  const mine = await reasonHereClearedThere();
  assert.deepEqual([mine.spec().theirs?.fields?.includes('humanNeeded'), mine.spec().humanNeeded, mine.spec().humanQuestions, labelled(mine)], [true, 'my reason', questions, false]);
  // Another sync changes neither side.
  await mine.sync();
  assert.deepEqual([mine.spec().humanNeeded, labelled(mine), mine.fields().humanNeeded], ['my reason', false, undefined]);
  await keepMine(mine.store, mine.github, mine.id, 'alice');
  await mine.sync();
  assert.deepEqual([mine.spec().theirs, mine.spec().humanNeeded, mine.fields().humanNeeded, labelled(mine)], [undefined, 'my reason', 'my reason', true]);

  const theirs = await reasonHereClearedThere();
  await takeTheirs(theirs.store, theirs.github, theirs.id, 'alice');
  await theirs.sync();
  assert.deepEqual([theirs.spec().theirs, theirs.spec().humanNeeded, theirs.spec().humanQuestions, theirs.fields().humanNeeded, labelled(theirs)], [undefined, undefined, undefined, undefined, false]);
});

test('mark cleared here, reason changed there: the label stays until a side is chosen, and each choice does what it says', async () => {
  const theirs = await clearedHereReasonThere();
  assert.deepEqual([theirs.spec().theirs?.fields?.includes('humanNeeded'), theirs.spec().humanNeeded, labelled(theirs), theirs.fields().humanNeeded], [true, undefined, true, 'their reason']);
  await theirs.sync();
  assert.deepEqual([labelled(theirs), theirs.fields().humanNeeded], [true, 'their reason']);
  await takeTheirs(theirs.store, theirs.github, theirs.id, 'alice');
  await theirs.sync();
  assert.deepEqual([theirs.spec().theirs, theirs.spec().humanNeeded, theirs.fields().humanNeeded, labelled(theirs)], [undefined, 'their reason', 'their reason', true]);

  const mine = await clearedHereReasonThere();
  await keepMine(mine.store, mine.github, mine.id, 'alice');
  await mine.sync();
  assert.deepEqual([mine.spec().theirs, mine.spec().humanNeeded, mine.fields().humanNeeded, labelled(mine)], [undefined, undefined, undefined, false]);
});

test('a field that came into conflict after the mark was shown refuses the choice, and is then listed', async () => {
  for (const choose of [keepMine, takeTheirs]) {
    const t = await markedSpec();
    t.edit({ dependencies: ['#7'] });
    await t.sync();
    t.edit({ dependencies: ['#7', '#8'] });
    await t.remote({ ...t.fields(), dependencies: [9] });
    await t.sync();
    assert.deepEqual(t.spec().theirs?.fields, ['dependencies']);
    // Before the next sync the reason changes on both sides.
    t.store.setHumanNeeded(t.id, 'my reason', questions);
    await t.remote({ ...t.fields(), humanNeeded: 'their reason' });
    await assert.rejects(choose(t.store, t.github, t.id, 'alice'), /changed again/);
    assert.deepEqual([t.spec().theirs?.fields, t.spec().humanNeeded, t.fields().humanNeeded], [['dependencies', 'humanNeeded'], 'my reason', 'their reason']);
    assert.equal(conflictData(t.spec())[0]!.fields, 'Differs: Dependencies, Human-needed reason');
  }
});

test('"Take theirs" on a conflict of fields only keeps a local text edit that the issue did not change', async () => {
  const t = await conflicted();
  t.edit({ body: 'my text' });
  await t.sync();
  assert.equal(splitIssueBody(t.issue().body).text, 'v1');
  await takeTheirs(t.store, t.github, t.id, 'alice');
  assert.deepEqual([t.spec().body, t.spec().theirs], ['my text', undefined]);
  await t.sync();
  assert.deepEqual([splitIssueBody(t.issue().body).text, t.fields().dependencies], ['my text', [9]]);
});

test('during a conflict of fields only, a save from an editor that held an older text does not go over the newer text of the issue', async () => {
  for (const [choose, text] of [[takeTheirs, 'v2'], [keepMine, 'typed over v1']] as const) {
    const t = await conflicted();
    // Another machine edits the text; a manual sync pulls it while the panel still shows v1.
    await t.remote(t.fields(), 'v2');
    await t.sync();
    assert.deepEqual([t.spec().body, t.spec().theirs?.fields], ['v2', ['dependencies']]);
    t.store.saveSpec({ ...t.spec(), body: 'typed over v1', dirty: true, updatedAt: 'later' });
    assert.equal(markOlderSave(t.store, t.id, { title: 'Login', body: 'v1' }), true);
    // The typed text is not pushed unasked.
    await t.sync();
    assert.equal(splitIssueBody(t.issue().body).text, 'v2');
    // "Take theirs" takes v2; only "Keep mine", chosen with v2 shown as theirs, writes the typed text.
    await choose(t.store, t.github, t.id, 'alice');
    await t.sync();
    assert.deepEqual([t.spec().body, splitIssueBody(t.issue().body).text, t.spec().theirs], [text, text, undefined]);
  }
});

test('"Keep mine" on a conflict of fields only does not write the local text over a text that changed on the issue alone', async () => {
  const t = await conflicted();
  await t.remote(t.fields(), 'v2');
  // The panel is open, so automatic sync keeps the spec and the text is not pulled.
  await syncAll(t.store, t.github, { keep: (id) => id === t.id });
  assert.equal(t.spec().body, 'v1');
  await keepMine(t.store, t.github, t.id, 'alice');
  assert.deepEqual([t.spec().body, splitIssueBody(t.issue().body).text, t.fields().dependencies, t.spec().theirs], ['v2', 'v2', [7, 8], undefined]);
  await t.sync();
  assert.deepEqual([t.spec().body, splitIssueBody(t.issue().body).text, t.fields().dependencies], ['v2', 'v2', [7, 8]]);
});

/** A spec with a conflict of dependencies only, in a workspace, with its panel open. */
async function openPanel() {
  const github = new FakeGitHub();
  const space = workspace({ github });
  const { id } = space.store.createSpec({ title: 'Login', body: 'v1' });
  await syncAll(space.store, github);
  const spec = () => space.store.getSpec(id)!;
  const number = spec().issue!;
  const issue = () => github.issues.find((i) => i.number === number)!;
  space.store.saveSpec({ ...spec(), dependencies: ['#7'], dirty: true, updatedAt: 'a' });
  await syncAll(space.store, github);
  space.store.saveSpec({ ...spec(), dependencies: ['#7', '#8'], dirty: true, updatedAt: 'b' });
  await github.editIssue(number, { body: joinIssueBody('v1', { dependencies: [9] }, true) });
  await syncAll(space.store, github);
  assert.deepEqual(spec().theirs?.fields, ['dependencies']);
  await space.act('spec.open', { id });
  const editor = () => (space.state.data('spec_editor') as any).spec;
  // The text changes on the issue alone; the open panel keeps the spec, so it is not pulled.
  await github.editIssue(number, { body: joinIssueBody('v2', { dependencies: [9] }, true) });
  await syncAll(space.store, github, { keep: (kept) => kept === id });
  assert.deepEqual([spec().body, editor().body], ['v1', 'v1']);
  return { ...space, github, id, spec, issue, editor };
}

test('"Keep mine" with the panel open: an untouched editor shows the stored text, and typed text survives the reload', async () => {
  const t = await openPanel();
  const before = t.editor();
  await t.act('spec.keepMine', { id: t.id, title: 'Login', body: 'v1', loaded: { title: 'Login', body: 'v1' } });
  await settle();
  const after = t.editor();
  assert.deepEqual([t.spec().body, after.body, after.loaded.body, after.taken > (before.taken ?? 0)], ['v2', 'v2', 'v2', true]);
  // As the spec panel does: what was typed stays a draft over the new text, with what it was typed against.
  const saved = (spec: { title: string; body: string }) => ({ base: { title: spec.title, body: spec.body }, fields: { title: spec.title, body: spec.body } });
  const drafts = createDrafts({ getItem: () => null, setItem: () => {} });
  drafts.edit(`spec:${t.id}`, saved(before).base, { title: before.title, body: 'typed' });
  assert.equal(drafts.read(`spec:${t.id}`, saved(after)), false);
  const draft = drafts.get(`spec:${t.id}`)!;
  assert.deepEqual([draft.value.body, draft.base.body, drafts.status(`spec:${t.id}`, saved(after))], ['typed', 'v1', 'changed']);
});

test('"Keep mine" is refused while a dependency picked in the panel is not saved', async () => {
  const t = await openPanel();
  const other = t.store.createSpec({ title: 'Other', body: '' });
  await t.act('spec.depAdd', { id: t.id, dep: other.id });
  await t.act('spec.keepMine', { id: t.id, title: 'Login', body: 'v1', loaded: { title: 'Login', body: 'v1' } }).catch(() => undefined);
  assert.match((t.state.data('spec_editor') as any).conflictNote, /Save or drop the dependency changes first/);
  assert.deepEqual([t.spec().theirs?.fields, t.spec().body], [['dependencies'], 'v1']);
  await t.act('spec.depRemove', { id: t.id, dep: other.id });
  await t.act('spec.keepMine', { id: t.id, title: 'Login', body: 'v1', loaded: { title: 'Login', body: 'v1' } });
  assert.deepEqual([t.spec().theirs, t.spec().body], [undefined, 'v2']);
});
