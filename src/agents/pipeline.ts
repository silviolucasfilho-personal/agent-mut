// What follows a step, whoever did it: the answer to a failed check, the critics of the column, the move of the card
// or the "human needed" mark, and the count of the rounds. It leaves the claim of the spec to its caller.

import { criticFeedback } from '../core/critic.ts';
import type { Critique } from '../core/critic.ts';
import { DEFAULT_CRITIC_ROUNDS, checkMove, isActiveColumn, nextActiveColumn } from '../core/flow.ts';
import { cutText } from '../core/local-paths.ts';
import type { Column } from '../core/flow.ts';
import { sanitizeQuestions } from '../core/questions.ts';
import type { HumanQuestions } from '../core/questions.ts';
import type { AgentOutcome, AgentRun } from './run.ts';
import { reportFailure } from '../core/failures.ts';
import { problemMessage } from './problems.ts';
import type { Context } from './runtime.ts';
import { criticRound, criticSetup, modelCritics, movesOn, sessionCritics } from './steps/column.ts';
import type { CriticAsk, CriticSetup } from './steps/column.ts';
import { recordStep } from './step-trace.ts';

/** A step that has ended, and where its card stands. */
export interface FinishedStep {
  /** The column the step was done in. */
  column: Column;
  /** What the step did; without it the column has no agent and the card only moves on. */
  outcome?: AgentOutcome;
  /** How many rounds were used before this one. */
  rounds: number;
  /** The most rounds of review and rebuild; checks and critics have the limit of the column. */
  maxRounds: number;
  /** Who moves the card, for the record of the move. */
  actor: string;
  run?: string;
  /** Set when the critics of the column have not run on the output yet: they run one round, with this. */
  critics?: AgentRun;
  /** The verdicts of a session that ran the critics itself: they count instead of the model's. */
  verdicts?: ReadonlyMap<string, Critique>;
}

/** What happened to the card. `rounds` is the number of rounds used by now. */
export type FollowUp = { rounds: number } & (
  | { kind: 'moved'; to: Column; feedback?: string }
  | { kind: 'merged'; closing: Column }
  /** Approved but not mergeable yet: the same column's step is done again. */
  | { kind: 'again'; message: string }
  /** A check or a critic asks for changes: the card stays and the worker may try again. */
  | { kind: 'changes'; feedback: string }
  | { kind: 'human'; reason: string; questions?: HumanQuestions }
  | { kind: 'stays'; message?: string; comment?: boolean }
);

const short = (text: string, max = 300): string => (text.length > max ? `${cutText(text, max - 1)}…` : text);

/**
 * Does what follows a step and says what happened. A card that moved or waits for a person ends the step record of the
 * column, which holds what the next hand-in would be compared with.
 */
export async function followStep(context: Context, specId: string, step: FinishedStep): Promise<FollowUp> {
  const result = await follow(context, specId, step);
  await endStepRecord(context, specId, step.column, result);
  return result;
}

/** Ends the step record of the column for a card that moved or waits for a person. */
export async function endStepRecord(context: Context, specId: string, column: Column, result: FollowUp): Promise<void> {
  const { store, bus } = context;
  const issue = store.getSpec(specId)?.issue;
  if (bus && issue !== undefined && column.agent && (result.kind === 'moved' || result.kind === 'merged' || result.kind === 'human')) {
    // What happened to the card stands, also when GitHub cannot be asked.
    await bus.clearStep(issue, column.id).catch((error: unknown) => reportFailure(store, 'spec', problemMessage(`The step record of #${issue} could not be cleared.`, error), error));
  }
}

