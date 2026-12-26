import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NoHarnessError } from '../src/agents/harness.ts';
import { delegatedMessage, problemMessage } from '../src/agents/problems.ts';
import { LeaseLostError } from '../src/bus/bus.ts';
import { BudgetStop } from '../src/core/budget.ts';
import type { DelegatedPart, Failure } from '../src/core/failures.ts';
import { Refusal } from '../src/core/refusal.ts';
import { GitHubUnreachableError } from '../src/github/gh.ts';

const PARTS: DelegatedPart[] = ['claim', 'renewal', 'release', 'record', 'send', 'step'];

const fourParts = (message: Failure): void => {
  for (const part of [message.what, message.why, message.changed, message.next]) assert.match(part, /^[A-Z].*\.$/);
  assert.equal(message.text, [message.what, message.why, message.changed, message.next].join(' '));
};

test('each delegated failure has the four parts and hides an unknown error', () => {
  for (const part of PARTS) {
    const message = delegatedMessage(part, new Error('marker-51d0'));
    fourParts(message);
    assert.equal(message.text.includes('marker-51d0'), false);
    assert.match(message.why, /server log/);
  }
});

test("a reason of agent-mut's own stays, without the id of the task or a wrapped error", () => {
  const lost = new LeaseLostError('the claim of task d-0123456789ab was lost: it lapsed or was released');
  assert.equal(delegatedMessage('send', lost).why, 'The claim of the task was lost: it lapsed or was released.');
  assert.equal(delegatedMessage('step', new BudgetStop('run', 'run: model runs 1/1')).why, 'Budget reached, run: model runs 1/1.');
  assert.equal(delegatedMessage('step', new Refusal('raw marker-51d0', { reason: 'Agents with tools need a commit.' })).why, 'Agents with tools need a commit.');
  const none = delegatedMessage('step', new NoHarnessError('marker-51d0', 'No harness of the list can run.'));
  assert.equal(none.why, 'No harness of the list can run.');
  assert.equal(none.text.includes('marker-51d0'), false);
});

test('GitHub refused and GitHub not reachable read differently, with or without an answer', () => {
  const refused = problemMessage('The step record of #2 could not be cleared.', new Error('gh api failed: HTTP 403 marker-51d0'));
  const unreachable = problemMessage('The step record of #2 could not be cleared.', new GitHubUnreachableError('marker-51d0'));
  fourParts(refused);
  fourParts(unreachable);
  assert.equal(refused.why, 'The request was refused. GitHub did not accept the request.');
  // A write can have happened before the refused call.
  assert.equal(refused.changed, 'It is not known whether anything changed.');
  assert.equal(unreachable.why, 'GitHub could not be reached. The connection failed or GitHub did not respond.');
  assert.equal(unreachable.changed, 'It is not known whether anything changed.');
  assert.equal(`${refused.text}${unreachable.text}`.includes('marker-51d0'), false);
});
