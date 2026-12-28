// The coding harnesses an agent can run on. Only a harness whose own tools can be
// switched off completely is offered (Claude Code, Pi and Google Antigravity, whose
// `--mode plan --sandbox` switches off its write tools). The others are known by
// id and name, so they can be shown and refused with a reason.

import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';
import { cutText } from '../core/local-paths.ts';
import { Refusal } from '../core/refusal.ts';
import type { Tool } from '../core/store.ts';

export interface Harness {
  id: string;
  name: string;
  /** `cli`: a program on the PATH. `api`: a provider's API, called by agent-mut itself. */
  kind: 'cli' | 'api';
  /** The program that is started. An `api` harness has none. */
  program: string;
  /** Set when the harness cannot be chosen: why. */
  unavailable?: string;
}

const CANNOT_SWITCH_OFF = 'not available yet: its tools cannot be switched off';

/** Why the Anthropic API cannot be used right now; not part of the entry, because it depends on the environment. */
export const API_KEY_MISSING = 'not available: ANTHROPIC_API_KEY is not set';

export const HARNESSES: Harness[] = [
  { id: 'claude', name: 'Claude Code', kind: 'cli', program: 'claude' },
  { id: 'pi', name: 'Pi', kind: 'cli', program: 'pi' },
  { id: 'anthropic-api', name: 'Anthropic API', kind: 'api', program: '' },
  { id: 'codex', name: 'Codex CLI', kind: 'cli', program: 'codex', unavailable: CANNOT_SWITCH_OFF },
  { id: 'agy', name: 'Google Antigravity', kind: 'cli', program: 'agy' },
  { id: 'opencode', name: 'OpenCode', kind: 'cli', program: 'opencode', unavailable: CANNOT_SWITCH_OFF },
  { id: 'grok', name: 'Grok', kind: 'cli', program: 'grok', unavailable: CANNOT_SWITCH_OFF },
  { id: 'muse', name: 'Muse Code', kind: 'cli', program: 'muse', unavailable: CANNOT_SWITCH_OFF },
  { id: 'cursor-agent', name: 'Cursor CLI', kind: 'cli', program: 'cursor-agent', unavailable: CANNOT_SWITCH_OFF },
];

export const DEFAULT_HARNESS = 'claude';

/** The harnesses whose agents may have tools: Claude Code and Google Antigravity have their own, agent-mut supplies them for the API. */
export const TOOL_HARNESSES: string[] = ['claude', 'anthropic-api', 'agy'];

export function harnessById(id: string): Harness | undefined {
  return HARNESSES.find((harness) => harness.id === id);
}

/** The CLI harnesses that agent-mut can give its trace server, and nothing else of MCP, for one call. */
const TRACE_SERVER_HARNESSES = ['claude'];

/** Why each other harness that is offered cannot have the `traces` tool. */
export const TRACES_UNAVAILABLE: Record<string, string> = {
  // Pi 1.5.2 reads MCP servers from its settings files only, with no option for one run.
  pi: "one trace server per call, without the user's configuration, is not possible",
  // Antigravity 1.6.1: `agy mcp` changes the stored configuration; what `--settings` can set is not in its help.
  agy: 'its help shows no per-call MCP option, and whether --settings can give one was not determined',
};

/** Why `tool` cannot be used on the harness `harnessId`, or undefined when it can. `traces` needs an `api` harness or a trace server. */
export function toolUnavailable(harnessId: string, tool: Tool): string | undefined {
  if (tool !== 'traces' || harnessById(harnessId)?.kind === 'api' || TRACE_SERVER_HARNESSES.includes(harnessId)) return undefined;
  return `not available on ${harnessById(harnessId)?.name ?? harnessId}: ${TRACES_UNAVAILABLE[harnessId] ?? 'agent-mut cannot provide the tools there'}`;
}

/**
 * The choice of the `traces` tool in the Agents tab, with the offered harnesses it is not available on and why each:
 * "Read Langfuse traces (not available on Pi: …; Google Antigravity: …)".
 */
