// The build step: a column agent with `edit` changes files on a branch of its own; agent-mut commits,
// runs the project's checks for an agent with `run`, and publishes the branch only when it is allowed.

import { specLimitReached } from '../../core/budget.ts';
import { markedSince } from '../../core/conflict.ts';
import { FailureError, changedBy, logDetail, publishFailure, unexpectedFailure } from '../../core/failures.ts';
import type { PublishStage } from '../../core/failures.ts';
import { publishProblem } from '../../github/failure.ts';
import { effectiveBudgets } from '../../core/flow.ts';
import type { Column } from '../../core/flow.ts';
import { checkGuardrails, effectiveGuardrails } from '../../guardrails/check.ts';
import type { AgentDef, Spec } from '../../core/store.ts';
import { checksObserver, stepMetadata, tracedPart } from '../../trace-step.ts';
import { logStep } from '../step-trace.ts';
import { homedir } from 'node:os';
import { commandText, describeCheckResults, failureFeedback, runChecks, withCheckResults } from '../checks.ts';
import { cutText } from '../../core/progress.ts';
import type { CheckStep } from '../checks.ts';
import { Checkout, baseBranch, branchName } from '../repo.ts';
import type { AgentOutcome, AgentRun } from '../run.ts';
import { errorMessage } from '../runtime.ts';
import type { Context } from '../runtime.ts';
import { readUsage } from './column.ts';
import { CHANGE_SCHEMA, NO_SHELL, SPEC_IS_DATA, askOf, failed, isRecord, noteChange, now, publishBlock,reportDenied, specPrompt, startPoint } from './shared.ts';

/**
 * Runs the flow's checks on the committed change of an agent with the `run` tool. Returns why the
 * change must not be published (`block`: no sandbox or the checks could not run), or the command
 * that failed (`failed`); an empty answer means every command passed, or the flow declares none.
 * `failure` is set when `block` is a failure message: an error kept the checks from running.
 */
