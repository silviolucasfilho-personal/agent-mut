import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { Bus, GONE_MS } from '../src/bus/bus.ts';
import { TASK_LABEL, encodeComment, parseComment } from '../src/bus/marker.ts';
import { GitHubNotFoundError, GitHubRateLimitError, GitHubUnreachableError, parseLabelled } from '../src/github/gh.ts';
import { syncAll } from '../src/github/sync.ts';
import { Store } from '../src/core/store.ts';
import { FakeGitHub, tempProject } from './helpers.ts';

const peer = (github: FakeGitHub, id: string, agent?: string): Bus => new Bus({ github, dir: join(tempProject(), '.agent-mut'), id, harness: 'test', host: 'host', agent });

/** The specs #1 and #2, and a registered peer. */
async function repository() {
  const github = new FakeGitHub();
  for (const title of ['One', 'Two']) await github.createIssue({ title, body: `About ${title}.`, labels: ['spec'] });
  const lead = peer(github, 'p-lead', 'planner');
  await lead.refresh();
  return { github, lead };
}

const taskIssues = (github: FakeGitHub) => github.issues.filter((issue) => issue.labels.includes(TASK_LABEL));
const titles = async (bus: Bus, issue = 1): Promise<string[]> => (await bus.tasks(issue)).map((task) => task.title);

test('a split makes linked, labelled sub-issues once; another list adds tasks; task issues are no specs', async () => {
  const { github, lead } = await repository();
  const first = await lead.split(1, ['A', 'A']);
  assert.deepEqual([taskIssues(github).length, github.subIssues.get(1)], [2, first.tasks.map((task) => task.issue)]);
  const before = github.counts.writes;
  assert.deepEqual(await lead.split(1, ['A', 'A']), first);
  assert.equal(github.counts.writes, before);
  await lead.split(1, ['B']);
  assert.deepEqual(await titles(lead), ['A', 'A', 'B']);

  await lead.split(1, ['C'], 'x');
  await lead.split(2, ['D'], 'x');
  await assert.rejects(lead.split(1, ['E'], 'x'), /pass a new one/);
  await lead.split(1, ['E'], 'y');
  assert.deepEqual(await titles(lead, 2), ['D']);
  // Also when the split that used it was not committed.
  github.failAfterWrites = github.counts.writes + 1;
  await assert.rejects(lead.split(1, ['F', 'G'], 'z'), GitHubUnreachableError);
  github.failAfterWrites = Infinity;
  await assert.rejects(lead.split(1, ['H'], 'z'), /pass a new one/);
  // What is not committed is not shown.
  assert.deepEqual(await titles(lead), ['A', 'A', 'B', 'C', 'E']);

  const task = first.tasks[0]!.issue!;
  await github.editIssue(task, { addLabels: ['spec'] });
  await assert.rejects(lead.specIssue(`#${task}`), /is not a spec/);
  const store = new Store(tempProject());
  await syncAll(store, github);
  assert.equal(store.specByIssue(task), undefined);
});

test('a split that fails or loses a reply at any write yields each task once when run again', async () => {
  // Two issues, two links and the commit comment.
  for (let write = 1; write <= 5; write++) {
    for (const mode of ['failAfterWrites', 'loseReplyAt'] as const) {
      const { github, lead } = await repository();
      github[mode] = github.counts.writes + (mode === 'failAfterWrites' ? write - 1 : write);
      await assert.rejects(lead.split(1, ['A', 'B']), GitHubUnreachableError);
      github.failAfterWrites = Infinity;
      github.loseReplyAt = 0;
      await lead.split(1, ['A', 'B']);
      assert.deepEqual([taskIssues(github).length, github.subIssues.get(1)!.length, await titles(lead)], [2, 2, ['A', 'B']], `${mode} ${write}`);
    }
  }
});

