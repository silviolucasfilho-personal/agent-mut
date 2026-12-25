// The fields of a spec that the hidden block of its issue carries, and their comparison: one field at a time, each with
// what was last seen on the issue. Pure functions: nothing here reads or writes a file or GitHub.

import { encodeJson, stripLocalPaths } from '../core/local-paths.ts';
import type { HumanQuestions } from '../core/questions.ts';
import type { Spec } from '../core/store.ts';
import type { BlockFields } from './spec-block.ts';

export const BLOCK_FIELDS = ['humanNeeded', 'questions', 'dependencies', 'completedAt'] as const;
export type BlockField = (typeof BLOCK_FIELDS)[number];

export const FIELD_NAMES: Record<BlockField, string> = {
  humanNeeded: 'Human-needed reason',
  questions: 'Questions and answers',
  dependencies: 'Dependencies',
  completedAt: 'Completion time',
};

/** The reason of a mark that only the label carries. It is not a reason anyone wrote, so no block holds it. */
export const MARKED_ON_GITHUB = 'marked "human needed" on GitHub';

/** What was last seen of the issue's block. `unknown` lists the fields in conflict that had no value seen before. */
export interface BlockBase {
  fields: BlockFields;
  unknown?: BlockField[];
}

const issueOf = (entry: string): number | undefined => {
  const found = /^#([1-9]\d*)$/.exec(entry)?.[1];
  return found === undefined ? undefined : Number(found);
};

const numbers = (values: number[]): number[] => [...new Set(values)].sort((a, b) => a - b);

/** The block fields as a spec holds them. `sN` dependencies are of this machine only and are left out. */
export function localFields(spec: Pick<Spec, 'humanNeeded' | 'humanQuestions' | 'dependencies' | 'completedAt'>): BlockFields {
  const dependencies = numbers((spec.dependencies ?? []).map(issueOf).filter((n): n is number => n !== undefined));
  return {
    ...(spec.humanNeeded !== undefined && spec.humanNeeded !== MARKED_ON_GITHUB ? { humanNeeded: spec.humanNeeded } : {}),
    ...(spec.humanNeeded !== undefined && spec.humanQuestions ? { questions: spec.humanQuestions } : {}),
    ...(dependencies.length > 0 ? { dependencies } : {}),
    ...(spec.completedAt ? { completedAt: spec.completedAt } : {}),
  };
}

/** Questions in a form where the order of the keys is no difference. */
const asked = (value: HumanQuestions): unknown => [value.askedBy, value.askedAt, value.questions.map((q) => [q.text, q.kind, q.options ?? [], q.answer ?? ''])];

/** A field as it is compared: with local paths replaced, since the issue's block holds it so. */
function key(field: BlockField, fields: BlockFields): string {
  if (field === 'dependencies') return JSON.stringify(numbers(fields.dependencies ?? []));
  if (field === 'questions') return fields.questions ? encodeJson(asked(fields.questions)) : '';
  return stripLocalPaths(fields[field] ?? '');
}

export const sameField = (field: BlockField, a: BlockFields, b: BlockFields): boolean => key(field, a) === key(field, b);
export const sameFields = (a: BlockFields, b: BlockFields): boolean => BLOCK_FIELDS.every((field) => sameField(field, a, b));
export const emptyFields = (fields: BlockFields): boolean => sameFields(fields, {});

/** `target` with the field as `source` has it. */
export function withField(target: BlockFields, field: BlockField, source: BlockFields): BlockFields {
  const next: Record<string, unknown> = { ...target };
  if (source[field] === undefined) delete next[field];
  else next[field] = source[field];
  return next as BlockFields;
}

/**
 * Compares each field of the spec and of the issue's block with what was last seen. `merged` is what the spec should
 * hold (a field in `conflicts` keeps the local value), and `base` what is seen from now on: the issue's values, never
 * a local change that the issue does not hold yet.
 */
