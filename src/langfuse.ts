// The Langfuse connection, as a small interface. Nothing here imports the Langfuse or
// OpenTelemetry packages: the real client module does, and only the entry point loads it, and
// only when Langfuse is on. Everywhere else a client is a parameter that defaults to
// `noopLangfuse`, so that without keys nothing is imported, sent or fetched.

import type { LlmMeta } from './agents/llm.ts';
import { DEFAULT_CONTENT_MODE, allowedContent } from './trace-content.ts';
import type { ContentMode } from './trace-content.ts';

export const MAX_TRACE_TEXT = 200_000;
export const MAX_INSTRUCTIONS = 20_000;
export const PROMPT_TIMEOUT_MS = 5000;
export const TRACE_TAG = 'agent-mut';

export const promptName = (agent: string): string => `agent-mut/${agent}`;

export interface PromptResult {
  text: string;
  version: number;
  /** True when the prompt does not exist or could not be fetched: `text` is then the fallback. */
  isFallback: boolean;
  type: 'text' | 'chat';
  /** True when Langfuse could not be reached (as opposed to the prompt not existing). */
  unreachable?: boolean;
  /** What the real client needs to link the prompt to a generation. */
  handle?: unknown;
}

export type TraceLevel = 'WARNING' | 'ERROR';

export interface TraceOptions {
  /** The name of the root observation. */
  name: string;
  /**
   * `agent`: a root agent observation with generations and child observations below it. `generation`: the root is
   * one generation. `span`: a root span, for a step without a model. `event`: the trace is one point in time.
   */
  type: 'agent' | 'generation' | 'span' | 'event';
  /** The trace id (32 hex digits) from the step's seed (`seedTraceId` in `trace-step.ts`), so that the trace is found without searching. */
  traceId?: string;
  sessionId?: string;
  userId?: string;
  input: unknown;
  /** Values are strings: Langfuse takes no others. */
  metadata: Record<string, string>;
  /** Added to the tag `agent-mut`, which every trace has. */
  tags?: string[];
  /** For a root that is a warning or an error from the start, such as a blocked step. */
  level?: TraceLevel;
  statusMessage?: string;
}

/** A child observation: a part of a step outside the model, such as a git command or a check. */
export interface ObservationStart {
  type: 'tool' | 'span' | 'event';
  input?: unknown;
  output?: unknown;
  metadata?: Record<string, string>;
  level?: TraceLevel;
  statusMessage?: string;
}

export interface ObservationEnd {
  output?: unknown;
  /** Added to the metadata the observation started with. */
  metadata?: Record<string, string>;
  level?: TraceLevel;
  statusMessage?: string;
}

/** Records a child observation; its own children go below it. The calls never wait for the network. */
export interface StepRecorder {
  step(name: string, start: ObservationStart): StepRecorder;
  event(name: string, start: Omit<ObservationStart, 'type'>): void;
  end(result?: ObservationEnd): void;
}

export interface GenerationStart {
  /** The messages as sent. */
  input: unknown;
  model?: string;
  /** The `handle` of the prompt the instructions came from. */
  prompt?: unknown;
}

export interface GenerationEnd extends LlmMeta {
  output?: unknown;
  /** Set when the call failed. */
  error?: string;
}

export interface TraceEnd {
  /** A one-line outcome for an agent observation; the answer for a root generation. */
  output: unknown;
  /** One word of the outcome vocabulary (see `trace-step.ts`). */
  outcome: string;
  /** The reason, as the status message: set when the step failed or was blocked. */
  error?: string;
  /** ERROR when left out and `error` is set. */
  level?: TraceLevel;
  /** Added to the metadata the trace started with, e.g. the verdict of a critic. */
  metadata?: Record<string, string>;
}

export interface TraceRecorder {
  generation(start: GenerationStart): { end(result: GenerationEnd): void };
  /** A child observation of the root, in the order the parts happen. */
  step(name: string, start: ObservationStart): StepRecorder;
  /** A point decision below the root. */
  event(name: string, start: Omit<ObservationStart, 'type'>): void;
  end(result: TraceEnd): void;
}

export interface Langfuse {
  readonly enabled: boolean;
  /** The host name only. */
  readonly host?: string;
  /** Strings that must never reach a log, a trace or a message. */
  readonly secrets: readonly string[];
  /** What traces may carry; `full` when left out. */
  readonly content?: ContentMode;
  getPrompt(name: string, fallback: string): Promise<PromptResult>;
  createPrompt(name: string, text: string): Promise<void>;
  /** Runs `fn` inside one trace. The recorder's calls never wait for the network. */
  trace<T>(options: TraceOptions, fn: (recorder: TraceRecorder) => Promise<T>): Promise<T>;
  /** Sends what is still waiting. */
  flush(): Promise<void>;
  /** Ends the connection; the process is about to exit. */
  shutdown?(): Promise<void>;
}