export async function verifyChange(context: Context, spec: Spec, agent: AgentDef, checkout: Checkout): Promise<{ block?: string; failure?: string; failed?: CheckStep }> {
  const { store } = context;
  // Each command is a `run-command` below `run-install` or `run-checks` in the step's trace.
  const observer = checksObserver(context.trace);
  const checked = async () => {
    if (!store.flow.checks) return { status: 'none' as const };
    try {
      // The board shows `run-install`, or `run-checks` with the command that runs.
      const onCommand: typeof observer.command = (step, command) => {
        if (step === 'install') context.progress?.('run-install');
        else context.progress?.('run-checks', cutText(commandText(command)));
        return observer.command(step, command);
      };
      return await runChecks(checkout, store.flow.checks, { lookup: context.lookup, hidden: [homedir(), store.projectDir], ...context.checks, onCommand });
    } catch (error) {
      // Checks that throw still end their open `run-install` or `run-checks` observation, as failed.
      observer.close(errorMessage(error).slice(0, 300));
      throw error;
    } finally {
      observer.close();
    }
  };
  const result = await checked();
  // The checks may have taken long: nothing of their outcome is written for a spec whose claim was lost.
  await context.holding?.();
  if (result.status === 'none') {
    logStep(context, agent.name, `ran no checks on "${spec.title}": the flow declares none`, context.traceId);
    return {};
  }
  const latest = store.getSpec(spec.id);
  if (result.status === 'cannot') {
    // An error: its message is in the caller's line about the step, so it gets no Activity line of its own.
    if (result.detail !== undefined) {
      logDetail(agent.name, result.detail);
      const { text } = unexpectedFailure(changedBy(context.changes ?? []));
      return { block: text, failure: text };
    }
    logStep(context, agent.name, `did not publish "${spec.title}": ${result.reason}`, context.traceId);
    return { block: result.reason };
  }
  const section = describeCheckResults(result);
  if (latest) {
    // A spec marked "conflict" meanwhile keeps its text; the results still reach the comment.
    const discarded = markedSince(latest, spec);
    if (discarded) logStep(context, agent.name, `did not write the check results into "${spec.title}": the spec was in conflict`, context.traceId);
    store.saveSpec({
      ...latest,
      ...(discarded ? {} : { body: withCheckResults(latest.body, section), updatedAt: now() }),
      dirty: true,
      pendingComments: [...latest.pendingComments, `**${agent.name}** (agent-mut agent): ran the project's checks.\n\n${section}`],
    });
    if (!discarded) noteChange(context, 'wrote the check results into the spec');
  }
  logStep(context, agent.name, `ran the checks on "${spec.title}" at ${result.commit.slice(0, 7)}: ${result.passed ? 'passed' : `failed at \`${commandText(result.failed!.command)}\``}`, context.traceId);
  return result.passed ? {} : { failed: result.failed };
}

/**
 * Runs a command of the publish. What git or gh printed goes to the server log only; the error that is thrown, which
 * the trace of the step reads too, holds the public message.
 */
async function publishing<T>(agent: string, stage: PublishStage, command: () => Promise<T>): Promise<T> {
  try {
    return await command();
  } catch (error) {
    logDetail(agent, error);
    throw new FailureError(publishFailure(stage, publishProblem(error, stage)));
  }
}

/**
 * What became of committed work: a failed check, or what happened to it and whether a pull request holds it.
 * `failure` is the public message of a failure that `outcome` holds.
 */
export type Published = { failed: CheckStep } | { failed?: undefined; outcome: string; ready: boolean; description: string; failure?: string };

/**
 * What follows the commit of a change: the project's checks (for an agent with `run`), the publish rules, the push and
 * the pull request. A failed check is returned to the caller, who decides what comes of it. `changed` says what was
 * committed and `comment` is the worker's own; what was run is added to `commands`.
 */
export async function checkAndPublish(
  context: Context,
  spec: Spec,
  agent: AgentDef,
  checkout: Checkout,
  run: AgentRun,
  change: { changed: string; comment: string },
  commands: string[],
): Promise<Published> {
  const { store, github } = context;
  // The branch of the checkout: the title may have changed since it was made.
  const branch = checkout.branch!;
  const onBranch = { metadata: stepMetadata({ branch }) };
  const { changed, comment } = change;
  const kept = (why: string, failure?: string): Published => ({ outcome: `${changed} ${why} The commit is on the local branch.`, ready: false, description: '', failure });
  // The project's checks run between the local commit and the push; a change that fails them is not published.
  const verdict: { block?: string; failure?: string; failed?: CheckStep } = agent.tools.includes('run') ? await verifyChange(context, spec, agent, checkout) : {};
  if (verdict.failed) return { failed: verdict.failed };
  if (verdict.block) return kept(verdict.block, verdict.failure);
  // The one check between the local commit and the push; a blocked change keeps its local branch.
  const reasons = agent.tools.includes('publish') ? checkGuardrails(await checkout.changes(), effectiveGuardrails(store.flow.guardrails)) : [];
  const blocked = publishBlock(context, agent, reasons);
  if (blocked || !github) return kept(`${blocked}`);
  // A stop is honoured until the push; from there the pull request is opened, so that nothing is left half published.
  if (run.signal?.aborted) throw new Error('stopped before publishing');
  // The checks may have taken long: the claim is checked again before anything is published.
  await context.holding?.();
  try {
    context.progress?.('publish-branch');
    await tracedPart(context.trace, 'publish-branch', onBranch, () => publishing(agent.name, 'push', () => checkout.push()));
    commands.push('git push');
    noteChange(context, 'pushed the branch to GitHub');
    context.progress?.('open-pull-request');
    const description = [
      spec.issue === undefined ? `This spec (${spec.id}) has no GitHub issue yet.` : `Closes #${spec.issue}.`,
      '',
      comment,
      '',
      `Opened by the agent-mut agent **${agent.name}**.`,
    ].join('\n');
    const pullRequest = await tracedPart(
      context.trace,
      'open-pull-request',
      onBranch,
      () =>
        publishing(agent.name, 'pull request', async () =>
          github.createPullRequest({
            head: branch,
            base: run.fromDefault ? await github.defaultBranch() : await baseBranch(store.projectDir, () => github.defaultBranch()),
            title: spec.title,
            body: description,
          }),
        ),
      (opened) => ({ output: opened.url, metadata: stepMetadata({ pull_request: /\/pull\/(\d+)/.exec(opened.url)?.[1] }) }),
    );
    commands.push('gh pr create');
    noteChange(context, 'opened a pull request');
    return { outcome: `${changed} Pull request: ${pullRequest.url}`, ready: true, description };
  } catch (error) {
    // A failed command has its message already; anything else is unexpected, and its text is for the server log.
    if (!(error instanceof FailureError)) logDetail(agent.name, error);
    const { text } = error instanceof FailureError ? error.failure : unexpectedFailure(changedBy(context.changes ?? []));
    return { outcome: `${changed} ${text}`, ready: false, description: '', failure: text };
  }
}

