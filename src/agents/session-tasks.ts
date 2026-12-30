// Delegated tasks: asking an agent or a harness session for a piece of work, and doing one as a session. A task is held
// with the claim rule of a spec and returns text to its asker. It moves no card, opens no pull request and runs no
// critic.

import { randomUUID } from 'node:crypto';
import { MAX_BODY } from '../bus/bus.ts';
import type { ClaimRecord, Delegation } from '../bus/bus.ts';
import { FailureError, refusedRequest, reportFailure } from '../core/failures.ts';
import type { Failure } from '../core/failures.ts';
import { roundSeconds } from '../core/ledger.ts';
import type { StepEntry } from '../core/ledger.ts';
import { externalUse } from '../core/usage.ts';
import { flushOutbox, outboxProblem } from '../github/outbox.ts';
import { splitIssueBody } from '../github/spec-block.ts';
import { harnessById } from './harness.ts';
import { delegatedMessage, problemMessage, rawDetail } from './problems.ts';
import type { Context } from './runtime.ts';
import type { Report } from './session-judge.ts';
import { IN_PROGRESS, connected } from './session-work.ts';

export interface TaskBrief {
  task: string;
  claim: string;
  /** When the claim ends, ISO 8601 UTC. */
  until: string;
  request: string;
  spec?: { issue: number; title: string; text: string };
  handIn: 'result';
}

/** Whether a task for the harness `to` is for a session of `harness`, the client name it connected with (`codex-mcp-client`). */
const addressed = (to: string | undefined, harness: string): boolean => {
  const [name, wanted] = [harness.toLowerCase(), to?.toLowerCase()];
  return wanted !== undefined && (name === wanted || name.startsWith(`${wanted}-`));
};

export async function delegate(context: Context, input: { request: string; spec?: string; agent?: string; harness?: string }): Promise<{ task: string }> {
  const { bus } = connected(context);
  const { request, spec, agent, harness } = input;
  if ((agent === undefined) === (harness === undefined)) throw new Error('Name exactly one of `agent` or `harness`.');
  if (harness !== undefined && !harnessById(harness)) throw new Error(`There is no harness "${harness}".`);
  if (harness !== undefined && harnessById(harness)!.kind !== 'cli') throw new Error(`No session runs on "${harness}": name the harness of a session, such as codex or claude.`);
  if (agent !== undefined) {
    const known = context.store.getAgent(agent);
    if (!known) throw new Error(`There is no agent "${agent}".`);
    if (known.external) throw new Error(`The agent "${agent}" is external, so no run starts it: delegate to a harness instead.`);
    // Asked for by name, so it is refused: a task that was asked for before the switch only waits.
    if (known.active === false) throw new FailureError(refusedRequest({ outcome: 'nothing' }, { reason: `The agent "${agent}" is switched off. Switch it on first, with the action agent.switch.` }));
  }
  const { tasks } = await bus.delegations();
  // A session can take only a task addressed to a harness: the claim on a task for an agent is a run's, which may be a
  // run of this process, with the same peer.
  if (tasks.some((task) => !task.done && task.toAgent === undefined && task.holder?.peer === bus.id)) {
    throw new Error('You hold a delegated task, and a delegated task cannot delegate again; hand it in or give it up first.');
  }
  const issue = spec === undefined ? undefined : await bus.specIssue(spec);
  const { id } = await bus.delegate({ text: request, spec: issue, toAgent: agent, toHarness: harness });
  return { task: id };
}

/**
 * The tasks that this session may take: addressed to its harness, not done, held by nobody and not asked by itself,
 * since its inbox never shows a message of its own.
 */
export async function openTasks(context: Context): Promise<Delegation[]> {
  const { bus } = connected(context);
  return (await bus.delegations()).tasks.filter((task) => !task.done && !task.holder?.live && task.from !== bus.id && addressed(task.toHarness, bus.harness));
}

export async function takeTask(context: Context, id: string): Promise<TaskBrief> {
  const { bus, github } = connected(context);
  const read = async (): Promise<{ issue: number; task: Delegation }> => {
    const { issue, tasks } = await bus.delegations();
    const task = tasks.find((candidate) => candidate.id === id);
    if (!task) throw new Error(`There is no delegated task "${id}"; agent_mut_next_work lists what you may take.`);
    if (!addressed(task.toHarness, bus.harness)) throw new Error(`Task ${id} is for ${task.toAgent ? `the agent ${task.toAgent}` : `a session of ${task.toHarness}`}.`);
    if (task.done) throw new Error(`Task ${id} is done.`);
    if (task.from === bus.id) throw new Error(`You asked for task ${id} yourself; another session has to take it.`);
    return { issue, task };
  };
  const { issue } = await read();
  const claim = await bus.take(issue, undefined, id);
  try {
    // Read again: a hand-in may have ended it between the first read and the claim.
    const { task } = await read();
    const linked = task.spec === undefined ? undefined : await github.getIssue(task.spec);
    return {
      task: id,
      claim: claim.id,
      until: new Date(claim.until).toISOString(),
      request: task.text,
      ...(linked ? { spec: { issue: linked.number, title: linked.title, text: splitIssueBody(linked.body).text } } : {}),
      handIn: 'result',
    };
  } catch (error) {
    await bus.releaseClaim(issue, claim.id, 'lost', id).catch(() => {});
    throw error;
  }
}

