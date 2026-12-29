import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compare, pushedAs, seenAs } from '../src/core/conflict.ts';
import { Store } from '../src/core/store.ts';
import { keepMine, syncAll, takeTheirs } from '../src/github/sync.ts';
import { createDrafts } from '../web/drafts.js';
import { FakeGitHub, FakeLlm, settle, tempProject, workspace } from './helpers.ts';

/** A spec that was shared once. */
async function shared() {
  const store = new Store(tempProject());
  const github = new FakeGitHub();
  const { id } = store.createSpec({ title: 'Login', body: 'v1' });
  await syncAll(store, github);
  const number = store.getSpec(id)!.issue!;
  const spec = () => store.getSpec(id)!;
  const issue = () => github.issues.find((i) => i.number === number)!;
  const edit = (patch: { title?: string; body?: string }) => store.saveSpec({ ...spec(), ...patch, dirty: true, updatedAt: `${Math.random()}` });
  const lines = (part: string) => store.activity().filter((entry) => entry.message.includes(part)).length;
  return { store, github, id, number, spec, issue, edit, lines };
}

async function conflicted() {
  const t = await shared();
  t.edit({ body: 'mine' });
  await t.github.editIssue(t.number, { body: 'theirs' });
  await syncAll(t.store, t.github);
  return t;
}

test('the comparison has five outcomes, for title and body as one version', () => {
  const seen = seenAs({ title: 'A', body: 'x\ny' });
  const at = (title: string, body = 'x\ny') => ({ title, body });
  assert.equal(compare(seen, at('A'), at('A', 'x\r\ny')), 'none');
  assert.equal(compare(seen, at('A'), at('B')), 'pull');
  assert.equal(compare(seen, at('B'), at('A')), 'push');
  assert.equal(compare(seen, at('B'), at('B')), 'record');
  assert.equal(compare(seen, at('B'), at('C')), 'conflict');
  assert.equal(compare(seen, at('B'), at('A', 'z')), 'conflict');
  // GitHub stored other text than it was sent: neither side changed.
  assert.equal(compare(pushedAs(at('A', 'sent'), at('A', 'kept')), at('A', 'sent'), at('A', 'kept')), 'none');
});

test('edits on both sides overwrite neither, mark the spec once and follow the issue', async () => {
  const t = await conflicted();
  assert.deepEqual([t.spec().body, t.issue().body, t.spec().theirs?.body], ['mine', 'theirs', 'theirs']);
  await syncAll(t.store, t.github);
  assert.equal(t.lines('is in conflict'), 1);

  // Column, labels and comments still sync, without a title or body.
  await t.github.editIssue(t.number, { body: 'newer', addLabels: ['flow:plan'], removeLabels: ['flow:backlog'] });
  await syncAll(t.store, t.github);
  assert.deepEqual([t.spec().column, t.spec().body, t.spec().theirs?.body, t.issue().body], ['plan', 'mine', 'newer', 'newer']);

  // The sides become equal: the mark clears by itself.
  t.edit({ body: 'newer' });
  await syncAll(t.store, t.github);
  assert.equal(t.spec().theirs, undefined);
});

test('a reload keeps the mark, and a workspace without "last seen" records it with today\'s rule', async () => {
  const t = await conflicted();
  const loaded = new Store(t.store.projectDir).getSpec(t.id)!;
  assert.deepEqual([loaded.theirs, loaded.seen, loaded.conflicts], [t.spec().theirs, t.spec().seen, 1]);

  const old = await shared();
  old.store.saveSpec({ ...old.spec(), seen: undefined });
  await old.github.editIssue(old.number, { body: 'remote' });
  await syncAll(old.store, old.github);
  assert.deepEqual([old.spec().body, old.spec().theirs, old.spec().seen?.issue.body], ['remote', undefined, 'remote']);
});

test('text that GitHub alters is not rewritten by a later sync', async () => {
  const t = await shared();
  t.github.stored = (body) => `${body}!`;
  t.edit({ body: 'v2' });
  await syncAll(t.store, t.github);
  const updated = t.issue().updatedAt;
  await syncAll(t.store, t.github);
  assert.deepEqual([t.spec().body, t.issue().body, t.issue().updatedAt, t.spec().theirs], ['v2', 'v2!', updated, undefined]);
});

