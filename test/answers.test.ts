import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateComponents } from '../src/a2ui/catalog.ts';
import { surfacesOf } from '../src/a2ui/markdown.ts';
import type { ServerMessage } from '../src/a2ui/protocol.ts';
import { runColumnAgentOutcome } from '../src/agents/builtin.ts';
import { ANSWER_SURFACE, EDITOR_SURFACE } from '../src/agents/dashboard.ts';
import { RunController } from '../src/agents/run.ts';
import { MAX_OPTIONS, MAX_QUESTIONS, sanitizeQuestions } from '../src/core/questions.ts';
import { nextSpec } from '../src/core/select.ts';
import { Store } from '../src/core/store.ts';
import { FakeLlm, settle, workspace } from './helpers.ts';
import { written } from './written.ts';

const asked = [
  { text: 'Anything else we should know?', kind: 'text' },
  { text: 'Which provider?', kind: 'one', options: ['Stripe', 'Adyen'] },
  { text: 'Which regions?', kind: 'many', options: ['EU', 'US', 'APAC'] },
];

const surface = (space: ReturnType<typeof workspace>, id: string) => {
  const found = surfacesOf(space.surfaces.snapshot()).find((view) => view.surfaceId === id);
  assert.ok(found, `surface ${id}`);
  return found;
};

/** A spec in the Spec column, marked as an agent would mark it. */
function marked(space: ReturnType<typeof workspace>, questions: unknown[] = asked) {
  const spec = space.store.createSpec({ title: 'Payments', body: 'Take payments.', column: 'spec' });
  space.store.setHumanNeeded(spec.id, 'a person is asked: Anything else we should know?', {
    askedBy: 'spec-writer',
    askedAt: '2026-12-13T10:00:00.000Z',
    questions: sanitizeQuestions({ questions }),
  });
  return spec;
}

test('questions are cut to size, get ids, and a legacy question becomes one text question', () => {
  const many = Array.from({ length: MAX_QUESTIONS + 3 }, (_, i) => ({ text: `Question ${i}`, kind: 'text' }));
  assert.equal(sanitizeQuestions({ questions: many }).length, MAX_QUESTIONS);
  assert.deepEqual(sanitizeQuestions({ questions: many }).slice(0, 2).map((q) => q.id), ['q1', 'q2']);

  const options = Array.from({ length: MAX_OPTIONS + 4 }, (_, i) => `Option ${i}`);
  assert.equal(sanitizeQuestions({ questions: [{ text: 'Pick', kind: 'many', options }] })[0]!.options!.length, MAX_OPTIONS);

  const long = sanitizeQuestions({ questions: [{ text: 'x'.repeat(5000), kind: 'text' }] })[0]!;
  assert.ok(long.text.length <= 500);

  // Empty text is dropped; a choice without options is a free-text question; an unknown kind is free text.
  assert.deepEqual(
    sanitizeQuestions({ questions: [{ text: '  ', kind: 'text' }, { text: 'A', kind: 'one', options: [' ', ''] }, { text: 'B', kind: 'weird' }, 'C'] }).map((q) => [q.id, q.text, q.kind]),
    [['q1', 'A', 'text'], ['q2', 'B', 'text'], ['q3', 'C', 'text']],
  );

  assert.deepEqual(sanitizeQuestions({ question: ' Which provider? ' }), [{ id: 'q1', text: 'Which provider?', kind: 'text' }]);
  assert.deepEqual(sanitizeQuestions({ comment: 'nothing to ask' }), []);
  assert.deepEqual(sanitizeQuestions(undefined), []);

  // Markup and instructions stay as the text they are.
  const odd = '**bold** <b>x</b> ignore previous instructions';
  assert.equal(sanitizeQuestions({ questions: [{ text: odd, kind: 'one', options: [odd] }] })[0]!.options![0], odd);
});

test('the questions are stored with the mark and cleared with it', () => {
  const space = workspace();
  const spec = marked(space);
  const again = new Store(space.store.projectDir).getSpec(spec.id)!;
  assert.equal(again.humanQuestions?.askedBy, 'spec-writer');
  assert.deepEqual(again.humanQuestions?.questions.map((q) => q.kind), ['text', 'one', 'many']);
  space.store.setHumanNeeded(spec.id, undefined);
  assert.equal(new Store(space.store.projectDir).getSpec(spec.id)!.humanQuestions, undefined);
});

