// `agent-mut setup`: which flow, which columns and agents are active, who works each column, and the skills. The answers
// come from questions on a terminal, or with `--yes` from options and JSON on stdin. What differs from the current values
// becomes a list of steps, each one of the actions `flow.use`, `flow.switchColumn`, `agent.switch` and `flow.setWorker`,
// or `skillInstall`: setup writes nothing of the flow or an agent itself. Every step is tried before any is applied.

import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Llm } from '../agents/llm.ts';
import { FailureError, missingItem, refusedRequest, unexpectedFailure } from '../core/failures.ts';
import { isActiveColumn, shippedFlow } from '../core/flow.ts';
import type { JsonObject } from '../core/json.ts';
import { stripLocalPaths } from '../core/local-paths.ts';
import { Store } from '../core/store.ts';
import { createApp, runAndReport } from '../server.ts';
import type { App } from '../server.ts';
import { applyChange, dryRun } from './change.ts';
import type { CommandContext } from './commands.ts';
import { configOf } from './config.ts';
import { OlderWorkspace, liveSnapshot } from './live.ts';
import { fail, failError, failedStatus, refuse } from './report.ts';
import { skillInstall, skillState } from './skill.ts';

export const SETUP_USAGE =
  'Usage: agent-mut setup [--yes [--flow <id>] [--columns-on <ids>] [--columns-off <ids>] [--agents-on <names>] [--agents-off <names>] [--worker <column>=<agent|session>]... [--skills [--global] | --no-skills]]';

/** What `status` and the first `serve` print in a project without a workspace; undefined when it has one. */
export const setupHint = (projectDir: string): string | undefined =>
  existsSync(join(projectDir, '.agent-mut')) ? undefined : 'This project is new to agent-mut: run `agent-mut setup` to choose the flow, the columns, the agents and the skills.';

/** The answers that were given; what is left out keeps the current value. Workers are checked later, to name a wrong one. */
export interface Answers {
  flow?: string;
  columns: Record<string, boolean>;
  agents: Record<string, boolean>;
  /** The worker of every column that has none of its own in `workers`. */
  allWorkers?: string;
  workers: Record<string, string>;
  skills?: boolean;
  global?: boolean;
}

type Values = CommandContext['values'];

/** A column as `config get` shows it. */
interface Row {
  id: string;
  title: string;
  agent?: string;
  worker?: string;
  active?: false;
  closes?: boolean;
}

interface Current {
  flow: string;
  flows: string[];
  rows: Row[];
  /** Every agent, and whether it is active. */
  agents: Record<string, boolean>;
}

/** The columns of the chosen flow, and why the switch to it was refused in the preview. */
interface FlowView {
  rows: Row[];
  refusal?: string;
}

export interface Step {
  name: 'flow.use' | 'flow.switchColumn' | 'agent.switch' | 'flow.setWorker' | 'skills';
  input: JsonObject;
  /** What it changes, as one line. */
  line: string;
}

// ---------------------------------------------------------------------------
// Answers

/** A value the user gave, as a message names it: without a local path, and cut. */
const named = (value: string): string => stripLocalPaths(value).slice(0, 40);

const refusal = (reason: string): FailureError => new FailureError(refusedRequest({ outcome: 'nothing' }, { reason }));

const list = (value: string | undefined): string[] => (value ?? '').split(',').map((item) => item.trim()).filter((item) => item !== '');

/** Whether any option that answers a question was given. */
const hasAnswerOptions = (values: Values): boolean =>
  [values.flow, values['columns-on'], values['columns-off'], values['agents-on'], values['agents-off'], values.worker, values.skills, values['no-skills']].some((value) => value !== undefined) ||
  values.global === true;

function switches(on: string | undefined, off: string | undefined): Record<string, boolean> {
  const both = list(on).find((item) => list(off).includes(item));
  if (both !== undefined) throw refusal(`"${named(both)}" is named both to switch on and to switch off.`);
  return Object.fromEntries([...list(on).map((item) => [item, true] as const), ...list(off).map((item) => [item, false] as const)]);
}