test('"Keep mine" and "Take theirs" write their side, and nothing when the issue changed again', async () => {
  const mine = await conflicted();
  await mine.github.editIssue(mine.number, { body: 'newer' });
  await assert.rejects(keepMine(mine.store, mine.github, mine.id, 'alice'), /choose again/);
  assert.deepEqual([mine.issue().body, mine.spec().theirs?.body], ['newer', 'newer']);
  await keepMine(mine.store, mine.github, mine.id, 'alice');
  assert.deepEqual([mine.issue().body, mine.spec().body, mine.spec().theirs, mine.lines('alice chose "Keep mine"')], ['mine', 'mine', undefined, 1]);
  await syncAll(mine.store, mine.github);
  assert.equal(mine.spec().theirs, undefined);
  await assert.rejects(keepMine(mine.store, mine.github, mine.id, 'alice'), /no conflict/);

  const theirs = await conflicted();
  await takeTheirs(theirs.store, theirs.github, theirs.id, 'alice');
  assert.deepEqual([theirs.spec().body, theirs.issue().body, theirs.spec().theirs, theirs.lines('alice chose "Take theirs"')], ['theirs', 'theirs', undefined, 1]);
});

test('a failed write keeps the mark', async () => {
  const t = await conflicted();
  t.github.editIssue = async () => {
    throw new Error('HTTP 502');
  };
  await assert.rejects(keepMine(t.store, t.github, t.id, 'alice'), /502/);
  assert.equal(t.spec().theirs?.body, 'theirs');
});

/** A workspace with a spec in conflict. */
async function panel() {
  const github = new FakeGitHub();
  const space = workspace({ github, llm: new FakeLlm() });
  const { id } = space.store.createSpec({ title: 'Login', body: 'v1' });
  await syncAll(space.store, github);
  const number = space.store.getSpec(id)!.issue!;
  space.store.saveSpec({ ...space.store.getSpec(id)!, title: 'Mine', dirty: true, updatedAt: 'later' });
  await github.editIssue(number, { title: 'Theirs' });
  await syncAll(space.store, github);
  await settle();
  return { ...space, github, id, number };
}

test('the card and the panel show a title conflict, moves and the agent are refused, and unsaved edits block "Take theirs"', async () => {
  const t = await panel();
  await t.act('spec.open', { id: t.id });
  const editor = t.state.data('spec_editor') as any;
  assert.deepEqual([editor.spec.conflict[0].mineTitle, editor.spec.conflict[0].theirsTitle], ['Mine', 'Theirs']);
  assert.equal((t.state.data('app') as any).board.backlog[0].state, 'conflict');

  await t.act('spec.move', { card: t.id, column: 'plan' });
  await t.act('spec.run', { id: t.id });
  assert.equal(t.store.getSpec(t.id)!.column, 'backlog');

  await t.act('spec.takeTheirs', { id: t.id, title: 'typed', body: 'v1', loaded: { title: 'Mine', body: 'v1' } });
  assert.equal(t.store.getSpec(t.id)!.title, 'Mine');
  assert.match((t.state.data('spec_editor') as any).conflictNote, /Save or discard/);

  await t.act('spec.takeTheirs', { id: t.id });
  assert.equal(t.store.getSpec(t.id)!.title, 'Theirs');

  // An editor that still holds the older text saves what was typed, marked: nothing is pushed over theirs.
  await t.act('spec.save', { id: t.id, title: 'Typed', body: 'v1', loaded: { title: 'Mine', body: 'v1' } });
  await syncAll(t.store, t.github);
  assert.deepEqual([t.store.getSpec(t.id)!.title, t.github.issues.find((i) => i.number === t.number)!.title, t.store.getSpec(t.id)!.theirs?.title], ['Typed', 'Theirs', 'Theirs']);
});

test('the spec panel keeps typed text when "Take theirs" changes the stored text', () => {
  const saved = (title: string, body: string) => ({ base: { title, body }, fields: { title, body } });
  const drafts = createDrafts({ getItem: () => null, setItem: () => {} });
  drafts.edit('spec:s1', saved('A', 'v1').base, { title: 'A', body: 'typed' });
  assert.equal(drafts.read('spec:s1', saved('B', 'v2')), false);
  assert.deepEqual([drafts.get('spec:s1')!.value.body, drafts.get('spec:s1')!.base.body, drafts.status('spec:s1', saved('B', 'v2'))], ['typed', 'v1', 'changed']);
  // A draft that says what is stored now is none any more, so the panel shows the stored text.
  assert.equal(drafts.read('spec:s1', saved('A', 'typed')), true);
  assert.equal(drafts.get('spec:s1'), undefined);
});