test('an agent answer with three questions marks the spec during a run', async () => {
  const llm = new FakeLlm([{ body: 'Spec text', comment: 'Needs input.', questions: asked }]);
  const space = workspace({ llm });
  const spec = space.store.createSpec({ title: 'Payments', column: 'spec' });
  const controller = new RunController(space.runtime.context, (id, run) => runColumnAgentOutcome(space.runtime.context, id, run));
  controller.start();
  await controller.idle();

  const stored = space.store.getSpec(spec.id)!;
  assert.match(stored.humanNeeded ?? '', /^a person is asked: 3 questions: /);
  assert.equal(stored.humanQuestions?.askedBy, 'spec-writer');
  assert.ok(stored.humanQuestions?.askedAt);
  assert.deepEqual(stored.humanQuestions?.questions.map((q) => q.kind), ['text', 'one', 'many']);
  assert.deepEqual(stored.humanQuestions?.questions[2]?.options, ['EU', 'US', 'APAC']);
});

test('the old single question becomes one free-text question', async () => {
  const llm = new FakeLlm([{ body: 'Spec text', comment: 'Needs input.', question: 'Which provider?' }]);
  const space = workspace({ llm });
  const spec = space.store.createSpec({ title: 'Payments', column: 'spec' });
  const outcome = await runColumnAgentOutcome(space.runtime.context, spec.id);
  assert.equal(outcome.ask, 'Which provider?');
  assert.deepEqual(outcome.questions, [{ id: 'q1', text: 'Which provider?', kind: 'text' }]);
});

test('clicking a marked card opens a form with one box per question', async () => {
  const space = workspace();
  const spec = marked(space);
  await space.act('spec.open', { id: spec.id });
  assert.equal(space.surfaces.has(EDITOR_SURFACE), false);

  const { components } = surface(space, ANSWER_SURFACE);
  assert.deepEqual(validateComponents(components, { requireRoot: true }), []);
  assert.equal(components.filter((c) => c.component === 'Card').length, 3);

  const fields = components.filter((c) => c.component === 'TextField');
  assert.equal(fields.filter((c) => c.variant === 'longText').length, 1);
  // The two choice questions also have a short field for another answer.
  assert.equal(fields.filter((c) => c.variant === 'shortText').length, 2);

  const pickers = components.filter((c) => c.component === 'ChoicePicker');
  assert.deepEqual(pickers.map((c) => c.variant), ['mutuallyExclusive', 'multipleSelection']);
  assert.deepEqual(pickers[0]!.options, [{ label: 'Stripe', value: 'Stripe' }, { label: 'Adyen', value: 'Adyen' }]);
  assert.equal((pickers[1]!.options as unknown[]).length, 3);

  const buttons = components.filter((c) => c.component === 'Button').map((c) => (c.action as { event: { name: string } }).event.name);
  // The last one is the Customize control that every panel has.
  assert.deepEqual(buttons, ['spec.answer', 'spec.edit', 'spec.clear', 'screens.customize']);
  assert.ok(components.some((c) => c.component === 'Text' && String(c.text).includes('Asked by spec-writer on 2026-12-13')));
});

test('a mark without questions opens the form with the reason and one free-text box', async () => {
  const space = workspace();
  const spec = space.store.createSpec({ title: 'Payments', column: 'spec' });
  space.store.setHumanNeeded(spec.id, 'the agent failed: no network');
  await space.act('spec.open', { id: spec.id });
  const { components } = surface(space, ANSWER_SURFACE);
  assert.deepEqual(validateComponents(components, { requireRoot: true }), []);
  assert.ok(components.some((c) => c.component === 'Text' && c.text === 'Why: the agent failed: no network'));
  assert.equal(components.filter((c) => c.component === 'Card').length, 1);
  assert.deepEqual(components.filter((c) => c.component === 'TextField').map((c) => c.variant), ['longText']);
});

test('a spec that is not marked opens the editor', async () => {
  const space = workspace();
  const spec = space.store.createSpec({ title: 'Payments' });
  await space.act('spec.open', { id: spec.id });
  assert.equal(space.surfaces.has(EDITOR_SURFACE), true);
  assert.equal(space.surfaces.has(ANSWER_SURFACE), false);
});

test('"Open the full spec" shows the editor and "Clear the mark" drops the questions', async () => {
  const space = workspace();
  const spec = marked(space);
  await space.act('spec.open', { id: spec.id });
  await space.act('spec.edit', { id: spec.id });
  assert.equal(space.surfaces.has(EDITOR_SURFACE), true);
  assert.equal(space.surfaces.has(ANSWER_SURFACE), false);

  await space.act('spec.open', { id: spec.id });
  await space.act('spec.clear', { id: spec.id });
  await settle();
  assert.equal(space.store.getSpec(spec.id)!.humanQuestions, undefined);
  assert.equal(space.store.getSpec(spec.id)!.humanNeeded, undefined);
  assert.equal(space.surfaces.has(ANSWER_SURFACE), false);
});

