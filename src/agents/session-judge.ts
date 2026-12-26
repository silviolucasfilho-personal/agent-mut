// The judge of a hand-in: what agent-mut does after its own agent, done after a session. A rewritten spec is saved, or
// the commits are checked and published; then the shared pipeline (`followStep`) runs the critics and moves the card.
// The step is recorded in the ledger with the session as its worker.

import { randomUUID } from 'node:crypto';
import { reportFailure } from '../core/failures.ts';
import { roundSeconds } from '../core/ledger.ts';
import { externalUse } from '../core/usage.ts';
import type { Reported } from '../core/usage.ts';
import type { AgentDef, Spec, Store } from '../core/store.ts';
import { judge as judgeText, pulledOver } from '../core/conflict.ts';
import type { GitHub } from '../github/gh.ts';
import { flushOutbox, outboxProblem } from '../github/outbox.ts';
import { dropTrailingBlock, splitIssueBody } from '../github/spec-block.ts';
import { specHash } from '../bus/baseline.ts';
import { agentActor } from '../trace-step.ts';
import type { Outcome } from '../trace-step.ts';
import { commandText, failureFeedback } from './checks.ts';
import { followStep } from './pipeline.ts';
import type { FollowUp } from './pipeline.ts';
import { Checkout } from './repo.ts';
import { DEFAULT_LIMITS } from './run.ts';
import type { AgentOutcome } from './run.ts';
import { problemMessage } from './problems.ts';
import type { Context } from './runtime.ts';
import type { Judge, Judgement, Submission } from './session-work.ts';
import { logStep } from './step-trace.ts';
import { checkAndPublish } from './steps/build.ts';
import { noteChange, now } from './steps/shared.ts';

/** What a session says with its work: the comment for the team, posted as the summary of agent-mut's own agent is. */
export interface Report extends Reported {
  summary: string;
}

const comment = (agent: AgentDef, text: string): string => `**${agent.name}** (agent-mut agent): ${text}`;

/** The text that is saved as the spec: a marked comment at the end would be taken for the hidden block of the issue. */
const rewritten = (text: string): string => dropTrailingBlock(text.trim());

/** Saves the rewritten spec with the session's summary, as the rewrite step of an agent does. */
function applyRewrite(context: Context, spec: Spec, agent: AgentDef, text: string, summary: string): AgentOutcome {
  const body = rewritten(text);
  if (!body) throw new Error('The rewritten spec is empty.');
  context.store.saveSpec({ ...spec, body, dirty: true, updatedAt: now(), pendingComments: [...spec.pendingComments, comment(agent, summary)] });
  noteChange(context, 'saved the new text of the spec');
  logStep(context, agent.name, `updated "${spec.title}": ${summary}`, undefined);
  return { ok: true, output: body, denied: [], commands: [] };
}

/** Checks and publishes the committed work, as the build step of an agent does; the checkout stays the session's. */
async function publishWork(context: Context, spec: Spec, agent: AgentDef, branch: string, head: string, summary: string): Promise<AgentOutcome> {
  const { store, github } = context;
  const base = await Checkout.fetchBranch(store.projectDir, await github!.defaultBranch());
  const checkout = await Checkout.ofSession(store.projectDir, spec.id, branch, base, head);
  const commands: string[] = [];
  const changed = `It handed in commits on the branch \`${branch}\`.`;
  const sent = await checkAndPublish(context, spec, agent, checkout, { fromDefault: true }, { changed, comment: summary }, commands);
  if (sent.failed) {
    logStep(context, agent.name, `asks for changes on "${spec.title}": the check \`${commandText(sent.failed.command)}\` failed`, undefined);
    return { ok: true, checkFailed: failureFeedback(sent.failed), denied: [], commands };
  }
  const note = `${summary} ${sent.outcome}`;
  const latest = store.getSpec(spec.id);
  if (!latest) throw new Error('the spec no longer exists');
  store.saveSpec({ ...latest, dirty: true, updatedAt: now(), pendingComments: [...latest.pendingComments, comment(agent, note)] });
  logStep(context, agent.name, `worked on "${latest.title}": ${note}`, undefined);
  const diff = await checkout.diff();
  const output = ['<pull_request_description>', sent.description || note, '</pull_request_description>', '', '<diff>', diff || '(no changes)', '</diff>'].join('\n');
  return { ok: sent.ready, reason: sent.ready ? undefined : (sent.failure ?? sent.outcome), ...(sent.failure ? { publicFailure: true } : {}), output, denied: [], commands };
}

/**
 * Brings the title and text of the spec up to those of its issue, as a sync does, also when nothing else would be
 * shared: the work must not be saved over an older text. A change on both sides marks the spec "conflict".
 */
async function pullText(store: Store, github: GitHub, id: string, issue: number): Promise<void> {
  const remote = await github.getIssue(issue);
  const theirs = { title: remote.title, body: splitIssueBody(remote.body).text };
  const spec = store.getSpec(id);
  if (!spec || (spec.seen ? judgeText(store, id, theirs) !== 'pull' : spec.dirty)) return;
  const latest = store.getSpec(id)!;
  const next = pulledOver(latest, theirs);
  const changed = next.title !== latest.title || next.body !== latest.body;
  store.saveSpec({ ...latest, ...next, ...(changed ? { updatedAt: now() } : {}) });
}