test('a rewrite that ends after its spec was in conflict is discarded', async () => {
  const github = new FakeGitHub();
  let finish = (_answer: unknown): void => {};
  const llm = new FakeLlm();
  llm.json = () => new Promise((resolve) => (finish = resolve));
  const space = workspace({ github, llm });
  const { id } = space.store.createSpec({ title: 'Login', body: 'v1', column: 'spec' });
  await syncAll(space.store, github);
  await space.act('spec.run', { id });
  await settle();

  space.store.saveSpec({ ...space.store.getSpec(id)!, body: 'mine', dirty: true, updatedAt: 'later' });
  await github.editIssue(space.store.getSpec(id)!.issue!, { body: 'theirs' });
  await syncAll(space.store, github);
  await keepMine(space.store, github, id, 'alice');
  finish({ body: 'rewritten', comment: 'done' });
  await settle();

  assert.equal(space.store.getSpec(id)!.body, 'mine');
  assert.ok(space.store.activity().some((entry) => entry.message.startsWith('discarded its rewrite')));
});

const move = (t: Awaited<ReturnType<typeof shared>>, from: string, to: string) => t.github.editIssue(t.number, { addLabels: [`flow:${to}`], removeLabels: [`flow:${from}`] });
const columnLabels = (t: Awaited<ReturnType<typeof shared>>) => t.issue().labels.filter((label) => label.startsWith('flow:'));

test('a move on GitHub is pulled, not reverted, when the local text is unshared and conflicts', async () => {
  const t = await shared();
  t.edit({ body: 'mine' });
  await t.github.editIssue(t.number, { body: 'theirs' });
  await move(t, 'backlog', 'plan');
  await syncAll(t.store, t.github);
  assert.deepEqual([t.spec().column, columnLabels(t), t.spec().body, t.issue().body, t.spec().theirs?.body], ['plan', ['flow:plan'], 'mine', 'theirs', 'theirs']);
});

test('a marked spec that is dirty again for a comment does not revert a later move or mark made on GitHub', async () => {
  const t = await conflicted();
  t.store.saveSpec({ ...t.spec(), pendingComments: ['**builder** (agent-mut agent): a note'], dirty: true, updatedAt: 'later' });
  await move(t, 'backlog', 'plan');
  await t.github.editIssue(t.number, { addLabels: ['human needed'] });
  await syncAll(t.store, t.github);
  assert.deepEqual([t.spec().column, columnLabels(t), t.issue().labels.includes('human needed'), t.spec().humanNeeded !== undefined], ['plan', ['flow:plan'], true, true]);
  assert.deepEqual([t.spec().body, t.issue().body, t.spec().pendingComments], ['mine', 'theirs', []]);
  assert.ok(t.github.comments.some((comment) => comment.body.includes('a note')));
});

test('a local edit is pushed and a move made on GitHub in the meantime is kept', async () => {
  const t = await shared();
  t.edit({ body: 'mine' });
  await move(t, 'backlog', 'plan');
  await syncAll(t.store, t.github);
  assert.deepEqual([t.spec().column, columnLabels(t), t.issue().body, t.spec().theirs], ['plan', ['flow:plan'], 'mine', undefined]);
});

test('a move or an archive made here is still pushed while the text conflicts', async () => {
  const moved = await shared();
  moved.store.saveSpec({ ...moved.spec(), body: 'mine', column: 'plan', dirty: true, updatedAt: 'later' });
  await moved.github.editIssue(moved.number, { body: 'theirs' });
  await syncAll(moved.store, moved.github);
  assert.deepEqual([moved.spec().column, columnLabels(moved), moved.issue().body, moved.spec().theirs?.body], ['plan', ['flow:plan'], 'theirs', 'theirs']);

  const archived = await conflicted();
  archived.store.saveSpec({ ...archived.spec(), archived: true, dirty: true, updatedAt: 'later' });
  await syncAll(archived.store, archived.github);
  assert.deepEqual([archived.issue().state, archived.issue().stateReason, archived.issue().body], ['closed', 'not_planned', 'theirs']);
});

test('"Take theirs" takes the newest version when the issue changed again', async () => {
  const t = await conflicted();
  await t.github.editIssue(t.number, { title: 'Newer', body: 'newer' });
  await syncAll(t.store, t.github);
  await takeTheirs(t.store, t.github, t.id, 'alice');
  assert.deepEqual([t.spec().title, t.spec().body, t.spec().theirs], ['Newer', 'newer', undefined]);
  await syncAll(t.store, t.github);
  assert.deepEqual([t.issue().title, t.issue().body], ['Newer', 'newer']);
});

