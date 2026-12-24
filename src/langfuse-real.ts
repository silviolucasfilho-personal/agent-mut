// The real Langfuse client, on the Langfuse and OpenTelemetry SDKs. Only the entry point
// loads this module, with a dynamic import(), and only when Langfuse is on.

import { randomBytes } from 'node:crypto';
import { TRACE_TAG, hostOf, noopStep } from './langfuse.ts';
import type { GenerationEnd, Langfuse, LangfuseConfig, ObservationStart, PromptResult, StepRecorder, TraceOptions, TraceRecorder } from './langfuse.ts';
import { DEFAULT_CONTENT_MODE } from './trace-content.ts';
import type { ContentMode } from './trace-content.ts';

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The object without its undefined fields. */
const compact = (value: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined));

/** The fields of a generation update; what is not known is left out. */
function generationFields(result: GenerationEnd): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  if (result.output !== undefined) fields.output = result.output;
  if (result.model) fields.model = result.model;
  if (result.usage) fields.usageDetails = result.usage;
  if (result.cost !== undefined) fields.costDetails = { total: result.cost };
  if (result.error) Object.assign(fields, { level: 'ERROR', statusMessage: result.error });
  return fields;
}

/** What `shouldExportSpan` reads of an OpenTelemetry span. */
export interface ExportedSpan {
  name?: string;
  instrumentationScope?: { name?: string };
  /** The name of the scope in OpenTelemetry SDKs before 2.0. */
  instrumentationLibrary?: { name?: string };
}

/** The instrumentation scope of the Anthropic SDK (`@anthropic-ai/sdk`, or an instrumentation of it). */
const ANTHROPIC_SCOPE = /anthropic/i;

/**
 * Whether a span is sent to Langfuse. The Anthropic SDK's own span (`anthropic.messages.create`) is dropped:
 * Langfuse shows it as a second generation with the same tokens and cost as agent-mut's `call-model`, which
 * doubles the totals of a trace. Only agent-mut's generation carries usage and cost.
 */
export function shouldExportSpan(params: { otelSpan?: ExportedSpan }): boolean {
  const span = params?.otelSpan;
  if (!span) return true;
  const scope = span.instrumentationScope?.name ?? span.instrumentationLibrary?.name ?? '';
  // The span name is checked too, in case the scope is named otherwise: agent-mut's own names never hold a dot.
  return !ANTHROPIC_SCOPE.test(scope) && !(span.name ?? '').startsWith('anthropic.');
}

/** A child observation below `parent`, as a recorder; an event is one point in time and has no children. */
function childRecorder(parent: any, name: string, start: ObservationStart): StepRecorder {
  const { type, metadata, ...fields } = start;
  const observation: any = parent.startObservation(name, compact({ ...fields, metadata }), { asType: type });
  if (type === 'event') return noopStep;
  let ended = false;
  return {
    step: (childName, childStart) => childRecorder(observation, childName, childStart),
    event: (eventName, eventStart) => void observation.startObservation(eventName, compact({ ...eventStart }), { asType: 'event' }),
    end: (result = {}) => {
      if (ended) return;
      ended = true;
      const merged = result.metadata ? { ...metadata, ...result.metadata } : undefined;
      observation.update(compact({ output: result.output, level: result.level, statusMessage: result.statusMessage, metadata: merged })).end();
    },
  };
}

