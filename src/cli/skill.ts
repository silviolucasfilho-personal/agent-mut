// `agent-mut skill install [--harness <id>] [--global]`: writes the skills agent-mut and agent-mut-work for the coding
// harnesses that have a skill or rules mechanism. The text is generated: the table of actions is rendered from the
// registry that `agent-mut actions` prints, so it is never kept by hand. A re-run overwrites the files in full.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { ACTIONS, actionNames, expectation } from '../agents/action-registry.ts';
import type { ActionDef } from '../agents/action-registry.ts';
import { SKILL_WORDS, numberedRules } from '../agents/agent-rules.ts';
import { HARNESSES } from '../agents/harness.ts';
import { refusedRequest } from '../core/failures.ts';

/** Where the skill of one harness goes. `none`: the harness has no skill or rules mechanism that agent-mut knows. */
export interface SkillTarget {
  format: 'skill' | 'none';
  /** Relative to the workspace. */
  workspacePath?: string;
  /** Relative to the home directory; written only with `--global`. */
  globalPath?: string;
}

/** Only Claude Code's skill location is known to agent-mut; the other harnesses are listed so that they are reported. */
const TARGETS: Record<string, SkillTarget> = {
  claude: { format: 'skill', workspacePath: join('.claude', 'skills', 'agent-mut', 'SKILL.md'), globalPath: join('.claude', 'skills', 'agent-mut', 'SKILL.md') },
};

const NO_TARGET: SkillTarget = { format: 'none' };

/** The target of every harness agent-mut knows, in the order of the harness list. */
export function skillTargets(): Array<{ id: string; name: string; target: SkillTarget }> {
  return HARNESSES.map((harness) => ({ id: harness.id, name: harness.name, target: TARGETS[harness.id] ?? NO_TARGET }));
}

const cell = (value: string): string => value.replace(/\|/g, '\\|').replace(/\n/g, ' ');

/** The input of an action as one table cell: `field (required): shape`, or `none`. */
function inputShape(def: ActionDef): string {
  const listed = Object.entries(def.input.properties ?? {}).filter(([, schema]) => !schema.internal);
  const fields = listed.map(([field, schema]) => `\`${field}${def.input.required?.includes(field) ? '*' : ''}\`: ${expectation(schema)}`);
  return fields.length > 0 ? fields.join('; ') : 'none';
}

/** The hand-written part of the skill, with the places of the rules and of the table of actions; it ships next to this file. */
const TEMPLATE = readFileSync(new URL('./skill-template.md', import.meta.url), 'utf8');
const RULES_PLACE = '@@RULES@@';
const ACTIONS_PLACE = '@@ACTIONS@@';

/**
 * The skill text for a list of actions: the template with the rules and one table row per action. Pure: the same list
 * gives the same text. The guidance (how to show, what costs a model call) is written by hand in the template, the rules
 * come from `agents/agent-rules.ts`, which the MCP server uses too; the table of actions is never written by hand.
 */
export function generateSkill(actions: Record<string, ActionDef> = ACTIONS, names: string[] = actionNames()): string {
  const rows = names.map((name) => `| \`${name}\` | ${cell(actions[name]!.description)} | ${cell(inputShape(actions[name]!))} |`);
  return TEMPLATE.replace(RULES_PLACE, () => numberedRules(SKILL_WORDS)).replace(ACTIONS_PLACE, () => rows.join('\n'));
}

/** The skill of a session that does the work of the cards itself; it ships next to this file. */
export function generateWorkSkill(): string {
  return readFileSync(new URL('./skill-work-template.md', import.meta.url), 'utf8');
}

/** Where the second skill goes: the folder `agent-mut-work` next to that of the first. */
const workPath = (path: string): string => join(dirname(dirname(path)), 'agent-mut-work', basename(path));

export interface SkillInstallOptions {
  cwd: string;
  home: string;
  harness?: string;
  global: boolean;
}

/**
 * What `skillInstall` would find, without writing: `missing` (none of its files is there), `identical`, `outdated`
 * (some are there and not all are as it would write them), or `blocked` (a file cannot be read, or something else is in
 * its place, so it could not be written).
 */
export function skillState(options: SkillInstallOptions): 'missing' | 'identical' | 'outdated' | 'blocked' {
  const contents = [generateSkill(), generateWorkSkill()] as const;
  const found: Array<'missing' | 'same' | 'other'> = [];
  for (const { id, target } of skillTargets()) {
    if ((options.harness !== undefined && id !== options.harness) || target.format === 'none' || !target.workspacePath) continue;
    const paths = [join(options.cwd, target.workspacePath), ...(options.global && target.globalPath ? [join(options.home, target.globalPath)] : [])];
    for (const [path, content] of paths.flatMap((path) => [[path, contents[0]], [workPath(path), contents[1]]] as const)) {
      try {
        found.push(readFileSync(path, 'utf8') === content ? 'same' : 'other');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return 'blocked';
        found.push('missing');
      }
    }
  }
  if (found.every((one) => one === 'same')) return 'identical';
  return found.every((one) => one === 'missing') ? 'missing' : 'outdated';
}

/** Runs the install. Writes only inside \`cwd\`, and inside \`home\` only with \`global\`. */
export function skillInstall(options: SkillInstallOptions): { code: number; stdout: string; stderr: string } {
  const all = skillTargets();
  const selected = options.harness === undefined ? all : all.filter((entry) => entry.id === options.harness);
  if (selected.length === 0) {
    const { text: message } = refusedRequest({ outcome: 'nothing' }, { reason: `There is no harness "${options.harness}".` });
    return { code: 1, stdout: '', stderr: `${message}\nValid ids: ${all.map((entry) => entry.id).join(', ')}\n` };
  }
  const text = generateSkill();
  const workText = generateWorkSkill();
  const written: string[] = [];
  const skipped: string[] = [];
  for (const { id, name, target } of selected) {
    if (target.format === 'none' || !target.workspacePath) {
      skipped.push(`${id} (${name}): no skill or rules mechanism, nothing written`);
      continue;
    }
    const paths = [join(options.cwd, target.workspacePath), ...(options.global && target.globalPath ? [join(options.home, target.globalPath)] : [])];
    for (const [path, content] of paths.flatMap((path) => [[path, text], [workPath(path), workText]] as const)) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
      written.push(`${id} (${name}): ${path}`);
    }
    if (!options.global && target.globalPath) skipped.push(`${id} (${name}): global file not written, add --global`);
  }
  const lines = [...(written.length > 0 ? ['Written:', ...written.map((line) => `  ${line}`)] : []), ...(skipped.length > 0 ? ['Skipped:', ...skipped.map((line) => `  ${line}`)] : [])];
  return { code: 0, stdout: `${lines.join('\n')}\n`, stderr: '' };
}