export function answersFromOptions(values: Values): Answers {
  if (values.skills && values['no-skills']) throw refusal('--skills and --no-skills cannot be used together.');
  let allWorkers: string | undefined;
  const workers: Array<[string, string]> = [];
  for (const entry of values.worker ?? []) {
    const at = entry.indexOf('=');
    if (at < 1) throw refusal(`--worker takes <column>=<agent|session>, not "${named(entry)}".`);
    const column = entry.slice(0, at).trim();
    const worker = entry.slice(at + 1).trim();
    if (column === 'all') allWorkers = worker;
    else workers.push([column, worker]);
  }
  return {
    ...(values.flow !== undefined ? { flow: values.flow.trim() } : {}),
    columns: switches(values['columns-on'], values['columns-off']),
    agents: switches(values['agents-on'], values['agents-off']),
    ...(allWorkers !== undefined ? { allWorkers } : {}),
    workers: Object.fromEntries(workers),
    ...(values.skills ? { skills: true } : values['no-skills'] ? { skills: false } : {}),
    ...(values.global ? { global: true } : {}),
  };
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

const JSON_KEYS = ['flow', 'columns', 'agents', 'workers', 'skills', 'global'];

/** The answers of the JSON on stdin; empty input, or only white space, is no JSON. */
export function answersFromJson(text: string): Answers {
  const answers: Answers = { columns: {}, agents: {}, workers: {} };
  if (text.trim() === '') return answers;
  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch {
    throw refusal('The JSON on stdin could not be read.');
  }
  if (!isObject(input)) throw refusal('The JSON on stdin must be an object.');
  const unknown = Object.keys(input).find((key) => !JSON_KEYS.includes(key));
  if (unknown !== undefined) throw refusal(`The JSON has an unknown key "${named(unknown)}".`);
  const wrong = (key: string, expected: string): FailureError => refusal(`The JSON key "${key}" must be ${expected}.`);
  if (input.flow !== undefined) {
    if (typeof input.flow !== 'string') throw wrong('flow', 'the name of a flow');
    answers.flow = input.flow;
  }
  for (const key of ['columns', 'agents'] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (!isObject(value) || Object.values(value).some((item) => typeof item !== 'boolean')) throw wrong(key, 'an object of true or false');
    answers[key] = value as Record<string, boolean>;
  }
  const { workers } = input;
  if (typeof workers === 'string') answers.allWorkers = workers;
  else if (workers !== undefined) {
    if (!isObject(workers) || Object.values(workers).some((item) => typeof item !== 'string')) throw wrong('workers', '"agent", "session" or an object of them');
    answers.workers = workers as Record<string, string>;
  }
  for (const key of ['skills', 'global'] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value !== 'boolean') throw wrong(key, 'true or false');
    answers[key] = value;
  }
  return answers;
}

/** The options over the JSON, entry by entry. `all=<worker>` as an option stands for every column of the JSON too. */
export function mergeAnswers(json: Answers, options: Answers): Answers {
  return {
    ...json,
    ...options,
    columns: { ...json.columns, ...options.columns },
    agents: { ...json.agents, ...options.agents },
    workers: { ...(options.allWorkers === undefined ? json.workers : {}), ...options.workers },
  };
}

// ---------------------------------------------------------------------------
// Validation

const flowIds = (current: Current): string[] => {
  const all = new Set([...current.flows, 'short', 'board']);
  return [...new Set([...['full', 'short', 'board'].filter((id) => all.has(id)), ...all])];
};

function checkFlow(current: Current, id: string): void {
  if (!flowIds(current).includes(id)) throw refusal(`There is no flow named "${named(id)}".`);
}

function checkWorkerValue(worker: string): void {
  if (worker !== 'agent' && worker !== 'session') throw refusal(`"${named(worker)}" is not a worker: use "agent" or "session".`);
}

/** Refuses a column, agent or worker that is not there; the flow is checked before its columns are read. */
function checkAnswers(current: Current, rows: Row[], answers: Answers): void {
  for (const id of [...Object.keys(answers.columns), ...Object.keys(answers.workers)]) {
    if (!rows.some((row) => row.id === id)) throw new FailureError(missingItem({ outcome: 'nothing' }, 'flow column', named(id)));
  }
  for (const name of Object.keys(answers.agents)) {
    if (!Object.hasOwn(current.agents, name)) throw new FailureError(missingItem({ outcome: 'nothing' }, 'agent', named(name)));
  }
  if (answers.allWorkers !== undefined) checkWorkerValue(answers.allWorkers);
  Object.values(answers.workers).forEach(checkWorkerValue);
}

