// An agent that runs through the Anthropic API instead of a harness CLI. This module never reads the
// environment and never imports the SDK as a value: the entry point builds the client (only when
// ANTHROPIC_API_KEY is set) and passes it in, with the SDK's classes for the error messages.

import type Anthropic from '@anthropic-ai/sdk';
import { createFileTools } from './api-tools.ts';
import type { Llm, LlmMeta, LlmRequest, WorkRequest, WorkResult } from './llm.ts';

type Body = Record<string, unknown>;
type Message = Anthropic.Beta.BetaMessage;

/** The part of the SDK client that is used. Tests give a fake one. */
export interface ApiClient {
  beta: {
    messages: {
      create(body: Body, options?: { signal?: AbortSignal }): Promise<Message>;
      stream(body: Body, options?: { signal?: AbortSignal }): { finalMessage(): Promise<Message> };
    };
  };
}

export const DEFAULT_API_MODEL = 'claude-opus-5-5';
export const MAX_REQUESTS = 200;
export const STEP_TIMEOUT_MS = 30 * 60 * 1000;
const BETAS = ['server-side-fallback-2026-07-01'];

/** One sentence for an API error, the most specific class first. Never the message of the error: it could carry the request. */
export function describeError(error: unknown, sdk: typeof Anthropic): string {
  if (error instanceof sdk.AuthenticationError) return 'The Anthropic API did not accept the key: check ANTHROPIC_API_KEY.';
  if (error instanceof sdk.RateLimitError) return 'The Anthropic API is limiting the rate of requests: try again later.';
  if (error instanceof sdk.BadRequestError) return 'The Anthropic API rejected the request as invalid.';
  if (error instanceof sdk.APIConnectionError) return 'The Anthropic API could not be reached: check the network connection.';
  if (error instanceof sdk.APIError) return `The Anthropic API failed${typeof error.status === 'number' ? ` with status ${error.status}` : ''}.`;
  return 'The Anthropic API request failed.';
}

/** A copy of a JSON Schema that fits the strict rule: every object has `additionalProperties: false` and lists all its properties as required. */
export function strictSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(strictSchema);
  if (typeof schema !== 'object' || schema === null) return schema;
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'properties' && typeof value === 'object' && value !== null) copy[key] = Object.fromEntries(Object.entries(value).map(([name, inner]) => [name, strictSchema(inner)]));
    else copy[key] = ['enum', 'const', 'default', 'examples', 'required'].includes(key) ? value : strictSchema(value);
  }
  if (copy.type === 'object' || copy.properties) {
    copy.additionalProperties = false;
    copy.required = Object.keys((copy.properties as object | undefined) ?? {});
  }
  return copy;
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

const OPEN_OBJECT = 'A JSON object, encoded as text';

/**
 * A free-form object: `type: 'object'` with no `properties`, or with an empty `properties`. The strict
 * format cannot describe an object with free keys (it would come back empty), so such a field travels as text.
 * An object that lists properties is never free-form, whatever its `additionalProperties` says.
 */
export function isOpenObject(schema: unknown): boolean {
  if (!isRecord(schema) || schema.type !== 'object') return false;
  const properties = schema.properties;
  return properties === undefined || (isRecord(properties) && Object.keys(properties).length === 0);
}

/** A copy where every free-form object below the root (through `properties` and `items`) is a string holding it as JSON. Nothing else changes. */
function openObjectsAsText(schema: unknown): unknown {
  if (!isRecord(schema)) return schema;
  const inner = (value: unknown): unknown => (isOpenObject(value) ? { type: 'string', description: OPEN_OBJECT } : openObjectsAsText(value));
  const copy: Record<string, unknown> = { ...schema };
  const properties = schema.properties;
  if (isRecord(properties)) copy.properties = Object.fromEntries(Object.entries(properties).map(([name, value]) => [name, inner(value)]));
  if (schema.items !== undefined) copy.items = inner(schema.items);
  return copy;
}

/** The schema sent to the API: free-form objects as text, then the strict rule. A schema without free-form objects comes out as `strictSchema` makes it. */
export function apiSchema(schema: unknown): unknown {
  return strictSchema(openObjectsAsText(schema));
}

/**
 * Walks the original schema and the parsed answer together and turns the strings that stand for free-form
 * objects back into objects. A string that is not a JSON object fails the call, naming the field.
 */
export function decodeOpenObjects(schema: unknown, answer: unknown, path = ''): unknown {
  if (!isRecord(schema)) return answer;
  // The root is never sent as text.
  if (path && isOpenObject(schema) && typeof answer === 'string') {
    let value: unknown;
    try {
      value = JSON.parse(answer);
    } catch {
      value = undefined;
    }
    if (!isRecord(value)) throw new Error(`The Anthropic API returned invalid JSON for ${path}.`);
    return value;
  }
  const properties = schema.properties;
  if (isRecord(properties) && isRecord(answer)) {
    return Object.fromEntries(Object.entries(answer).map(([key, value]) => [key, decodeOpenObjects(properties[key], value, path ? `${path}.${key}` : key)]));
  }
  const items = schema.items;
  if (items !== undefined && Array.isArray(answer)) return answer.map((value, index) => decodeOpenObjects(items, value, `${path}[${index}]`));
  return answer;
}

/** Thrown when the step is stopped from outside or by the time limit. */
class Stopped extends Error {}

const textOf = (message: Message): string => message.content.map((block) => (block.type === 'text' ? block.text : '')).join('');

