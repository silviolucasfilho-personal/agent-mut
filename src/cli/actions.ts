// `agent-mut actions`: the list of the actions, and the input schema and example of one. It reads the registry that
// `agent-mut act` checks its input with, so the list cannot go out of date. It needs no workspace and no model.

import { ACTIONS, actionNames, expectation, jsonSchemaOf } from '../agents/action-registry.ts';
import { refusedRequest } from '../core/failures.ts';

/** The edit distance of two names, to find the ones that are close to a mistyped name. */
function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let previous = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const kept = row[j]!;
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
      previous = kept;
    }
  }
  return row[b.length]!;
}

/** The names of the actions that are a few letters apart from `name`, nearest first; else the ones of its group. */
export function closeNames(name: string): string[] {
  const near = actionNames()
    .map((known) => ({ known, apart: distance(known, name) }))
    .filter(({ known, apart }) => apart <= 3 || known.includes(name))
    .sort((a, b) => a.apart - b.apart)
    .map(({ known }) => known);
  if (near.length > 0) return near.slice(0, 8);
  const group = name.split('.')[0]!;
  return actionNames().filter((known) => known.startsWith(`${group}.`)).slice(0, 8);
}

export function actionsCommand(name: string | undefined, json: boolean): { code: number; stdout: string; stderr: string } {
  if (name === undefined) {
    const width = Math.max(...actionNames().map((known) => known.length));
    const lines = actionNames().map((known) => `${known.padEnd(width)}  ${ACTIONS[known]!.description}`);
    return { code: 0, stdout: `${lines.join('\n')}\n\nagent-mut actions <name> [--json] shows the input of one. agent-mut act <name> '<json>' sends it.\n`, stderr: '' };
  }
  const def = ACTIONS[name];
  if (!def) {
    const close = closeNames(name);
    const { text } = refusedRequest({ outcome: 'nothing' }, { unknownAction: true });
    return { code: 1, stdout: '', stderr: `${text}\nYou asked for "${name}".\n${close.length > 0 ? `Close names: ${close.join(', ')}\n` : ''}agent-mut actions lists them all.\n` };
  }
  if (json) return { code: 0, stdout: `${JSON.stringify({ name, description: def.description, input: jsonSchemaOf(name, def), example: def.example }, null, 2)}\n`, stderr: '' };
  const fields = Object.entries(def.input.properties ?? {}).map(([field, schema]) => {
    const required = def.input.required?.includes(field) ? ' (required)' : '';
    return `  ${field}${required}: ${expectation(schema)}${schema.description ? ` - ${schema.description}` : ''}`;
  });
  const lines = [`${name}: ${def.description}`, '', fields.length > 0 ? 'Input:' : 'No input.', ...fields, '', `Example: agent-mut act ${name} '${JSON.stringify(def.example)}'`];
  return { code: 0, stdout: `${lines.join('\n')}\n`, stderr: '' };
}