export async function createRealLangfuse(config: LangfuseConfig, content: ContentMode = DEFAULT_CONTENT_MODE): Promise<Langfuse> {
  const [{ NodeSDK }, { LangfuseSpanProcessor }, { LangfuseClient }, tracing] = await Promise.all([
    import('@opentelemetry/sdk-node'),
    import('@langfuse/otel'),
    import('@langfuse/client'),
    import('@langfuse/tracing'),
  ]);
  const credentials = { publicKey: config.publicKey, secretKey: config.secretKey, baseUrl: config.baseUrl };
  const processorOptions: any = { ...credentials, shouldExportSpan };
  const processor = new LangfuseSpanProcessor(processorOptions);
  // Without `autoDetectResources: false` the SDK sends the machine's host name, user name and command paths.
  const sdk = new NodeSDK({ spanProcessors: [processor], autoDetectResources: false, serviceName: 'agent-mut' });
  sdk.start();
  const client = new LangfuseClient(credentials);

  // Prompts written here: the cached version is older, so the next read goes to Langfuse.
  const written = new Set<string>();

  return {
    enabled: true,
    host: hostOf(config.baseUrl),
    secrets: [config.secretKey, config.publicKey],
    content,

    async getPrompt(name, fallback): Promise<PromptResult> {
      // No SDK fallback: with one, "does not exist" and "could not be reached" look the same. A missing prompt is
      // answered here; any other error is thrown, and the guard reports it and marks the prompt unreachable.
      let prompt: any;
      try {
        prompt = await (client.prompt as any).get(name, { cacheTtlSeconds: written.has(name) ? 0 : 60, fetchTimeoutMs: 5000, maxRetries: 1 });
        written.delete(name);
      } catch (error) {
        if (/not found|404/i.test(messageOf(error))) return { text: fallback, version: 0, isFallback: true, type: 'text' };
        throw error;
      }
      const type = prompt.type === 'chat' ? 'chat' : 'text';
      return {
        text: type === 'text' && typeof prompt.prompt === 'string' ? prompt.prompt : fallback,
        version: typeof prompt.version === 'number' ? prompt.version : 0,
        isFallback: prompt.isFallback === true,
        type,
        handle: prompt,
      };
    },

    async createPrompt(name, text): Promise<void> {
      await client.prompt.create({ name, type: 'text', prompt: text, labels: ['production'] });
      written.add(name);
    },

    trace<T>(options: TraceOptions, fn: (recorder: TraceRecorder) => Promise<T>): Promise<T> {
      const attributes = {
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
        ...(options.userId ? { userId: options.userId } : {}),
        tags: [...new Set([TRACE_TAG, ...(options.tags ?? [])])],
        traceName: options.name,
        metadata: options.metadata,
      };
      // A trace id of our own is set through a parent span context, as the Langfuse SDK documents for custom trace ids.
      const parentSpanContext = options.traceId ? { traceId: options.traceId, spanId: randomBytes(8).toString('hex'), traceFlags: 1 } : undefined;
      const startOptions: any = { asType: options.type, ...(parentSpanContext ? { parentSpanContext } : {}) };
      const rootFields: any = compact({ input: options.input, metadata: options.metadata, level: options.level, statusMessage: options.statusMessage });
      return tracing.propagateAttributes(attributes, async () => {
        // An event is one point in time: it is made once, when the step ends, with all it reported.
        const isEvent = options.type === 'event';
        const root: any = isEvent ? undefined : tracing.startObservation(options.name, rootFields, startOptions);
        let ended = false;
        const finish = (fields: Record<string, unknown>): void => {
          if (ended) return;
          ended = true;
          if (isEvent) tracing.startObservation(options.name, { ...rootFields, ...fields }, startOptions);
          else root.update(fields).end();
        };
        const recorder: TraceRecorder = {
          generation(start) {
            if (isEvent) return { end: () => {} };
            if (options.type === 'generation') {
              root.update({ ...(start.model ? { model: start.model } : {}), ...(start.prompt ? { prompt: start.prompt } : {}) });
              return { end: (result) => void root.update(generationFields(result)) };
            }
            const generation: any = root.startObservation(
              'call-model',
              { ...(start.model ? { model: start.model } : {}), input: start.input, ...(start.prompt ? { prompt: start.prompt } : {}) },
              { asType: 'generation' },
            );
            return { end: (result) => void generation.update(generationFields(result)).end() };
          },
          step: (name, start) => (isEvent ? noopStep : childRecorder(root, name, start)),
          event: (name, start) => {
            if (!isEvent) root.startObservation(name, compact({ ...start }), { asType: 'event' });
          },
          end(result) {
            const level = result.level ?? (result.error ? 'ERROR' : undefined);
            finish({
              ...(options.type !== 'generation' ? { output: result.output } : {}),
              metadata: { ...options.metadata, ...result.metadata, outcome: result.outcome },
              ...(level ? { level, ...(result.error ? { statusMessage: result.error } : {}) } : {}),
            });
          },
        };
        try {
          return await fn(recorder);
        } catch (error) {
          finish({ level: 'ERROR', statusMessage: messageOf(error), metadata: { ...options.metadata, outcome: 'failed' } });
          throw error;
        } finally {
          // A step that never reported its outcome still ends its observation.
          finish({});
        }
      }) as Promise<T>;
    },

    async flush(): Promise<void> {
      await processor.forceFlush();
    },

    async shutdown(): Promise<void> {
      await sdk.shutdown();
    },
  };
}