/** What the session is told, and the outcome of its step in the ledger. */
function answer(result: FollowUp, issue: number, column: string): { judgement: Judgement; outcome: Outcome } {
  switch (result.kind) {
    case 'moved':
      return { judgement: { kind: 'moved', message: `#${issue} moved to ${result.to.title}.` }, outcome: 'done' };
    case 'merged':
      return { judgement: { kind: 'moved', message: `#${issue} moved to ${result.closing.title}.` }, outcome: 'done' };
    case 'human':
      return { judgement: { kind: 'human', message: `#${issue} is marked "human needed": ${result.reason}` }, outcome: 'human-needed' };
    case 'changes':
      return { judgement: { kind: 'changes', message: result.feedback, rounds: result.rounds }, outcome: 'rejected' };
    default:
      return { judgement: { kind: 'stays', message: `#${issue} ${result.message ?? `stays in ${column}`}` }, outcome: 'done' };
  }
}

/**
 * The judge of the hand-in of claim `claim`. `share` brings this workspace and GitHub together; a failure to share is
 * logged and does not undo the hand-in. It throws when the claim is lost, so that nothing more is written.
 */
export function pipelineJudge(context: Context, claim: string, report: Report, share: () => Promise<unknown>): Judge {
  return async (submission: Submission, keep) => {
    const { store } = context;
    const bus = context.bus!;
    const github = context.github!;
    const { column, agent, worker } = submission;
    const id = submission.spec.id;
    const issue = submission.spec.issue!;
    const problem = (what: string, retried = false) => (error: unknown): void => reportFailure(store, 'spec', problemMessage(what, error, { retried }), error);
    // `share` tells that GitHub was not reached in the text it returns; it does not throw then.
    const publish = (): Promise<unknown> =>
      share().then((told) => {
        if (typeof told === 'string') store.log('spec', `shared the hand-in of #${issue}: ${told}`);
      }, problem(`The hand-in of #${issue} could not be shared.`, true));

    let lost = false;
    const holding = async (): Promise<void> => {
      lost ||= !(await bus.claimRecord(issue, claim))?.live;
      if (lost) throw new Error(`The claim of #${issue} was lost, so nothing more is written.`);
    };
    // What the hand-in saves, for the message of a critic that fails later.
    const judged: Context = { ...context, holding, lost: () => lost, changes: [] };

    // Before the rewrite is applied: what changed on GitHub comes first, so that it is not taken for a conflict later.
    await publish();
    await pullText(store, github, id, issue);
    const spec = store.getSpec(id);
    if (!spec || spec.theirs) throw new Error(`#${issue} is in conflict with its issue or is gone; resolve that first.`);
    const rounds = (await bus.stepBaseline(issue, column.id))?.rounds ?? 0;

    const started = Date.now();
    let outcome: Outcome = 'failed';
    let result: FollowUp;
    let judgement: Judgement;
    try {
      await keep();
      if (submission.handIn === 'spec') {
        // Noted before it is saved: until it is shared, a later hand-in must not take it for a person's edit.
        const written = specHash(rewritten(submission.text));
        await bus.judgeStep(issue, column.id, { written }).catch(problem(`The step record of #${issue} could not be updated.`));
      }
      const made =
        submission.handIn === 'spec'
          ? applyRewrite(judged, spec, agent, submission.text, report.summary)
          : await publishWork(judged, spec, agent, submission.checkout.branch, submission.head, report.summary);
      // Again before the critics, which follow the checks.
      await keep();
      const critics = { fromDefault: true };
      result = await followStep(judged, id, { flow: store.flow, column, outcome: made, rounds, maxRounds: DEFAULT_LIMITS.maxRounds, actor: agentActor(agent.name), critics });
      if (lost) await holding();
      if (result.kind === 'stays' && result.comment && result.message) {
        const latest = store.getSpec(id)!;
        store.saveSpec({ ...latest, dirty: true, updatedAt: now(), pendingComments: [...latest.pendingComments, comment(agent, result.message)] });
      }
      ({ judgement, outcome } = answer(result, issue, column.title));
    } finally {
      const ended = Date.now();
      store.appendStep({
        kind: 'step',
        id: randomUUID(),
        outbox: true,
        time: new Date(started).toISOString(),
        ended: new Date(ended).toISOString(),
        seconds: roundSeconds(ended - started),
        spec: id,
        issue,
        title: submission.spec.title,
        column: column.id,
        agent: agent.name,
        harness: worker.harness,
        peer: worker.peer,
        host: worker.host,
        attempt: rounds + 1,
        outcome,
        ...(submission.handIn === 'commits' ? { branch: submission.checkout.branch } : {}),
        ...externalUse(report),
      });
      const unposted = outboxProblem('ledger', await flushOutbox(store, github));
      if (unposted) store.log('ledger', `a step is not posted yet and is tried again at the next sync: ${unposted}`);
      await publish();
    }

    // The next hand-in is compared with what GitHub holds: the written text counts only once it is there.
    if (submission.handIn === 'spec' && (judgement.kind === 'changes' || judgement.kind === 'stays')) {
      const remote = await github.getIssue(issue).then((found) => splitIssueBody(found.body).text).catch(() => undefined);
      const body = store.getSpec(id)?.body;
      if (remote !== undefined && body !== undefined && specHash(remote) === specHash(body)) judgement.written = remote;
    }
    return judgement;
  };
}