export function tracesChoiceLabel(): string {
  const without = HARNESSES.filter((harness) => !harness.unavailable && toolUnavailable(harness.id, 'traces') !== undefined).map(
    (harness) => `${harness.name}: ${TRACES_UNAVAILABLE[harness.id]}`,
  );
  return without.length === 0 ? 'Read Langfuse traces' : `Read Langfuse traces (not available on ${without.join('; ')})`;
}

/** The tools of the Agents tab's picker, in its order. */
export const toolChoices = (): Array<{ label: string; value: Tool }> => [
  { label: 'Read the repository', value: 'read' },
  { label: 'Change files on a branch', value: 'edit' },
  { label: "Have agent-mut run the project's checks before it publishes", value: 'run' },
  { label: 'Push the branch and open a pull request', value: 'publish' },
  { label: "Review the spec's pull request", value: 'review' },
  { label: 'Merge a pull request it approved', value: 'merge' },
  { label: tracesChoiceLabel(), value: 'traces' },
];

/** Why `harness` cannot be chosen now, or undefined when it can; `apiKeySet` says whether an API harness has its key. */
export const harnessUnavailable = (harness: Harness, apiKeySet: boolean): string | undefined =>
  harness.unavailable ?? (harness.kind === 'api' && !apiKeySet ? API_KEY_MISSING : undefined);

/** The harnesses of the Agents tab's picker; one that cannot be chosen says why. */
export const harnessChoices = (apiKeySet: boolean): Array<{ label: string; value: string; disabled?: true }> =>
  HARNESSES.map((harness) => {
    const unavailable = harnessUnavailable(harness, apiKeySet);
    return { label: unavailable ? `${harness.name} (${unavailable})` : harness.name, value: harness.id, ...(unavailable ? { disabled: true as const } : {}) };
  });

/** Looks a program up on the PATH. Injected in tests, so they do not need the real programs. */
export type ProgramLookup = (program: string) => boolean;

export const onPath: ProgramLookup = (program) => {
  const extensions = process.platform === 'win32' ? (process.env.PATHEXT ?? '.EXE;.CMD').split(';') : [''];
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    for (const extension of extensions) {
      try {
        accessSync(join(dir, program + extension), constants.X_OK);
        return true;
      } catch {
        // Not in this directory.
      }
    }
  }
  return false;
};

/** Throws, naming the harness, when its program is not on the PATH. */
export function ensureInstalled(harnessId: string, lookup: ProgramLookup = onPath): void {
  const harness = harnessById(harnessId);
  if (!harness) throw new Error(`Unknown harness "${harnessId}".`);
  if (harness.kind === 'api') return;
  if (!lookup(harness.program)) throw new Error(`${harness.name} is not installed: the \`${harness.program}\` program was not found on the PATH.`);
}

/** The harnesses of an agent as it is kept: the first one, and the ones tried after it. */
export interface HarnessChoice {
  /** Undefined means Claude Code. */
  harness?: string;
  fallbacks?: string[];
}

/** Every harness of an agent, in the order they are tried; a single one is a list of one. */
export function harnessList(agent: HarnessChoice): string[] {
  return [agent.harness ?? DEFAULT_HARNESS, ...(agent.fallbacks ?? [])];
}

/** `harness` as configuration writes it: a list when there is more than one, else the id; undefined for Claude Code alone. */
export function harnessSetting(agent: HarnessChoice): string | string[] | undefined {
  return agent.fallbacks ? harnessList(agent) : agent.harness;
}

/** A non-empty list of ids as an agent keeps it. */
export function harnessChoice(ids: string[]): HarnessChoice {
  const [first, ...rest] = [...new Set(ids)];
  return { harness: first === DEFAULT_HARNESS ? undefined : first, ...(rest.length > 0 ? { fallbacks: rest } : {}) };
}