/** A child observation that records nothing. */
export const noopStep: StepRecorder = { step: () => noopStep, event: () => {}, end: () => {} };

const noopRecorder: TraceRecorder = { generation: () => ({ end: () => {} }), step: () => noopStep, event: () => {}, end: () => {} };

/** The client of a machine without Langfuse: it does nothing and returns the fallback. */
export const noopLangfuse: Langfuse = {
  enabled: false,
  secrets: [],
  getPrompt: async (_name, fallback) => ({ text: fallback, version: 0, isFallback: true, type: 'text' }),
  createPrompt: async () => {},
  trace: (_options, fn) => fn(noopRecorder),
  flush: async () => {},
};

export interface LangfuseConfig {
  publicKey: string;
  secretKey: string;
  baseUrl: string;
}

/** The connection from an environment, or undefined when Langfuse is off. Only the entry point passes the real environment. */
export function langfuseConfig(env: Record<string, string | undefined>): LangfuseConfig | undefined {
  const publicKey = env.LANGFUSE_PUBLIC_KEY?.trim();
  const secretKey = env.LANGFUSE_SECRET_KEY?.trim();
  const baseUrl = env.LANGFUSE_BASE_URL?.trim();
  if (!publicKey || !secretKey || !baseUrl) return undefined;
  if (env.AGENT_MUT_LANGFUSE?.trim().toLowerCase() === 'off') return undefined;
  return { publicKey, secretKey, baseUrl };
}

/** The host name of the Langfuse URL, or undefined when it is not a URL. */
export function hostOf(baseUrl: string): string | undefined {
  try {
    return new URL(baseUrl).host || undefined;
  } catch {
    return undefined;
  }
}

/** Replaces every secret in the text. */
export function scrubSecrets(text: string, secrets: readonly string[]): string {
  let result = text;
  for (const secret of secrets) if (secret) result = result.split(secret).join('[hidden]');
  return result;
}

/** Cuts the text to `max` characters and says so. */
export function truncateText(text: string, max = MAX_TRACE_TEXT): string {
  return text.length > max ? `${text.slice(0, max)}\n[cut: ${text.length - max} more characters were left out]` : text;
}

