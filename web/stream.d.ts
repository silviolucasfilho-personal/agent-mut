export const STREAM_URL: string;
export const LOCK_NAME: string;
export const CHANNEL_NAME: string;

export type StreamStatus = 'open' | 'error';

/** What the tabs post on the BroadcastChannel `agent-mut-stream`. */
export type ChannelMessage =
  | { type: 'message'; data: string }
  | { type: 'status'; status: StreamStatus }
  | { type: 'hello' }
  | { type: 'snapshot'; messages: unknown[] }
  | { type: 'api'; data: string };

export interface StreamSource {
  onopen: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onmessage: ((event: { data: string }) => void) | null;
  close(): void;
}

export interface StreamChannel {
  onmessage: ((event: { data: unknown }) => void) | null;
  postMessage(message: ChannelMessage): void;
  close(): void;
}

export interface StreamLocks {
  request(name: string, options: { signal?: AbortSignal }, callback: (lock: unknown) => unknown): Promise<unknown>;
}

export interface StreamDeps {
  EventSource: new (url: string) => StreamSource;
  BroadcastChannel?: (new (name: string) => StreamChannel) | undefined;
  locks?: StreamLocks | undefined;
  target: { addEventListener(type: string, listener: (event: any) => void): void };
  onMessage(data: string): void;
  onStatus(status: StreamStatus, own: boolean): void;
  getSnapshot(): unknown[];
  /** The state stream of the JSON API, held by the same tab. */
  api?: {
    url(): string;
    onEvent(data: string): void;
    failed(): Promise<void>;
    wait(attempt: number): Promise<void>;
  };
}

export function startStream(deps: StreamDeps): { stop(): void; reopenApi(): void };