/** An id or a non-empty list of ids, from untrusted input, as a list; a single "" is Claude Code. Throws one sentence. */
export function readHarness(value: unknown): string[] {
  const entries: unknown[] = Array.isArray(value) ? value : [value];
  const ids = entries.map((entry) => (typeof entry === 'string' ? entry.trim() : undefined));
  if (ids.length === 1 && ids[0] === '') return [DEFAULT_HARNESS];
  if (ids.length === 0 || !ids.every((id): id is string => !!id)) throw new Refusal('The harness must be the id of a harness or a non-empty list of ids.');
  return [...new Set(ids)];
}

/**
 * The checks of saving an agent, in order: every harness of its list is offered and fits its tools, and the program of at
 * least one is installed. Called once per save. agent-mut starts no harness of an external agent, so its harnesses only
 * have to be known.
 */
export function checkAgentSave(agent: HarnessChoice & { tools: Tool[]; external?: boolean }, lookup: ProgramLookup = onPath): void {
  const ids = harnessList(agent);
  for (const id of ids) {
    const harness = harnessById(id);
    if (!harness) throw new Refusal(`Unknown harness "${id}".`);
    if (agent.external) continue;
    if (harness.unavailable) throw new Refusal(`${harness.name} is ${harness.unavailable}.`);
    if (!TOOL_HARNESSES.includes(harness.id) && agent.tools.length > 0) {
      throw new Refusal(`${harness.name} cannot have tools: tools are only for Claude Code, Google Antigravity and Anthropic API.`);
    }
    const unfit = agent.tools.find((tool) => toolUnavailable(harness.id, tool) !== undefined);
    if (unfit) throw new Refusal(`${harness.name} cannot have the ${unfit} tool: ${TRACES_UNAVAILABLE[harness.id]}.`);
  }
  // The sessions of an external agent may run on other machines.
  if (agent.external) return;
  const missing: string[] = [];
  for (const id of ids) {
    try {
      ensureInstalled(id, lookup);
      return;
    } catch (error) {
      missing.push((error as Error).message);
    }
  }
  throw new Refusal(missing.join(' '));
}

/** Why a harness could not run: the first three say it is not available, so the next one of a list is tried. */
export type FailureKind = 'not-installed' | 'not-signed-in' | 'out-of-credit' | 'other';

// No text means "not installed": a project's dependency can say that too. A missing program is told by ENOENT and `ensureInstalled`.
const FAILURES: Array<[FailureKind, RegExp]> = [
  ['not-signed-in', /not (logged|signed) in|please (run \/login|log ?in|sign ?in)|invalid api key|no api key|authentication[_ ](error|failed)|401 unauthorized|API Error: 401|ANTHROPIC_API_KEY is not set|did not accept the key/i],
  ['out-of-credit', /credit balance is too low|out of credits?|insufficient[_ ](quota|credits?|balance)|usage limit reached|(reached|hit) your (usage )?limit|quota (exceeded|exhausted)|exceeded your current quota|billing_error|payment required/i],
];

/** The kind of an error text of a harness. Only for what a harness says about itself, never for what a model wrote. */
export function classifyFailure(said: string): FailureKind {
  return FAILURES.find(([, pattern]) => pattern.test(said))?.[0] ?? 'other';
}