export function mergeBlock(base: BlockBase | undefined, local: BlockFields, remote: BlockFields): { merged: BlockFields; base: BlockBase; conflicts: BlockField[] } {
  let merged: BlockFields = {};
  let seen: BlockFields = {};
  const conflicts: BlockField[] = [];
  const unknown: BlockField[] = [];
  for (const field of BLOCK_FIELDS) {
    const known = base !== undefined && !base.unknown?.includes(field);
    let value = local;
    let next = remote;
    if (sameField(field, local, remote)) {
      // Nothing to do.
    } else if (known) {
      if (sameField(field, local, base.fields)) value = remote;
      else {
        next = base.fields;
        if (!sameField(field, remote, base.fields)) conflicts.push(field);
      }
    } else if (sameField(field, local, {})) {
      value = remote;
    } else if (!sameField(field, remote, {})) {
      // Nothing was seen before, and both sides hold something.
      if (field === 'dependencies') value = { dependencies: numbers([...local.dependencies!, ...remote.dependencies!]) };
      else if (field === 'completedAt') value = remote;
      else {
        conflicts.push(field);
        unknown.push(field);
        next = {};
      }
    }
    merged = withField(merged, field, value);
    seen = withField(seen, field, next);
  }
  // The questions belong to the mark: while its reason is in conflict they are not taken from the issue on their own.
  if (conflicts.includes('humanNeeded') && !conflicts.includes('questions') && !sameField('questions', local, remote)) {
    merged = withField(merged, 'questions', local);
    seen = withField(seen, 'questions', base?.fields ?? {});
    conflicts.push('questions');
  }
  return { merged, base: { fields: seen, ...(unknown.length > 0 ? { unknown } : {}) }, conflicts };
}

/** What is seen after `written` reached the issue. A field the spec does not hold (yet) stays as it was seen. */
export function writtenBase(base: BlockBase | undefined, local: BlockFields, written: BlockFields): BlockBase {
  let fields: BlockFields = {};
  const unknown: BlockField[] = [];
  for (const field of BLOCK_FIELDS) {
    const held = sameField(field, local, written);
    fields = withField(fields, field, held ? written : (base?.fields ?? {}));
    if (!held && base?.unknown?.includes(field)) unknown.push(field);
  }
  return { fields, ...(unknown.length > 0 ? { unknown } : {}) };
}

/**
 * The spec with the fields that differ between `before` (its own, before the sync) and `merged`. `labelled`: the issue
 * has the label "human needed", which is the mark itself. `sN` dependencies stay.
 */
export function applyFields(spec: Spec, before: BlockFields, merged: BlockFields, labelled: boolean): Spec {
  let { humanNeeded, humanQuestions, dependencies, completedAt } = spec;
  if (!sameField('humanNeeded', before, merged)) {
    if (merged.humanNeeded !== undefined) humanNeeded = labelled ? merged.humanNeeded : humanNeeded;
    else humanNeeded = labelled && humanNeeded !== undefined ? MARKED_ON_GITHUB : undefined;
  }
  if (!sameField('questions', before, merged)) humanQuestions = merged.questions;
  if (humanNeeded === undefined) humanQuestions = undefined;
  if (!sameField('dependencies', before, merged)) {
    const wanted = merged.dependencies ?? [];
    const kept = (dependencies ?? []).filter((entry) => issueOf(entry) === undefined || wanted.includes(issueOf(entry)!));
    const all = [...new Set([...kept, ...wanted.map((n) => `#${n}`)])];
    dependencies = all.length > 0 ? all : undefined;
  }
  if (!sameField('completedAt', before, merged)) completedAt = merged.completedAt;
  return { ...spec, humanNeeded, humanQuestions, dependencies, completedAt };
}

/**
 * What to add to a spec that a person saved: a block field they changed replaces a damaged block of the issue at the
 * next sync. The completion time is set by agent-mut, so it does not.
 */
export function replacesDamaged(before: Spec, after: Spec): { replaceBlock?: true } {
  const mine = localFields(before);
  const next = localFields(after);
  const changed = (['humanNeeded', 'questions', 'dependencies'] as const).some((field) => !sameField(field, mine, next));
  return before.damaged && changed ? { replaceBlock: true } : {};
}
