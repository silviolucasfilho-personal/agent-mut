// The build step: a column agent with `edit` changes files on a branch of its own; agent-mut commits,
// runs the project's checks for an agent with `run`, and publishes the branch only when it is allowed.

import { specLimitReached } from '../../core/budget.ts';
import { effectiveBudgets } from '../../core/flow.ts';
import type { Column } from '../../core/flow.ts';
import { checkGuardrails, effectiveGuardrails } from '../../guardrails/check.ts';
import type { AgentDef, Spec } from '../../core/store.ts';
import { checksObserver, stepMetadata, tracedPart } from '../../trace-step.ts';
import { logStep } from '../step-trace.ts';
import { homedir } from 'node:os';
import { commandText, describeCheckResults, failureFeedback, runChecks, withCheckResults } from '../checks.ts';
import type { CheckStep } from '../checks.ts';
import { Checkout, baseBranch, branchName } from '../repo.ts';
import type { AgentOutcome, AgentRun } from '../run.ts';
import { errorMessage } from '../runtime.ts';
import type { Context } from '../runtime.ts';
import { NO_SHELL, QUESTION, QUESTIONS, SPEC_IS_DATA, askOf, failed, isRecord, now, reportDenied, specPrompt, startPoint } from './shared.ts';

export const CHANGE_SCHEMA = {
  type: 'object',
  properties: {
    comment: { type: 'string', description: 'A few sentences for the team: what you changed and what a reviewer should check.' },
    questions: QUESTIONS,
    question: QUESTION,
  },
  required: ['comment'],
};

/**
 * Why a branch must stay local, or undefined when it may be published. `reasons` are the
 * guardrails' verdict on everything the branch holds, not only the last commit: a push sends the whole branch.
 */
export function publishBlock(context: Context, agent: AgentDef, reasons: string[]): string | undefined {
  if (!agent.tools.includes('publish')) return 'Publishing is not allowed for this agent, so nothing was pushed.';
  // Protected paths (workflow files run with the repository's secrets once pushed) and big changes wait for a person.
  if (reasons.length > 0) return `${reasons.join(' ')} Nothing was pushed.`;
  if (!context.github) return 'No GitHub repository is connected, so nothing was pushed.';
  return undefined;
}

/**
 * Runs the flow's checks on the committed change of an agent with the `run` tool. Returns why the
 * change must not be published (`block`: no sandbox or the checks could not run), or the command
 * that failed (`failed`); an empty answer means every command passed, or the flow declares none.
 */