/** The longest answer that is still read as an error. */
const SHORT_ERROR = 200;
/** What may come before a known error at the start of an answer. */
const ERROR_LEAD = /^(?:(?:api )?error:\s*|you(?: are|'ve| have)?\s+)/i;

/** The kind of a text that may be the model's answer: only a short one that starts with a known error counts. */
export function classifyAnswer(said: string): FailureKind {
  const text = said.trim();
  if (text.length > SHORT_ERROR) return 'other';
  const starts = [text, text.replace(ERROR_LEAD, '')];
  return FAILURES.find(([, pattern]) => starts.some((start) => pattern.exec(start)?.index === 0))?.[0] ?? 'other';
}

/** What went wrong with a call, where only the code that throws the error can tell: its text does not. */
export type FailureMark = 'unusable-answer' | 'request-failed' | 'timeout';

/** An error of a harness that knows its kind. */
export class HarnessError extends Error {
  readonly kind: FailureKind;
  readonly mark: FailureMark | undefined;

  constructor(message: string, kind: FailureKind, mark?: FailureMark) {
    super(message);
    this.kind = kind;
    this.mark = mark;
  }
}

/**
 * No harness could be run. `message` holds the errors' own text, for the server log; `reason` says why in agent-mut's
 * own plain sentences and may be shown.
 */
export class NoHarnessError extends Error {
  readonly reason: string;

  constructor(message: string, reason: string) {
    super(message);
    this.reason = reason;
  }
}

/** What is said of a harness that answered that it is not available, instead of its own text. */
const UNAVAILABLE_KIND: Record<Exclude<FailureKind, 'other'>, string> = {
  'not-installed': 'is not installed',
  'not-signed-in': 'is not signed in',
  'out-of-credit': 'is out of credit',
};

const nameOf = (id: string): string => harnessById(id)?.name ?? id;

/** The room for all the errors of "No harness of the list can run", so that every name stays within the reason of a step. */
const ERRORS_ROOM = 160;
const PREAMBLE = /^The language model (?:failed|is not available|gave no readable answer): /;

/** The names of the harnesses of an agent, for display. */
export function harnessNames(agent: HarnessChoice): string {
  return harnessList(agent).map(nameOf).join(', then ');
}

/**
 * The harnesses of one step, tried in order. It moves on only when one is not installed, not signed in or out of credit,
 * and never goes back. With a single harness every error is passed on as it is.
 */
export class HarnessChain {
  private readonly ids: string[];
  private readonly lookup: ProgramLookup;
  private readonly moved: (next: string, why: string, detail: string) => void;
  private at = 0;
  private readonly failures: Array<[name: string, said: string]> = [];
  /** A plain sentence for each harness that failed. */
  private readonly reasons: string[] = [];

  /** `moved` gets `why`, which may be shown, and `detail`, the error's text, for the server log only. */
  constructor(ids: string[], lookup: ProgramLookup = onPath, moved: (next: string, why: string, detail: string) => void = () => {}) {
    this.ids = ids;
    this.lookup = lookup;
    this.moved = moved;
  }

  /** The harness in use: the one the last call went to. */
  get current(): string {
    return this.ids[this.at]!;
  }

  /** Whether it is still the first of the list, the only one that gets the agent's model. */
  get first(): boolean {
    return this.at === 0;
  }

  /** Moves on to a harness whose program is installed, from the current one on; throws when none is left. */
  ready(): void {
    for (;;) {
      try {
        ensureInstalled(this.current, this.lookup);
        return;
      } catch (error) {
        this.next(error as Error);
      }
    }
  }

  /** Makes a call on the current harness, and again on the next one while the harness is not available. */
  async call<T>(run: () => Promise<T>): Promise<T> {
    for (;;) {
      try {
        return await run();
      } catch (error) {
        if (!(error instanceof HarnessError) || error.kind === 'other') throw error;
        this.next(error);
        this.ready();
      }
    }
  }

  private next(error: Error): void {
    // An error that is not a harness's own is agent-mut's plain sentence on a program that is not there.
    const plain = error instanceof HarnessError ? undefined : error.message;
    if (this.ids.length === 1) throw plain === undefined ? error : new NoHarnessError(plain, plain);
    this.failures.push([nameOf(this.current), error.message.replace(PREAMBLE, '')]);
    this.reasons.push(plain ?? `${nameOf(this.current)} ${UNAVAILABLE_KIND[(error as HarnessError).kind as Exclude<FailureKind, 'other'>]}.`);
    if (this.at === this.ids.length - 1) {
      const room = Math.floor(ERRORS_ROOM / this.ids.length);
      const each = this.failures.map(([name, said]) => `${name}: ${said.length > room ? `${cutText(said, room - 1)}…` : said}`);
      throw new NoHarnessError(`No harness of the list can run. ${each.join('; ')}`, `No harness of the list can run. ${this.reasons.join(' ')}`);
    }
    const why = `${nameOf(this.current)} is not available; trying ${nameOf(this.ids[this.at + 1]!)}`;
    this.at++;
    this.moved(this.current, why, error.message);
  }
}