export class AnthropicApi implements Llm {
  readonly name: string;
  private readonly client: ApiClient;
  private readonly sdk: typeof Anthropic;
  private readonly model: string;

  constructor(client: ApiClient, sdk: typeof Anthropic, model: string = DEFAULT_API_MODEL) {
    this.client = client;
    this.sdk = sdk;
    this.model = model;
    this.name = `anthropic api (${model})`;
  }

  async json(request: LlmRequest): Promise<unknown> {
    const body: Body = {
      model: request.model ?? this.model,
      max_tokens: 16000,
      betas: BETAS,
      fallbacks: 'default',
      system: request.system,
      messages: [{ role: 'user', content: request.prompt }],
      output_config: { effort: 'medium', format: { type: 'json_schema', schema: apiSchema(request.schema) } },
    };
    const response = await this.guarded(request.signal, () => this.client.beta.messages.create(body, { signal: request.signal }));
    request.onMeta?.(metaOf([response]));
    return decodeOpenObjects(request.schema, this.answerOf(response));
  }

  async work(request: WorkRequest): Promise<WorkResult> {
    const { tools, execute } = createFileTools(request.cwd, request.tools);
    const schema = apiSchema(request.schema);
    const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: 'user', content: request.prompt }];
    const denied: string[] = [];
    const responses: Message[] = [];

    // The step ends on the request's signal or after the time limit; the call that is waiting stops with it.
    const stop = new AbortController();
    let why = 'The step was stopped.';
    const timer = setTimeout(() => {
      why = 'The step took longer than 30 minutes and was stopped.';
      stop.abort();
    }, STEP_TIMEOUT_MS);
    const forward = (): void => stop.abort();
    if (request.signal?.aborted) forward();
    request.signal?.addEventListener('abort', forward, { once: true });
    const stopped = new Promise<never>((_, reject) => stop.signal.addEventListener('abort', () => reject(new Stopped(why)), { once: true }));
    stopped.catch(() => {});

    try {
      for (let sent = 0; sent < MAX_REQUESTS; sent++) {
        if (stop.signal.aborted) throw new Stopped(why);
        const body: Body = {
          model: request.model ?? this.model,
          max_tokens: 64000,
          betas: BETAS,
          fallbacks: 'default',
          cache_control: { type: 'ephemeral' },
          system: request.system,
          tools,
          output_config: { effort: 'high', format: { type: 'json_schema', schema } },
          messages: [...messages],
        };
        const response = await this.guarded(stop.signal, () => Promise.race([this.client.beta.messages.stream(body, { signal: stop.signal }).finalMessage(), stopped]), () => why);
        responses.push(response);
        if (response.stop_reason === 'end_turn') return { answer: decodeOpenObjects(request.schema, this.answerOf(response)), denied };
        this.checkStop(response, 'tool_use');
        messages.push({ role: 'assistant', content: response.content as NonNullable<Anthropic.Beta.BetaMessageParam['content']> });
        // All results of one response go back in one user message; a refused or failed call is an error result, never dropped.
        const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
        for (const block of response.content) {
          if (block.type !== 'tool_use') continue;
          const result = execute(block.name, block.input);
          if (result.denied) denied.push(result.denied);
          results.push({ type: 'tool_result', tool_use_id: block.id, content: result.text, ...(result.isError ? { is_error: true } : {}) });
        }
        if (results.length === 0) throw new Error('The model asked for tools but made no call.');
        messages.push({ role: 'user', content: results });
      }
      throw new Error(`The agent used all ${MAX_REQUESTS} requests of a step without finishing.`);
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener('abort', forward);
      // Once per step, also when it failed: the tokens were used.
      if (responses.length > 0) request.onMeta?.(metaOf(responses));
    }
  }

  /** Runs one API call; an SDK error becomes one sentence, a stop from outside keeps its own. */
  private async guarded<T>(signal: AbortSignal | undefined, call: () => Promise<T>, why: () => string = () => 'The step was stopped.'): Promise<T> {
    try {
      return await call();
    } catch (error) {
      if (error instanceof Stopped) throw error;
      if (signal?.aborted) throw new Stopped(why());
      throw new Error(describeError(error, this.sdk));
    }
  }

  /** Checks `stop_reason` before the content is read. `more` is a reason that is not an error. */
  private checkStop(response: Message, more?: string): void {
    const reason = response.stop_reason;
    if (reason === 'end_turn' || reason === more) return;
    if (reason === 'refusal') throw new Error(`The model declined: ${response.stop_details?.category ?? 'no reason given'}`);
    if (reason === 'max_tokens') throw new Error('The answer was cut off because the model reached its token limit (max_tokens).');
    throw new Error(`The model stopped without an answer (${String(reason)}).`);
  }

  private answerOf(response: Message): unknown {
    this.checkStop(response);
    try {
      return JSON.parse(textOf(response));
    } catch {
      throw new Error('The model gave an answer that is not valid JSON.');
    }
  }
}

/** The model the API reports and the tokens of all requests of a step; the API reports no cost. */
function metaOf(responses: Message[]): LlmMeta {
  const sum = (pick: (usage: Message['usage']) => number | null | undefined): number => responses.reduce((total, response) => total + (pick(response.usage) ?? 0), 0);
  return {
    model: responses[responses.length - 1]!.model,
    usage: {
      input: sum((u) => u.input_tokens),
      output: sum((u) => u.output_tokens),
      cache_read_input_tokens: sum((u) => u.cache_read_input_tokens),
      cache_creation_input_tokens: sum((u) => u.cache_creation_input_tokens),
    },
  };
}