async function verifyChange(context: Context, spec: Spec, agent: AgentDef, checkout: Checkout): Promise<{ block?: string; failed?: CheckStep }> {
  const { store } = context;
  // Each command is a `run-command` below `run-install` or `run-checks` in the step's trace.
  const observer = checksObserver(context.trace);
  const checked = async () => {
    if (!store.flow.checks) return { status: 'none' as const };
    try {
      return await runChecks(checkout, store.flow.checks, { lookup: context.lookup, hidden: [homedir(), store.projectDir], ...context.checks, onCommand: observer.command });
    } catch (error) {
      // Checks that throw still end their open `run-install` or `run-checks` observation, as failed.
      observer.close(errorMessage(error).slice(0, 300));
      throw error;
    } finally {
      observer.close();
    }
  };
  const result = await checked();
  if (result.status === 'none') {
    logStep(context, agent.name, `ran no checks on "${spec.title}": the flow declares none`, context.traceId);
    return {};
  }
  const latest = store.getSpec(spec.id);
  if (result.status === 'cannot') {
    logStep(context, agent.name, `did not publish "${spec.title}": ${result.reason}`, context.traceId);
    return { block: result.reason };
  }
  const section = describeCheckResults(result);
  if (latest) {
    store.saveSpec({
      ...latest,
      body: withCheckResults(latest.body, section),
      dirty: true,
      updatedAt: now(),
      pendingComments: [...latest.pendingComments, `**${agent.name}** (agent-mut agent): ran the project's checks.\n\n${section}`],
    });
  }
  logStep(context, agent.name, `ran the checks on "${spec.title}" at ${result.commit.slice(0, 7)}: ${result.passed ? 'passed' : `failed at \`${commandText(result.failed!.command)}\``}`, context.traceId);
  return result.passed ? {} : { failed: result.failed };
}

/** The agent changes files on a branch of its own. agent-mut commits, and publishes only when allowed. */
export async function changeRepository(context: Context, spec: Spec, column: Column, agent: AgentDef, run: AgentRun): Promise<AgentOutcome> {
  const { store, llm, github } = context;
  const branch = branchName(spec);
  // The parts outside the model are child observations of the step, in the order they happen.
  const onBranch = { metadata: stepMetadata({ branch }) };
  const checkout = await tracedPart(context.trace, 'checkout-branch', onBranch, async () => Checkout.open(store.projectDir, spec.id, branch, await startPoint(context, run)));
  if (checkout.restarted) logStep(context, agent.name, `restarted the stale empty branch \`${branch}\` from the current code for "${spec.title}"`, context.traceId);
  let comment: string;
  let outcome: string;
  let asked: Pick<AgentOutcome, 'ask' | 'questions'>;
  // Whether there is a pull request on GitHub for the reviewer to read.
  let ready = false;
  let denied: string[] = [];
  const commands: string[] = [];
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
        prompt: specPrompt(context, spec, column, feedback),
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
      const committed = await tracedPart(
        context.trace,
        'commit-change',
        onBranch,
        () => checkout.commit(`${spec.title}\n\n${reference}Written by the agent-mut agent "${agent.name}".\n`),
        (files) => ({ metadata: stepMetadata({ files: files.length }) }),
      );
      if (committed.length > 0) commands.push('git commit');
      // An earlier run may have left commits on the branch that were never published.
      const { files, published } = await checkout.ahead();
      if (files.length === 0) {
        outcome = 'It made no changes to the repository.';
        // No empty branch is left behind; only one that this build created is removed.
        await checkout.discard();
      } else if (committed.length === 0 && published) {
        outcome = `It made no new changes. The branch \`${branch}\` is already published.`;
        ready = true;
      } else {
        const changed =
          committed.length > 0
            ? `It changed ${committed.length} file${committed.length === 1 ? '' : 's'} on the branch \`${branch}\`.`
            : `It made no new changes; the branch \`${branch}\` holds earlier commits that were not published.`;
        // The project's checks run between the local commit and the push; a change that fails them is not published.
        const verdict: { block?: string; failed?: CheckStep } = agent.tools.includes('run') ? await verifyChange(context, spec, agent, checkout) : {};
        if (verdict.failed) {
          const command = commandText(verdict.failed.command);
          const reached = specLimitReached(store.usage(spec.id), effectiveBudgets(store.flow).spec, 'attempt');
          if (!reached && !run.signal?.aborted) {
            // A round is an attempt, counted like the attempt of a rejected review.
            store.addUsage(spec.id, { attempts: 1 });
            feedback = failureFeedback(verdict.failed);
            logStep(context, agent.name, `runs again on "${spec.title}": the check \`${command}\` failed`, context.traceId);
            commands.push('checks');
            continue;
          }
          store.setHumanNeeded(spec.id, `the check \`${command}\` failed${reached ? ` and ${reached}` : ''}`);
          outcome = `${changed} The check \`${command}\` failed${reached ? ` and the limit was reached (${reached})` : ''}, so nothing was pushed. The commit is on the local branch.`;
        } else if (verdict.block) {
          outcome = `${changed} ${verdict.block} The commit is on the local branch.`;
        } else {
          // The one check between the local commit and the push; a blocked change keeps its local branch.
          const reasons = agent.tools.includes('publish') ? checkGuardrails(await checkout.changes(), effectiveGuardrails(store.flow.guardrails)) : [];
          const blocked = publishBlock(context, agent, reasons);
          if (blocked || !github) {
            outcome = `${changed} ${blocked} The commit is on the local branch.`;
          } else {
            // A stop is honoured until the push; from there the pull request is opened, so that nothing is left half published.
            if (run.signal?.aborted) throw new Error('stopped before publishing');
            try {
              await tracedPart(context.trace, 'publish-branch', onBranch, () => checkout.push());
              commands.push('git push');
              const pullRequest = await tracedPart(
                context.trace,
                'open-pull-request',
                onBranch,
                async () =>
                  github.createPullRequest({
                    head: branch,
                    base: run.fromDefault ? await github.defaultBranch() : await baseBranch(store.projectDir, () => github.defaultBranch()),
                    title: spec.title,
                    body: [
                      spec.issue === undefined ? `This spec (${spec.id}) has no GitHub issue yet.` : `Closes #${spec.issue}.`,
                      '',
                      comment,
                      '',
                      `Opened by the agent-mut agent **${agent.name}**.`,
                    ].join('\n'),
                  }),
                (opened) => ({ output: opened.url, metadata: stepMetadata({ pull_request: /\/pull\/(\d+)/.exec(opened.url)?.[1] }) }),
              );
              commands.push('gh pr create');
              ready = true;
              outcome = `${changed} Pull request: ${pullRequest.url}`;
            } catch (error) {
              outcome = `${changed} Publishing failed (${errorMessage(error)}). The commit is on the local branch.`;
            }
          }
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
  return { ok: ready, reason: ready ? undefined : outcome, ...asked, denied, commands };
}