test('without sub-issues the tasks are a list in the spec, and a batch keeps its form', async () => {
  const { github, lead } = await repository();
  await github.editIssue(1, { body: 'Text.\n\n<!-- agent-mut:spec\n{"version":1,"dependencies":[2]}\n-->' });
  github.noSubIssues = true;
  // The text edit and the commit comment.
  for (let write = 1; write <= 2; write++) {
    for (const mode of ['failAfterWrites', 'loseReplyAt'] as const) {
      github[mode] = github.counts.writes + (mode === 'failAfterWrites' ? write - 1 : write);
      await assert.rejects(lead.split(1, [`${mode} ${write}`]), GitHubUnreachableError);
      github.failAfterWrites = Infinity;
      github.loseReplyAt = 0;
      await lead.split(1, [`${mode} ${write}`]);
    }
  }
  assert.deepEqual(await titles(lead), ['failAfterWrites 1', 'loseReplyAt 1', 'failAfterWrites 2', 'loseReplyAt 2']);
  const body = github.issues[0]!.body;
  assert.equal(body.match(/agent-mut:task /g)!.length, 4);
  assert.match(body, /^Text\.\n\n## Split tasks\n- \[ \] [\s\S]*\n\n<!-- agent-mut:spec\n/);
  assert.equal(taskIssues(github).length, 0);

  // An interrupted list stays a list when sub-issues appear.
  github.failAfterWrites = github.counts.writes + 1;
  await assert.rejects(lead.split(1, ['late']));
  github.failAfterWrites = Infinity;
  github.noSubIssues = false;
  assert.equal((await lead.split(1, ['late'])).tasks[0]!.issue, undefined);
  assert.equal(taskIssues(github).length, 0);

  // An interrupted batch of sub-issues raises the error when they are gone.
  github.failAfterWrites = github.counts.writes + 1;
  await assert.rejects(lead.split(2, ['A', 'B']));
  github.failAfterWrites = Infinity;
  github.noSubIssues = true;
  const before = github.counts.writes;
  await assert.rejects(lead.split(2, ['A', 'B']), GitHubNotFoundError);
  assert.equal(github.counts.writes, before);
});

test('only a 404 of the probe falls back to the task list', async () => {
  const { github, lead } = await repository();
  const list = github.listSubIssues.bind(github);
  for (const error of [new GitHubUnreachableError('down'), new GitHubRateLimitError('limit'), new Error('HTTP 403')]) {
    github.listSubIssues = async () => Promise.reject(error);
    const before = github.counts.writes;
    await assert.rejects(lead.split(1, ['A']), error);
    assert.equal(github.counts.writes, before);
  }
  github.listSubIssues = list;
  github.addSubIssue = async () => Promise.reject(new GitHubNotFoundError('gh api failed: HTTP 404'));
  await assert.rejects(lead.split(1, ['A']), GitHubNotFoundError);
  assert.equal(github.issues[0]!.body, 'About One.');
});

test('of two claims of a task the earlier wins, only its claimer finishes it, and the creator gets one message', async () => {
  const { github, lead } = await repository();
  const { tasks } = await lead.split(1, ['A', 'B']);
  const [a, b] = tasks.map((task) => task.id) as [string, string];
  const one = peer(github, 'p-one');
  const two = peer(github, 'p-two');
  await two.tasks(1);

  await assert.rejects(one.updateTask(a, 'done'), /Claim task/);
  assert.deepEqual(await one.updateTask(a, 'claimed'), { changed: true });
  assert.deepEqual(await one.updateTask(a, 'claimed'), { changed: false });
  await assert.rejects(two.updateTask(a, 'claimed'), /claimed by p-one/);
  await assert.rejects(two.updateTask(a, 'done'), /claimed by p-one/);

  // `two` claims while `one` is about to: it is earlier.
  const create = github.createComment.bind(github);
  github.createComment = async (number, body) => {
    github.createComment = create;
    await two.updateTask(b, 'claimed');
    return create(number, body);
  };
  await assert.rejects(one.updateTask(b, 'claimed'), /claimed by p-two/);
  assert.deepEqual((await lead.tasks(1)).map((task) => [task.state, task.by]), [['claimed', 'p-one'], ['claimed', 'p-two']]);

  // The reply of the one write is lost: the state and the message are both there, and a retry writes nothing.
  github.loseReplyAt = github.counts.writes + 1;
  await assert.rejects(one.updateTask(a, 'done', 'All green.'), GitHubUnreachableError);
  github.loseReplyAt = 0;
  const before = github.counts.writes;
  assert.deepEqual(await one.updateTask(a, 'done'), { changed: false });
  assert.equal(github.counts.writes, before);
  await assert.rejects(one.updateTask(a, 'failed'), /is done; a final state does not change/);
  await assert.rejects(two.updateTask(a, 'claimed'), /is done/);
  await two.updateTask(b, 'failed');
  assert.deepEqual((await lead.tasks(1)).map((task) => task.state), ['done', 'failed']);
  const messages = await lead.inbox();
  assert.deepEqual(messages.map((message) => [message.to, message.from, message.body.split('\n')[0]]), [
    ['planner', 'p-one', `Task \`${a}\` of #1 is done.`],
    ['planner', 'p-two', `Task \`${b}\` of #1 is failed.`],
  ]);
  assert.match(messages[0]!.body, /All green\./);
});

test('a task of a gone peer is open again, and every task operation fails while GitHub is unreachable', async () => {
  const { github, lead } = await repository();
  const { tasks } = await lead.split(1, ['A']);
  const id = tasks[0]!.id;
  const one = peer(github, 'p-one');
  await one.updateTask(id, 'claimed');
  github.advance(GONE_MS + 60_000);
  const two = peer(github, 'p-two');
  assert.equal((await two.tasks(1))[0]!.state, 'open');
  await two.updateTask(id, 'claimed');
  await assert.rejects(one.updateTask(id, 'done'), /claimed by p-two/);

  github.unreachable = true;
  const before = github.counts.writes;
  await assert.rejects(two.tasks(1), GitHubUnreachableError);
  for (const state of ['claimed', 'done', 'failed'] as const) await assert.rejects(two.updateTask(id, state), GitHubUnreachableError);
  assert.equal(github.counts.writes, before);
  assert.equal(github.remoteComments.filter((comment) => parseComment(comment.body)?.marker.state === 'done').length, 0);
});

/** The claim comment of a task that `id` wrote. */
const claimOf = (github: FakeGitHub, id: string) =>
  github.remoteComments.find((comment) => {
    const marker = parseComment(comment.body)?.marker;
    return marker?.type === 'task' && marker.peer === id;
  })!;

test('a claim of a task that another peer claimed and finished meanwhile is refused as finished', async () => {
  const { github, lead } = await repository();
  const id = (await lead.split(1, ['A'])).tasks[0]!.id;
  const one = peer(github, 'p-one');
  const two = peer(github, 'p-two');
  await one.refresh();
  await two.refresh();

  const create = github.createComment.bind(github);
  github.createComment = async (number, body) => {
    github.createComment = create;
    await two.updateTask(id, 'claimed');
    await two.updateTask(id, 'done');
    return create(number, body);
  };
  await assert.rejects(one.updateTask(id, 'claimed'), /is done; a final state does not change/);
  assert.equal(parseComment(claimOf(github, 'p-one').body)!.marker.ended, true);
});

test('a task issue of an author without write access is ignored', async () => {
  const { github, lead } = await repository();
  const body = encodeComment('mallory', 'task of #1', { v: 1, type: 'task-issue', id: '1/r-x/1', hash: '0000000000000000' });
  // Its number is lower than that of the real task.
  const planted = await github.as('mallory').createIssue({ title: 'planted', body, labels: [TASK_LABEL] });

  const { tasks } = await lead.split(1, ['A'], 'x');
  assert.notEqual(tasks[0]!.issue, planted.number);
  assert.deepEqual(github.subIssues.get(1), [tasks[0]!.issue]);
  assert.deepEqual(await titles(lead), ['A']);
});

test('without sub-issues a request_id of an uncommitted list is not used for another list', async () => {
  const { github, lead } = await repository();
  github.noSubIssues = true;
  // The text is edited, and the commit comment fails.
  github.failAfterWrites = github.counts.writes + 1;
  await assert.rejects(lead.split(1, ['F', 'G'], 'z'), GitHubUnreachableError);
  github.failAfterWrites = Infinity;
  assert.match(github.issues[0]!.body, /agent-mut:task 1\/r-z\/2 /);

  const before = github.counts.writes;
  await assert.rejects(lead.split(1, ['H'], 'z'), /pass a new one/);
  assert.equal(github.counts.writes, before);
});

test('a lost claim of a task whose withdrawal fails does not count and is ended later, leaving the assignee', async () => {
  const { github, lead } = await repository();
  const id = (await lead.split(1, ['A'])).tasks[0]!.id;
  await github.assign(1, 'alice');
  const one = peer(github, 'p-one');
  const two = peer(github, 'p-two');
  await one.refresh();
  await two.refresh();

  const edit = github.editComment.bind(github);
  github.editComment = async (comment, body) => {
    if (body.includes('ended the claim of task')) throw new GitHubUnreachableError('down');
    return edit(comment, body);
  };
  const create = github.createComment.bind(github);
  github.createComment = async (number, body) => {
    github.createComment = create;
    await two.updateTask(id, 'claimed');
    return create(number, body);
  };
  await assert.rejects(one.updateTask(id, 'claimed'), /claimed by p-two/);
  // Without the winner's claim only the pending one is left.
  await github.deleteComment(claimOf(github, 'p-two').id);
  assert.equal(parseComment(claimOf(github, 'p-one').body)!.marker.ended, undefined);
  assert.equal((await one.tasks(1))[0]!.state, 'open');

  github.editComment = edit;
  await one.tasks(1);
  assert.equal(parseComment(claimOf(github, 'p-one').body)!.marker.ended, true);
  assert.deepEqual(github.issues[0]!.assignees, ['alice']);
});

/** Two registered peers; `during` runs once, before the first `method` call of the first one is made. */
async function atOnce(method: 'createIssue' | 'editIssue' | 'createComment', during: (github: FakeGitHub, two: Bus) => Promise<unknown>) {
  const { github, lead } = await repository();
  const two = peer(github, 'p-two');
  await two.refresh();
  const real = (github[method] as (...args: unknown[]) => Promise<unknown>).bind(github);
  Object.assign(github, {
    [method]: async (...args: unknown[]) => {
      Object.assign(github, { [method]: real });
      await during(github, two);
      return real(...args);
    },
  });
  return { github, lead };
}

/** A split of the list `['B']` with the request_id `x` that writes its tasks, and not the commit comment. */
async function uncommitted(github: FakeGitHub, two: Bus): Promise<void> {
  const create = github.createComment;
  github.createComment = async () => Promise.reject(new GitHubUnreachableError('down'));
  await assert.rejects(two.split(1, ['B'], 'x'), GitHubUnreachableError);
  github.createComment = create;
}

const commits = (github: FakeGitHub) => github.remoteComments.filter((comment) => parseComment(comment.body)?.marker.type === 'split').length;

test('a request_id that another list takes while the sub-issues are made is refused', async () => {
  const { github, lead } = await atOnce('createIssue', uncommitted);
  await assert.rejects(lead.split(1, ['A'], 'x'), /pass a new one/);
  assert.equal(commits(github), 0);
});

test('a request_id that another list takes while the task list is written is refused', async () => {
  // The other split read the text before this one wrote it, and writes over it before it is read back.
  const { github, lead } = await repository();
  github.noSubIssues = true;
  const two = peer(github, 'p-two');
  await two.refresh();
  const edit = github.editIssue.bind(github);
  github.editIssue = async (number, input) => {
    github.editIssue = edit;
    const before = github.issues[0]!.body;
    const written = await edit(number, input);
    github.issues[0]!.body = before;
    await uncommitted(github, two);
    return written;
  };
  await assert.rejects(lead.split(1, ['A'], 'x'), /pass a new one/);
  assert.equal(commits(github), 0);

  // The other split commits, and its lines are then written over.
  const other = await atOnce('editIssue', async (fake, second) => second.split(1, ['B'], 'x'));
  other.github.noSubIssues = true;
  await assert.rejects(other.lead.split(1, ['A'], 'x'), /pass a new one/);
  assert.equal(commits(other.github), 1);
});

test('the same list split twice at once shows each task once, with the lower issue number', async () => {
  // #1 and #2 are the specs and #3 is the bus issue.
  const lower = [['A', 4], ['B', 5]];
  const shown = async (bus: Bus) => (await bus.tasks(1)).map((task) => [task.title, task.issue]);

  // The other split makes its issues first: both report those.
  let other: unknown;
  const { lead } = await atOnce('createIssue', async (_github, two) => (other = await two.split(1, ['A', 'B'])));
  assert.deepEqual(await lead.split(1, ['A', 'B']), other);
  assert.deepEqual(await shown(lead), lower);

  // GitHub lists the issues of the other late, so the two commit comments differ, in either order.
  for (const method of ['createIssue', 'createComment'] as const) {
    let list!: FakeGitHub['listLabelled'];
    const late = await atOnce(method, async (github, two) => {
      list = github.listLabelled;
      // The lower numbers commit first: the first split does not see them afterwards.
      if (method === 'createIssue') await two.split(1, ['A', 'B']);
      github.listLabelled = async () => [];
      // The higher numbers commit first: the second split does not see the lower ones.
      if (method === 'createComment') {
        await two.split(1, ['A', 'B']);
        github.listLabelled = list;
      }
    });
    await late.lead.split(1, ['A', 'B']);
    late.github.listLabelled = list;
    assert.deepEqual([commits(late.github), taskIssues(late.github).length], [2, 4], method);
    assert.deepEqual(await shown(late.lead), lower, method);
  }
});

test('the list of labelled issues leaves out pull requests and names the author', () => {
  const row = { number: 3, title: 'A', body: null, labels: [{ name: TASK_LABEL }], state: 'closed', user: { login: 'bob' } };
  const found = parseLabelled(JSON.stringify([[row], [{ ...row, number: 4, pull_request: {} }]]));
  assert.deepEqual(found.map((issue) => [issue.number, issue.author, issue.state, issue.body]), [[3, 'bob', 'closed', '']]);
});