// ---------------------------------------------------------------------------
// The preview: a copy of the files that the four actions read, where they run without GitHub, a bus or Langfuse, so that
// nothing leaves the machine and nothing of the workspace is written.

/** What `configOf` and the four actions read beside `meta.json`. */
const PREVIEW_FILES = ['flow.json', 'flows.json', 'specs', 'agents'];

export async function inScratch<T>(store: Pick<Store, 'dir'>, use: (copy: Store) => Promise<T>): Promise<T> {
  const scratch = mkdtempSync(join(tmpdir(), 'agent-mut-setup-'));
  try {
    // Without `meta.json` the workspace is new, and so is the copy.
    if (existsSync(join(store.dir, 'meta.json'))) {
      const to = join(scratch, '.agent-mut');
      mkdirSync(to);
      // Empty: it only says that the workspace is not new. The repository and the GitHub settings are left out.
      writeFileSync(join(to, 'meta.json'), '{}\n');
      for (const name of PREVIEW_FILES) {
        const from = join(store.dir, name);
        if (existsSync(from)) cpSync(from, join(to, name), { recursive: true });
      }
    }
    return await use(new Store(scratch));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const previewApp = (copy: Store, llm: Llm): App => createApp({ store: copy, llm, github: undefined });

/** Runs a step on the copy; the message of its refusal, if it was refused. */
async function tryStep(app: App, step: Pick<Step, 'name' | 'input'>): Promise<string | undefined> {
  const { status, failure, applied } = await runAndReport(app.runtime, { name: step.name, context: step.input as never });
  return failedStatus(status) ?? (applied === false ? failure : undefined);
}

function readCurrent(store: Store): Current {
  const config = configOf(store) as unknown as { flow: { active: string; columns: Row[] }; flows: Array<{ id: string }>; agents: Record<string, { active?: false }> };
  return {
    flow: config.flow.active,
    flows: config.flows.map((flow) => flow.id),
    rows: config.flow.columns,
    agents: Object.fromEntries(Object.entries(config.agents).map(([name, agent]) => [name, agent.active !== false])),
  };
}

/** The columns of the flow `id` as they are once it is applied. */
export async function flowView(store: Store, id: string, llm: Llm): Promise<FlowView> {
  if (id === store.activeFlowId()) return { rows: readCurrent(store).rows };
  return await inScratch(store, async (copy) => {
    const refused = await tryStep(previewApp(copy, llm), { name: 'flow.use', input: { id } });
    if (refused === undefined) return { rows: readCurrent(copy).rows };
    // Refused: the columns are those of the flow's definition, and the dry run says the refusal.
    const { flows } = store.flows();
    const definition = Object.hasOwn(flows, id) ? flows[id] : id === 'short' || id === 'board' ? shippedFlow(id, store.flow) : undefined;
    return { rows: (definition?.columns ?? []) as Row[], refusal: refused };
  });
}

// ---------------------------------------------------------------------------
// The change list

const workerOf = (row: Row): string => (row.worker === 'session' ? 'session' : 'agent');

/** Whether the column is active once the answers are applied, as `isActiveColumn` says it. */
const activeAfter = (rows: Row[], row: Row, answers: Answers): boolean => {
  const active = answers.columns[row.id] ?? row.active !== false;
  // Only the first column's id is read of the flow: the first and a closing column stay active.
  const flow = { name: '', columns: [{ id: rows[0]!.id, title: rows[0]!.title }] };
  return isActiveColumn(flow, { id: row.id, title: row.title, closes: row.closes, ...(active ? {} : { active: false as const }) });
};

/** The steps in the order they are applied: flow, column switches, agent switches, workers, skills. */
export function changeList(current: Current, view: FlowView, answers: Answers, skills: { install: boolean; global: boolean }): Step[] {
  const steps: Step[] = [];
  const column = (row: Row): string => `"${row.title}" (${row.id})`;
  const onOff = (on: boolean): string => (on ? 'on' : 'off');
  if (answers.flow !== undefined && answers.flow !== current.flow) steps.push({ name: 'flow.use', input: { id: answers.flow }, line: `flow: ${current.flow} → ${answers.flow}` });
  for (const row of view.rows) {
    const active = answers.columns[row.id];
    if (active !== undefined && active !== (row.active !== false)) steps.push({ name: 'flow.switchColumn', input: { id: row.id, active }, line: `column ${column(row)}: switch ${onOff(active)}` });
  }
  for (const [name, now] of Object.entries(current.agents)) {
    const active = answers.agents[name];
    if (active !== undefined && active !== now) steps.push({ name: 'agent.switch', input: { name, active }, line: `agent "${name}": switch ${onOff(active)}` });
  }
  for (const row of view.rows) {
    // "All" is every column the action's `all` takes: active, with an agent that exists.
    const all = row.agent !== undefined && Object.hasOwn(current.agents, row.agent) && activeAfter(view.rows, row, answers) ? answers.allWorkers : undefined;
    const worker = answers.workers[row.id] ?? all;
    if (worker !== undefined && worker !== workerOf(row)) steps.push({ name: 'flow.setWorker', input: { id: row.id, worker }, line: `worker of ${column(row)}: ${workerOf(row)} → ${worker}` });
  }
  if (skills.install) steps.push({ name: 'skills', input: { global: skills.global }, line: `skills: install in this project${skills.global ? ' and in the home directory' : ''}` });
  return steps;
}

// ---------------------------------------------------------------------------
// Questions

export interface SetupIo {
  /** Asks one question and gives the line typed; undefined at the end of the input. */
  ask: (question: string) => Promise<string | undefined>;
  /** Whether stdin is a terminal. */
  terminal: boolean;
  /** Reads the piped stdin; only called with `--yes` and without a terminal. */
  stdin: () => Promise<string>;
  out: (text: string) => void;
  err: (text: string) => void;
  /** Applies one action; the default sends it to the running workspace, or changes the files when none runs. */
  send?: (name: string, input: JsonObject) => Promise<{ code: number; text: string; failure?: string }>;
  /** The home directory, for the skills. */
  home?: string;
}

class Cancelled extends Error {}

/** Asks until the answer is valid; undefined for an empty one, which keeps the current value. */
async function question<T>(io: SetupIo, text: string, read: (answer: string) => T): Promise<T | undefined> {
  for (;;) {
    const line = await io.ask(text);
    if (line === undefined) throw new Cancelled();
    if (line.trim() === '') return undefined;
    try {
      return read(line.trim());
    } catch (error) {
      if (!(error instanceof FailureError)) throw error;
      io.err(`${error.message}\n`);
    }
  }
}

const yesNo = (answer: string): boolean => {
  if (/^y(es)?$/i.test(answer)) return true;
  if (/^n(o)?$/i.test(answer)) return false;
  throw refusal(`"${named(answer)}" is not an answer: type y or n.`);
};

const shown = (value: boolean): string => (value ? 'y' : 'n');

async function askAnswers(io: SetupIo, current: Current, viewOf: (flow: string) => Promise<FlowView>, skillsDefault: boolean): Promise<Answers> {
  const answers: Answers = { columns: {}, agents: {}, workers: {} };
  answers.flow = await question(io, `Which flow (${flowIds(current).join(', ')})? [${current.flow}] `, (id) => {
    checkFlow(current, id);
    return id;
  });
  const { rows } = await viewOf(answers.flow ?? current.flow);
  for (const row of rows) {
    const active = await question(io, `Is the column "${row.title}" (${row.id}) active (y/n)? [${shown(row.active !== false)}] `, yesNo);
    if (active !== undefined) answers.columns[row.id] = active;
  }
  for (const [name, now] of Object.entries(current.agents)) {
    const active = await question(io, `Is the agent "${name}" active (y/n)? [${shown(now)}] `, yesNo);
    if (active !== undefined) answers.agents[name] = active;
  }
  for (const row of rows) {
    if (row.agent === undefined || !Object.hasOwn(current.agents, row.agent) || !activeAfter(rows, row, answers)) continue;
    const worker = await question(io, `Who works the column "${row.title}" (${row.id}): agent or session? [${workerOf(row)}] `, (value) => {
      checkWorkerValue(value);
      return value;
    });
    if (worker !== undefined) answers.workers[row.id] = worker;
  }
  answers.skills = (await question(io, `Install the skills (y/n)? [${shown(skillsDefault)}] `, yesNo)) ?? skillsDefault;
  if (answers.skills) answers.global = await question(io, 'Install them in the home directory too (y/n)? [n] ', yesNo);
  return answers;
}

// ---------------------------------------------------------------------------
// Dry run and apply

/**
 * Whether no earlier step can change what `step`'s refusals read, so that it can be tried on the workspace as it is:
 * `flow.use` writes the columns that the column and worker actions read, and a switch of a column what its worker reads.
 * Nothing before an agent switch writes what it reads.
 */
export function independent(step: Step, earlier: Step[]): boolean {
  if (step.name !== 'flow.switchColumn' && step.name !== 'flow.setWorker') return true;
  return !earlier.some((one) => one.name === 'flow.use' || (step.name === 'flow.setWorker' && one.name === 'flow.switchColumn' && one.input.id === step.input.id));
}

export type SetupContext = Pick<CommandContext, 'values' | 'positionals' | 'port' | 'store' | 'github'> & { newLlm: (model: string | undefined) => Llm };

/** Every refusal of the steps, and the steps that could not be checked. Nothing of the workspace is written. */
async function tryAll(ctx: SetupContext, steps: Step[], home: string): Promise<{ refusals: string[]; unchecked: string[] }> {
  const { store, github, port } = ctx;
  const llm = ctx.newLlm(ctx.values.model);
  const refusals = new Set<string>();
  const unchecked: string[] = [];
  const actions = steps.filter((step) => step.name !== 'skills');
  // Each step on the copy, where the next one sees what it did.
  await inScratch(store, async (copy) => {
    const app = previewApp(copy, llm);
    let flowRefused = false;
    for (const step of actions) {
      if (flowRefused && (step.name === 'flow.switchColumn' || step.name === 'flow.setWorker')) {
        unchecked.push(step.line);
        continue;
      }
      const refused = await tryStep(app, step);
      if (refused === undefined) continue;
      refusals.add(refused);
      if (step.name === 'flow.use') flowRefused = true;
    }
  });
  // What only the workspace knows (the role, claims, a run going), with the action's own dry run.
  for (const [index, step] of actions.entries()) {
    if (!independent(step, actions.slice(0, index))) continue;
    const outcome = await dryRun({ store, github, llm, port }, step.name, step.input);
    // Without the line that `dryRun` adds, so that the same refusal of the copy is not said a second time.
    if (outcome.code !== 0) refusals.add(outcome.text.replace(/\nNothing was changed\.(?=\n|$)/, ''));
  }
  for (const step of steps) {
    if (step.name === 'skills' && skillState({ cwd: store.projectDir, home, global: step.input.global === true }) === 'blocked') {
      refusals.add(refusal('The skills cannot be written: a skill file cannot be read, or something else is in its place.').message);
    }
  }
  return { refusals: [...refusals], unchecked };
}

/** Applies the steps in order; the first refusal or failure stops, and what was and was not applied is said. */
async function apply(ctx: SetupContext, io: SetupIo, steps: Step[], home: string): Promise<number> {
  const { store, github, port } = ctx;
  const send =
    io.send ??
    (async (name: string, input: JsonObject) => {
      const live = await liveSnapshot(port, store.projectDir);
      if (live && !live.open) throw new OlderWorkspace();
      // A store of its own for the files, only when no workspace runs.
      return await applyChange({ store: live ? store : new Store(store.projectDir), github, llm: ctx.newLlm(ctx.values.model), port }, name, input);
    });
  const applied: string[] = [];
  const stop = (message: string, rest: Step[]): number => {
    io.err(`${message}\n`);
    io.err(applied.length > 0 ? `Applied:\n${applied.map((line) => `  ${line}`).join('\n')}\n` : 'Applied: nothing.\n');
    io.err(`Not applied:\n${rest.map((step) => `  ${step.line}`).join('\n')}\n`);
    return 1;
  };
  for (const [index, step] of steps.entries()) {
    try {
      if (step.name === 'skills') {
        const result = skillInstall({ cwd: store.projectDir, home, global: step.input.global === true });
        if (result.code !== 0) return stop(result.stderr.trim(), steps.slice(index));
        io.out(result.stdout);
      } else {
        const outcome = await send(step.name, step.input);
        if (outcome.code !== 0) return stop(failedStatus(outcome.text) ?? outcome.text, steps.slice(index));
        // A partial failure: the step was made, and what follows is not.
        if (outcome.failure !== undefined) {
          applied.push(step.line);
          return stop(outcome.failure, steps.slice(index + 1));
        }
        io.out(`${outcome.text}\n`);
      }
    } catch (error) {
      // The raw text of another error may name a local path.
      return stop(error instanceof FailureError ? error.message : unexpectedFailure({ outcome: 'unknown' }).text, steps.slice(index));
    }
    applied.push(step.line);
  }
  return 0;
}

// ---------------------------------------------------------------------------

/** `agent-mut setup`. `ctx.store` is read only; the exit code is returned. */
export async function runSetup(ctx: SetupContext, io: SetupIo): Promise<number> {
  const { values, positionals, port, store } = ctx;
  const yes = values.yes === true;
  const err = io.err;
  if (positionals.length > 1 || values['dry-run']) return refuse(undefined, { help: SETUP_USAGE, err });
  if (!yes && !io.terminal) return refuse('Setup asks its questions on a terminal. Without one, pass --yes with the answers.', { help: SETUP_USAGE, err });
  if (!yes && hasAnswerOptions(values)) return refuse('The options that answer a question are read only with --yes.', { help: SETUP_USAGE, err });
  const home = io.home ?? homedir();
  try {
    // With `--yes` on a terminal stdin is never read.
    const given = yes ? mergeAnswers(answersFromJson(io.terminal ? '' : await io.stdin()), answersFromOptions(values)) : undefined;
    // The home directory is written only with an explicit yes to the skills.
    if (given?.global && given.skills !== true) throw refusal('The home directory is written only with a yes to the skills: pass --global together with --skills.');
    const live = await liveSnapshot(port, store.projectDir);
    if (live && !live.open) throw new OlderWorkspace();
    const current = readCurrent(store);
    const skills = (global: boolean) => skillState({ cwd: store.projectDir, home, global });
    let view: FlowView | undefined;
    const viewOf = async (flow: string): Promise<FlowView> => (view ??= await flowView(store, flow, ctx.newLlm(values.model)));
    const answers = given ?? (await askAnswers(io, current, viewOf, skills(false) === 'outdated'));
    if (answers.flow !== undefined) checkFlow(current, answers.flow);
    const chosen = await viewOf(answers.flow ?? current.flow);
    checkAnswers(current, chosen.rows, answers);
    const global = answers.global === true;
    // Left out, the skills are installed only to bring installed ones up to date; identical ones are no change.
    const state = skills(global);
    const install = (answers.skills ?? state === 'outdated') && state !== 'identical';
    const steps = changeList(current, chosen, answers, { install, global });
    if (steps.length === 0) {
      io.out('Nothing changes.\n');
      return 0;
    }
    io.out(`These changes will be made:\n${steps.map((step) => `  ${step.line}`).join('\n')}\n`);
    if (!yes) {
      const confirmed = await io.ask('Apply these changes (y/N)? ');
      if (!/^y(es)?$/i.test(confirmed?.trim() ?? '')) {
        io.out('Nothing was changed.\n');
        return 0;
      }
    }
    const { refusals, unchecked } = await tryAll(ctx, steps, home);
    if (refusals.length > 0) {
      // "Nothing was changed." is said once: by the first refusal that has it, or else at the end.
      const said = 'Nothing was changed.';
      const first = refusals.findIndex((text) => text.includes(said));
      err(`${refusals.map((text, index) => (index === first ? text : text.replaceAll(` ${said}`, ''))).join('\n')}\n`);
      if (unchecked.length > 0) err(`Not checked, because the flow cannot be switched:\n${unchecked.map((line) => `  ${line}`).join('\n')}\n`);
      if (first < 0) err(`${said}\n`);
      return 1;
    }
    return await apply(ctx, io, steps, home);
  } catch (error) {
    if (error instanceof Cancelled) {
      io.out('Setup was cancelled. Nothing was changed.\n');
      return 0;
    }
    if (error instanceof FailureError) return fail(error.failure, { err });
    return failError(error, { err, changed: { outcome: 'nothing' } });
  }
}
