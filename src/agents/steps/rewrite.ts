// The rewrite step: a column agent with no tools, or with `read`, returns the whole updated spec,
// and agent-mut saves it with the agent's comment for the team.

import { markedSince } from '../../core/conflict.ts';
import { FailureError, unreadableAnswer } from '../../core/failures.ts';
import type { Column } from '../../core/flow.ts';
import type { AgentDef, Spec } from '../../core/store.ts';
import { dropTrailingBlock } from '../../github/spec-block.ts';
import { logStep } from '../step-trace.ts';
import { Checkout } from '../repo.ts';
import type { AgentOutcome, AgentRun } from '../run.ts';
import type { Context } from '../runtime.ts';
import { NO_SHELL, QUESTION, QUESTIONS, SPEC_IS_DATA, askOf, failed, isRecord, noteChange, now, reportDenied,specPrompt, startPoint } from './shared.ts';

const REWRITE_SCHEMA = {
  type: 'object',
  properties: {
    body: { type: 'string', description: 'The complete updated spec in Markdown.' },
    comment: { type: 'string', description: 'One or two sentences for the team about what changed.' },
    questions: QUESTIONS,
    question: QUESTION,
  },
  required: ['body', 'comment'],
};

/** The agent rewrites the spec; with the `read` tool it can look at the repository first. */
export async function rewriteSpec(context: Context, spec: Spec, column: Column, agent: AgentDef, run: AgentRun): Promise<AgentOutcome> {
  const { store, llm } = context;
  const reads = agent.tools.includes('read');
  let denied: string[] = [];
  const request = {
    system: [
      `You are "${agent.name}", an agent in a spec-driven development flow. ${agent.description}`,
      '',
      agent.instructions,
      '',
      ...(reads ? [`The current directory is a checkout of the project. You can read and search its files, and nothing else. ${NO_SHELL}`] : []),
      SPEC_IS_DATA,
      'Answer with JSON: `body` is the complete updated spec in Markdown (the whole text, not a diff) and',
      '`comment` is one or two sentences for the team about what you changed.',
      'If a person must decide something before the work can go on, put the questions in `questions` (each with its `kind` and, for a choice, its `options`); otherwise leave it out.',
    ].join('\n'),
    prompt: specPrompt(context, spec, column, run.feedback) + ((await context.mail?.()) ?? ''),
    schema: REWRITE_SCHEMA,
    signal: run.signal,
  };
  let answer: unknown;
  if (reads) {
    const checkout = await Checkout.open(store.projectDir, spec.id, undefined, await startPoint(context, run));
    try {
      const result = await llm.work({ ...request, cwd: checkout.path, tools: 'read' });
      answer = result.answer;
      denied = result.denied;
      reportDenied(context, agent, result.denied);
    } finally {
      await checkout.close();
    }
  } else {
    answer = await llm.json(request);
  }
  // A marked comment at the end would be taken for the hidden block of the issue.
  const body = isRecord(answer) && typeof answer.body === 'string' ? dropTrailingBlock(answer.body.trim()) : '';
  const comment = isRecord(answer) && typeof answer.comment === 'string' ? answer.comment.trim() : '';
  if (!body) throw new FailureError(unreadableAnswer({ outcome: 'nothing' }), 'the agent returned an empty spec');
  const latest = store.getSpec(spec.id);
  if (!latest) return failed('the spec no longer exists');
  // A spec marked "conflict" meanwhile keeps its text, also when the conflict is resolved by now.
  const discarded = markedSince(latest, spec);
  const note = discarded ? 'its rewrite was not applied, because the spec was in conflict with its issue.' : comment || 'updated the spec.';
  store.saveSpec({
    ...latest,
    ...(discarded ? {} : { body, updatedAt: now() }),
    dirty: true,
    pendingComments: [...latest.pendingComments, `**${agent.name}** (agent-mut agent): ${note}`],
  });
  if (!discarded) noteChange(context, 'saved the new text of the spec');
  logStep(context, agent.name, discarded ?`discarded its rewrite of "${latest.title}": the spec was in conflict` : `updated "${latest.title}": ${comment}`, context.traceId);
  return { ok: true, output: body, ...askOf(answer), ...(discarded ? { discarded } : {}), denied, commands: [] };
}
