// The questions an agent puts to a person when a spec is marked "human needed".
// They come from a model, so everything is cut to size and kept as plain text.

import { cutText } from './local-paths.ts';

export type QuestionKind = 'text' | 'one' | 'many';

export interface HumanQuestion {
  id: string;
  text: string;
  kind: QuestionKind;
  /** The choices of a `one` or `many` question. */
  options?: string[];
  /** The answer, when there is one. Only stored questions carry it: an agent's input never sets it. */
  answer?: string;
}

/** What was asked, by whom and when. Stored with the mark on the spec. */
export interface HumanQuestions {
  askedBy: string;
  askedAt: string;
  questions: HumanQuestion[];
}

export const MAX_QUESTIONS = 8;
export const MAX_OPTIONS = 8;
export const MAX_QUESTION_LENGTH = 500;
export const MAX_OPTION_LENGTH = 120;
export const MAX_ANSWER_LENGTH = 2000;

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

const clean = (value: unknown, max: number): string => {
  const text = typeof value === 'string' ? value.trim() : '';
  return text.length > max ? `${cutText(text, max - 1)}…` : text;
};

/**
 * Questions from untrusted input: the `questions` list of an agent's answer, or the
 * old single `question` string, which becomes one free-text question. Lists and
 * lengths are cut, empty text is dropped, every question gets an id (q1, q2, …).
 * A choice question without options is a free-text question.
 */
export function sanitizeQuestions(answer: unknown): HumanQuestion[] {
  const record = isRecord(answer) ? answer : {};
  const items: unknown[] = Array.isArray(record.questions) ? record.questions : typeof record.question === 'string' ? [record.question] : [];
  const questions: HumanQuestion[] = [];
  for (const item of items) {
    if (questions.length >= MAX_QUESTIONS) break;
    const source = isRecord(item) ? item : { text: item };
    const text = clean(source.text, MAX_QUESTION_LENGTH);
    if (!text) continue;
    const options = Array.isArray(source.options)
      ? [...new Set(source.options.map((option) => clean(option, MAX_OPTION_LENGTH)).filter(Boolean))].slice(0, MAX_OPTIONS)
      : [];
    const kind: QuestionKind = (source.kind === 'one' || source.kind === 'many') && options.length > 0 ? source.kind : 'text';
    questions.push({ id: `q${questions.length + 1}`, text, kind, ...(kind === 'text' ? {} : { options }) });
  }
  return questions;
}

/** What a person is asked when a mark has no questions: what should happen next. */
export const FALLBACK_QUESTIONS: HumanQuestion[] = [{ id: 'q1', text: 'What should happen next?', kind: 'text' }];

/** The questions to show for a mark: the stored ones, or the one free-text question. */
export const questionsToAnswer = (stored: HumanQuestions | undefined): HumanQuestion[] => (stored && stored.questions.length > 0 ? stored.questions : FALLBACK_QUESTIONS);

/** Stored questions, read back from a spec file; anything that does not fit is dropped. */
export function readStoredQuestions(value: unknown): HumanQuestions | undefined {
  if (!isRecord(value) || typeof value.askedBy !== 'string' || typeof value.askedAt !== 'string') return undefined;
  // Items without a text are left out first, so that each answer stays with its question.
  const items = (Array.isArray(value.questions) ? value.questions : []).filter((q) => clean(isRecord(q) ? q.text : q, MAX_QUESTION_LENGTH));
  const questions = sanitizeQuestions({ questions: items.map((q) => (isRecord(q) ? { text: q.text, kind: q.kind, options: q.options } : q)) }).map((question, index) => {
    const item: unknown = items[index];
    const answer = clean(isRecord(item) ? item.answer : undefined, MAX_ANSWER_LENGTH);
    return answer ? { ...question, answer } : question;
  });
  return questions.length > 0 ? { askedBy: value.askedBy, askedAt: value.askedAt, questions } : undefined;
}