/** A value for a trace: secrets removed, and text longer than the limit cut. Structured values that are too long become cut text. */
export function traceValue(value: unknown, secrets: readonly string[], max = MAX_TRACE_TEXT): unknown {
  if (value === undefined || value === null) return value;
  if (typeof value === 'string') return truncateText(scrubSecrets(value, secrets), max);
  let text: string;
  try {
    text = JSON.stringify(value);
  } catch {
    return '[not serializable]';
  }
  if (text === undefined) return undefined;
  const scrubbed = scrubSecrets(text, secrets);
  if (scrubbed.length > max) return truncateText(scrubbed, max);
  return scrubbed === text ? value : JSON.parse(scrubbed);
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The object without its undefined fields. */
const compact = <T extends object>(value: T): T => Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;

/**
 * Makes a client safe: a failure never reaches the caller (it is reported once through `report`),
 * a prompt fetch or a flush waits at most `timeoutMs`, and every value is cut and scrubbed on its
 * way into a trace. Under the content mode `metadata` no input or output reaches the client at all.
 * A disabled client is returned as it is.
 */
export function guarded(client: Langfuse, report: (message: string) => void, timeoutMs = PROMPT_TIMEOUT_MS): Langfuse {
  if (!client.enabled) return client;
  const secrets = client.secrets;
  const mode = client.content ?? DEFAULT_CONTENT_MODE;
  // Every input and output passes here: content is left out under `metadata`, then cut and scrubbed.
  const content = (value: unknown): unknown => traceValue(allowedContent(mode, value), secrets);
  const scrubbed = (text: string | undefined): string | undefined => (text === undefined ? undefined : scrubSecrets(text, secrets));
  const scrubbedMetadata = (metadata: Record<string, string> | undefined): Record<string, string> | undefined =>
    metadata && Object.fromEntries(Object.entries(metadata).map(([key, value]) => [key, scrubSecrets(value, secrets)]));
  const safeStart = <S extends Omit<ObservationStart, 'type'>>(start: S): S =>
    compact({ ...start, input: content(start.input), output: content(start.output), metadata: scrubbedMetadata(start.metadata), statusMessage: scrubbed(start.statusMessage) });
  const safeEnd = (result: ObservationEnd = {}): ObservationEnd =>
    compact({ ...result, output: content(result.output), metadata: scrubbedMetadata(result.metadata), statusMessage: scrubbed(result.statusMessage) });
  let reported = false;
  const fail = (error: unknown): void => {
    if (reported) return;
    reported = true;
    report(`Langfuse failed (${scrubSecrets(messageOf(error), secrets).slice(0, 300)}). Agents go on with their local instructions and without traces; this is reported once.`);
  };
  const attempt = <T>(fn: () => T): T | undefined => {
    try {
      return fn();
    } catch (error) {
      fail(error);
      return undefined;
    }
  };
  const within = async <T>(promise: Promise<T>, onTimeout: T): Promise<T> => {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<T>((resolve) => {
      timer = setTimeout(() => {
        fail(new Error(`no answer within ${Math.round(timeoutMs / 1000)} seconds`));
        resolve(onTimeout);
      }, timeoutMs);
    });
    try {
      return await Promise.race([promise, late]);
    } catch (error) {
      fail(error);
      return onTimeout;
    } finally {
      clearTimeout(timer);
    }
  };
  const safeStep = (recorder: StepRecorder): StepRecorder => ({
    step: (name, start) => {
      const child = attempt(() => recorder.step(name, safeStart(start)));
      return child ? safeStep(child) : noopStep;
    },
    event: (name, start) => void attempt(() => recorder.event(name, safeStart(start))),
    end: (result) => void attempt(() => recorder.end(safeEnd(result))),
  });
  const safeRecorder = (recorder: TraceRecorder): TraceRecorder => ({
    generation: (start) => {
      const generation = attempt(() => recorder.generation(compact({ ...start, input: content(start.input) })));
      return {
        end: (result) => {
          if (!generation) return;
          attempt(() => generation.end(compact({ ...result, output: content(result.output), error: scrubbed(result.error) })));
        },
      };
    },
    step: (name, start) => {
      const child = attempt(() => recorder.step(name, safeStart(start)));
      return child ? safeStep(child) : noopStep;
    },
    event: (name, start) => void attempt(() => recorder.event(name, safeStart(start))),
    end: (result) => {
      attempt(() => recorder.end(compact({ ...result, output: content(result.output), error: scrubbed(result.error) })));
    },
  });
  return {
    enabled: true,
    host: client.host,
    secrets,
    content: mode,
    getPrompt: async (name, fallback) => within(client.getPrompt(name, fallback), { text: fallback, version: 0, isFallback: true, type: 'text' as const, unreachable: true }),
    createPrompt: async (name, text) => {
      await within(client.createPrompt(name, text), undefined);
    },
    trace: async (options, fn) => {
      const state: { done?: { ok: true; value: unknown } | { ok: false; error: unknown } } = {};
      const wrapped = async (recorder: TraceRecorder) => {
        try {
          const value = await fn(safeRecorder(recorder));
          state.done = { ok: true, value };
          return value;
        } catch (error) {
          state.done = { ok: false, error };
          throw error;
        }
      };
      try {
        await client.trace(
          compact({
            ...options,
            input: content(options.input),
            metadata: scrubbedMetadata(options.metadata) ?? {},
            statusMessage: scrubbed(options.statusMessage),
          }),
          wrapped,
        );
      } catch (error) {
        // An error of `fn` belongs to the caller; any other is Langfuse's.
        if (state.done && !state.done.ok) throw state.done.error;
        fail(error);
      }
      // Langfuse could not even start the trace: the work still happens.
      if (!state.done) return fn(noopRecorder);
      if (!state.done.ok) throw state.done.error;
      return state.done.value as never;
    },
    flush: async () => {
      await within(client.flush(), undefined);
    },
    shutdown: async () => {
      if (client.shutdown) await within(client.shutdown(), undefined);
    },
  };
}

export interface ResolvedInstructions {
  text: string;
  source: 'langfuse' | 'local';
  version?: number;
  handle?: unknown;
  /** Set when Langfuse could not be reached. */
  unreachable?: boolean;
}

/**
 * The instructions of an agent for the next step: the Langfuse text prompt `agent-mut/<name>` when
 * it exists (cut to 20,000 characters), otherwise the local text. A chat prompt is ignored.
 * When Langfuse cannot be reached, the `kept` text of the last read is used when there is one.
 */
export async function resolveInstructions(
  client: Langfuse,
  agent: string,
  local: string,
  kept?: { text?: string; version?: number },
): Promise<ResolvedInstructions> {
  if (!client.enabled) return { text: local, source: 'local' };
  const prompt = await client.getPrompt(promptName(agent), local);
  if (prompt.unreachable) {
    if (kept?.text && kept.version !== undefined) return { text: kept.text.slice(0, MAX_INSTRUCTIONS), source: 'langfuse', version: kept.version, unreachable: true };
    return { text: local, source: 'local', unreachable: true };
  }
  if (prompt.isFallback || prompt.type !== 'text' || typeof prompt.text !== 'string' || !prompt.text.trim()) return { text: local, source: 'local' };
  return { text: prompt.text.slice(0, MAX_INSTRUCTIONS), source: 'langfuse', version: prompt.version, handle: prompt.handle };
}

/** What the Agents tab and `langfuse status` say about where instructions come from. */
export const describeSource = (agent: string, version: number | undefined): string =>
  version === undefined ? 'local' : `Langfuse ${promptName(agent)} v${version}`;