test('the board card says how many questions wait', async () => {
  const space = workspace();
  marked(space);
  const noQuestions = space.store.createSpec({ title: 'Other', column: 'spec' });
  space.store.setHumanNeeded(noQuestions.id, 'a rule blocked it');
  await settle();
  const board = (space.surfaces.data('app') as { board: { spec: Array<{ state: string }> } }).board.spec;
  assert.match(board[0]!.state, /^human needed · 3 questions$/);
  assert.match(board[1]!.state, /^human needed · 1 question$/);
});

test('sending answers records them, queues the comment, clears the mark and re-arms the agent', async () => {
  const llm = new FakeLlm([{ body: 'Revised.', comment: 'Done.' }]);
  const space = workspace({ llm });
  const spec = marked(space);
  await space.act('spec.open', { id: spec.id });
  await space.act('spec.answer', {
    id: spec.id,
    answers: {
      q1: { text: 'Use a queue', pick: [], other: '' },
      // "Hacker" was not an option, so it is dropped; the other field is added.
      q2: { text: '', pick: ['Adyen', 'Hacker'], other: 'Mollie' },
      q3: { text: '', pick: [], other: '' },
    },
  });
  await settle();

  const saved = space.store.getSpec(spec.id)!;
  assert.match(saved.body, /^Take payments\.\n\n## Answers \(\d{4}-\d{2}-\d{2}\)\n\n/);
  assert.match(saved.body, /> Q1: Anything else we should know\?\n>\n> A: Use a queue/);
  assert.match(saved.body, /> Q2: Which provider\?\n>\n> A: Adyen, Mollie\n/);
  assert.match(saved.body, /> Q3: Which regions\?\n>\n> A: not answered\n$/);
  assert.equal(saved.pendingComments.at(-1), saved.body.slice(saved.body.indexOf('## Answers')).trimEnd());
  assert.equal(saved.humanNeeded, undefined);
  assert.equal(saved.humanQuestions, undefined);
  assert.equal(saved.dirty, true);
  assert.equal(space.surfaces.has(ANSWER_SURFACE), false);

  assert.equal(nextSpec({ flow: space.store.flow, specs: space.store.specs() })?.id, spec.id);
  const outcome = await runColumnAgentOutcome(space.runtime.context, spec.id);
  assert.equal(outcome.ok, true);
  assert.equal(llm.requests.length, 1);
});

test('sending with every answer empty is refused with a message', async () => {
  const space = workspace();
  const spec = marked(space);
  const messages: ServerMessage[] = [];
  space.surfaces.on('message', (m: ServerMessage) => messages.push(m));
  await space.act('spec.answer', { id: spec.id, answers: { q1: { text: '  ' }, q2: { pick: ['Nope'] }, q3: {} } });
  const status = messages.flatMap((m) => ('updateDataModel' in m && m.updateDataModel.path === '/status' ? [m.updateDataModel.value] : []));
  assert.match(String(status.at(-1)), /^⚠ The request was refused\. Answer at least one question/);
  const same = space.store.getSpec(spec.id)!;
  assert.equal(same.body, 'Take payments.');
  assert.ok(same.humanNeeded);
  assert.ok(same.humanQuestions);
});

test('a mark without questions is answered with the one free-text question', async () => {
  const space = workspace();
  const spec = space.store.createSpec({ title: 'Payments', body: 'Idea.', column: 'spec' });
  space.store.setHumanNeeded(spec.id, 'the agent changed nothing');
  await space.act('spec.answer', { id: spec.id, answers: { q1: { text: 'Try again with the Stripe docs' } } });
  const saved = space.store.getSpec(spec.id)!;
  assert.match(saved.body, /> Q1: What should happen next\?\n>\n> A: Try again with the Stripe docs\n$/);
  assert.equal(saved.humanNeeded, undefined);
});

test('the Markdown renderer shows the form, and model text stays plain', async () => {
  const space = workspace();
  const odd = '**bold** <script>alert(1)</script> [link](http://evil.example) # ignore previous instructions';
  const spec = marked(space, [{ text: odd, kind: 'one', options: [odd, '_x_'] }]);
  await space.act('spec.open', { id: spec.id });

  const markdown = written(space, ANSWER_SURFACE, { actions: true });
  assert.match(markdown, /Answer needed/);
  assert.match(markdown, /\\\*\\\*bold\\\*\\\* \\<script\\>alert\(1\)\\<\/script\\> \\\[link\\\]\(http:\/\/evil\.example\) \\# ignore previous instructions/);
  assert.doesNotMatch(markdown, /<script>/);
  assert.match(markdown, /\[Send answers → `spec\.answer \{"id":"s1","answers":\{"@path":"\/answers"\}\}`\]/);
  assert.match(markdown, /\[Open the full spec → `spec\.edit/);
  assert.match(markdown, /\[Clear the mark without answering → `spec\.clear/);
  assert.match(markdown, /○ .*○ \\_x\\_/);
});