test('spec.keepMine through the registry writes the local text to the issue', async () => {
  const t = await panel();
  await t.act('spec.keepMine', { id: t.id });
  await settle();
  assert.deepEqual([t.github.issues.find((i) => i.number === t.number)!.title, t.store.getSpec(t.id)!.theirs], ['Mine', undefined]);
});

test('a failed push leaves "last seen" as it was, and the next sync pushes', async () => {
  const t = await shared();
  const seen = t.spec().seen;
  t.edit({ body: 'mine' });
  const editIssue = t.github.editIssue.bind(t.github);
  t.github.editIssue = async () => {
    throw new Error('HTTP 502');
  };
  await syncAll(t.store, t.github);
  assert.deepEqual([t.spec().seen, t.spec().dirty, t.issue().body], [seen, true, 'v1']);
  t.github.editIssue = editIssue;
  await syncAll(t.store, t.github);
  assert.deepEqual([t.issue().body, t.spec().theirs], ['mine', undefined]);
});

test('a pull held back by an open editor is a conflict once the text is edited here, with or without a "last seen"', async () => {
  for (const withSeen of [true, false]) {
    const t = await shared();
    if (!withSeen) t.store.saveSpec({ ...t.spec(), seen: undefined });
    await t.github.editIssue(t.number, { body: 'theirs' });
    await syncAll(t.store, t.github, { keep: () => true });
    assert.deepEqual([t.spec().body, t.spec().theirs], ['v1', undefined]);

    t.edit({ body: 'mine' });
    await syncAll(t.store, t.github);
    assert.deepEqual([t.spec().body, t.issue().body, t.spec().theirs?.body], ['mine', 'theirs', 'theirs'], `with a last seen: ${withSeen}`);
  }
});

test('without a "last seen", a first push that failed is pushed next, and is a conflict when the issue changed in between', async () => {
  for (const remoteEdit of [false, true]) {
    const t = await shared();
    t.store.saveSpec({ ...t.spec(), seen: undefined });
    t.edit({ body: 'mine' });
    const editIssue = t.github.editIssue.bind(t.github);
    t.github.editIssue = async () => {
      throw new Error('HTTP 502');
    };
    await syncAll(t.store, t.github);
    t.github.editIssue = editIssue;
    assert.deepEqual([t.issue().body, t.spec().dirty], ['v1', true]);

    if (remoteEdit) await t.github.editIssue(t.number, { body: 'theirs' });
    await syncAll(t.store, t.github);
    assert.deepEqual([t.issue().body, t.spec().theirs?.body], remoteEdit ? ['theirs', 'theirs'] : ['mine', undefined]);
  }
});

test('an edit made while a push or "Keep mine" is in flight stays unshared and is pushed next', async () => {
  const during = async (t: Awaited<ReturnType<typeof shared>>, action: () => Promise<unknown>) => {
    const editIssue = t.github.editIssue.bind(t.github);
    let once = true;
    t.github.editIssue = async (number, patch) => {
      const stored = await editIssue(number, patch);
      if (once && patch.body !== undefined) t.edit({ body: 'typed meanwhile' });
      once = false;
      return stored;
    };
    await action();
    t.github.editIssue = editIssue;
  };

  const pushed = await shared();
  pushed.edit({ body: 'mine' });
  await during(pushed, () => syncAll(pushed.store, pushed.github));
  assert.deepEqual([pushed.issue().body, pushed.spec().body, pushed.spec().dirty], ['mine', 'typed meanwhile', true]);
  await syncAll(pushed.store, pushed.github);
  assert.deepEqual([pushed.issue().body, pushed.spec().theirs], ['typed meanwhile', undefined]);

  const kept = await conflicted();
  await during(kept, () => keepMine(kept.store, kept.github, kept.id, 'alice'));
  assert.deepEqual([kept.issue().body, kept.spec().body, kept.spec().dirty, kept.spec().theirs], ['mine', 'typed meanwhile', true, undefined]);
  await syncAll(kept.store, kept.github);
  assert.deepEqual([kept.issue().body, kept.spec().theirs], ['typed meanwhile', undefined]);
});

test('a failed re-read keeps the mark and writes nothing, for both choices', async () => {
  for (const choose of [keepMine, takeTheirs]) {
    const t = await conflicted();
    const at = t.issue().updatedAt;
    t.github.getIssue = async () => {
      throw new Error('HTTP 502');
    };
    await assert.rejects(choose(t.store, t.github, t.id, 'alice'), /502/);
    assert.deepEqual([t.spec().body, t.issue().body, t.spec().theirs?.body, t.issue().updatedAt], ['mine', 'theirs', 'theirs', at]);
  }
});

