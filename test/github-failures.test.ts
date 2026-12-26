// The public message of a failure of GitHub, in an action and in a step of the Ask box (docs/errors.md).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { githubUnreachable, refusedRequest, unexpectedFailure } from '../src/core/failures.ts';
import { githubFailure } from '../src/github/failure.ts';
import { ghError } from '../src/github/gh.ts';
import { FakeLlm, workspace } from './helpers.ts';

const nothing = { outcome: 'nothing' } as const;
const refused = refusedRequest(nothing, { reason: 'GitHub did not accept the request.' }).text;
const unreachable = githubUnreachable(nothing).text;

test('a call that GitHub refused is a refused request; one with no answer is GitHub not reachable', () => {
  for (const printed of [
    'HTTP 422: Validation Failed',
    'gh: Not Found (HTTP 404)',
    'HTTP 403: API rate limit exceeded',
    'GraphQL: Could not resolve to a Repository with the name',
    'GraphQL: octo does not have the correct permissions to execute `CreateIssue`',
    'GraphQL: Resource not accessible by personal access token (createIssue)',
    'gh: Resource not accessible by integration',
  ]) {
    assert.equal(githubFailure(ghError('gh issue create', printed, 1), nothing).text, refused, printed);
  }
  for (const printed of [
    'error connecting to api.github.com',
    'HTTP 502',
    'HTTP 401: Bad credentials',
    'To get started with GitHub CLI, please run: gh auth login',
    'GraphQL: Something went wrong while executing your query.',
  ]) {
    assert.equal(githubFailure(ghError('gh api', printed, 1), nothing).text, unreachable, printed);
  }
  assert.equal(githubFailure(new Error('spawn gh ENOENT'), nothing).text, unreachable);
});

test('a step of the Ask box that fails carries the public message, with no raw text, and one Activity entry', async (t) => {
  const serverLog: string[] = [];
  t.mock.method(process.stderr, 'write', (line: unknown) => serverLog.push(String(line)) > 0);
  for (const [error, expected] of [
    [ghError('gh api', 'HTTP 422: Validation Failed', 1), refused],
    // With no answer a write may have arrived, so nothing is claimed about what changed.
    [ghError('gh api', 'error connecting to api.github.com', 1), githubUnreachable({ outcome: 'unknown' }).text],
    [new Error('EACCES: permission denied'), unexpectedFailure(nothing).text],
  ] as const) {
    const llm = new FakeLlm([{ reply: 'Tried.', operations: [{ op: 'openSettings' }] }]);
    const { store, dashboard, surfaces, act } = workspace({ llm });
    dashboard.openSettings = () => {
      throw error;
    };
    await act('assistant.prompt', { prompt: 'open the settings' });
    assert.equal((surfaces.data('app') as { status: string }).status, `⚠ Tried. (1 step failed: ${expected})`);
    assert.equal(store.activity().filter((entry) => entry.message === expected).length, 1);
    assert.ok(store.activity().every((entry) => !entry.message.includes(error.message)));
    assert.ok(serverLog.some((line) => line.includes(error.message)));
  }
});
