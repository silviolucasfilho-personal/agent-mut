// The real Langfuse client, on the Langfuse and OpenTelemetry SDKs. Only the entry point
// loads this module, with a dynamic import(), and only when Langfuse is on.

import { TRACE_TAG, hostOf } from './langfuse.ts';
import type { GenerationEnd, Langfuse, LangfuseConfig, PromptResult, TraceOptions, TraceRecorder } from './langfuse.ts';

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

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

export async function createRealLangfuse(config: LangfuseConfig): Promise<Langfuse> {
  const [{ NodeSDK }, { LangfuseSpanProcessor }, { LangfuseClient }, tracing] = await Promise.all([
    import('@opentelemetry/sdk-node'),
    import('@langfuse/otel'),
    import('@langfuse/client'),
    import('@langfuse/tracing'),
  ]);
  const credentials = { publicKey: config.publicKey, secretKey: config.secretKey, baseUrl: config.baseUrl };
  const processor = new LangfuseSpanProcessor(credentials);
  // Without `autoDetectResources: false` the SDK sends the machine's host name, user name and command paths.
  const sdk = new NodeSDK({ spanProcessors: [processor], autoDetectResources: false, serviceName: 'agent-mut' });
  sdk.start();
  const client = new LangfuseClient(credentials);

  return {
    enabled: true,
    host: hostOf(config.baseUrl),
    secrets: [config.secretKey, config.publicKey],

    async getPrompt(name, fallback): Promise<PromptResult> {
      // No SDK fallback: with one, "does not exist" and "could not be reached" look the same. A missing prompt is
      // answered here; any other error is thrown, and the guard reports it and marks the prompt unreachable.
      let prompt: any;
      try {
        prompt = await (client.prompt as any).get(name, { cacheTtlSeconds: 60, fetchTimeoutMs: 5000, maxRetries: 1 });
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
    },

    trace<T>(options: TraceOptions, fn: (recorder: TraceRecorder) => Promise<T>): Promise<T> {
      const attributes = {
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
        ...(options.userId ? { userId: options.userId } : {}),
        tags: [TRACE_TAG],
        traceName: options.name,
        metadata: options.metadata,
      };
      return tracing.propagateAttributes(attributes, async () => {
        const root: any = tracing.startObservation(options.name, { input: options.input, metadata: options.metadata }, { asType: options.type } as any);
        let ended = false;
        const finish = (fields: Record<string, unknown>): void => {
          if (ended) return;
          ended = true;
          root.update(fields).end();
        };
        const recorder: TraceRecorder = {
          generation(start) {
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
          end(result) {
            finish({
              ...(options.type === 'agent' ? { output: result.output } : {}),
              metadata: { ...options.metadata, outcome: result.outcome },
              ...(result.error ? { level: 'ERROR', statusMessage: result.error } : {}),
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