async function follow(context: Context, specId: string, step: FinishedStep): Promise<FollowUp> {
  const { store } = context;
  const { column, outcome, maxRounds } = step;
  let rounds = step.rounds;

  const human = (reason: string, questions?: HumanQuestions): FollowUp => {
    store.setHumanNeeded(specId, reason, questions);
    return { kind: 'human', reason, questions, rounds };
  };
  const move = (target: Column, feedback?: string): FollowUp => {
    const refused = moveCard(context, specId, column.id, target, step);
    return refused ? { kind: 'stays', ...refused, rounds } : { kind: 'moved', to: target, feedback, rounds };
  };

  if (outcome?.checkFailed !== undefined) {
    const limit = column.criticRounds ?? DEFAULT_CRITIC_ROUNDS;
    // The output of the command is not part of the reason: the mark is posted on the issue.
    if (rounds >= limit) return human(`the checks still fail after ${rounds} round${rounds === 1 ? '' : 's'}`);
    rounds++;
    return { kind: 'changes', feedback: outcome.checkFailed, rounds };
  }

  if (outcome) {
    // A public failure message is not cut: the card shows what the Activity log says.
    if (!outcome.ok) return human(outcome.publicFailure ? outcome.reason! : short(outcome.reason ?? 'the agent could not finish'));
    if (outcome.discarded) return { kind: 'stays', message: `the rewrite was discarded because of a conflict; the spec stays in ${column.title}`, rounds };
    // A merged spec is done: a question asked alongside the merge does not mark it again.
    if (outcome.ask && !outcome.merged) {
      const questions = outcome.questions ?? sanitizeQuestions({ question: outcome.ask });
      return human(`a person is asked: ${outcome.ask}`, questions.length > 0 ? { askedBy: column.agent!, askedAt: new Date().toISOString(), questions } : undefined);
    }
  }

  if (outcome && movesOn(outcome) && (step.verdicts || step.critics)) {
    const { verdicts, critics } = step;
    const stopped = await criticGate(context, specId, rounds, (setup) => (verdicts ? sessionCritics(verdicts) : modelCritics(context, setup, critics!, outcome)));
    if (stopped) return stopped;
  }

  if (outcome?.verdict === 'reject') {
    rounds++;
    const building = buildingColumn(context, column.id);
    if (rounds >= maxRounds || !building) {
      return human(`the review rejected the change${rounds > 1 ? ` ${rounds} times` : ''}; the last review: ${short(outcome.review ?? '')}`);
    }
    return move(building, outcome.review);
  }
  if (outcome?.verdict === 'approve' && !outcome.merged && outcome.stale) {
    // The merge step runs before every review, so reviewing again brings the moved base in; rounds count against the limit.
    rounds++;
    if (rounds < maxRounds) return { kind: 'again', message: `approved but GitHub cannot merge it; merging the base in and reviewing again (round ${rounds + 1})`, rounds };
    return human(`approved but not merged after ${rounds} rounds: ${short(outcome.reason ?? '')}`);
  }
  if (outcome?.verdict === 'approve' && !outcome.merged) {
    // Without a reviewer that may merge, or when a rule stops it, a person takes over at Review.
    return human(`approved but not merged: ${short(outcome.reason ?? 'merging is not allowed')}`);
  }
  if (outcome?.merged) {
    // The reviewing agent moved the card to the column that closes the issue.
    const closing = store.flow.columns.find((c) => c.closes);
    if (!closing) return { kind: 'stays', message: 'was merged; the flow has no column that closes the issue', comment: true, rounds };
    return { kind: 'merged', closing, rounds };
  }

  // The flow as it is now: a column may have been switched off or on while the step or its critics ran.
  const next = nextActiveColumn(store.flow, column.id);
  if (!next) return { kind: 'stays', rounds };
  if (next.closes) return human(`ready in ${column.title}: a person reviews and merges it`);
  if (next.wipLimit && store.specs().filter((s) => s.column === next.id).length >= next.wipLimit) {
    return { kind: 'stays', message: `stays in ${column.title}: ${next.title} holds its limit of ${next.wipLimit}`, rounds };
  }
  return move(next);
}

/** One round of the column's critics; returns what becomes of the card when they do not all pass. */
export async function criticGate(context: Context, specId: string, rounds: number, ask: (setup: CriticSetup) => CriticAsk): Promise<FollowUp | undefined> {
  const setup = criticSetup(context, specId);
  if (!setup) return undefined;
  const verdict = await criticRound(context, setup, rounds, ask(setup));
  if (verdict.kind === 'changes') return { kind: 'changes', feedback: criticFeedback(verdict.critic, verdict.critique), rounds: rounds + 1 };
  if (verdict.kind !== 'held') return undefined;
  const reason = verdict.outcome.reason ?? 'a critic holds the spec';
  // A spec that another session took is not marked.
  return context.store.getSpec(specId)?.humanNeeded !== undefined ? { kind: 'human', reason, rounds } : { kind: 'stays', message: reason, rounds };
}

/** The column to send a rejected change back to: the closest earlier active one whose agent is on and changes files. */
function buildingColumn(context: Context, reviewColumn: string): Column | undefined {
  const { store } = context;
  for (let i = store.flow.columns.findIndex((c) => c.id === reviewColumn) - 1; i >= 0; i--) {
    const column = store.flow.columns[i]!;
    const agent = column.agent ? store.getAgent(column.agent) : undefined;
    if (isActiveColumn(store.flow, column) && agent?.active !== false && agent?.tools.includes('edit')) return column;
  }
  return undefined;
}

/**
 * Moves the card, unless a person changed it since the caller last looked or the target is full. Returns why it was not
 * moved, and whether that is said on the issue too.
 */
export function moveCard(context: Context, specId: string, fromColumn: string, target: Column, by: { actor: string; run?: string }): { message: string; comment?: boolean } | undefined {
  const { store } = context;
  const latest = store.getSpec(specId);
  const full = target.wipLimit && store.specs().filter((s) => s.column === target.id).length >= target.wipLimit;
  if (!latest || latest.humanNeeded !== undefined || latest.column !== fromColumn || full) {
    return { message: `was not moved to ${target.title}: a person changed it, or the column is full` };
  }
  if (latest.theirs) return { message: `was not moved to ${target.title}: resolve the conflict first`, comment: true };
  // The rules of the flow apply to every worker: a refused move leaves the card where it is and says why.
  const check = checkMove(store.flow, latest, fromColumn, target.id);
  const mover = { actor: by.actor, run: by.run, metadata: { to_column: target.id } };
  if (!check.allowed) {
    void recordStep(context, latest, 'move-card', { ...mover, outcome: 'blocked', reason: check.message });
    return { message: `was not moved to ${target.title}: ${check.message}`, comment: true };
  }
  store.saveSpec({ ...latest, column: target.id, dirty: true, updatedAt: new Date().toISOString() });
  void recordStep(context, latest, 'move-card', { ...mover, outcome: 'done', log: { agent: 'spec', message: `moved "${latest.title}" to ${target.title}` } });
  return undefined;
}
