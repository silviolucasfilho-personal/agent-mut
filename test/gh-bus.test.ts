import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GhCli, GitHubNotFoundError, GitHubRateLimitError, GitHubUnreachableError, ghError } from '../src/github/gh.ts';
import type { RunResult } from '../src/github/gh.ts';
import { FakeGitHub } from './helpers.ts';

test('the fake answers 304 for unchanged comments, loses replies and fails after N writes', async () => {
  const github = new FakeGitHub();
  const { number } = await github.createIssue({ title: 'A', body: '', labels: [] });
  await github.createComment(number, 'one');
  const first = await github.readComments({});
  assert.equal((await github.readComments({ etag: first.etag })).notModified, true);
  github.loseReplyAt = github.counts.writes + 1;
  await assert.rejects(github.createComment(number, 'two'), GitHubUnreachableError);
  assert.equal((await github.readComments({ etag: first.etag })).comments.length, 2);
  github.failAfterWrites = github.counts.writes;
  await assert.rejects(github.createComment(number, 'three'), GitHubUnreachableError);
  assert.equal(github.remoteComments.length, 2);
  github.failAfterWrites = Infinity;
  // Deleting a comment twice is "not found", and takes no other comment with it.
  const gone = await github.createComment(number, 'gone');
  await github.deleteComment(gone.id);
  await assert.rejects(github.deleteComment(gone.id), GitHubNotFoundError);
  assert.deepEqual(github.remoteComments.map((c) => c.body), ['one', 'two']);
  github.noSubIssues = true;
  await assert.rejects(github.listSubIssues(number), GitHubNotFoundError);
});

test('gh reads comments conditionally across pages, and tells its errors apart', async () => {
  const calls: string[][] = [];
  const answers: RunResult[] = [];
  const gh = new GhCli('owner/project', async (_command, args) => (calls.push(args), answers.shift()!));
  const head = 'HTTP/2.0 200 OK\r\nDate: Thu, 01 Jan 2026 00:00:00 GMT\r\nEtag: "a"\r\n';
  const row = (id: number) => JSON.stringify([{ id, issue_url: 'https://api.github.com/repos/owner/project/issues/7', user: { login: 'alice' }, body: 'b' }]);
  const later = head.replace('00:00:00 GMT', '00:00:09 GMT');
  answers.push({ code: 0, stderr: '', stdout: `${head}Link: <https://api.github.com/next>; rel="next"\r\n\r\n${row(1)}` }, { code: 0, stderr: '', stdout: `${later}\r\n${row(2)}` });
  const paged = await gh.readComments({ since: '2026-01-01T00:00:00.000Z' });
  assert.deepEqual(paged.comments.map((c) => [c.id, c.issue]), [[1, 7], [2, 7]]);
  assert.equal(paged.etag, undefined);
  // The time of the first page, not of the last.
  assert.equal(paged.now, '2026-01-01T00:00:00.000Z');
  assert.equal(calls[0]!.at(-1), 'repos/owner/project/issues/comments?per_page=100&sort=updated&direction=asc&since=2026-01-01T00%3A00%3A00.000Z');
  assert.equal(calls[1]!.at(-1), 'https://api.github.com/next');
  answers.push({ code: 1, stderr: 'gh: HTTP 304', stdout: 'HTTP/2.0 304 Not Modified\r\nDate: Thu, 01 Jan 2026 00:00:01 GMT\r\n\r\n' });
  const same = await gh.readComments({ issue: 7, etag: '"a"' });
  assert.deepEqual([same.notModified, same.now], [true, '2026-01-01T00:00:01.000Z']);
  assert.deepEqual(calls[2], ['api', '-i', '-H', 'If-None-Match: "a"', 'repos/owner/project/issues/7/comments?per_page=100']);
  assert.ok(ghError('gh api', 'HTTP 403: API rate limit exceeded', 1) instanceof GitHubRateLimitError);
  assert.ok(ghError('gh api', 'error connecting to api.github.com', 1) instanceof GitHubUnreachableError);
  assert.ok(ghError('gh api', 'gh: Not Found (HTTP 404)', 1) instanceof GitHubNotFoundError);
  assert.ok(ghError('gh api', 'dial tcp: lookup api.github.com: could not resolve host', 1) instanceof GitHubUnreachableError);
  // Something that does not exist is not a GitHub that is down.
  const missing = ghError('gh pr view', 'GraphQL: Could not resolve to a PullRequest with the number of 9. (repository.pullRequest)', 1);
  assert.ok(!(missing instanceof GitHubUnreachableError));
  // Nor when its name reads like a network failure.
  for (const text of ["GraphQL: Could not resolve to a Repository with the name 'acme/session-timeout'.", "could not add label: 'unreachable' not found", 'HTTP 422: Validation Failed (https://api.github.com/repos/acme/timeout/labels)']) {
    assert.ok(!(ghError('gh', text, 1) instanceof GitHubUnreachableError), text);
  }
  for (const text of ['dial tcp 140.82.112.6:443: i/o timeout', 'net/http: TLS handshake timeout', 'connect: network is unreachable']) {
    assert.ok(ghError('gh', text, 1) instanceof GitHubUnreachableError, text);
  }
  // A full single page keeps no ETag: comment 101 lands on a second page and leaves the first unchanged.
  const full = JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ id: i + 1, user: { login: 'alice' }, body: 'b' })));
  answers.push({ code: 0, stderr: '', stdout: `${head}\r\n${full}` }, { code: 0, stderr: '', stdout: `${head}\r\n${row(1)}` });
  assert.equal((await gh.readComments({ issue: 7 })).etag, undefined);
  assert.equal((await gh.readComments({ issue: 7 })).etag, '"a"');
});

test('gh writes, edits and deletes a comment and links a sub-issue by its database id', async () => {
  const calls: Array<{ args: string[]; input?: string }> = [];
  const answers: string[] = [];
  const gh = new GhCli('owner/project', async (_command, args, options) => (calls.push({ args, input: options?.input }), { code: 0, stderr: '', stdout: answers.shift() ?? '' }));
  const comment = JSON.stringify({ id: 5, user: { login: 'alice' }, body: 'hello', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:01Z' });
  answers.push(comment, comment, '', '8\n9\n', '4242\n', '');
  const made = await gh.createComment(7, 'hello');
  assert.deepEqual([made.id, made.author, made.body, made.updatedAt], [5, 'alice', 'hello', '2026-01-01T00:00:01Z']);
  assert.equal((await gh.editComment(5, 'again')).id, 5);
  await gh.deleteComment(5);
  assert.deepEqual(await gh.listSubIssues(7), [8, 9]);
  await gh.addSubIssue(7, 9);
  assert.deepEqual(calls, [
    { args: ['api', '-X', 'POST', 'repos/owner/project/issues/7/comments', '--input', '-'], input: '{"body":"hello"}' },
    { args: ['api', '-X', 'PATCH', 'repos/owner/project/issues/comments/5', '--input', '-'], input: '{"body":"again"}' },
    { args: ['api', '-X', 'DELETE', 'repos/owner/project/issues/comments/5'], input: undefined },
    { args: ['api', 'repos/owner/project/issues/7/sub_issues?per_page=100', '--paginate', '--jq', '.[].number'], input: undefined },
    { args: ['api', 'repos/owner/project/issues/9', '--jq', '.id'], input: undefined },
    { args: ['api', '-X', 'POST', 'repos/owner/project/issues/7/sub_issues', '--input', '-'], input: '{"sub_issue_id":4242}' },
  ]);
});