/** Sends the result of a task to its asker and records the step. A refused call changes nothing. */
export async function handInTask(context: Context, id: string, claim: string, result: string | undefined, report: Report): Promise<{ to: string }> {
  const { bus, github } = connected(context);
  const { store } = context;
  const started = Date.now();
  if (!result?.trim()) throw new Error(`Hand in the result of task ${id} as \`text\`.`);
  const message = `Delegated task \`${id}\` is done: ${report.summary}\n\n${result.replace(/\r\n/g, '\n')}`;
  if (message.length > MAX_BODY) throw new Error(`The result is too long: the message has ${message.length} characters; at most ${MAX_BODY} are allowed.`);

  const check = async (first: boolean): Promise<{ issue: number; record: ClaimRecord; task: Delegation }> => {
    const { issue, tasks } = await bus.delegations();
    const record = await bus.claimRecord(issue, claim, id);
    if (!record || record.peer !== bus.id) throw new Error(`${claim} is not a claim of yours on task ${id}.`);
    if (record.released) throw new Error(`The claim ${claim} of task ${id} was released by ${record.released === 'handed_in' ? 'hand_in' : 'give_up'}.`);
    if (record.takenSince) throw new Error(`The claim ${claim} of task ${id} lapsed and the task was claimed again since.`);
    if (first && (await bus.handingIn(issue, claim))) throw new Error(IN_PROGRESS);
    const task = tasks.find((candidate) => candidate.id === id);
    if (!task || task.done) throw new Error(`Task ${id} is done or gone.`);
    return { issue, record, task };
  };
  const { issue } = await check(true);
  const running = await bus.startHandIn(issue, claim);
  if (!running) throw new Error(IN_PROGRESS);
  const problem = (message: (error: unknown) => Failure) => (error: unknown): void => reportFailure(store, 'spec', message(error), `delegated task ${id}: ${rawDetail(error)}`);
  try {
    const { record, task } = await check(false);
    if (record.live) await bus.renewClaim(issue, claim, id);
    else await bus.take(issue, claim, id);
    const sent = await bus.finishDelegation(issue, task, message);
    await bus.releaseClaim(issue, claim, 'handed_in', id).catch(problem((error) => delegatedMessage('release', error)));

    await recordTask(context, issue, task, started, {
      agent: 'delegated',
      harness: record.harness,
      peer: record.peer,
      host: record.host,
      outcome: 'done',
      ...externalUse(report),
    });
    return sent;
  } finally {
    await bus.endHandIn(running).catch(problem((error) => problemMessage('The hand-in record of a delegated task could not be ended; it lapses.', error)));
  }
}

/** What the worker of a task adds to its step record. */
export type TaskWork = Pick<StepEntry, 'agent' | 'harness' | 'model' | 'peer' | 'host' | 'run' | 'outcome' | 'reason' | 'modelCalls' | 'tokens' | 'cost' | 'used'>;

/** Records the step of a delegated task, by a session or a run, and posts it. It is no round of a column. */
export async function recordTask(context: Context, issue: number, task: Delegation, started: number, work: TaskWork): Promise<void> {
  const { store } = context;
  const { github } = connected(context);
  const spec = task.spec === undefined ? undefined : store.specByIssue(task.spec);
  const ended = Date.now();
  store.appendStep({
    kind: 'step',
    id: randomUUID(),
    outbox: true,
    time: new Date(started).toISOString(),
    ended: new Date(ended).toISOString(),
    seconds: roundSeconds(ended - started),
    // Without a spec the record is posted on the issue of the task.
    spec: spec?.id ?? (task.spec === undefined ? `task:${task.id}` : `#${task.spec}`),
    ...(task.spec === undefined ? { postOn: issue } : { issue: task.spec }),
    title: spec?.title ?? `Delegated task ${task.id}`,
    column: 'delegated',
    attempt: 1,
    delegated: task.id,
    ...work,
  });
  const problem = outboxProblem('ledger', await flushOutbox(store, github));
  if (problem) store.log('ledger', `a step is not posted yet and is tried again at the next sync: ${problem}`);
}

/** Releases the claim of a task, which can then be taken again. The reason stays in the activity log of this machine. */
export async function giveUpTask(context: Context, id: string, claim: string, reason: string): Promise<void> {
  const { bus } = connected(context);
  const { issue } = await bus.delegations();
  const record = await bus.claimRecord(issue, claim, id);
  if (!record || record.peer !== bus.id) throw new Error(`${claim} is not a claim of yours on task ${id}.`);
  if (record.released || !(await bus.releaseClaim(issue, claim, 'gave_up', id))) {
    throw new Error(`The claim ${claim} of task ${id} was released already${record.released ? ` (${record.released})` : ''}.`);
  }
  context.store.log('spec', `gave up the delegated task ${id}: ${reason}`);
}
