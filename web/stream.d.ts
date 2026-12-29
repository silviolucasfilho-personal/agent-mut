export const LOCK_NAME: string;
export const CHANNEL_NAME: string;

export type StreamStatus = 'open' | 'error';

/** What the leader posts on the BroadcastChannel `agent-mut-state`. */
export type ChannelMessage = { type: 'event'; data: string } | { type: 'status'; status: StreamStatus };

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
  url(): string;
  onEvent(data: string): void;
  onStatus(status: StreamStatus, own: boolean): void;
  failed(): Promise<void>;
  wait(attempt: number): Promise<void>;
}

export function startStream(deps: StreamDeps): { stop(): void; reopen(): void };