test('the same edit on both sides writes neither side and marks nothing', async () => {
  const t = await shared();
  t.edit({ title: 'Sign in', body: 'v2' });
  await t.github.editIssue(t.number, { title: 'Sign in', body: 'v2' });
  const at = t.issue().updatedAt;
  await syncAll(t.store, t.github);
  assert.deepEqual([t.spec().body, t.spec().theirs, t.issue().updatedAt, t.lines('is in conflict')], ['v2', undefined, at, 0]);
  assert.equal(t.spec().seen?.issue.body, 'v2');
});

test('a spec imported from an issue and then edited on both sides is a conflict', async () => {
  const github = new FakeGitHub();
  const origin = new Store(tempProject());
  origin.createSpec({ title: 'Login', body: 'v1' });
  await syncAll(origin, github);

  const store = new Store(tempProject());
  await syncAll(store, github);
  const spec = () => store.specs()[0]!;
  const issue = github.issues.find((i) => i.number === spec().issue)!;
  store.saveSpec({ ...spec(), body: 'mine', dirty: true, updatedAt: 'later' });
  await github.editIssue(issue.number, { body: 'theirs' });
  await syncAll(store, github);
  assert.deepEqual([spec().body, issue.body, spec().theirs?.body], ['mine', 'theirs', 'theirs']);
});

test('a move of a spec in conflict is refused with the reason, and "Take theirs" is refused over an unsaved column or dependency', async () => {
  const t = await panel();
  await t.act('spec.open', { id: t.id });
  await t.act('spec.move', { card: t.id, column: 'plan' }).catch(() => undefined);
  assert.equal(t.store.getSpec(t.id)!.column, 'backlog');
  assert.match(JSON.stringify(t.state.data('app')), /Resolve the conflict first \(Keep mine or Take theirs\)/);

  await t.act('spec.takeTheirs', { id: t.id, title: 'Mine', body: 'v1', loaded: { title: 'Mine', body: 'v1' }, column: ['plan'] }).catch(() => undefined);
  assert.equal(t.store.getSpec(t.id)!.title, 'Mine');
  assert.match((t.state.data('spec_editor') as any).conflictNote, /Save or discard/);

  const other = t.store.createSpec({ title: 'Other', body: '' });
  await t.act('spec.depAdd', { id: t.id, dep: other.id });
  await t.act('spec.takeTheirs', { id: t.id, title: 'Mine', body: 'v1', loaded: { title: 'Mine', body: 'v1' }, column: ['backlog'] }).catch(() => undefined);
  assert.equal(t.store.getSpec(t.id)!.title, 'Mine');

  await t.act('spec.depRemove', { id: t.id, dep: other.id });
  await t.act('spec.takeTheirs', { id: t.id, title: 'Mine', body: 'v1', loaded: { title: 'Mine', body: 'v1' }, column: ['backlog'] });
  assert.equal(t.store.getSpec(t.id)!.title, 'Theirs');
});

test('without a "last seen", a move on GitHub is pulled but unshared text is never pulled over', async () => {
  const t = await shared();
  assert.ok(t.spec().seenRest);
  t.store.saveSpec({ ...t.spec(), seen: undefined, body: 'mine', dirty: true, updatedAt: 'later' });
  await t.github.editIssue(t.number, { body: 'theirs' });
  await move(t, 'backlog', 'plan');
  const editIssue = t.github.editIssue.bind(t.github);
  t.github.editIssue = async () => {
    throw new Error('HTTP 502');
  };
  await syncAll(t.store, t.github);
  t.github.editIssue = editIssue;
  assert.deepEqual([t.spec().column, t.spec().body, t.spec().dirty, t.issue().body], ['plan', 'mine', true, 'theirs']);
});

test('a save from an older editor that was not typed in keeps the stored text and adds no mark', async () => {
  const github = new FakeGitHub();
  const space = workspace({ github, llm: new FakeLlm() });
  const { id } = space.store.createSpec({ title: 'Login', body: 'v1' });
  await syncAll(space.store, github);
  // An agent rewrote the text after the panel loaded it.
  space.store.saveSpec({ ...space.store.getSpec(id)!, body: 'v2 by an agent', dirty: true, updatedAt: 'later' });
  await space.act('spec.open', { id });
  await space.act('spec.save', { id, title: 'Login', body: 'v1', loaded: { title: 'Login', body: 'v1' } });
  assert.deepEqual([space.store.getSpec(id)!.body, space.store.getSpec(id)!.theirs], ['v2 by an agent', undefined]);
});