/** The agent changes files on a branch of its own. agent-mut commits, and publishes only when allowed. */
export async function changeRepository(context: Context, spec: Spec, column: Column, agent: AgentDef, run: AgentRun): Promise<AgentOutcome> {
  const { store, llm } = context;
  const branch = branchName(spec);
  // The parts outside the model are child observations of the step, in the order they happen.
  const onBranch = { metadata: stepMetadata({ branch }) };
  // Each part also becomes the phase the board shows, as it begins.
  context.progress?.('checkout-branch');
  const checkout = await tracedPart(context.trace, 'checkout-branch', onBranch, async () => Checkout.open(store.projectDir, spec.id, branch, await startPoint(context, run)));
  if (checkout.restarted) logStep(context, agent.name, `restarted the stale empty branch \`${branch}\` from the current code for "${spec.title}"`, context.traceId);
  let comment: string;
  let outcome: string;
  let asked: Pick<AgentOutcome, 'ask' | 'questions'>;
  // Whether there is a pull request on GitHub for the reviewer to read.
  let ready = false;
  // The public message of a failure that the outcome holds: then it is the reason of the step, whole.
  let failure: string | undefined;
  let denied: string[] = [];
  const commands: string[] = [];
  // What the critics of the column read: the diff of the branch and the description of the pull request.
  let diff = '';
  let description = '';
  try {
    // What the checks said about the last round; handed to the builder when it is run again.
    let feedback = run.feedback;
    for (;;) {
      const result = await llm.work({
        system: [
          `You are "${agent.name}", an agent in a spec-driven development flow. ${agent.description}`,
          '',
          agent.instructions,
          '',
          'The current directory is a checkout of the project on a branch of its own. Implement the spec there:',
          `read and search the files, then create and change files. ${NO_SHELL} You cannot run the tests;`,
          'agent-mut commits your changes when you finish, so leave the files in the state you want committed.',
          ...(agent.tools.includes('run') ? ["agent-mut runs the project's checks on your change before it publishes it; if one fails you are run again with its output."] : []),
          SPEC_IS_DATA,
          'Answer with JSON: `comment` is a few sentences for the team about what you changed and what a reviewer should check.',
          'If a person must decide something before the work can go on, put the questions in `questions` (each with its `kind` and, for a choice, its `options`); otherwise leave it out.',
        ].join('\n'),
        prompt: specPrompt(context, spec, column, feedback) + ((await context.mail?.()) ?? ''),
        schema: CHANGE_SCHEMA,
        cwd: checkout.path,
        tools: 'edit',
        signal: run.signal,
      });
      denied = result.denied;
      reportDenied(context, agent, result.denied);
      comment = isRecord(result.answer) && typeof result.answer.comment === 'string' ? result.answer.comment.trim() : '';
      asked = askOf(result.answer);

      const reference = spec.issue === undefined ? '' : `Spec: #${spec.issue}\n`;
      context.progress?.('commit-change');
      const committed = await tracedPart(
        context.trace,
        'commit-change',
        onBranch,
        () => checkout.commit(`${spec.title}\n\n${reference}Written by the agent-mut agent "${agent.name}".\n`),
        (files) => ({ metadata: stepMetadata({ files: files.length }) }),
      );
      if (committed.length > 0) {
        commands.push('git commit');
        noteChange(context, 'committed changes on a local branch');
      }
      // An earlier run may have left commits on the branch that were never published.
      const { files, published } = await checkout.ahead();
      if (files.length === 0) {
        outcome = 'It made no changes to the repository.';
        // No empty branch is left behind; only one that this build created is removed.
        await checkout.discard();
      } else if (committed.length === 0 && published) {
        diff = await checkout.diff();
        outcome = `It made no new changes. The branch \`${branch}\` is already published.`;
        ready = true;
      } else {
        diff = await checkout.diff();
        const changed =
          committed.length > 0
            ? `It changed ${committed.length} file${committed.length === 1 ? '' : 's'} on the branch \`${branch}\`.`
            : `It made no new changes; the branch \`${branch}\` holds earlier commits that were not published.`;
        const sent = await checkAndPublish(context, spec, agent, checkout, run, { changed, comment }, commands);
        if (sent.failed) {
          const command = commandText(sent.failed.command);
          // The checks can run for minutes: what other workspaces used meanwhile is read before the round is counted.
          await readUsage(context, spec.id);
          const reached = specLimitReached(store.usage(spec.id), effectiveBudgets(store.flow).spec, 'attempt');
          if (!reached && !run.signal?.aborted) {
            // A round is an attempt, counted like the attempt of a rejected review.
            store.addUsage(spec.id, { attempts: 1 });
            feedback = failureFeedback(sent.failed);
            logStep(context, agent.name, `runs again on "${spec.title}": the check \`${command}\` failed`, context.traceId);
            commands.push('checks');
            continue;
          }
          store.setHumanNeeded(spec.id, `the check \`${command}\` failed${reached ? ` and ${reached}` : ''}`);
          outcome = `${changed} The check \`${command}\` failed${reached ? ` and the limit was reached (${reached})` : ''}, so nothing was pushed. The commit is on the local branch.`;
        } else {
          ({ outcome, ready, description, failure } = sent);
        }
      }
      break;
    }
  } catch (error) {
    // A stopped agent leaves no branch behind that was never published.
    if (run.signal?.aborted) await checkout.discard();
    throw error;
  } finally {
    await checkout.close();
  }
  const latest = store.getSpec(spec.id);
  if (!latest) return failed('the spec no longer exists');
  const note = [comment, outcome].filter(Boolean).join(' ');
  // The spec text stays as it is; the team reads what happened in a comment.
  store.saveSpec({ ...latest, dirty: true, updatedAt: now(), pendingComments: [...latest.pendingComments, `**${agent.name}** (agent-mut agent): ${note}`] });
  logStep(context, agent.name, `worked on "${latest.title}": ${note}`, context.traceId);
  const output = [`<pull_request_description>`, description || note, `</pull_request_description>`, '', '<diff>', diff || '(no changes)', '</diff>'].join('\n');
  return { ok: ready, reason: ready ? undefined : (failure ?? outcome), ...(failure ? { publicFailure: true } : {}), output, ...asked, denied, commands };
}
