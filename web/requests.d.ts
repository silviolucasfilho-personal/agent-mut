export const SLOW_AFTER_MS: number;

export const TICK_MS: number;

export function formatRequestLabel(name: string, elapsedMs: number): string;

export interface RequestEntry {
  id: number;
  name: string;
  startedAt: number;
  slow: boolean;
  timer: unknown;
}

export interface RequestTimers {
  setTimeout(callback: () => void, ms: number): any;
  clearTimeout(handle: any): void;
  setInterval(callback: () => void, ms: number): any;
  clearInterval(handle: any): void;
}

export interface RequestTracker {
  track<T>(name: string, request: () => Promise<T>): Promise<T>;
  render(): void;
  readonly active: Map<number, RequestEntry>;
}

export function createRequestTracker(options: {
  doc: { createElement(tag: string): any };
  stack: any;
  root?: { style: { setProperty(name: string, value: string): void } } | null;
  now?: () => number;
  timers?: RequestTimers;
}): RequestTracker;
